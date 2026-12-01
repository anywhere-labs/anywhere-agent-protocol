# Anywhere Agent Protocol 文档

选择要完成的任务或查阅的主题，打开对应文档。

| 目标 | 文档 |
| --- | --- |
| 理解设计目标、分层架构、核心机制原理及与 ACP v1/v2 的对照 | [架构设计与核心机制](protocol-overview.md) |
| 接入客户端状态归约器、使用 `AapSessionEngine` 或配置传输层 | [SDK 与接入实战指南](guide.md) |
| 查阅全部数据结构、25 个方法契约、流事件与双层错误模型 | [AAP 逻辑协议规范 v0.1](../spec/v0.1/protocol.md) |
| 核对服务端、适配器与客户端实现的 8 条状态机保证 | [状态机与通信不变量 v0.1](../spec/v0.1/invariants.md) |
| 查看 `stdio`、`WebSocket`、`HTTP + SSE` 与 `MeshCall` 帧级绑定 | [传输层绑定规范 v0.1](../spec/v0.1/transports.md) |
| 获取自动导出的机器可读 JSON Schema（Draft 2020-12） | [`spec/v0.1/schema.json`](../spec/v0.1/schema.json) |
| 查看 TypeScript 核心包 `@anywhere-labs/aap` 的模块与接口说明 | [`packages/aap-ts/README.md`](../packages/aap-ts/README.md) |
| 查看 ACP v2 / v1 双驱动适配器的协商与状态映射机制 | [`adapters/acp/README.md`](../adapters/acp/README.md) |
| 运行 MeshCall 传输绑定示例或四传输层一致性测试 | [`examples/meshcall/README.md`](../examples/meshcall/README.md) · [`conformance/README.md`](../conformance/README.md) |
| 查阅仓库目录约定与编码 Agent 开发指南 | [`AGENTS.md`](../AGENTS.md) |

当前协议版本为 `0.1`，机器可读 Schema 以 [`packages/aap-ts/src/schema.ts`](../packages/aap-ts/src/schema.ts) 为单一真源并通过 `yarn verify` 校验一致性。
