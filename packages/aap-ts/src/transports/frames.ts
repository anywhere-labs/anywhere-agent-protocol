import { AapError, type RpcErrorShape } from "../errors.js";
import { dispatchStream, dispatchUnary, type AapHandler, type AapTransportClient, type CallOptions } from "../protocol.js";

export type ClientFrame =
  | { t: "req"; id: string; method: string; params: Record<string, unknown> }
  | { t: "sub"; id: string; method: string; params: Record<string, unknown> }
  | { t: "cancel"; id: string };

export type AgentFrame =
  | { t: "res"; id: string; ok: true; result: unknown }
  | { t: "res"; id: string; ok: false; error: RpcErrorShape }
  | { t: "ev"; id: string; data: unknown }
  | { t: "end"; id: string; error?: RpcErrorShape };

export interface FramePeer {
  /**
   * Sends a serialized frame. Returns `false` if the underlying transport buffer is experiencing backpressure,
   * in which case the server's CoalescingOutbox holds and coalesces subsequent replaceable events until `onDrain`.
   */
  send(frame: ClientFrame | AgentFrame): boolean;
  onFrame(listener: (frame: ClientFrame | AgentFrame) => void): void;
  onDrain?(listener: () => void): void;
  onClose(listener: () => void): void;
  close(): Promise<void>;
}

/**
 * Computes a coalescing key for replaceable AAP WatchEvents so slow consumers overwrite stale frames by ID
 * instead of queuing unbounded obsolete item updates in memory.
 */
function eventCoalesceKey(data: unknown): string | null {
  if (!data || typeof data !== "object") return null;
  const ev = data as Record<string, unknown>;
  switch (ev.type) {
    case "item_upsert": {
      const item = ev.item as Record<string, unknown> | undefined;
      if (typeof ev.turn_id === "string" && item && typeof item.id === "string") {
        return `item:${ev.turn_id}:${item.id}`;
      }
      return null;
    }
    case "turn_upsert": {
      const turn = ev.turn as Record<string, unknown> | undefined;
      return turn && typeof turn.id === "string" ? `turn:${turn.id}` : null;
    }
    case "session_upsert": {
      const session = ev.session as Record<string, unknown> | undefined;
      return session && typeof session.id === "string" ? `session:${session.id}` : "session";
    }
    case "interactions_upsert":
      return "interactions";
    case "queued_upsert":
      return "queued";
    case "slot_summary_upsert": {
      const slot = ev.slot as Record<string, unknown> | undefined;
      return slot && typeof slot.id === "string" ? `slot_summary:${slot.id}` : null;
    }
    default:
      return null;
  }
}

class SubscriptionCoalescingOutbox {
  private readonly queue: { key: string | null; frame: AgentFrame }[] = [];
  private readonly indexByKey = new Map<string, number>();

  constructor(private readonly maxBufferedFrames = 1024) {}

  get size(): number {
    return this.queue.length;
  }

  enqueueEvent(subId: string, data: unknown): boolean {
    const key = eventCoalesceKey(data);
    const frame: AgentFrame = { t: "ev", id: subId, data };
    if (key !== null) {
      const existingIdx = this.indexByKey.get(key);
      if (existingIdx !== undefined) {
        this.queue[existingIdx] = { key, frame };
        return true;
      }
    }
    if (this.queue.length >= this.maxBufferedFrames) {
      return false;
    }
    const idx = this.queue.length;
    this.queue.push({ key, frame });
    if (key !== null) this.indexByKey.set(key, idx);
    return true;
  }

  drain(send: (frame: AgentFrame) => boolean): boolean {
    while (this.queue.length > 0) {
      const head = this.queue.shift()!;
      // Rebuild index map after shifting
      this.indexByKey.clear();
      for (let i = 0; i < this.queue.length; i++) {
        const k = this.queue[i]!.key;
        if (k !== null) this.indexByKey.set(k, i);
      }
      const ok = send(head.frame);
      if (!ok) return false;
    }
    return true;
  }

  clear(): void {
    this.queue.length = 0;
    this.indexByKey.clear();
  }
}

export class MultiplexedFrameServer {
  private readonly inFlight = new Map<string, AbortController>();
  private readonly subOutboxes = new Map<string, SubscriptionCoalescingOutbox>();
  private backpressured = false;
  private closed = false;

  constructor(
    private readonly peer: FramePeer,
    private readonly handler: AapHandler,
    private readonly options?: { maxCoalescedFramesPerSub?: number },
  ) {
    this.peer.onFrame((raw) => {
      if (!raw || typeof raw !== "object" || !("t" in raw)) return;
      const frame = raw as ClientFrame;
      if (frame.t === "req") {
        void this.handleReq(frame);
      } else if (frame.t === "sub") {
        void this.handleSub(frame);
      } else if (frame.t === "cancel") {
        this.handleCancel(frame.id);
      }
    });

    this.peer.onDrain?.(() => {
      this.backpressured = false;
      this.flushSubOutboxes();
    });

    this.peer.onClose(() => {
      this.cancelAll();
    });
  }

  private sendAgentFrame(frame: AgentFrame): boolean {
    if (this.closed) return true;
    const ok = this.peer.send(frame);
    if (!ok) this.backpressured = true;
    return ok;
  }

  private flushSubOutboxes(): void {
    for (const [, outbox] of this.subOutboxes) {
      if (!outbox.drain((f) => this.sendAgentFrame(f))) {
        return;
      }
    }
  }

  private async handleReq(frame: Extract<ClientFrame, { t: "req" }>): Promise<void> {
    const ac = new AbortController();
    this.inFlight.set(frame.id, ac);
    try {
      const result = await dispatchUnary(this.handler, frame.method, frame.params ?? {}, { signal: ac.signal });
      if (!ac.signal.aborted && !this.closed) {
        this.sendAgentFrame({ t: "res", id: frame.id, ok: true, result });
      }
    } catch (err) {
      if (!ac.signal.aborted && !this.closed) {
        const aapErr = AapError.fromUnknown(err);
        this.sendAgentFrame({ t: "res", id: frame.id, ok: false, error: aapErr.toJSON() });
      }
    } finally {
      this.inFlight.delete(frame.id);
    }
  }

  private async handleSub(frame: Extract<ClientFrame, { t: "sub" }>): Promise<void> {
    const ac = new AbortController();
    const outbox = new SubscriptionCoalescingOutbox(this.options?.maxCoalescedFramesPerSub ?? 1024);
    this.inFlight.set(frame.id, ac);
    this.subOutboxes.set(frame.id, outbox);

    try {
      const iterable = dispatchStream(this.handler, frame.method, frame.params ?? {}, { signal: ac.signal });
      for await (const item of iterable) {
        if (ac.signal.aborted || this.closed) break;
        // Snapshot frames always flush before coalescing; replaceable upserts coalesce while backpressured
        const isSnapshot =
          item !== null &&
          typeof item === "object" &&
          (((item as Record<string, unknown>).type === "snapshot") ||
            ((item as Record<string, unknown>).type === "slot_snapshot"));

        if (isSnapshot) {
          outbox.clear();
          this.sendAgentFrame({ t: "ev", id: frame.id, data: item });
        } else if (this.backpressured || outbox.size > 0) {
          const accepted = outbox.enqueueEvent(frame.id, item);
          if (!accepted) {
            ac.abort();
            outbox.clear();
            this.sendAgentFrame({
              t: "end",
              id: frame.id,
              error: new AapError("internal", "slow_consumer", { retryable: true }).toJSON(),
            });
            return;
          }
        } else {
          this.sendAgentFrame({ t: "ev", id: frame.id, data: item });
        }
      }
      if (!ac.signal.aborted && !this.closed) {
        outbox.drain((f) => this.sendAgentFrame(f));
        this.sendAgentFrame({ t: "end", id: frame.id });
      }
    } catch (err) {
      if (!ac.signal.aborted && !this.closed) {
        const aapErr = AapError.fromUnknown(err);
        this.sendAgentFrame({ t: "end", id: frame.id, error: aapErr.toJSON() });
      }
    } finally {
      this.inFlight.delete(frame.id);
      this.subOutboxes.delete(frame.id);
    }
  }

  private handleCancel(id: string): void {
    // Idempotent no-op if unknown or already finished
    const ac = this.inFlight.get(id);
    if (!ac) return;
    this.inFlight.delete(id);
    this.subOutboxes.delete(id);
    ac.abort();
  }

  cancelAll(): void {
    this.closed = true;
    for (const ac of this.inFlight.values()) {
      ac.abort();
    }
    this.inFlight.clear();
    this.subOutboxes.clear();
  }

  async close(): Promise<void> {
    this.cancelAll();
    await this.peer.close();
  }
}

export class MultiplexedFrameClient implements AapTransportClient {
  private nextId = 1;
  private closed = false;

  private readonly pendingReq = new Map<
    string,
    { resolve: (val: unknown) => void; reject: (err: Error) => void; cleanupAbort?: () => void }
  >();

  private readonly activeSubs = new Map<
    string,
    {
      push: (val: unknown) => void;
      end: (err?: Error) => void;
    }
  >();

  constructor(private readonly peer: FramePeer) {
    this.peer.onFrame((raw) => {
      if (!raw || typeof raw !== "object" || !("t" in raw)) return;
      const frame = raw as AgentFrame;
      if (frame.t === "res") {
        const entry = this.pendingReq.get(frame.id);
        // Silently ignore in-flight frames for cancelled/unknown IDs
        if (!entry) return;
        this.pendingReq.delete(frame.id);
        entry.cleanupAbort?.();
        if (frame.ok) {
          entry.resolve(frame.result);
        } else {
          entry.reject(AapError.fromShape(frame.error));
        }
      } else if (frame.t === "ev") {
        const sub = this.activeSubs.get(frame.id);
        if (!sub) return; // Silently drop in-flight frames after cancel
        sub.push(frame.data);
      } else if (frame.t === "end") {
        const sub = this.activeSubs.get(frame.id);
        if (!sub) return;
        this.activeSubs.delete(frame.id);
        sub.end(frame.error ? AapError.fromShape(frame.error) : undefined);
      }
    });

    this.peer.onClose(() => {
      this.closed = true;
      const err = new AapError("internal", "Transport connection closed", { retryable: true });
      for (const [, req] of this.pendingReq) {
        req.cleanupAbort?.();
        req.reject(err);
      }
      this.pendingReq.clear();
      for (const [, sub] of this.activeSubs) {
        sub.end(err);
      }
      this.activeSubs.clear();
    });
  }

  private allocateId(): string {
    // Strictly monotonic, never reused on the same connection
    const id = String(this.nextId);
    this.nextId += 1;
    return id;
  }

  unary<TRes>(method: string, params: Record<string, unknown>, options?: CallOptions): Promise<TRes> {
    if (this.closed) {
      return Promise.reject(new AapError("internal", "Transport connection is closed", { retryable: true }));
    }
    if (options?.signal?.aborted) {
      return Promise.reject(new AapError("cancelled", "Request aborted before send"));
    }

    const id = this.allocateId();
    return new Promise<TRes>((resolve, reject) => {
      let onAbort: (() => void) | undefined;
      if (options?.signal) {
        onAbort = () => {
          if (this.pendingReq.delete(id)) {
            this.peer.send({ t: "cancel", id });
            reject(new AapError("cancelled", "Request cancelled by caller"));
          }
        };
        options.signal.addEventListener("abort", onAbort, { once: true });
      }

      this.pendingReq.set(id, {
        resolve: resolve as (val: unknown) => void,
        reject,
        cleanupAbort:
          options?.signal && onAbort ? () => options.signal!.removeEventListener("abort", onAbort!) : undefined,
      });

      this.peer.send({ t: "req", id, method, params });
    });
  }

  stream<TEv>(method: string, params: Record<string, unknown>, options?: CallOptions): AsyncIterable<TEv> {
    if (this.closed) {
      throw new AapError("internal", "Transport connection is closed", { retryable: true });
    }
    const id = this.allocateId();
    const buffer: TEv[] = [];
    let waiter: ((res: IteratorResult<TEv>) => void) | null = null;
    let waiterReject: ((err: Error) => void) | null = null;
    let finished = false;
    let terminalError: Error | undefined;
    let started = false;

    const sendCancel = () => {
      if (this.activeSubs.delete(id)) {
        if (!this.closed) {
          this.peer.send({ t: "cancel", id });
        }
      }
      finished = true;
      if (waiter) {
        const w = waiter;
        waiter = null;
        waiterReject = null;
        w({ value: undefined as unknown as TEv, done: true });
      }
    };

    if (options?.signal) {
      if (options.signal.aborted) {
        finished = true;
      } else {
        options.signal.addEventListener("abort", sendCancel, { once: true });
      }
    }

    const startIfNeeded = () => {
      if (started || finished) return;
      started = true;
      this.activeSubs.set(id, {
        push: (val) => {
          if (finished) return;
          if (waiter) {
            const w = waiter;
            waiter = null;
            waiterReject = null;
            w({ value: val as TEv, done: false });
          } else {
            buffer.push(val as TEv);
          }
        },
        end: (err) => {
          finished = true;
          terminalError = err;
          if (waiter) {
            const w = waiter;
            const wr = waiterReject;
            waiter = null;
            waiterReject = null;
            if (err && wr) {
              wr(err);
            } else {
              w({ value: undefined as unknown as TEv, done: true });
            }
          }
        },
      });
      this.peer.send({ t: "sub", id, method, params });
    };

    return {
      [Symbol.asyncIterator](): AsyncIterator<TEv> {
        startIfNeeded();
        return {
          next(): Promise<IteratorResult<TEv>> {
            if (buffer.length > 0) {
              return Promise.resolve({ value: buffer.shift()!, done: false });
            }
            if (terminalError) {
              const err = terminalError;
              terminalError = undefined;
              return Promise.reject(err);
            }
            if (finished) {
              return Promise.resolve({ value: undefined as unknown as TEv, done: true });
            }
            return new Promise<IteratorResult<TEv>>((resolve, reject) => {
              waiter = resolve;
              waiterReject = reject;
            });
          },
          return(): Promise<IteratorResult<TEv>> {
            sendCancel();
            return Promise.resolve({ value: undefined as unknown as TEv, done: true });
          },
        };
      },
    };
  }

  async close(): Promise<void> {
    this.closed = true;
    await this.peer.close();
  }
}
