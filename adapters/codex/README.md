# @anywhere-labs/aap-adapter-codex

First-party native AAP adapter for Codex, driven through the `codex app-server` JSON-RPC protocol (not ACP).

- Threads are sessions: the session id is the Codex thread id, so sessions started by the Codex CLI or app show up and their history replays
- Send / queue / steer / interrupt, fork, rename, delete
- Command and file-change approvals become AAP interactions
- Model, effort and permission-mode selections, applied per turn
- `sessions.create` retries with the same `client_request_id` reuse the original thread. The adapter retains up to 128 recent request records in memory, plus any requests still in progress.

```ts
import { CodexAdapter } from "@anywhere-labs/aap-adapter-codex";

const adapter = await CodexAdapter.connect({ defaultCwd: process.cwd() });
```

The `aap-adapter-codex` binary serves the adapter over MeshCall. Requires the `codex` CLI on `PATH`.

Source and tests: <https://github.com/anywhere-labs/anywhere-agent-protocol> (`adapters/codex`).
