/**
 * Per-process background task tracking and idle-close policy for Claude Code sessions.
 *
 * Each live Claude CLI process gets its own `BackgroundTaskTracker` so state from a dead,
 * restarted, or historical process can never leak into a new run.
 *
 * The Claude Agent SDK provides two separate task-activity streams:
 * 1. `system/background_tasks_changed` — an authoritative, per-process level signal with REPLACE
 *    semantics (every live background task after a membership or `ambient` change). Per the SDK
 *    contract, ordering relative to edge bookends is unspecified and the two streams MUST NOT be
 *    correlated.
 * 2. `task_started` / `task_updated` / `task_notification` — edge bookends used for UI slots on
 *    all CLIs, and as the fallback activity tracker on older CLIs that predate
 *    `background_tasks_changed`.
 */

/** Optional generic `Session.ext` boolean key signalling live in-process non-ambient background work. */
export const SESSION_BACKGROUND_ACTIVE_EXT = "aap/background_active";

/** Default idle close timeout when no foreground turn, queue, or background task is active (10 minutes). */
export const DEFAULT_IDLE_CLOSE_MS = 10 * 60_000;

/** Default bounded keep-alive cap for an idle process holding active background tasks (6 hours). */
export const DEFAULT_MAX_BACKGROUND_IDLE_MS = 6 * 60 * 60_000;

export type EdgeTransitionResult = "accepted" | "stale" | "already_ended";

export interface IdleClosePlan {
  delayMs: number;
  mode: "idle" | "background_cap";
  capMs: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function normalizeMs(value: number | undefined, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.max(0, value);
}

/**
 * Returns an updated `Session.ext` map with `"aap/background_active": true` when `active` is true,
 * or removes the key (returning `undefined` if no other keys remain) when `active` is false.
 */
export function withBackgroundActiveExt(
  ext: Record<string, unknown> | undefined,
  active: boolean,
): Record<string, unknown> | undefined {
  if (active) {
    return { ...(ext ?? {}), [SESSION_BACKGROUND_ACTIVE_EXT]: true };
  }
  if (!ext || !(SESSION_BACKGROUND_ACTIVE_EXT in ext)) return ext;
  const next = { ...ext };
  delete next[SESSION_BACKGROUND_ACTIVE_EXT];
  return Object.keys(next).length > 0 ? next : undefined;
}

/**
 * Tracks active non-ambient background tasks for a single live Claude process.
 *
 * Level snapshots (`background_tasks_changed`) and edge events (`task_started` / `task_updated` /
 * `task_notification`) maintain completely separate `run_id` watermarks and active maps so
 * out-of-order edge frames never mutate the authoritative level set and vice versa.
 */
export class BackgroundTaskTracker {
  /** Authoritative active non-ambient tasks from `background_tasks_changed`; `null` until first snapshot. */
  private levelActive: Map<string, string | undefined> | null = null;
  /** Highest `run_id` observed per `task_id` on the level stream. */
  private readonly levelMaxRunIds = new Map<string, string>();

  /** Fallback active non-ambient tasks from edge events (used only while `levelActive === null`). */
  private readonly edgeActive = new Map<string, string | undefined>();
  /** Highest `run_id` observed per `task_id` on the edge stream. */
  private readonly edgeMaxRunIds = new Map<string, string>();
  /** Highest terminal `run_id` settled per `task_id` on the edge stream. */
  private readonly edgeEndedRunIds = new Map<string, string>();

  /** Wall-clock start of the current idle keep-alive window while waiting on background tasks. */
  private keepAliveSince: number | null = null;

  /** Number of active non-ambient background tasks currently attributed to this live process. */
  get activeCount(): number {
    return this.levelActive !== null ? this.levelActive.size : this.edgeActive.size;
  }

  /** Whether this live process currently has at least one active non-ambient background task. */
  get isActive(): boolean {
    return this.activeCount > 0;
  }

  /** Whether this process has switched to authoritative `background_tasks_changed` level tracking. */
  get usingLevelSignal(): boolean {
    return this.levelActive !== null;
  }

  /**
   * Applies a `system/background_tasks_changed` snapshot with REPLACE semantics.
   * Rejects the snapshot (returning `false`) if any entry carries an older `run_id` than a newer
   * run already observed on the level stream, preventing stale snapshots from overwriting newer runs.
   */
  applyLevelSnapshot(rawTasks: readonly unknown[]): boolean {
    const parsed: Array<{ taskId: string; runId?: string; ambient: boolean }> = [];
    for (const entry of rawTasks) {
      if (!isRecord(entry) || typeof entry.task_id !== "string") continue;
      const taskId = entry.task_id;
      const runId = typeof entry.run_id === "string" && entry.run_id ? entry.run_id : undefined;
      const maxRun = this.levelMaxRunIds.get(taskId);
      if (maxRun !== undefined && (runId === undefined || runId < maxRun)) return false;
      parsed.push({ taskId, ...(runId ? { runId } : {}), ambient: entry.ambient === true });
    }

    const next = new Map<string, string | undefined>();
    for (const entry of parsed) {
      if (entry.runId !== undefined) {
        const prev = this.levelMaxRunIds.get(entry.taskId);
        if (prev === undefined || entry.runId > prev) {
          this.levelMaxRunIds.set(entry.taskId, entry.runId);
        }
      }
      if (!entry.ambient) {
        const existing = next.get(entry.taskId);
        if (!next.has(entry.taskId) || (entry.runId !== undefined && (existing === undefined || entry.runId > existing))) {
          next.set(entry.taskId, entry.runId);
        }
      }
    }
    this.levelActive = next;
    return true;
  }

  /** Records a `task_started` edge event (never mutates `levelActive`). */
  onEdgeStarted(taskId: string, opts: { runId?: string; isBackground: boolean }): EdgeTransitionResult {
    if (!this.acceptEdgeRun(taskId, opts.runId)) return "stale";
    if (this.isEdgeRunAlreadyEnded(taskId, opts.runId)) return "already_ended";
    if (opts.isBackground) {
      this.edgeActive.set(taskId, opts.runId);
    }
    return "accepted";
  }

  /** Records a task moving to the background (`task_updated` `is_backgrounded: true` or tool input). */
  onEdgeBackgrounded(taskId: string, runId?: string): EdgeTransitionResult {
    if (!this.acceptEdgeRun(taskId, runId)) return "stale";
    const effectiveRunId = runId ?? this.edgeMaxRunIds.get(taskId);
    if (this.isEdgeRunAlreadyEnded(taskId, effectiveRunId)) return "already_ended";
    this.edgeActive.set(taskId, effectiveRunId);
    return "accepted";
  }

  /** Records a non-terminal edge update (`task_progress` or metadata-only `task_updated`). */
  onEdgePatch(taskId: string, runId?: string): boolean {
    return this.acceptEdgeRun(taskId, runId);
  }

  /**
   * Records a terminal edge event (`task_notification` or terminal `task_updated`).
   * Never mutates `levelActive`. Ignores stale runs and ignores unregistered notifications
   * (such as `reason: "worker_restart"` from a previous process) when this process has already
   * registered a live `run_id` for the same `task_id`.
   */
  onEdgeEnded(taskId: string, opts: { runId?: string; reason?: string } = {}): "accepted" | "stale" {
    if (!this.acceptEdgeRun(taskId, opts.runId)) return "stale";
    if (opts.runId === undefined && this.edgeMaxRunIds.has(taskId)) return "stale";
    if (opts.reason === "worker_restart" && this.edgeActive.has(taskId) && opts.runId === undefined) return "stale";
    this.edgeActive.delete(taskId);
    if (opts.runId !== undefined) {
      const prevEnded = this.edgeEndedRunIds.get(taskId);
      if (prevEnded === undefined || opts.runId > prevEnded) {
        this.edgeEndedRunIds.set(taskId, opts.runId);
      }
    }
    return "accepted";
  }

  /** Resets the idle background keep-alive window (called when a foreground turn becomes active). */
  resetKeepAlive(): void {
    this.keepAliveSince = null;
  }

  /**
   * Computes the next idle-close timer plan for an idle, unqueued session on this live process:
   * - No active background tasks -> clear keep-alive window and wait `idleCloseMs`.
   * - Active background tasks -> hold up to `max(idleCloseMs, maxBackgroundIdleMs)` from the
   *   start of the current idle keep-alive window.
   */
  computeIdleDelay(opts: { idleCloseMs?: number; maxBackgroundIdleMs?: number; now?: number } = {}): IdleClosePlan {
    const idleMs = normalizeMs(opts.idleCloseMs, DEFAULT_IDLE_CLOSE_MS);
    if (!this.isActive) {
      this.keepAliveSince = null;
      return { delayMs: idleMs, mode: "idle", capMs: idleMs };
    }
    const capMs = Math.max(idleMs, normalizeMs(opts.maxBackgroundIdleMs, DEFAULT_MAX_BACKGROUND_IDLE_MS));
    const now = opts.now ?? Date.now();
    this.keepAliveSince ??= now;
    const elapsed = Math.max(0, now - this.keepAliveSince);
    return {
      delayMs: Math.max(0, capMs - elapsed),
      mode: "background_cap",
      capMs,
    };
  }

  private acceptEdgeRun(taskId: string, runId: string | undefined): boolean {
    if (runId === undefined) return true;
    const current = this.edgeMaxRunIds.get(taskId);
    if (current !== undefined && runId < current) return false;
    if (current === undefined || runId > current) {
      this.edgeMaxRunIds.set(taskId, runId);
      const ended = this.edgeEndedRunIds.get(taskId);
      if (ended !== undefined && runId > ended) {
        this.edgeEndedRunIds.delete(taskId);
      }
    }
    return true;
  }

  private isEdgeRunAlreadyEnded(taskId: string, runId: string | undefined): boolean {
    if (runId === undefined) return false;
    const ended = this.edgeEndedRunIds.get(taskId);
    return ended !== undefined && runId <= ended;
  }
}
