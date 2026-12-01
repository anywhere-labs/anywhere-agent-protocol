# `spec/` — AAP 协议规范

本目录存放与具体语言和传输层无关的 **Anywhere Agent Protocol (AAP)** 规范文档、状态机不变量说明以及跨语言一致的测试向量。

规划内容：
- `v0.1/protocol.md`：核心数据结构（`SessionMeta`、`Snapshot`、`Turn`、`TimelineItem`、`Interaction`、`Slot`、`Capabilities`）与方法语义。
- `v0.1/invariants.md`：`timeline_epoch` 单调性、`seq` 边界、幂等键去重与多端 `Interaction` 首答仲裁规则。
- `v0.1/transports.md`：协议原语在 `stdio`、`WebSocket`、`Streamable HTTP / SSE` 与 `MeshCall` 上的标准映射约定。
