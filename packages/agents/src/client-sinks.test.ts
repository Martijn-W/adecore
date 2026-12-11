import { describe, expect, test } from 'bun:test';
import { ClientSinks, WatchedSinks } from './client-sinks.ts';

test('a late unsubscribe cannot release a replacement using the same callback', () => {
    const released: string[] = [];
    const heard: string[] = [];
    const sinks = new ClientSinks<string>((id) => released.push(id));
    const receive = (event: string) => heard.push(event);
    const previous = sinks.subscribe('a', receive);
    const current = sinks.subscribe('a', receive);
    previous();
    sinks.emit('first');

    expect(heard).toEqual(['first']);
    expect(released).toEqual([]);

    current();
    current();
    sinks.to('a', 'second');

    expect(heard).toEqual(['first']);
    expect(released).toEqual(['a']);
});

describe('WatchedSinks', () => {
    test('an event reaches only the clients that watch', () => {
        const sinks = new WatchedSinks<string>();
        const heard: string[] = [];
        sinks.subscribe('a', (event) => heard.push(`a:${event}`));
        sinks.subscribe('b', (event) => heard.push(`b:${event}`));
        sinks.emit('one');
        sinks.watch('b');
        sinks.emit('two');
        sinks.unwatch('b');
        sinks.emit('three');

        expect(heard).toEqual(['b:two']);
    });

    test('a replacement keeps watching when its predecessor disconnects late', () => {
        const sinks = new WatchedSinks<string>();
        const heard: string[] = [];
        const previous = sinks.subscribe('a', (event) => heard.push('old:' + event));
        sinks.watch('a');
        const current = sinks.subscribe('a', (event) => heard.push(event));
        sinks.watch('a');
        previous();
        sinks.emit('first');
        current();
        sinks.subscribe('a', (event) => heard.push(event));
        sinks.emit('second');

        expect(heard).toEqual(['first']);
    });

    test('a client that unsubscribes stops watching, so a new sink does not inherit it', () => {
        const sinks = new WatchedSinks<string>();
        const heard: string[] = [];
        sinks.watch('a');
        sinks.subscribe('a', (event) => heard.push(event))();
        sinks.subscribe('a', (event) => heard.push(`again:${event}`));
        sinks.emit('one');

        expect(heard).toEqual([]);
    });
});
