import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { pointerDragStore, subscribeToPointerDrag } from './pointer-drag-store.ts';
import { usePointerPress, type PointerPressHandlers } from './pointer-press.ts';

export interface PointerDragOptions<T> {
    /** Sources and targets of the same kind meet; a target never sees a payload of another kind. */
    kind: string;

    /** What a press drags once it moves; `null` leaves it a click. */
    payload(): T | null;

    /** What follows the pointer while it drags, drawn by `PointerDragLayer`. */
    preview(payload: T): ReactNode;

    /** The pointer left the window while held, the moment to hand the drag to the system. `held` says whether it still is, outside. */
    onLeaveWindow?(payload: T, held: () => boolean): void;
}

export type PointerDragHandlers = PointerPressHandlers;

interface Drag<T> {
    readonly payload: T;
    heldOutside: (() => boolean) | null;
}

const outsideWindow = (x: number, y: number): boolean => x < 0 || y < 0 || x >= window.innerWidth || y >= window.innerHeight;

/** For the element that is dragged: spread the handlers on it. Mount `PointerDragLayer` once to draw the preview. */
export function usePointerDrag<T>(options: PointerDragOptions<T>): PointerDragHandlers {
    const drag = useRef<Drag<T> | null>(null);

    const handlersOf = usePointerPress<null>({
        start: () => {
            const payload = options.payload();

            if (payload === null) {
                return false;
            }

            drag.current = { payload, heldOutside: null };

            return true;
        },
        move: (event) => {
            const dragged = drag.current;

            if (dragged === null) {
                return;
            }

            const { kind, preview, onLeaveWindow } = options;
            const outside = outsideWindow(event.clientX, event.clientY);
            const store = pointerDragStore();

            store.publish({
                kind,
                x: event.clientX,
                y: event.clientY,
                preview: preview(dragged.payload),
                over: outside ? null : store.targetFrom(document.elementFromPoint(event.clientX, event.clientY), kind, dragged.payload)
            });

            if (!outside) {
                dragged.heldOutside = null;
            } else if (dragged.heldOutside === null) {
                // A late handoff must not claim a later exit from the window.
                const held = (): boolean => drag.current === dragged && dragged.heldOutside === held;
                dragged.heldOutside = held;
                onLeaveWindow?.(dragged.payload, held);
            }
        },
        end: (drop) => {
            const ended = drag.current;
            const store = pointerDragStore();
            const over = store.snapshot()?.over ?? null;

            drag.current = null;
            store.publish(null);

            if (ended !== null && drop && over !== null) {
                store.drop(over, options.kind, ended.payload);
            }
        }
    });

    return handlersOf(null);
}

export interface DropTargetOptions<T> {
    /** The kind of drag this target takes; see `PointerDragOptions.kind`. */
    kind: string;

    accepts(payload: T): boolean;
    onDrop(payload: T): void;
}

export interface DropTarget {
    ref(element: HTMLElement | null): void;

    /** A drag that this target takes is over it. */
    over: boolean;
}

/** For an element that takes drops. A payload it refuses gets no `over`, so only a valid target lights up. */
export function useDropTarget<T>(options: DropTargetOptions<T>): DropTarget {
    const latest = useRef(options);
    const [element, setElement] = useState<HTMLElement | null>(null);
    const { kind } = options;

    const over = useSyncExternalStore(
        subscribeToPointerDrag,
        () => {
            const state = pointerDragStore().snapshot();

            return element !== null && state !== null && state.over === element && state.kind === kind;
        },
        () => false
    );

    useLayoutEffect(() => {
        latest.current = options;
    });

    useEffect(() => {
        if (element === null) {
            return;
        }

        // The casts hold: the store hands a target only payloads of its own kind.
        return pointerDragStore().register(element, {
            kind,
            accepts: (payload) => latest.current.accepts(payload as T),
            drop: (payload) => latest.current.onDrop(payload as T)
        });
    }, [element, kind]);

    return { ref: setElement, over };
}
