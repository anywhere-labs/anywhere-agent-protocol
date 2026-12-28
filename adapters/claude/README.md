# @anywhere-labs/aap-adapter-claude

First-party native AAP adapter for Claude Code, driven through the Claude Agent SDK (not ACP).

- Sessions, timeline, tool calls, permission and question interactions, plan approval
- Send / queue / steer / interrupt, fork, rewind (conversation and files), rename, delete
- Model, effort and permission-mode selections

New sessions and drafts share user, project and local Claude settings. The SDK's `default` model remains selectable. When no effort is configured, Claude chooses the level. Multi-key updates validate effort against the requested model before changing the live session.

Conversation rewind requires at least one retained turn. A request to drop every turn is rejected before any files change. A files-only rewind can still restore the first checkpoint.

Idle Claude processes close after `idleCloseMs` (default 10 minutes) when no foreground turn, queued message, or active non-ambient background task is running. While background shell commands or background subagents are still active in the live process, the adapter keeps the process open up to a bounded fallback cap (`maxBackgroundIdleMs`, default 6 hours) so orphaned tasks cannot pin a process indefinitely, and restarts a fresh `idleCloseMs` countdown once all background tasks finish. Active in-process background work is also surfaced on `Session.ext["aap/background_active"] = true` (and removed once work finishes or the process disconnects/closes) without changing foreground `status` or `updated_at`.

```ts
import { ClaudeAgentAdapter } from "@anywhere-labs/aap-adapter-claude";
```

The `aap-adapter-claude` binary serves the adapter over MeshCall.

Source and tests: <https://github.com/anywhere-labs/anywhere-agent-protocol> (`adapters/claude`).
