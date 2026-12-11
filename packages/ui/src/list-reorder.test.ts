import { describe, expect, test } from 'bun:test';
import { moveItem, reorderLanding, reorderLineOf, reorderSlotAt, type ReorderBox } from './list-reorder.ts';

/* Three rows of 20px, a 4px gap between them, from x 0 to 100. */
const ROWS: ReorderBox[] = [0, 1, 2].map((index) => ({ index, top: index * 24, bottom: index * 24 + 20, left: 0, right: 100 }));

describe('reordering a list', () => {
    test('draws one line for the two sides of a gap, halfway it', () => {
        expect(reorderLineOf(ROWS, { index: 0, side: 'after' })).toEqual({ index: 1, side: 'before', offset: 2 });
        expect(reorderLineOf(ROWS, { index: 1, side: 'before' })).toEqual({ index: 1, side: 'before', offset: 2 });
    });

    test('keeps the line at the edge of the first and the last row, and beside a gap that holds something else', () => {
        const apart = ROWS.map((box) => (box.index === 2 ? { ...box, top: 100, bottom: 120 } : box));

        expect(reorderLineOf(ROWS, { index: 0, side: 'before' })).toEqual({ index: 0, side: 'before', offset: 0 });
        expect(reorderLineOf(ROWS, { index: 2, side: 'after' })).toEqual({ index: 2, side: 'after', offset: 0 });
        expect(reorderLineOf(apart, { index: 1, side: 'after' })).toEqual({ index: 2, side: 'before', offset: 0 });
    });

    test('puts the line above or below the row under the pointer', () => {
        expect(reorderSlotAt(ROWS, 50, 5)).toEqual({ index: 0, side: 'before' });
        expect(reorderSlotAt(ROWS, 50, 15)).toEqual({ index: 0, side: 'after' });
        expect(reorderSlotAt(ROWS, 50, 30)).toEqual({ index: 1, side: 'before' });
    });

    test('keeps a line in the gap between rows and just past the ends, and none further away or beside the list', () => {
        expect(reorderSlotAt(ROWS, 50, 21)).toEqual({ index: 0, side: 'after' });
        expect(reorderSlotAt(ROWS, 50, 23)).toEqual({ index: 1, side: 'before' });
        expect(reorderSlotAt(ROWS, 50, 75)).toEqual({ index: 2, side: 'after' });
        expect(reorderSlotAt(ROWS, 50, 90)).toBeNull();
        expect(reorderSlotAt(ROWS, 140, 30)).toBeNull();
    });

    test('counts where a row lands after it left its place', () => {
        expect(reorderLanding(0, { index: 2, side: 'after' })).toBe(2);
        expect(reorderLanding(0, { index: 2, side: 'before' })).toBe(1);
        expect(reorderLanding(2, { index: 0, side: 'before' })).toBe(0);
        expect(reorderLanding(1, { index: 0, side: 'after' })).toBe(1);
        expect(reorderLanding(1, { index: 2, side: 'before' })).toBe(1);
    });

    test('moves an undefined entry without removing it from the list', () => {
        expect(moveItem(['start', undefined, 'end'], 1, 0)).toEqual([undefined, 'start', 'end']);
        expect(moveItem(['start', 'end'], 4, 0)).toEqual(['start', 'end']);
    });

    test('moves an item and leaves the list it was given alone', () => {
        const list = ['a', 'b', 'c'];

        expect(moveItem(list, 0, 2)).toEqual(['b', 'c', 'a']);
        expect(moveItem(list, 2, 0)).toEqual(['c', 'a', 'b']);
        expect(moveItem(list, 1, 9)).toEqual(['a', 'c', 'b']);
        expect(list).toEqual(['a', 'b', 'c']);
    });
});
