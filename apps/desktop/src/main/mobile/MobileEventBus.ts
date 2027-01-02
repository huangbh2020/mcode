/**
 * MobileEventBus — a multi-subscriber fan-out for {@link RuntimeEvent}.
 *
 * The renderer receives events through a single `sendToRenderer` call inside
 * `RuntimeManager.emit`. Mobile clients (one or more phones over SSE) need the
 * same events, so `RuntimeManager.emit` also calls {@link broadcast} here, and
 * each connected SSE client registers a subscriber via {@link subscribe}.
 *
 * The bus deliberately keeps no buffer: a subscriber that isn't connected (or
 * is mid-reconnect) simply misses the live `text.delta` frames. On reconnect
 * the mobile client re-fetches the session message snapshot via RPC to recover
 * the fully-aggregated state — cheaper and simpler than replaying a ring buffer.
 */
import type { AutomationEventMessage, BotEventMessage } from "@contracts/ipc";
import type { RuntimeEvent } from "@contracts/runtime";

type Subscriber = (e: RuntimeEvent) => void;
type BotSubscriber = (msg: BotEventMessage) => void;
type AutomationSubscriber = (msg: AutomationEventMessage) => void;

export class MobileEventBus {
  private subscribers = new Set<Subscriber>();
  private botSubscribers = new Set<BotSubscriber>();
  private automationSubscribers = new Set<AutomationSubscriber>();

  /** Register a subscriber. Returns an unsubscribe function. */
  subscribe(fn: Subscriber): () => void {
    this.subscribers.add(fn);
    return () => {
      this.subscribers.delete(fn);
    };
  }

  /** Register a Bot push-event subscriber (`bot:event`). Returns an unsubscribe function. */
  subscribeBot(fn: BotSubscriber): () => void {
    this.botSubscribers.add(fn);
    return () => {
      this.botSubscribers.delete(fn);
    };
  }

  /** Register an Automation push-event subscriber (`automation:event`). Returns an unsubscribe function. */
  subscribeAutomation(fn: AutomationSubscriber): () => void {
    this.automationSubscribers.add(fn);
    return () => {
      this.automationSubscribers.delete(fn);
    };
  }

  /** Fan an event out to every current subscriber. Subscriber errors are
   *  swallowed — one dead client must not disrupt the others or the stream. */
  broadcast(e: RuntimeEvent): void {
    for (const fn of this.subscribers) {
      try {
        fn(e);
      } catch {
        // ignore — a throwing subscriber is dropped for this event only
      }
    }
  }

  /** Fan a Bot lifecycle/files/items/channel/needs-you event out to every
   *  connected SSE client. */
  broadcastBot(msg: BotEventMessage): void {
    for (const fn of this.botSubscribers) {
      try {
        fn(msg);
      } catch {
        // ignore — a throwing subscriber is dropped for this event only
      }
    }
  }

  /** Fan an Automation lifecycle/run-status event out to every connected SSE client. */
  broadcastAutomation(msg: AutomationEventMessage): void {
    for (const fn of this.automationSubscribers) {
      try {
        fn(msg);
      } catch {
        // ignore — a throwing subscriber is dropped for this event only
      }
    }
  }

  /** Number of currently-subscribed clients (for diagnostics / UI). */
  get size(): number {
    return this.subscribers.size;
  }

  /** Number of currently-subscribed Bot event clients. */
  get botSize(): number {
    return this.botSubscribers.size;
  }

  /** Number of currently-subscribed Automation event clients. */
  get automationSize(): number {
    return this.automationSubscribers.size;
  }
}

/** Process-wide singleton. RuntimeManager.emit broadcasts into it; the HTTP
 *  server's SSE handler subscribes per connection. */
export const mobileEventBus = new MobileEventBus();
