import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { AapError } from "@anywhere-labs/aap";
import { DesktopRouter } from "../src/desktop.js";
import { CodexAdapter } from "../src/adapter.js";
import { CodexRpc } from "../src/rpc.js";
import { FakeRpc } from "./fake-rpc.js";

const thread = { threadId: "first" };
const conflict = "thread first already has an active writer";
function setup(online = true, idleMs = 0) {
  const desktop = new FakeRpc();
  const managed = new FakeRpc();
  for (const rpc of [desktop, managed]) rpc.willRespond("initialize", {});
  const env = { online, busy: false };
  const lost: string[] = [];
  const rpc = new DesktopRouter({
    desktop: () => env.online ? desktop : undefined, managed: () => managed,
  }, {
    busy: () => env.busy, lost: id => lost.push(id),
    locked: err => err instanceof Error && err.message === conflict,
  }, idleMs);
  return { rpc, desktop, managed, env, lost };
}

test("desktop arrival routes new threads but leaves managed actions on the owner", async () => {
  const { rpc, desktop, managed, env } = setup(false);
  await rpc.request("initialize", {});
  managed.willRespond("thread/start", { thread: { id: "first" } });
  await rpc.request("thread/start");
  env.online = true;
  desktop.willRespond("thread/start", { thread: { id: "second" } });
  await rpc.request("thread/start");
  managed.willRespond("turn/interrupt", {});
  await rpc.request("turn/interrupt", thread);
  const events: string[] = [];
  rpc.onNotification(method => events.push(method));
  desktop.push("stale", thread);
  managed.push("owner", thread);
  assert.deepEqual(events, ["owner"]);
  assert.deepEqual(desktop.calls.map(x => x.method), ["initialize", "thread/start"]);
  rpc.close();
});

test("only a writer conflict on resume permits cross-server retry, never replay a send", async () => {
  const { rpc, desktop, managed } = setup();
  await rpc.request("initialize", {});
  desktop.willReject("thread/resume", "permission denied");
  await assert.rejects(rpc.request("thread/resume", thread), /permission denied/);
  assert.equal(managed.calls.length, 0);
  desktop.willReject("thread/resume", conflict);
  managed.willRespond("thread/resume", { thread: { id: "first" } });
  await rpc.request("thread/resume", thread);
  managed.willReject("turn/start", "request timeout");
  await assert.rejects(rpc.request("turn/start", thread), /timeout/);
  assert.equal(desktop.calls.some(x => x.method.startsWith("turn/")), false);
  rpc.close();
});

test("third-party locks preserve read access", async () => {
  const { rpc, desktop, managed } = setup();
  await rpc.request("initialize", {});
  for (const source of [desktop, managed]) source.willReject("thread/resume", conflict);
  await assert.rejects(rpc.request("thread/resume", thread), /active writer/);
  desktop.willRespond("thread/read", { history: true });
  assert.deepEqual(await rpc.request("thread/read", thread), { history: true });
  rpc.close();
});

test("idle release respects pending work and does not tear down desktop", async () => {
  const { rpc, desktop, managed, env, lost } = setup(false, 20);
  await rpc.request("initialize", {});
  env.busy = true;
  managed.willRespond("thread/resume", { thread: { id: "first" } });
  await rpc.request("thread/resume", thread);
  env.online = true;
  await delay(50);
  assert.equal(managed.isClosed, false);
  env.busy = false;
  await delay(60);
  assert.equal(managed.isClosed, true);
  assert.deepEqual(lost, ["first"]);
  desktop.willRespond("thread/resume", { thread: { id: "first" } });
  await rpc.request("thread/resume", thread);
  assert.equal(desktop.isClosed, false);
  rpc.close();
});

test("watching a loaded desktop thread attaches to the active turn, disk history stays passive", async () => {
  const { rpc, desktop } = setup();
  desktop.willRespond("model/list", { data: [] });
  desktop.willRespond("permissionProfile/list", { data: [] });
  const adapter = await CodexAdapter.connect({ rpc });
  try {
    for (const id of ["disk", "first"]) {
      const record = { id, cwd: process.cwd(), turns: [], status: { type: "notLoaded" } };
      desktop.willRespond("thread/list", { data: [record] });
      desktop.willRespond("thread/read", { thread: record });
      desktop.willRespond("thread/loaded/list", { data: ["first"] });
      if (id === "first") desktop.willRespond("thread/resume", {
        thread: { ...record, status: { type: "active", activeFlags: [] }, turns: [{ id: "t", status: "inProgress", items: [] }] },
      });
      const snap = await adapter.getSnapshot({ session_id: id }, {});
      assert.equal(snap.session.status, id === "first" ? "running" : "idle");
    }
    assert.equal(desktop.calls.filter(c => c.method === "thread/resume").length, 1);
    desktop.push("item/started", { threadId: "first", turnId: "t",
      item: { id: "from-desktop", type: "userMessage", content: [{ type: "text", text: "desktop question" }] } });
    const current = await adapter.getSnapshot({ session_id: "first" }, {});
    assert.equal(current.turns.at(-1)?.items.at(-1)?.type, "user");
    desktop.willRespond("turn/interrupt", {});
    const interrupt = adapter.interrupt({ session_id: "first" }, {});
    setImmediate(() => desktop.push("turn/completed", { threadId: "first", turn: { id: "t", status: "interrupted" } }));
    await interrupt;
    assert.deepEqual(desktop.calls.at(-1)?.params, { threadId: "first", turnId: "t" });
  } finally { await adapter.close(); }
});

const sid = { session_id: "first" };
const record = { id: "first", cwd: process.cwd(), turns: [], status: { type: "notLoaded" } };
const turn = { ...thread, turnId: "t" };
const pushDelta = (rpc: FakeRpc, delta: string) => rpc.push("item/agentMessage/delta", { ...turn, itemId: "reply", delta });

function prepareFollow(rpc: FakeRpc, prefix = "Hel") {
  rpc.willRespond("initialize", {});
  rpc.willRespond("model/list", { data: [] });
  rpc.willRespond("permissionProfile/list", { data: [] });
  rpc.willRespond("thread/list", { data: [record] });
  rpc.willRespond("thread/read", { thread: record });
  rpc.willRespond("thread/loaded/list", { data: ["first"] });
  rpc.willRespond("thread/resume", { thread: { ...record, status: { type: "active", activeFlags: [] }, turns: [
    { id: "history", status: "completed", items: [{ type: "userMessage", id: "img", content: [{ type: "localImage", path: "/a.png" }] }] },
    { id: "t", status: "inProgress", items: [{ type: "agentMessage", id: "reply", text: prefix }] },
  ] } });
}

test("resume buffers early deltas and restores history before parallel observers see the active turn", async () => {
  const { rpc, desktop } = setup();
  prepareFollow(desktop);
  const request = desktop.request.bind(desktop);
  desktop.request = async <T>(method: string, params?: unknown) => {
    if (method === "thread/resume") pushDelta(desktop, "lo");
    return request<T>(method, params);
  };
  const adapter = await CodexAdapter.connect({ rpc });
  try {
    await assert.rejects(desktop.serverRequest("item/commandExecution/requestApproval", thread), /another Codex/);
    const snaps = await Promise.all([adapter.getSnapshot(sid, {}), adapter.getSnapshot(sid, {})]);
    for (const snap of snaps) {
      assert.equal(snap.session.status, "running");
      assert.equal(snap.turns.length, 2);
      assert.match(JSON.stringify(snap.turns[0]), /a\.png/);
      assert.match(JSON.stringify(snap.turns[1]), /Hello/);
    }
    assert.equal(desktop.calls.filter(c => c.method === "thread/resume").length, 1);
    desktop.push("turn/plan/updated", { ...turn, plan: [{ step: "Read", status: "completed" }, { step: "Write", status: "inProgress" }] });
    assert.equal((await adapter.getSlots(sid, {})).slots[0]?.summary, "1/2");
    desktop.willRespond("turn/interrupt", {});
    const interrupt = adapter.interrupt(sid, {});
    setImmediate(() => desktop.push("turn/completed", { ...thread, turn: { id: "t", status: "interrupted" } }));
    await interrupt;
    assert.equal((await adapter.getSlots(sid, {})).slots[0]?.status, "cancelled");
  } finally { await adapter.close(); }
});

test("a desktop turn marked running while no longer resumed re-subscribes and clears after unlock", async () => {
  const { rpc, desktop } = setup();
  prepareFollow(desktop);
  const adapter = await CodexAdapter.connect({ rpc });
  try {
    assert.equal((await adapter.getSnapshot(sid, {})).session.status, "running");
    // A request rejected by the desktop writer marks the thread locked and not
    // resumed, while the turn stays active in local state.
    desktop.willReject("thread/name/set", conflict);
    await assert.rejects(adapter.renameSession({ ...sid, title: "renamed" }, {}));
    // The other writer finishes the turn and releases the lock; our missed
    // notifications must be recovered from the thread we resume again.
    desktop.willRespond("thread/resume", { thread: { ...record, status: { type: "idle" }, turns: [
      { id: "history", status: "completed", items: [] },
      { id: "t", status: "completed", items: [{ type: "agentMessage", id: "reply", text: "Hello" }] },
    ] } });
    const snap = await adapter.getSnapshot(sid, {});
    assert.equal(snap.session.status, "idle");
    assert.equal(snap.turns.at(-1)?.status, "completed");
    assert.equal(desktop.calls.filter(c => c.method === "thread/resume").length, 2);
  } finally { await adapter.close(); }
});

test("loss ends the old turn without draining the queue and reconnect starts from the host prefix", async () => {
  let desktop = new FakeRpc();
  const rpc = new DesktopRouter({ desktop: () => desktop, managed: () => undefined },
    { busy: () => false, locked: () => false });
  prepareFollow(desktop);
  const adapter = await CodexAdapter.connect({ rpc });
  try {
    await adapter.getSnapshot(sid, {});
    pushDelta(desktop, "lo");
    desktop.push("item/started", { ...turn, item: { id: "cmd", type: "commandExecution", command: "ls" } });
    desktop.push("item/commandExecution/outputDelta", { ...turn, itemId: "cmd", delta: "old" });
    await adapter.send({ ...sid, delivery: "queue", client_msg_id: "q", parts: [{ type: "text", text: "later" }] }, {});
    desktop.crash();
    assert.equal(adapter["engine"].getTurns("first").at(-1)?.status, "error");
    assert.equal(adapter["engine"].getQueued("first").length, 1);
    assert.equal(adapter["texts"].size + adapter["toolOutputs"].size, 0);
    desktop = new FakeRpc();
    prepareFollow(desktop, "Hello again");
    assert.equal((await adapter.getSnapshot(sid, {})).session.status, "running");
    pushDelta(desktop, "!");
    assert.match(JSON.stringify((await adapter.getSnapshot(sid, {})).turns), /Hello again!/);
  } finally { await adapter.close(); }
});

test("clientId suppresses only our start and steer echoes, preserving desktop additions", async () => {
  const { rpc, desktop } = setup();
  prepareFollow(desktop);
  const pushUser = (clientId: string | null, id: string) => desktop.push("item/started", { ...turn,
    item: { id, type: "userMessage", clientId, content: [{ type: "localImage", path: "/extra.png" }] } });
  const request = desktop.request.bind(desktop);
  desktop.request = async <T>(method: string, params?: unknown) => {
    if (method === "turn/steer") pushUser("s", "early");
    return request<T>(method, params);
  };
  const adapter = await CodexAdapter.connect({ rpc });
  try {
    await adapter.getSnapshot(sid, {});
    const parts = [{ type: "text" as const, text: "from AA" }];
    desktop.willRespond("turn/steer", {});
    await adapter.send({ ...sid, client_msg_id: "s", parts }, {});
    pushUser("s", "late");
    const users = async () => (await adapter.getSnapshot(sid, {})).turns.at(-1)!.items.filter(i => i.type === "user");
    assert.equal((await users()).length, 1);
    desktop.push("turn/completed", { ...thread, turn: { id: "t", status: "completed" } });
    desktop.willRespond("turn/start", { turn: { id: "next" } });
    await adapter.send({ ...sid, client_msg_id: "start", parts }, {});
    desktop.push("item/started", { ...thread, turnId: "next", item: { id: "echo", type: "userMessage",
      clientId: "start", content: [{ type: "text", text: "from AA" }] } });
    desktop.push("item/started", { ...thread, turnId: "next", item: { id: "from-desktop", type: "userMessage",
      clientId: null, content: [{ type: "localImage", path: "/extra.png" }] } });
    const messages = await users();
    assert.equal(messages.length, 2);
    assert.equal(messages[1]?.parts[0]?.type, "attachment");
  } finally { await adapter.close(); }
});

test("goal actions follow server capabilities and external changes", async () => {
  const { rpc, desktop } = setup();
  prepareFollow(desktop);
  const goal = { objective: "finish tests", status: "active" };
  desktop.willRespond("thread/goal/get", { goal });
  const adapter = await CodexAdapter.connect({ rpc });
  try {
    const actions = async () => (await adapter.getSnapshot(sid, {})).session.actions;
    assert.equal((await actions()).find(a => a.id === "set_goal")?.initial_value, goal.objective);
    desktop.willRespond("thread/goal/set", { goal: { ...goal, status: "paused" } });
    await adapter.runSessionAction({ ...sid, action_id: "pause_goal" }, {});
    assert.deepEqual(desktop.calls.at(-1)?.params, { ...thread, origin: "user", status: "paused" });
    assert.ok((await actions()).some(a => a.id === "resume_goal"));
    desktop.push("thread/goal/cleared", thread);
    assert.ok(!(await actions()).some(a => a.id === "clear_goal"));
    desktop.willRespond("thread/goal/set", { goal: { ...goal, status: "paused" } });
    await adapter.runSessionAction({ ...sid, action_id: "set_goal", input: goal.objective }, {});
    assert.deepEqual(desktop.calls.at(-1)?.params, { ...thread, origin: "user", status: "paused", objective: goal.objective });
  } finally { await adapter.close(); }
});

test("conversation rewind keeps the target, rejects file mode and checks for newer desktop turns", async () => {
  const { rpc, desktop } = setup();
  prepareFollow(desktop);
  const adapter = await CodexAdapter.connect({ rpc });
  try {
    const original = await adapter.getSnapshot(sid, {});
    desktop.push("turn/completed", { ...thread, turn: { id: "t", status: "completed" } });
    const target = { ...sid, after_turn_id: "history" };
    await assert.rejects(adapter.rewindSession({ ...target, mode: "both" }, {}), /files/);
    const turns = [{ id: "history" }, { id: "t" }];
    desktop.willRespond("thread/read", { thread: { turns: [...turns, { id: "extra" }] } });
    await assert.rejects(adapter.rewindSession(target, {}), /history changed/);
    assert.ok(!desktop.calls.some(c => c.method === "thread/revert"));
    desktop.willRespond("thread/read", { thread: { turns } });
    desktop.willRespond("thread/revert", { thread: { turns: [] } });
    const result = await adapter.rewindSession(target, {});
    assert.deepEqual(desktop.calls.at(-1)?.params, { ...thread, beforeTurnId: "t" });
    assert.notEqual(result.epoch, original.epoch);
    assert.deepEqual((await adapter.getSnapshot(sid, {})).turns.map(t => t.id), ["history"]);
  } finally { await adapter.close(); }
});

test("managed idle release waits for the child and its approvals even when the parent is idle", async t => {
  const managed = new FakeRpc();
  let adapter: CodexAdapter;
  const router = new DesktopRouter({ desktop: () => undefined, managed: () => managed },
    { busy: id => adapter["threadBusy"](id), locked: () => false }, 20);
  managed.willRespond("initialize", {});
  managed.willRespond("model/list", { data: [] });
  managed.willRespond("permissionProfile/list", { data: [] });
  managed.willRespond("thread/start", { thread: { id: "first" } });
  managed.willRespond("turn/start", { turn: { id: "t" } });
  adapter = await CodexAdapter.connect({ rpc: router });
  t.after(() => adapter.close());
  await adapter.createSession({}, {});
  await adapter.send({ ...sid, parts: [{ type: "text", text: "spawn" }], client_msg_id: "spawn" }, {});
  managed.push("item/started", { ...thread, turnId: "t", item: {
    id: "spawn", type: "collabAgentToolCall", receiverThreadIds: ["child"],
  } });
  const active = { thread: { turns: [{ id: "ct", status: "inProgress", items: [] }] } };
  managed.willRespond("thread/read", active);
  managed.willRespond("thread/resume", active);
  await adapter.getSlot({ ...sid, slot_id: "subagent:child" }, {});
  managed.push("turn/completed", { ...thread, turn: { id: "t", status: "completed" } });
  await delay(65);
  assert.equal(managed.isClosed, false);
  const approval = managed.serverRequest("item/commandExecution/requestApproval", { threadId: "child", turnId: "ct" });
  assert.ok(adapter["threadBusy"]("child"));
  managed.willRespond("thread/read", { thread: { turns: [{ id: "ct", status: "completed", items: [] }] } });
  managed.push("turn/completed", { turn: { threadId: "child", id: "ct", status: "completed" } });
  assert.equal(adapter.engine.getInteractions("first").length, 0);
  await approval;
  for (let i = 0; i < 50 && !managed.isClosed; i++) await delay(10);
  assert.equal(adapter.engine.getSlotSnapshot("first", "subagent:child").slot.status, "completed");
  assert.equal(managed.isClosed, true);
});

for (const type of ["idle", "notLoaded"]) test("resume does not revive stale inProgress on " + type, async () => {
  const { rpc, desktop } = setup();
  desktop.willRespond("model/list", { data: [] });
  desktop.willRespond("permissionProfile/list", { data: [] });
  desktop.willRespond("thread/list", { data: [record] });
  desktop.willRespond("thread/read", { thread: record });
  desktop.willRespond("thread/loaded/list", { data: ["first"] });
  desktop.willRespond("thread/resume", { thread: { ...record, status: { type },
    turns: [{ id: "stale", status: "inProgress", items: [{ type: "agentMessage", id: "msg", text: "retained" }] }] } });
  const adapter = await CodexAdapter.connect({ rpc });
  try {
    const snap = await adapter.getSnapshot(sid, {});
    assert.equal(snap.session.status, "idle");
    assert.notEqual(snap.turns.at(-1)?.status, "running");
    assert.match(JSON.stringify(snap.turns), /retained/);
  } finally { await adapter.close(); }
});

test("desktop read timeout evicts wedged desktop connection and fails over to managed", async () => {
  const desktop = new FakeRpc();
  const managed = new FakeRpc();
  desktop.willRespond("initialize", {});
  managed.willRespond("initialize", {});
  const timeoutErr = new AapError("internal", 'Codex RPC "thread/read" timed out after 50ms', {
    retryable: true,
    details: { reason: "timeout", method: "thread/read", timeout_ms: 50 },
  });
  desktop.willReject("thread/read", timeoutErr);
  managed.willRespond("thread/read", { thread: { id: "t1", turns: [{ id: "turn-1", status: "completed", items: [] }] } });
  managed.willRespond("thread/read", { thread: { id: "t2", turns: [] } });

  const router = new DesktopRouter(
    { desktop: () => desktop, managed: () => managed },
    { busy: () => false, locked: () => false },
    { idleMs: 0, desktopReadTimeoutMs: 50, desktopCooldownMs: 5_000 },
  );
  try {
    await router.request("initialize", {});
    const res1 = await router.request<{ thread: { id: string } }>("thread/read", { threadId: "t1" });
    assert.equal(res1.thread.id, "t1");
    assert.equal(desktop.isClosed, true, "wedged desktop connection must be closed on timeout");

    // During cooldown, subsequent reads go directly to managed without re-probing desktop.
    const res2 = await router.request<{ thread: { id: string } }>("thread/read", { threadId: "t2" });
    assert.equal(res2.thread.id, "t2");
    assert.equal(desktop.calls.filter((c) => c.method === "thread/read").length, 1);
    assert.equal(managed.calls.filter((c) => c.method === "thread/read").length, 2);
  } finally {
    router.close();
  }
});

test("wedged desktop follow evicts desktop and never blocks watchSession snapshot", async () => {
  const desktop = new FakeRpc();
  const managed = new FakeRpc();
  desktop.willRespond("initialize", {});
  managed.willRespond("initialize", {});
  desktop.willRespond("model/list", { data: [] });
  desktop.willRespond("permissionProfile/list", { data: [] });
  desktop.willRespond("thread/list", { data: [record] });
  desktop.willRespond("thread/read", { thread: record });
  // Simulate thread/loaded/list timing out on a wedged desktop bridge.
  desktop.willReject(
    "thread/loaded/list",
    new AapError("internal", 'Codex RPC "thread/loaded/list" timed out after 50ms', {
      retryable: true,
      details: { reason: "timeout", method: "thread/loaded/list", timeout_ms: 50 },
    }),
  );
  managed.willRespond("skills/list", { data: [] });
  managed.willRespond("collaborationMode/list", { data: [] });

  const router = new DesktopRouter(
    { desktop: () => desktop, managed: () => managed },
    { busy: () => false, locked: () => false },
    { idleMs: 0, desktopFollowTimeoutMs: 50, desktopCooldownMs: 5_000 },
  );
  const adapter = await CodexAdapter.connect({ rpc: router });
  const ac = new AbortController();
  try {
    const iter = adapter.watchSession(sid, { signal: ac.signal })[Symbol.asyncIterator]();
    const first = await iter.next();
    assert.equal(first.done, false);
    assert.equal(first.value.type, "snapshot");
    assert.equal(first.value.snapshot.session.id, "first");
    assert.equal(desktop.isClosed, true, "wedged desktop should be evicted when follow times out");
    ac.abort();
    await iter.return?.();
  } finally {
    await adapter.close();
  }
});

test("aborting a waiting caller unblocks immediately even while shared hydration is in flight", async () => {
  const managed = new FakeRpc();
  managed.willRespond("initialize", {});
  managed.willRespond("model/list", { data: [] });
  managed.willRespond("permissionProfile/list", { data: [] });
  managed.willRespond("thread/list", { data: [record] });

  let releaseRead!: () => void;
  const origRequest = managed.request.bind(managed);
  managed.request = async <T>(method: string, params?: unknown, options?: any): Promise<T> => {
    if (method === "thread/read") {
      await new Promise<void>((resolve) => {
        releaseRead = resolve;
      });
      return { thread: record } as T;
    }
    return origRequest<T>(method, params, options);
  };

  const adapter = await CodexAdapter.connect({ rpc: managed });
  try {
    await adapter.getSessions({}, {});
    const caller1 = adapter.getSnapshot(sid, {});
    // Let caller1 start hydration and enter the stalled thread/read.
    await delay(10);
    const ac2 = new AbortController();
    const caller2 = adapter.getSnapshot(sid, { signal: ac2.signal });
    ac2.abort();
    await assert.rejects(caller2, (err: unknown) => err instanceof AapError && err.code === "cancelled");
    releaseRead();
    const snap1 = await caller1;
    assert.equal(snap1.session.id, "first");
  } finally {
    await adapter.close();
  }
});

test("unowned desktop metadata events sync title, status, and archive while preserving owner isolation", async () => {
  const { rpc, desktop, managed } = setup();
  desktop.willRespond("model/list", { data: [] });
  desktop.willRespond("permissionProfile/list", { data: [] });
  desktop.willRespond("thread/list", { data: [] });
  const adapter = await CodexAdapter.connect({ rpc });
  const ac = new AbortController();
  const events: Array<{ type: string; id: string; title?: string; status?: string }> = [];
  try {
    // Own thread "owned-by-managed" on managed so desktop must NEVER pollute it.
    managed.willRespond("thread/resume", { thread: { id: "owned-by-managed", cwd: process.cwd(), turns: [] } });
    desktop.willReject("thread/resume", conflict);
    await rpc.request("thread/resume", { threadId: "owned-by-managed" });
    const ownedState = adapter["newState"]("owned-by-managed", process.cwd(), true, true);
    adapter.engine.registerSession(adapter["sessionFromThread"]({ id: "owned-by-managed", name: "Keep Me", cwd: process.cwd() }, ownedState));

    const iter = adapter.watchSessions({}, { signal: ac.signal })[Symbol.asyncIterator]();
    const initial = await iter.next();
    assert.equal(initial.value.type, "sessions_snapshot");

    // 1. Desktop creates a brand-new thread and updates its title + status + archives it.
    desktop.push("thread/started", {
      thread: { id: "desk-new", cwd: process.cwd(), name: "Initial", createdAt: Date.now() / 1000 },
    });
    const ev1 = await iter.next();
    assert.equal(ev1.value.type, "session_upsert");
    assert.equal(ev1.value.session.id, "desk-new");

    // Stale desktop metadata for managed-owned thread must stay blocked!
    desktop.push("thread/name/updated", { threadId: "owned-by-managed", threadName: "Hijacked" });
    assert.equal(adapter.engine.getSession("owned-by-managed").title, "Keep Me");

    // Unowned desktop thread receives title + status updates without falsely marking st.resumed=true.
    desktop.push("thread/name/updated", { threadId: "desk-new", threadName: "Renamed on Desktop" });
    const ev2 = await iter.next();
    assert.equal(ev2.value.type, "session_upsert");
    assert.equal(ev2.value.session.title, "Renamed on Desktop");

    desktop.push("thread/status/changed", { threadId: "desk-new", status: { type: "active" } });
    const ev3 = await iter.next();
    assert.equal(ev3.value.type, "session_upsert");
    assert.equal(ev3.value.session.status, "running");
    assert.equal(adapter["states"].get("desk-new")?.resumed, false, "unowned status update must not skip future followDesktop");

    desktop.push("thread/archived", { threadId: "desk-new" });
    const ev4 = await iter.next();
    assert.equal(ev4.value.type, "session_deleted");
    assert.equal(ev4.value.session_id, "desk-new");
    void events;
    ac.abort();
    await iter.return?.();
  } finally {
    await adapter.close();
  }
});

test("watchSessions proactively attaches desktop on arrival and syncs new conversations both ways", async () => {
  const desktop = new FakeRpc();
  const managed = new FakeRpc();
  desktop.willRespond("initialize", {});
  managed.willRespond("initialize", {});
  managed.willRespond("model/list", { data: [] });
  managed.willRespond("permissionProfile/list", { data: [] });
  managed.willRespond("thread/list", { data: [] });

  let desktopOnline = false;
  const router = new DesktopRouter(
    { desktop: () => (desktopOnline ? desktop : undefined), managed: () => managed },
    { busy: () => false, locked: () => false },
    { idleMs: 0, desktopReconnectDelaysMs: [25, 25] },
  );
  const adapter = await CodexAdapter.connect({ rpc: router });
  const ac = new AbortController();
  try {
    const iter = adapter.watchSessions({}, { signal: ac.signal })[Symbol.asyncIterator]();
    const initial = await iter.next();
    assert.equal(initial.value.type, "sessions_snapshot");
    assert.equal(initial.value.sessions.length, 0);
    assert.equal(router.isDesktopConnected(), false);

    // Desktop comes online later with a newly opened conversation.
    desktop.willRespond("thread/list", {
      data: [{ id: "from-desktop-later", cwd: process.cwd(), name: "Opened on Desktop", createdAt: Date.now() / 1000 }],
    });
    desktopOnline = true;

    const upsert = await iter.next();
    assert.equal(upsert.value.type, "session_upsert");
    assert.equal(upsert.value.session.id, "from-desktop-later");
    assert.equal(upsert.value.session.title, "Opened on Desktop");
    assert.equal(router.isDesktopConnected(), true);

    // Reverse direction: creating a session from AA now routes through the attached desktop connection.
    desktop.willRespond("skills/list", { data: [] });
    desktop.willRespond("collaborationMode/list", { data: [] });
    desktop.willRespond("thread/start", { thread: { id: "from-aa", name: "From AA" } });
    const created = await adapter.createSession({}, {});
    assert.equal(created.session.id, "from-aa");
    assert.ok(desktop.calls.some((c) => c.method === "thread/start"));

    ac.abort();
    await iter.return?.();
  } finally {
    await adapter.close();
  }
});

test("watchSessions discovers externally created CLI threads on CODEX_HOME file changes", async () => {
  const codexHome = mkdtempSync(join(tmpdir(), "aa-codex-home-"));
  const managed = new FakeRpc();
  managed.willRespond("initialize", {});
  managed.willRespond("model/list", { data: [] });
  managed.willRespond("permissionProfile/list", { data: [] });
  managed.willRespond("thread/list", { data: [] });
  managed.willRespond("thread/list", {
    data: [{ id: "from-cli", cwd: process.cwd(), name: "CLI Thread", createdAt: Date.now() / 1000 }],
  });

  const adapter = await CodexAdapter.connect({
    rpc: managed,
    externalSync: { enabled: true, codexHome, debounceMs: 30, pollMs: 0 },
  });
  const ac = new AbortController();
  try {
    const iter = adapter.watchSessions({}, { signal: ac.signal })[Symbol.asyncIterator]();
    const initial = await iter.next();
    assert.equal(initial.value.type, "sessions_snapshot");
    assert.equal(initial.value.sessions.length, 0);

    // Simulate Codex CLI / Desktop writing its SQLite WAL file.
    writeFileSync(join(codexHome, "state_5.sqlite-wal"), "wal-update-1");

    const upsert = await iter.next();
    assert.equal(upsert.value.type, "session_upsert");
    assert.equal(upsert.value.session.id, "from-cli");
    assert.equal(upsert.value.session.title, "CLI Thread");

    ac.abort();
    await iter.return?.();
  } finally {
    await adapter.close();
    rmSync(codexHome, { recursive: true, force: true });
  }
});

test("CodexRpc WebSocket keepalive closes silent peer when pong times out", async () => {
  const handlers = new Map<string, Array<(...args: any[]) => void>>();
  let terminated = false;
  let pingCount = 0;
  const fakeSocket: any = {
    readyState: 1,
    on(event: string, fn: (...args: any[]) => void) {
      const list = handlers.get(event) ?? [];
      list.push(fn);
      handlers.set(event, list);
      return fakeSocket;
    },
    send(_data: string, cb?: (err?: Error) => void) {
      cb?.();
    },
    ping() {
      pingCount += 1;
      // Intentionally never emit "pong".
    },
    terminate() {
      terminated = true;
    },
  };
  const rpc = new CodexRpc({ wsPingIntervalMs: 25, wsPongTimeoutMs: 40 }, fakeSocket);
  let closeReason = "";
  rpc.onClose((reason) => {
    closeReason = reason;
  });
  const inflight = rpc.request("thread/read", { threadId: "x" }, { timeoutMs: 5_000 });
  await assert.rejects(inflight, /pong timed out/i);
  assert.equal(rpc.isClosed, true);
  assert.equal(terminated, true);
  assert.ok(pingCount >= 1);
  assert.match(closeReason, /pong timed out/i);
});
