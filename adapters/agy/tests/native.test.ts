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
  commands: Payload[] = [];
  auth = false;
  forkIndex?: number;
  reverted?: Payload;
  appended?: Payload[];
  edits = false;
  previewIndexes: number[] = [];
  emptyPreview?: number;
  child?: FakeBackend;
  sent?: Payload;
  closed = false;
  get exited() { return this.closed; }
  idle = true;
  track = "trajectory";
  project = "project";
  steps: Payload[] = [];
  workspace = process.cwd();
  mode: "normal" | "approval" | "unknown" = "normal";
  async close() { this.closed = true; }
  async *stream(): AsyncIterable<Payload> { yield {}; throw new Error("dropped feed"); }
  async call(method: Method, body: Payload = {}): Promise<Payload> {
    assert.ok(!this.closed, "a retired process cannot be used");
    this.calls.push(method);
    if ((body.cascadeId ?? body.conversationId) === "child" && this.child) return this.child.call(method, body);
    switch (method) {
      case "GetAuthStatus": return { authResult: this.auth ? { hasValidAuth: true } : {} };
      case "GetUserStatus": return { userStatus: { email: "user@example.org" } };
      case "ForkConversation":
        this.forkIndex = body.forkAtStepIndex;
        return { newCascadeId: "branch" };
      case "GetTurnDiff": return { fileDiffs: { "file:///tmp/file": { originalContents: "old", modifiedContents: "new" } } };
      case "GetRevertPreview":
        this.previewIndexes.push(body.stepIndex);
        return { codeEditPreviews: this.edits && this.emptyPreview !== body.stepIndex ? [{}] : [] };
      case "RevertToCascadeStep":
        this.reverted = body;
        this.steps.splice(body.stepIndex + 1);
        return {};
      case "GetSlashCommands":
        if (body.cascadeConfig.plannerConfig.planModel === "MODEL_B") return { commands: [] };
        assert.equal(body.cascadeConfig.plannerConfig.planModel, "MODEL_A");
        return { commands: this.commands };
      case "GetCascadeModelConfigData":
        return { clientModelConfigs: [{ modelOrAlias: { model: "MODEL_A" }, label: "Model A" }, { modelOrAlias: { model: "MODEL_B" }, label: "Model B" }] };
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
        this.sent = body;
        assert.equal(body.cascadeConfig.plannerConfig.planModel, "MODEL_A");
        this.steps.push(body.images?.length ? { ...prompt, userInput: { images: body.images } } : prompt);
        if (this.mode === "unknown") throw new Error("connection lost after delivery");
        if (this.mode === "normal") this.steps.push(...(this.appended ?? [response]));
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

test("managed turn, independent desktop turn, and AA follow-up share one history", async () => {
  await exercise(async ({ adapter, first, desktop, show }) => {
    await adapter.send(request, {});
    await until(adapter, "idle");
    await first.close();
    desktop.steps = [...first.steps, prompt, { ...response, plannerResponse: { response: "second reply" } }];
    show();
    assert.equal((await adapter.getSnapshot({ session_id: "first" }, {})).turns.length, 2);
    await adapter.send({ ...request, client_msg_id: "third" }, {});
    const snap = await until(adapter, "idle");
    assert.equal(first.closed, true);
    assert.equal(snap.turns.length, 3);
    assert.match(JSON.stringify(snap.turns[1]), /second reply/);
    assert.equal(desktop.calls.filter(m => m === "SendUserCascadeMessage").length, 1);
  });
});

test("a restarted Sidecar recovers observation but refuses a changed or truncated terminal prefix", async () => {
  const first = new FakeBackend("desktop", "old");
  const next = new FakeBackend("desktop", "new");
  const failed = { type: "CORTEX_STEP_TYPE_GENERIC", status: "CORTEX_STEP_STATUS_ERROR" };
  first.steps = [prompt, failed, { ...response, status: "CORTEX_STEP_STATUS_RUNNING" }];
  first.idle = false;
  let desktop = first;
  const router = new Handoff({ managed: async () => { throw Error("unexpected"); }, desktop: async () => desktop,
    running: async () => true });
  const lease = await router.acquire("id");
  lease.release();
  desktop = next;
  next.steps = [prompt];
  await assert.rejects(router.acquire("id"), /histories disagree/);
  next.steps = [prompt, { ...failed, status: "CORTEX_STEP_STATUS_CANCELED" }, response];
  await assert.rejects(router.acquire("id"), /histories disagree/);
  next.steps = [prompt, failed, response];
  const recovered = await router.acquire("id");
  assert.equal(recovered.backend, next);
  recovered.release(recovered.view);
  assert.ok(!next.calls.includes("SendUserCascadeMessage"));
  await router.close();
});

test("a confirmed idle blank draft can retire without a first message", async () => {
  const first = new FakeBackend("managed");
  const router = new Handoff({ managed: async () => first, desktop: async () => undefined, running: async () => false, idleMs: 10 });
  await router.create(async () => "draft");
  for (let i = 0; i < 50 && !first.closed; ++i) await wait(10);
  assert.equal(first.closed, true);
  assert.ok(first.calls.includes("WaitForConversationFullyIdle"));
  await router.close();
});

test("approval raced by the desktop does not abort a healthy turn", async () => {
  await exercise(async ({ adapter, first }) => {
    const call = first.call.bind(first);
    first.call = async (method, body) => {
      const result = await call(method, body);
      if (method === "HandleCascadeUserInteraction") throw Error("already handled");
      return result;
    };
    first.mode = "approval";
    await adapter.send(request, {});
    const it = (await until(adapter, "approval")).interactions[0]!;
    await adapter.interact({ session_id: "first", interaction_id: it.id, action_id: "deny" }, {});
    const final = await until(adapter, "idle");
    assert.equal(final.turns.at(-1)?.status, "completed");
    assert.equal(final.interactions.length, 0);
    assert.equal(first.calls.filter(m => m === "HandleCascadeUserInteraction").length, 1);
  });
});

test("same-length desktop completion, rewritten text and thinking settle the original items", async () => {
  await exercise(async ({ adapter, first }) => {
    first.steps = [prompt, { ...response, status: "CORTEX_STEP_STATUS_RUNNING", plannerResponse: { response: "Hel", thinking: "draft" } }];
    first.idle = false;
    const state = adapter["managedSessions"].get("first")!;
    state.hydrated = false;
    state.everHydratedOnce = false;
    const get = first.call.bind(first);
    first.call = async (method, body) => {
      const result = await get(method, body);
      if (method === "GetCascadeTrajectory") {
        first.steps = [prompt, { ...response, plannerResponse: { response: "Final text", thinking: "edited" } }];
        first.idle = true;
      }
      return result;
    };
    await adapter.getSnapshot({ session_id: "first" }, {});
    const snap = await until(adapter, "idle");
    const items = snap.turns.at(-1)?.items;
    assert.equal(snap.turns.at(-1)?.status, "completed");
    assert.match(JSON.stringify(items), /Final text/);
    assert.match(JSON.stringify(items), /edited/);
    assert.doesNotMatch(JSON.stringify(items), /Hel|draft/);
    assert.equal(items?.length, 3);
  });
});

test("unreachable Sidecar descriptors and malformed workspace URIs are ignored", async () => {
  const { findSidecar } = await import("../src/native/plugin.js");
  const { localFolder } = await import("../src/native/trajectory.js");
  const dir = await mkdtemp(join(tmpdir(), "aap-stale-"));
  try {
    await writeFile(join(dir, "desktop.json"), JSON.stringify({ pid: process.pid, id: "stale",
      key: "0".repeat(64), socketPath: join(dir, "missing") }), { mode: 0o600 });
    assert.equal(await findSidecar(dir), undefined);
    for (const uri of ["file:///bad%2Fpath", "file://remote/bad", "https://example.com", "file://%", null]) {
      assert.equal(localFolder(uri), undefined);
    }
    const adapter = await AgyAgentAdapter.connect({ geminiDir: dir, native: {
      desktop: async () => undefined, desktopRunning: async () => true, managed: async () => { throw Error("unexpected"); },
    } });
    try {
      assert.equal((await adapter.getAgents({}, {})).agents[0]?.capabilities.create_session.available, false);
      assert.equal((await adapter.inspectContext({ cwd: dir }, {})).capabilities.send.available, false);
    } finally { await adapter.close(); }
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("tool output updates while running and skipped tools settle", async () => {
  const { projectSteps } = await import("../src/native/trajectory.js");
  const state = { steps: [], approvals: new Map() };
  const changes: Payload[] = [];
  for (const [status, output] of [["RUNNING", "a"], ["RUNNING", "ab"], ["SKIPPED", "ab"]]) {
    projectSteps("first", { idle: false, project: "project", track: "track", steps: [
      { type: "CORTEX_STEP_TYPE_GENERIC", status: "CORTEX_STEP_STATUS_" + status, generic: { output } },
    ] }, state, new FakeBackend("desktop"), e => changes.push(e), async () => ({}));
  }
  assert.deepEqual(changes.map(e => e.rawOutput), ["a", "ab", "ab"]);
  assert.equal(changes.at(-1)?.status, "completed");
});

test("native multi-select questions and MCP forms return structured answers", async () => {
  const { respond } = await import("../src/native/interaction.js");
  const question = { question: "Choose", isMultiSelect: true, options: [{ id: "one", text: "One" }, { id: "two", text: "Two" }] };
  const ctrl = new AbortController();
  const tool = { toolCallId: "tool", title: "Ask" };
  const choice = await respond(async (method, params: any) => {
    assert.equal(method, "elicitation/create");
    assert.equal(params.requestedSchema.properties.q0.type, "array");
    return { action: "accept", content: { q0: ["two"] } };
  }, "first", tool, { askQuestion: { questions: [question] } }, ctrl.signal);
  assert.deepEqual(choice?.askQuestion.responses[0].selectedOptionIds, ["two"]);
  const form = await respond(async () => ({ action: "accept", content: { value: "ok" } }), "first", tool,
    { elicitation: { message: "Input", requestedSchemaJson: "{}" } }, ctrl.signal);
  assert.deepEqual(JSON.parse(form?.elicitation.contentJson), { value: "ok" });
});

test("desktop cancellation reaches both the external observer and AA steering the same task", async () => {
  const { NativeRuntime } = await import("../src/native/runtime.js");
  const desk = new FakeBackend("desktop");
  desk.idle = false;
  desk.steps = [prompt, { ...response, status: "CORTEX_STEP_STATUS_RUNNING" }];
  const call = desk.call.bind(desk);
  desk.call = async (method, body) => {
    if (method === "SendUserCascadeMessage") {
      desk.steps[1]!.status = "CORTEX_STEP_STATUS_CANCELED";
      desk.idle = true;
      return {};
    }
    return call(method, body);
  };
  const runtime = new NativeRuntime({ appDataDir: "antigravity", agyCommand: "unused",
    geminiDir: tmpdir(), defaultCwd: process.cwd(), native: { desktop: async () => desk } });
  let end: string | undefined;
  runtime.onNotification((method, p: any) => { if (method === "native/end") end = p.stopReason; });
  try {
    await runtime.request("session/load", { sessionId: "first" });
    for (let i = 0; i < 100 && desk.calls.filter(c => c === "GetCascadeTrajectory").length < 4; ++i) await wait(5);
    const result = await runtime.request<Payload>("session/prompt", { sessionId: "first", prompt: [{ type: "text", text: "next" }] });
    assert.equal(result.stopReason, "cancelled");
    assert.equal(end, "cancelled");
  } finally { await runtime.close(); }
});

test("commands are discovered per project, validated again, and sent as a native scope item", async () => {
  const server = new FakeBackend("managed");
  const dir = await mkdtemp(join(tmpdir(), "aap-slash-"));
  const info = { name: "plan", type: "SLASH_COMMAND_TYPE_SYSTEM", modelFacingText: "server-only prompt" };
  server.commands = [{ info }, { info: { ...info, name: "custom" }, arguments: [{ name: "required" }] }];
  const adapter = await AgyAgentAdapter.connect({ geminiDir: dir, native: {
    desktopRunning: async () => false, managed: async () => server, idleMs: 0,
  } });
  try {
    const { session } = await adapter.createSession({ cwd: process.cwd() }, {});
    const sid = { session_id: session.id };
    const { commands } = await adapter.getCommands(sid, {});
    assert.equal(session.capabilities.run_command.available, true);
    assert.deepEqual(commands.map(c => [c.name, c.source]), [["plan", "builtin"]]);
    assert.ok(!JSON.stringify(commands).includes(info.modelFacingText));
    await adapter.runCommand({ ...sid, command_id: "plan", args: "only docs" }, {});
    await until(adapter, "idle");
    assert.deepEqual(server.sent?.items, [{ item: { slashCommand: { info } } }, { text: "only docs" }]);
    server.commands = [];
    await assert.rejects(adapter.runCommand({ ...sid, command_id: "plan" }, {}), /unavailable/);
    assert.equal(server.calls.filter(m => m === "SendUserCascadeMessage").length, 1);
    await adapter.send(request, {});
    await until(adapter, "idle");
  } finally {
    await adapter.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("native auth, changing the model and a disappearing command invalidate the old catalog", async () => {
  await exercise(async ({ first, adapter }) => {
    const sid = { session_id: "first" };
    const auth = async () => (await adapter.getAgents({}, {})).agents[0]!.auth;
    assert.equal((await auth()).status, "unauthenticated");
    first.auth = true;
    assert.equal((await auth()).status, "unauthenticated");
    assert.equal(first.calls.filter(m => m === "GetAuthStatus").length, 1);
    assert.equal((await adapter.authenticate({ method_id: "terminal-login" }, {})).status, "authenticated");
    assert.equal((await auth()).account_label, "user@example.org");
    first.commands = [{ info: { name: "compact", type: "SLASH_COMMAND_TYPE_SYSTEM" } }];
    await adapter.setSelections({ ...sid, values: { model: "MODEL_B" } }, {});
    await adapter.setSelections({ ...sid, values: { model: "MODEL_A" } }, {});
    assert.equal((await adapter.getCommands(sid, {})).commands[0]?.id, "compact");
    await adapter.setSelections({ ...sid, values: { model: "MODEL_B" } }, {});
    assert.deepEqual((await adapter.getCommands(sid, {})).commands, []);
    assert.equal((await adapter.getSnapshot(sid, {})).session.capabilities.run_command.available, false);
  });
});

test("a native checkpoint enriches the manual notice exactly once, including on replay", async () => {
  await exercise(async ({ first, adapter }) => {
    const sid = { session_id: "first" };
    first.commands = [{ info: { name: "compact", type: "SLASH_COMMAND_TYPE_SYSTEM" } }];
    await adapter.setSelections({ ...sid, values: { model: "MODEL_B" } }, {});
    await adapter.setSelections({ ...sid, values: { model: "MODEL_A" } }, {});
    first.appended = [{ ...response, metadata: { modelUsage: { inputTokens: "101", outputTokens: 5, cacheReadTokens: 50 } } }];
    await adapter.send(request, {});
    await until(adapter, "idle");
    first.appended = [{ type: "CORTEX_STEP_TYPE_CHECKPOINT", status: done, checkpoint: { sessionSummary: "summary" },
      metadata: { modelUsage: { inputTokens: 10, outputTokens: 4 } } }];
    await adapter.runCommand({ ...sid, command_id: "compact" }, {});
    const snap = await until(adapter, "idle");
    assert.equal(snap.session.usage?.input_tokens, 161);
    assert.equal(snap.session.usage?.output_tokens, 9);
    for (let i = 0; i < 2; i++) {
      if (i) await adapter.runSessionAction({ ...sid, action_id: "reload" }, {});
      const items = (await until(adapter, "idle")).turns.at(-1)!.items;
      assert.deepEqual(items.map(i => i.type), ["user", "notice"]);
      assert.match(JSON.stringify(items[1]), /summary/);
      assert.equal(items[1]?.ext?.["aap/tokens_before"], 156);
      assert.equal(items[1]?.ext?.["aap/tokens_after"], 14);
    }
  });
});

test("inclusive native fork and rewind, file preview, live and replayed plan and edit", async () => {
  await exercise(async ({ first, adapter }) => {
    await adapter.send(request, {});
    const original = await until(adapter, "idle");
    const sid = { session_id: "first" };
    const target = original.turns[0]!.id;
    first.edits = true;
    first.appended = [
      { ...response, plannerResponse: { toolCalls: [{ name: "update_steps", id: "todo",
        argumentsJson: JSON.stringify({ steps: [{ title: "Write", status: "completed" }] }) }] } },
      { type: "CORTEX_STEP_TYPE_CODE_ACTION", status: done, codeAction: {} }, response,
    ];
    await adapter.send({ ...request, client_msg_id: "next" }, {});
    for (let i = 0; i < 2; i++) {
      if (i) await adapter.runSessionAction({ ...sid, action_id: "reload" }, {});
      const snap = await until(adapter, "idle");
      assert.equal(snap.turns.length, 2);
      assert.equal(snap.turns[0]?.checkpoint?.files_restorable, true);
      assert.ok(snap.slots.some(slot => slot.kind === "checklist"));
      const edit = snap.turns[1]?.items.find(item => item.type === "tool" && item.kind === "edit");
      assert.ok(edit?.type === "tool" && edit.diffs?.length && edit.locations?.length);
    }
    await adapter.forkSession({ ...sid, upto_turn_id: target }, {});
    assert.equal(first.forkIndex, 1);
    await assert.rejects(adapter.rewindSession({ ...sid, after_turn_id: null }, {}), /retained turn/);
    await assert.rejects(adapter.rewindSession({ ...sid, after_turn_id: target, mode: "files" }, {}), /only files/);
    first.steps.push(prompt, response);
    await assert.rejects(adapter.rewindSession({ ...sid, after_turn_id: target }, {}), /history has changed/);
    first.steps.splice(-2);
    await adapter.rewindSession({ ...sid, after_turn_id: target, mode: "both" }, {});
    assert.deepEqual(first.reverted, { cascadeId: "first", stepIndex: 1, conversationOnly: false });
    const after = await until(adapter, "idle");
    assert.equal(after.turns.length, 1);
    assert.equal(after.slots.length, 0);
    assert.notEqual(after.epoch, original.epoch);
  });
});

test("native child prompts target only the linked child and approvals bubble to its parent", async () => {
  await exercise(async ({ first, adapter }) => {
    first.child = new FakeBackend("managed");
    first.child.steps = [response];
    first.appended = [{ type: "CORTEX_STEP_TYPE_INVOKE_SUBAGENT", status: done,
      invokeSubagent: { results: [{ conversationId: "child" }] } }, response];
    await adapter.send(request, {});
    const snap = await until(adapter, "idle");
    assert.ok(snap.turns[0]?.items.some(i => i.type === "slot_ref"));
    const q = { session_id: "first", slot_id: "subagent:child" };
    first.child.mode = "approval";
    const result = await adapter.send({ ...request, ...q, client_msg_id: "child-message" }, {});
    assert.equal(result.outcome, "started");
    assert.equal((await until(adapter, "approval")).interactions[0]?.slot_id, q.slot_id);
    await adapter.interrupt(q, {});
    await wait(500);
    const end = await adapter.getSlot(q, {});
    assert.equal(end.slot.status, "cancelled");
    assert.ok(end.kind === "timeline" && end.turns.at(-1)?.status === "interrupted");
    assert.equal(first.calls.filter(method => method === "SendUserCascadeMessage").length, 2);
    assert.equal((await until(adapter, "idle")).turns.length, 1);
  });
});

test("native interaction variants use once-only decisions and decline invalid or missing targets", async () => {
  const { respond } = await import("../src/native/interaction.js");
  const answer = (req: Payload, reply: Payload = {}) => respond(async () => reply, "first",
    { toolCallId: "id", title: "tool" }, req, new AbortController().signal);
  const deny = { outcome: { outcome: "selected", optionId: "deny" } };
  for (const kind of ["runCommand", "openBrowserUrl", "runExtensionCode", "executeBrowserJavascript",
    "captureBrowserScreenshot", "clickBrowserPixel", "browserAction", "openBrowserSetup", "confirmBrowserSetup",
    "sendCommandInput", "readUrlContent", "mcp", "approvalInteraction"]) {
    assert.deepEqual(await answer({ [kind]: {} }, deny), { [kind]: { confirm: false } });
  }
  assert.deepEqual(await answer({ filePermission: { absolutePathUri: "file:///tmp/test" } }, deny),
    { filePermission: { absolutePathUri: "file:///tmp/test", allow: false, scope: "PERMISSION_SCOPE_ONCE" } });
  const deployTarget = { domain: "example.org" };
  assert.deepEqual(await answer({ deploy: { deployTargetOptions: [deployTarget] } },
    { action: "accept", content: { target: "0", subdomain: "test" } }), { deploy: { deployTarget, subdomain: "test" } });
  assert.deepEqual(await answer({ deploy: {} }), { deploy: { cancel: true } });
  for (const elicitation of [{ requestedSchemaJson: "{" }, { mode: "url", url: "javascript:void(0)" }, { mode: "url", url: "%" }]) {
    assert.deepEqual(await answer({ elicitation }), { elicitation: { action: "decline" } });
  }
  const askQuestion = { questions: [{ question: "Choose", options: [{ id: "a", text: "A" }] }] };
  for (const content of [{ q0: "custom" }, { q0: "a", q0_other: "custom" }]) {
    const result = await answer({ askQuestion }, { action: "accept", content });
    assert.equal(result?.askQuestion.responses[0].writeInResponse, "custom");
  }
});

test("Sidecar health is cached only for the same reachable descriptor", async () => {
  const { findSidecar } = await import("../src/native/plugin.js");
  const { createServer } = await import("node:http");
  const dir = await mkdtemp(join(tmpdir(), "aap-"));
  const socketPath = process.platform === "win32" ? "\\\\.\\pipe\\aap-" + crypto.randomUUID() : join(dir, "s");
  let probes = 0;
  const server = createServer((req, res) => {
    req.resume();
    if (req.url?.endsWith("ListProjects")) probes++;
    else res.statusCode = 502;
    res.end("{}");
  });
  try {
    await new Promise<void>(resolve => server.listen(socketPath, resolve));
    const publish = (id: string) => writeFile(join(dir, "desktop.json"),
      JSON.stringify({ id, pid: process.pid, socketPath, key: "1".repeat(64) }), { mode: 0o600 });
    await publish("one");
    const first = await findSidecar(dir);
    assert.ok(first);
    assert.equal(await findSidecar(dir), first);
    assert.equal(probes, 1);
    await assert.rejects(first.call("GetUserStatus"));
    assert.ok(await findSidecar(dir));
    assert.equal(probes, 2);
    await publish("two");
    assert.equal((await findSidecar(dir))?.id, "two");
    assert.equal(probes, 3);
  } finally {
    server.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("passive agent snapshots never cold-start a managed backend and share live auth probes", async () => {
  const dir = await mkdtemp(join(tmpdir(), "aap-discovery-"));
  const first = new FakeBackend("managed");
  const desktop = new FakeBackend("desktop");
  let launches = 0, visible = false;
  const adapter = await AgyAgentAdapter.connect({ geminiDir: dir, native: {
    managed: async () => { launches++; return first; },
    desktop: async () => visible ? desktop : undefined, desktopRunning: async () => visible,
  } });
  const watch = async () => {
    const it = adapter.watchAgents({}, {})[Symbol.asyncIterator]();
    try { assert.equal((await it.next()).value.type, "agents_snapshot"); }
    finally { await it.return?.(); }
  };
  try {
    await adapter.getAgents({}, {});
    await watch();
    assert.equal(launches, 0);
    assert.equal(first.calls.length, 0);
    visible = true;
    desktop.auth = true;
    const [result] = await Promise.all([adapter.getAgents({}, {}), watch()]);
    assert.equal(result.agents[0]?.auth.account_label, "user@example.org");
    assert.equal(desktop.calls.filter(method => method === "GetAuthStatus").length, 1);
    assert.equal(launches, 0);
    visible = false;
    assert.equal((await adapter.authenticate({ method_id: "terminal-login" }, {})).status, "pending_external");
    assert.equal(launches, 1);
    assert.equal((await adapter.getAgents({}, {})).agents[0]?.auth.status, "unauthenticated");
    assert.equal(first.calls.filter(method => method === "GetAuthStatus").length, 1);
  } finally {
    await adapter.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("all recoverable boundaries survive hydration, including before an empty preview", async () => {
  await exercise(async ({ adapter, first }) => {
    const sid = { session_id: "first" };
    const edit = { type: "CORTEX_STEP_TYPE_CODE_ACTION", status: done, codeAction: {} };
    first.edits = true;
    first.steps = [prompt, response, prompt, edit, response, prompt, edit, response, prompt, edit];
    const reload = async () => {
      await adapter.runSessionAction({ ...sid, action_id: "reload" }, {});
      return (await until(adapter, "idle")).turns.map(t => t.checkpoint?.files_restorable ?? false);
    };
    assert.deepEqual(await reload(), [true, true, true, false]);
    assert.deepEqual(first.previewIndexes, [1, 4, 7]);
    first.previewIndexes.length = 0;
    first.emptyPreview = 7;
    assert.deepEqual(await reload(), [true, true, false, false]);
    assert.deepEqual(first.previewIndexes, [1, 4, 7]);
    await adapter.send(request, {});
    await until(adapter, "idle");
    assert.deepEqual(first.previewIndexes, [1, 4, 7], "a text turn has no new file changes to preview");
  });
});

test("image-only prompts keep live attachments, replay one stable user item and permit fork and rewind", async () => {
  const dir = await mkdtemp(join(tmpdir(), "aap-image-"));
  try {
    const path = join(dir, "sample.png");
    await writeFile(path, Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aY3cAAAAASUVORK5CYII=", "base64"));
    await exercise(async ({ adapter, first }) => {
      const sid = { session_id: "first" };
      await adapter.send({ ...request, parts: [{ type: "attachment", path, media_type: "image/png" }] }, {});
      const live = await until(adapter, "idle");
      const user = live.turns[0]?.items[0];
      assert.equal(first.sent?.images.length, 1);
      assert.ok(user?.type === "user" && user.parts[0]?.type === "attachment");
      assert.equal(user.stable_id, "trajectory:0");
      await adapter.send({ ...request, client_msg_id: "next" }, {});
      await until(adapter, "idle");
      await adapter.forkSession({ ...sid, upto_turn_id: live.turns[0]!.id }, {});
      assert.equal(first.forkIndex, 1);
      await adapter.runSessionAction({ ...sid, action_id: "reload" }, {});
      const replay = await until(adapter, "idle");
      const users = replay.turns.flatMap(t => t.items.filter(item => item.type === "user"));
      assert.deepEqual(users.map(item => item.stable_id), ["trajectory:0", "trajectory:2"]);
      assert.deepEqual(users[0]?.parts, [{ type: "text", text: "[Image]" }]);
      await adapter.rewindSession({ ...sid, after_turn_id: replay.turns[0]!.id }, {});
      assert.equal(first.reverted?.stepIndex, 1);
    });
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("a child acquires its own lease before the idle parent returns to the pool", async () => {
  const { ChildTimelines } = await import("../src/native/children.js");
  const server = new FakeBackend("managed");
  server.steps = [{ type: "CORTEX_STEP_TYPE_INVOKE_SUBAGENT", status: done,
    invokeSubagent: { results: [{ conversationId: "child" }] } }];
  server.child = new FakeBackend("managed");
  server.child.idle = false;
  const handoff = new Handoff({ managed: async () => server, running: async () => false,
    desktop: async () => undefined, idleMs: 15 });
  const stop = new AbortController();
  const children = new ChildTimelines(handoff, stop.signal, () => {}, async () => ({}));
  const lease = await handoff.acquire("first");
  const acquire = handoff.acquire.bind(handoff);
  let resume!: () => void;
  const gate = new Promise<void>(resolve => { resume = resolve; });
  handoff.acquire = async (...args) => { await gate; return acquire(...args); };
  let released = false;
  try {
    const updating = children.update("first", server, lease.view).then(() => {
      lease.release(lease.view);
      released = true;
    });
    await wait(55);
    assert.equal(released, false);
    assert.equal(server.closed, false);
    resume();
    await updating;
    await wait(55);
    assert.equal(server.closed, false);
    server.child.idle = true;
    server.child.steps = [response];
    for (let i = 0; i < 100 && !server.closed; i++) await wait(10);
    assert.equal(server.closed, true);
    assert.equal(children.busy("first"), false);
  } finally {
    resume();
    stop.abort();
    lease.release();
    await handoff.close();
  }
});

test("compaction uses the first model usage past intervening system and user steps", async () => {
  const { projectSteps } = await import("../src/native/trajectory.js");
  const updates: Payload[] = [];
  const steps = [
    { ...response, metadata: { modelUsage: { inputTokens: 700, outputTokens: 10 } } },
    { type: "CORTEX_STEP_TYPE_CHECKPOINT", status: done, checkpoint: { sessionSummary: "ok" } },
    { type: "CORTEX_STEP_TYPE_SYSTEM_MESSAGE", status: done, systemMessage: {} },
    prompt,
    { ...response, metadata: { modelUsage: { inputTokens: 50, cacheReadTokens: "20", outputTokens: 5 } } },
    { ...response, metadata: { modelUsage: { inputTokens: 80, outputTokens: 4 } } },
  ];
  projectSteps("first", { idle: true, project: "project", track: "track", steps },
    { steps: [], approvals: new Map() }, new FakeBackend("managed"), u => updates.push(u), async () => ({}));
  const notice = updates.find(u => u.sessionUpdate === "checkpoint");
  assert.equal(notice?.tokensBefore, 710);
  assert.equal(notice?.tokensAfter, 75);
});
