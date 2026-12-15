/*
 * What `Timeline` and `Composer` render in five chat workloads, on the real components, stores, editor
 * and highlighter. Layout, frames and timers are stand-ins the script steps by hand, so every count is
 * the same on each run; the timings move with the machine.
 *
 * It prints a report to compare by hand, holds no threshold, takes flags and needs a DOM before React
 * loads, which is why it is a script and none of the `*.perf.test.ts` gates:
 *   bun run --cwd packages/agents-react measure:chat --runs=5 --warmup=1
 */
import type { ChatCheckpointDiff, ProviderCapabilities, ProviderInfo } from '@adecore/agent-contracts';
import type { EditorEngine } from '@adecore/editor';
import type { ReactNode } from 'react';
import type { Highlighter } from 'shiki';
import type { ChatThreadEvent, ChatThreadInfo, ChatThreadItem } from '../src/chat-sink.ts';
import { ManualResizeObserver, nameOf, renderTracker, type Fiber } from '../src/chat/render-harness.fixture.test.ts';
import type { ChatHost } from '../src/host/host.ts';
import type { ChatScope } from '../src/scope.ts';

const VIEWPORT = { width: 800, height: 600 };
const CHAT_ID = 'bench-chat';
const SCOPE_ID = 'bench-scope';
const CHAT_KEY = `${SCOPE_ID}/${CHAT_ID}`;
const SHIKI_THEME = 'github-light';
const SHIKI_LANGS = ['typescript', 'tsx', 'javascript', 'json', 'bash', 'css', 'html', 'text'] as const;

// Long enough for every timer a mount leaves behind, such as the virtualizer's 150 ms after a scroll.
const SETTLE_MS = 1000;

interface CliConfig {
    runs: number;
    warmup: number;
}

function parseArgs(argv: readonly string[]): CliConfig {
    const config: CliConfig = { runs: 5, warmup: 1 };

    for (const arg of argv) {
        const [name, value] = arg.split('=');
        const parsed = Number.parseInt(value ?? '', 10);

        if (name === '--runs' && parsed > 0) {
            config.runs = parsed;
        } else if (name === '--warmup' && parsed > 0) {
            // Never none: the first pass of a process loads what later ones find loaded, so it commits more often than they do.
            config.warmup = parsed;
        }
    }

    return config;
}

// Shiki's WASM loader needs Bun's own streams and `Response.bytes`, which the DOM globals replace.
const native = { Response: globalThis.Response, Blob: globalThis.Blob, DecompressionStream: globalThis.DecompressionStream };

// The compiler and the words of `bun run test`, then the DOM of `bun run test:dom`: source runs as `dist` ships it.
await import('../../../scripts/test-preload.ts');
await import('../../../scripts/dom-preload.ts');
Object.assign(globalThis, native);

const { act, createContext, createElement, memo, Profiler, useContext, useSyncExternalStore } = await import('react');
const { createRoot } = await import('react-dom/client');
const { createSmartEditorEngine } = await import('@adecore/editor');
const { diffDocument, parsePatch } = await import('@adecore/merge');
const { EditorView } = await import('@codemirror/view');
const { createHighlighter } = await import('shiki/bundle/web');
const { ChatHostProvider } = await import('../src/host/host.ts');
const { ChatScopeContext } = await import('../src/scope.ts');
const { applyEvent, useChats } = await import('../src/state/chats.ts');
const { useProvidersStore } = await import('../src/state/providers.ts');
const { EMPTY_DRAFT, writeDraft } = await import('../src/chat/drafts.ts');
const { createRowKeeper, deriveTimelineRows, keepUnchangedRows } = await import('../src/chat/logic/timeline.ts');
const { Composer } = await import('../src/chat/ui/Composer.tsx');
const { codeHighlighter } = await import('../src/chat/ui/highlighter.ts');
const { ReplyMarkdown } = await import('../src/chat/ui/Markdown.tsx');
const { createMarkdownBlockSplitter, splitMarkdownBlocks } = await import('../src/chat/ui/markdown-blocks.ts');
const { forgetParsedMarkdown } = await import('../src/chat/ui/markdown-cache.ts');
const { Timeline } = await import('../src/chat/ui/Timeline.tsx');
const { default: UnifiedDiff } = await import('../src/chat/ui/UnifiedDiff.tsx');
// Loaded here, so no run times the import of the lazy diff view.
await import('../src/chat/ui/diff/EditorPatchDiff.tsx');

interface Timer {
    due: number;
    every: number | null;
    run(): void;
}

/* Frames and timers that run only when the script steps them, so no run depends on how fast the machine is. */
class ManualClock {
    private nextId = 1;
    private nowMs = 1000;
    private frames = new Map<number, FrameRequestCallback>();
    private timers = new Map<number, Timer>();

    readonly requestAnimationFrame = (callback: FrameRequestCallback): number => {
        const id = this.nextId++;
        this.frames.set(id, callback);

        return id;
    };

    readonly cancelAnimationFrame = (id: number): void => {
        this.frames.delete(id);
    };

    readonly setTimeout = (run: (...args: unknown[]) => void, ms = 0, ...args: unknown[]): number => this.schedule(() => run(...args), ms, null);

    readonly setInterval = (run: (...args: unknown[]) => void, ms = 0, ...args: unknown[]): number => this.schedule(() => run(...args), ms, Math.max(1, ms));

    readonly clearTimer = (id: number): void => {
        this.timers.delete(id);
    };

    private schedule(run: () => void, ms: number, every: number | null): number {
        const id = this.nextId++;
        this.timers.set(id, { due: this.nowMs + Math.max(0, ms), every, run });

        return id;
    }

    /* Runs the timers that came due in `deltaMs`, in the order of their time, and then one frame. */
    step(deltaMs: number): void {
        const end = this.nowMs + deltaMs;

        for (;;) {
            const next = [...this.timers].filter(([, timer]) => timer.due <= end).sort(([, left], [, right]) => left.due - right.due)[0];

            if (next === undefined) {
                break;
            }

            const [id, timer] = next;
            this.nowMs = Math.max(this.nowMs, timer.due);

            if (timer.every === null) {
                this.timers.delete(id);
            } else {
                timer.due += timer.every;
            }

            timer.run();
        }

        this.nowMs = end;
        const frames = [...this.frames.values()];
        this.frames.clear();

        for (const frame of frames) {
            frame(this.nowMs);
        }
    }

    clear(): void {
        this.frames.clear();
        this.timers.clear();
    }
}

interface LayoutModel {
    rowHeightAt(index: number): number;
    composerHeight: number;
}

/* Sets a property for the length of a run and hands back what puts the old one in its place. */
function replaceProperty(target: object, name: string, descriptor: PropertyDescriptor): () => void {
    const previous = Object.getOwnPropertyDescriptor(target, name);
    Object.defineProperty(target, name, { ...descriptor, configurable: true });

    return () => {
        if (previous === undefined) {
            Reflect.deleteProperty(target, name);
        } else {
            Object.defineProperty(target, name, previous);
        }
    };
}

/* The sizes, scrolling, frames and timers a browser would give, which happy-dom has not or runs on the real clock. */
function installLayoutShims(layout: LayoutModel, clock: ManualClock): () => void {
    const scrollOffsets = new WeakMap<HTMLElement, number>();
    const pendingScrollEvents = new WeakSet<HTMLElement>();

    // happy-dom fires `selectionchange` synchronously, which lands in CodeMirror while it is still updating.
    const selection = {
        rangeCount: 0,
        anchorNode: null,
        anchorOffset: 0,
        focusNode: null,
        focusOffset: 0,
        isCollapsed: true,
        removeAllRanges() {},
        addRange() {},
        collapse() {},
        extend() {},
        setBaseAndExtent() {}
    };

    const declaredHeight = (element: HTMLElement | null): number => Number.parseFloat(element?.style.height ?? '') || 0;

    const heightOf = (element: HTMLElement): number => {
        const indexAttr = element.getAttribute('data-index');

        if (indexAttr !== null) {
            return layout.rowHeightAt(Number(indexAttr));
        }

        // The thread's frame holds the composer too, so it is asked first: it is as tall as the view, not as the composer.
        if (element.classList.contains('chat-scroll') || element.parentElement?.classList.contains('chat-column') === true) {
            return VIEWPORT.height;
        }

        return element.querySelector('.cm-editor') === null ? 24 : layout.composerHeight;
    };

    const sizes: Record<string, PropertyDescriptor> = {
        offsetHeight: {
            get(this: HTMLElement) {
                return heightOf(this);
            }
        },
        offsetWidth: { get: () => VIEWPORT.width },
        clientHeight: { get: () => VIEWPORT.height },
        clientWidth: { get: () => VIEWPORT.width },
        scrollHeight: {
            get(this: HTMLElement) {
                if (!this.classList.contains('chat-scroll')) {
                    return heightOf(this);
                }

                // As a browser has it: the height the virtualizer gave the rows, and the space the thread keeps under them.
                return declaredHeight(this.querySelector('.chat-thread > .shrink-0')) + declaredHeight(this.querySelector('.chat-thread ~ [aria-hidden]'));
            }
        },
        scrollTop: {
            get(this: HTMLElement) {
                return scrollOffsets.get(this) ?? 0;
            },
            set(this: HTMLElement, value: number) {
                const before = scrollOffsets.get(this) ?? 0;
                const max = Math.max(0, this.scrollHeight - this.clientHeight);
                const next = Math.max(0, Math.min(value, max));
                scrollOffsets.set(this, next);

                // A browser tells the virtualizer of a scroll the thread made itself, such as the pin to its end.
                if (next !== before && !pendingScrollEvents.has(this)) {
                    pendingScrollEvents.add(this);
                    queueMicrotask(() => {
                        pendingScrollEvents.delete(this);
                        this.dispatchEvent(new Event('scroll'));
                    });
                }
            }
        }
    };

    const globals: Record<string, unknown> = {
        ResizeObserver: ManualResizeObserver,
        requestAnimationFrame: clock.requestAnimationFrame,
        cancelAnimationFrame: clock.cancelAnimationFrame,
        setTimeout: clock.setTimeout,
        clearTimeout: clock.clearTimer,
        setInterval: clock.setInterval,
        clearInterval: clock.clearTimer,
        getSelection: () => selection
    };

    const restores = [
        ...Object.entries(sizes).map(([name, descriptor]) => replaceProperty(HTMLElement.prototype, name, descriptor)),
        ...Object.entries(globals).flatMap(([name, value]) => [replaceProperty(globalThis, name, { value }), replaceProperty(window, name, { value })]),
        replaceProperty(document, 'getSelection', { value: () => selection }),
        replaceProperty(document, 'hasFocus', { value: () => false }),
        replaceProperty(Element.prototype, 'getBoundingClientRect', {
            value(this: Element) {
                const height = this instanceof HTMLElement ? heightOf(this) : 20;

                return { x: 0, y: 0, top: 0, left: 0, right: VIEWPORT.width, bottom: height, width: VIEWPORT.width, height, toJSON: () => ({}) };
            }
        })
    ];

    return () => {
        clock.clear();
        ManualResizeObserver.all.clear();

        for (const restore of restores.reverse()) {
            restore();
        }
    };
}

function round(value: number, digits = 3): number {
    const factor = 10 ** digits;

    return Math.round(value * factor) / factor;
}

function percentile(values: readonly number[], ratio: number): number {
    if (values.length === 0) {
        return 0;
    }

    const sorted = [...values].sort((left, right) => left - right);
    const index = Math.min(sorted.length - 1, Math.max(0, Math.floor((sorted.length - 1) * ratio)));

    return sorted[index]!;
}

/* How long `run` takes, with what it returned. */
function timed<T>(run: () => T): { ms: number; value: T } {
    const started = performance.now();
    const value = run();

    return { ms: performance.now() - started, value };
}

const CAPABILITIES: ProviderCapabilities = {
    chat: true,
    terminal: true,
    hooks: true,
    streamsToolOutput: true,
    diffs: 'before-after',
    attachments: true,
    mentions: true,
    denyReason: true,
    allowAlways: true,
    asyncQuestions: false,
    compaction: 'none',
    reportsCost: true,
    reportsContextWindow: true,
    reportsThinking: true,
    slashCommands: true,
    steer: true
};

const BENCH_PROVIDER: ProviderInfo = {
    kind: 'claude',
    name: 'Claude Code',
    installed: true,
    version: '2.1.0',
    models: [{ slug: 'claude-sonnet-4-6', name: 'Claude Sonnet 4.6', legacy: false, isDefault: true, options: [] }],
    defaultModel: 'claude-sonnet-4-6',
    capabilities: CAPABILITIES,
    resumeCommand: 'claude --resume {id}'
} as ProviderInfo;

function createScope(): ChatScope {
    return {
        id: SCOPE_ID,
        keyOf: (chatId) => `${SCOPE_ID}/${chatId}`,
        owns: (key) => key.startsWith(`${SCOPE_ID}/`),
        transport: {
            status: 'open',
            request: async () => ({}),
            on: () => () => {},
            subscribeStatus: () => () => {}
        } as unknown as ChatScope['transport'],
        chats: {
            loadEarlier: async () => undefined,
            listSkills: async () => []
        } as unknown as ChatScope['chats']
    };
}

function createThreadInfo(activeTurnId: string | null, turns: number): ChatThreadInfo {
    return {
        chatId: CHAT_ID,
        provider: 'claude',
        cwd: '/workspace/project',
        agentSessionId: null,
        model: 'claude-sonnet-4-6',
        selection: { model: 'claude-sonnet-4-6', options: {} },
        runtimeMode: 'supervised',
        status: activeTurnId === null ? 'idle' : 'running',
        running: activeTurnId !== null,
        activeTurnId,
        slashCommands: [],
        usage: { turns, contextTokens: 64_200, contextWindow: 200_000, costUsd: 0.42 },
        background: []
    } as unknown as ChatThreadInfo;
}

function makeRichReply(turn: number): string {
    const mod = turn % 4;

    if (mod === 0) {
        return [
            `### Turn ${turn} Refactoring Summary`,
            '',
            `Updated \`src/modules/worker-${turn}.ts\` to isolate state transitions and keep row references stable during updates. The queue now batches non-structural updates before notifying subscribers.`,
            '',
            '- Preserved structural equality across unaffected turns in `deriveTimelineRows`.',
            '- Avoided unnecessary object allocation inside the hot loop.',
            '- Verified edge cases with synthetic regression coverage.',
            '',
            '```typescript',
            `export function reconcileTurn${turn}(items: readonly string[], active: string | null): number {`,
            '    let stable = 0;',
            '',
            '    for (let i = 0; i < items.length; i++) {',
            '        if (items[i] !== active) {',
            '            stable += 1;',
            '        }',
            '    }',
            '',
            '    return stable;',
            '}',
            '```',
            '',
            'All unit checks pass and the diff stays minimal.'
        ].join('\n');
    }

    if (mod === 1) {
        return [
            `Investigated the trace for step ${turn} across the rendering pipeline:`,
            '',
            '| Stage | Count | Notes |',
            '| --- | ---: | --- |',
            `| Parse | ${turn * 3} | Cached per settled block |`,
            `| Layout | ${turn * 2} | Virtualized viewport window |`,
            `| Commit | ${turn} | Memoized row boundaries |`,
            '',
            '1. Inspected store selectors for selector stability.',
            '2. Confirmed `keepUnchangedRows` reuses unchanged objects.',
            '3. Checked scroll anchoring when tail rows grow.'
        ].join('\n');
    }

    if (mod === 2) {
        return [
            `Completed verification for batch ${turn}. Here is the command output pattern we validated:`,
            '',
            '```bash',
            `bun test packages/core/src/batch-${turn}.test.ts`,
            '```',
            '',
            'No regressions were observed across the existing test suite, and memory usage remained flat after repeated mounts.'
        ].join('\n');
    }

    return [
        `Reviewed the proposal for iteration ${turn}.`,
        '',
        'The primary constraint is keeping render work proportional to the visible viewport rather than total thread history. By separating structural updates from live text deltas, older turns stay untouched while the active tail updates smoothly.'
    ].join('\n');
}

function makeCheckpointDiff(turn: number): ChatCheckpointDiff {
    const file = `src/services/handler-${turn}.ts`;

    const patch = [
        `--- a/${file}`,
        `+++ b/${file}`,
        '@@ -10,7 +10,9 @@ export function handleRequest(input: RequestContext): ResponseState {',
        '     const started = performance.now();',
        '-    const snapshot = readLegacyState(input.id);',
        '+    const snapshot = readIndexedState(input.id, input.revision);',
        '+    if (snapshot === null) {',
        '+        return emptyResponse(started);',
        '+    }',
        '     return buildResponse(snapshot, started);',
        ' }'
    ].join('\n');

    return {
        files: [{ path: file, kind: 'update', added: 4, deleted: 1, diff: patch }],
        truncated: false
    };
}

interface LongThreadFixture {
    turns: number;
    items: ChatThreadItem[];
}

/* The last 12 turns hold every kind of row, as those are the ones the thread draws at its end. */
function buildLongThread(turnCount = 150): LongThreadFixture {
    const items: ChatThreadItem[] = [];
    let clock = 1_700_000_000_000;

    for (let turn = 1; turn <= turnCount; turn++) {
        const turnId = `turn-${turn}`;
        const nearTail = turn > turnCount - 12;
        const hasTools = turn % 5 === 0 || nearTail;
        const hasThinking = turn % 10 === 0 || turn === turnCount - 2 || turn === turnCount;
        const hasDiff = turn % 15 === 0 || turn === turnCount - 1;
        const hasSubagent = turn % 30 === 0 || turn === turnCount - 3;

        const startedAt = clock;
        clock += 500;

        items.push({
            id: turnId,
            kind: 'turn',
            turnId,
            createdAt: startedAt,
            state: 'done',
            endedAt: startedAt + 4200,
            costUsd: 0.003,
            ...(hasDiff ? { checkpointDiff: makeCheckpointDiff(turn) } : {})
        });

        items.push({
            id: `user-${turn}`,
            kind: 'user',
            turnId,
            createdAt: clock,
            text: `Step ${turn}: inspect \`src/modules/worker-${turn}.ts\` and verify the incremental render path.`
        });
        clock += 200;

        if (hasThinking) {
            items.push({
                id: `think-${turn}`,
                kind: 'thinking',
                turnId,
                createdAt: clock,
                endedAt: clock + 900,
                text: `Checking dependencies for turn ${turn}.\n\n- Compare row structure stability.\n- Confirm markdown block memoization holds.`,
                streaming: false
            });
            clock += 900;
        }

        if (hasTools) {
            const calls = nearTail ? 2 : 1;

            for (let index = 0; index < calls; index++) {
                const toolId = `tool-${turn}-${index}`;

                items.push({
                    id: toolId,
                    kind: 'tool',
                    turnId,
                    createdAt: clock,
                    toolUseId: toolId,
                    name: index % 2 === 0 ? 'Read' : 'Bash',
                    input: index % 2 === 0 ? { file_path: `src/modules/worker-${turn}.ts` } : { command: `bun test src/modules/worker-${turn}.test.ts` },
                    output: index % 2 === 0 ? 'export const ready = true;\n' : '3 pass, 0 fail\n',
                    state: 'done',
                    parentToolUseId: null
                });
                clock += 250;
            }
        }

        if (hasSubagent) {
            const subId = `sub-${turn}`;

            items.push({
                id: subId,
                kind: 'subagent',
                turnId,
                createdAt: clock,
                toolUseId: subId,
                description: `Audit module ${turn}`,
                subagentType: 'Explore',
                prompt: `Inspect edge cases in module ${turn}`,
                background: false,
                status: 'done',
                startedAt: clock,
                finishedAt: clock + 400,
                summary: `Audited module ${turn}`,
                result: null,
                usage: null,
                lastTool: 'Grep',
                itemsTruncated: false
            });
            clock += 200;

            items.push({
                id: `sub-tool-${turn}`,
                kind: 'tool',
                turnId,
                createdAt: clock,
                toolUseId: `sub-tool-${turn}`,
                name: 'Grep',
                input: { pattern: `reconcileTurn${turn}`, path: 'src/' },
                output: `src/modules/worker-${turn}.ts:1:export function reconcileTurn${turn}`,
                state: 'done',
                parentToolUseId: subId
            });
            clock += 200;
        }

        items.push({
            id: `reply-${turn}`,
            kind: 'assistant',
            turnId,
            createdAt: clock,
            text: makeRichReply(turn),
            streaming: false
        });
        clock += 500;
    }

    return { turns: turnCount, items };
}

function buildStreamingDeltas(deltaCount = 100): { fullText: string; deltas: string[] } {
    const sections = [
        '## Streaming Pipeline Analysis\n\n',
        'We traced the live token path from the transport sink through store updates, block splitting, markdown parsing, and incremental syntax highlighting. Each layer isolates unchanged history so latency stays bounded even in long threads.\n\n',
        '### Key Observations\n\n',
        '- Store updates keep `structure` referentially identical once a reply holds text.\n',
        '- `ReplyMarkdown` splits prose at blank lines and keeps settled blocks cached.\n',
        '- Top-level fenced code blocks bypass markdown parsing and tokenize incrementally per line.\n',
        '- Word fade spans stay isolated to the growing tail block while streaming.\n\n',
        '### Incremental Reconciliation Example\n\n',
        '```typescript\n',
        'interface StreamCursor {\n',
        '    readonly offset: number;\n',
        '    readonly settledBlocks: number;\n',
        '    readonly openFence: boolean;\n',
        '}\n\n',
        'export function advanceCursor(source: string, previous: StreamCursor): StreamCursor {\n',
        '    let offset = previous.offset;\n',
        '    let settledBlocks = previous.settledBlocks;\n',
        '    let openFence = previous.openFence;\n\n',
        '    while (offset < source.length) {\n',
        '        const nextBreak = source.indexOf("\\n\\n", offset);\n',
        '        if (nextBreak === -1) {\n',
        '            break;\n',
        '        }\n',
        '        const segment = source.slice(offset, nextBreak);\n',
        '        if (segment.includes("```")) {\n',
        '            openFence = !openFence;\n',
        '        }\n',
        '        if (!openFence) {\n',
        '            settledBlocks += 1;\n',
        '        }\n',
        '        offset = nextBreak + 2;\n',
        '    }\n\n',
        '    return { offset, settledBlocks, openFence };\n',
        '}\n',
        '```\n\n',
        '### Benchmark Matrix\n\n',
        '| Workload | Target | Isolation Rule |\n',
        '| --- | --- | --- |\n',
        '| Initial Mount | 150 turns | Virtualized viewport window |\n',
        '| Token Stream | 100 deltas | Tail assistant row only |\n',
        '| Tool Stream | 60 updates | Active turn rows only |\n',
        '| Heavy Markdown | 15 KB + 8 fences | Block splitter + incremental lines |\n',
        '| Composer Typing | 50 keystrokes | Zero timeline row re-renders |\n\n',
        '### Verification Checklist\n\n',
        '1. Confirm `Timeline` does not re-render when `delta` events append text to an active reply.\n',
        '2. Verify `ReplyBlock` skips re-parsing settled paragraphs above the active block.\n',
        '3. Measure p50 and p95 per-delta commit duration across repeated runs.\n',
        '4. Inspect Shiki line tokenization inside open code fences as new lines arrive.\n\n',
        '```bash\n',
        'bun --conditions=source packages/agents-react/scripts/measure-chat-render.ts --runs=5\n',
        'bun run check\n',
        'bun run format:check\n',
        '```\n\n',
        '### Closing Summary\n\n',
        'All measured invariants hold cleanly under synthetic stress. Because the tail block grows monotonically, keeping block-level boundaries and line-level highlighter state avoids O(N^2) re-parsing as replies expand past several kilobytes. Follow-up optimizations can focus on reducing per-delta allocations in the reveal loop, minimizing object creation in markdown plugins, and keeping virtualizer measurements cheap when row heights expand across line wraps. Everything is ready for before-and-after profiling comparisons across upcoming optimization branches.\n\n',
        'Additional notes on steady-state behavior during multi-kilobyte streaming responses:\n',
        '- Paragraph breaks immediately seal the previous block so subsequent deltas touch only the final block.\n',
        '- Code fences stream line by line while preserving grammar state across newline boundaries.\n',
        '- Inline code, tables, lists, and headings remain formatted consistently as words appear.\n',
        '- Scroll anchoring pins to the bottom only when the reader has not scrolled away from the tail.\n'
    ];

    let fullText = sections.join('');

    while (fullText.length < 5950) {
        fullText +=
            '\nFurther diagnostic trace: confirmed stable row identities across consecutive frames with zero unexpected invalidations in ancestor components.\n';
    }

    const deltas: string[] = [];
    const baseSize = Math.floor(fullText.length / deltaCount);
    let cursor = 0;

    for (let i = 0; i < deltaCount; i++) {
        const end = i === deltaCount - 1 ? fullText.length : cursor + baseSize;
        deltas.push(fullText.slice(cursor, end));
        cursor = end;
    }

    return { fullText, deltas };
}

function buildHeavyMarkdown(): string {
    const blocks: Array<{ title: string; lang: string; code: string }> = [
        {
            title: '1. Store Reducer & Structural Snapshot',
            lang: 'typescript',
            code: [
                'export interface ThreadState {',
                '    readonly order: readonly string[];',
                '    readonly items: Readonly<Record<string, ThreadItem>>;',
                '    readonly structure: Readonly<Record<string, ThreadItem>>;',
                '}',
                '',
                'export function applyTextDelta(state: ThreadState, id: string, text: string): ThreadState {',
                '    const current = state.items[id];',
                '    if (!current || current.kind !== "assistant") {',
                '        return state;',
                '    }',
                '    const updated = { ...current, text: current.text + text };',
                '    const items = { ...state.items, [id]: updated };',
                '    return current.text === "" ? { ...state, items, structure: items } : { ...state, items };',
                '}'
            ].join('\n')
        },
        {
            title: '2. Memoized Timeline Row Boundary',
            lang: 'tsx',
            code: [
                'import { memo } from "react";',
                '',
                'interface RowShellProps {',
                '    readonly id: string;',
                '    readonly index: number;',
                '    readonly top: number;',
                '    readonly body: string;',
                '}',
                '',
                'export const RowShell = memo(function RowShell({ id, index, top, body }: RowShellProps) {',
                '    return (',
                '        <article data-item-id={id} data-index={index} style={{ transform: `translateY(${top}px)` }}>',
                '            <div className="prose text-sm">{body}</div>',
                '        </article>',
                '    );',
                '});'
            ].join('\n')
        },
        {
            title: '3. Virtualizer Window Calculation',
            lang: 'javascript',
            code: [
                'export function visibleRange(heights, scrollTop, viewportHeight, overscan) {',
                '    let offset = 0;',
                '    let start = 0;',
                '    while (start < heights.length && offset + heights[start] < scrollTop) {',
                '        offset += heights[start];',
                '        start += 1;',
                '    }',
                '    let end = start;',
                '    let covered = 0;',
                '    while (end < heights.length && covered < viewportHeight) {',
                '        covered += heights[end];',
                '        end += 1;',
                '    }',
                '    return { start: Math.max(0, start - overscan), end: Math.min(heights.length, end + overscan) };',
                '}'
            ].join('\n')
        },
        {
            title: '4. Package Export Configuration',
            lang: 'json',
            code: JSON.stringify(
                {
                    name: '@adecore/bench-fixture',
                    version: '1.0.0',
                    type: 'module',
                    exports: {
                        '.': { source: './src/index.ts', types: './dist/index.d.ts', default: './dist/index.js' },
                        './ui': { source: './src/ui/index.ts', types: './dist/ui/index.d.ts', default: './dist/ui/index.js' }
                    },
                    sideEffects: ['*.css']
                },
                null,
                4
            )
        },
        {
            title: '5. Profiling Runner Command',
            lang: 'bash',
            code: [
                '#!/usr/bin/env bash',
                'set -euo pipefail',
                '',
                'for run in 1 2 3; do',
                '    echo "Running benchmark iteration ${run}"',
                '    bun --conditions=source packages/agents-react/scripts/measure-chat-render.ts --runs=5 > "/tmp/bench-${run}.json"',
                'done'
            ].join('\n')
        },
        {
            title: '6. Chat Column Layout Rules',
            lang: 'css',
            code: [
                '.chat-column {',
                '    position: relative;',
                '    display: flex;',
                '    flex-direction: column;',
                '    min-height: 0;',
                '    contain: layout style;',
                '}',
                '',
                '.chat-code pre {',
                '    margin: 0;',
                '    overflow: auto;',
                '    font-family: var(--font-mono);',
                '}'
            ].join('\n')
        },
        {
            title: '7. Accessible Thread Structure Markup',
            lang: 'html',
            code: [
                '<section class="chat-column" aria-label="Conversation">',
                '    <div class="chat-scroll" tabindex="0">',
                '        <article data-item-id="reply-1">',
                '            <h3 class="sr-only">Assistant</h3>',
                '            <p>Rendered output with preserved semantics.</p>',
                '        </article>',
                '    </div>',
                '</section>'
            ].join('\n')
        },
        {
            title: '8. Incremental Line Tokenizer Wrapper',
            lang: 'typescript',
            code: [
                'export class LineAccumulator<TState> {',
                '    private stableSource = "";',
                '    private cachedLines: string[][] = [];',
                '    private state: TState | undefined;',
                '',
                '    constructor(private readonly tokenize: (chunk: string, state?: TState) => { lines: string[][]; state?: TState }) {}',
                '',
                '    push(source: string, complete: boolean): string[][] {',
                '        const boundary = complete ? source.length : source.lastIndexOf("\\n") + 1;',
                '        const prefix = source.slice(0, boundary);',
                '        if (!prefix.startsWith(this.stableSource)) {',
                '            this.stableSource = "";',
                '            this.cachedLines = [];',
                '            this.state = undefined;',
                '        }',
                '        const delta = prefix.slice(this.stableSource.length);',
                '        if (delta.length > 0) {',
                '            const next = this.tokenize(delta, this.state);',
                '            this.cachedLines = [...this.cachedLines, ...next.lines];',
                '            this.state = next.state;',
                '            this.stableSource = prefix;',
                '        }',
                '        return complete ? this.cachedLines : [...this.cachedLines, ...this.tokenize(source.slice(boundary), this.state).lines];',
                '    }',
                '}'
            ].join('\n')
        }
    ];

    const parts: string[] = [
        '# Architecture Deep Dive: High-Throughput Chat Rendering',
        '',
        'This document captures the end-to-end rendering design for long-running interactive agent conversations. Every section below mirrors realistic assistant output with structured prose, inline code spans, bullet lists, tables, and fenced source excerpts.',
        ''
    ];

    for (const [index, block] of blocks.entries()) {
        parts.push(
            `## ${block.title}`,
            '',
            `Section ${index + 1} describes how \`packages/agents-react/src/chat/ui\` keeps frame times predictable under sustained streaming load. Instead of invalidating the entire transcript when a single item mutates, each boundary checks object identity and restricts DOM mutations to the active tail.`,
            '',
            `- Keeps **reference stability** across unchanged rows in \`keepUnchangedRows\` (stage ${index + 1}).`,
            `- Avoids re-parsing settled markdown blocks when the active block grows with \`createMarkdownBlockSplitter\`.`,
            `- Reuses grammar states inside \`IncrementalLines\` so long code fences stay O(delta) per frame.`,
            '',
            '| Metric | Baseline Expectation | Guardrail |',
            '| --- | --- | --- |',
            `| Stage ${index + 1} parse | Single pass per block | Cached by variant + text |`,
            `| Stage ${index + 1} commit | Scoped to mutated leaf | Verified via React Profiler |`,
            '',
            `\`\`\`${block.lang}`,
            block.code,
            '```',
            '',
            `> Note ${index + 1}: When profiling changes, compare both cold-cache initial render cost and steady-state incremental update latency so cache hits do not mask structural regressions.`,
            ''
        );
    }

    let document = parts.join('\n');

    while (document.length < 15_200) {
        document +=
            '\nAdditional verification note: ensure all profiler runs reset markdown and token caches before timing initial mount while keeping grammar binaries preloaded.\n';
    }

    return document;
}

function buildUnifiedDiff400(): {
    change: { path: string; kind: 'update'; diff: string };
    contents: { old: string; new: string };
    diffLines: number;
} {
    const oldLines: string[] = [];
    const newLines: string[] = [];
    const patchLines: string[] = ['--- a/src/chat/render-pipeline.ts', '+++ b/src/chat/render-pipeline.ts'];

    // 10 hunks totaling 400 diff lines (2 file headers + 10 hunk headers + 388 body lines).
    const hunkCount = 10;
    let oldLineNo = 1;
    let newLineNo = 1;

    for (let hunk = 0; hunk < hunkCount; hunk++) {
        for (let gap = 0; gap < 8; gap++) {
            const line = `// Section ${hunk} shared context line ${gap}`;
            oldLines.push(line);
            newLines.push(line);
            oldLineNo += 1;
            newLineNo += 1;
        }

        const hunkOldStart = oldLineNo;
        const hunkNewStart = newLineNo;
        const body: string[] = [];
        let oldCount = 0;
        let newCount = 0;

        for (let step = 0; step < 3; step++) {
            const ctx = `export function stage${hunk}_${step}(rows: readonly number[], limit: number): number {`;
            oldLines.push(ctx);
            newLines.push(ctx);
            body.push(` ${ctx}`);
            oldCount += 1;
            newCount += 1;
            oldLineNo += 1;
            newLineNo += 1;

            for (let inner = 0; inner < 4; inner++) {
                const removed = `    const legacyValue${inner} = rows.filter((entry) => entry > ${inner}).reduce((sum, entry) => sum + entry, 0);`;
                const added = `    const indexedValue${inner} = sumAboveThreshold(rows, ${inner}, limit);`;
                oldLines.push(removed);
                newLines.push(added);
                body.push(`-${removed}`);
                body.push(`+${added}`);
                oldCount += 1;
                newCount += 1;
                oldLineNo += 1;
                newLineNo += 1;
            }

            const addedExtra = `    return Math.min(limit, indexedValue0 + indexedValue1 + indexedValue2 + indexedValue3);`;
            const removedExtra = `    return Math.min(limit, legacyValue0 + legacyValue1 + legacyValue2 + legacyValue3);`;
            oldLines.push(removedExtra);
            newLines.push(addedExtra);
            body.push(`-${removedExtra}`);
            body.push(`+${addedExtra}`);
            oldCount += 1;
            newCount += 1;
            oldLineNo += 1;
            newLineNo += 1;

            const close = '}';
            oldLines.push(close);
            newLines.push(close);
            body.push(` ${close}`);
            oldCount += 1;
            newCount += 1;
            oldLineNo += 1;
            newLineNo += 1;

            if (step < 2 || hunk < 8) {
                const blank = `// End of stage ${hunk}_${step}`;
                oldLines.push(blank);
                newLines.push(blank);
                body.push(` ${blank}`);
                oldCount += 1;
                newCount += 1;
                oldLineNo += 1;
                newLineNo += 1;
            }
        }

        patchLines.push(`@@ -${hunkOldStart},${oldCount} +${hunkNewStart},${newCount} @@`);
        patchLines.push(...body);
    }

    const diff = `${patchLines.join('\n')}\n`;

    return {
        change: { path: 'src/chat/render-pipeline.ts', kind: 'update', diff },
        contents: { old: `${oldLines.join('\n')}\n`, new: `${newLines.join('\n')}\n` },
        diffLines: patchLines.length
    };
}

function estimateRowHeight(rowKind: string): number {
    switch (rowKind) {
        case 'assistant':
            return 180;
        case 'user':
            return 68;
        case 'work-live':
            return 96;
        case 'changed-files':
            return 48;
        case 'subagent':
            return 44;
        default:
            return 32;
    }
}

function makeLayoutForRows(rowKinds: () => readonly string[], composerHeight: number): LayoutModel {
    return {
        rowHeightAt(index) {
            const kind = rowKinds()[index];

            return kind === undefined ? 48 : estimateRowHeight(kind);
        },
        composerHeight
    };
}

const COMPOSER_PX = 96;
const NO_ROWS: readonly string[] = [];
const EMPTY_SET = new Set<string>();
const SCOPE = createScope();

function rowsOf(items: ChatThreadItem[], activeTurnId: string | null, expandedGroups: Set<string> = EMPTY_SET) {
    return deriveTimelineRows(items, { expandedGroups, expandedTurns: EMPTY_SET, expandedSubagents: EMPTY_SET, activeTurnId });
}

async function createColdCodeHost(sharedShiki: Highlighter, editorEngine?: EditorEngine): Promise<Partial<ChatHost>> {
    // A new loader gets a token cache of its own, so every run highlights from nothing with the grammars already loaded.
    const loadShiki = async (): Promise<Highlighter> => sharedShiki;
    const highlighter = codeHighlighter(loadShiki);
    await Promise.all([highlighter.loadTheme(SHIKI_THEME, []), ...SHIKI_LANGS.map((lang) => highlighter.loadLanguage(lang))]);

    return {
        code: {
            useMode: () => 'light',
            useThemes: () => ({ light: SHIKI_THEME, dark: SHIKI_THEME }),
            custom: [],
            highlighter: loadShiki,
            ...(editorEngine === undefined ? {} : { editor: async () => editorEngine })
        }
    };
}

/*
 * The parent an app draws a chat in: it reads the chat's state and makes a new composer element with
 * new callbacks every time it renders. The compiler does not run over a script, so nothing it hands
 * down is kept between renders, which is the most an app asks of `Timeline`.
 */
function ChatShell({ focused }: { focused: boolean }): ReactNode {
    const info = useChats((state) => state.byKey[CHAT_KEY]?.info);

    if (info === undefined) {
        return null;
    }

    const composer = createElement(Composer, {
        chatId: CHAT_ID,
        info,
        focused,
        disabled: false,
        readOnly: false,
        providerFixed: false,
        onSend: async () => true,
        onRetarget: async () => undefined
    });

    return createElement(
        'div',
        { className: 'chat-column' },
        createElement(Timeline, { chatId: CHAT_ID, composer: createElement('div', { className: 'relative' }, composer) })
    );
}

/* What one run of a workload gives: `counts` and `renders` are the same on every run, `timings` are not. */
interface Sample {
    counts: Record<string, number>;
    renders: Record<string, number>;
    timings: Record<string, number>;
}

interface Scene {
    readonly container: HTMLDivElement;
    readonly clock: ManualClock;
    commits: number;
    renderMs: number;
    mounts: number;

    /** Called for every component that ran again, in the commit it ran in, while its props are still those of that commit. */
    onRendered: ((fiber: Fiber) => void) | null;
    mount(tree: ReactNode): Promise<void>;

    /** Runs out every timer the tree has waiting, so none of them fires in what is measured next. */
    settle(): Promise<void>;

    /** Starts counting from here. */
    begin(): void;

    /** How often each of `names` ran again since `begin`. A name that is nowhere in the tree fails the run. */
    rendersOf(names: readonly string[]): Record<string, number>;
    totalRenders(): number;

    /** The time React spent in the functions of the components called `name`, their children left out. */
    selfMsOf(name: string): number;
}

async function withScene<T>(layout: LayoutModel, host: Partial<ChatHost>, run: (scene: Scene) => Promise<T>): Promise<T> {
    const clock = new ManualClock();
    const restoreShims = installLayoutShims(layout, clock);
    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);
    const tracker = renderTracker(container);
    const renders = new Map<string, number>();
    const selfMs = new Map<string, number>();
    const present = new Set<string>();

    const onRender = (_id: string, _phase: string, actualDuration: number): void => {
        const rendered = tracker.rendered();
        const mounted = tracker.mounted();
        scene.commits += 1;
        scene.renderMs += actualDuration;
        scene.mounts += mounted.length;

        for (const fiber of rendered) {
            const name = nameOf(fiber)!;
            renders.set(name, (renders.get(name) ?? 0) + 1);
            scene.onRendered?.(fiber);
        }

        for (const fiber of [...rendered, ...mounted]) {
            const name = nameOf(fiber)!;
            present.add(name);
            selfMs.set(name, (selfMs.get(name) ?? 0) + (fiber.selfBaseDuration ?? 0));
        }
    };

    const scene: Scene = {
        container,
        clock,
        commits: 0,
        renderMs: 0,
        mounts: 0,
        onRendered: null,
        mount: (tree) =>
            act(async () =>
                root.render(
                    createElement(
                        Profiler,
                        { id: 'scene', onRender },
                        createElement(ChatHostProvider, { host }, createElement(ChatScopeContext.Provider, { value: SCOPE }, tree))
                    )
                )
            ),
        settle: () => act(async () => clock.step(SETTLE_MS)),
        begin() {
            scene.commits = 0;
            scene.renderMs = 0;
            scene.mounts = 0;
            renders.clear();
            selfMs.clear();
            present.clear();

            for (const name of tracker.names()) {
                present.add(name);
            }
        },
        rendersOf(names) {
            const known = new Set([...present, ...tracker.names()]);

            for (const name of names) {
                if (!known.has(name)) {
                    throw new Error(
                        `The benchmark counts "${name}", which is nowhere in the tree it measured. A component that was renamed is renamed here too.`
                    );
                }
            }

            return Object.fromEntries(names.map((name) => [name, renders.get(name) ?? 0]));
        },
        totalRenders: () => [...renders.values()].reduce((sum, count) => sum + count, 0),
        selfMsOf: (name) => selfMs.get(name) ?? 0
    };

    try {
        return await run(scene);
    } finally {
        await act(async () => root.unmount());
        container.remove();
        restoreShims();
    }
}

interface Thread {
    items: ChatThreadItem[];
    info: ChatThreadInfo;
    rowKinds(): readonly string[];
}

/* A scene over a thread in the stores, with nothing parsed, highlighted or drafted before it. */
async function withThread<T>(sharedShiki: Highlighter, thread: Thread, run: (scene: Scene) => Promise<T>): Promise<T> {
    forgetParsedMarkdown();
    writeDraft(CHAT_ID, EMPTY_DRAFT);
    const host = await createColdCodeHost(sharedShiki);
    useProvidersStore.getState().setProviders(SCOPE_ID, [BENCH_PROVIDER]);
    useChats.getState().reset(CHAT_KEY, thread.info, thread.items);

    try {
        return await withScene(makeLayoutForRows(thread.rowKinds, COMPOSER_PX), host, run);
    } finally {
        writeDraft(CHAT_ID, EMPTY_DRAFT);
        useChats.getState().forget(CHAT_KEY);
        useProvidersStore.getState().forget(SCOPE_ID);
    }
}

interface RowProps {
    id?: string;
    turnId?: string;
    item?: { turnId?: string | null };
    tool?: { turnId?: string | null };
    tools?: { turnId?: string | null }[];
    turn?: { turnId?: string | null };
}

/* Whether a row that ran again belongs to another turn than the one being written. */
function isRowOutsideTurn(fiber: Fiber, turnId: string): boolean {
    if (nameOf(fiber) !== 'ThreadRow') {
        return false;
    }

    const row = fiber.memoizedProps?.row as RowProps | undefined;
    const rowTurn = row?.turnId ?? row?.item?.turnId ?? row?.tool?.turnId ?? row?.tools?.[0]?.turnId ?? row?.turn?.turnId ?? null;

    return rowTurn !== turnId && !(row?.id ?? '').includes(turnId);
}

/*
 * Holds the tracker to the two cases a comparison of props and state gets wrong, before anything is
 * measured with it: a `memo` that bails out on a comparator of its own did not run, and a component
 * that reads a context and holds no state did.
 */
async function checkRenderTracker(): Promise<void> {
    const Shade = createContext(0);
    const ran = new Set<string>();
    const tracked = new Set<string>();
    const values = { count: 0, shade: 0 };
    const listeners = new Set<() => void>();

    const subscribe = (listener: () => void): (() => void) => {
        listeners.add(listener);

        return () => listeners.delete(listener);
    };

    const change = (name: keyof typeof values): void => {
        values[name] += 1;
        listeners.forEach((listener) => listener());
    };

    function ReadsContext() {
        ran.add('ReadsContext');

        return createElement('i', null, useContext(Shade));
    }

    const Guarded = memo(
        function Guarded({ label }: { label: { text: string } }) {
            ran.add('Guarded');

            return createElement('b', null, label.text);
        },
        (before, after) => before.label.text === after.label.text
    );

    function Counter() {
        const count = useSyncExternalStore(subscribe, () => values.count);
        ran.add('Counter');

        return createElement('div', null, count, createElement(Guarded, { label: { text: 'same' } }));
    }

    const still = [createElement(ReadsContext, { key: 'context' }), createElement(Counter, { key: 'counter' })];

    function Shaded() {
        const shade = useSyncExternalStore(subscribe, () => values.shade);
        ran.add('Shaded');

        return createElement(Shade.Provider, { value: shade }, still);
    }

    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);
    const tracker = renderTracker(container);

    const onRender = (): void => {
        for (const fiber of tracker.rendered()) {
            tracked.add(nameOf(fiber)!);
        }
    };

    const expectRan = async (what: string, name: keyof typeof values, expected: readonly string[]): Promise<void> => {
        ran.clear();
        tracked.clear();
        await act(async () => change(name));

        const called = [...ran].sort().join(', ');
        const counted = [...tracked].sort().join(', ');

        if (called !== expected.join(', ') || counted !== called) {
            throw new Error(
                `The render tracker is off for ${what}: expected ${expected.join(', ')}, the functions that ran were ${called}, it counted ${counted}.`
            );
        }
    };

    try {
        await act(async () => root.render(createElement(Profiler, { id: 'check', onRender }, createElement(Shaded))));
        await expectRan('a memo that bails out on its comparator', 'count', ['Counter']);
        await expectRan('a component that only reads a context', 'shade', ['ReadsContext', 'Shaded']);
    } finally {
        await act(async () => root.unmount());
        container.remove();
    }
}

async function measureMount(sharedShiki: Highlighter, fixture: LongThreadFixture): Promise<Sample> {
    const info = createThreadInfo(null, fixture.turns);
    const rows = rowsOf(fixture.items, null);
    const rowKinds = rows.map((row) => row.kind);

    return withThread(sharedShiki, { items: fixture.items, info, rowKinds: () => rowKinds }, async (scene) => {
        const started = performance.now();
        await scene.mount(createElement(ChatShell, { focused: false }));
        const wallMs = performance.now() - started;

        const derive = timed(() => rowsOf(fixture.items, null));
        const keep = timed(() => keepUnchangedRows(rows, derive.value));
        scene.rendersOf(['ChatShell', 'Timeline', 'ThreadRow', 'Composer']);

        return {
            counts: {
                turns: fixture.turns,
                items: fixture.items.length,
                rows: rows.length,
                rowsDrawn: scene.container.querySelectorAll('[data-index]').length,
                domElements: scene.container.querySelectorAll('*').length,
                commits: scene.commits,
                mounts: scene.mounts
            },
            renders: {},
            timings: { wallMs, renderMs: scene.renderMs, deriveRowsMs: derive.ms, keepRowsMs: keep.ms }
        };
    });
}

const SCROLL_STEPS = 30;
const SCROLL_STEP_PX = 400;

async function measureScroll(sharedShiki: Highlighter, fixture: LongThreadFixture): Promise<Sample> {
    const info = createThreadInfo(null, fixture.turns);
    const rowKinds = rowsOf(fixture.items, null).map((row) => row.kind);

    return withThread(sharedShiki, { items: fixture.items, info, rowKinds: () => rowKinds }, async (scene) => {
        await scene.mount(createElement(ChatShell, { focused: false }));
        await scene.settle();
        const scroller = scene.container.querySelector<HTMLElement>('.chat-scroll')!;
        scene.begin();
        const started = performance.now();

        for (let step = 0; step < SCROLL_STEPS; step++) {
            await act(async () => {
                scroller.scrollTop -= SCROLL_STEP_PX;
                scroller.dispatchEvent(new Event('scroll'));
            });
            await act(async () => scene.clock.step(16));
        }

        const wallMs = performance.now() - started;

        return {
            counts: { steps: SCROLL_STEPS, commits: scene.commits },
            renders: scene.rendersOf(['Timeline', 'Scrubber']),
            timings: { wallMs, renderMs: scene.renderMs, timelineSelfMs: scene.selfMsOf('Timeline') }
        };
    });
}

async function measureStream(sharedShiki: Highlighter, fixture: LongThreadFixture, stream: { fullText: string; deltas: string[] }): Promise<Sample> {
    const tailTurnId = `turn-${fixture.turns + 1}`;
    const replyId = `reply-${fixture.turns + 1}`;
    const baseTime = 1_700_005_000_000;

    const items: ChatThreadItem[] = [
        ...fixture.items,
        { id: tailTurnId, kind: 'turn', turnId: tailTurnId, createdAt: baseTime, state: 'running', endedAt: null, costUsd: 0 },
        { id: `user-${fixture.turns + 1}`, kind: 'user', turnId: tailTurnId, createdAt: baseTime + 10, text: 'Summarize the rendering architecture.' },
        { id: replyId, kind: 'assistant', turnId: tailTurnId, createdAt: baseTime + 20, text: '', streaming: true }
    ];

    const info = createThreadInfo(tailTurnId, fixture.turns + 1);
    const rowKinds = rowsOf(items, tailTurnId).map((row) => row.kind);

    return withThread(sharedShiki, { items, info, rowKinds: () => rowKinds }, async (scene) => {
        await scene.mount(createElement(ChatShell, { focused: false }));
        await scene.settle();

        if (scene.container.querySelector(`[data-item-id="${replyId}"]`) === null) {
            throw new Error(`The reply ${replyId} is not drawn, so its words would be measured on nothing.`);
        }

        let rowsOutsideTurn = 0;

        scene.onRendered = (fiber) => {
            rowsOutsideTurn += isRowOutsideTurn(fiber, tailTurnId) ? 1 : 0;
        };

        scene.begin();

        const deltaTimes: number[] = [];
        const started = performance.now();

        for (const delta of stream.deltas) {
            const stepStarted = performance.now();

            await act(async () => {
                useChats.getState().apply(CHAT_KEY, { type: 'delta', itemId: replyId, text: delta });
                // The words are let in frame by frame (`useRevealedText`), so each delta gets a frame.
                scene.clock.step(100);
            });

            deltaTimes.push(performance.now() - stepStarted);
        }

        const wallMs = performance.now() - started;
        const revealedChars = scene.container.querySelector(`[data-item-id="${replyId}"]`)?.textContent?.length ?? 0;

        if (revealedChars < stream.fullText.length / 2) {
            throw new Error(`Only ${revealedChars} characters of the reply were let in, so the frames do not reach it.`);
        }

        const byId = Object.fromEntries(items.map((item) => [item.id, item]));
        let state = { info, items: byId, structure: byId, order: items.map((item) => item.id) };

        const apply = timed(() => {
            for (const delta of stream.deltas) {
                state = applyEvent(state, { type: 'delta', itemId: replyId, text: delta });
            }
        });

        const splitter = createMarkdownBlockSplitter();

        const split = timed(() => {
            let text = '';

            for (const delta of stream.deltas) {
                text += delta;
                splitter(text);
            }
        });

        return {
            counts: {
                deltas: stream.deltas.length,
                chars: stream.fullText.length,
                revealedChars,
                commits: scene.commits,
                renders: scene.totalRenders(),
                mounts: scene.mounts,
                rowsOutsideTurn
            },
            renders: scene.rendersOf(['ChatShell', 'Timeline', 'ThreadRow', 'AssistantRow', 'ReplyMarkdown', 'ReplyBlock', 'ReplyFence', 'CodeBlock']),
            timings: {
                wallMs,
                deltaP50Ms: percentile(deltaTimes, 0.5),
                deltaP95Ms: percentile(deltaTimes, 0.95),
                renderMs: scene.renderMs,
                replyBlockSelfMs: scene.selfMsOf('ReplyBlock'),
                applyEventMs: apply.ms,
                splitBlocksMs: split.ms
            }
        };
    });
}

function toolEvents(turnId: string, baseTime: number): ChatThreadEvent[] {
    const events: ChatThreadEvent[] = [];
    const names = ['Bash', 'Read', 'Grep', 'Edit'] as const;

    for (let index = 0; index < 10; index++) {
        const id = `live-tool-${index}`;
        const name = names[index % names.length]!;
        const createdAt = baseTime + 100 + index * 500;

        const input =
            name === 'Bash'
                ? { command: `bun test packages/core/src/suite-${index}.test.ts` }
                : name === 'Read'
                  ? { file_path: `packages/core/src/module-${index}.ts` }
                  : name === 'Grep'
                    ? { pattern: `handleCase${index}`, path: 'packages/core/src' }
                    : { file_path: `packages/core/src/module-${index}.ts`, old_string: 'oldValue', new_string: 'newValue' };

        const call = { id, kind: 'tool', turnId, createdAt, toolUseId: id, name, input, parentToolUseId: null } as const;

        events.push({
            type: 'item',
            item: { ...call, output: '', state: 'running', progress: { startedAt: createdAt, description: `Running ${name} #${index}`, output: '' } }
        });

        for (let chunk = 0; chunk < 4; chunk++) {
            events.push({
                type: 'delta',
                itemId: id,
                text: `[${name} #${index}] step ${chunk + 1}/4: processed ${(chunk + 1) * 25} entries without error\n`
            });
        }

        events.push({ type: 'item', item: { ...call, output: `Completed ${name} #${index}: 4/4 steps passed.\n`, state: 'done' } });
    }

    return events;
}

async function measureTools(sharedShiki: Highlighter, fixture: LongThreadFixture): Promise<Sample> {
    const tailTurnId = `turn-${fixture.turns + 1}`;
    const baseTime = 1_700_006_000_000;
    const anchorId = 'live-tool-anchor';

    const items: ChatThreadItem[] = [
        ...fixture.items,
        { id: tailTurnId, kind: 'turn', turnId: tailTurnId, createdAt: baseTime, state: 'running', endedAt: null, costUsd: 0 },
        { id: `user-${fixture.turns + 1}`, kind: 'user', turnId: tailTurnId, createdAt: baseTime + 10, text: 'Run the test suite and inspect failures.' },
        {
            id: anchorId,
            kind: 'tool',
            turnId: tailTurnId,
            createdAt: baseTime + 20,
            toolUseId: anchorId,
            name: 'Bash',
            input: { command: 'bun run typecheck' },
            output: 'ok\n',
            state: 'done',
            parentToolUseId: null
        }
    ];

    const info = createThreadInfo(tailTurnId, fixture.turns + 1);
    const expandedGroups = new Set([`group-${anchorId}`]);
    const events = toolEvents(tailTurnId, baseTime);
    let rowKinds = rowsOf(items, tailTurnId, expandedGroups).map((row) => row.kind);

    return withThread(sharedShiki, { items, info, rowKinds: () => rowKinds }, async (scene) => {
        await scene.mount(createElement(ChatShell, { focused: false }));

        // Opened, so the calls draw their live output and not one line for the group.
        const groupButton = scene.container.querySelector<HTMLButtonElement>(`[data-item-id="group-${anchorId}"] button[aria-expanded="false"]`);

        if (groupButton === null) {
            throw new Error(`The group group-${anchorId} is not drawn, so its calls would be measured on nothing.`);
        }

        await act(async () => groupButton.click());
        await scene.settle();

        let rowsOutsideTurn = 0;

        scene.onRendered = (fiber) => {
            rowsOutsideTurn += isRowOutsideTurn(fiber, tailTurnId) ? 1 : 0;
        };

        scene.begin();

        const updateTimes: number[] = [];
        const started = performance.now();

        for (const event of events) {
            const stepStarted = performance.now();
            await act(async () => useChats.getState().apply(CHAT_KEY, event));
            updateTimes.push(performance.now() - stepStarted);

            const latest = useChats.getState().byKey[CHAT_KEY];

            if (event.type === 'item' && latest !== undefined) {
                rowKinds = rowsOf(
                    latest.order.map((id) => latest.structure[id]!),
                    tailTurnId,
                    expandedGroups
                ).map((row) => row.kind);
            }
        }

        const wallMs = performance.now() - started;
        const byId = Object.fromEntries(items.map((item) => [item.id, item]));
        let state = { info, items: byId, structure: byId, order: items.map((item) => item.id) };
        const keeper = createRowKeeper();
        keeper(rowsOf(items, tailTurnId, expandedGroups));
        let deriveRowsMs = 0;
        let keepRowsMs = 0;

        for (const event of events) {
            const before = state.structure;
            state = applyEvent(state, event);

            // Rows are derived again only when the structure changed, as `Timeline` does.
            if (state.structure !== before) {
                const ordered = state.order.map((id) => state.structure[id]!);
                const derive = timed(() => rowsOf(ordered, tailTurnId, expandedGroups));
                deriveRowsMs += derive.ms;
                keepRowsMs += timed(() => keeper(derive.value)).ms;
            }
        }

        return {
            counts: {
                updates: events.length,
                structuralUpdates: events.filter((event) => event.type === 'item').length,
                outputDeltas: events.filter((event) => event.type === 'delta').length,
                commits: scene.commits,
                renders: scene.totalRenders(),
                mounts: scene.mounts,
                rowsOutsideTurn
            },
            renders: scene.rendersOf(['ChatShell', 'Timeline', 'ThreadRow', 'WorkGroupRow', 'WorkLiveRow', 'WorkingRow', 'AnsiOutput']),
            timings: {
                wallMs,
                updateP50Ms: percentile(updateTimes, 0.5),
                updateP95Ms: percentile(updateTimes, 0.95),
                renderMs: scene.renderMs,
                deriveRowsMs,
                keepRowsMs
            }
        };
    });
}

async function measureMarkdown(sharedShiki: Highlighter, markdown: string): Promise<Sample> {
    forgetParsedMarkdown();
    const host = await createColdCodeHost(sharedShiki);

    return withScene(
        makeLayoutForRows(() => NO_ROWS, 0),
        host,
        async (scene) => {
            const started = performance.now();
            await scene.mount(createElement(ReplyMarkdown, { text: markdown, streaming: false }));
            const wallMs = performance.now() - started;
            const split = timed(() => splitMarkdownBlocks(markdown));
            scene.rendersOf(['ReplyMarkdown', 'ReplyBlock', 'ReplyFence', 'CodeBlock']);

            return {
                counts: {
                    chars: markdown.length,
                    codeBlocks: scene.container.querySelectorAll('.chat-code').length,
                    domElements: scene.container.querySelectorAll('*').length,
                    commits: scene.commits,
                    mounts: scene.mounts
                },
                renders: {},
                timings: { wallMs, renderMs: scene.renderMs, replyBlockSelfMs: scene.selfMsOf('ReplyBlock'), splitBlocksMs: split.ms }
            };
        }
    );
}

async function measureDiff(sharedShiki: Highlighter, diff: ReturnType<typeof buildUnifiedDiff400>): Promise<Sample> {
    // No tokenizer: the editor lays the diff out and colors nothing, so this is the cost of the layout alone.
    const host = await createColdCodeHost(sharedShiki, createSmartEditorEngine({ tokenizer: async () => null }));

    return withScene(
        makeLayoutForRows(() => NO_ROWS, 0),
        host,
        async (scene) => {
            const started = performance.now();
            await scene.mount(createElement(UnifiedDiff, { change: diff.change, contents: diff.contents }));
            const wallMs = performance.now() - started;

            for (const state of ['omitted', 'unavailable']) {
                if (scene.container.querySelector(`[data-diff-${state}]`) !== null) {
                    throw new Error(`The diff is ${state}, so there is no diff to measure.`);
                }
            }

            const document = timed(() => diffDocument(parsePatch(diff.change.diff), diff.contents, false));
            scene.rendersOf(['UnifiedDiff']);

            return {
                counts: { diffLines: diff.diffLines, domElements: scene.container.querySelectorAll('*').length, commits: scene.commits, mounts: scene.mounts },
                renders: {},
                timings: { wallMs, renderMs: scene.renderMs, diffDocumentMs: document.ms }
            };
        }
    );
}

const PROMPT = 'Please refactor the timeline scroll anchoring fix.';
const PARENT_RENDERS = 5;
const COMPOSER_TREE = ['ChatShell', 'Timeline', 'ThreadRow', 'Composer', 'ComposerInput'] as const;

async function measureComposer(sharedShiki: Highlighter, fixture: LongThreadFixture): Promise<Sample> {
    const info = createThreadInfo(null, fixture.turns);
    const rowKinds = rowsOf(fixture.items, null).map((row) => row.kind);

    return withThread(sharedShiki, { items: fixture.items, info, rowKinds: () => rowKinds }, async (scene) => {
        await scene.mount(createElement(ChatShell, { focused: true }));
        await scene.settle();

        const content = scene.container.querySelector<HTMLElement>('.cm-content');
        const editor = content === null ? null : EditorView.findFromDOM(content);

        if (editor === null) {
            throw new Error('The composer drew no editor to type in.');
        }

        scene.begin();

        const keyTimes: number[] = [];
        const started = performance.now();

        for (const char of PROMPT) {
            const stepStarted = performance.now();

            await act(async () => {
                editor.dispatch(editor.state.replaceSelection(char), { userEvent: 'input.type' });
                scene.clock.step(16);
            });

            keyTimes.push(performance.now() - stepStarted);
        }

        const wallMs = performance.now() - started;

        if (editor.state.doc.toString() !== PROMPT) {
            throw new Error(`The editor holds "${editor.state.doc.toString()}" and not what was typed.`);
        }

        const typing = { commits: scene.commits, renderMs: scene.renderMs, renders: scene.rendersOf(COMPOSER_TREE) };
        scene.begin();

        // The parent renders again as it does in an app: on the chat's state, here its usage, which no row draws.
        for (let step = 1; step <= PARENT_RENDERS; step++) {
            await act(async () => useChats.getState().status(CHAT_KEY, { ...info, usage: { ...info.usage, contextTokens: 64_200 + step } } as ChatThreadInfo));
        }

        const parent = scene.rendersOf(COMPOSER_TREE);

        return {
            counts: { keystrokes: PROMPT.length, typingCommits: typing.commits, parentRenders: PARENT_RENDERS, parentCommits: scene.commits },
            renders: {
                ...Object.fromEntries(COMPOSER_TREE.map((name) => [`typing.${name}`, typing.renders[name]!])),
                ...Object.fromEntries(COMPOSER_TREE.map((name) => [`parent.${name}`, parent[name]!]))
            },
            timings: {
                wallMs,
                keystrokeP50Ms: percentile(keyTimes, 0.5),
                keystrokeP95Ms: percentile(keyTimes, 0.95),
                typingRenderMs: typing.renderMs,
                parentRenderMs: scene.renderMs
            }
        };
    });
}

/* One sample for the runs of a workload: its counts, which every run has to agree on, and the median of each timing. */
function summarize(title: string, samples: readonly Sample[]): Sample {
    const first = samples[0]!;

    for (const sample of samples) {
        for (const group of ['counts', 'renders'] as const) {
            for (const [name, value] of Object.entries(first[group])) {
                if (sample[group][name] !== value) {
                    throw new Error(`${title}: ${group}.${name} is ${value} in one run and ${sample[group][name]} in another, so it measures the machine.`);
                }
            }
        }
    }

    const timings = Object.fromEntries(
        Object.keys(first.timings).map((name) => [
            name,
            round(
                percentile(
                    samples.map((sample) => sample.timings[name]!),
                    0.5
                )
            )
        ])
    );

    return { counts: first.counts, renders: first.renders, timings };
}

function tableOf(workloads: Record<string, Sample>): string {
    const line = (label: string, values: Record<string, number>): string[] =>
        Object.keys(values).length === 0
            ? []
            : [
                  `    ${label.padEnd(20)}${Object.entries(values)
                      .map(([name, value]) => `${name}=${value}`)
                      .join('  ')}`
              ];

    return Object.entries(workloads)
        .flatMap(([title, sample]) => [
            title,
            ...line('counts', sample.counts),
            ...line('renders again', sample.renders),
            ...line('timings ms (noisy)', sample.timings),
            ''
        ])
        .join('\n');
}

const config = parseArgs(Bun.argv.slice(2));
const fixture = buildLongThread(150);
const streamFixture = buildStreamingDeltas(100);
const heavyMarkdown = buildHeavyMarkdown();
const diffFixture = buildUnifiedDiff400();
const sharedShiki = (await createHighlighter({ themes: [SHIKI_THEME], langs: [...SHIKI_LANGS] })) as Highlighter;

const workloads: Record<string, () => Promise<Sample>> = {
    'Mount of a 150-turn thread, of which it draws rowsDrawn rows': () => measureMount(sharedShiki, fixture),
    'Scroll up 30 steps through a 150-turn thread': () => measureScroll(sharedShiki, fixture),
    'Reply streamed in 100 deltas': () => measureStream(sharedShiki, fixture, streamFixture),
    'Tool calls in 60 updates': () => measureTools(sharedShiki, fixture),
    'Markdown reply of 15 KB': () => measureMarkdown(sharedShiki, heavyMarkdown),
    'Diff of 400 lines, layout only': () => measureDiff(sharedShiki, diffFixture),
    'Composer: 50 keystrokes, then 5 renders of its parent': () => measureComposer(sharedShiki, fixture)
};

const report: Record<string, Sample> = {};

// Stdout carries the report alone, whatever a dependency logs while it mounts.
const log = console.log;
console.log = () => undefined;

try {
    await checkRenderTracker();

    for (const [title, measure] of Object.entries(workloads)) {
        const samples: Sample[] = [];

        for (let run = 0; run < config.warmup + config.runs; run++) {
            const sample = await measure();

            if (run >= config.warmup) {
                samples.push(sample);
            }
        }

        report[title] = summarize(title, samples);
    }
} finally {
    console.log = log;
    sharedShiki.dispose();
}

process.stderr.write(`\n${tableOf(report)}\n`);
process.stdout.write(
    `${JSON.stringify({ runtime: { bun: Bun.version, platform: process.platform, arch: process.arch }, config, workloads: report }, null, 2)}\n`
);
