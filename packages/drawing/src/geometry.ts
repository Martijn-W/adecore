import { centerOf, intersects, rotatePoint, unionOf, type Point, type Rect } from '@adecore/utils/geometry';
import type { DrawingElement } from './protocol.ts';

export const RESIZE_HANDLES = ['nw', 'n', 'ne', 'e', 'se', 's', 'sw', 'w'] as const;
export type ResizeHandle = (typeof RESIZE_HANDLES)[number];

export function boundsOf(element: Pick<DrawingElement, 'x' | 'y' | 'w' | 'h'>): Rect {
    return { x: element.x, y: element.y, w: element.w, h: element.h };
}

/* A point in the element's own frame, so every hit test can pretend nothing is turned. */
function toLocal(element: DrawingElement, point: Point): Point {
    const angle = element.angle ?? 0;

    if (angle === 0) {
        return point;
    }

    return rotatePoint(point, { x: element.x + element.w / 2, y: element.y + element.h / 2 }, -angle);
}

export function boundsOfElements(elements: readonly DrawingElement[]): Rect | null {
    return unionOf(elements);
}

function cornersOf(rect: Rect): Point[] {
    return [
        { x: rect.x, y: rect.y },
        { x: rect.x + rect.w, y: rect.y },
        { x: rect.x + rect.w, y: rect.y + rect.h },
        { x: rect.x, y: rect.y + rect.h }
    ];
}

/* The box around an element as it is drawn: the stored box, turned by its angle. */
export function drawnBoundsOf(element: DrawingElement): Rect {
    const rect = boundsOf(element);
    const angle = element.angle ?? 0;

    if (angle === 0) {
        return rect;
    }

    const center = centerOf(rect);
    const corners = cornersOf(rect).map((corner) => rotatePoint(corner, center, angle));
    const xs = corners.map((corner) => corner.x);
    const ys = corners.map((corner) => corner.y);
    const left = Math.min(...xs);
    const top = Math.min(...ys);

    return { x: left, y: top, w: Math.max(...xs) - left, h: Math.max(...ys) - top };
}

export function drawnBoundsOfElements(elements: readonly DrawingElement[]): Rect | null {
    return unionOf(elements.map(drawnBoundsOf));
}

function distanceToSegmentCoords(px: number, py: number, ax: number, ay: number, bx: number, by: number): number {
    const dx = bx - ax;
    const dy = by - ay;
    const length = dx * dx + dy * dy;

    if (length === 0) {
        return Math.hypot(px - ax, py - ay);
    }

    const along = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / length));

    return Math.hypot(px - (ax + along * dx), py - (ay + along * dy));
}

type OffsetPoint = readonly [number, number, ...unknown[]];

/*
 * A distance is rounded on its way, so it can come out a hair under what a box says it is. A box
 * rules a point out only beyond this share of the size of the numbers, far more than rounding adds.
 */
const BOX_SLACK = 1e-9;

function beyondBox(point: Point, minX: number, maxX: number, minY: number, maxY: number, reach: number): boolean {
    const far = reach + BOX_SLACK * (Math.abs(minX) + Math.abs(maxX) + Math.abs(minY) + Math.abs(maxY) + Math.abs(point.x) + Math.abs(point.y) + reach);

    return minX - point.x > far || point.x - maxX > far || minY - point.y > far || point.y - maxY > far;
}

export function absolutePoints(element: DrawingElement): Point[] {
    if (element.kind !== 'line' && element.kind !== 'freehand') {
        return [];
    }

    return element.points.map(([x, y]) => ({ x: element.x + x, y: element.y + y }));
}

export function isFilled(element: DrawingElement): boolean {
    return element.fill !== undefined && element.fill !== 'none';
}

function cornersOfDiamond(rect: Rect): Point[] {
    return [
        { x: rect.x + rect.w / 2, y: rect.y },
        { x: rect.x + rect.w, y: rect.y + rect.h / 2 },
        { x: rect.x + rect.w / 2, y: rect.y + rect.h },
        { x: rect.x, y: rect.y + rect.h / 2 }
    ];
}

function insidePolygon(point: Point, polygon: readonly Point[]): boolean {
    let inside = false;

    for (let i = 0, previous = polygon.length - 1; i < polygon.length; previous = i++) {
        const corner = polygon[i]!;
        const before = polygon[previous]!;

        if (corner.y > point.y !== before.y > point.y && point.x < ((before.x - corner.x) * (point.y - corner.y)) / (before.y - corner.y) + corner.x) {
            inside = !inside;
        }
    }

    return inside;
}

function nearOffsetPolyline(point: Point, originX: number, originY: number, points: readonly OffsetPoint[], tolerance: number): boolean {
    if (points.length === 0) {
        return false;
    }

    if (points.length === 1) {
        const only = points[0]!;

        return Math.hypot(point.x - (originX + only[0]), point.y - (originY + only[1])) <= tolerance;
    }

    let left = Infinity;
    let right = -Infinity;
    let top = Infinity;
    let bottom = -Infinity;

    // Not kept between calls: a caller may move a point in place, and nothing would say so.
    for (let i = 0; i < points.length; i++) {
        const offset = points[i]!;

        left = Math.min(left, offset[0]);
        right = Math.max(right, offset[0]);
        top = Math.min(top, offset[1]);
        bottom = Math.max(bottom, offset[1]);
    }

    if (beyondBox(point, originX + left, originX + right, originY + top, originY + bottom, tolerance)) {
        return false;
    }

    let prevX = originX + points[0]![0];
    let prevY = originY + points[0]![1];

    for (let i = 1; i < points.length; i++) {
        const next = points[i]!;
        const nextX = originX + next[0];
        const nextY = originY + next[1];
        const minX = prevX < nextX ? prevX : nextX;
        const maxX = prevX > nextX ? prevX : nextX;
        const minY = prevY < nextY ? prevY : nextY;
        const maxY = prevY > nextY ? prevY : nextY;

        if (!beyondBox(point, minX, maxX, minY, maxY, tolerance) && distanceToSegmentCoords(point.x, point.y, prevX, prevY, nextX, nextY) <= tolerance) {
            return true;
        }

        prevX = nextX;
        prevY = nextY;
    }

    return false;
}

/*
 * Whether a point lands on an element. A shape with a fill is hit anywhere inside it, one without
 * only near its outline, which is what makes an empty rectangle easy to draw inside of.
 */
export function hitsElement(element: DrawingElement, point: Point, tolerance: number): boolean {
    const local = toLocal(element, point);
    const reach = Math.max(tolerance, element.strokeWidth);

    if (element.kind === 'text' || element.kind === 'note' || element.kind === 'rect' || element.kind === 'diamond') {
        const minX = element.w >= 0 ? element.x : element.x + element.w;
        const maxX = element.w >= 0 ? element.x + element.w : element.x;
        const minY = element.h >= 0 ? element.y : element.y + element.h;
        const maxY = element.h >= 0 ? element.y + element.h : element.y;

        if (beyondBox(local, minX, maxX, minY, maxY, reach)) {
            return false;
        }
    }

    switch (element.kind) {
        // Both are their own sheet: anywhere on it is on them.
        case 'text':
        case 'note':
            return local.x >= element.x && local.x <= element.x + element.w && local.y >= element.y && local.y <= element.y + element.h;
        case 'rect': {
            if (isFilled(element)) {
                return local.x >= element.x && local.x <= element.x + element.w && local.y >= element.y && local.y <= element.y + element.h;
            }

            const right = element.x + element.w;
            const bottom = element.y + element.h;

            return (
                distanceToSegmentCoords(local.x, local.y, element.x, element.y, right, element.y) <= reach ||
                distanceToSegmentCoords(local.x, local.y, right, element.y, right, bottom) <= reach ||
                distanceToSegmentCoords(local.x, local.y, right, bottom, element.x, bottom) <= reach ||
                distanceToSegmentCoords(local.x, local.y, element.x, bottom, element.x, element.y) <= reach
            );
        }
        case 'diamond': {
            if (isFilled(element)) {
                return insidePolygon(local, cornersOfDiamond(boundsOf(element)));
            }

            const midX = element.x + element.w / 2;
            const midY = element.y + element.h / 2;
            const right = element.x + element.w;
            const bottom = element.y + element.h;

            return (
                distanceToSegmentCoords(local.x, local.y, midX, element.y, right, midY) <= reach ||
                distanceToSegmentCoords(local.x, local.y, right, midY, midX, bottom) <= reach ||
                distanceToSegmentCoords(local.x, local.y, midX, bottom, element.x, midY) <= reach ||
                distanceToSegmentCoords(local.x, local.y, element.x, midY, midX, element.y) <= reach
            );
        }
        case 'ellipse': {
            const cx = element.x + element.w / 2;
            const cy = element.y + element.h / 2;
            const rx = Math.max(element.w / 2, 0.01);
            const ry = Math.max(element.h / 2, 0.01);
            const nx = Math.abs(local.x - cx) / rx;
            const ny = Math.abs(local.y - cy) / ry;

            if (isFilled(element)) {
                if (nx > 1 + BOX_SLACK || ny > 1 + BOX_SLACK) {
                    return false;
                }

                return Math.hypot(nx, ny) <= 1;
            }

            const margin = reach / Math.min(rx, ry);
            const maxDistance = (1 + margin) * (1 + BOX_SLACK);

            if (nx > maxDistance || ny > maxDistance) {
                return false;
            }

            const distance = Math.hypot(nx, ny);

            return Math.abs(distance - 1) <= margin;
        }
        case 'line':
        case 'freehand':
            return nearOffsetPolyline(local, element.x, element.y, element.points, reach);
    }
}

export function elementAt(elements: readonly DrawingElement[], point: Point, tolerance: number): DrawingElement | undefined {
    for (let i = elements.length - 1; i >= 0; i--) {
        const element = elements[i]!;

        if (!element.locked && hitsElement(element, point, tolerance)) {
            return element;
        }
    }

    return undefined;
}

export function elementsIn(elements: readonly DrawingElement[], rect: Rect): DrawingElement[] {
    return elements.filter((element) => !element.locked && intersects(drawnBoundsOf(element), rect));
}

export function handlePoint(rect: Rect, handle: ResizeHandle): Point {
    const x = handle.includes('w') ? rect.x : handle.includes('e') ? rect.x + rect.w : rect.x + rect.w / 2;
    const y = handle.startsWith('n') ? rect.y : handle.startsWith('s') ? rect.y + rect.h : rect.y + rect.h / 2;

    return { x, y };
}

/*
 * The box a resize drag makes: the handle follows the pointer and the side across from it stays
 * put. `aspect` keeps the proportions, which is what Shift asks for.
 */
export function resizeRect(rect: Rect, handle: ResizeHandle, point: Point, aspect = false): Rect {
    let { x, y, w, h } = rect;

    if (handle.includes('w')) {
        w = rect.x + rect.w - point.x;
        x = point.x;
    }

    if (handle.includes('e')) {
        w = point.x - rect.x;
    }

    if (handle.startsWith('n')) {
        h = rect.y + rect.h - point.y;
        y = point.y;
    }

    if (handle.startsWith('s')) {
        h = point.y - rect.y;
    }

    if (aspect && rect.w > 0 && rect.h > 0) {
        const ratio = rect.h / rect.w;
        // A side handle moves one dimension, which sets the other; a corner follows the smaller pull.
        const width = handle === 'e' || handle === 'w' ? w : handle === 'n' || handle === 's' ? h / ratio : Math.abs(w) < Math.abs(h / ratio) ? w : h / ratio;
        const height = width * ratio;

        if (handle.includes('w')) {
            x = rect.x + rect.w - width;
        }

        if (handle.startsWith('n')) {
            y = rect.y + rect.h - height;
        }

        w = width;
        h = height;
    }

    return { x, y, w, h };
}

export function scaleElement(element: DrawingElement, from: Rect, to: Rect): DrawingElement {
    const scaleX = from.w === 0 ? 1 : to.w / from.w;
    const scaleY = from.h === 0 ? 1 : to.h / from.h;

    const placed = {
        ...element,
        x: to.x + (element.x - from.x) * scaleX,
        y: to.y + (element.y - from.y) * scaleY,
        w: element.w * scaleX,
        h: element.h * scaleY
    };

    if (placed.kind === 'line') {
        return { ...placed, points: placed.points.map(([x, y]) => [x * scaleX, y * scaleY] as [number, number]) };
    }

    if (placed.kind === 'freehand') {
        // An explicit undefined pressure would be written as null, which a saved stroke cannot contain.
        const points = placed.points.map(([x, y, pressure]): [number, number, number?] =>
            pressure === undefined ? [x * scaleX, y * scaleY] : [x * scaleX, y * scaleY, pressure]
        );

        return { ...placed, points };
    }

    if (placed.kind === 'text') {
        // From here on the box is the person's, so typing no longer refits it.
        return { ...placed, sized: true };
    }

    return placed;
}

export function arrowHead(tip: Point, from: Point, size: number): [Point, Point][] {
    const angle = Math.atan2(tip.y - from.y, tip.x - from.x);
    const spread = Math.PI / 7;

    return [
        [tip, { x: tip.x - size * Math.cos(angle - spread), y: tip.y - size * Math.sin(angle - spread) }],
        [tip, { x: tip.x - size * Math.cos(angle + spread), y: tip.y - size * Math.sin(angle + spread) }]
    ];
}

export function arrowHeadSize(strokeWidth: number): number {
    return 12 + strokeWidth * 4;
}
