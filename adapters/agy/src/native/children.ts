import { setTimeout as wait } from "node:timers/promises";
import { AapError } from "@anywhere-labs/aap";
import type { AgyRequestHandler } from "../jsonrpc.js";
import type { AgyContentBlock } from "../types.js";
import type { Backend, Payload } from "./connect.js";
import { readView, type Handoff, type RecordView } from "./handoff.js";
import { message, projectSteps, type Projection } from "./trajectory.js";

type Lease = Awaited<ReturnType<Handoff["acquire"]>>;
type Child = Projection & { parent: string; running: boolean; cancelling?: boolean };

function ids(view: RecordView): Set<string> {
  return new Set(view.steps.flatMap(step => (step.invokeSubagent?.results ?? [])
    .map((r: Payload) => r.conversationId).filter((id: unknown) => typeof id === "string" && id)));
}

/** Children have their own trajectories. Keep the parent backend pinned
 * while a child is still working, including after the parent finishes. */
export class ChildTimelines {
  private readonly states = new Map<string, Child>();
  private readonly following = new Set<string>();
  constructor(private handoff: Handoff, private signal: AbortSignal,
    private emit: (params: Payload) => void, private ask: AgyRequestHandler) {}

  busy(parent: string) {
    return [...this.states].some(([id, s]) => s.parent === parent && (s.running || this.following.has(id)));
  }

  forget(parent: string) {
    for (const [id, s] of this.states) {
      if (s.parent !== parent || this.following.has(id)) continue;
      s.approvals.forEach(ctrl => ctrl.abort());
      this.states.delete(id);
    }
  }

  async update(parent: string, server: Backend, view: RecordView) {
    for (const id of ids(view)) {
      if (id === parent || this.following.has(id)) continue;
      const state = this.states.get(id);
      if (state && (state.parent !== parent || !state.running)) continue;
      const latest = await readView(server, id, AbortSignal.timeout(2000)).catch(() => undefined);
      if (!latest || this.following.has(id)) continue;
      this.project(parent, id, server, latest);
      if (view.idle && !latest.idle) {
        // The caller still holds a parent lease here. Do not let it release
        // until this child has its own hold on the very same backend.
        this.following.add(id);
        try {
          const lease = await this.handoff.acquire(parent, this.signal);
          this.follow(parent, id, server, lease);
        } catch {
          this.following.delete(id);
          const child = this.states.get(id);
          if (child) child.running = false;
          if (!this.signal.aborted) this.status(parent, id, "failed");
        }
      }
    }
  }

  private status(parent: string, id: string, status: string) {
    this.emit({ sessionId: parent, update: {
      sessionUpdate: "subagent_update", subagentId: id, controllable: true, status,
    } });
  }

  private project(parent: string, id: string, server: Backend, view: RecordView) {
    const state: Child = this.states.get(id) ?? { parent, steps: [], approvals: new Map(), running: false };
    this.states.set(id, state);
    projectSteps(id, view, state, server, update => {
      if (update.sessionUpdate !== "usage_update") this.emit({ sessionId: id, parentSessionId: parent, update });
    }, this.ask);
    state.running = !view.idle;
    const last = view.steps.slice().reverse().find(s => !s.systemMessage);
    // Cancellation before the first token leaves only a DONE user input.
    const cancelled = last?.status?.endsWith("_CANCELED") || (state.cancelling && last?.userInput);
    this.status(parent, id, state.running ? "running" : cancelled ? "cancelled" :
      last?.status?.endsWith("_ERROR") ? "failed" : "completed");
    if (!state.running) state.cancelling = false;
  }

  private follow(parent: string, id: string, server: Backend, lease: Lease, previous = -1) {
    void (async () => {
      const start = Date.now();
      try {
        if (server.id !== lease.backend.id) throw Error("Subagent backend changed");
        for (;;) {
          await wait(350, undefined, { signal: this.signal });
          const view = await readView(server, id, this.signal);
          if (view.steps.length > previous || !view.idle) {
            this.project(parent, id, server, view);
            if (view.idle) return;
          } else if (Date.now() - start > 15000) throw Error("Child delivery unknown");
        }
      } finally { lease.release(); }
    })().catch(() => {
      const state = this.states.get(id);
      if (state) state.running = false;
      if (!this.signal.aborted) this.status(parent, id, "failed");
    }).finally(() => this.following.delete(id));
  }

  async control(parent: string, id: string, model?: string, blocks?: AgyContentBlock[], signal?: AbortSignal) {
    const lease = await this.handoff.acquire(parent, signal);
    let transferred = false;
    try {
      const state = this.states.get(id);
      if (state?.parent !== parent || !ids(lease.view).has(id)) throw new AapError("not_found", "Unknown subagent");
      const server = lease.backend;
      if (!blocks) {
        if (!state.running) throw new AapError("busy", "The subagent is idle");
        state.cancelling = true;
        try { await server.call("CancelCascadeInvocation", { cascadeId: id }, signal); }
        catch (err) { state.cancelling = false; throw err; }
        return;
      }
      const previous = await readView(server, id, signal);
      if (!previous.idle || this.following.has(id)) throw new AapError("busy", "Wait for the subagent to finish");
      this.following.add(id);
      try { await server.call("SendUserCascadeMessage", message(id, blocks, model), signal); }
      catch (err) { this.following.delete(id); throw err; }
      state.running = true;
      transferred = true;
      this.follow(parent, id, server, lease, previous.steps.length);
    } finally { if (!transferred) lease.release(); }
  }
}
