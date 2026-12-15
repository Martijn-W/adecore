import { randomUUID } from 'node:crypto';
import { accessSync, constants } from 'node:fs';
import { attachmentImageMime, type ChatGoal, type ChatGoalAction, type ChatSkill, type ModelSelection } from '@adecore/agent-contracts';
import { withTimeout } from '@adecore/utils/async';
import { isRecord } from '@adecore/utils/record';
import { systemClock } from '../clock.ts';
import { errorText } from '../error-text.ts';
import type { ApprovalDecision, BackendChange, BackendEvent, BackendHost, BackendLaunch, ChatBackend, TurnInput } from './backend.ts';
import { codexMcpArgs } from './cli-mcp.ts';
import { codexGoal, CodexProtocol, spentUntil } from './codex-protocol.ts';
import { codexTextResetAt, codexTimeZone } from './codex-reset.ts';
import { CodexTransport, type CodexClientInfo, type CodexFrame } from './codex-transport.ts';
import { codexFrom, codexFrom0166, codexServiceTier, codexThreadOptions } from './codex.ts';
import { attachmentNote } from './input.ts';
import { CODEX_READ_TIMEOUT_MS } from './limits-probe.ts';
import { readCodexLimitsAnswer } from './limits.ts';

const SUGGESTION_PROMPT = [
    'Predict the next message the user is most likely to send you in this conversation.',
    "Answer with only that message, in the user's own words and language, at most one short sentence.",
    'Answer with nothing when there is no obvious next step.'
].join(' ');

function textInput(text: string) {
    return [{ type: 'text', text, text_elements: [] }];
}

/* The enabled skills of a `skills/list` answer; Codex reports one entry per folder it was asked about. */
function parseSkillsList(result: unknown): ChatSkill[] {
    const data = isRecord(result) && Array.isArray(result.data) ? result.data : [];
    const skills = new Map<string, ChatSkill>();

    for (const entry of data) {
        for (const skill of isRecord(entry) && Array.isArray(entry.skills) ? entry.skills : []) {
            if (!isRecord(skill) || typeof skill.name !== 'string' || skill.enabled === false || skills.has(skill.name)) {
                continue;
            }

            skills.set(skill.name, {
                name: skill.name,
                description: typeof skill.description === 'string' ? skill.description : '',
                source: skill.pluginId ? 'plugin' : skill.scope === 'repo' ? 'project' : 'user'
            });
        }
    }

    return [...skills.values()].sort((a, b) => a.name.localeCompare(b.name));
}

type GoalCommand = { kind: 'show' } | { kind: 'clear' } | { kind: 'pause' } | { kind: 'resume' } | { kind: 'set'; objective: string };

// The words Claude Code 2.1.296 takes for clearing a goal; Codex reads the same, so `/goal` means one thing in every chat.
const CLEAR_WORDS = new Set(['clear', 'stop', 'off', 'reset', 'none', 'cancel']);

// Pages of `thread/backgroundTerminals/list` read before giving up, so a cursor that never ends cannot loop.
const LIVE_TERMINAL_PAGES = 20;

/* A `/goal` message the way the CLIs read one: a bare `/goal` shows the goal, a control word acts on it, and anything else is a new objective. Null for any other message. */
export function parseGoalCommand(text: string): GoalCommand | null {
    const match = /^\/goal(?:\s+([\s\S]*))?$/.exec(text.trim());

    if (!match) {
        return null;
    }

    const argument = (match[1] ?? '').trim();
    const word = argument.toLowerCase();

    if (word === '') {
        return { kind: 'show' };
    }

    if (CLEAR_WORDS.has(word)) {
        return { kind: 'clear' };
    }

    if (word === 'pause' || word === 'resume') {
        return { kind: word };
    }

    return { kind: 'set', objective: argument };
}

function goalLine(goal: ChatGoal): string {
    return `Goal ${goal.status.replace('-', ' ')}: ${goal.objective}`;
}

interface CodexBackendOptions {
    // How the host names itself in `initialize`.
    client: CodexClientInfo;
    // What the installed Codex's `--version` said; absent or null while unknown.
    version?: string | null;
}

/* The arguments that load the launch's MCP servers into an app-server, which reads them from its command line and the token from its environment. */
function mcpArgsOf(launch: BackendLaunch, version: string | null): { args: string[]; skipped: string[] } {
    const args: string[] = [];
    const skipped: string[] = [];

    for (const server of launch.mcpServers ?? []) {
        if (server.tokenVariable === undefined) {
            skipped.push(server.name);
        } else {
            args.push(
                ...codexMcpArgs(
                    { name: server.name, url: server.url, tokenVariable: server.tokenVariable, directTools: server.directTools === true },
                    server.allowTools === true,
                    version
                )
            );
        }
    }

    return { args, skipped };
}

/*
 * One `codex app-server` process on JSON-RPC over stdio. `start` handshakes (initialize, then
 * thread/start or thread/resume) before the first turn goes out, so every later request knows the
 * thread id. What the host tells the agent goes in as the thread's developer instructions, which
 * Codex keeps with the thread. The runtime modes are an approval policy plus a sandbox.
 */
export class CodexBackend implements ChatBackend {
    readonly acknowledgesTurns = true;
    private readonly launch: BackendLaunch;
    private readonly host: BackendHost;
    private readonly protocol: CodexProtocol;
    private readonly client: CodexClientInfo;
    private readonly version: string | null;
    // What the process runs on now, which `reconfigure` moves on from the launch.
    private selection: ModelSelection;
    private promptId: string | null = null;
    private nativePrompt: { turnId: string; promptId: string } | null = null;
    // Events held in order behind an image being saved or a limit's reset being read.
    private ordered: Promise<void> | null = null;
    private transport: CodexTransport | null = null;
    private threadId = '';
    // Codex ignores developer instructions on `thread/resume` (measured on 0.154 and 0.163), so the first prompt of a resumed process carries them.
    private contextPending: string | null = null;
    private imageInputSupported: boolean | null = null;
    // The cyber access programs `model/list` offers, by model.
    private readonly cyberPrograms = new Map<string, string[]>();
    /* A turn asked for that Codex has not named yet; `turn/interrupt` needs that name. */
    private turnUnnamed = false;
    /* A stop that came in while the turn was unnamed, sent once `turn/started` names it. */
    private interruptOwed = false;
    // The thread's goal as Codex last reported it, which a stop pauses first so Codex opens no turn after it.
    private goalNow: ChatGoal | null = null;
    // A turn Codex opened by itself, such as a goal turn that on a resume (Codex 0.166.0) is already running once the handshake ends.
    private selfTurnId: string | null = null;
    // A prompt that came in during that turn while the goal is active; a `turn/start` beside it would collide, so it goes out once the turn ends.
    private heldPrompt: { nativeInput: unknown[]; promptId: string | undefined } | null = null;
    // Steers Codex answered but has not written down yet, by the id it echoes on the user message once it did.
    private readonly unechoedSteers = new Map<string, (taken: boolean) => void>();

    constructor(launch: BackendLaunch, host: BackendHost, options: CodexBackendOptions) {
        this.launch = launch;
        this.host = host;
        this.client = options.client;
        this.version = options.version ?? null;
        this.selection = launch.selection;
        this.protocol = new CodexProtocol(launch.generation);
        this.threadId = launch.resume ?? '';
    }

    get running(): boolean {
        return this.transport !== null;
    }

    get pid(): number | null {
        return this.transport?.pid ?? null;
    }

    async start(): Promise<void> {
        if (this.transport) {
            return;
        }

        const mcp = mcpArgsOf(this.launch, this.version);

        const transport = new CodexTransport({
            command: [...this.launch.command, ...mcp.args],
            cwd: this.launch.cwd,
            env: this.launch.env,
            ...(this.launch.spawn ? { spawn: this.launch.spawn } : {}),
            onError: (error) => this.fail(error),
            onFrame: (frame) => this.handleFrame(transport, frame),
            onExit: (exitCode, stderr) => this.handleExit(transport, exitCode, stderr)
        });

        this.transport = transport;

        for (const name of mcp.skipped) {
            this.emit({
                type: 'note',
                level: 'warning',
                text: `The MCP server "${name}" needs a token variable to go to Codex, so this chat starts without it.`
            });
        }

        try {
            await this.handshake(transport);
        } catch (error) {
            // A chat that failed to start drops this backend, so nothing else would end an app-server stuck in its handshake.
            if (this.transport === transport) {
                this.transport = null;
                void transport.dispose();
            }

            throw error;
        }
    }

    private async handshake(transport: CodexTransport): Promise<void> {
        const initialized = await transport.request('initialize', {
            clientInfo: this.client,
            capabilities: { experimentalApi: true, requestAttestation: false }
        });
        this.protocol.codexHome = isRecord(initialized) && typeof initialized.codexHome === 'string' ? initialized.codexHome : null;
        transport.notify('initialized', {});
        const tier = codexServiceTier(this.launch.selection);

        const params = {
            cwd: this.launch.cwd,
            model: this.launch.selection.model,
            ...(tier === null ? {} : { serviceTier: tier }),
            ...codexThreadOptions(this.launch.runtimeMode, this.version),
            // Codex 0.166.0 has its plan tool off by default and sends no `turn/plan/updated` without it; T3 Code turns it on per thread too.
            ...(codexFrom0166(this.version) ? { config: { 'tools.update_plan.enabled': true } } : {})
        };

        // `threadSource` exists from 0.129.0 on, and only a new thread takes it.
        const startParams = {
            ...params,
            ...(this.launch.instructions === null ? {} : { developerInstructions: this.launch.instructions }),
            ...(this.launch.subagent === true && codexFrom(this.version, 129) ? { threadSource: 'subagent' } : {})
        };

        let result: unknown;

        if (this.launch.resume) {
            try {
                result = await transport.request('thread/resume', { threadId: this.launch.resume, excludeTurns: true, ...params });
                this.contextPending = await this.resumeContext(transport, this.launch.resume);
            } catch (error) {
                // A refusal means the thread is gone from Codex's store and a fresh one keeps the chat usable; a silence or an exit says nothing about the thread.
                if (!(error instanceof Error) || error.name !== 'CodexRpcError') {
                    throw error;
                }

                this.emit({ type: 'note', level: 'warning', text: `Codex could not resume its thread (${errorText(error)}). Started a new one.` });
                result = await transport.request('thread/start', startParams);
            }
        } else {
            result = await transport.request('thread/start', startParams);
        }

        this.imageInputSupported = await this.readImageSupport(transport);

        for (const event of this.protocol.threadReady(result, params.sandbox)) {
            if (event.type === 'session' && event.agentSessionId) {
                this.threadId = event.agentSessionId;
            }

            this.emit(event);
        }

        await this.readGoal(transport).catch(() => {
            // An app-server without goals, or with the feature turned off, has none to report.
        });
    }

    /*
     * A developer message outranks the thread's first instructions, where a note in front of the prompt loses to
     * them; an app-server without `thread/inject_items` gets the instructions in front of the prompt after all.
     */
    private async resumeContext(transport: CodexTransport, threadId: string): Promise<string | null> {
        const instructions = this.launch.resumeInstructions ?? null;

        if (instructions !== null) {
            try {
                const items = [{ type: 'message', role: 'developer', content: [{ type: 'input_text', text: instructions }] }];
                await transport.request('thread/inject_items', { threadId, items });
            } catch (error) {
                if (!(error instanceof Error) || error.name !== 'CodexRpcError') {
                    throw error;
                }

                return [instructions, this.launch.resumeNote].filter((part) => part !== null).join('\n\n');
            }
        }

        return this.launch.resumeNote;
    }

    private async readGoal(transport: CodexTransport): Promise<ChatGoal | null> {
        const result = await transport.request('thread/goal/get', { threadId: this.threadId });
        const goal = codexGoal(isRecord(result) ? result.goal : null);

        if (this.transport === transport) {
            this.emit({ type: 'goal', goal });
        }

        return goal;
    }

    private turnInput(input: TurnInput): unknown[] {
        const images = input.attachments.filter((attachment) => attachmentImageMime(attachment) !== null);

        if (images.length > 0 && this.imageInputSupported === false) {
            throw new Error(`${this.launch.modelName} does not support image input. Choose a model that accepts images.`);
        }

        for (const attachment of images) {
            try {
                accessSync(attachment.path, constants.R_OK);
            } catch {
                throw new Error(`Could not read attached image "${attachment.name}". Attach it again and retry.`);
            }
        }

        const parts: string[] = [];

        if (this.contextPending !== null) {
            parts.push(`${this.contextPending}\n\n`);
            this.contextPending = null;
        }

        if (input.preamble !== null) {
            parts.push(`${input.preamble}\n\n`);
        }

        parts.push(input.text);
        const note = attachmentNote(input.attachments);

        if (note !== '') {
            parts.push(`\n\n${note}`);
        }

        return [...textInput(parts.join('')), ...images.map((attachment) => ({ type: 'localImage', path: attachment.path }))];
    }

    sendTurn(input: TurnInput): void {
        // TUI menus are not model instructions; explain the missing host flow instead of spending a turn on it.
        if (
            this.transport &&
            input.attachments.length === 0 &&
            input.mentions.length === 0 &&
            input.skills.length === 0 &&
            /^\/usage(?:[ \t]+[^\r\n]*)?$/.test(input.text.trim())
        ) {
            this.reply(
                input.promptId,
                'This chat does not support the /usage menu. Open Codex in a terminal and run /usage to view account activity or use an available earned rate-limit reset.'
            );

            return;
        }

        const command = input.attachments.length === 0 ? parseGoalCommand(input.text) : null;

        if (command !== null) {
            void this.runGoalCommand(command, input);

            return;
        }

        const nativeInput = this.turnInput(input);

        // Only a goal turn is known to collide (the 0.166.0 goal-resume capture); any other turn Codex opened itself takes the prompt as before.
        if (this.selfTurnId !== null && this.goalNow?.status === 'active') {
            this.heldPrompt = { nativeInput, promptId: input.promptId };

            return;
        }

        this.startTurn(nativeInput, input.promptId);
    }

    private startTurn(nativeInput: unknown[], promptId: string | undefined): void {
        this.turnUnnamed = true;
        this.promptId = promptId ?? null;
        this.request('turn/start', this.turnStartParams(nativeInput), () => this.acceptPrompt(promptId));
    }

    private turnStartParams(nativeInput: unknown[]): Record<string, unknown> {
        const effort = this.selection.options.effort;
        const tier = codexServiceTier(this.selection);
        const cyber = this.cyberProgram(this.selection.model);

        return {
            threadId: this.threadId,
            input: nativeInput,
            model: this.selection.model,
            ...(typeof effort === 'string' ? { effort } : {}),
            ...(tier === null ? {} : { serviceTier: tier }),
            ...(cyber === null ? {} : { cyberAccessProgram: cyber })
        };
    }

    /*
     * `/goal` through the app-server's goal calls, as Codex's own TUI does. A new objective or a resume
     * starts the first goal turn itself, with this chat's settings, and only then makes the goal active:
     * Codex opens every later turn on its own, and one it opened before this turn would take the old
     * settings. Every other form settles at once with a reply, no turn of the model's.
     */
    private async runGoalCommand(command: GoalCommand, input: TurnInput): Promise<void> {
        const transport = this.transport;

        if (!transport) {
            this.emit({ type: 'failed', message: 'Codex is not running' });

            return;
        }

        const threadId = this.threadId;

        const setGoal = async (params: Record<string, unknown>): Promise<void> => {
            const result = await transport.request('thread/goal/set', { threadId, origin: 'user', ...params });

            if (this.transport === transport) {
                this.emit({ type: 'goal', goal: codexGoal(isRecord(result) ? result.goal : null) });
            }
        };

        try {
            const current = await this.readGoal(transport);

            if (command.kind === 'show') {
                this.reply(input.promptId, current === null ? 'No goal is set.' : goalLine(current));

                return;
            }

            if (command.kind === 'clear') {
                const result = await transport.request('thread/goal/clear', { threadId, origin: 'user' });
                this.emit({ type: 'goal', goal: null });
                this.reply(input.promptId, isRecord(result) && result.cleared === true ? 'Goal cleared.' : 'No goal to clear.');

                return;
            }

            if (current === null && command.kind !== 'set') {
                this.reply(input.promptId, 'No goal is set. Set one with /goal and the objective.');

                return;
            }

            if (command.kind === 'pause') {
                await setGoal({ status: 'paused' });
                this.reply(input.promptId, 'Goal paused. /goal resume takes it up again.');

                return;
            }

            if (command.kind === 'set') {
                // A new objective starts over, its tokens and time included.
                if (current !== null) {
                    await transport.request('thread/goal/clear', { threadId, origin: 'user' });
                }

                await setGoal({ objective: command.objective, status: 'paused' });
            }

            const nativeInput = command.kind === 'set' ? this.turnInput({ ...input, text: command.objective }) : [];
            this.turnUnnamed = true;
            this.promptId = input.promptId ?? null;
            await transport.request('turn/start', this.turnStartParams(nativeInput));

            if (this.transport !== transport) {
                return;
            }

            this.acceptPrompt(input.promptId);
            await setGoal({ status: 'active' });
        } catch (error) {
            if (this.transport === transport) {
                this.emit({ type: 'failed', message: errorText(error) });
            }
        }
    }

    /* A turn that ends with what the host said, for a command no model answers. */
    private reply(promptId: string | undefined, text: string): void {
        if (promptId !== undefined) {
            this.emit({ type: 'turn.accepted', promptId });
        }

        this.emit({ type: 'text.done', ref: `goal-${randomUUID()}`, text });
        this.emit({ type: 'turn.done', ...(promptId === undefined ? {} : { promptId }), state: 'done', costUsd: 0 });
    }

    async goal(action: ChatGoalAction): Promise<void> {
        const transport = this.transport;

        if (!transport) {
            throw new Error('Codex is not running');
        }

        if (action === 'clear') {
            await transport.request('thread/goal/clear', { threadId: this.threadId, origin: 'user' });

            if (this.transport === transport) {
                this.emit({ type: 'goal', goal: null });
            }

            return;
        }

        const result = await transport.request('thread/goal/set', {
            threadId: this.threadId,
            status: action === 'pause' ? 'paused' : 'active',
            origin: 'user'
        });

        if (this.transport === transport) {
            this.emit({ type: 'goal', goal: codexGoal(isRecord(result) ? result.goal : null) });
        }
    }

    async steerTurn(input: TurnInput): Promise<boolean> {
        const transport = this.transport;
        const turnId = this.protocol.turnId;

        if (!transport || !turnId || this.turnUnnamed) {
            return false;
        }

        // Codex 0.177.1 answers a steer before it writes the message down, and a stop in between drops it; only the
        // echoed id on the user message says it was taken. No older version was checked for the id.
        const clientId = codexFrom(this.version, 177) ? (input.promptId ?? randomUUID()) : null;
        const echoed = clientId === null ? null : new Promise<boolean>((resolve) => this.unechoedSteers.set(clientId, resolve));

        try {
            await transport.request('turn/steer', {
                threadId: this.threadId,
                expectedTurnId: turnId,
                input: this.turnInput(input),
                ...(clientId === null ? {} : { clientUserMessageId: clientId })
            });

            return echoed === null ? true : await echoed;
        } catch (error) {
            if (clientId !== null) {
                this.unechoedSteers.delete(clientId);
            }

            const rejected = error instanceof Error && error.name === 'CodexRpcError';

            // A compact or review turn takes no steer (codex 0.162: "cannot steer a compact turn"); the message waits for the next turn.
            if (rejected && /no active turn|not.*active|turn.*mismatch|expected.*turn|method not found|cannot steer|not steerable/i.test(error.message)) {
                return false;
            }

            throw error;
        }
    }

    private acceptPrompt(promptId: string | undefined): void {
        if (promptId !== undefined && this.promptId === promptId) {
            this.emit({ type: 'turn.accepted', promptId });
        }
    }

    private fail(error: unknown): void {
        this.protocol.forgetPending();
        this.emit({ type: 'failed', message: errorText(error), processAlive: this.running });
    }

    private respond(requestId: string, rpcId: number | string, result: unknown): boolean {
        try {
            if (!this.transport) {
                throw new Error('Codex is not running');
            }

            this.transport.respond(rpcId, result);

            return true;
        } catch (error) {
            this.emit({ type: 'request.withdrawn', requestId });
            this.fail(error);

            return false;
        }
    }

    /* Whether the launch's model takes images, read from `model/list`, which also keeps the cyber programs of every model it lists. */
    private async readImageSupport(transport: CodexTransport): Promise<boolean | null> {
        let cursor: string | null = null;
        let imageSupport: boolean | null = null;
        const seen = new Set<string>();

        try {
            do {
                const result = await transport.request('model/list', { includeHidden: true, ...(cursor === null ? {} : { cursor }) });

                if (!isRecord(result) || !Array.isArray(result.data)) {
                    return imageSupport;
                }

                for (const model of result.data.filter(isRecord)) {
                    const programs = isRecord(model.availableAccessPrograms) ? model.availableAccessPrograms.cyber : null;

                    if (typeof model.model === 'string' && Array.isArray(programs)) {
                        this.cyberPrograms.set(
                            model.model,
                            programs.filter((program): program is string => typeof program === 'string')
                        );
                    }

                    if (model.model === this.launch.selection.model && Array.isArray(model.inputModalities)) {
                        imageSupport = model.inputModalities.includes('image');
                    }
                }

                cursor = typeof result.nextCursor === 'string' ? result.nextCursor : null;

                if (cursor !== null) {
                    if (seen.has(cursor)) {
                        return imageSupport;
                    }

                    seen.add(cursor);
                }
            } while (cursor !== null);
        } catch {
            // Older app-servers may not report modalities; their turn response remains authoritative.
        }

        return imageSupport;
    }

    /*
     * The cyber access program a turn on this model sends, as Codex's own clients and T3 Code pick it: `standard` when
     * `model/list` offers it, else the first one offered. Null for a model with no list, which leaves Codex its automatic
     * behavior, and before 0.156.0, which lists none.
     */
    private cyberProgram(model: string): string | null {
        const programs = codexFrom(this.version, 156) ? (this.cyberPrograms.get(model) ?? []) : [];

        return programs.includes('standard') ? 'standard' : (programs[0] ?? null);
    }

    compact(): void {
        this.turnUnnamed = true;
        this.request('thread/compact/start', { threadId: this.threadId });
    }

    /*
     * Codex predicts no next prompt by itself, so one low-effort response on a hidden fork of the thread asks for it,
     * reading the turn's prompt cache. A Codex without `thread/sample`, or a turn that moved on, gives nobody a suggestion.
     */
    private suggestNext(transport: CodexTransport, turnId: string): void {
        if (!this.launch.promptSuggestions || this.threadId === '') {
            return;
        }

        const params = { threadId: this.threadId, expectedTurnId: turnId, prompt: SUGGESTION_PROMPT, effort: 'low' };

        void transport
            .request('thread/sample', params)
            .then((result) => {
                const text = isRecord(result) && typeof result.text === 'string' ? result.text.trim() : '';

                if (this.transport === transport && text !== '') {
                    this.host.onEvent({ type: 'prompt.suggestion', text });
                }
            })
            .catch(() => undefined);
    }

    /* Asks Codex which terminals still run once a turn left some behind, and ends the rows of those whose process is gone. */
    private settleGoneTerminals(transport: CodexTransport): void {
        void this.liveTerminals(transport)
            .then((live) => {
                if (this.transport !== transport) {
                    return;
                }

                for (const event of this.protocol.settleGoneTerminals(live)) {
                    this.emit(event);
                }
            })
            // A Codex that cannot list its terminals keeps every row running, as before it could.
            .catch(() => undefined);
    }

    /* The process and item ids of every background terminal Codex still runs for this thread. */
    private async liveTerminals(transport: CodexTransport): Promise<Set<string>> {
        const live = new Set<string>();
        let cursor: string | null = null;

        for (let page = 0; page < LIVE_TERMINAL_PAGES; page++) {
            const result = await transport.request('thread/backgroundTerminals/list', { threadId: this.threadId, cursor });
            const terminals = isRecord(result) && Array.isArray(result.data) ? result.data : [];

            for (const terminal of terminals) {
                if (isRecord(terminal)) {
                    for (const id of [terminal.processId, terminal.itemId]) {
                        if (typeof id === 'string') {
                            live.add(id);
                        }
                    }
                }
            }

            cursor = isRecord(result) && typeof result.nextCursor === 'string' ? result.nextCursor : null;

            if (cursor === null) {
                return live;
            }
        }

        throw new Error('Codex listed more background terminals than a turn leaves behind');
    }

    /* Not a turn: a name Codex refuses is not something the person has to hear about. */
    setTitle(title: string): void {
        if (!this.transport || this.threadId === '') {
            return;
        }

        void this.transport.request('thread/name/set', { threadId: this.threadId, name: title }).catch(() => undefined);
    }

    /* Codex keeps its own skill index, so the running app-server is the authority on what it will run. */
    async listSkills(): Promise<ChatSkill[]> {
        const transport = this.transport;

        if (!transport) {
            return [];
        }

        return parseSkillsList(await transport.request('skills/list', { cwds: [this.launch.cwd] }));
    }

    listThreadItems(params: { threadId: string; cursor?: string; limit: number; sortDirection: 'asc' | 'desc' }): Promise<unknown> {
        const transport = this.transport;

        if (!transport) {
            return Promise.reject(new Error('Codex is not running'));
        }

        return transport.request('thread/items/list', params);
    }

    interrupt(): void {
        const turnId = this.protocol.turnId;

        if (!this.transport) {
            return;
        }

        // As Codex's own TUI does: paused first, so no goal turn opens after the one this stops.
        if (this.goalNow?.status === 'active') {
            void this.transport.request('thread/goal/set', { threadId: this.threadId, status: 'paused', origin: 'user' }).catch(() => undefined);
        }

        if (!turnId) {
            this.interruptOwed = this.turnUnnamed;

            // A child request can open a host turn after the root's native turn already ended.
            if (!this.turnUnnamed) {
                this.emit({ type: 'turn.done', state: 'aborted', costUsd: 0 });
            }

            return;
        }

        void this.transport.request('turn/interrupt', { threadId: this.threadId, turnId }).catch(() => {
            // A turn that already ended has nothing to interrupt.
        });
    }

    stopTask(taskId: string): void {
        if (!this.transport) {
            return;
        }

        void this.transport.request('thread/backgroundTerminals/terminate', { threadId: this.threadId, processId: taskId }).catch(() => {
            // A process that already ended has nothing to terminate; its item says so on its own.
        });
    }

    respondApproval(requestId: string, decision: ApprovalDecision): boolean {
        if (!this.transport) {
            return false;
        }

        const answer = this.protocol.approvalDecision(requestId, decision);

        if (!answer) {
            return false;
        }

        return this.respond(requestId, answer.rpcId, answer.result);
    }

    respondQuestion(requestId: string, answers: Record<string, string>): boolean {
        if (!this.transport) {
            return false;
        }

        const answer = this.protocol.questionAnswer(requestId, answers);

        if (!answer) {
            return false;
        }

        if (answer.kind === 'respond') {
            return this.respond(requestId, answer.rpcId, answer.result);
        }

        const turnId = this.protocol.turnId;

        if (!turnId) {
            // An optional question can outlive its turn; its answer resumes the same chat as plain text.
            this.turnUnnamed = true;
            this.promptId = null;
            this.request('turn/start', this.turnStartParams(textInput(answer.text)));

            return true;
        }

        this.request('turn/steer', { threadId: this.threadId, expectedTurnId: turnId, input: textInput(answer.text) });

        return true;
    }

    dismissRequest(requestId: string): boolean {
        const answer = this.protocol.dismissQuestionAnswer(requestId);

        return answer?.kind === 'respond' ? this.respond(requestId, answer.rpcId, answer.result) : this.protocol.dismissQuestion(requestId);
    }

    declineRequest(requestId: string, _message: string): boolean {
        if (this.protocol.dismissQuestion(requestId)) {
            return true;
        }

        const answer = this.protocol.declineRequest(requestId);

        if (!this.transport || !answer) {
            return false;
        }

        return this.respond(requestId, answer.rpcId, answer.result);
    }

    /*
     * Effort and the service tier change in the running app-server. Effort goes out with every `turn/start`; a goal turn
     * Codex opens itself takes the thread's settings, so the tier goes to the thread as well. Anything else, an older
     * Codex and one that refuses the request need a new process.
     */
    async reconfigure(change: BackendChange): Promise<boolean> {
        const transport = this.transport;
        const from = this.selection;
        const to = change.selection;

        if (transport === null || this.threadId === '' || change.runtimeMode !== this.launch.runtimeMode || from.model !== to.model) {
            return false;
        }

        const rest = ({ effort: _effort, serviceTier: _serviceTier, ...options }: ModelSelection['options']) => JSON.stringify(options);

        if (rest(from.options) !== rest(to.options)) {
            return false;
        }

        const tier = codexServiceTier(to);

        if (tier !== codexServiceTier(from)) {
            if (!codexFrom0166(this.version)) {
                return false;
            }

            try {
                // `default` is what Codex 0.166.0 reports for a thread started without a tier.
                await transport.request('thread/settings/update', { threadId: this.threadId, serviceTier: tier ?? 'default' });
            } catch {
                return false;
            }
        }

        if (this.transport !== transport) {
            return false;
        }

        this.selection = to;

        return true;
    }

    stop(): void {
        this.transport?.stop();
    }

    dispose(): Promise<void> {
        const transport = this.transport;
        this.transport = null;
        this.dropSteers();

        return Promise.all([transport?.dispose(), this.ordered]).then(() => undefined);
    }

    /* A request whose failure the person has to hear about, since it is the turn that cannot go on. */
    private request(method: string, params: unknown, accepted?: () => void): void {
        const transport = this.transport;

        if (!transport) {
            this.emit({ type: 'failed', message: 'Codex is not running' });

            return;
        }

        void transport
            .request(method, params)
            .then(() => {
                if (this.transport === transport) {
                    accepted?.();
                }
            })
            .catch((error: unknown) => {
                if (this.transport === transport) {
                    this.emit({ type: 'failed', message: errorText(error) });
                }
            });
    }

    private handleFrame(transport: CodexTransport, frame: CodexFrame): void {
        if (this.transport !== transport) {
            return;
        }

        this.settleSteers(frame);
        const events = this.protocol.handle(frame);
        const replies = this.protocol.takeReplies();

        for (const reply of replies) {
            transport.respond(reply.rpcId, reply.result);
        }

        // A server request the protocol did not take still needs an answer, or Codex waits forever.
        if (frame.id !== undefined && events.length === 0 && replies.length === 0 && (typeof frame.id === 'number' || typeof frame.id === 'string')) {
            transport.respondError(frame.id, -32601, `${this.client.title} does not handle ${String(frame.method)}`);
        }

        const nativeTurnId = frame.method === 'turn/started' && isRecord(frame.params) && frame.params.threadId === this.threadId ? this.protocol.turnId : null;

        if (nativeTurnId !== null) {
            if (this.turnUnnamed && this.promptId !== null) {
                this.nativePrompt = { turnId: nativeTurnId, promptId: this.promptId };
            }

            if (!this.turnUnnamed) {
                this.selfTurnId = nativeTurnId;
            }

            this.acceptPrompt(this.promptId ?? undefined);
        }

        for (const event of events) {
            if (event.type === 'turn.done' && this.selfTurnId !== null && event.native?.turnId === this.selfTurnId) {
                const held = this.heldPrompt;
                this.selfTurnId = null;
                this.heldPrompt = null;

                // The chat already opened the held prompt's turn, so the goal turn's work stays in it and only its own answer ends it.
                if (held !== null && event.state === 'done') {
                    this.startTurn(held.nativeInput, held.promptId);

                    continue;
                }

                // A goal turn that was stopped or failed takes the held prompt with it, so a Stop sends nothing after it.
                if (held !== null) {
                    this.emit({ ...event, ...(held.promptId === undefined ? {} : { promptId: held.promptId }) });

                    continue;
                }
            }

            if (event.type === 'turn.done' && event.state === 'done' && event.native?.turnId !== undefined) {
                this.suggestNext(transport, event.native.turnId);
            }

            if (event.type === 'turn.done' && this.nativePrompt !== null && event.native?.turnId === this.nativePrompt.turnId) {
                const promptId = this.nativePrompt.promptId;
                this.nativePrompt = null;
                this.emit({ ...event, promptId });
            } else {
                this.emit(event);
            }
        }

        if (this.protocol.runsTerminals && events.some((event) => event.type === 'turn.done')) {
            this.settleGoneTerminals(transport);
        }

        if (this.turnUnnamed && nativeTurnId !== null) {
            this.turnUnnamed = false;

            if (this.interruptOwed) {
                this.interruptOwed = false;
                this.interrupt();
            }
        }
    }

    /* A steer is taken once Codex echoes its id on a user message of this thread; a turn that ends first left it out. */
    private settleSteers(frame: CodexFrame): void {
        if (this.unechoedSteers.size === 0 || !isRecord(frame.params) || frame.params.threadId !== this.threadId) {
            return;
        }

        const item = frame.params.item;

        if ((frame.method === 'item/started' || frame.method === 'item/completed') && isRecord(item) && item.type === 'userMessage') {
            const clientId = typeof item.clientId === 'string' ? item.clientId : null;
            const resolve = clientId === null ? undefined : this.unechoedSteers.get(clientId);

            if (clientId !== null && resolve !== undefined) {
                this.unechoedSteers.delete(clientId);
                resolve(true);
            }
        } else if (frame.method === 'turn/completed') {
            this.dropSteers();
        }
    }

    private dropSteers(): void {
        for (const resolve of this.unechoedSteers.values()) {
            resolve(false);
        }

        this.unechoedSteers.clear();
    }

    private handleExit(transport: CodexTransport, exitCode: number | null, stderr: string | null): void {
        if (this.transport !== transport) {
            return;
        }

        this.dropSteers();
        this.transport = null;
        this.protocol.forgetPending();
        this.emit({ type: 'exit', exitCode, ...(stderr === null ? {} : { stderr }) });
    }

    private emit(event: BackendEvent): void {
        if (event.type === 'goal') {
            this.goalNow = event.goal;
        }

        // An older autonomous turn can finish while the next prompt still waits for its own turn/started.
        if ((event.type === 'turn.done' && (!this.turnUnnamed || event.promptId !== undefined)) || event.type === 'failed' || event.type === 'exit') {
            this.turnUnnamed = false;
            this.interruptOwed = false;
            this.promptId = null;
            this.nativePrompt = null;
            this.selfTurnId = null;
            this.heldPrompt = null;
        }

        const resetUnknown = event.type === 'turn.done' && event.limit?.kind === 'usage' && event.limit.resetsAt === undefined;

        if (event.type === 'image.generated' || resetUnknown || this.ordered !== null) {
            const pending = (this.ordered ?? Promise.resolve()).then(async () => {
                if (event.type === 'image.generated') {
                    await this.storeImage(event);
                } else if (resetUnknown && event.type === 'turn.done') {
                    this.host.onEvent(await this.withReset(event));
                } else {
                    this.host.onEvent(event);
                }
            });

            this.ordered = pending;

            void pending
                .finally(() => {
                    if (this.ordered === pending) {
                        this.ordered = null;
                    }
                })
                .catch(() => undefined);

            return;
        }

        this.host.onEvent(event);
    }

    /*
     * A usage limit on a first request can come without any window update to say when it lifts. The time its text
     * names comes first, then the plan is read once before the turn ends; an update that arrives meanwhile wins.
     */
    private async withReset(event: Extract<BackendEvent, { type: 'turn.done' }>): Promise<BackendEvent> {
        const failedAt = (this.launch.clock ?? systemClock).now();
        const textReset = event.error === undefined ? null : codexTextResetAt(event.error, failedAt, codexTimeZone(this.launch.env.TZ));

        if (textReset !== null) {
            return { ...event, limit: { ...event.limit, kind: 'usage', resetsAt: this.protocol.spentResetsAt ?? textReset } };
        }

        let readReset: number | null = null;

        try {
            const answer = await withTimeout(
                this.transport?.request('account/rateLimits/read', undefined) ?? Promise.reject(new Error('Codex is gone')),
                CODEX_READ_TIMEOUT_MS,
                'Codex did not answer in time'
            );

            const reading = readCodexLimitsAnswer(answer);
            readReset = reading === null ? null : spentUntil(reading.windows);
        } catch {
            // Without a reset the limit still ends the turn; resuming is then left to a person.
        }

        const resetsAt = this.protocol.spentResetsAt ?? readReset;

        return resetsAt === null ? event : { ...event, limit: { ...event.limit, kind: 'usage', resetsAt } };
    }

    private async storeImage(event: Extract<BackendEvent, { type: 'image.generated' }>): Promise<void> {
        const input = { revisedPrompt: event.revisedPrompt, transparentBackground: event.transparentBackground };
        let attachment;

        try {
            if (!this.launch.saveGeneratedImage) {
                throw new Error('This machine cannot save generated images');
            }

            attachment = await this.launch.saveGeneratedImage(event.ref, event.upload);
        } catch (error) {
            this.host.onEvent({ type: 'tool.started', ref: event.ref, name: 'ImageGeneration', input, parentRef: null });
            this.host.onEvent({ type: 'tool.done', ref: event.ref, output: errorText(error), state: 'error' });

            return;
        }

        this.host.onEvent({
            type: 'tool.started',
            ref: event.ref,
            name: 'ImageGeneration',
            input: {
                ...input,
                attachment: {
                    ...attachment,
                    ...(event.width === undefined ? {} : { width: event.width }),
                    ...(event.height === undefined ? {} : { height: event.height })
                }
            },
            parentRef: null
        });

        this.host.onEvent({ type: 'tool.done', ref: event.ref, output: null, state: 'done' });
    }
}
