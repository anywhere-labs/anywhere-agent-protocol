# AAP 已复现的问题

验证基线为 `44101b7`。以下复现使用仓库的 TypeScript SDK、参考 Agent 或模拟 Codex RPC。

| 编号 | 现象 | 缺陷归属 | 现有协议依据 |
| --- | --- | --- | --- |
| 1 | 并发重试重复发送消息 | TypeScript SDK 的会话引擎 | 发送幂等要求同一条消息只接纳一次 |
| 2 | 合并积压事件后显示旧状态 | TypeScript SDK 的 `stdio` / WebSocket 发送队列 | 合并后的事件应收敛到服务端快照 |
| 3 | Codex 重试创建出两个会话 | Codex 适配器 | `sessions.create` 支持按 `client_request_id` 幂等重试 |
| 4 | 订阅结束时丢掉删除通知 | TypeScript SDK 的 `stdio` / WebSocket 发送队列 | 删除会话应通知订阅方，删除事件应保持发送顺序 |
| 5 | 已取消的信号触发异常 | TypeScript SDK 的进程内订阅 API | 复现发生在引擎接收 `AbortSignal` 时 |

## 协议文字需要补清的边界

- **发送仍在接纳时收到重试。** 不变量第 5 条规定重复调用只产生一条 `UserItem`，去重条文主要描述已有接纳结果的情况。可以明确同键请求重叠时也只接纳一次。各语言 SDK 可自行选择如何共享接纳结果。[不变量第 5 条](../spec/v0.1/invariants.md#5-用户输入即时接纳发送幂等与统一回显)
- **整轮和单条更新交错。** 传输绑定列出各类事件的合并键，并要求合并后得到最新状态。可以明确整轮更新也能覆盖轮内条目，合并必须保留原始顺序下的归约结果，尤其在跨越整轮更新、快照或删除事件时。[传输绑定第 1.3 节](../spec/v0.1/transports.md#13-慢消费者背压与按主键折叠缓冲coalescing-outbox)

## 1. 并发重试会重复发送消息

第一次 `sessions.send` 等到底层确认接纳后才写入结果缓存。相同 `client_msg_id` 的重试如果先到，两次都会调用底层。模拟 Codex RPC 收到了两次 `turn/start`，快照里有两条带相同消息 ID 的用户输入。用 MeshCall 0.5.0 本地 Router 对照时，普通路由只执行一次，`Noise_IK` 隧道执行了两次。

候选修法是在执行前按会话和消息 ID 登记正在处理的发送，让同键请求等待同一个接纳结果。成功后沿用现有的有界结果缓存。测试应在第一条请求等待底层响应时发起重试，并检查底层只执行一次。

[发送去重实现](../packages/aap-ts/src/engine.ts) · [协议不变量](../spec/v0.1/invariants.md)

## 2. 合并积压事件会把新状态放到旧位置

发送队列用新帧覆盖旧帧原来的位置。若原序列是「消息 A → 整轮包含 A → 消息 B」，客户端会收到「消息 B → 整轮包含 A」，最后显示 A。在模拟 Codex 的 `stdio` 对照测试中，整轮完成事件也被挪到了较早的位置，随后到达的旧工具事件又把工具显示为执行中。

候选修法是从队列里删掉同键旧帧，把新帧追加到队尾。对整轮更新和单条更新交错的两种顺序做回归，等积压清空后把客户端状态与服务端快照比对。该队列由 `stdio` 和 AAP WebSocket 共用。

[发送队列](../packages/aap-ts/src/transports/frames.ts) · [客户端归约](../packages/aap-ts/src/reducer.ts)

## 3. Codex 重试新建会话会创建多个线程

协议允许用 `client_request_id` 重试 `sessions.create`。用模拟 Codex RPC 先后执行两次相同请求，收到了两次 `thread/start`，客户端拿到两个不同的会话 ID。两次请求可以先后完成，无需触发并发竞态。

[会话生命周期规范](../spec/v0.1/protocol.md) · [Codex 适配器](../adapters/codex/src/adapter.ts)

## 4. 订阅结束时可能丢掉删除通知

用真实 `stdio` 绑定阻塞正在写出的首帧，再让参考 Agent 先发 `load_upsert`、再发 `session_deleted` 并关闭订阅。客户端收到 `snapshot → load_upsert → end`，归约后的 `deleted` 仍是 `false`，服务端已删掉会话。代码在来源流结束后尝试排空发送队列。如果第一次写入仍有背压，代码会继续发送 `end` 并丢掉剩余待发帧。

[发送队列与结束帧](../packages/aap-ts/src/transports/frames.ts) · [引擎删除会话](../packages/aap-ts/src/engine.ts)

## 5. 已取消的信号会使引擎订阅抛出异常

直接调用 `AapSessionEngine` 的四个 `watch*` 方法并传入 `AbortSignal.abort()`，四个入口均抛出 `ReferenceError`。队列构造时同步关闭，清理回调随即访问还在初始化的变量。应覆盖信号在订阅前就已取消，以及订阅建立后才取消的场景。

[引擎订阅队列](../packages/aap-ts/src/engine.ts)
