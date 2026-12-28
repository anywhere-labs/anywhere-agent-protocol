import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import os from "node:os";
import * as path from "node:path";
import { afterEach, describe, it, type TestContext } from "node:test";

import type { CallOptions, ContentPart, Session, SessionsWatchEvent, WatchEvent } from "@anywhere-labs/aap";

import { ClaudeAgentAdapter, type ClaudeAdapterOptions } from "../src/adapter.js";
import {
  BackgroundTaskTracker,
  DEFAULT_IDLE_CLOSE_MS,
  DEFAULT_MAX_BACKGROUND_IDLE_MS,
  SESSION_BACKGROUND_ACTIVE_EXT,
  withBackgroundActiveExt,
} from "../src/background-tasks.js";
import { FakeSdk, assistantMsg, userMsg, type FakeQuery } from "./fake-sdk.js";

const ctx: CallOptions = { signal: new AbortController().signal };
const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});

const text = (value: string): ContentPart[] => [{ type: "text", text: value }];

/** Drains queued microtasks and `setImmediate` turns (unmocked even when `setTimeout`/`Date` are mocked). */
async function flushAsync(rounds = 6): Promise<void> {
  for (let i = 0; i < rounds; i++) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

async function advance(t: TestContext, ms: number): Promise<void> {
  t.mock.timers.tick(ms);
  await flushAsync();
}

interface Harness {
  adapter: ClaudeAgentAdapter;
  fake: FakeSdk;
  cwd: string;
  stderr: string[];
}

async function setup(options: Partial<ClaudeAdapterOptions> = {}): Promise<Harness> {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "claude-bg-idle-")));
  const fake = new FakeSdk();
  const stderr: string[] = [];
  const adapter = await ClaudeAgentAdapter.connect({
    defaultCwd: root,
    sdk: fake.sdk,
    claudeConfigDir: path.join(root, "config"),
    env: { ANTHROPIC_MODEL: "", CLAUDE_CODE_EFFORT_LEVEL: "" },
    onStderr: (line) => stderr.push(line),
    ...options,
  });
  cleanups.push(async () => {
    await adapter.close();
    rmSync(root, { recursive: true, force: true });
  });
  return { adapter, fake, cwd: root, stderr };
}

async function addDisk(h: Harness, session: Parameters<FakeSdk["addSession"]>[0]): Promise<void> {
  h.fake.addSession(session);
  await h.adapter.getSession({ session_id: session.id }, ctx);
}

function collectWatch<T>(iter: AsyncIterable<T>): { events: T[]; stop: () => void } {
  const events: T[] = [];
  const ac = new AbortController();
  void (async () => {
    try {
      for await (const ev of iter) {
        events.push(ev);
        if (ac.signal.aborted) break;
      }
    } catch {
      // Closed on abort.
    }
  })();
  return {
    events,
    stop: () => ac.abort(),
  };
}

function liveQueryFor(fake: FakeSdk, index = -1): FakeQuery {
  // Index 0 is the throwaway catalog query; session queries start at index 1.
  const sessionQueries = fake.queries.filter((q) => q.options.persistSession !== false);
  const q = index < 0 ? sessionQueries[sessionQueries.length + index] : sessionQueries[index];
  assert.ok(q, `Expected session query at index ${index} (have ${sessionQueries.length})`);
  return q;
}

describe("BackgroundTaskTracker — unit invariants", () => {
  it("withBackgroundActiveExt adds true when active, removes key when inactive, and preserves sibling keys", () => {
    assert.deepEqual(withBackgroundActiveExt(undefined, true), { [SESSION_BACKGROUND_ACTIVE_EXT]: true });
    assert.equal(withBackgroundActiveExt(undefined, false), undefined);
    assert.deepEqual(withBackgroundActiveExt({ "other/key": 1 }, false), { "other/key": 1 });
    assert.deepEqual(withBackgroundActiveExt({ "other/key": 1 }, true), {
      "other/key": 1,
      [SESSION_BACKGROUND_ACTIVE_EXT]: true,
    });
    assert.equal(withBackgroundActiveExt({ [SESSION_BACKGROUND_ACTIVE_EXT]: true }, false), undefined);
    assert.deepEqual(
      withBackgroundActiveExt({ "other/key": 1, [SESSION_BACKGROUND_ACTIVE_EXT]: true }, false),
      { "other/key": 1 },
    );
  });

  it("keeps authoritative background_tasks_changed level strictly decoupled from edge bookends", () => {
    const tracker = new BackgroundTaskTracker();
    assert.equal(tracker.activeCount, 0);
    assert.equal(tracker.usingLevelSignal, false);

    // Level snapshot joins before task_started (matches SDK documented behavior).
    assert.equal(
      tracker.applyLevelSnapshot([
        { task_id: "t1", run_id: "r1", ambient: false },
        { task_id: "watcher", run_id: "r1", ambient: true },
      ]),
      true,
    );
    assert.equal(tracker.usingLevelSignal, true);
    assert.equal(tracker.activeCount, 1);

    // Edge bookend ending MUST NOT mutate authoritative levelActive.
    assert.equal(tracker.onEdgeStarted("t1", { runId: "r1", isBackground: true }), "accepted");
    assert.equal(tracker.onEdgeEnded("t1", { runId: "r1" }), "accepted");
    assert.equal(tracker.activeCount, 1, "edge completion must not delete from authoritative level");

    // Level replacement clears activeCount cleanly (even if edge notification was missed for another task).
    assert.equal(tracker.applyLevelSnapshot([{ task_id: "watcher", run_id: "r1", ambient: true }]), true);
    assert.equal(tracker.activeCount, 0);

    // Missed edge notification cannot wedge level mode.
    assert.equal(tracker.onEdgeStarted("t2", { runId: "r1", isBackground: true }), "accepted");
    assert.equal(tracker.applyLevelSnapshot([{ task_id: "t2", run_id: "r1" }]), true);
    assert.equal(tracker.activeCount, 1);
    assert.equal(tracker.applyLevelSnapshot([]), true);
    assert.equal(tracker.activeCount, 0);
  });

  it("rejects stale old-run level snapshots so they cannot overwrite or drop a newer run", () => {
    const tracker = new BackgroundTaskTracker();
    assert.equal(tracker.applyLevelSnapshot([{ task_id: "t1", run_id: "r2" }]), true);
    assert.equal(tracker.activeCount, 1);

    // Delayed old-run snapshot for r1 (or missing run_id) must be rejected completely.
    assert.equal(tracker.applyLevelSnapshot([{ task_id: "t1", run_id: "r1" }]), false);
    assert.equal(tracker.applyLevelSnapshot([{ task_id: "t1" }]), false);
    assert.equal(
      tracker.applyLevelSnapshot([
        { task_id: "t1", run_id: "r1" },
        { task_id: "ghost", run_id: "r1" },
      ]),
      false,
    );
    assert.equal(tracker.activeCount, 1);

    // Valid snapshot keeping t1(r2) and adding t2(r1), then retiring t1(r2) while keeping t2(r1).
    assert.equal(
      tracker.applyLevelSnapshot([
        { task_id: "t1", run_id: "r2" },
        { task_id: "t2", run_id: "r1" },
      ]),
      true,
    );
    assert.equal(tracker.activeCount, 2);
    assert.equal(tracker.applyLevelSnapshot([{ task_id: "t2", run_id: "r1" }]), true);
    assert.equal(tracker.activeCount, 1);

    // Empty snapshot clears remaining task; stale r1 snapshot still cannot resurrect t1.
    assert.equal(tracker.applyLevelSnapshot([]), true);
    assert.equal(tracker.activeCount, 0);
    assert.equal(tracker.applyLevelSnapshot([{ task_id: "t1", run_id: "r1" }]), false);
    assert.equal(tracker.activeCount, 0);
  });

  it("handles edge fallback run_id ordering, already-ended runs, and worker_restart orphans", () => {
    const tracker = new BackgroundTaskTracker();
    assert.equal(tracker.onEdgeStarted("t1", { runId: "r1", isBackground: true }), "accepted");
    assert.equal(tracker.activeCount, 1);

    // Resumed run r2 supersedes r1; late r1 notification is stale and ignored.
    assert.equal(tracker.onEdgeStarted("t1", { runId: "r2", isBackground: true }), "accepted");
    assert.equal(tracker.onEdgeEnded("t1", { runId: "r1" }), "stale");
    assert.equal(tracker.activeCount, 1);

    // Unregistered worker_restart notification (no run_id) must not end active registered r2.
    assert.equal(tracker.onEdgeEnded("t1", { reason: "worker_restart" }), "stale");
    assert.equal(tracker.activeCount, 1);

    // Ending r2 succeeds; late r2 backgrounding/start is rejected as already_ended.
    assert.equal(tracker.onEdgeEnded("t1", { runId: "r2" }), "accepted");
    assert.equal(tracker.activeCount, 0);
    assert.equal(tracker.onEdgeStarted("t1", { runId: "r2", isBackground: true }), "already_ended");
    assert.equal(tracker.onEdgeBackgrounded("t1", "r2"), "already_ended");
    assert.equal(tracker.activeCount, 0);

    // Worker restart notification for an unknown dead-worker task is accepted cleanly without activating anything.
    assert.equal(tracker.onEdgeEnded("orphan", { reason: "worker_restart" }), "accepted");
    assert.equal(tracker.activeCount, 0);
  });

  it("computes idle delay normally without tasks and bounded keep-alive delay with active tasks", () => {
    const tracker = new BackgroundTaskTracker();
    assert.deepEqual(tracker.computeIdleDelay({ now: 1_000 }), {
      delayMs: DEFAULT_IDLE_CLOSE_MS,
      mode: "idle",
      capMs: DEFAULT_IDLE_CLOSE_MS,
    });

    tracker.applyLevelSnapshot([{ task_id: "t1" }]);
    assert.deepEqual(tracker.computeIdleDelay({ now: 1_000 }), {
      delayMs: DEFAULT_MAX_BACKGROUND_IDLE_MS,
      mode: "background_cap",
      capMs: DEFAULT_MAX_BACKGROUND_IDLE_MS,
    });

    // Window stays anchored at keepAliveSince = 1_000 until reset or task drain.
    assert.deepEqual(tracker.computeIdleDelay({ idleCloseMs: 100, maxBackgroundIdleMs: 500, now: 1_200 }), {
      delayMs: 300,
      mode: "background_cap",
      capMs: 500,
    });
    tracker.resetKeepAlive();
    assert.deepEqual(tracker.computeIdleDelay({ idleCloseMs: 100, maxBackgroundIdleMs: 500, now: 1_200 }), {
      delayMs: 500,
      mode: "background_cap",
      capMs: 500,
    });

    // Once tasks finish, resets back to fresh idleCloseMs.
    tracker.applyLevelSnapshot([]);
    assert.deepEqual(tracker.computeIdleDelay({ idleCloseMs: 100, maxBackgroundIdleMs: 500, now: 1_600 }), {
      delayMs: 100,
      mode: "idle",
      capMs: 100,
    });
  });
});

describe("ClaudeAgentAdapter — background task idle keep-alive & aap/background_active", () => {
  it("preserves normal idleCloseMs and omits aap/background_active when there are no background tasks (including foreground & ambient tasks)", async (t) => {
    const h = await setup({ idleCloseMs: 10 * 60_000, maxBackgroundIdleMs: 6 * 60 * 60_000 });
    t.mock.timers.enable({ apis: ["setTimeout", "Date"] });

    h.fake.handler = (q, user) => {
      // Foreground-only subagent, foreground bash, and ambient/skip_transcript tasks must NOT keep the process alive.
      q.emit({
        type: "system",
        subtype: "task_started",
        uuid: randomUUID(),
        task_id: "fg-agent",
        tool_use_id: "tu-fg-agent",
        subagent_type: "Explore",
        description: "Foreground agent",
        is_backgrounded: false,
      });
      q.emit({
        type: "system",
        subtype: "task_started",
        uuid: randomUUID(),
        task_id: "fg-bash",
        tool_use_id: "tu-fg-bash",
        task_type: "local_bash",
        description: "Foreground bash",
        is_backgrounded: false,
      });
      q.emit({
        type: "system",
        subtype: "task_started",
        uuid: randomUUID(),
        task_id: "amb-1",
        description: "Ambient watcher",
        ambient: true,
        is_backgrounded: true,
      });
      q.emit({
        type: "system",
        subtype: "task_started",
        uuid: randomUUID(),
        task_id: "skip-1",
        description: "Housekeeping",
        skip_transcript: true,
        is_backgrounded: true,
      });
      q.reply(user, "done");
    };

    const { session } = await h.adapter.createSession(
      { cwd: h.cwd, initial_send: { client_msg_id: "c1", parts: text("hello") } },
      ctx,
    );
    await flushAsync();

    const q = liveQueryFor(h.fake, 0);
    const cur = (await h.adapter.getSession({ session_id: session.id }, ctx)).session;
    assert.equal(cur.status, "idle");
    assert.equal(cur.ext?.[SESSION_BACKGROUND_ACTIVE_EXT], undefined);
    assert.equal(cur.ext, undefined, "old-client/no-task sessions omit ext key entirely");

    // Ambient level updates during idle must not set the ext key or reset the idle timer.
    await advance(t, 5 * 60_000);
    assert.equal(q.closed, false);
    q.emit({
      type: "system",
      subtype: "background_tasks_changed",
      uuid: randomUUID(),
      tasks: [{ task_id: "amb-1", task_type: "local_bash", description: "Watcher", ambient: true }],
    });
    await flushAsync();
    assert.equal((await h.adapter.getSession({ session_id: session.id }, ctx)).session.ext?.[SESSION_BACKGROUND_ACTIVE_EXT], undefined);

    // Still alive 1ms before original 10m deadline; closes right at 10m.
    await advance(t, 5 * 60_000 - 1);
    assert.equal(q.closed, false);
    await advance(t, 1);
    assert.equal(q.closed, true);
  });

  it("keeps live process alive while background Bash runs, syncs aap/background_active via watch & get without altering status/updated_at/order, and restarts idleCloseMs after completion", async (t) => {
    const h = await setup({ idleCloseMs: 10 * 60_000, maxBackgroundIdleMs: 6 * 60 * 60_000 });
    // Seed a newer sibling session so we can assert list ordering does not move when aap/background_active toggles.
    const olderUpdatedAt = Date.UTC(2026, 0, 1, 10, 0, 0);
    const newerUpdatedAt = Date.UTC(2026, 0, 1, 11, 0, 0);
    await addDisk(h, {
      id: "s-newer",
      cwd: h.cwd,
      title: "Newer sibling",
      modified: newerUpdatedAt,
      messages: [userMsg("u-new", "hi"), assistantMsg("a-new", "hello")],
    });
    await addDisk(h, {
      id: "s-bg",
      cwd: h.cwd,
      title: "Background target",
      modified: olderUpdatedAt,
      messages: [userMsg("u-old", "init"), assistantMsg("a-old", "ready")],
    });

    t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: olderUpdatedAt + 1000 });

    const listAc = new AbortController();
    const listWatch = collectWatch<SessionsWatchEvent>(
      h.adapter.watchSessions({ summary_only: true }, { signal: listAc.signal }),
    );
    const sessAc = new AbortController();
    const sessWatch = collectWatch<WatchEvent>(
      h.adapter.watchSession({ session_id: "s-bg" }, { signal: sessAc.signal }),
    );
    cleanups.push(() => {
      listAc.abort();
      sessAc.abort();
    });
    await flushAsync();

    // Baseline: neither session has aap/background_active; ordering is s-newer then s-bg.
    const initialList = (await h.adapter.getSessions({ summary_only: true }, ctx)).sessions;
    assert.deepEqual(
      initialList.map((s) => s.id),
      ["s-newer", "s-bg"],
    );
    assert.equal(initialList[1]!.ext?.[SESSION_BACKGROUND_ACTIVE_EXT], undefined);

    h.fake.handler = (q, user) => {
      q.emit({
        type: "system",
        subtype: "background_tasks_changed",
        uuid: randomUUID(),
        tasks: [{ task_id: "bash-1", run_id: "r1", task_type: "local_bash", description: "Long build" }],
      });
      q.emit({
        type: "system",
        subtype: "task_started",
        uuid: randomUUID(),
        task_id: "bash-1",
        run_id: "r1",
        task_type: "local_bash",
        description: "Long build",
        is_backgrounded: true,
      });
      q.reply(user, "Started build in background.");
    };

    await h.adapter.send({ session_id: "s-bg", client_msg_id: "m1", parts: text("run build") }, ctx);
    await flushAsync();

    const q = liveQueryFor(h.fake, 0);
    const afterTurn = (await h.adapter.getSession({ session_id: "s-bg" }, ctx)).session;
    assert.equal(afterTurn.status, "idle", "foreground status returns to idle once turn finishes");
    assert.equal(afterTurn.ext?.[SESSION_BACKGROUND_ACTIVE_EXT], true);
    const updatedAfterTurn = afterTurn.updated_at;

    // Verify watch_sessions (summary_only) and watch_session both received aap/background_active: true.
    const listUpsertsTrue = listWatch.events.filter(
      (e): e is Extract<SessionsWatchEvent, { type: "session_upsert" }> =>
        e.type === "session_upsert" && e.session.id === "s-bg" && e.session.ext?.[SESSION_BACKGROUND_ACTIVE_EXT] === true,
    );
    assert.ok(listUpsertsTrue.length > 0, "watchSessions received aap/background_active: true");
    const sessUpsertsTrue = sessWatch.events.filter(
      (e): e is Extract<WatchEvent, { type: "session_upsert" }> =>
        e.type === "session_upsert" && e.session.ext?.[SESSION_BACKGROUND_ACTIVE_EXT] === true,
    );
    assert.ok(sessUpsertsTrue.length > 0, "watchSession received aap/background_active: true");

    // Verify list ordering is completely unchanged.
    assert.deepEqual(
      (await h.adapter.getSessions({ summary_only: true }, ctx)).sessions.map((s) => s.id),
      ["s-newer", "s-bg"],
    );

    // Advance 90 minutes (well past both 10m idleCloseMs and s-newer's updated_at): process must stay alive!
    await advance(t, 90 * 60_000);
    assert.equal(q.closed, false, "live process must stay alive past 10m idleCloseMs while background Bash runs");

    // Background Bash finishes: edge notification arrives before level removal (matching SDK order).
    q.emit({
      type: "system",
      subtype: "task_notification",
      uuid: randomUUID(),
      task_id: "bash-1",
      run_id: "r1",
      status: "completed",
      summary: "Build succeeded",
      output_file: "/tmp/out.log",
    });
    await flushAsync();
    // Authoritative level still reports bash-1 until background_tasks_changed arrives.
    assert.equal((await h.adapter.getSession({ session_id: "s-bg" }, ctx)).session.ext?.[SESSION_BACKGROUND_ACTIVE_EXT], true);

    listWatch.events.length = 0;
    sessWatch.events.length = 0;
    q.emit({
      type: "system",
      subtype: "background_tasks_changed",
      uuid: randomUUID(),
      tasks: [],
    });
    await flushAsync();

    // Key is removed (absent, not false), status remains idle, updated_at and list order unchanged (even though wall clock > s-newer).
    const afterDone = (await h.adapter.getSession({ session_id: "s-bg" }, ctx)).session;
    assert.equal(afterDone.status, "idle");
    assert.equal(afterDone.updated_at, updatedAfterTurn, "revoking aap/background_active must not bump updated_at");
    assert.equal(afterDone.ext?.[SESSION_BACKGROUND_ACTIVE_EXT], undefined);
    assert.equal(Object.prototype.hasOwnProperty.call(afterDone.ext ?? {}, SESSION_BACKGROUND_ACTIVE_EXT), false);
    assert.deepEqual(
      (await h.adapter.getSessions({ summary_only: true }, ctx)).sessions.map((s) => s.id),
      ["s-newer", "s-bg"],
    );
    assert.ok(
      listWatch.events.some(
        (e) => e.type === "session_upsert" && e.session.id === "s-bg" && e.session.ext?.[SESSION_BACKGROUND_ACTIVE_EXT] === undefined,
      ),
      "watchSessions received removal of aap/background_active",
    );
    assert.ok(
      sessWatch.events.some((e) => e.type === "session_upsert" && e.session.ext?.[SESSION_BACKGROUND_ACTIVE_EXT] === undefined),
      "watchSession received removal of aap/background_active",
    );

    // Rising aap/background_active while idle (at wall clock > s-newer) also must not change status, updated_at, or list order.
    await advance(t, 5 * 60_000);
    q.emit({
      type: "system",
      subtype: "background_tasks_changed",
      uuid: randomUUID(),
      tasks: [{ task_id: "bash-2", run_id: "r1", task_type: "local_bash", description: "Second build" }],
    });
    await flushAsync();
    const afterSecondRise = (await h.adapter.getSession({ session_id: "s-bg" }, ctx)).session;
    assert.equal(afterSecondRise.status, "idle");
    assert.equal(afterSecondRise.updated_at, updatedAfterTurn, "setting aap/background_active must not bump updated_at");
    assert.equal(afterSecondRise.ext?.[SESSION_BACKGROUND_ACTIVE_EXT], true);
    assert.deepEqual(
      (await h.adapter.getSessions({ summary_only: true }, ctx)).sessions.map((s) => s.id),
      ["s-newer", "s-bg"],
    );

    // Dropping the second task restarts a fresh 10-minute idle countdown from that moment.
    q.emit({
      type: "system",
      subtype: "background_tasks_changed",
      uuid: randomUUID(),
      tasks: [],
    });
    await flushAsync();
    assert.equal((await h.adapter.getSession({ session_id: "s-bg" }, ctx)).session.ext?.[SESSION_BACKGROUND_ACTIVE_EXT], undefined);
    assert.equal((await h.adapter.getSession({ session_id: "s-bg" }, ctx)).session.updated_at, updatedAfterTurn);

    // Fresh 10-minute idle countdown starts from task completion (does not close early).
    await advance(t, 10 * 60_000 - 1);
    assert.equal(q.closed, false, "must wait full idleCloseMs after background tasks complete");
    await advance(t, 1);
    assert.equal(q.closed, true, "closes right after full idleCloseMs post-completion");
  });

  it("allows Claude to run an autonomous continuation turn on the same live process after a long background task completes", async (t) => {
    const h = await setup({ idleCloseMs: 10 * 60_000, maxBackgroundIdleMs: 6 * 60 * 60_000 });
    t.mock.timers.enable({ apis: ["setTimeout", "Date"] });

    h.fake.handler = (q, user) => {
      q.emit({
        type: "system",
        subtype: "background_tasks_changed",
        uuid: randomUUID(),
        tasks: [{ task_id: "bash-cont", run_id: "r1", task_type: "local_bash", description: "Tests" }],
      });
      q.reply(user, "Running tests in background.");
    };

    const { session } = await h.adapter.createSession(
      { cwd: h.cwd, initial_send: { client_msg_id: "c1", parts: text("run tests") } },
      ctx,
    );
    await flushAsync();
    const q = liveQueryFor(h.fake, 0);

    // 20 minutes pass (> 10m idleCloseMs), process stays alive.
    await advance(t, 20 * 60_000);
    assert.equal(q.closed, false);

    // Task completes and Claude autonomously emits a continuation turn reporting the results.
    q.emit({ type: "system", subtype: "background_tasks_changed", uuid: randomUUID(), tasks: [] });
    q.emit({
      type: "assistant",
      uuid: randomUUID(),
      parent_tool_use_id: null,
      message: { content: [{ type: "text", text: "All tests passed." }] },
    });
    await flushAsync();
    assert.equal((await h.adapter.getSession({ session_id: session.id }, ctx)).session.status, "running");

    // 15 minutes inside the continuation turn must NOT trigger idle close.
    await advance(t, 15 * 60_000);
    assert.equal(q.closed, false);

    q.emit({
      type: "result",
      subtype: "success",
      uuid: randomUUID(),
      result: "All tests passed.",
      total_cost_usd: 0.002,
      usage: { input_tokens: 12, output_tokens: 8 },
    });
    await flushAsync();

    const snap = await h.adapter.getSnapshot({ session_id: session.id }, ctx);
    assert.equal(snap.session.status, "idle");
    assert.equal(snap.turns.length, 2);
    assert.equal(h.fake.queries.filter((x) => x.options.persistSession !== false).length, 1, "reused single live process");

    // Closes cleanly 10m after the continuation turn ends.
    await advance(t, 10 * 60_000 - 1);
    assert.equal(q.closed, false);
    await advance(t, 1);
    assert.equal(q.closed, true);
  });

  it("tracks multiple overlapping tasks (subagent, bash, foreground promoted to background) on edge-only CLIs and revokes signal only when the last finishes", async (t) => {
    const h = await setup({ idleCloseMs: 10 * 60_000, maxBackgroundIdleMs: 6 * 60 * 60_000 });
    t.mock.timers.enable({ apis: ["setTimeout", "Date"] });

    h.fake.handler = (q, user) => {
      // 1) Background subagent identified via Agent tool input `run_in_background: true` (omits is_backgrounded on task_started).
      q.emit({
        type: "assistant",
        uuid: randomUUID(),
        parent_tool_use_id: null,
        message: {
          content: [
            {
              type: "tool_use",
              id: "tu-agent-bg",
              name: "Agent",
              input: { description: "Background researcher", subagent_type: "Explore", run_in_background: true },
            },
            {
              type: "tool_use",
              id: "tu-bash-promoted",
              name: "Bash",
              input: { command: "long-job" },
            },
          ],
        },
      });
      q.emit({
        type: "system",
        subtype: "task_started",
        uuid: randomUUID(),
        task_id: "agent-1",
        tool_use_id: "tu-agent-bg",
        subagent_type: "Explore",
        description: "Background researcher",
      });
      // 2) Background Bash with explicit is_backgrounded: true.
      q.emit({
        type: "system",
        subtype: "task_started",
        uuid: randomUUID(),
        task_id: "bash-2",
        task_type: "local_bash",
        description: "Background compiler",
        is_backgrounded: true,
      });
      // 3) Foreground Bash that gets placeholder tool_result BEFORE task_updated promotes it to background.
      q.emit({
        type: "system",
        subtype: "task_started",
        uuid: randomUUID(),
        task_id: "bash-3",
        tool_use_id: "tu-bash-promoted",
        task_type: "local_bash",
        description: "Promoted shell",
        is_backgrounded: false,
      });
      q.emit({
        type: "user",
        uuid: randomUUID(),
        parent_tool_use_id: null,
        message: {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: "tu-bash-promoted", content: "Moved to background" }],
        },
      });
      q.emit({
        type: "system",
        subtype: "task_updated",
        uuid: randomUUID(),
        task_id: "bash-3",
        patch: { is_backgrounded: true },
      });
      q.reply(user, "Three background tasks running.");
    };

    const { session } = await h.adapter.createSession(
      { cwd: h.cwd, initial_send: { client_msg_id: "c1", parts: text("go") } },
      ctx,
    );
    await flushAsync();
    const q = liveQueryFor(h.fake, 0);

    // Promoted bash-3 slot was reopened to running despite earlier tool_result.
    const snap = await h.adapter.getSnapshot({ session_id: session.id }, ctx);
    assert.equal(snap.session.ext?.[SESSION_BACKGROUND_ACTIVE_EXT], true);
    assert.equal(snap.slots.find((s) => s.id === "task_bash-3")?.status, "running");

    // Finish agent-1 after 15m -> 2 tasks left, still active and alive.
    await advance(t, 15 * 60_000);
    assert.equal(q.closed, false);
    q.emit({
      type: "system",
      subtype: "task_notification",
      uuid: randomUUID(),
      task_id: "agent-1",
      status: "completed",
      summary: "Research done",
      output_file: "/tmp/a1",
    });
    await flushAsync();
    assert.equal((await h.adapter.getSession({ session_id: session.id }, ctx)).session.ext?.[SESSION_BACKGROUND_ACTIVE_EXT], true);

    // Finish bash-2 via terminal task_updated after another 15m -> 1 task left (bash-3), still active and alive.
    await advance(t, 15 * 60_000);
    assert.equal(q.closed, false);
    q.emit({
      type: "system",
      subtype: "task_updated",
      uuid: randomUUID(),
      task_id: "bash-2",
      patch: { status: "completed" },
    });
    await flushAsync();
    assert.equal((await h.adapter.getSession({ session_id: session.id }, ctx)).session.ext?.[SESSION_BACKGROUND_ACTIVE_EXT], true);

    // Finish last task (bash-3) after another 15m -> ext key removed and fresh 10m countdown starts.
    await advance(t, 15 * 60_000);
    assert.equal(q.closed, false);
    q.emit({
      type: "system",
      subtype: "task_notification",
      uuid: randomUUID(),
      task_id: "bash-3",
      status: "completed",
      summary: "Shell finished",
      output_file: "/tmp/b3",
    });
    await flushAsync();
    assert.equal((await h.adapter.getSession({ session_id: session.id }, ctx)).session.ext?.[SESSION_BACKGROUND_ACTIVE_EXT], undefined);

    await advance(t, 10 * 60_000 - 1);
    assert.equal(q.closed, false);
    await advance(t, 1);
    assert.equal(q.closed, true);
  });

  it("ignores stale old-run background_tasks_changed snapshots and clears on authoritative empty level even if task_notification is missed", async (t) => {
    const h = await setup({ idleCloseMs: 10 * 60_000, maxBackgroundIdleMs: 6 * 60 * 60_000 });
    t.mock.timers.enable({ apis: ["setTimeout", "Date"] });

    h.fake.handler = (q, user) => {
      q.emit({
        type: "system",
        subtype: "background_tasks_changed",
        uuid: randomUUID(),
        tasks: [{ task_id: "t1", run_id: "r2", task_type: "local_agent", description: "Resumed agent" }],
      });
      q.emit({
        type: "system",
        subtype: "task_started",
        uuid: randomUUID(),
        task_id: "t1",
        run_id: "r2",
        subagent_type: "Explore",
        description: "Resumed agent",
        is_backgrounded: true,
      });
      q.reply(user, "Resumed.");
    };

    const { session } = await h.adapter.createSession(
      { cwd: h.cwd, initial_send: { client_msg_id: "c1", parts: text("resume") } },
      ctx,
    );
    await flushAsync();
    const q = liveQueryFor(h.fake, 0);

    // Stale old-run level snapshot & stale old-run notification must not drop active state.
    q.emit({
      type: "system",
      subtype: "background_tasks_changed",
      uuid: randomUUID(),
      tasks: [{ task_id: "t1", run_id: "r1", task_type: "local_agent", description: "Old run", ambient: true }],
    });
    q.emit({
      type: "system",
      subtype: "task_notification",
      uuid: randomUUID(),
      task_id: "t1",
      run_id: "r1",
      status: "completed",
      summary: "Old run done",
      output_file: "/tmp/old",
    });
    await flushAsync();

    await advance(t, 20 * 60_000);
    assert.equal(q.closed, false);
    assert.equal((await h.adapter.getSession({ session_id: session.id }, ctx)).session.ext?.[SESSION_BACKGROUND_ACTIVE_EXT], true);

    // Authoritative empty level clears active state even without task_notification for r2.
    q.emit({ type: "system", subtype: "background_tasks_changed", uuid: randomUUID(), tasks: [] });
    await flushAsync();
    assert.equal((await h.adapter.getSession({ session_id: session.id }, ctx)).session.ext?.[SESSION_BACKGROUND_ACTIVE_EXT], undefined);

    await advance(t, 10 * 60_000);
    assert.equal(q.closed, true);
  });

  it("enforces bounded maxBackgroundIdleMs fallback cap for orphaned tasks, settles stuck slots, logs stderr, and starts next process clean", async (t) => {
    const h = await setup({ idleCloseMs: 10 * 60_000, maxBackgroundIdleMs: 6 * 60 * 60_000 });
    t.mock.timers.enable({ apis: ["setTimeout", "Date"] });

    let run = 0;
    h.fake.handler = (q, user) => {
      run += 1;
      if (run === 1) {
        q.emit({
          type: "system",
          subtype: "task_started",
          uuid: randomUUID(),
          task_id: "stuck-1",
          task_type: "local_bash",
          description: "Hung server",
          is_backgrounded: true,
        });
      }
      q.reply(user, `reply ${run}`);
    };

    const { session } = await h.adapter.createSession(
      { cwd: h.cwd, initial_send: { client_msg_id: "c1", parts: text("start stuck") } },
      ctx,
    );
    await flushAsync();
    const q1 = liveQueryFor(h.fake, 0);

    // Alive up to 6h - 1ms.
    await advance(t, 6 * 60 * 60_000 - 1);
    assert.equal(q1.closed, false);
    assert.equal((await h.adapter.getSession({ session_id: session.id }, ctx)).session.ext?.[SESSION_BACKGROUND_ACTIVE_EXT], true);

    // At 6h cap: closes process, logs stderr warning, settles stuck slot to cancelled, removes ext key.
    await advance(t, 1);
    assert.equal(q1.closed, true);
    assert.ok(h.stderr.some((line) => line.includes("background keep-alive cap")), `expected cap log, got ${JSON.stringify(h.stderr)}`);
    const snapAfterCap = await h.adapter.getSnapshot({ session_id: session.id }, ctx);
    assert.equal(snapAfterCap.session.ext?.[SESSION_BACKGROUND_ACTIVE_EXT], undefined);
    assert.equal(snapAfterCap.slots.find((s) => s.id === "task_stuck-1")?.status, "cancelled");

    // Next send spawns a fresh process with no leaked background task state; closes at normal 10m.
    await h.adapter.send({ session_id: session.id, client_msg_id: "c2", parts: text("fresh turn") }, ctx);
    await flushAsync();
    const q2 = liveQueryFor(h.fake, 1);
    assert.notEqual(q2, q1);
    assert.equal((await h.adapter.getSession({ session_id: session.id }, ctx)).session.ext?.[SESSION_BACKGROUND_ACTIVE_EXT], undefined);

    await advance(t, 10 * 60_000);
    assert.equal(q2.closed, true);
  });

  it("handles foreground turns resetting keep-alive window, queued sends, and explicit close/delete/archive/reload/rewind/fork cleanly", async (t) => {
    const h = await setup({ idleCloseMs: 10 * 60_000, maxBackgroundIdleMs: 60 * 60_000 });
    t.mock.timers.enable({ apis: ["setTimeout", "Date"] });

    let releaseTurn2: (() => void) | null = null;
    let promptNum = 0;
    h.fake.handler = async (q, user) => {
      promptNum += 1;
      if (promptNum === 1) {
        q.emit({
          type: "system",
          subtype: "background_tasks_changed",
          uuid: randomUUID(),
          tasks: [{ task_id: "bg-keep", task_type: "local_bash", description: "Long task" }],
        });
        q.reply(user, "turn 1");
        return;
      }
      if (promptNum === 2) {
        await new Promise<void>((resolve) => {
          releaseTurn2 = () => {
            q.reply(user, "turn 2");
            resolve();
          };
        });
        return;
      }
      q.reply(user, `turn ${promptNum}`);
    };

    const { session } = await h.adapter.createSession(
      { cwd: h.cwd, initial_send: { client_msg_id: "p1", parts: text("first") } },
      ctx,
    );
    await flushAsync();
    const q1 = liveQueryFor(h.fake, 0);

    // 50 minutes elapse (10m short of 60m cap); start a foreground turn + queue a follow-up.
    await advance(t, 50 * 60_000);
    assert.equal(q1.closed, false);

    await h.adapter.send({ session_id: session.id, client_msg_id: "p2", parts: text("second") }, ctx);
    await h.adapter.send({ session_id: session.id, client_msg_id: "p3", parts: text("queued"), delivery: "queue" }, ctx);
    await flushAsync();

    // Another 20m while turn 2 is running (past original 60m cap) must NOT close the process.
    await advance(t, 20 * 60_000);
    assert.equal(q1.closed, false);

    // Release turn 2 -> queued turn 3 drains and finishes -> keep-alive window reset fresh (60m from now).
    releaseTurn2!();
    await flushAsync();
    assert.equal((await h.adapter.getSession({ session_id: session.id }, ctx)).session.status, "idle");
    assert.equal((await h.adapter.getSession({ session_id: session.id }, ctx)).session.ext?.[SESSION_BACKGROUND_ACTIVE_EXT], true);

    await advance(t, 50 * 60_000);
    assert.equal(q1.closed, false, "keep-alive window reset after foreground activity");

    // Forking while background task is active MUST NOT leak aap/background_active to the fork.
    h.fake.addSession({
      id: session.id,
      cwd: h.cwd,
      title: "Live parent",
      messages: [userMsg("u1", "first"), assistantMsg("a1", "turn 1")],
    });
    const { session: forked } = await h.adapter.forkSession({ session_id: session.id }, ctx);
    assert.equal(forked.ext?.[SESSION_BACKGROUND_ACTIVE_EXT], undefined, "fork must not inherit aap/background_active");

    // Explicit reload immediately closes live process and clears aap/background_active.
    const reloaded = await h.adapter.runSessionAction({ session_id: session.id, action_id: "reload" }, ctx);
    await flushAsync();
    assert.equal(q1.closed, true);
    assert.equal(reloaded.session?.ext?.[SESSION_BACKGROUND_ACTIVE_EXT], undefined);

    // Start another live process with active background task, then verify explicit rewind, archive, delete, and adapter.close().
    const spawnBgSession = async (label: string): Promise<{ id: string; q: FakeQuery }> => {
      h.fake.handler = (q, user) => {
        q.emit({
          type: "system",
          subtype: "background_tasks_changed",
          uuid: randomUUID(),
          tasks: [{ task_id: `bg-${label}`, task_type: "local_bash", description: label }],
        });
        q.reply(user, `ok ${label}`);
      };
      const created = await h.adapter.createSession(
        { cwd: h.cwd, initial_send: { client_msg_id: `init-${label}`, parts: text(label) } },
        ctx,
      );
      await flushAsync();
      return { id: created.session.id, q: liveQueryFor(h.fake, -1) };
    };

    // Rewind closes live process & clears ext key.
    const forRewind = await spawnBgSession("rewind");
    await h.adapter.send({ session_id: forRewind.id, client_msg_id: "rw2", parts: text("turn 2") }, ctx);
    await flushAsync();
    const turns = (await h.adapter.getSnapshot({ session_id: forRewind.id }, ctx)).turns;
    await h.adapter.rewindSession({ session_id: forRewind.id, after_turn_id: turns[0]!.id, mode: "conversation" }, ctx);
    assert.equal(forRewind.q.closed, true);
    assert.equal((await h.adapter.getSession({ session_id: forRewind.id }, ctx)).session.ext?.[SESSION_BACKGROUND_ACTIVE_EXT], undefined);

    // Archive closes live process immediately.
    const forArchive = await spawnBgSession("archive");
    await h.adapter.runSessionAction({ session_id: forArchive.id, action_id: "archive" }, ctx);
    assert.equal(forArchive.q.closed, true);

    // Delete closes live process immediately.
    const forDelete = await spawnBgSession("delete");
    await h.adapter.deleteSession({ session_id: forDelete.id }, ctx);
    assert.equal(forDelete.q.closed, true);

    // adapter.close() closes live process immediately and clears ext key.
    const forClose = await spawnBgSession("close");
    await h.adapter.close();
    assert.equal(forClose.q.closed, true);
    assert.equal((await h.adapter.getSession({ session_id: forClose.id }, ctx)).session.ext?.[SESSION_BACKGROUND_ACTIVE_EXT], undefined);
  });

  it("clears aap/background_active on process disconnect/crash, keeps hydrated history clean, and prevents state leak on restart", async (t) => {
    const h = await setup({ idleCloseMs: 10 * 60_000, maxBackgroundIdleMs: 6 * 60 * 60_000 });
    const histUpdatedAt = Date.UTC(2026, 0, 2, 12, 0, 0);
    await addDisk(h, {
      id: "s-hist",
      cwd: h.cwd,
      title: "Historical session",
      modified: histUpdatedAt,
      messages: [
        userMsg("u-h1", "run subagent"),
        {
          type: "assistant",
          uuid: "a-h1",
          parent_tool_use_id: null,
          message: {
            content: [{ type: "tool_use", id: "tu-hist", name: "Agent", input: { description: "Old sub", prompt: "do work", run_in_background: true } }],
          },
        },
        {
          type: "user",
          uuid: "u-h2",
          parent_tool_use_id: null,
          message: { role: "user", content: [{ type: "tool_result", tool_use_id: "tu-hist", content: "done" }] },
        },
        assistantMsg("a-h2", "Finished."),
      ],
    });
    h.fake.api.listSubagents = async () => ["hist-agent-1"];
    h.fake.api.getSubagentMessages = async () => [userMsg("su1", "do work"), assistantMsg("sa1", "sub done")];

    // Hydrating a historical session with past background subagents MUST NOT set aap/background_active.
    const histSnap = await h.adapter.getSnapshot({ session_id: "s-hist" }, ctx);
    assert.equal(histSnap.session.ext?.[SESSION_BACKGROUND_ACTIVE_EXT], undefined);
    assert.equal(histSnap.slots.length, 1);
    assert.equal(histSnap.slots[0]!.status, "completed");

    t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: histUpdatedAt + 5000 });

    const listAc = new AbortController();
    const listWatch = collectWatch<SessionsWatchEvent>(
      h.adapter.watchSessions({ summary_only: true }, { signal: listAc.signal }),
    );
    const sessAc = new AbortController();
    const sessWatch = collectWatch<WatchEvent>(
      h.adapter.watchSession({ session_id: "s-hist" }, { signal: sessAc.signal }),
    );
    cleanups.push(() => {
      listAc.abort();
      sessAc.abort();
    });
    await flushAsync();

    // Process #1 starts a background task, finishes the turn, then disconnects unexpectedly.
    let processNum = 0;
    h.fake.handler = (q, user) => {
      processNum += 1;
      if (processNum === 1) {
        q.emit({
          type: "system",
          subtype: "background_tasks_changed",
          uuid: randomUUID(),
          tasks: [{ task_id: "bg-crash", run_id: "r1", task_type: "local_bash", description: "Worker task" }],
        });
        q.emit({
          type: "system",
          subtype: "task_started",
          uuid: randomUUID(),
          task_id: "bg-crash",
          run_id: "r1",
          task_type: "local_bash",
          description: "Worker task",
          is_backgrounded: true,
        });
        q.reply(user, "Running worker task.");
        return;
      }
      // Process #2 reports orphaned worker_restart notification from Process #1.
      q.emit({
        type: "system",
        subtype: "task_notification",
        uuid: randomUUID(),
        task_id: "bg-crash",
        status: "stopped",
        reason: "worker_restart",
        summary: "Orphaned by worker restart",
        output_file: "/tmp/orphan",
      });
      q.reply(user, "Resumed cleanly.");
    };

    await h.adapter.send({ session_id: "s-hist", client_msg_id: "m1", parts: text("start bg") }, ctx);
    await flushAsync();
    const q1 = liveQueryFor(h.fake, 0);
    const beforeCrash: Session = (await h.adapter.getSession({ session_id: "s-hist" }, ctx)).session;
    assert.equal(beforeCrash.ext?.[SESSION_BACKGROUND_ACTIVE_EXT], true);
    assert.equal(beforeCrash.status, "idle");

    // Simulate unexpected process crash/disconnect while idle with active background task.
    listWatch.events.length = 0;
    sessWatch.events.length = 0;
    q1.fail(new Error("claude process crashed"));
    await flushAsync();

    const afterCrash = (await h.adapter.getSnapshot({ session_id: "s-hist" }, ctx));
    assert.equal(afterCrash.session.status, "idle", "idle crash does not corrupt foreground status");
    assert.equal(afterCrash.session.updated_at, beforeCrash.updated_at, "disconnect cleanup does not bump updated_at");
    assert.equal(afterCrash.session.ext?.[SESSION_BACKGROUND_ACTIVE_EXT], undefined, "disconnect removes aap/background_active");
    assert.equal(afterCrash.slots.find((s) => s.id === "task_bg-crash")?.status, "cancelled");
    assert.ok(
      listWatch.events.some(
        (e) => e.type === "session_upsert" && e.session.id === "s-hist" && e.session.ext?.[SESSION_BACKGROUND_ACTIVE_EXT] === undefined,
      ),
      "watchSessions notified of disconnect cleanup",
    );
    assert.ok(
      sessWatch.events.some((e) => e.type === "session_upsert" && e.session.ext?.[SESSION_BACKGROUND_ACTIVE_EXT] === undefined),
      "watchSession notified of disconnect cleanup",
    );

    // Restarting with Process #2 does NOT inherit stale keep-alive or ext key, and closes at normal 10m.
    await h.adapter.send({ session_id: "s-hist", client_msg_id: "m2", parts: text("after restart") }, ctx);
    await flushAsync();
    const q2 = liveQueryFor(h.fake, 1);
    assert.equal((await h.adapter.getSession({ session_id: "s-hist" }, ctx)).session.ext?.[SESSION_BACKGROUND_ACTIVE_EXT], undefined);

    // Also verify clean EOF exit (`q2.close()`) while a background task is active clears aap/background_active.
    q2.emit({
      type: "system",
      subtype: "background_tasks_changed",
      uuid: randomUUID(),
      tasks: [{ task_id: "bg-eof", run_id: "r1", task_type: "local_bash", description: "EOF worker" }],
    });
    await flushAsync();
    assert.equal((await h.adapter.getSession({ session_id: "s-hist" }, ctx)).session.ext?.[SESSION_BACKGROUND_ACTIVE_EXT], true);
    listWatch.events.length = 0;
    q2.close();
    await flushAsync();
    assert.equal((await h.adapter.getSession({ session_id: "s-hist" }, ctx)).session.ext?.[SESSION_BACKGROUND_ACTIVE_EXT], undefined);
    assert.ok(
      listWatch.events.some(
        (e) => e.type === "session_upsert" && e.session.id === "s-hist" && e.session.ext?.[SESSION_BACKGROUND_ACTIVE_EXT] === undefined,
      ),
      "watchSessions notified of clean process EOF cleanup",
    );

    // Process #3 after clean EOF also closes cleanly at normal 10m.
    await h.adapter.send({ session_id: "s-hist", client_msg_id: "m3", parts: text("after eof") }, ctx);
    await flushAsync();
    const q3 = liveQueryFor(h.fake, 2);
    assert.equal((await h.adapter.getSession({ session_id: "s-hist" }, ctx)).session.ext?.[SESSION_BACKGROUND_ACTIVE_EXT], undefined);
    await advance(t, 10 * 60_000 - 1);
    assert.equal(q3.closed, false);
    await advance(t, 1);
    assert.equal(q3.closed, true);
  });
});
