import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { act } from 'react';
import type { Root } from 'react-dom/client';
import { useListReorder } from './list-reorder.ts';
import { useDropTarget, usePointerDrag } from './pointer-drag.ts';

const ITEMS = ['Inbox', 'Drafts', 'Sent'];

const pointer = (type: string, clientX = 0, clientY = 0): Event =>
    Object.assign(new Event(type, { bubbles: true, cancelable: true }), { button: 0, ctrlKey: false, pointerId: 1, clientX, clientY });

const key = (name: string, altKey = true): Event => Object.assign(new Event('keydown', { bubbles: true, cancelable: true }), { key: name, altKey });

describe('a list a person reorders', () => {
    let container: HTMLDivElement;
    let root: Root;
    let moves: [number, number][];
    let dropped: string[];

    function Row({ item, reorder, index }: { item: string; reorder: ReturnType<typeof useListReorder>; index: number }) {
        const target = useDropTarget<string>({ kind: 'mail', accepts: () => true, onDrop: (mail) => dropped.push(`${mail} on ${item}`) });

        return (
            <div ref={target.ref} className="row" data-over={target.over} {...reorder.rowProps(index)}>
                <span className="handle" {...reorder.handleProps(index)} />
                <button type="button">{item}</button>
            </div>
        );
    }

    function List({ handle, items = ITEMS }: { handle: boolean; items?: string[] }) {
        const reorder = useListReorder({ count: items.length, handle, onReorder: (from, to) => moves.push([from, to]) });

        return items.map((item, index) => <Row key={item} item={item} reorder={reorder} index={index} />);
    }

    function Mail() {
        const handlers = usePointerDrag<string>({ kind: 'mail', payload: () => 'Invoice', preview: () => null });

        return <div className="mail" {...handlers} />;
    }

    const mount = async (handle = false) => {
        const { createRoot } = await import('react-dom/client');
        root = createRoot(container);
        await act(async () =>
            root.render(
                <>
                    <List handle={handle} />
                    <Mail />
                </>
            )
        );

        const rows = [...container.querySelectorAll<HTMLElement>('.row')];

        // Rows of 20px from y 0, one under the other.
        rows.forEach((row, index) => {
            row.getBoundingClientRect = () => ({ top: index * 20, bottom: index * 20 + 20, left: 0, right: 100 }) as DOMRect;
            row.setPointerCapture = () => {};
            row.querySelector<HTMLElement>('.handle')!.setPointerCapture = () => {};
        });

        const send = async (event: Event, on: EventTarget) => {
            await act(async () => {
                on.dispatchEvent(event);
            });
        };

        return { rows, send };
    };

    const lines = () => [...container.querySelectorAll<HTMLElement>('.row')].map((row) => row.dataset.reorderLine ?? null);

    beforeEach(() => {
        moves = [];
        dropped = [];
        container = document.createElement('div');
        document.body.append(container);
    });

    afterEach(async () => {
        await act(async () => root.unmount());
        container.remove();
    });

    test('draws the line where the row lands and reorders on release', async () => {
        const { rows, send } = await mount();

        await send(pointer('pointerdown', 50, 5), rows[0]!);
        await send(pointer('pointermove', 50, 15), rows[0]!);
        expect(lines()).toEqual([null, null, null]);

        await send(pointer('pointermove', 50, 55), rows[0]!);
        expect(lines()).toEqual([null, null, 'after']);

        await send(pointer('pointerup', 50, 55), rows[0]!);
        expect(moves).toEqual([[0, 2]]);
        expect(lines()).toEqual([null, null, null]);
    });

    test('does not move the replacement row when the list changes during a drag', async () => {
        const { rows, send } = await mount();

        await send(pointer('pointerdown', 50, 5), rows[0]!);
        await send(pointer('pointermove', 50, 55), rows[0]!);

        await act(async () =>
            root.render(
                <>
                    <List handle={false} items={['Drafts', 'Inbox', 'Sent']} />
                    <Mail />
                </>
            )
        );
        await send(pointer('pointerup', 50, 55), rows[0]!);

        expect(moves).toEqual([]);
        expect(lines()).toEqual([null, null, null]);
    });

    test('removing the pressed row cancels the drag and releases Escape while the list stays mounted', async () => {
        const { rows, send } = await mount();
        await send(pointer('pointerdown', 50, 5), rows[0]!);
        await send(pointer('pointermove', 50, 35), rows[0]!);

        expect(lines()).toEqual([null, null, 'before']);

        await act(async () =>
            root.render(
                <>
                    <List handle={false} items={['Drafts', 'Sent']} />
                    <Mail />
                </>
            )
        );

        const escape = key('Escape', false);
        await send(escape, window);

        expect(escape.defaultPrevented).toBe(false);
        expect(lines()).toEqual([null, null]);
        expect(moves).toEqual([]);

        await send(pointer('pointerdown', 50, 25), rows[1]!);
        await send(pointer('pointermove', 50, 55), rows[1]!);
        await send(pointer('pointerup', 50, 55), rows[1]!);

        expect(moves).toEqual([[0, 1]]);
    });

    test('a missed release before capture does not turn a later hover into a drag', async () => {
        const { rows, send } = await mount();
        await send(pointer('pointerdown', 50, 5), rows[0]!);
        await send(Object.assign(pointer('pointermove', 50, 55), { buttons: 0 }), rows[0]!);
        await send(pointer('pointerup', 50, 55), rows[0]!);

        expect(moves).toEqual([]);
        expect(lines()).toEqual([null, null, null]);
    });

    test('reused elements with different row indexes cannot receive a stale drop', async () => {
        const { rows, send } = await mount();
        await send(pointer('pointerdown', 50, 5), rows[0]!);
        await send(pointer('pointermove', 50, 55), rows[0]!);
        rows[0]!.dataset.reorderRow = '1';
        rows[1]!.dataset.reorderRow = '0';
        await send(pointer('pointerup', 50, 55), rows[0]!);

        expect(moves).toEqual([]);
        expect(lines()).toEqual([null, null, null]);
    });

    test('does not drop at the old line when the rows have moved away from the pointer', async () => {
        const { rows, send } = await mount();
        await send(pointer('pointerdown', 50, 5), rows[0]!);
        await send(pointer('pointermove', 50, 55), rows[0]!);

        for (const row of rows) {
            row.getBoundingClientRect = () => ({ top: 100, bottom: 120, left: 0, right: 100 }) as DOMRect;
        }

        await send(pointer('pointerup', 50, 55), rows[0]!);

        expect(moves).toEqual([]);
        expect(lines()).toEqual([null, null, null]);
    });

    test('lets go without a move on Escape', async () => {
        const { rows, send } = await mount();

        await send(pointer('pointerdown', 50, 45), rows[2]!);
        await send(pointer('pointermove', 50, 5), rows[2]!);
        expect(lines()).toEqual(['before', null, null]);

        await send(key('Escape', false), window);
        await send(pointer('pointerup', 50, 5), rows[2]!);
        expect(moves).toEqual([]);
        expect(lines()).toEqual([null, null, null]);
    });

    test('drags by the handle alone when the list has handles', async () => {
        const { rows, send } = await mount(true);

        await send(pointer('pointerdown', 50, 5), rows[0]!);
        await send(pointer('pointermove', 50, 55), rows[0]!);
        expect(lines()).toEqual([null, null, null]);

        await send(pointer('pointerup', 50, 55), rows[0]!);

        const handle = rows[0]!.querySelector('.handle')!;

        await send(pointer('pointerdown', 50, 5), handle);
        await send(pointer('pointermove', 50, 30), handle);
        await send(pointer('pointerup', 50, 30), handle);
        expect(moves).toEqual([[0, 1]]);
    });

    test('moves the row with the focus one place with Alt and an arrow, and no further than the ends', async () => {
        const { rows, send } = await mount();
        const buttonOf = (index: number) => rows[index]!.querySelector('button')!;

        await send(key('ArrowDown'), buttonOf(1));
        await send(key('ArrowUp'), buttonOf(0));
        await send(key('ArrowDown'), buttonOf(2));
        await send(key('ArrowUp', false), buttonOf(2));
        expect(moves).toEqual([[1, 2]]);
    });

    test('lets a row that reorders take drops of another kind too', async () => {
        const { rows, send } = await mount();
        const mail = container.querySelector<HTMLElement>('.mail')!;

        mail.setPointerCapture = () => {};
        document.elementFromPoint = () => rows[1]!.querySelector('button');

        await send(pointer('pointerdown', 200, 200), mail);
        await send(pointer('pointermove', 50, 30), mail);
        expect(rows.map((row) => row.dataset.over)).toEqual(['false', 'true', 'false']);
        expect(lines()).toEqual([null, null, null]);

        await send(pointer('pointerup', 50, 30), mail);
        expect(dropped).toEqual(['Invoice on Drafts']);
        expect(moves).toEqual([]);
    });
});
