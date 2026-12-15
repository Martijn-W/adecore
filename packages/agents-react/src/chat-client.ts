import type {
    AgentKind,
    ChatAttachmentUpload,
    ChatAttachResult,
    ChatBookmark,
    ChatPreferencesPayload,
    ChatQuoteSource,
    ChatSkill,
    ChatVisual,
    ModelSelection,
    ProviderInfo,
    RuntimeMode
} from '@adecore/agent-contracts';
import type { Tolerant } from '@adecore/agent-contracts/tolerance';
import type { ChatSink } from './chat-sink';
import { MountedRegistry, type MountedEntry } from './mounted-registry';
import { errorCode, isConnectionError, type ChatRequestMap, type ChatTransport, type ChatTransportStatus } from './transport';

/* How long a send whose link dropped waits for the link to come back before it fails as it would have. */
const SEND_AGAIN_WITHIN_MS = 30_000;

interface ChatOpenOptions {
    /* Which agent CLI answers; a chat that exists on the host keeps its own. */
    provider?: AgentKind;
    /* The account of that CLI; a chat that exists on the host keeps its own. */
    account?: string;
    cwd?: string;
    /* A CLI session to continue, for a chat opened from a terminal that ran the agent. */
    resume?: string;
    /* What a fresh chat starts with; an existing chat keeps what it has. */
    selection?: ModelSelection;
    runtimeMode?: RuntimeMode;
}

export interface ChatSendExtras {
    delivery?: 'steer' | 'queue';
    /* Paths picked with `@`; they also sit in the text, this is what the timeline highlights. */
    mentions?: string[];
    /* Skills picked with `$`; they also sit in the text, this is what the timeline chips. */
    skills?: string[];
    /* Chats of the project picked with `@`; only their ids travel, the agent reads them itself. */
    chats?: string[];
    /* The reply a quote at the head of the text was taken from. */
    quoteSource?: ChatQuoteSource;
    attachments?: ChatAttachmentUpload[];
    /* Views and nodes picked with `#`; a machine that does not know the field drops it. */
    references?: string[];
}

interface Mounted extends ChatOpenOptions, MountedEntry {
    observerOnly?: boolean;
    // The last place in the chat's stream the store holds, so a reattach asks only for what came after.
    seq?: number;
}

/* How many items a chat reads at once, on attach and for every page before it. */
const HISTORY_PAGE = 90;

interface ProviderSink {
    setProviders(providers: ProviderInfo[]): void;
}

/*
 * One chat per chat id on one host. A chat opens on mount and detaches on unmount, and every mounted
 * chat is attached again when the transport comes back. The provider list is fetched once per
 * connection and handed to its own store. The transport it is given never changes hosts, so a
 * reattach stays on the host these chats run on.
 */
export class ChatClient {
    private readonly transport: ChatTransport;
    private readonly sink: ChatSink;
    private readonly providers: ProviderSink | null;
    private readonly mounted = new MountedRegistry<Mounted>();
    private readonly unsubscribe: Array<() => void> = [];
    private readonly earlier = new Map<string, Promise<void>>();
    private readonly observers = new Map<string, number>();
    private readonly inspections = new Map<string, Promise<Tolerant<ChatAttachResult>>>();
    private readonly skillLists = new Map<string, Promise<ChatSkill[]>>();
    private preferences: ChatPreferencesPayload | null = null;
    private checkpoints = new WeakMap<object, number>();
    private sendsOnce = false;

    constructor(transport: ChatTransport, sink: ChatSink, providers: ProviderSink | null = null) {
        this.transport = transport;
        this.sink = sink;
        this.providers = providers;

        this.unsubscribe.push(
            transport.on('chat.event', ({ chatId, event, seq }) => {
                const previous = this.sequence(chatId);
                this.sink.apply(chatId, event);

                if (previous !== undefined || (!this.sink.historyIdentity && this.mounted.get(chatId)?.attached)) {
                    this.rememberSequence(chatId, seq);
                }
            }),
            // Every chat on the machine, attached or not, so a node waiting on a person says so on a view nobody has open.
            transport.on('chat.status', ({ chatId, info }) => this.sink.status(chatId, info)),
            transport.on('chat.bookmarks', ({ chatId, bookmarks }) => this.sink.bookmarks(chatId, bookmarks)),
            transport.on('chat.visuals', ({ chatId, visuals }) => this.sink.visuals(chatId, visuals)),
            transport.on('chat.suggestion', ({ chatId, suggestion }) => this.sink.suggestion?.(chatId, suggestion)),
            transport.subscribeStatus((status) => this.onStatus(status))
        );

        if (transport.status === 'open') {
            void this.loadProviders();
            void this.loadStatuses();
        }
    }

    inspect(chatId: string): Promise<Tolerant<ChatAttachResult>> {
        const pending = this.inspections.get(chatId);

        if (pending) {
            return pending;
        }

        const read = this.transport.request('chat.attach', { chatId, historyLimit: 100 }).finally(async () => {
            this.inspections.delete(chatId);

            // A visible chat owns its attachment; an inspection must never release it.
            if (!this.mounted.get(chatId)) {
                await this.transport.request('chat.detach', { chatId }).catch(() => undefined);
            }
        });

        this.inspections.set(chatId, read);

        return read;
    }

    /* Shares a live attachment without creating a chat; a visible composer and several ancestors may hold it together. */
    observe(chatId: string): () => void {
        this.observers.set(chatId, (this.observers.get(chatId) ?? 0) + 1);

        if (!this.mounted.has(chatId)) {
            this.mounted.set(chatId, { attached: false, observerOnly: true });
            void this.attach(chatId).catch(() => undefined);
        }

        let released = false;

        return () => {
            if (released) {
                return;
            }

            released = true;
            const remaining = (this.observers.get(chatId) ?? 1) - 1;

            if (remaining > 0) {
                this.observers.set(chatId, remaining);

                return;
            }

            this.observers.delete(chatId);

            if (this.mounted.get(chatId)?.observerOnly) {
                void this.detach(chatId);
            }
        };
    }

    /* Answers false when the transport is not connected; the chat opens once it is. */
    async open(chatId: string, options: ChatOpenOptions): Promise<boolean> {
        this.mounted.set(chatId, { ...options, attached: false });

        try {
            await this.attach(chatId);

            return true;
        } catch (e) {
            if (isConnectionError(e)) {
                return false;
            }

            throw e;
        }
    }

    /*
     * Points a chat that has not spoken yet at another CLI. The host fixes a chat's provider when
     * it registers the chat, so the only way over is to drop the empty one and register it again.
     * The row stays until the attach of the new one replaces it, so a view keeps what it drew.
     */
    async retarget(chatId: string, provider: AgentKind, selection: ModelSelection): Promise<void> {
        const entry = this.mounted.get(chatId);

        if (!entry) {
            return;
        }

        // The account belonged to the CLI the chat leaves, and the seq to its stream: the new chat's
        // stream starts over, so offering it the old seq would read as nothing missed and reset nothing.
        const { attached: _attached, account: _account, seq: _seq, observerOnly: _observerOnly, ...options } = entry;
        this.rememberSequence(chatId, undefined);
        this.mounted.delete(chatId);
        await this.transport.request('chat.kill', { chatId });

        try {
            await this.open(chatId, { ...options, provider, selection });
        } catch (e) {
            this.sink.forget(chatId);

            throw e;
        }
    }

    /*
     * Tells the host what a chat it starts on its own is made with while this socket is connected,
     * since no client mounting that chat sends a composer preference. Said again on every fresh socket.
     */
    setPreferences(preferences: ChatPreferencesPayload): void {
        this.preferences = preferences;
        this.sendPreferences();
    }

    async detach(chatId: string): Promise<void> {
        const entry = this.mounted.get(chatId);

        if (entry && this.observers.has(chatId)) {
            entry.observerOnly = true;

            return;
        }

        this.mounted.delete(chatId);

        if (!entry?.attached) {
            return;
        }

        try {
            await this.transport.request('chat.detach', { chatId });
        } catch {
            // The socket closing detaches every chat server-side anyway.
        }
    }

    /*
     * Current hosts return the stable turn id; older compatible ones only report whether the message queued.
     * A link that drops before the answer may have taken the message or not, so a host that sends once gets
     * it again under the same request id when the link is back, and answers as it did the first time.
     */
    async send(chatId: string, text: string, extras: ChatSendExtras = {}): Promise<{ queued: boolean; turnId?: string }> {
        const payload = {
            chatId,
            text,
            delivery: extras.delivery,
            mentions: extras.mentions,
            skills: extras.skills,
            chats: extras.chats,
            quoteSource: extras.quoteSource,
            attachments: extras.attachments,
            references: extras.references,
            requestId: crypto.randomUUID()
        };

        try {
            return await this.transport.request('chat.send', payload);
        } catch (e) {
            if (!this.sendsOnce || errorCode(e) !== 'disconnected' || !(await this.linkBack())) {
                throw e;
            }

            return this.transport.request('chat.send', payload);
        }
    }

    /* Marks a message; the list every client of the chat holds comes back as `chat.bookmarks`. */
    async addBookmark(chatId: string, itemId: string, name?: string): Promise<ChatBookmark[]> {
        const { bookmarks } = await this.transport.request('chat.addBookmark', { chatId, itemId, ...(name === undefined ? {} : { name }) });

        return bookmarks;
    }

    /* An empty name takes the name away. */
    async renameBookmark(chatId: string, itemId: string, name: string): Promise<ChatBookmark[]> {
        const { bookmarks } = await this.transport.request('chat.renameBookmark', { chatId, itemId, name });

        return bookmarks;
    }

    async removeBookmark(chatId: string, itemId: string): Promise<ChatBookmark[]> {
        const { bookmarks } = await this.transport.request('chat.removeBookmark', { chatId, itemId });

        return bookmarks;
    }

    /* Takes a visual and its page out of the chat for good; the list every client of the chat holds comes back as `chat.visuals`. */
    async removeVisual(chatId: string, visualId: string): Promise<ChatVisual[]> {
        const { visuals } = await this.transport.request('chat.removeVisual', { chatId, visualId });

        return visuals;
    }

    /*
     * What this chat's CLI would run as a skill, for the composer's `$` picker. Chats the caller gives
     * the same `alike` key share a request still on the wire, so a project that opens several chats in
     * one folder asks once; an answer is never kept after it came. A shared request that failed is
     * asked again for this chat alone, since it may have failed for the other chat only.
     */
    listSkills(chatId: string, alike?: string): Promise<ChatSkill[]> {
        const ask = async (): Promise<ChatSkill[]> => (await this.transport.request('skills.list', { chatId })).skills;

        if (alike === undefined) {
            return ask();
        }

        const pending = this.skillLists.get(alike);

        if (pending !== undefined) {
            return pending.catch(ask);
        }

        const request = ask().finally(() => {
            if (this.skillLists.get(alike) === request) {
                this.skillLists.delete(alike);
            }
        });

        this.skillLists.set(alike, request);

        return request;
    }

    /* Starts the chat over; refused with `chat-busy` while a turn runs, unless `force` stops that turn. */
    async clear(chatId: string, force = false): Promise<void> {
        await this.transport.request('chat.clear', { chatId, ...(force ? { force: true } : {}) });
    }

    /*
     * Ends the chat's CLI and keeps its conversation, which the next message resumes in a fresh process
     * that reads its skills, plugins and servers again; refused with `chat-busy` while the chat works.
     */
    async restart(chatId: string): Promise<void> {
        await this.transport.request('chat.restart', { chatId });
    }

    async kill(chatId: string): Promise<void> {
        this.mounted.delete(chatId);
        this.sink.forget(chatId);
        await this.transport.request('chat.kill', { chatId });
    }

    /*
     * What every chat on this machine is doing right now. `chat.status` only carries a change, so a
     * window that just opened or came back from a lost socket asks for the standing answer. It leaves
     * out the commands, which the sink keeps from the attach of a chat that has them.
     */
    async loadStatuses(): Promise<void> {
        try {
            const { chats, sendsOnce } = await this.transport.request('chat.list', { omitCommands: true });
            this.sendsOnce = sendsOnce === true;

            for (const info of chats) {
                this.sink.status(info.chatId, info);
            }
        } catch {
            // The next status event says it instead; an older host never answers this at all.
        }
    }

    async loadProviders(): Promise<void> {
        if (!this.providers) {
            return;
        }

        try {
            const { providers } = await this.transport.request('provider.list', {});
            this.providers.setProviders(providers);
        } catch {
            // The list comes with the next connection; pickers show what they had.
        }
    }

    /*
     * The page before the oldest one this chat holds, one request per chat at a time. A cursor the
     * host no longer knows means the thread changed under it, so the chat is read again from its end.
     */
    loadEarlier(chatId: string, cursor: string): Promise<void> {
        const running = this.earlier.get(chatId);

        if (running) {
            return running;
        }

        const read = this.transport
            .request('chat.history', { chatId, cursor, limit: HISTORY_PAGE })
            .then((page) => {
                const seq = this.sequence(chatId);
                this.sink.prepend(chatId, cursor, page);
                this.rememberSequence(chatId, seq);
            })
            .catch(async (e: unknown) => {
                const entry = this.mounted.get(chatId);

                if (errorCode(e) !== 'history-expired' || !entry) {
                    throw e;
                }

                this.rememberSequence(chatId, undefined);
                await this.attach(chatId);
            })
            .finally(() => this.earlier.delete(chatId));

        this.earlier.set(chatId, read);

        return read;
    }

    isMounted(chatId: string): boolean {
        return this.mounted.has(chatId);
    }

    /* Lets go of the machine; the chats keep running there, the host only stops streaming them here. */
    dispose(): void {
        for (const off of this.unsubscribe) {
            off();
        }

        this.unsubscribe.length = 0;
        this.observers.clear();
        this.checkpoints = new WeakMap();

        for (const chatId of [...this.mounted.keys()]) {
            void this.detach(chatId);
        }
    }

    /*
     * A reattach offers the last seq the store holds. The host answers only what came after it when
     * it still has all of that, and the newest page of the thread otherwise, so a short drop costs a
     * few events.
     */
    private async attach(chatId: string): Promise<void> {
        const entry = this.mounted.get(chatId);

        if (!entry) {
            return;
        }

        const since = this.sequence(chatId);
        const result = await this.openOnHost(chatId, entry, since);

        if (result === null) {
            return;
        }

        const current = this.mounted.get(chatId);

        if (current !== entry) {
            // Its detach found nothing attached yet, and the host would stream this chat here until the socket closes.
            if (!current) {
                await this.transport.request('chat.detach', { chatId }).catch(() => undefined);
            }

            return;
        }

        // A cache eviction while the request was in flight also invalidates its replay base.
        if (result.events && since !== undefined && this.sequence(chatId) === undefined) {
            await this.attach(chatId);

            return;
        }

        entry.attached = true;

        if (result.events && since !== undefined) {
            if (this.sink.replay) {
                this.sink.replay(chatId, result.events);
            } else {
                for (const event of result.events) {
                    this.sink.apply(chatId, event);
                }
            }
        } else {
            const page =
                result.history === undefined
                    ? undefined
                    : {
                          history: result.history,
                          pending: result.pending ?? [],
                          subagents: result.subagents ?? [],
                          workflows: result.workflows ?? [],
                          outline: result.outline ?? []
                      };

            this.sink.reset(chatId, result.info, result.items, page);
        }

        this.rememberSequence(chatId, result.seq);
        // A host without bookmarks or visuals sends none, and then this chat has none.
        this.sink.bookmarks(chatId, result.bookmarks ?? []);
        this.sink.visuals(chatId, result.visuals ?? []);
        this.sink.suggestion?.(chatId, result.suggestion ?? null);
    }

    /*
     * Makes the chat and attaches it in one request. A host that predates `create` on `chat.attach`
     * ignores it and refuses a chat it does not have yet, which is then made with `chat.create` first.
     * Null when the chat was closed or opened again before that attach: an opening still there attaches itself.
     */
    private async openOnHost(chatId: string, entry: Mounted, since: number | undefined): Promise<ChatRequestMap['chat.attach']['result'] | null> {
        const read = { chatId, historyLimit: HISTORY_PAGE, ...(since === undefined ? {} : { since }) };

        if (entry.observerOnly) {
            return this.transport.request('chat.attach', read);
        }

        const create = {
            provider: entry.provider,
            account: entry.account,
            cwd: entry.cwd,
            resume: entry.resume,
            selection: entry.selection,
            runtimeMode: entry.runtimeMode
        };

        try {
            return await this.transport.request('chat.attach', { ...read, create });
        } catch (e) {
            if (errorCode(e) !== 'chat-not-found') {
                throw e;
            }
        }

        if (this.mounted.get(chatId) !== entry) {
            return null;
        }

        await this.transport.request('chat.create', { chatId, ...create });

        if (this.mounted.get(chatId) !== entry) {
            return null;
        }

        return this.transport.request('chat.attach', read);
    }

    private sequence(chatId: string): number | undefined {
        if (!this.sink.historyIdentity) {
            return this.mounted.get(chatId)?.seq;
        }

        const identity = this.sink.historyIdentity(chatId);

        return identity === undefined ? undefined : this.checkpoints.get(identity);
    }

    private rememberSequence(chatId: string, seq: number | undefined): void {
        const entry = this.mounted.get(chatId);

        if (entry) {
            entry.seq = seq;
        }

        const identity = this.sink.historyIdentity?.(chatId);

        if (identity !== undefined) {
            if (seq === undefined) {
                this.checkpoints.delete(identity);
            } else {
                this.checkpoints.set(identity, seq);
            }
        }
    }

    private sendPreferences(): void {
        if (this.preferences === null) {
            return;
        }

        void this.transport.request('chat.setPreferences', this.preferences).catch(() => undefined);
    }

    /* True once the link is open again, false when it stays down past `SEND_AGAIN_WITHIN_MS`, so a composer is not left waiting. */
    private linkBack(): Promise<boolean> {
        if (this.transport.status === 'open') {
            return Promise.resolve(true);
        }

        return new Promise((resolve) => {
            const done = (back: boolean): void => {
                clearTimeout(timer);
                stop();
                resolve(back);
            };
            const timer = setTimeout(() => done(false), SEND_AGAIN_WITHIN_MS);
            const stop = this.transport.subscribeStatus((status) => {
                if (status === 'open') {
                    done(true);
                }
            });
        });
    }

    private onStatus(status: ChatTransportStatus): void {
        if (status === 'open') {
            this.sendPreferences();
            void this.loadProviders();
            void this.loadStatuses();
            void this.mounted.reattachAll((chatId) => this.attach(chatId));

            return;
        }

        this.mounted.detachAll();
    }
}
