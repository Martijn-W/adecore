import { expect, test } from 'bun:test';
import type { DrawingElement } from './protocol.ts';
import { rebaseDrawingElements } from './rebase.ts';

test('rebases a paste of 20,000 shapes over a restack', () => {
    const first: DrawingElement = { kind: 'rect', id: 'first', x: 0, y: 0, w: 100, h: 50, stroke: 'ink', strokeWidth: 2, seed: 1 };
    const last = { ...first, id: 'last' };
    const paste = Array.from({ length: 20_000 }, (_, i) => ({ ...first, id: `pasted-${i}`, x: i }));
    const mine = [first, ...paste, last];
    const start = performance.now();
    const merged = rebaseDrawingElements([first, last], mine, [last, first]);
    const elapsed = performance.now() - start;

    // Looking up the previous shape in the growing stack for each insertion took over 400 ms here.
    expect(elapsed).toBeLessThan(150);
    expect(merged.ok && merged.elements.length).toBe(paste.length + 2);
    expect(merged.ok && merged.elements.at(-1)?.id).toBe(paste.at(-1)?.id);
});
