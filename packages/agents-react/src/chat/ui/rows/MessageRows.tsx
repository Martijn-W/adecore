import type {
    ChatApprovalItem,
    ChatAttachment,
    ChatAssistantItem,
    ChatNoteMessage,
    ChatQuestionItem,
    ChatSecretItem,
    ChatThinkingItem,
    ChatToolItem,
    ChatUiChoiceOrigin,
    ChatUserItem,
    ModelSelection
} from '@adecore/agent-contracts';
import { WAITING_NOTE_PREFIX } from '@adecore/agent-contracts';
import { Button, Icon, IconButton, MiddleTruncate, Tooltip, useTickingText } from '@adecore/ui';
import { formatAgo, formatElapsedShort, formatMoment, formatTokens } from '@adecore/ui/format';
import clsx from 'clsx';
import {
    ArrowUpRight,
    Bot,
    Brain,
    ChevronDown,
    CircleAlert,
    CircleCheck,
    CircleMinus,
    CircleX,
    Clock,
    Download,
    ExternalLink,
    File,
    FolderDown,
    Info,
    MessageCircleQuestionMark,
    Reply,
    Send,
    SquareTerminal,
    TriangleAlert
} from 'lucide-react';
import { useContext, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { CliMark } from '../../../agents/AgentModelLabel';
import { useChatHost, type CommandLookSent, type ReplyAuthor } from '../../../host/host';
import { useHostAttachmentUrl, useHostChatPlace, useHostReplyAuthor, useHostStreaming, useHostUnknownItemWords } from '../../../host/host-hooks';
import { useChatScope } from '../../../scope';
import { useChatRow, useCurrentItem } from '../../../state/chats';
import { useProviders } from '../../../state/providers';
import { useChatActions } from '../../actions';
import { fileBadge, formatBytes, isImageAttachment } from '../../attachments';
import { referenceTokens } from '../../chat-references';
import { selectionSwitchText } from '../../logic/selection-switch';
import { thoughtLine, thoughtPreview } from '../../logic/thought';
import { threadMenuActions, type ThreadMenuAction } from '../../logic/thread-menu-actions';
import { toolStartedAt, toolSummary, toolSummaryIsPath } from '../../logic/tools';
import { presentReferences } from '../../mentions';
import { splitQuote } from '../../quote';
import { useStopTask } from '../../stop-task';
import { jumpToTimelineItem } from '../../timeline-scroll';
import { copySelectionWithChips } from '../chip-clipboard';
import { REFERENCE_TONE, TOKEN_IN_MESSAGE } from '../chips';
import { FadingWords } from '../FadingWords';
import { useOpenForFind } from '../find-reveal';
import { ROW_GUTTER } from '../icons';
import { ImageGroup, ImageThumb } from '../ImageView';
import { UiReply } from '../intelligent-ui/UiReply';
import { Markdown, MessageMarkdown, ReplyMarkdown } from '../Markdown';
import { createMarkdownBlockSplitter, settledBlocksText } from '../markdown-blocks';
import { ReferenceLookupContext } from '../reference-lookup';
import { ReferenceChip } from '../ReferenceChip';
import { WHOLE_FADE_CLASS } from '../rehype-fade';
import { ReplyContext, UiReplyNavigationContext } from '../reply-context';
import { useRevealedText } from '../reveal';
import { useReferenceLookup } from '../thread-references';
import { RunningFor, ToolBody } from './WorkRows';

// A long prompt folds so the answer stays in view; the reader can open it.
const USER_FOLD_LINES = 8;
const USER_FOLD_CHARS = 600;

/* A folded user prompt fades out at the bottom instead of cutting a line in half. */
const FOLD = 'max-h-[10em] overflow-hidden [mask-image:linear-gradient(to_bottom,black_70%,transparent)]';

function useReplyAuthor(chatId: string) {
    const { id } = useChatScope();
    const context = useContext(ReplyContext);
    const author = useHostReplyAuthor(id, context?.chatId ?? chatId);

    return context !== null && context.chatId === undefined ? null : author;
}

/* What the host lets a person do with a file of a message, for the thread's menu. */
function useAttachmentMenu(chatId: string, attachment: ChatAttachment): ThreadMenuAction[] {
    const { t } = useTranslation('agent-chat');
    const { id } = useChatScope();
    const { open, saveToProject } = useChatHost().attachments;
    const menu: ThreadMenuAction[] = [];

    if (open !== undefined) {
        menu.push({
            id: 'image.open',
            group: 'open',
            label: t('generatedImage.open'),
            icon: ExternalLink,
            run: () => open(id, chatId, attachment.id, attachment.name)
        });
    }

    if (saveToProject !== undefined) {
        menu.push({
            id: 'image.save',
            group: 'open',
            label: t('generatedImage.save'),
            icon: FolderDown,
            // The host's dialog shows why a save failed.
            run: () => void saveToProject(id, chatId, attachment.id, attachment.name).catch(() => undefined)
        });
    }

    return menu;
}

/*
 * A file attached to a message that is not a picture. `download` is what saves a blob URL: the shell
 * hands a link that opens a window to the system browser, which cannot reach a blob of this page.
 */
function AttachmentLink({ chatId, attachment }: { chatId: string; attachment: ChatAttachment }) {
    const { t } = useTranslation('agent-chat');
    const { id } = useChatScope();
    const { url } = useHostAttachmentUrl(id, chatId, attachment.id);
    const badge = fileBadge(attachment.name);
    const link = useRef<HTMLAnchorElement>(null);
    const menu = useAttachmentMenu(chatId, attachment);

    const download: ThreadMenuAction = {
        id: 'attachment.download',
        group: 'open',
        label: t('timeline.menu.download'),
        icon: Download,
        disabled: url === null,
        run: () => link.current?.click()
    };

    return (
        // The link's own padding is part of it, so the menu's actions hang on a box around it that draws nothing.
        <span ref={threadMenuActions([...menu, download])} className="contents">
            <Tooltip label={attachment.name}>
                <a
                    ref={link}
                    href={url ?? undefined}
                    download={attachment.name}
                    target="_blank"
                    rel="noreferrer"
                    aria-disabled={url === null}
                    className="flex h-28 w-36 flex-col rounded-xl border border-border bg-surface-raised bg-clip-padding p-2.5 text-left hover:bg-surface-hover-edged"
                >
                    <span className="flex h-6 min-w-6 items-center justify-center self-start rounded-md border border-border px-1.5 text-xs font-medium text-text-muted">
                        {badge ?? <Icon icon={File} size={12} />}
                    </span>
                    <span className="mt-auto line-clamp-2 text-xs break-all text-text">{attachment.name}</span>
                    <span className="text-xs text-text-faint">{formatBytes(attachment.size)}</span>
                </a>
            </Tooltip>
        </span>
    );
}

function AttachmentThumb({ chatId, attachment }: { chatId: string; attachment: ChatAttachment }) {
    const { id } = useChatScope();
    const source = useHostAttachmentUrl(id, chatId, attachment.id);
    const menu = useAttachmentMenu(chatId, attachment);

    return <ImageThumb source={source} alt={attachment.name} className="max-h-32 max-w-48 object-cover" menu={menu} />;
}

export function UserRow({ chatId, item }: { chatId: string; item: ChatUserItem }) {
    const { t } = useTranslation('agent-chat');
    const [open, setOpen] = useState(false);
    const long = item.text.split('\n').length > USER_FOLD_LINES || item.text.length > USER_FOLD_CHARS;
    const attachments = item.attachments ?? [];
    const [missing, setMissing] = useState(false);
    const { keyOf } = useChatScope();
    const lookup = useReferenceLookup(chatId);
    const referenced = [...(item.chats ?? []), ...(item.references ?? [])];
    const references = referenceTokens(referenced, lookup.items);
    // A chat attached before `#` existed, or a view renamed or gone since, is not in the text; it stands beside it.
    const placed = presentReferences(item.text, referenced, references);
    const beside = referenced.filter((id) => !placed.includes(id));
    useOpenForFind(item.id, 'text', setOpen);
    // A quote only leads somewhere when the message still opens with the blockquote it was sent with.
    const quoted = item.quoteSource === undefined ? null : splitQuote(item.text);
    const source = item.quoteSource?.itemId;

    function goToSource(): void {
        if (source !== undefined) {
            setMissing(false);
            jumpToTimelineItem(keyOf(chatId), source, { flash: true, onMissing: () => setMissing(true) });
        }
    }

    return (
        <ReferenceLookupContext value={lookup}>
            <div data-find-item={item.id} className="flex flex-col items-end" onCopy={(e) => copySelectionWithChips(e.nativeEvent)}>
                <MessageHeading>{t('rows.user.heading')}</MessageHeading>
                {attachments.length > 0 && (
                    <div className="mb-1.5 flex max-w-[80%] flex-wrap justify-end gap-1.5">
                        <ImageGroup>
                            {attachments.map((attachment) =>
                                isImageAttachment(attachment.mime) ? (
                                    <AttachmentThumb key={attachment.id} chatId={chatId} attachment={attachment} />
                                ) : (
                                    <AttachmentLink key={attachment.id} chatId={chatId} attachment={attachment} />
                                )
                            )}
                        </ImageGroup>
                    </div>
                )}
                {beside.length > 0 && (
                    <div className="mb-1.5 flex max-w-[80%] flex-wrap justify-end gap-1.5">
                        {beside.map((id) => (
                            <ReferenceChip key={id} id={id} />
                        ))}
                    </div>
                )}
                {item.uiChoice !== undefined && <ChoiceLine chatId={chatId} choice={item.uiChoice} />}
                {item.text !== '' && (
                    <div className="relative max-w-[80%] rounded-2xl bg-surface-active px-3.5 py-2.5 text-sm wrap-anywhere text-text select-text">
                        <div data-find-field="text" className={clsx(long && !open && FOLD)}>
                            {quoted !== null && source !== undefined ? (
                                <>
                                    {/* A div, since the quote is block markdown and a button holds none. */}
                                    <Tooltip label={t('composer.quote.goToSource')}>
                                        <div
                                            role="button"
                                            tabIndex={0}
                                            className="mb-2 cursor-pointer rounded-sm border-l-2 border-border-strong pl-2.5 text-text-muted hover:bg-text/5 hover:text-text focus-visible:outline-2 focus-visible:outline-accent-on-surface"
                                            onClick={goToSource}
                                            onKeyDown={(e) => {
                                                if (e.key === 'Enter' || e.key === ' ') {
                                                    e.preventDefault();
                                                    goToSource();
                                                }
                                            }}
                                        >
                                            <MessageMarkdown text={quoted.quote} />
                                        </div>
                                    </Tooltip>
                                    {missing && <div className="mb-2 text-xs text-text-faint">{t('rows.user.quoteGone')}</div>}
                                    {quoted.rest !== '' && (
                                        <MessageMarkdown text={quoted.rest} mentions={item.mentions} skills={item.skills} references={references} />
                                    )}
                                </>
                            ) : (
                                <MessageMarkdown text={item.text} mentions={item.mentions} skills={item.skills} references={references} />
                            )}
                        </div>
                        {long && (
                            <button className="mt-1 flex items-center gap-1 text-xs text-text-muted hover:text-text" onClick={() => setOpen((o) => !o)}>
                                <Icon icon={ChevronDown} size={12} className={clsx('transition-transform', open && 'rotate-180')} />{' '}
                                {open ? t('rows.user.showLess') : t('rows.user.showAll')}
                            </button>
                        )}
                    </div>
                )}
            </div>
        </ReferenceLookupContext>
    );
}

/*
 * A message another node sent the chat: a bubble like a person's, under a chip that names and opens the sender,
 * but on the left, since the person did not write it.
 */
export function SentMessageRow({ chatId, id, message }: { chatId: string; id: string; message: ChatNoteMessage }) {
    const { t } = useTranslation('agent-chat');
    const lookup = useReferenceLookup(chatId);

    return (
        <ReferenceLookupContext value={lookup}>
            <SaidMessage
                id={id}
                heading={t('rows.message.heading', { name: message.title || t('rows.message.unnamed') })}
                chip={<ReferenceChip id={message.from} lastName={message.title} />}
                text={message.text}
            />
            {message.limited === true && message.state === 'waiting' ? (
                <LimitedMessageState chatId={chatId} />
            ) : (
                message.state !== undefined && <div className="mt-1 text-xs text-text-muted">{t(`rows.message.${message.state}`)}</div>
            )}
        </ReferenceLookupContext>
    );
}

/*
 * A message that waits because messages opened all the turns they may in this chat this hour. A person
 * hands it over with a prompt of their own, whose turn takes every waiting message in its preamble.
 */
function LimitedMessageState({ chatId }: { chatId: string }) {
    const { t } = useTranslation('agent-chat');
    const { send } = useChatActions();
    const host = useChatHost();
    const [sending, setSending] = useState(false);

    const deliver = (): void => {
        if (send === undefined) {
            return;
        }

        setSending(true);
        send(chatId, t('rows.message.deliverPrompt'))
            .catch((error: unknown) => {
                host.notify({
                    kind: 'error',
                    title: t('rows.message.deliverFailed'),
                    description: error instanceof Error ? error.message : t('subagents.noAnswer')
                });
            })
            .finally(() => setSending(false));
    };

    return (
        <div className="mt-1 flex items-center gap-2 text-xs text-text-muted">
            <span>{t('rows.message.limited')}</span>
            {send !== undefined && (
                <Button size="xs" variant="secondary" disabled={sending} onClick={deliver}>
                    {t('rows.message.deliverNow')}
                </Button>
            )}
        </div>
    );
}

/*
 * A message this chat's agent sent another node: said by the agent, so outlined rather than filled like what is
 * said to it, under a chip that names and opens where it went, with how it went and its call below.
 */
export function SentByAgentRow({ chatId, id, tool, sent }: { chatId: string; id: string; tool: ChatToolItem; sent: CommandLookSent }) {
    const { t } = useTranslation('agent-chat');
    const lookup = useReferenceLookup(chatId);
    const [open, setOpen] = useState(false);
    const name = sent.title || t('rows.message.unnamed');
    const status = t(`rows.sent.${sent.state}`);

    return (
        <ReferenceLookupContext value={lookup}>
            <SaidMessage
                id={id}
                heading={t('rows.sent.heading', { name })}
                chip={
                    <span className="flex items-center gap-1.5 text-xs text-text-muted">
                        <Icon icon={Send} size={12} />
                        {t('rows.sent.to')}
                        <ReferenceChip id={sent.to} lastName={sent.title ?? ''} goneHint={sent.hint ?? sent.to} />
                    </span>
                }
                text={sent.text}
                outlined
                dimmed={sent.state === 'failed'}
            />
            <div className="mt-1 flex items-center gap-1.5 text-xs text-text-muted">
                <span>{sent.reason === undefined ? status : `${status} · ${sent.reason}`}</span>
                {sent.state === 'sending' && <RunningFor startedAt={toolStartedAt(tool)} />}
                <IconButton
                    icon={SquareTerminal}
                    size="sm"
                    label={t(open ? 'rows.sent.hideCall' : 'rows.sent.showCall')}
                    onClick={() => setOpen((was) => !was)}
                />
            </div>
            {open && <ToolBody tool={tool} chatId={chatId} />}
        </ReferenceLookupContext>
    );
}

/* What the host told the agent in front of a prompt, said under the host's own name, which the text no longer has to lead with. */
function HostSaidRow({ id, text, author }: { id: string; text: string; author: ReplyAuthor }) {
    const { t } = useTranslation('agent-chat');
    const prefix = `${author.name}: `;
    const words = text
        .split('\n\n')
        .map((part) => (part.startsWith(prefix) ? part.slice(prefix.length) : part))
        .join('\n\n');

    return (
        <SaidMessage
            id={id}
            heading={t('rows.message.heading', { name: author.name })}
            chip={
                <span className={clsx(TOKEN_IN_MESSAGE, REFERENCE_TONE, 'inline-flex items-center gap-1')}>
                    {author.mark}
                    {author.name}
                </span>
            }
            text={words}
        />
    );
}

/* A message the person did not write: a bubble on the left, quieter than theirs, under a chip of who said it. A long one folds. */
function SaidMessage({
    id,
    heading,
    chip,
    text,
    outlined = false,
    dimmed = false
}: {
    id: string;
    heading: string;
    chip: ReactNode;
    text: string;
    outlined?: boolean;
    dimmed?: boolean;
}) {
    const { t } = useTranslation('agent-chat');
    const [open, setOpen] = useState(false);
    const long = text.split('\n').length > USER_FOLD_LINES || text.length > USER_FOLD_CHARS;
    useOpenForFind(id, 'text', setOpen);

    return (
        <div data-find-item={id} className="flex flex-col items-start">
            <MessageHeading>{heading}</MessageHeading>
            <div className="mb-1.5 flex max-w-[80%]">{chip}</div>
            <div
                className={clsx(
                    'relative max-w-[80%] rounded-2xl px-3.5 py-2.5 text-sm wrap-anywhere text-text select-text',
                    outlined ? 'border border-border' : 'bg-surface-hover',
                    dimmed && 'opacity-60'
                )}
            >
                <div data-find-field="text" className={clsx(long && !open && FOLD)}>
                    <MessageMarkdown text={text} />
                </div>
                {long && (
                    <button className="mt-1 flex items-center gap-1 text-xs text-text-muted hover:text-text" onClick={() => setOpen((o) => !o)}>
                        <Icon icon={ChevronDown} size={12} className={clsx('transition-transform', open && 'rotate-180')} />{' '}
                        {open ? t('rows.user.showLess') : t('rows.user.showAll')}
                    </button>
                )}
            </div>
        </div>
    );
}

/*
 * The choice a message answers. The label stays out of the message, which holds exactly what the agent
 * read, and out of a copied selection; a screen reader hears it between the heading and the message.
 */
function ChoiceLine({ chatId, choice }: { chatId: string; choice: ChatUiChoiceOrigin }) {
    const { t } = useTranslation('agent-chat');
    const inherited = useContext(UiReplyNavigationContext);
    const navigation = inherited?.chatId === chatId ? inherited : null;
    const Tag = navigation ? 'button' : 'div';

    return (
        <Tag
            type={navigation ? 'button' : undefined}
            onClick={navigation ? () => navigation.reveal(choice) : undefined}
            className={clsx(
                'mb-1 flex max-w-[80%] items-start gap-1.5 px-1 text-left text-xs text-text-muted select-none',
                navigation && 'rounded-md hover:text-text focus-visible:outline-2 focus-visible:outline-accent-on-surface'
            )}
        >
            <Icon icon={Reply} size={12} className="mt-1 shrink-0" />
            <span className="min-w-0 wrap-anywhere">
                {choice.older
                    ? t('blocks.choseOlder', { label: choice.label, time: formatMoment(choice.sourceAt) })
                    : t('blocks.chose', { label: choice.label })}
            </span>
        </Tag>
    );
}

/*
 * Who wrote a message, for a screen reader only: one heading per message is what lets VoiceOver's
 * rotor walk a thread from message to message. `select-none`, so a selection copied across two
 * messages does not pick the names up.
 */
function MessageHeading({ children }: { children: ReactNode }) {
    return <h3 className="sr-only select-none">{children}</h3>;
}

/* The report a subagent handed back, drawn as a reply under a label of its own. */
export function ReportRow({ id, text }: { id: string; text: string }) {
    const { t } = useTranslation('agent-chat');

    return (
        <div data-find-item={id} className="-mx-1 px-1 pb-2">
            <MessageHeading>{t('rows.report.heading')}</MessageHeading>
            <div aria-hidden className="mb-1 text-xs font-medium text-text-faint select-none">
                {t('rows.report.heading')}
            </div>
            <div data-find-field="text" data-quote-answer className="contents">
                <ReplyMarkdown text={text} streaming={false} />
            </div>
        </div>
    );
}

/* The heading of a reply, named after its author when the host names one and after the agent the chat runs otherwise. */
function ReplyHeading({ chatId }: { chatId: string }) {
    const { t } = useTranslation('agent-chat');
    const context = useContext(ReplyContext);
    const author = useReplyAuthor(chatId);
    const kind = useChatRow(chatId, (row) => row?.info.provider);
    const name = useProviders((s) => s.providers.find((provider) => provider.kind === (context?.provider ?? kind))?.name);

    return <MessageHeading>{author?.name ?? name ?? t('rows.reply.agent')}</MessageHeading>;
}

/*
 * The line over a reply with who wrote it and how long ago, when the host names its author. A screen
 * reader hears the name from the reply's own heading, so this line is for the eye only.
 */
export function ReplyHeader({ chatId, at }: { chatId: string; at: number | null }) {
    const author = useReplyAuthor(chatId);

    if (author === null) {
        return null;
    }

    return (
        <div aria-hidden className="mb-1 flex h-6 items-center gap-2 text-sm font-medium text-text select-none">
            {author.mark}
            <span className="min-w-0 truncate">{author.name}</span>
            {at !== null && <ReplyAge at={at} />}
        </div>
    );
}

function ReplyAge({ at }: { at: number }) {
    const ref = useTickingText(() => formatAgo(Date.now() - at), 30_000);

    return <span ref={ref} className="shrink-0 font-normal text-text-faint" />;
}

/* The line that stands where the next words will land; a component, so the word is read at render and not at import. */
function Writing() {
    const { t } = useTranslation('agent-chat');

    return <span className="chat-live-text text-sm">{t('rows.reply.writing')}</span>;
}

type StreamingMode = ReturnType<typeof useHostStreaming>;

function useAssistantItem(chatId: string, derived: ChatAssistantItem, mode: StreamingMode): ChatAssistantItem {
    return useChatRow(chatId, (row) => {
        const current = row?.items[derived.id];

        if (current?.kind !== 'assistant') {
            return derived;
        }

        if (!current.streaming || mode === 'blocks') {
            return current;
        }

        if (mode === 'words' && current.ui?.length && !current.parentToolUseId) {
            return current;
        }

        const structural = row?.structure[derived.id];

        if (structural?.kind === 'assistant' && structural.streaming && (mode === 'whole' || (structural.text === '') === (current.text === ''))) {
            return structural;
        }

        return current;
    });
}

function useThinkingItem(chatId: string, derived: ChatThinkingItem, mode: StreamingMode, open: boolean): ChatThinkingItem {
    return useChatRow(chatId, (row) => {
        const current = row?.items[derived.id];

        if (current?.kind !== 'thinking') {
            return derived;
        }

        if (!current.streaming || mode === 'blocks' || (mode === 'whole' && open)) {
            return current;
        }

        const structural = row?.structure[derived.id];

        if (structural?.kind === 'thinking' && structural.streaming) {
            return structural;
        }

        return current;
    });
}

/*
 * A reply, streamed a word, a block or the whole of it at a time. Only a row that saw the reply being
 * written fades anything in: an old reply scrolled back into view just stands there.
 */
export function AssistantRow({ chatId, item: derived }: { chatId: string; item: ChatAssistantItem }) {
    const mode = useHostStreaming();
    const item = useAssistantItem(chatId, derived, mode);
    const lookup = useReferenceLookup(chatId);
    const scope = useChatScope();
    const context = useContext(ReplyContext);
    const reply = context === null && !item.parentToolUseId ? { scopeId: scope.id, chatId, itemId: item.id, streaming: item.streaming } : undefined;
    const [sawWriting] = useState(item.streaming);
    const [split] = useState(createMarkdownBlockSplitter);
    const live = mode === 'words' && item.streaming;
    const reveal = useRevealedText(item.text, live, scope.keyOf(chatId), item.id);

    if (item.ui?.length && !item.parentToolUseId && !(mode === 'whole' && item.streaming)) {
        return (
            <div data-find-item={item.id} className="-mx-1 px-1 pb-2">
                <ReplyHeading chatId={chatId} />
                <div data-find-field="text" data-quote-answer className="contents">
                    <UiReply
                        text={item.text}
                        blocks={item.ui}
                        answers={item.uiAnswers}
                        queries={item.uiQueries}
                        reply={reply}
                        context={{ scopeId: scope.id, chatId, itemId: item.id, phase: item.streaming ? 'streaming' : 'final' }}
                    />
                </div>
            </div>
        );
    }

    if (mode === 'blocks') {
        const settled = item.streaming ? settledBlocksText(item.text, split) : item.text;

        return (
            <div data-find-item={item.id} className="-mx-1 px-1 pb-2" onCopy={(e) => copySelectionWithChips(e.nativeEvent)}>
                <ReplyHeading chatId={chatId} />
                {settled !== '' && (
                    <div data-find-field="text" data-quote-answer className="contents">
                        <ReferenceLookupContext value={lookup}>
                            <ReplyMarkdown text={settled} streaming={false} arriving={sawWriting} reply={reply} />
                        </ReferenceLookupContext>
                    </div>
                )}
                {item.streaming && <Writing />}
            </div>
        );
    }

    if (mode === 'whole' && item.streaming) {
        return (
            <div className="-mx-1 px-1 pb-2">
                <ReplyHeading chatId={chatId} />
                <Writing />
            </div>
        );
    }

    return (
        <div
            data-find-item={item.id}
            className={clsx('-mx-1 px-1 pb-2', mode === 'whole' && sawWriting && WHOLE_FADE_CLASS)}
            onCopy={(e) => copySelectionWithChips(e.nativeEvent)}
        >
            <ReplyHeading chatId={chatId} />
            <div data-find-field="text" data-quote-answer className="contents">
                <ReferenceLookupContext value={lookup}>
                    <ReplyMarkdown text={reveal.text} streaming={reveal.active} reply={reply} />
                </ReferenceLookupContext>
            </div>
            {live && item.text === '' && <span className="inline-block h-3.5 w-1.5 animate-pulse rounded-sm bg-text-faint align-middle" />}
        </div>
    );
}

/*
 * What the model thought before it answered. It shimmers while it streams and folds itself away
 * once the answer starts, because the thought is worth a glance and rarely worth reading twice:
 * folded, it shows the heading it opens with or itself on one line, and opened, it reads as Markdown.
 */
export function ThinkingRow({ chatId, item: derived }: { chatId: string; item: ChatThinkingItem }) {
    const { t } = useTranslation('agent-chat');
    const mode = useHostStreaming();
    const [open, setOpen] = useState(false);
    const item = useThinkingItem(chatId, derived, mode, open);
    const scope = useChatScope();
    const [split] = useState(createMarkdownBlockSplitter);
    const reveal = useRevealedText(item.text, mode === 'words' && item.streaming, scope.keyOf(chatId), item.id);
    // A block at a time, the paragraphs of the thought that closed are shown as they land.
    const settled = mode === 'blocks' && item.streaming ? settledBlocksText(item.text, split) : null;
    // Whole, the thought stays behind "Thinking…" until it is done and then folds like any other.
    const shown = open || reveal.active || (settled !== null && settled !== '');
    const text = settled ?? reveal.text;
    const live = item.streaming && mode !== 'whole' ? thoughtLine(text) : '';
    const preview = item.streaming ? '' : thoughtPreview(item.text);
    const duration = formatElapsedShort((item.endedAt ?? item.createdAt) - item.createdAt);
    useOpenForFind(item.id, 'text', setOpen);

    return (
        <div data-find-item={item.id} className="-mx-1 px-1 pb-2">
            <button
                className="flex w-full min-w-0 items-center gap-2 text-left text-xs text-text-muted hover:text-text"
                disabled={item.streaming}
                aria-expanded={item.streaming ? undefined : open}
                onClick={() => setOpen((o) => !o)}
            >
                <span className={ROW_GUTTER}>
                    <Icon icon={Brain} size={12} />
                </span>
                {item.streaming ? (
                    <span className="chat-live-text min-w-0 truncate">{live || t('rows.thinking.live')}</span>
                ) : preview === '' ? (
                    <>
                        <span>{t(item.stopped ? 'rows.thinking.stoppedFor' : 'rows.thinking.thoughtFor', { duration })}</span>
                        <Icon icon={ChevronDown} size={12} className={clsx('shrink-0 transition-transform', open && 'rotate-180')} />
                    </>
                ) : (
                    <>
                        <span className="min-w-0 truncate">{open ? t('rows.thinking.thought') : preview}</span>
                        <span className="grow" />
                        <span className="shrink-0 text-text-faint tabular-nums">{item.stopped ? t('rows.thinking.stoppedAfter', { duration }) : duration}</span>
                        <Icon icon={ChevronDown} size={12} className={clsx('shrink-0 transition-transform', open && 'rotate-180')} />
                    </>
                )}
            </button>
            {shown && text !== '' && (
                <div data-find-field="text" className="mt-1 ml-1.75 border-l border-border pl-4 select-text">
                    {reveal.active ? (
                        <div className="text-sm whitespace-pre-wrap text-text-faint">
                            <FadingWords text={reveal.text} />
                        </div>
                    ) : (
                        <Markdown text={text} muted growing={item.streaming} />
                    )}
                </div>
            )}
        </div>
    );
}

/*
 * The latest thought of a running turn over the call it led to, as its heading or first sentence,
 * so what the model found stays in view while it checks it. Nothing while the thought has no line yet.
 */
export function LiveThoughtRow({ chatId, item: derived }: { chatId: string; item: ChatThinkingItem }) {
    const item = useCurrentItem(chatId, derived);
    const line = thoughtLine(item.text);

    if (line === '') {
        return null;
    }

    return (
        <div className="-mx-1 mb-0.5 flex min-h-7 items-start gap-2 px-1 py-1 text-xs text-text-muted">
            <span className={ROW_GUTTER}>
                <Icon icon={Brain} size={12} />
            </span>
            <span className="line-clamp-4 min-w-0 wrap-anywhere select-text">{line}</span>
        </div>
    );
}

const NOTE_ICON = {
    info: <Icon icon={Info} size={12} />,
    warning: <Icon icon={TriangleAlert} size={12} />,
    error: <Icon icon={CircleAlert} size={12} />
};

interface NoteRowProps {
    id: string;
    level: 'info' | 'warning' | 'error';
    text: string;
    from?: string;
    said?: true;

    /* The chat the note is in and the background task its message waits for, which the note offers to stop. */
    chatId?: string;
    stops?: string;
}

/*
 * A line from the machine in the thread. A note of more than one line (a summary a fork sent back)
 * shows its first line and folds the rest open as markdown; one that came from a fork leads to it.
 */
export function NoteRow({ id, level, text, from, said, chatId, stops }: NoteRowProps) {
    const { saidBy } = useChatHost();

    if (said && saidBy !== undefined) {
        return <HostSaidRow id={id} text={text} author={saidBy} />;
    }

    return <NoteLine id={id} level={level} text={text} from={from} chatId={chatId} stops={stops} />;
}

/* An item of a newer host this version cannot read: one muted line in its place, with nothing on it to act on. */
export function UnknownRow({ id, waits }: { id: string; waits: boolean }) {
    const { t } = useTranslation('agent-chat');
    const words = useHostUnknownItemWords();
    const text = waits ? (words?.request ?? t('rows.unknown.request')) : (words?.item ?? t('rows.unknown.item'));

    return (
        <div data-find-item={id} className="-mx-1 mb-0.5 flex min-h-7 items-start gap-2 px-1 py-1 text-xs text-text-faint">
            <span className={ROW_GUTTER}>{NOTE_ICON.info}</span>
            <span data-find-field="summary" className="min-w-0 flex-1 select-text">
                {text}
            </span>
        </div>
    );
}

function NoteLine({ id, level, text, from, chatId, stops }: Omit<NoteRowProps, 'said'>) {
    const { t } = useTranslation('agent-chat');
    const [open, setOpen] = useState(false);
    const breakAt = text.indexOf('\n');
    const head = breakAt === -1 ? text : text.slice(0, breakAt);
    const rest = breakAt === -1 ? '' : text.slice(breakAt + 1).trim();
    useOpenForFind(id, 'output', setOpen);

    return (
        <div
            data-find-item={id}
            className={clsx(
                '-mx-1 mb-0.5 flex min-h-7 items-start gap-2 px-1 py-1 text-xs',
                level === 'error' ? 'text-status-error' : level === 'warning' ? 'text-status-needs-you' : 'text-text-faint'
            )}
        >
            <span className={ROW_GUTTER}>{NOTE_ICON[level]}</span>
            <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-x-2">
                    <span data-find-field="summary" className="select-text">
                        {head}
                    </span>
                    {rest !== '' && (
                        <button className="text-text-muted hover:text-text" onClick={() => setOpen(!open)}>
                            {open ? t('rows.note.hide') : t('rows.note.show')}
                        </button>
                    )}
                    {from !== undefined && <OpenChatButton chatId={from} label={id.startsWith(WAITING_NOTE_PREFIX) ? 'openWaiting' : 'openFork'} />}
                    {chatId !== undefined && stops !== undefined && <StopTaskButton chatId={chatId} taskId={stops} />}
                </div>
                {open && rest !== '' && (
                    <div data-find-field="output" className="mt-1 text-text-muted select-text">
                        <MessageMarkdown text={rest} />
                    </div>
                )}
            </div>
        </div>
    );
}

/* Stop on a note about a message that waits for a background task, for as long as the chat runs that task. */
function StopTaskButton({ chatId, taskId }: { chatId: string; taskId: string }) {
    const { t } = useTranslation('agent-chat');
    const stop = useStopTask(chatId);
    const runs = useChatRow(chatId, (row) => row?.info.background?.some((task) => task.id === taskId) === true);

    if (!runs) {
        return null;
    }

    return (
        <button className="text-text-muted hover:text-text" onClick={() => stop(taskId)}>
            {t('activity.stop')}
        </button>
    );
}

/* "Open fork" on a note a fork sent, or "Open to answer" on one about a waiting child, while that chat is still in the project. */
function OpenChatButton({ chatId, label }: { chatId: string; label: 'openFork' | 'openWaiting' }) {
    const { t } = useTranslation('agent-chat');
    const place = useHostChatPlace(chatId);

    if (place.title === null) {
        return null;
    }

    return (
        <button className="text-text-muted hover:text-text" onClick={place.go}>
            {t(`rows.note.${label}`)}
        </button>
    );
}

/*
 * The header of a turn the agent started itself, in place of a message of the person. What the
 * sub-agent came back with lives on its own row, which the header opens when the CLI named it.
 */
export function AgentTurnRow({ label, wakeup = false, onOpen }: { label: string; wakeup?: boolean; onOpen?: () => void }) {
    const { t } = useTranslation('agent-chat');
    const line = 'mb-0.5 flex h-7 w-full items-center gap-2 text-left text-xs text-text-muted';

    // A header with nowhere to go is text to read and copy; one that opens a row is a button.
    const content = (
        <>
            <span className={ROW_GUTTER}>
                <Icon icon={wakeup ? Clock : Bot} size={12} />
            </span>
            <span className={clsx('min-w-0 truncate', onOpen === undefined && 'select-text')}>{label}</span>
        </>
    );

    if (onOpen === undefined) {
        return <div className={line}>{content}</div>;
    }

    return (
        <button
            ref={threadMenuActions([{ id: 'subagent.open', group: 'open', label: t('common.action.open'), icon: ArrowUpRight, run: onOpen }])}
            className={clsx(line, 'hover:text-text')}
            onClick={onOpen}
        >
            {content}
        </button>
    );
}

/* A dashed line, since what stands above it is still there for the reader but only a summary to the agent. */
export function CompactionRow({ preTokens, postTokens }: { preTokens: number | null; postTokens?: number }) {
    const { t } = useTranslation('agent-chat');

    // A size the CLI did not name is left out rather than guessed.
    const text = preTokens
        ? postTokens === undefined
            ? t('rows.compaction.from', { tokens: formatTokens(preTokens) })
            : t('rows.compaction.fromTo', { from: formatTokens(preTokens), to: formatTokens(postTokens) })
        : postTokens === undefined
          ? t('rows.compaction.plain')
          : t('rows.compaction.to', { tokens: formatTokens(postTokens) });

    return (
        <div className="flex items-center gap-3 pb-3 text-xs text-text-faint">
            <span className="grow border-t border-dashed border-border" />
            <Tooltip label={t('rows.compaction.summary')}>
                <span>{text}</span>
            </Tooltip>
            <span className="grow border-t border-dashed border-border" />
        </div>
    );
}

/* A solid line where the model or effort changed, so a reader can tell which answers came from which. */
export function SelectionSwitchRow({ chatId, from, to }: { chatId: string; from: ModelSelection; to: ModelSelection }) {
    const { t } = useTranslation('agent-chat');
    const provider = useChatRow(chatId, (row) => row?.info.provider);
    const models = useProviders((s) => s.providers.find((entry) => entry.kind === provider)?.models);
    const text = selectionSwitchText(from, to, models);

    if (text === null) {
        return null;
    }

    return (
        <div className="flex items-center gap-3 pb-3 text-xs text-text-faint">
            <span className="grow border-t border-border" />
            <Tooltip label={t('rows.selectionSwitch.summary')}>
                <span className="flex items-center gap-1.5">
                    {provider !== undefined && <CliMark kind={provider} size={12} />}
                    {t('rows.selectionSwitch.label', { from: text.from, to: text.to })}
                </span>
            </Tooltip>
            <span className="grow border-t border-border" />
        </div>
    );
}

const DECISION_ICON: Record<Exclude<ChatApprovalItem['decision'], 'pending'>, ReactNode> = {
    allow: <Icon icon={CircleCheck} size={12} className="text-positive" />,
    'allow-always': <Icon icon={CircleCheck} size={12} className="text-positive" />,
    deny: <Icon icon={CircleX} size={12} />,
    cancelled: <Icon icon={CircleX} size={12} />
};

/* The outcome of a permission request, one quiet line; the request itself lived on the composer. */
export function ApprovalHistoryRow({ item }: { item: ChatApprovalItem }) {
    const { t } = useTranslation('agent-chat');

    if (item.decision === 'pending') {
        return null;
    }

    return (
        <div className="-mx-1 mb-0.5 flex h-7 items-center gap-2 px-1 text-xs text-text-faint">
            <span className={clsx(ROW_GUTTER, item.decision === 'deny' && 'text-status-error')}>{DECISION_ICON[item.decision]}</span>
            <span className={clsx(item.decision === 'deny' && 'text-status-error')}>{t(`rows.approval.${item.decision}`)}</span>
            <span className="text-text-muted">{item.toolName}</span>
            <span className="min-w-0 truncate font-mono text-code">
                {toolSummaryIsPath(item.toolName, item.input) ? (
                    <MiddleTruncate text={toolSummary(item.toolName, item.input)} />
                ) : (
                    toolSummary(item.toolName, item.input)
                )}
            </span>
        </div>
    );
}

const SECRET_ICON: Record<ChatSecretItem['outcome'], ReactNode> = {
    saved: <Icon icon={CircleCheck} size={12} className="text-positive" />,
    declined: <Icon icon={CircleMinus} size={12} />,
    'timed-out': <Icon icon={Clock} size={12} />,
    cancelled: <Icon icon={CircleX} size={12} />
};

/* What became of a request for a secret, one quiet line; the card that asked for it lived elsewhere and the value is never here. */
export function SecretRow({ item }: { item: ChatSecretItem }) {
    const { t } = useTranslation('agent-chat');

    return (
        <div data-find-item={item.id} className="-mx-1 mb-0.5 flex h-7 items-center gap-2 px-1 text-xs text-text-faint">
            <span className={ROW_GUTTER}>{SECRET_ICON[item.outcome]}</span>
            <span data-find-field="summary" className="min-w-0 truncate select-text">
                <span className="text-text-muted">{item.label}</span> · {t(`rows.secret.${item.outcome}`)}
            </span>
        </div>
    );
}

export function QuestionHistoryRow({ item }: { item: ChatQuestionItem }) {
    const { t } = useTranslation('agent-chat');

    return (
        <div>
            {item.questions.map((question) => (
                <div key={question.id} className="-mx-1 mb-0.5 flex min-h-7 items-start gap-2 px-1 py-1 text-xs text-text-faint">
                    <span className={ROW_GUTTER}>
                        <Icon icon={MessageCircleQuestionMark} size={12} />
                    </span>
                    <span className="min-w-0">
                        <span className="text-text-muted">{question.question}</span>
                        {item.state === 'answered' && item.answers?.[question.id] !== undefined && (
                            <span className="ml-1.5 text-text">{item.answers[question.id]}</span>
                        )}
                        {item.state === 'cancelled' && <span className="ml-1.5">{t('rows.question.notAnswered')}</span>}
                        {item.state === 'dismissed' && <span className="ml-1.5">{t('rows.question.dismissed')}</span>}
                    </span>
                </div>
            ))}
        </div>
    );
}
