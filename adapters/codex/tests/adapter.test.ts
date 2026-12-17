import { test } from "node:test";
import assert from "node:assert/strict";
import type { CreateSessionRequest } from "@anywhere-labs/aap";
import { CodexAdapter } from "../src/adapter.js";
import { FakeRpc } from "./fake-rpc.js";

let seq = 0;
const cid = (): string => "m" + String(++seq);
const textOf = (parts: ReadonlyArray<any> | undefined): string => (parts ?? []).map((p) => (typeof p?.text === "string" ? p.text : "")).join("");

test("createSession starts a thread and returns the thread id as session id", async () => {
  const fake = new FakeRpc();
  fake.willRespond("initialize", {});
  fake.willRespond("model/list", { data: [{ id: "gpt-6.1-sol", name: "GPT-6.1 Solution" }] });
  fake.willRespond("permissionProfile/list", { data: [] });
  fake.willRespond("thread/start", { thread: { id: "t1" } });
  const adapter = await CodexAdapter.connect({ rpc: fake, defaultCwd: "/tmp/test" });
  try {
    const ctx = { signal: new AbortController().signal };
    const res = await adapter.createSession({ cwd: "/tmp/test" }, ctx);
    assert.equal(res.session.id, "t1");
    assert.equal(res.session.status, "idle");
  } finally {
    await adapter.close();
  }
});

test("Concurrent and sequential create retries reuse the thread and initial send", async () => {
  const fake = new FakeRpc();
  fake.willRespond("initialize", {});
  fake.willRespond("model/list", { data: [] });
  fake.willRespond("permissionProfile/list", { data: [] });
  fake.willRespond("thread/start", { thread: { id: "create-once" } });
  fake.willRespond("turn/start", { turn: { id: "initial-turn" } });
  const adapter = await CodexAdapter.connect({ rpc: fake, defaultCwd: "/tmp/test" });
  try {
    const request: CreateSessionRequest = {
      client_request_id: "new-session",
      initial_send: { client_msg_id: "initial", parts: [{ type: "text", text: "Hello" }] },
    };
    const [first, concurrent] = await Promise.all([
      adapter.createSession(request, {}),
      adapter.createSession(request, {}),
    ]);
    assert.equal(first.session.id, "create-once");
    assert.equal(first.send_result?.outcome, "started");
    assert.deepEqual(concurrent, first);
    assert.deepEqual(await adapter.createSession(request, {}), first);
    assert.equal(fake.calls.filter((call) => call.method === "thread/start").length, 1);
    assert.equal(fake.calls.filter((call) => call.method === "turn/start").length, 1);
  } finally {
    await adapter.close();
  }
});

test("A retry after initial send fails reuses the thread that was already created", async () => {
  const fake = new FakeRpc();
  fake.willRespond("initialize", {});
  fake.willRespond("model/list", { data: [] });
  fake.willRespond("permissionProfile/list", { data: [] });
  fake.willRespond("thread/start", { thread: { id: "retry-thread" } });
  fake.willReject("turn/start", "Agent busy");
  fake.willRespond("turn/start", { turn: { id: "retry-turn" } });
  const adapter = await CodexAdapter.connect({ rpc: fake, defaultCwd: "/tmp/test" });
  try {
    const request: CreateSessionRequest = {
      client_request_id: "new-session",
      initial_send: { client_msg_id: "initial", parts: [{ type: "text", text: "Hello" }] },
    };
    await assert.rejects(adapter.createSession(request, {}), /Agent busy/);
    const retried = await adapter.createSession(request, {});
    assert.equal(retried.session.id, "retry-thread");
    assert.equal(retried.send_result?.outcome, "started");
    assert.equal(fake.calls.filter((call) => call.method === "thread/start").length, 1);
  } finally {
    await adapter.close();
  }
});

test("send on new session calls thread/start then turn/start and records the user message", async () => {
  const fake = new FakeRpc();
  fake.willRespond("initialize", {});
  fake.willRespond("model/list", { data: [{ id: "gpt-6.1-sol" }] });
  fake.willRespond("permissionProfile/list", { data: [] });
  fake.willRespond("thread/start", { thread: { id: "t2" } });
  fake.willRespond("turn/start", { turn: { id: "turn1" } });
  const adapter = await CodexAdapter.connect({ rpc: fake, defaultCwd: "/tmp/t" });
  try {
    const ctx = { signal: new AbortController().signal };
    const created = await adapter.createSession({ cwd: "/tmp/t" }, ctx);
    const sent = await adapter.send({ session_id: created.session.id, client_msg_id: cid(), parts: [{ type: "text", text: "hi" }] }, ctx);
    assert.equal(sent.outcome, "started");
    assert.equal((sent as { turn_id: string }).turn_id, "turn1");
    const snap = await adapter.getSnapshot({ session_id: created.session.id }, ctx);
    assert.equal(snap.turns.length, 1);
    const user = snap.turns[0]?.items.find((i) => i.type === "user");
    assert.ok(user);
    assert.equal(textOf(user.parts), "hi");
  } finally {
    await adapter.close();
  }
});

test("agentMessage delta accumulates and flushes with 40ms timer", async (t) => {
  const fake = new FakeRpc();
  fake.willRespond("initialize", {});
  fake.willRespond("model/list", { data: [{ id: "m" }] });
  fake.willRespond("permissionProfile/list", { data: [] });
  fake.willRespond("thread/start", { thread: { id: "t3" } });
  fake.willRespond("turn/start", { turn: { id: "turn2" } });
  const adapter = await CodexAdapter.connect({ rpc: fake, defaultCwd: "/x" });
  try {
    const ctx = { signal: new AbortController().signal };
    const created = await adapter.createSession({ cwd: "/x" }, ctx);
    await adapter.send({ session_id: created.session.id, client_msg_id: cid(), parts: [{ type: "text", text: "say hello" }] }, ctx);
    fake.push("turn/started", { threadId: "t3", turn: { id: "turn2" } });
    fake.push("item/agentMessage/delta", { threadId: "t3", turnId: "turn2", itemId: "msg1", delta: "hel" });
    fake.push("item/agentMessage/delta", { threadId: "t3", turnId: "turn2", itemId: "msg1", delta: "lo" });
    await new Promise((r) => setTimeout(r, 60));
    const snap = await adapter.getSnapshot({ session_id: created.session.id }, ctx);
    const msg = snap.turns[0]?.items.find((i) => i.type === "message");
    assert.equal(textOf(msg?.parts), "hello");
  } finally {
    await adapter.close();
  }
});

test("turn/completed finishes the turn and runs the queued message", async () => {
  const fake = new FakeRpc();
  fake.willRespond("initialize", {});
  fake.willRespond("model/list", { data: [{ id: "m" }] });
  fake.willRespond("permissionProfile/list", { data: [] });
  fake.willRespond("thread/start", { thread: { id: "t4" } });
  fake.willRespond("turn/start", { turn: { id: "turn3" } });
  fake.willRespond("turn/start", { turn: { id: "turn4" } });
  const adapter = await CodexAdapter.connect({ rpc: fake, defaultCwd: "/q" });
  try {
    const ctx = { signal: new AbortController().signal };
    const created = await adapter.createSession({ cwd: "/q" }, ctx);
    await adapter.send({ session_id: created.session.id, client_msg_id: cid(), parts: [{ type: "text", text: "1" }] }, ctx);
    const q = await adapter.send({ session_id: created.session.id, client_msg_id: cid(), delivery: "queue", parts: [{ type: "text", text: "2" }] }, ctx);
    assert.equal(q.outcome, "queued");
    fake.push("turn/completed", { threadId: "t4", turn: { id: "turn3", status: "completed" } });
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(adapter.engine.getQueued(created.session.id).length, 0);
    const snap = await adapter.getSnapshot({ session_id: created.session.id }, ctx);
    assert.equal(snap.turns.length, 2);
    assert.equal(snap.turns[0]?.status, "completed");
  } finally {
    await adapter.close();
  }
});

test("interrupt sets interrupted flag and finishes turn when turn/completed arrives", async () => {
  const fake = new FakeRpc();
  fake.willRespond("initialize", {});
  fake.willRespond("model/list", { data: [{ id: "m" }] });
  fake.willRespond("permissionProfile/list", { data: [] });
  fake.willRespond("thread/start", { thread: { id: "t5" } });
  fake.willRespond("turn/start", { turn: { id: "turn5" } });
  fake.willRespond("turn/interrupt", {});
  const adapter = await CodexAdapter.connect({ rpc: fake, defaultCwd: "/i" });
  try {
    const ctx = { signal: new AbortController().signal };
    const created = await adapter.createSession({ cwd: "/i" }, ctx);
    const sent = await adapter.send({ session_id: created.session.id, client_msg_id: cid(), parts: [{ type: "text", text: "run" }] }, ctx);
    // interrupt() returns once the app-server reports the turn as ended.
    const interrupting = adapter.interrupt({ session_id: created.session.id }, ctx);
    await new Promise((r) => setTimeout(r, 10));
    fake.push("turn/completed", { threadId: "t5", turn: { id: (sent as { turn_id: string }).turn_id, status: "interrupted" } });
    await interrupting;
    assert.ok(fake.calls.some((c) => c.method === "turn/interrupt"));
    const snap = await adapter.getSnapshot({ session_id: created.session.id }, ctx);
    assert.equal(snap.turns[0]?.status, "interrupted");
  } finally {
    await adapter.close();
  }
});

test("item/commandExecution maps to tool item with execute kind", async () => {
  const fake = new FakeRpc();
  fake.willRespond("initialize", {});
  fake.willRespond("model/list", { data: [{ id: "m" }] });
  fake.willRespond("permissionProfile/list", { data: [] });
  fake.willRespond("thread/start", { thread: { id: "t6" } });
  fake.willRespond("turn/start", { turn: { id: "turn6" } });
  const adapter = await CodexAdapter.connect({ rpc: fake, defaultCwd: "/c" });
  try {
    const ctx = { signal: new AbortController().signal };
    const created = await adapter.createSession({ cwd: "/c" }, ctx);
    await adapter.send({ session_id: created.session.id, client_msg_id: cid(), parts: [{ type: "text", text: "ls" }] }, ctx);
    fake.push("item/completed", {
      threadId: "t6",
      turnId: "turn6",
      item: { id: "cmd1", type: "commandExecution", status: "completed", command: "ls -la", exitCode: 0, aggregatedOutput: "total 8\n" },
    });
    const snap = await adapter.getSnapshot({ session_id: created.session.id }, ctx);
    const tool = snap.turns[0]?.items.find((i) => i.type === "tool");
    assert.ok(tool);
    assert.equal(tool.kind, "execute");
    assert.equal(tool.status, "completed");
    assert.equal((tool.output as { exit_code?: number } | undefined)?.exit_code, 0);
  } finally {
    await adapter.close();
  }
});

test("item/fileChange maps to tool item with edit kind and diffs", async () => {
  const fake = new FakeRpc();
  fake.willRespond("initialize", {});
  fake.willRespond("model/list", { data: [{ id: "m" }] });
  fake.willRespond("permissionProfile/list", { data: [] });
  fake.willRespond("thread/start", { thread: { id: "t7" } });
  fake.willRespond("turn/start", { turn: { id: "turn7" } });
  const adapter = await CodexAdapter.connect({ rpc: fake, defaultCwd: "/f" });
  try {
    const ctx = { signal: new AbortController().signal };
    const created = await adapter.createSession({ cwd: "/f" }, ctx);
    await adapter.send({ session_id: created.session.id, client_msg_id: cid(), parts: [{ type: "text", text: "edit" }] }, ctx);
    fake.push("item/completed", {
      threadId: "t7",
      turnId: "turn7",
      item: { id: "fc1", type: "fileChange", status: "completed", changes: [{ path: "test.txt", diff: "+hello\n" }] },
    });
    const snap = await adapter.getSnapshot({ session_id: created.session.id }, ctx);
    const tool = snap.turns[0]?.items.find((i) => i.type === "tool");
    assert.ok(tool);
    assert.equal(tool.kind, "edit");
    assert.equal(tool.diffs?.length, 1);
    assert.equal(tool.diffs?.[0]?.path, "test.txt");
  } finally {
    await adapter.close();
  }
});

test("approval request becomes an interaction and answer resolves it", async () => {
  const fake = new FakeRpc();
  fake.willRespond("initialize", {});
  fake.willRespond("model/list", { data: [{ id: "m" }] });
  fake.willRespond("permissionProfile/list", { data: [] });
  fake.willRespond("thread/start", { thread: { id: "t8" } });
  fake.willRespond("turn/start", { turn: { id: "turn8" } });
  const adapter = await CodexAdapter.connect({ rpc: fake, defaultCwd: "/a" });
  try {
    const ctx = { signal: new AbortController().signal };
    const created = await adapter.createSession({ cwd: "/a" }, ctx);
    await adapter.send({ session_id: created.session.id, client_msg_id: cid(), parts: [{ type: "text", text: "run rm" }] }, ctx);
    const reqPromise = fake.serverRequest("item/commandExecution/requestApproval", { threadId: "t8", turnId: "turn8", itemId: "cmd9", command: "rm x", cwd: "/a" }) as Promise<{ decision: string }>;
    await new Promise((r) => setTimeout(r, 10));
    const interactions = adapter.engine.getSnapshot(created.session.id).interactions;
    assert.equal(interactions.length, 1);
    const intId = interactions[0]!.id;
    await adapter.interact({ session_id: created.session.id, interaction_id: intId, action_id: "allow" }, ctx);
    const result = await reqPromise;
    assert.equal(result.decision, "accept");
  } finally {
    await adapter.close();
  }
});

test("mcpServer/elicitation/request maps form schemas (with oneOf + _other) and closes URL elicitations on complete", async () => {
  const fake = new FakeRpc();
  fake.willRespond("initialize", {});
  fake.willRespond("model/list", { data: [{ id: "m" }] });
  fake.willRespond("permissionProfile/list", { data: [] });
  fake.willRespond("thread/start", { thread: { id: "t_elic" } });
  fake.willRespond("turn/start", { turn: { id: "turn_elic" } });
  const adapter = await CodexAdapter.connect({ rpc: fake, defaultCwd: "/a" });
  try {
    const ctx = { signal: new AbortController().signal };
    const created = await adapter.createSession({ cwd: "/a" }, ctx);
    await adapter.send({ session_id: created.session.id, client_msg_id: cid(), parts: [{ type: "text", text: "use mcp" }] }, ctx);

    // 1. Form mode elicitation with oneOf + _other
    const formPromise = fake.serverRequest("mcpServer/elicitation/request", {
      threadId: "t_elic",
      turnId: "turn_elic",
      serverName: "github",
      mode: "form",
      message: "Choose target repository",
      requestedSchema: {
        type: "object",
        properties: {
          repo: {
            type: "string",
            title: "Repository",
            oneOf: [
              { const: "a", title: "Alpha" },
              { const: "b", title: "Beta" },
            ],
          },
          repo_other: { type: "string", title: "Other" },
        },
      },
    }) as Promise<{ action: string; content: Record<string, unknown> | null }>;

    await new Promise((r) => setTimeout(r, 10));
    const interactions = adapter.engine.getSnapshot(created.session.id).interactions;
    assert.equal(interactions.length, 1);
    const inter = interactions[0]!;
    assert.equal(inter.role, "question");
    const formAct = inter.actions.find((a) => a.kind === "form");
    assert.ok(formAct && formAct.kind === "form");
    assert.deepEqual(formAct.fields.map((f) => f.id), ["repo"]);
    assert.equal(formAct.fields[0]?.input.type, "single_select");
    if (formAct.fields[0]?.input.type === "single_select") {
      assert.equal(formAct.fields[0].input.allow_custom, true);
    }

    await adapter.interact(
      { session_id: created.session.id, interaction_id: inter.id, action_id: "accept", input: { repo: "Gamma" } },
      ctx,
    );
    const formResult = await formPromise;
    assert.equal(formResult.action, "accept");
    assert.deepEqual(formResult.content, { repo_other: "Gamma" });

    // 2. URL mode elicitation auto-closed via mcpServer/elicitation/complete
    const urlPromise = fake.serverRequest("mcpServer/elicitation/request", {
      threadId: "t_elic",
      turnId: "turn_elic",
      serverName: "oauth",
      mode: "url",
      elicitationId: "elic_url_codex_1",
      url: "https://example.com/auth",
      message: "Sign in to MCP server",
    }) as Promise<{ action: string; content: unknown }>;

    await new Promise((r) => setTimeout(r, 10));
    const urlInteractions = adapter.engine.getSnapshot(created.session.id).interactions;
    assert.equal(urlInteractions.length, 1);
    assert.equal(urlInteractions[0]!.role, "external_action");
    assert.ok(urlInteractions[0]!.actions.some((a) => a.kind === "open_url"));

    fake.push("mcpServer/elicitation/complete", { elicitationId: "elic_url_codex_1" });
    const urlResult = await urlPromise;
    assert.equal(urlResult.action, "accept");
    assert.equal(adapter.engine.getSnapshot(created.session.id).interactions.length, 0);
  } finally {
    await adapter.close();
  }
});

test("getSessions lists threads from thread/list", async () => {
  const fake = new FakeRpc();
  fake.willRespond("initialize", {});
  fake.willRespond("model/list", { data: [{ id: "m" }] });
  fake.willRespond("permissionProfile/list", { data: [] });
  fake.willRespond("thread/list", { data: [{ id: "t9", name: "Session 1", created: "2026-01-01T00:00:00Z" }], hasMore: false });
  const adapter = await CodexAdapter.connect({ rpc: fake, defaultCwd: "/l" });
  try {
    const ctx = { signal: new AbortController().signal };
    const list = await adapter.getSessions({ cwd: "/l" }, ctx);
    assert.equal(list.sessions.length, 1);
    assert.equal(list.sessions[0]?.id, "t9");
    assert.equal(list.sessions[0]?.title, "Session 1");
  } finally {
    await adapter.close();
  }
});

test("archive runs thread/archive and drops the session", async () => {
  const fake = new FakeRpc();
  fake.willRespond("initialize", {});
  fake.willRespond("model/list", { data: [{ id: "m" }] });
  fake.willRespond("permissionProfile/list", { data: [] });
  fake.willRespond("thread/list", { data: [{ id: "t9", name: "Session 1", created: "2026-01-01T00:00:00Z" }], nextCursor: null });
  fake.willRespond("thread/archive", {});
  const adapter = await CodexAdapter.connect({ rpc: fake, defaultCwd: "/l" });
  try {
    const ctx = { signal: new AbortController().signal };
    const list = await adapter.getSessions({ cwd: "/l" }, ctx);
    assert.deepEqual(list.sessions[0]?.actions.map((a) => a.id), ["archive"]);
    const res = await adapter.runSessionAction({ session_id: "t9", action_id: "archive" }, ctx);
    assert.equal(res.deleted, true);
    assert.ok(fake.calls.some((c) => c.method === "thread/archive" && (c.params as { threadId?: string }).threadId === "t9"));
    assert.equal((await adapter.getSessions({ cwd: "/l" }, ctx)).sessions.length, 0);
  } finally {
    await adapter.close();
  }
});

test("hydrate replays stored turns from thread/read", async () => {
  const fake = new FakeRpc();
  fake.willRespond("initialize", {});
  fake.willRespond("model/list", { data: [{ id: "m" }] });
  fake.willRespond("permissionProfile/list", { data: [] });
  fake.willRespond("thread/list", { data: [{ id: "t10", name: "Old" }], hasMore: false });
  fake.willRespond("thread/read", {
    thread: {
      turns: [
        {
          id: "turn9",
          status: "completed",
          startedAt: "2026-01-01T10:00:00Z",
          completedAt: "2026-01-01T10:00:05Z",
          items: [
            { id: "u1", type: "userMessage", content: [{ type: "text", text: "hello" }] },
            { id: "m1", type: "agentMessage", text: "hi there" },
          ],
        },
      ],
    },
  });
  const adapter = await CodexAdapter.connect({ rpc: fake, defaultCwd: "/h" });
  try {
    const ctx = { signal: new AbortController().signal };
    const list = await adapter.getSessions({ cwd: "/h" }, ctx);
    const snap = await adapter.getSnapshot({ session_id: list.sessions[0]!.id }, ctx);
    assert.equal(snap.turns.length, 1);
    assert.equal(snap.turns[0]?.status, "completed");
    const user = snap.turns[0]?.items.find((i) => i.type === "user");
    const msg = snap.turns[0]?.items.find((i) => i.type === "message");
    assert.equal(textOf(user?.parts), "hello");
    assert.equal(textOf(msg?.parts), "hi there");
  } finally {
    await adapter.close();
  }
});

test("setSelections updates model, effort and mode and syncs header", async () => {
  const fake = new FakeRpc();
  fake.willRespond("initialize", {});
  fake.willRespond("model/list", { data: [{ id: "gpt-6.1-sol", effortLevels: ["low", "medium"] }, { id: "opus-5" }] });
  fake.willRespond("permissionProfile/list", { data: [] });
  fake.willRespond("thread/start", { thread: { id: "t11" } });
  const adapter = await CodexAdapter.connect({ rpc: fake, defaultCwd: "/s" });
  try {
    const ctx = { signal: new AbortController().signal };
    const created = await adapter.createSession({ cwd: "/s" }, ctx);
    await adapter.setSelections({ session_id: created.session.id, values: { model: "opus-5", mode: "auto" } }, ctx);
    const session = adapter.engine.getSession(created.session.id);
    const mode = session.selections.find((s) => s.id === "mode")?.value;
    const model = session.selections.find((s) => s.id === "model")?.value;
    assert.equal(mode, "auto");
    assert.equal(model, "opus-5");
  } finally {
    await adapter.close();
  }
});

test("forkSession calls thread/fork and returns a new session", async () => {
  const fake = new FakeRpc();
  fake.willRespond("initialize", {});
  fake.willRespond("model/list", { data: [{ id: "m" }] });
  fake.willRespond("permissionProfile/list", { data: [] });
  fake.willRespond("thread/start", { thread: { id: "t12" } });
  fake.willRespond("thread/fork", { thread: { id: "t13" } });
  fake.willRespond("thread/name/set", {});
  const adapter = await CodexAdapter.connect({ rpc: fake, defaultCwd: "/fk" });
  try {
    const ctx = { signal: new AbortController().signal };
    const created = await adapter.createSession({ cwd: "/fk" }, ctx);
    const forked = await adapter.forkSession({ session_id: created.session.id, title: "Fork" }, ctx);
    assert.equal(forked.session.id, "t13");
    assert.equal(forked.session.title, "Fork");
    assert.equal(forked.session.forked_from?.session_id, created.session.id);
  } finally {
    await adapter.close();
  }
});

test("onExit fires when the app-server dies on its own", async () => {
  const fake = new FakeRpc();
  fake.willRespond("initialize", {});
  fake.willRespond("model/list", { data: [{ id: "m" }] });
  fake.willRespond("permissionProfile/list", { data: [] });
  const reasons: string[] = [];
  const adapter = await CodexAdapter.connect({ rpc: fake, defaultCwd: "/e", onExit: (r) => reasons.push(r) });
  try {
    fake.crash("codex app-server exited (code 1)");
    assert.deepEqual(reasons, ["codex app-server exited (code 1)"]);
    const agents = await adapter.getAgents({}, { signal: new AbortController().signal });
    assert.equal(agents.agents[0]?.status, "error");
  } finally {
    await adapter.close();
  }
});

test("onExit stays silent when the adapter is closed on purpose", async () => {
  const fake = new FakeRpc();
  fake.willRespond("initialize", {});
  fake.willRespond("model/list", { data: [{ id: "m" }] });
  fake.willRespond("permissionProfile/list", { data: [] });
  const reasons: string[] = [];
  const adapter = await CodexAdapter.connect({ rpc: fake, defaultCwd: "/e", onExit: (r) => reasons.push(r) });
  await adapter.close();
  assert.deepEqual(reasons, []);
});

test("permission levels are the Codex app's three, starting where the user's config puts them", async () => {
  const fake = new FakeRpc();
  fake.willRespond("initialize", {});
  fake.willRespond("model/list", { data: [{ id: "gpt-6.1-sol" }] });
  fake.willRespond("permissionProfile/list", { data: [] });
  fake.willRespond("config/read", { config: { sandbox_mode: "danger-full-access" } });
  fake.willRespond("thread/start", { thread: { id: "t-perm" } });
  const adapter = await CodexAdapter.connect({ rpc: fake, defaultCwd: "/tmp/t" });
  try {
    const ctx = { signal: new AbortController().signal };
    const res = await adapter.createSession({ cwd: "/tmp/t" }, ctx);
    const mode = res.session.selections.find((s) => s.id === "mode");
    assert.deepEqual(mode?.options?.map((o) => o.label), ["Ask for approval", "Approve for me", "Full access"]);
    assert.equal(mode?.value, "bypass");
  } finally {
    await adapter.close();
  }
});

test("runSessionAction reload re-reads thread history when idle and rejects when busy", async () => {
  const fake = new FakeRpc();
  fake.willRespond("initialize", {});
  fake.willRespond("model/list", { data: [{ id: "m" }] });
  fake.willRespond("permissionProfile/list", { data: [] });
  fake.willRespond("thread/list", {
    data: [{ id: "t-reload", cwd: "/rl", name: "Reload Thread", createdAt: 1700000000, updatedAt: 1700000010 }],
    nextCursor: null,
  });
  fake.willRespond("thread/read", {
    thread: {
      id: "t-reload",
      turns: [{ id: "turn-1", status: "completed", startedAt: 1700000001, completedAt: 1700000002, items: [{ id: "u1", type: "userMessage", content: [{ type: "text", text: "hi" }] }] }],
    },
  });
  const adapter = await CodexAdapter.connect({ rpc: fake, defaultCwd: "/rl" });
  try {
    const ctx = { signal: new AbortController().signal };
    await adapter.getSessions({}, ctx);
    const before = await adapter.getSnapshot({ session_id: "t-reload" }, ctx);
    assert.equal(before.turns.length, 1);

    // Queue a fresh thread/read response with 2 turns for reload.
    fake.willRespond("thread/read", {
      thread: {
        id: "t-reload",
        turns: [
          { id: "turn-1", status: "completed", startedAt: 1700000001, completedAt: 1700000002, items: [{ id: "u1", type: "userMessage", content: [{ type: "text", text: "hi" }] }] },
          { id: "turn-2", status: "completed", startedAt: 1700000003, completedAt: 1700000004, items: [{ id: "u2", type: "userMessage", content: [{ type: "text", text: "again" }] }] },
        ],
      },
    });
    const reloaded = await adapter.runSessionAction({ session_id: "t-reload", action_id: "reload" }, ctx);
    assert.equal(reloaded.session?.id, "t-reload");
    const after = await adapter.getSnapshot({ session_id: "t-reload" }, ctx);
    assert.notEqual(after.epoch, before.epoch);
    assert.equal(after.turns.length, 2);

    // While a turn is running, reload must fail with busy.
    fake.willRespond("turn/start", { turn: { id: "turn-3" } });
    await adapter.send({ session_id: "t-reload", client_msg_id: "c-busy", parts: [{ type: "text", text: "go" }] }, ctx);
    await assert.rejects(
      () => adapter.runSessionAction({ session_id: "t-reload", action_id: "reload" }, ctx),
      (err: unknown) => (err as { code?: string })?.code === "busy",
    );
  } finally {
    await adapter.close();
  }
});

test("cold-open watchSession/getSnapshot resolves unknown thread read-only via thread/read without calling thread/resume", async () => {
  const fake = new FakeRpc();
  fake.willRespond("initialize", {});
  fake.willRespond("model/list", { data: [{ id: "gpt-6.1-sol", supportedReasoningEfforts: [{ reasoningEffort: "low" }, { reasoningEffort: "high" }], defaultReasoningEffort: "low" }] });
  fake.willRespond("permissionProfile/list", { data: [] });
  fake.willRespond("thread/list", { data: [], nextCursor: null });
  fake.willRespond("thread/read", {
    thread: {
      id: "t-cold",
      name: "Cold Thread",
      cwd: "/cold",
      model: "gpt-6.1-sol",
      reasoningEffort: "high",
      createdAt: 1700000000,
      recencyAt: 1700000005,
      updatedAt: 1797151849,
      turns: [
        {
          id: "turn-cold-1",
          status: "completed",
          startedAt: 1700000001,
          completedAt: 1700000002,
          items: [
            { id: "u-cold", type: "userMessage", content: [{ type: "text", text: "cold hi" }] },
            { id: "m-cold", type: "agentMessage", text: "cold reply" },
          ],
        },
      ],
    },
  });
  const adapter = await CodexAdapter.connect({ rpc: fake, defaultCwd: "/default" });
  try {
    const ctx = { signal: new AbortController().signal };
    const snap = await adapter.getSnapshot({ session_id: "t-cold" }, ctx);
    assert.equal(snap.session.id, "t-cold");
    assert.equal(snap.session.title, "Cold Thread");
    assert.equal(snap.session.updated_at, new Date(1700000005 * 1000).toISOString());
    assert.equal(snap.turns.length, 1);
    assert.equal(snap.session.selections.find((s) => s.id === "model")?.value, "gpt-6.1-sol");
    assert.equal(snap.session.selections.find((s) => s.id === "effort")?.value, "high");
    // Read-only cold-open uses thread/read and never triggers thread/resume.
    assert.equal(fake.calls.filter((c) => c.method === "thread/read").length, 1);
    assert.equal(fake.calls.filter((c) => c.method === "thread/resume").length, 0);
  } finally {
    await adapter.close();
  }
});

test("cold-open falls back to thread/resume when thread/read is unsupported, preserving recencyAt", async () => {
  const fake = new FakeRpc();
  fake.willRespond("initialize", {});
  fake.willRespond("model/list", { data: [{ id: "gpt-6.1-sol", supportedReasoningEfforts: [{ reasoningEffort: "low" }, { reasoningEffort: "high" }], defaultReasoningEffort: "low" }] });
  fake.willRespond("permissionProfile/list", { data: [] });
  fake.willRespond("thread/list", { data: [], nextCursor: null });
  fake.willRespond("thread/resume", {
    thread: {
      id: "t-cold-fallback",
      name: "Cold Fallback",
      cwd: "/cold",
      createdAt: 1700000000,
      recencyAt: 1700000010,
      updatedAt: 1797151849,
      turns: [
        {
          id: "turn-cold-1",
          status: "completed",
          startedAt: 1700000001,
          completedAt: 1700000002,
          items: [
            { id: "u-cold", type: "userMessage", content: [{ type: "text", text: "cold hi" }] },
            { id: "m-cold", type: "agentMessage", text: "cold reply" },
          ],
        },
      ],
    },
    model: "gpt-6.1-sol",
    reasoningEffort: "high",
    approvalPolicy: "never",
    sandbox: { type: "dangerFullAccess" },
    cwd: "/cold",
  });
  const adapter = await CodexAdapter.connect({ rpc: fake, defaultCwd: "/default" });
  try {
    const ctx = { signal: new AbortController().signal };
    const snap = await adapter.getSnapshot({ session_id: "t-cold-fallback" }, ctx);
    assert.equal(snap.session.id, "t-cold-fallback");
    assert.equal(snap.session.title, "Cold Fallback");
    assert.equal(snap.session.updated_at, new Date(1700000010 * 1000).toISOString());
    assert.equal(snap.turns.length, 1);
    assert.equal(snap.session.selections.find((s) => s.id === "model")?.value, "gpt-6.1-sol");
    assert.equal(snap.session.selections.find((s) => s.id === "effort")?.value, "high");
    assert.equal(snap.session.selections.find((s) => s.id === "mode")?.value, "bypass");
    assert.equal(fake.calls.filter((c) => c.method === "thread/resume").length, 1);
  } finally {
    await adapter.close();
  }
});

test("resumed thread that gets unloaded via thread/closed, notLoaded, or silent eviction re-resumes automatically", async () => {
  const fake = new FakeRpc();
  fake.willRespond("initialize", {});
  fake.willRespond("model/list", { data: [{ id: "gpt-6.1-sol" }] });
  fake.willRespond("permissionProfile/list", { data: [] });
  fake.willRespond("thread/list", { data: [{ id: "t-evict", cwd: "/ev", name: "Evictable" }], nextCursor: null });
  // 1. Initial hydrate resumes the thread
  fake.willRespond("thread/resume", { thread: { id: "t-evict", turns: [] } });
  const adapter = await CodexAdapter.connect({ rpc: fake, defaultCwd: "/ev" });
  try {
    const ctx = { signal: new AbortController().signal };
    await adapter.getSessions({}, ctx);
    await adapter.getSnapshot({ session_id: "t-evict" }, ctx);
    assert.equal(fake.calls.filter((c) => c.method === "thread/resume").length, 1);

    // 2. Server unloads via thread/closed -> next send must re-resume before turn/start
    fake.push("thread/closed", { threadId: "t-evict" });
    fake.willRespond("thread/resume", { thread: { id: "t-evict" } });
    fake.willRespond("turn/start", { turn: { id: "turn-e1" } });
    await adapter.send({ session_id: "t-evict", client_msg_id: cid(), parts: [{ type: "text", text: "after close" }] }, ctx);
    assert.equal(fake.calls.filter((c) => c.method === "thread/resume").length, 2);
    fake.push("turn/completed", { threadId: "t-evict", turn: { id: "turn-e1", status: "completed" } });

    // 3. Server unloads via thread/status/changed -> notLoaded -> next send re-resumes
    fake.push("thread/status/changed", { threadId: "t-evict", status: { type: "notLoaded" } });
    fake.willRespond("thread/resume", { thread: { id: "t-evict" } });
    fake.willRespond("turn/start", { turn: { id: "turn-e2" } });
    await adapter.send({ session_id: "t-evict", client_msg_id: cid(), parts: [{ type: "text", text: "after notLoaded" }] }, ctx);
    assert.equal(fake.calls.filter((c) => c.method === "thread/resume").length, 3);
    fake.push("turn/completed", { threadId: "t-evict", turn: { id: "turn-e2", status: "completed" } });

    // 4. Silent eviction (no notification!): turn/start rejects with "thread not found" -> auto re-resume + retry once
    fake.willReject("turn/start", "thread not found: t-evict");
    fake.willRespond("thread/resume", { thread: { id: "t-evict" } });
    fake.willRespond("turn/start", { turn: { id: "turn-e3" } });
    const sent = await adapter.send({ session_id: "t-evict", client_msg_id: cid(), parts: [{ type: "text", text: "after silent evict" }] }, ctx);
    assert.equal(sent.outcome, "started");
    assert.equal((sent as { turn_id: string }).turn_id, "turn-e3");
    assert.equal(fake.calls.filter((c) => c.method === "thread/resume").length, 4);
  } finally {
    await adapter.close();
  }
});

test("cold-open of genuinely nonexistent thread throws not_found", async () => {
  const fake = new FakeRpc();
  fake.willRespond("initialize", {});
  fake.willRespond("model/list", { data: [{ id: "m" }] });
  fake.willRespond("permissionProfile/list", { data: [] });
  fake.willRespond("thread/list", { data: [], nextCursor: null });
  fake.willReject("thread/resume", "no rollout found for thread id missing-id");
  const adapter = await CodexAdapter.connect({ rpc: fake, defaultCwd: "/x" });
  try {
    const ctx = { signal: new AbortController().signal };
    await assert.rejects(
      () => adapter.getSnapshot({ session_id: "missing-id" }, ctx),
      (err: unknown) => (err as { code?: string })?.code === "not_found",
    );
  } finally {
    await adapter.close();
  }
});

test("automatic compaction finishes while the turn runs, independently of later errors and other compactions", async (t) => {
  const fake = new FakeRpc();
  const threadId = "auto-compact";
  const turnId = "long-turn";
  fake.willRespond("initialize", {});
  fake.willRespond("model/list", { data: [] });
  fake.willRespond("permissionProfile/list", { data: [] });
  fake.willRespond("thread/start", { thread: { id: threadId } });
  fake.willRespond("turn/start", { turn: { id: turnId } });
  const adapter = await CodexAdapter.connect({ rpc: fake });
  t.after(() => adapter.close());
  await adapter.createSession({ initial_send: { client_msg_id: cid(), parts: [{ type: "text", text: "Work" }] } }, {});
  const compact = (id: string) => ({ threadId, turnId, item: { id, type: "contextCompaction" } });
  const statuses = () => adapter.engine.getTurn(threadId, turnId)!.items
    .filter((i) => i.type === "notice" && i.kind === "compaction").map((i) => i.ext?.["aap/status"]);
  fake.push("item/started", compact("first"));
  assert.deepEqual(statuses(), ["running"]);
  fake.push("item/completed", compact("first"));
  assert.deepEqual(statuses(), ["completed"]);
  assert.equal(adapter.engine.getSession(threadId).status, "running");
  fake.push("item/completed", { threadId, turnId, item: { id: "msg", type: "agentMessage", text: "Continuing" } });
  fake.push("item/started", compact("second"));
  fake.push("thread/compacted", { threadId, turnId });
  assert.deepEqual(statuses(), ["completed", "completed"]);
  fake.push("item/started", compact("last"));
  fake.push("turn/completed", { threadId, turn: { id: turnId, status: "failed" } });
  assert.deepEqual(statuses(), ["completed", "completed", "failed"]);
});

test("history preserves finished compactions in a still-running turn", async (t) => {
  const fake = new FakeRpc();
  const session_id = "history-compact";
  fake.willRespond("initialize", {});
  fake.willRespond("model/list", { data: [] });
  fake.willRespond("permissionProfile/list", { data: [] });
  fake.willRespond("thread/list", { data: [] });
  fake.willRespond("thread/read", { thread: { id: session_id, cwd: "/c", turns: [
    { id: "long-turn", status: "inProgress", items: [
      { type: "contextCompaction", id: "cmp", startedAtMs: 1000, completedAtMs: 2000 },
    ] },
  ] } });
  const adapter = await CodexAdapter.connect({ rpc: fake });
  t.after(() => adapter.close());
  const snapshot = await adapter.getSnapshot({ session_id }, {});
  assert.equal(snapshot.turns[0]?.status, "running");
  assert.equal(snapshot.turns[0]?.items[0]?.ext?.["aap/status"], "completed");
});

test("exposes /compact command and runs thread/compact/start with running and completed compaction notices", async () => {
  const fake = new FakeRpc();
  fake.willRespond("initialize", {});
  fake.willRespond("model/list", { data: [{ id: "gpt-6.1-sol" }] });
  fake.willRespond("permissionProfile/list", { data: [] });
  fake.willRespond("thread/start", { thread: { id: "t-compact" } });
  fake.willRespond("thread/compact/start", {});
  const adapter = await CodexAdapter.connect({ rpc: fake, defaultCwd: "/c" });
  try {
    const ctx = { signal: new AbortController().signal };
    const created = await adapter.createSession({ cwd: "/c" }, ctx);
    assert.equal(created.session.capabilities.run_command.available, true);
    const compactCmd = created.session.commands.find((c) => c.name === "compact");
    assert.ok(compactCmd, "Codex session should advertise compact command");
    assert.equal(compactCmd.execution, "action");
    assert.equal(compactCmd.args?.mode, "none");
    assert.equal(compactCmd.disabled, undefined);

    // Seed pre-compaction context usage.
    fake.push("thread/tokenUsage/updated", {
      threadId: "t-compact",
      tokenUsage: { last: { totalTokens: 96000 }, modelContextWindow: 200000 },
    });

    // Reject custom arguments since Codex thread/compact/start takes none.
    await assert.rejects(
      () => adapter.runCommand({ session_id: "t-compact", command_id: "compact", args: "keep code" }, ctx),
      (err: unknown) => (err as { code?: string })?.code === "invalid_argument",
    );

    await adapter.runCommand({ session_id: "t-compact", command_id: "compact" }, ctx);
    const compactCall = fake.calls.find((c) => c.method === "thread/compact/start");
    assert.deepEqual(compactCall?.params, { threadId: "t-compact" });

    // Session transitions to running and disables compact while active.
    const starting = await adapter.getSnapshot({ session_id: "t-compact" }, ctx);
    assert.equal(starting.session.status, "running");
    assert.equal(starting.session.commands.find((c) => c.name === "compact")?.disabled, true);

    fake.push("turn/started", { threadId: "t-compact", turn: { id: "turn-cmp" } });
    fake.push("item/started", {
      threadId: "t-compact",
      turnId: "turn-cmp",
      item: { id: "cmp-item-1", type: "contextCompaction" },
    });
    const during = await adapter.getSnapshot({ session_id: "t-compact" }, ctx);
    const runningNotice = during.turns[0]?.items.find((i) => i.type === "notice" && i.kind === "compaction");
    assert.ok(runningNotice, "running compaction notice must appear on item/started");
    assert.equal(runningNotice.ext?.["aap/status"], "running");
    assert.equal(during.turns[0]?.status, "running");

    fake.push("thread/tokenUsage/updated", {
      threadId: "t-compact",
      tokenUsage: { last: { totalTokens: 14000 }, modelContextWindow: 200000 },
    });
    fake.push("item/completed", {
      threadId: "t-compact",
      turnId: "turn-cmp",
      item: { id: "cmp-item-1", type: "contextCompaction" },
    });
    fake.push("thread/compacted", { threadId: "t-compact", turnId: "turn-cmp" });
    fake.push("turn/completed", { threadId: "t-compact", turn: { id: "turn-cmp", status: "completed" } });

    const done = await adapter.getSnapshot({ session_id: "t-compact" }, ctx);
    assert.equal(done.session.status, "idle");
    assert.equal(done.session.commands.find((c) => c.name === "compact")?.disabled, undefined);
    assert.equal(done.turns.length, 1);
    assert.equal(done.turns[0]?.status, "completed");
    const notices = done.turns[0]!.items.filter((i) => i.type === "notice" && i.kind === "compaction");
    assert.equal(notices.length, 1, "thread/compacted must not duplicate the contextCompaction notice");
    assert.equal(notices[0]?.ext?.["aap/status"], "completed");
    assert.deepEqual(notices[0]?.ext?.["aa/compaction"], { tokens_before: 96000, tokens_after: 14000 });
  } finally {
    await adapter.close();
  }
});

test("handles legacy thread/compacted notification without contextCompaction item", async () => {
  const fake = new FakeRpc();
  fake.willRespond("initialize", {});
  fake.willRespond("model/list", { data: [{ id: "gpt-6.1-sol" }] });
  fake.willRespond("permissionProfile/list", { data: [] });
  fake.willRespond("thread/start", { thread: { id: "t-legacy-cmp" } });
  fake.willRespond("thread/compact/start", {});
  const adapter = await CodexAdapter.connect({ rpc: fake, defaultCwd: "/c" });
  try {
    const ctx = { signal: new AbortController().signal };
    await adapter.createSession({ cwd: "/c" }, ctx);
    await adapter.runSessionAction({ session_id: "t-legacy-cmp", action_id: "compact_context" }, ctx);
    fake.push("thread/compacted", { threadId: "t-legacy-cmp", turnId: "legacy-turn-1" });
    const snap = await adapter.getSnapshot({ session_id: "t-legacy-cmp" }, ctx);
    assert.equal(snap.session.status, "idle");
    assert.equal(snap.turns.length, 1);
    assert.equal(snap.turns[0]?.status, "completed");
    const notice = snap.turns[0]?.items.find((i) => i.type === "notice" && i.kind === "compaction");
    assert.ok(notice);
    assert.equal(notice.ext?.["aap/status"], "completed");
  } finally {
    await adapter.close();
  }
});

test("locked thread opens read-only via thread/read, detects lock on write, syncs silently on poll, and unlocks once released", async () => {
  const fake = new FakeRpc();
  fake.willRespond("initialize", {});
  fake.willRespond("model/list", { data: [{ id: "gpt-6.1-sol" }] });
  fake.willRespond("permissionProfile/list", { data: [] });
  fake.willRespond("thread/list", {
    data: [{ id: "t-locked", cwd: "/lk", name: "Active in Desktop", createdAt: 1700000000, recencyAt: 1700000010, updatedAt: 1700000010 }],
    nextCursor: null,
  });
  // Initial hydrate reads read-only via thread/read without grabbing the writer lock.
  fake.willRespond("thread/read", {
    thread: {
      id: "t-locked",
      cwd: "/lk",
      model: "gpt-6.1-sol",
      name: "Active in Desktop",
      recencyAt: 1700000010,
      updatedAt: 1700000010,
      turns: [
        {
          id: "turn-1",
          status: "completed",
          startedAt: 1700000001,
          completedAt: 1700000002,
          items: [
            { id: "u1", type: "userMessage", content: [{ type: "text", text: "from codex desktop" }] },
            { id: "a1", type: "agentMessage", text: "desktop reply" },
          ],
        },
      ],
    },
  });

  const adapter = await CodexAdapter.connect({ rpc: fake, defaultCwd: "/lk" });
  try {
    const ctx = { signal: new AbortController().signal };
    await adapter.getSessions({}, ctx);
    const snap = await adapter.getSnapshot({ session_id: "t-locked" }, ctx);
    assert.equal(snap.turns.length, 1);
    assert.equal(fake.calls.filter((c) => c.method === "thread/resume").length, 0);

    // First write attempt calls thread/resume -> locked by external Codex writer -> transitions to read-only lock mode.
    fake.willReject("thread/resume", "thread t-locked already has an active writer");
    await assert.rejects(
      () => adapter.send({ session_id: "t-locked", client_msg_id: cid(), parts: [{ type: "text", text: "blocked" }] }, ctx),
      (err: unknown) =>
        (err as { code?: string; details?: { reason?: string } })?.code === "busy" &&
        (err as { details?: { reason?: string } })?.details?.reason === "locked_by_other_writer",
    );

    const lockedSnap = await adapter.getSnapshot({ session_id: "t-locked" }, ctx);
    assert.equal(lockedSnap.session.capabilities.send.supported, true);
    assert.equal(lockedSnap.session.capabilities.send.available, false);
    assert.equal(lockedSnap.session.capabilities.send.reason, "locked_by_other_writer");
    assert.equal(lockedSnap.session.capabilities.rename.available, false);
    assert.equal(lockedSnap.session.capabilities.delete.available, false);
    assert.equal(lockedSnap.session.capabilities.fork.available, false);
    assert.equal(lockedSnap.session.capabilities.set_selections.available, false);
    assert.equal(lockedSnap.session.commands.find((c) => c.name === "compact")?.disabled, true);
    assert.equal(lockedSnap.session.actions.find((a) => a.id === "archive")?.disabled, true);

    // Subsequent mutations fail immediately with structured busy + locked_by_other_writer without touching RPC.
    const callsBeforeBlockedRename = fake.calls.length;
    await assert.rejects(
      () => adapter.renameSession({ session_id: "t-locked", title: "Nope" }, ctx),
      (err: unknown) => (err as { details?: { reason?: string } })?.details?.reason === "locked_by_other_writer",
    );
    assert.equal(fake.calls.length, callsBeforeBlockedRename);

    // 1. Silent poll while still locked and unchanged must NOT rotate epoch.
    fake.willReject("thread/resume", "thread t-locked already has an active writer");
    fake.willRespond("thread/read", {
      thread: {
        id: "t-locked",
        cwd: "/lk",
        name: "Active in Desktop",
        recencyAt: 1700000010,
        updatedAt: 1700000010,
        turns: [
          {
            id: "turn-1",
            status: "completed",
            startedAt: 1700000001,
            completedAt: 1700000002,
            items: [
              { id: "u1", type: "userMessage", content: [{ type: "text", text: "from codex desktop" }] },
              { id: "a1", type: "agentMessage", text: "desktop reply" },
            ],
          },
        ],
      },
    });
    await adapter.runSessionAction({ session_id: "t-locked", action_id: "reload", input: "poll" }, ctx);
    const unchanged = await adapter.getSnapshot({ session_id: "t-locked" }, ctx);
    assert.equal(unchanged.epoch, lockedSnap.epoch, "unchanged silent poll must not rotate epoch");

    // 2. Silent poll while still locked and other Codex wrote a new turn updates turns in place.
    fake.willReject("thread/resume", "thread t-locked already has an active writer");
    fake.willRespond("thread/read", {
      thread: {
        id: "t-locked",
        cwd: "/lk",
        name: "Active in Desktop",
        recencyAt: 1700000020,
        updatedAt: 1700000020,
        turns: [
          {
            id: "turn-1",
            status: "completed",
            startedAt: 1700000001,
            completedAt: 1700000002,
            items: [
              { id: "u1", type: "userMessage", content: [{ type: "text", text: "from codex desktop" }] },
              { id: "a1", type: "agentMessage", text: "desktop reply" },
            ],
          },
          {
            id: "turn-2",
            status: "inProgress",
            startedAt: 1700000015,
            items: [
              { id: "u2", type: "userMessage", content: [{ type: "text", text: "second message" }] },
            ],
          },
        ],
      },
    });
    await adapter.runSessionAction({ session_id: "t-locked", action_id: "reload", input: "poll" }, ctx);
    const updated = await adapter.getSnapshot({ session_id: "t-locked" }, ctx);
    assert.equal(updated.turns.length, 2);
    assert.equal(updated.turns[1]?.status, "running");
    assert.equal(updated.session.capabilities.send.available, false);

    // 3. Once the external writer releases the lock, poll resumes and unlocks capabilities automatically
    //    while preserving recencyAt even though thread/resume returns a wall-clock updatedAt.
    fake.willRespond("thread/resume", {
      thread: {
        id: "t-locked",
        cwd: "/lk",
        name: "Active in Desktop",
        recencyAt: 1700000025,
        updatedAt: 1797159999,
        turns: [
          {
            id: "turn-1",
            status: "completed",
            startedAt: 1700000001,
            completedAt: 1700000002,
            items: [
              { id: "u1", type: "userMessage", content: [{ type: "text", text: "from codex desktop" }] },
              { id: "a1", type: "agentMessage", text: "desktop reply" },
            ],
          },
          {
            id: "turn-2",
            status: "completed",
            startedAt: 1700000015,
            completedAt: 1700000025,
            items: [
              { id: "u2", type: "userMessage", content: [{ type: "text", text: "second message" }] },
              { id: "a2", type: "agentMessage", text: "done" },
            ],
          },
        ],
      },
      model: "gpt-6.1-sol",
    });
    const unlockedRes = await adapter.runSessionAction({ session_id: "t-locked", action_id: "reload", input: "poll" }, ctx);
    assert.equal(unlockedRes.session?.capabilities.send.available, true);
    assert.equal(unlockedRes.session?.capabilities.send.reason, undefined);
    assert.equal(unlockedRes.session?.updated_at, new Date(1700000025 * 1000).toISOString());

    const unlocked = await adapter.getSnapshot({ session_id: "t-locked" }, ctx);
    assert.equal(unlocked.turns[1]?.status, "completed");
    fake.willRespond("turn/start", { turn: { id: "turn-3" } });
    const sent = await adapter.send({ session_id: "t-locked", client_msg_id: cid(), parts: [{ type: "text", text: "now writable" }] }, ctx);
    assert.equal(sent.outcome, "started");
  } finally {
    await adapter.close();
  }
});

test("cold-open of a locked unprojected thread falls back cleanly to read-only mode", async () => {
  const fake = new FakeRpc();
  fake.willRespond("initialize", {});
  fake.willRespond("model/list", { data: [{ id: "gpt-6.1-sol" }] });
  fake.willRespond("permissionProfile/list", { data: [] });
  fake.willRespond("thread/list", { data: [], nextCursor: null });
  fake.willRespond("thread/read", {
    thread: {
      id: "t-cold-locked",
      cwd: "/cold-lk",
      name: "Cold Locked",
      preview: "hello locked",
      model: "gpt-6.1-sol",
      createdAt: 1700000000,
      recencyAt: 1700000010,
      updatedAt: 1700000010,
      turns: [],
    },
  });
  fake.willReject("thread/resume", "thread t-cold-locked already has an active writer");
  const adapter = await CodexAdapter.connect({ rpc: fake, defaultCwd: "/default" });
  try {
    const ctx = { signal: new AbortController().signal };
    const snap = await adapter.getSnapshot({ session_id: "t-cold-locked" }, ctx);
    assert.equal(snap.session.title, "Cold Locked");
    assert.equal(snap.session.updated_at, new Date(1700000010 * 1000).toISOString());
    assert.equal(snap.session.capabilities.send.available, false);
    assert.equal(snap.session.capabilities.send.reason, "locked_by_other_writer");
  } finally {
    await adapter.close();
  }
});

test("passive open & watchSession preserve sidebar updated_at via recencyAt and never call thread/resume", async () => {
  const fake = new FakeRpc();
  fake.willRespond("initialize", {});
  fake.willRespond("model/list", { data: [{ id: "gpt-6.2-sol" }] });
  fake.willRespond("permissionProfile/list", { data: [] });
  const nov5 = 1793871910; // 2026-11-05T09:45:10.000Z
  const dec13 = 1797151849; // 2026-12-13T08:50:49.000Z (bumped by thread_settings_applied)
  fake.willRespond("thread/list", {
    data: [
      { id: "t-old", cwd: "/proj", name: "Old Thread", createdAt: nov5, recencyAt: nov5, updatedAt: dec13 },
      { id: "t-new", cwd: "/proj", name: "New Thread", createdAt: 1797089171, recencyAt: 1797089523, updatedAt: 1797089732 },
    ],
    nextCursor: null,
  });
  fake.willRespond("thread/read", {
    thread: {
      id: "t-old",
      cwd: "/proj",
      name: "Old Thread",
      model: "gpt-6.2-sol",
      createdAt: nov5,
      recencyAt: nov5,
      updatedAt: dec13,
      turns: [
        {
          id: "turn-old-1",
          status: "completed",
          // Missing startedAt/completedAt must NEVER bump session.updated_at to Date.now()
          items: [
            { id: "u1", type: "userMessage", content: [{ type: "text", text: "old prompt" }] },
            { id: "a1", type: "agentMessage", text: "old reply" },
          ],
        },
      ],
    },
  });
  const adapter = await CodexAdapter.connect({ rpc: fake, defaultCwd: "/proj" });
  try {
    const ctx = { signal: new AbortController().signal };
    const listed = await adapter.getSessions({}, ctx);
    // Ordering must use recencyAt (t-new before t-old), NOT updatedAt (where t-old was bumped to dec13).
    assert.deepEqual(listed.sessions.map((s) => s.id), ["t-new", "t-old"]);
    assert.equal(listed.sessions[1]?.updated_at, new Date(nov5 * 1000).toISOString());

    // Opening via watchSession must stay read-only (thread/read only, zero thread/resume) and preserve updated_at.
    const watchAbort = new AbortController();
    const iter = adapter.watchSession({ session_id: "t-old" }, { signal: watchAbort.signal })[Symbol.asyncIterator]();
    const first = await iter.next();
    watchAbort.abort();
    assert.equal(first.done, false);
    assert.equal(first.value?.type, "snapshot");
    if (first.value?.type === "snapshot") {
      assert.equal(first.value.snapshot.session.updated_at, new Date(nov5 * 1000).toISOString());
      assert.equal(first.value.snapshot.turns.length, 1);
      assert.equal(first.value.snapshot.turns[0]?.started_at, new Date(nov5 * 1000).toISOString());
    }
    assert.equal(fake.calls.filter((c) => c.method === "thread/resume").length, 0);
    const listAfter = await adapter.getSessions({}, ctx);
    assert.deepEqual(listAfter.sessions.map((s) => s.id), ["t-new", "t-old"]);
  } finally {
    await adapter.close();
  }
});

test("thread/list falls back cleanly when an older codex app-server rejects sortKey recency_at", async () => {
  const fake = new FakeRpc();
  fake.willRespond("initialize", {});
  fake.willRespond("model/list", { data: [{ id: "m" }] });
  fake.willRespond("permissionProfile/list", { data: [] });
  fake.willReject("thread/list", "invalid params: unknown variant `recency_at`");
  fake.willRespond("thread/list", {
    data: [{ id: "t-legacy", cwd: "/leg", name: "Legacy", createdAt: 1700000000, updatedAt: 1700000050 }],
    nextCursor: null,
  });
  const adapter = await CodexAdapter.connect({ rpc: fake, defaultCwd: "/leg" });
  try {
    const ctx = { signal: new AbortController().signal };
    const listed = await adapter.getSessions({}, ctx);
    assert.equal(listed.sessions.length, 1);
    assert.equal(listed.sessions[0]?.id, "t-legacy");
    assert.equal(listed.sessions[0]?.updated_at, new Date(1700000050 * 1000).toISOString());
    const listCalls = fake.calls.filter((c) => c.method === "thread/list");
    assert.equal(listCalls.length, 2);
    assert.equal((listCalls[0]?.params as Record<string, unknown>)?.sortKey, "recency_at");
    assert.equal((listCalls[1]?.params as Record<string, unknown>)?.sortKey, undefined);
  } finally {
    await adapter.close();
  }
});

test("mid-session lock collision on send marks session locked and returns busy with locked_by_other_writer", async () => {
  const fake = new FakeRpc();
  fake.willRespond("initialize", {});
  fake.willRespond("model/list", { data: [{ id: "gpt-6.1-sol" }] });
  fake.willRespond("permissionProfile/list", { data: [] });
  fake.willRespond("thread/list", { data: [{ id: "t-race", cwd: "/r", name: "Race" }], nextCursor: null });
  fake.willRespond("thread/resume", { thread: { id: "t-race", turns: [] } });
  const adapter = await CodexAdapter.connect({ rpc: fake, defaultCwd: "/r" });
  try {
    const ctx = { signal: new AbortController().signal };
    await adapter.getSessions({}, ctx);
    await adapter.getSnapshot({ session_id: "t-race" }, ctx);
    // Thread gets unloaded, then external Codex grabs lock before user sends.
    fake.push("thread/closed", { threadId: "t-race" });
    fake.willReject("thread/resume", "thread t-race already has an active writer");
    await assert.rejects(
      () => adapter.send({ session_id: "t-race", client_msg_id: cid(), parts: [{ type: "text", text: "race" }] }, ctx),
      (err: unknown) =>
        (err as { code?: string; details?: { reason?: string } })?.code === "busy" &&
        (err as { details?: { reason?: string } })?.details?.reason === "locked_by_other_writer",
    );
    const after = await adapter.getSession({ session_id: "t-race" }, ctx);
    assert.equal(after.session.capabilities.send.available, false);
    assert.equal(after.session.capabilities.send.reason, "locked_by_other_writer");
  } finally {
    await adapter.close();
  }
});

test("CodexAdapter reports real auth status from getAuthStatus instead of hardcoded authenticated", async () => {
  const fake = new FakeRpc();
  fake.willRespond("initialize", {});
  fake.willRespond("model/list", { data: [] });
  fake.willRespond("permissionProfile/list", { data: [] });
  fake.willRespond("getAuthStatus", { authMethod: null, requiresOpenaiAuth: true });
  const adapter = await CodexAdapter.connect({
    rpc: fake,
    defaultCwd: "/tmp/codex-auth",
    env: { OPENAI_API_KEY: "", CODEX_API_KEY: "" },
  });
  try {
    const ctx = { signal: new AbortController().signal };
    const before = await adapter.getAgents({}, ctx);
    assert.equal(before.agents[0]?.auth.status, "unauthenticated");

    fake.willRespond("getAuthStatus", { authMethod: null, requiresOpenaiAuth: true });
    await assert.rejects(() => adapter.authenticate(), /not signed in/i);

    fake.willRespond("getAuthStatus", { authMethod: "chatgpt", requiresOpenaiAuth: true });
    const authed = await adapter.authenticate();
    assert.equal(authed.status, "authenticated");
    assert.equal(authed.account_label, "ChatGPT");
    const after = await adapter.getAgents({}, ctx);
    assert.equal(after.agents[0]?.auth.status, "authenticated");
    assert.equal(after.agents[0]?.auth.account_label, "ChatGPT");
  } finally {
    await adapter.close();
  }
});

test("thread/list requests all modelProviders via empty array and falls back on older servers", async () => {
  const fake = new FakeRpc();
  fake.willRespond("initialize", {});
  fake.willRespond("model/list", { data: [{ id: "m" }] });
  fake.willRespond("permissionProfile/list", { data: [] });
  fake.willReject("thread/list", "invalid params: unknown field `modelProviders`");
  fake.willRespond("thread/list", {
    data: [{ id: "t-old-srv", cwd: "/repo", name: "Old server", createdAt: 1700000000, updatedAt: 1700000050 }],
    nextCursor: null,
  });
  const adapter = await CodexAdapter.connect({ rpc: fake, defaultCwd: "/repo" });
  try {
    const listed = await adapter.getSessions({}, { signal: new AbortController().signal });
    assert.equal(listed.sessions.length, 1);
    assert.equal(listed.sessions[0]?.id, "t-old-srv");
    const listCalls = fake.calls.filter((c) => c.method === "thread/list");
    assert.equal(listCalls.length, 2);
    assert.deepEqual((listCalls[0]?.params as Record<string, unknown>)?.modelProviders, []);
    assert.equal((listCalls[0]?.params as Record<string, unknown>)?.sortKey, "recency_at");
    assert.equal((listCalls[1]?.params as Record<string, unknown>)?.modelProviders, undefined);
    assert.equal((listCalls[1]?.params as Record<string, unknown>)?.sortKey, "recency_at");
  } finally {
    await adapter.close();
  }
});

test("unconfigured Codex modelProvider locks composer and continue_with_provider forks onto chosen active provider", async () => {
  const fake = new FakeRpc();
  fake.willRespond("initialize", {});
  fake.willRespond("model/list", { data: [{ id: "gpt-6.3-astra", displayName: "GPT-6.3", supportedReasoningEfforts: [] }] });
  fake.willRespond("permissionProfile/list", { data: [] });
  fake.willRespond("modelProvider/list", {
    defaultProviderId: "custom",
    canChangeDefault: true,
    data: [
      { id: "custom", name: "custom", canEdit: true, baseUrl: "https://example.invalid" },
      { id: "openai", name: "OpenAI", canEdit: false, baseUrl: null },
    ],
  });
  fake.willRespond("thread/list", {
    data: [
      { id: "t-aa", cwd: "/repo", name: "Old AA chat", modelProvider: "aa", createdAt: 1700000000, updatedAt: 1700000100 },
      { id: "t-oai", cwd: "/repo", name: "OpenAI chat", modelProvider: "openai", createdAt: 1700000000, updatedAt: 1700000090 },
      { id: "t-custom", cwd: "/repo", name: "Custom chat", modelProvider: "custom", createdAt: 1700000000, updatedAt: 1700000080 },
    ],
    nextCursor: null,
  });
  const adapter = await CodexAdapter.connect({ rpc: fake, defaultCwd: "/repo" });
  try {
    const ctx = { signal: new AbortController().signal };
    const listed = await adapter.getSessions({}, ctx);
    const listCall = fake.calls.find((c) => c.method === "thread/list");
    assert.deepEqual((listCall?.params as Record<string, unknown>)?.modelProviders, []);

    const aa = listed.sessions.find((s) => s.id === "t-aa")!;
    const oai = listed.sessions.find((s) => s.id === "t-oai")!;
    const custom = listed.sessions.find((s) => s.id === "t-custom")!;

    // Unconfigured provider "aa" is locked with provider metadata + continue action.
    assert.equal(aa.capabilities.send.supported, true);
    assert.equal(aa.capabilities.send.available, false);
    assert.equal(aa.capabilities.send.reason, "model_provider_not_configured");
    assert.equal(aa.capabilities.fork.available, true);
    assert.equal(aa.ext?.["codex/thread_model_provider"], "aa");
    assert.equal(aa.ext?.["codex/active_model_provider"], "custom");
    assert.deepEqual(aa.ext?.["codex/available_model_providers"], [
      { id: "custom", name: "custom" },
      { id: "openai", name: "OpenAI" },
    ]);
    assert.equal(aa.actions?.some((a) => a.id === "continue_with_provider"), true);

    // Configured providers ("openai" and active "custom") stay unlocked.
    assert.equal(oai.capabilities.send.available, true);
    assert.equal(oai.ext?.["codex/thread_model_provider"], undefined);
    assert.equal(custom.capabilities.send.available, true);

    // Viewing history uses read-only thread/read and never calls thread/resume; send is blocked.
    fake.willRespond("thread/read", {
      thread: {
        id: "t-aa",
        cwd: "/repo",
        name: "Old AA chat",
        modelProvider: "aa",
        turns: [{ id: "turn-1", status: "completed", items: [{ id: "u1", type: "userMessage", content: [{ type: "text", text: "hi" }] }] }],
      },
    });
    const snap = await adapter.getSnapshot({ session_id: "t-aa" }, ctx);
    assert.equal(snap.turns.length, 1);
    assert.equal(fake.calls.some((c) => c.method === "thread/resume"), false);
    await assert.rejects(
      () => adapter.send({ session_id: "t-aa", client_msg_id: "m1", parts: [{ type: "text", text: "hello" }] }, ctx),
      (err: any) => err?.details?.reason === "model_provider_not_configured",
    );

    // Reject unconfigured provider input on continue_with_provider.
    fake.willRespond("modelProvider/list", {
      defaultProviderId: "custom",
      data: [
        { id: "custom", name: "custom" },
        { id: "openai", name: "OpenAI" },
      ],
    });
    await assert.rejects(
      () => adapter.runSessionAction({ session_id: "t-aa", action_id: "continue_with_provider", input: "nonexistent" }, ctx),
      /not configured/i,
    );

    // Continuing with an active Codex provider forks onto that provider and returns an unlocked created_session.
    fake.willRespond("modelProvider/list", {
      defaultProviderId: "custom",
      data: [
        { id: "custom", name: "custom" },
        { id: "openai", name: "OpenAI" },
      ],
    });
    fake.willRespond("thread/fork", {
      thread: { id: "t-aa-continued", cwd: "/repo", name: "Old AA chat", modelProvider: "custom" },
      modelProvider: "custom",
      model: "gpt-6.3-astra",
      reasoningEffort: "high",
    });
    fake.willRespond("thread/name/set", {});
    const actionRes = await adapter.runSessionAction(
      { session_id: "t-aa", action_id: "continue_with_provider", input: "custom" },
      ctx,
    );
    const forkCall = fake.calls.find((c) => c.method === "thread/fork");
    assert.deepEqual(forkCall?.params, {
      threadId: "t-aa",
      modelProvider: "custom",
      excludeTurns: true,
    });
    assert.equal(actionRes.created_session?.id, "t-aa-continued");
    assert.equal(actionRes.created_session?.capabilities.send.available, true);
    assert.equal(actionRes.created_session?.ext?.["codex/thread_model_provider"], undefined);
    assert.equal(actionRes.created_session?.forked_from?.session_id, "t-aa");
  } finally {
    await adapter.close();
  }
});

test("runtime modelProviderNotConfigured error locks session cleanly even without prior modelProvider/list", async () => {
  const fake = new FakeRpc();
  fake.willRespond("initialize", {});
  fake.willRespond("model/list", { data: [{ id: "m" }] });
  fake.willRespond("permissionProfile/list", { data: [] });
  fake.willRespond("config/read", {
    config: {
      model_provider: "custom",
      model_providers: { custom: { name: "Custom" } },
    },
  });
  fake.willRespond("thread/list", {
    data: [{ id: "t-runtime", cwd: "/repo", name: "Legacy thread" }],
    nextCursor: null,
  });
  const adapter = await CodexAdapter.connect({ rpc: fake, defaultCwd: "/repo" });
  try {
    const ctx = { signal: new AbortController().signal };
    const listed = await adapter.getSessions({}, ctx);
    assert.equal(listed.sessions[0]?.capabilities.send.available, true);

    fake.willRespond("thread/read", { thread: { id: "t-runtime", cwd: "/repo", turns: [] } });
    const rpcErr = Object.assign(new Error('This chat uses model provider "aa", which is no longer configured.'), {
      data: { type: "modelProviderNotConfigured", modelProvider: "aa" },
    });
    fake.willReject("thread/resume", rpcErr);
    await assert.rejects(
      () => adapter.send({ session_id: "t-runtime", client_msg_id: "m1", parts: [{ type: "text", text: "go" }] }, ctx),
      (err: any) => err?.details?.reason === "model_provider_not_configured",
    );

    const updated = await adapter.getSession({ session_id: "t-runtime" }, ctx);
    assert.equal(updated.session.capabilities.send.available, false);
    assert.equal(updated.session.capabilities.send.reason, "model_provider_not_configured");
    assert.equal(updated.session.ext?.["codex/thread_model_provider"], "aa");
    assert.equal(updated.session.ext?.["codex/active_model_provider"], "custom");
  } finally {
    await adapter.close();
  }
});
