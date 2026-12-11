import { describe, expect, test } from 'bun:test';
import { createPointerDragStore, type DropRegistration } from './pointer-drag-store.ts';

/* An element as far as the store walks it: up through its parents. */
const node = (parentElement: Element | null = null): Element => ({ parentElement }) as Element;

const target = (kind: string, accepts = true, drops: unknown[] = []): DropRegistration => ({
    kind,
    accepts: () => accepts,
    drop: (payload) => drops.push(payload)
});

describe('the targets of pointer drags', () => {
    test('finds the nearest target of the drag kind, past targets of other kinds', () => {
        const store = createPointerDragStore();
        const folder = node();
        const row = node(folder);
        const label = node(row);

        store.register(folder, target('threads'));
        store.register(row, target('rows'));

        expect(store.targetFrom(label, 'threads', {})).toBe(folder);
        expect(store.targetFrom(label, 'rows', {})).toBe(row);
        expect(store.targetFrom(label, 'files', {})).toBeNull();
    });

    test('answers no target where the nearest one refuses the payload, rather than one further up', () => {
        const store = createPointerDragStore();
        const outer = node();
        const inner = node(outer);

        store.register(outer, target('threads'));
        store.register(inner, target('threads', false));

        expect(store.targetFrom(inner, 'threads', {})).toBeNull();
    });

    test('drops on the target of the kind and forgets a target once it unregisters', () => {
        const store = createPointerDragStore();
        const row = node();
        const drops: unknown[] = [];
        const unregister = store.register(row, target('threads', true, drops));

        store.register(row, target('rows'));
        store.drop(row, 'threads', 'mail');
        expect(drops).toEqual(['mail']);

        unregister();
        expect(store.targetFrom(row, 'threads', 'mail')).toBeNull();
        expect(store.targetFrom(row, 'rows', 'mail')).toBe(row);
    });

    test('checks the current target again when the pointer is released', () => {
        const store = createPointerDragStore();
        const row = node();
        const drops: unknown[] = [];
        const unregister = store.register(row, target('threads', true, drops));

        expect(store.targetFrom(row, 'threads', 'mail')).toBe(row);

        unregister();
        store.register(row, target('threads', false, drops));
        store.drop(row, 'threads', 'mail');

        expect(drops).toEqual([]);
    });

    test('tells its listeners each time the drag changes', () => {
        const store = createPointerDragStore();
        let heard = 0;
        const unsubscribe = store.subscribe(() => (heard += 1));

        store.publish({ kind: 'threads', x: 1, y: 2, preview: null, over: null });
        expect(store.snapshot()?.x).toBe(1);

        unsubscribe();
        store.publish(null);
        expect(heard).toBe(1);
        expect(store.snapshot()).toBeNull();
    });
});
