# 文档目录

| 想了解 | 文档 |
| --- | --- |
| 设计动机、分层、主要机制，以及与 ACP v1/v2 的对比 | [设计说明](protocol-overview.md) |
| 如何编写客户端、使用 `AapSessionEngine`、选择传输层 | [SDK 使用指南](guide.md) |
| 数据结构、25 个方法、流事件与错误码 | [协议规范 v0.1](../spec/v0.1/protocol.md) |
| 服务端、适配器与客户端需要满足的 8 条不变量 | [不变量 v0.1](../spec/v0.1/invariants.md) |
| `stdio`、`WebSocket`、`HTTP + SSE` 与 `MeshCall` 的帧格式 | [传输绑定 v0.1](../spec/v0.1/transports.md) |
| 机器可读的 JSON Schema（Draft 2020-12） | [`spec/v0.1/schema.json`](../spec/v0.1/schema.json) |
| TypeScript 包 `@anywhere-labs/aap` 的模块说明 | [`packages/aap-ts/README.md`](../packages/aap-ts/README.md) |
| ACP v2 / v1 适配器的协商与映射方式 | [`adapters/acp/README.md`](../adapters/acp/README.md) |
| Claude Code、Codex、Antigravity 适配器及共同约定 | [`adapters/README.md`](../adapters/README.md) · [`claude`](../adapters/claude/README.md) · [`codex`](../adapters/codex/README.md) · [`agy`](../adapters/agy/README.md) |
| 运行 MeshCall 示例或一致性测试 | [`examples/meshcall/README.md`](../examples/meshcall/README.md) · [`conformance/README.md`](../conformance/README.md) |
| 仓库目录约定与编码 Agent 工作指南 | [`AGENTS.md`](../AGENTS.md) |

当前协议版本为 `0.1`。JSON Schema 由 [`packages/aap-ts/src/schema.ts`](../packages/aap-ts/src/schema.ts) 生成，`yarn verify` 会检查两者是否一致。
