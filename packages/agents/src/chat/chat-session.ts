import { randomUUID } from 'node:crypto';
import { basename } from 'node:path';
import type {
    ChatAttachment,
    ChatBackgroundOutputResult,
    ChatBackgroundTask,
    ChatCheckpointDiff,
    ChatEvent,
    ChatGoalAction,
    ChatInfo,
    ChatItem,
    ChatNoteItem,
    ChatNoteMessage,
    ChatQueuedMessage,
    ChatQuoteSource,
    ChatSecretItem,
    ChatSkill,
    ChatSubagentItem,
    ChatToolItem,
    ChatTurnItem,
    ChatUiAnswer,
    ChatUiChoiceOrigin,
    ChatUiChoicePayload,
    ChatUiQueryState,
    ModelSelection,
    RuntimeMode
} from '@adecore/agent-contracts';
import { ENDED_NOTE_PREFIX, HOST_TASK_ORIGIN, notResumedNote, scheduledWakeupAt } from '@adecore/agent-contracts';
import { resolveUiChoice, UI_FENCE_LANGUAGE, UiFailure } from '@adecore/intelligent-ui';
import { asError } from '@adecore/utils/errors';
import { AgentTimeoutError, type BackendEvent, type BackendLaunch, type ChatBackend, type TurnInput } from '../backends/backend.ts';
import type { LimitsUpdate } from '../backends/limits.ts';
import { ChatError } from '../chat-error.ts';
import type { SpawnChatProcess } from '../chat-process.ts';
import { systemClock, type Clock } from '../clock.ts';
import { errorText } from '../error-text.ts';
import { runsClaudeCode, type ChatProvider } from '../providers/provider.ts';
import { readableAssistantText } from '../readable-text.ts';
import { cleanTitle } from '../title-file.ts';
import { outputTail } from './background-output.ts';
import { isBackgroundWork, reportsOnBackgroundWork, runningInBackground, type BackgroundWork } from './background-work.ts';
import type { ChatTitleInput } from './chat-title.ts';
import { lastReplySince, type TranscriptMark } from './claude-transcript.ts';
import { limitedTurn, limitResumeAt, limitResumeWake } from './limit-resume.ts';
import {
    LOST_CONVERSATION_WAIT,
    lostConversationHandoff,
    lostConversationNote,
    namesLostConversation,
    rejectedHistoryNote,
    sentToNewSessionNote
} from './lost-conversation.ts';
import { lostWorkNote, lostWorkNoteId, toldLost, type LostWork } from './lost-work.ts';
import { messageWaitNote, shortLabel } from './message-wait.ts';
import { isMainAgentOutput, ThreadProjector } from './projector.ts';
import type { SubagentSettlement } from './subagent-settlement.ts';
import { ChatThread } from './thread.ts';
import { UiReplies, type UiReplyHost } from './ui-replies.ts';

/* What a host keeps of a chat's turns in git (or anything like it), so a turn can show what it changed. */
export interface TurnCheckpoints {
    take(cwd: string): Promise<string | null>;
    diff(cwd: string, tree: string): Promise<ChatCheckpointDiff | null>;
    /* The diff of a turn that ended, with the tree of the folder it was taken against: where that turn left the files. */
    settle(cwd: string, tree: string): Promise<{ diff: ChatCheckpointDiff; after: string } | null>;
    /* The commit HEAD points at, or null when unborn or outside a repository. A host without it records no heads. */
    head?(cwd: string): Promise<string | null>;
}

/* What a host says in front of the next real prompt, beside the preambles a chat keeps itself. */
export interface PromptNotes {
    /*
     * `shown` also lands in the thread as a note a person reads; `heard` only reaches the CLI. `brief` is
     * the host's instruction for this prompt alone (`ChatSendExtras.brief`); a host that takes briefs
     * says it here, in the place it wants it among the rest.
     */
    next(brief?: string): { shown: string[]; heard: string[] };
    /* The chat started over, so the next prompt is its first again. */
    reset(): void;
}

/* A note for the thread and the preamble the CLI hears in front of the next real prompt. */
export interface NoteDelivery {
    noteId: string;
    note: string;
    from?: string;
    preamble: string;

    /* Asked again in front of that prompt; false drops the preamble and leaves the note. */
    holds?(): boolean;
}

/* What a message pointed at: other chats with `@`, and views and nodes with `#`, by id. */
interface ChatAttached {
    chats: string[];
    references: string[];
}

/* Chats a person attached to a message: the ones the host knows, and what the agent is told about them. */
export type ChatReferences = (attached: {
    readonly chats?: readonly string[];
    readonly references?: readonly string[];
}) => ChatAttached & { note: string | null };

export interface ChatSessionOptions {
    info: ChatInfo;
    clock?: Clock;
    items?: ChatItem[];
    // Said once, in front of the next real prompt, and kept in the record until then (a fork's note for its agent).
    preambles?: string[];
    // The preambles hand the CLI the earlier conversation as text (a fork to another CLI), so its session has none of it yet.
    historyOwed?: boolean;
    // The access a UI host captured per reply, from the record; never on the wire.
    uiAccess?: Readonly<Record<string, unknown>>;
    provider: ChatProvider;
    /* The environment of the CLI under the chat's account, asked at every start; throws for an account that cannot start. */
    env(account: string | undefined): Record<string, string>;
    spawn?: SpawnChatProcess;
    saveGeneratedImage?: BackendLaunch['saveGeneratedImage'];
    // What the agent is told at the start of every process, and what of it a resumed thread hears again; see `BackendLaunch`.
    instructions?(): string | null;
    resumeNote?(): string | null;
    resumeInstructions?(): string | null;
    // The folders beside the working directory, asked before every turn; a change starts the next turn in a new process.
    folders?(): readonly string[];
    // False runs the CLI without the configuration of the working folder; asked before every turn like the folders.
    projectConfig?(): boolean;
    // Whether the CLI predicts the next prompt; asked when a process starts, so a change reaches a running one on its next start.
    promptSuggestions?(): boolean;
    // Whether another agent delegated this chat its work; asked when a process starts.
    subagent?(): boolean;
    owesWake?: BackendLaunch['owesWake'];
    onSuggestion?(suggestion: string | null): void;
    promptNotes?: PromptNotes;
    // What the agent hears in front of a real prompt, a steered one too, read from its own text; the thread shows none of it.
    promptHeard?(text: string): readonly string[];
    // The host's own skills a message may pick, asked before every prompt; they stay in its text and never reach the CLI as one of its skills.
    hostSkills?(): readonly string[];
    references?: ChatReferences;
    // Trees per turn, so a settled turn can show what the working tree holds against its start.
    checkpoints?: TurnCheckpoints;
    // The info string of the host's UI fences; `UI_FENCE_LANGUAGE` without one.
    uiFenceLanguage?: string;
    ui?: UiReplyHost;
    emit(event: ChatEvent): void;
    /* What a turn said about the plan it runs on. It belongs to the machine, so it leaves the chat. */
    onLimits?(update: LimitsUpdate): void;
    persist(): void;
    save?(): Promise<void>;
    // A write that may wait a moment, for a small change the log already holds.
    persistSoon(): void;
    // The name the CLI gave its session, where it writes one down; absent for a CLI that does not.
    readTitle?(agentSessionId: string): Promise<string | null>;
    // The file Claude Code keeps the session in, which a person may go on with in a terminal; absent for another CLI.
    findTranscript?(agentSessionId: string): Promise<string | null>;
    // A title of the CLI's own, pushed or read, as the host wants it stored.
    cliTitle?(title: string): string;
    // A generated name; null leaves the native or derived name available.
    nameThread?(input: ChatTitleInput): Promise<string | null>;
    // Set when this CLI names nothing itself, so `nameThread` names its chats even under the native policy.
    namedByOneShot?: boolean;
    // 'generated' puts `nameThread` before the CLI's own title; read on every title, so a host's change reaches open chats.
    titlePolicy?(): 'native' | 'generated';
    // How a subagent's own transcript says it ended, for a row whose CLI is gone; absent for a CLI that keeps none.
    subagentSettlement?(toolUseId: string): Promise<SubagentSettlement | null>;
    // What the host owes a turn that stopped on a limit; absent, nothing takes one up on its own.
    limitResume?: LimitResumeHooks;
    // The admitted folder a chat whose start is refused continues in, asked at that start; null keeps the refusal.
    fallbackFolder?(): Promise<string | null>;
}

export interface LimitResumeHooks {
    // The host's switch; the chat's own `resumeAtReset` can still say no.
    allowed(): boolean;
    now(): number;
    // Owes what takes the turn up at `at`, in place of anything this chat was owed before.
    owe(turnId: string, at: number): Promise<void>;
    lapse(): Promise<void>;
    owed(): boolean;
}

// Claude Code names a session about six seconds after its first prompt, and a first turn can run for minutes.
const TITLE_RECHECK_MS = 10_000;
// Well inside the 60 seconds a client gives a request; the steer itself goes on after it.
const STEER_ANSWER_MS = 15_000;
const QUIET_TURN_MS = 3 * 60_000;

export interface ChatSendExtras {
    uiChoice?: ChatUiChoiceOrigin;
    delivery?: 'steer' | 'queue';
    mentions?: string[];
    skills?: string[];
    chats?: string[];
    quoteSource?: ChatQuoteSource;
    attachments?: ChatAttachment[];
    references?: string[];
    /*
     * The host's instruction for this prompt alone, never on the wire. A prompt hears it in front, through
     * `PromptNotes.next`, and a slash command carries it after the command (`foldedBrief`).
     */
    brief?: string;
}

/*
 * Where a brief goes in a slash command. A CLI reads nothing in front of one, and the notes wait for a
 * real prompt, so the brief rides in the message after the command as its arguments; the thread shows
 * the message as it was sent.
 */
function foldedBrief(text: string, brief: string | undefined): string {
    return brief === undefined || !text.startsWith('/') ? text : `${text}\n\n---\n${brief}`;
}

/* How a turn the host went down in is taken up: what the CLI is told, the note a person reads, and what goes in front. */
export interface ResumeWords {
    prompt: string;
    note: string;
    preamble: string | null;
}

/* One per limited turn, so a second fork of the same turn writes no second note. */
function continuedNoteId(turnId: string): string {
    return `continued-${turnId}`;
}

function newId(prefix: string): string {
    return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

/* The note of what the agent heard in front of a prompt, which a person reads in the turn it opened. */
function saidNote(turnId: string, now: number, text: string): ChatNoteItem {
    return { id: newId('note'), kind: 'note', createdAt: now, turnId, level: 'info', text, said: true };
}

/*
 * Item and request ids carry the generation of the CLI that made them, and a restart of the host
 * must not hand out one a stored thread already holds. Starting from the clock puts every run above
 * the ones before it, as long as it handed out fewer than one per millisecond it ran.
 */
let lastGeneration = Date.now();

function nextGeneration(): number {
    lastGeneration = Math.max(lastGeneration + 1, Date.now());

    return lastGeneration;
}

function sameFolders(first: readonly string[], second: readonly string[]): boolean {
    return first.length === second.length && first.every((folder, i) => folder === second[i]);
}

/*
 * Provider-neutral chat state. Backends live between turns and resume by CLI session id after a
 * crash, host restart, or model and mode change.
 */
export class ChatSession {
    readonly thread: ChatThread;
    private readonly options: ChatSessionOptions;
    private readonly projector: ThreadProjector;
    private backend: ChatBackend | null = null;
    private replaceProcess = false;
    private starting: Promise<ChatBackend> | null = null;
    // A change a running process is still taking; a second start in the meantime waits for it instead of sending its own.
    private reconfiguring: { backend: ChatBackend; done: Promise<ChatBackend> } | null = null;
    private pendingStart: { turnId: string; warning: unknown } | null = null;
    // The start whose process exited before it was up; the exit's note already says why it failed.
    private exitedStart: { turnId: string; warning: unknown } | null = null;
    // The last turn whose CLI started once more after a timeout, so no send starts it a third time.
    private startedAgain: string | null = null;
    // The timer of a turn whose CLI may go quiet, and the turn that already said it did.
    private quietWatch: unknown = null;
    private quietTurnId: string | null = null;
    private sendAfterStop = false;
    // A message the person sent while a settings change waited goes out once it applies, paused queue or not.
    private sendAfterReplacement = false;
    private readonly workflowWarnings = new Map<string, unknown>();
    // New per backend, so thread items of a resumed CLI never overwrite older ones.
    private generation = nextGeneration();
    /*
     * Claude's task notification precedes the turn that reports its result. One that came during a turn
     * opens that report only after the turn ended, so the turn ending does not pay it (`after-turn`),
     * unless the turn calls another tool: Claude Code hands the notification over with that tool's
     * result, and the turn it was meant for is this one.
     */
    private backgroundReport: 'owed' | 'after-turn' | null = null;
    // The selection the running CLI was started on; a window it reports is that one's, not a newer pick's.
    private launchedSelection: ModelSelection | null = null;
    // The account the running CLI was started under, which what it reports about a plan belongs to.
    private launchedAccount: string | undefined = undefined;
    private launchedCwd: string | null = null;
    // Why the host refuses a CLI in this chat's folder; the thread still reads, and only a start fails with it.
    private startRefusal: Error | null = null;
    private fallingBack: Promise<void> | null = null;
    // Set while the host moves the chat's folder: messages queue and nothing starts a process until it ends.
    private relocating = false;
    private launchedRuntimeMode: RuntimeMode | null = null;
    private launchedFolders: readonly string[] = [];
    private launchedProjectConfig = true;
    // The session the running CLI was told to resume; null once it started fresh or that session was found gone.
    private launchedResume: string | null = null;
    // Set once the CLI's conversation is lost, until the new session launches.
    private conversationLost = false;
    // A send whose Codex thread refused its history, held in its open turn until the old session's background work ends.
    private lostSend: { turnId: string; input: TurnInput; handoff: string | null } | null = null;
    // What the last turn sent, kept past its acceptance: Codex refuses a thread's history only after it took the turn.
    private sentTurn: { turnId: string; input: TurnInput } | null = null;
    // The last main-chain reply the running process streamed, and how far a turn start read its transcript.
    private streamedReply: string | null = null;
    private transcriptMark: TranscriptMark | null = null;
    // The checkpoint of the turn in flight; everything queued for that turn waits for it.
    private turnReady: Promise<void> = Promise.resolve();
    // Turns we settled ourselves whose `result` is still on its way; it may not close the turn after them.
    private staleResults = 0;
    // The last turn the main agent spoke in; a turn opened only for a subagent's request gets no `result`.
    private spokenTurnId: string | null = null;
    private titleTimer: ReturnType<typeof setTimeout> | null = null;
    /* Checkpoints still asking git, which `dispose` waits for: the host may remove the folder next. */
    private readonly checkpointWork = new Set<Promise<void>>();
    // A name is asked for once per chat this host holds; the turn count keeps it once across restarts.
    private naming = false;
    private namingFailed = false;
    private pendingNativeTitle: string | null = null;
    private resumedForNaming: boolean;
    // Set while the host goes down: a CLI dying with it must not end the turn a restart takes up again.
    private frozen = false;
    // Which CLI process (generation) announced each subagent of its own, by call id; only that one can stop it.
    private readonly subagentOwners = new Map<string, number>();
    // The same by agent id until it ends, since a woken agent runs on under the call that sent the message.
    private readonly runningAgents = new Map<string, number>();
    // Subagents a stop_task went out for, as task id to call id, until their notification settles them.
    private readonly stopping = new Map<string, string>();
    // Background subagents a load found running whose transcript did not show an end yet; no CLI here will report them.
    private readonly orphans = new Set<string>();
    // What `settleStored` found the restart took, until `settleOrphanedSubagents` adds its own and tells the agent.
    private lostOnRestart: Omit<LostWork, 'noteId'> | null = null;
    private predicted: string | null = null;
    // The settled form of that work, written once the note is.
    private settleWithNote: ChatItem[] = [];
    // A person's stop since this load, after which a restart's wake is no longer owed.
    private stoppedSinceLoad = false;
    private pendingPreambles: readonly string[];
    // Whether the earlier conversation waits in the preambles, until the CLI takes a prompt that carries it.
    private pendingHistory: boolean;
    // Preambles about something that may pass before the next prompt, asked again then. In memory only: a restart
    // settles every request they are about, and a chat that holds one stays loaded.
    private heldPreambles: ReadonlyArray<{ preamble: string; holds: () => boolean }> = [];
    // Said once like the preambles, but never drawn as a note; kept in memory only, since a lost hint costs nothing.
    private pendingHints: readonly string[] = [];
    private submission: { turnId: string; input: TurnInput; carriesHistory: boolean } | null = null;
    private readonly steering = new Set<string>();
    // The brief of a queued message, by its id; in memory only like the notes it takes the place of, so a restart sends the message without it.
    private readonly queuedBriefs = new Map<string, string>();
    private readonly capturedUiAccess: Map<string, unknown>;
    private readonly uiReplies: UiReplies;
    private readonly clock: Clock;

    constructor(options: ChatSessionOptions) {
        this.options = options;
        this.clock = options.clock ?? systemClock;
        this.resumedForNaming = options.info.agentSessionId !== null;
        this.namingFailed = this.resumedForNaming && options.info.suggestedTitle === undefined;
        this.pendingPreambles = options.preambles ?? [];
        this.pendingHistory = options.historyOwed === true;
        this.capturedUiAccess = new Map(Object.entries(options.uiAccess ?? {}));
        this.thread = new ChatThread(options.info, options.items);
        this.projector = new ThreadProjector(this.thread, { providerName: options.provider.name });

        this.uiReplies = new UiReplies({
            thread: this.thread,
            fenceLanguage: options.uiFenceLanguage ?? UI_FENCE_LANGUAGE,
            clock: this.clock,
            ...(options.ui ? { host: options.ui } : {}),
            emit: (event) => options.emit(event),
            repair: (note, audience) => {
                if (audience === 'agent') {
                    if (!this.pendingHints.includes(note)) {
                        this.pendingHints = [...this.pendingHints, note];
                    }
                } else if (!this.pendingPreambles.includes(note)) {
                    this.pendingPreambles = [...this.pendingPreambles, note];
                }
            }
        });
    }

    get uiPreviews(): ChatEvent[] {
        return this.uiReplies.previews();
    }

    previewItems(items: ChatItem[]): ChatItem[] {
        return this.uiReplies.previewItems(items);
    }

    get id(): string {
        return this.thread.info.chatId;
    }

    get info(): ChatInfo {
        return this.thread.info;
    }

    get running(): boolean {
        return this.backend?.running === true;
    }

    /* The next prompt the CLI predicted after the last turn, until a turn opens; in memory only. */
    get suggestion(): string | null {
        return this.predicted;
    }

    get reportsOnBackgroundWork(): boolean {
        return reportsOnBackgroundWork(this.options.provider);
    }

    /* Whether the CLI still owes the turn in which it reports on background work that ended. */
    get owesBackgroundReport(): boolean {
        return this.backgroundReport !== null;
    }

    /* What still waits for the next real prompt, for the record. */
    get preambles(): readonly string[] {
        return [...this.pendingPreambles, ...(this.submission?.input.preamble ? [this.submission.input.preamble] : [])];
    }

    /* Whether the CLI session has yet to hear the earlier conversation the preambles hand it, for the record. */
    get historyOwed(): boolean {
        return this.pendingHistory;
    }

    /* Whether a held preamble would still be said, which no record keeps. */
    get holdsPreamble(): boolean {
        return this.heldPreambles.some((entry) => entry.holds());
    }

    get pid(): number | null {
        return this.backend?.pid ?? null;
    }

    /* Whether the person has to wait. A turn the CLI opened itself is stepped on by the next message. */
    get busy(): boolean {
        const turnId = this.thread.info.activeTurnId;
        const turn = turnId ? this.thread.get(turnId) : undefined;

        // A turn the CLI opened toward a goal is the goal's own: a message waits for it like for any turn of the person's.
        return turnId !== null && (turn?.kind !== 'turn' || turn.origin !== 'agent' || this.goalWorks());
    }

    /* Whether the CLI works toward a goal, which goes on in turns of its own until the goal is met, paused or cleared. */
    private goalWorks(): boolean {
        return this.thread.info.goal?.status === 'active';
    }

    /*
     * Pauses, resumes or clears the chat's goal. A CLI with calls for it takes them at once, even while a goal
     * turn runs; resuming an idle goal and clearing a goal of a CLI without them go out as `/goal` in a turn of
     * their own, which a goal turn still running is in the way of.
     */
    async goal(action: ChatGoalAction): Promise<void> {
        const supported = this.options.provider.capabilities.goals;

        if (supported === undefined || (supported === 'command' && action !== 'clear')) {
            throw new ChatError('chat-unsupported', `${this.options.provider.name} cannot ${action} a goal`);
        }

        if (this.thread.info.goal === undefined) {
            throw new ChatError('goal-not-found', 'This chat has no goal');
        }

        const backend = this.backend;

        if (supported === 'native' && backend?.goal && backend.running && (action !== 'resume' || this.busy)) {
            await backend.goal(action);

            return;
        }

        if (this.busy) {
            throw new ChatError('chat-busy', 'Stop the turn that works toward the goal first');
        }

        this.send(`/goal ${action}`);
    }

    /* The next process uses these settings; live work keeps the process it started in. */
    configure(patch: { selection?: ModelSelection; runtimeMode?: RuntimeMode; resumeAtReset?: boolean }): ChatInfo {
        if (patch.resumeAtReset !== undefined && patch.resumeAtReset !== this.thread.info.resumeAtReset) {
            this.emit([this.thread.patchInfo({ resumeAtReset: patch.resumeAtReset })]);
            this.options.persist();
            this.resumeSettingChanged();
        }

        const catalog = this.options.provider.catalog;
        const selection = patch.selection ? catalog.normalize(patch.selection) : this.thread.info.selection;

        const next: Partial<ChatInfo> = {
            selection,
            runtimeMode: patch.runtimeMode ?? this.thread.info.runtimeMode
        };

        const changed = JSON.stringify(next.selection) !== JSON.stringify(this.thread.info.selection) || next.runtimeMode !== this.thread.info.runtimeMode;

        if (!changed) {
            return this.thread.info;
        }

        if (patch.selection) {
            next.usage = { ...this.thread.info.usage, contextWindow: catalog.contextWindowFor(selection) };
        }

        this.emit([this.thread.patchInfo(next)]);
        this.options.persist();

        if (this.backend !== null && this.requiresReplacement() && this.changesDuringGoal()) {
            this.ensureBackend().then(
                () => this.drainQueue(),
                // A process that refused it is replaced once the goal ends, and the queue waits for that as before.
                () => undefined
            );

            return this.thread.info;
        }

        this.drainQueue();

        return this.thread.info;
    }

    /* The next process uses this account; current usage still belongs to the launched account. */
    setAccount(account: string | undefined): ChatInfo {
        if (account === this.thread.info.account) {
            return this.thread.info;
        }

        this.emit([this.thread.patchInfo({ account })]);
        this.options.persist();
        this.drainQueue();

        return this.thread.info;
    }

    /* The next process starts in this folder; the host moves the chat through `ChatCore.relocate`, which has already ended the old one. */
    setCwd(cwd: string): ChatInfo {
        if (cwd === this.thread.info.cwd) {
            return this.thread.info;
        }

        this.emit([this.thread.patchInfo({ cwd })]);
        this.options.persist();

        return this.thread.info;
    }

    /*
     * Every start fails with `refusal` until it is cleared with null, such as after a move to a folder the host admits,
     * or until the host names a fallback folder at that start.
     */
    refuseStarts(refusal: Error | null): void {
        this.startRefusal = refusal;
    }

    /* A refused chat never started a process, so taking the host's folder is only its new cwd; starts meanwhile share the wait. */
    private startInFallback(refusal: Error): Promise<ChatBackend> {
        const fallbackFolder = this.options.fallbackFolder;

        if (fallbackFolder === undefined) {
            return Promise.reject(refusal);
        }

        this.fallingBack ??= fallbackFolder()
            .then((folder) => {
                if (folder === null) {
                    throw refusal;
                }

                const previous = this.thread.info.cwd;
                this.startRefusal = null;
                this.setCwd(folder);
                this.addNote('info', `The folder ${previous} is gone, so this chat continues in ${folder}`);
            })
            .finally(() => {
                this.fallingBack = null;
            });

        return this.fallingBack.then(() => this.ensureBackend());
    }

    get relocatable(): boolean {
        return (
            !this.frozen &&
            !this.relocating &&
            this.thread.info.activeTurnId === null &&
            !this.processInUse() &&
            this.pendingStart === null &&
            !this.thread.held
        );
    }

    get isRelocating(): boolean {
        return this.relocating;
    }

    /* Messages sent from here on queue, and the queue stays put until `endRelocate`. */
    beginRelocate(): void {
        this.relocating = true;
    }

    /*
     * Lets the queue go, in whichever folder the chat has now. A wake that found the chat relocating
     * was turned away and waits for an event of this chat, so one goes out even when the queue was empty.
     */
    endRelocate(): void {
        this.relocating = false;
        this.drainQueue();
        this.emit([this.thread.patchInfo({})]);
    }

    /* Internal follow-ups wait for a new turn. User input goes through `sendInput`, which can steer native work. */
    send(text: string, sent: ChatSendExtras = {}): { queued: boolean; turnId: string } {
        const extras = this.vetted(sent);
        const turnId = newId('turn');

        // Behind whatever still waits (a CLI that crashed leaves its queue), so everything goes out in the order it was sent.
        if (this.busy || this.queue.length > 0 || this.holdsMessages() || this.relocating) {
            if (this.busy && this.info.queuePaused) {
                this.sendAfterStop = true;
            }

            const message: ChatQueuedMessage = {
                id: newId('queued'),
                turnId,
                text,
                createdAt: Date.now(),
                ...(extras.uiChoice ? { uiChoice: extras.uiChoice } : {}),
                ...(extras.mentions?.length ? { mentions: extras.mentions } : {}),
                ...(extras.skills?.length ? { skills: extras.skills } : {}),
                ...(extras.chats?.length ? { chats: extras.chats } : {}),
                ...(extras.quoteSource ? { quoteSource: extras.quoteSource } : {}),
                ...(extras.attachments?.length ? { attachments: extras.attachments } : {}),
                ...(extras.references?.length ? { references: extras.references } : {})
            };

            if (extras.brief !== undefined) {
                this.queuedBriefs.set(message.id, extras.brief);
            }

            this.setQueue([...this.queue, message]);
            this.lapseResume();
            this.drainQueue(true);

            return { queued: true, turnId };
        }

        this.dispatch(text, extras, turnId);

        return { queued: false, turnId };
    }

    /* What a UI host captured for a reply; null where the capture was denied or is still out, undefined where none started. */
    uiAccess(itemId: string): unknown {
        return this.capturedUiAccess.get(itemId);
    }

    setUiAccess(itemId: string, access: unknown): void {
        if (this.frozen) {
            return;
        }

        this.capturedUiAccess.set(itemId, access);
        this.options.persistSoon();
    }

    /* The captured access of the replies still in the thread, for the record. */
    get uiAccessRecord(): Record<string, unknown> {
        return Object.fromEntries([...this.capturedUiAccess].filter(([itemId]) => this.thread.get(itemId) !== undefined));
    }

    updateUiQueries(itemId: string, uiQueries: ChatUiQueryState): void {
        const item = this.thread.get(itemId);

        if (this.frozen || item?.kind !== 'assistant' || item.parentToolUseId) {
            return;
        }

        this.thread.upsert({ ...item, uiQueries });
        this.options.emit({ type: 'delta', itemId, text: '', uiQueries });
        this.options.persistSoon();
    }

    choose(payload: ChatUiChoicePayload, queries: Readonly<Record<string, unknown>> = {}): { queued: boolean; turnId: string } {
        const item = this.thread.get(payload.itemId);

        const block =
            item?.kind === 'assistant' && !item.streaming && !item.parentToolUseId ? item.ui?.find((block) => block.id === payload.blockId) : undefined;

        if (item?.kind !== 'assistant' || !block?.revision || block.revision !== payload.revision) {
            throw new ChatError('stale-ui-block', 'This completed UI block is no longer available at the requested revision');
        }

        const sameBlock = (origin: ChatUiChoiceOrigin | undefined) =>
            origin?.itemId === item.id && origin.blockId === block.id && origin.revision === block.revision;

        let previous = item.uiAnswers?.[block.id];

        if (previous?.revision !== block.revision) {
            previous = undefined;
        }

        // The message is logged first: a crash before its answer marker must not send it a second time.
        if (!previous) {
            const sent = this.thread.list().find((entry) => entry.kind === 'user' && sameBlock(entry.uiChoice));
            const queued = this.queue.find((entry) => sameBlock(entry.uiChoice));
            const origin = sent?.kind === 'user' ? sent.uiChoice : queued?.uiChoice;
            const turnId = sent?.turnId ?? queued?.turnId;

            if (origin && turnId) {
                previous = { ...origin, turnId, queued: !sent };
                this.recordUiAnswer(previous);
            }
        }

        if (previous) {
            if (previous.choiceId !== payload.choiceId) {
                throw new ChatError('ui-already-answered', 'This UI block was already answered');
            }

            return { queued: previous.queued, turnId: previous.turnId };
        }

        let selected;

        try {
            selected = resolveUiChoice(block, payload.choiceId, payload.values, queries);
        } catch (error) {
            throw new ChatError(
                error instanceof UiFailure ? error.code : 'refused-choice',
                error instanceof Error ? error.message : 'This choice could not be read'
            );
        }

        const origin: ChatUiChoiceOrigin = {
            itemId: item.id,
            blockId: block.id,
            revision: block.revision,
            choiceId: payload.choiceId,
            label: selected.label,
            sourceAt: item.createdAt,
            older: this.thread.list().findLast((entry) => entry.kind === 'assistant' && !entry.parentToolUseId)?.id !== item.id,
            values: selected.values,
            at: Date.now()
        };

        const result = this.send(selected.context, { uiChoice: origin });
        this.recordUiAnswer({ ...origin, ...result });

        return result;
    }

    private recordUiAnswer(answer: ChatUiAnswer): void {
        const item = this.thread.get(answer.itemId);

        if (item?.kind !== 'assistant') {
            return;
        }

        if (JSON.stringify(item.uiAnswers?.[answer.blockId]) === JSON.stringify(answer)) {
            return;
        }

        this.options.emit(this.thread.upsert({ ...item, uiAnswers: { ...item.uiAnswers, [answer.blockId]: answer } }));
        this.options.persist();
    }

    /* A quote whose source is no reply of this thread is sent as the plain text it is; the message itself is never refused for it. */
    private vetted(extras: ChatSendExtras): ChatSendExtras {
        if (extras.quoteSource === undefined || this.thread.get(extras.quoteSource.itemId)?.kind === 'assistant') {
            return extras;
        }

        const plain = { ...extras };
        delete plain.quoteSource;

        return plain;
    }

    /* The chats and views a message pointed at as the host names them; without a host's `references` they are dropped. */
    private attached(text: string, extras: ChatSendExtras): ChatAttached & { note: string | null } {
        // A slash command must stay the first thing the CLI reads, as `contextNote` keeps it.
        if (text.startsWith('/') || !this.options.references) {
            return { chats: [], references: [], note: null };
        }

        return this.options.references({ chats: extras.chats, references: extras.references });
    }

    sendInput(text: string, extras: ChatSendExtras = {}): Promise<{ queued: boolean; turnId: string }> {
        return this.submitInput(text, extras);
    }

    private async submitInput(text: string, sent: ChatSendExtras): Promise<{ queued: boolean; turnId: string }> {
        const extras = this.vetted(sent);
        const backend = this.backend;
        const turnId = this.info.activeTurnId;

        if (
            extras.delivery !== 'steer' ||
            this.info.queuePaused ||
            text.startsWith('/') ||
            // A goal runs as turns of its own; a message waits for the one running instead of joining it.
            this.goalWorks() ||
            !this.busy ||
            !turnId ||
            !backend?.steerTurn ||
            this.pendingStart ||
            this.holdsMessages()
        ) {
            return this.send(text, extras);
        }

        const queued = this.send(text, extras);
        const message = this.queue.find((entry) => entry.turnId === queued.turnId);

        if (!message) {
            return queued;
        }

        this.steering.add(message.id);
        const steer = this.steer(message, text, extras, backend.steerTurn.bind(backend), turnId, queued);
        // Claude takes a steer only between tool calls, so a long command would outlast the client's request.
        const clock = this.clock;
        let timer: unknown = null;

        const waited = new Promise<null>((resolve) => {
            timer = clock.setTimeout(() => resolve(null), STEER_ANSWER_MS);
        });

        try {
            const answer = await Promise.race([steer, waited]);

            if (answer !== null) {
                return answer;
            }

            // Still in the queue until it is taken; a later failure pauses the queue as it does now.
            steer.catch(() => undefined);

            return queued;
        } finally {
            clock.clearTimeout(timer);
        }
    }

    private async steer(
        message: ChatQueuedMessage,
        text: string,
        extras: ChatSendExtras,
        steerTurn: NonNullable<ChatBackend['steerTurn']>,
        turnId: string,
        queued: { queued: boolean; turnId: string }
    ): Promise<{ queued: boolean; turnId: string }> {
        try {
            const attached = this.attached(text, extras);

            const said = [attached.note, ...this.heardFrom(text)].filter((part): part is string => part !== null);

            const accepted = await steerTurn({
                promptId: message.id,
                text,
                preamble: said.length === 0 ? null : said.join('\n\n'),
                attachments: extras.attachments ?? [],
                mentions: extras.mentions ?? [],
                skills: this.cliSkills(extras.skills)
            });

            if (!accepted) {
                return queued;
            }

            this.emit([
                this.thread.upsert({
                    id: `user-${message.id}`,
                    kind: 'user',
                    createdAt: message.createdAt,
                    turnId,
                    text,
                    mentions: extras.mentions,
                    skills: extras.skills,
                    chats: attached.chats,
                    attachments: extras.attachments,
                    ...(extras.quoteSource ? { quoteSource: extras.quoteSource } : {}),
                    ...(attached.references.length > 0 ? { references: attached.references } : {})
                }),
                this.thread.patchInfo({ queue: this.queue.filter((entry) => entry.id !== message.id) })
            ]);

            this.options.persist();

            return { queued: false, turnId };
        } catch (error) {
            // A lost acknowledgement does not prove rejection. Keep the message for an explicit retry.
            this.pauseQueue(true);
            this.options.persist();

            throw error;
        } finally {
            this.steering.delete(message.id);
            this.drainQueue();
        }
    }

    /* Drops a queued message and hands it back; null when nothing waits under that id, as once it went out. */
    unqueue(messageId: string): ChatQueuedMessage | null {
        const queue = this.queue;
        const message = queue.find((entry) => entry.id === messageId);

        if (!message || this.steering.has(message.id)) {
            return null;
        }

        this.setQueue(queue.filter((entry) => entry.id !== messageId));
        this.queuedBriefs.delete(messageId);

        return message;
    }

    /*
     * Writes a queued message anew where it stands, with its id, turn and time kept, so it goes out in its
     * place; null when nothing waits under that id, as once it went out, or while it is being steered in.
     */
    editQueued(messageId: string, text: string, sent: ChatSendExtras = {}): ChatQueuedMessage | null {
        const queue = this.queue;
        const old = queue.find((entry) => entry.id === messageId);

        if (!old || this.steering.has(old.id)) {
            return null;
        }

        const extras = this.vetted(sent);

        const message: ChatQueuedMessage = {
            id: old.id,
            ...(old.turnId === undefined ? {} : { turnId: old.turnId }),
            text,
            createdAt: old.createdAt,
            ...(old.uiChoice ? { uiChoice: old.uiChoice } : {}),
            ...(extras.mentions?.length ? { mentions: extras.mentions } : {}),
            ...(extras.skills?.length ? { skills: extras.skills } : {}),
            ...(extras.chats?.length ? { chats: extras.chats } : {}),
            ...(extras.quoteSource ? { quoteSource: extras.quoteSource } : {}),
            ...(extras.attachments?.length ? { attachments: extras.attachments } : {}),
            ...(extras.references?.length ? { references: extras.references } : {})
        };

        this.setQueue(queue.map((entry) => (entry.id === messageId ? message : entry)));

        return message;
    }

    /* Puts a queued message first and stops the turn in its way; the settle sends it. */
    sendNow(messageId: string): boolean {
        const queue = this.queue;
        const message = queue.find((entry) => entry.id === messageId);

        if (!message || this.steering.has(message.id)) {
            return false;
        }

        this.setQueue([message, ...queue.filter((entry) => entry.id !== messageId)]);

        if (this.busy) {
            this.cancel(true, true);

            return true;
        }

        this.lapseResume();
        this.drainQueue(true);

        return true;
    }

    private get queue(): ChatQueuedMessage[] {
        return this.thread.info.queue ?? [];
    }

    private setQueue(queue: ChatQueuedMessage[]): void {
        this.emit([this.thread.patchInfo({ queue, ...(queue.length === 0 ? { queueHeld: undefined } : {}) })]);
        this.options.persist();
    }

    private drainQueue(asked = false): void {
        this.sendLostWhenFree();
        this.sendQueued(asked);
        this.syncQueueHeld();
    }

    private sendQueued(asked: boolean): void {
        const [next, ...rest] = this.queue;
        const limited = limitedTurn(this.thread.list());
        const explicit = asked || this.sendAfterReplacement;

        if (
            !next ||
            this.steering.size > 0 ||
            this.busy ||
            this.relocating ||
            (!explicit && (this.info.queuePaused || (limited !== null && (limited.limit.kind === 'usage' || this.info.resumeAt !== undefined))))
        ) {
            return;
        }

        if (this.holdsMessages()) {
            this.sendAfterReplacement = explicit;
            const id = `settings-wait-${this.generation}`;
            const known = this.thread.get(id);
            const work = this.heldBy();
            const text = this.conversationLost ? LOST_CONVERSATION_WAIT : messageWaitNote(work.until, this.pickedChanges());

            // Written again when other work or another change holds the message, so the note names what it waits for now.
            if (known?.kind !== 'note' || known.text !== text || known.stops !== work.task) {
                this.emit([
                    this.thread.upsert({
                        id,
                        kind: 'note',
                        createdAt: known?.createdAt ?? Date.now(),
                        turnId: null,
                        level: 'info',
                        text,
                        ...(work.task === undefined ? {} : { stops: work.task })
                    })
                ]);

                this.options.persist();
            }

            return;
        }

        this.sendAfterReplacement = false;
        this.pauseQueue(false);
        this.setQueue(rest);

        const brief = this.queuedBriefs.get(next.id);
        this.queuedBriefs.delete(next.id);

        this.dispatch(
            next.text,
            {
                mentions: next.mentions,
                skills: next.skills,
                chats: next.chats,
                attachments: next.attachments,
                uiChoice: next.uiChoice,
                quoteSource: next.quoteSource,
                references: next.references,
                brief
            },
            next.turnId
        );
    }

    private dispatch(text: string, extras: ChatSendExtras, requestedTurnId?: string): void {
        this.pauseQueue(false);
        this.settleAgentTurn();

        // A goal that was met has said what it had to; the next message of the person leaves it behind.
        if (this.thread.info.goal?.status === 'complete') {
            this.emit([this.thread.patchInfo({ goal: undefined })]);
        }

        const prompt = foldedBrief(text, extras.brief);
        const { preamble, note } = this.contextNote(prompt, extras.brief);
        const attached = this.attached(prompt, extras);
        const turnId = this.openTurn(prompt, note, { ...extras, chats: attached.chats, references: attached.references }, requestedTurnId);

        const choiceNote = extras.uiChoice
            ? `The person chose ${JSON.stringify(extras.uiChoice.label)} from your UI reply. Their message is the visible context of that choice.`
            : null;

        const said = [preamble, attached.note, choiceNote].filter((part): part is string => part !== null);

        const input = {
            text: prompt,
            preamble: said.length === 0 ? null : said.join('\n\n'),
            attachments: extras.attachments ?? [],
            mentions: extras.mentions ?? [],
            skills: this.cliSkills(extras.skills)
        };

        // The prompt waits for the checkpoint, so the tree is the folder as it was before the agent edited it.
        this.turnReady = this.checkpoint(turnId);
        this.submit(turnId, input);
    }

    /*
     * Asks the CLI to fold its context: a call of its own, or the slash command as a turn the backend sends. Either
     * way it is an action and not a message, so the thread shows only the marker the fold leaves.
     */
    compact(): void {
        if (this.options.provider.capabilities.compaction === 'none') {
            throw new ChatError('chat-unsupported', `${this.options.provider.name} cannot compact its context`);
        }

        if (this.holdsMessages()) {
            throw new ChatError('chat-busy', 'The current work and open requests must finish before the changes to this chat can apply');
        }

        // The CLI's session would fold an empty context, and the earlier conversation would still go out whole after it.
        if (this.pendingHistory) {
            throw new ChatError(
                'chat-unsupported',
                `This chat has not handed its earlier conversation to ${this.options.provider.name} yet. It goes along with your next message, so there is nothing to compact.`
            );
        }

        this.openTurn(null, null, {});
        // Folding the context changes no file, so this turn needs no checkpoint.
        this.turnReady = Promise.resolve();
        this.run((backend) => backend.compact());
    }

    /* Stops the running turn. `byPerson` says a person pressed Stop, which lets a backend end a process that does not stop in time. */
    cancel(advanceQueue = false, byPerson = false): void {
        this.stoppedSinceLoad = true;
        this.sendAfterStop = advanceQueue;
        this.sendAfterReplacement = false;
        this.pauseQueue(true);
        this.lapseResume();
        const turnId = this.thread.info.activeTurnId;

        // A turn still waiting to be resumed has no process to interrupt; stopping it is ending it here.
        if (!this.backend && turnId !== null) {
            this.clearStartWarning();
            this.abandon(turnId, null);

            return;
        }

        if (!this.backend || turnId === null) {
            if (turnId === null && this.backend) {
                for (const item of this.thread.pending()) {
                    if (this.backend.declineRequest?.(item.requestId, 'The user stopped the turn')) {
                        this.receive(this.generation, { type: 'request.withdrawn', requestId: item.requestId });
                    }
                }

                this.options.persist();
            }

            return;
        }

        // A held Codex send has no turn in the CLI to interrupt; stopping it lets it go.
        if (this.lostSend?.turnId === turnId) {
            this.lostSend = null;
            this.receive(this.generation, { type: 'turn.done', state: 'aborted', costUsd: 0 });

            return;
        }

        if (this.pendingStart?.turnId === turnId) {
            this.clearStartWarning();
            const backend = this.backend;
            this.backend = null;
            this.starting = null;
            backend.stop();
            this.emit([this.thread.patchInfo({ running: false })]);
            this.receive(this.generation, { type: 'turn.done', state: 'aborted', costUsd: 0 });

            return;
        }

        this.backend.interrupt({ byPerson });
    }

    /* Ends a command or a monitor the CLI runs in the background; the CLI's own report takes it off the list. */
    stopTask(taskId: string): Promise<void> {
        const background = this.thread.info.background ?? [];
        const wakeup = background.find((task) => task.id === taskId && scheduledWakeupAt(task) !== null);

        if (wakeup !== undefined) {
            return this.stopWakeup(wakeup);
        }

        const workflow = this.thread
            .list()
            .some((item) => item.kind === 'tool' && item.name === 'Workflow' && item.state === 'running' && item.workflow?.taskId === taskId);

        if (!workflow && !this.thread.info.background?.some((task) => task.id === taskId)) {
            throw new ChatError('task-not-found', 'This chat runs no such task');
        }

        if (!this.backend?.stopTask) {
            throw new ChatError('chat-unsupported', 'This CLI cannot stop a task on its own');
        }

        this.backend.stopTask(taskId);

        return Promise.resolve();
    }

    /*
     * The end of what a background command of this chat wrote. Codex streams it into the row of the call that started
     * it, which `readRow` reads whole; Claude keeps it in its process, so it reads only while that process lives.
     */
    async backgroundOutput(taskId: string, readRow: (itemId: string) => Promise<string | null>): Promise<ChatBackgroundOutputResult> {
        const source = this.projector.backgroundTask(taskId);
        const ended = !this.thread.info.background?.some((task) => task.id === taskId);

        if (source === null && ended) {
            throw new ChatError('task-not-found', 'This chat runs no such task');
        }

        if (source?.outputInRow && source.itemId !== null) {
            return { ...outputTail((await readRow(source.itemId)) ?? ''), ended };
        }

        if (!this.backend) {
            throw new ChatError('chat-unsupported', "The output went with the chat's process");
        }

        if (!this.backend.backgroundOutput) {
            throw new ChatError('chat-unsupported', 'This CLI cannot show what a background command wrote');
        }

        return { ...(await this.backend.backgroundOutput(taskId)), ended };
    }

    /*
     * The CLI takes no request to cancel a wakeup, so stopping one ends its process; the conversation stays and the
     * next message resumes it. Refused while the process holds anything else, which would end with it.
     */
    private stopWakeup(wakeup: ChatBackgroundTask): Promise<void> {
        const others = (this.thread.info.background ?? []).filter((task) => task.id !== wakeup.id);

        if (
            this.thread.info.activeTurnId !== null ||
            others.length > 0 ||
            runningInBackground(this.thread.list()).length > 0 ||
            this.thread.pending().length > 0 ||
            this.goalWorks()
        ) {
            throw new ChatError('chat-busy', 'This wakeup ends with the process, which still runs other work; stop that first');
        }

        this.emit([this.thread.patchInfo({ background: [] })]);

        return this.dropProcess();
    }

    /* Answers a pending approval; false when nothing waits under that id. */
    approve(requestId: string, decision: 'allow' | 'allow-always' | 'deny', message?: string): boolean {
        const item = this.thread.get(`approval-${requestId}`);

        if (item?.kind !== 'approval' || item.decision !== 'pending' || this.backend?.respondApproval(requestId, decision, message) !== true) {
            return false;
        }

        this.emit([this.thread.upsert({ ...item, decision }), this.thread.setStatus(this.thread.statusFor(this.thread.info.activeTurnId))]);

        return true;
    }

    /* Answers a pending question; false when nothing waits under that id. */
    answer(requestId: string, answers: Record<string, string>): boolean {
        const item = this.thread.get(`question-${requestId}`);

        if (item?.kind !== 'question' || item.state !== 'pending' || this.backend?.respondQuestion(requestId, answers) !== true) {
            return false;
        }

        this.emit([this.thread.upsert({ ...item, answers, state: 'answered' }), this.thread.setStatus(this.thread.statusFor(this.thread.info.activeTurnId))]);

        return true;
    }

    /*
     * Leaves an asynchronous question alone. The CLI is not told: it asked beside its turn and
     * carries on either way, so the item only has to stop waiting for the person.
     */
    dismiss(itemId: string): boolean {
        const item = this.thread.get(itemId);

        if (item?.kind !== 'question' || item.state !== 'pending' || item.async !== true) {
            return false;
        }

        this.backend?.dismissRequest?.(item.requestId);
        this.emit([this.thread.upsert({ ...item, state: 'dismissed' }), this.thread.setStatus(this.thread.statusFor(this.thread.info.activeTurnId))]);

        return true;
    }

    /*
     * Marks the chat as waiting on a person for something the host asks beside the CLI, such as a
     * card a verb holds its call for. The chat reads `needs-you` until every key is released.
     */
    holdForPerson(key: string): void {
        if (this.thread.hold(key)) {
            this.emit([this.thread.setStatus(this.thread.statusFor(this.thread.info.activeTurnId))]);
        }
    }

    releaseHold(key: string): void {
        if (this.thread.release(key) && this.thread.info.status === 'needs-you') {
            this.emit([this.thread.setStatus(this.thread.statusFor(this.thread.info.activeTurnId))]);
        }
    }

    /*
     * Starts the chat over: the CLI goes, and the next send starts one without a session to resume.
     * The thread resets at once; the returned promise lets the host wait for pending attachment
     * writes before removing their files. Writing the empty thread is the caller's.
     */
    clear(force: boolean): Promise<void> {
        if (this.busy && !force) {
            throw new ChatError('chat-busy', `Chat ${this.id} is still working on the previous message`);
        }

        const ended = this.dispose();
        this.generation = nextGeneration();
        this.projector.reset();
        this.naming = false;
        this.namingFailed = false;
        this.pendingNativeTitle = null;
        this.resumedForNaming = false;
        // The fresh CLI hears what the host tells it at launch, as it would on a first turn.
        this.options.promptNotes?.reset();
        // A cleared chat starts a new conversation, which what was waiting to be said no longer describes.
        this.pendingPreambles = [];
        this.pendingHistory = false;
        this.heldPreambles = [];
        this.pendingHints = [];
        this.queuedBriefs.clear();
        this.submission = null;
        this.staleResults = 0;
        this.sendAfterStop = false;
        this.sendAfterReplacement = false;
        this.backgroundReport = null;
        this.launchedSelection = null;
        this.turnReady = Promise.resolve();
        this.lapseResume();
        const usage = this.thread.info.usage;

        this.emit([
            this.thread.reset({
                agentSessionId: null,
                limit: undefined,
                running: false,
                status: 'idle',
                activeTurnId: null,
                queue: [],
                queuePaused: false,
                queueHeld: undefined,
                background: [],
                delegating: undefined,
                goal: undefined,
                effectiveRuntimeMode: undefined,
                permissionMode: undefined,
                slashCommands: [],
                // The next CLI starts on the current pick, so the window the previous CLI reported no longer applies.
                usage: {
                    ...usage,
                    contextTokens: 0,
                    contextWindow: this.options.provider.catalog.contextWindowFor(this.thread.info.selection),
                    breakdown: undefined,
                    cacheTtlMs: undefined,
                    cacheExpiresAt: undefined
                }
            })
        ]);

        return ended;
    }

    /*
     * A thread read from disk cannot still be streaming or waiting, so whatever was open is closed,
     * except the turn a restart takes up again. Said as events, so a client that comes back with a
     * seq from before the restart hears it as well.
     */
    settleStored(selection: ModelSelection, resume: ResumeDecision): void {
        const events: ChatEvent[] = [];
        const resumeTurnId = resume.resumeTurnId;
        const now = Date.now();

        const items = this.thread.list();
        const activeTurnId = this.thread.info.activeTurnId;
        const interrupted = items.find((item) => item.kind === 'turn' && item.state === 'running' && (activeTurnId === null || item.id === activeTurnId));
        const lostWork: BackgroundWork[] = [];

        for (const item of items) {
            const settled = settleStoredItem(item, resumeTurnId, items);

            if (settled === item) {
                continue;
            }

            // Work the restart took stays running on disk until the note about it is written, so a restart in between finds it again.
            if (isBackgroundWork(item) && !toldLost(items, item.id)) {
                lostWork.push(item);
                this.settleWithNote.push(settled);
                continue;
            }

            events.push(this.thread.upsert(settled));

            if (item.kind === 'turn' && settled.kind === 'turn' && settled.state === 'aborted') {
                const reason = item.id === this.thread.info.activeTurnId && resume.reason !== null ? resume.reason : 'it was not the turn the chat was running';

                events.push(
                    this.thread.upsert({ id: newId('note'), kind: 'note', createdAt: now, turnId: item.id, level: 'warning', text: notResumedNote(reason) })
                );
            }
        }

        const info = this.thread.info;

        const patch: Partial<ChatInfo> = {
            selection,
            running: false,
            status: resumeTurnId === null ? 'idle' : 'running',
            activeTurnId: resumeTurnId,
            effectiveRuntimeMode: undefined,
            permissionMode: undefined
        };

        // No process of the host that went down is left to run what it kept in the background. `background` stays stored until
        // `settleOrphanedSubagents` writes the note, so a restart in between still finds every command.
        this.lostOnRestart = {
            turnId: resumeTurnId ?? interrupted?.id ?? null,
            resumed: resumeTurnId !== null,
            commands: (info.background ?? []).filter((command) => !toldLost(items, command.id)),
            work: lostWork
        };

        // The window stored is whatever the session that went left behind; the next CLI starts on the pick.
        const contextWindow = this.options.provider.catalog.contextWindowFor(selection);

        if (contextWindow !== info.usage.contextWindow) {
            patch.usage = { ...info.usage, contextWindow };
        }

        if (
            JSON.stringify(selection) !== JSON.stringify(info.selection) ||
            patch.usage !== undefined ||
            info.running ||
            info.effectiveRuntimeMode !== undefined ||
            info.permissionMode !== undefined ||
            info.status !== patch.status ||
            info.activeTurnId !== resumeTurnId
        ) {
            events.push(this.thread.patchInfo(patch));
        }

        this.emit(events);
    }

    /*
     * Takes up a turn the host went down in: a new process on the CLI's own session, the same turn
     * with the next attempt, and a prompt that says what happened. Nothing happens when the turn has
     * ended or already has that attempt, so the host may run it twice. A CLI that will not start
     * throws and leaves the turn waiting for the next try.
     */
    async resume(turnId: string, attempt: number, words: ResumeWords): Promise<void> {
        if (!this.awaitsResume(turnId, attempt)) {
            return;
        }

        const original = this.thread.get(turnId);

        if (original?.kind !== 'turn') {
            return;
        }

        const now = Date.now();

        this.emit([
            this.thread.upsert({ ...original, attempt, resumePending: true }),
            this.thread.upsert({ id: `resume-${turnId}-${attempt}`, kind: 'note', createdAt: now, turnId, level: 'info', text: words.note })
        ]);

        this.options.persist();
        const pending = this.watchStart(turnId);
        let backend: ChatBackend;

        try {
            await this.options.save?.();

            if (this.pendingStart !== pending || !this.awaitsResume(turnId, attempt)) {
                return;
            }

            backend = await this.ensureBackend();
        } catch (e) {
            if (this.pendingStart !== pending) {
                return;
            }

            this.clearStartWarning();

            if (this.backend === null) {
                this.emit([this.thread.patchInfo({ running: false })]);
            }

            this.addNote('warning', `The resume attempt could not start: ${errorText(e)}`);

            throw e;
        }

        const turn = this.thread.get(turnId);

        if (this.pendingStart !== pending || !this.awaitsResume(turnId, attempt) || this.backend !== backend || turn?.kind !== 'turn') {
            return;
        }

        this.clearStartWarning();
        // The turn keeps the checkpoint it started with, so its card still shows everything it changed.
        this.turnReady = Promise.resolve();
        const context = this.contextNote(words.prompt);
        const preamble = [words.preamble, context.preamble].filter(Boolean).join('\n\n') || null;

        if (context.note) {
            this.emit([this.thread.upsert(saidNote(turnId, now, context.note))]);
        }

        const input: TurnInput = { promptId: randomUUID(), text: words.prompt, preamble, attachments: [], mentions: [], skills: [] };
        this.submission = { turnId, input, carriesHistory: this.pendingHistory && context.preamble !== null };
        this.options.persist();
        await this.options.save?.();

        if (this.backend !== backend || this.info.activeTurnId !== turnId || this.frozen) {
            return;
        }

        backend.sendTurn(input);

        if (!backend.acknowledgesTurns) {
            this.acceptPrompt(input.promptId!);
        }
    }

    /* Ends a running turn nobody is working on and keeps queued messages for a person's next send. */
    abandon(turnId: string, reason: string | null): void {
        const turn = this.thread.get(turnId);

        if (turn?.kind !== 'turn' || turn.state !== 'running' || this.thread.info.activeTurnId !== turnId || this.running) {
            return;
        }

        const now = Date.now();
        this.pauseQueue(true);

        this.emit([
            this.thread.upsert({ ...turn, state: 'aborted', endedAt: now }),
            ...(reason === null ? [] : [this.thread.upsert({ id: newId('note'), kind: 'note', createdAt: now, turnId, level: 'warning', text: reason })]),
            this.thread.patchInfo({ status: 'idle', activeTurnId: null })
        ]);

        this.options.persist();
        this.drainQueue(this.sendAfterStop);
        this.sendAfterStop = false;
    }

    /*
     * Opens a turn nobody typed a prompt for (a settled task, a message left by another node), with the
     * turn carrying what woke it, so a turn it opens cannot itself wake anyone. A caller passes `note`
     * only when its news is not already written in the thread. Checked and opened in one step, so null
     * means a turn (or a shutdown) was in the way. Never through `send`, which would step on a turn
     * with `origin: 'agent'` and close the wake it just made. `mentions` and `skills` reach a CLI that
     * expands them itself, as a person's picks in a message do.
     */
    wake(wake: {
        text: string;
        label: string;
        note?: string;
        taskIds: string[];
        summaryFor?: string;
        messageFrom?: string[];
        mentions?: string[];
        skills?: string[];
        /* The host's instruction for this turn alone; a refused wake drops it, and a slash command carries it after the command. */
        brief?: string;
    }): string | null {
        if (this.frozen || this.relocating || this.thread.info.activeTurnId !== null || this.holdsMessages()) {
            return null;
        }

        this.turnOpened();
        const text = foldedBrief(wake.text, wake.brief);
        const { preamble, note } = this.contextNote(text, wake.brief);
        const turnId = newId('turn');
        const now = Date.now();

        this.emit([
            this.thread.upsert({
                id: turnId,
                kind: 'turn',
                createdAt: now,
                turnId,
                state: 'running',
                origin: 'agent',
                selection: this.thread.info.selection,
                deliveryPending: true,
                label: wake.label,
                ...(wake.taskIds.length === 0 ? {} : { taskIds: wake.taskIds }),
                ...(wake.messageFrom === undefined || wake.messageFrom.length === 0 ? {} : { messageFrom: wake.messageFrom }),
                ...(wake.summaryFor === undefined ? {} : { summaryFor: wake.summaryFor }),
                endedAt: null,
                costUsd: 0
            }),
            ...(wake.note === undefined
                ? []
                : [this.thread.upsert({ id: newId('note'), kind: 'note', createdAt: now, turnId, level: 'info', text: wake.note })]),
            ...(note === null ? [] : [this.thread.upsert(saidNote(turnId, now, note))]),
            this.thread.patchInfo({ status: this.thread.statusFor(turnId), activeTurnId: turnId })
        ]);

        this.options.persist();
        this.turnReady = this.checkpoint(turnId);
        this.submit(turnId, { text, preamble, attachments: [], mentions: wake.mentions ?? [], skills: this.cliSkills(wake.skills) });

        return turnId;
    }

    /* The host's switch or this chat's own changed: a limit still ahead is owed a resume now, or what was owed lapses. */
    resumeSettingChanged(): void {
        if (this.resumeAllowed()) {
            this.oweResume(false);
        } else {
            this.lapseResume();
        }
    }

    /*
     * Opens the turn that takes up the limited turn `turnId` again, carrying the tasks and messages that
     * one answered. `wait` while a settings change waits on the CLI's work, which keeps the owed entry
     * until that work ends; `lapsed` when anything stepped in since (a person wrote, the switch went off,
     * the chat stopped or was cleared), which takes the resume time off with the entry.
     */
    takeUpAfterLimit(turnId: string): 'opened' | 'wait' | 'lapsed' {
        const turn = limitedTurn(this.thread.list());

        if (turn === null || turn.id !== turnId || !this.resumeAllowed()) {
            this.lapseResume();

            return 'lapsed';
        }

        const wake = limitResumeWake(turn.limit.kind);

        const opened = this.wake({
            ...wake,
            taskIds: turn.taskIds ?? [],
            ...(turn.messageFrom === undefined ? {} : { messageFrom: turn.messageFrom })
        });

        if (opened === null) {
            return 'wait';
        }

        this.pauseQueue(false);

        return 'opened';
    }

    /* Whether a change that needs a new CLI waits now: a turn, work beside it or an open request holds the one there is. */
    get replacementWouldWait(): boolean {
        return this.backend !== null && (this.info.activeTurnId !== null || this.processWorks());
    }

    /* A limited turn a fork went on with is that fork's to take up, never this chat's. */
    private wentOn(turn: ChatTurnItem): boolean {
        return this.thread.get(continuedNoteId(turn.id)) !== undefined;
    }

    private resumeAllowed(): boolean {
        return this.options.limitResume?.allowed() === true && this.thread.info.resumeAtReset !== false;
    }

    /*
     * Owes a resume of the last turn when it stopped on a limit. Right after that turn every limit is
     * owed; a switch turned on later only owes a usage limit whose reset is still ahead, so an old
     * error is never taken up out of the blue.
     */
    private oweResume(fresh: boolean): void {
        const hooks = this.options.limitResume;
        const turn = limitedTurn(this.thread.list());

        if (!hooks || turn === null || this.thread.info.activeTurnId !== null || this.frozen || !this.resumeAllowed() || this.wentOn(turn)) {
            return;
        }

        const now = hooks.now();

        if (!fresh && (turn.limit.kind !== 'usage' || (turn.limit.resetsAt ?? 0) <= now)) {
            return;
        }

        const at = limitResumeAt(this.thread.list(), turn, now);

        if (at === null || at === this.thread.info.resumeAt) {
            return;
        }

        this.emit([this.thread.patchInfo({ resumeAt: at })]);
        this.options.persist();
        void hooks.owe(turn.id, at).catch((e: unknown) => console.error(`Owing a resume of chat ${this.id} failed:`, errorText(e)));
    }

    /*
     * A resume time the record shows while the host holds no entry for it, which a host that went
     * down between the two leaves: owed again at that time, or taken off when nothing may owe it now.
     */
    settleOwedResume(): void {
        const hooks = this.options.limitResume;
        const at = this.thread.info.resumeAt;

        if (at === undefined || hooks?.owed() === true) {
            return;
        }

        const turn = limitedTurn(this.thread.list());

        if (!hooks || turn === null || this.thread.info.activeTurnId !== null || !this.resumeAllowed()) {
            this.emit([this.thread.patchInfo({ resumeAt: undefined })]);
            this.options.persist();

            return;
        }

        void hooks.owe(turn.id, at).catch((e: unknown) => console.error(`Owing a resume of chat ${this.id} failed:`, errorText(e)));
    }

    /* Whatever the last turn stopped on is behind the chat once another turn opens. */
    private turnOpened(): void {
        if (this.thread.info.limit !== undefined) {
            this.emit([this.thread.patchInfo({ limit: undefined })]);
        }

        this.lapseResume();
    }

    /*
     * The limited turn went on elsewhere (a fork), so what the host owes for it lapses, the chat stops saying it is
     * limited, and the note says where it went. The note is also the mark that keeps a switch turned on later from
     * owing that turn again.
     */
    continuedElsewhere(note: string): void {
        this.lapseResume();
        const limited = this.thread.info.limit !== undefined;
        const turn = limitedTurn(this.thread.list());
        const noted = turn !== null && !this.wentOn(turn);

        if (limited) {
            this.emit([this.thread.patchInfo({ limit: undefined })]);
        }

        if (noted) {
            this.emit([this.thread.upsert({ id: continuedNoteId(turn.id), kind: 'note', createdAt: Date.now(), turnId: turn.id, level: 'info', text: note })]);
        }

        if (limited || noted) {
            this.options.persist();
        }
    }

    /* Drops the resume owed after a limit, the time the thread shows for it included. */
    lapseResume(): void {
        const hooks = this.options.limitResume;

        if (this.thread.info.resumeAt === undefined || !hooks) {
            return;
        }

        this.emit([this.thread.patchInfo({ resumeAt: undefined })]);
        this.options.persist();
        void hooks.lapse().catch((e: unknown) => console.error(`Dropping the resume of chat ${this.id} failed:`, errorText(e)));
    }

    /*
     * A note a person reads and a preamble the CLI hears in front of the next real prompt, whether or
     * not a turn runs now: a fork's summary, a child that waits. Written under the id the delivery
     * names, so a delivery that runs twice leaves one of each; false when it was here already.
     */
    deliverNote(delivery: NoteDelivery): boolean {
        if (this.thread.get(delivery.noteId) !== undefined) {
            return false;
        }

        if (delivery.holds === undefined) {
            this.pendingPreambles = [...this.pendingPreambles, delivery.preamble];
        } else {
            this.heldPreambles = [...this.heldPreambles, { preamble: delivery.preamble, holds: delivery.holds }];
        }

        this.emit([
            this.thread.upsert({
                id: delivery.noteId,
                kind: 'note',
                createdAt: Date.now(),
                turnId: null,
                level: 'info',
                text: delivery.note,
                ...(delivery.from === undefined ? {} : { from: delivery.from })
            })
        ]);

        this.options.persist();

        return true;
    }

    /*
     * What became of messages that were shown as waiting: the oldest line of each that still says so.
     * Dropped stays on the line, heard is the plain line it is for every message from before this.
     */
    settleMessages(messages: ReadonlyArray<{ from: string; text: string }>, state: 'heard' | 'dropped'): void {
        const items = messages.flatMap(({ from, text }) => {
            const line = this.thread
                .list()
                .find((item) => item.kind === 'note' && item.message?.state === 'waiting' && item.message.from === from && item.message.text === text);

            if (line?.kind !== 'note' || line.message === undefined) {
                return [];
            }

            const { state: _waiting, limited: _limited, ...message } = line.message;

            return [this.thread.upsert({ ...line, message: state === 'dropped' ? { ...message, state } : message })];
        });

        if (items.length > 0) {
            this.emit(items);
            this.options.persist();
        }
    }

    /* Marks the lines of waiting messages as held by the limit on turns messages may open, so a person sees why and can hand them over. */
    holdMessages(messages: ReadonlyArray<{ from: string; text: string }>): void {
        const items = messages.flatMap(({ from, text }) => {
            const line = this.thread
                .list()
                .find(
                    (item) =>
                        item.kind === 'note' &&
                        item.message?.state === 'waiting' &&
                        item.message.limited !== true &&
                        item.message.from === from &&
                        item.message.text === text
                );

            if (line?.kind !== 'note' || line.message === undefined) {
                return [];
            }

            return [this.thread.upsert({ ...line, message: { ...line.message, limited: true } })];
        });

        if (items.length > 0) {
            this.emit(items);
            this.options.persist();
        }
    }

    /* Lets messages join the running turn, under the same limits as a person's steer. */
    async steerMessages(steer: { text: string; preamble: string }): Promise<boolean> {
        const backend = this.backend;
        const turnId = this.info.activeTurnId;

        if (this.info.queuePaused || this.goalWorks() || !this.busy || !turnId || !backend?.steerTurn || this.pendingStart || this.holdsMessages()) {
            return false;
        }

        return (
            backend
                .steerTurn({ promptId: newId('steer'), text: steer.text, preamble: steer.preamble, attachments: [], mentions: [], skills: [] })
                // A lost acknowledgement proves nothing. The message waits on, and is at worst heard twice rather than never.
                .catch(() => false)
        );
    }

    /* Writes items a host draws in the thread itself (a row for work it delegated), leaving the ones that did not change alone. */
    upsertItems(items: readonly ChatItem[]): void {
        const changed = items.filter((item) => JSON.stringify(this.thread.get(item.id)) !== JSON.stringify(item));

        if (changed.length === 0) {
            return;
        }

        this.emit(changed.map((item) => this.thread.upsert(item)));
        this.options.persistSoon();
    }

    /* A line in the thread outside any turn, for something the host has to say about work it gave up on. */
    addNote(level: 'info' | 'warning' | 'error', text: string, message?: ChatNoteMessage): void {
        this.emit([
            this.thread.upsert({
                id: newId('note'),
                kind: 'note',
                createdAt: Date.now(),
                turnId: null,
                level,
                text,
                ...(message === undefined ? {} : { message })
            })
        ]);
        this.options.persist();
    }

    /*
     * The record of a request for a secret once a person answered it or did not, in the turn that asked when one runs.
     * It names what was asked for and never holds the value.
     */
    addSecret(secret: Pick<ChatSecretItem, 'label' | 'outcome' | 'fields'>): void {
        this.emit([
            this.thread.upsert({
                id: newId('secret'),
                kind: 'secret',
                createdAt: Date.now(),
                turnId: this.thread.info.activeTurnId,
                label: secret.label,
                outcome: secret.outcome,
                ...(secret.fields === undefined ? {} : { fields: [...secret.fields] })
            })
        ]);
        this.options.persist();
    }

    /*
     * Ends the CLI because the agent that opened this chat was stopped: whatever ran or waited is
     * closed with the reason in the thread, the queue goes, and the thread stays for a person to read
     * or to carry on in, which starts the CLI again like any send.
     */
    end(reason: string): void {
        this.clearStartWarning();
        this.clearWorkflowWarnings();
        this.sendAfterStop = false;
        this.sendAfterReplacement = false;
        this.lapseResume();
        const backend = this.backend;
        this.backend = null;
        this.starting = null;
        this.backgroundReport = null;
        void backend?.dispose();
        const now = Date.now();
        const turnId = this.thread.info.activeTurnId;
        const events: ChatEvent[] = [];

        for (const item of this.thread.list()) {
            const settled =
                item.kind === 'turn' && item.state === 'running'
                    ? { ...item, state: 'aborted' as const, endedAt: now }
                    : item.kind === 'subagent' && item.origin !== HOST_TASK_ORIGIN && item.status === 'running'
                      ? { ...item, status: 'failed' as const, finishedAt: now }
                      : settleStoredItem(item, null, []);

            if (settled !== item) {
                events.push(this.thread.upsert(settled));
            }
        }

        if (turnId !== null) {
            events.push(this.thread.upsert({ id: newId(`${ENDED_NOTE_PREFIX}note`), kind: 'note', createdAt: now, turnId, level: 'warning', text: reason }));
        }

        events.push(
            this.thread.patchInfo({
                running: false,
                effectiveRuntimeMode: undefined,
                permissionMode: undefined,
                status: 'idle',
                activeTurnId: null,
                ...(this.queue.length > 0 ? { queue: [], queueHeld: undefined } : {}),
                ...(this.thread.info.background?.length ? { background: [] } : {})
            })
        );

        this.emit(events);
        this.options.persist();
    }

    /*
     * Ends the CLI and keeps the conversation: the next message starts a fresh process that resumes it,
     * and with it the skills, plugins and servers the CLI reads at its start. Refused while a turn runs or
     * the process still holds work, a request or a background command, since those would end with it.
     */
    restart(): Promise<void> {
        if (this.thread.info.activeTurnId !== null || this.processInUse()) {
            throw new ChatError('chat-busy', `Chat ${this.id} is still working; stop it before restarting its agent session`);
        }

        return this.dropProcess();
    }

    /*
     * Ends the CLI and keeps the conversation, like `restart` without its refusal: the caller has
     * checked `relocatable` and holds the queue. Settles once the process exited or was sent the SIGKILL.
     */
    dropProcess(): Promise<void> {
        this.clearStartWarning();
        this.clearWorkflowWarnings();
        const backend = this.backend;
        this.backend = null;
        this.starting = null;
        this.launchedSelection = null;
        // What the init frame of the process that goes announced; a skill added since would be filtered out by it.
        this.emit([this.thread.patchInfo({ running: false, effectiveRuntimeMode: undefined, permissionMode: undefined, skills: undefined })]);
        this.options.persist();

        return backend?.dispose() ?? Promise.resolve();
    }

    /* Ends the process and stops listening to it, as the host goes down; the thread stays as it is. */
    freeze(): void {
        this.uiReplies.clear();
        this.clearStartWarning();
        this.clearQuietWatch();
        this.clearWorkflowWarnings();
        this.frozen = true;
        this.backend?.stop();
    }

    /* Ends the CLI and everything it started; settles once it exited or was sent the SIGKILL and no checkpoint asks git any more. */
    dispose(): Promise<void> {
        this.uiReplies.clear();
        this.clearStartWarning();
        this.clearQuietWatch();
        this.clearWorkflowWarnings();

        if (this.titleTimer !== null) {
            clearTimeout(this.titleTimer);
            this.titleTimer = null;
        }

        const ended = this.backend?.dispose() ?? Promise.resolve();
        this.backend = null;
        this.starting = null;

        return Promise.all([ended, ...this.checkpointWork]).then(() => undefined);
    }

    /* What a turn changed against its checkpoint: the stored answer, or one taken now while it runs. */
    async turnDiff(turnId: string): Promise<ChatCheckpointDiff | null> {
        const turn = this.thread.get(turnId);

        if (turn?.kind !== 'turn') {
            throw new ChatError('request-not-found', `No turn ${turnId} in chat ${this.id}`);
        }

        if (turn.checkpointDiff) {
            return turn.checkpointDiff;
        }

        if (turn.checkpoint === undefined || !this.options.checkpoints) {
            return null;
        }

        return await this.options.checkpoints.diff(this.thread.info.cwd, turn.checkpoint);
    }

    /* A page of a thread the CLI keeps, through the process that runs now; null when none runs that can answer. */
    listThreadItems(params: { threadId: string; cursor?: string; limit: number; sortDirection: 'asc' | 'desc' }): Promise<unknown> | null {
        const backend = this.backend;

        return backend?.running === true && backend.listThreadItems ? backend.listThreadItems(params) : null;
    }

    /*
     * A completed transcript survives the process; unfinished work cannot send a result after a restart.
     * Runs after `settleStored`, and tells the agent in one note what the restart took, which it returns.
     */
    async settleOrphanedSubagents(): Promise<LostWork | null> {
        const rows = this.runningBackgroundRows();

        if (runsClaudeCode(this.options.provider)) {
            for (const row of rows) {
                this.orphans.add(row.toolUseId);
            }

            await this.settleFromTranscripts(rows);
        }

        const lost = this.runningBackgroundRows();
        const items = this.thread.list();
        const restart = this.lostOnRestart ?? { turnId: null, resumed: false, commands: [], work: [] };
        this.lostOnRestart = null;
        const work = [...restart.work, ...lost.filter((row) => !toldLost(items, row.id))];
        let told: LostWork | null = null;

        if (restart.commands.length > 0 || work.length > 0) {
            told = { ...restart, work, noteId: lostWorkNoteId(restart.commands, work) };
            const text = lostWorkNote(told, items);
            this.deliverNote({ noteId: told.noteId, note: text, preamble: text });
        }

        // Settled only once the note is written, so a restart in between finds the rows running again.
        this.settleRows(lost.map((row) => ({ ...row, status: 'failed', finishedAt: Date.now() })));
        const events = this.settleWithNote.map((item) => this.thread.upsert(item));
        this.settleWithNote = [];

        if (this.thread.info.background?.length) {
            events.push(this.thread.patchInfo({ background: [] }));
        }

        // The process that held the queue went with the host.
        if (this.thread.info.queueHeld !== undefined) {
            events.push(this.thread.patchInfo({ queueHeld: undefined }));
        }

        if (events.length > 0) {
            this.emit(events);
        }

        return told;
    }

    /*
     * Whether the turn that tells the agent what a restart took (the note `noteId`) is still owed: false
     * once the note is gone with a clear, once any turn opened after it, or once a person stopped the chat.
     * A host that ended the CLI itself (`ChatCore.stop`) decides on its own whether the wake still holds.
     */
    owesRestartWake(noteId: string): boolean {
        const items = this.thread.list();
        const note = items.find((item) => item.id === noteId);

        if (note === undefined || this.stoppedSinceLoad) {
            return false;
        }

        return !items.some((item) => item.kind === 'turn' && item.createdAt >= note.createdAt);
    }

    /*
     * Stops one subagent of the CLI's own. The process that announced it ends it with `stop_task` and the
     * parent goes on; a process that did not start it has nothing to address, so while a turn runs that
     * is refused, and otherwise the row is only marked.
     */
    stopSubagent(toolUseId: string): 'stopping' | 'marked' {
        const row = this.thread.find('subagent', (item) => item.toolUseId === toolUseId);
        const agentId = row?.native?.agentId;
        const owned = this.subagentOwners.get(toolUseId) === this.generation;

        if (agentId !== undefined && owned && this.backend?.stopTask) {
            this.stopping.set(agentId, toolUseId);
            this.backend.stopTask(agentId);

            return 'stopping';
        }

        if (agentId !== undefined && !owned && this.thread.info.activeTurnId !== null) {
            throw new ChatError('subagent-stale', 'This sub-agent belongs to a process that has ended');
        }

        this.markSubagentStopped(toolUseId);

        return 'marked';
    }

    /*
     * Whether the CLI that runs now still has the agent of a row. A row from before a restart, or one its end
     * never reached, says it runs while no process does; a row the CLI named no agent for yet gets the benefit of the doubt.
     */
    runsSubagent(toolUseId: string): boolean {
        const agentId = this.thread.find('subagent', (item) => item.toolUseId === toolUseId)?.native?.agentId;

        return agentId === undefined || (this.running && this.runningAgents.get(agentId) === this.generation);
    }

    private trackSubagentOwner(generation: number, event: BackendEvent): void {
        if (event.type === 'task.started' && event.taskId) {
            this.subagentOwners.set(event.ref, generation);
            this.runningAgents.set(event.taskId, generation);
        } else if (event.type === 'task.done') {
            this.noteStopped(event);

            if (event.ref !== null) {
                this.subagentOwners.delete(event.ref);
            }

            if (event.taskId) {
                this.runningAgents.delete(event.taskId);
            }
        } else if (event.type === 'exit') {
            this.stopping.clear();
        }
    }

    /* The CLI would not stop it: with no turn running the row is only marked, and while one runs a note says it still goes on. */
    private refuseStop(agentId: string, message: string): void {
        const toolUseId = this.stopping.get(agentId);

        if (toolUseId === undefined) {
            return;
        }

        this.stopping.delete(agentId);
        const row = this.thread.find('subagent', (item) => item.toolUseId === toolUseId);

        if (row?.status !== 'running') {
            return;
        }

        if (this.thread.info.activeTurnId === null) {
            this.markSubagentStopped(toolUseId);

            return;
        }

        this.emit([
            this.thread.upsert({
                id: `stop-refused-${toolUseId}-${Date.now()}`,
                kind: 'note',
                createdAt: Date.now(),
                turnId: null,
                level: 'warning',
                text: `"${row.description || row.subagentType || 'Sub-agent'}" could not be stopped: ${message}`
            })
        ]);

        this.options.persist();
    }

    /* The line under a subagent that `stop_task` ended, once the CLI reported it settled. */
    private noteStopped(event: Extract<BackendEvent, { type: 'task.done' }>): void {
        const stopped = [...this.stopping].find(([agentId, toolUseId]) => agentId === event.taskId || toolUseId === event.ref);

        if (stopped === undefined) {
            return;
        }

        this.stopping.delete(stopped[0]);

        // It finished on its own just before the stop arrived; the row already says so.
        if (event.ok) {
            return;
        }

        const row = this.thread.find('subagent', (item) => item.toolUseId === stopped[1]);

        if (!row) {
            return;
        }

        const now = Date.now();

        this.emit([
            ...(row.status === 'running' ? [this.thread.upsert({ ...row, status: 'failed' as const, finishedAt: now })] : []),
            this.thread.upsert({
                id: `stopped-${row.toolUseId}`,
                kind: 'note',
                createdAt: now,
                turnId: null,
                level: 'info',
                text: `"${row.description || row.subagentType || 'Sub-agent'}" was stopped.`
            })
        ]);

        this.options.persist();
    }

    /*
     * Marks a subagent of the CLI's own as stopped: `failed` with a note that says what it means, since
     * no CLI stops one subagent on its own. Refused while a turn runs, which may still be waiting on it.
     */
    markSubagentStopped(toolUseId: string): void {
        if (this.thread.info.activeTurnId !== null) {
            throw new ChatError('chat-busy', 'A turn is running; stop the turn instead');
        }

        const row = this.thread.find('subagent', (item) => item.toolUseId === toolUseId);

        if (row?.status !== 'running') {
            return;
        }

        this.markStopped([row]);
    }

    /* Marks every running subagent of the CLI's own as stopped, for a person stopping the turn together with them. */
    markSubagentsStopped(): void {
        this.markStopped(
            this.thread
                .list()
                .filter((item): item is ChatSubagentItem => item.kind === 'subagent' && item.status === 'running' && item.origin !== HOST_TASK_ORIGIN)
        );
    }

    private markStopped(rows: readonly ChatSubagentItem[]): void {
        if (rows.length === 0) {
            return;
        }

        const now = Date.now();

        for (const row of rows) {
            this.orphans.delete(row.toolUseId);
        }

        const names = rows.map((row) => `"${row.description || row.subagentType || 'Sub-agent'}"`).join(', ');

        this.emit([
            ...rows.map((row) => this.thread.upsert({ ...row, status: 'failed', finishedAt: now })),
            this.thread.upsert({
                id: newId('note'),
                kind: 'note',
                createdAt: now,
                turnId: null,
                level: 'info',
                text: `${names} ${rows.length === 1 ? 'was' : 'were'} marked as stopped. ${this.options.provider.name} cannot stop one sub-agent on its own, so ${rows.length === 1 ? 'it' : 'they'} may keep working until the chat's process ends.`
            })
        ]);

        this.options.persist();
    }

    /* Asks the transcript again for a row a load left running, when somebody looks at it. */
    async recheckOrphan(toolUseId: string): Promise<void> {
        const row = this.thread.find('subagent', (item) => item.toolUseId === toolUseId);

        if (this.orphans.has(toolUseId) && (row?.status === 'running' || row?.status === 'failed')) {
            await this.settleFromTranscripts([row]);
        }
    }

    /* Writes down where a subagent's conversation was found, so the next question about it reads no folder. */
    noteSubagentNative(toolUseId: string, native: { agentId?: string; threadId?: string }): void {
        const item = this.thread.find('subagent', (candidate) => candidate.toolUseId === toolUseId);

        if (!item || (item.native?.agentId === native.agentId && item.native?.threadId === native.threadId)) {
            return;
        }

        this.emit([this.thread.upsert({ ...item, native: { ...item.native, ...native } })]);
        this.options.persistSoon();
    }

    /*
     * What this chat's CLI would run as a skill. A running backend that answers the question itself
     * (Codex) is the authority; otherwise the host's own scan is, narrowed to what the CLI's init
     * frame said it has, so a skill turned off in its settings drops out after the first message.
     */
    async skills(scan: () => Promise<ChatSkill[]>): Promise<ChatSkill[]> {
        const backend = this.backend;

        if (backend?.running === true && backend.listSkills) {
            try {
                const own = await backend.listSkills();

                if (own.length > 0) {
                    return own;
                }
            } catch {
                // The CLI could not answer; the scan below is what is left.
            }
        }

        const scanned = await scan();
        const announced = this.thread.info.skills;

        if (!announced?.length) {
            return scanned;
        }

        const known = new Set(announced);

        return scanned.filter((skill) => known.has(skill.name));
    }

    private openTurn(text: string | null, note: string | null, extras: ChatSendExtras, requestedTurnId?: string): string {
        this.turnOpened();
        const turnId = requestedTurnId ?? newId('turn');
        const now = Date.now();
        const events = [
            this.thread.upsert({
                id: turnId,
                kind: 'turn',
                createdAt: now,
                turnId,
                state: 'running',
                origin: 'user',
                selection: this.thread.info.selection,
                endedAt: null,
                costUsd: 0
            })
        ];

        if (note !== null) {
            events.push(this.thread.upsert(saidNote(turnId, now, note)));
        }

        if (text !== null) {
            const mentions = extras.mentions?.length ? extras.mentions : undefined;
            const skills = extras.skills?.length ? extras.skills : undefined;
            const chats = extras.chats?.length ? extras.chats : undefined;
            const attachments = extras.attachments?.length ? extras.attachments : undefined;

            events.push(
                this.thread.upsert({
                    id: newId('user'),
                    kind: 'user',
                    createdAt: now,
                    turnId,
                    text,
                    mentions,
                    skills,
                    chats,
                    attachments,
                    ...(extras.uiChoice ? { uiChoice: extras.uiChoice } : {}),
                    ...(extras.quoteSource ? { quoteSource: extras.quoteSource } : {}),
                    ...(extras.references?.length ? { references: extras.references } : {})
                })
            );
        }

        events.push(this.thread.patchInfo({ status: this.thread.statusFor(turnId), activeTurnId: turnId }));
        this.emit(events);

        if (extras.uiChoice) {
            this.recordUiAnswer({ ...extras.uiChoice, turnId, queued: false });
        }

        // On disk before the CLI answers, so a host that goes down mid-turn still shows the question.
        this.options.persist();

        return turnId;
    }

    /*
     * A turn the CLI opened itself is closed the moment the person types: they are steering now, and
     * a `result` still coming for that turn must not settle the one they just started.
     */
    private settleAgentTurn(): void {
        const turnId = this.thread.info.activeTurnId;
        const turn = turnId ? this.thread.get(turnId) : undefined;

        if (turn?.kind !== 'turn' || turn.origin !== 'agent') {
            return;
        }

        if (this.spokenTurnId === turn.id) {
            this.staleResults += 1;
        }

        this.emit([this.thread.upsert({ ...turn, state: 'done', endedAt: Date.now() }), this.thread.patchInfo({ status: 'idle', activeTurnId: null })]);
        this.settleCheckpoint(turn.id);
    }

    /* Records the folder's tree on the turn; a folder without git leaves the turn as it is. */
    private checkpoint(turnId: string): Promise<void> {
        const checkpoints = this.options.checkpoints;

        if (!checkpoints) {
            return Promise.resolve();
        }

        const cwd = this.thread.info.cwd;

        return this.trackCheckpoint(
            Promise.all([checkpoints.take(cwd), checkpoints.head?.(cwd) ?? null]).then(([tree, head]) => {
                const turn = this.thread.get(turnId);

                if (tree === null || turn?.kind !== 'turn' || turn.state !== 'running' || this.info.activeTurnId !== turnId) {
                    return;
                }

                this.emit([this.thread.upsert({ ...turn, checkpoint: tree, ...(head === null ? {} : { checkpointHead: head }) })]);
            })
        );
    }

    /* The diff of a turn that just ended, so a reload shows it without asking git again, and the tree a fork after it starts from. */
    private settleCheckpoint(turnId: string): void {
        const turn = this.thread.get(turnId);

        if (turn?.kind !== 'turn' || turn.checkpoint === undefined || turn.checkpointDiff || !this.options.checkpoints) {
            return;
        }

        const { checkpoints } = this.options;
        const cwd = this.thread.info.cwd;

        void this.trackCheckpoint(
            Promise.all([checkpoints.settle(cwd, turn.checkpoint), checkpoints.head?.(cwd) ?? null]).then(([answer, head]) => {
                const settled = this.thread.get(turnId);

                if (answer === null || settled?.kind !== 'turn') {
                    return;
                }

                this.emit([
                    this.thread.upsert({
                        ...settled,
                        checkpointDiff: answer.diff,
                        checkpointAfter: answer.after,
                        ...(head === null ? {} : { checkpointHeadAfter: head })
                    })
                ]);

                this.options.persist();
            })
        );
    }

    /* Keeps the work in `checkpointWork` until it settled; a failure leaves the turn without a checkpoint. */
    private trackCheckpoint(work: Promise<void>): Promise<void> {
        const tracked = work.catch(() => undefined).finally(() => this.checkpointWork.delete(tracked));
        this.checkpointWork.add(tracked);

        return tracked;
    }

    /*
     * What the agent has to hear before this prompt: what the chat kept for it and what the host says.
     * Each is said once, and only in front of a real prompt. The thread gets only what the host shows.
     */
    private contextNote(text: string, brief?: string): { preamble: string | null; note: string | null } {
        // A slash command must stay the first thing the CLI reads; the rest waits for a real prompt. Its brief was folded into the text.
        if (text.startsWith('/')) {
            return { preamble: null, note: null };
        }

        const host = this.options.promptNotes?.next(brief) ?? { shown: [], heard: brief === undefined ? [] : [brief] };
        // Keep consumed notes in the submission until the CLI acknowledges them.
        const preambles = this.preambles;
        this.pendingPreambles = [];
        this.submission = null;
        const held = this.heldPreambles.filter((entry) => entry.holds()).map((entry) => entry.preamble);
        this.heldPreambles = [];
        const hints = this.pendingHints;
        this.pendingHints = [];
        const read = [...preambles, ...held, ...host.shown];

        const joined = (parts: string[]): string | null => (parts.length === 0 ? null : parts.join('\n\n'));

        return { preamble: joined([...read, ...this.heardFrom(text), ...host.heard, ...hints]), note: joined(read) };
    }

    private heardFrom(text: string): readonly string[] {
        return this.options.promptHeard?.(text) ?? [];
    }

    // A host's skill is read from the text; a CLI handed it as one of its own would run a command it does not have.
    private cliSkills(skills: readonly string[] | undefined): string[] {
        const own = this.options.hostSkills?.() ?? [];

        return (skills ?? []).filter((name) => !own.includes(name));
    }

    private submit(turnId: string, input: TurnInput): void {
        this.pendingPreambles = this.preambles;
        // A prompt with a preamble carries every preamble that waited, the earlier conversation among them.
        this.submission = { turnId, input: { ...input, promptId: randomUUID() }, carriesHistory: this.pendingHistory && input.preamble !== null };
        this.sentTurn = { turnId, input };
        const submission = this.submission;
        this.options.persist();

        this.run((backend) => {
            backend.sendTurn(submission.input);

            if (!backend.acknowledgesTurns) {
                this.acceptPrompt(submission.input.promptId!);
            }
        });
    }

    private acceptPrompt(promptId: string): void {
        const submission = this.submission;

        if (submission?.input.promptId !== promptId) {
            return;
        }

        this.submission = null;

        if (submission.carriesHistory) {
            this.pendingHistory = false;
        }

        const turn = this.thread.get(submission.turnId);

        if (turn?.kind === 'turn' && (turn.deliveryPending || turn.resumePending)) {
            this.emit([this.thread.upsert({ ...turn, deliveryPending: undefined, resumePending: undefined })]);
        }

        this.options.persist();
    }

    /* Runs one turn, on a new process that resumes the transcript when the session went on without the one there is. */
    private run(work: (backend: ChatBackend) => void): void {
        const turnId = this.info.activeTurnId;

        if (turnId === null) {
            return;
        }

        const look = this.sessionWentOn();

        if (look === null) {
            this.runOn(work);

            return;
        }

        // Watched from here, so a stop during the look ends the turn the way a stop during a start does.
        const pending = this.watchStart(turnId);

        void look.then((wentOn) => {
            if (this.pendingStart !== pending || this.info.activeTurnId !== turnId || this.frozen) {
                return;
            }

            if (wentOn && !this.processInUse()) {
                this.replaceProcess = true;
            }

            this.runOn(work);
        });
    }

    /*
     * Whether the transcript gained a reply the running process did not stream, as when a person took the session up
     * with `claude --resume` in a terminal; that process would answer without it. Null where there is nothing to look
     * at, and for a process with work of its own running, which is never replaced for this.
     */
    private sessionWentOn(): Promise<boolean> | null {
        const find = this.options.findTranscript;
        const sessionId = this.info.agentSessionId;
        const streamed = this.streamedReply;
        const backend = this.backend;

        if (find === undefined || sessionId === null || streamed === null || backend === null || !backend.running || this.processInUse()) {
            return null;
        }

        // A `/clear` in the CLI moves it to a session of its own, in another file.
        const mark = this.transcriptMark !== null && basename(this.transcriptMark.path) === `${sessionId}.jsonl` ? this.transcriptMark : null;

        const look = async (): Promise<boolean> => {
            const path = mark?.path ?? (await find(sessionId));
            const read = path === null ? null : await lastReplySince(path, mark);

            if (this.backend !== backend) {
                return false;
            }

            this.transcriptMark = read?.mark ?? null;

            return read !== null && read.uuid !== null && read.uuid !== streamed;
        };

        return look().catch(() => false);
    }

    /* Runs one turn against the backend; a backend that will not start ends the turn with the reason. */
    private runOn(work: (backend: ChatBackend) => void): void {
        const turnId = this.info.activeTurnId;

        if (turnId === null) {
            return;
        }

        const pending = this.watchStart(turnId);
        let backend: Promise<ChatBackend>;

        try {
            backend = this.ensureBackend();
        } catch (error) {
            // What the host prepares for a launch (its folders, its instructions) can throw too; the turn already opened, so it fails.
            backend = Promise.reject(asError(error));
        }

        const generation = this.generation;

        void Promise.all([backend, this.turnReady, this.options.save?.()])
            .then(([started]) => {
                if (this.pendingStart !== pending || this.backend !== started || this.info.activeTurnId !== turnId || this.frozen) {
                    return;
                }

                this.clearStartWarning();
                work(started);
            })
            .catch((error: unknown) => {
                if (this.pendingStart === pending || (this.backend !== null && this.generation === generation && this.info.activeTurnId === turnId)) {
                    this.clearStartWarning();

                    if (error instanceof ChatError && error.code === 'chat-busy') {
                        this.pendingPreambles = this.preambles;
                        this.submission = null;
                        this.pauseQueue(true);
                        this.emit(this.projector.project(generation, { type: 'turn.done', state: 'error', costUsd: 0, error: error.message }));
                        this.settleCheckpoint(turnId);
                        this.options.persist();

                        return;
                    }

                    if (this.exitedStart === pending) {
                        return;
                    }

                    // A start can outlast the CLI's time on a cold disk or a slow MCP server and still go through a second time.
                    if (error instanceof AgentTimeoutError && this.startedAgain !== turnId && !this.frozen) {
                        this.startedAgain = turnId;
                        this.startAgain(turnId, work);

                        return;
                    }

                    this.receive(generation, { type: 'failed', message: errorText(error), processAlive: this.running });
                }
            });
    }

    private startAgain(turnId: string, work: (backend: ChatBackend) => void): void {
        this.emit([
            this.thread.upsert({
                id: newId('note'),
                kind: 'note',
                createdAt: this.clock.now(),
                turnId,
                level: 'warning',
                text: `${this.options.provider.name} did not finish starting in time, so it starts once more.`
            })
        ]);

        this.options.persist();
        this.run(work);
    }

    private watchStart(turnId: string): { turnId: string; warning: unknown } {
        this.clearStartWarning();
        const clock = this.clock;

        const pending = {
            turnId,
            warning: clock.setTimeout(() => {
                if (this.pendingStart?.turnId === turnId && this.info.activeTurnId === turnId && !this.frozen) {
                    this.emit([
                        this.thread.upsert({
                            id: newId('note'),
                            kind: 'note',
                            createdAt: clock.now(),
                            turnId,
                            level: 'warning',
                            text: 'The agent is still starting. You can stop this turn and try again.'
                        })
                    ]);

                    this.options.persist();
                }
            }, 30_000)
        };

        this.pendingStart = pending;

        return pending;
    }

    /*
     * One note in a turn whose CLI went quiet where it may stay so: above Codex's own recovery (about 75 s) and under the
     * machine's silent-process warning, which leaves the turn alone after it. The turn stays open; the note wakes nobody.
     */
    private watchQuiet(): void {
        const turnId = this.info.activeTurnId;

        if (turnId === null || this.quietTurnId === turnId) {
            return;
        }

        const clock = this.clock;

        this.quietWatch = clock.setTimeout(() => {
            this.quietWatch = null;

            if (this.info.activeTurnId !== turnId || this.frozen) {
                return;
            }

            this.quietTurnId = turnId;

            this.emit([
                this.thread.upsert({
                    id: newId('note'),
                    kind: 'note',
                    createdAt: clock.now(),
                    turnId,
                    level: 'warning',
                    text: 'No word from the agent for 3 minutes. The turn stays open until it answers or you stop it.'
                })
            ]);

            this.options.persist();
        }, QUIET_TURN_MS);
    }

    private clearQuietWatch(): void {
        if (this.quietWatch !== null) {
            this.clock.clearTimeout(this.quietWatch);
            this.quietWatch = null;
        }
    }

    /* Whether the open turn already said its CLI went quiet, so a watch on the process need not say it again. */
    get quietNoted(): boolean {
        return this.quietTurnId !== null && this.quietTurnId === this.info.activeTurnId;
    }

    private clearStartWarning(): void {
        if (this.pendingStart === null) {
            return;
        }

        this.clock.clearTimeout(this.pendingStart.warning);
        this.pendingStart = null;
    }

    private requiresReplacement(): boolean {
        return this.backend !== null && (this.changedByPick() || this.changedByHost());
    }

    /* A change the next answer has to run on: what a person picked, or a process that has to go. */
    private changedByPick(): boolean {
        return this.replaceProcess || this.pickedChanges().length > 0;
    }

    /* What a person picked since the launch, in the words a note names it by. */
    private pickedChanges(): string[] {
        const { selection, runtimeMode, account, cwd } = this.info;
        const changes: string[] = [];

        if (JSON.stringify(selection) !== JSON.stringify(this.launchedSelection)) {
            changes.push(selection.model === this.launchedSelection?.model ? 'the model options' : 'the model');
        }

        if (runtimeMode !== this.launchedRuntimeMode) {
            changes.push('the mode');
        }

        if (account !== this.launchedAccount) {
            changes.push('the account');
        }

        if (cwd !== this.launchedCwd) {
            changes.push('the working folder');
        }

        return changes;
    }

    /* A change in what the host hands the process, which nobody picked and the next answer can do without. */
    private changedByHost(): boolean {
        return !sameFolders(this.options.folders?.() ?? [], this.launchedFolders) || this.loadsProjectConfig() !== this.launchedProjectConfig;
    }

    private loadsProjectConfig(): boolean {
        return this.options.projectConfig?.() !== false;
    }

    private hasNativeWork(): boolean {
        return runningInBackground(this.thread.list()).length > 0 || (this.info.background?.length ?? 0) > 0;
    }

    private processInUse(): boolean {
        return (this.info.background?.length ?? 0) > 0 || this.processWorks();
    }

    /* What a change that needs a new process waits for. A wakeup the CLI scheduled holds none: the new process drops it. */
    private processWorks(): boolean {
        return (
            runningInBackground(this.thread.list()).length > 0 ||
            (this.info.background ?? []).some((task) => scheduledWakeupAt(task) === null) ||
            this.thread.pending().length > 0 ||
            this.backgroundReport !== null ||
            this.goalWorks()
        );
    }

    private replacementWaits(): boolean {
        return this.requiresReplacement() && !this.changesDuringGoal() && (this.info.activeTurnId !== null || this.processWorks());
    }

    /*
     * Whether messages wait for the new process. A change of the host alone holds none: they go to the process
     * there is, which is replaced once it is free.
     */
    private holdsMessages(): boolean {
        return this.changedByPick() && this.replacementWaits();
    }

    /* The work a held message waits for, a command a person can stop first, and that command's task. */
    private heldBy(): { until: string; task?: string } {
        const command = (this.info.background ?? []).find((task) => scheduledWakeupAt(task) === null);

        if (command !== undefined) {
            return { until: `"${shortLabel(command)}" ends`, ...(this.backend?.stopTask ? { task: command.id } : {}) };
        }

        const work = runningInBackground(this.thread.list()).at(0);

        if (work !== undefined) {
            return { until: work.kind === 'subagent' ? 'the background agent is done' : 'the workflow is done' };
        }

        if (this.thread.pending().length > 0) {
            return { until: 'the open request is answered' };
        }

        if (this.backgroundReport !== null) {
            return { until: 'the agent has reported on its background work' };
        }

        return { until: this.goalWorks() ? 'the goal ends' : 'the current work ends' };
    }

    /* Says in the info that the queue waits for work of the process, so a client shows a chat that waits and not one at rest. */
    private syncQueueHeld(): void {
        // Asked after every event of the CLI, most of which find no queue.
        if (this.queue.length === 0 && this.info.queueHeld === undefined) {
            return;
        }

        const paused = this.info.queuePaused === true && !this.sendAfterReplacement;
        const held = this.queue.length > 0 && this.info.activeTurnId === null && !paused && this.holdsMessages();
        const task = held ? this.heldBy().task : undefined;
        const next = held ? (task === undefined ? {} : { task }) : undefined;

        if (JSON.stringify(next) !== JSON.stringify(this.info.queueHeld)) {
            this.emit([this.thread.patchInfo({ queueHeld: next })]);
        }
    }

    /* A goal goes on in turns the CLI opens itself on the settings it holds, so a change it takes in place cannot wait for the goal. */
    private changesDuringGoal(): boolean {
        return this.goalWorks() && this.reconfigurable();
    }

    /* Whether what changed since the launch is only what a running process may take in place. */
    private reconfigurable(): boolean {
        return (
            this.backend?.reconfigure !== undefined &&
            !this.replaceProcess &&
            this.info.account === this.launchedAccount &&
            this.info.cwd === this.launchedCwd &&
            sameFolders(this.options.folders?.() ?? [], this.launchedFolders) &&
            this.loadsProjectConfig() === this.launchedProjectConfig
        );
    }

    /*
     * Hands a changed selection or mode to the running process, at the same moment a new one would start; one that
     * cannot take it is replaced as before.
     */
    private async reconfigureBackend(backend: ChatBackend): Promise<ChatBackend> {
        const change = { selection: this.info.selection, runtimeMode: this.info.runtimeMode };
        const took = await backend.reconfigure!(change).catch(() => false);

        if (this.reconfiguring?.backend === backend) {
            this.reconfiguring = null;
        }

        // Stopped, cleared, ended or disposed meanwhile: what asked for this start is gone, so nothing starts for it.
        if (this.backend !== backend || this.frozen) {
            throw new Error('The chat let go of the process this change was for');
        }

        if (!took) {
            this.replaceProcess = true;

            return this.ensureBackend();
        }

        this.launchedSelection = change.selection;
        this.launchedRuntimeMode = change.runtimeMode;

        // A pick made while this one was taken goes on top of it, so the turn runs on the newest.
        return this.requiresReplacement() ? this.ensureBackend() : (this.starting ?? backend);
    }

    private ensureBackend(): Promise<ChatBackend> {
        if (this.reconfiguring !== null && this.reconfiguring.backend === this.backend) {
            return this.reconfiguring.done;
        }

        // Work still running in an outdated process keeps it, so a change of the host never holds back a turn.
        if (this.backend?.outdated?.({ selection: this.info.selection, runtimeMode: this.info.runtimeMode }) === true && !this.processWorks()) {
            this.replaceProcess = true;
        }

        if (this.backend && this.requiresReplacement()) {
            if (this.processWorks() && !this.changesDuringGoal()) {
                // Only what the host hands over changed: the turn runs on the process there is, and the change waits for a free one.
                if (!this.changedByPick()) {
                    return this.starting ?? Promise.resolve(this.backend);
                }

                return Promise.reject(new ChatError('chat-busy', 'The current work and open requests must finish before the changes to this chat can apply'));
            }

            if (this.reconfigurable()) {
                const backend = this.backend;
                const done = this.reconfigureBackend(backend);
                this.reconfiguring = { backend, done };

                return done;
            }

            // Let the old one go quietly; its events are dropped and its exit must not end the chat.
            this.backend.stop();
            this.backend = null;
            this.starting = null;

            // All that can be left is a wakeup the CLI scheduled, and it ends with its process.
            if (this.info.background?.length) {
                this.emit([this.thread.patchInfo({ background: [] })]);
            }
        }

        if (this.backend && this.starting) {
            return this.starting;
        }

        if (this.startRefusal !== null) {
            return this.startInFallback(this.startRefusal);
        }

        const projectConfig = this.loadsProjectConfig();

        if (!projectConfig && !this.options.provider.ignoresProjectConfig) {
            return Promise.reject(
                new ChatError('project-config-unsupported', `${this.options.provider.name} cannot run without the configuration of its folder`)
            );
        }

        let env: Record<string, string>;

        try {
            env = this.options.env(this.thread.info.account);
            this.launchedAccount = this.thread.info.account;
        } catch (error) {
            return Promise.reject(asError(error));
        }

        this.generation = nextGeneration();
        const generation = this.generation;
        const info = this.thread.info;
        this.launchedSelection = info.selection;
        this.launchedRuntimeMode = info.runtimeMode;
        this.launchedCwd = info.cwd;
        const folders = this.options.folders?.() ?? [];
        this.launchedFolders = folders;
        this.launchedProjectConfig = projectConfig;
        this.launchedResume = info.agentSessionId;
        this.conversationLost = false;
        this.streamedReply = null;
        this.transcriptMark = null;

        const plain: BackendLaunch = {
            command: this.options.provider.command,
            cwd: info.cwd,
            env,
            selection: info.selection,
            modelName: this.options.provider.catalog.nameOf(info.selection.model),
            runtimeMode: info.runtimeMode,
            resume: info.agentSessionId,
            generation,
            now: () => this.options.limitResume?.now() ?? this.clock.now(),
            clock: this.clock,
            saveGeneratedImage: this.options.saveGeneratedImage,
            instructions: this.options.instructions?.() ?? null,
            resumeNote: this.options.resumeNote?.() ?? null,
            resumeInstructions: this.options.resumeInstructions?.() ?? null,
            ...(info.goal === undefined ? {} : { goal: info.goal }),
            ...(info.usage.cacheTtlMs === undefined ? {} : { cacheTtlMs: info.usage.cacheTtlMs }),
            ...(folders.length > 0 ? { folders } : {}),
            ...(projectConfig ? {} : { projectConfig }),
            ...(this.options.promptSuggestions?.() ? { promptSuggestions: true } : {}),
            ...(this.options.subagent?.() ? { subagent: true } : {}),
            ...(this.options.owesWake ? { owesWake: this.options.owesWake } : {}),
            ...(this.options.spawn ? { spawn: this.options.spawn } : {})
        };

        const made: { backend: ChatBackend | null } = { backend: null };

        try {
            const launch = this.options.provider.launch?.(plain) ?? plain;

            made.backend = this.options.provider.createBackend(launch, {
                onEvent: (event) => {
                    const kept = made.backend === this.backend ? this.forgetLostConversation(event) : null;

                    if (kept !== null) {
                        this.receive(generation, kept);
                    }
                }
            });
        } catch (error) {
            return Promise.reject(asError(error));
        }

        const backend = made.backend;
        this.backend = backend;
        this.replaceProcess = false;
        // A new process starts in `cwd` again, wherever the last one had moved to.
        this.emit([this.thread.patchInfo({ running: true, effectiveRuntimeMode: undefined, permissionMode: undefined, workdir: undefined })]);
        let started: Promise<void>;

        try {
            started = backend.start();
        } catch (error) {
            // A spawn that throws on the spot (no such executable) is a start that failed like any other.
            started = Promise.reject(asError(error));
        }

        this.starting = started
            .then(() => backend)
            .catch((error: unknown) => {
                // A CLI that will not start leaves nothing to talk to; the next send tries again.
                if (this.backend === backend) {
                    this.backend = null;
                    this.starting = null;
                }

                throw error;
            });

        return this.starting;
    }

    private awaitsResume(turnId: string, attempt: number): boolean {
        const turn = this.thread.get(turnId);

        return (
            !this.frozen &&
            turn?.kind === 'turn' &&
            turn.state === 'running' &&
            this.thread.info.activeTurnId === turnId &&
            ((turn.attempt ?? 1) < attempt || (turn.attempt === attempt && turn.resumePending === true))
        );
    }

    /*
     * Claude Code answers a `--resume` whose transcript is gone the same way every time, and the API refuses a
     * Codex thread's encrypted history on every turn, so the chat forgets that session and the next one hears the
     * thread as text. Claude Code refuses before it reads the send, so that send goes on in the new session once;
     * a Codex send fails with a note saying why, since a new thread may have to wait for work the old one runs.
     * Null when the event is spent on the send going on.
     */
    private forgetLostConversation(event: BackendEvent): BackendEvent | null {
        const cause = this.frozen ? null : namesLostConversation(event);

        if (cause === null) {
            return event;
        }

        // Claude Code says its transcript is gone only for a session it was asked to resume; a Codex thread fails wherever it started.
        const lost =
            cause === 'transcript-gone' ? this.launchedResume !== null && runsClaudeCode(this.options.provider) : this.thread.info.agentSessionId !== null;

        if (!lost) {
            return event;
        }

        const turnId = this.thread.info.activeTurnId;
        const submission = this.submission;
        const handoff = lostConversationHandoff(this.thread.list(), turnId);

        // The new session resumes nothing, so it cannot be lost the same way and the send goes on at most once.
        if (cause === 'transcript-gone' && turnId !== null && submission?.turnId === turnId) {
            const said = event.type === 'exit' ? event.stderr : event.type === 'turn.done' ? event.error : undefined;
            this.sendInNewSession(turnId, submission.input, handoff, sentToNewSessionNote(said ?? ''));

            return null;
        }

        // A new Codex thread means a new process, which would end the background work the old one runs; the send waits for it.
        const sent = this.sentTurn;

        if (cause === 'history-rejected' && turnId !== null && sent?.turnId === turnId) {
            this.lostSend = { turnId, input: sent.input, handoff };
            this.conversationLost = true;
            this.emit([this.thread.patchInfo({ agentSessionId: null })]);
            this.options.persist();
            this.sendLostWhenFree();

            return null;
        }

        this.launchedResume = null;
        this.conversationLost = true;
        // Claude Code exits after its refusal, which may reach the chat after the next send did; Codex keeps the thread loaded.
        this.replaceProcess = true;
        // The new session's first prompt is a first turn again, for what the host says as well.
        this.options.promptNotes?.reset();

        if (handoff !== null) {
            this.pendingPreambles = [...this.pendingPreambles, handoff];
            this.pendingHistory = true;
        }

        if (event.type === 'turn.done') {
            this.emit([this.thread.patchInfo({ agentSessionId: null })]);
            this.options.persist();

            return { ...event, error: lostConversationNote(cause, event.error ?? '') };
        }

        if (event.type !== 'exit') {
            return event;
        }

        // An exit without a result frame says only "exited with code 1" itself, so the reason goes in a note of its own first.
        this.emit([
            this.thread.patchInfo({ agentSessionId: null }),
            this.thread.upsert({
                id: newId('note'),
                kind: 'note',
                createdAt: this.clock.now(),
                turnId,
                level: 'error',
                text: lostConversationNote(cause, event.stderr ?? '')
            })
        ]);
        this.options.persist();

        return { type: 'exit', exitCode: event.exitCode };
    }

    /* Sends a held Codex send once the old session runs nothing in the background; until then a note says why it waits. */
    private sendLostWhenFree(): void {
        const lost = this.lostSend;

        if (lost === null) {
            return;
        }

        if (this.processWorks()) {
            const id = `lost-wait-${lost.turnId}`;

            if (this.thread.get(id) === undefined) {
                this.emit([
                    this.thread.upsert({ id, kind: 'note', createdAt: this.clock.now(), turnId: lost.turnId, level: 'info', text: LOST_CONVERSATION_WAIT })
                ]);
                this.options.persist();
            }

            return;
        }

        this.lostSend = null;
        this.sendInNewSession(lost.turnId, lost.input, lost.handoff, rejectedHistoryNote());
    }

    /* The turn stays open and its send goes to a new session behind the handoff, so the thread shows the message once. */
    private sendInNewSession(turnId: string, input: TurnInput, handoff: string | null, note: string): void {
        // The refusing process read nothing and exits on its own; its exit must not end the turn that goes on.
        this.backend?.stop();
        this.backend = null;
        this.starting = null;
        this.backgroundReport = null;
        this.submission = null;
        this.options.promptNotes?.reset();
        const now = this.clock.now();

        this.emit([
            this.thread.patchInfo({ agentSessionId: null }),
            this.thread.upsert({ id: newId('note'), kind: 'note', createdAt: now, turnId, level: 'warning', text: note }),
            ...(handoff === null ? [] : [this.thread.upsert(saidNote(turnId, now, handoff))])
        ]);

        const preamble = [handoff, input.preamble].filter((part): part is string => part !== null).join('\n\n');
        this.pendingHistory ||= handoff !== null;
        this.submit(turnId, { ...input, preamble: preamble === '' ? null : preamble });
    }

    private receive(generation: number, event: BackendEvent): void {
        if (this.frozen) {
            return;
        }

        this.clearQuietWatch();

        if (event.type === 'quiet.watch') {
            this.watchQuiet();

            return;
        }

        if (event.type === 'turn.accepted') {
            this.acceptPrompt(event.promptId);

            return;
        }

        if (event.type === 'limits') {
            this.options.onLimits?.(this.launchedAccount === undefined ? event.update : { ...event.update, account: this.launchedAccount });

            return;
        }

        if (event.type === 'title') {
            this.applyNativeTitle(event.title);

            return;
        }

        if (event.type === 'stop.refused') {
            this.refuseStop(event.taskId, event.message);

            return;
        }

        // A prediction that arrives once the next turn is open is about a conversation that moved on.
        if (event.type === 'prompt.suggestion') {
            if (this.thread.info.activeTurnId === null) {
                this.predict(event.text);
            }

            return;
        }

        /*
         * A CLI that counts its tokens but names no window, in a chat that has none yet: the catalog may have learned the
         * model's window since the chat began, as an ACP agent's catalog does from the first session that reports its models.
         */
        if (event.type === 'usage' && event.contextWindow === undefined && event.contextTokens !== undefined && this.thread.info.usage.contextWindow === null) {
            const contextWindow = this.options.provider.catalog.contextWindowFor(this.launchedSelection ?? this.thread.info.selection);

            if (contextWindow !== null) {
                this.emit(this.projector.project(generation, { ...event, contextWindow }));

                return;
            }
        }

        /*
         * A CLI reports the window it was started on. A pick made since waits for the restart the next
         * send does, so its report may not put the old size back under a meter that already reads the new one.
         */
        if (event.type === 'usage' && event.contextWindow !== undefined && !this.reportsCurrentWindow()) {
            if (event.contextTokens === undefined) {
                return;
            }

            this.emit(this.projector.project(generation, { type: 'usage', contextTokens: event.contextTokens }));

            return;
        }

        if (event.type === 'exit') {
            this.backend = null;
            this.starting = null;
            this.backgroundReport = null;
            this.exitedStart = this.pendingStart;
        }

        // A turn we settled ourselves still has its own `result` coming; it may not close the turn after it.
        if (event.type === 'turn.done' && event.promptId === undefined && this.staleResults > 0) {
            this.staleResults -= 1;

            return;
        }

        if (event.type === 'exit' || event.type === 'failed') {
            this.staleResults = 0;
        }

        if (event.type === 'turn.done') {
            if (event.native?.lastUuid !== undefined) {
                this.streamedReply = event.native.lastUuid;
            }

            if (event.promptId !== undefined && this.submission !== null && this.submission.input.promptId !== event.promptId) {
                return;
            }

            if (event.promptId !== undefined) {
                this.staleResults = 0;
            }

            if (event.replaceProcess === true) {
                this.replaceProcess = true;
            }

            const promptId = event.promptId ?? this.submission?.input.promptId;

            if (promptId !== undefined) {
                this.acceptPrompt(promptId);
            }
        }

        const openTurnId = this.thread.info.activeTurnId;

        if ((event.type === 'turn.done' && event.state !== 'done') || ((event.type === 'failed' || event.type === 'exit') && openTurnId !== null)) {
            this.pauseQueue(true);
        }

        // Settled as failed by the exit below; the transcript may still show that they finished first.
        const orphaned = event.type === 'exit' && runsClaudeCode(this.options.provider) ? this.runningBackgroundRows() : [];

        if (event.type === 'turn.done' && event.state === 'aborted') {
            // A request of work beside the turn outlives the interrupt; turned down, that work goes on instead of waiting forever.
            for (const item of this.thread.pending()) {
                this.backend?.declineRequest?.(item.requestId, 'The user stopped the turn');
            }
        }

        const hadNativeWork = (event.type === 'task.done' || event.type === 'tool.done' || event.type === 'background.ended') && this.hasNativeWork();
        const projected = this.projector.project(generation, event);

        if (event.type === 'turn.done') {
            this.backgroundReport = this.backgroundReport === 'after-turn' ? 'owed' : null;
        } else if (event.type === 'failed' && event.processAlive !== true) {
            this.backgroundReport = null;
        } else if (event.type === 'tool.started' && event.parentRef === null && this.backgroundReport === 'after-turn') {
            this.backgroundReport = null;
        } else if (event.type === 'background.ended' && event.stoppedByAgent === true) {
            // The agent ended this work itself and already knows; the CLI opens no turn to report on it.
        } else if (event.type !== 'exit' && event.type !== 'failed' && hadNativeWork && !this.hasNativeWork() && this.reportsOnBackgroundWork) {
            // A wakeup that ends inside a turn is that turn's, which is the one it woke.
            const wakeup = event.type === 'background.ended' && scheduledWakeupAt({ id: event.taskId }) !== null;
            this.backgroundReport = openTurnId !== null && !wakeup ? 'after-turn' : 'owed';
        }

        this.emit(projected);
        this.trackSubagentOwner(generation, event);
        this.watchWorkflows(generation, event);

        // A turn the CLI said it started ends with its own `result` too, even before the agent spoke in it.
        if (isMainAgentOutput(event) || event.type === 'turn.started' || event.type === 'turn.wakeup') {
            this.spokenTurnId = this.thread.info.activeTurnId;
        }

        if (orphaned.length > 0) {
            void this.settleFromTranscripts(orphaned.flatMap((row) => this.thread.get(row.id) ?? []).filter((item) => item.kind === 'subagent'));
        }

        const activeTurnId = this.thread.info.activeTurnId;

        if (openTurnId === null && activeTurnId !== null) {
            // The CLI opened this turn itself; it takes a checkpoint like any other, so the card can
            // show what the agent changed while nobody was watching.
            this.turnOpened();
            void this.checkpoint(activeTurnId);
            this.options.persist();
        }

        if (event.type === 'turn.done' || event.type === 'exit' || event.type === 'failed') {
            this.options.persist();
        }

        if (event.type === 'permissions' || event.type === 'session') {
            this.options.persist();
        }

        if (openTurnId !== null && activeTurnId === null) {
            this.settleCheckpoint(openTurnId);
        }

        if (event.type === 'session' && typeof event.title === 'string') {
            this.applyNativeTitle(event.title);
        }

        if (event.type === 'session' && this.thread.info.agentSessionId !== null) {
            this.refreshTitle();

            if (this.titleTimer === null && this.thread.info.suggestedTitle === undefined) {
                this.titleTimer = setTimeout(() => {
                    this.titleTimer = null;
                    this.refreshTitle();
                }, TITLE_RECHECK_MS);
            }
        }

        // The turn is over and the CLI is still there, so whatever waited behind it can go out now.
        if (event.type === 'turn.done') {
            this.refreshTitle();

            if (event.state === 'done') {
                this.nameThread();
            }

            if (event.limit !== undefined) {
                this.oweResume(true);
            }

            this.drainQueue(event.state === 'aborted' && this.sendAfterStop);
            this.sendAfterStop = false;
        } else if (
            event.type === 'request.withdrawn' ||
            (!this.reportsOnBackgroundWork && (event.type === 'task.done' || event.type === 'tool.done' || event.type === 'background.ended'))
        ) {
            this.drainQueue();
        }

        this.syncQueueHeld();
    }

    private pauseQueue(paused: boolean): void {
        if ((this.info.queuePaused ?? false) !== paused) {
            this.emit([this.thread.patchInfo({ queuePaused: paused })]);
            this.options.persist();
        }

        this.syncQueueHeld();
    }

    private clearWorkflowWarnings(): void {
        const clock = this.clock;

        for (const timer of this.workflowWarnings.values()) {
            clock.clearTimeout(timer);
        }

        this.workflowWarnings.clear();
    }

    private watchWorkflows(generation: number, event: BackendEvent): void {
        if (event.type === 'tool.output' || event.type === 'tool.progress') {
            // These come by the thousand, and only the call they name can be a workflow they move.
            const item = this.projector.itemOf(generation, event.ref);

            if (item?.kind === 'tool' && item.name === 'Workflow') {
                this.watchWorkflow(item, true);
            }

            return;
        }

        if (!['tool.started', 'tool.done', 'workflow.progress', 'task.started', 'task.done', 'exit', 'failed'].includes(event.type)) {
            return;
        }

        const ref = 'ref' in event ? event.ref : null;

        for (const item of this.thread.list()) {
            if (item.kind === 'tool' && item.name === 'Workflow') {
                this.watchWorkflow(item, ref === item.toolUseId && ['workflow.progress', 'tool.started', 'tool.done', 'task.started'].includes(event.type));
            }
        }
    }

    private watchWorkflow(item: ChatToolItem, progress: boolean): void {
        const clock = this.clock;
        const existing = this.workflowWarnings.get(item.id);

        if (item.state !== 'running' || progress) {
            if (existing !== undefined) {
                clock.clearTimeout(existing);
                this.workflowWarnings.delete(item.id);
            }
        }

        if (item.state !== 'running' || (!progress && existing !== undefined) || (!progress && item.workflow?.stalledAt !== undefined)) {
            return;
        }

        if (progress) {
            this.emit([
                this.thread.upsert({
                    ...item,
                    workflow: { name: null, phases: [], agents: [], ...item.workflow, lastProgressAt: clock.now(), stalledAt: undefined }
                })
            ]);
        }

        this.workflowWarnings.set(
            item.id,
            clock.setTimeout(() => {
                this.workflowWarnings.delete(item.id);
                const current = this.thread.get(item.id);

                if (this.frozen || current?.kind !== 'tool' || current.state !== 'running') {
                    return;
                }

                this.emit([this.thread.upsert({ ...current, workflow: { name: null, phases: [], agents: [], ...current.workflow, stalledAt: clock.now() } })]);
                this.options.persist();
            }, 5 * 60_000)
        );
    }

    /* Whether the CLI that reports was started on a pick standing for the same window as the chat's own. */
    private reportsCurrentWindow(): boolean {
        const catalog = this.options.provider.catalog;

        return this.launchedSelection === null || catalog.contextWindowFor(this.launchedSelection) === catalog.contextWindowFor(this.thread.info.selection);
    }

    /* Rides on the info patch: a client that has the chat open hears it, and a reload finds it stored. */
    private refreshTitle(): void {
        const agentSessionId = this.thread.info.agentSessionId;

        if (!this.options.readTitle || agentSessionId === null || this.prefersGeneratedTitle()) {
            return;
        }

        const generation = this.generation;

        void this.options
            .readTitle(agentSessionId)
            .then((read) => {
                const title = read === null ? null : this.cliTitle(read);

                // A clear in between started another session, whose name this is not.
                if (title === null || title === this.thread.info.suggestedTitle || this.generation !== generation || this.prefersGeneratedTitle()) {
                    return;
                }

                this.emit([this.thread.patchInfo({ suggestedTitle: title })]);
                this.options.persistSoon();
            })
            .catch(() => undefined);
    }

    private prefersGeneratedTitle(): boolean {
        return this.options.nameThread !== undefined && !this.namingFailed && this.options.titlePolicy?.() === 'generated';
    }

    private cliTitle(title: string): string {
        return this.options.cliTitle?.(title) ?? title;
    }

    private applyNativeTitle(native: string): void {
        const title = this.cliTitle(native);

        if (this.prefersGeneratedTitle()) {
            const cleaned = cleanTitle(title);

            if (cleaned !== null) {
                this.pendingNativeTitle = cleaned;
            }

            return;
        }

        this.applyTitle(title);
    }

    private applyTitle(raw: string): void {
        // Every info a client reads carries the title, so one it would refuse would leave the chat stuck there.
        const title = cleanTitle(raw);

        if (title === null || title === this.thread.info.suggestedTitle) {
            return;
        }

        this.emit([this.thread.patchInfo({ suggestedTitle: title })]);
        this.options.persistSoon();
    }

    /*
     * Names a chat after its first turn that went well: the prompt alone is
     * often too little to name, and the start of the answer says what the conversation became. Once,
     * and not for a thread that already has a name, as a resumed one may.
     */
    private nameThread(): void {
        const name = this.options.nameThread;

        if (
            !name ||
            (this.options.titlePolicy?.() === 'generated' ? this.resumedForNaming : !this.options.namedByOneShot) ||
            this.naming ||
            this.thread.info.suggestedTitle !== undefined
        ) {
            return;
        }

        const items = this.thread.list();
        const done = items.filter((item) => item.kind === 'turn' && item.state === 'done');
        const prompt = items.find((item) => item.kind === 'user');

        if (done.length !== 1 || prompt?.kind !== 'user' || prompt.text.trim() === '') {
            return;
        }

        this.naming = true;
        const turnId = done[0]!.id;

        const answer = items
            .map((item) => (item.kind === 'assistant' && item.turnId === turnId ? readableAssistantText(item) : ''))
            .filter((text) => text !== '')
            .join('\n\n');

        const generation = this.generation;
        const settle = (title: string | null): void => {
            if (this.generation !== generation || this.thread.info.suggestedTitle !== undefined) {
                return;
            }

            if (title === null) {
                this.namingFailed = true;

                if (this.pendingNativeTitle !== null) {
                    this.applyTitle(this.pendingNativeTitle);
                }

                this.refreshTitle();

                return;
            }

            this.pendingNativeTitle = null;
            this.applyTitle(title);
            this.backend?.setTitle?.(title);
        };

        void name({ cwd: this.thread.info.cwd, prompt: prompt.text, answer })
            .then(settle)
            .catch(() => settle(null));
    }

    private runningBackgroundRows(): ChatSubagentItem[] {
        return runningInBackground(this.thread.list()).filter((item) => item.kind === 'subagent');
    }

    /* Done for every row whose transcript shows the end, unless something else settled the row while it was read. */
    private async settleFromTranscripts(rows: ChatSubagentItem[]): Promise<void> {
        const lookup = this.options.subagentSettlement;

        if (!lookup || rows.length === 0) {
            return;
        }

        const settled: ChatSubagentItem[] = [];

        for (const row of rows) {
            const settlement = await lookup(row.toolUseId);
            const current = this.thread.get(row.id);

            if (settlement === null || current?.kind !== 'subagent' || current.status !== row.status || current.finishedAt !== row.finishedAt) {
                continue;
            }

            this.orphans.delete(row.toolUseId);

            settled.push({
                ...current,
                status: 'done',
                finishedAt: settlement.finishedAt ?? current.finishedAt ?? Date.now(),
                result: settlement.report ?? current.result
            });
        }

        this.settleRows(settled);
    }

    private settleRows(rows: ChatSubagentItem[]): void {
        if (this.frozen || rows.length === 0) {
            return;
        }

        this.emit(rows.map((row) => this.thread.upsert(row)));
        this.options.persist();
    }

    private emit(events: ChatEvent[]): void {
        const delegating = this.delegatingChange(events);

        for (const event of delegating === null ? events : [...events, delegating]) {
            this.uiReplies.pass(event);
        }

        // Every way a turn opens (a send, a wake, a turn the CLI starts itself) ends up here.
        if (this.thread.info.activeTurnId !== null) {
            this.predict(null);
        }
    }

    private predict(suggestion: string | null): void {
        if (suggestion === this.predicted) {
            return;
        }

        this.predicted = suggestion;
        this.options.onSuggestion?.(suggestion);
    }

    /* Said on the info as well as by the rows, since a client with the thread closed sees only the info. */
    private delegatingChange(events: ChatEvent[]): ChatEvent | null {
        if (!events.some((event) => event.type === 'item' && isBackgroundWork(event.item))) {
            return null;
        }

        const delegating = runningInBackground(this.thread.list()).length > 0;

        if (delegating === (this.thread.info.delegating ?? false)) {
            return null;
        }

        return this.thread.patchInfo({ delegating: delegating || undefined });
    }
}

/* The turn a restart takes up again, or else why the turn the host went down in ends (null when none was running). */
export interface ResumeDecision {
    resumeTurnId: string | null;
    reason: string | null;
}

// Whatever was open when the host went down: nobody is going to answer it now.
function settleStoredItem(item: ChatItem, resumeTurnId: string | null, items: readonly ChatItem[]): ChatItem {
    if (item.kind === 'assistant' && item.streaming) {
        return { ...item, streaming: false };
    }

    if (item.kind === 'approval' && item.decision === 'pending') {
        return { ...item, decision: 'cancelled' };
    }

    if (item.kind === 'question' && item.state === 'pending') {
        return { ...item, state: 'cancelled' };
    }

    if (item.kind === 'tool' && item.state === 'running') {
        return { ...item, state: 'error' };
    }

    // Aborted rather than error: the turn did not fail, the machine went down under it. It ended with the last thing it
    // did, as far as the record knows; a resumed turn keeps its first start, so its own start would read as no time at all.
    if (item.kind === 'turn' && item.state === 'running' && item.id !== resumeTurnId) {
        const lastWork = items.reduce((last, other) => (other.turnId === item.id ? Math.max(last, other.createdAt) : last), item.createdAt);

        return { ...item, state: 'aborted', endedAt: item.endedAt ?? lastWork };
    }

    return item;
}
