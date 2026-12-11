import { systemClock, type Clock } from '../clock.ts';
import { errorText } from '../error-text.ts';
import type { OutboxEntryOf, OutboxStore, OutboxWorkShape } from './outbox.ts';

/* How long a failed entry waits before each next attempt; one more failure than there are delays parks it. */
export const RETRY_DELAYS_MS: readonly number[] = [1_000, 5_000, 30_000];

/*
 * `wait` keeps the entry without counting an attempt. The work cannot happen yet (a chat is still in
 * its turn) and runs again once `wake` names its target, never on a clock.
 */
export type OutboxOutcome = void | 'wait';

export type OutboxHandlers<Work extends OutboxWorkShape> = {
    [K in Work['kind']]: (entry: Extract<OutboxEntryOf<Work>, { kind: K }>) => Promise<OutboxOutcome>;
};

interface OutboxWorkerOptions<Work extends OutboxWorkShape> {
    store: OutboxStore<Work>;
    /* Handlers known at construction; the others come through `handle`. */
    handlers?: Partial<OutboxHandlers<Work>>;
    /* Every kind the host owes. `start` throws naming the kinds that still have no handler, instead of an entry failing later. */
    kinds?: readonly Work['kind'][];
    /* How often a failed entry of a kind is tried again before it is given up on; `RETRY_DELAYS_MS` has the waits. Zero gives up at the first failure. */
    retries?: Partial<Record<Work['kind'], number>>;
    clock?: Clock;
    /* An entry that failed every attempt and is given up on (and logged); the work it stood for is not done. */
    onParked?: (entry: OutboxEntryOf<Work>, error: unknown) => void;
}

/*
 * Works the outbox off, oldest first and one entry at a time per target, so two pieces of work
 * about one node never overlap while nodes beside it do not wait on each other. A handler is
 * idempotent, since a restart between the work and the removal of its file runs it again.
 */
export class OutboxWorker<Work extends OutboxWorkShape> {
    private readonly store: OutboxStore<Work>;
    private readonly handlers: Partial<OutboxHandlers<Work>>;
    private readonly kinds: readonly Work['kind'][];
    private readonly retries: Partial<Record<Work['kind'], number>>;
    private readonly clock: Clock;
    private readonly parkedListeners: Array<(entry: OutboxEntryOf<Work>, error: unknown) => void> = [];
    private readonly running = new Set<string>();
    // Entries that said `wait`, until their target is woken; in memory only, so a restart looks again.
    private readonly waiting = new Map<string, Set<string>>();
    // A wake only has to outlive the handler that is still deciding whether to wait.
    private readonly woken = new Set<string>();
    private wakeScheduled = false;
    private timer: unknown = null;
    private started = false;
    private waiters: Array<() => void> = [];

    constructor(options: OutboxWorkerOptions<Work>) {
        this.store = options.store;
        this.handlers = { ...options.handlers };
        this.kinds = options.kinds ?? [];
        this.retries = options.retries ?? {};
        this.clock = options.clock ?? systemClock;

        if (options.onParked) {
            this.parkedListeners.push(options.onParked);
        }
    }

    /* Takes up the work of one kind. A kind is handled once, so two features cannot both think they own it. */
    handle<K extends Work['kind']>(kind: K, handler: OutboxHandlers<Work>[K]): void {
        if (this.handlers[kind] !== undefined) {
            throw new Error(`The outbox already has a handler for ${kind}`);
        }

        this.handlers[kind] = handler;
    }

    /* Hears every entry that is given up on, beside the others that do. */
    onParked(listener: (entry: OutboxEntryOf<Work>, error: unknown) => void): void {
        this.parkedListeners.push(listener);
    }

    start(): void {
        const missing = this.kinds.filter((kind) => this.handlers[kind] === undefined);

        if (missing.length > 0) {
            throw new Error(`The outbox has no handler for: ${missing.join(', ')}`);
        }

        this.started = true;
        this.drain();
    }

    stop(): void {
        this.started = false;

        if (this.timer !== null) {
            this.clock.clearTimeout(this.timer);
            this.timer = null;
        }

        this.notifySettled();
    }

    /* Owes a piece of work and starts on it; resolves once the entry is on disk, not once it is done. */
    async enqueue(projectId: string, target: string, work: Work, notBefore?: number): Promise<void> {
        const now = this.clock.now();
        await this.store.put(projectId, target, work, now, notBefore ?? now);
        this.drain();
    }

    /*
     * Something about this target changed (a chat ended its turn), so whatever waited on it looks again.
     * Deferred, so it never runs inside the broadcast of the chat that said so.
     */
    wake(target: string): void {
        if (this.running.has(target)) {
            this.woken.add(target);
        }

        const waiting = this.waiting.get(target);

        if (!waiting) {
            return;
        }

        this.waiting.delete(target);

        // Reopening a project can wake every chat in one broadcast.
        if (!this.wakeScheduled && [...waiting].some((id) => this.store.has(id))) {
            this.wakeScheduled = true;
            queueMicrotask(() => {
                this.wakeScheduled = false;
                this.drain();
            });
        }
    }

    /* Resolves once nothing is running and nothing is due; an entry waiting out a retry or a wake does not count. */
    settled(): Promise<void> {
        if (this.isSettled()) {
            return Promise.resolve();
        }

        return new Promise((resolve) => {
            this.waiters.push(resolve);
        });
    }

    private drain(): void {
        if (!this.started) {
            this.notifySettled();

            return;
        }

        // Pruning can discard waiting entries without a final wake of their targets.
        for (const [target, waiting] of this.waiting) {
            for (const id of waiting) {
                if (!this.store.has(id)) {
                    waiting.delete(id);
                }
            }

            if (waiting.size === 0) {
                this.waiting.delete(target);
            }
        }

        const now = this.clock.now();
        const busy = new Set(this.running);
        let nextDue: number | null = null;

        const dueAt = (at: number): void => {
            nextDue = nextDue === null ? at : Math.min(nextDue, at);
        };

        for (const entry of this.store.list()) {
            // A waiting entry holds no lane. The resume of a chat must not queue behind a wake that waits for it.
            if (busy.has(entry.target) || this.waiting.get(entry.target)?.has(entry.id)) {
                continue;
            }

            // Nor does work due at a later time, which nothing owed before it has to wait for.
            if (entry.attempts === 0 && entry.notBefore > now) {
                dueAt(entry.notBefore);

                continue;
            }

            const lanes = this.store.lanesOf(entry);

            // Oldest first per target. A younger entry never overtakes one that waits out a retry.
            for (const lane of lanes) {
                busy.add(lane);
            }

            // The other lanes only wait for work that is running; work that is only owed there is what ending takes away.
            if (lanes.some((lane) => lane !== entry.target && this.running.has(lane))) {
                continue;
            }

            if (entry.notBefore > now) {
                dueAt(entry.notBefore);

                continue;
            }

            void this.run(entry);
        }

        this.schedule(nextDue, now);
        this.notifySettled();
    }

    private async run(entry: OutboxEntryOf<Work>): Promise<void> {
        const lanes = this.store.lanesOf(entry);

        for (const lane of lanes) {
            this.running.add(lane);
        }

        try {
            const handler = this.handlers[entry.kind as Work['kind']] as ((entry: OutboxEntryOf<Work>) => Promise<OutboxOutcome>) | undefined;

            if (handler === undefined) {
                throw new Error(`The outbox has no handler for ${entry.kind}`);
            }

            const outcome = await handler(entry);

            if (outcome === 'wait') {
                if (!this.woken.has(entry.target) && this.store.has(entry.id)) {
                    const waiting = this.waiting.get(entry.target) ?? new Set<string>();
                    waiting.add(entry.id);
                    this.waiting.set(entry.target, waiting);
                }

                return;
            }

            await this.store.remove(entry.id);
        } catch (e) {
            await this.failed(entry, e).catch((error: unknown) => console.error(`The outbox could not record a failed ${entry.kind}:`, errorText(error)));
        } finally {
            for (const lane of lanes) {
                this.running.delete(lane);
                this.woken.delete(lane);
            }

            this.drain();
        }
    }

    private async failed(entry: OutboxEntryOf<Work>, error: unknown): Promise<void> {
        const retries = this.retries[entry.kind as Work['kind']] ?? RETRY_DELAYS_MS.length;
        const delay = entry.attempts < retries ? RETRY_DELAYS_MS[Math.min(entry.attempts, RETRY_DELAYS_MS.length - 1)] : undefined;

        if (delay === undefined) {
            await this.store.remove(entry.id);
            console.error(`Gave up on ${entry.kind} for ${entry.target}:`, errorText(error));

            for (const listener of this.parkedListeners) {
                listener(entry, error);
            }

            return;
        }

        await this.store.update({ ...entry, attempts: entry.attempts + 1, notBefore: this.clock.now() + delay });
    }

    private schedule(nextDue: number | null, now: number): void {
        if (this.timer !== null) {
            this.clock.clearTimeout(this.timer);
            this.timer = null;
        }

        if (nextDue !== null) {
            this.timer = this.clock.setTimeout(
                () => {
                    this.timer = null;
                    this.drain();
                },
                Math.max(0, nextDue - now)
            );
        }
    }

    private isSettled(): boolean {
        const now = this.clock.now();

        return (
            this.running.size === 0 &&
            (!this.started || !this.store.list().some((entry) => entry.notBefore <= now && !this.waiting.get(entry.target)?.has(entry.id)))
        );
    }

    private notifySettled(): void {
        if (this.waiters.length === 0 || !this.isSettled()) {
            return;
        }

        const waiting = this.waiters;
        this.waiters = [];

        for (const resolve of waiting) {
            resolve();
        }
    }
}
