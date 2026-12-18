import { writeFile } from "node:fs/promises";
import { installedVersion } from "../src/native/version.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { pathToFileURL } from "node:url";

import { AgyAgentAdapter } from "../src/adapter.js";
import { decode, frame, type Backend, type Method, type Payload } from "../src/native/connect.js";
import { Handoff } from "../src/native/handoff.js";
import { canonicalFolder } from "../src/native/trajectory.js";

const done = "CORTEX_STEP_STATUS_DONE";
const prompt = { type: "CORTEX_STEP_TYPE_USER_INPUT", status: done, userInput: { items: [{ text: "hello" }] } };
const response = { type: "CORTEX_STEP_TYPE_PLANNER_RESPONSE", status: done, plannerResponse: { response: "world" } };

class FakeBackend implements Backend {
  constructor(public kind: Backend["kind"], public id = String(kind)) {}
  calls: Method[] = [];
  closed = false;
  idle = true;
  track = "trajectory";
  project = "project";
  steps: Payload[] = [];
  workspace = process.cwd();
  mode: "normal" | "approval" | "unknown" = "normal";
  async close() { this.closed = true; }
  async *stream(): AsyncIterable<Payload> { yield {}; throw new Error("dropped feed"); }
  async call(method: Method, body: Payload = {}) {
    assert.ok(!this.closed, "a retired process cannot be used");
    this.calls.push(method);
    switch (method) {
      case "GetCascadeModelConfigData":
        return { clientModelConfigs: [{ modelOrAlias: { model: "MODEL_A" }, label: "Model A" }] };
      case "ListProjects": return { projectIds: [this.project] };
      case "ReadProjects": return { projects: [
        { id: this.project, projectResources: { resources: [{ folderUri: pathToFileURL(this.workspace).href }] } },
      ] };
      case "StartCascade":
        assert.equal(body.projectEnvConfig.projectId, this.project);
        return { cascadeId: "first" };
      case "GetConversationMetadata": return { metadata: { projectId: this.project }, trajectoryId: this.track };
      case "GetCascadeTrajectory": return {
        trajectory: { trajectoryId: this.track, steps: structuredClone(this.steps) },
        status: this.idle ? "CASCADE_RUN_STATUS_IDLE" : "CASCADE_RUN_STATUS_RUNNING",
      };
      case "SendUserCascadeMessage":
        assert.equal(body.cascadeConfig.plannerConfig.planModel, "MODEL_A");
        this.steps.push(prompt);
        if (this.mode === "unknown") throw new Error("connection lost after delivery");
        if (this.mode === "normal") this.steps.push(response);
        else {
          this.idle = false;
          this.steps.push({ type: "CORTEX_STEP_TYPE_GENERIC", status: "CORTEX_STEP_STATUS_WAITING",
            requestedInteraction: { permission: { title: "Read the test file?" } } });
        }
        return {};
      case "WaitForConversationFullyIdle": return { timedOut: !this.idle };
      case "HandleCascadeUserInteraction":
        assert.equal(body.interaction.permission.allow, false);
        assert.equal(body.interaction.trajectoryId, this.track);
        assert.equal(body.interaction.stepIndex, this.steps.length - 1);
        this.steps.at(-1)!.status = "CORTEX_STEP_STATUS_ERROR";
        this.steps.push(response);
        this.idle = true;
        return {};
      case "CancelCascadeInvocation":
        this.steps.at(-1)!.status = "CORTEX_STEP_STATUS_CANCELED";
        this.idle = true;
        return {};
      default: return {};
    }
  }
}

async function exercise(run: (state: {
  adapter: AgyAgentAdapter; first: FakeBackend; desktop: FakeBackend; show(): void;
}) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), "aap-native-"));
  const first = new FakeBackend("managed");
  const desktop = new FakeBackend("desktop");
  let visible = false;
  const adapter = await AgyAgentAdapter.connect({
    geminiDir: dir, agyCommand: "nonexistent-no-acp", native: {
      managed: async () => first, desktopRunning: async () => visible,
      desktop: async () => visible ? desktop : undefined, idleMs: 0,
    },
  });
  try {
    assert.equal(first.calls.length, 0);
    assert.equal(adapter.createAppDataDir, "antigravity");
    await adapter.createSession({ cwd: process.cwd(), title: "test" }, {});
    await run({ adapter, first, desktop, show: () => { visible = true; } });
  } finally {
    await adapter.close();
    await rm(dir, { recursive: true, force: true });
  }
}

const request = { session_id: "first", client_msg_id: "a", parts: [{ type: "text" as const, text: "hello" }] };
async function until(adapter: AgyAgentAdapter, state: "approval" | "idle") {
  for (let i = 0; i < 200; ++i) {
    const snap = await adapter.getSnapshot({ session_id: "first" }, {});
    if (state === "approval" ? snap.interactions.length > 0 : snap.session.status === "idle") return snap;
    await wait(10);
  }
  throw new Error("Timeout waiting for " + state);
}

test("native AAP uses the real project, deduplicates, and follows the same trajectory on desktop", async () => {
  await exercise(async ({ adapter, first, desktop, show }) => {
    assert.ok(first.calls.includes("UpdateConversationAnnotations"));
    const results = await Promise.all([adapter.send(request, {}), adapter.send(request, {})]);
    assert.deepEqual(results[0], results[1]);
    const snap = await until(adapter, "idle");
    assert.deepEqual(snap.turns[0]?.items.map(item => item.type), ["user", "message"]);
    assert.equal(first.calls.filter(x => x === "SendUserCascadeMessage").length, 1);
    desktop.steps = [...first.steps];
    show();
    await adapter.send({ ...request, client_msg_id: "b" }, {});
    assert.ok(first.closed);
    assert.equal((await until(adapter, "idle")).turns.length, 2);
    assert.equal(desktop.calls.filter(x => x === "SendUserCascadeMessage").length, 1);
  });
});

test("a dropped stream and desktop startup do not move an approval or resend the prompt", async () => {
  await exercise(async ({ adapter, first, desktop, show }) => {
    first.mode = "approval";
    await adapter.send(request, {});
    const snap = await until(adapter, "approval");
    show();
    const interaction = snap.interactions[0]!;
    await adapter.interact({ session_id: "first", interaction_id: interaction.id, action_id: "deny" }, {});
    await until(adapter, "idle");
    assert.equal(first.calls.filter(c => c === "HandleCascadeUserInteraction").length, 1);
    assert.equal(first.calls.filter(c => c === "SendUserCascadeMessage").length, 1);
    assert.equal(desktop.calls.length, 0);
  });
});

test("cancellation uses the original backend and closes its pending permission", async () => {
  await exercise(async ({ adapter, first, desktop, show }) => {
    first.mode = "approval";
    await adapter.send(request, {});
    await until(adapter, "approval");
    show();
    await adapter.interrupt({ session_id: "first" }, {});
    const snap = await until(adapter, "idle");
    assert.equal(snap.turns[0]?.status, "interrupted");
    assert.equal(snap.interactions.length, 0);
    assert.ok(first.calls.includes("CancelCascadeInvocation"));
    assert.equal(desktop.calls.length, 0);
  });
});

test("changed tool result blocks handoff even when both snapshots are idle", async () => {
  await exercise(async ({ adapter, first, desktop, show }) => {
    await adapter.send(request, {});
    await until(adapter, "idle");
    desktop.steps = [prompt, { ...response, status: "CORTEX_STEP_STATUS_CANCELED" }];
    show();
    await assert.rejects(adapter.send({ ...request, client_msg_id: "b" }, {}), /histories disagree/);
    assert.ok(!desktop.calls.includes("SendUserCascadeMessage"));
  });
});

test("desktop disappearance requires confirmed exit and matching project and trajectory", async () => {
  const desk = new FakeBackend("desktop");
  const other = new FakeBackend("managed");
  desk.steps = [prompt, response];
  other.steps = [...desk.steps, { type: "CORTEX_STEP_TYPE_SYSTEM_MESSAGE", status: done,
    systemMessage: { message: "All your background tasks have been stopped due to server restart." } }];
  let visible = true, running = true;
  const router = new Handoff({ managed: async () => other, desktop: async () => visible ? desk : undefined,
    running: async () => running, idleMs: 0 });
  const lease = await router.acquire("first");
  lease.release(lease.view);
  visible = false;
  await assert.rejects(router.acquire("first"), /Reconnect/);
  assert.equal(other.calls.length, 0);
  running = false;
  other.project = "different";
  await assert.rejects(router.acquire("first"), /histories disagree/);
  other.project = desk.project;
  const target = await router.acquire("first");
  assert.equal(target.backend, other);
  target.release(target.view);
  await router.close();
  assert.ok(!desk.closed);
});

test("another active conversation delays retirement, while new conversations prefer desktop", async () => {
  const desk = new FakeBackend("desktop");
  const old = new FakeBackend("managed");
  old.steps = [prompt, response];
  let visible = false;
  const router = new Handoff({ managed: async () => old, desktop: async () => visible ? desk : undefined,
    running: async () => visible, idleMs: 0 });
  const a = await router.acquire("a");
  const b = await router.acquire("b");
  a.release(a.view);
  visible = true;
  await router.create(async target => { assert.equal(target, desk); return "c"; });
  const next = await router.acquire("a");
  assert.equal(next.backend, old);
  assert.ok(!old.closed);
  b.release(b.view);
  next.release(next.view);
  await router.close();
});

test("Connect framing handles split UTF-8, coalesced frames and malformed trailers", async () => {
  const item = frame({ text: "你好" });
  const end = frame({});
  end[0] = 2;
  const frames = async function* () { yield item.subarray(0, 16); yield Buffer.concat([item.subarray(16), item, end]); };
  const results = [];
  for await (const value of decode(frames())) results.push(value);
  assert.deepEqual(results, [{ text: "你好" }, { text: "你好" }]);
  await assert.rejects(decode((async function* () { yield Buffer.from([0, 255, 255, 255, 255]); })()).next(), /Invalid/);
  assert.equal(canonicalFolder("C:\\Test\\Project", true), canonicalFolder("c:\\test\\project", true));
});

test("standalone startup reads the installed IDE version and rejects invalid ASAR lengths", async () => {
  const root = await mkdtemp(join(tmpdir(), "aap-version-"));
  try {
    const manifest = Buffer.from(JSON.stringify({ version: "2.40.0" }));
    const index = Buffer.from(JSON.stringify({ files: { "package.json": { offset: "0", size: manifest.length } } }));
    const header = Buffer.alloc(16);
    header.writeUInt32LE(index.length + 8, 4);
    header.writeUInt32LE(index.length, 12);
    const path = join(root, "app.asar");
    const bin = join(root, "bin", "language_server");
    await writeFile(path, Buffer.concat([header, index, manifest]));
    assert.equal(await installedVersion(bin), "2.40.0");
    header.writeUInt32LE(0xffffffff, 12);
    await writeFile(path, header);
    assert.equal(await installedVersion(bin), undefined);
  } finally { await rm(root, { recursive: true, force: true }); }
});
