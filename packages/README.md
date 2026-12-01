# `packages/` — 核心 SDK 与内置传输层

## `@anywhere-labs/aap`（[`packages/aap-ts/`](aap-ts/package.json)）

TypeScript 核心实现与 Schema 单一真源：

- [`src/schema.ts`](aap-ts/src/schema.ts)：完整 Zod v4 Schema、TypeScript 类型与动态 `CapabilityState` 辅助工具（由 [`src/export-schema.ts`](aap-ts/src/export-schema.ts) 自动导出 [`spec/v0.1/schema.json`](../spec/v0.1/schema.json)）。
- [`src/reducer.ts`](aap-ts/src/reducer.ts)：客户端纯函数状态归约器（`applyWatchEvent`、`mergeTimelineSlice`、`applySlotWatchEvent`、`applySessionsWatchEvent`、`resolveItemRenderKey`）。
- [`src/engine.ts`](aap-ts/src/engine.ts)：服务端/Adapter 侧内存状态投影与多订阅分发引擎 `AapSessionEngine`（内置 `max_turns` 边界裁剪、`client_msg_id` 短期幂等去重、子 `Slot` 交互自动冒泡与首答原子关闭）。
- 内置常见传输层：
  - [`src/transports/frames.ts`](aap-ts/src/transports/frames.ts)：5 帧多路复用信封（`req / sub / cancel / res / ev / end`）与背压按 `id` 折叠发送缓冲；
  - [`src/transports/stdio.ts`](aap-ts/src/transports/stdio.ts)：NDJSON 双向流（`serveStdio` / `connectStdio`）；
  - [`src/transports/ws.ts`](aap-ts/src/transports/ws.ts)：WebSocket 服务与客户端（`serveWebSocket` / `connectWebSocket`）；
  - [`src/transports/http-sse.ts`](aap-ts/src/transports/http-sse.ts)：Streamable HTTP POST + 周期 `: ping` 心跳保活 SSE（`serveHttpSse` / `connectHttpSse`）。
- 推荐高阶传输层子入口 `@anywhere-labs/aap/meshcall`（[`src/meshcall.ts`](aap-ts/src/meshcall.ts)）：`@service("aap.v1.Agents")` 与 `@service("aap.v1.Sessions")` 强类型绑定（`MESHCALL_STRICT=1`）。
