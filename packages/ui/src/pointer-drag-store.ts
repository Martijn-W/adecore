import type { ReactNode } from 'react';

export interface PointerDragState {
    readonly kind: string;
    readonly x: number;
    readonly y: number;
    readonly preview: ReactNode;

    /* The target under the pointer that takes the payload; one that refuses it never shows as over. */
    readonly over: Element | null;
}

export interface DropRegistration {
    readonly kind: string;
    accepts(payload: unknown): boolean;
    drop(payload: unknown): void;
}

export interface PointerDragStore {
    snapshot(): PointerDragState | null;
    publish(next: PointerDragState | null): void;
    subscribe(listener: () => void): () => void;
    register(element: Element, target: DropRegistration): () => void;

    /* The nearest element from `node` up with a target of `kind`, if that target takes the payload. Targets of other kinds are passed by. */
    targetFrom(node: Element | null, kind: string, payload: unknown): Element | null;

    drop(element: Element, kind: string, payload: unknown): void;
}

export function createPointerDragStore(): PointerDragStore {
    const targets = new Map<Element, Set<DropRegistration>>();
    const listeners = new Set<() => void>();
    let current: PointerDragState | null = null;

    const targetOf = (element: Element, kind: string): DropRegistration | undefined => {
        const registered = targets.get(element);

        if (registered) {
            for (const target of registered) {
                if (target.kind === kind) {
                    return target;
                }
            }
        }

        return undefined;
    };

    return {
        snapshot: () => current,
        publish: (next) => {
            current = next;
            listeners.forEach((listener) => listener());
        },
        subscribe: (listener) => {
            listeners.add(listener);

            return () => {
                listeners.delete(listener);
            };
        },
        register: (element, target) => {
            const registered = targets.get(element) ?? new Set();

            registered.add(target);
            targets.set(element, registered);

            return () => {
                registered.delete(target);

                if (registered.size === 0 && targets.get(element) === registered) {
                    targets.delete(element);
                }
            };
        },
        targetFrom: (node, kind, payload) => {
            for (let element = node; element !== null; element = element.parentElement) {
                const target = targetOf(element, kind);

                if (target !== undefined) {
                    return target.accepts(payload) ? element : null;
                }
            }

            return null;
        },
        drop: (element, kind, payload) => {
            // A row can change under a stationary pointer.
            const target = targetOf(element, kind);

            if (target?.accepts(payload)) {
                target.drop(payload);
            }
        }
    };
}

let store: PointerDragStore | null = null;

/* A page has one pointer, so one store for every drag; built on first use. */
export function pointerDragStore(): PointerDragStore {
    store ??= createPointerDragStore();

    return store;
}

export const subscribeToPointerDrag = (listener: () => void): (() => void) => pointerDragStore().subscribe(listener);

export const pointerDragSnapshot = (): PointerDragState | null => pointerDragStore().snapshot();
