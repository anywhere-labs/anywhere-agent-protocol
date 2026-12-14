/**
 * Strict LF-framed JSONL subprocess worker for `pi --mode rpc`.
 *
 * Follows Pi's RPC framing contract strictly:
 * - Splits stdout on LF (`0x0a`) bytes/UTF-8 only (NEVER Node `readline`, which splits on U+2028/U+2029)
 * - Strips optional trailing CR (`0x0d`)
 * - Correlates asynchronous command responses by unique `id`
 * - Dispatches `extension_ui_request` and session events independently without stalling stdout
 * - Uses `resolveWindowsSpawnCommand` + `sanitizeChildEnv` + `killChildProcessTree` for cross-platform safety
 */

import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { StringDecoder } from "node:string_decoder";

import { AapError } from "@anywhere-labs/aap";
import { killChildProcessTree, resolveWindowsSpawnCommand, sanitizeChildEnv } from "@anywhere-labs/aap/adapters";

import type {
  PiExtensionUiRequest,
  PiExtensionUiResponse,
  PiRpcEvent,
  PiRpcResponse,
} from "./types.js";

export interface PiRpcTransport {
  /** Sends a Pi RPC command and awaits its correlated `response` record. */
  command<T = unknown>(
    type: string,
    payload?: Record<string, unknown>,
    options?: { timeoutMs?: number; signal?: AbortSignal },
  ): Promise<T>;
  /** Sends an `extension_ui_response` record back to Pi (no command response expected). */
  sendExtensionUiResponse(response: PiExtensionUiResponse): void;
  /** Registers a listener for Pi session events (`message_update`, `tool_execution_*`, `compaction_*`, etc.). */
  onEvent(handler: (event: PiRpcEvent) => void): () => void;
  /** Registers a listener for `extension_ui_request` records. */
  onExtensionUiRequest(handler: (req: PiExtensionUiRequest) => void): () => void;
  /** Registers a listener invoked once if the worker exits unexpectedly. */
  onExit(handler: (reason: string) => void): () => void;
  /** True once closed or exited. */
  readonly closed: boolean;
  /** Gracefully closes stdin and terminates the worker. */
  close(): Promise<void>;
}

export interface PiRpcWorkerSpawnOptions {
  /** Path or name of the `pi` executable (default: `"pi"`). */
  command: string;
  /** Extra CLI arguments (e.g. `["--session", file, "-e", extPath, "--approve"]`). */
  args: readonly string[];
  /** Working directory for the Pi process. */
  cwd: string;
  /** Environment overlay (merged with sanitized process env). */
  env?: NodeJS.ProcessEnv;
  /** Optional stderr line logger. */
  onStderr?: (line: string) => void;
  /** Default command response timeout in ms (default: 30_000). */
  defaultTimeoutMs?: number;
}

interface PendingCommand {
  command: string;
  resolve: (data: unknown) => void;
  reject: (err: Error) => void;
  timer?: NodeJS.Timeout;
  cleanupAbort?: () => void;
}

export class PiRpcWorker implements PiRpcTransport {
  private readonly child: ChildProcess;
  private readonly pending = new Map<string, PendingCommand>();
  private readonly eventListeners = new Set<(event: PiRpcEvent) => void>();
  private readonly uiListeners = new Set<(req: PiExtensionUiRequest) => void>();
  private readonly exitListeners = new Set<(reason: string) => void>();
  private readonly defaultTimeoutMs: number;
  private readonly decoder = new StringDecoder("utf8");
  private readonly stderrDecoder = new StringDecoder("utf8");
  private stdoutBuf = "";
  private stderrBuf = "";
  private _closed = false;
  private exitReason: string | null = null;
  private closePromise: Promise<void> | null = null;

  private constructor(child: ChildProcess, options: PiRpcWorkerSpawnOptions) {
    this.child = child;
    this.defaultTimeoutMs = options.defaultTimeoutMs ?? 30_000;

    child.stdout?.on("data", (chunk: Buffer) => {
      this.consumeStdout(this.decoder.write(chunk));
    });
    child.stdout?.on("end", () => {
      const tail = this.decoder.end();
      if (tail) this.consumeStdout(tail);
      if (this.stdoutBuf.trim()) {
        this.handleLine(this.stdoutBuf);
        this.stdoutBuf = "";
      }
    });

    child.stderr?.on("data", (chunk: Buffer) => {
      this.consumeStderr(this.stderrDecoder.write(chunk), options.onStderr);
    });
    child.stderr?.on("end", () => {
      const tail = this.stderrDecoder.end();
      if (tail) this.consumeStderr(tail, options.onStderr);
      if (this.stderrBuf.trim()) {
        options.onStderr?.(this.stderrBuf.replace(/\r$/u, ""));
        this.stderrBuf = "";
      }
    });

    child.on("error", (err) => {
      this.markExited(`spawn error: ${err.message}`);
    });

    child.on("exit", (code, signal) => {
      const reason = signal ? `signal ${signal}` : `exit code ${code ?? "unknown"}`;
      this.markExited(reason);
    });
  }

  static spawn(options: PiRpcWorkerSpawnOptions): PiRpcWorker {
    const env = sanitizeChildEnv(process.env, options.env);
    const resolved = resolveWindowsSpawnCommand(options.command, ["--mode", "rpc", ...options.args], { env });
    const child = spawn(resolved.command, resolved.args, {
      cwd: options.cwd,
      env,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      ...(resolved.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
    });
    return new PiRpcWorker(child, options);
  }

  get closed(): boolean {
    return this._closed;
  }

  private consumeStdout(text: string): void {
    this.stdoutBuf += text;
    let nlIdx = this.stdoutBuf.indexOf("\n");
    while (nlIdx !== -1) {
      const rawLine = this.stdoutBuf.slice(0, nlIdx);
      this.stdoutBuf = this.stdoutBuf.slice(nlIdx + 1);
      const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
      if (line.length > 0) {
        this.handleLine(line);
      }
      nlIdx = this.stdoutBuf.indexOf("\n");
    }
  }

  private consumeStderr(text: string, onStderr?: (line: string) => void): void {
    if (!onStderr) return;
    this.stderrBuf += text;
    let nlIdx = this.stderrBuf.indexOf("\n");
    while (nlIdx !== -1) {
      const rawLine = this.stderrBuf.slice(0, nlIdx);
      this.stderrBuf = this.stderrBuf.slice(nlIdx + 1);
      const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
      if (line.length > 0) onStderr(line);
      nlIdx = this.stderrBuf.indexOf("\n");
    }
  }

  private handleLine(line: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      return;
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
    const rec = parsed as Record<string, unknown>;
    const type = rec.type;
    if (typeof type !== "string") return;

    if (type === "response") {
      const res = rec as unknown as PiRpcResponse;
      if (typeof res.id === "string") {
        const entry = this.pending.get(res.id);
        if (entry) {
          this.pending.delete(res.id);
          if (entry.timer) clearTimeout(entry.timer);
          entry.cleanupAbort?.();
          if (res.success) {
            entry.resolve(res.data);
          } else {
            entry.reject(new AapError("internal", res.error || `Pi RPC command '${res.command}' failed`));
          }
        }
      }
      return;
    }

    if (type === "extension_ui_request") {
      const req = rec as unknown as PiExtensionUiRequest;
      for (const cb of [...this.uiListeners]) {
        try {
          cb(req);
        } catch {
          // isolate listener errors
        }
      }
      return;
    }

    const ev = rec as PiRpcEvent;
    for (const cb of [...this.eventListeners]) {
      try {
        cb(ev);
      } catch {
        // isolate listener errors
      }
    }
  }

  private markExited(reason: string): void {
    if (this.exitReason !== null) return;
    this.exitReason = reason;
    this._closed = true;
    const err = new AapError("internal", `Pi RPC worker exited (${reason})`, { retryable: true });
    for (const [id, entry] of [...this.pending.entries()]) {
      this.pending.delete(id);
      if (entry.timer) clearTimeout(entry.timer);
      entry.cleanupAbort?.();
      entry.reject(err);
    }
    for (const cb of [...this.exitListeners]) {
      try {
        cb(reason);
      } catch {
        // ignore
      }
    }
  }

  private writeRecord(record: Record<string, unknown>): void {
    if (this._closed || !this.child.stdin || this.child.stdin.destroyed) {
      throw new AapError("internal", `Pi RPC worker is closed (${this.exitReason ?? "closed"})`, { retryable: true });
    }
    const line = `${JSON.stringify(record)}\n`;
    this.child.stdin.write(line, "utf8");
  }

  command<T = unknown>(
    type: string,
    payload: Record<string, unknown> = {},
    options?: { timeoutMs?: number; signal?: AbortSignal },
  ): Promise<T> {
    if (this._closed) {
      return Promise.reject(new AapError("internal", `Pi RPC worker is closed (${this.exitReason ?? "closed"})`, { retryable: true }));
    }
    if (options?.signal?.aborted) {
      return Promise.reject(new AapError("cancelled", `Pi RPC command '${type}' was cancelled`));
    }

    const id = `req_${randomUUID()}`;
    const timeoutMs = options?.timeoutMs ?? this.defaultTimeoutMs;

    return new Promise<T>((resolve, reject) => {
      const entry: PendingCommand = {
        command: type,
        resolve: resolve as (data: unknown) => void,
        reject,
      };
      if (timeoutMs > 0) {
        entry.timer = setTimeout(() => {
          if (this.pending.delete(id)) {
            entry.cleanupAbort?.();
            reject(new AapError("internal", `Pi RPC command '${type}' timed out after ${timeoutMs}ms`, { retryable: true }));
          }
        }, timeoutMs);
        entry.timer.unref?.();
      }
      if (options?.signal) {
        const sig = options.signal;
        const onAbort = () => {
          if (this.pending.delete(id)) {
            if (entry.timer) clearTimeout(entry.timer);
            reject(new AapError("cancelled", `Pi RPC command '${type}' was cancelled`));
          }
        };
        sig.addEventListener("abort", onAbort, { once: true });
        entry.cleanupAbort = () => sig.removeEventListener("abort", onAbort);
      }

      this.pending.set(id, entry);
      try {
        this.writeRecord({ ...payload, id, type });
      } catch (err) {
        this.pending.delete(id);
        if (entry.timer) clearTimeout(entry.timer);
        entry.cleanupAbort?.();
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  sendExtensionUiResponse(response: PiExtensionUiResponse): void {
    if (this._closed) return;
    try {
      this.writeRecord(response as unknown as Record<string, unknown>);
    } catch {
      // worker already exiting
    }
  }

  onEvent(handler: (event: PiRpcEvent) => void): () => void {
    this.eventListeners.add(handler);
    return () => this.eventListeners.delete(handler);
  }

  onExtensionUiRequest(handler: (req: PiExtensionUiRequest) => void): () => void {
    this.uiListeners.add(handler);
    return () => this.uiListeners.delete(handler);
  }

  onExit(handler: (reason: string) => void): () => void {
    if (this.exitReason !== null) {
      const reason = this.exitReason;
      queueMicrotask(() => handler(reason));
      return () => undefined;
    }
    this.exitListeners.add(handler);
    return () => this.exitListeners.delete(handler);
  }

  async close(): Promise<void> {
    if (this.closePromise) return this.closePromise;
    this._closed = true;
    this.closePromise = (async () => {
      if (this.exitReason !== null) return;
      try {
        this.child.stdin?.end();
      } catch {
        // ignore
      }
      const exited = await new Promise<boolean>((resolve) => {
        if (this.exitReason !== null) {
          resolve(true);
          return;
        }
        const onDone = () => {
          clearTimeout(timer);
          resolve(true);
        };
        const timer = setTimeout(() => {
          this.child.off("exit", onDone);
          resolve(false);
        }, 1_500);
        timer.unref?.();
        this.child.once("exit", onDone);
      });
      if (!exited && this.exitReason === null) {
        killChildProcessTree(this.child, { signal: "SIGTERM" });
        await new Promise<void>((resolve) => {
          if (this.exitReason !== null) {
            resolve();
            return;
          }
          const onDone = () => {
            clearTimeout(timer);
            resolve();
          };
          const timer = setTimeout(() => {
            this.child.off("exit", onDone);
            killChildProcessTree(this.child, { signal: "SIGKILL" });
            resolve();
          }, 1_000);
          timer.unref?.();
          this.child.once("exit", onDone);
        });
      }
    })();
    return this.closePromise;
  }
}
