import { ContextMenu, copyText, DisabledReason, EDIT_SHORTCUTS, Icon, Kbd, selectAllWithin } from '@adecore/ui';
import { BookmarkPlus, BookmarkX, Braces, Copy, ExternalLink, Eye, FileText, GitFork, Link, MessageSquare, MoveHorizontal, Pencil, Scan } from 'lucide-react';
import type { RefObject } from 'react';
import { useTranslation } from 'react-i18next';
import { useChatHost } from '../../host/host';
import { useChatScope } from '../../scope';
import { useChatRow } from '../../state/chats';
import { useProviders } from '../../state/providers';
import { placeBookmark, removeBookmark, useBookmarkNaming } from '../bookmarks';
import { forkRefusal, turnIdOfRow } from '../logic/fork';
import type { ThreadMenuAction } from '../logic/thread-menu-actions';
import { markdownOf, messageTextOf } from '../logic/timeline-copy';
import type { TimelineTarget } from '../logic/timeline-target';
import { rememberReadingWidth, useChatPreferences } from '../preferences';
import { CHAT_READING_WIDTHS, readingWidthLabel, type ChatReadingWidth } from '../reading-width';
import { copyWithChips, rowClipboardChips } from './chip-clipboard';
import { useFileLinkCwd, useFileLinkScopeId, useOpenFileLink } from './file-links';
import { useReferenceLookup } from './thread-references';

/* The menu behind a right-click in a thread, mostly for copying: a whole message, a code block or an answer's markdown. */
export function TimelineMenuPopup({
    target,
    thread,
    chatId = null,
    column = false
}: {
    target: TimelineTarget;
    thread: RefObject<HTMLDivElement | null>;
    /* The chat whose own thread this is; a thread in its place (a sub-agent's) has nothing to fork. */
    chatId?: string | null;
    /* The thread is a view of its own (`.chat-column`), the one place its reading width shows. */
    column?: boolean;
}) {
    const { t } = useTranslation('agent-chat');
    const row = target.row;
    const message = row === null ? null : messageTextOf(row);
    const turnId = chatId === null || target.row === null ? null : turnIdOfRow(target.row);
    const providers = useProviders((host) => host);
    const forkBlocked = useChatRow(chatId ?? '', (row) => (turnId === null ? null : forkRefusal(row?.info ?? null, row?.structure[turnId], providers)));
    const markdown = target.row === null ? null : markdownOf(target.row);
    const markable = chatId !== null && (target.row?.kind === 'user' || target.row?.kind === 'assistant') ? target.row.id : null;
    // A thread outside a chat (a sub-agent's transcript) has no cwd of its own; the app answers for it then.
    const cwd = useFileLinkCwd();
    const scopeId = useFileLinkScopeId();
    const lookup = useReferenceLookup(chatId ?? '');
    const { fork, fileLinks } = useChatHost();
    const openFileLink = useOpenFileLink();

    const openInPreview = (): void => {
        if (target.file != null) {
            openFileLink(target.file.cwd, target.file.ref, target.file.scopeId);
        } else if (target.path !== null) {
            openFileLink(cwd, { path: target.path, ...(target.line === null ? {} : { line: target.line }), directory: false }, scopeId);
        }
    };

    const link = target.link ?? null;
    const offered = target.actions ?? [];
    const opening = offered.filter((action) => action.group === 'open');
    const viewing = offered.filter((action) => action.group === 'view');
    const ending = offered.filter((action) => action.group === 'danger');
    const opensFile = target.path !== null && fileLinks !== null;
    const forks = chatId !== null && turnId !== null && fork !== null;

    return (
        <ContextMenu.Popup>
            {opensFile && (
                <ContextMenu.Item onClick={openInPreview}>
                    <Icon icon={Eye} size={14} /> {t('timeline.menu.openInPreview')}
                </ContextMenu.Item>
            )}
            {link !== null && (
                <ContextMenu.Item onClick={() => window.open(link, '_blank', 'noopener,noreferrer')}>
                    <Icon icon={ExternalLink} size={14} /> {t('timeline.menu.openLink')}
                </ContextMenu.Item>
            )}
            <OfferedItems actions={opening} />
            {(opensFile || link !== null || opening.length > 0) && <ContextMenu.Separator />}
            <ContextMenu.Item disabled={target.selection === ''} onClick={() => copyText(target.selection)}>
                <Icon icon={Copy} size={14} /> {t('common.action.copy')} <Kbd shortcut={EDIT_SHORTCUTS.copy} />
            </ContextMenu.Item>
            {row !== null && message !== null && (
                <ContextMenu.Item onClick={() => copyWithChips(rowClipboardChips(row, message, lookup))}>
                    <Icon icon={MessageSquare} size={14} /> {t('timeline.menu.copyMessage')}
                </ContextMenu.Item>
            )}
            {target.code !== null && (
                <ContextMenu.Item onClick={() => copyText(target.code ?? '')}>
                    <Icon icon={Braces} size={14} /> {t('timeline.menu.copyCode')}
                </ContextMenu.Item>
            )}
            {markdown !== null && (
                <ContextMenu.Item onClick={() => copyText(markdown)}>
                    <Icon icon={FileText} size={14} /> {t('timeline.menu.copyMarkdown')}
                </ContextMenu.Item>
            )}
            {link !== null && (
                <ContextMenu.Item onClick={() => copyText(link)}>
                    <Icon icon={Link} size={14} /> {t('timeline.menu.copyLink')}
                </ContextMenu.Item>
            )}
            <OfferedItems actions={offered.filter((action) => action.group === 'copy')} />
            {(forks || (chatId !== null && markable !== null)) && <ContextMenu.Separator />}
            {forks && (
                <DisabledReason reason={forkBlocked}>
                    <ContextMenu.Item disabled={forkBlocked !== null} onClick={() => fork(chatId, turnId)}>
                        <Icon icon={GitFork} size={14} /> {t('timeline.menu.forkFromHere')}
                    </ContextMenu.Item>
                </DisabledReason>
            )}
            {chatId !== null && markable !== null && <BookmarkMenuItems chatId={chatId} itemId={markable} />}
            <ContextMenu.Separator />
            <ContextMenu.Item onClick={() => selectAllWithin(thread.current)}>
                <Icon icon={Scan} size={14} /> {t('common.action.selectAll')}
            </ContextMenu.Item>
            {(column || viewing.length > 0) && (
                <>
                    <ContextMenu.Separator />
                    <OfferedItems actions={viewing} />
                    {column && <ReadingWidthSubmenu />}
                </>
            )}
            {ending.length > 0 && (
                <>
                    <ContextMenu.Separator />
                    <OfferedItems actions={ending} />
                </>
            )}
        </ContextMenu.Popup>
    );
}

/* What the part of a row under the pointer offers, as its own component named it. */
function OfferedItems({ actions }: { actions: readonly ThreadMenuAction[] }) {
    return actions.map((action) => (
        <ContextMenu.Item
            key={action.id}
            className={action.group === 'danger' ? 'text-status-error' : undefined}
            disabled={action.disabled}
            onClick={() => action.run()}
        >
            <Icon icon={action.icon} size={14} /> {action.label}
        </ContextMenu.Item>
    ));
}

/*
 * Place a bookmark on a message, or rename and remove the one it has, from the thread and from the strip.
 * `onName` runs when a row opens the name field, which sits over the message and so has to be on screen.
 */
export function BookmarkMenuItems({ chatId, itemId, onName }: { chatId: string; itemId: string; onName?: () => void }) {
    const { t } = useTranslation('agent-chat');
    const scope = useChatScope();
    const host = useChatHost();
    const bookmark = useChatRow(chatId, (row) => row?.bookmarks?.find((candidate) => candidate.itemId === itemId) ?? null);

    if (bookmark === null) {
        return (
            <ContextMenu.Item
                onClick={() => {
                    void placeBookmark(scope, host, chatId, itemId);
                    onName?.();
                }}
            >
                <Icon icon={BookmarkPlus} size={14} /> {t('bookmarks.add')}
            </ContextMenu.Item>
        );
    }

    return (
        <>
            <ContextMenu.Item
                onClick={() => {
                    useBookmarkNaming.getState().open(scope.keyOf(chatId), bookmark.itemId);
                    onName?.();
                }}
            >
                <Icon icon={Pencil} size={14} /> {t('bookmarks.rename')}
            </ContextMenu.Item>
            <ContextMenu.Item onClick={() => void removeBookmark(scope, host, chatId, bookmark)}>
                <Icon icon={BookmarkX} size={14} /> {t('bookmarks.remove')}
            </ContextMenu.Item>
        </>
    );
}

/* The person's reading width for every chat of its own on this client. */
function ReadingWidthSubmenu() {
    const { t } = useTranslation('agent-chat');
    const readingWidth = useChatPreferences((preferences) => preferences.readingWidth);

    return (
        <ContextMenu.SubmenuRoot>
            <ContextMenu.SubmenuTrigger>
                <Icon icon={MoveHorizontal} size={14} /> {t('readingWidth.label')}
            </ContextMenu.SubmenuTrigger>
            <ContextMenu.Popup className="min-w-40">
                <ContextMenu.RadioGroup value={readingWidth} onValueChange={(width: ChatReadingWidth) => rememberReadingWidth(width)}>
                    {CHAT_READING_WIDTHS.map((width) => (
                        <ContextMenu.RadioItem key={width} value={width}>
                            {readingWidthLabel(width)}
                        </ContextMenu.RadioItem>
                    ))}
                </ContextMenu.RadioGroup>
            </ContextMenu.Popup>
        </ContextMenu.SubmenuRoot>
    );
}
