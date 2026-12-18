import { AapError } from "@anywhere-labs/aap";
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { Backend, Payload } from "./connect.js";

export type RecordView = {
  project: string;
  track: string;
  idle: boolean;
  steps: Payload[];
};

export async function readView(backend: Backend, id: string, signal?: AbortSignal): Promise<RecordView> {
  const meta = await backend.call("GetConversationMetadata", { conversationId: id }, signal);
  const snapshot = await backend.call("GetCascadeTrajectory", { cascadeId: id }, signal);
  const track = meta.trajectoryId;
  const trajectory = snapshot.trajectory;
  if (!track || (trajectory?.trajectoryId && trajectory.trajectoryId !== track) ||
      (trajectory?.cascadeId && trajectory.cascadeId !== id) || !trajectory) {
    throw new AapError("busy", "Cannot verify the Antigravity trajectory");
  }
  const steps: Payload[] = trajectory.steps ?? [];
  return {
    project: meta.metadata?.projectId, track, steps,
    idle: snapshot.status === "CASCADE_RUN_STATUS_IDLE" &&
      steps.every(step => /_(DONE|ERROR|CANCELED|SKIPPED)$/.test(step.status)),
  };
}

function fingerprint(view: RecordView) {
  const { project, track, idle, steps } = view;
  const digest = createHash("sha256");
  for (const step of steps) {
    // Server timestamps and signatures change on replay. Compare the actual messages and tool outcomes.
    const { type, status, userInput, plannerResponse, metadata, customExtensions, ...tool } = step;
    if (type === "CORTEX_STEP_TYPE_SYSTEM_MESSAGE" && status === "CORTEX_STEP_STATUS_DONE" &&
        tool.systemMessage?.message?.includes("All your background tasks have been stopped due to server restart.") &&
        steps.every(s => /_(USER_INPUT|PLANNER_RESPONSE|SYSTEM_MESSAGE)$/.test(s.type))) continue;
    digest.update(JSON.stringify([type, status, userInput?.items, plannerResponse?.response, tool]));
  }
  return { project, track, idle, digest: digest.digest("hex") };
}

interface Owner {
  backend: Backend;
  saved?: ReturnType<typeof fingerprint>;
  busy: number;
}
export interface Sources {
  managed(): Promise<Backend>;
  desktop(): Promise<Backend | undefined>;
  running(): Promise<boolean>;
  idleMs?: number;
}

/** Serialize changes of owner, without serializing running turns across conversations. */
export class Handoff {
  private managed?: Backend;
  private readonly sessions = new Map<string, Owner>();
  private barrier: Promise<unknown> = Promise.resolve();
  private timer?: NodeJS.Timeout;
  private closed = false;
  constructor(private readonly sources: Sources) {}

  private exclusive<T>(run: () => Promise<T>): Promise<T> {
    const next = this.barrier.then(run, run);
    this.barrier = next;
    return next;
  }

  private schedule() {
    clearTimeout(this.timer);
    if (!this.managed || this.closed || this.sources.idleMs === 0) return;
    this.timer = setTimeout(() => {
      void this.exclusive(() => this.retire()).catch(() => false).finally(() => this.schedule());
    }, this.sources.idleMs ?? 60_000);
    this.timer.unref();
  }

  private async retire() {
    const server = this.managed;
    if (!server) return true;
    if (server.exited) { this.managed = undefined; return true; }
    const ours = [...this.sessions].filter(([, state]) => state.backend === server);
    if (ours.some(([, state]) => state.busy || !state.saved?.idle)) return false;
    for (const [id, state] of ours) {
      const wait = await server.call("WaitForConversationFullyIdle", {
        conversationId: id, inactivityTimeoutSeconds: 5, stabilizationDurationSeconds: 1,
      });
      if (wait.timedOut) return false;
      const view = await readView(server, id);
      if (!view.idle || !view.steps.length || !isDeepStrictEqual(state.saved, fingerprint(view))) return false;
    }
    await server.close();
    this.managed = undefined;
    return true;
  }

  async current() {
    return await this.sources.desktop() ?? this.managed;
  }

  private async select(id?: string) {
    if (this.closed) throw new Error("Antigravity adapter closed");
    const owner = id ? this.sessions.get(id) : undefined;
    if (this.managed?.exited) this.managed = undefined;
    if (owner?.backend.exited && !owner.saved?.idle) {
      throw new AapError("busy", "Delivery is unknown after a server exit. Check the original history.");
    }
    if (owner?.busy) return owner.backend;
    const desktop = await this.sources.desktop();
    if (owner && owner.backend.kind === "desktop" && !desktop && !owner.saved?.idle) {
      throw new AapError("busy", "Cannot confirm the desktop turn has finished");
    }
    if (owner?.backend === this.managed && this.managed) {
      if (!desktop || !(await this.retire())) return this.managed!;
    }
    if (desktop) return desktop;
    if (await this.sources.running()) throw new AapError("busy", "Antigravity is running. Reconnect its Sidecar before writing.");
    return this.managed ??= await this.sources.managed();
  }

  inspect<T>(read: (backend: Backend) => Promise<T>) {
    return this.exclusive(async () => {
      try { return await read(await this.select()); }
      finally { this.schedule(); }
    });
  }

  create(start: (backend: Backend) => Promise<string>) {
    return this.exclusive(async () => {
      const backend = await this.select();
      this.schedule();
      const id = await start(backend);
      this.sessions.set(id, { backend, busy: 0 });
      this.schedule();
      return id;
    });
  }

  /** A lease pins active output, approvals and cancellation to the original process. */
  acquire(id: string, signal?: AbortSignal) {
    return this.exclusive(async () => {
      const previous = this.sessions.get(id);
      const backend = await this.select(id);
      this.schedule();
      const view = await readView(backend, id, signal);
      if (previous && previous.backend.id !== backend.id) {
        if (!previous.saved?.idle || !view.idle || !view.project || !isDeepStrictEqual(previous.saved, fingerprint(view))) {
          throw new AapError("busy", "Antigravity histories disagree. Check the original conversation before sending.");
        }
      }
      const state = previous?.backend.id === backend.id ? previous : { backend, busy: 0, saved: fingerprint(view) };
      this.sessions.set(id, state);
      state.busy++;
      let held = true;
      return {
        backend, view,
        release: (last?: RecordView) => {
          if (!held) return;
          held = false;
          state.busy--;
          state.saved = last && fingerprint(last);
          this.schedule();
        },
      };
    });
  }

  forget(id: string) { this.sessions.delete(id); }
  owner(id: string) { return this.sessions.get(id)?.backend; }
  async close() {
    this.closed = true;
    clearTimeout(this.timer);
    await this.exclusive(async () => { await this.managed?.close(); this.managed = undefined; });
  }
}
