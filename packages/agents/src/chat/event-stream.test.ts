import { expect, test } from 'bun:test';
import { readEventData } from './event-stream.ts';

async function* pieces(bytes: Uint8Array, size: number) {
    for (let i = 0; i < bytes.length; i += size) {
        yield bytes.subarray(i, i + size);
    }
}

test('reads mixed line endings, split UTF-8, and multi-line data regardless of chunk size', async () => {
    const bytes = new TextEncoder().encode(': keepalive\r\n\r\ndata: 🌱\r\ndata: more\r\n\r\ndata: last\r\rdata: incomplete');

    for (let size = 1; size <= bytes.length; size++) {
        const events: string[] = [];

        await readEventData(pieces(bytes, size), bytes.length, 'Too large', (data) => {
            events.push(data);
        });

        expect(events).toEqual(['🌱\nmore', 'last']);
    }
});

test('finishes the current chunk when a complete event signals the end', async () => {
    const chunk = new TextEncoder().encode('data: end\n\ndata: usage\n\n');
    const events: string[] = [];

    await readEventData(pieces(new Uint8Array([...chunk, ...chunk]), chunk.length), chunk.length, 'Too large', (data) => {
        events.push(data);

        return data === 'end';
    });

    expect(events).toEqual(['end', 'usage']);
});

test('limits bytes even while waiting for the first line break', async () => {
    const bytes = new TextEncoder().encode('data: 🌱'.repeat(1024));

    await expect(readEventData(pieces(bytes, 7), bytes.length - 1, 'Too large', () => false)).rejects.toThrow('Too large');
});
