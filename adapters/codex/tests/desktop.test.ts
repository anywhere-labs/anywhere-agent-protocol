import { test } from "node:test";
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { DesktopRouter } from "../src/desktop.js";
import { CodexAdapter } from "../src/adapter.js";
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
        thread: { ...record, turns: [{ id: "t", status: "inProgress", items: [] }] },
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
