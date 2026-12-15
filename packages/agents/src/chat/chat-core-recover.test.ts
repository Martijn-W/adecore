import { expect, spyOn, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ChatInfo, ChatItem } from '@adecore/agent-contracts';
import { AgentHost } from '../host/agent-host.ts';
import { ProviderRegistry } from '../providers/registry.ts';
import { claudeStoppingOnResume, fakeClaude } from '../testing/fake-claude.ts';
import { inProcess, type FakeCli, type InProcessCli } from '../testing/fake-cli.ts';
import { fakeCodexWith } from '../testing/fake-codex.ts';
import { claudeProvider } from '../testing/providers.ts';
import { AttachmentStore } from './attachment-store.ts';
import { ChatCore } from './chat-core.ts';
import { ChatLog } from './chat-log.ts';
import { ChatStore } from './chat-store.ts';

const providers = new ProviderRegistry({
    detect: async () => ({ installed: true, version: 'test' }),
    providers: [
        {
            ...claudeProvider,
            createBackend: () => ({
                running: true,
                pid: null,
                start: async () => undefined,
                sendTurn: () => undefined,
                compact: () => undefined,
                interrupt: () => undefined,
                respondApproval: () => false,
                respondQuestion: () => false,
                stop: () => undefined,
                dispose: async () => undefined
            })
        }
    ]
});

function info(chatId: string, cwd: string, patch: Partial<ChatInfo> = {}): ChatInfo {
    return {
        chatId,
        provider: 'claude',
        cwd,
        agentSessionId: null,
        model: null,
        selection: { model: 'claude-sonnet-5', options: {} },
        runtimeMode: 'full-access',
        status: 'idle',
        running: false,
        activeTurnId: null,
        slashCommands: [],
        usage: { contextTokens: 0, contextWindow: null, costUsd: 0, turns: 0 },
        createdAt: 0,
        ...patch
    };
}

function runningTurn(id: string): ChatItem {
    return { id, kind: 'turn', createdAt: 1, turnId: id, state: 'running', origin: 'user', endedAt: null, costUsd: 0 };
}

test('a start reads in full only the chats whose turn was running, also when only the log says so', async () => {
    const home = await mkdtemp(join(tmpdir(), 'adecore-recover-'));
    const store = new ChatStore(home);
    await store.write('idle', info('idle', home), [{ id: 'u1', kind: 'user', createdAt: 1, turnId: null, text: 'hi' }]);
    await store.write('busy', info('busy', home, { status: 'running', activeTurnId: 't1' }), [runningTurn('t1')]);
    // The host went down after the turn started and before a snapshot held it.
    await store.write('logged', info('logged', home), [], { seq: 0, resetSeq: 0 });
    const log = new ChatLog(store.logPath('logged'), { seq: 0, resetSeq: 0, lines: [] });
    log.append({ type: 'item', item: runningTurn('t2') }, 1);
    log.append({ type: 'info', info: info('logged', home, { status: 'running', activeTurnId: 't2' }) }, 1);
    log.close();

    const read = spyOn(store, 'read');
    const manager = new ChatCore({ attachments: new AttachmentStore(home), store, providers });

    try {
        await manager.recoverInterrupted();
        expect(new Set(read.mock.calls.map(([chatId]) => chatId))).toEqual(new Set(['busy', 'logged']));
        expect(manager.get('idle')).toBeUndefined();
        expect(manager.get('busy')).toBeDefined();
        expect(manager.get('logged')).toBeDefined();
    } finally {
        await manager.shutdown();
        await rm(home, { recursive: true, force: true });
    }
});

test('a start loads an idle chat that ran commands in the background and tells the host what it lost', async () => {
    const home = await mkdtemp(join(tmpdir(), 'adecore-recover-'));
    const store = new ChatStore(home);
    const background = [{ id: 'b1', kind: 'shell' as const, description: 'Watch CI', command: 'gh run watch 42 --exit-status', startedAt: 1 }];
    await store.write('watching', info('watching', home, { background }), [{ id: 'u1', kind: 'user', createdAt: 1, turnId: 't1', text: 'watch the run' }]);
    const told: Array<{ chatId: string; noteId: string; commands: string[] }> = [];

    const manager = new ChatCore({
        attachments: new AttachmentStore(home),
        store,
        providers,
        hooks: {
            lostWork: async (chatId, lost) => {
                told.push({ chatId, noteId: lost.noteId, commands: lost.commands.map((command) => command.command ?? '') });
            }
        }
    });

    try {
        await manager.recoverInterrupted();
        const chat = manager.get('watching')!;
        expect(told).toEqual([{ chatId: 'watching', noteId: 'lost:b1', commands: ['gh run watch 42 --exit-status'] }]);
        expect(chat.info.background).toEqual([]);
        expect(chat.thread.get('lost:b1')).toMatchObject({ kind: 'note', text: expect.stringContaining('"gh run watch 42 --exit-status"') });
        expect(chat.owesRestartWake('lost:b1')).toBe(true);
    } finally {
        await manager.shutdown();
        await rm(home, { recursive: true, force: true });
    }
});

test('a host that throws on hearing the lost work still gets the chat loaded and opened', async () => {
    const home = await mkdtemp(join(tmpdir(), 'adecore-recover-'));
    const store = new ChatStore(home);
    const background = [{ id: 'b1', kind: 'shell' as const, description: '', command: 'gh run watch', startedAt: 1 }];
    await store.write('watching', info('watching', home, { background }), []);
    const opened: string[] = [];
    const logged = spyOn(console, 'error').mockImplementation(() => {});

    const manager = new ChatCore({
        attachments: new AttachmentStore(home),
        store,
        providers,
        hooks: {
            lostWork: () => {
                throw new Error('the host is down');
            },
            opened: async (session) => {
                opened.push(session.id);
            }
        }
    });

    try {
        await manager.recoverInterrupted();
        expect(opened).toEqual(['watching']);
        expect(manager.get('watching')?.thread.get('lost:b1')).toBeDefined();
        expect(logged).toHaveBeenCalled();
    } finally {
        logged.mockRestore();
        await manager.shutdown();
        await rm(home, { recursive: true, force: true });
    }
});

/* A CLI wrapper that refuses a resume of `sessionIds` with only the line on stderr and exit 1, before any frame. */
function stderrOnResume(sessionIds: ReadonlySet<string>): FakeCli {
    return (io) => {
        const resume = io.argv.find((arg) => arg.startsWith('--resume='))?.slice('--resume='.length);

        if (resume === undefined || !sessionIds.has(resume)) {
            return fakeClaude(io);
        }

        io.err(`No conversation found with session ID: ${resume}\n`);
        io.exit(1);

        return { onLine: () => undefined };
    };
}

/* A CLI wrapper that keeps every line each launch read on stdin, one list per launch. */
function hearing(cli: FakeCli, heard: string[][]): FakeCli {
    return (io) => {
        const lines: string[] = [];
        heard.push(lines);
        const program = cli(io);

        return {
            onLine: (line) => {
                lines.push(line);
                program.onLine(line);
            }
        };
    };
}

test.each([
    ['an error result and stderr', (gone: ReadonlySet<string>) => claudeStoppingOnResume(gone, 'missing')],
    ['stderr alone', stderrOnResume]
])('a Claude conversation gone on resume (%s) delivers that send in a new session that hears the thread', async (_shape, cli) => {
    const gone = new Set<string>();
    const heard: string[][] = [];
    const claude = inProcess(hearing(cli(gone), heard));
    const { home, chats, untilSettled, close } = await claudeHost(claude);

    try {
        await chats.create({ chatId: 'chat', provider: 'claude', cwd: home });
        await chats.send('chat', 'the lexer reads tabs wrong');
        await untilSettled();
        const sessionId = chats.get('chat')!.info.agentSessionId!;
        // The CLI's store loses the conversation, as an ephemeral home does on a new machine.
        gone.add(sessionId);
        await chats.restart('chat');
        const launches = claude.started.length;

        await chats.send('chat', 'fix it', {}, [{ name: 'shot.png', mime: 'image/png', data: Buffer.from('png bytes').toString('base64') }]);
        await untilSettled();
        const items = chats.get('chat')!.thread.list();
        const sent = items.filter((item) => item.kind === 'user' && item.text === 'fix it');
        const path = sent[0]?.kind === 'user' ? sent[0].attachments?.[0]?.path : undefined;
        const reply = items.findLast((item) => item.kind === 'assistant');
        expect(claude.started.slice(launches).map((started) => started.argv.some((arg) => arg.startsWith('--resume')))).toEqual([true, false]);
        expect(claude.started[launches]!.argv).toContain(`--resume=${sessionId}`);
        expect(items.filter((item) => item.kind === 'turn').map((item) => item.kind === 'turn' && item.state)).toEqual(['done', 'done']);
        expect(sent).toHaveLength(1);
        expect(path).toBeString();
        // The CLI hears a JSON line, which doubles every backslash of a Windows path.
        expect(heard.at(-1)!.filter((line) => line.includes('fix it'))).toEqual([expect.stringContaining(JSON.stringify(path!).slice(1, -1))]);
        expect(reply?.kind === 'assistant' ? reply.text : '').toContain('the lexer reads tabs wrong');
        expect(reply?.kind === 'assistant' ? reply.text : '').toContain('fix it');
        expect(items.some((item) => item.kind === 'note' && item.text.includes('Your message went on in a new session'))).toBe(true);
        expect(chats.get('chat')!.info.agentSessionId).not.toBeNull();
        expect(chats.get('chat')!.info.agentSessionId).not.toBe(sessionId);
    } finally {
        await close();
    }
});

test('a new session that refuses as well fails the send without a third start', async () => {
    let refusing = false;

    const claude = inProcess((io) => {
        if (!refusing) {
            return fakeClaude(io);
        }

        io.err('No conversation found with session ID: any\n');
        io.exit(1);

        return { onLine: () => undefined };
    });

    const { home, chats, untilSettled, close } = await claudeHost(claude);

    try {
        await chats.create({ chatId: 'chat', provider: 'claude', cwd: home });
        await chats.send('chat', 'the lexer reads tabs wrong');
        await untilSettled();
        refusing = true;
        await chats.restart('chat');
        const launches = claude.started.length;

        await chats.send('chat', 'fix it');
        await untilSettled();
        const items = chats.get('chat')!.thread.list();
        expect(claude.started.slice(launches).map((started) => started.argv.some((arg) => arg.startsWith('--resume')))).toEqual([true, false]);
        expect(items.filter((item) => item.kind === 'turn').map((item) => item.kind === 'turn' && item.state)).toEqual(['done', 'error']);
        expect(items.filter((item) => item.kind === 'user' && item.text === 'fix it')).toHaveLength(1);
    } finally {
        await close();
    }
});

/* A host over the fake Claude Code, and a wait for the chat to settle, looked at after every chat event without a clock. */
async function claudeHost(claude: InProcessCli) {
    const home = await mkdtemp(join(tmpdir(), 'adecore-recover-'));

    const host = await AgentHost.open({
        dataDir: home,
        env: { HOME: home, PATH: process.env.PATH },
        background: false,
        command: ['claude'],
        spawn: claude.spawn
    });

    const chats = host.chats;
    const waiting: Array<() => void> = [];
    chats.observe(() => queueMicrotask(() => waiting.splice(0).forEach((look) => look())));
    const settled = (): boolean => chats.get('chat')?.info.activeTurnId === null && (chats.get('chat')?.info.queue ?? []).length === 0;

    const untilSettled = (): Promise<void> =>
        new Promise((resolve) => {
            const look = (): void => {
                if (settled()) {
                    resolve();
                } else {
                    waiting.push(look);
                }
            };

            look();
        });

    const close = async (): Promise<void> => {
        await host.close();
        await rm(home, { recursive: true, force: true });
    };

    return { home, chats, untilSettled, close };
}

test.each([
    ['at once', false],
    ['once the command it left running in the background ended', true]
])('a send whose Codex thread the API refuses goes on by itself in a new thread that hears the thread, %s', async (_shape, serving) => {
    const home = await mkdtemp(join(tmpdir(), 'adecore-recover-'));
    const rejected = new Set<string>();
    const codex = inProcess(fakeCodexWith({ rejectsHistory: rejected }));
    const host = await AgentHost.open({
        dataDir: home,
        env: { HOME: home, PATH: process.env.PATH },
        background: false,
        command: ['claude'],
        codexCommand: ['codex'],
        spawn: codex.spawn
    });
    const chats = host.chats;
    const waiting: Array<() => void> = [];
    chats.observe(() => queueMicrotask(() => waiting.splice(0).forEach((look) => look())));
    const settled = (): boolean => chats.get('chat')?.info.activeTurnId === null && (chats.get('chat')?.info.queue ?? []).length === 0;
    // Looked at after every chat event; no clock is involved.
    const untilSettled = (): Promise<void> =>
        new Promise((resolve) => {
            const look = (): void => {
                if (settled()) {
                    resolve();
                } else {
                    waiting.push(look);
                }
            };
            look();
        });
    const turn = async (text: string): Promise<void> => {
        await chats.send('chat', text);
        await untilSettled();
    };
    const notes = (): string[] =>
        chats
            .get('chat')!
            .thread.list()
            .flatMap((item) => (item.kind === 'note' ? [item.text] : []));

    try {
        await chats.create({ chatId: 'chat', provider: 'codex', cwd: home });
        await turn(serving ? 'the lexer reads tabs wrong\nserve' : 'the lexer reads tabs wrong');
        const threadId = chats.get('chat')!.info.agentSessionId!;
        rejected.add(threadId);

        const launches = codex.started.length;

        if (serving) {
            // A new thread would leave the dev server behind, so the send waits in its turn and says why.
            await chats.send('chat', 'fix it');
            await new Promise<void>((resolve) => {
                const look = (): void => {
                    if (notes().some((text) => text.includes('background work of the old session'))) {
                        resolve();
                    } else {
                        waiting.push(look);
                    }
                };
                look();
            });
            expect(codex.started).toHaveLength(launches);
            expect(chats.get('chat')!.info.activeTurnId).not.toBeNull();
            expect(chats.get('chat')!.info.agentSessionId).toBeNull();

            codex.started.at(-1)!.runLater();
            await untilSettled();
        } else {
            await turn('fix it');
        }

        const items = chats.get('chat')!.thread.list();
        expect(items.filter((item) => item.kind === 'turn').map((item) => item.kind === 'turn' && item.state)).toEqual(['done', 'done']);
        expect(notes().filter((text) => text.includes('Your message went on in a new session'))).toHaveLength(1);
        // The API's body, headers and all, stays out of the thread.
        expect(notes().some((text) => text.includes('x-codex-turn-state'))).toBe(false);
        expect(codex.started).toHaveLength(launches + 1);
        const reply = items.findLast((item) => item.kind === 'assistant');
        expect(reply?.kind === 'assistant' ? reply.text : '').toContain('the lexer reads tabs wrong');
        expect(reply?.kind === 'assistant' ? reply.text : '').toContain('fix it');
        // A resume keeps the thread's id; only a new thread has another.
        expect(chats.get('chat')!.info.agentSessionId).not.toBeNull();
        expect(chats.get('chat')!.info.agentSessionId).not.toBe(threadId);
        // The send went on by itself in its own turn, so the thread shows it once.
        expect(items.filter((item) => item.kind === 'user' && item.text === 'fix it')).toHaveLength(1);
        expect(chats.get('chat')!.historyOwed).toBe(false);
    } finally {
        await host.close();
        await rm(home, { recursive: true, force: true });
    }
});
