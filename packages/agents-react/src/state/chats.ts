import type { AgentKind, ChatApprovalItem, ChatBookmark, ChatHistoryResult, ChatQuestionItem, ChatUnknownItem, ChatVisual } from '@adecore/agent-contracts';
import { appendToolOutput } from '@adecore/agent-contracts/text';
import type { Tolerant } from '@adecore/agent-contracts/tolerance';
import { useContext } from 'react';
import { create } from 'zustand';
import type { ChatHistoryPage, ChatPage, ChatSink, ChatThreadEvent, ChatThreadInfo, ChatThreadItem } from '../chat-sink';
import { ChatScopeContext, useChatScope } from '../scope';

export interface ChatState {
    info: ChatThreadInfo;
    /* Status and live events do not establish where the initial history begins. */
    historyPending?: boolean;
    items: Record<string, ChatThreadItem>;
    /*
     * `items`, except that a delta growing a reply or thought that has text, or a running call's output,
     * leaves it as it was. The rows derive from this, so a word redraws only its row (`useCurrentItem`).
     */
    structure: Record<string, ChatThreadItem>;
    order: string[];
    /* Where the part of the thread this client holds begins; absent when it holds the whole thread. */
    history?: ChatHistoryPage;
    /*
     * Requests from before that part that still wait, oldest first. They are in `items` and
     * `structure` but not in `order`, since the thread on screen does not reach back to them yet.
     */
    waitingBefore?: string[];
    /*
     * Sub-agents from before that part, held the same way, so the pill over the composer knows of one
     * that a message woke again without a scroll reaching back to its row.
     */
    subagentsBefore?: string[];
    /*
     * Workflow calls from before that part that still run or ended since the last message, held the
     * same way, so what shows a workflow beside the thread knows of it and sees it move.
     */
    workflowsBefore?: string[];
    /*
     * The outline of the thread before that part (`outlineItems`), cut down and kept apart from
     * `items`, so the scrubber has a tick for every message before a scroll reaches it.
     */
    outlineBefore?: ChatThreadItem[];
    /* The messages marked to come back to, as the host last said; absent until it said anything. */
    bookmarks?: ChatBookmark[];
    /* The pages agents published in the chat, as the host last said; absent until it said anything. */
    visuals?: ChatVisual[];
    /* The next prompt the CLI predicted after the last turn; absent or null while it predicts none. */
    suggestion?: string | null;
}

/* Rows keyed with the scope's `keyOf`, so a thread says which host it runs on. */
export type ChatsById = Record<string, ChatState>;

/* What a chat is doing, without its thread. */
export type ChatStatuses = Record<string, Pick<ChatState, 'info'>>;

interface ChatsStore {
    byKey: ChatsById;
    /* Replaced only when a chat's info is, never for a streamed word, so what reads the status alone is not redrawn by one. */
    statusByKey: ChatStatuses;
    reset(key: string, info: ChatThreadInfo, items: ChatThreadItem[], page?: ChatPage): void;
    prepend(key: string, cursor: string, page: Tolerant<ChatHistoryResult>): void;
    apply(key: string, event: ChatThreadEvent): void;
    replay(key: string, events: readonly ChatThreadEvent[]): void;
    status(key: string, info: ChatThreadInfo): void;
    bookmarks(key: string, bookmarks: ChatBookmark[]): void;
    visuals(key: string, visuals: ChatVisual[]): void;
    suggestion(key: string, suggestion: string | null): void;
    forget(key: string): void;
    /* Drops the threads whose key matches, such as every thread of one host. They keep running there; this client is done looking at them. */
    forgetWhere(matches: (key: string) => boolean): void;
}

export function isWaiting(item: ChatThreadItem | undefined): item is ChatApprovalItem | ChatQuestionItem {
    return (item?.kind === 'approval' && item.decision === 'pending') || (item?.kind === 'question' && item.state === 'pending');
}

/* An approval or question of a newer host that still waits; this version never answers it, so its row says where to. */
export function waitsOnTheHost(item: ChatUnknownItem): boolean {
    return (item.raw.kind === 'approval' && item.raw.decision === 'pending') || (item.raw.kind === 'question' && item.raw.state === 'pending');
}

function defineItem(items: ChatState['items'], item: ChatThreadItem): void {
    // Item ids may be __proto__, so this must define an own data property.
    Object.defineProperty(items, item.id, { value: item, enumerable: true, configurable: true, writable: true });
}

function stateOf(info: ChatThreadInfo, items: ChatThreadItem[], page?: ChatPage): ChatState {
    const byId = Object.fromEntries(items.map((item) => [item.id, item]));
    const order = items.map((item) => item.id);

    if (page === undefined || page.history.cursor === null) {
        return { info, items: byId, structure: byId, order };
    }

    const before = page.pending.filter((item) => !Object.hasOwn(byId, item.id));
    const subagents = (page.subagents ?? []).filter((item) => !Object.hasOwn(byId, item.id));
    const workflows = (page.workflows ?? []).filter((item) => !Object.hasOwn(byId, item.id) && !before.some((request) => request.id === item.id));

    for (const item of [...before, ...subagents, ...workflows]) {
        defineItem(byId, item);
    }

    return {
        info,
        items: byId,
        structure: byId,
        order,
        history: page.history,
        waitingBefore: before.map((item) => item.id),
        subagentsBefore: subagents.map((item) => item.id),
        workflowsBefore: workflows.map((item) => item.id),
        outlineBefore: (page.outline ?? []).filter((item) => !Object.hasOwn(byId, item.id))
    };
}

/* An older host names no place in the thread, and it always hands over the whole of it. */
function isBeforePage(state: ChatState, historyIndex: number | undefined): boolean {
    return state.history !== undefined && historyIndex !== undefined && historyIndex < state.history.start;
}

type ItemWriter = (state: ChatState, item: ChatThreadItem, structural?: boolean) => ChatState;

/* An item from before the page this client holds matters only as a sub-agent, a workflow, a request that waits, or one that stopped waiting. */
function withEarlierItem(state: ChatState, item: ChatThreadItem, write: ItemWriter): ChatState {
    if (item.kind === 'subagent') {
        const subagents = state.subagentsBefore ?? [];

        return { ...write(state, item), subagentsBefore: subagents.includes(item.id) ? subagents : [...subagents, item.id] };
    }

    if (item.kind === 'tool' && item.name === 'Workflow' && item.workflow !== undefined) {
        const workflows = state.workflowsBefore ?? [];

        return { ...write(state, item), workflowsBefore: workflows.includes(item.id) ? workflows : [...workflows, item.id] };
    }

    const waiting = state.waitingBefore ?? [];
    const held = waiting.includes(item.id);

    if (isWaiting(item)) {
        return { ...write(state, item), waitingBefore: held ? waiting : [...waiting, item.id] };
    }

    return held ? { ...write(state, item), waitingBefore: waiting.filter((id) => id !== item.id) } : state;
}

/* The page before the one a chat holds, unless the thread was read again since that page was asked for. */
export function prependPage(state: ChatState, cursor: string, page: Tolerant<ChatHistoryResult>): ChatState {
    if (state.history?.cursor !== cursor) {
        return state;
    }

    const { historyPending: _historyPending, ...loaded } = state;
    const held = new Set(state.order);
    const older = page.items.filter((item) => !held.has(item.id));
    const olderIds = new Set(older.map((item) => item.id));
    const items = { ...state.items };

    for (const item of older) {
        // A request from before the page that this client already holds came in live, which is never older than the page.
        if (!Object.hasOwn(items, item.id)) {
            defineItem(items, item);
        }
    }

    const order = [...olderIds, ...state.order];

    if (page.history.cursor === null) {
        const {
            history: _history,
            waitingBefore: _waitingBefore,
            subagentsBefore: _subagentsBefore,
            workflowsBefore: _workflowsBefore,
            outlineBefore: _outlineBefore,
            ...rest
        } = loaded;

        return { ...rest, items, structure: items, order };
    }

    const waitingBefore = (state.waitingBefore ?? []).filter((id) => !olderIds.has(id));
    const subagentsBefore = (state.subagentsBefore ?? []).filter((id) => !olderIds.has(id));
    const workflowsBefore = (state.workflowsBefore ?? []).filter((id) => !olderIds.has(id));
    const outlineBefore = (state.outlineBefore ?? []).filter((item) => !olderIds.has(item.id));

    return { ...loaded, items, structure: items, order, history: page.history, waitingBefore, subagentsBefore, workflowsBefore, outlineBefore };
}

interface WaitingCacheEntry {
    order: ChatState['order'];
    waitingBefore: ChatState['waitingBefore'];
    requests: ReadonlyArray<ChatApprovalItem | ChatQuestionItem>;
}

const waitingCache = new WeakMap<ChatState['structure'], WaitingCacheEntry>();
const EMPTY_WAITING: ReadonlyArray<ChatApprovalItem | ChatQuestionItem> = [];

/*
 * The requests that still wait, oldest first: those from before the page this client holds, then the
 * thread's own. Every caller of one thread gets the same array until its requests change.
 */
export function waitingRequestsOf(
    chat: Pick<ChatState, 'structure' | 'order' | 'waitingBefore'> | undefined
): ReadonlyArray<ChatApprovalItem | ChatQuestionItem> {
    if (chat === undefined) {
        return EMPTY_WAITING;
    }

    const cached = waitingCache.get(chat.structure);

    if (cached !== undefined && cached.order === chat.order && cached.waitingBefore === chat.waitingBefore) {
        return cached.requests;
    }

    const requests: Array<ChatApprovalItem | ChatQuestionItem> = [];

    if (chat.waitingBefore !== undefined) {
        for (const id of chat.waitingBefore) {
            const item = chat.structure[id];

            if (isWaiting(item)) {
                requests.push(item);
            }
        }
    }

    for (const id of chat.order) {
        const item = chat.structure[id];

        if (isWaiting(item)) {
            requests.push(item);
        }
    }

    waitingCache.set(chat.structure, { order: chat.order, waitingBefore: chat.waitingBefore, requests });

    return requests;
}

function withItem(state: ChatState, item: ChatThreadItem, structural = true): ChatState {
    const items = { ...state.items, [item.id]: item };

    return structural ? { ...state, items, structure: items } : { ...state, items };
}

/* Cheap enough, since a status only arrives when the host saw one change, never on a streamed word. */
function sameInfo(left: ChatThreadInfo, right: ChatThreadInfo): boolean {
    return JSON.stringify(left) === JSON.stringify(right);
}

function withStatus(statuses: ChatStatuses, key: string, info: ChatThreadInfo): ChatStatuses {
    return statuses[key]?.info === info ? statuses : { ...statuses, [key]: { info } };
}

function without<T>(rows: Record<string, T>, matches: (key: string) => boolean): Record<string, T> {
    return Object.fromEntries(Object.entries(rows).filter(([key]) => !matches(key)));
}

export function applyEvent(state: ChatState, event: ChatThreadEvent): ChatState {
    return applyUpdate(state, event, withItem);
}

function replayEvents(state: ChatState, events: readonly ChatThreadEvent[]): ChatState {
    let draft: Record<string, ChatThreadItem> | undefined;

    const write: ItemWriter = (current, item, structural = true) => {
        // A text delta must leave the last structural snapshot intact, including within this replay.
        if (draft !== current.items || (!structural && draft === current.structure)) {
            draft = { ...current.items };
        }

        defineItem(draft, item);

        return structural ? { ...current, items: draft, structure: draft } : { ...current, items: draft };
    };

    let orderDraft: string[] | undefined;

    const append = (order: string[], id: string): string[] => {
        // A reset replaces the order halfway through a batch.
        if (orderDraft !== order) {
            orderDraft = [...order];
        }

        orderDraft.push(id);

        return orderDraft;
    };

    for (const event of events) {
        state = applyUpdate(state, event, write, append);
    }

    return state;
}

function applyUpdate(state: ChatState, event: ChatThreadEvent, write: ItemWriter, append = (order: string[], id: string) => [...order, id]): ChatState {
    switch (event.type) {
        case 'item': {
            if (isBeforePage(state, event.historyIndex)) {
                return withEarlierItem(state, event.item, write);
            }

            const known = Object.hasOwn(state.items, event.item.id);

            return { ...write(state, event.item), order: known ? state.order : append(state.order, event.item.id) };
        }
        case 'delta': {
            const item = state.items[event.itemId];

            if (event.uiQueries && item?.kind === 'assistant') {
                // The text first, as the daemon's thread applies it, then the metadata on what it grew into.
                const { uiQueries, ...text } = event;
                const grown = event.text === '' ? state : applyUpdate(state, text, write, append);
                const reply = grown.items[event.itemId] ?? item;

                return write(grown, { ...reply, uiQueries } as ChatThreadItem, false);
            }

            if (event.ui !== undefined && event.text === '') {
                if (item?.kind === 'assistant' && item.streaming && event.textLength === item.text.length) {
                    return write(state, { ...item, ui: event.ui }, false);
                }

                return state;
            }

            if (item?.kind === 'assistant' || item?.kind === 'thinking') {
                const grown = { ...item, text: item.text + event.text };

                // The first text is structure after all, since an empty reply that is not streaming has no row.
                return write(state, grown, item.text === '');
            }

            if (item?.kind === 'tool' && item.state === 'running') {
                const progress = item.progress ?? { startedAt: null, description: null, output: null };

                return write(state, { ...item, progress: { ...progress, output: appendToolOutput(progress.output, event.text) } }, false);
            }

            return state;
        }
        case 'info':
            return { ...state, info: event.info };
        case 'reset':
            return stateOf(event.info, event.items);
        // A newer host's event; guessing what it does could only leave the thread wrong.
        case 'unknown':
            return state;
    }
}

/* Fields of a held chat that are not part of its thread; a chat this client does not hold stays as it is. */
function withFields(store: ChatsStore, key: string, fields: Pick<ChatState, 'bookmarks' | 'visuals' | 'suggestion'>): Partial<ChatsStore> {
    const current = store.byKey[key];

    if (!current) {
        return store;
    }

    return { byKey: { ...store.byKey, [key]: { ...current, ...fields } } };
}

export const useChats = create<ChatsStore>((set) => ({
    byKey: {},
    statusByKey: {},
    reset(key, info, items, page) {
        set((s) => {
            // The bookmarks, the visuals and the suggestion are not part of the thread; they come in on their own and outlive a reset of it.
            const { bookmarks, visuals, suggestion } = s.byKey[key] ?? {};

            const next = {
                ...stateOf(info, items, page),
                ...(bookmarks === undefined ? {} : { bookmarks }),
                ...(visuals === undefined ? {} : { visuals }),
                ...(suggestion === undefined ? {} : { suggestion })
            };

            return {
                byKey: { ...s.byKey, [key]: next },
                statusByKey: withStatus(s.statusByKey, key, info)
            };
        });
    },
    prepend(key, cursor, page) {
        set((s) => {
            const current = s.byKey[key];

            if (!current) {
                return s;
            }

            const next = prependPage(current, cursor, page);

            return next === current ? s : { byKey: { ...s.byKey, [key]: next } };
        });
    },
    apply(key, event) {
        set((s) => {
            const current = s.byKey[key];

            if (!current) {
                return s;
            }

            const next = applyEvent(current, event);

            return next === current ? s : { byKey: { ...s.byKey, [key]: next }, statusByKey: withStatus(s.statusByKey, key, next.info) };
        });
    },
    replay(key, events) {
        set((store) => {
            const current = store.byKey[key];

            if (!current || events.length === 0) {
                return store;
            }

            const next = replayEvents(current, events);

            return next === current ? store : { byKey: { ...store.byKey, [key]: next }, statusByKey: withStatus(store.statusByKey, key, next.info) };
        });
    },
    /*
     * The host sends this for every chat it has loaded. The thread stays empty until somebody attaches,
     * since a header, a list and the counters read the info and never the items.
     */
    status(key, info) {
        set((s) => {
            const current = s.byKey[key];

            if (!current) {
                return { byKey: { ...s.byKey, [key]: { ...stateOf(info, []), historyPending: true } }, statusByKey: withStatus(s.statusByKey, key, info) };
            }

            // The commands come from the attach and its events; a status may come from a list that left them out.
            const next = { ...info, slashCommands: current.info.slashCommands, skills: current.info.skills };

            // An attached client already had this on `chat.event`; writing it again would redraw the thread.
            if (sameInfo(current.info, next)) {
                return s;
            }

            return { byKey: { ...s.byKey, [key]: { ...current, info: next } }, statusByKey: withStatus(s.statusByKey, key, next) };
        });
    },
    bookmarks(key, bookmarks) {
        set((s) => withFields(s, key, { bookmarks }));
    },
    visuals(key, visuals) {
        set((s) => withFields(s, key, { visuals }));
    },
    suggestion(key, suggestion) {
        set((s) => withFields(s, key, { suggestion }));
    },
    forget(key) {
        set((s) => {
            if (!Object.hasOwn(s.byKey, key) && !Object.hasOwn(s.statusByKey, key)) {
                return s;
            }

            const next = { ...s.byKey };
            delete next[key];
            const statuses = { ...s.statusByKey };
            delete statuses[key];

            return { byKey: next, statusByKey: statuses };
        });
    },
    forgetWhere(matches) {
        set((s) => ({ byKey: without(s.byKey, matches), statusByKey: without(s.statusByKey, matches) }));
    }
}));

/* The sink of one host's chat client: it hands over chat ids, this puts them under the keys of its scope. */
export function chatSink(keyOf: (chatId: string) => string): ChatSink {
    return {
        historyIdentity: (chatId) => useChats.getState().byKey[keyOf(chatId)]?.order,
        reset: (chatId, info, items, page) => useChats.getState().reset(keyOf(chatId), info, items, page),
        prepend: (chatId, cursor, page) => useChats.getState().prepend(keyOf(chatId), cursor, page),
        apply: (chatId, event) => useChats.getState().apply(keyOf(chatId), event),
        replay: (chatId, events) => useChats.getState().replay(keyOf(chatId), events),
        status: (chatId, info) => useChats.getState().status(keyOf(chatId), info),
        bookmarks: (chatId, bookmarks) => useChats.getState().bookmarks(keyOf(chatId), bookmarks),
        visuals: (chatId, visuals) => useChats.getState().visuals(keyOf(chatId), visuals),
        suggestion: (chatId, suggestion) => useChats.getState().suggestion(keyOf(chatId), suggestion),
        forget: (chatId) => useChats.getState().forget(keyOf(chatId))
    };
}

/* One chat's thread in the scope this is rendered in. The selector keeps a render tied to the field it reads. */
export function useChatRow<T>(chatId: string, select: (row: ChatState | undefined) => T): T {
    const { keyOf } = useChatScope();

    return useChats((s) => select(s.byKey[keyOf(chatId)]));
}

/*
 * Selectors run on every write to the store, a streamed word included, so they walk the chats again
 * only once `statusByKey`, which changes with an info alone, is a new object.
 */
function joinedByStatus(
    owns: ((key: string) => boolean) | undefined,
    collect: (statuses: ChatStatuses, owned: (key: string) => boolean) => Iterable<string>
): (state: { statusByKey: ChatStatuses }) => string {
    if (owns === undefined) {
        return () => '';
    }

    let statuses: ChatStatuses | null = null;
    let joined = '';

    return (state) => {
        if (state.statusByKey !== statuses) {
            statuses = state.statusByKey;
            joined = [...collect(statuses, owns)].sort().join('\n');
        }

        return joined;
    };
}

/*
 * The models the CLI of this provider reported running in the chats this client holds of the host.
 * A model it ran is proof the CLI offers it, whatever the version says. Outside a scope there is none.
 */
export function useReportedModels(provider: AgentKind): ReadonlySet<string> {
    const scope = useContext(ChatScopeContext);
    const owns = scope?.owns;

    const select = joinedByStatus(owns, (statuses, owned) => {
        const names = new Set<string>();

        for (const [key, state] of Object.entries(statuses)) {
            if (owned(key) && state.info.provider === provider && state.info.model !== null) {
                names.add(state.info.model);
            }
        }

        return names;
    });

    const joined = useChats(select);

    return new Set(joined === '' ? [] : joined.split('\n'));
}

export function useReportedModelsByProvider(): (provider: AgentKind) => ReadonlySet<string> {
    const scope = useContext(ChatScopeContext);
    const owns = scope?.owns;

    const select = joinedByStatus(owns, (statuses, owned) => {
        const names = new Set<string>();

        for (const [key, state] of Object.entries(statuses)) {
            if (owned(key) && state.info.model !== null) {
                names.add(`${state.info.provider}\t${state.info.model}`);
            }
        }

        return names;
    });

    const joined = useChats(select);
    const byProvider = new Map<string, Set<string>>();

    for (const line of joined === '' ? [] : joined.split('\n')) {
        const [provider = '', model = ''] = line.split('\t');
        byProvider.set(provider, (byProvider.get(provider) ?? new Set()).add(model));
    }

    return (provider) => byProvider.get(provider) ?? new Set();
}

/* Whether a call still waits on the person's answer to an approval of it, when its clock is not running yet. */
export function useAwaitsApproval(chatId: string, toolUseId: string): boolean {
    return useChatRow(chatId, (row) => waitingRequestsOf(row).some((request) => request.kind === 'approval' && request.toolUseId === toolUseId));
}

/* The item as the thread holds it now, for a row derived from the structure, which a delta leaves alone. */
export function useCurrentItem<T extends ChatThreadItem>(chatId: string, derived: T): T {
    return useChatRow(chatId, (row) => {
        const item = row?.items[derived.id];

        return item?.kind === derived.kind ? (item as T) : derived;
    });
}
