# Anywhere Agent Protocol

**English** · [简体中文](./README.md)

**Anywhere Agent Protocol (AAP)** is a session protocol and multi-transport runtime toolkit for coding and general-purpose AI agents.

When an agent session serves desktop workbenches, web apps, mobile devices, CLIs, and orchestrators simultaneously, the session outlives any single network connection: a user may start a long-running task on a workstation and approve tool permissions from a phone, clients may reconnect across unstable networks or HTTP reverse proxies, and different agents expose distinct model options, project commands, subagents, and planning workflows.

AAP addresses these requirements through **session state projection, declarative interaction primitives, and transport decoupling**:

- **Snapshot-First State Projection** — Sessions exist as durable state independent of individual client connections. Subscribing via `sessions.watch` immediately yields a complete current `Snapshot` as frame 1, followed by self-contained latest entity states (`turn_upsert`, `item_upsert`) keyed by `id`. Because every update carries the complete state of its entity, clients reduce streams with commutative pure functions, recover cleanly across reconnects or device handoffs without replaying historical streams from scratch, and allow backpressured transports to coalesce queued updates in place by entity ID.
- **Stateful Interactions & Lock-Free Arbitration** — Tool approvals, clarifying questions, plan reviews, external OAuth flows, and ongoing controllers (such as Goal bars) are modeled directly in `Snapshot.interactions` using four atomic action shapes (`button`, `text_input`, `form`, `open_url`) and resolved via `sessions.interact`. One-shot gating prompts allocate a fresh `interaction.id` per round where the first valid responder wins atomically; ongoing controllers apply desired-state updates. Reconnecting or newly joined devices immediately see pending prompts, and concurrent multi-device actions stay conflict-free even while background usage metrics update continuously.
- **Bounded 2D Timeline & Tri-Role Identity** — Timelines are ordered by a continuity token `epoch` and strictly increasing 2D coordinates `(turn.seq, item.seq)`, separating the in-epoch primary key `id`, the cross-restart persistent anchor `stable_id`, and the sender idempotency key `client_msg_id`. `Snapshot` carries only the trailing `max_turns` turns while older history is paged on demand via `sessions.get_timeline`—delivering constant first-screen load latency on thousand-turn sessions, flicker-free optimistic send reconciliation, and late-bound persistent ID population without UI remounts.
- **Polymorphic Slots & Interaction Bubbling** — Subagent timelines (`timeline`), plans and artifacts (`document`), step checklists (`checklist`), and task logs (`log`) live in secondary `Slot` containers. The main snapshot carries lightweight `SlotSummary` entries so heavy payloads are fetched or watched only when expanded; if a background subagent raises a blocking prompt, that `Interaction` bubbles up to the parent session tagged with `slot_id` so hidden subtasks never stall silently.
- **Capability-Driven Declarative Primitives** — Both before session creation (`agents.inspect_context`) and throughout a session, the server computes real-time `CapabilityState { supported, available, reason }` flags alongside two-tier `Selections` (control `kind` × semantic `role`) and dual-mode `Commands` (`turn` vs. immediate `action`). Cascading updates (such as recalculating effort levels and modality support when switching models) happen server-side, allowing clients to render each agent's native workflow without provider-specific branching.
- **Pluggable Transports & MeshCall E2EE Routing** — The same `AapHandler` and `AapClient` run unchanged over subprocess `stdio` (NDJSON), `WebSocket`, proxy-friendly `Streamable HTTP / SSE`, and [MeshCall](https://github.com/t4wefan/meshcall) (providing typed cross-language client generation, targeted multi-workstation routing, and `Noise_IK` end-to-end encrypted tunnels), paired with `@anywhere-labs/aap-adapter-acp` for automatic ACP v2 and ACP v1 bridging.

---

## Installation & Workspace Setup

This repository uses a TypeScript workspace (Node.js 20+ and Yarn) containing the core SDK, ACP adapter, conformance suite, and runnable examples:

```bash
git clone https://github.com/anywhere-labs/anywhere-agent-protocol.git
cd anywhere-agent-protocol

yarn install
yarn verify
yarn test
```

Workspace packages:

| Package | Path | Description |
| --- | --- | --- |
| `@anywhere-labs/aap` | [`packages/aap-ts/`](packages/aap-ts/README.md) | Zod schemas, pure client state reducers, `AapSessionEngine`, and built-in transports |
| `@anywhere-labs/aap/meshcall` | [`packages/aap-ts/src/meshcall.ts`](packages/aap-ts/src/meshcall.ts) | Typed MeshCall services (`aap.v1.Agents`, `aap.v1.Sessions`) and client wrapper |
| `@anywhere-labs/aap-adapter-acp` | [`adapters/acp/`](adapters/acp/README.md) | Dual-driver adapter with automatic negotiation across ACP v2 and ACP v1 agents |

---

## Quick Start

### 1. Serve Sessions and Reduce Live State Streams

`AapSessionEngine` handles tail turn slicing, monotonic `(turn.seq, item.seq)` assignment, `client_msg_id` send deduplication, child-slot interaction bubbling, and multi-subscriber fan-out. Any `AapHandler` can be exposed over `stdio`, `WebSocket`, or `HTTP + SSE`:

```typescript
import {
  applyWatchEvent,
  connectWebSocket,
  serveWebSocket,
  type ClientSessionView,
} from "@anywhere-labs/aap";

// 1. Start a WebSocket server (the same handler works with serveStdio and serveHttpSse)
const server = await serveWebSocket(myAgentHandler, { port: 8787 });

// 2. Connect a client and watch the session (frame 1 is always a full current Snapshot)
const client = await connectWebSocket(server.url);
const { session } = await client.createSession({ cwd: "/workspace/app", title: "Refactor auth" });

let view: ClientSessionView | undefined;
const abort = new AbortController();

const watching = (async () => {
  for await (const event of client.watchSession({ session_id: session.id, max_turns: 20 }, { signal: abort.signal })) {
    view = applyWatchEvent(view, event);
  }
})();

// 3. Submit input: resolves immediately upon acceptance while watchSession streams updates
await client.send({
  session_id: session.id,
  client_msg_id: "cmsg_01",
  parts: [
    { type: "text", text: "Review error handling in the login flow" },
    { type: "file_ref", path: "/workspace/app/src/auth.ts", start_line: 1, end_line: 80 },
  ],
});
```

### 2. Route Across Processes and Networks with MeshCall (with Optional E2EE)

For cross-language RPC, multi-workstation discovery via an edge Router, or end-to-end encrypted tunnels, mount `createAapMeshServices` onto a MeshCall `Mesh`:

```typescript
import { LocalRouter, Mesh, Router } from "meshcall";
import { connectMeshCall, createAapMeshServices } from "@anywhere-labs/aap/meshcall";

const router = await LocalRouter.start({ port: 8765 });
const endpoint = new Router(router.url);

// Agent host: mount targeted AAP services under a workstation instance ID
const hostMesh = new Mesh(endpoint);
const [agentsService, sessionsService] = createAapMeshServices(myAgentHandler);
hostMesh.mount(agentsService, sessionsService, { instanceId: "workstation-01" });
const serving = await hostMesh.startServing();

// Client: connect to the target instance and use the standard AapClient interface
const clientMesh = new Mesh(endpoint);
const client = connectMeshCall(clientMesh, { instance: "workstation-01" });
const { agents } = await client.getAgents();
```

Run the standalone MeshCall showcase included in this repository:

```bash
yarn --cwd examples/meshcall start
```

### 3. Bridge Existing ACP v2 / v1 Agents

`AcpAgentAdapter` manages an ACP JSON-RPC subprocess pipe, negotiates ACP v2 first with automatic fallback to ACP v1, and projects permission and elicitation requests into stateful AAP `Interactions`:

```typescript
import { serveWebSocket } from "@anywhere-labs/aap";
import { AcpAgentAdapter, AcpJsonRpcConnection } from "@anywhere-labs/aap-adapter-acp";

const rpc = AcpJsonRpcConnection.spawn("my-acp-agent", ["--acp"]);
const adapter = await AcpAgentAdapter.connect(rpc, {
  agentId: "my-acp-agent",
  agentTitle: "My ACP Agent",
});

await serveWebSocket(adapter, { port: 8788 });
```

---

## Repository Layout

| Directory | Contents |
| --- | --- |
| [`spec/`](spec/README.md) | AAP v0.1 logical protocol specification, state-machine invariants, transport bindings, and generated [`schema.json`](spec/v0.1/schema.json) |
| [`packages/aap-ts/`](packages/aap-ts/README.md) | `@anywhere-labs/aap` TypeScript SDK, reducers, `AapSessionEngine`, and four transport bindings |
| [`adapters/acp/`](adapters/acp/README.md) | `@anywhere-labs/aap-adapter-acp` dual-driver adapter for ACP v2 and ACP v1 agents |
| [`examples/meshcall/`](examples/meshcall/README.md) | Runnable end-to-end showcase hosting AAP over MeshCall `LocalRouter` |
| [`conformance/`](conformance/README.md) | Behavioral conformance suite verified across `stdio`, `WebSocket`, `HTTP + SSE`, and `MeshCall (Noise_IK E2EE)` |
| [`docs/`](docs/README.md) | Architecture & core mechanisms design guide and SDK integration cookbook |

---

## Development & Verification

All build checks, schema drift checks, and conformance tests run headlessly:

```bash
# Build all packages and verify spec/v0.1/schema.json matches src/schema.ts
yarn verify

# Regenerate spec/v0.1/schema.json after modifying packages/aap-ts/src/schema.ts
yarn schema:export

# Run unit tests, ACP v2/v1 adapter tests, and 4-transport conformance tests
yarn test

# Run the MeshCall showcase under MESHCALL_STRICT=1
yarn --cwd examples/meshcall start
```

---

## Core Design Conventions

- **Host Filesystem Path References**: Code references (`file_ref`) and multimodal attachments (`attachment`) carry host filesystem `path` strings and file metadata so control frames and state streams maintain predictable, lightweight sizes; co-located agents or adapters read file bytes directly from local paths when needed.
- **Decoupled Stream Lifecycle & Task Execution**: Closing a socket or aborting a `watch` stream releases observer resources for that client while active background turns continue running; stopping agent execution is performed explicitly via `sessions.interrupt`, ensuring tab switches, mobile sleep, or network handoffs never disrupt running work.
- **Single Source of Truth for Session History**: Protocol adapters maintain live in-memory session projections and short-lived send deduplication caches while delegating durable transcript storage to the underlying agent runtime, preventing dual-storage drift and enabling seamless handoff with local CLI sessions.
- **Repository Hygiene**: Lockfiles and `.env` credentials are gitignored; test fixtures and recorded traces use sanitized placeholder paths and tokens.

---

## Implementation Status

| Component | Status | Notes |
| --- | --- | --- |
| `spec/v0.1` Specification & JSON Schema | Complete | 25 methods, 5 declarative primitives, two-tier error model, and JSON Schema 2020-12 export |
| `@anywhere-labs/aap` (TypeScript SDK) | Complete | Runtime validation, `applyWatchEvent` / `mergeTimelineSlice` reducers, `AapSessionEngine` |
| Built-In Transports (`stdio` / `WebSocket` / `HTTP+SSE`) | Complete | 6-frame multiplexing envelope, coalescing outbox, periodic SSE `: ping` heartbeat |
| MeshCall Binding (`@anywhere-labs/aap/meshcall`) | Complete | `MESHCALL_STRICT=1` clean, targeted instances, lossless `aap_code` mapping, `Noise_IK` E2EE verified |
| `@anywhere-labs/aap-adapter-acp` | Complete | ACP v2 / v1 auto-fallback, polymorphic Plan/Subagent `Slots`, child-slot interaction bubbling |
| `conformance` Suite | Complete | Shared black-box assertions executed across all four transports |
| `packages/aap-py` (Python SDK) | Planned | `uv` + Pydantic v2 server/client runtime and cross-language interoperability suite |
| `adapters/codex` · `adapters/claude` | Planned | Direct native protocol adapters for Codex and Claude Code |

---

## Documentation

| Topic | Document |
| --- | --- |
| Core mechanisms, design rationale, layered architecture, and ACP mapping | [Architecture & Core Mechanisms](docs/protocol-overview.md) |
| Client state reduction, building native agents, and configuring E2EE transports | [SDK & Integration Guide](docs/guide.md) |
| Data models, all 25 method contracts, stream events, and error codes | [AAP Logical Protocol Specification v0.1](spec/v0.1/protocol.md) |
| Normative state-machine and communication guarantees | [State-Machine & Communication Invariants v0.1](spec/v0.1/invariants.md) |
| Wire framing for `stdio`, `WebSocket`, `HTTP + SSE`, and `MeshCall` | [Transport Bindings Specification v0.1](spec/v0.1/transports.md) |
| Documentation index and coding-agent guidelines | [Docs Index](docs/README.md) · [AGENTS.md](AGENTS.md) |

---

## License

Released under the [MIT License](LICENSE).
