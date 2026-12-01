# AAP v0.1 状态机与通信不变量（Invariants）

所有原生 AAP Agent、Adapter 与客户端 SDK 实现必须满足以下硬性不变量，`conformance/` 测试集将逐条做黑盒校验。

---

## 不变量 1：无反向请求（Zero Reverse RPCs）

- Agent/Adapter **绝不**向客户端发起阻塞式请求。
- 一切需要外部决策或输入的阻塞点（权限审批、澄清提问、计划确认、OAuth 登录）必须投影为 `Snapshot.interactions` 中的条目并通过 `watch` 广播，由任一在线客户端通过 Unary `sessions.interact` 解除。
- 客户端断开重连、或者换另一台新设备连接同一会话时，拉取 `get_snapshot` 必须能看到仍在等待的 `Interaction` 并正常完成操作。

---

## 不变量 2：整项幂等替换，无流式 Delta（Whole Replacement Only）

- `turn_upsert`、`item_upsert`、`queued_upsert`、`interactions_upsert`、`slot_summary_upsert` 以及 `document/checklist/log` 型 `Slot` 更新均携带该实体的**当前完整最新态**。
- 客户端状态归约必须是可交换、幂等的：
  - `Turn` 集合按 `turn.id` 覆盖，按 `turn.seq` 升序排列；
  - 单个 `Turn` 内的 `items` 按 `item.id` 覆盖，按 `item.seq` 升序排列。
- 即使 Adapter 因 16–50ms 节流合批或并行工具调用导致 `item.seq = 2` 的帧先于 `item.seq = 1` 到达，客户端排序后的结果也必须与 `Snapshot` 完全一致。

---

## 不变量 3：无 `revision` 版本锁（Zero Optimistic-Lock Revisions）

- 协议内任何对象均不维护 `revision` / `expected_revision`。
- **一次性门控交互**（如 `permission`、`question`、`plan_review`）：
  - 每个待决请求拥有全局唯一 `interaction.id`；
  - 首个到达的合法 `sessions.interact` 立即生效并将该条目移出活跃列表（或终结），后续对同一 `interaction.id` 的重复或并发调用返回 `interaction_closed`（良性竞态，不视为系统故障）；
  - 若打回修改后再次发起审阅，**必须生成全新的 `interaction.id`**，绝不复用旧 ID。
- **持续控制挂件与配置项**（如 `goal` 控制条、`set_selections`）：
  - 动作采用**幂等目标态（Desired State / Last-Write-Wins）**——对已暂停的目标再次调 `pause` 直接成功，编辑内容以最后到达者为准，后台计量指标刷新绝不导致用户按钮操作报冲突失败。

---

## 不变量 4：`epoch` 连续性承诺与 ID 不改名铁律

1. **同 `epoch` 内主键不可变**：在同一个 `epoch` 内，一旦某个 `turn.id` 或 `item.id` 被发出，它的 `id` 与 `seq` **绝不允许修改**。
2. **晚绑定持久 ID 只能补填 `stable_id`**：若底层 Agent 在流式结束落盘时才产生原生持久 ID，Adapter 必须保持原 `id` 不变，仅通过一帧 `item_upsert` / `turn_upsert` 将原生持久 ID 填入 `stable_id`，严禁中途改 `id` 导致前端消息裂变。
3. **`epoch` 何时保持、何时轮换**：
   - 具备持久稳定 ID 的后端（原生 AAP Agent、Codex、Claude 等）在进程休眠重启后**应保持 `epoch` 不变**；
   - 发生 `rewind` 截断历史、外部破坏性改写历史、或无持久 ID 的后端重启重新回放水合时，**必须切换新 `epoch`**，并在活跃 `watch` 流上直接推送一帧完整的新 `snapshot` 事件。
4. **简单客户端零 `epoch` 负担，分页严格受 `max_turns` 约束**：
   - `sessions.watch`（及 `watch_slot`）建立后的**第 1 帧固定必发完整当前快照**（`snapshot` / `slot_snapshot`），消灭「先查快照再订流」的竞态窗口；
   - 不维护离线持久缓存且不向上翻页的轻量客户端，只需在收到 `snapshot` 事件时整份替换内存状态即可，无需编写额外的 `epoch` 比对逻辑；
   - 调用 `sessions.get_timeline({ session_id, slot_id?, epoch?, before_turn_seq?, max_turns })` 拉取更早历史时，服务端**必须保证返回 `turns.length <= max_turns`**（若传了 `before_turn_seq` 则所有返回项均满足 `turn.seq < before_turn_seq`），并在 `epoch` 不一致时返回 `epoch_mismatch` 供客户端重刷当前快照。

---

## 不变量 5：用户消息「接纳即返回」与多端即时可见

1. **非阻塞接纳回执**：`sessions.send` 在确认消息已启动新 `Turn`（`started`）、已插入当前 `Turn`（`steered`）或已入队（`queued`）后必须**立即返回**，严禁阻塞等待模型生成完毕。
2. **`client_msg_id` 短期幂等**：同一会话在运行期收到相同 `client_msg_id` 的重试请求时，必须直接返回首次接纳的 `SendResult`，绝不重复向底层模型提交两次输入。
3. **用户消息立即进 `Turn` 广播**：一旦消息开始执行（含从 `queued` 出队转正时），Adapter 必须立即将 `Item(type: "user", client_msg_id, ...)` 放入对应 `Turn` 并向所有 `watch` 订阅端广播——屏蔽底层 Agent「回显 vs 不回显用户消息」的方言差异，且吞掉底层的重复回显以防出现双份气泡。
4. **无需落盘 `client_msg_id`**：`client_msg_id` 仅服务于发送瞬间的重试幂等与本地乐观气泡无闪烁过渡，Adapter 无需将其持久化到磁盘。

---

## 不变量 6：子槽位审批自动冒泡（Slot Interaction Bubbling）

- 当某个子 `Slot`（如后台运行的 `subagent`）内部产生需要处理的 `Interaction` 时，该 `Interaction` **必须携带对应的 `slot_id` 同步出现在主会话 `Snapshot.interactions` 及主会话 `watch` 流的 `interactions_upsert` 中**，同时将该 `SlotSummary.status` 置为 `"waiting_interaction"`。
- 客户端在主会话界面即可直接调用 `sessions.interact` 处理该请求，无需先打开所有子 `Slot` 抽屉排查卡点。

---

## 不变量 7：传输取消与业务中断严格隔离

- **传输层取消**（`stdio/WS` 发送 `{ t: "cancel", id }`、关闭 `SSE` 请求、断开连接、MeshCall 流取消）：仅取消该次查询或退订该观察流并释放服务端监听句柄，**绝不中断**正在后台运行的 `Turn` 或 `Slot`。
- **业务层中断**：唯有显式调用 `sessions.interrupt({ session_id, slot_id? })` 才会停止正在执行的 Agent 任务。

---

## 不变量 8：严禁传输内联 Base64 二进制，一律传递文件系统路径

- 所有 `ContentPart`（`file_ref`、`attachment`）均只允许携带文件系统路径 `path`，协议层禁止出现任何内联 Base64 文件内容字段。
- 若底层被适配的旧协议（如部分 ACP Agent 的图片块）要求传入文件内容字节，由运行在 Agent 同机上的 Adapter 自行读取 `path` 转换，绝不向 AAP 客户端或网络流暴露 Base64 大载荷。
