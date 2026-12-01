import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";

import {
  AapClient,
  AapError,
  applyWatchEvent,
  connectStdio,
  serveStdio,
  type ClientSessionView,
} from "@anywhere-labs/aap";

import { AcpAgentAdapter, AcpJsonRpcConnection } from "../src/index.js";

function createDuplexJsonRpcPair() {
  const clientToAgent = new PassThrough();
  const agentToClient = new PassThrough();
  const adapterConn = new AcpJsonRpcConnection(agentToClient, clientToAgent);
  const mockAgentConn = new AcpJsonRpcConnection(clientToAgent, agentToClient);
  return { adapterConn, mockAgentConn };
}

test("ACP v2 Adapter: initialize, resume replay, FS path attachment, Plan Slots, Subagent bubbling & Elicitation", async () => {
  const { adapterConn, mockAgentConn } = createDuplexJsonRpcPair();
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "aap-acp-v2-"));
  const imgPath = path.join(tmpDir, "diagram.png");
  await fs.writeFile(imgPath, Buffer.from([0x89, 0x50, 0x4e, 0x47]));

  let sawPromptBlocks: unknown[] = [];
  let currentTitle = "Existing v2 Session";
  const deletedSessions: string[] = [];

  mockAgentConn.onRequest(async (method, rawParams) => {
    const params = (rawParams ?? {}) as Record<string, unknown>;
    switch (method) {
      case "initialize":
        return {
          protocolVersion: 2,
          info: { name: "claude-code", title: "Claude Code", version: "2.1.0" },
          capabilities: {
            session: {
              prompt: { image: {}, embeddedContext: {} },
              delete: {},
              setTitle: {},
              steering: {},
            },
          },
          authMethods: [],
        };

      case "session/list":
        return {
          sessions: [
            {
              sessionId: "acp_hist_1",
              cwd: tmpDir,
              title: currentTitle,
              createdAt: "2026-12-01T09:00:00Z",
              updatedAt: "2026-12-01T09:05:00Z",
            },
          ],
        };

      case "session/resume": {
        assert.deepEqual(params.replayFrom, { type: "start" });
        const sid = String(params.sessionId);
        mockAgentConn.notify("session/update", {
          sessionId: sid,
          update: {
            sessionUpdate: "user_message_chunk",
            messageId: "hist_u1",
            content: { type: "text", text: "Previous question" },
          },
        });
        mockAgentConn.notify("session/update", {
          sessionId: sid,
          update: {
            sessionUpdate: "agent_message_chunk",
            messageId: "hist_a1",
            content: { type: "text", text: "Previous answer" },
          },
        });
        return {
          configOptions: [
            {
              id: "model",
              name: "Model",
              category: "model",
              currentValue: "claude-sonnet-4-6",
              options: [{ value: "claude-sonnet-4-6", name: "Sonnet 4.6" }],
            },
            {
              id: "permission",
              name: "Permissions",
              category: "permission",
              currentValue: "bypassPermissions",
              options: [
                { value: "default", name: "Ask" },
                { value: "bypassPermissions", name: "Bypass All" },
              ],
            },
          ],
          availableCommands: [{ name: "review", description: "Review PR", input: { hint: "<pr>" } }],
        };
      }

      case "session/new":
        return {
          sessionId: "acp_live_1",
          configOptions: [
            {
              id: "model",
              name: "Model",
              category: "model",
              currentValue: "claude-sonnet-4-6",
              options: [
                { value: "claude-sonnet-4-6", name: "Sonnet 4.6" },
                { value: "claude-opus-4-6", name: "Opus 4.6" },
              ],
            },
          ],
          availableCommands: [{ name: "compact", description: "Compact history" }],
        };

      case "session/prompt": {
        const sid = String(params.sessionId);
        sawPromptBlocks = params.prompt as unknown[];

        // Async v2 progression after returning immediate messageId acceptance
        setImmediate(() => {
          void (async () => {
            // Echo user chunk with same messageId (Adapter must attach stable_id & swallow duplicate bubble!)
            mockAgentConn.notify("session/update", {
              sessionId: sid,
              update: {
                sessionUpdate: "user_message_chunk",
                messageId: "v2_native_user_1",
                content: { type: "text", text: "Inspect architecture" },
              },
            });
            mockAgentConn.notify("session/update", {
              sessionId: sid,
              update: {
                sessionUpdate: "agent_thought_chunk",
                messageId: "v2_thk_1",
                content: { type: "text", text: "Planning steps..." },
              },
            });
            mockAgentConn.notify("session/update", {
              sessionId: sid,
              update: {
                sessionUpdate: "plan_update",
                plan: {
                  planId: "plan_arch",
                  title: "Architecture Plan",
                  type: "markdown",
                  markdown: "# Step 1\nVerify boundaries.",
                },
              },
            });

            // Spawn child Subagent and trigger a reverse permission request inside the child Subagent!
            mockAgentConn.notify("session/update", {
              sessionId: sid,
              update: {
                sessionUpdate: "subagent_started",
                subagentSessionId: "sub_worker_1",
                title: "Security Auditor",
              },
            });
            mockAgentConn.notify("session/update", {
              sessionId: "sub_worker_1",
              parentSessionId: sid,
              update: {
                sessionUpdate: "agent_message_chunk",
                messageId: "sub_m1",
                content: { type: "text", text: "Auditing files..." },
              },
            });

            const permResp = await mockAgentConn.request<{ outcome: { outcome: string; optionId?: string } }>(
              "session/request_permission",
              {
                sessionId: "sub_worker_1",
                title: "Allow running security scanner?",
                options: [
                  { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
                  { optionId: "deny", name: "Deny", kind: "reject_once" },
                ],
              },
            );

            // Also request a structured Elicitation form
            const elicResp = await mockAgentConn.request<{ action: string; content?: Record<string, string> }>(
              "elicitation/create",
              {
                sessionId: sid,
                elicitationId: "elic_env_1",
                mode: "form",
                message: "Select target environment",
                requestedSchema: {
                  type: "object",
                  properties: {
                    env: { type: "string", title: "Environment", enum: ["staging", "prod"] },
                  },
                  required: ["env"],
                },
              },
            );

            mockAgentConn.notify("session/update", {
              sessionId: sid,
              update: {
                sessionUpdate: "subagent_completed",
                subagentSessionId: "sub_worker_1",
                status: "completed",
                summary: "Audit clean",
              },
            });

            // Stream reply in 2 chunks -> Adapter emits whole-item replacements
            mockAgentConn.notify("session/update", {
              sessionId: sid,
              update: {
                sessionUpdate: "agent_message_chunk",
                messageId: "v2_reply_1",
                content: { type: "text", text: `Perm=${permResp.outcome.optionId}, ` },
              },
            });
            mockAgentConn.notify("session/update", {
              sessionId: sid,
              update: {
                sessionUpdate: "agent_message_chunk",
                messageId: "v2_reply_1",
                content: { type: "text", text: `Env=${elicResp.content?.env}` },
              },
            });
            mockAgentConn.notify("session/update", {
              sessionId: sid,
              update: {
                sessionUpdate: "state_update",
                state: "idle",
                stopReason: "end_turn",
              },
            });
          })();
        });

        return { messageId: "v2_native_user_1" };
      }

      case "session/set_title":
        currentTitle = String(params.title);
        return {};

      case "session/delete":
        deletedSessions.push(String(params.sessionId));
        return {};

      default:
        return {};
    }
  });

  const adapter = await AcpAgentAdapter.connect(adapterConn);
  assert.equal(adapter.negotiatedProtocolVersion, 2);

  // Connect two independent AAP clients over stdio pipes to verify multi-client watch & arbitration
  const c2s = new PassThrough();
  const s2c = new PassThrough();
  const server = serveStdio(adapter, { input: c2s, output: s2c });
  const client = connectStdio({ input: s2c, output: c2s });

  const c2s2 = new PassThrough();
  const s2c2 = new PassThrough();
  const server2 = serveStdio(adapter, { input: c2s2, output: s2c2 });
  const secondClient = connectStdio({ input: s2c2, output: c2s2 });

  // 1. Hydrate existing session via `session/resume({ replayFrom: { type: "start" } })`
  const { sessions } = await client.getSessions();
  assert.equal(sessions.length, 1);
  const histSnap = await client.getSnapshot({ session_id: "acp_hist_1" });
  assert.equal(histSnap.turns.length, 1);
  assert.equal(histSnap.turns[0]?.items[0]?.stable_id, "hist_u1");
  assert.equal(histSnap.session.selections.find((s) => s.id === "permission")?.tone, "danger");
  assert.equal(histSnap.session.commands[0]?.name, "review");

  // 2. Create live session & watch
  const { session: liveSession } = await client.createSession({ cwd: tmpDir, title: "Live v2" });
  assert.equal(liveSession.capabilities.send.available, true);
  assert.equal(liveSession.capabilities.interrupt.available, false);

  let view: ClientSessionView | undefined;
  const watchAc = new AbortController();
  const resolvedInteractions = new Set<string>();

  const watchTask = (async () => {
    for await (const ev of client.watchSession({ session_id: liveSession.id }, { signal: watchAc.signal })) {
      view = applyWatchEvent(view, ev);
      // Respond to bubbled subagent permission + form elicitation
      for (const inter of view?.interactions ?? []) {
        if (resolvedInteractions.has(inter.id)) continue;
        resolvedInteractions.add(inter.id);
        if (inter.role === "permission") {
          assert.equal(inter.slot_id, "sub_worker_1");
          const r1 = await client.interact({
            session_id: liveSession.id,
            interaction_id: inter.id,
            action_id: "allow_once",
          });
          assert.equal(r1.resolved, true);

          // Second client racing on the same interaction receives `interaction_closed`!
          await assert.rejects(
            () =>
              secondClient.interact({
                session_id: liveSession.id,
                interaction_id: inter.id,
                action_id: "deny",
              }),
            (err: unknown) => err instanceof AapError && err.code === "interaction_closed",
          );
        } else if (inter.role === "question") {
          await client.interact({
            session_id: liveSession.id,
            interaction_id: inter.id,
            action_id: "accept",
            input: { env: "prod" },
          });
        }
      }
      if (view?.turns[0]?.status === "completed") {
        watchAc.abort();
      }
    }
  })();

  const sendRes = await client.send({
    session_id: liveSession.id,
    client_msg_id: "cmsg_live_1",
    parts: [
      { type: "text", text: "Inspect architecture" },
      { type: "attachment", path: imgPath, media_type: "image/png", name: "diagram.png" },
    ],
  });
  assert.equal(sendRes.outcome, "started");

  await watchTask;

  // Verify ACP received image bytes read from FS path while AAP snapshot strictly kept FS path (zero base64)!
  assert.equal((sawPromptBlocks[1] as { type: string }).type, "image");
  const finalUserItem = view!.turns[0]!.items[0]!;
  assert.equal(finalUserItem.type, "user");
  assert.equal(finalUserItem.stable_id, "v2_native_user_1");
  assert.equal(finalUserItem.parts[1]?.type, "attachment");
  assert.equal("data_base64" in (finalUserItem.parts[1] as Record<string, unknown>), false);

  // Verify Plan Document Slot & Subagent Timeline Slot
  const planSlot = await client.getSlot({ session_id: liveSession.id, slot_id: "plan_arch" });
  assert.equal(planSlot.kind, "document");
  if (planSlot.kind === "document") {
    assert.match(planSlot.content, /Verify boundaries/);
  }

  const subSlot = await client.getSlot({ session_id: liveSession.id, slot_id: "sub_worker_1" });
  assert.equal(subSlot.kind, "timeline");
  if (subSlot.kind === "timeline") {
    assert.equal(subSlot.turns[0]?.items[0]?.type, "message");
  }

  // Verify accumulated whole-item final message
  const msgItems = view!.turns[0]!.items.filter((it) => it.type === "message");
  assert.equal(msgItems.length, 1);
  if (msgItems[0]?.type === "message" && msgItems[0].parts[0]?.type === "text") {
    assert.equal(msgItems[0].parts[0].text, "Perm=allow_once, Env=prod");
  }

  // Rename & delete
  const renamed = await client.renameSession("acp_hist_1", "Renamed Title");
  assert.equal(renamed.session.title, "Renamed Title");
  await client.deleteSession("acp_hist_1");
  assert.deepEqual(deletedSessions, ["acp_hist_1"]);

  await secondClient.close();
  await server2.close();
  await client.close();
  await server.close();
  await adapter.close();
  await fs.rm(tmpDir, { recursive: true, force: true });
});

test("ACP v1 Auto-Fallback Driver: non-blocking send over blocking v1 prompt, _session/steering, queue drain & legacy modes", async () => {
  const { adapterConn, mockAgentConn } = createDuplexJsonRpcPair();

  const steeredTexts: string[] = [];
  let switchedMode = "ask";
  let finishPromptResolve: ((v: { stopReason: string }) => void) | null = null;
  let promptCount = 0;

  mockAgentConn.onRequest(async (method, rawParams) => {
    const params = (rawParams ?? {}) as Record<string, unknown>;
    switch (method) {
      case "initialize":
        // Reply with protocolVersion 1 even when probed with protocolVersion 2!
        return {
          protocolVersion: 1,
          agentInfo: { name: "pi-acp", title: "Pi Agent", version: "0.1.8" },
          agentCapabilities: {
            loadSession: true,
            promptCapabilities: { image: true },
            sessionCapabilities: { list: {} },
          },
          _meta: { steering: { supported: true } },
        };

      case "session/list":
        return { sessions: [] };

      case "session/new":
        return {
          sessionId: "v1_sess_1",
          modes: {
            currentModeId: switchedMode,
            availableModes: [
              { id: "ask", name: "Ask" },
              { id: "code", name: "Code" },
            ],
          },
        };

      case "session/set_mode":
        switchedMode = String(params.modeId);
        return {};

      case "_session/steering": {
        const blocks = params.prompt as { text?: string }[];
        steeredTexts.push(blocks.map((b) => b.text ?? "").join(""));
        return {};
      }

      case "session/prompt": {
        promptCount += 1;
        const sid = String(params.sessionId);
        if (promptCount === 1) {
          mockAgentConn.notify("session/update", {
            sessionId: sid,
            update: {
              sessionUpdate: "plan",
              entries: [{ content: "Inspect v1", status: "in_progress" }],
            },
          });
          mockAgentConn.notify("session/update", {
            sessionId: sid,
            update: {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "First turn reply" },
            },
          });
          return new Promise<{ stopReason: string }>((resolve) => {
            finishPromptResolve = resolve;
          });
        }
        mockAgentConn.notify("session/update", {
          sessionId: sid,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "Second queued turn reply" },
          },
        });
        return { stopReason: "end_turn" };
      }

      default:
        return {};
    }
  });

  const adapter = await AcpAgentAdapter.connect(adapterConn, { preferredVersion: "auto" });
  assert.equal(adapter.negotiatedProtocolVersion, 1);

  const { session } = await adapter.createSession({}, {});
  assert.equal(session.selections[0]?.id, "mode");

  // Legacy `session/set_mode` mapped seamlessly via `setSelections`
  const updatedSel = await adapter.setSelections({ session_id: session.id, values: { mode: "code" } }, {});
  assert.equal(updatedSel.selections[0]?.value, "code");
  assert.equal(switchedMode, "code");

  // `send` returns IMMEDIATELY even though ACP v1 `session/prompt` is still blocked!
  const firstSend = await adapter.send(
    {
      session_id: session.id,
      client_msg_id: "v1_m1",
      parts: [{ type: "text", text: "Start turn 1" }],
    },
    {},
  );
  assert.equal(firstSend.outcome, "started");

  const runningSnap = await adapter.getSnapshot({ session_id: session.id }, {});
  assert.equal(runningSnap.session.capabilities.send.available, false);
  assert.equal(runningSnap.session.capabilities.steer.available, true);
  assert.equal(runningSnap.session.capabilities.interrupt.available, true);

  // Mid-turn steer via `_session/steering`
  const steerRes = await adapter.send(
    {
      session_id: session.id,
      client_msg_id: "v1_steer_1",
      parts: [{ type: "text", text: "Also check edge cases" }],
      delivery: "steer",
    },
    {},
  );
  assert.equal(steerRes.outcome, "steered");
  assert.deepEqual(steeredTexts, ["Also check edge cases"]);

  // Queue a follow-up message while Turn 1 is still running
  const queuedRes = await adapter.send(
    {
      session_id: session.id,
      client_msg_id: "v1_queued_2",
      parts: [{ type: "text", text: "Queued turn 2" }],
    },
    {},
  );
  assert.equal(queuedRes.outcome, "queued");

  // Unblock v1 Turn 1 -> Turn 1 completes AND queued Turn 2 auto-dispatches & completes!
  finishPromptResolve!({ stopReason: "end_turn" });
  await new Promise((r) => setTimeout(r, 30));

  const finalSnap = await adapter.getSnapshot({ session_id: session.id }, {});
  assert.equal(finalSnap.turns.length, 2);
  assert.equal(finalSnap.queued.length, 0);
  assert.equal(finalSnap.session.status, "idle");

  await adapter.close();
});
