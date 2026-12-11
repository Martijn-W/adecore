/*
 * The clients listening to one part of a host. A client is one sink at a time; a client that
 * connects again replaces the one before it.
 */
export class ClientSinks<TEvent> {
    private readonly sinks = new Map<string, { sink: (event: TEvent) => void }>();
    private readonly onRelease: ((clientId: string) => void) | null;

    /* What else a client leaves behind, for the parts that keep more than a sink per client. */
    constructor(onRelease: ((clientId: string) => void) | null = null) {
        this.onRelease = onRelease;
    }

    subscribe(clientId: string, sink: (event: TEvent) => void): () => void {
        const subscription = { sink };
        this.sinks.set(clientId, subscription);

        return () => {
            // A client that subscribes again before it unsubscribes keeps its newer sink.
            if (this.sinks.get(clientId) !== subscription) {
                return;
            }

            this.sinks.delete(clientId);
            this.onRelease?.(clientId);
        };
    }

    emit(event: TEvent): void {
        for (const { sink } of this.sinks.values()) {
            sink(event);
        }
    }

    to(clientId: string, event: TEvent): void {
        this.sinks.get(clientId)?.sink(event);
    }

    clientIds(): string[] {
        return [...this.sinks.keys()];
    }
}

/* The clients of a part that hear its events only after they asked for them with `<area>.watch`. */
export class WatchedSinks<TEvent> {
    private readonly sinks = new ClientSinks<TEvent>((clientId) => this.unwatch(clientId));
    private readonly watching = new Set<string>();

    subscribe(clientId: string, sink: (event: TEvent) => void): () => void {
        return this.sinks.subscribe(clientId, sink);
    }

    watch(clientId: string): void {
        this.watching.add(clientId);
    }

    unwatch(clientId: string): void {
        this.watching.delete(clientId);
    }

    emit(event: TEvent): void {
        for (const clientId of this.watching) {
            this.sinks.to(clientId, event);
        }
    }
}
