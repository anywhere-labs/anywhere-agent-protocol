# AAP 协议规范目录

本目录定义 **Anywhere Agent Protocol（AAP）** 的跨语言逻辑协议规范、状态机不变量、传输层绑定与机器可读 JSON Schema。规范中的所有状态机语义与数据结构均独立于具体编程语言和底层传输框架。

## v0.1 规范文档

| 文档 | 内容说明 |
| --- | --- |
| **[逻辑协议规范 (`v0.1/protocol.md`)](v0.1/protocol.md)** | 前向兼容规则、标量约定、Agent 发现与认证、会话模型、动态有效能力、快照与二维时间线、三类标识符规范、内容块、五大声明式原语、25 个标准方法契约及错误码定义 |
| **[状态机与通信不变量 (`v0.1/invariants.md`)](v0.1/invariants.md)** | 所有服务端、适配器与客户端实现必须满足的 8 条规范性不变量及其黑盒验证标准 |
| **[传输层绑定规范 (`v0.1/transports.md`)](v0.1/transports.md)** | `stdio`（NDJSON）、`WebSocket`、`Streamable HTTP / SSE` 与 `MeshCall` 的帧结构、取消传播、背压折叠、状态码映射与端到端加密约定 |
| **[机器可读 Schema (`v0.1/schema.json`)](v0.1/schema.json)** | 由 `@anywhere-labs/aap` 单一真源自动导出的 JSON Schema（Draft 2020-12），通过 `yarn verify` 强制校验零漂移 |
