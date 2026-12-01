# `spec/` — AAP 协议规范

本目录存放与具体编程语言和传输层解耦的 **Anywhere Agent Protocol (AAP)** 规范文档。

## v0.1 规范索引

- **[`v0.1/protocol.md`](v0.1/protocol.md)**：核心业务协议规范（发现与认证、`Session`、`Timeline (epoch + turn.seq + item.seq)`、三类 ID 分工、`ContentPart`、`Selections`、`Commands`、声明式 `Interactions`、多态 `Slots`、完整方法表与错误码）。
- **[`v0.1/invariants.md`](v0.1/invariants.md)**：状态机与通信硬性不变量（三无铁律：无反向 RPC / 无流式 Delta / 无 `revision` 版本锁、用户消息接纳即返回、子槽位审批冒泡、传输取消与业务中断隔离）。
- **[`v0.1/transports.md`](v0.1/transports.md)**：标准传输层映射规范（`stdio` 与 `WebSocket` 5 帧多路复用取消信封、`Streamable HTTP / SSE` 心跳回收、以及推荐的 `MeshCall` 强类型流式与 E2EE 绑定）。
