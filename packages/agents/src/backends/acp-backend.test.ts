import { describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { ChatAttachment, RuntimeMode } from '@adecore/agent-contracts';
import grokInterject from '../chat/fixtures/grok-1.0.70-interject.json';
import { fakeAcpCapture, recordedCapture, type AcpPromptScript } from '../testing/fake-acp-capture.ts';
import { fakeAcpV2With, type FakeAcpV2Options } from '../testing/fake-acp-v2.ts';
import { fakeAcpWith, type FakeAcpOptions } from '../testing/fake-acp.ts';
import { inProcess, type FakeCli } from '../testing/fake-cli.ts';
import { ManualClock } from '../testing/manual-clock.ts';
import { ACP_PROMPT_LIMITS, createAcpBackend, STOP_DEADLINE_MS, type AcpAgentSpec, type AcpUsageReport } from './acp-backend.ts';
import type { AcpSessionInfo } from './acp-protocol.ts';
import type { BackendEvent, BackendLaunch, ChatBackend, TurnInput } from './backend.ts';

type Frame = { id?: unknown; method?: string; params?: Record<string, unknown>; result?: unknown; error?: unknown };

const SPEC: AcpAgentSpec = {
    name: 'Fake',
    modes: { supervised: ['ask'], 'auto-accept-edits': ['edit'], 'full-access': ['yolo'] }
};

const launch: BackendLaunch = {
    command: ['fake-acp'],
    cwd: '/tmp',
    env: {},
    selection: { model: 'fake-small', options: {} },
    modelName: 'Fake small',
    runtimeMode: 'supervised',
    resume: null,
    generation: 1,
    instructions: null,
    resumeNote: null
};

function turn(text: string): TurnInput {
    return { promptId: `prompt-${text}`, text, preamble: null, attachments: [], mentions: [], skills: [] };
}

function run(options: FakeAcpOptions = {}, overrides: Partial<BackendLaunch> = {}, spec: AcpAgentSpec = SPEC, agent: FakeCli = fakeAcpWith(options)) {
    const sent: Frame[] = [];
    const events: BackendEvent[] = [];
    const waiters: Array<{ match(event: BackendEvent): boolean; resolve(event: BackendEvent): void }> = [];

    const fake = inProcess((io) => {
        const program = agent(io);

        return {
            onLine: (line) => {
                sent.push(JSON.parse(line) as Frame);
                program.onLine(line);
            }
        };
    });

    const backend: ChatBackend = createAcpBackend(spec)(
        { ...launch, ...overrides, spawn: fake.spawn },
        {
            onEvent: (event) => {
                events.push(event);

                for (const waiter of waiters.splice(0)) {
                    if (waiter.match(event)) {
                        waiter.resolve(event);
                    } else {
                        waiters.push(waiter);
                    }
                }
            }
        }
    );

    const next = <T extends BackendEvent['type']>(type: T, match: (event: Extract<BackendEvent, { type: T }>) => boolean = () => true) => {
        const fits = (event: BackendEvent): boolean => event.type === type && match(event as Extract<BackendEvent, { type: T }>);

        const raised = events.find(fits);

        if (raised) {
            return Promise.resolve(raised as Extract<BackendEvent, { type: T }>);
        }

        return new Promise<Extract<BackendEvent, { type: T }>>((resolve) => {
            waiters.push({ match: fits, resolve: (event) => resolve(event as Extract<BackendEvent, { type: T }>) });
        });
    };

    return { backend, events, sent, started: fake.started, next, methods: () => sent.flatMap((frame) => (frame.method ? [frame.method] : [])) };
}

function sessionOf(events: BackendEvent[]): string {
    const session = events.find((event) => event.type === 'session');

    return session?.type === 'session' ? (session.agentSessionId ?? '') : '';
}

test('a turn opens a session, carries the instructions in front of the first prompt and ends on the prompt response', async () => {
    const fake = run({}, { instructions: 'Be brief.' });
    await fake.backend.start();
    expect(fake.methods()).toEqual(['initialize', 'session/new']);
    const client = { name: 'agents', title: 'Agents', version: '0.1.0' };

    // The newest version, in the keys of both: an agent of version 1 reads `clientInfo` and `clientCapabilities`.
    expect(fake.sent[0]).toMatchObject({
        jsonrpc: '2.0',
        params: {
            protocolVersion: 2,
            // A sign-in for a terminal is asked for in the way of either version.
            clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false, subagents: {}, auth: { terminal: true } },
            clientInfo: client,
            info: client,
            capabilities: { auth: { terminal: {} } }
        }
    });
    // Copilot's opt-in events mean nothing to another agent.
    expect(fake.sent[0]?.params).not.toHaveProperty(['clientCapabilities', '_meta']);
    expect(fake.events[0]).toMatchObject({ type: 'session', model: 'fake-small', effectiveRuntimeMode: 'supervised', permissionMode: 'ask' });
    fake.backend.sendTurn(turn('hello'));
    const done = await fake.next('turn.done');
    expect(done).toEqual({ type: 'turn.done', promptId: 'prompt-hello', costUsd: 0.01, state: 'done' });
    expect(fake.events.find((event) => event.type === 'text.done')).toMatchObject({ text: 'echo: Be brief.\n\nhello' });
    expect(fake.events.some((event) => event.type === 'thinking.done')).toBe(true);
    expect(fake.events.find((event) => event.type === 'usage')).toEqual({ type: 'usage', contextTokens: 1200, contextWindow: 200000, costUsd: 0.01 });
    fake.backend.sendTurn(turn('again'));
    await fake.next('turn.done', (event) => event.promptId === 'prompt-again');
    expect(fake.events.filter((event) => event.type === 'text.done').at(-1)).toMatchObject({ text: 'echo: again' });
    await fake.backend.dispose();
});

test('a message that goes on under its id after a thought keeps its earlier text', async () => {
    const fake = run();
    await fake.backend.start();
    fake.backend.sendTurn(turn('continued'));
    await fake.next('turn.done');
    const message = fake.events.filter((event) => 'ref' in event && event.ref === 'message-m1');

    // The thread appends each delta to the item and takes the text of a `text.done` as the whole item.
    expect(message).toEqual([
        { type: 'text.delta', ref: 'message-m1', text: 'First. ' },
        { type: 'text.done', ref: 'message-m1', text: 'First. ' },
        { type: 'text.delta', ref: 'message-m1', text: 'Second.' },
        { type: 'text.done', ref: 'message-m1', text: 'First. Second.' },
        { type: 'text.final', ref: 'message-m1' }
    ]);

    await fake.backend.dispose();
});

test('a turn whose response reports usage hands it to the spec, with the session, folder and model it ran in', async () => {
    const reports: AcpUsageReport[] = [];
    const usage = { totalTokens: 1500, inputTokens: 1100, outputTokens: 400, thoughtTokens: 50, cachedReadTokens: 1000 };
    const fake = run({ turnUsage: usage }, { selection: { model: 'fake-large', options: {} } }, { ...SPEC, onUsage: (report) => reports.push(report) });
    await fake.backend.start();
    fake.backend.sendTurn(turn('hello'));
    await fake.next('turn.done');

    expect(reports).toEqual([
        { sessionId: sessionOf(fake.events), cwd: '/tmp', model: 'fake-large', input: 100, cacheRead: 1000, cacheWrite: 0, output: 400, reasoning: 50 }
    ]);

    await fake.backend.dispose();
});

test('a turn without usage reports nothing', async () => {
    const reports: AcpUsageReport[] = [];
    const fake = run({}, {}, { ...SPEC, onUsage: (report) => reports.push(report) });
    await fake.backend.start();
    fake.backend.sendTurn(turn('hello'));
    await fake.next('turn.done');
    expect(reports).toEqual([]);
    await fake.backend.dispose();
});

test('a permission request becomes an approval, and the answer goes back as the option the agent offered', async () => {
    const fake = run();
    await fake.backend.start();
    fake.backend.sendTurn(turn('tool: ls'));
    const approval = await fake.next('approval.requested');
    expect(approval).toMatchObject({ toolName: 'Bash', input: { command: 'ls' }, description: 'Run ls', canAllowAlways: true });
    expect(fake.backend.respondApproval(approval.requestId, 'allow-always')).toBe(true);
    expect(fake.backend.respondApproval(approval.requestId, 'allow')).toBe(false);
    await fake.next('turn.done');
    expect(fake.sent.find((frame) => frame.method === undefined)).toMatchObject({ result: { outcome: { outcome: 'selected', optionId: 'always' } } });
    expect(fake.events.find((event) => event.type === 'tool.done')).toEqual({ type: 'tool.done', ref: 'call-1', output: 'ran ls (always)', state: 'done' });
    await fake.backend.dispose();
});

test('a denial goes back as the reject option and the call fails', async () => {
    const fake = run();
    await fake.backend.start();
    fake.backend.sendTurn(turn('tool: rm -rf build'));
    const approval = await fake.next('approval.requested');
    fake.backend.respondApproval(approval.requestId, 'deny');
    await fake.next('turn.done');
    expect(fake.events.find((event) => event.type === 'tool.done')).toMatchObject({ state: 'error', output: 'rejected' });
    await fake.backend.dispose();
});

for (const [runtimeMode, prompt, asks] of [
    ['full-access', 'tool: ls', false],
    ['auto-accept-edits', 'edit: notes.md', false],
    ['auto-accept-edits', 'tool: ls', true]
] as Array<[RuntimeMode, string, boolean]>) {
    test(`an agent without modes in ${runtimeMode} ${asks ? 'still asks' : 'is answered by the backend'} for "${prompt}"`, async () => {
        const fake = run({ modes: [] }, { runtimeMode });
        await fake.backend.start();
        expect(fake.events[0]).not.toHaveProperty('permissionMode');
        fake.backend.sendTurn(turn(prompt));

        if (asks) {
            await fake.next('approval.requested');
            expect(fake.events.some((event) => event.type === 'turn.done')).toBe(false);
        } else {
            await fake.next('turn.done');
            expect(fake.events.some((event) => event.type === 'approval.requested')).toBe(false);
            expect(fake.sent.find((frame) => frame.method === undefined)).toMatchObject({ result: { outcome: { outcome: 'selected', optionId: 'once' } } });
        }

        await fake.backend.dispose();
    });
}

const RUIMTE_LIKE: BackendLaunch['mcpServers'] = [
    { name: 'own', url: 'http://127.0.0.1:4210/mcp', headers: { Authorization: 'Bearer token' }, allowTools: true },
    { name: 'events', url: 'http://127.0.0.1:9000/sse', transport: 'sse' }
];

test('every session request names the MCP servers over a transport the agent takes, and leaves the rest out with a note', async () => {
    const fake = run({ mcp: { http: true } }, { mcpServers: RUIMTE_LIKE });
    await fake.backend.start();
    expect(fake.sent.find((frame) => frame.method === 'session/new')?.params?.mcpServers).toEqual([
        { type: 'http', name: 'own', url: 'http://127.0.0.1:4210/mcp', headers: [{ name: 'Authorization', value: 'Bearer token' }] }
    ]);
    expect(fake.events[0]).toEqual({ type: 'note', level: 'warning', text: 'Fake takes no MCP servers over SSE, so it runs without events.' });
    const sessionId = sessionOf(fake.events);
    await fake.backend.dispose();

    const resumed = run({ mcp: { http: true, sse: true } }, { resume: sessionId, generation: 2, mcpServers: RUIMTE_LIKE });
    await resumed.backend.start();
    expect(resumed.sent.find((frame) => frame.method === 'session/load')?.params?.mcpServers).toHaveLength(2);
    expect(resumed.events.some((event) => event.type === 'note')).toBe(false);
    await resumed.backend.dispose();
});

test('a server that names a token variable carries the value of that variable in its header', async () => {
    const servers: BackendLaunch['mcpServers'] = [{ name: 'own', url: 'http://127.0.0.1:4210/mcp', tokenVariable: 'OWN_TOKEN', allowTools: true }];
    const fake = run({ mcp: { http: true } }, { env: { OWN_TOKEN: 'secret' }, mcpServers: servers });
    await fake.backend.start();
    expect(fake.sent.find((frame) => frame.method === 'session/new')?.params?.mcpServers).toEqual([
        { type: 'http', name: 'own', url: 'http://127.0.0.1:4210/mcp', headers: [{ name: 'Authorization', value: 'Bearer secret' }] }
    ]);
    await fake.backend.dispose();
});

test('an agent that needs a flag to run the tools of a server gets it on its line for each server that allows its tools', async () => {
    const fake = run({ mcp: { http: true } }, { mcpServers: RUIMTE_LIKE }, { ...SPEC, allowToolsArgs: (name) => [`--allow-tool=${name}`] });
    await fake.backend.start();
    expect(fake.started[0]?.argv).toEqual(['--allow-tool=own']);
    await fake.backend.dispose();
});

test('an agent without HTTP gets no servers and still starts', async () => {
    const fake = run({}, { mcpServers: RUIMTE_LIKE });
    await fake.backend.start();
    expect(fake.sent.find((frame) => frame.method === 'session/new')?.params?.mcpServers).toEqual([]);
    expect(fake.events.filter((event) => event.type === 'note')).toHaveLength(2);
    expect(fake.events.some((event) => event.type === 'session')).toBe(true);
    await fake.backend.dispose();
});

test('a tool of a server passed with allowTools runs without an approval in supervised mode', async () => {
    const fake = run({ mcp: { http: true } }, { mcpServers: RUIMTE_LIKE });
    await fake.backend.start();
    fake.backend.sendTurn(turn('mcp: own node_new'));
    await fake.next('turn.done');
    expect(fake.events.some((event) => event.type === 'approval.requested')).toBe(false);
    expect(fake.sent.find((frame) => frame.method === undefined)).toMatchObject({ result: { outcome: { outcome: 'selected', optionId: 'once' } } });
    await fake.backend.dispose();
});

test('a Grok tool of a server whose name holds __ is matched against the whole name', async () => {
    const fake = run({ mcp: { http: true } }, { mcpServers: [{ name: 'own__events', url: 'http://127.0.0.1:4210/mcp', allowTools: true }] });
    await fake.backend.start();
    fake.backend.sendTurn(turn('use_tool: own__events__delete'));
    await fake.next('turn.done');
    expect(fake.events.some((event) => event.type === 'approval.requested')).toBe(false);
    await fake.backend.dispose();
});

for (const [label, servers, prompt] of [
    ['a server of its own configuration under another name', [{ name: 'own', url: 'http://127.0.0.1:4210/mcp', allowTools: true }], 'mcp: other node_new'],
    ['a server passed without allowTools', [{ name: 'own', url: 'http://127.0.0.1:4210/mcp' }], 'mcp: own node_new'],
    ['a server the agent could not take', [{ name: 'own', url: 'http://127.0.0.1:4210/mcp', transport: 'sse', allowTools: true }], 'mcp: own node_new'],
    ['a server Grok names with one more __ part', [{ name: 'own__events', url: 'http://127.0.0.1:4210/mcp', allowTools: true }], 'use_tool: own__delete']
] as Array<[string, BackendLaunch['mcpServers'], string]>) {
    test(`a tool of ${label} still asks`, async () => {
        const fake = run({ mcp: { http: true } }, { mcpServers: servers });
        await fake.backend.start();
        fake.backend.sendTurn(turn(prompt));
        await fake.next('approval.requested');
        expect(fake.sent.some((frame) => frame.method === undefined)).toBe(false);
        await fake.backend.dispose();
    });
}

for (const names of [
    ['own', 'own'],
    ['own', 'own__events']
]) {
    test(`a launch with the MCP servers ${names.join(' and ')} is refused, as a tool name could belong to either`, async () => {
        const servers = names.map((name, index) => ({ name, url: 'http://127.0.0.1:4210/mcp', allowTools: index === 0 }));
        const fake = run({ mcp: { http: true } }, { mcpServers: servers });
        await expect(fake.backend.start()).rejects.toThrow(`MCP servers "${names[0]}" and "${names[1]}" cannot both go along`);
        expect(fake.sent).toEqual([]);
    });
}

test('a cancel ends a running turn on the response the agent sends after it', async () => {
    const fake = run();
    await fake.backend.start();
    fake.backend.sendTurn(turn('slow'));
    await fake.next('text.delta');
    fake.backend.interrupt();
    expect(await fake.next('turn.done')).toEqual({ type: 'turn.done', promptId: 'prompt-slow', costUsd: 0.01, state: 'aborted' });
    expect(fake.methods().at(-1)).toBe('session/cancel');
    await fake.backend.dispose();
});

test('a cancel answers an open permission request as cancelled and withdraws it', async () => {
    const fake = run();
    await fake.backend.start();
    fake.backend.sendTurn(turn('tool: ls'));
    const approval = await fake.next('approval.requested');
    fake.backend.interrupt();
    expect(await fake.next('turn.done')).toMatchObject({ state: 'aborted' });
    expect(fake.events).toContainEqual({ type: 'request.withdrawn', requestId: approval.requestId });
    expect(fake.sent.find((frame) => frame.method === undefined)).toMatchObject({ result: { outcome: { outcome: 'cancelled' } } });
    expect(fake.backend.respondApproval(approval.requestId, 'allow')).toBe(false);
    await fake.backend.dispose();
});

test("a steer reaches Grok's running tool as `_x.ai/interject`, and the same turn finishes the tool and follows the message without a cancel", async () => {
    const grok: AcpAgentSpec = { name: 'Grok', kind: 'grok', modes: { supervised: ['default'] }, steer: 'interject' };
    const fake = run({}, { selection: { model: 'grok-4.7', options: {} } }, grok, fakeAcpCapture(recordedCapture(grokInterject)));
    const message = 'While that runs: end your reply with the word banana.';
    await fake.backend.start();
    fake.backend.sendTurn(turn('Run the shell command `sleep 15` once and wait for it.'));
    const tool = await fake.next('tool.started');
    expect(await fake.backend.steerTurn?.(turn(message))).toBe(true);
    expect(await fake.next('turn.done')).toMatchObject({ state: 'done' });

    const toolDone = fake.events.findIndex((event) => event.type === 'tool.done' && event.ref === tool.ref);
    const reply = fake.events.findLastIndex((event) => event.type === 'text.done');

    expect(fake.sent).toContainEqual(expect.objectContaining({ method: '_x.ai/interject', params: { sessionId: 'grok-session-1', text: message } }));
    expect(fake.methods()).not.toContain('session/cancel');
    expect(fake.events[toolDone]).toMatchObject({ state: 'done' });
    expect(fake.events[reply]).toMatchObject({ text: expect.stringMatching(/banana$/) });
    expect(toolDone).toBeLessThan(reply);
    expect(fake.events.filter((event) => event.type === 'turn.done')).toHaveLength(1);
    await fake.backend.dispose();
});

// After T3 Code's `promptInactivityTimeout` for Antigravity; the host's quiet watch gives the note, nothing stops the agent.
test('an agent whose prompts go silent has the quiet watch start again after each update, but not while a call runs or a request waits', async () => {
    const types = (events: readonly BackendEvent[]) => events.map((event) => event.type);
    const silent = run({}, {}, { ...SPEC, silentPrompts: true });
    await silent.backend.start();
    silent.events.length = 0;
    silent.backend.sendTurn(turn('slow'));
    await silent.next('text.delta');

    expect(types(silent.events).slice(-2)).toEqual(['text.delta', 'quiet.watch']);

    silent.backend.interrupt();
    await silent.next('turn.done');
    silent.events.length = 0;
    silent.backend.sendTurn(turn('tool: ls'));
    const asked = await silent.next('approval.requested');
    const waiting = types(silent.events);

    expect(waiting.slice(waiting.indexOf('tool.started'))).not.toContain('quiet.watch');

    silent.backend.respondApproval(asked.requestId, 'allow');
    await silent.next('turn.done');
    const answered = types(silent.events);

    expect(answered.slice(answered.indexOf('tool.started'), answered.indexOf('tool.done'))).not.toContain('quiet.watch');
    expect(answered.slice(answered.indexOf('tool.done'))).toContain('quiet.watch');
    await silent.backend.dispose();

    const other = run();
    await other.backend.start();
    other.backend.sendTurn(turn('slow'));
    await other.next('text.delta');
    expect(other.events.at(-1)?.type).toBe('text.delta');
    await other.backend.dispose();
});

test('a steer between prompts, or one the agent refuses, leaves the message for the next turn', async () => {
    const fake = run({}, {}, { ...SPEC, steer: 'interject' });
    await fake.backend.start();
    expect(await fake.backend.steerTurn?.(turn('between turns'))).toBe(false);
    expect(fake.methods()).not.toContain('_x.ai/interject');
    fake.backend.sendTurn(turn('slow'));
    await fake.next('text.delta');
    expect(await fake.backend.steerTurn?.(turn('refused'))).toBe(false);
    expect(fake.methods()).toContain('_x.ai/interject');
    await fake.backend.dispose();
});

describe('a steer into a silent prompt of an agent that steers with another prompt', () => {
    const silentSpec: AcpAgentSpec = { ...SPEC, steer: 'prompt', silentPrompts: true };

    // The first prompt sends no update at all, as agy's does after a failure upstream.
    const silent = (second: AcpPromptScript): FakeCli =>
        fakeAcpCapture({
            sessionId: 'silent-session',
            initialize: { protocolVersion: 1, agentCapabilities: {} },
            sessionNew: { sessionId: 'silent-session' },
            commands: [],
            setConfigOption: {},
            promptUpdates: [],
            promptResponse: { stopReason: 'end_turn' },
            prompts: [{ updates: [], held: true }, second]
        });

    // Refuses every `session/prompt` after the first, the way an agent that takes none while one runs would.
    const refusing = (agent: FakeCli): FakeCli => {
        return (io) => {
            const program = agent(io);
            let prompts = 0;

            return {
                onLine: (line) => {
                    const frame = JSON.parse(line) as Frame;

                    if (frame.method === 'session/prompt' && ++prompts > 1) {
                        io.out({ jsonrpc: '2.0', id: frame.id, error: { code: -32603, message: 'A prompt is already running' } });

                        return;
                    }

                    program.onLine(line);
                }
            };
        };
    };

    const settled = async (steer: Promise<boolean>): Promise<boolean | 'rejected' | 'pending'> => {
        let outcome: boolean | 'rejected' | 'pending' = 'pending';
        steer.then(
            (taken) => {
                outcome = taken;
            },
            () => {
                outcome = 'rejected';
            }
        );

        for (let i = 0; i < 20; i++) {
            await new Promise<void>((resolve) => setImmediate(resolve));
        }

        return outcome;
    };

    test('is taken when the agent answers the silent prompt and goes on with both in one turn', async () => {
        const fake = run(
            {},
            {},
            silentSpec,
            silent({ updates: [{ answer: 0 }, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Both heard.' } }] })
        );
        await fake.backend.start();
        fake.backend.sendTurn(turn('silent'));
        expect(await fake.backend.steerTurn?.(turn('also this'))).toBe(true);
        expect(await fake.next('turn.done')).toMatchObject({ promptId: 'prompt-silent', state: 'done' });
        expect(fake.events.filter((event) => event.type === 'turn.done')).toHaveLength(1);
        expect(fake.events.find((event) => event.type === 'text.done')).toMatchObject({ text: 'Both heard.' });
        await fake.backend.dispose();
    });

    test('is refused when the agent turns the second prompt down, and the silent turn still ends on a Stop', async () => {
        const clock = new ManualClock();
        const fake = run({}, { clock }, silentSpec, refusing(silent({ updates: [] })));
        await fake.backend.start();
        fake.backend.sendTurn(turn('silent'));
        expect(await fake.backend.steerTurn?.(turn('also this'))).toBe(false);
        expect(fake.events.some((event) => event.type === 'turn.done')).toBe(false);
        fake.backend.interrupt({ byPerson: true });
        clock.advance(STOP_DEADLINE_MS);
        expect(fake.events.filter((event) => event.type === 'turn.done')).toEqual([expect.objectContaining({ promptId: 'prompt-silent', state: 'aborted' })]);
        await fake.backend.dispose();
    });

    // Whether the agent took it before its process went is unknown, so the chat keeps the message for a retry.
    test('that the agent never answers fails as unanswered once a Stop ends the process, and the turn ends once', async () => {
        const clock = new ManualClock();
        const fake = run({}, { clock }, silentSpec, silent({ updates: [], held: true }));
        await fake.backend.start();
        fake.backend.sendTurn(turn('silent'));
        const steer = fake.backend.steerTurn!(turn('also this'));
        expect(await settled(steer)).toBe('pending');

        fake.backend.interrupt({ byPerson: true });
        clock.advance(STOP_DEADLINE_MS);
        expect(await settled(steer)).toBe('rejected');
        expect(fake.events.filter((event) => event.type === 'turn.done')).toEqual([expect.objectContaining({ promptId: 'prompt-silent', state: 'aborted' })]);
        await fake.backend.dispose();
    });
});

test('an agent whose spec names no way to steer leaves the backend without steerTurn, so a message queues', () => {
    expect(run().backend.steerTurn).toBeUndefined();
});

test('an interrupt between turns ends the turn the session opened', async () => {
    const fake = run();
    await fake.backend.start();
    fake.backend.interrupt();
    expect(await fake.next('turn.done')).toEqual({ type: 'turn.done', state: 'aborted', costUsd: 0 });
    await fake.backend.dispose();
});

test('a resume loads the session without replaying its history into the thread, and repeats the resume note', async () => {
    const first = run();
    await first.backend.start();
    const sessionId = sessionOf(first.events);
    first.backend.sendTurn(turn('hello'));
    await first.next('turn.done');
    await first.backend.dispose();

    const second = run({}, { resume: sessionId, generation: 2, instructions: 'Never repeated.', resumeNote: 'Linked context.' });
    await second.backend.start();
    expect(second.methods()).toEqual(['initialize', 'session/load']);
    expect(sessionOf(second.events)).toBe(sessionId);
    second.backend.sendTurn(turn('history?'));
    await second.next('turn.done');
    const texts = second.events.flatMap((event) => (event.type === 'text.done' ? [event.text] : []));
    expect(texts).toEqual(['prompts before: 1']);
    const prompt = second.sent.find((frame) => frame.method === 'session/prompt')?.params?.prompt as Array<{ text: string }>;
    expect(prompt[0]?.text).toBe('Linked context.\n\nhistory?');
    await second.backend.dispose();
});

test('an agent that can resume is resumed rather than loaded', async () => {
    const first = run({ resumeSession: true });
    await first.backend.start();
    const sessionId = sessionOf(first.events);
    await first.backend.dispose();
    const second = run({ resumeSession: true }, { resume: sessionId, generation: 2 });
    await second.backend.start();
    expect(second.methods()).toEqual(['initialize', 'session/resume']);
    await second.backend.dispose();
});

test('a session the agent no longer has, or cannot continue, starts a new one with a note', async () => {
    const gone = run({}, { resume: 'no-such-session' });
    await gone.backend.start();
    expect(gone.methods()).toEqual(['initialize', 'session/load', 'session/new']);
    expect(gone.events[0]).toMatchObject({ type: 'note', level: 'warning' });
    await gone.backend.dispose();
    const unable = run({ loadSession: false }, { resume: 'any' });
    await unable.backend.start();
    expect(unable.methods()).toEqual(['initialize', 'session/new']);
    expect(unable.events[0]).toMatchObject({ type: 'note', text: 'Fake cannot continue a session it ran before. Started a new one.' });
    await unable.backend.dispose();
});

test('the runtime mode picks the agent mode, the selection the model, and the host hears what the session offers', async () => {
    const sessions: AcpSessionInfo[] = [];

    const fake = run(
        {},
        { runtimeMode: 'full-access', selection: { model: 'fake-large', options: {} } },
        { ...SPEC, onSession: (info) => sessions.push(info) }
    );

    await fake.backend.start();

    expect(fake.sent.filter((frame) => frame.method?.startsWith('session/set')).map((frame) => [frame.method, frame.params])).toEqual([
        ['session/set_mode', { sessionId: sessionOf(fake.events), modeId: 'yolo' }],
        ['session/set_config_option', { sessionId: sessionOf(fake.events), configId: 'model', value: 'fake-large' }]
    ]);
    expect(sessions[0]?.models?.models.map((model) => model.id)).toEqual(['fake-small', 'fake-large']);
    expect(fake.events.find((event) => event.type === 'session')).toMatchObject({ model: 'fake-large', permissionMode: 'yolo' });
    fake.backend.sendTurn(turn('mode?'));
    await fake.next('turn.done');
    expect(fake.events.filter((event) => event.type === 'text.done').at(-1)).toMatchObject({ text: 'mode: yolo, model: fake-large' });
    await fake.backend.dispose();
});

test('an effort is set after the model, against the efforts the selected model offers', async () => {
    const fake = run({ reasoningEffort: 'accept' }, { selection: { model: 'fake-large', options: { effort: 'xhigh' } } });
    await fake.backend.start();

    expect(fake.sent.filter((frame) => frame.method === 'session/set_config_option').map((frame) => frame.params)).toEqual([
        { sessionId: sessionOf(fake.events), configId: 'model', value: 'fake-large' },
        { sessionId: sessionOf(fake.events), configId: 'reasoning_effort', value: 'xhigh' }
    ]);
    expect(fake.events.some((event) => event.type === 'note')).toBe(false);
    await fake.backend.dispose();

    const unchanged = run({ reasoningEffort: 'accept' }, { selection: { model: 'fake-small', options: { effort: 'low' } } });
    await unchanged.backend.start();
    expect(unchanged.methods()).not.toContain('session/set_config_option');
    await unchanged.backend.dispose();
});

test('an effort the agent refuses leaves a note and the session starts', async () => {
    const fake = run({ reasoningEffort: 'reject' }, { selection: { model: 'fake-small', options: { effort: 'high' } } });
    await fake.backend.start();

    expect(fake.events).toContainEqual({
        type: 'note',
        level: 'warning',
        text: 'Fake kept its reasoning at Low instead of High.'
    });

    fake.backend.sendTurn(turn('hello'));
    expect(await fake.next('turn.done')).toMatchObject({ state: 'done' });
    await fake.backend.dispose();
});

// Grok over protocol 1, as T3 Code's mock gives it (`_meta.reasoningEfforts` per model); no capture of our own shows it.
test('an effort a model lists in its `_meta` goes on session/set_model for the model switched to, and a refusal leaves a note', async () => {
    const fake = run({ legacyModels: true, reasoningEffort: 'accept' }, { selection: { model: 'fake-large', options: { effort: 'xhigh' } } });
    await fake.backend.start();

    expect(fake.sent.filter((frame) => frame.method === 'session/set_model').map((frame) => frame.params)).toEqual([
        { sessionId: sessionOf(fake.events), modelId: 'fake-large' },
        { sessionId: sessionOf(fake.events), modelId: 'fake-large', _meta: { reasoningEffort: 'xhigh' } }
    ]);
    expect(fake.events.some((event) => event.type === 'note')).toBe(false);
    await fake.backend.dispose();

    const refused = run({ legacyModels: true, reasoningEffort: 'reject' }, { selection: { model: 'fake-small', options: { effort: 'high' } } });
    await refused.backend.start();
    expect(refused.events).toContainEqual({ type: 'note', level: 'warning', text: 'Fake kept its reasoning at Low instead of High.' });
    await refused.backend.dispose();
});

test('models reported the older way are switched with session/set_model, and an unknown one leaves the agent its own', async () => {
    const legacy = run({ legacyModels: true }, { selection: { model: 'fake-large', options: {} } });
    await legacy.backend.start();
    expect(legacy.methods()).toContain('session/set_model');
    await legacy.backend.dispose();
    const unknown = run({}, { selection: { model: 'fake-huge', options: {} }, modelName: 'Fake huge' });
    await unknown.backend.start();
    expect(unknown.methods()).not.toContain('session/set_config_option');
    expect(unknown.events).toContainEqual({ type: 'note', level: 'warning', text: 'Fake does not offer Fake huge. It runs fake-small.' });
    await unknown.backend.dispose();
});

test('a mode wider than the runtime mode, with nothing narrower on offer, refuses to start', async () => {
    const fake = run({ modes: ['yolo'] });
    await expect(fake.backend.start()).rejects.toThrow('Fake runs in yolo, which allows more than supervised, and offers no narrower mode');
    expect(fake.backend.running).toBe(false);
});

test('an agent that needs a login is authenticated with the method the spec names, or fails with the hint', async () => {
    const signed = run({ authMethod: 'token' }, {}, { ...SPEC, authMethod: 'token' });
    await signed.backend.start();
    expect(signed.methods()).toEqual(['initialize', 'session/new', 'authenticate', 'session/new']);
    await signed.backend.dispose();
    const unsigned = run({ authMethod: 'token' }, {}, { ...SPEC, authMethod: null, loginHint: 'Run `fake login` in a terminal.' });
    await expect(unsigned.backend.start()).rejects.toThrow('Fake is not signed in. Run `fake login` in a terminal.');
});

test('an agent the host names no sign-in for is authenticated with the only one it runs itself, never with one of several or one for a terminal', async () => {
    const sole = run({ authMethod: 'browser' });
    await sole.backend.start();
    expect(sole.methods()).toEqual(['initialize', 'session/new', 'authenticate', 'session/new']);
    await sole.backend.dispose();

    const choice = run({ authMethod: 'browser', signIns: [{ id: 'key', name: 'API key', type: 'env_var' }] }, {}, { ...SPEC, loginHint: 'Sign in first.' });
    await expect(choice.backend.start()).rejects.toThrow('Fake is not signed in. Sign in first.');
    expect(choice.methods()).toEqual(['initialize', 'session/new']);

    const terminal = run({ noBrowser: true, signIns: [{ id: 'terminal-login', name: 'Log in', type: 'terminal', args: ['--login'] }] });
    await expect(terminal.backend.start()).rejects.toThrow('Fake is not signed in.');
    expect(terminal.methods()).toEqual(['initialize', 'session/new']);
});

test('an image goes along as an image block, and one that cannot be read refuses the turn', async () => {
    const folder = mkdtempSync(join(tmpdir(), 'acp-image-'));
    const path = join(folder, 'shot.png');
    writeFileSync(path, Buffer.from('iVBORw0KGgo=', 'base64'));
    const image = { id: 'a', name: 'shot.png', mime: 'image/png', path, size: 8 } as unknown as ChatAttachment;
    const fake = run();
    await fake.backend.start();
    fake.backend.sendTurn({ ...turn('look'), attachments: [image] });
    await fake.next('turn.done');
    const prompt = fake.sent.find((frame) => frame.method === 'session/prompt')?.params?.prompt as Array<Record<string, unknown>>;
    expect(prompt.map((block) => block.type)).toEqual(['text', 'image']);
    expect(prompt[1]).toEqual({ type: 'image', mimeType: 'image/png', data: 'iVBORw0KGgo=' });
    expect(() => fake.backend.sendTurn({ ...turn('again'), attachments: [{ ...image, path: join(folder, 'gone.png') }] })).toThrow(
        'Could not read attached image "shot.png". Attach it again and retry.'
    );

    await fake.backend.dispose();
    rmSync(folder, { recursive: true, force: true });
});

test('a PDF goes along whole where the agent takes embedded context, and any other file as a link', async () => {
    const folder = mkdtempSync(join(tmpdir(), 'acp-files-'));
    const file = (name: string, mime: string, bytes: Buffer): ChatAttachment => {
        const path = join(folder, name);
        writeFileSync(path, bytes);

        return { id: name, name, mime, path, size: bytes.length };
    };

    const pdf = file('spec.pdf', 'application/pdf', Buffer.from('%PDF-1.7'));
    const sheet = file('data.xlsx', 'application/vnd.ms-excel', Buffer.from([1, 2, 3]));
    const large = { ...file('large.pdf', 'application/pdf', Buffer.from('%PDF')), size: ACP_PROMPT_LIMITS.pdf + 1 };

    const prompted = async (embeddedContext: boolean): Promise<Array<Record<string, unknown>>> => {
        const fake = run({ embeddedContext });
        await fake.backend.start();
        fake.backend.sendTurn({ ...turn('read these'), attachments: [pdf, sheet, large] });
        await fake.next('turn.done');
        await fake.backend.dispose();

        return fake.sent.find((frame) => frame.method === 'session/prompt')?.params?.prompt as Array<Record<string, unknown>>;
    };

    const link = (attachment: ChatAttachment) => ({
        type: 'resource_link',
        uri: pathToFileURL(attachment.path).href,
        name: attachment.name,
        size: attachment.size,
        mimeType: attachment.mime
    });

    try {
        const embedded = await prompted(true);

        expect(embedded.slice(1)).toEqual([
            {
                type: 'resource',
                resource: { uri: pathToFileURL(pdf.path).href, mimeType: 'application/pdf', blob: Buffer.from('%PDF-1.7').toString('base64') }
            },
            link(sheet),
            link(large)
        ]);
        // Only what the agent has to open itself is also named by its path.
        expect(embedded[0]?.text).toBe(`read these\n\nAttached files:\n- ${sheet.path} (data.xlsx)\n- ${large.path} (large.pdf)`);
        expect((await prompted(false)).slice(1)).toEqual([link(pdf), link(sheet), link(large)]);
    } finally {
        rmSync(folder, { recursive: true, force: true });
    }
});

test('a crash during a turn is the exit, not a second turn end', async () => {
    const fake = run();
    await fake.backend.start();
    fake.backend.sendTurn(turn('crash'));
    expect(await fake.next('exit')).toMatchObject({ exitCode: 1 });
    expect(fake.events.some((event) => event.type === 'turn.done')).toBe(false);
    expect(fake.backend.running).toBe(false);
});

test('the commands an agent lists before it names the session reach the thread and the spec', async () => {
    const listed: string[][] = [];
    const fake = run({ commands: ['compact', 'goal'] }, {}, { ...SPEC, onCommands: (commands) => listed.push(commands) });
    await fake.backend.start();
    const session = fake.events.findIndex((event) => event.type === 'session' && event.agentSessionId !== null);
    expect(fake.events.slice(session + 1)).toContainEqual({ type: 'session', agentSessionId: null, model: null, slashCommands: ['compact', 'goal'] });
    expect(listed).toEqual([['compact', 'goal']]);
    await fake.backend.dispose();
});

test('compact sends the agent its own command as a prompt where it lists one, and says it cannot where the list has none', async () => {
    const listing = run({ commands: ['compact'] });
    await listing.backend.start();
    listing.backend.compact();
    await listing.next('turn.done');
    const prompt = listing.sent.find((frame) => frame.method === 'session/prompt');
    expect(prompt?.params?.prompt).toEqual([{ type: 'text', text: '/compact' }]);
    await listing.backend.dispose();

    const silent = run({ commands: ['goal'] });
    await silent.backend.start();
    silent.backend.compact();
    expect(silent.events.find((event) => event.type === 'note')).toMatchObject({ text: 'Fake cannot compact its context.' });
    expect(silent.methods()).not.toContain('session/prompt');
    await silent.backend.dispose();
});

test('a compact asked before a loaded session lists its commands waits for the list, and for no longer than a short bound', async () => {
    const first = run();
    await first.backend.start();
    const resume = sessionOf(first.events);
    await first.backend.dispose();

    const clock = new ManualClock();
    const listing = run({ commands: ['compact'], commandsLater: true }, { resume, clock });
    await listing.backend.start();
    listing.backend.compact();
    clock.advance(100);
    expect(listing.methods()).not.toContain('session/prompt');
    listing.started[0]?.runLater();
    await listing.next('turn.done');
    expect(listing.sent.find((frame) => frame.method === 'session/prompt')?.params?.prompt).toEqual([{ type: 'text', text: '/compact' }]);
    expect(listing.events.some((event) => event.type === 'note')).toBe(false);
    await listing.backend.dispose();

    const silentClock = new ManualClock();
    const silent = run({ commandsLater: true }, { resume, clock: silentClock });
    await silent.backend.start();
    silent.backend.compact();
    expect(silent.events.some((event) => event.type === 'note')).toBe(false);
    silentClock.advance(2_000);
    expect(silent.events.find((event) => event.type === 'note')).toMatchObject({ text: 'Fake cannot compact its context.' });
    expect(silent.events.at(-1)).toEqual({ type: 'turn.done', state: 'done', costUsd: 0 });
    expect(silent.methods()).not.toContain('session/prompt');
    await silent.backend.dispose();
});

test('a model switch the agent failed for another reason than a refusal is tried again at the next start', async () => {
    const fake = run({ configFailures: 1 }, { selection: { model: 'fake-large', options: {} }, modelName: 'Fake large' });
    await fake.backend.start();
    expect(fake.events.find((event) => event.type === 'note')).toMatchObject({
        level: 'warning',
        text: expect.stringContaining('did not switch to Fake large')
    });
    expect(fake.events.find((event) => event.type === 'session')).toMatchObject({ model: 'fake-small' });
    await fake.backend.dispose();

    const sent = fake.sent.length;
    const events = fake.events.length;
    await fake.backend.start();
    expect(fake.sent.slice(sent).filter((frame) => frame.method === 'session/set_config_option')).toMatchObject([
        { params: { configId: 'model', value: 'fake-large' } }
    ]);
    expect(fake.events.slice(events).find((event) => event.type === 'session')).toMatchObject({ model: 'fake-large' });
    await fake.backend.dispose();
});

test('a mentioned text file inside the folder goes along as a resource block where the agent takes embedded context', async () => {
    const base = realpathSync(mkdtempSync(join(tmpdir(), 'acp-mention-')));
    const cwd = join(base, 'project');
    mkdirSync(join(cwd, 'src'), { recursive: true });
    writeFileSync(join(cwd, 'src', 'a.ts'), 'export const a = 1;\n');
    writeFileSync(join(cwd, 'big.txt'), 'x'.repeat(300 * 1024));
    writeFileSync(join(cwd, 'blob.bin'), Buffer.from([1, 0, 2]));
    writeFileSync(join(base, 'outside.txt'), 'secret');
    const mentions = ['src/a.ts', 'big.txt', 'blob.bin', '../outside.txt', join(base, 'outside.txt'), 'missing.ts', 'src'];

    const prompted = async (embeddedContext: boolean): Promise<Array<Record<string, unknown>>> => {
        const fake = run({ embeddedContext }, { cwd });
        await fake.backend.start();
        fake.backend.sendTurn({ ...turn('read @src/a.ts'), mentions });
        await fake.next('turn.done');
        await fake.backend.dispose();

        return fake.sent.find((frame) => frame.method === 'session/prompt')?.params?.prompt as Array<Record<string, unknown>>;
    };

    try {
        const embedded = await prompted(true);

        expect(embedded).toEqual([
            { type: 'text', text: 'read @src/a.ts' },
            { type: 'resource', resource: { uri: pathToFileURL(join(cwd, 'src', 'a.ts')).href, text: 'export const a = 1;\n' } }
        ]);
        expect(await prompted(false)).toEqual([{ type: 'text', text: 'read @src/a.ts' }]);
    } finally {
        rmSync(base, { recursive: true, force: true });
    }
});

test('a running session takes another mode, model and effort in place', async () => {
    const fake = run({ reasoningEffort: 'accept' });
    await fake.backend.start();
    const took = await fake.backend.reconfigure!({ selection: { model: 'fake-large', options: { effort: 'xhigh' } }, runtimeMode: 'full-access' });
    expect(took).toBe(true);
    expect(fake.started).toHaveLength(1);
    expect(fake.methods().slice(2)).toEqual(['session/set_mode', 'session/set_config_option', 'session/set_config_option']);
    expect(fake.sent.at(-1)?.params).toMatchObject({ configId: 'reasoning_effort', value: 'xhigh' });
    expect(fake.events.filter((event) => event.type === 'session').at(-1)).toMatchObject({
        model: 'fake-large',
        effectiveRuntimeMode: 'full-access',
        permissionMode: 'yolo'
    });
    fake.backend.sendTurn(turn('mode?'));
    await fake.next('turn.done');
    expect(fake.events.find((event) => event.type === 'text.done')).toMatchObject({ text: 'mode: yolo, model: fake-large' });
    await fake.backend.dispose();
});

test('an agent that lists an option and has no method to set it takes the older request', async () => {
    const fake = run({ noConfigMethod: true });
    await fake.backend.start();
    expect(await fake.backend.reconfigure!({ selection: { model: 'fake-large', options: {} }, runtimeMode: 'supervised' })).toBe(true);
    expect(fake.methods().slice(2)).toEqual(['session/set_config_option', 'session/set_model']);
    expect(fake.sent.at(-1)?.params).toMatchObject({ modelId: 'fake-large' });
    await fake.backend.dispose();
});

test('a model the session does not offer is left to a new process', async () => {
    const fake = run();
    await fake.backend.start();
    expect(await fake.backend.reconfigure!({ selection: { model: 'fake-huge', options: {} }, runtimeMode: 'supervised' })).toBe(false);
    expect(fake.methods()).toEqual(['initialize', 'session/new']);
    await fake.backend.dispose();
});

test('a mode narrowed in place holds for the next request of an agent without modes', async () => {
    const fake = run({ modes: [] }, { runtimeMode: 'full-access' });
    await fake.backend.start();
    expect(await fake.backend.reconfigure!({ selection: launch.selection, runtimeMode: 'supervised' })).toBe(true);
    fake.backend.sendTurn(turn('tool: ls'));
    await fake.next('approval.requested');
    expect(fake.sent.some((frame) => frame.method === undefined)).toBe(false);
    await fake.backend.dispose();
});

test('a request that only offers to allow always is a person’s to answer, also in full access', async () => {
    const fake = run({ modes: [], onlyAllowAlways: true }, { runtimeMode: 'full-access' });
    await fake.backend.start();
    fake.backend.sendTurn(turn('tool: ls'));
    const approval = await fake.next('approval.requested');
    expect(fake.sent.some((frame) => frame.method === undefined)).toBe(false);
    fake.backend.respondApproval(approval.requestId, 'allow');
    await fake.next('turn.done');
    expect(fake.sent.find((frame) => frame.method === undefined)).toMatchObject({ result: { outcome: { outcome: 'selected', optionId: 'always' } } });
    await fake.backend.dispose();
});

test('accept edits answers an edit only inside the chat’s folders, with symlinks followed', async () => {
    const base = realpathSync(mkdtempSync(join(tmpdir(), 'acp-paths-')));
    const cwd = join(base, 'project');
    const extra = join(base, 'extra');
    mkdirSync(join(cwd, 'src'), { recursive: true });
    mkdirSync(extra);
    mkdirSync(join(base, 'elsewhere'));
    symlinkSync(join(base, 'elsewhere'), join(cwd, 'linked'));

    const asked = async (path: string): Promise<boolean> => {
        const fake = run({ modes: [] }, { cwd, folders: [extra], runtimeMode: 'auto-accept-edits' });
        await fake.backend.start();
        fake.backend.sendTurn(turn(`edit: ${path}`));
        const event = await Promise.race([fake.next('approval.requested'), fake.next('turn.done')]);
        await fake.backend.dispose();

        return event.type === 'approval.requested';
    };

    try {
        expect(await asked('src/new.md')).toBe(false);
        expect(await asked(join(extra, 'notes.md'))).toBe(false);
        expect(await asked('../elsewhere/notes.md')).toBe(true);
        expect(await asked(join(base, 'elsewhere', 'notes.md'))).toBe(true);
        expect(await asked('linked/notes.md')).toBe(true);
    } finally {
        rmSync(base, { recursive: true, force: true });
    }
});

test('a prompt left open past a person’s Stop ends after the deadline, and the process with it', async () => {
    const clock = new ManualClock();
    const fake = run({ ignoresCancel: true }, { clock });
    await fake.backend.start();
    fake.backend.sendTurn(turn('slow'));
    await fake.next('text.delta');
    fake.backend.interrupt({ byPerson: true });
    clock.advance(STOP_DEADLINE_MS - 1);
    expect(fake.events.some((event) => event.type === 'turn.done')).toBe(false);
    clock.advance(1);
    expect(fake.events.find((event) => event.type === 'note')).toEqual({
        type: 'note',
        level: 'warning',
        text: 'Fake did not stop within 15 seconds, so its process was ended. Your next message continues the conversation in a new one.'
    });
    expect(fake.events.slice(-2)).toEqual([
        { type: 'turn.done', promptId: 'prompt-slow', costUsd: 0, state: 'aborted', replaceProcess: true },
        { type: 'exit', exitCode: 0 }
    ]);
    expect(fake.backend.running).toBe(false);
    await fake.backend.dispose();
});

test('a stop nobody pressed never ends the process, however long the prompt stays open', async () => {
    const clock = new ManualClock();
    const fake = run({ ignoresCancel: true }, { clock });
    await fake.backend.start();
    fake.backend.sendTurn(turn('slow'));
    await fake.next('text.delta');
    fake.backend.interrupt();
    clock.advance(STOP_DEADLINE_MS * 10);
    expect(fake.events.some((event) => event.type === 'turn.done' || event.type === 'exit')).toBe(false);
    expect(fake.backend.running).toBe(true);
    await fake.backend.dispose();
});

test('an agent that stops in time keeps its process after the deadline passed', async () => {
    const clock = new ManualClock();
    const fake = run({}, { clock });
    await fake.backend.start();
    fake.backend.sendTurn(turn('slow'));
    await fake.next('text.delta');
    fake.backend.interrupt({ byPerson: true });
    expect(await fake.next('turn.done')).toMatchObject({ state: 'aborted' });
    clock.advance(STOP_DEADLINE_MS);
    expect(fake.events.some((event) => event.type === 'exit')).toBe(false);
    expect(fake.backend.running).toBe(true);
    await fake.backend.dispose();
});

test('an agent that refuses the newer initialize is asked once more for version 1', async () => {
    const fake = run({ refusesNewer: true });
    await fake.backend.start();
    expect(fake.methods()).toEqual(['initialize', 'initialize', 'session/new']);
    expect(fake.sent[1]?.params).toMatchObject({ protocolVersion: 1 });
    expect(fake.sent[1]?.params).not.toHaveProperty('info');
    fake.backend.sendTurn(turn('hello'));
    expect(await fake.next('turn.done')).toMatchObject({ state: 'done' });
    await fake.backend.dispose();
});

function runV2(options: FakeAcpV2Options = {}, overrides: Partial<BackendLaunch> = {}, spec: AcpAgentSpec = SPEC) {
    return run({}, overrides, spec, fakeAcpV2With(options));
}

test('a turn over version 2 ends when the session goes idle, with the usage that update carries', async () => {
    const usage: AcpUsageReport[] = [];
    const fake = runV2({}, {}, { ...SPEC, onUsage: (report) => usage.push(report) });
    await fake.backend.start();
    expect(fake.events[0]).toMatchObject({ type: 'session', model: 'fake-small', effectiveRuntimeMode: 'supervised', permissionMode: 'ask' });
    fake.backend.sendTurn(turn('hello'));
    expect(await fake.next('turn.done')).toEqual({ type: 'turn.done', promptId: 'prompt-hello', costUsd: 0, state: 'done' });
    expect(fake.events.filter((event) => event.type === 'text.done')).toEqual([{ type: 'text.done', ref: 'message-m1', text: 'echo: hello' }]);
    expect(usage).toEqual([
        { input: 20, cacheRead: 0, cacheWrite: 0, output: 10, reasoning: 0, sessionId: sessionOf(fake.events), cwd: '/tmp', model: 'fake-small' }
    ]);
    await fake.backend.dispose();
});

test('a message that came in chunks and then whole reads once', async () => {
    const fake = runV2();
    await fake.backend.start();
    fake.backend.sendTurn(turn('streamed'));
    await fake.next('turn.done');
    expect(fake.events.filter((event) => event.type === 'text.done')).toEqual([{ type: 'text.done', ref: 'message-m1', text: 'one two' }]);
    await fake.backend.dispose();
});

test('a command asked about over version 2 is a call of its own, and what its terminal wrote is its output', async () => {
    const fake = runV2();
    await fake.backend.start();
    fake.backend.sendTurn(turn('run: ls'));
    const approval = await fake.next('approval.requested');
    expect(approval).toMatchObject({ ref: 'call-1', toolName: 'Bash', input: { command: 'ls', cwd: '/tmp' }, description: 'Run ls' });
    expect(fake.backend.respondApproval(approval.requestId, 'allow')).toBe(true);
    await fake.next('turn.done');
    expect(fake.events.find((event) => event.type === 'tool.done')).toMatchObject({ ref: 'call-1', output: 'first\nsecond\n', state: 'done' });
    await fake.backend.dispose();
});

test('the pieces of a call’s output over version 2 are one text', async () => {
    const fake = runV2();
    await fake.backend.start();
    fake.backend.sendTurn(turn('pieces'));
    await fake.next('turn.done');
    expect(fake.events.find((event) => event.type === 'tool.started')).toMatchObject({ name: 'Grep', input: { pattern: 'it' } });
    expect(fake.events.find((event) => event.type === 'tool.done')).toMatchObject({ output: 'found it', state: 'done' });
    await fake.backend.dispose();
});

test('a diff over version 2 shows the files it names with their part of the patch', async () => {
    const fake = runV2();
    await fake.backend.start();
    fake.backend.sendTurn(turn('edit: /tmp/work/notes.md'));
    await fake.next('turn.done');

    expect(fake.events.find((event) => event.type === 'tool.started')).toMatchObject({
        name: 'ApplyPatch',
        input: { summary: '/tmp/work/notes.md', description: 'Edit notes.md' },
        changes: [{ path: '/tmp/work/notes.md', kind: 'update', diff: '@@ -1,2 +1,2 @@\n one\n-two\n+three\n' }]
    });

    await fake.backend.dispose();
});

test('a session over version 2 changes in place, each value sent with its kind', async () => {
    const fake = runV2();
    await fake.backend.start();
    expect(await fake.backend.reconfigure!({ selection: { model: 'fake-large', options: {} }, runtimeMode: 'full-access' })).toBe(true);
    expect(fake.methods().slice(2)).toEqual(['session/set_config_option', 'session/set_config_option']);
    expect(fake.sent.at(-1)?.params).toMatchObject({ configId: 'model', value: 'fake-large', type: 'id' });
    fake.backend.sendTurn(turn('mode?'));
    await fake.next('turn.done');
    expect(fake.events.find((event) => event.type === 'text.done')).toMatchObject({ text: 'mode: yolo, model: fake-large' });
    await fake.backend.dispose();
});

test('a stop over version 2 ends the turn on the idle the agent answers it with', async () => {
    const fake = runV2();
    await fake.backend.start();
    fake.backend.sendTurn(turn('slow'));
    await fake.next('quiet.watch');
    fake.backend.interrupt();
    expect(await fake.next('turn.done')).toMatchObject({ promptId: 'prompt-slow', state: 'aborted' });
    await fake.backend.dispose();
});

test('a sign-in over version 2 goes through auth/login', async () => {
    const fake = runV2({ authMethod: 'login' }, {}, { ...SPEC, authMethod: 'login' });
    await fake.backend.start();
    expect(fake.methods()).toEqual(['initialize', 'session/new', 'auth/login', 'session/new']);
    await fake.backend.dispose();
});

test('a plan in the newer form is a to-do row', async () => {
    const fake = runV2();
    await fake.backend.start();
    fake.backend.sendTurn(turn('plan'));
    await fake.next('turn.done');

    expect(fake.events.find((event) => event.type === 'tool.started')).toMatchObject({
        name: 'TodoWrite',
        input: { todos: [{ content: 'Read the code', status: 'completed', activeForm: 'Read the code', priority: 'high' }] }
    });

    await fake.backend.dispose();
});

test('a subagent in a session of its own is a row with what it did under it', async () => {
    const fake = run();
    await fake.backend.start();
    fake.backend.sendTurn(turn('delegate'));
    await fake.next('turn.done');
    const child = `subagent-${sessionOf(fake.events)}-child`;

    expect(fake.events.filter((event) => 'ref' in event && typeof event.ref === 'string' && event.ref.startsWith(child))).toEqual([
        { type: 'tool.started', ref: child, name: 'Agent', input: { description: 'Look around' }, parentRef: null },
        {
            type: 'tool.started',
            ref: `${child}:call-1`,
            name: 'Read',
            input: { path: 'notes.md', description: 'Read notes.md', file_path: 'notes.md' },
            parentRef: child
        },
        { type: 'tool.done', ref: `${child}:call-1`, output: null, state: 'done' },
        { type: 'text.done', ref: `${child}:message-1`, text: 'Found it.', parentRef: child },
        { type: 'tool.done', ref: child, output: 'Found it.', state: 'done' }
    ]);

    // Only the chat's own session speaks in the thread.
    expect(fake.events.filter((event) => event.type === 'text.done' && !event.parentRef)).toEqual([{ type: 'text.done', ref: 'message-1', text: 'delegated' }]);
    await fake.backend.dispose();
});

test('a subagent’s permission request is answered to its own session', async () => {
    const fake = run();
    await fake.backend.start();
    fake.backend.sendTurn(turn('delegate:ask'));
    const approval = await fake.next('approval.requested');
    const child = `subagent-${sessionOf(fake.events)}-child`;
    expect(approval).toMatchObject({ ref: `${child}:call-1`, toolName: 'Read' });
    expect(fake.backend.respondApproval(approval.requestId, 'allow')).toBe(true);
    await fake.next('turn.done');
    expect(fake.sent.at(-1)).toMatchObject({ result: { outcome: { outcome: 'selected', optionId: 'once' } } });
    expect(fake.events.find((event) => event.type === 'tool.done' && event.ref === `${child}:call-1`)).toMatchObject({ state: 'done' });
    await fake.backend.dispose();
});
