import type { ChatUiChoiceOrigin } from '@adecore/agent-contracts';
import { selectionWithin } from '@adecore/ui';
import type { ChatThreadItem } from '../../chat-sink';
import type { FileRef } from '../../host/host';
import type { TimelineRow } from '../../host/timeline-row';
import { threadMenuActionsAt, type ThreadMenuAction } from './thread-menu-actions';

/* What the right-click landed on, read once when the menu opens. */
export interface TimelineTarget {
    /* The text selected inside the thread; a selection elsewhere is none of this menu's business. */
    selection: string;
    row: TimelineRow | null;
    code: string | null;
    /* The file a mention chip, a changed-files row or a link in an answer names. */
    path: string | null;
    line: number | null;
    /* Captured at menu opening, before the rendering scope or cwd can change. */
    file?: { ref: FileRef; cwd: string | null; scopeId: string | null } | null;
    /* The address of a link that leaves the app; a file link is `path`. */
    link?: string | null;
    actions?: readonly ThreadMenuAction[];
}

const OUTSIDE_LINK = /^(https?|mailto):/i;

export const EMPTY_TARGET: TimelineTarget = { selection: '', row: null, code: null, path: null, line: null };

/*
 * The rows with the text a reply or a thought holds now. Rows are derived from the structure of a
 * thread, which a delta leaves alone, so a row still carries the text it was derived with.
 */
export function withCurrentText(rows: TimelineRow[], items: Record<string, ChatThreadItem> | undefined): TimelineRow[] {
    if (!items) {
        return rows;
    }

    return rows.map((row) => {
        const item = items[row.id];

        if (row.kind === 'assistant' && item?.kind === 'assistant') {
            return { ...row, item };
        }

        if (row.kind === 'thinking' && item?.kind === 'thinking') {
            return { ...row, item };
        }

        return row;
    });
}

export function readTimelineTarget(element: HTMLElement, scroller: HTMLElement | null, rows: TimelineRow[]): TimelineTarget {
    const id = element.closest<HTMLElement>('[data-item-id]')?.dataset.itemId;
    const file = element.closest<HTMLElement>('[data-file-path]');
    const line = positiveInteger(file?.dataset.fileLine);
    const column = positiveInteger(file?.dataset.fileColumn);
    const endLine = positiveInteger(file?.dataset.fileEndLine);
    const path = file?.dataset.filePath ?? null;
    const href = element.closest('a[href]')?.getAttribute('href') ?? null;

    return {
        selection: selectionWithin(scroller),
        row: rows.find((row) => row.id === id) ?? null,
        code: element.closest('pre')?.textContent ?? null,
        path,
        line,
        link: href !== null && OUTSIDE_LINK.test(href) ? href : null,
        actions: threadMenuActionsAt(element),
        file:
            path === null
                ? null
                : {
                      ref: {
                          path,
                          ...(line === null ? {} : { line }),
                          ...(column === null ? {} : { column }),
                          ...(line === null || endLine === null || endLine < line ? {} : { endLine }),
                          directory: file?.dataset.fileDirectory === 'true'
                      },
                      cwd: file?.closest<HTMLElement>('[data-file-cwd]')?.dataset.fileCwd || null,
                      scopeId: file?.closest<HTMLElement>('[data-file-scope-id]')?.dataset.fileScopeId || null
                  }
    };
}

function positiveInteger(value: string | undefined): number | null {
    const number = Number(value);

    return Number.isSafeInteger(number) && number > 0 ? number : null;
}

export type UiReplyTarget = Pick<ChatUiChoiceOrigin, 'itemId' | 'blockId' | 'revision'>;
type UiReplyJump = { kind: 'missing' | 'earlier' } | { kind: 'turn'; turnId: string } | { kind: 'row'; index: number };

export function uiReplyJump(
    target: UiReplyTarget,
    rows: readonly TimelineRow[],
    items: Record<string, ChatThreadItem> | undefined,
    expandedTurns: ReadonlySet<string>,
    hasEarlier: boolean
): UiReplyJump {
    const item = items?.[target.itemId];

    if (!item) {
        return { kind: hasEarlier ? 'earlier' : 'missing' };
    }

    if (item.kind !== 'assistant' || !item.ui?.some((block) => block.id === target.blockId && block.revision === target.revision)) {
        return { kind: 'missing' };
    }

    const index = rows.findIndex((row) => row.kind === 'assistant' && row.id === target.itemId);

    if (index !== -1) {
        return { kind: 'row', index };
    }

    return item.turnId && !expandedTurns.has(item.turnId) ? { kind: 'turn', turnId: item.turnId } : { kind: 'missing' };
}

export function revealUiReplyBlock(scroller: HTMLElement, target: UiReplyTarget): boolean {
    // Compare attributes instead of interpolating provider ids into CSS selectors.
    const row = Array.from(scroller.querySelectorAll<HTMLElement>('[data-item-id]')).find((element) => element.dataset.itemId === target.itemId);

    const block =
        row &&
        Array.from(row.querySelectorAll<HTMLElement>('[data-ui-block]')).find(
            (element) => element.dataset.uiBlock === target.blockId && element.dataset.uiRevision === target.revision
        );

    if (!block) {
        return false;
    }

    scroller.scrollTop += block.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
    block.focus({ preventScroll: true });

    return true;
}
