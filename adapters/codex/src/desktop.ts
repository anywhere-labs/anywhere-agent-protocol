import { createHmac } from "node:crypto";
import WebSocket from "ws";
import { AapError } from "@anywhere-labs/aap";
import { DEFAULT_HYDRATE_TURNS } from "./pagination.js";
import {
  CodexRpc,
  type CodexRpcLike,
  type CodexRpcRequestOptions,
  type NotificationHandler,
  type ServerRequestHandler,
} from "./rpc.js";

export interface CodexBridgeEndpoint {
  port: number;
  key: string;
}

export interface ConnectBridgeOptions {
  /** Stable per-adapter instance ID so reconnects replace only this adapter's stale stream. */
  instance?: string;
  /** Override WebSocket ping interval in ms (defaults to `DEFAULT_WS_PING_INTERVAL_MS`). */
  wsPingIntervalMs?: number;
  /** Override WebSocket pong deadline in ms (defaults to `DEFAULT_WS_PONG_TIMEOUT_MS`). */
  wsPongTimeoutMs?: number;
}

export interface CodexDesktopOptions {
  /** Resolve on each connection so a restarted bridge can rotate its endpoint. */
  endpoint: () => Promise<CodexBridgeEndpoint | undefined> | CodexBridgeEndpoint | undefined;
  /** Self-managed server only. Zero disables idle release. */
  idleMs?: number;
}

export interface DesktopRouterOptions {
  idleMs?: number;
  /** Per-request ceiling for read-only calls over the desktop bridge before failing over to managed. */
  desktopReadTimeoutMs?: number;
  /** Per-RPC ceiling when probing/following loaded desktop threads. */
  desktopFollowTimeoutMs?: number;
  /** Short cooldown after evicting a stalled desktop connection so parallel requests fail over immediately. */
  desktopCooldownMs?: number;
  /** Backoff schedule for proactive desktop bridge attach/reconnect while `watchDesktop()` is active. */
  desktopReconnectDelaysMs?: readonly number[];
}

export const DEFAULT_DESKTOP_READ_TIMEOUT_MS = 10_000;
export const DEFAULT_DESKTOP_FOLLOW_TIMEOUT_MS = 4_000;
export const DEFAULT_DESKTOP_COOLDOWN_MS = 3_000;
const DEFAULT_DESKTOP_RECONNECT_DELAYS_MS = [2_000, 4_000, 8_000, 15_000] as const;
const MAX_LOADED_LIST_PAGES = 20;

/** Side-effect-free RPCs that can safely fail over from a dead/wedged desktop channel to `managed`. */
const READ_ONLY_FAILOVER_METHODS = new Set([
  "thread/list",
  "thread/read",
  "thread/turns/list",
  "model/list",
  "permissionProfile/list",
  "getAuthStatus",
  "skills/list",
  "collaborationMode/list",
  "thread/goal/get",
  "thread/queue/list",
  "thread/backgroundTerminals/list",
]);

/**
 * Thread-scoped metadata notifications allowed through from `desktop` even before AA has resumed/owned
 * the thread, provided no other connection currently owns that thread.
 */
const UNOWNED_DESKTOP_META_METHODS = new Set([
  "thread/name/updated",
  "thread/status/changed",
  "thread/archived",
  "thread/unarchived",
  "thread/closed",
]);

export async function connectBridge(
  { port, key }: CodexBridgeEndpoint,
  opts?: ConnectBridgeOptions,
): Promise<CodexRpc> {
  if (!Number.isInteger(port) || port < 1 || port > 65535 || !key || key.length < 32) {
    throw new Error("Invalid Codex bridge endpoint");
  }
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = {};
    if (opts?.instance) headers["X-AA-Client-Instance"] = opts.instance;
    const socket = new WebSocket(`ws://127.0.0.1:${port}/aa/app-server`, {
      handshakeTimeout: 2500,
      maxPayload: 64 << 20,
      perMessageDeflate: false,
      ...(Object.keys(headers).length > 0 ? { headers } : {}),
    });
    function fail(err?: unknown) {
      clearTimeout(timer);
      socket.terminate();
      const detail = err instanceof Error && err.message ? `: ${err.message}` : "";
      reject(new Error(`Codex desktop unavailable or bridge authentication failed${detail}`));
    }
    const timer = setTimeout(() => fail(), 3000);
    socket.on("error", (err) => fail(err)).once("close", () => fail());
    socket.once("message", (data) => {
      try {
        const { nonce } = JSON.parse(data.toString());
        if (typeof nonce !== "string" || nonce.length < 32 || nonce.length > 256) return fail();
        const proof = (role: string) => createHmac("sha256", key).update(role + ":" + nonce).digest("hex");
        socket.once("message", (reply) => {
          try {
            if (JSON.parse(reply.toString()).proof !== proof("server")) return fail();
            clearTimeout(timer);
            socket.removeAllListeners("error");
            socket.removeAllListeners("close");
            resolve(
              new CodexRpc(
                {
                  ...(opts?.wsPingIntervalMs !== undefined ? { wsPingIntervalMs: opts.wsPingIntervalMs } : {}),
                  ...(opts?.wsPongTimeoutMs !== undefined ? { wsPongTimeoutMs: opts.wsPongTimeoutMs } : {}),
                },
                socket,
              ),
            );
          } catch (err) {
            fail(err);
          }
        });
        socket.send(proof("client"));
      } catch (err) {
        fail(err);
      }
    });
  });
}

type Source = "desktop" | "managed";
type Factory = () => Promise<CodexRpcLike | undefined> | CodexRpcLike | undefined;
type RouterFactories = { desktop?: Factory; managed: Factory };
interface Hooks {
  busy(id: string): boolean;
  lost?(id: string): void;
  locked(err: unknown): boolean;
}

function threadId(params: unknown): string | undefined {
  const p = params as { threadId?: string; turn?: { threadId?: string } } | undefined;
  return p?.threadId ?? p?.turn?.threadId;
}

function isRpcTimeoutError(err: unknown): boolean {
  return err instanceof AapError && (err.details as { reason?: unknown } | undefined)?.reason === "timeout";
}

function isThreadUnloadedError(err: unknown): boolean {
  const msg = (err instanceof Error ? err.message : String(err)).toLowerCase();
  if (msg.includes("no rollout found")) return false;
  return (
    msg.includes("thread not found") ||
    msg.includes("thread not loaded") ||
    msg.includes("session not found") ||
    msg.includes("thread is closed") ||
    msg.includes("thread closed")
  );
}

function isDesktopTransportError(rpc: CodexRpcLike, err: unknown): boolean {
  if (rpc.isClosed || isRpcTimeoutError(err)) return true;
  if (!(err instanceof AapError) || err.code !== "internal") return false;
  const msg = err.message.toLowerCase();
  return (
    msg.includes("desktop disconnected") ||
    msg.includes("desktop transport failed") ||
    msg.includes("desktop connection pong timed out") ||
    msg.includes("desktop ping failed") ||
    msg.includes("desktop delivery could not be confirmed") ||
    msg.includes("codex app-server is not running") ||
    msg.includes("codex thread disconnected")
  );
}

function raceWithAbort<T>(promise: Promise<T>, signal?: AbortSignal, label = "Codex request"): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) {
    return Promise.reject(new AapError("cancelled", `${label} was cancelled`, { retryable: true }));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      reject(new AapError("cancelled", `${label} was cancelled`, { retryable: true }));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (err) => {
        signal.removeEventListener("abort", onAbort);
        reject(err);
      },
    );
  });
}

/** A connection owns a thread only after start, fork or resume succeeds.
 * Only resume may retry across connections (on writer conflict or dead desktop transport),
 * read-only RPCs may fail over from a broken desktop channel to managed, and writes are never replayed. */
export class DesktopRouter implements CodexRpcLike {
  isClosed = false;
  readonly hasDesktop: boolean;
  private readonly listeners = new Set<NotificationHandler>();
  private readonly closes = new Set<(reason: string) => void>();
  private readonly desktopAttachListeners = new Set<() => void>();
  private handler?: ServerRequestHandler;
  private readonly owners = new Map<string, CodexRpcLike>();
  private readonly connections = new Map<Source, CodexRpcLike>();
  private readonly opening = new Map<Source, Promise<CodexRpcLike | undefined>>();
  private readonly following = new Map<string, Promise<unknown>>();
  private init: unknown;
  private pending = 0;
  private pendingManagedRecycle = false;
  private idle?: NodeJS.Timeout;
  private readonly idleMs: number;
  private readonly desktopReadTimeoutMs: number;
  private readonly desktopFollowTimeoutMs: number;
  private readonly desktopCooldownMs: number;
  private readonly desktopReconnectDelaysMs: readonly number[];
  private desktopCooldownUntil = 0;
  private desktopWatchers = 0;
  private desktopReconnectAttempt = 0;
  private desktopReconnectTimer?: NodeJS.Timeout;

  constructor(
    private factories: RouterFactories,
    private hooks: Hooks,
    idleOrOptions: number | DesktopRouterOptions = 60_000,
  ) {
    this.hasDesktop = Boolean(factories.desktop);
    const opts: DesktopRouterOptions = typeof idleOrOptions === "number" ? { idleMs: idleOrOptions } : idleOrOptions;
    this.idleMs = opts.idleMs ?? 60_000;
    this.desktopReadTimeoutMs = opts.desktopReadTimeoutMs ?? DEFAULT_DESKTOP_READ_TIMEOUT_MS;
    this.desktopFollowTimeoutMs = opts.desktopFollowTimeoutMs ?? DEFAULT_DESKTOP_FOLLOW_TIMEOUT_MS;
    this.desktopCooldownMs = opts.desktopCooldownMs ?? DEFAULT_DESKTOP_COOLDOWN_MS;
    this.desktopReconnectDelaysMs = opts.desktopReconnectDelaysMs ?? DEFAULT_DESKTOP_RECONNECT_DELAYS_MS;
  }

  onLost(fn: (id: string) => void) {
    const previous = this.hooks.lost;
    this.hooks.lost = (id) => {
      previous?.(id);
      fn(id);
    };
  }
  onClose(fn: (reason: string) => void) {
    this.closes.add(fn);
  }
  onNotification(fn: NotificationHandler) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }
  onDesktopAttached(fn: () => void): () => void {
    this.desktopAttachListeners.add(fn);
    return () => this.desktopAttachListeners.delete(fn);
  }
  setServerRequestHandler(fn: ServerRequestHandler) {
    this.handler = fn;
  }
  isOwned(id: string): boolean {
    return this.owners.has(id);
  }
  ownerSource(id: string): Source | undefined {
    const owner = this.owners.get(id);
    if (!owner) return undefined;
    if (owner === this.connections.get("desktop")) return "desktop";
    if (owner === this.connections.get("managed")) return "managed";
    return undefined;
  }
  releaseOwner(id: string): void {
    this.owners.delete(id);
  }
  setPendingManagedRecycle(pending: boolean): void {
    this.pendingManagedRecycle = pending;
    if (pending && this.idleMs > 0) this.releaseLater();
  }
  hasBusyManagedWork(excludeThreadId?: string): boolean {
    const managed = this.connections.get("managed");
    if (!managed || managed.isClosed) return false;
    if (this.pending > 0) return true;
    for (const [id, owner] of this.owners) {
      if (owner === managed && id !== excludeThreadId && this.hooks.busy(id)) {
        return true;
      }
    }
    return false;
  }
  async isThreadLoadedOnManaged(id: string, timeoutMs = 2_000): Promise<boolean> {
    if (this.isClosed || !id) return false;
    const managed = this.connections.get("managed");
    if (!managed || managed.isClosed) return false;
    let cursor: string | undefined;
    let pages = 0;
    do {
      if (this.isClosed || managed.isClosed) return false;
      let page: { data?: string[]; nextCursor?: string };
      try {
        page = await managed.request("thread/loaded/list", { cursor }, { timeoutMs });
      } catch {
        return false;
      }
      if (Array.isArray(page?.data) && page.data.includes(id)) return true;
      const next = page?.nextCursor;
      if (!next || next === cursor) break;
      cursor = next;
      pages += 1;
    } while (cursor && pages < MAX_LOADED_LIST_PAGES);
    return false;
  }
  async releaseManagedIfIdle(opts?: {
    excludeThreadId?: string;
    waitForExitMs?: number;
  }): Promise<"released" | "busy" | "not_running"> {
    const managed = this.connections.get("managed");
    if (!managed || managed.isClosed) {
      this.pendingManagedRecycle = false;
      return "not_running";
    }
    if (this.pending > 0) {
      return "busy";
    }
    for (const [id, owner] of this.owners) {
      if (owner === managed && id !== opts?.excludeThreadId && this.hooks.busy(id)) {
        return "busy";
      }
    }
    clearTimeout(this.idle);
    this.idle = undefined;
    this.pendingManagedRecycle = false;
    this.connections.delete("managed");
    const lostIds: string[] = [];
    for (const [id, owner] of [...this.owners]) {
      if (owner !== managed) continue;
      this.owners.delete(id);
      lostIds.push(id);
    }
    if (!this.isClosed) {
      for (const id of lostIds) {
        this.hooks.lost?.(id);
      }
    }
    managed.close();
    if (opts?.waitForExitMs && opts.waitForExitMs > 0 && managed.waitForExit) {
      await managed.waitForExit(opts.waitForExitMs);
    }
    return "released";
  }
  isDesktopConnected(): boolean {
    const rpc = this.connections.get("desktop");
    return Boolean(rpc && !rpc.isClosed);
  }
  notify(method: string, params?: unknown) {
    if (method !== "initialized") {
      for (const rpc of this.connections.values()) rpc.notify(method, params);
    }
  }
  close() {
    if (this.isClosed) return;
    this.isClosed = true;
    clearTimeout(this.idle);
    this.idle = undefined;
    this.clearDesktopReconnectTimer();
    for (const rpc of this.connections.values()) rpc.close();
    for (const cb of this.closes) cb("closed");
  }

  /**
   * Keeps the `desktop` bridge connection proactively attached with bounded backoff while at least
   * one watcher is active, so Codex Desktop-originated events and AA -> Desktop routing stay live.
   */
  watchDesktop(): () => void {
    if (!this.hasDesktop) return () => {};
    this.desktopWatchers += 1;
    if (this.desktopWatchers === 1 && !this.isClosed) {
      this.desktopReconnectAttempt = 0;
      this.triggerDesktopAttach();
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.desktopWatchers = Math.max(0, this.desktopWatchers - 1);
      if (this.desktopWatchers === 0) {
        this.clearDesktopReconnectTimer();
      }
    };
  }

  private clearDesktopReconnectTimer(): void {
    if (this.desktopReconnectTimer) {
      clearTimeout(this.desktopReconnectTimer);
      this.desktopReconnectTimer = undefined;
    }
  }

  private scheduleDesktopReconnect(minDelayMs = 0): void {
    if (this.isClosed || this.desktopWatchers <= 0 || this.isDesktopConnected()) return;
    if (this.desktopReconnectTimer) return;
    const delays = this.desktopReconnectDelaysMs;
    const idx = Math.min(this.desktopReconnectAttempt, Math.max(0, delays.length - 1));
    const baseDelay = delays[idx] ?? 2_000;
    const cooldownRemaining = Math.max(0, this.desktopCooldownUntil - Date.now());
    const delayMs = Math.max(baseDelay, minDelayMs, cooldownRemaining);
    this.desktopReconnectAttempt += 1;
    const deadline = Date.now() + delayMs;
    const arm = (ms: number) => {
      this.desktopReconnectTimer = setTimeout(() => {
        const remaining = deadline - Date.now();
        if (remaining > 0) {
          arm(remaining);
          return;
        }
        this.desktopReconnectTimer = undefined;
        this.triggerDesktopAttach();
      }, ms);
      this.desktopReconnectTimer.unref?.();
    };
    arm(delayMs);
  }

  private triggerDesktopAttach(): void {
    if (this.isClosed || this.desktopWatchers <= 0 || this.isDesktopConnected()) return;
    if (this.init === undefined) {
      this.scheduleDesktopReconnect();
      return;
    }
    const cooldownRemaining = this.desktopCooldownUntil - Date.now();
    if (cooldownRemaining > 0) {
      this.scheduleDesktopReconnect(cooldownRemaining);
      return;
    }
    void this.get("desktop").then((rpc) => {
      if (!rpc && !this.isClosed && this.desktopWatchers > 0) {
        this.scheduleDesktopReconnect();
      }
    });
  }

  private evictDesktop(rpc: CodexRpcLike): void {
    if (this.connections.get("desktop") === rpc) {
      this.connections.delete("desktop");
    }
    if (this.desktopCooldownMs > 0) {
      this.desktopCooldownUntil = Math.max(this.desktopCooldownUntil, Date.now() + this.desktopCooldownMs);
    }
    if (!rpc.isClosed) {
      rpc.close();
    }
    if (this.desktopWatchers > 0 && !this.isClosed) {
      this.scheduleDesktopReconnect(this.desktopCooldownMs);
    }
  }

  private releaseLater() {
    clearTimeout(this.idle);
    this.idle = undefined;
    if (this.isClosed || !this.idleMs || !this.connections.has("managed")) return;
    this.idle = setTimeout(() => {
      this.idle = undefined;
      const rpc = this.connections.get("managed");
      if (!rpc) return;
      const managedOwners = [...this.owners].filter(([, owner]) => owner === rpc);
      if (managedOwners.length === 0 && !this.pendingManagedRecycle) return;
      if (this.pending || managedOwners.some(([id]) => this.hooks.busy(id))) {
        this.releaseLater();
        return;
      }
      this.pendingManagedRecycle = false;
      rpc.close();
    }, this.idleMs);
    this.idle.unref();
  }

  private async open(source: Source) {
    if (source === "desktop" && (!this.hasDesktop || Date.now() < this.desktopCooldownUntil)) {
      return undefined;
    }
    const factory = this.factories[source];
    if (!factory) return;
    const rpc = await factory();
    if (!rpc) return;
    if (this.isClosed) {
      rpc.close();
      return;
    }
    rpc.onClose(() => {
      if (this.connections.get(source) === rpc) this.connections.delete(source);
      for (const [id, owner] of this.owners) {
        if (owner !== rpc) continue;
        this.owners.delete(id);
        if (!this.isClosed) this.hooks.lost?.(id);
      }
      if (source === "desktop" && !this.isClosed && this.desktopWatchers > 0) {
        this.scheduleDesktopReconnect();
      }
    });
    rpc.onNotification((method, params) => {
      if (this.connections.get(source) !== rpc) return;
      const id = threadId(params);
      if (id) {
        const owner = this.owners.get(id);
        if (owner && owner !== rpc) return;
        if (!owner && !(source === "desktop" && UNOWNED_DESKTOP_META_METHODS.has(method))) return;
      }
      if (id && method === "thread/closed" && this.owners.get(id) === rpc) this.owners.delete(id);
      for (const cb of this.listeners) cb(method, params);
      if (source === "managed" && id) this.releaseLater();
    });
    rpc.setServerRequestHandler(async (method, params, requestId) => {
      const id = threadId(params);
      if (!this.handler || (id && this.owners.get(id) !== rpc)) {
        throw new Error("Request belongs to another Codex connection");
      }
      return this.handler(method, params, requestId);
    });
    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        rpc.request("initialize", this.init),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error("Codex initialization timed out")), 8_000);
          timer.unref?.();
        }),
      ]);
      if (this.isClosed || rpc.isClosed) throw new Error("Codex connection closed");
      rpc.notify("initialized");
      this.connections.set(source, rpc);
      if (source === "desktop") {
        this.desktopCooldownUntil = 0;
        this.desktopReconnectAttempt = 0;
        this.clearDesktopReconnectTimer();
        for (const cb of [...this.desktopAttachListeners]) {
          try {
            cb();
          } catch {
            // Isolate listener errors.
          }
        }
      }
      return rpc;
    } catch (err) {
      rpc.close();
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }

  private get(source: Source): Promise<CodexRpcLike | undefined> {
    if (source === "desktop" && !this.hasDesktop) return Promise.resolve(undefined);
    const live = this.connections.get(source);
    if (live && !live.isClosed) return Promise.resolve(live);
    if (source === "desktop" && Date.now() < this.desktopCooldownUntil) {
      return Promise.resolve(undefined);
    }
    const pending = this.opening.get(source);
    if (pending) return pending;
    const task = this.open(source)
      .catch((error) => {
        if (source === "managed") throw error;
        return undefined;
      })
      .finally(() => this.opening.delete(source));
    this.opening.set(source, task);
    return task;
  }

  /** Subscribe only to a thread the desktop already loaded. Browsing disk history must not take a lock. */
  async follow(id: string, opts?: { signal?: AbortSignal; timeoutMs?: number }): Promise<any> {
    if (!this.hasDesktop || this.isClosed) return;
    if (opts?.signal?.aborted) return;
    const current = this.following.get(id);
    if (current) {
      return raceWithAbort(current, opts?.signal, "Codex desktop follow").catch((err) => {
        if (opts?.signal?.aborted) return undefined;
        throw err;
      });
    }
    if (this.owners.has(id)) return;
    const stepTimeoutMs = opts?.timeoutMs ?? this.desktopFollowTimeoutMs;
    const running = (async () => {
      const rpc = await this.get("desktop");
      if (!rpc) return;
      let cursor: string | undefined;
      let pages = 0;
      do {
        if (this.isClosed || this.owners.has(id) || rpc.isClosed) return;
        let page: { data: string[]; nextCursor?: string };
        try {
          page = await rpc.request("thread/loaded/list", { cursor }, { timeoutMs: stepTimeoutMs });
        } catch (err) {
          if (isDesktopTransportError(rpc, err)) {
            this.evictDesktop(rpc);
          }
          return;
        }
        if (this.isClosed || this.owners.has(id)) return;
        if (Array.isArray(page?.data) && page.data.includes(id)) {
          const resumeOpts: CodexRpcRequestOptions = { timeoutMs: stepTimeoutMs };
          try {
            return await this.acquire(
              rpc,
              id,
              {
                threadId: id,
                excludeTurns: true,
                initialTurnsPage: {
                  limit: DEFAULT_HYDRATE_TURNS,
                  sortDirection: "desc",
                  itemsView: "full",
                },
              },
              resumeOpts,
            );
          } catch (err) {
            if (isDesktopTransportError(rpc, err)) {
              this.evictDesktop(rpc);
              return;
            }
            const msg = (err instanceof Error ? err.message : String(err)).toLowerCase();
            if (
              !msg.includes("initialturnspage") &&
              !msg.includes("unknown field") &&
              !msg.includes("-32602") &&
              !msg.includes("invalid params")
            ) {
              throw err;
            }
            try {
              return await this.acquire(rpc, id, { threadId: id }, resumeOpts);
            } catch (fallbackErr) {
              if (isDesktopTransportError(rpc, fallbackErr)) {
                this.evictDesktop(rpc);
                return;
              }
              throw fallbackErr;
            }
          }
        }
        const next = page?.nextCursor;
        if (!next || next === cursor) break;
        cursor = next;
        pages += 1;
      } while (cursor && pages < MAX_LOADED_LIST_PAGES);
    })().finally(() => this.following.delete(id));
    this.following.set(id, running);
    return raceWithAbort(running, opts?.signal, "Codex desktop follow").catch((err) => {
      if (opts?.signal?.aborted) return undefined;
      throw err;
    });
  }

  private async acquire(rpc: CodexRpcLike, id: string, params: unknown, options?: CodexRpcRequestOptions) {
    const previous = this.owners.get(id);
    this.owners.set(id, rpc);
    try {
      const result = await rpc.request("thread/resume", params, options);
      if (rpc.isClosed || this.owners.get(id) !== rpc) throw new Error("Codex thread disconnected during resume");
      return result;
    } catch (err) {
      if (this.owners.get(id) === rpc) {
        if (previous && !previous.isClosed && !this.hooks.locked(err)) this.owners.set(id, previous);
        else this.owners.delete(id);
      }
      throw err;
    }
  }

  private effectiveDesktopOptions(method: string, options?: CodexRpcRequestOptions): CodexRpcRequestOptions | undefined {
    if (!READ_ONLY_FAILOVER_METHODS.has(method) || !Number.isFinite(this.desktopReadTimeoutMs) || this.desktopReadTimeoutMs <= 0) {
      return options;
    }
    const callerTimeout = options?.timeoutMs;
    const bounded =
      callerTimeout !== undefined && Number.isFinite(callerTimeout) && callerTimeout > 0
        ? Math.min(callerTimeout, this.desktopReadTimeoutMs)
        : this.desktopReadTimeoutMs;
    return { ...(options ?? {}), timeoutMs: bounded };
  }

  async request<T>(method: string, params?: unknown, options?: CodexRpcRequestOptions): Promise<T> {
    if (this.isClosed) throw new Error("Codex adapter closed");
    if (options?.signal?.aborted) {
      throw new AapError("cancelled", `Codex RPC "${method}" was cancelled`, { retryable: true });
    }
    if (method === "initialize") {
      this.init = params;
      if (this.desktopWatchers > 0 && !this.isDesktopConnected()) {
        this.triggerDesktopAttach();
      }
    }
    const id = threadId(params);
    this.pending++;
    try {
      const inflightFollow = id ? this.following.get(id) : undefined;
      if (inflightFollow) {
        await raceWithAbort(inflightFollow, options?.signal, `Codex RPC "${method}"`).catch((err) => {
          if (options?.signal?.aborted) throw err;
        });
      }
      if (options?.signal?.aborted) {
        throw new AapError("cancelled", `Codex RPC "${method}" was cancelled`, { retryable: true });
      }
      const owner = id ? this.owners.get(id) : undefined;
      if (method === "thread/unsubscribe" && id) {
        if (!owner || owner.isClosed) {
          if (owner && this.owners.get(id) === owner) this.owners.delete(id);
          return { status: "notLoaded" } as T;
        }
        try {
          const result = await owner.request<T>(method, params, options);
          if (this.owners.get(id) === owner) this.owners.delete(id);
          return result;
        } catch (err) {
          if (isThreadUnloadedError(err) && this.owners.get(id) === owner) {
            this.owners.delete(id);
          }
          throw err;
        }
      }
      const rpc = owner || (await this.get("desktop")) || (await this.get("managed"));
      if (!rpc || this.isClosed) throw new AapError("internal", "No Codex server available");
      if (method === "initialize") return {} as T;
      const isDesktopRpc = rpc === this.connections.get("desktop");
      if (method === "thread/resume" && id) {
        try {
          return (await this.acquire(rpc, id, params, options)) as T;
        } catch (err) {
          if (options?.signal?.aborted) throw err;
          if (this.hooks.locked(err)) {
            const other = await this.get(isDesktopRpc ? "managed" : "desktop");
            if (!other || rpc === other) throw err;
            return (await this.acquire(other, id, params, options)) as T;
          }
          if (isDesktopRpc && isDesktopTransportError(rpc, err)) {
            this.evictDesktop(rpc);
            const managed = await this.get("managed");
            if (managed && managed !== rpc) {
              return (await this.acquire(managed, id, params, options)) as T;
            }
          }
          throw err;
        }
      }
      if (id && method.startsWith("turn/") && !owner) {
        throw new AapError("busy", "Reconnect to the thread before sending a turn");
      }
      const callOpts = isDesktopRpc ? this.effectiveDesktopOptions(method, options) : options;
      let result: T;
      try {
        result = await rpc.request<T>(method, params, callOpts);
      } catch (err) {
        if (options?.signal?.aborted) throw err;
        if (isDesktopRpc && isDesktopTransportError(rpc, err)) {
          this.evictDesktop(rpc);
          if (READ_ONLY_FAILOVER_METHODS.has(method)) {
            const managed = await this.get("managed");
            if (managed && managed !== rpc) {
              return await managed.request<T>(method, params, options);
            }
          }
        }
        throw err;
      }
      if (method === "thread/start" || method === "thread/fork") {
        const created = (result as { thread?: { id?: string } }).thread?.id;
        if (created && !rpc.isClosed) this.owners.set(created, rpc);
      }
      return result;
    } finally {
      this.pending--;
      if (!this.idle || (method !== "thread/read" && method !== "thread/list" && method !== "thread/turns/list")) {
        this.releaseLater();
      }
    }
  }
}
