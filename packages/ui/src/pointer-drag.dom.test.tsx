import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { act } from 'react';
import type { Root } from 'react-dom/client';
import { useDropTarget, usePointerDrag } from './pointer-drag.ts';
import { PointerDragLayer } from './PointerDragLayer.tsx';

interface Card {
    readonly title: string;
}

interface Scene {
    readonly kind?: string;
    readonly payload?: Card | null;
    readonly accepts?: boolean;
    readonly onLeaveWindow?: (payload: Card, held: () => boolean) => void;
}

const pointer = (type: string, clientX = 0, clientY = 0): Event =>
    Object.assign(new Event(type, { bubbles: true, cancelable: true }), { button: 0, ctrlKey: false, pointerId: 1, clientX, clientY });

describe('a pointer drag onto a drop target', () => {
    let container: HTMLDivElement;
    let root: Root;
    let dropped: Card[];
    let clicks: number;

    function Source({ payload, onLeaveWindow }: Scene) {
        const handlers = usePointerDrag<Card>({
            kind: 'cards',
            payload: () => (payload === undefined ? { title: 'Invoice' } : payload),
            preview: (card) => <span className="preview">{card.title}</span>,
            onLeaveWindow
        });

        return (
            <button type="button" className="source" onClick={() => (clicks += 1)} {...handlers}>
                Drag me
            </button>
        );
    }

    function Target({ kind = 'cards', accepts = true }: Scene) {
        const target = useDropTarget<Card>({ kind, accepts: () => accepts, onDrop: (card) => dropped.push(card) });

        return <div ref={target.ref} className="target" data-over={target.over} />;
    }

    const mount = async (scene: Scene = {}) => {
        const { createRoot } = await import('react-dom/client');
        root = createRoot(container);
        await act(async () =>
            root.render(
                <>
                    <Source {...scene} />
                    <Target {...scene} />
                    <PointerDragLayer />
                </>
            )
        );

        const source = container.querySelector<HTMLElement>('.source')!;
        const target = container.querySelector<HTMLElement>('.target')!;
        source.setPointerCapture = () => {};
        document.elementFromPoint = () => target;

        const send = async (event: Event, on: EventTarget = source) => {
            await act(async () => {
                on.dispatchEvent(event);
            });
        };

        return { target, send };
    };

    beforeEach(() => {
        dropped = [];
        clicks = 0;
        container = document.createElement('div');
        document.body.append(container);
    });

    afterEach(async () => {
        await act(async () => root.unmount());
        container.remove();
    });

    test('stays a click until the pointer moves past the threshold', async () => {
        const { target, send } = await mount();

        await send(pointer('pointerdown'));
        await send(pointer('pointermove', 2, 0));
        expect(document.querySelector('.preview')).toBeNull();
        expect(target.dataset.over).toBe('false');

        await send(pointer('pointerup', 2, 0));
        await send(new Event('click', { bubbles: true }));
        expect(clicks).toBe(1);
        expect(dropped).toEqual([]);
    });

    test('draws the preview, lights the target up and drops on it, and swallows the click after', async () => {
        const { target, send } = await mount();

        await send(pointer('pointerdown'));
        await send(pointer('pointermove', 20, 10));
        expect(document.querySelector('.preview')?.textContent).toBe('Invoice');
        expect(target.dataset.over).toBe('true');

        await send(pointer('pointerup', 20, 10));
        await send(new Event('click', { bubbles: true }));
        expect(dropped).toEqual([{ title: 'Invoice' }]);
        expect(document.querySelector('.preview')).toBeNull();
        expect(target.dataset.over).toBe('false');
        expect(clicks).toBe(0);
    });

    test('lets a click from the keyboard through after a drag', async () => {
        const { send } = await mount();

        await send(pointer('pointerdown'));
        await send(pointer('pointermove', 20, 10));
        await send(pointer('pointerup', 20, 10));
        await send(new MouseEvent('click', { bubbles: true, detail: 0 }));
        expect(clicks).toBe(1);
    });

    test.each<[string, Scene]>([
        ['refuses the payload', { accepts: false }],
        ['takes another kind', { kind: 'files' }]
    ])('never lights up a target that %s', async (_, scene) => {
        const { target, send } = await mount(scene);

        await send(pointer('pointerdown'));
        await send(pointer('pointermove', 20, 10));
        expect(target.dataset.over).toBe('false');

        await send(pointer('pointerup', 20, 10));
        expect(dropped).toEqual([]);
    });

    test('leaves a press without a payload a click', async () => {
        const { send } = await mount({ payload: null });

        await send(pointer('pointerdown'));
        await send(pointer('pointermove', 20, 10));
        expect(document.querySelector('.preview')).toBeNull();

        await send(pointer('pointerup', 20, 10));
        await send(new Event('click', { bubbles: true }));
        expect(clicks).toBe(1);
    });

    test('lets go without a drop on Escape', async () => {
        const { send } = await mount();

        await send(pointer('pointerdown'));
        await send(pointer('pointermove', 20, 10));
        await send(Object.assign(new Event('keydown', { bubbles: true, cancelable: true }), { key: 'Escape' }), window);
        expect(document.querySelector('.preview')).toBeNull();

        await send(pointer('pointerup', 20, 10));
        expect(dropped).toEqual([]);
    });

    test('a second pointer cannot replace or cancel an active drag', async () => {
        const { send } = await mount();

        await send(pointer('pointerdown'));
        await send(pointer('pointermove', 20, 10));

        for (const type of ['pointerdown', 'pointercancel', 'lostpointercapture']) {
            await send(Object.assign(pointer(type), { pointerId: 2 }));
        }

        await send(pointer('pointerup', 20, 10));

        expect(document.querySelector('.preview')).toBeNull();
        expect(dropped).toEqual([{ title: 'Invoice' }]);
    });

    test('says when the pointer leaves the window, and whether it is still held out there', async () => {
        const left: (() => boolean)[] = [];
        const heldAtExit: boolean[] = [];
        const { send } = await mount({
            onLeaveWindow: (_, held) => {
                heldAtExit.push(held());
                left.push(held);
            }
        });

        await send(pointer('pointerdown'));
        await send(pointer('pointermove', 20, 10));
        await send(pointer('pointermove', -5, 10));
        await send(pointer('pointermove', -40, 10));
        expect(left).toHaveLength(1);
        expect(left[0]?.()).toBe(true);

        await send(pointer('pointermove', 20, 10));
        expect(left[0]?.()).toBe(false);

        await send(pointer('pointermove', -5, 10));
        expect(left).toHaveLength(2);
        expect(heldAtExit).toEqual([true, true]);
        expect(left[0]?.()).toBe(false);

        await send(pointer('pointerup', -5, 10));
        expect(left[1]?.()).toBe(false);
        expect(dropped).toEqual([]);
    });
});
