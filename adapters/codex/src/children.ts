import { userMessage } from "./desktop-items.js";
import { AapError, cap, type AapSessionEngine, type Turn, type SlotSummary, type SendResult } from "@anywhere-labs/aap";
import type { CodexRpcLike } from "./rpc.js";

interface Child {
  parent: string;
  threadId: string;
  slot: SlotSummary & { kind: "timeline" };
  reading?: Promise<void>;
  timer?: NodeJS.Timeout;
  attached?: boolean;
  active?: string;
  readOnly?: boolean;
  pending?: Set<string>;
}

/** Only a thread referenced by a parent item is addressable as a child. */
export class Children {
  private children = new Map<string, Child>();
  constructor(private rpc: CodexRpcLike, private engine: AapSessionEngine,
    private project: (raw: any[], previous: Turn[]) => Turn[]) {}

  find(threadId: string) {
    const child = this.children.get(threadId);
    if (child && this.engine.hasSession(child.parent) &&
        this.engine.getSlots(child.parent, ["timeline"]).some(slot => slot.id === child.slot.id)) return child;
  }

  link(parent: string, turn: string, item: any) {
    const ids = item.type === "collabAgentToolCall" ? item.receiverThreadIds :
      item.type === "subAgentActivity" ? [item.agentThreadId] : [];
    for (const threadId of ids ?? []) {
      if (typeof threadId !== "string" || !threadId || threadId === parent) continue;
      const slotId = "subagent:" + threadId;
      const id = "ref:" + threadId;
      let child = this.find(threadId);
      if (child && child.parent !== parent) continue;
      if (!child) {
        child = { parent, threadId, slot: {
          kind: "timeline", role: "subagent", id: slotId, status: "ready",
          title: item.agentPath || "Agent " + threadId.slice(-8), parent_turn_id: turn, parent_item_id: item.id,
          updated_at: new Date().toISOString(),
        } };
        this.children.set(threadId, child);
        this.engine.upsertTimelineSlot(parent, child.slot);
      }
      if (child.slot.parent_turn_id === turn && !this.engine.getItem(parent, turn, id)) {
        this.engine.upsertItem(parent, turn, { id, seq: this.engine.allocateItemSeq(parent, turn), type: "slot_ref",
          title: child.slot.title, role: child.slot.role, slot_id: slotId });
      }
    }
  }

  lookup(parent: string, slot: string) {
    const child = this.find(slot.slice("subagent:".length));
    if (!child || child.parent !== parent || child.slot.id !== slot) throw new AapError("not_found", "Unknown child thread");
    return child;
  }

  invalidate(threadId: string) {
    const child = this.find(threadId);
    if (!child) return;
    child.attached = false;
    child.readOnly = true;
    child.slot.capabilities = { send: cap(true, false), steer: cap(true, false), interrupt: cap(true, false) };
    this.engine.upsertTimelineSlot(child.parent, child.slot);
  }

  changed(child: Child) {
    if (!child.attached || child.timer) return;
    child.timer = setTimeout(() => {
      child.timer = undefined;
      if (this.find(child.threadId) === child && !this.rpc.isClosed) void this.read(child).catch(() => this.invalidate(child.threadId));
    }, 100).unref();
  }

  read(child: Child, attach = false) {
    return child.reading ??= this.refresh(child, attach).finally(() => { child.reading = undefined; });
  }

  private async refresh(child: Child, attach: boolean) {
    const { threadId, parent, slot } = child;
    // Reading an idle history must not take the server's writer lock.
    let result: any = await this.rpc.request("thread/read", { threadId, includeTurns: true });
    const status = result.thread?.turns?.at(-1)?.status;
    if (!child.attached && (attach || status === "inProgress" || status === "running")) {
      try {
        result = await this.rpc.request("thread/resume", { threadId });
        child.attached = true;
        child.readOnly = false;
      } catch { child.attached = false; child.readOnly = true; }
    }
    const raw = result.thread?.turns;
    if (!Array.isArray(raw) || this.find(threadId) !== child) return;
    const snap = this.engine.getSlotSnapshot(parent, slot.id, Number.MAX_SAFE_INTEGER);
    const previous = snap.kind === "timeline" ? snap.turns : [];
    const turns = this.project(raw, previous);
    for (const prior of previous) {
      const turn = turns.find(t => t.id === prior.id);
      for (const user of prior.items) {
        if (user.type !== "user" || !user.client_msg_id) continue;
        const echo = turn?.items.find(it => it.type === "user" && it.client_msg_id === user.client_msg_id);
        if (echo) {
          if (echo.id !== user.id) { echo.stable_id = echo.id; echo.id = user.id; }
          child.pending?.delete(user.client_msg_id);
        } else if (child.pending?.has(user.client_msg_id)) {
          // thread/read can lag a successful turn/start or steer response.
          if (!turn) return;
          turn.items.splice(prior.items.indexOf(user), 0, user);
        }
      }
    }
    // The engine numbers live turns from one and items from zero.
    // Replay must use the same sequence space, including delayed echoes.
    turns.forEach((turn, i) => {
      turn.seq = i + 1;
      turn.items.forEach((item, j) => { item.seq = j; });
    });
    const last = turns.at(-1);
    child.active = last?.status === "running" ? last.id : undefined;
    const writable = !child.readOnly;
    slot.status = child.active ? "running" : last?.status === "error" ? "failed" : last?.status === "interrupted" ? "cancelled" : "completed";
    slot.capabilities = { send: cap(true, writable && !child.active), steer: cap(true, writable && !!child.active),
      interrupt: cap(true, writable && !!child.active) };
    slot.updated_at = new Date().toISOString();
    const reset = previous.some((t, i) => turns[i]?.id !== t.id || t.items.some((it, j) => turns[i]?.items[j]?.id !== it.id));
    this.engine.upsertTimelineSlot(parent, slot, reset ? { epoch: crypto.randomUUID() } : undefined);
    for (const turn of turns) this.engine.upsertTurn(parent, turn, { slotId: slot.id });
  }

  async control(child: Child) {
    if (child.reading) await child.reading;
    await this.read(child, true);
    if (!child.attached) throw new AapError("busy", "The child thread is read-only");
    return child;
  }

  async send(child: Child, input: unknown[], client: string, steerOnly: boolean): Promise<SendResult> {
    const user = userMessage({ id: "u_" + crypto.randomUUID(), clientId: client, content: input }, 0);
    if (!user) throw new AapError("invalid_argument", "Nothing to send");
    const { threadId, active, slot, parent } = await this.control(child);
    if (steerOnly && !active) throw new AapError("invalid_argument", "No child turn in progress");
    const params = { threadId, input, clientUserMessageId: client };
    const id = active ?? (await this.rpc.request<any>("turn/start", params)).turn.id;
    if (active) await this.rpc.request("turn/steer", { ...params, expectedTurnId: active });
    const existing = this.engine.getTurn(parent, id, slot.id);
    const echo = existing?.items.find(it => it.type === "user" && it.client_msg_id === client);
    if (!existing) this.engine.upsertTurn(parent, {
      id, seq: this.engine.allocateTurnSeq(parent, slot.id), status: "running", started_at: new Date().toISOString(), items: [],
    }, { slotId: slot.id });
    if (!echo) {
      user.seq = this.engine.allocateItemSeq(parent, id, slot.id);
      this.engine.upsertItem(parent, id, user, { slotId: slot.id });
      (child.pending ??= new Set()).add(client);
    }
    if (!existing || existing.status === "running") {
      child.active = id;
      slot.status = "running";
      slot.capabilities = { send: cap(true, false), steer: cap(true), interrupt: cap(true) };
      this.engine.upsertTimelineSlot(parent, slot);
    }
    this.changed(child);
    return { outcome: active ? "steered" : "started", turn_id: id, item_id: echo?.id ?? user.id };
  }
}
