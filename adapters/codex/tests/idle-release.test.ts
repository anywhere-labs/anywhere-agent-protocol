import { test } from "node:test";
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { AapError } from "@anywhere-labs/aap";
import { CodexAdapter, DEFAULT_THREAD_IDLE_MS } from "../src/adapter.js";
import { DesktopRouter } from "../src/desktop.js";
import { CodexRpcError } from "../src/rpc.js";
import { FakeRpc } from "./fake-rpc.js";

const ctx = {};

function bootFake(): FakeRpc {
  const fake = new FakeRpc();
  fake.willRespond("initialize", {});
  fake.willRespond("model/list", { data: [{ id: "gpt-5.4" }] });
  fake.willRespond("permissionProfile/list", { data: [] });
  return fake;
}

async function waitFor(predicate: () => boolean, timeoutMs = 1500, stepMs = 10): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) {
      throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
    }
    await delay(stepMs);
  }
}

async function createAndRunOneTurn(
  adapter: CodexAdapter,
  fake: FakeRpc,
  threadId: string,
  turnId: string,
  text = "hello",
  complete = true,
): Promise<void> {
  fake.willRespond("thread/start", { thread: { id: threadId } });
  const created = await adapter.createSession({}, ctx);
  assert.equal(created.session.id, threadId);
  fake.willRespond("turn/start", { turn: { id: turnId } });
  await adapter.send(
    { session_id: threadId, client_msg_id: `msg_${turnId}`, parts: [{ type: "text", text }] },
    ctx,
  );
  if (complete) {
    fake.push("item/completed", {
      threadId,
      turnId,
      item: { id: `agent_${turnId}`, type: "agentMessage", text: `reply to ${text}` },
    });
    fake.push("turn/completed", { threadId, turn: { id: turnId, status: "completed" } });
  }
}

test("DEFAULT_THREAD_IDLE_MS defaults to 15_000, invalid values clamp to default, and threadIdleMs: 0 disables auto-release", async (t) => {
  assert.equal(DEFAULT_THREAD_IDLE_MS, 15_000);
  const fake = bootFake();
  const adapter = await CodexAdapter.connect({ rpc: fake, threadIdleMs: 0 });
  t.after(() => adapter.close());

  await createAndRunOneTurn(adapter, fake, "t-disabled", "turn-1");
  await delay(60);
  assert.equal(fake.calls.filter((c) => c.method === "thread/unsubscribe").length, 0);
  const snap = await adapter.getSnapshot({ session_id: "t-disabled" }, ctx);
  assert.ok(snap.session.actions.some((a) => a.id === "release"));

  // Negative or non-finite values clamp to DEFAULT_THREAD_IDLE_MS (do not fire immediately).
  for (const invalid of [-5, Number.NaN, Number.POSITIVE_INFINITY]) {
    const f = bootFake();
    const a = await CodexAdapter.connect({ rpc: f, threadIdleMs: invalid });
    t.after(() => a.close());
    await createAndRunOneTurn(a, f, "t-clamp", "turn-1");
    await delay(40);
    assert.equal(f.calls.filter((c) => c.method === "thread/unsubscribe").length, 0);
  }
});

test("1. standalone idle auto-unsubscribe releases lock after threadIdleMs, preserves history, and next send re-resumes", async (t) => {
  const fake = bootFake();
  const adapter = await CodexAdapter.connect({ rpc: fake, threadIdleMs: 30 });
  t.after(() => adapter.close());

  fake.willRespond("thread/unsubscribe", { status: "unsubscribed" });
  await createAndRunOneTurn(adapter, fake, "t-idle", "turn-1", "first prompt");

  // Immediately after turn completion, release action is available.
  assert.ok(adapter.engine.getSession("t-idle").actions.some((a) => a.id === "release" && !a.disabled));

  await waitFor(() => fake.calls.some((c) => c.method === "thread/unsubscribe"));
  const unsubCall = fake.calls.find((c) => c.method === "thread/unsubscribe");
  assert.deepEqual(unsubCall?.params, { threadId: "t-idle" });

  // History is preserved and release action disappears once unloaded.
  const snap = await adapter.getSnapshot({ session_id: "t-idle" }, ctx);
  assert.equal(snap.turns.length, 1);
  assert.match(JSON.stringify(snap.turns[0]), /reply to first prompt/);
  assert.equal(snap.session.actions.some((a) => a.id === "release"), false);

  // Next send transparently re-resumes the thread before turn/start.
  fake.willRespond("thread/resume", { thread: { id: "t-idle" } });
  fake.willRespond("turn/start", { turn: { id: "turn-2" } });
  await adapter.send(
    { session_id: "t-idle", client_msg_id: "msg-2", parts: [{ type: "text", text: "second prompt" }] },
    ctx,
  );
  const methodsAfterSend = fake.calls.slice(fake.calls.findIndex((c) => c.method === "thread/unsubscribe") + 1).map((c) => c.method);
  const resumeIdx = methodsAfterSend.indexOf("thread/resume");
  const startIdx = methodsAfterSend.indexOf("turn/start");
  assert.ok(resumeIdx >= 0 && startIdx > resumeIdx, `expected thread/resume before turn/start, got ${methodsAfterSend.join(",")}`);
});

test("2a. busy guard: active turn defers release until turn completes", async (t) => {
  const fake = bootFake();
  const adapter = await CodexAdapter.connect({ rpc: fake, threadIdleMs: 30 });
  t.after(() => adapter.close());

  await createAndRunOneTurn(adapter, fake, "t-turn", "turn-1", "working", false);
  await delay(80);
  assert.equal(fake.calls.filter((c) => c.method === "thread/unsubscribe").length, 0);

  fake.willRespond("thread/unsubscribe", { status: "unsubscribed" });
  fake.push("turn/completed", { threadId: "t-turn", turn: { id: "turn-1", status: "completed" } });
  await waitFor(() => fake.calls.some((c) => c.method === "thread/unsubscribe"));
});

test("2b. busy guard: pending non-blocking interaction defers release until answered", async (t) => {
  const fake = bootFake();
  const adapter = await CodexAdapter.connect({ rpc: fake, threadIdleMs: 30 });
  t.after(() => adapter.close());

  await createAndRunOneTurn(adapter, fake, "t-pending", "turn-1", "ask", false);
  const reqPromise = fake.serverRequest("item/tool/requestUserInput", {
    threadId: "t-pending",
    turnId: "turn-1",
    isBlocking: false,
    questions: [{ id: "q1", question: "Proceed?" }],
  });
  fake.push("turn/completed", { threadId: "t-pending", turn: { id: "turn-1", status: "completed" } });

  await delay(80);
  assert.equal(fake.calls.filter((c) => c.method === "thread/unsubscribe").length, 0);
  const releaseAct = adapter.engine.getSession("t-pending").actions.find((a) => a.id === "release");
  assert.equal(releaseAct?.disabled, true);

  const interaction = adapter.engine.getInteractions("t-pending")[0]!;
  fake.willRespond("thread/unsubscribe", { status: "unsubscribed" });
  await adapter.interact(
    { session_id: "t-pending", interaction_id: interaction.id, action_id: "submit", input: { q1: "yes" } },
    ctx,
  );
  await reqPromise;
  await waitFor(() => fake.calls.some((c) => c.method === "thread/unsubscribe"));
});

test("2c. busy guard: active child thread defers parent release until child settles", async (t) => {
  const fake = bootFake();
  const adapter = await CodexAdapter.connect({ rpc: fake, threadIdleMs: 30 });
  t.after(() => adapter.close());

  await createAndRunOneTurn(adapter, fake, "t-parent", "turn-1", "spawn", false);
  fake.push("item/started", {
    threadId: "t-parent",
    turnId: "turn-1",
    item: { id: "spawn-1", type: "collabAgentToolCall", tool: "spawnAgent", senderThreadId: "t-parent", receiverThreadIds: ["t-child"] },
  });
  const activeChild = { thread: { id: "t-child", turns: [{ id: "ct-1", status: "inProgress", items: [] }] } };
  fake.willRespond("thread/read", activeChild);
  fake.willRespond("thread/resume", activeChild);
  await adapter.getSlot({ session_id: "t-parent", slot_id: "subagent:t-child" }, ctx);

  // Parent finishes while child is still running.
  fake.push("turn/completed", { threadId: "t-parent", turn: { id: "turn-1", status: "completed" } });
  await delay(80);
  assert.equal(fake.calls.filter((c) => c.method === "thread/unsubscribe").length, 0);

  // Child finishes -> parent now releases after idle delay.
  fake.willRespond("thread/unsubscribe", { status: "unsubscribed" });
  fake.push("turn/completed", { turn: { threadId: "t-child", id: "ct-1", status: "completed" } });
  await waitFor(() =>
    fake.calls.some((c) => c.method === "thread/unsubscribe" && (c.params as { threadId?: string }).threadId === "t-parent"),
  );
});

test("2d. busy guard: queued native message defers release until cleared", async (t) => {
  const fake = bootFake();
  const adapter = await CodexAdapter.connect({ rpc: fake, threadIdleMs: 30 });
  t.after(() => adapter.close());

  await createAndRunOneTurn(adapter, fake, "t-queue", "turn-1", "hi", true);
  // Queue a message via native queue while idle.
  fake.willRespond("thread/queue/list", { data: [] });
  fake.willRespond("thread/queue/add", {
    queuedSubmission: { id: "q1" },
  });
  fake.willRespond("thread/queue/list", {
    data: [{ id: "q1", input: [{ type: "text", text: "queued" }], clientUserMessageId: "q-msg" }],
  });
  await adapter.send(
    { session_id: "t-queue", client_msg_id: "q-msg", delivery: "queue", parts: [{ type: "text", text: "queued" }] },
    ctx,
  );
  await delay(80);
  assert.equal(fake.calls.filter((c) => c.method === "thread/unsubscribe").length, 0);

  // Cancel queued message -> thread now releases after idle delay.
  fake.willRespond("thread/queue/delete", { deleted: true });
  fake.willRespond("thread/unsubscribe", { status: "unsubscribed" });
  await adapter.cancelQueued({ session_id: "t-queue", queue_id: "q1" }, ctx);
  await waitFor(() => fake.calls.some((c) => c.method === "thread/unsubscribe"));
});

test("2e. busy guard: autoTitle sampling defers release until sampling finishes", async (t) => {
  const fake = bootFake();
  let resolveSample!: (val: { sourceTurnId: string; text: string }) => void;
  const samplePromise = new Promise<{ sourceTurnId: string; text: string }>((resolve) => {
    resolveSample = resolve;
  });
  const baseRequest = fake.request.bind(fake);
  fake.request = async <T>(method: string, params?: unknown, options?: any): Promise<T> => {
    if (method === "thread/sample") {
      fake.calls.push({ method, params });
      return (await samplePromise) as T;
    }
    return baseRequest<T>(method, params, options);
  };

  const adapter = await CodexAdapter.connect({
    rpc: fake,
    threadIdleMs: 30,
    shouldAutoTitle: () => true,
  });
  t.after(() => adapter.close());

  await createAndRunOneTurn(adapter, fake, "t-title", "turn-1", "refactor router", true);
  await waitFor(() => fake.calls.some((c) => c.method === "thread/sample"));
  await delay(80);
  assert.equal(fake.calls.filter((c) => c.method === "thread/unsubscribe").length, 0);

  fake.willRespond("thread/read", { thread: { id: "t-title", name: null } });
  fake.willRespond("thread/name/set", {});
  fake.willRespond("thread/unsubscribe", { status: "unsubscribed" });
  resolveSample({ sourceTurnId: "turn-1", text: "Refactor router" });

  await waitFor(() => fake.calls.some((c) => c.method === "thread/unsubscribe"));
  assert.equal(adapter.engine.getSession("t-title").title, "Refactor router");
});

test("2f. busy guard: unsaved empty thread (0 turns) is not auto-released and hides release action", async (t) => {
  const fake = bootFake();
  const adapter = await CodexAdapter.connect({ rpc: fake, threadIdleMs: 25 });
  t.after(() => adapter.close());

  fake.willRespond("thread/start", { thread: { id: "t-empty" } });
  const { session } = await adapter.createSession({}, ctx);
  assert.equal(session.actions.some((a) => a.id === "release"), false);

  await delay(80);
  assert.equal(fake.calls.filter((c) => c.method === "thread/unsubscribe").length, 0);
});

test("2g. busy guard: active background terminal defers release until terminated", async (t) => {
  const fake = bootFake();
  const adapter = await CodexAdapter.connect({ rpc: fake, threadIdleMs: 30 });
  t.after(() => adapter.close());

  await createAndRunOneTurn(adapter, fake, "t-term", "turn-1", "run dev server", true);
  // Load background terminal list showing 1 active process.
  fake.willRespond("thread/backgroundTerminals/list", {
    data: [{ processId: "proc-1", command: "npm run dev", cwd: process.cwd() }],
  });
  await adapter.runSessionAction({ session_id: "t-term", action_id: "terminals" }, ctx);

  await delay(80);
  assert.equal(fake.calls.filter((c) => c.method === "thread/unsubscribe").length, 0);

  // Stop the terminal -> empty list -> releases after idle delay.
  fake.willRespond("thread/backgroundTerminals/terminate", { terminated: true });
  fake.willRespond("thread/backgroundTerminals/list", { data: [] });
  fake.willRespond("thread/unsubscribe", { status: "unsubscribed" });
  await adapter.runSessionAction({ session_id: "t-term", action_id: "terminate:proc-1" }, ctx);
  await waitFor(() => fake.calls.some((c) => c.method === "thread/unsubscribe"));
});

test("2h. busy guard: active goal defers release until paused or cleared", async (t) => {
  const fake = bootFake();
  const adapter = await CodexAdapter.connect({ rpc: fake, threadIdleMs: 30 });
  t.after(() => adapter.close());

  await createAndRunOneTurn(adapter, fake, "t-goal", "turn-1", "work on goal", true);
  fake.push("thread/goal/updated", {
    threadId: "t-goal",
    goal: { objective: "Finish migration", status: "active" },
  });

  await delay(80);
  assert.equal(fake.calls.filter((c) => c.method === "thread/unsubscribe").length, 0);

  fake.willRespond("thread/unsubscribe", { status: "unsubscribed" });
  fake.push("thread/goal/updated", {
    threadId: "t-goal",
    goal: { objective: "Finish migration", status: "paused" },
  });
  await waitFor(() => fake.calls.some((c) => c.method === "thread/unsubscribe"));
});

test("3. multi-session independence: idle session A releases while session B is running", async (t) => {
  const fake = bootFake();
  const adapter = await CodexAdapter.connect({ rpc: fake, threadIdleMs: 30 });
  t.after(() => adapter.close());

  await createAndRunOneTurn(adapter, fake, "sess-a", "turn-a", "task A", false);
  await createAndRunOneTurn(adapter, fake, "sess-b", "turn-b", "task B", false);

  fake.willRespond("thread/unsubscribe", { status: "unsubscribed" });
  fake.push("turn/completed", { threadId: "sess-a", turn: { id: "turn-a", status: "completed" } });

  await waitFor(() =>
    fake.calls.some((c) => c.method === "thread/unsubscribe" && (c.params as { threadId?: string }).threadId === "sess-a"),
  );
  // Session B is still running and must NOT be unsubscribed.
  await delay(50);
  assert.equal(
    fake.calls.filter((c) => c.method === "thread/unsubscribe" && (c.params as { threadId?: string }).threadId === "sess-b").length,
    0,
  );
  assert.equal(adapter.engine.getSession("sess-b").status, "running");

  // Once session B finishes, B also releases independently.
  fake.willRespond("thread/unsubscribe", { status: "unsubscribed" });
  fake.push("turn/completed", { threadId: "sess-b", turn: { id: "turn-b", status: "completed" } });
  await waitFor(() =>
    fake.calls.some((c) => c.method === "thread/unsubscribe" && (c.params as { threadId?: string }).threadId === "sess-b"),
  );
});

test("4. race condition: send during in-flight thread/unsubscribe waits for unsubscribe then resumes cleanly", async (t) => {
  const fake = bootFake();
  let resolveUnsub!: (value: { status: string }) => void;
  const unsubGate = new Promise<{ status: string }>((resolve) => {
    resolveUnsub = resolve;
  });
  const baseRequest = fake.request.bind(fake);
  const trace: string[] = [];
  fake.request = async <T>(method: string, params?: unknown, options?: any): Promise<T> => {
    trace.push(method);
    if (method === "thread/unsubscribe") {
      fake.calls.push({ method, params });
      return (await unsubGate) as T;
    }
    return baseRequest<T>(method, params, options);
  };

  const adapter = await CodexAdapter.connect({ rpc: fake, threadIdleMs: 25 });
  t.after(() => adapter.close());

  await createAndRunOneTurn(adapter, fake, "t-race", "turn-1", "first", true);
  await waitFor(() => fake.calls.some((c) => c.method === "thread/unsubscribe"));

  // Start send while thread/unsubscribe is still in flight.
  fake.willRespond("thread/resume", { thread: { id: "t-race" } });
  fake.willRespond("turn/start", { turn: { id: "turn-2" } });
  const sendPromise = adapter.send(
    { session_id: "t-race", client_msg_id: "msg-race", parts: [{ type: "text", text: "second" }] },
    ctx,
  );

  await delay(30);
  // Neither thread/resume nor turn/start should have been dispatched while unsubscribe is pending.
  assert.equal(trace.includes("thread/resume"), false);
  assert.equal(trace.filter((m) => m === "turn/start").length, 1);

  resolveUnsub({ status: "unsubscribed" });
  const result = await sendPromise;
  assert.equal(result.outcome, "started");
  assert.equal(result.turn_id, "turn-2");

  const unsubIdx = trace.indexOf("thread/unsubscribe");
  const resumeIdx = trace.indexOf("thread/resume");
  const secondStartIdx = trace.lastIndexOf("turn/start");
  assert.ok(unsubIdx >= 0 && resumeIdx > unsubIdx && secondStartIdx > resumeIdx, `unexpected RPC order: ${trace.join(" -> ")}`);
});

test("5. DesktopRouter: desktop-owned skips auto-unsubscribe; managed-owned releases & clears owner; unowned short-circuits without spawning", async (t) => {
  // 5a. Unowned thread/unsubscribe does NOT open desktop or managed connections.
  let desktopOpens = 0;
  let managedOpens = 0;
  const coldRouter = new DesktopRouter(
    {
      desktop: () => {
        desktopOpens += 1;
        return undefined;
      },
      managed: () => {
        managedOpens += 1;
        return new FakeRpc();
      },
    },
    { busy: () => false, locked: () => false },
    0,
  );
  const coldRes = await coldRouter.request<{ status: string }>("thread/unsubscribe", { threadId: "never-owned" });
  assert.deepEqual(coldRes, { status: "notLoaded" });
  assert.equal(desktopOpens, 0);
  assert.equal(managedOpens, 0);
  coldRouter.close();

  // 5b. Desktop-owned thread is NOT auto-unsubscribed; managed-owned thread IS auto-unsubscribed & removed from owners.
  const desktop = new FakeRpc();
  const managed = new FakeRpc();
  desktop.willRespond("initialize", {});
  managed.willRespond("initialize", {});
  let online = false;
  let adapter!: CodexAdapter;
  const router = new DesktopRouter(
    {
      desktop: () => (online ? desktop : undefined),
      managed: () => managed,
    },
    { busy: (id) => adapter["threadBusy"](id), locked: () => false },
    0,
  );
  managed.willRespond("model/list", { data: [{ id: "gpt-5.4" }] });
  managed.willRespond("permissionProfile/list", { data: [] });
  adapter = await CodexAdapter.connect({ rpc: router, threadIdleMs: 30 });
  t.after(() => adapter.close());

  // Start a thread on managed while desktop is offline.
  managed.willRespond("thread/start", { thread: { id: "t-managed" } });
  await adapter.createSession({}, ctx);
  assert.equal(router.ownerSource("t-managed"), "managed");
  managed.willRespond("turn/start", { turn: { id: "tm-1" } });
  await adapter.send({ session_id: "t-managed", client_msg_id: "m1", parts: [{ type: "text", text: "hi" }] }, ctx);
  managed.willRespond("thread/unsubscribe", { status: "unsubscribed" });
  managed.push("turn/completed", { threadId: "t-managed", turn: { id: "tm-1", status: "completed" } });

  await waitFor(() => managed.calls.some((c) => c.method === "thread/unsubscribe"));
  assert.equal(router.isOwned("t-managed"), false);
  assert.equal(router.ownerSource("t-managed"), undefined);
  assert.equal(managed.isClosed, false);

  // Now bring desktop online and start a desktop-owned thread.
  online = true;
  desktop.willRespond("thread/start", { thread: { id: "t-desktop" } });
  await adapter.createSession({}, ctx);
  assert.equal(router.ownerSource("t-desktop"), "desktop");
  desktop.willRespond("turn/start", { turn: { id: "td-1" } });
  await adapter.send({ session_id: "t-desktop", client_msg_id: "d1", parts: [{ type: "text", text: "hi desk" }] }, ctx);
  desktop.push("turn/completed", { threadId: "t-desktop", turn: { id: "td-1", status: "completed" } });

  // Desktop-owned thread must NOT expose release action and must NOT auto-unsubscribe.
  assert.equal(adapter.engine.getSession("t-desktop").actions.some((a) => a.id === "release"), false);
  await delay(80);
  assert.equal(desktop.calls.filter((c) => c.method === "thread/unsubscribe").length, 0);
  assert.equal(router.ownerSource("t-desktop"), "desktop");

  // Direct manual release on a desktop-owned thread is a no-op and does not call thread/unsubscribe.
  const desktopRelease = await adapter.runSessionAction({ session_id: "t-desktop", action_id: "release" }, ctx);
  assert.equal(desktopRelease.notice, "Conversation already released");
  assert.equal(desktop.calls.filter((c) => c.method === "thread/unsubscribe").length, 0);

  // 5c. DesktopRouter deletes owner when thread/unsubscribe throws a thread-unloaded error.
  online = false;
  desktop.close();
  managed.willRespond("thread/resume", { thread: { id: "t-unloaded-err" } });
  await router.request("thread/resume", { threadId: "t-unloaded-err" });
  assert.equal(router.ownerSource("t-unloaded-err"), "managed");
  managed.willReject("thread/unsubscribe", "thread not loaded");
  await assert.rejects(router.request("thread/unsubscribe", { threadId: "t-unloaded-err" }), /thread not loaded/);
  assert.equal(router.isOwned("t-unloaded-err"), false);
});

test("6a. old server method_not_found in idle mode silently disables auto-release and hides release action", async (t) => {
  const fake = bootFake();
  const adapter = await CodexAdapter.connect({ rpc: fake, threadIdleMs: 25 });
  t.after(() => adapter.close());

  fake.willReject("thread/unsubscribe", new CodexRpcError({ code: -32601, message: "Method not found" }));
  await createAndRunOneTurn(adapter, fake, "t-old-idle", "turn-1", "hello", true);

  await waitFor(() => fake.calls.some((c) => c.method === "thread/unsubscribe"));
  await waitFor(() => !adapter.engine.getSession("t-old-idle").actions.some((a) => a.id === "release"));

  // Subsequent turn completes without retrying thread/unsubscribe.
  fake.willRespond("turn/start", { turn: { id: "turn-2" } });
  await adapter.send({ session_id: "t-old-idle", client_msg_id: "m2", parts: [{ type: "text", text: "again" }] }, ctx);
  fake.push("turn/completed", { threadId: "t-old-idle", turn: { id: "turn-2", status: "completed" } });
  await delay(70);
  assert.equal(fake.calls.filter((c) => c.method === "thread/unsubscribe").length, 1);
});

test("6b. old server method_not_found on manual release throws unsupported_capability and hides action", async (t) => {
  const fake = bootFake();
  const adapter = await CodexAdapter.connect({ rpc: fake, threadIdleMs: 0 });
  t.after(() => adapter.close());

  await createAndRunOneTurn(adapter, fake, "t-old-manual", "turn-1", "hello", true);
  assert.ok(adapter.engine.getSession("t-old-manual").actions.some((a) => a.id === "release"));

  fake.willReject("thread/unsubscribe", new CodexRpcError({ code: -32601, message: "Method not found" }));
  await assert.rejects(
    adapter.runSessionAction({ session_id: "t-old-manual", action_id: "release" }, ctx),
    (err: unknown) => err instanceof AapError && err.code === "unsupported_capability",
  );
  assert.equal(adapter.engine.getSession("t-old-manual").actions.some((a) => a.id === "release"), false);

  // Calling manual release again fails with unsupported_capability without sending another RPC.
  await assert.rejects(
    adapter.runSessionAction({ session_id: "t-old-manual", action_id: "release" }, ctx),
    (err: unknown) => err instanceof AapError && err.code === "unsupported_capability",
  );
  assert.equal(fake.calls.filter((c) => c.method === "thread/unsubscribe").length, 1);
});

test("7. manual release action: disabled/rejected when busy, releases when idle, hides action, idempotent when already released", async (t) => {
  const fake = bootFake();
  const adapter = await CodexAdapter.connect({ rpc: fake, threadIdleMs: 0 });
  t.after(() => adapter.close());

  await createAndRunOneTurn(adapter, fake, "t-manual", "turn-1", "busy work", false);
  const busyRelease = adapter.engine.getSession("t-manual").actions.find((a) => a.id === "release");
  assert.ok(busyRelease);
  assert.equal(busyRelease.disabled, true);
  assert.equal(busyRelease.disabled_reason, "turn_running");

  await assert.rejects(
    adapter.runSessionAction({ session_id: "t-manual", action_id: "release" }, ctx),
    (err: unknown) => err instanceof AapError && err.code === "busy",
  );

  // Complete turn -> release becomes enabled.
  fake.push("turn/completed", { threadId: "t-manual", turn: { id: "turn-1", status: "completed" } });
  const idleRelease = adapter.engine.getSession("t-manual").actions.find((a) => a.id === "release");
  assert.ok(idleRelease);
  assert.equal(idleRelease.disabled, undefined);

  // Manual release succeeds immediately and hides action.
  fake.willRespond("thread/unsubscribe", { status: "unsubscribed" });
  const res1 = await adapter.runSessionAction({ session_id: "t-manual", action_id: "release" }, ctx);
  assert.equal(res1.notice, "Conversation released");
  assert.equal(res1.session?.actions.some((a) => a.id === "release"), false);
  assert.equal(fake.calls.filter((c) => c.method === "thread/unsubscribe").length, 1);

  // Idempotent when already released.
  const res2 = await adapter.runSessionAction({ session_id: "t-manual", action_id: "release" }, ctx);
  assert.equal(res2.notice, "Conversation already released");
  assert.equal(fake.calls.filter((c) => c.method === "thread/unsubscribe").length, 1);

  // Next send re-resumes and restores the release action.
  fake.willRespond("thread/resume", { thread: { id: "t-manual" } });
  fake.willRespond("turn/start", { turn: { id: "turn-2" } });
  await adapter.send({ session_id: "t-manual", client_msg_id: "m-after", parts: [{ type: "text", text: "back" }] }, ctx);
  fake.push("turn/completed", { threadId: "t-manual", turn: { id: "turn-2", status: "completed" } });
  assert.ok(adapter.engine.getSession("t-manual").actions.some((a) => a.id === "release" && !a.disabled));
});

test("8. codex-cli 0.180.0 behavior: thread/unsubscribe leaving thread in thread/loaded/list recycles managed RPC (auto + manual) and respawns on next send", async (t) => {
  const spawned: FakeRpc[] = [];
  const waitCalls: number[] = [];
  let adapter!: CodexAdapter;

  const makeManaged = () => {
    const rpc = new FakeRpc();
    rpc.willRespond("initialize", {});
    rpc.waitForExit = async (timeoutMs?: number) => {
      waitCalls.push(timeoutMs ?? -1);
      await delay(5);
    };
    spawned.push(rpc);
    return rpc;
  };

  const factory = () => {
    const rpc = makeManaged();
    if (spawned.length === 1) {
      rpc.willRespond("model/list", { data: [{ id: "gpt-5.4" }] });
      rpc.willRespond("permissionProfile/list", { data: [] });
    } else if (spawned.length === 2) {
      rpc.willRespond("thread/resume", { thread: { id: "t-sticky" } });
      rpc.willRespond("turn/start", { turn: { id: "turn-2" } });
    }
    return rpc;
  };
  const router = new DesktopRouter(
    { managed: factory },
    { busy: (id) => adapter["threadBusy"](id), locked: () => false },
    0,
  );
  assert.equal(router.hasDesktop, false);

  adapter = await CodexAdapter.connect({ rpc: router, threadIdleMs: 30 });
  t.after(() => adapter.close());

  assert.equal(spawned.length, 1);
  const first = spawned[0]!;

  // 8a. Automatic idle release when thread/unsubscribe leaves thread in thread/loaded/list.
  first.willRespond("thread/start", { thread: { id: "t-sticky" } });
  await adapter.createSession({}, ctx);
  first.willRespond("turn/start", { turn: { id: "turn-1" } });
  await adapter.send({ session_id: "t-sticky", client_msg_id: "m1", parts: [{ type: "text", text: "first" }] }, ctx);
  first.willRespond("thread/unsubscribe", { status: "unsubscribed" });
  first.willRespond("thread/loaded/list", { data: ["t-sticky"] });
  first.push("item/completed", {
    threadId: "t-sticky",
    turnId: "turn-1",
    item: { id: "a1", type: "agentMessage", text: "answer 1" },
  });
  first.push("turn/completed", { threadId: "t-sticky", turn: { id: "turn-1", status: "completed" } });

  await waitFor(() => first.isClosed);
  await waitFor(() => !adapter.engine.getSession("t-sticky").actions.some((a) => a.id === "release"));
  assert.equal(waitCalls.length, 1);
  assert.equal(router.isOwned("t-sticky"), false);
  // History is preserved after recycle.
  assert.equal((await adapter.getSnapshot({ session_id: "t-sticky" }, ctx)).turns.length, 1);

  // Next send lazily spawns a second managed CodexRpc and re-resumes cleanly.
  const res = await adapter.send({ session_id: "t-sticky", client_msg_id: "m2", parts: [{ type: "text", text: "second" }] }, ctx);
  assert.equal(spawned.length, 2);
  const second = spawned[1]!;
  assert.equal(res.outcome, "started");
  assert.equal(res.turn_id, "turn-2");

  // 8b. Manual release also recycles the second managed RPC and waits for exit.
  second.push("turn/completed", { threadId: "t-sticky", turn: { id: "turn-2", status: "completed" } });
  assert.ok(adapter.engine.getSession("t-sticky").actions.some((a) => a.id === "release" && !a.disabled));
  second.willRespond("thread/unsubscribe", { status: "unsubscribed" });
  second.willRespond("thread/loaded/list", { data: ["t-sticky"] });
  const manualRes = await adapter.runSessionAction({ session_id: "t-sticky", action_id: "release" }, ctx);
  assert.equal(manualRes.notice, "Conversation released");
  assert.equal(second.isClosed, true);
  assert.equal(waitCalls.length, 2);
  assert.equal(manualRes.session?.actions.some((a) => a.id === "release"), false);
});

test("9. sticky thread/unsubscribe while another managed thread is busy throws busy on manual release and recycles once other thread finishes", async (t) => {
  const managed = new FakeRpc();
  managed.willRespond("initialize", {});
  managed.willRespond("model/list", { data: [{ id: "gpt-5.4" }] });
  managed.willRespond("permissionProfile/list", { data: [] });
  let exited = false;
  managed.waitForExit = async () => {
    exited = true;
  };

  let adapter!: CodexAdapter;
  const router = new DesktopRouter(
    { managed: () => managed },
    { busy: (id) => adapter["threadBusy"](id), locked: () => false },
    0,
  );
  adapter = await CodexAdapter.connect({ rpc: router, threadIdleMs: 0 });
  t.after(() => adapter.close());

  // Session A completes its turn; Session B is still running.
  await createAndRunOneTurn(adapter, managed, "sess-a", "turn-a", "work A", true);
  await createAndRunOneTurn(adapter, managed, "sess-b", "turn-b", "work B", false);

  // Manual release on A: server keeps A loaded, B is still busy -> must reject with busy and NOT close managed.
  managed.willRespond("thread/unsubscribe", { status: "unsubscribed" });
  managed.willRespond("thread/loaded/list", { data: ["sess-a", "sess-b"] });
  await assert.rejects(
    adapter.runSessionAction({ session_id: "sess-a", action_id: "release" }, ctx),
    (err: unknown) => err instanceof AapError && err.code === "busy",
  );
  assert.equal(managed.isClosed, false);
  // Release action stays visible on A (honest: lock is still held).
  assert.ok(adapter.engine.getSession("sess-a").actions.some((a) => a.id === "release"));

  // Once session B finishes, pending recycle automatically closes managed and clears both A & B.
  managed.push("turn/completed", { threadId: "sess-b", turn: { id: "turn-b", status: "completed" } });
  await waitFor(() => managed.isClosed && exited);
  await waitFor(() => !adapter.engine.getSession("sess-a").actions.some((a) => a.id === "release"));
  assert.equal(adapter.engine.getSession("sess-b").actions.some((a) => a.id === "release"), false);
  assert.equal(router.isOwned("sess-a"), false);
  assert.equal(router.isOwned("sess-b"), false);
});

test("10. true unloading thread/unsubscribe (absent from thread/loaded/list) does NOT recycle managed while another thread runs", async (t) => {
  const managed = new FakeRpc();
  managed.willRespond("initialize", {});
  managed.willRespond("model/list", { data: [{ id: "gpt-5.4" }] });
  managed.willRespond("permissionProfile/list", { data: [] });

  let adapter!: CodexAdapter;
  const router = new DesktopRouter(
    { managed: () => managed },
    { busy: (id) => adapter["threadBusy"](id), locked: () => false },
    0,
  );
  adapter = await CodexAdapter.connect({ rpc: router, threadIdleMs: 30 });
  t.after(() => adapter.close());

  await createAndRunOneTurn(adapter, managed, "sess-a", "turn-a", "work A", false);
  await createAndRunOneTurn(adapter, managed, "sess-b", "turn-b", "work B", false);

  // Finish A while B is running; server truly unloads A (not in thread/loaded/list).
  managed.willRespond("thread/unsubscribe", { status: "unsubscribed" });
  managed.willRespond("thread/loaded/list", { data: ["sess-b"] });
  managed.push("turn/completed", { threadId: "sess-a", turn: { id: "turn-a", status: "completed" } });

  await waitFor(() => !adapter.engine.getSession("sess-a").actions.some((a) => a.id === "release"));
  assert.equal(router.isOwned("sess-a"), false);
  assert.equal(router.isOwned("sess-b"), true);
  assert.equal(managed.isClosed, false);
  assert.equal(adapter.engine.getSession("sess-b").status, "running");
});

test("11. pure read-only browsing with 0 owned threads never closes or recycles managed", async (t) => {
  const managed = new FakeRpc();
  managed.willRespond("initialize", {});
  managed.willRespond("model/list", { data: [{ id: "gpt-5.4" }] });
  managed.willRespond("permissionProfile/list", { data: [] });

  let adapter!: CodexAdapter;
  const router = new DesktopRouter(
    { managed: () => managed },
    { busy: (id) => adapter["threadBusy"](id), locked: () => false },
    25,
  );
  adapter = await CodexAdapter.connect({ rpc: router, threadIdleMs: 25 });
  t.after(() => adapter.close());

  const rec = { id: "disk-only", cwd: process.cwd(), turns: [{ id: "t1", status: "completed", items: [] }] };
  managed.willRespond("thread/list", { data: [rec], nextCursor: null });
  managed.willRespond("thread/read", { thread: rec });
  const list = await adapter.getSessions({ cwd: process.cwd() }, ctx);
  assert.equal(list.sessions.length, 1);
  const snap = await adapter.getSnapshot({ session_id: "disk-only" }, ctx);
  assert.equal(snap.turns.length, 1);

  await delay(80);
  assert.equal(managed.isClosed, false);
  assert.equal(managed.calls.filter((c) => c.method === "thread/unsubscribe").length, 0);
});
