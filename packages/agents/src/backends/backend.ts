import type {
    ChatAttachment,
    ChatAttachmentUpload,
    ChatBackgroundOutputResult,
    ChatFileChange,
    ChatGoal,
    ChatGoalAction,
    ChatQuestion,
    ChatSkill,
    ChatSubagentUsage,
    ChatTurnLimit,
    ChatWorkflow,
    ModelSelection,
    RuntimeMode
} from '@adecore/agent-contracts';
import type { SpawnChatProcess } from '../chat-process.ts';
import type { Clock } from '../clock.ts';
import type { LimitsUpdate } from './limits.ts';

/* A request the CLI left unanswered in its time, which says nothing about whether it would answer a second time. */
export class AgentTimeoutError extends Error {
    override readonly name = 'AgentTimeoutError';
}

/*
 * The seam between one chat and one CLI. A backend owns a process and the protocol it speaks; it
 * reports what happened as `BackendEvent`s and never touches the thread, its item ids or its turns.
 * Everything a provider does differently lives behind this interface.
 */

/* An MCP server a chat's agent loads beside the ones of its own configuration. */
export interface ChatMcpServer {
    name: string;
    url: string;
    // Streamable HTTP, or the older SSE transport; absent is `http`.
    transport?: 'http' | 'sse';
    // Sent with every request to the server, such as a bearer token.
    headers?: Readonly<Record<string, string>>;
    // The environment variable of the CLI's process that holds the server's bearer token, which the backend hands over in
    // the form its CLI reads: a header the CLI fills in, an argument naming the variable, or the value itself.
    tokenVariable?: string;
    // True runs every tool of the server without asking, in any runtime mode, for a server that checks each call itself.
    allowTools?: boolean;
    // True offers every tool to the model directly, never from a script or a later search, for a server whose calls may wait long.
    directTools?: boolean;
}

export interface BackendLaunch {
    command: string[];
    cwd: string;
    env: Record<string, string>;
    selection: ModelSelection;
    // The selected model as a person reads it, for the errors a backend puts in the thread.
    modelName: string;
    runtimeMode: RuntimeMode;
    // The CLI's own session or thread id to continue, if the chat has one.
    resume: string | null;
    // How often this chat started a CLI; a protocol that numbers its own requests from zero
    // needs it to keep the ids of one process apart from those of the one before.
    generation: number;
    // Shares the host clock with expiry checks when a test advances time by hand.
    now?(): number;
    // The clock a backend's own timers run on; absent runs them on the system clock.
    clock?: Clock;
    // What the agent is told once, at the start of a process: a system prompt, or a new thread's developer instructions.
    instructions: string | null;
    // The part of it a resumed thread has to hear again in front of its next prompt, for a CLI that ignores new
    // instructions on a resume; null when there is nothing to repeat.
    resumeNote: string | null;
    // Instructions a resumed thread takes in as a developer message, for a CLI that keeps the ones its thread started
    // with; absent or null when the thread holds them already.
    resumeInstructions?: string | null;
    // The goal the chat last knew of, which a CLI that takes it up again from its own transcript on a resume still works toward.
    goal?: ChatGoal;
    // How long the prompt cache the chat last wrote lives, in milliseconds, for a CLI that reads that cache again
    // without saying its lifetime.
    cacheTtlMs?: number;
    // Folders outside `cwd` the agent may reach without asking. Claude Code takes them as `--add-dir`; Codex's
    // sandbox reads the whole disk already and keeps writes to the workspace, so it needs nothing.
    folders?: readonly string[];
    // False keeps the CLI from loading configuration out of `cwd` (settings, hooks, MCP servers); absent loads it.
    projectConfig?: boolean;
    // MCP servers the session loads, each in the form its backend's CLI takes them: a session request, an SDK option
    // or arguments on the command line.
    mcpServers?: readonly ChatMcpServer[];
    // Whether the CLI predicts the next prompt after each turn, which costs a model request of its own.
    promptSuggestions?: boolean;
    // Whether another agent delegated this chat its work, for a CLI that marks such a session as a subagent's.
    subagent?: boolean;
    // Whether a task the chat gave still owes it a wake, asked at the end of a turn, so a CLI whose goal would send the agent on holds off.
    owesWake?(): boolean;
    spawn?: SpawnChatProcess;
    saveGeneratedImage?(ref: string, upload: ChatAttachmentUpload): Promise<ChatAttachment>;
}

export interface TurnInput {
    promptId?: string;
    text: string;
    // What the session wants in front of the text (a context change); the backend places it after its own prefix.
    preamble: string | null;
    attachments: ChatAttachment[];
    // The paths the person picked with `@`; they also sit in the text, for a CLI that expands them itself.
    mentions: string[];
    // The skills the person picked with `$`; they also sit in the text, for a CLI that expands them itself.
    skills: string[];
}

export type ApprovalDecision = 'allow' | 'allow-always' | 'deny';

export interface BackendInterrupt {
    // True when a person pressed Stop. A backend may then end a process that does not stop in time, which nothing else
    // may: a stuck process never gets a signal a person did not give.
    byPerson?: boolean;
}

/* What a person may change about a chat while its process runs. */
export interface BackendChange {
    selection: ModelSelection;
    runtimeMode: RuntimeMode;
}

/*
 * What a CLI told us, in one vocabulary. `ref` is the backend's own key for an item (a tool use id,
 * a message id plus block ordinal, a native item id); the projector turns it into a thread item id.
 */
export type BackendEvent =
    | { type: 'turn.accepted'; promptId: string }
    // The CLI opened a turn, for a CLI that says so before the turn's first item; a turn it opened itself runs from here.
    | { type: 'turn.started' }
    // The turn the CLI opened by itself is the wakeup the agent scheduled; for one that came early, only at its end.
    | { type: 'turn.wakeup' }
    // `title` is the name the CLI already has for the thread, as a resumed Codex thread carries it.
    | {
          type: 'session';
          agentSessionId: string | null;
          model: string | null;
          slashCommands?: string[];
          skills?: string[];
          title?: string | null;
          effectiveRuntimeMode?: RuntimeMode;
          permissionMode?: string;
      }
    | { type: 'title'; title: string }
    // What the CLI predicts the person sends next, after a turn ended; only from a launch with `promptSuggestions`.
    | { type: 'prompt.suggestion'; text: string }
    | { type: 'permissions'; permissionMode: string; effectiveRuntimeMode?: RuntimeMode }
    // The folder the CLI works in now, for a CLI that can move out of the one it started in.
    | { type: 'workdir'; path: string }
    | { type: 'text.delta'; ref: string; text: string; phase?: string }
    // `parentRef` is set for text a subagent wrote; it belongs to that agent's row, not to the thread.
    | { type: 'text.done'; ref: string; text: string; parentRef?: string | null; phase?: string }
    // The reply a turn of the main conversation ended on, for a CLI that only says so once the turn ends.
    | { type: 'text.final'; ref: string }
    // Bytes are consumed by the backend before anything reaches the thread or its log.
    | {
          type: 'image.generated';
          ref: string;
          upload: ChatAttachmentUpload;
          width?: number;
          height?: number;
          revisedPrompt?: string;
          transparentBackground?: boolean;
      }
    // What the model thought before it answered; consecutive blocks become one thinking item.
    | { type: 'thinking.delta'; ref: string; text: string }
    | { type: 'thinking.done'; ref: string; text: string }
    | { type: 'tool.started'; ref: string; name: string; input: unknown; parentRef: string | null; changes?: ChatFileChange[] }
    | { type: 'tool.progress'; ref: string; startedAt: number | null; description: string | null }
    | { type: 'tool.output'; ref: string; text: string }
    | { type: 'tool.done'; ref: string; output: string | null; state: 'done' | 'error'; changes?: ChatFileChange[]; stopped?: boolean }
    | {
          type: 'approval.requested';
          requestId: string;
          // The tool call the request is about, when the CLI names one.
          ref: string | null;
          toolName: string;
          input: unknown;
          description: string | null;
          canAllowAlways: boolean;
          // A child request may arrive after the main turn ended, without starting another one.
          background?: boolean;
          allowAlways?: { label: string; description: string };
      }
    // `async` marks a question the CLI goes on past, which is the only kind the person may dismiss.
    | { type: 'question.requested'; requestId: string; questions: ChatQuestion[]; async?: boolean; background?: boolean }
    // The CLI took an approval or a question back; the person no longer has to answer it.
    | { type: 'request.withdrawn'; requestId: string }
    // An agent the agent delegated to, keyed by the call that spawned it. `background` says whether
    // it runs beside the turn; a foreground one settles with the call's own result instead.
    | {
          type: 'task.started';
          ref: string;
          description: string | null;
          subagentType: string | null;
          prompt: string | null;
          background: boolean;
          // The CLI's own id for the agent, which stays the same when a message wakes it again under another call.
          taskId?: string | null;
          // The thread a CLI that keeps one per agent opened for it, which is where its whole conversation is read.
          threadId?: string | null;
          // How many agents deep it runs: 1 for one the chat's own agent opened, 2 for one a subagent opened.
          depth?: number;
          resumed?: boolean;
      }
    | { type: 'task.progress'; ref: string; taskId?: string | null; summary: string | null; lastTool: string | null; usage: ChatSubagentUsage | null }
    // The model a subagent's own answers came from, which its call may not have named.
    | { type: 'task.model'; ref: string; model: string }
    // A task the CLI runs beside the turn (a background subagent, a backgrounded command) settled.
    // Its summary is what the CLI says came of it, and what a turn the CLI opens on its own is about.
    | {
          type: 'task.done';
          ref: string | null;
          taskId?: string | null;
          summary: string | null;
          ok: boolean;
          usage?: ChatSubagentUsage | null;
          outputFile?: string | null;
      }
    // What the workflow a Workflow call launched runs now, whole; a null name leaves the one said before.
    | { type: 'workflow.progress'; ref: string; workflow: ChatWorkflow }
    // A command or a monitor the CLI keeps running beside its turns. `ref` is the call that started it, when a
    // call did; `monitor` is set when the CLI's own frame already says it is one. `outputInRow` is set where what the
    // command writes streams into that call's row, so its output reads from there and not from the CLI.
    | { type: 'background.started'; taskId: string; ref: string | null; monitor: boolean; description: string | null; outputInRow?: boolean }
    // `stoppedByAgent` is set for work the main agent ended itself, which the CLI reports on in no turn of its own.
    | { type: 'background.ended'; taskId: string; stoppedByAgent?: boolean }
    // `cacheTtlMs` and `cacheExpiresAt` come together, for a CLI that says how long its prompt cache lives. `cacheCleared`
    // drops both, for a conversation the CLI discarded.
    | { type: 'usage'; contextTokens?: number; contextWindow?: number; costUsd?: number; cacheTtlMs?: number; cacheExpiresAt?: number; cacheCleared?: boolean }
    // What the CLI said in passing about the plan it runs on; it belongs to the machine, not the chat.
    | { type: 'limits'; update: LimitsUpdate }
    // `postTokens` is the size the CLI named right after the fold, when it named one.
    | { type: 'compaction'; preTokens: number | null; postTokens?: number }
    // The goal the CLI works toward as it stands now, whole; null once there is none.
    | { type: 'goal'; goal: ChatGoal | null }
    | { type: 'model'; model: string }
    | { type: 'note'; level: 'info' | 'warning' | 'error'; text: string }
    // The CLI may go quiet now without ending the turn (a retry it runs itself, a prompt sent); the next event of any kind is word from it.
    | { type: 'quiet.watch' }
    // The CLI answered a `stopTask` with an error, so the task still runs.
    | { type: 'stop.refused'; taskId: string; message: string }
    // `native` is the CLI's own name for where the turn ended, which a fork of the chat is cut at.
    | {
          type: 'turn.done';
          promptId?: string;
          state: 'done' | 'aborted' | 'error';
          costUsd: number;
          error?: string;
          // The CLI's own code for why the turn failed, where the chat acts on one.
          code?: string;
          native?: { turnId?: string; lastUuid?: string };
          limit?: ChatTurnLimit;
          // The next prompt needs fresh process credentials, once native work and requests have settled.
          replaceProcess?: boolean;
      }
    // The CLI could not be reached or refused the request; the turn ends and the chat needs a new one.
    | { type: 'failed'; message: string; processAlive?: boolean }
    // `stderr` is the last of what the CLI wrote there, for an exit with an error code. `signal` is one the backend did not send.
    | { type: 'exit'; exitCode: number | null; stderr?: string; signal?: string };

export interface BackendHost {
    onEvent(event: BackendEvent): void;
}

export type BackgroundOutput = Omit<ChatBackgroundOutputResult, 'ended'>;

export interface ChatBackend {
    readonly acknowledgesTurns?: boolean;
    readonly running: boolean;
    // The CLI's process while it runs, so the process panel can put its tree under the node.
    readonly pid: number | null;
    // Starts the process if it has not started; resolves once the CLI can take a turn. Rejects with an `AgentTimeoutError` where the CLI stayed silent.
    start(): Promise<void>;
    sendTurn(input: TurnInput): void;
    // Resolves after native acceptance; false means the turn ended before the input could join it.
    steerTurn?(input: TurnInput): Promise<boolean>;
    compact(): void;
    interrupt(stop?: BackendInterrupt): void;
    // False when nothing waits under that id, so the caller can answer the client with an error.
    respondApproval(requestId: string, decision: ApprovalDecision, message?: string): boolean;
    respondQuestion(requestId: string, answers: Record<string, string>): boolean;
    // Pauses, resumes or clears the goal without a turn, for a protocol that has calls for it; what changed arrives as a `goal` event.
    goal?(action: ChatGoalAction): Promise<void>;
    // Ends one command or monitor the CLI runs beside its turns, for a protocol that can name one.
    stopTask?(taskId: string): void;
    // The end of what such a command wrote, for a CLI that keeps it; rejects with a `ChatError`.
    backgroundOutput?(taskId: string): Promise<BackgroundOutput>;
    /*
     * Moves the running process onto another selection or runtime mode, for a protocol that can change them in place.
     * Resolves true once the process took the whole change, false when it needs a new process for it; nothing else
     * about the launch (account, folders, project configuration) ever comes this way.
     */
    reconfigure?(change: BackendChange): Promise<boolean>;
    /*
     * Whether the process runs on something its host changed since it started and only a new process takes in, such as
     * an output limit in its environment. A chat asks before a turn and replaces the process while nothing runs in it.
     */
    outdated?(change: BackendChange): boolean;
    // Turns down a request the CLI still holds after a person stopped the turn, for a protocol that leaves one open past it.
    declineRequest?(requestId: string, message: string): boolean;
    // Drops an asynchronous question without telling the CLI, for a protocol that keeps one waiting.
    dismissRequest?(requestId: string): boolean;
    // Gives the CLI's own thread the name the chat got, for a protocol whose thread list and resume carry one.
    setTitle?(title: string): void;
    // What this CLI would run right now, for a protocol that answers the question itself.
    listSkills?(): Promise<ChatSkill[]>;
    // One page of a thread the CLI keeps, asked of this running process rather than of a new one.
    listThreadItems?(params: { threadId: string; cursor?: string; limit: number; sortDirection: 'asc' | 'desc' }): Promise<unknown>;
    // Closes the input and lets the CLI leave on its own; `dispose` ends it.
    stop(): void;
    // Ends the CLI and everything it started; settles once it exited or was sent the SIGKILL.
    dispose(): Promise<void>;
}
