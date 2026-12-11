import { useEffect, useLayoutEffect, useRef, type DragEvent, type MouseEvent, type PointerEvent } from 'react';

/* How far a pressed element moves before it is a drag rather than a click. */
export const DRAG_THRESHOLD_PX = 4;

export function pastDragThreshold(start: { readonly x: number; readonly y: number }, x: number, y: number): boolean {
    return Math.hypot(x - start.x, y - start.y) >= DRAG_THRESHOLD_PX;
}

export interface PointerPressHandlers {
    onPointerDown(event: PointerEvent<HTMLElement>): void;
    onPointerMove(event: PointerEvent<HTMLElement>): void;
    onPointerUp(event: PointerEvent<HTMLElement>): void;
    onPointerCancel(event?: PointerEvent<HTMLElement>): void;
    onLostPointerCapture(event?: PointerEvent<HTMLElement>): void;

    /** Swallows the click a drag ends with, so a drop does not also pick the element. */
    onClickCapture(event: MouseEvent<HTMLElement>): void;

    /** Keeps the browser's own drag of an image or a link inside the element out of the way. */
    onDragStart(event: DragEvent<HTMLElement>): void;
}

export interface PointerPressOptions<K> {
    /* The press of `key` moved past the threshold; false leaves it a click. */
    start(key: K, event: PointerEvent<HTMLElement>): boolean;

    move(event: PointerEvent<HTMLElement>): void;

    /* `drop` is false when Escape, a cancel or a lost capture ends the drag. */
    end(drop: boolean, event?: PointerEvent<HTMLElement>): void;
}

interface Press<K> {
    readonly key: K;
    readonly element: HTMLElement;
    readonly pointerId: number;
    readonly start: { readonly x: number; readonly y: number };
    dragging: boolean;
}

/* A press that turns into a drag past the threshold and then holds the pointer, for every element `key` tells apart. */
export function usePointerPress<K>(options: PointerPressOptions<K>): (key: K) => PointerPressHandlers {
    const latest = useRef(options);
    const press = useRef<Press<K> | null>(null);
    const swallowClick = useRef(false);
    const stopEscape = useRef<(() => void) | null>(null);

    const end = (drop: boolean, event?: PointerEvent<HTMLElement>): void => {
        const ended = press.current;

        press.current = null;
        stopEscape.current?.();
        stopEscape.current = null;

        if (ended === null || !ended.dragging) {
            return;
        }

        // Until the next press rather than for a moment: how soon the click follows the release is the browser's.
        swallowClick.current = true;
        latest.current.end(drop && ended.element.isConnected, event);
    };

    useLayoutEffect(() => {
        latest.current = options;

        // A list can stay mounted after the row that captured the pointer has disappeared.
        if (press.current && !press.current.element.isConnected) {
            end(false);
        }
    });

    // Escape lets go without dropping. Heard on the window, since the pressed element need not have the focus.
    const listenForEscape = (): void => {
        const onKeyDown = (event: KeyboardEvent): void => {
            if (event.key === 'Escape') {
                event.preventDefault();
                event.stopPropagation();
                end(false);
            }
        };

        window.addEventListener('keydown', onKeyDown, true);
        stopEscape.current = () => window.removeEventListener('keydown', onKeyDown, true);
    };

    // A drag whose element goes away ends there, without a drop.
    useEffect(
        () => () => {
            const ended = press.current;

            press.current = null;
            stopEscape.current?.();

            if (ended?.dragging === true) {
                latest.current.end(false);
            }
        },
        []
    );

    const cancel = (event?: PointerEvent<HTMLElement>): void => {
        if (event === undefined || press.current?.pointerId === event.pointerId) {
            end(false);
        }
    };

    return (key) => ({
        onPointerDown: (event) => {
            // A Ctrl-press on the Mac opens the context menu.
            if (event.button !== 0 || event.ctrlKey || press.current?.dragging) {
                return;
            }

            swallowClick.current = false;
            press.current = { key, element: event.currentTarget, pointerId: event.pointerId, start: { x: event.clientX, y: event.clientY }, dragging: false };
        },
        onPointerMove: (event) => {
            const pressed = press.current;

            if (pressed === null || pressed.pointerId !== event.pointerId) {
                return;
            }

            if (!pressed.dragging) {
                // A release outside the row can be missed before it has pointer capture.
                if (event.buttons === 0) {
                    press.current = null;

                    return;
                }

                if (!pastDragThreshold(pressed.start, event.clientX, event.clientY)) {
                    return;
                }

                if (!latest.current.start(pressed.key, event)) {
                    press.current = null;

                    return;
                }

                pressed.dragging = true;
                // Captured only now, so a click on something inside the element still lands on it.
                event.currentTarget.setPointerCapture(event.pointerId);
                listenForEscape();
            }

            latest.current.move(event);
        },
        onPointerUp: (event) => {
            if (press.current?.pointerId === event.pointerId) {
                end(true, event);
            }
        },
        onPointerCancel: cancel,
        onLostPointerCapture: cancel,
        onClickCapture: (event) => {
            // A click without a pointer, from Enter or Space, is the person's own.
            if (swallowClick.current && event.detail !== 0) {
                swallowClick.current = false;
                event.preventDefault();
                event.stopPropagation();
            }
        },
        onDragStart: (event) => event.preventDefault()
    });
}
