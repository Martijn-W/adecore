import { describe, expect, test } from 'bun:test';
import { rotatePoint } from '@adecore/utils/geometry';
import { pathsOfElement } from './paths.ts';
import type { DrawingColor, DrawingElement } from './protocol.ts';
import { readingOrder } from './reading-order.ts';
import { DEFAULT_PALETTE, escapeXml, toSvg } from './svg.ts';

const palette = Object.fromEntries(
    (['ink', 'muted', 'accent', 'red', 'orange', 'yellow', 'green', 'blue', 'purple', 'pink'] as DrawingColor[]).map((name) => [name, `var(${name})`])
) as Record<DrawingColor, string>;

const base = { stroke: 'ink', strokeWidth: 2, seed: 7 } as const;

function rect(id: string, x = 0, y = 0): DrawingElement {
    return { kind: 'rect', id, x, y, w: 100, h: 60, ...base };
}

function text(id: string, value: string, x: number, y: number): DrawingElement {
    return {
        kind: 'text',
        id,
        x,
        y,
        w: 80,
        h: 24,
        ...base,
        text: value,
        size: 20
    };
}

function line(id: string, from: [number, number], to: [number, number], head = true): Extract<DrawingElement, { kind: 'line' }> {
    return {
        kind: 'line',
        id,
        x: from[0],
        y: from[1],
        w: Math.abs(to[0] - from[0]),
        h: Math.abs(to[1] - from[1]),
        ...base,
        points: [
            [0, 0],
            [to[0] - from[0], to[1] - from[1]]
        ],
        ...(head ? { arrowEnd: true } : {})
    };
}

describe('paths', () => {
    test('the same seed draws the same path twice, and another seed does not', () => {
        expect(pathsOfElement(rect('a'))[0]!.d).toBe(pathsOfElement(rect('a'))[0]!.d);
        expect(pathsOfElement(rect('a'))[0]!.d).not.toBe(pathsOfElement({ ...rect('a'), seed: 8 })[0]!.d);
    });

    test('paths are drawn in the element frame, so moving it changes nothing about them', () => {
        expect(pathsOfElement(rect('a', 0, 0))[0]!.d).toBe(pathsOfElement(rect('a', 500, 300))[0]!.d);
    });

    test('a fill gives a path of its own, on top of the outline', () => {
        const paths = pathsOfElement({ ...rect('a'), fill: 'solid', fillColor: 'blue' });
        expect(paths.some((path) => path.role === 'fill')).toBe(true);
        expect(paths.some((path) => path.role === 'stroke')).toBe(true);
    });

    test('a dashed line says so on its stroke, and an arrow head is a path of its own', () => {
        const paths = pathsOfElement({ ...line('a', [0, 0], [100, 0]), strokeStyle: 'dashed' });
        expect(paths[0]!.dash).toEqual([8, 8]);
        expect(paths.at(-1)!.dash).toBeNull();
    });

    test('a stroke is one filled outline', () => {
        const paths = pathsOfElement({
            kind: 'freehand',
            id: 'f',
            x: 0,
            y: 0,
            w: 10,
            h: 10,
            ...base,
            points: [
                [0, 0],
                [5, 5],
                [10, 10]
            ]
        });

        expect(paths).toHaveLength(1);
        expect(paths[0]!.role).toBe('ink');
        expect(paths[0]!.d.startsWith('M ')).toBe(true);
    });

    test('a text has no paths: the painter draws the glyphs', () => {
        expect(pathsOfElement(text('t', 'hello', 0, 0))).toEqual([]);
    });

    test('an element edited in place gets the paths of its new shape', () => {
        const elements: DrawingElement[] = [
            rect('r'),
            { kind: 'diamond', id: 'd', x: 0, y: 0, w: 80, h: 60, ...base },
            { kind: 'ellipse', id: 'e', x: 0, y: 0, w: 80, h: 60, ...base },
            line('l', [0, 0], [100, 40]),
            {
                kind: 'freehand',
                id: 'f',
                x: 0,
                y: 0,
                w: 30,
                h: 20,
                ...base,
                points: [
                    [0, 0],
                    [15, 10],
                    [30, 20]
                ]
            },
            note('n', 'sticky')
        ];

        for (const element of elements) {
            const before = pathsOfElement(element);

            element.w += 40;
            element.h += 25;

            if (element.kind === 'line' || element.kind === 'freehand') {
                const last = element.points.at(-1)!;

                last[0] += 40;
                last[1] += 25;
            }

            const after = pathsOfElement(element);

            expect(after).not.toEqual(before);
            expect(after).toEqual(pathsOfElement(structuredClone(element)));
        }
    });

    test('a caller that changes the paths it got does not change the next answer', () => {
        const element = rect('r');
        const first = pathsOfElement(element);
        const count = first.length;

        first.push({ d: 'M 0 0', role: 'stroke', strokeWidth: 1, dash: null });

        expect(pathsOfElement(element)).toHaveLength(count);
    });
});

function note(id: string, value: string, x = 0, y = 0): DrawingElement {
    return {
        kind: 'note',
        id,
        x,
        y,
        w: 180,
        h: 180,
        ...base,
        fill: 'solid',
        fillColor: 'yellow',
        text: value,
        size: 20
    };
}

describe('a sticky note', () => {
    test('it is paper with an edge, drawn without any wobble', () => {
        const paths = pathsOfElement(note('n', 'buy milk'));
        expect(paths.map((path) => path.role)).toEqual(['fill', 'stroke']);
        expect(paths[0]!.d).toBe(paths[1]!.d);
    });

    test('the paper and its edge come from their own palettes, never from the drawing colors', () => {
        const svg = toSvg([note('n', 'buy milk')], {
            palette,
            paper: { ...palette, yellow: 'var(paper-yellow)' },
            edge: { ...palette, yellow: 'var(edge-yellow)' }
        });

        expect(svg).toContain('fill="var(paper-yellow)"');
        expect(svg).toContain('stroke="var(edge-yellow)"');
        expect(svg).toContain('buy milk');
    });

    test('its words start inside the padding, not at the corner of the paper', () => {
        const svg = toSvg([note('n', 'hi')], { palette });
        expect(svg).toContain('<tspan x="16" y="36"');
    });

    test('a note reads as what it says', () => {
        expect(readingOrder([note('n', 'buy milk', 0, 0)])).toEqual(['buy milk']);
    });
});

describe('toSvg', () => {
    const svg = toSvg([rect('a'), text('t', 'hello & <you>', 20, 20)], { palette, background: '#fff' });

    test('it opens a document around the drawing with room to spare', () => {
        expect(svg.startsWith('<svg xmlns="http://www.w3.org/2000/svg"')).toBe(true);
        expect(svg).toContain('viewBox="-32 -32 164 124"');
    });

    test('a turned element fits inside the document as it is drawn', () => {
        const turned = toSvg([{ ...rect('a'), w: 400, h: 20, angle: Math.PI / 2 }], { palette });
        expect(turned).toContain('viewBox="158 -222 84 464"');
    });

    test('the text is escaped and named by its font', () => {
        expect(svg).toContain('hello &amp; &lt;you&gt;');
        expect(svg).toContain('Kalam');
    });

    test('colors come from the palette of the theme it was exported in', () => {
        expect(svg).toContain('stroke="var(ink)"');
    });

    test('without a background the paper stays transparent', () => {
        expect(toSvg([rect('a')], { palette })).not.toContain('<rect');
    });

    test('without a palette it draws in the light theme', () => {
        expect(toSvg([rect('a')])).toBe(toSvg([rect('a')], { palette: DEFAULT_PALETTE }));
        expect(toSvg([rect('a')])).toContain(`stroke="${DEFAULT_PALETTE.ink}"`);
    });

    test('a rotated element away from the origin lands where the canvas draws it', () => {
        const turned: DrawingElement = { ...rect('a', 200, 120), angle: Math.PI / 3 };

        const [, tx, ty, degrees, cx, cy] = toSvg([turned], { palette })
            .match(/translate\(([-\d.]+) ([-\d.]+)\) rotate\(([-\d.]+) ([-\d.]+) ([-\d.]+)\)/)!
            .map(Number);

        const corner = rotatePoint({ x: 0, y: 0 }, { x: cx, y: cy }, (degrees * Math.PI) / 180);
        const expected = rotatePoint({ x: 200, y: 120 }, { x: 250, y: 150 }, Math.PI / 3);
        expect(corner.x + tx).toBeCloseTo(expected.x, 1);
        expect(corner.y + ty).toBeCloseTo(expected.y, 1);
    });

    test('a control character in a text leaves only characters XML allows', () => {
        const written = toSvg([text('t', 'bell\u0007 and\u0000 form\u000c feed\u001f', 0, 0), note('n', 'tab\tstays\u0008')], { palette });
        expect(written).not.toMatch(/[^\t\n\r\u0020-\uFFFD]/);
        expect(written).toContain('bell and form feed');
    });

    test('escapeXml escapes markup and quotes and drops what XML cannot hold', () => {
        expect(escapeXml(`<a href="x">'&'</a>\u0007`)).toBe('&lt;a href=&quot;x&quot;&gt;&apos;&amp;&apos;&lt;/a&gt;');
    });
});

describe('readingOrder', () => {
    test('a staircase of texts reads the same whatever order they were drawn in', () => {
        const stairs = [text('A', 'A', 300, 0), text('B', 'B', 200, 20), text('C', 'C', 100, 40), text('D', 'D', 0, 60)];
        const orders = [stairs, [...stairs].reverse(), [stairs[2]!, stairs[0]!, stairs[3]!, stairs[1]!]];

        for (const order of orders) {
            expect(readingOrder(order)).toEqual(['B', 'A', 'D', 'C']);
        }
    });

    test('texts read top to bottom and left to right', () => {
        const lines = readingOrder([text('c', 'third', 0, 200), text('b', 'second', 300, 10), text('a', 'first', 0, 0)]);
        expect(lines).toEqual(['first', 'second', 'third']);
    });

    test('an arrow between two labeled boxes becomes a line of its own', () => {
        const elements: DrawingElement[] = [
            rect('box-a', 0, 0),
            text('label-a', 'Client', 10, 20),
            rect('box-b', 300, 0),
            text('label-b', 'Daemon', 310, 20),
            line('arrow', [100, 30], [300, 30])
        ];

        expect(readingOrder(elements).at(-1)).toBe('Client -> Daemon');
    });

    test('an arrow reaches a rotated box and the text inside its rotated bounds', () => {
        const box: DrawingElement = { ...base, kind: 'rect', id: 'rotated', x: 0, y: 0, w: 200, h: 40, angle: Math.PI / 2 };
        const source: DrawingElement = { ...text('source', 'Source', 90, 70), w: 20, h: 20 };
        const target = text('target', 'Target', 300, 70);

        expect(readingOrder([box, source, target, line('arrow', [100, -70], [340, 82])])).toEqual(['Source', 'Target', 'Source -> Target']);
    });

    test('a rotated arrow connects its visible endpoints in the direction of its head', () => {
        const arrow = { ...line('link', [0, 100], [200, 100]), angle: Math.PI / 2 };
        const labels = [text('top', 'Top', 60, -12), text('bottom', 'Bottom', 60, 188)];

        expect(readingOrder([...labels, arrow])).toEqual(['Top', 'Bottom', 'Top -> Bottom']);
        expect(readingOrder([...labels, { ...arrow, arrowStart: true, arrowEnd: false }]).at(-1)).toBe('Bottom -> Top');
    });

    test('an empty text does not hide a label inside a box', () => {
        const elements = [
            rect('box'),
            text('empty', '  ', 10, 10),
            text('title', 'Start', 0, 20),
            text('target', 'End', 300, 20),
            line('arrow', [100, 30], [300, 30])
        ];

        expect(readingOrder(elements)).toEqual(['Start', 'End', 'Start -> End']);
    });

    test('a line without a head is not a connection', () => {
        const elements: DrawingElement[] = [text('a', 'Client', 0, 0), text('b', 'Daemon', 300, 0), line('line', [80, 10], [300, 10], false)];
        expect(readingOrder(elements)).toEqual(['Client', 'Daemon']);
    });
});
