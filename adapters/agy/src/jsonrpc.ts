import { spawn, type ChildProcess } from "node:child_process";
import * as readline from "node:readline";
import type { Readable, Writable } from "node:stream";

import { AapError } from "@anywhere-labs/aap";

import type {
  JsonRpcErrorObject,
  JsonRpcFailure,
  JsonRpcId,
  JsonRpcMessage,
  JsonRpcNotification,
  JsonRpcRequest,
  JsonRpcResponse,
} from "./types.js";

const GENERIC_JSONRPC_ERROR_RE = /^(internal error|invalid request|invalid params|server error)\.?$/i;

function extractJsonRpcErrorDetail(data: unknown): string | undefined {
  if (typeof data === "string") {
    const trimmed = data.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  }
  if (typeof data === "object" && data !== null && !Array.isArray(data)) {
    const rec = data as Record<string, unknown>;
    for (const key of ["details", "message", "error"] as const) {
      const val = rec[key];
      if (typeof val === "string" && val.trim().length > 0) {
        return val.trim();
      }
    }
  }
  return undefined;
}

export function formatJsonRpcErrorMessage(err: JsonRpcErrorObject): string {
  const raw = typeof err.message === "string" ? err.message.trim() : "";
  const detail = extractJsonRpcErrorDetail(err.data);
  if (detail && (!raw || GENERIC_JSONRPC_ERROR_RE.test(raw))) {
    return detail;
  }
  return raw || detail || `JSON-RPC error ${err.code}`;
}

export class JsonRpcRemoteError extends Error {
  readonly code: number;
  readonly rawMessage: string;
  readonly data?: unknown;

  constructor(err: JsonRpcErrorObject) {
    super(formatJsonRpcErrorMessage(err));
    this.name = "JsonRpcRemoteError";
    this.code = err.code;
    this.rawMessage = err.message;
    this.data = err.data;
  }
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

export function sanitizeChildEnv(base: NodeJS.ProcessEnv = process.env, overlay?: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...base, ...(overlay ?? {}) };
  // Prevent Electron host env pollution from leaking into spawned agy CLIs.
  delete env.ELECTRON_RUN_AS_NODE;
  return env;
}

export interface AgyReverseRequestContext {
  id: JsonRpcId;
  signal: AbortSignal;
}

export type AgyNotificationHandler = (method: string, params: unknown) => void;
export type AgyRequestHandler = (
  method: string,
  params: unknown,
  ctx: AgyReverseRequestContext,
) => Promise<unknown>;

/**
 * Bidirectional JSON-RPC 2.0 connection over NDJSON stdio streams for `agy acp`.
 */
export class AgyJsonRpcConnection {
  private nextId = 1;
  private closed = false;
  private readonly pendingOutbound = new Map<
    JsonRpcId,
    { resolve: (res: unknown) => void; reject: (err: Error) => void }
  >();
  private readonly activeInbound = new Map<JsonRpcId, AbortController>();
  private readonly notificationHandlers = new Set<AgyNotificationHandler>();
  private requestHandler: AgyRequestHandler | null = null;
  private readonly rl: readline.Interface;
  private readonly closeCallbacks = new Set<(reason?: string) => void>();

  constructor(
    private readonly input: Readable,
    private readonly output: Writable,
    private readonly childProcess?: ChildProcess,
  ) {
    this.rl = readline.createInterface({ input: this.input, crlfDelay: Infinity });
    this.rl.on("line", (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let parsed: JsonRpcMessage;
      try {
        parsed = JSON.parse(trimmed) as JsonRpcMessage;
      } catch {
        return;
      }
      this.dispatchMessage(parsed);
    });

    const handleClose = (reason?: string) => {
      if (this.closed) return;
      this.closed = true;
      const err = new AapError("internal", reason || "Antigravity ACP JSON-RPC connection closed", {
        retryable: true,
      });
      for (const [, p] of this.pendingOutbound) {
        p.reject(err);
      }
      this.pendingOutbound.clear();
      for (const [, ac] of this.activeInbound) {
        ac.abort();
      }
      this.activeInbound.clear();
      for (const cb of this.closeCallbacks) {
        try {
          cb(reason);
        } catch {
          // isolate listener errors
        }
      }
    };

    this.rl.on("close", () => handleClose("Antigravity ACP stdio closed"));
    this.input.on("error", (err) => handleClose(`Antigravity ACP input error: ${err.message}`));
    this.output.on("error", (err) => handleClose(`Antigravity ACP output error: ${err.message}`));
    this.childProcess?.on("error", (err) => handleClose(`Failed to spawn agy acp: ${err.message}`));
    this.childProcess?.on("exit", (code, signal) =>
      handleClose(`agy acp exited (${signal ?? `code ${code ?? "?"}`})`),
    );
  }

  get isClosed(): boolean {
    return this.closed;
  }

  static spawn(
    command: string,
    args: readonly string[] = [],
    options?: { cwd?: string; env?: NodeJS.ProcessEnv; onStderr?: (line: string) => void },
  ): AgyJsonRpcConnection {
    const child = spawn(command, [...args], {
      cwd: options?.cwd,
      env: sanitizeChildEnv(process.env, options?.env),
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    if (!child.stdout || !child.stdin) {
      throw new AapError("internal", `Failed to open stdio pipes for agy command: ${command}`);
    }
    if (child.stderr) {
      if (options?.onStderr) {
        const errRl = readline.createInterface({ input: child.stderr, crlfDelay: Infinity });
        errRl.on("line", options.onStderr);
      } else {
        child.stderr.resume();
      }
    }
    return new AgyJsonRpcConnection(child.stdout, child.stdin, child);
  }

  onNotification(handler: AgyNotificationHandler): () => void {
    this.notificationHandlers.add(handler);
    return () => this.notificationHandlers.delete(handler);
  }

  onRequest(handler: AgyRequestHandler): void {
    this.requestHandler = handler;
  }

  onClose(cb: (reason?: string) => void): () => void {
    if (this.closed) {
      queueMicrotask(() => cb("Antigravity ACP connection closed"));
      return () => undefined;
    }
    this.closeCallbacks.add(cb);
    return () => this.closeCallbacks.delete(cb);
  }

  private writeJson(msg: unknown): void {
    if (this.closed) {
      throw new AapError("internal", "Antigravity ACP connection is closed", { retryable: true });
    }
    this.output.write(`${JSON.stringify(msg)}\n`);
  }

  private dispatchMessage(msg: JsonRpcMessage): void {
    if (!isObject(msg) || msg.jsonrpc !== "2.0") return;

    if (!("method" in msg) && ("result" in msg || "error" in msg)) {
      const resp = msg as JsonRpcResponse;
      if (resp.id === null) return;
      const pending = this.pendingOutbound.get(resp.id);
      if (!pending) return;
      this.pendingOutbound.delete(resp.id);
      if ("error" in resp) {
        pending.reject(new JsonRpcRemoteError((resp as JsonRpcFailure).error));
      } else {
        pending.resolve(resp.result);
      }
      return;
    }

    if ("method" in msg && typeof msg.method === "string" && "id" in msg && msg.id !== undefined && msg.id !== null) {
      void this.handleInboundRequest(msg as JsonRpcRequest);
      return;
    }

    if ("method" in msg && typeof msg.method === "string") {
      const notif = msg as JsonRpcNotification;
      if (notif.method === "$/cancel_request" || notif.method === "$/cancelRequest") {
        const params = isObject(notif.params) ? notif.params : {};
        const reqId = (params.id ?? params.requestId) as JsonRpcId | undefined;
        if (reqId !== undefined) {
          const ac = this.activeInbound.get(reqId);
          if (ac) {
            this.activeInbound.delete(reqId);
            ac.abort();
          }
        }
        return;
      }
      for (const handler of this.notificationHandlers) {
        try {
          handler(notif.method, notif.params);
        } catch {
          // isolate notification failures
        }
      }
    }
  }

  private async handleInboundRequest(req: JsonRpcRequest): Promise<void> {
    if (!this.requestHandler) {
      this.writeJson({
        jsonrpc: "2.0",
        id: req.id,
        error: { code: -32601, message: `Method not supported: ${req.method}` },
      });
      return;
    }

    const ac = new AbortController();
    this.activeInbound.set(req.id, ac);
    try {
      const result = await this.requestHandler(req.method, req.params, {
        id: req.id,
        signal: ac.signal,
      });
      if (!this.closed) {
        this.writeJson({ jsonrpc: "2.0", id: req.id, result });
      }
    } catch (err) {
      if (!this.closed) {
        const code = err instanceof JsonRpcRemoteError ? err.code : -32603;
        const message =
          err instanceof JsonRpcRemoteError
            ? err.rawMessage
            : err instanceof Error
              ? err.message
              : String(err);
        const data = err instanceof JsonRpcRemoteError ? err.data : undefined;
        this.writeJson({
          jsonrpc: "2.0",
          id: req.id,
          error: { code, message, ...(data !== undefined ? { data } : {}) },
        });
      }
    } finally {
      this.activeInbound.delete(req.id);
    }
  }

  request<TRes = unknown>(method: string, params?: unknown, signal?: AbortSignal): Promise<TRes> {
    if (this.closed) {
      return Promise.reject(new AapError("internal", "Antigravity ACP connection is closed", { retryable: true }));
    }
    if (signal?.aborted) {
      return Promise.reject(new AapError("cancelled", `Antigravity ACP request ${method} aborted`));
    }

    const id = this.nextId++;
    return new Promise<TRes>((resolve, reject) => {
      const onAbort = () => {
        if (this.pendingOutbound.delete(id)) {
          try {
            this.notify("$/cancel_request", { id });
          } catch {
            // ignore write error during cancel
          }
          reject(new AapError("cancelled", `Antigravity ACP request ${method} cancelled`));
        }
      };
      signal?.addEventListener("abort", onAbort, { once: true });

      this.pendingOutbound.set(id, {
        resolve: (val) => {
          signal?.removeEventListener("abort", onAbort);
          resolve(val as TRes);
        },
        reject: (err) => {
          signal?.removeEventListener("abort", onAbort);
          reject(err);
        },
      });

      try {
        this.writeJson({
          jsonrpc: "2.0",
          id,
          method,
          ...(params !== undefined ? { params } : {}),
        });
      } catch (err) {
        this.pendingOutbound.delete(id);
        signal?.removeEventListener("abort", onAbort);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  notify(method: string, params?: unknown): void {
    this.writeJson({
      jsonrpc: "2.0",
      method,
      ...(params !== undefined ? { params } : {}),
    });
  }

  async close(): Promise<void> {
    if (this.closed && (!this.childProcess || this.childProcess.exitCode !== null)) {
      return;
    }
    this.closed = true;
    this.rl.close();
    if (this.childProcess && this.childProcess.exitCode === null) {
      this.childProcess.kill("SIGTERM");
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          this.childProcess?.kill("SIGKILL");
          resolve();
        }, 1500);
        timer.unref();
        this.childProcess!.once("exit", () => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
  }
}
