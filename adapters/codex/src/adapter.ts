import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";

import {
  AAP_PROTOCOL_VERSION,
  AapError,
  AapSessionEngine,
  cap,
  type AapHandler,
  type AgentDescriptor,
  type AgentsWatchEvent,
  type AuthenticateResult,
  type CallOptions,
  type Command,
  type CreateSessionRequest,
  type CreateSessionResponse,
  type ID,
  type InspectContextRequest,
  type InspectContextResponse,
  type Interaction,
  type RunSessionActionResponse,
  type Selection,
  type SelectionValue,
  type SendResult,
  type Session,
  type SessionsWatchEvent,
  type SlotSnapshot,
  type SlotSummary,
  type SlotWatchEvent,
  type Snapshot,
  type TimelineItem,
  type TimelineSlice,
  type Turn,
  type WatchEvent,
} from "@anywhere-labs/aap";

import { CODEX_MODES, buildCodexCapabilities, buildCodexPreSessionSelections, type CodexCatalog } from "./mapper.js";
import { CodexRpc, type CodexRpcLike, type ServerRequestHandler } from "./rpc.js";

export interface CodexAdapterOptions {
  agentId?: string;
  agentTitle?: string;
  defaultCwd?: string;
  codexExecutable?: string;
  codexArgs?: string[];
  env?: NodeJS.ProcessEnv;
  onStderr?: (line: string) => void;
  /** Inject an RPC connection instead of spawning `codex app-server` (used by tests). */
  rpc?: CodexRpcLike;
  /** Called once when the `codex app-server` process dies on its own (not on `close()`). */
  onExit?: (reason: string) => void;
}

interface SessionState {
  id: ID;
  threadId: string;
  cwd: string;
  model?: string;
  effort?: string;
  mode: string;
  exists: boolean;
  hydration: Promise<void> | null;
  turn: { id: ID; interrupted: boolean } | null;
}

function canonicalCwd(dir: string): string {
  try {
    return realpathSync(dir);
  } catch {
    return dir;
  }
}

/** The permission level a Codex config already sets, so a new session starts where the user's settings put it. */
function modeFromConfig(config: Record<string, unknown> | undefined): string | undefined {
  if (!config) return undefined;
  if (config.sandbox_mode === "danger-full-access" || config.approval_policy === "never") return "bypass";
  if (config.approvals_reviewer === "auto_review") return "auto";
  return "default";
}

export class CodexAdapter implements AapHandler {
  readonly engine = new AapSessionEngine();
  protected readonly agentId: string;
  protected readonly agentTitle: string;
  protected readonly defaultCwd: string;
  protected readonly rpc: CodexRpcLike;
  protected catalog: CodexCatalog | null = null;
  protected catalogInflight: Promise<CodexCatalog> | null = null;
  protected readonly states = new Map<ID, SessionState>();
  protected closed = false;

  protected constructor(protected readonly options: CodexAdapterOptions) {
    this.agentId = options.agentId ?? "codex";
    this.agentTitle = options.agentTitle ?? "Codex";
    this.defaultCwd = canonicalCwd(options.defaultCwd ?? process.cwd());
    this.rpc =
      options.rpc ??
      new CodexRpc({
        executable: options.codexExecutable,
        args: options.codexArgs,
        cwd: this.defaultCwd,
        env: options.env,
        onStderr: options.onStderr,
      });
    this.rpc.setServerRequestHandler(this.handleServerRequest.bind(this));
    this.rpc.onNotification(this.onNotification);
    this.rpc.onClose((reason) => {
      this.syncAgentDescriptor(reason);
      if (this.closed) return;
      try {
        this.options.onExit?.(reason);
      } catch {
        // A host callback's failure must not break teardown.
      }
    });
    this.syncAgentDescriptor();
  }

  static async connect(options: CodexAdapterOptions = {}): Promise<CodexAdapter> {
    const adapter = new CodexAdapter(options);
    await adapter.initialize();
    return adapter;
  }

  protected async initialize(): Promise<void> {
    try {
      await this.rpc.request("initialize", {
        clientInfo: { name: "aap-adapter-codex", title: "AAP Adapter", version: "0.1.0" },
        capabilities: { experimentalApi: true },
      });
      this.rpc.notify("initialized");
      await this.loadCatalog();
    } catch (err) {
      this.syncAgentDescriptor(String(err instanceof Error ? err.message : err));
    }
  }

  async close(): Promise<void> {
    this.closed = true;
    this.rpc.close();
  }

  protected agentRef() {
    return { id: this.agentId, title: this.agentTitle };
  }

  protected syncAgentDescriptor(error?: string): void {
    const desc: AgentDescriptor = {
      id: this.agentId,
      title: this.agentTitle,
      protocol_version: AAP_PROTOCOL_VERSION,
      status: error ? "error" : "ready",
      ...(error ? { error_message: error } : {}),
      auth: { status: "authenticated", methods: [] },
      capabilities: {
        create_session: cap(true, !error, error ? "agent_error" : undefined),
        get_sessions: cap(true, true),
        watch_sessions: cap(true, true),
        inspect_context: cap(true, true),
      },
    };
    this.engine.upsertAgent(desc);
  }

  protected async loadCatalog(): Promise<CodexCatalog> {
    if (this.catalog) return this.catalog;
    if (this.catalogInflight) return this.catalogInflight;
    this.catalogInflight = (async () => {
      const models = await this.rpc.request<{ data: unknown[] }>("model/list", {});
      const profiles = await this.rpc.request<{ data: unknown[] }>("permissionProfile/list", {});
      const defaultMode = await this.rpc
        .request<{ config?: Record<string, unknown> }>("config/read", { includeLayers: false })
        .then((r) => modeFromConfig(r.config))
        .catch(() => undefined);
      const catalog: CodexCatalog = {
        models: (models.data ?? []).slice(0, 10).map((m: any) => ({
          id: m.id ?? "unknown",
          displayName: m.displayName ?? m.id ?? "Model",
          description: m.description ?? "",
          efforts: (m.supportedReasoningEfforts ?? []).map((e: any) => e.reasoningEffort ?? "medium"),
          defaultEffort: m.defaultReasoningEffort ?? "medium",
        })),
        profiles: (profiles.data ?? []).slice(0, 10).map((p: any) => ({
          id: p.id ?? "default",
          description: p.description ?? null,
          allowed: p.allowed !== false,
        })),
        ...(defaultMode ? { defaultMode } : {}),
      };
      this.catalog = catalog;
      this.catalogInflight = null;
      this.syncAgentDescriptor();
      return catalog;
    })();
    return this.catalogInflight;
  }

  protected readonly pending = new Map<ID, { sessionId: ID; method: string; params: Record<string, any>; resolve: (result: unknown) => void }>();

  protected cancelResult(method: string): unknown {
    if (method === "item/tool/requestUserInput") return { answers: {} };
    if (method === "item/permissions/requestApproval") return { permissions: {}, scope: "turn" };
    if (method === "mcpServer/elicitation/request") return { action: "cancel", content: null, _meta: null };
    return { decision: "cancel" };
  }

  /** Answers every request still waiting for the user, so the app-server does not hang on a finished turn. */
  protected cancelPending(st: SessionState): void {
    for (const [id, p] of [...this.pending.entries()]) {
      if (p.sessionId !== st.id) continue;
      try {
        this.engine.closeInteraction(st.id, id);
      } catch {
        // Already closed.
      }
      this.pending.delete(id);
      p.resolve(this.cancelResult(p.method));
    }
  }

  protected handleServerRequest: ServerRequestHandler = (method, params) => {
    const p = (typeof params === "object" && params !== null ? params : {}) as Record<string, any>;
    const st = this.stateByThread(p.threadId);
    const known = [
      "item/commandExecution/requestApproval",
      "item/fileChange/requestApproval",
      "item/permissions/requestApproval",
      "item/tool/requestUserInput",
      "mcpServer/elicitation/request",
    ];
    if (!known.includes(method)) return Promise.reject(new Error(`Unsupported server request: ${method}`));
    if (!st) return Promise.resolve(this.cancelResult(method));
    return new Promise<unknown>((resolve) => {
      const id = `int_${randomUUID()}`;
      const turnId = st.turn?.id ?? (typeof p.turnId === "string" ? p.turnId : undefined);
      const base = {
        id,
        blocking: true,
        ...(turnId ? { turn_id: turnId } : {}),
        ...(typeof p.itemId === "string" ? { item_id: p.itemId } : {}),
        created_at: new Date().toISOString(),
        ext: { "codex/method": method },
      };
      let interaction: Interaction;
      if (method === "item/commandExecution/requestApproval") {
        const detail = [p.reason, p.command ? `$ ${p.command}` : undefined, p.cwd ? `cwd: ${p.cwd}` : undefined].filter(Boolean).join("\n");
        interaction = {
          ...base,
          role: "permission",
          title: p.command ? `Run ${this.clipText(String(p.command), 80)}` : "Codex wants to run a command",
          ...(detail ? { summary: detail } : {}),
          actions: [
            { id: "allow", kind: "button", label: "Allow", tone: "accent" },
            { id: "allow_always", kind: "button", label: "Allow for this session" },
            { id: "deny", kind: "button", label: "Deny", tone: "danger" },
          ],
        };
      } else if (method === "item/fileChange/requestApproval") {
        const detail = [p.reason, p.grantRoot ? `Root: ${p.grantRoot}` : undefined].filter(Boolean).join("\n");
        interaction = {
          ...base,
          role: "permission",
          title: "Codex wants to change files",
          ...(detail ? { summary: detail } : {}),
          actions: [
            { id: "allow", kind: "button", label: "Allow", tone: "accent" },
            { id: "allow_always", kind: "button", label: "Allow for this session" },
            { id: "deny", kind: "button", label: "Deny", tone: "danger" },
          ],
        };
      } else if (method === "item/permissions/requestApproval") {
        interaction = {
          ...base,
          role: "permission",
          title: "Codex asks for more permissions",
          ...(p.reason ? { summary: String(p.reason) } : {}),
          actions: [
            { id: "allow", kind: "button", label: "Allow this turn", tone: "accent" },
            { id: "allow_always", kind: "button", label: "Allow for this session" },
            { id: "deny", kind: "button", label: "Deny", tone: "danger" },
          ],
        };
      } else if (method === "item/tool/requestUserInput") {
        const questions: any[] = Array.isArray(p.questions) ? p.questions : [];
        const fields = questions.map((q) => ({
          id: String(q.id),
          label: String(q.question ?? q.header ?? ""),
          ...(q.header ? { description: String(q.header) } : {}),
          required: true,
          input: Array.isArray(q.options) && q.options.length > 0
            ? {
                type: "single_select",
                allow_custom: q.isOther === true,
                options: q.options.map((o: any) => ({ value: String(o.label), label: String(o.label), ...(o.description ? { description: String(o.description) } : {}) })),
              }
            : { type: "text", ...(q.isSecret === true ? { secret: true } : {}) },
        })) as any[];
        interaction = {
          ...base,
          role: "question",
          title: fields.length === 1 ? fields[0].label : "Codex has questions",
          actions: [
            { id: "submit", kind: "form", label: "Answer", fields, submit_label: "Submit" },
            { id: "decline", kind: "button", label: "Skip" },
          ],
        };
      } else {
        interaction = {
          ...base,
          role: "permission",
          title: `${String(p.serverName ?? "An MCP server")} asks for input`,
          ...(p.message ? { summary: String(p.message) } : {}),
          actions: [
            ...(p.url ? [{ id: "open", kind: "open_url" as const, label: "Open", url: String(p.url) }] : []),
            { id: "accept", kind: "button", label: "Continue", tone: "accent" },
            { id: "decline", kind: "button", label: "Decline", tone: "danger" },
          ],
        };
      }
      this.pending.set(id, { sessionId: st.id, method, params: p, resolve });
      this.engine.putInteraction(st.id, interaction);
    });
  };

  async interact(
    params: { session_id: ID; interaction_id: ID; action_id: string; input?: unknown },
    _ctx: CallOptions,
  ): Promise<{ resolved: boolean }> {
    const st = this.state(params.session_id);
    const pending = this.pending.get(params.interaction_id);
    if (!pending) {
      // Throws `interaction_closed` when it was answered already, `not_found` when it never existed.
      this.engine.closeInteraction(st.id, params.interaction_id);
      throw new AapError("internal", `Interaction ${params.interaction_id} has no pending request`);
    }
    if (pending.sessionId !== st.id) throw new AapError("invalid_argument", `Interaction ${params.interaction_id} belongs to another session`);
    const interaction = this.engine.getInteraction(st.id, params.interaction_id);
    if (interaction && !interaction.actions.some((a) => a.id === params.action_id)) {
      throw new AapError("invalid_argument", `Unknown action: ${params.action_id}`);
    }
    const action = params.action_id;
    let result: unknown;
    switch (pending.method) {
      case "item/commandExecution/requestApproval":
      case "item/fileChange/requestApproval":
        result = { decision: action === "allow" ? "accept" : action === "allow_always" ? "acceptForSession" : "decline" };
        break;
      case "item/permissions/requestApproval":
        result =
          action === "deny"
            ? { permissions: {}, scope: "turn" }
            : { permissions: pending.params.permissions ?? {}, scope: action === "allow_always" ? "session" : "turn" };
        break;
      case "item/tool/requestUserInput": {
        const answers: Record<string, { answers: string[] }> = {};
        if (action !== "decline") {
          const values = typeof params.input === "object" && params.input !== null ? (params.input as Record<string, unknown>) : {};
          for (const q of Array.isArray(pending.params.questions) ? pending.params.questions : []) {
            const v = values[String(q.id)];
            answers[String(q.id)] = { answers: Array.isArray(v) ? v.map(String) : typeof v === "string" && v ? [v] : [] };
          }
        }
        result = { answers };
        break;
      }
      default:
        result = { action: action === "accept" ? "accept" : "decline", content: null, _meta: null };
    }
    // First responder wins: throws `interaction_closed` if someone else answered meanwhile.
    this.engine.closeInteraction(st.id, params.interaction_id);
    this.pending.delete(params.interaction_id);
    pending.resolve(result);
    return { resolved: true };
  }

  // ── Notification mapping ──────────────────────────────────────────────────────────────────────

  protected readonly texts = new Map<string, { sessionId: ID; turnId: ID; seq: number; type: "message" | "thinking"; text: string; dirty: boolean }>();
  protected flushTimer: NodeJS.Timeout | null = null;

  protected stateByThread(threadId: unknown): SessionState | undefined {
    return typeof threadId === "string" ? this.states.get(threadId) : undefined;
  }

  protected scheduleFlush(): void {
    if (this.flushTimer) return;
    this.flushTimer = setTimeout(() => this.flush(), 40);
  }

  protected flush(): void {
    if (this.flushTimer) clearTimeout(this.flushTimer);
    this.flushTimer = null;
    for (const [itemId, acc] of this.texts) {
      if (!acc.dirty) continue;
      acc.dirty = false;
      if (!this.engine.hasSession(acc.sessionId)) continue;
      this.engine.upsertItem(
        acc.sessionId,
        acc.turnId,
        acc.type === "message"
          ? { id: itemId, seq: acc.seq, type: "message", parts: [{ type: "text", text: acc.text }] }
          : { id: itemId, seq: acc.seq, type: "thinking", text: acc.text },
      );
    }
  }

  protected ensureTurnFor(st: SessionState, turnId: string): ID {
    if (st.turn) return st.turn.id;
    st.turn = { id: turnId, interrupted: false };
    this.engine.upsertTurn(st.id, {
      id: turnId,
      seq: this.engine.allocateTurnSeq(st.id),
      status: "running",
      started_at: new Date().toISOString(),
      checkpoint: { files_restorable: false },
      items: [],
    });
    this.syncHeader(st);
    return turnId;
  }

  protected onNotification = (method: string, params: unknown): void => {
    if (typeof params !== "object" || params === null) return;
    const p = params as Record<string, any>;
    const st = this.stateByThread(p.threadId ?? p.turn?.threadId);
    if (!st) return;
    switch (method) {
      case "turn/started":
        if (p.turn?.id) this.ensureTurnFor(st, String(p.turn.id));
        return;
      case "item/started":
      case "item/completed":
        this.onItem(st, String(p.turnId ?? st.turn?.id ?? ""), p.item, method === "item/completed");
        return;
      case "item/agentMessage/delta":
        this.onTextDelta(st, String(p.turnId), String(p.itemId), "message", String(p.delta ?? ""));
        return;
      case "item/reasoning/summaryTextDelta":
      case "item/reasoning/textDelta":
        this.onTextDelta(st, String(p.turnId), String(p.itemId), "thinking", String(p.delta ?? ""));
        return;
      case "item/commandExecution/outputDelta":
        this.onOutputDelta(st, String(p.itemId), String(p.delta ?? ""));
        return;
      case "thread/name/updated":
        if (typeof p.threadName === "string" && p.threadName) {
          const title = this.clipText(p.threadName, 80);
          this.engine.updateSession(st.id, (cur) => ({ ...cur, title }));
        }
        return;
      case "thread/tokenUsage/updated":
        this.onTokenUsage(st, p.tokenUsage);
        return;
      case "turn/completed":
        this.onTurnCompleted(st, p.turn);
        return;
      case "error":
        if (p.willRetry !== true && st.turn) {
          this.flush();
          this.finishTurn(st, "error", { code: "codex_error", message: String(p.error?.message ?? "Codex stopped with an error"), retryable: false });
        }
        return;
      default:
        return;
    }
  };

  protected onTextDelta(st: SessionState, turnId: string, itemId: string, type: "message" | "thinking", delta: string): void {
    if (!delta) return;
    const turn = this.ensureTurnFor(st, turnId);
    let acc = this.texts.get(itemId);
    if (!acc) {
      acc = { sessionId: st.id, turnId: turn, seq: this.engine.allocateItemSeq(st.id, turn), type, text: "", dirty: false };
      this.texts.set(itemId, acc);
    }
    acc.text += delta;
    acc.dirty = true;
    this.scheduleFlush();
  }

  protected onOutputDelta(st: SessionState, itemId: string, delta: string): void {
    const turnId = st.turn?.id;
    if (!turnId || !delta) return;
    const item = this.engine.getTurn(st.id, turnId)?.items.find((it) => it.id === itemId);
    if (!item || item.type !== "tool") return;
    const prev = typeof item.output === "string" ? item.output : "";
    this.engine.upsertItem(st.id, turnId, { ...item, output: (prev + delta).slice(-20000) });
  }

  protected onTokenUsage(st: SessionState, usage: any): void {
    if (!usage) return;
    const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.round(v) : undefined);
    const used = num(usage.last?.totalTokens);
    const limit = num(usage.modelContextWindow);
    const input = num(usage.total?.inputTokens);
    const output = num(usage.total?.outputTokens);
    this.engine.updateSession(st.id, (cur) => ({
      ...cur,
      usage: {
        ...(cur.usage ?? {}),
        ...(input !== undefined ? { input_tokens: input } : {}),
        ...(output !== undefined ? { output_tokens: output } : {}),
        ...(used !== undefined ? { context_used_tokens: used } : {}),
        ...(limit ? { context_limit_tokens: limit } : {}),
      },
    }));
  }

  protected onTurnCompleted(st: SessionState, turn: any): void {
    this.flush();
    if (!st.turn) return;
    const status = String(turn?.status ?? "completed");
    if (status === "failed") {
      this.finishTurn(st, "error", { code: "codex_error", message: String(turn?.error?.message ?? "Codex stopped with an error"), retryable: false });
    } else if (status === "interrupted" || st.turn.interrupted) {
      this.finishTurn(st, "interrupted");
    } else {
      this.finishTurn(st, "completed");
    }
    for (const [id, acc] of this.texts) if (acc.sessionId === st.id) this.texts.delete(id);
  }

  protected onItem(st: SessionState, turnId: string, item: any, done: boolean): void {
    if (!item || typeof item.id !== "string") return;
    const turn = this.replay ?? this.ensureTurnFor(st, turnId);
    const id = item.id as string;
    const upsert = (it: TimelineItem): void =>
      void this.engine.upsertItem(st.id, turn, it, this.replay ? { silent: true } : undefined);
    const existing = this.engine.getTurn(st.id, turn)?.items.find((it) => it.id === id);
    const seq = existing?.seq ?? this.texts.get(id)?.seq ?? this.engine.allocateItemSeq(st.id, turn);
    switch (item.type) {
      case "userMessage": {
        // Live, the adapter already recorded the user's message when it sent it; only history needs it.
        if (!this.replay) return;
        const parts = (Array.isArray(item.content) ? item.content : []).flatMap((c: any) =>
          c?.type === "text" && typeof c.text === "string" && c.text ? [{ type: "text" as const, text: c.text }] : [],
        );
        if (parts.length > 0) upsert({ id, seq, type: "user", parts });
        return;
      }
      case "agentMessage":
        if (done && typeof item.text === "string" && item.text.trim()) {
          this.texts.delete(id);
          upsert({ id, seq, type: "message", parts: [{ type: "text", text: item.text }] });
        }
        return;
      case "reasoning": {
        if (!done) return;
        const text = [...(item.summary ?? []), ...(item.content ?? [])].join("\n").trim();
        this.texts.delete(id);
        if (text) upsert({ id, seq, type: "thinking", text });
        return;
      }
      case "plan":
        if (done && typeof item.text === "string") upsert({ id, seq, type: "message", parts: [{ type: "text", text: item.text }] });
        return;
      case "commandExecution":
        upsert({
          id,
          seq,
          type: "tool",
          title: this.clipText(String(item.command ?? "Shell"), 120),
          kind: "execute",
          status: done ? (item.status === "completed" && (item.exitCode ?? 0) === 0 ? "completed" : "failed") : "in_progress",
          input: { command: item.command, cwd: item.cwd },
          ...(done ? { output: { output: item.aggregatedOutput ?? "", exit_code: item.exitCode ?? null } } : existing && existing.type === "tool" && existing.output !== undefined ? { output: existing.output } : {}),
        });
        return;
      case "fileChange": {
        const changes: any[] = Array.isArray(item.changes) ? item.changes : [];
        upsert({
          id,
          seq,
          type: "tool",
          title: changes.length === 1 ? `Edit ${changes[0].path}` : `Edit ${changes.length} files`,
          kind: "edit",
          status: done ? (item.status === "completed" ? "completed" : "failed") : "in_progress",
          input: { paths: changes.map((c) => c.path) },
          locations: changes.filter((c) => typeof c.path === "string" && c.path).map((c) => ({ path: c.path })),
          diffs: changes.filter((c) => typeof c.path === "string" && c.path).map((c) => ({ path: c.path, new_text: String(c.diff ?? "") })),
        });
        return;
      }
      case "mcpToolCall":
        upsert({
          id,
          seq,
          type: "tool",
          title: `${item.server}: ${item.tool}`,
          kind: "mcp",
          status: done ? (item.status === "completed" && !item.error ? "completed" : "failed") : "in_progress",
          input: item.arguments,
          ...(done ? { output: item.error ? { error: item.error.message } : item.result } : {}),
        });
        return;
      case "dynamicToolCall":
        upsert({
          id,
          seq,
          type: "tool",
          title: String(item.tool ?? "Tool"),
          kind: "other",
          status: done ? (item.success === false ? "failed" : "completed") : "in_progress",
          input: item.arguments,
          ...(done ? { output: item.contentItems } : {}),
        });
        return;
      case "webSearch":
        upsert({
          id,
          seq,
          type: "tool",
          title: this.clipText(`Search ${String(item.query ?? "")}`.trim(), 120),
          kind: "search",
          status: done ? "completed" : "in_progress",
          input: { query: item.query },
        });
        return;
      case "imageView":
        upsert({ id, seq, type: "tool", title: `View ${String(item.path ?? "image")}`, kind: "read", status: "completed", input: { path: item.path } });
        return;
      case "contextCompaction":
        if (done) upsert({ id, seq, type: "notice", kind: "compaction", title: "Context compacted" });
        return;
      default:
        return;
    }
  }

  async getAgents(_p: Record<string, never>, _c: CallOptions): Promise<{ agents: AgentDescriptor[] }> {
    return { agents: this.engine.getAgents() };
  }

  watchAgents(_p: Record<string, never>, ctx: CallOptions): AsyncIterable<AgentsWatchEvent> {
    return this.engine.watchAgents(ctx.signal);
  }

  async authenticate(): Promise<AuthenticateResult> {
    return { status: "authenticated" };
  }

  async inspectContext(params: InspectContextRequest, _ctx: CallOptions): Promise<InspectContextResponse> {
    const catalog = await this.loadCatalog();
    const selections = buildCodexPreSessionSelections(catalog, params.draft_selections ?? {});
    return {
      agent: this.agentRef(),
      capabilities: buildCodexCapabilities({ running: false }),
      selections,
      commands: [],
    };
  }

  protected listedAt = 0;
  protected listInflight: Promise<void> | null = null;

  protected toIso(ts: unknown): string {
    const n = typeof ts === "number" && Number.isFinite(ts) ? ts : Date.now();
    return new Date(n < 1e12 ? n * 1000 : n).toISOString();
  }

  protected clipText(text: string, max: number): string {
    const one = text.replace(/\s+/gu, " ").trim();
    return one.length > max ? `${one.slice(0, max - 1)}…` : one;
  }

  protected newState(id: ID, cwd: string, exists: boolean): SessionState {
    const st: SessionState = { id, threadId: exists ? id : "", cwd, mode: this.catalog?.defaultMode ?? "default", exists, hydration: null, turn: null };
    this.states.set(id, st);
    return st;
  }

  protected selectionsFor(st: SessionState): Selection[] {
    return buildCodexPreSessionSelections(this.catalog ?? { models: [], profiles: [] }, {
      ...(st.model ? { model: st.model } : {}),
      ...(st.effort ? { effort: st.effort } : {}),
      mode: st.mode,
    });
  }

  protected sessionFromThread(t: any, st: SessionState): Session {
    return {
      id: String(t.id),
      agent: this.agentRef(),
      native_session_id: String(t.id),
      title: this.clipText(String(t.name || t.preview || "Untitled"), 80),
      cwd: t.cwd ? canonicalCwd(String(t.cwd)) : st.cwd,
      ...(t.gitInfo?.branch ? { branch: String(t.gitInfo.branch) } : {}),
      status: "idle",
      created_at: this.toIso(t.createdAt),
      updated_at: this.toIso(t.updatedAt),
      capabilities: buildCodexCapabilities({ running: false }),
      selections: this.selectionsFor(st),
      commands: [],
      actions: [],
    };
  }

  /** Picks up threads from `thread/list`, including ones the Codex CLI or app created outside the adapter. */
  protected async refreshSessions(force = false): Promise<void> {
    if (!force && Date.now() - this.listedAt < 3000) return;
    if (this.listInflight) return this.listInflight;
    this.listInflight = (async () => {
      try {
        let cursor: string | null = null;
        let seen = 0;
        do {
          const page: { data?: any[]; nextCursor?: string | null } = await this.rpc.request("thread/list", {
            limit: 100,
            archived: false,
            ...(cursor ? { cursor } : {}),
          });
          for (const t of page.data ?? []) {
            seen += 1;
            const known = this.states.get(String(t.id));
            if (!known) {
              const st = this.newState(String(t.id), t.cwd ? canonicalCwd(String(t.cwd)) : this.defaultCwd, true);
              st.model = typeof t.model === "string" ? t.model : undefined;
              st.effort = typeof t.reasoningEffort === "string" ? t.reasoningEffort : undefined;
              this.engine.registerSession(this.sessionFromThread(t, st));
              continue;
            }
            known.exists = true;
            if (known.turn) continue;
            const title = this.clipText(String(t.name || t.preview || "Untitled"), 80);
            this.engine.updateSession(known.id, (cur) => ({ ...cur, title, updated_at: this.toIso(t.updatedAt) }));
          }
          cursor = page.nextCursor ?? null;
        } while (cursor && seen < 300);
        this.listedAt = Date.now();
      } finally {
        this.listInflight = null;
      }
    })();
    return this.listInflight;
  }

  async getSessions(
    params: { agent?: string; cwd?: string; cursor?: string; limit?: number },
    _ctx: CallOptions,
  ): Promise<{ sessions: Session[]; next_cursor?: string }> {
    await this.refreshSessions().catch(() => undefined);
    return {
      sessions: this.engine.listSessions({
        ...(params.agent ? { agent: params.agent } : {}),
        ...(params.cwd ? { cwd: canonicalCwd(params.cwd) } : {}),
        ...(params.limit !== undefined ? { limit: params.limit } : {}),
      }),
    };
  }

  async *watchSessions(params: { agent?: string; cwd?: string }, ctx: CallOptions): AsyncIterable<SessionsWatchEvent> {
    await this.refreshSessions().catch(() => undefined);
    yield* this.engine.watchSessions(
      { ...(params.agent ? { agent: params.agent } : {}), ...(params.cwd ? { cwd: canonicalCwd(params.cwd) } : {}) },
      ctx.signal,
    );
  }

  async getSession(params: { session_id: ID }, _ctx: CallOptions): Promise<{ session: Session }> {
    if (!this.engine.hasSession(params.session_id)) await this.refreshSessions(true).catch(() => undefined);
    return { session: this.engine.getSession(params.session_id) };
  }

  async createSession(params: CreateSessionRequest, ctx: CallOptions): Promise<CreateSessionResponse> {
    const catalog = await this.loadCatalog();
    const cwd = params.cwd ? canonicalCwd(params.cwd) : this.defaultCwd;
    const wantedModel = params.selections?.model;
    // The session id is the thread id, so notifications, listings and other processes all agree on it.
    const started = await this.rpc.request<{ thread: { id: string } }>("thread/start", {
      cwd,
      ...(typeof wantedModel === "string" ? { model: wantedModel } : {}),
    });
    const id = String(started.thread.id);
    const st = this.newState(id, cwd, true);
    const selections = buildCodexPreSessionSelections(catalog, params.selections ?? {});
    const pick = (sid: string): string | undefined => {
      const value = selections.find((s) => s.id === sid)?.value;
      return typeof value === "string" ? value : undefined;
    };
    st.model = pick("model");
    st.effort = pick("effort");
    st.mode = pick("mode") ?? this.catalog?.defaultMode ?? "default";
    st.hydration = Promise.resolve();
    this.engine.registerSession({
      id,
      agent: this.agentRef(),
      native_session_id: id,
      title: params.title ?? "New conversation",
      cwd: st.cwd,
      status: "idle",
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
      capabilities: buildCodexCapabilities({ running: false }),
      selections,
      commands: [],
      actions: [],
    });
    return { session: this.engine.getSession(id) };
  }

  protected state(sessionId: ID): SessionState {
    const st = this.states.get(sessionId);
    if (!st) throw new AapError("not_found", `Session not found: ${sessionId}`);
    return st;
  }

  async renameSession(params: { session_id: ID; title: string }, _ctx: CallOptions): Promise<{ session: Session }> {
    const st = this.state(params.session_id);
    const title = params.title.trim();
    if (!title) throw new AapError("invalid_argument", "Title must not be empty");
    if (st.exists) await this.rpc.request("thread/name/set", { threadId: st.threadId, name: title });
    return { session: this.engine.updateSession(st.id, (cur) => ({ ...cur, title })) };
  }

  async deleteSession(params: { session_id: ID }, _ctx: CallOptions): Promise<{ ok: true }> {
    const st = this.state(params.session_id);
    if (st.turn) throw new AapError("busy", "A turn is running; interrupt it before deleting the conversation");
    if (st.exists) await this.rpc.request("thread/delete", { threadId: st.threadId });
    this.states.delete(st.id);
    this.engine.deleteSession(st.id);
    return { ok: true };
  }

  async forkSession(
    params: { session_id: ID; upto_turn_id?: ID; title?: string },
    _ctx: CallOptions,
  ): Promise<{ session: Session }> {
    const st = this.state(params.session_id);
    if (st.turn) throw new AapError("busy", "A turn is running; wait for it to finish before forking");
    if (!st.exists) throw new AapError("invalid_argument", "Nothing to fork: the conversation has no messages yet");
    const res = await this.rpc.request<{ thread: any }>("thread/fork", {
      threadId: st.threadId,
      ...(params.upto_turn_id ? { lastTurnId: params.upto_turn_id } : {}),
      excludeTurns: true,
    });
    const forkedId = String(res.thread.id);
    const source = this.engine.getSession(st.id);
    const title = params.title ?? `${source.title} (fork)`;
    await this.rpc.request("thread/name/set", { threadId: forkedId, name: title });
    const next = this.newState(forkedId, st.cwd, true);
    next.model = st.model;
    next.effort = st.effort;
    next.mode = st.mode;
    const now = new Date().toISOString();
    this.engine.registerSession({
      ...source,
      id: forkedId,
      native_session_id: forkedId,
      title,
      status: "idle",
      created_at: now,
      updated_at: now,
      capabilities: buildCodexCapabilities({ running: false }),
      selections: this.selectionsFor(next),
      usage: undefined,
      forked_from: { session_id: st.id, ...(params.upto_turn_id ? { turn_id: params.upto_turn_id } : {}) },
    });
    return { session: this.engine.getSession(forkedId) };
  }

  async rewindSession(): Promise<{ epoch: string }> {
    throw new AapError("unsupported_capability", "Codex does not support file rewind");
  }

  async runSessionAction(
    params: { session_id: ID; action_id: string; input?: string },
    _ctx: CallOptions,
  ): Promise<RunSessionActionResponse> {
    const st = this.state(params.session_id);
    if (params.action_id !== "reload") {
      throw new AapError("unsupported_capability", `Unknown session action: ${params.action_id}`);
    }
    const cur = this.engine.getSession(st.id);
    if (st.turn || cur.status === "running" || cur.status === "waiting_interaction") {
      throw new AapError("busy", "Wait for the running turn to finish before reloading");
    }
    for (const slot of this.engine.getSnapshot(st.id, 0).slots) {
      this.engine.deleteSlot(st.id, slot.id);
    }
    this.engine.resetTimelineEpoch(st.id, []);
    st.hydration = null;
    await this.ensureHydrated(st);
    // hydrate() replays turns silently; rotate epoch once more so active watchers receive the freshly read turns.
    this.engine.resetTimelineEpoch(st.id, this.engine.getTurns(st.id));
    return { session: this.engine.getSession(st.id) };
  }

  async getSnapshot(params: { session_id: ID; max_turns?: number }, _ctx: CallOptions): Promise<Snapshot> {
    const st = this.state(params.session_id);
    await this.ensureHydrated(st);
    return this.engine.getSnapshot(st.id, params.max_turns ?? 50);
  }

  async getTimeline(
    params: { session_id: ID; slot_id?: ID; epoch?: string; before_turn_seq?: number; max_turns: number },
    _ctx: CallOptions,
  ): Promise<TimelineSlice> {
    const st = this.state(params.session_id);
    await this.ensureHydrated(st);
    return this.engine.getTimeline({
      session_id: st.id,
      ...(params.slot_id !== undefined ? { slot_id: params.slot_id } : {}),
      ...(params.epoch !== undefined ? { epoch: params.epoch } : {}),
      ...(params.before_turn_seq !== undefined ? { before_turn_seq: params.before_turn_seq } : {}),
      max_turns: params.max_turns,
    });
  }

  async *watchSession(params: { session_id: ID; max_turns?: number }, ctx: CallOptions): AsyncIterable<WatchEvent> {
    const st = this.state(params.session_id);
    await this.ensureHydrated(st);
    yield* this.engine.watchSession(st.id, params.max_turns ?? 50, ctx.signal);
  }

  async getSlot(params: { session_id: ID; slot_id: ID; max_turns?: number }, _ctx: CallOptions): Promise<SlotSnapshot> {
    const st = this.state(params.session_id);
    await this.ensureHydrated(st);
    return this.engine.getSlotSnapshot(st.id, params.slot_id, params.max_turns ?? 50);
  }

  async *watchSlot(
    params: { session_id: ID; slot_id: ID; max_turns?: number },
    ctx: CallOptions,
  ): AsyncIterable<SlotWatchEvent> {
    const st = this.state(params.session_id);
    await this.ensureHydrated(st);
    yield* this.engine.watchSlot(st.id, params.slot_id, params.max_turns ?? 50, ctx.signal);
  }

  protected ensureHydrated(st: SessionState): Promise<void> {
    if (!st.hydration) {
      st.hydration = this.hydrate(st).catch((err: unknown) => {
        st.hydration = null;
        throw AapError.fromUnknown(err);
      });
    }
    return st.hydration;
  }

  /** Set while a stored thread is replayed into the timeline: the turn being filled. */
  protected replay: ID | null = null;

  /** Loads a stored thread's turns into the timeline by replaying them through the live item mapping. */
  protected async hydrate(st: SessionState): Promise<void> {
    if (!st.exists || st.turn) return;
    const res = await this.rpc.request<{ thread?: { turns?: any[] } }>("thread/read", { threadId: st.threadId, includeTurns: true });
    if (st.turn) return;
    for (const t of res.thread?.turns ?? []) {
      const id = String(t.id);
      const status = t.status === "failed" ? "error" : t.status === "interrupted" ? "interrupted" : "completed";
      this.engine.upsertTurn(
        st.id,
        {
          id,
          seq: this.engine.allocateTurnSeq(st.id),
          status,
          started_at: this.toIso(t.startedAt),
          ended_at: this.toIso(t.completedAt ?? t.startedAt),
          ...(status === "error" ? { error: { code: "codex_error", message: String(t.error?.message ?? "Codex stopped with an error"), retryable: false } } : {}),
          checkpoint: { files_restorable: false },
          items: [],
        },
        { silent: true },
      );
      this.replay = id;
      try {
        for (const item of t.items ?? []) this.onItem(st, id, item, true);
      } finally {
        this.replay = null;
      }
    }
  }

  protected policyFor(mode: string, cwd: string): { approvalPolicy: string; sandbox: string; sandboxPolicy: Record<string, unknown>; reviewer?: string } {
    const writable = { type: "workspaceWrite", writableRoots: [cwd], networkAccess: false, excludeTmpdirEnvVar: false, excludeSlashTmp: false };
    if (mode === "auto") return { approvalPolicy: "on-request", sandbox: "workspace-write", sandboxPolicy: writable, reviewer: "auto_review" };
    if (mode === "bypass") return { approvalPolicy: "never", sandbox: "danger-full-access", sandboxPolicy: { type: "dangerFullAccess" } };
    return { approvalPolicy: "on-request", sandbox: "workspace-write", sandboxPolicy: writable };
  }

  protected toInput(parts: Parameters<AapHandler["send"]>[0]["parts"], command?: Parameters<AapHandler["send"]>[0]["command"]): unknown[] {
    const input: unknown[] = [];
    if (command) input.push({ type: "text", text: `/${command.name}${command.args ? ` ${command.args}` : ""}`, text_elements: [] });
    for (const p of parts) if (p.type === "text" && p.text) input.push({ type: "text", text: p.text, text_elements: [] });
    return input;
  }

  async send(params: Parameters<AapHandler["send"]>[0], _ctx: CallOptions): Promise<SendResult> {
    const st = this.state(params.session_id);
    if (params.slot_id) throw new AapError("unsupported_capability", "Subagent input is not supported yet");
    await this.ensureHydrated(st);
    return this.engine.deduplicateSend(st.id, params.client_msg_id, async () => {
      const delivery = params.delivery ?? "auto";
      if (delivery === "queue") return this.enqueue(st, params);
      if (st.turn) return this.steer(st, params);
      if (delivery === "steer") throw new AapError("invalid_argument", "Cannot steer: no active turn");
      return this.startTurn(st, params);
    });
  }

  protected enqueue(st: SessionState, input: Pick<Parameters<AapHandler["send"]>[0], "client_msg_id" | "parts" | "command">): SendResult {
    const id = `q_${randomUUID()}`;
    this.engine.setQueued(st.id, [
      ...this.engine.getQueued(st.id),
      { id, client_msg_id: input.client_msg_id, parts: input.parts, ...(input.command ? { command: input.command } : {}), created_at: new Date().toISOString() },
    ]);
    if (!st.turn) void this.drainQueue(st);
    return { outcome: "queued", queue_id: id };
  }

  protected async drainQueue(st: SessionState): Promise<void> {
    if (st.turn) return;
    const queued = this.engine.getQueued(st.id);
    const next = queued[0];
    if (!next) return;
    this.engine.setQueued(st.id, queued.slice(1));
    try {
      await this.startTurn(st, { client_msg_id: next.client_msg_id ?? next.id, parts: next.parts, ...(next.command ? { command: next.command } : {}) });
    } catch (err) {
      this.engine.setQueued(st.id, [next, ...this.engine.getQueued(st.id)]);
      this.options.onStderr?.(`queued message not delivered: ${AapError.fromUnknown(err).message}`);
    }
  }

  protected async startTurn(st: SessionState, input: Pick<Parameters<AapHandler["send"]>[0], "client_msg_id" | "parts" | "command">): Promise<SendResult> {
    const items = this.toInput(input.parts, input.command);
    if (items.length === 0) throw new AapError("invalid_argument", "Nothing to send");
    const policy = this.policyFor(st.mode, st.cwd);
    if (!st.exists) {
      const started = await this.rpc.request<{ thread: { id: string } }>("thread/start", {
        cwd: st.cwd,
        ...(st.model ? { model: st.model } : {}),
        approvalPolicy: policy.approvalPolicy,
        sandbox: policy.sandbox,
      });
      st.threadId = String(started.thread.id);
      st.exists = true;
    }
    const res = await this.rpc.request<{ turn: { id: string } }>("turn/start", {
      threadId: st.threadId,
      input: items,
      clientUserMessageId: input.client_msg_id,
      cwd: st.cwd,
      ...(st.model ? { model: st.model } : {}),
      ...(st.effort ? { effort: st.effort } : {}),
      approvalPolicy: policy.approvalPolicy,
      sandboxPolicy: policy.sandboxPolicy,
      ...(policy.reviewer ? { approvalsReviewer: policy.reviewer } : {}),
    });
    const turnId = String(res.turn.id);
    st.turn = { id: turnId, interrupted: false };
    this.engine.upsertTurn(st.id, {
      id: turnId,
      seq: this.engine.allocateTurnSeq(st.id),
      status: "running",
      started_at: new Date().toISOString(),
      checkpoint: { files_restorable: false },
      items: [],
    });
    const itemId = `u_${turnId}`;
    this.engine.upsertItem(st.id, turnId, {
      id: itemId,
      seq: this.engine.allocateItemSeq(st.id, turnId),
      type: "user",
      client_msg_id: input.client_msg_id,
      ...(input.command ? { command: input.command } : {}),
      parts: input.parts,
    });
    const text = input.parts.map((p) => (p.type === "text" ? p.text : "")).join(" ");
    const title = this.engine.getSession(st.id).title === "New conversation" && text.trim() ? this.clipText(text, 60) : undefined;
    this.syncHeader(st, title ? { title } : {});
    return { outcome: "started", turn_id: turnId, item_id: itemId };
  }

  protected async steer(st: SessionState, input: Pick<Parameters<AapHandler["send"]>[0], "client_msg_id" | "parts" | "command">): Promise<SendResult> {
    const turn = st.turn;
    if (!turn) throw new AapError("invalid_argument", "Cannot steer: no active turn");
    const items = this.toInput(input.parts, input.command);
    if (items.length === 0) throw new AapError("invalid_argument", "Nothing to send");
    try {
      await this.rpc.request("turn/steer", { threadId: st.threadId, input: items, clientUserMessageId: input.client_msg_id, expectedTurnId: turn.id });
    } catch (err) {
      throw new AapError("invalid_argument", `Cannot steer: ${err instanceof Error ? err.message : String(err)}`);
    }
    const itemId = `u_${randomUUID()}`;
    this.engine.upsertItem(st.id, turn.id, {
      id: itemId,
      seq: this.engine.allocateItemSeq(st.id, turn.id),
      type: "user",
      client_msg_id: input.client_msg_id,
      ...(input.command ? { command: input.command } : {}),
      parts: input.parts,
    });
    return { outcome: "steered", turn_id: turn.id, item_id: itemId };
  }

  async cancelQueued(params: { session_id: ID; queue_id: ID }, _ctx: CallOptions): Promise<{ ok: true }> {
    const st = this.state(params.session_id);
    const queued = this.engine.getQueued(st.id);
    const next = queued.filter((q) => q.id !== params.queue_id);
    if (next.length === queued.length) throw new AapError("not_found", `Queued message not found: ${params.queue_id}`);
    this.engine.setQueued(st.id, next);
    return { ok: true };
  }

  async promoteQueued(params: { session_id: ID; queue_id: ID; mode: "steer" | "interrupt_and_send" }, _ctx: CallOptions): Promise<SendResult> {
    const st = this.state(params.session_id);
    const queued = this.engine.getQueued(st.id);
    const message = queued.find((q) => q.id === params.queue_id);
    if (!message) throw new AapError("not_found", `Queued message not found: ${params.queue_id}`);
    this.engine.setQueued(st.id, queued.filter((q) => q.id !== params.queue_id));
    const input = { client_msg_id: message.client_msg_id ?? message.id, parts: message.parts, ...(message.command ? { command: message.command } : {}) };
    if (st.turn && params.mode === "steer") return this.steer(st, input);
    if (st.turn) await this.interruptAndWait(st);
    return this.startTurn(st, input);
  }

  async interrupt(params: { session_id: ID; slot_id?: ID }, _ctx: CallOptions): Promise<{ ok: true }> {
    const st = this.state(params.session_id);
    if (params.slot_id) throw new AapError("unsupported_capability", "Subagent interrupt is not supported yet");
    await this.interruptAndWait(st);
    return { ok: true };
  }

  protected async interruptAndWait(st: SessionState): Promise<void> {
    const turn = st.turn;
    if (!turn) return;
    turn.interrupted = true;
    try {
      await this.rpc.request("turn/interrupt", { threadId: st.threadId, turnId: turn.id });
    } catch {
      // The turn ended on its own; the notification path finishes it.
    }
    const started = Date.now();
    while (st.turn === turn) {
      if (Date.now() - started > 5000) {
        this.finishTurn(st, "interrupted");
        break;
      }
      await new Promise<void>((resolve) => setTimeout(resolve, 50));
    }
  }

  protected finishTurn(st: SessionState, status: "completed" | "interrupted" | "error", error?: { code: string; message: string; retryable: boolean }): void {
    const active = st.turn;
    if (!active) return;
    st.turn = null;
    this.cancelPending(st);
    const turn = this.engine.getTurn(st.id, active.id);
    if (turn) {
      const items = turn.items.map((it) =>
        it.type === "tool" && (it.status === "pending" || it.status === "in_progress")
          ? { ...it, status: status === "completed" ? ("completed" as const) : ("failed" as const) }
          : it,
      );
      this.engine.upsertTurn(st.id, { ...turn, items, status, ended_at: new Date().toISOString(), ...(status === "error" && error ? { error } : {}) });
    }
    this.syncHeader(st, { status: "idle" });
    void this.drainQueue(st);
  }

  /** Re-derives capabilities and selections from the adapter's state and publishes the session header. */
  protected syncHeader(st: SessionState, patch: Partial<Session> = {}): Session {
    return this.engine.updateSession(st.id, (cur) => ({
      ...cur,
      ...patch,
      status: st.turn ? "running" : cur.status === "error" ? "error" : "idle",
      capabilities: buildCodexCapabilities({ running: Boolean(st.turn) }),
      selections: this.selectionsFor(st),
    }));
  }

  async setSelections(
    params: { session_id: ID; values: Record<string, SelectionValue> },
    _ctx: CallOptions,
  ): Promise<{ selections: Selection[] }> {
    const st = this.states.get(params.session_id);
    if (!st) throw new AapError("not_found", `Session not found: ${params.session_id}`);
    const catalog = await this.loadCatalog();
    for (const [id, value] of Object.entries(params.values)) {
      if (typeof value !== "string") throw new AapError("invalid_argument", `Selection ${id} takes a single value`);
      if (id === "model") {
        if (!catalog.models.some((m) => m.id === value)) throw new AapError("invalid_argument", `Unknown model: ${value}`);
        st.model = value;
        // Effort levels belong to the model: fall back to one the new model has.
        const next = buildCodexPreSessionSelections(catalog, { model: value, ...(st.effort ? { effort: st.effort } : {}) });
        const effort = next.find((s) => s.id === "effort")?.value;
        st.effort = typeof effort === "string" ? effort : undefined;
      } else if (id === "effort") {
        const allowed = this.selectionsFor(st).find((s) => s.id === "effort")?.options ?? [];
        if (!allowed.some((o) => o.value === value)) throw new AapError("invalid_argument", `Unknown effort level: ${value}`);
        st.effort = value;
      } else if (id === "mode") {
        if (!CODEX_MODES.some((m) => m.value === value)) throw new AapError("invalid_argument", `Unknown permission mode: ${value}`);
        st.mode = value;
      } else {
        throw new AapError("invalid_argument", `Unknown selection: ${id}`);
      }
    }
    return { selections: this.syncHeader(st).selections };
  }

  async runCommand(): Promise<{ notice?: string }> {
    throw new AapError("unsupported_capability", "Commands not yet implemented");
  }

}
