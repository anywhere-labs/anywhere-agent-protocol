# `@anywhere-labs/aap-adapter-acp`

将遵循 **Agent Client Protocol（ACP v2 与 ACP v1）** 的 Agent 进程无损接入 **Anywhere Agent Protocol（AAP v0.1）** 的通用适配器。

## 核心架构与映射机制

- **ACP v2 / v1 双驱动自动协商**：`AcpAgentAdapter.connect()` 默认优先以 `protocolVersion: 2` 发起 `initialize` 握手，命中时启用 [`AcpV2Driver`](src/v2-driver.ts)（支持 `session/resume({ replayFrom: { type: "start" } })`、异步 `session/prompt` 接纳回执与 `state_update`）；若对端返回 `protocolVersion: 1` 或不识别 v2 握手结构，自动回退至 [`AcpV1Driver`](src/v1-driver.ts)（支持 `session/load`、将阻塞式 `session/prompt` 封装为非阻塞 AAP `send`、兼容 `_session/steering` 与旧版 `modes`）。
- **反向阻塞调用转单向 `Interactions`**：拦截 ACP Agent 发起的 `session/request_permission` 与 `elicitation/create`（支持结构化表单模式与外部 URL 授权模式），将其投影为 `Snapshot.interactions` 条目并挂起底层 JSON-RPC Promise；任一在线 AAP 客户端调用 `sessions.interact` 后即向底层回写响应，并发次优调用收到标准的 `interaction_closed`。
- **增量分片收敛为整项替换**：在适配器内存累加器中合并 ACP 的 `agent_message_chunk`、`agent_thought_chunk` 与 `tool_call_update`，向 AAP 客户端输出按 `item.id` 覆盖的完整 `item_upsert`；当底层在轮次末尾提供稳定 `messageId` 时，通过 `stable_id` 晚绑定补填而不修改 `item.id`。
- **多态 `Slots` 与子代理冒泡**：将 ACP 的 `plan` / `plan_update`（步骤数组与 Markdown 正文）及 `plan_removed`、子代理会话映射为 AAP 的 `checklist`、`document` 与 `timeline` 型 `Slots`；子代理内部发起的权限请求自动附带 `slot_id` 冒泡至父会话。
- **本地路径按需转码**：当 AAP 客户端传入 `{ type: "attachment", path }` 而底层 ACP Agent 要求图像内容块时，由同机运行的适配器在本地读取文件转换，不在 AAP 通道中传输 Base64。

## 使用示例

```typescript
import { serveWebSocket } from "@anywhere-labs/aap";
import { AcpAgentAdapter, AcpJsonRpcConnection } from "@anywhere-labs/aap-adapter-acp";

const rpc = AcpJsonRpcConnection.spawn("claude-code-acp", []);
const adapter = await AcpAgentAdapter.connect(rpc, {
  agentId: "claude-acp",
  agentTitle: "Claude (via ACP)",
  preferredVersion: "auto",
});

const server = await serveWebSocket(adapter, { port: 8788 });
console.log(`AAP endpoint listening at ${server.url} (ACP v${adapter.negotiatedProtocolVersion})`);
```

## 构建与测试

```bash
yarn --cwd adapters/acp build
yarn --cwd adapters/acp test
```
