import { AapError, type AapSessionEngine, type Command, type QueuedMessage, type Selection, type TimelineItem } from "@anywhere-labs/aap";
import { CodexRpcError, type CodexRpcLike } from "./rpc.js";
import { userMessage } from "./desktop-items.js";

type Skill = { name: string; path: string; description: string; enabled: boolean };
type Mode = { mode: string; name: string; reasoning_effort?: string | null };
export class Features {
  skills = new Map<string, Skill>();
  modes: Mode[] = [];
  collaboration?: string;
  loaded?: Promise<void>;
  indexedEpoch?: string;
  review = true;
  backgroundTerminals = true;
  queue?: boolean;
  queuedInput = new Map<string, unknown[]>();
  queueVersion = 0;
  terminals?: Array<{ processId: string; command: string; cwd: string }>;
  constructor(private rpc: CodexRpcLike, private engine: AapSessionEngine, private id: string) {}

  load(cwd: string, force = false) {
    if (this.loaded && !force) return this.loaded;
    const task = Promise.all([
      this.rpc.request<{ data: { skills: Skill[] }[] }>("skills/list", { cwds: [cwd], forceReload: force }).catch(() => undefined),
      this.rpc.request<{ data: Mode[] }>("collaborationMode/list", {}).catch(() => undefined),
    ]).then(([skills, modes]) => {
      if (task !== this.loaded) return;
      this.skills.clear();
      for (const entry of skills?.data ?? []) for (const skill of entry.skills) {
        if (skill.enabled && skill.path && skill.name && !this.skills.has(skill.name)) this.skills.set(skill.name, skill);
      }
      this.modes = (modes?.data ?? []).filter(m => m.mode === "plan" || m.mode === "default");
    });
    return this.loaded = task;
  }

  selection(): Selection[] {
    return this.modes.length ? [{ kind: "single", role: "collaboration", id: "collaboration", label: "Collaboration",
      value: this.collaboration ?? "default", options: this.modes.map(m => ({ value: m.mode, label: m.name })) }] : [];
  }

  settings(model?: string, effort?: string) {
    const mode = this.modes.find(m => m.mode === this.collaboration);
    if (!mode || (!model && mode.mode === "default")) return {};
    if (!model) throw new AapError("invalid_argument", "Select a model before switching collaboration mode");
    return { collaborationMode: { mode: mode.mode, settings: {
      model, reasoning_effort: effort ?? mode.reasoning_effort ?? null, developer_instructions: null,
    } } };
  }

  commands(disabled: boolean): Command[] {
    const commands: Command[] = [];
    if (this.review) commands.push({ id: "review", name: "review", source: "builtin", execution: "action",
      description: "Review uncommitted changes or give specific review instructions", args: { mode: "optional" }, disabled });
    for (const skill of this.skills.values()) commands.push({
      id: "skill:" + skill.name, name: skill.name, source: "skill", execution: "turn",
      description: skill.description, args: { mode: "optional" }, disabled,
    });
    return commands;
  }

  private refreshing?: Promise<void>;
  refreshQueue(threadId: string): Promise<void> {
    const previous = this.refreshing;
    const task = (previous ?? Promise.resolve()).catch(() => undefined)
      .then(() => this.readQueue(threadId))
      .finally(() => { if (this.refreshing === task) this.refreshing = undefined; });
    return this.refreshing = task;
  }

  private async readQueue(threadId: string) {
    if (this.queue === false) return;
    const version = ++this.queueVersion;
    const existing = this.engine.getQueued(this.id);
    const queue: QueuedMessage[] = [];
    const inputs = new Map<string, unknown[]>();
    let cursor: string | undefined;
    try {
      do {
        const page: { data: Array<{ id: string; input: unknown[]; clientUserMessageId: string }>; nextCursor?: string } =
          await this.rpc.request("thread/queue/list", { threadId, cursor });
        if (version !== this.queueVersion) return;
        for (const item of page.data) {
          inputs.set(item.id, item.input);
          const user = userMessage({ id: item.id, content: item.input }, 0);
          const prev = existing.find(q => q.id === item.id);
          queue.push({ id: item.id, client_msg_id: item.clientUserMessageId,
            parts: user?.type === "user" ? user.parts : [], created_at: prev?.created_at ?? new Date().toISOString() });
        }
        cursor = page.nextCursor;
      } while (cursor);
      this.queuedInput = inputs;
      this.queue = true;
      if (JSON.stringify(existing) !== JSON.stringify(queue)) this.engine.setQueued(this.id, queue);
    } catch (err) {
      if (!this.queue && ((err instanceof CodexRpcError && err.code === -32601) ||
          /method not found|unknown (method|variant)|-32601/i.test(String(err)))) {
        this.queue = false;
        return;
      }
      throw err;
    }
  }

  async add(threadId: string, input: unknown[], clientUserMessageId: string) {
    const { queuedSubmission } = await this.rpc.request<{ queuedSubmission: { id: string } }>(
      "thread/queue/add", { threadId, input, clientUserMessageId });
    await this.refreshQueue(threadId).catch(() => undefined);
    return { outcome: "queued" as const, queue_id: queuedSubmission.id };
  }

  async remove(threadId: string, queuedSubmissionId: string) {
    const result = await this.rpc.request<{ deleted: boolean }>("thread/queue/delete", { threadId, queuedSubmissionId });
    if (!result.deleted) throw new AapError("not_found", "The queued message was already taken");
    this.queuedInput.delete(queuedSubmissionId);
    this.queueVersion++;
    this.engine.setQueued(this.id, this.engine.getQueued(this.id).filter(q => q.id !== queuedSubmissionId));
  }

  async listTerminals(threadId: string) {
    const terminals: NonNullable<Features["terminals"]> = [];
    let cursor: string | undefined;
    do {
      const page: { data: typeof terminals; nextCursor?: string } = await this.rpc.request("thread/backgroundTerminals/list", { threadId, cursor });
      terminals.push(...page.data);
      cursor = page.nextCursor;
    } while (cursor);
    this.terminals = terminals;
    this.engine.upsertLogSlot(this.id, { id: "terminals", kind: "log", role: "terminals", title: "Background terminals",
      status: terminals.length ? "running" : "completed", updated_at: new Date().toISOString() },
      terminals.map(t => [t.processId, t.cwd, t.command].join("  ")).join("\n"));
  }
}

export function extraItem(item: any, seq: number, done: boolean): TimelineItem | undefined {
  const base = { id: String(item.id), seq };
  switch (item.type) {
    case "enteredReviewMode":
    case "exitedReviewMode":
      return { ...base, type: "notice", kind: "review", title: item.type === "enteredReviewMode" ? "Review started" : "Review finished", detail: item.review };
    case "sleep":
    case "subAgentActivity":
    case "imageGeneration":
    case "functionCallOutput":
    case "hookPrompt":
      return { ...base, type: "tool", kind: "other", title: String(item.name ?? item.kind ?? item.type),
        status: item.failure || item.status === "failed" ? "failed" : done ? "completed" : "in_progress",
        input: { prompt: item.revisedPrompt, duration_ms: item.durationMs, thread: item.agentThreadId, path: item.agentPath },
        ...(item.savedPath ? { locations: [{ path: item.savedPath }] } : {}),
        ...(item.agentThreadId ? { ext: { "codex/children": [item.agentThreadId] } } : {}),
        output: item.failure ?? item.savedPath ?? item.output ?? item.fragments };
  }
}
