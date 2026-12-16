import { FileIcon, Icon, ScrollArea } from '@adecore/ui';
import clsx from 'clsx';
import { Zap } from 'lucide-react';
import { createContext, memo, useContext, useState, type ComponentProps, type MouseEvent, type ReactNode } from 'react';
import type { Components, ExtraProps, Options } from 'react-markdown';
import remarkBreaks from 'remark-breaks';
import remarkGfm from 'remark-gfm';
import { MarkGlyph } from '../../agents/AgentIcon';
import { useChatHost, type ChatHost, type FileRef, type ShellCodeBlockContext } from '../../host/host';
import type { ReferenceToken } from '../mentions';
import { MENTION_TONE, SKILL_TONE, TOKEN_ICON } from './chips';
import { CodeStreamingContext } from './code-streaming';
import { CodeBlock } from './CodeBlock';
import { DisplayImage } from './DisplayImage';
import { useFileLinkCwd, useFileLinkScopeId, useFileLinkTarget, useOpenFileLink } from './file-links';
import { createMarkdownBlockSplitter } from './markdown-blocks';
import { parseMarkdown } from './markdown-cache';
import { MermaidDiagram } from './MermaidBlock';
import { NamedChip } from './NamedChip';
import { ReferenceLookupContext } from './reference-lookup';
import { ReferenceChip, TokenChip } from './ReferenceChip';
import { CHIP_TAG, rehypeChips, rehypeNamedReferences, type ChipOptions, type NamedReferenceOptions } from './rehype-chips';
import { rehypeFadeWords } from './rehype-fade';
import { remarkHtmlAsText } from './remark-html-as-text';

type ShellCodeBlockReply = Pick<ShellCodeBlockContext, 'scopeId' | 'chatId' | 'itemId'> & { streaming: boolean };

type ShellFence = Pick<ShellCodeBlockContext, 'language' | 'code'> & { closed: boolean };

const ShellCodeBlockReplyContext = createContext<ShellCodeBlockReply | null>(null);
const BlockCodeContext = createContext(false);

interface MarkdownNode {
    type: string;
    children?: MarkdownNode[];
    position?: { start: { offset?: number }; end: { offset?: number } };
    data?: { hProperties?: Record<string, unknown> };
}

/* The command a shell fence holds, read from the fence as written, so it keeps the indentation and line endings it has. */
function shellFence(source: string): ShellFence | null {
    const opening = /^ {0,3}(`{3,}|~{3,})[ \t]*(sh|bash|zsh)[ \t]*\r?\n/.exec(source);

    if (opening === null) {
        return null;
    }

    const body = source.slice(opening[0].length);
    const closing = /(?:^|\r?\n) {0,3}(`{3,}|~{3,})[ \t]*$/.exec(body);
    const closed = closing !== null && closing[1]![0] === opening[1]![0] && closing[1]!.length >= opening[1]!.length;

    return { language: opening[2] as ShellFence['language'], code: closed ? body.slice(0, closing.index) : body, closed };
}

/* Only root children qualify; Markdown's parser decides whether a fence belongs to a list or quote. */
function remarkShellCodeBlocks() {
    return (tree: MarkdownNode, file: { value: unknown }) => {
        for (const node of tree.children ?? []) {
            if (node.type !== 'code') {
                continue;
            }

            const start = node.position?.start.offset;
            const end = node.position?.end.offset;

            if (start === undefined || end === undefined) {
                continue;
            }

            const shell = shellFence(String(file.value).slice(start, end));

            if (shell === null) {
                continue;
            }

            node.data = {
                ...node.data,
                hProperties: {
                    ...node.data?.hProperties,
                    'data-shell-language': shell.language,
                    'data-shell-code': shell.code,
                    'data-shell-closed': shell.closed
                }
            };
        }
    };
}

/* What the host adds to a shell fence of a main reply, which is complete once the fence closed and the reply stopped. */
function shellCodeBlockActions(reply: ShellCodeBlockReply | null, shell: ShellFence | null, render: ChatHost['renderShellCodeBlock']): ReactNode {
    if (reply === null || shell === null) {
        return undefined;
    }

    const { scopeId, chatId, itemId } = reply;

    return render?.({ scopeId, chatId, itemId, language: shell.language, code: shell.code, complete: !reply.streaming && shell.closed });
}

function languageOf(className: string | undefined): string {
    return /language-([\w-]+)/.exec(className ?? '')?.[1] ?? 'text';
}

const INLINE_CODE = 'rounded-sm bg-surface-sunken px-1 py-px font-mono text-code box-decoration-clone';

/* A double-click selects a word, which ends at a hyphen or a dot, so a flag or a command would be copied in parts. */
function selectWholeCode(event: MouseEvent<HTMLElement>): void {
    window.getSelection()?.selectAllChildren(event.currentTarget);
}

function PlainCode({ text }: { text: string }) {
    return (
        <code className={INLINE_CODE} onDoubleClick={selectWholeCode}>
            {text}
        </code>
    );
}

/*
 * A path an agent wrote down. It keeps the shape of the code chip it would otherwise be, so a sentence
 * full of them does not shift; `data-file-path` is what the thread's right-click menu reads.
 */
function FileLink({ target, className, children }: { target: FileRef; className?: string; children: ReactNode }) {
    const cwd = useFileLinkCwd();
    const scopeId = useFileLinkScopeId();
    const openFileLink = useOpenFileLink();

    return (
        // A button is not selectable on its own, and a thread is copied as often as it is clicked.
        <button
            type="button"
            className={clsx('cursor-pointer select-text text-left', className)}
            data-file-path={target.path}
            data-file-line={target.line}
            data-file-column={target.column}
            data-file-end-line={target.endLine}
            data-file-directory={target.directory}
            data-file-cwd={cwd ?? ''}
            data-file-scope-id={scopeId ?? ''}
            onClick={() => openFileLink(cwd, target, scopeId)}
        >
            {children}
        </button>
    );
}

/* Inline code, which is a file reference often enough that it is worth asking every time. */
function InlineCode({ text }: { text: string }) {
    const target = useFileLinkTarget(text);

    if (target === null) {
        return <PlainCode text={text} />;
    }

    return (
        // The chip sits on a code inside the button, since a button is always a box of its own and its
        // background would fill the whole box once a long path wraps.
        <FileLink target={target} className="text-accent">
            <code className={clsx(INLINE_CODE, 'hover:underline')}>{text}</code>
        </FileLink>
    );
}

/*
 * The path a link target spells, without the one scheme that still means a file on the host's machine.
 * A href nobody encoded is left as it is, since decoding throws on a stray percent.
 */
function hrefPath(href: string): string {
    const bare = href.replace(/^file:\/\//, '');

    try {
        return decodeURI(bare);
    } catch {
        return bare;
    }
}

/* A markdown link, which is a file when its target names no scheme of its own. */
function MarkdownLink({ href, children }: { href?: string; children?: ReactNode }) {
    const target = useFileLinkTarget(hrefPath(href ?? ''));

    if (target !== null) {
        return (
            <FileLink target={target} className="text-accent underline underline-offset-2">
                {children}
            </FileLink>
        );
    }

    return <ExternalLink href={href}>{children}</ExternalLink>;
}

function ExternalLink({ href, children }: { href?: string; children?: ReactNode }) {
    return (
        <a href={href} target="_blank" rel="noreferrer">
            {children}
        </a>
    );
}

/*
 * The path on the host's machine an image target names, or null for a URL and for a relative path
 * nobody gave a folder for. react-markdown has already emptied a target of a scheme it distrusts.
 */
function localImagePath(src: string, cwd: string | null): string | null {
    if (src === '' || /^[a-z][a-z0-9+.-]*:/i.test(src)) {
        return null;
    }

    const target = hrefPath(src);

    if (target.startsWith('/')) {
        return target;
    }

    if (cwd === null) {
        return null;
    }

    return `${cwd.replace(/\/+$/, '')}/${target.replace(/^\.\//, '')}`;
}

/* A markdown image, which only the host can read when it names a file on its machine. */
function MarkdownImage({ src, alt }: { src?: string; alt?: string }) {
    const { MarkdownImage: HostImage } = useChatHost();
    const cwd = useFileLinkCwd();
    const path = typeof src === 'string' ? localImagePath(src, cwd) : null;

    if (HostImage === undefined || path === null) {
        return <DisplayImage src={src} alt={alt} />;
    }

    return <HostImage path={path} alt={alt ?? ''} />;
}

function PlainImage({ src, alt }: { src?: string; alt?: string }) {
    return <DisplayImage src={src} alt={alt} />;
}

function MarkdownCode({ className, children, plain = false }: { className?: string; children?: ReactNode; plain?: boolean }) {
    const block = useContext(BlockCodeContext);
    const { renderCodeFence } = useChatHost();
    const text = String(children ?? '');

    if (block) {
        const lang = languageOf(className);
        const code = text.replace(/\n$/, '');

        return renderCodeFence?.(lang, code) ?? (lang === 'mermaid' ? <MermaidDiagram code={code} /> : <CodeBlock code={code} lang={lang} />);
    }

    return plain ? <PlainCode text={text} /> : <InlineCode text={text} />;
}

const components = {
    pre({ children }: { children?: ReactNode }) {
        return <BlockCodeContext.Provider value={true}>{children}</BlockCodeContext.Provider>;
    },
    code: MarkdownCode,
    a({ href, children }: { href?: string; children?: ReactNode }) {
        return <MarkdownLink href={href}>{children}</MarkdownLink>;
    },
    img: MarkdownImage,
    table({ children }: { children?: ReactNode }) {
        // A table wider than the column scrolls on its own instead of pushing the thread sideways.
        return (
            <ScrollArea axis="x" className="chat-table">
                <table>{children}</table>
            </ScrollArea>
        );
    }
};

/* For text from outside this machine, where a path in inline code is not a file anybody meant to open here. */
const plainComponents = {
    ...components,
    code({ className, children }: { className?: string; children?: ReactNode }) {
        return (
            <MarkdownCode className={className} plain>
                {children}
            </MarkdownCode>
        );
    },
    a: ExternalLink,
    img: PlainImage
};

// A reply sits under the heading of its message, an `h3`, so its own headings start one level below
// that. Only `aria-level` moves. The tag stays, since the styles and a copy of the thread read it.
const REPLY_HEADING_OFFSET = 3;

function replyHeading(level: 1 | 2 | 3 | 4 | 5 | 6) {
    const Tag = `h${level}` as const;

    return function ReplyHeading({ children }: { children?: ReactNode }) {
        return <Tag aria-level={Math.min(6, level + REPLY_HEADING_OFFSET)}>{children}</Tag>;
    };
}

const replyComponents = {
    ...components,
    code: ReplyCode,
    [CHIP_TAG]: ChipSpan,
    h1: replyHeading(1),
    h2: replyHeading(2),
    h3: replyHeading(3),
    h4: replyHeading(4),
    h5: replyHeading(5),
    h6: replyHeading(6)
};

function ReplyCode({ className, children, node }: { className?: string; children?: ReactNode } & ExtraProps) {
    const reply = useContext(ShellCodeBlockReplyContext);
    const block = useContext(BlockCodeContext);
    const { renderCodeFence, renderShellCodeBlock } = useChatHost();
    const properties = node?.properties;
    const language = properties?.['data-shell-language'];
    const code = properties?.['data-shell-code'];

    const shell: ShellFence | null =
        (language === 'sh' || language === 'bash' || language === 'zsh') && typeof code === 'string'
            ? { language, code, closed: properties?.['data-shell-closed'] === true }
            : null;

    const text = String(children ?? '');

    if (block) {
        const lang = languageOf(className);
        const body = text.replace(/\n$/, '');
        const drawn = renderCodeFence?.(lang, body);

        if (drawn !== undefined && drawn !== null) {
            return drawn;
        }

        if (lang === 'mermaid') {
            return <MermaidDiagram code={body} />;
        }

        return <CodeBlock code={body} lang={lang} actions={shellCodeBlockActions(reply, shell, renderShellCodeBlock)} />;
    }

    return <InlineCode text={text} />;
}

/* A picked file, skill or reference in a sent message. The glyph stands in for the sigil the text still carries. */
function Chip({ kind, value }: { kind: string; value: string }) {
    if (kind === 'reference') {
        return <ReferenceChip id={value} />;
    }

    if (kind === 'model' || kind === 'account') {
        return <NamedChip kind={kind} value={value} />;
    }

    if (kind === 'skill') {
        return <SkillChip name={value} />;
    }

    return (
        // The path is what the thread's menu opens in the preview from here.
        <TokenChip
            kind="mention"
            value={value}
            sigil="@"
            icon={<FileIcon path={value} size={14} className={TOKEN_ICON} />}
            label={value}
            tone={MENTION_TONE}
            data-file-path={value}
            data-file-directory={/[\\/]$/.test(value)}
        />
    );
}

/* A host's own skill shows its title under the host's mark, while a selection still copies `$name`. */
function SkillChip({ name }: { name: string }) {
    const host = useContext(ReferenceLookupContext).skills?.find((skill) => skill.name === name);

    if (host !== undefined) {
        return (
            <TokenChip
                kind="skill"
                value={name}
                sigil="$"
                icon={<MarkGlyph mark={host.icon} size={14} decorative className={clsx(TOKEN_ICON, 'opacity-85')} />}
                label={host.title}
                spelled={host.title === name ? undefined : name}
                tone={SKILL_TONE}
            />
        );
    }

    return (
        <TokenChip
            kind="skill"
            value={name}
            sigil="$"
            icon={<Icon icon={Zap} size={14} className={clsx(TOKEN_ICON, 'opacity-85')} />}
            label={name}
            tone={SKILL_TONE}
        />
    );
}

type ChipSpanProps = ComponentProps<'span'> & ExtraProps & { 'data-chip'?: string; 'data-value'?: string };

/* A chip element the chip plugins emitted, rendered as a styled span chip. */
function ChipSpan({ children, node: _node, 'data-chip': chip, 'data-value': value, ...rest }: ChipSpanProps) {
    if (chip === undefined || value === undefined) {
        return <span {...rest}>{children}</span>;
    }

    return <Chip kind={chip} value={value} />;
}

// Module constants, so a render never hands react-markdown a fresh array and makes it parse again.
const PLUGINS = [remarkGfm];
const REPLY_PLUGINS = [remarkGfm, remarkShellCodeBlocks];
const PLUGINS_WITH_BREAKS = [remarkGfm, remarkBreaks];
const MESSAGE_PLUGINS = [remarkGfm, remarkHtmlAsText, remarkBreaks];
const FADE_PLUGINS = [rehypeFadeWords];
const NO_PLUGINS: typeof FADE_PLUGINS = [];

// What a named reference starts with in the text of a reply: the `#` itself, or the entity markdown reads as one.
const MAY_NAME = /#|&num;/;

const namesKeys = new WeakMap<readonly ReferenceToken[], string>();

/* What of the named references the chip plugin reads, as the part of a cache key it decides. */
function namesKey(items: readonly ReferenceToken[]): string {
    let key = namesKeys.get(items);

    if (key === undefined) {
        key = items.map((item) => `${item.id}\u0001${item.name}`).join('\u0002');
        namesKeys.set(items, key);
    }

    return key;
}

/* One block of a reply. It renders no element of its own, so prose keeps its first and last margins. */
const ReplyBlock = memo(function ReplyBlock({ text, fade, open }: { text: string; fade: boolean; open: boolean }) {
    const { items, referenced } = useContext(ReferenceLookupContext);
    // A block that spells no `#` reads the same under any names, so it leaves them out and every thread that shows it shares one parse.
    const spelled = items.length > 0 && MAY_NAME.test(text);
    // Chips first, so the fade wraps the words around a chip and never cuts a name in two.
    const named: NamedReferenceOptions = { items, referenced };

    const rehypePlugins: Options['rehypePlugins'] = spelled
        ? [[rehypeNamedReferences, named], ...(fade ? FADE_PLUGINS : [])]
        : fade
          ? FADE_PLUGINS
          : NO_PLUGINS;

    // A block that fades is one being written, which no other mount of the thread draws again.
    const variant = fade ? null : spelled ? `reply\u0003${namesKey(items)}\u0003${(referenced ?? []).join('\u0002')}` : 'reply';

    return (
        // A context rather than a second set of components. A component that changed would mount the
        // code block again the moment its fence closes, and it would lose the lines it already has.
        <CodeStreamingContext.Provider value={open}>
            {parseMarkdown(variant, { remarkPlugins: REPLY_PLUGINS, rehypePlugins, components: replyComponents, children: text })}
        </CodeStreamingContext.Provider>
    );
});

/*
 * A code fence at the top level of a reply, drawn as markdown draws it but without parsing, so a word
 * added to a long fence costs no more than one added to a short one. It is the same tree whether the
 * fence is open or closed, so closing it keeps the lines its code block already has.
 */
const ReplyFence = memo(function ReplyFence({ info, body, source, open }: { info: string; body: string; source: string; open: boolean }) {
    const reply = useContext(ShellCodeBlockReplyContext);
    const { renderCodeFence, renderShellCodeBlock } = useChatHost();
    // The class markdown gives the code, read back the way a parsed fence's is.
    const lang = languageOf(`language-${info.split(/[ \t]/, 1)[0]}`);
    const shell = reply === null ? null : shellFence(source);
    // The host gets a fence only once it closed, so it never draws a body that is still being written.
    const drawn = open ? null : renderCodeFence?.(lang, body);

    if (drawn !== undefined && drawn !== null) {
        return drawn;
    }

    return (
        <CodeStreamingContext.Provider value={open}>
            {lang === 'mermaid' ? (
                <MermaidDiagram code={body} />
            ) : (
                <CodeBlock code={body} lang={lang} actions={shellCodeBlockActions(reply, shell, renderShellCodeBlock)} />
            )}
        </CodeStreamingContext.Provider>
    );
});

/*
 * A reply in a chat thread, parsed a block at a time so a delta only parses the block that grows,
 * and a code fence at the top level not at all. While it streams every new word fades in, and a fence
 * that has not closed yet is highlighted a line at a time as it grows. `arriving` fades in each block
 * as it is added instead, for a reply that is shown a block at a time.
 */
export const ReplyMarkdown = memo(function ReplyMarkdown({
    text,
    streaming,
    arriving = false,
    reply
}: {
    text: string;
    streaming: boolean;
    arriving?: boolean;
    reply?: ShellCodeBlockReply;
}) {
    const [split] = useState(createMarkdownBlockSplitter);
    const blocks = split(text);
    // Words that faded in keep their spans once the reveal is over. Taking them away would parse every
    // block again in one frame, for a page that looks the same, since the last fade has ended by then.
    const [faded, setFaded] = useState(streaming);

    if (streaming && !faded) {
        setFaded(true);
    }

    return (
        <div
            className="chat-markdown prose prose-sm max-w-none text-sm"
            data-arriving={arriving || undefined}
            data-faded-in={(faded && !streaming) || undefined}
        >
            {/* A context, so the reply ending reaches its shell fences without drawing every block again. */}
            <ShellCodeBlockReplyContext.Provider value={reply ?? null}>
                {blocks.map((block, index) =>
                    // Blocks only ever grow at the end, so the place of a block is a stable key.
                    block.fence !== undefined ? (
                        <ReplyFence
                            key={index}
                            info={block.fence.info}
                            body={block.fence.body}
                            source={block.fence.source}
                            open={streaming && !block.fence.closed}
                        />
                    ) : (
                        <ReplyBlock key={index} text={block.text} fade={streaming || faded} open={streaming && block.openFence} />
                    )
                )}
            </ShellCodeBlockReplyContext.Provider>
        </div>
    );
});

/*
 * A message a person sent. Enter meant a line break, a tag typed without backticks stays the text
 * it was, and the files, skills and references picked in the composer are chips again.
 */
export const MessageMarkdown = memo(function MessageMarkdown({
    text,
    mentions,
    skills,
    references
}: {
    text: string;
    mentions?: string[];
    skills?: string[];
    references?: readonly ReferenceToken[];
}) {
    const chips: ChipOptions = { mentions, skills, references };
    const rehypePlugins: [typeof rehypeChips, ChipOptions][] = [[rehypeChips, chips]];

    return (
        <div className="chat-markdown prose prose-sm max-w-none text-sm">
            {parseMarkdown(`message\u0003${JSON.stringify(chips)}`, {
                remarkPlugins: MESSAGE_PLUGINS,
                rehypePlugins,
                components: replyComponents,
                children: text
            })}
        </div>
    );
});

/*
 * `breaks` is for person-authored notes; applying it to CLI markdown would change its layout. `muted`
 * sets the text a step back, for what stands beside an answer rather than being one. `growing` is for
 * a text still being written: each of its lengths would take a place in the cache of parsed texts
 * and push a finished one out.
 */
export const Markdown = memo(function Markdown({
    text,
    breaks = false,
    fileLinks = true,
    muted = false,
    growing = false,
    rehypePlugins,
    componentOverrides
}: {
    text: string;
    breaks?: boolean;
    fileLinks?: boolean;
    muted?: boolean;
    growing?: boolean;
    rehypePlugins?: Options['rehypePlugins'];
    componentOverrides?: Components;
}) {
    const renderComponents = { ...(fileLinks ? components : plainComponents), ...componentOverrides };
    // Plugins and components a caller hands in have no name to key a parsed tree on.
    const variant = !growing && rehypePlugins === undefined && componentOverrides === undefined ? `markdown\u0003${breaks}\u0003${fileLinks}` : null;

    return (
        <div className="chat-markdown prose prose-sm max-w-none text-sm" data-muted={muted || undefined}>
            {parseMarkdown(variant, { remarkPlugins: breaks ? PLUGINS_WITH_BREAKS : PLUGINS, rehypePlugins, components: renderComponents, children: text })}
        </div>
    );
});
