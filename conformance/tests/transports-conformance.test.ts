import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import test from "node:test";

import {
  applyWatchEvent,
  connectHttpSse,
  connectStdio,
  connectWebSocket,
  serveHttpSse,
  serveStdio,
  serveWebSocket,
  type AapClient,
  type ClientSessionView,
} from "@anywhere-labs/aap";
import { connectMeshCall, createAapMeshServices } from "@anywhere-labs/aap/meshcall";
import { generateE2EKey, LocalRouter, Mesh, Router } from "meshcall";

import { ReferenceAapAgent } from "../src/reference-agent.js";

async function runCoreConformanceSuite(
  label: string,
  setup: () => Promise<{ client: AapClient; agent: ReferenceAapAgent; teardown: () => Promise<void> }>,
) {
  const { client, teardown } = await setup();
  try {
    // 1. Agent discovery & pre-session context inspection
    const { agents } = await client.getAgents();
    assert.equal(agents.length, 1, `${label}: expected 1 agent`);
    const ctx = await client.inspectContext({
      cwd: "/project",
      draft_selections: { model: "claude-opus-4-6" },
    });
    assert.ok(
      ctx.selections.find((s) => s.id === "effort")?.options?.some((o) => o.value === "max"),
      `${label}: cascading inspectContext should include 'max' effort for Opus`,
    );

    // 2. Session creation, idempotency & pagination (`get_timeline` <= max_turns)
    const { session } = await client.createSession({ cwd: "/project", title: `${label} Session` });
    for (let i = 1; i <= 4; i++) {
      const r1 = await client.send({
        session_id: session.id,
        client_msg_id: `msg_${i}`,
        parts: [{ type: "text", text: `Hello ${i}` }],
      });
      // Duplicate retry with identical client_msg_id must return identical SendResult!
      const r2 = await client.send({
        session_id: session.id,
        client_msg_id: `msg_${i}`,
        parts: [{ type: "text", text: `Hello ${i}` }],
      });
      assert.deepEqual(r1, r2, `${label}: send must be idempotent by client_msg_id`);
      await new Promise((r) => setTimeout(r, 35));
    }

    const snap = await client.getSnapshot({ session_id: session.id, max_turns: 2 });
    assert.equal(snap.turns.length, 2);
    assert.equal(snap.has_more, true);

    const earlier = await client.getTimeline({
      session_id: session.id,
      epoch: snap.epoch,
      before_turn_seq: snap.turns[0]!.seq,
      max_turns: 2,
    });
    assert.ok(earlier.turns.length <= 2);
    assert.equal(earlier.turns.length, 2);
    assert.equal(earlier.has_more, false);

    // 3. Selections cascade update
    const selRes = await client.setSelections(session.id, { model: "text-fast-mini" });
    assert.equal(selRes.selections.find((s) => s.id === "model")?.value, "text-fast-mini");
    const { session: afterModelSession } = await client.getSession(session.id);
    assert.equal(afterModelSession.capabilities.input_image.available, false);
    assert.equal(afterModelSession.capabilities.input_image.reason, "model_no_vision");

    // 4. Transport cancellation MUST NOT interrupt a running background Turn!
    const watchAc = new AbortController();
    let liveView: ClientSessionView | undefined;
    const watchFinished = (async () => {
      for await (const ev of client.watchSession({ session_id: session.id }, { signal: watchAc.signal })) {
        liveView = applyWatchEvent(liveView, ev);
        if (liveView?.session.status === "running") {
          // Cancel the transport watch stream while the turn is mid-flight!
          watchAc.abort();
        }
      }
    })();

    const holdSend = await client.send({
      session_id: session.id,
      client_msg_id: "msg_hold",
      parts: [{ type: "text", text: "[hold] keep working" }],
    });
    assert.equal(holdSend.outcome, "started");
    await watchFinished;

    // Session MUST still be running after watch stream cancellation!
    const { session: stillRunning } = await client.getSession(session.id);
    assert.equal(stillRunning.status, "running", `${label}: cancelling watch stream must NOT interrupt turn`);

    // Explicit `sessions.interrupt` stops the turn
    await client.interrupt(session.id);
    const afterInterrupt = await client.getSnapshot({ session_id: session.id });
    assert.equal(afterInterrupt.session.status, "idle");
    assert.equal(afterInterrupt.turns.at(-1)?.status, "interrupted");

    // On-demand session projections & extras (`summary_only`, `include_commands`, `slot_kinds`, `getCommands`, `getSlots`, `watchSlots`)
    const slimListed = await client.getSessions({ summary_only: true });
    const slimSelf = slimListed.sessions.find((s) => s.id === session.id);
    assert.ok(slimSelf, `${label}: summary_only getSessions should include session`);
    assert.deepEqual(slimSelf.commands, [], `${label}: summary_only strips commands`);
    assert.deepEqual(slimSelf.selections, [], `${label}: summary_only strips selections`);

    const slimSnap = await client.getSnapshot({
      session_id: session.id,
      include_commands: false,
      slot_kinds: ["timeline"],
    });
    assert.deepEqual(slimSnap.session.commands, [], `${label}: include_commands=false strips commands`);
    assert.equal(slimSnap.session.capabilities.compact?.available, true, `${label}: derived compact capability preserved`);

    const { commands } = await client.getCommands(session.id);
    assert.ok(commands.some((c) => c.id === "compact"), `${label}: getCommands returns full command catalog`);

    const { slots } = await client.getSlots({ session_id: session.id });
    assert.ok(Array.isArray(slots), `${label}: getSlots returns array`);

    const slotsAc = new AbortController();
    let gotSlotsSnap = false;
    for await (const ev of client.watchSlots({ session_id: session.id }, { signal: slotsAc.signal })) {
      if (ev.type === "slots_snapshot") {
        gotSlotsSnap = true;
        slotsAc.abort();
        break;
      }
    }
    assert.equal(gotSlotsSnap, true, `${label}: watchSlots yields initial slots_snapshot`);
  } finally {
    await teardown();
  }
}

test("Conformance over stdio (NDJSON, 6 frame types)", async () => {
  await runCoreConformanceSuite("stdio", async () => {
    const agent = new ReferenceAapAgent();
    const c2s = new PassThrough();
    const s2c = new PassThrough();
    const server = serveStdio(agent, { input: c2s, output: s2c });
    const client = connectStdio({ input: s2c, output: c2s });
    return {
      agent,
      client,
      teardown: async () => {
        await client.close();
        await server.close();
      },
    };
  });
});

test("Conformance over WebSocket (6 frame types)", async () => {
  await runCoreConformanceSuite("WebSocket", async () => {
    const agent = new ReferenceAapAgent();
    const server = await serveWebSocket(agent);
    const client = await connectWebSocket(server.url);
    return {
      agent,
      client,
      teardown: async () => {
        await client.close();
        await server.close();
      },
    };
  });
});

test("Conformance over Streamable HTTP / SSE (with periodic heartbeat)", async () => {
  await runCoreConformanceSuite("HTTP+SSE", async () => {
    const agent = new ReferenceAapAgent();
    const server = await serveHttpSse(agent, { heartbeatIntervalMs: 50 });
    const client = connectHttpSse(server.baseUrl);
    return {
      agent,
      client,
      teardown: async () => {
        await client.close();
        await server.close();
      },
    };
  });
});

test("Conformance over MeshCall (with LocalRouter & Noise_IK E2EE tunnel)", async () => {
  process.env.MESHCALL_STRICT = "1";
  await runCoreConformanceSuite("MeshCall+E2EE", async () => {
    const agent = new ReferenceAapAgent();
    const router = await LocalRouter.start({ port: 0 });
    const routerEndpoint = new Router(router.url);

    const hostKeys = await generateE2EKey();
    const clientKeys = await generateE2EKey();

    const hostMesh = new Mesh(routerEndpoint);
    const [agentsSvc, sessionsSvc] = createAapMeshServices(agent);
    hostMesh.mount(agentsSvc, sessionsSvc, {
      instanceId: "agent-box-e2e",
      acceptTunnels: true,
      e2ePrivateKey: hostKeys.privateKey,
      authorizeE2EPeer: (peer) => peer.peerKey === clientKeys.publicKey,
      requireE2EPeer: true,
    });
    const serving = await hostMesh.startServing();

    const issuerMesh = new Mesh(routerEndpoint);
    const openedTunnel = await issuerMesh.tunnels.open({
      instance: "agent-box-e2e",
      principal: "user-client-1",
      ttlSeconds: 300,
      e2eKey: hostKeys.publicKey,
      scopes: ["aap.v1.Agents", "aap.v1.Sessions"],
    });

    const e2eClientMesh = new Mesh(routerEndpoint, {
      tunnel: openedTunnel.credential,
      e2eKey: hostKeys.publicKey,
      e2eIdentity: {
        privateKey: clientKeys.privateKey,
        instanceId: "agent-box-e2e",
      },
    });

    const client = connectMeshCall(e2eClientMesh, { instance: "agent-box-e2e" });

    return {
      agent,
      client,
      teardown: async () => {
        await client.close();
        await serving.close();
        await hostMesh.close();
        await issuerMesh.close();
        await router.close();
      },
    };
  });
});
