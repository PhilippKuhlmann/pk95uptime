import type { DeletedEvent, MonitorSummary } from '../shared/api.ts';

export type BusEvent =
  | { event: 'monitor'; data: MonitorSummary }
  | { event: 'deleted'; data: DeletedEvent }
  | { event: 'ping'; data: Record<string, never> };

type Subscriber = {
  onEvent: (event: BusEvent) => void;
  onClose: () => void;
};

/** In-process fan-out to the open SSE connections. */
export class EventBus {
  private readonly subscribers = new Set<Subscriber>();

  get size(): number {
    return this.subscribers.size;
  }

  subscribe(onEvent: Subscriber['onEvent'], onClose: Subscriber['onClose']): () => void {
    const subscriber: Subscriber = { onEvent, onClose };
    this.subscribers.add(subscriber);
    return () => this.subscribers.delete(subscriber);
  }

  publish(event: BusEvent): void {
    for (const subscriber of this.subscribers) {
      try {
        subscriber.onEvent(event);
      } catch {
        // One broken connection must not stop delivery to the others.
      }
    }
  }

  /** Ends all streams, so that the HTTP server can shut down. */
  closeAll(): void {
    for (const subscriber of this.subscribers) subscriber.onClose();
    this.subscribers.clear();
  }
}
