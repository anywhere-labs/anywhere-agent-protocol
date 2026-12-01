# `@anywhere-labs/aap`

Anywhere Agent Protocol（AAP）v0.1 的 TypeScript 核心 SDK，同时作为协议 JSON Schema（[`spec/v0.1/schema.json`](../../spec/v0.1/schema.json)）的单一代码真源。

## 导出入口

- **`@anywhere-labs/aap`**：协议数据结构与 Zod Schema、结构化错误 `AapError`、统一客户端 `AapClient`、服务端接口 `AapHandler`、客户端纯函数状态归约器、服务端会话投影引擎 `AapSessionEngine`，以及 `stdio`、`WebSocket`、`Streamable HTTP / SSE` 三种内置传输绑定。
- **`@anywhere-labs/aap/meshcall`**：基于 [MeshCall](https://github.com/t4wefan/meshcall) 的强类型定向服务（`aap.v1.Agents`、`aap.v1.Sessions`）与客户端封装 `connectMeshCall`（需安装可选依赖 `meshcall >= 0.5.0`）。

## 模块结构

| 源文件 | 职责说明 |
| --- | --- |
| [`src/schema.ts`](src/schema.ts) | AAP v0.1 全部数据模型、请求/响应与流事件的 Zod v4 定义及 `CapabilityState` 辅助函数 `cap()` |
| [`src/export-schema.ts`](src/export-schema.ts) | 从 `src/schema.ts` 生成 Draft 2020-12 格式的 `spec/v0.1/schema.json` 并支持 `--check` 零漂移校验 |
| [`src/errors.ts`](src/errors.ts) | 10 类标准 `RpcErrorCode` 与 `AapError` 序列化/反序列化 |
| [`src/protocol.ts`](src/protocol.ts) | 25 个标准方法的常量表 `AAP_METHODS`、服务端接口 `AapHandler`、分发器与客户端 `AapClient` |
| [`src/reducer.ts`](src/reducer.ts) | 客户端无副作用归约函数：`applyWatchEvent`、`mergeTimelineSlice`、`applySlotWatchEvent`、`applySessionsWatchEvent`、`applyAgentsWatchEvent`、`resolveItemRenderKey` |
| [`src/engine.ts`](src/engine.ts) | 服务端与适配器通用的内存状态引擎 `AapSessionEngine`（负责 `max_turns` 裁剪、单调 `seq` 分配、`client_msg_id` 短期幂等、子槽位交互冒泡与多订阅广播） |
| [`src/transports/frames.ts`](src/transports/frames.ts) | 6 类逻辑帧多路复用信封（`req / sub / cancel / res / ev / end`）与慢消费者按主键折叠缓冲队列 |
| [`src/transports/stdio.ts`](src/transports/stdio.ts) | NDJSON 标准输入输出传输绑定（`serveStdio` / `connectStdio`） |
| [`src/transports/ws.ts`](src/transports/ws.ts) | WebSocket 多路复用传输绑定（`serveWebSocket` / `connectWebSocket`） |
| [`src/transports/http-sse.ts`](src/transports/http-sse.ts) | Streamable HTTP POST 与带周期 `: ping` 心跳的 SSE 传输绑定（`serveHttpSse` / `connectHttpSse`） |
| [`src/meshcall.ts`](src/meshcall.ts) | MeshCall 服务定义与客户端适配（通过 `MESHCALL_STRICT=1` 静态质量检查） |

## 构建与检查

```bash
yarn --cwd packages/aap-ts build
yarn --cwd packages/aap-ts schema:check
yarn --cwd packages/aap-ts test
```
