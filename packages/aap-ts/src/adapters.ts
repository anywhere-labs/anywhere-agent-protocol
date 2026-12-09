import { spawn, type ChildProcess } from "node:child_process";
import { closeSync, openSync, readFileSync, readSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import * as readline from "node:readline";
import type { Readable, Writable } from "node:stream";

import { AapError } from "./errors.js";
import type { CommandInvocation, DomainError, FormField, ToolItem } from "./schema.js";

// ── Child environment & command utilities ────────────────────────────────────────────────────────────────────

/**
 * Produces a clean environment for spawned agent subprocesses, stripping Electron host
 * variables (`ELECTRON_RUN_AS_NODE`) that would turn child CLIs into plain Node processes.
 */
export function sanitizeChildEnv(
  base: NodeJS.ProcessEnv = process.env,
  overlay?: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...base, ...(overlay ?? {}) };
  delete env.ELECTRON_RUN_AS_NODE;
  return env;
}

/** Strips leading slashes and whitespace from a slash-command name. */
export function normalizeCommandName(name: string): string {
  return name.replace(/^\/+/u, "").trim();
}

/** Formats an AAP `CommandInvocation` as a canonical `/name` or `/name args` prompt line. */
export function formatSlashCommandLine(command: CommandInvocation): string {
  const cleanName = normalizeCommandName(command.name);
  const trimmedArgs = command.args?.trim();
  return trimmedArgs ? `/${cleanName} ${trimmedArgs}` : `/${cleanName}`;
}

// ── Windows executable / npm shim spawning helpers ───────────────────────────────────────────────────────────

const WINDOWS_CMD_EXT_RE = /\.(?:cmd|bat)$/iu;

function isRegularFile(filePath: string): boolean {
  try {
    return statSync(filePath).isFile();
  } catch {
    return false;
  }
}

/**
 * Returns true if `filePath` is a POSIX shell script (starts with `#!`), which npm / yarn / pnpm
 * write alongside `.cmd` shims on Windows for Git Bash / Cygwin and which `CreateProcess` cannot run.
 */
export function isWindowsPosixShim(filePath: string): boolean {
  let fd: number | undefined;
  try {
    fd = openSync(filePath, "r");
    const buf = Buffer.alloc(2);
    const bytes = readSync(fd, buf, 0, 2, 0);
    return bytes === 2 && buf[0] === 0x23 && buf[1] === 0x21; // "#!"
  } catch {
    return false;
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // ignore close errors
      }
    }
  }
}

/**
 * Resolves a Windows npm / nvm4w / pnpm / yarn / npx `.cmd` or `.bat` shim to its underlying
 * JavaScript / TypeScript entrypoint (e.g. `node_modules/@anthropic-ai/claude-code/cli.js`),
 * returning the absolute path when the target file exists on disk.
 */
export function resolveWindowsCmdShimToJs(cmdPath: string): string | undefined {
  if (!WINDOWS_CMD_EXT_RE.test(cmdPath)) return undefined;
  let content: string;
  try {
    const stat = statSync(cmdPath);
    if (!stat.isFile() || stat.size > 64 * 1024) return undefined;
    content = readFileSync(cmdPath, "utf8");
  } catch {
    return undefined;
  }
  const dir = path.dirname(cmdPath);
  // Matches `"%dp0%\node_modules\...\cli.js"` (npm cmd-shim), `"%~dp0\node_modules\npm\bin\npx-cli.js"`
  // (Node.js npx.cmd / pnpm / yarn — note `%~dp0` has NO trailing `%`), and forward-slash variants.
  const pattern = /(?:%dp0%|%~dp0)[\\/]*([^"\r\n<>|?*]+?\.(?:[cm]?js|tsx?|jsx))/giu;
  for (const match of content.matchAll(pattern)) {
    const rawRel = match[1]?.trim();
    if (!rawRel) continue;
    const normalizedRel = rawRel.replace(/[\\/]+/gu, path.sep);
    const candidate = path.resolve(dir, normalizedRel);
    if (isRegularFile(candidate)) return candidate;
  }
  return undefined;
}

function windowsPathExts(env: NodeJS.ProcessEnv): string[] {
  const raw = Object.entries(env).find(([k]) => k.toUpperCase() === "PATHEXT")?.[1] ?? ".COM;.EXE;.BAT;.CMD";
  const out: string[] = [];
  for (const part of raw.split(";")) {
    const trimmed = part.trim().toLowerCase();
    if (!trimmed) continue;
    const ext = trimmed.startsWith(".") ? trimmed : `.${trimmed}`;
    if (!out.includes(ext)) out.push(ext);
  }
  return out.length > 0 ? out : [".com", ".exe", ".bat", ".cmd"];
}

function resolveWindowsBinaryOnPath(name: string, env: NodeJS.ProcessEnv): string | undefined {
  const exts = windowsPathExts(env);
  const lower = name.toLowerCase();
  const hasPathSep = name.includes("\\") || name.includes("/");
  const hasKnownExt = exts.some((ext) => lower.endsWith(ext));

  if (hasPathSep) {
    const resolved = path.resolve(name);
    if (!hasKnownExt) {
      for (const ext of exts) {
        const candidate = `${resolved}${ext}`;
        if (isRegularFile(candidate)) return candidate;
      }
    }
    if (isRegularFile(resolved) && !isWindowsPosixShim(resolved)) return resolved;
    return undefined;
  }

  const pathVar = Object.entries(env).find(([k]) => k.toUpperCase() === "PATH")?.[1] ?? "";
  const dirs = pathVar.split(";").filter(Boolean);
  for (const dir of dirs) {
    let entries: string[];
    try {
      entries = readdirSync(dir);
    } catch {
      continue;
    }
    const lowerMap = new Map<string, string>();
    for (const entry of entries) {
      const k = entry.toLowerCase();
      if (!lowerMap.has(k)) lowerMap.set(k, entry);
    }
    const candidates = hasKnownExt ? [lower] : exts.map((ext) => `${lower}${ext}`);
    for (const key of candidates) {
      const actual = lowerMap.get(key);
      if (!actual) continue;
      const full = path.join(dir, actual);
      if (isRegularFile(full)) return full;
    }
  }
  return undefined;
}

function resolveWindowsNodeBinary(env: NodeJS.ProcessEnv, nodeExecPath?: string): string {
  if (nodeExecPath) return nodeExecPath;
  if (!process.versions.electron) return process.execPath;
  return resolveWindowsBinaryOnPath("node.exe", env) ?? "node.exe";
}

function quoteForCmdExe(token: string): string {
  if (token.length === 0) return '""';
  const escaped = token.replace(/"/gu, '""');
  return /[\s&|<>^%()!"]/u.test(token) ? `"${escaped}"` : escaped;
}

export interface ResolvedWindowsSpawn {
  command: string;
  args: string[];
  windowsVerbatimArguments?: boolean;
}

/**
 * Resolves a command + argv for safe spawning across platforms, specifically preventing Node 22+
 * `EINVAL` errors on Windows when spawning npm `.cmd`/`.bat` shims or extensionless POSIX shims:
 * 1. Resolves bare commands or extensionless shims preferring `PATHEXT` (never `#!` shell shims).
 * 2. When targeting an npm/pnpm/yarn/npx `.cmd`/`.bat` shim with a JS entrypoint, spawns `node <entry.js> ...args`
 *    directly without `cmd.exe` (clean argv, clean `child.kill()`, zero shell metacharacter injection).
 * 3. For non-JS `.cmd`/`.bat` batch scripts, delegates to `cmd.exe /d /s /c` with `windowsVerbatimArguments`.
 */
export function resolveWindowsSpawnCommand(
  command: string,
  args: readonly string[] = [],
  options?: { platform?: NodeJS.Platform; env?: NodeJS.ProcessEnv; nodeExecPath?: string },
): ResolvedWindowsSpawn {
  const platform = options?.platform ?? process.platform;
  if (platform !== "win32") {
    return { command, args: [...args] };
  }
  const env = options?.env ?? process.env;
  let target = command;

  // If an explicit extensionless path (e.g. legacy `C:\nvm4w\nodejs\codex`) points to a POSIX `#!` shim,
  // or if `command` is a bare name like `npx` / `codex` without extension, resolve via PATHEXT first.
  const lower = target.toLowerCase();
  const hasExplicitExeOrCmd = /\.(?:exe|com|cmd|bat)$/iu.test(lower);
  if (!hasExplicitExeOrCmd) {
    const resolved = resolveWindowsBinaryOnPath(target, env);
    if (resolved) target = resolved;
  }

  if (WINDOWS_CMD_EXT_RE.test(target)) {
    const jsEntry = resolveWindowsCmdShimToJs(target);
    if (jsEntry) {
      return {
        command: resolveWindowsNodeBinary(env, options?.nodeExecPath),
        args: [jsEntry, ...args],
      };
    }
    const comspec = Object.entries(env).find(([k]) => k.toUpperCase() === "COMSPEC")?.[1] ?? "cmd.exe";
    const cmdLine = [target, ...args].map(quoteForCmdExe).join(" ");
    return {
      command: comspec,
      args: ["/d", "/s", "/c", `"${cmdLine}"`],
      windowsVerbatimArguments: true,
    };
  }

  return { command: target, args: [...args] };
}

/**
 * Terminates a spawned agent child process and, on Windows, its entire descendant process tree
 * (`taskkill /PID <pid> /T /F`) so `cmd.exe`-wrapped `.cmd`/`.bat` agents never leak grandchild
 * processes after `close()` / `stop()`.
 */
export function killChildProcessTree(
  child: Pick<ChildProcess, "pid" | "killed" | "exitCode" | "kill">,
  options?: {
    signal?: NodeJS.Signals;
    platform?: NodeJS.Platform;
    spawnFn?: (command: string, args: readonly string[], opts: { windowsHide: boolean; stdio: "ignore" }) => { on(event: "error", cb: () => void): unknown };
  },
): void {
  if (child.exitCode !== null) return;
  const platform = options?.platform ?? process.platform;
  if (platform === "win32" && typeof child.pid === "number" && child.pid > 0) {
    const runSpawn = options?.spawnFn ?? ((cmd, args, opts) => spawn(cmd, [...args], opts));
    try {
      const killer = runSpawn("taskkill", ["/PID", String(child.pid), "/T", "/F"], {
        windowsHide: true,
        stdio: "ignore",
      });
      killer.on("error", () => {
        try {
          if (!child.killed) child.kill();
        } catch {
          // ignore
        }
      });
      return;
    } catch {
      // fall through to direct kill
    }
  }
  try {
    child.kill(options?.signal ?? "SIGTERM");
  } catch {
    // ignore already-exited child
  }
}

// ── Bidirectional NDJSON JSON-RPC 2.0 over stdio ─────────────────────────────────────────────────────────────

export type JsonRpcId = number | string;

export interface JsonRpcErrorObject {
  code: number;
  message: string;
  data?: unknown;
}

export interface JsonRpcRequest {
  jsonrpc: "2.0";
  id: JsonRpcId;
  method: string;
  params?: unknown;
}

export interface JsonRpcNotification {
  jsonrpc: "2.0";
  method: string;
  params?: unknown;
}

export interface JsonRpcSuccess {
  jsonrpc: "2.0";
  id: JsonRpcId;
  result: unknown;
}

export interface JsonRpcFailure {
  jsonrpc: "2.0";
  id: JsonRpcId | null;
  error: JsonRpcErrorObject;
}

export type JsonRpcResponse = JsonRpcSuccess | JsonRpcFailure;
export type JsonRpcMessage = JsonRpcRequest | JsonRpcNotification | JsonRpcResponse;

const GENERIC_JSONRPC_ERROR_RE = /^(internal error|invalid request|invalid params|server error)\.?$/i;

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function extractJsonRpcErrorDetail(data: unknown): string | undefined {
  if (typeof data === "string") {
    const trimmed = data.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  }
  if (isRecord(data)) {
    for (const key of ["details", "message", "error"] as const) {
      const val = data[key];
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

export interface JsonRpcReverseRequestContext {
  id: JsonRpcId;
  signal: AbortSignal;
}

export type JsonRpcNotificationHandler = (method: string, params: unknown) => void | Promise<void>;
export type JsonRpcRequestHandler = (
  method: string,
  params: unknown,
  ctx: JsonRpcReverseRequestContext,
) => Promise<unknown>;

export interface StdioJsonRpcOptions {
  /** Human-readable connection label used in error messages (default `"ACP"`). */
  label?: string;
}

export interface StdioJsonRpcSpawnOptions extends StdioJsonRpcOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  onStderr?: (line: string) => void;
}

/**
 * Bidirectional JSON-RPC 2.0 connection over NDJSON stdio streams (shared by ACP and Antigravity adapters).
 * Guarantees: clean child env (no `ELECTRON_RUN_AS_NODE`), `windowsHide: true`, handled spawn errors,
 * drained stderr, and isolated sync/async notification handlers.
 */
export class StdioJsonRpcConnection {
  private nextId = 1;
  private closed = false;
  private readonly label: string;
  private readonly pendingOutbound = new Map<
    JsonRpcId,
    { resolve: (res: unknown) => void; reject: (err: Error) => void }
  >();
  private readonly activeInbound = new Map<JsonRpcId, AbortController>();
  private readonly notificationHandlers = new Set<JsonRpcNotificationHandler>();
  private requestHandler: JsonRpcRequestHandler | null = null;
  private readonly rl: readline.Interface;
  private readonly closeCallbacks = new Set<(reason?: string) => void>();

  constructor(
    private readonly input: Readable,
    private readonly output: Writable,
    private readonly childProcess?: ChildProcess,
    options?: StdioJsonRpcOptions,
  ) {
    this.label = options?.label ?? "ACP";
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
      const err = new AapError("internal", reason || `${this.label} JSON-RPC connection closed`, {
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
      for (const cb of [...this.closeCallbacks]) {
        try {
          cb(reason);
        } catch {
          // isolate listener errors
        }
      }
    };

    this.rl.on("close", () => handleClose(`${this.label} stdio closed`));
    this.input.on("error", (err) => handleClose(`${this.label} input error: ${err.message}`));
    this.output.on("error", (err) => handleClose(`${this.label} output error: ${err.message}`));
    this.childProcess?.on("error", (err) => handleClose(`Failed to spawn ${this.label}: ${err.message}`));
    this.childProcess?.on("exit", (code, signal) =>
      handleClose(`${this.label} exited (${signal ?? `code ${code ?? "?"}`})`),
    );
  }

  get isClosed(): boolean {
    return this.closed;
  }

  static spawn(
    command: string,
    args: readonly string[] = [],
    options?: StdioJsonRpcSpawnOptions,
  ): StdioJsonRpcConnection {
    const label = options?.label ?? "ACP";
    const env = sanitizeChildEnv(process.env, options?.env);
    const resolved = resolveWindowsSpawnCommand(command, args, { env });
    const child = spawn(resolved.command, resolved.args, {
      cwd: options?.cwd,
      env,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      ...(resolved.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
    });
    if (!child.stdout || !child.stdin) {
      throw new AapError("internal", `Failed to open stdio pipes for ${label} command: ${command}`);
    }
    if (child.stderr) {
      if (options?.onStderr) {
        const errRl = readline.createInterface({ input: child.stderr, crlfDelay: Infinity });
        errRl.on("line", options.onStderr);
      } else {
        // Always drain stderr so noisy agents never block on a full 64 KB pipe buffer.
        child.stderr.resume();
      }
    }
    return new StdioJsonRpcConnection(child.stdout, child.stdin, child, { label });
  }

  onNotification(handler: JsonRpcNotificationHandler): () => void {
    this.notificationHandlers.add(handler);
    return () => this.notificationHandlers.delete(handler);
  }

  onRequest(handler: JsonRpcRequestHandler): void {
    this.requestHandler = handler;
  }

  onClose(cb: (reason?: string) => void): () => void {
    if (this.closed) {
      queueMicrotask(() => cb(`${this.label} connection closed`));
      return () => undefined;
    }
    this.closeCallbacks.add(cb);
    return () => this.closeCallbacks.delete(cb);
  }

  private writeJson(msg: unknown): void {
    if (this.closed) {
      throw new AapError("internal", `${this.label} connection is closed`, { retryable: true });
    }
    this.output.write(`${JSON.stringify(msg)}\n`);
  }

  private dispatchMessage(msg: JsonRpcMessage): void {
    if (!isRecord(msg) || msg.jsonrpc !== "2.0") return;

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
        const params = isRecord(notif.params) ? notif.params : {};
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
      for (const handler of [...this.notificationHandlers]) {
        try {
          const res = handler(notif.method, notif.params) as unknown;
          if (res && typeof (res as Promise<unknown>).catch === "function") {
            void (res as Promise<unknown>).catch(() => undefined);
          }
        } catch {
          // Isolate notification handler failures so an unexpected agent update cannot crash the host process.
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
      return Promise.reject(new AapError("internal", `${this.label} connection is closed`, { retryable: true }));
    }
    if (signal?.aborted) {
      return Promise.reject(new AapError("cancelled", `${this.label} request ${method} aborted`));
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
          reject(new AapError("cancelled", `${this.label} request ${method} cancelled`));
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
      killChildProcessTree(this.childProcess, { signal: "SIGTERM" });
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          if (this.childProcess) killChildProcessTree(this.childProcess, { signal: "SIGKILL" });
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

// ── Shared ACP/AGY Mapper Primitives ─────────────────────────────────────────────────────────────────────────

function normalizePatchHeaderPath(raw: string, stripGitPrefix: boolean): string | undefined {
  let cleaned = raw.trim();
  if (!cleaned || cleaned === "/dev/null") return undefined;
  const tabIdx = cleaned.indexOf("\t");
  if (tabIdx !== -1) cleaned = cleaned.slice(0, tabIdx).trim();
  if (cleaned.startsWith('"') && cleaned.endsWith('"') && cleaned.length >= 2) {
    cleaned = cleaned.slice(1, -1);
  }
  if (stripGitPrefix && (cleaned.startsWith("a/") || cleaned.startsWith("b/"))) {
    cleaned = cleaned.slice(2);
  }
  return cleaned.length > 0 && cleaned !== "/dev/null" ? cleaned : undefined;
}

/** Parses unified git/diff patches into AAP `ToolItem["diffs"]` entries. */
export function parseUnifiedGitPatchToDiffs(
  patchText: string,
  changes?: ReadonlyArray<{ operation?: string; path?: string; oldPath?: string }>,
): NonNullable<ToolItem["diffs"]> {
  const out: NonNullable<ToolItem["diffs"]> = [];
  const normalized = patchText.replace(/\r\n/g, "\n");
  const sections = normalized.includes("diff --git ")
    ? normalized.split(/(?=^diff --git )/m).filter((s) => s.trim().length > 0)
    : [normalized];

  for (let idx = 0; idx < sections.length; idx++) {
    const section = sections[idx]!;
    const lines = section.split("\n");
    let minusPathRaw: string | undefined;
    let plusPathRaw: string | undefined;
    const oldLines: string[] = [];
    const newLines: string[] = [];
    let inHunk = false;
    let sawHunk = false;

    for (const line of lines) {
      if (line.startsWith("--- ")) {
        minusPathRaw = line.slice(4);
        continue;
      }
      if (line.startsWith("+++ ")) {
        plusPathRaw = line.slice(4);
        continue;
      }
      if (line.startsWith("@@ ")) {
        if (sawHunk) {
          oldLines.push("...");
          newLines.push("...");
        }
        inHunk = true;
        sawHunk = true;
        continue;
      }
      if (!inHunk) continue;
      if (line.startsWith("\\ No newline at end of file")) continue;
      if (line.startsWith(" ")) {
        const content = line.slice(1);
        oldLines.push(content);
        newLines.push(content);
      } else if (line.startsWith("-")) {
        oldLines.push(line.slice(1));
      } else if (line.startsWith("+")) {
        newLines.push(line.slice(1));
      }
    }

    const usesABPrefix = Boolean(
      minusPathRaw?.trim().startsWith("a/") && plusPathRaw?.trim().startsWith("b/"),
    );
    const plusPath = plusPathRaw ? normalizePatchHeaderPath(plusPathRaw, usesABPrefix) : undefined;
    const minusPath = minusPathRaw ? normalizePatchHeaderPath(minusPathRaw, usesABPrefix) : undefined;
    const changePath = changes?.[idx]?.path ?? (sections.length === 1 ? changes?.[0]?.path : undefined);
    const filePath = changePath || plusPath || minusPath;
    if (!filePath) continue;

    if (sawHunk) {
      const oldText = oldLines.join("\n");
      const newText = newLines.join("\n");
      out.push({
        path: filePath,
        ...(oldText.length > 0 ? { old_text: oldText } : {}),
        new_text: newText,
      });
    } else {
      out.push({ path: filePath, new_text: section.trim() });
    }
  }

  return out;
}

export interface ElicitationTitledOption {
  const: string;
  title?: string;
  description?: string;
}

export interface ElicitationSchemaProperty {
  type?: string;
  title?: string;
  description?: string;
  enum?: string[];
  enumNames?: string[];
  oneOf?: ElicitationTitledOption[];
  anyOf?: ElicitationTitledOption[];
  default?: unknown;
  items?: {
    type?: string;
    enum?: string[];
    enumNames?: string[];
    oneOf?: ElicitationTitledOption[];
    anyOf?: ElicitationTitledOption[];
  };
}

export interface ElicitationRequestedSchema {
  type?: string;
  properties?: Record<string, ElicitationSchemaProperty>;
  required?: string[];
}

function extractElicitationOptions(
  source:
    | Pick<ElicitationSchemaProperty, "enum" | "enumNames" | "oneOf" | "anyOf">
    | undefined,
): Array<{ value: string; label: string; description?: string }> {
  if (!source) return [];
  const titled = Array.isArray(source.oneOf)
    ? source.oneOf
    : Array.isArray(source.anyOf)
      ? source.anyOf
      : null;
  if (titled && titled.length > 0) {
    const out: Array<{ value: string; label: string; description?: string }> = [];
    for (const entry of titled) {
      if (!entry || typeof entry.const !== "string") continue;
      out.push({
        value: entry.const,
        label: typeof entry.title === "string" && entry.title.trim() ? entry.title : entry.const,
        ...(typeof entry.description === "string" && entry.description.trim()
          ? { description: entry.description }
          : {}),
      });
    }
    if (out.length > 0) return out;
  }
  if (Array.isArray(source.enum) && source.enum.length > 0) {
    return source.enum.map((val, i) => ({
      value: val,
      label: source.enumNames?.[i] ?? val,
    }));
  }
  return [];
}

function isCompanionOtherProperty(
  prop: ElicitationSchemaProperty | undefined,
  required: boolean,
): boolean {
  if (!prop || required) return false;
  if (prop.type !== undefined && prop.type !== "string") return false;
  return extractElicitationOptions(prop).length === 0;
}

/**
 * Maps JSON Schema elicitation fields (including MCP/ACP titled `oneOf` / `items.anyOf` enums
 * and paired optional `${key}_other` custom-answer fields) into AAP `FormField[]`.
 */
export function mapElicitationFields(schema: ElicitationRequestedSchema | undefined): FormField[] {
  const fields: FormField[] = [];
  const props = schema?.properties ?? {};
  const requiredSet = new Set(schema?.required ?? []);
  const foldedOtherKeys = new Set<string>();

  // Identify optional `${key}_other` string fields paired with select fields so they fold into `allow_custom: true`.
  for (const [key, prop] of Object.entries(props)) {
    const isMulti = prop.type === "array" && extractElicitationOptions(prop.items).length > 0;
    const isSingle = prop.type !== "array" && extractElicitationOptions(prop).length > 0;
    if (!isMulti && !isSingle) continue;
    const otherKey = `${key}_other`;
    if (otherKey in props && isCompanionOtherProperty(props[otherKey], requiredSet.has(otherKey))) {
      foldedOtherKeys.add(otherKey);
    }
  }

  for (const [key, prop] of Object.entries(props)) {
    if (foldedOtherKeys.has(key)) continue;
    const hasOther = foldedOtherKeys.has(`${key}_other`);
    const multiOptions = prop.type === "array" ? extractElicitationOptions(prop.items) : [];
    const singleOptions = prop.type !== "array" ? extractElicitationOptions(prop) : [];

    if (multiOptions.length > 0) {
      fields.push({
        id: key,
        label: prop.title ?? key,
        ...(prop.description ? { description: prop.description } : {}),
        required: requiredSet.has(key),
        input: {
          type: "multi_select",
          options: multiOptions,
          ...(hasOther ? { allow_custom: true } : {}),
        },
      });
    } else if (singleOptions.length > 0) {
      fields.push({
        id: key,
        label: prop.title ?? key,
        ...(prop.description ? { description: prop.description } : {}),
        required: requiredSet.has(key),
        input: {
          type: "single_select",
          options: singleOptions,
          ...(hasOther ? { allow_custom: true } : {}),
        },
      });
    } else if (prop.type === "boolean") {
      fields.push({
        id: key,
        label: prop.title ?? key,
        ...(prop.description ? { description: prop.description } : {}),
        required: requiredSet.has(key),
        input: {
          type: "single_select",
          options: [
            { value: "true", label: "Yes" },
            { value: "false", label: "No" },
          ],
        },
      });
    } else {
      fields.push({
        id: key,
        label: prop.title ?? key,
        ...(prop.description ? { description: prop.description } : {}),
        required: requiredSet.has(key),
        input: {
          type: "text",
          ...(typeof prop.default === "string"
            ? { default_value: prop.default }
            : typeof prop.default === "number"
              ? { default_value: String(prop.default) }
              : {}),
        },
      });
    }
  }
  return fields;
}

/**
 * Converts AAP `sessions.interact` form `input` back to ACP/MCP `elicitation/create` `content`:
 * - Splits custom "Other" values from folded `${key}_other` select fields back into `content[otherKey]`.
 * - Coerces string `"true"`/`"false"` back to booleans for `type: "boolean"` schema properties.
 */
export function mapElicitationInputToContent(
  schema: ElicitationRequestedSchema | undefined,
  rawInput: unknown,
): Record<string, unknown> {
  if (!isRecord(rawInput)) return {};
  const props = schema?.properties;
  if (!props) return { ...rawInput };

  const requiredSet = new Set(schema?.required ?? []);
  const content: Record<string, unknown> = {};

  for (const [key, val] of Object.entries(rawInput)) {
    const prop = props[key];
    if (!prop) {
      content[key] = val;
      continue;
    }

    const otherKey = `${key}_other`;
    const hasFoldedOther =
      otherKey in props && isCompanionOtherProperty(props[otherKey], requiredSet.has(otherKey));

    if (prop.type === "array") {
      const options = extractElicitationOptions(prop.items);
      if (hasFoldedOther && options.length > 0 && Array.isArray(val)) {
        const known = new Set(options.map((o) => o.value));
        const selected: string[] = [];
        const custom: string[] = [];
        for (const item of val) {
          if (typeof item !== "string") continue;
          if (known.has(item)) selected.push(item);
          else if (item.trim()) custom.push(item.trim());
        }
        if (selected.length > 0) content[key] = selected;
        if (custom.length > 0) content[otherKey] = custom.join(", ");
        continue;
      }
      content[key] = val;
      continue;
    }

    const singleOptions = extractElicitationOptions(prop);
    if (hasFoldedOther && singleOptions.length > 0 && typeof val === "string") {
      const known = new Set(singleOptions.map((o) => o.value));
      if (known.has(val)) {
        content[key] = val;
      } else if (val.trim()) {
        content[otherKey] = val.trim();
      }
      continue;
    }

    if (prop.type === "boolean") {
      if (val === "true") content[key] = true;
      else if (val === "false") content[key] = false;
      else content[key] = val;
      continue;
    }

    content[key] = val;
  }

  return content;
}

/** Unified JSON-RPC error → AAP error mapping shared by ACP and Antigravity adapters. */
export function mapAcpLikeErrorToAapError(err: unknown): AapError {
  if (err instanceof AapError) return err;
  if (err instanceof JsonRpcRemoteError) {
    const details = isRecord(err.data) ? err.data : undefined;
    if (err.code === -32000) {
      return new AapError("unauthenticated", err.message, {
        retryable: false,
        ...(details ? { details } : {}),
        cause: err,
      });
    }
    if (err.code === -32002) {
      return new AapError("not_found", err.message, {
        retryable: false,
        ...(details ? { details } : {}),
        cause: err,
      });
    }
    if (err.code === -32800) {
      return new AapError("cancelled", err.message, {
        retryable: false,
        ...(details ? { details } : {}),
        cause: err,
      });
    }
    if (err.code === -32601) {
      return new AapError("unsupported_capability", err.message, {
        retryable: false,
        ...(details ? { details } : {}),
        cause: err,
      });
    }
    if (details?.reason === "thread_active_writer") {
      return new AapError("busy", err.message, {
        retryable: true,
        details,
        cause: err,
      });
    }
    return new AapError("internal", err.message, {
      retryable: true,
      ...(details ? { details } : {}),
      cause: err,
    });
  }
  return AapError.fromUnknown(err);
}

/** Unified ACP/JSON-RPC error → AAP `DomainError` classification. */
export function classifyAcpLikeDomainError(err: unknown): DomainError {
  if (err instanceof AapError) {
    if (err.code === "cancelled") return { code: "cancelled", message: err.message, retryable: true };
    if (err.code === "unauthenticated") return { code: "auth_required", message: err.message, retryable: false };
    if (err.code === "not_found") return { code: "not_found", message: err.message, retryable: false };
    return { code: err.code, message: err.message, retryable: err.retryable };
  }
  if (err instanceof JsonRpcRemoteError) {
    if (err.code === -32000) return { code: "auth_required", message: err.message, retryable: false };
    if (err.code === -32002) return { code: "not_found", message: err.message, retryable: false };
    if (err.code === -32800) return { code: "cancelled", message: err.message, retryable: true };
    const lower = err.message.toLowerCase();
    if (lower.includes("rate limit") || lower.includes("429") || lower.includes("quota")) {
      return { code: "rate_limited", message: err.message, retryable: true };
    }
    if (lower.includes("context") && (lower.includes("limit") || lower.includes("overflow") || lower.includes("too long"))) {
      return { code: "context_overflow", message: err.message, retryable: false };
    }
    return { code: "provider_error", message: err.message, retryable: true };
  }
  const message = err instanceof Error ? err.message : String(err);
  return { code: "provider_error", message, retryable: true };
}
