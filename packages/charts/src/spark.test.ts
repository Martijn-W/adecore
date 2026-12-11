import { expect, test } from 'bun:test';
import { sparkColumns } from './spark.ts';

test('a long gap in a million buckets leaves the scale and the final column intact', () => {
    const values = Array<number | null>(1_000_000).fill(null);
    values[0] = 4;
    values[values.length - 1] = 8;
    const columns = sparkColumns(values, 100, 24);

    expect(columns.map((column) => column.height)).toEqual([12, 24]);
});

test('the columns of a sparkline fill its width on whole pixels, 2px apart', () => {
    const columns = sparkColumns([4, 0, null, 8], 46, 20);
    expect(columns.map((column) => column.x)).toEqual([0, 12, 36]);
    expect(columns.every((column) => column.width === 10)).toBe(true);
    expect(columns.at(-1)!.x + columns.at(-1)!.width).toBe(46);
});

test('a zero is a one-pixel baseline, and the smallest count is a 4px bar rounded by half its width', () => {
    const columns = sparkColumns([100, 0, 1], 22, 16);

    expect(columns.map((column) => [column.height, column.radius, column.zero])).toEqual([
        [16, 3, false],
        [1, 0, true],
        [4, 3, false]
    ]);
});

test('a small count stays 4px tall beside a large one, however wide the columns are', () => {
    const columns = sparkColumns([100, 1, 100, 1, 100, 1, 100], 96, 24);
    expect(columns[1]!.width).toBe(12);
    expect(columns[1]!.height).toBe(4);
});
