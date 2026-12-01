# 架构设计与核心机制

**Anywhere Agent Protocol（AAP）** 面向跨进程、跨终端的现代 AI Agent 应用场景，定义了一套将 Agent 运行时与上层交互客户端解耦的会话协议。

本文阐述 AAP 要解决的核心工程问题、系统分层架构、核心机制的设计原理与实现效果，以及它与业界已有的 **ACP（Agent Client Protocol v1 / v2）** 之间的机制对照与桥接方式。

---

## 1. 设计目标与工程问题

当一个编程或通用 Agent 只在单个本地编辑器窗口内作为子进程运行时，类似 LSP（Language Server Protocol）的本地双向 JSON-RPC 管道与传统 SSE 逐字符增量流（Token Delta Chunks）足以完成基本交互。但当同一个 Agent 会话需要同时面向桌面工作台、Web、移动设备、CLI 和自动化编排器服务时，系统会面临四个具体的工程挑战：

1. **会话生命周期长于单次连接**：用户在工作站启动一次耗时数十分钟的任务后，可能合上客户端窗口、经历移动网络切换或改用手机继续查看与审批。会话状态和待处理的权限请求必须独立于单条客户端连接存在。
2. **弱网背压与超长历史首屏延迟**：在逐字符 Token Delta 模型下，客户端必须严格按序拼接每一个分片，一旦慢速网络发生积压就只能无限排队；而包含数百轮工具调用的历史会话若依赖从头回放事件流，首屏打开时间会随对话长度线性增长。
3. **多端同时在线时的并发一致性**：桌面端与手机端同时订阅同一会话，且后台持续刷新 Token 用量与运行指标时，用户的权限审批、配置调整与排队操作需要无需手动加锁即可确定性收敛。
4. **异构 Agent 原生能力的统一呈现**：Codex、Claude Code 及各类自定义 Agent 拥有截然不同的模型档位级联规则、项目级斜杠命令、子代理拓扑、计划审阅与持续目标（Goal）工作流，客户端需要一套声明式原语来表达这些原生能力，而非在各端界面按厂商名称硬编码判断。

---

## 2. 系统分层架构

AAP 将一次完整的 Agent 会话拆分为职责正交的四层：

```mermaid
flowchart TB
  Clients["客户端状态与界面层<br/>Desktop Workbench · Web · iOS / Android · CLI · 编排器"]

  subgraph Protocol["AAP 逻辑协议与会话引擎层（aap/0.1）"]
    Models["Agents & Context · Session & CapabilityState · Snapshot & 2D Timeline<br/>Selections · Commands · Stateful Interactions · Polymorphic Slots"]
  end

  subgraph Transports["可插拔传输绑定层"]
    BuiltIn["内置传输绑定<br/>stdio (NDJSON) · WebSocket (6 类复用帧) · Streamable HTTP / SSE"]
    Mesh["分布式路由与跨语言传输层：MeshCall<br/>aap.v1.Agents / aap.v1.Sessions · 定向实例路由 · Noise_IK E2EE 隧道"]
  end

  subgraph Runtimes["Agent 运行时与协议适配层"]
    Native["原生实现 AAP 的 Agent"]
    Direct["主力 Agent 原生协议适配器<br/>Codex · Claude Code · ..."]
    AcpBridge["通用 ACP 兼容适配器<br/>@anywhere-labs/aap-adapter-acp (ACP v2 / v1 自动协商)"]
  end

  Clients <--> Protocol
  Protocol <--> BuiltIn
  Protocol <--> Mesh
  BuiltIn <--> Runtimes
  Mesh <--> Runtimes
```

---

## 3. 核心机制设计：为什么这样设计、如何运作、实现什么效果

### 3.1 首帧快照 + 整项状态投影 + 背压折叠队列

- **为什么这样设计**：传统的逐字符 Token Delta 流要求传输通道不丢不漏地按序交付每一个中间分片，客户端也必须维护复杂的拼接状态机；在移动弱网下，积压的历史字符分片会拖慢整个实时通道。
- **机制如何运作**：
  - 所有 `watch*` 订阅建立后的**第 1 帧固定返回当前完整快照**（如 `Snapshot`），消除「先查接口再订流」之间的竞态缝隙；
  - 运行期推送的 `turn_upsert`、`item_upsert`、`slot_summary_upsert` 始终携带该实体当前的**完整状态**，客户端归约器（`applyWatchEvent`）只需按 `id` 覆盖并按 `seq` 排序；
  - 当底层管道或 WebSocket 出现写背压时，服务端的 `SubscriptionCoalescingOutbox` 直接在待发队列中按 `(turn_id, item.id)` 等主键用新帧原地替换未发出的旧帧。
- **实现的效果**：客户端归约函数满足幂等性与交换律；断网重连或中途新加入的设备在首帧即可对齐最新状态；慢网络客户端在恢复时直接跳到最新段落，内存占用有严格上界。

### 3.2 二维单调时间线（`epoch` + `seq`）与三重身份分离

- **为什么这样设计**：一方面，长会话首屏只能加载尾部有限轮次；另一方面，许多底层 Agent 在流式输出期间尚未确定持久化消息 UUID，直到落盘时才分配最终 ID——如果此时直接修改渲染主键，会导致前端列表组件销毁重挂载与滚动位置跳动。
- **机制如何运作**：
  - 时间线使用连续性令牌 `epoch` 与二维严格递增序号 `(turn.seq, item.seq)` 组织。`Snapshot` 仅返回尾部 `max_turns` 轮次，向上翻页调用 `sessions.get_timeline({ before_turn_seq, max_turns })` 获取有界切片；发生 `rewind` 截断历史时切换新的 `epoch`；
  - 标识符按职责一分为三：**`id`** 作为当前 `epoch` 内恒定不变的渲染与协议操作主键；**`stable_id`** 作为跨重启持久锚点，允许流式结束落盘后再通过 `item_upsert` 晚绑定补填；**`client_msg_id`** 作为发送端短期幂等与本地乐观气泡对齐键。
- **实现的效果**：无论会话累积多少轮历史，首屏快照耗时始终恒定；发送消息时本地乐观气泡无闪烁过渡为正式条目；晚绑定持久 ID 全程不触发 UI 组件重挂载。

### 3.3 状态化 `Interactions` 与无锁并发仲裁

- **为什么这样设计**：在 LSP / ACP 式的双向 JSON-RPC 管道中，权限请求是 Agent 发往单一客户端连接的一次阻塞调用——连接一旦断开或用户换用手机查看，审批就会悬空；同时在多端共管且后台高频刷新用量指标的场景下，一次性审批与常驻控制栏需要各自具备确定性的并发收敛机制。
- **机制如何运作**：
  - 工具审批、澄清提问、计划审阅、外部 OAuth 登录与运行中目标控制条（如 Goal）全部作为状态数据投影在 `Snapshot.interactions` 中，通过 `button`、`text_input`、`form`、`open_url` 四种原子动作结构描述，由任一客户端经一元方法 `sessions.interact` 响应；
  - 一次性门控为每轮请求分配全新的 `interaction.id`，首个有效响应原子关闭该交互，并发晚到的请求收到良性的 `interaction_closed`；常驻控制挂件采用目标态幂等更新。
- **实现的效果**：任何时刻新连接或重连的客户端都能立即读取并处理正在等待的审批；多台设备同时在线操作时无需分布式锁或版本号重试即可保持一致。

### 3.4 二级多态 `Slots` 与待决交互自动冒泡

- **为什么这样设计**：现代编码 Agent 会并发派发多个子代理（Subagent）、维护数千字的结构化计划（Plan）并输出长任务日志。若全部塞入主会话快照，既拖慢首屏传输，又容易让折叠子代理里的审批卡点被忽略。
- **机制如何运作**：二级内容建模为 `timeline`、`document`、`checklist`、`log` 四种判别联合 `Slot`。主快照仅下发轻量 `SlotSummary`，用户点开抽屉时再按需调用 `get_slot` / `watch_slot`；一旦子 `Slot` 内部产生 `blocking: true` 的 `Interaction`，引擎自动附带 `slot_id` 将其同步冒泡至父会话的 `Snapshot.interactions` 并将槽位摘要标为 `"waiting_interaction"`。
- **实现的效果**：主会话保持极简高速加载，同时用户在主界面即可一站式响应所有后台子代理的权限或提问请求。

### 3.5 动态 `CapabilityState`、级联 `Selections`、双模 `Commands` 与新建前上下文预取

- **为什么这样设计**：可用操作会随会话状态（空闲 vs 运行中）和所选模型（是否支持多模态输入、具备哪些推理档位）实时联动，且用户在新建会话选定项目目录（`cwd`）时就需要立即看到该项目下的专属命令与模型选项。
- **机制如何运作**：
  - 新建会话前通过无状态的 `agents.inspect_context({ cwd, draft_selections })` 预取目录上下文；
  - 服务端实时计算每个动作的 `CapabilityState { supported, available, reason }`；
  - `Selections` 分离控件形态（`single / multi / toggle`）与语义角色（`model / mode / permission / effort ...`），在 `set_selections` 时由服务端统一完成级联重算；
  - `Commands` 显式区分 `execution: "turn"`（生成对话轮次）与 `"action"`（调用 `run_command` 执行即时动作）。
- **实现的效果**：客户端界面完全由服务端下发的能力与声明式结构驱动，新增 Agent 或新增模型特性时客户端零硬编码改动即可适配。

---

## 4. 与 ACP（v1 / v2）的机制对照与生态互通

[Agent Client Protocol（ACP）](https://agentclientprotocol.com) 是面向本地编辑器与 Agent 子进程互操作的已知标准协议。AAP 针对跨进程与多终端协同场景做了不同的机制选择，并通过 [`@anywhere-labs/aap-adapter-acp`](../adapters/acp/README.md) 实现对 ACP v2 与 ACP v1 生态的自动桥接：

| 机制维度 | ACP（v1 及 v2 Preview） | AAP（v0.1） | `@anywhere-labs/aap-adapter-acp` 桥接方式 |
| --- | --- | --- | --- |
| **通信方向** | 双向 JSON-RPC（含 `Agent → Client` 阻塞回调） | 客户端单向发起（Unary + Server Stream） | 适配器在本地挂起 ACP 反向请求 Promise，投影为 AAP `Interaction` 并在收到 `interact` 后回写 |
| **连接与发现** | 连接级有状态 `initialize` 握手 | 无状态 `agents.get_agents` / `inspect_context` + `watch_agents` | 适配器启动时优先协商 ACP v2，遇 v1 Agent 自动无缝回退至 v1 驱动 |
| **流式输出与重连** | 细粒度 `agent_message_chunk` 增量流；恢复历史依赖从头回放 | 首帧 `Snapshot` + 按 `id` 整项替换 `item_upsert` | 适配器在内存累加器中聚合增量分片，向外输出完整条目快照与背压折叠帧 |
| **时间线与分页** | 全量回放事件流归约 | `epoch` + `(turn.seq, item.seq)` + `get_timeline` 有界切片 | 适配器水合回放流后存入 `AapSessionEngine`，向客户端提供恒定体积的尾部快照与分页 |
| **条目身份** | 单一消息 ID（部分实现回放时重新生成） | `id`（渲染主键）+ `stable_id`（晚绑定持久锚点）+ `client_msg_id`（发送幂等） | 回放 ID 不稳定时自动轮换 `epoch`；流式结束收到原生 ID 时补填 `stable_id` |
| **配置与命令** | 平面 `configOptions` / 旧版 `modes`；会话内异步推送命令名 | 双层 `Selections`（级联重算）+ 区分 `turn / action` 的 `Commands` + 建前预取 | 将 `configOptions` 与旧版 `modes` 统一映射为语义化 `Selections`，同步映射可用斜杠命令 |
| **子代理与计划** | 子代理通知与扁平计划步骤更新 | 四类多态懒加载 `Slots` + 子槽位审批自动冒泡 | 将 ACP `plan / plan_update / plan_removed` 与子代理会话映射为 `checklist`、`document` 与 `timeline` 槽位 |
| **文件与媒体引用** | 支持在消息块中内联 Base64 图像字节 | 传递宿主文件系统路径 `path` 与文件元信息 | 客户端传本地 `path`，适配器在同机按需读取文件字节转换为 ACP 所需输入块 |

---

## 5. 延伸阅读

- [AAP 逻辑协议规范 v0.1](../spec/v0.1/protocol.md)
- [状态机与通信不变量 v0.1](../spec/v0.1/invariants.md)
- [传输层绑定规范 v0.1](../spec/v0.1/transports.md)
- [SDK 与接入实战指南](guide.md)
