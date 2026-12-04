# @anywhere-labs/aap-adapter-claude

First-party native AAP adapter for Claude Code, driven through the Claude Agent SDK (not ACP).

- Sessions, timeline, tool calls, permission and question interactions, plan approval
- Send / queue / steer / interrupt, fork, rewind (conversation and files), rename, delete
- Model, effort and permission-mode selections

```ts
import { ClaudeAgentAdapter } from "@anywhere-labs/aap-adapter-claude";
```

The `aap-adapter-claude` binary serves the adapter over MeshCall.

Source and tests: <https://github.com/anywhere-labs/anywhere-agent-protocol> (`adapters/claude`).
