import { describe, expect, test } from 'bun:test';
import { centerOf, rotatePoint, type Point } from '@adecore/utils/geometry';
import {
    absolutePoints,
    arrowHead,
    boundsOf,
    boundsOfElements,
    drawnBoundsOf,
    drawnBoundsOfElements,
    elementAt,
    elementsIn,
    hitsElement,
    isFilled,
    resizeRect,
    scaleElement
} from './geometry.ts';
import { DrawingElementSchema, type DrawingElement } from './protocol.ts';

const base = { stroke: 'ink', strokeWidth: 2, seed: 1 } as const;

function rect(id: string, x = 0, y = 0, w = 100, h = 60): DrawingElement {
    return { kind: 'rect', id, x, y, w, h, ...base };
}

function ellipse(id: string): DrawingElement {
    return { kind: 'ellipse', id, x: 0, y: 0, w: 100, h: 100, ...base };
}

function line(id: string): DrawingElement {
    return {
        kind: 'line',
        id,
        x: 0,
        y: 0,
        w: 100,
        h: 100,
        ...base,
        points: [
            [0, 0],
            [100, 100]
        ]
    };
}

describe('hit tests', () => {
    test('an empty shape is hit on its outline, not in the middle', () => {
        expect(hitsElement(rect('a'), { x: 0, y: 30 }, 4)).toBe(true);
        expect(hitsElement(rect('a'), { x: 50, y: 30 }, 4)).toBe(false);
    });

    test('a filled shape is hit anywhere inside it', () => {
        expect(hitsElement({ ...rect('a'), fill: 'solid', fillColor: 'blue' }, { x: 50, y: 30 }, 4)).toBe(true);
    });

    test('an ellipse is hit on its curve', () => {
        expect(hitsElement(ellipse('a'), { x: 50, y: 0 }, 4)).toBe(true);
        expect(hitsElement(ellipse('a'), { x: 4, y: 4 }, 4)).toBe(false);
    });

    test('a line is hit along the segment and nowhere else', () => {
        expect(hitsElement(line('a'), { x: 50, y: 50 }, 4)).toBe(true);
        expect(hitsElement(line('a'), { x: 50, y: 80 }, 4)).toBe(false);
    });

    test('a turned element is hit where it is drawn, not where its box says', () => {
        const turned: DrawingElement = { ...rect('a'), angle: Math.PI / 2 };
        // A quarter turn puts the left edge at the top of the box.
        expect(hitsElement(turned, { x: 50, y: 30 }, 4)).toBe(false);
        expect(hitsElement(turned, { x: 50, y: -20 }, 4)).toBe(true);
    });

    test('the top-most element wins and a locked one is not there at all', () => {
        const elements = [rect('under'), { ...rect('over'), fill: 'solid' as const }];
        expect(elementAt(elements, { x: 50, y: 30 }, 4)?.id).toBe('over');
        expect(elementAt([{ ...rect('locked'), fill: 'solid' as const, locked: true }], { x: 50, y: 30 }, 4)).toBeUndefined();
    });

    test('a marquee takes what it touches, never a locked element', () => {
        const elements = [rect('a'), rect('b', 400), { ...rect('c', 10), locked: true }];
        expect(elementsIn(elements, { x: -10, y: -10, w: 200, h: 200 }).map((element) => element.id)).toEqual(['a']);
    });

    test('a marquee takes a turned element where it is drawn', () => {
        const turned: DrawingElement = { ...rect('a', 0, 0, 400, 20), angle: Math.PI / 2 };
        expect(elementsIn([turned], { x: 195, y: 100, w: 10, h: 10 }).map((element) => element.id)).toEqual(['a']);
        expect(elementsIn([turned], { x: 0, y: 0, w: 10, h: 10 })).toEqual([]);
    });
});

describe('boxes', () => {
    test('the bounds of a drawing hold everything in it', () => {
        expect(boundsOfElements([rect('a'), rect('b', 200, 100)])).toEqual({ x: 0, y: 0, w: 300, h: 160 });
        expect(boundsOfElements([])).toBeNull();
    });

    test('the drawn bounds of a turned element hold it as it is drawn, and the stored box stays as it is', () => {
        const turned: DrawingElement = { ...rect('a', 0, 0, 400, 20), angle: Math.PI / 2 };
        const drawn = drawnBoundsOf(turned);
        expect(drawn.x).toBeCloseTo(190);
        expect(drawn.y).toBeCloseTo(-190);
        expect(drawn.w).toBeCloseTo(20);
        expect(drawn.h).toBeCloseTo(400);
        expect(drawnBoundsOf(rect('b'))).toEqual({ x: 0, y: 0, w: 100, h: 60 });
        expect(boundsOfElements([turned])).toEqual({ x: 0, y: 0, w: 400, h: 20 });
        expect(drawnBoundsOfElements([])).toBeNull();
    });

    test('a resize moves the handle and leaves the opposite side where it was', () => {
        expect(resizeRect({ x: 0, y: 0, w: 100, h: 60 }, 'se', { x: 200, y: 100 })).toEqual({ x: 0, y: 0, w: 200, h: 100 });
        expect(resizeRect({ x: 0, y: 0, w: 100, h: 60 }, 'nw', { x: -50, y: -30 })).toEqual({ x: -50, y: -30, w: 150, h: 90 });
    });

    test('keeping the proportions scales both sides by the same amount', () => {
        const resized = resizeRect({ x: 0, y: 0, w: 100, h: 50 }, 'se', { x: 200, y: 60 }, true);
        expect(resized.w / resized.h).toBeCloseTo(2, 5);
    });

    test('keeping the proportions on a side handle grows as well as shrinks', () => {
        const from = { x: 0, y: 0, w: 100, h: 50 };
        expect(resizeRect(from, 'e', { x: 200, y: 25 }, true)).toEqual({ x: 0, y: 0, w: 200, h: 100 });
        expect(resizeRect(from, 'e', { x: 50, y: 25 }, true)).toEqual({ x: 0, y: 0, w: 50, h: 25 });
        expect(resizeRect(from, 'w', { x: -100, y: 25 }, true)).toEqual({ x: -100, y: 0, w: 200, h: 100 });
        expect(resizeRect(from, 's', { x: 50, y: 100 }, true)).toEqual({ x: 0, y: 0, w: 200, h: 100 });
        expect(resizeRect(from, 'n', { x: 50, y: -50 }, true)).toEqual({ x: 0, y: -50, w: 200, h: 100 });
    });

    test('scaling a line takes its points along', () => {
        const scaled = scaleElement(line('a'), { x: 0, y: 0, w: 100, h: 100 }, { x: 0, y: 0, w: 200, h: 100 });

        expect(scaled.kind === 'line' && scaled.points).toEqual([
            [0, 0],
            [200, 100]
        ]);
    });

    test('a resized stroke survives a save with missing, zero and nonzero pressure', () => {
        const stroke: DrawingElement = {
            ...base,
            kind: 'freehand',
            id: 's',
            x: 0,
            y: 0,
            w: 4,
            h: 3,
            points: [
                [0, 0],
                [2, 1, 0],
                [4, 3, 0.7]
            ]
        };
        const scaled = scaleElement(stroke, stroke, { x: 0, y: 0, w: 8, h: 9 });
        const saved = DrawingElementSchema.parse(JSON.parse(JSON.stringify(scaled)));

        expect(saved).toEqual({
            ...stroke,
            w: 8,
            h: 9,
            points: [
                [0, 0],
                [4, 3, 0],
                [8, 9, 0.7]
            ]
        });
    });

    test('a text dragged to a new box is marked as sized, so typing keeps that box', () => {
        const text = {
            kind: 'text' as const,
            id: 't',
            x: 0,
            y: 0,
            w: 80,
            h: 24,
            stroke: 'ink' as const,
            strokeWidth: 1 as const,
            seed: 1,
            text: 'hi',
            size: 20
        };

        const scaled = scaleElement(text, { x: 0, y: 0, w: 80, h: 24 }, { x: 0, y: 0, w: 160, h: 24 });
        expect(scaled.kind === 'text' && scaled.sized).toBe(true);
        expect(scaled.w).toBe(160);
    });
});

describe('turning and arrows', () => {
    test('an arrow head is two lines back from the tip', () => {
        const head = arrowHead({ x: 100, y: 0 }, { x: 0, y: 0 }, 10);
        expect(head).toHaveLength(2);
        expect(head[0]![0]).toEqual({ x: 100, y: 0 });
        expect(head[0]![1]!.x).toBeLessThan(100);
    });
});

/*
 * The hit test written out the slow way, with every corner and point as an object and no early way
 * out. `hitsElement` skips most of that work, and this second copy is what says its shortcuts change
 * no answer. A change to what counts as a hit is made in both.
 */
function referenceDistanceToSegment(point: Point, start: Point, end: Point): number {
    const dx = end.x - start.x;
    const dy = end.y - start.y;
    const length = dx * dx + dy * dy;

    if (length === 0) {
        return Math.hypot(point.x - start.x, point.y - start.y);
    }

    const along = Math.max(0, Math.min(1, ((point.x - start.x) * dx + (point.y - start.y) * dy) / length));

    return Math.hypot(point.x - (start.x + along * dx), point.y - (start.y + along * dy));
}

function referenceHitsElement(element: DrawingElement, point: Point, tolerance: number): boolean {
    const rect = boundsOf(element);
    const local = rotatePoint(point, centerOf(rect), -(element.angle ?? 0));
    const reach = Math.max(tolerance, element.strokeWidth);

    const insideRect = local.x >= rect.x && local.x <= rect.x + rect.w && local.y >= rect.y && local.y <= rect.y + rect.h;

    const nearPolygon = (corners: readonly Point[]): boolean =>
        corners.some((corner, index) => referenceDistanceToSegment(local, corner, corners[(index + 1) % corners.length]!) <= reach);

    switch (element.kind) {
        case 'text':
        case 'note':
            return insideRect;
        case 'rect': {
            if (isFilled(element)) {
                return insideRect;
            }

            return nearPolygon([
                { x: rect.x, y: rect.y },
                { x: rect.x + rect.w, y: rect.y },
                { x: rect.x + rect.w, y: rect.y + rect.h },
                { x: rect.x, y: rect.y + rect.h }
            ]);
        }
        case 'diamond': {
            const corners = [
                { x: rect.x + rect.w / 2, y: rect.y },
                { x: rect.x + rect.w, y: rect.y + rect.h / 2 },
                { x: rect.x + rect.w / 2, y: rect.y + rect.h },
                { x: rect.x, y: rect.y + rect.h / 2 }
            ];

            if (!isFilled(element)) {
                return nearPolygon(corners);
            }

            let inside = false;

            for (let i = 0, previous = corners.length - 1; i < corners.length; previous = i++) {
                const corner = corners[i]!;
                const before = corners[previous]!;

                if (corner.y > local.y !== before.y > local.y && local.x < ((before.x - corner.x) * (local.y - corner.y)) / (before.y - corner.y) + corner.x) {
                    inside = !inside;
                }
            }

            return inside;
        }
        case 'ellipse': {
            const center = centerOf(rect);
            const rx = Math.max(rect.w / 2, 0.01);
            const ry = Math.max(rect.h / 2, 0.01);
            const distance = Math.hypot((local.x - center.x) / rx, (local.y - center.y) / ry);

            if (isFilled(element)) {
                return distance <= 1;
            }

            return Math.abs(distance - 1) <= reach / Math.min(rx, ry);
        }
        case 'line':
        case 'freehand': {
            const points = absolutePoints(element);

            if (points.length === 1) {
                return Math.hypot(local.x - points[0]!.x, local.y - points[0]!.y) <= reach;
            }

            return points.slice(0, -1).some((from, index) => referenceDistanceToSegment(local, from, points[index + 1]!) <= reach);
        }
    }
}

describe('hit test parity across all element kinds', () => {
    const samples: DrawingElement[] = [
        { kind: 'text', id: 'text', x: 10, y: 20, w: 80, h: 30, ...base, text: 'hello', size: 20 },
        { kind: 'text', id: 'text-rot', x: 10, y: 20, w: 80, h: 30, angle: Math.PI / 5, ...base, text: 'hello', size: 20 },
        { kind: 'note', id: 'note', x: 15, y: 15, w: 90, h: 70, angle: -Math.PI / 6, ...base, text: 'memo', size: 16 },
        { kind: 'rect', id: 'rect-outline', x: 0, y: 0, w: 100, h: 60, ...base },
        { kind: 'rect', id: 'rect-filled', x: 0, y: 0, w: 100, h: 60, fill: 'solid', angle: Math.PI / 3, ...base },
        { kind: 'diamond', id: 'diamond-outline', x: 10, y: 10, w: 100, h: 80, ...base },
        { kind: 'diamond', id: 'diamond-filled', x: 10, y: 10, w: 100, h: 80, fill: 'hachure', angle: Math.PI / 4, ...base },
        { kind: 'ellipse', id: 'ellipse-wide', x: 0, y: 0, w: 200, h: 20, ...base },
        { kind: 'ellipse', id: 'ellipse-rot', x: 20, y: 10, w: 140, h: 30, angle: Math.PI / 3, ...base },
        { kind: 'ellipse', id: 'ellipse-filled', x: 0, y: 0, w: 120, h: 60, fill: 'solid', angle: Math.PI / 6, ...base },
        {
            kind: 'line',
            id: 'arrow',
            x: 10,
            y: 10,
            w: 100,
            h: 80,
            arrowEnd: true,
            angle: Math.PI / 4,
            ...base,
            points: [
                [0, 0],
                [50, 10],
                [100, 80]
            ]
        },
        {
            kind: 'line',
            id: 'negative-offsets',
            x: 80,
            y: 80,
            w: 60,
            h: 60,
            ...base,
            points: [
                [0, 0],
                [-60, -60]
            ]
        },
        {
            kind: 'freehand',
            id: 'single-dot',
            x: 40,
            y: 40,
            w: 0,
            h: 0,
            ...base,
            points: [[0, 0, 0.5]]
        },
        {
            kind: 'freehand',
            id: 'stroke',
            x: 10,
            y: 20,
            w: 120,
            h: 60,
            angle: -Math.PI / 4,
            ...base,
            points: [
                [0, 10, 0.3],
                [25, 0, 0.5],
                [55, 45, 0.7],
                [90, 20, 0.4],
                [120, 60, 0.6]
            ]
        }
    ];

    test('matches the full geometric definition at interior, edge, near and distant points', () => {
        const probePoints: Point[] = [];

        for (let x = -60; x <= 260; x += 15) {
            for (let y = -60; y <= 160; y += 15) {
                probePoints.push({ x, y });
            }
        }

        // Targeted probes near the stretched ellipse major axis and rotated bounds.
        probePoints.push({ x: 230, y: 10 }, { x: -30, y: 10 }, { x: 40, y: 40 }, { x: 50, y: 50 });

        for (const element of samples) {
            for (const point of probePoints) {
                expect(hitsElement(element, point, 4)).toBe(referenceHitsElement(element, point, 4));
            }
        }
    });

    test('a point exactly the tolerance away from the end of a line is on it', () => {
        const element: DrawingElement = {
            kind: 'line',
            id: 'edge',
            x: 10,
            y: 188,
            w: 0.001,
            h: -0.3,
            ...base,
            strokeWidth: 4,
            points: [
                [-36.98955364525318, -0.02186506928410381],
                [0.0006916021201759577, 104.80963266454637]
            ]
        };
        const point = { x: 16.000691602120177, y: 292.80963266454637 };

        expect(referenceHitsElement(element, point, 6)).toBe(true);
        expect(hitsElement(element, point, 6)).toBe(true);
    });

    test('a line whose end was moved in place is hit at its new end', () => {
        const points: [number, number][] = [
            [0, 0],
            [40, 10],
            [80, 0]
        ];
        const element: DrawingElement = { kind: 'line', id: 'moved', x: 0, y: 0, w: 80, h: 10, ...base, points };

        expect(hitsElement(element, { x: 300, y: 200 }, 4)).toBe(false);

        points[2]![0] = 300;
        points[2]![1] = 200;

        expect(hitsElement(element, { x: 300, y: 200 }, 4)).toBe(true);
    });
});
