import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test';
import { createPage } from '@adecore/editor/testing';
import { renderAsync } from 'pele/lazy';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { ChatHostProvider, type ChatHost } from '../../host/host';
import { CodeStreamingContext } from './code-streaming';
import type { Highlighter } from './highlighter';
import { forgetDiagramLayouts } from './mermaid';
import { MermaidBlock, MermaidDiagram } from './MermaidBlock';

const DIAGRAM = 'graph TD\n  A-->B';

// Pele loads what a flowchart needs once, so a test waits on the drawing and not on a module.
await renderAsync(DIAGRAM);

/* The tokens of the theme where the diagram stands, as the page would compute them. */
let tokens: Record<string, string>;
let tokenReads: number;
let frames: Map<number, FrameRequestCallback>;
let nextFrame: number;

const highlighter = {
    getLoadedLanguages: () => ['mermaid'],
    getLoadedThemes: () => ['github-light'],
    loadLanguage: async () => undefined,
    loadTheme: async () => undefined,
    getTheme: () => ({ fg: '#000000' }),
    codeToTokens: (code: string) => ({ tokens: code.split('\n').map((line) => [{ content: line, offset: 0 }]), grammarState: undefined })
} as unknown as Highlighter;

const code: ChatHost['code'] = {
    useMode: () => 'light',
    useThemes: () => ({ light: 'github-light', dark: 'github-dark' }),
    custom: [],
    highlighter: async () => highlighter
};

/* A 2D context that paints the last opaque `#rrggbb` it was handed and measures every character alike. */
function probeContext() {
    let fill = '#000000';
    let painted = '#000000';

    return {
        get fillStyle() {
            return fill;
        },
        set fillStyle(value: string) {
            fill = value;
        },
        fillRect: () => {
            painted = /^#[\da-f]{6}$/i.test(fill) ? fill : painted;
        },
        getImageData: () => ({ data: [1, 3, 5].map((at) => Number.parseInt(painted.slice(at, at + 2), 16)) }),
        measureText: (text: string) => ({ width: text.length * 8 })
    };
}

/* The text size where an element stands: that of the scope around it, as a thread with a size of its own sets one. */
function textSizeOf(element: Element): number {
    return Number(element.closest('[data-text-size]')?.getAttribute('data-text-size') ?? 14);
}

const GLOBALS = [
    'window',
    'document',
    'Node',
    'Element',
    'HTMLElement',
    'IS_REACT_ACT_ENVIRONMENT',
    'getComputedStyle',
    'requestAnimationFrame',
    'cancelAnimationFrame'
];

let previous: (PropertyDescriptor | undefined)[];
let page: ReturnType<typeof createPage>;
let root: Root;
// The page's canvas class is shared by every page of the run, so its own `getContext` goes back after each test.
let canvas: { prototype: { getContext: unknown } };
let ownContext: unknown;

beforeEach(() => {
    tokenReads = 0;

    tokens = {
        '--chat-code-bg': '#f0f0f0',
        '--surface-raised': '#ffffff',
        '--border-strong': '#cccccc',
        '--text': '#111111',
        '--text-muted': '#666666',
        '--surface': '#fafafa',
        '--accent': '#3366ff'
    };

    frames = new Map();
    nextFrame = 1;
    page = createPage();
    canvas = page.document.createElement('canvas').constructor as unknown as typeof canvas;
    ownContext = canvas.prototype.getContext;
    canvas.prototype.getContext = () => probeContext();

    const values: Record<string, unknown> = {
        window: page.window,
        IS_REACT_ACT_ENVIRONMENT: true,
        getComputedStyle: (element: Element) => ({
            getPropertyValue: (token: string) => {
                tokenReads++;

                return tokens[token] ?? '';
            },
            fontFamily: 'sans-serif',
            fontSize: `${textSizeOf(element)}px`
        }),
        requestAnimationFrame: (callback: FrameRequestCallback) => {
            frames.set(nextFrame, callback);

            return nextFrame++;
        },
        cancelAnimationFrame: (handle: number) => frames.delete(handle)
    };

    previous = GLOBALS.map((name) => Object.getOwnPropertyDescriptor(globalThis, name));

    for (const name of GLOBALS) {
        const value = name in values ? values[name] : page.window[name as keyof Window];
        Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
    }

    root = createRoot(page.host);
});

afterEach(async () => {
    await act(async () => root.unmount());
    canvas.prototype.getContext = ownContext;
    forgetDiagramLayouts();

    GLOBALS.forEach((name, index) => {
        const descriptor = previous[index];

        if (descriptor === undefined) {
            Reflect.deleteProperty(globalThis, name);
        } else {
            Object.defineProperty(globalThis, name, descriptor);
        }
    });
});

async function settle(): Promise<void> {
    await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
    });
}

/* Lets the observer deliver what changed on the root, then runs the frame it asked for. */
async function nextPaint(): Promise<void> {
    await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
        const due = [...frames.values()];
        frames.clear();

        for (const callback of due) {
            callback(0);
        }
    });

    await settle();
}

function drawnImage(): string | null {
    return decodeURIComponent(page.host.querySelector('img')?.getAttribute('src') ?? '') || null;
}

/* The drawing without the colors written on its root. */
function laidOut(image: string | null): string | null {
    return image?.replace(/^(data:[^,]*,<svg\b[^>]*?style=")[^"]*?(--_bg:)/, '$1$2') ?? null;
}

const host = { code };

async function drawDiagram(source = DIAGRAM): Promise<void> {
    await act(async () =>
        root.render(
            <ChatHostProvider host={host}>
                <MermaidBlock code={source} />
            </ChatHostProvider>
        )
    );

    await settle();
}

test('a diagram is drawn in the colors of the theme where it stands', async () => {
    await drawDiagram();
    expect(drawnImage()).toContain('--pele-fg:#111111;');
    expect(drawnImage()).toContain('--pele-surface:#ffffff;');
    expect(drawnImage()).toContain('--pele-accent:#3366ff;');
    // A token the theme leaves out takes the ground rather than a color of Pele's own.
    expect(drawnImage()).toContain('--pele-critical:#f0f0f0;');
});

test('a diagram takes the colors the app switches to within the same side, without leaving the screen', async () => {
    await drawDiagram();
    const before = drawnImage();

    // The app writes a palette with another accent and touches the root's style to say so.
    tokens['--accent'] = '#ff6633';
    page.document.documentElement.style.setProperty('--palette-revision', '1');
    await nextPaint();
    expect(drawnImage()).toContain('--pele-accent:#ff6633;');
    expect(laidOut(drawnImage())).toBe(laidOut(before));
});

test('a change of the root that leaves every color as it was changes nothing, and nothing loops', async () => {
    await drawDiagram();
    const before = drawnImage();
    // A dialog that locks the scroll writes the root's style too.
    page.document.documentElement.style.setProperty('overflow', 'hidden');
    page.document.body.className = 'scroll-locked';
    await nextPaint();
    expect(drawnImage()).toBe(before);

    tokens['--text'] = '#222222';
    // The page of the test tells an observer of a style attribute that is set, not of one rewritten through `style`.
    page.document.documentElement.setAttribute('style', 'overflow: hidden; --palette-revision: 2');
    await nextPaint();
    await nextPaint();
    await nextPaint();
    expect(drawnImage()).toContain('--pele-fg:#222222;');
    expect(frames.size).toBe(0);
});

test('a diagram that is gone stops following the root', async () => {
    await drawDiagram();
    await act(async () => root.unmount());
    root = createRoot(page.host);
    const reads = tokenReads;
    tokens['--accent'] = '#ff6633';
    page.document.documentElement.style.setProperty('--palette-revision', '3');
    await nextPaint();
    expect(tokenReads).toBe(reads);
});

test('a text Pele cannot draw stays its source, with a note under it', async () => {
    await drawDiagram('graph TD\n  A-->');
    expect(page.host.querySelector('img')).toBeNull();
    expect(page.host.textContent).toContain('Could not show diagram. Showing its source.');
});

function drawnImages(): string[] {
    return [...page.host.querySelectorAll('img')].map((image) => decodeURIComponent(image.getAttribute('src') ?? ''));
}

test('a diagram that comes back is there at once, as it was drawn', async () => {
    await drawDiagram();
    const before = drawnImage();
    await act(async () => root.render(null));

    // Not awaited: what stands there is what the first paint shows.
    act(() =>
        root.render(
            <ChatHostProvider host={host}>
                <MermaidBlock code={DIAGRAM} />
            </ChatHostProvider>
        )
    );

    expect(before).not.toBeNull();
    expect(drawnImage()).toBe(before);
});

test('a diagram that comes back after the theme changed takes the new colors', async () => {
    await drawDiagram();
    await act(async () => root.render(null));
    tokens['--accent'] = '#00aa55';
    page.document.documentElement.style.setProperty('--palette-revision', '4');
    await drawDiagram();
    expect(drawnImage()).toContain('--pele-accent:#00aa55;');
});

test('every diagram on the page takes the colors the app switches to', async () => {
    await act(async () =>
        root.render(
            <ChatHostProvider host={host}>
                <MermaidBlock code={DIAGRAM} />
                <MermaidBlock code={'graph TD\n  C-->D'} />
            </ChatHostProvider>
        )
    );

    await settle();
    tokens['--accent'] = '#cc3399';
    page.document.documentElement.style.setProperty('--palette-revision', '5');
    await nextPaint();
    expect(drawnImages()).toHaveLength(2);

    for (const image of drawnImages()) {
        expect(image).toContain('--pele-accent:#cc3399;');
    }
});

test('a diagram is laid out in the text size of where it stands, also after one in another size', async () => {
    await act(async () =>
        root.render(
            <ChatHostProvider host={host}>
                <div data-text-size="14">
                    <MermaidBlock code={DIAGRAM} />
                </div>
            </ChatHostProvider>
        )
    );

    await settle();
    expect(drawnImage()).toContain('font:14px sans-serif');
    await act(async () => root.render(null));

    await act(async () =>
        root.render(
            <ChatHostProvider host={host}>
                <div data-text-size="20">
                    <MermaidBlock code={'graph TD\n  C-->D'} />
                </div>
            </ChatHostProvider>
        )
    );

    await settle();
    expect(drawnImage()).toContain('font:20px sans-serif');
});

test('a diagram that is drawn again by what stands around it does no work of its own', async () => {
    await drawDiagram();
    const encode = globalThis.encodeURIComponent;
    let encoded = 0;

    globalThis.encodeURIComponent = (value) => {
        encoded += 1;

        return encode(value);
    };

    try {
        for (let i = 0; i < 3; i++) {
            await drawDiagram();
        }
    } finally {
        globalThis.encodeURIComponent = encode;
    }

    // Writing the image again is the costly part of a render, so none is the bound a reply that streams on under a diagram needs.
    expect(encoded).toBe(0);
});

/* What a page that waits on the diagram reads, and whether the frame says it is busy. */
function diagramState(): { state: string | null; busy: boolean } {
    const frame = page.host.querySelector('[data-diagram-state]');

    return { state: frame?.getAttribute('data-diagram-state') ?? null, busy: page.host.querySelector('[aria-busy="true"]') !== null };
}

function block(source: string) {
    return (
        <ChatHostProvider host={host}>
            <MermaidBlock code={source} />
        </ChatHostProvider>
    );
}

test('a diagram is pending until it is laid out, then ready', async () => {
    // Not awaited: the layout is still on its way.
    act(() => root.render(block(DIAGRAM)));
    expect(diagramState()).toEqual({ state: 'pending', busy: true });
    await settle();
    expect(drawnImage()).not.toBeNull();
    expect(diagramState()).toEqual({ state: 'ready', busy: false });
});

test('a diagram laid out before is ready on the first paint', async () => {
    await drawDiagram();
    await act(async () => root.render(null));
    act(() => root.render(block(DIAGRAM)));
    expect(diagramState()).toEqual({ state: 'ready', busy: false });
});

test('a diagram whose source changed is pending while the older drawing stays, then ready with the new one', async () => {
    await drawDiagram();
    const before = drawnImage();
    act(() => root.render(block('graph TD\n  C-->D')));
    expect(drawnImage()).toBe(before);
    expect(diagramState()).toEqual({ state: 'pending', busy: true });
    await settle();
    expect(drawnImage()).not.toBe(before);
    expect(diagramState()).toEqual({ state: 'ready', busy: false });
});

test('a diagram is pending again when the font where it stands changes, until it is laid out in that font', async () => {
    await drawDiagram();
    page.document.documentElement.setAttribute('data-text-size', '20');
    page.document.documentElement.style.setProperty('--palette-revision', '6');

    // The observer hears the root, then only the frame that reads the new font runs, not the layout it starts.
    await Promise.resolve();
    await Promise.resolve();
    expect(frames.size).toBe(1);

    act(() => {
        const due = [...frames.values()];
        frames.clear();

        for (const callback of due) {
            callback(0);
        }
    });

    expect(diagramState().state).toBe('pending');
    await settle();
    expect(drawnImage()).toContain('font:20px sans-serif');
    expect(diagramState()).toEqual({ state: 'ready', busy: false });
});

test('a text Pele cannot draw fails, and the frame is not busy', async () => {
    await drawDiagram('graph TD\n  A-->');
    expect(diagramState()).toEqual({ state: 'failed', busy: false });
});

test('a diagram that failed is pending and busy again once its source changes, without the old note, until the new one is drawn', async () => {
    await drawDiagram('graph TD\n  A-->');
    act(() => root.render(block(DIAGRAM)));
    expect(diagramState()).toEqual({ state: 'pending', busy: true });
    expect(page.host.textContent).not.toContain('Could not show diagram.');
    // The source stays in place of an empty frame until the new attempt is done.
    expect(page.host.querySelector('img')).toBeNull();
    expect(page.host.querySelector('[data-axis="x"]')).toBeNull();
    expect(page.host.textContent).toContain('A-->B');
    await settle();
    expect(diagramState()).toEqual({ state: 'ready', busy: false });
});

test('a diagram that crashed and gets a new source is pending and busy without the message, then ready', async () => {
    const quiet = spyOn(console, 'error').mockImplementation(() => {});
    const computed = globalThis.getComputedStyle;

    globalThis.getComputedStyle = () => {
        throw new Error('no style');
    };

    const diagram = (source: string) => (
        <ChatHostProvider host={host}>
            <MermaidDiagram code={source} />
        </ChatHostProvider>
    );

    try {
        await act(async () => root.render(diagram(DIAGRAM)));
        await settle();
        expect(diagramState()).toEqual({ state: 'failed', busy: false });
    } finally {
        globalThis.getComputedStyle = computed;
        quiet.mockRestore();
    }

    act(() => root.render(diagram('graph TD\n  C-->D')));
    expect(page.host.querySelectorAll('[data-diagram-state]')).toHaveLength(1);
    expect(diagramState()).toEqual({ state: 'pending', busy: true });
    expect(page.host.querySelector('[role="alert"]')).toBeNull();
    await settle();
    expect(diagramState()).toEqual({ state: 'ready', busy: false });
});

test('a diagram shown as its source is busy while it is pending, and not once it is ready', async () => {
    act(() => root.render(block(DIAGRAM)));
    const toggle = page.host.querySelector<HTMLButtonElement>('button[aria-label="Show source"]');
    expect(toggle).not.toBeNull();
    act(() => toggle!.click());
    expect(page.host.querySelector('img')).toBeNull();
    expect(diagramState()).toEqual({ state: 'pending', busy: true });
    await settle();
    expect(diagramState()).toEqual({ state: 'ready', busy: false });
});

test('a diagram that throws while it draws fails, and so does the message in its place', async () => {
    const quiet = spyOn(console, 'error').mockImplementation(() => {});

    globalThis.getComputedStyle = () => {
        throw new Error('no style');
    };

    try {
        await act(async () =>
            root.render(
                <ChatHostProvider host={host}>
                    <MermaidDiagram code={DIAGRAM} />
                </ChatHostProvider>
            )
        );

        await settle();
        expect(page.host.querySelector('[role="alert"]')).not.toBeNull();
        expect(diagramState()).toEqual({ state: 'failed', busy: false });
    } finally {
        quiet.mockRestore();
    }
});

test('a fence that is still being written is pending', async () => {
    await act(async () =>
        root.render(
            <ChatHostProvider host={host}>
                <CodeStreamingContext value>
                    <MermaidBlock code={DIAGRAM} />
                </CodeStreamingContext>
            </ChatHostProvider>
        )
    );

    await settle();
    expect(diagramState()).toEqual({ state: 'pending', busy: true });
});

test('a diagram that leaves before its layout is done writes nothing, and its layout is ready for the next one', async () => {
    act(() => root.render(block(DIAGRAM)));
    await act(async () => root.render(null));
    await settle();
    expect(page.host.innerHTML).toBe('');
    act(() => root.render(block(DIAGRAM)));
    expect(diagramState()).toEqual({ state: 'ready', busy: false });
});
