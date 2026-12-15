import { describe, expect, test } from 'bun:test';
import { AGENT_REQUEST_SCHEMAS, type AgentRequestType } from '@adecore/agent-contracts';
import { ChatError } from '../chat-error.ts';
import type { ChatCore } from '../chat/chat-core.ts';
import type { ProviderAccountsService } from '../providers/accounts/service.ts';
import type { ProviderRegistry } from '../providers/registry.ts';
import type { UsageMonitor } from '../usage/limits/monitor.ts';
import type { UsageService } from '../usage/usage-service.ts';
import { accountHandlers, chatHandlers, usageHandlers } from './handlers.ts';

type Call = [string, ...unknown[]];

/* An object whose every method records how it was called and answers with its own name. */
function recorder<T>(calls: Call[], extra: Record<string, unknown> = {}): T {
    const method =
        (name: string) =>
        (...args: unknown[]): string => {
            calls.push([name, ...args]);

            return `${name} result`;
        };

    return new Proxy(extra, {
        get: (target, name) => (name in target ? target[name as string] : method(String(name)))
    }) as T;
}

function chatsRig() {
    const calls: Call[] = [];
    const preferences: Call[] = [];
    const chats = recorder<ChatCore>(calls, { composerPreferences: { set: (...args: unknown[]) => preferences.push(['set', ...args]) } });
    const providers = { list: async () => [{ kind: 'claude' }] } as unknown as ProviderRegistry;

    return { calls, preferences, handlers: chatHandlers(chats, providers) };
}

describe('the handlers of a host', () => {
    test('answer every agent request, and nothing else', () => {
        const { handlers } = chatsRig();
        const accounts = accountHandlers(recorder<ProviderAccountsService>([]));
        const usage = usageHandlers(recorder<UsageService>([]), recorder<UsageMonitor>([]));
        const all = Object.keys({ ...handlers, ...accounts, ...usage }).sort();
        expect(all).toEqual((Object.keys(AGENT_REQUEST_SCHEMAS) as AgentRequestType[]).sort());
    });

    test('hand a chat request to the core with the client that asked', async () => {
        const { calls, preferences, handlers } = chatsRig();
        expect(await handlers['chat.history']({ chatId: 'chat-1', cursor: 'c1', limit: 20 }, 'client-1')).toBe('history result' as never);
        expect(await handlers['chat.attach']({ chatId: 'chat-1', historyLimit: 40, since: 7 }, 'client-1')).toBe('attachWithBookmarks result' as never);
        expect(await handlers['chat.attach']({ chatId: 'chat-2', create: { provider: 'codex', cwd: '/work' } }, 'client-1')).toBe(
            'attachWithBookmarks result' as never
        );
        expect(await handlers['chat.clear']({ chatId: 'chat-1' }, 'client-1')).toEqual({});
        expect(await handlers['chat.cancel']({ chatId: 'chat-1', subagents: true }, 'client-1')).toEqual({});
        expect(await handlers['chat.unqueue']({ chatId: 'chat-1', messageId: 'm1' }, 'client-1')).toEqual({ message: 'unqueue result' } as never);
        expect(await handlers['chat.setPreferences']({ runtimeMode: 'supervised' }, 'client-1')).toEqual({});
        expect(calls).toEqual([
            ['history', 'chat-1', 'c1', 20],
            ['attachWithBookmarks', 'chat-1', 'client-1', 40, 7, undefined],
            ['attachWithBookmarks', 'chat-2', 'client-1', undefined, undefined, { provider: 'codex', cwd: '/work' }],
            ['clear', 'chat-1', false],
            ['cancel', 'chat-1', true, true],
            ['unqueue', 'chat-1', 'm1']
        ]);
        expect(preferences).toEqual([['set', 'client-1', { runtimeMode: 'supervised' }]]);
    });

    test('send a message with only the extras the payload names', async () => {
        const { calls, handlers } = chatsRig();
        await handlers['chat.send']({ chatId: 'chat-1', text: 'hello', delivery: 'queue' }, 'client-1');

        expect(calls).toEqual([
            ['send', 'chat-1', 'hello', { delivery: 'queue', mentions: undefined, skills: undefined, chats: undefined, quoteSource: undefined }, undefined]
        ]);
    });

    test('write a queued message anew with the extras and files the payload names, and refuse one without text or a file', async () => {
        const { calls, handlers } = chatsRig();
        const payload = { chatId: 'chat-1', messageId: 'm1', text: 'changed', mentions: ['notes.md'] };

        expect(await handlers['chat.editQueued'](payload, 'client-1')).toEqual({ message: 'editQueued result' } as never);
        expect(calls).toEqual([['editQueued', 'chat-1', 'm1', 'changed', { mentions: ['notes.md'] }, undefined]]);
        expect(AGENT_REQUEST_SCHEMAS['chat.editQueued'].payload.safeParse({ chatId: 'chat-1', messageId: 'm1', text: '  ' }).success).toBe(false);
    });

    test('list the providers and wrap what a list answers', async () => {
        const { handlers } = chatsRig();
        expect(await handlers['provider.list']({}, 'client-1')).toEqual({ providers: [{ kind: 'claude' }] } as never);
        expect(await handlers['chat.list']({}, 'client-1')).toEqual({ chats: 'list result', sendsOnce: true } as never);
    });

    test('list every chat whole, or without its commands when the client asks', async () => {
        const info = { chatId: 'chat-1', status: 'idle', slashCommands: ['compact', 'review'], skills: ['deploy'], createdAt: 1 };
        const chats = { list: () => [info] } as unknown as ChatCore;
        const handlers = chatHandlers(chats, {} as ProviderRegistry);

        expect(await handlers['chat.list']({}, 'client-1')).toEqual({ chats: [info], sendsOnce: true } as never);
        expect(await handlers['chat.list']({ omitCommands: true }, 'client-1')).toEqual({
            chats: [{ chatId: 'chat-1', status: 'idle', slashCommands: [], createdAt: 1 }],
            sendsOnce: true
        } as never);
    });

    test('refuse what only a host with more than chats can do', () => {
        const { handlers } = chatsRig();

        for (const type of ['chat.fork', 'chat.forkInfo', 'chat.summarize', 'chat.continueOn'] as const) {
            const handler = handlers[type] as () => unknown;
            expect(handler).toThrow(ChatError);

            try {
                handler();
            } catch (e) {
                expect((e as ChatError).code).toBe('chat-unsupported');
            }
        }
    });

    test('hand the account and usage requests to their services', async () => {
        const calls: Call[] = [];
        const accounts = accountHandlers(recorder<ProviderAccountsService>(calls));

        const usage = usageHandlers(
            recorder<UsageService>(calls),
            recorder<UsageMonitor>(calls, { refresh: async (force: boolean) => calls.push(['refresh', force]) })
        );

        expect(await accounts['accounts.list']({}, 'client-1')).toBe('snapshot result' as never);
        expect(await accounts['accounts.watchLogin']({ id: 'work' }, 'client-1')).toEqual({});
        expect(await usage['usage.subscribe']({}, 'client-1')).toEqual({});
        expect(await usage['usage.unsubscribe']({}, 'client-1')).toEqual({});
        expect(await usage['usage.refreshLimits']({}, 'client-1')).toBe('snapshot result' as never);
        expect(calls).toEqual([
            ['snapshot'],
            ['watchLogin', 'work'],
            ['follow', 'client-1'],
            ['watch', 'client-1'],
            ['unfollow', 'client-1'],
            ['unwatch', 'client-1'],
            ['refresh', true],
            ['snapshot']
        ]);
    });
});
