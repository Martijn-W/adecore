import { useId, useRef, useState, type CSSProperties, type KeyboardEvent } from 'react';
import type { PointerDragHandlers } from './pointer-drag.ts';
import { usePointerPress } from './pointer-press.ts';

export interface ListReorderOptions {
    /** How many rows the list has, so Alt+ArrowDown stops at the last. */
    count: number;

    /** `to` is the index the row ends up at, counted after it left `from`. */
    onReorder(from: number, to: number): void;

    /** Rows drag by a handle inside them, which takes `handleProps`, rather than anywhere. */
    handle?: boolean;
}

export interface ListReorderRowProps extends Partial<PointerDragHandlers> {
    'data-reorder-list': string;
    'data-reorder-row': number;

    /** Where the theme draws the line a dragged row lands on. */
    'data-reorder-line'?: 'before' | 'after';

    /** On the row with the line: how far outside its edge the line sits, for the theme. */
    style?: CSSProperties;

    onKeyDown(event: KeyboardEvent<HTMLElement>): void;
}

export interface ListReorder {
    rowProps(index: number): ListReorderRowProps;

    /** For the handle inside a row, with `handle` set. */
    handleProps(index: number): PointerDragHandlers;

    /** The index of the row being dragged. */
    dragging: number | null;
}

export interface ReorderSlot {
    readonly index: number;
    readonly side: 'before' | 'after';
}

export interface ReorderLine extends ReorderSlot {
    /** How far outside the row's edge the line sits, in px. */
    readonly offset: number;
}

export interface ReorderBox {
    readonly index: number;
    readonly top: number;
    readonly bottom: number;
    readonly left: number;
    readonly right: number;
}

/*
 * The row a drop at `x`, `y` goes before or after: the nearest row beside the pointer, so a gap between
 * rows or a nested list between them keeps the line. Further than a row's height from every row is none.
 */
export function reorderSlotAt(boxes: readonly ReorderBox[], x: number, y: number): ReorderSlot | null {
    let nearest: { box: ReorderBox; distance: number } | null = null;

    for (const box of boxes) {
        if (x < box.left || x > box.right) {
            continue;
        }

        const distance = y < box.top ? box.top - y : y > box.bottom ? y - box.bottom : 0;

        if (nearest === null || distance < nearest.distance) {
            nearest = { box, distance };
        }
    }

    if (nearest === null || nearest.distance > nearest.box.bottom - nearest.box.top) {
        return null;
    }

    const { box } = nearest;

    return { index: box.index, side: y < (box.top + box.bottom) / 2 ? 'before' : 'after' };
}

/*
 * Where the line of `slot` is drawn. Below one row and above the next are the same place to land, so the
 * line always belongs to the lower row and sits halfway the gap to the row above it. A gap as tall as the
 * row holds something else (a nested list), and the line keeps to the row's edge.
 */
export function reorderLineOf(boxes: readonly ReorderBox[], slot: ReorderSlot): ReorderLine {
    const below = slot.side === 'after' ? boxes.find((box) => box.index === slot.index + 1) : boxes.find((box) => box.index === slot.index);

    if (below === undefined) {
        return { index: slot.index, side: slot.side, offset: 0 };
    }

    const above = boxes.find((box) => box.index === below.index - 1);
    const gap = above === undefined ? 0 : below.top - above.bottom;

    return { index: below.index, side: 'before', offset: gap > 0 && gap < below.bottom - below.top ? Math.round(gap / 2) : 0 };
}

/* Where the row from `from` ends up for a drop on `slot`, counted after it left `from`. */
export function reorderLanding(from: number, slot: ReorderSlot): number {
    const target = slot.side === 'after' ? slot.index + 1 : slot.index;

    return from < target ? target - 1 : target;
}

/** `list` with the item at `from` moved to `to`. */
export function moveItem<T>(list: readonly T[], from: number, to: number): T[] {
    const next = [...list];
    const moved = next.splice(from, 1);
    next.splice(to, 0, ...moved);

    return next;
}

const sameSlot = (one: ReorderSlot | null, other: ReorderSlot | null): boolean =>
    one === null || other === null ? one === other : one.index === other.index && one.side === other.side;

function rowsOf(document: Document, list: string): HTMLElement[] {
    return [...document.querySelectorAll<HTMLElement>(`[data-reorder-list="${CSS.escape(list)}"]`)];
}

function boxesOf(rows: readonly HTMLElement[]): ReorderBox[] {
    return rows.map((row) => {
        const { top, bottom, left, right } = row.getBoundingClientRect();

        return { index: Number(row.dataset.reorderRow), top, bottom, left, right };
    });
}

interface Landing {
    from: number;
    slot: ReorderSlot | null;
    rows: { element: HTMLElement; index: string | undefined }[];
    count: number;
    document: Document;
}

/**
 * Rows of one list that a person drags into another order, or moves with Alt+ArrowUp and Alt+ArrowDown.
 * Give each row a stable React key from its item so a refresh that replaces the item invalidates its drag.
 */
export function useListReorder(options: ListReorderOptions): ListReorder {
    // Rows of another list carry another id, so a row never lands there.
    const list = useId();
    const [dragging, setDragging] = useState<number | null>(null);
    const [line, setLine] = useState<ReorderLine | null>(null);
    const landing = useRef<Landing | null>(null);

    const handlersOf = usePointerPress<number>({
        start: (index, event) => {
            const document = event.currentTarget.ownerDocument;
            const rows = rowsOf(document, list);

            if (!rows.some((row) => row.dataset.reorderRow === String(index) && row.contains(event.currentTarget))) {
                return false;
            }

            landing.current = {
                from: index,
                slot: null,
                document,
                count: options.count,
                rows: rows.map((element) => ({ element, index: element.dataset.reorderRow }))
            };
            setDragging(index);

            return true;
        },
        move: (event) => {
            const held = landing.current;

            if (held === null) {
                return;
            }

            const boxes = boxesOf(rowsOf(event.currentTarget.ownerDocument, list));
            const found = reorderSlotAt(boxes, event.clientX, event.clientY);
            const next = found === null || reorderLanding(held.from, found) === held.from ? null : found;

            if (!sameSlot(next, held.slot)) {
                held.slot = next;
                setLine(next === null ? null : reorderLineOf(boxes, next));
            }
        },
        end: (drop, event) => {
            const held = landing.current;

            landing.current = null;
            setDragging(null);
            setLine(null);

            if (!drop || !event || held === null || held.slot === null || held.count !== options.count) {
                return;
            }

            // A refresh may have put a different row at the original index.
            const rows = rowsOf(held.document, list);

            if (rows.length !== held.rows.length || held.rows.some(({ element, index }, i) => rows[i] !== element || element.dataset.reorderRow !== index)) {
                return;
            }

            // A scroll or resize can move a row away from the last line even without a pointer move.
            const slot = reorderSlotAt(boxesOf(rows), event.clientX, event.clientY);
            const to = reorderLanding(held.from, held.slot);

            if (slot !== null && reorderLanding(held.from, slot) === to) {
                options.onReorder(held.from, to);
            }
        }
    });

    const onKeyDown = (event: KeyboardEvent<HTMLElement>, index: number): void => {
        if (!event.altKey || event.metaKey || event.ctrlKey || event.shiftKey || (event.key !== 'ArrowUp' && event.key !== 'ArrowDown')) {
            return;
        }

        event.preventDefault();

        const to = event.key === 'ArrowUp' ? index - 1 : index + 1;

        if (to >= 0 && to < options.count) {
            options.onReorder(index, to);
        }
    };

    return {
        rowProps: (index) => ({
            'data-reorder-list': list,
            'data-reorder-row': index,
            ...(line?.index === index ? { 'data-reorder-line': line.side, style: { '--reorder-line-offset': `${line.offset}px` } as CSSProperties } : {}),
            onKeyDown: (event) => onKeyDown(event, index),
            ...(options.handle === true ? {} : handlersOf(index))
        }),
        handleProps: handlersOf,
        dragging
    };
}
