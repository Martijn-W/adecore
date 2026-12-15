import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { act, type ReactNode } from 'react';
import type { Root } from 'react-dom/client';
import * as ContextMenu from '../context-menu/index.parts.ts';

describe('a context menu around a text field', () => {
    let container: HTMLDivElement;
    let root: Root;

    const mount = async (node: ReactNode): Promise<void> => {
        const { createRoot } = await import('react-dom/client');
        root = createRoot(container);
        await act(async () => root.render(node));
    };

    /* Whether the page kept the click from the platform, which is what would take its menu away. */
    const rightClick = async (selector: string): Promise<boolean> => {
        const event = new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 10, clientY: 10, button: 2 });
        await act(async () => container.querySelector(selector)!.dispatchEvent(event));

        return event.defaultPrevented;
    };

    const menu = (fields?: boolean): ReactNode => (
        <ContextMenu.Root>
            <ContextMenu.Trigger fields={fields}>
                <p>Read me</p>
                <textarea defaultValue="Type here" />
                <input type="checkbox" />
            </ContextMenu.Trigger>
            <ContextMenu.Popup>
                <ContextMenu.Item>Rename</ContextMenu.Item>
            </ContextMenu.Popup>
        </ContextMenu.Root>
    );

    beforeEach(() => {
        container = document.createElement('div');
        document.body.append(container);
    });

    afterEach(async () => {
        await act(async () => root.unmount());
        container.remove();
    });

    test('opens on what is read and leaves the field its own menu', async () => {
        await mount(menu());
        expect(await rightClick('textarea')).toBe(false);
        expect(document.body.textContent).not.toContain('Rename');
        expect(await rightClick('p')).toBe(true);
        expect(document.body.textContent).toContain('Rename');
    });

    test('opens on a control that takes no text', async () => {
        await mount(menu());
        expect(await rightClick('input')).toBe(true);
        expect(document.body.textContent).toContain('Rename');
    });

    test('opens on the field too where the menu brings the editing rows', async () => {
        await mount(menu(true));
        expect(await rightClick('textarea')).toBe(true);
        expect(document.body.textContent).toContain('Rename');
    });
});
