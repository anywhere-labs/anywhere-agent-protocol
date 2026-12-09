import { randomUUID } from "node:crypto";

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
  type CommandInvocation,
  type ContentPart,
  type CreateSessionRequest,
  type CreateSessionResponse,
  type ID,
  type InspectContextRequest,
  type InspectContextResponse,
  type RunSessionActionResponse,
  type Selection,
  type SelectionValue,
  type SendResult,
  type Session,
  type SessionsWatchEvent,
  type SlotKind,
  type SlotSnapshot,
  type SlotSummary,
  type SlotsWatchEvent,
  type SlotWatchEvent,
  type Snapshot,
  type TimelineSlice,
  type WatchEvent,
} from "@anywhere-labs/aap";

function defaultSelections(model = "claude-sonnet-4-6", mode = "code"): Selection[] {
  const supportsMaxEffort = model.includes("opus");
  return [
    {
      id: "model",
      kind: "single",
      role: "model",
      label: "Model",
      placement: "primary",
      value: model,
      options: [
        { value: "claude-sonnet-4-6", label: "Claude Sonnet 4.6", short_label: "Sonnet 4.6", badges: ["vision"] },
        { value: "claude-opus-4-6", label: "Claude Opus 4.6", short_label: "Opus 4.6", badges: ["vision", "1M"] },
        { value: "text-fast-mini", label: "Text Fast Mini", short_label: "Fast Mini" },
      ],
    },
    {
      id: "mode",
      kind: "single",
      role: "mode",
      label: "Mode",
      placement: "primary",
      value: mode,
      options: [
        { value: "code", label: "Code" },
        { value: "plan", label: "Plan" },
      ],
    },
    {
      id: "effort",
      kind: "single",
      role: "effort",
      label: "Reasoning Effort",
      placement: "primary",
      value: "medium",
      options: [
        { value: "low", label: "Low" },
        { value: "medium", label: "Medium" },
        { value: "high", label: "High" },
        ...(supportsMaxEffort ? [{ value: "max", label: "Max" }] : []),
      ],
    },
  ];
}

function buildCaps(running: boolean, model: string) {
  const hasVision = !model.includes("text-fast");
  return {
    send: running ? cap(true, false, "turn_running") : cap(true, true),
    steer: running ? cap(true, true) : cap(true, false, "no_active_turn"),
    queue: running ? cap(true, true) : cap(true, false, "session_idle"),
    interrupt: running ? cap(true, true) : cap(true, false, "no_active_turn"),
    rename: cap(true, true),
    delete: running ? cap(true, false, "turn_running") : cap(true, true),
    fork: running ? cap(true, false, "turn_running") : cap(true, true),
    rewind: running ? cap(true, false, "turn_running") : cap(true, true),
    set_selections: cap(true, true),
    run_command: cap(true, true),
    input_image: cap(true, hasVision, hasVision ? undefined : "model_no_vision"),
    input_audio: cap(false),
    input_file: cap(true, true),
  };
}

/**
 * In-memory reference AAP v0.1 Agent used by conformance tests and transport examples.
 */
export class ReferenceAapAgent implements AapHandler {
  readonly engine = new AapSessionEngine();
  private readonly runningTurnTimers = new Map<ID, { turnId: ID; abort: () => void }>();

  constructor(private readonly agentId = "reference-agent") {
    const desc: AgentDescriptor = {
      id: this.agentId,
      title: "Reference AAP Agent",
      version: "0.1.0",
      protocol_version: AAP_PROTOCOL_VERSION,
      status: "ready",
      auth: {
        status: "authenticated",
        account_label: "dev@anywhere.local",
        methods: [],
      },
      capabilities: {
        create_session: cap(true, true),
        get_sessions: cap(true, true),
        watch_sessions: cap(true, true),
        inspect_context: cap(true, true),
      },
    };
    this.engine.upsertAgent(desc);
  }

  async getAgents(_p: Record<string, never>, _ctx: CallOptions) {
    return { agents: this.engine.getAgents() };
  }

  watchAgents(_p: Record<string, never>, ctx: CallOptions): AsyncIterable<AgentsWatchEvent> {
    return this.engine.watchAgents(ctx.signal);
  }

  async authenticate(
    _p: { agent?: string; method_id: string; input?: Record<string, string> },
    _ctx: CallOptions,
  ): Promise<AuthenticateResult> {
    return { status: "authenticated" };
  }

  async inspectContext(params: InspectContextRequest, _ctx: CallOptions): Promise<InspectContextResponse> {
    const model = typeof params.draft_selections?.model === "string" ? params.draft_selections.model : "claude-sonnet-4-6";
    const mode = typeof params.draft_selections?.mode === "string" ? params.draft_selections.mode : "code";
    return {
      agent: { id: this.agentId, title: "Reference AAP Agent", version: "0.1.0" },
      ...(params.cwd ? { cwd: params.cwd } : {}),
      capabilities: buildCaps(false, model),
      selections: defaultSelections(model, mode),
      commands: [
        { id: "compact", name: "compact", title: "Compact Context", execution: "action", args: { mode: "optional" } },
        { id: "plan", name: "plan", title: "Create Plan", execution: "turn", args: { mode: "required", placeholder: "<task>" } },
      ],
    };
  }

  async getSessions(
    params: { agent?: string; cwd?: string; cursor?: string; limit?: number; summary_only?: boolean },
    _ctx: CallOptions,
  ) {
    return {
      sessions: this.engine.listSessions({
        agent: params.agent,
        cwd: params.cwd,
        limit: params.limit,
        ...(params.summary_only !== undefined ? { summaryOnly: params.summary_only } : {}),
      }),
    };
  }

  watchSessions(
    params: { agent?: string; cwd?: string; summary_only?: boolean },
    ctx: CallOptions,
  ): AsyncIterable<SessionsWatchEvent> {
    return this.engine.watchSessions(
      {
        agent: params.agent,
        cwd: params.cwd,
        ...(params.summary_only !== undefined ? { summaryOnly: params.summary_only } : {}),
      },
      ctx.signal,
    );
  }

  async getSession(params: { session_id: ID }, _ctx: CallOptions) {
    return { session: this.engine.getSession(params.session_id) };
  }

  async createSession(params: CreateSessionRequest, ctx: CallOptions): Promise<CreateSessionResponse> {
    const now = new Date().toISOString();
    const sid = `sess_${randomUUID().slice(0, 8)}`;
    const model = typeof params.selections?.model === "string" ? params.selections.model : "claude-sonnet-4-6";
    const mode = typeof params.selections?.mode === "string" ? params.selections.mode : "code";

    const session: Session = {
      id: sid,
      agent: { id: this.agentId, title: "Reference AAP Agent", version: "0.1.0" },
      title: params.title ?? "New Session",
      cwd: params.cwd ?? "/workspace",
      status: "idle",
      created_at: now,
      updated_at: now,
      capabilities: buildCaps(false, model),
      selections: defaultSelections(model, mode),
      commands: [
        { id: "compact", name: "compact", title: "Compact Context", execution: "action", args: { mode: "optional" } },
        { id: "plan", name: "plan", title: "Create Plan", execution: "turn", args: { mode: "required", placeholder: "<task>" } },
      ],
      actions: [
        { id: "archive", label: "Archive", kind: "button" },
      ],
    };
    this.engine.registerSession(session, { epoch: `ep_${sid}_1` });

    let sendResult: SendResult | undefined;
    if (params.initial_send) {
      sendResult = await this.send(
        {
          session_id: sid,
          client_msg_id: params.initial_send.client_msg_id,
          parts: params.initial_send.parts,
          command: params.initial_send.command,
          delivery: params.initial_send.delivery,
        },
        ctx,
      );
    }
    return {
      session: this.engine.getSession(sid),
      ...(sendResult ? { send_result: sendResult } : {}),
    };
  }

  async renameSession(params: { session_id: ID; title: string }, _ctx: CallOptions) {
    const updated = this.engine.updateSession(params.session_id, (s) => ({
      ...s,
      title: params.title,
      updated_at: new Date().toISOString(),
    }));
    return { session: updated };
  }

  async deleteSession(params: { session_id: ID }, _ctx: CallOptions): Promise<{ ok: true }> {
    this.runningTurnTimers.get(params.session_id)?.abort();
    this.runningTurnTimers.delete(params.session_id);
    this.engine.deleteSession(params.session_id);
    return { ok: true };
  }

  async forkSession(params: { session_id: ID; upto_turn_id?: ID; title?: string }, _ctx: CallOptions) {
    const src = this.engine.getSession(params.session_id);
    const turns = this.engine.getTurns(params.session_id);
    const cutoffIdx = params.upto_turn_id ? turns.findIndex((t) => t.id === params.upto_turn_id) : turns.length - 1;
    if (params.upto_turn_id && cutoffIdx === -1) {
      throw new AapError("not_found", `Turn not found: ${params.upto_turn_id}`);
    }
    const now = new Date().toISOString();
    const newId = `sess_${randomUUID().slice(0, 8)}`;
    const forked: Session = {
      ...src,
      id: newId,
      title: params.title ?? `${src.title} (Fork)`,
      status: "idle",
      created_at: now,
      updated_at: now,
      forked_from: {
        session_id: src.id,
        ...(params.upto_turn_id ? { turn_id: params.upto_turn_id } : {}),
      },
    };
    this.engine.registerSession(forked, { epoch: `ep_${newId}_1` });
    for (const t of turns.slice(0, cutoffIdx + 1)) {
      this.engine.upsertTurn(newId, t, { silent: true });
    }
    return { session: this.engine.getSession(newId) };
  }

  async rewindSession(
    params: { session_id: ID; after_turn_id: ID | null; mode?: "conversation" | "files" | "both" },
    _ctx: CallOptions,
  ) {
    const turns = this.engine.getTurns(params.session_id);
    let kept = [] as typeof turns;
    if (params.after_turn_id !== null) {
      const idx = turns.findIndex((t) => t.id === params.after_turn_id);
      if (idx === -1) throw new AapError("not_found", `Turn not found: ${params.after_turn_id}`);
      kept = turns.slice(0, idx + 1);
    }
    const epoch = this.engine.resetTimelineEpoch(params.session_id, kept);
    return { epoch };
  }

  async runSessionAction(
    params: { session_id: ID; action_id: string; input?: string },
    _ctx: CallOptions,
  ): Promise<RunSessionActionResponse> {
    if (params.action_id === "archive") {
      const updated = this.engine.updateSession(params.session_id, (s) => ({
        ...s,
        ext: { ...(s.ext ?? {}), "ref/archived": true },
      }));
      return { session: updated, notice: "Session archived" };
    }
    throw new AapError("invalid_argument", `Unknown action: ${params.action_id}`);
  }

  async getSnapshot(
    params: { session_id: ID; max_turns?: number; include_commands?: boolean; slot_kinds?: SlotKind[] },
    _ctx: CallOptions,
  ): Promise<Snapshot> {
    return this.engine.getSnapshot(params.session_id, params.max_turns, {
      ...(params.include_commands !== undefined ? { includeCommands: params.include_commands } : {}),
      ...(params.slot_kinds !== undefined ? { slotKinds: params.slot_kinds } : {}),
    });
  }

  async getTimeline(
    params: { session_id: ID; slot_id?: ID; epoch?: string; before_turn_seq?: number; max_turns: number },
    _ctx: CallOptions,
  ): Promise<TimelineSlice> {
    return this.engine.getTimeline(params);
  }

  watchSession(
    params: { session_id: ID; max_turns?: number; include_commands?: boolean; slot_kinds?: SlotKind[] },
    ctx: CallOptions,
  ): AsyncIterable<WatchEvent> {
    return this.engine.watchSession(params.session_id, params.max_turns, ctx.signal, {
      ...(params.include_commands !== undefined ? { includeCommands: params.include_commands } : {}),
      ...(params.slot_kinds !== undefined ? { slotKinds: params.slot_kinds } : {}),
    });
  }

  async send(
    params: {
      session_id: ID;
      slot_id?: ID;
      client_msg_id: string;
      parts: ContentPart[];
      command?: CommandInvocation;
      delivery?: "auto" | "steer" | "queue";
    },
    _ctx: CallOptions,
  ): Promise<SendResult> {
    const sid = params.session_id;
    return this.engine.deduplicateSend(sid, params.client_msg_id, async () => {
      const running = this.runningTurnTimers.get(sid);
      const text = params.parts.map((p) => (p.type === "text" ? p.text : `[${p.type}]`)).join(" ");

      if (running) {
        if (params.delivery === "steer") {
          const seq = this.engine.allocateItemSeq(sid, running.turnId);
          const steerId = `usr_${running.turnId}_${seq}`;
          this.engine.upsertItem(sid, running.turnId, {
            id: steerId,
            stable_id: steerId,
            seq,
            type: "user",
            client_msg_id: params.client_msg_id,
            parts: params.parts,
          });
          return { outcome: "steered", turn_id: running.turnId, item_id: steerId };
        }
        const qid = `q_${randomUUID().slice(0, 8)}`;
        this.engine.setQueued(sid, [
          ...this.engine.getQueued(sid),
          {
            id: qid,
            client_msg_id: params.client_msg_id,
            parts: params.parts,
            ...(params.command ? { command: params.command } : {}),
            created_at: new Date().toISOString(),
          },
        ]);
        return { outcome: "queued", queue_id: qid };
      }

      const turnSeq = this.engine.allocateTurnSeq(sid);
      const turnId = `turn_${turnSeq}`;
      const userItemId = `usr_${turnId}_0`;
      const replyItemId = `msg_${turnId}_1`;
      const now = new Date().toISOString();

      const currentModel = String(
        this.engine.getSession(sid).selections.find((s) => s.id === "model")?.value ?? "claude-sonnet-4-6",
      );
      this.engine.updateSession(sid, (cur) => ({
        ...cur,
        status: "running",
        updated_at: now,
        capabilities: buildCaps(true, currentModel),
      }));

      this.engine.upsertTurn(sid, {
        id: turnId,
        stable_id: turnId,
        seq: turnSeq,
        status: "running",
        started_at: now,
        items: [
          {
            id: userItemId,
            stable_id: userItemId,
            seq: 0,
            type: "user",
            client_msg_id: params.client_msg_id,
            ...(params.command ? { command: params.command } : {}),
            parts: params.parts,
          },
        ],
      });
      this.engine.allocateItemSeq(sid, turnId); // consume 0

      // Simulate slow turn when prompt contains "[hold]" so tests can verify transport cancel vs business interrupt!
      const holdMs = text.includes("[hold]") ? 2_000 : 15;
      let cancelled = false;

      const timer = setTimeout(() => {
        if (cancelled || !this.engine.hasSession(sid)) return;
        const msgSeq = this.engine.allocateItemSeq(sid, turnId);
        this.engine.upsertItem(sid, turnId, {
          id: replyItemId,
          stable_id: replyItemId,
          seq: msgSeq,
          type: "message",
          parts: [{ type: "text", text: `Echo: ${text}` }],
        });

        const curTurn = this.engine.getTurn(sid, turnId);
        if (curTurn) {
          this.engine.upsertTurn(sid, {
            ...curTurn,
            status: "completed",
            ended_at: new Date().toISOString(),
          });
        }
        this.runningTurnTimers.delete(sid);
        const m = String(this.engine.getSession(sid).selections.find((s) => s.id === "model")?.value ?? "claude-sonnet-4-6");
        this.engine.updateSession(sid, (cur) => ({
          ...cur,
          status: "idle",
          updated_at: new Date().toISOString(),
          capabilities: buildCaps(false, m),
        }));
      }, holdMs);
      timer.unref();

      this.runningTurnTimers.set(sid, {
        turnId,
        abort: () => {
          cancelled = true;
          clearTimeout(timer);
          this.runningTurnTimers.delete(sid);
          const curTurn = this.engine.getTurn(sid, turnId);
          if (curTurn && curTurn.status === "running") {
            this.engine.upsertTurn(sid, {
              ...curTurn,
              status: "interrupted",
              ended_at: new Date().toISOString(),
            });
          }
          const m = String(this.engine.getSession(sid).selections.find((s) => s.id === "model")?.value ?? "claude-sonnet-4-6");
          this.engine.updateSession(sid, (cur) => ({
            ...cur,
            status: "idle",
            updated_at: new Date().toISOString(),
            capabilities: buildCaps(false, m),
          }));
        },
      });

      return { outcome: "started", turn_id: turnId, item_id: userItemId };
    });
  }

  async cancelQueued(params: { session_id: ID; queue_id: ID }, _ctx: CallOptions): Promise<{ ok: true }> {
    const next = this.engine.getQueued(params.session_id).filter((q) => q.id !== params.queue_id);
    this.engine.setQueued(params.session_id, next);
    return { ok: true };
  }

  async promoteQueued(
    params: { session_id: ID; queue_id: ID; mode: "steer" | "interrupt_and_send" },
    ctx: CallOptions,
  ): Promise<SendResult> {
    const q = this.engine.getQueued(params.session_id).find((x) => x.id === params.queue_id);
    if (!q) throw new AapError("not_found", "Queued item not found");
    await this.cancelQueued(params, ctx);
    if (params.mode === "interrupt_and_send") {
      await this.interrupt({ session_id: params.session_id }, ctx);
    }
    return this.send(
      {
        session_id: params.session_id,
        client_msg_id: q.client_msg_id ?? `prom_${q.id}`,
        parts: q.parts,
        command: q.command,
        delivery: params.mode === "steer" ? "steer" : "auto",
      },
      ctx,
    );
  }

  async interrupt(params: { session_id: ID; slot_id?: ID }, _ctx: CallOptions): Promise<{ ok: true }> {
    this.runningTurnTimers.get(params.session_id)?.abort();
    return { ok: true };
  }

  async setSelections(
    params: { session_id: ID; values: Record<string, SelectionValue> },
    _ctx: CallOptions,
  ): Promise<{ selections: Selection[] }> {
    const cur = this.engine.getSession(params.session_id);
    const curModel = String(params.values.model ?? cur.selections.find((s) => s.id === "model")?.value ?? "claude-sonnet-4-6");
    const curMode = String(params.values.mode ?? cur.selections.find((s) => s.id === "mode")?.value ?? "code");
    const recomputed = defaultSelections(curModel, curMode).map((s) =>
      params.values[s.id] !== undefined && typeof params.values[s.id] === "string"
        ? { ...s, value: params.values[s.id] as string }
        : s,
    );
    const isRunning = this.runningTurnTimers.has(params.session_id);
    this.engine.updateSession(params.session_id, (s) => ({
      ...s,
      selections: recomputed,
      capabilities: buildCaps(isRunning, curModel),
    }));
    return { selections: recomputed };
  }

  async runCommand(
    params: { session_id: ID; command_id: string; args?: string },
    _ctx: CallOptions,
  ): Promise<{ notice?: string }> {
    if (params.command_id === "compact") {
      const turnSeq = this.engine.allocateTurnSeq(params.session_id);
      const turnId = `turn_${turnSeq}`;
      const now = new Date().toISOString();
      this.engine.upsertTurn(params.session_id, {
        id: turnId,
        stable_id: turnId,
        seq: turnSeq,
        status: "completed",
        started_at: now,
        ended_at: now,
        items: [
          {
            id: `notice_${turnId}`,
            seq: 0,
            type: "notice",
            kind: "compaction",
            title: "Context compacted",
            ...(params.args ? { detail: params.args } : {}),
          },
        ],
      });
      return { notice: "Compacted conversation context" };
    }
    throw new AapError("invalid_argument", `Unknown action command: ${params.command_id}`);
  }

  async interact(
    params: { session_id: ID; interaction_id: ID; action_id: string; input?: unknown },
    _ctx: CallOptions,
  ): Promise<{ resolved: boolean }> {
    const existing = this.engine.getInteraction(params.session_id, params.interaction_id);
    if (existing && !existing.blocking && existing.role === "goal") {
      // Ongoing controller (Desired-state idempotent actions, zero revision!)
      if (params.action_id === "clear") {
        this.engine.closeInteraction(params.session_id, params.interaction_id);
        return { resolved: true };
      }
      if (params.action_id === "pause" || params.action_id === "resume") {
        const paused = params.action_id === "pause";
        this.engine.putInteraction(params.session_id, {
          ...existing,
          badge: { label: paused ? "Paused" : "Active", tone: paused ? "warning" : "accent" },
        });
        return { resolved: false };
      }
    }
    this.engine.closeInteraction(params.session_id, params.interaction_id);
    return { resolved: true };
  }

  async getCommands(params: { session_id: ID }, _ctx: CallOptions): Promise<{ commands: Command[] }> {
    return { commands: this.engine.getCommands(params.session_id) };
  }

  async getSlots(params: { session_id: ID; kinds?: SlotKind[] }, _ctx: CallOptions): Promise<{ slots: SlotSummary[] }> {
    return { slots: this.engine.getSlots(params.session_id, params.kinds) };
  }

  watchSlots(
    params: { session_id: ID; kinds?: SlotKind[] },
    ctx: CallOptions,
  ): AsyncIterable<SlotsWatchEvent> {
    return this.engine.watchSlots(params.session_id, params.kinds, ctx.signal);
  }

  async getSlot(params: { session_id: ID; slot_id: ID; max_turns?: number }, _ctx: CallOptions): Promise<SlotSnapshot> {
    return this.engine.getSlotSnapshot(params.session_id, params.slot_id, params.max_turns);
  }

  watchSlot(params: { session_id: ID; slot_id: ID; max_turns?: number }, ctx: CallOptions): AsyncIterable<SlotWatchEvent> {
    return this.engine.watchSlot(params.session_id, params.slot_id, params.max_turns, ctx.signal);
  }
}
