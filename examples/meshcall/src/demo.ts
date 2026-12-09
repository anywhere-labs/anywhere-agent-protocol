import { LocalRouter, Mesh, Router } from "meshcall";
import {
  applyWatchEvent,
  cap,
  type ClientSessionView,
  type Session,
} from "@anywhere-labs/aap";
import { connectMeshCall, createAapMeshServices } from "@anywhere-labs/aap/meshcall";

/**
 * Recommended MeshCall transport showcase for Anywhere Agent Protocol (AAP).
 * Run with: `yarn --cwd examples/meshcall start`
 */
async function main() {
  const router = await LocalRouter.start({ port: 0 });
  try {
    const routerEndpoint = new Router(router.url);

    // Minimal inline AAP Agent hosted on MeshCall (`targeted: true`, `instanceId: "devbox-1"`)
    const { AapSessionEngine } = await import("@anywhere-labs/aap");
    const engine = new AapSessionEngine();
    engine.upsertAgent({
      id: "demo-agent",
      title: "Demo MeshCall Agent",
      protocol_version: "0.1",
      status: "ready",
      auth: { status: "authenticated", methods: [] },
      capabilities: {
        create_session: cap(true, true),
        get_sessions: cap(true, true),
        watch_sessions: cap(true, true),
        inspect_context: cap(true, true),
      },
    });

    const hostMesh = new Mesh(routerEndpoint);
    const [agentsSvc, sessionsSvc] = createAapMeshServices({
      getAgents: async () => ({ agents: engine.getAgents() }),
      watchAgents: (_p, ctx) => engine.watchAgents(ctx.signal),
      authenticate: async () => ({ status: "authenticated" }),
      inspectContext: async (req) => ({
        agent: { id: "demo-agent", title: "Demo MeshCall Agent" },
        cwd: req.cwd,
        capabilities: defaultCaps(),
        selections: [],
        commands: [],
      }),
      getSessions: async () => ({ sessions: engine.listSessions() }),
      watchSessions: (p, ctx) => engine.watchSessions(p, ctx.signal),
      getSession: async ({ session_id }) => ({ session: engine.getSession(session_id) }),
      createSession: async (req) => {
        const now = new Date().toISOString();
        const s: Session = {
          id: "sess_demo_1",
          agent: { id: "demo-agent", title: "Demo MeshCall Agent" },
          title: req.title ?? "MeshCall Demo Session",
          cwd: req.cwd ?? process.cwd(),
          status: "idle",
          created_at: now,
          updated_at: now,
          capabilities: defaultCaps(),
          selections: [],
          commands: [],
          actions: [],
        };
        engine.registerSession(s, { epoch: "ep_demo_1" });
        return { session: engine.getSession(s.id) };
      },
      renameSession: async ({ session_id, title }) => ({
        session: engine.updateSession(session_id, (cur) => ({ ...cur, title })),
      }),
      deleteSession: async ({ session_id }) => {
        engine.deleteSession(session_id);
        return { ok: true };
      },
      forkSession: async () => {
        throw new Error("not implemented in minimal demo");
      },
      rewindSession: async ({ session_id }) => ({ epoch: engine.resetTimelineEpoch(session_id, []) }),
      runSessionAction: async () => ({}),
      getSnapshot: async ({ session_id, max_turns }) => engine.getSnapshot(session_id, max_turns),
      getTimeline: async (p) => engine.getTimeline(p),
      watchSession: ({ session_id, max_turns }, ctx) => engine.watchSession(session_id, max_turns, ctx.signal),
      send: async ({ session_id, client_msg_id, parts }) =>
        engine.deduplicateSend(session_id, client_msg_id, async () => {
          const seq = engine.allocateTurnSeq(session_id);
          const turnId = `turn_${seq}`;
          const now = new Date().toISOString();
          engine.upsertTurn(session_id, {
            id: turnId,
            stable_id: turnId,
            seq,
            status: "completed",
            started_at: now,
            ended_at: now,
            items: [
              { id: `u_${seq}`, stable_id: `u_${seq}`, seq: 0, type: "user", client_msg_id, parts },
              {
                id: `m_${seq}`,
                stable_id: `m_${seq}`,
                seq: 1,
                type: "message",
                parts: [{ type: "text", text: "Hello over MeshCall!" }],
              },
            ],
          });
          return { outcome: "started", turn_id: turnId, item_id: `u_${seq}` };
        }),
      cancelQueued: async () => ({ ok: true }),
      promoteQueued: async () => ({ outcome: "started", turn_id: "t", item_id: "i" }),
      interrupt: async () => ({ ok: true }),
      setSelections: async ({ session_id }) => ({ selections: engine.getSession(session_id).selections }),
      runCommand: async () => ({}),
      interact: async ({ session_id, interaction_id }) => {
        engine.closeInteraction(session_id, interaction_id);
        return { resolved: true };
      },
      getCommands: async ({ session_id }) => ({ commands: engine.getCommands(session_id) }),
      getSlots: async ({ session_id, kinds }) => ({ slots: engine.getSlots(session_id, kinds) }),
      watchSlots: ({ session_id, kinds }, ctx) => engine.watchSlots(session_id, kinds, ctx.signal),
      getSlot: async ({ session_id, slot_id, max_turns }) => engine.getSlotSnapshot(session_id, slot_id, max_turns),
      watchSlot: ({ session_id, slot_id, max_turns }, ctx) =>
        engine.watchSlot(session_id, slot_id, max_turns, ctx.signal),
    });

    hostMesh.mount(agentsSvc, sessionsSvc, { instanceId: "devbox-1" });
    const serving = await hostMesh.startServing();

    const clientMesh = new Mesh(routerEndpoint);
    const client = connectMeshCall(clientMesh, { instance: "devbox-1" });

    const { session } = await client.createSession({ title: "MeshCall Showcase" });
    const watchAbort = new AbortController();
    let view: ClientSessionView | undefined;

    const watchDone = (async () => {
      for await (const ev of client.watchSession({ session_id: session.id }, { signal: watchAbort.signal })) {
        view = applyWatchEvent(view, ev);
        if ((view?.turns.length ?? 0) >= 1) {
          watchAbort.abort();
        }
      }
    })();

    await client.send({
      session_id: session.id,
      client_msg_id: "cmsg_1",
      parts: [{ type: "text", text: "Ping AAP!" }],
    });

    await watchDone;
    console.log("MeshCall AAP showcase succeeded:", {
      sessionId: view?.session.id,
      turns: view?.turns.length,
      reply: view?.turns[0]?.items[1],
    });

    await client.close();
    await serving.close();
    await hostMesh.close();
  } finally {
    await router.close();
  }
}

function defaultCaps() {
  return {
    send: cap(true, true),
    steer: cap(false),
    queue: cap(true, false, "session_idle"),
    interrupt: cap(true, false, "no_active_turn"),
    rename: cap(true, true),
    delete: cap(true, true),
    fork: cap(false),
    rewind: cap(true, true),
    set_selections: cap(true, true),
    run_command: cap(false),
    input_image: cap(false),
    input_audio: cap(false),
    input_file: cap(true, true),
  };
}

void main();
