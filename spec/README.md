# 协议规范（`spec/`）

**Anywhere Agent Protocol（AAP）** 的规范文档与 JSON Schema。规范中的数据结构和状态机语义不依赖具体编程语言或传输框架。

## v0.1

| 文档 | 内容 |
| --- | --- |
| **[协议规范（`v0.1/protocol.md`）](v0.1/protocol.md)** | 兼容性规则、标量约定、Agent 发现与认证、会话模型、能力、快照与时间线、标识符、内容块、配置项 / 命令 / 交互 / Slot、25 个方法与错误码 |
| **[不变量（`v0.1/invariants.md`）](v0.1/invariants.md)** | 服务端、适配器与客户端需要满足的 8 条不变量及其验证方式 |
| **[传输绑定（`v0.1/transports.md`）](v0.1/transports.md)** | `stdio`（NDJSON）、`WebSocket`、`HTTP + SSE` 与 `MeshCall` 的帧格式、取消、背压、状态码映射和端到端加密 |
| **[JSON Schema（`v0.1/schema.json`）](v0.1/schema.json)** | 由 `@anywhere-labs/aap` 的源码导出（Draft 2020-12），`yarn verify` 会检查是否与源码一致 |
