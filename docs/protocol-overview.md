# AAP v0.1 架构总览与设计原则

## 1. 定位：轻量业务协议，而非全能平台

**Anywhere Agent Protocol (AAP)** 对标 ACP（Agent Client Protocol）的职责边界——它只定义 **客户端（UI / CLI / 编排器）与 Agent 运行时之间的会话与交互协议**。

AAP **刻意不做**以下事情：
- 不内置终端（PTY）、文件系统浏览、Git 管理、端口预览或网盘；
- 不绑定账号体系、设备注册中心或特定云端控制面；
- 不把上层应用的工作台编排、组织权限或计费塞进协议核心。

如果上层产品需要设备管理、多端加密路由或云盘，应由上层平台或独立伴生服务承担，而不污染 AAP 本身。

---

## 2. 总体分层架构

```mermaid
flowchart TB
  Client["消费端（Web / Desktop / Mobile / CLI / 编排器）"]

  subgraph Core["AAP 轻量业务协议层（传输无关）"]
    Proto["Capabilities · Sessions · Snapshot(epoch)<br/>Turn / Item(seq) · Interactions · Slots · Config"]
  end

  subgraph Transports["可插拔传输层"]
    Common["内置常见传输层<br/>stdio (NDJSON) · WebSocket · Streamable HTTP/SSE"]
    MeshCall["推荐传输层：MeshCall<br/>强类型生成 · 多路复用 · 多边缘路由 · Noise_IK E2EE"]
  end

  subgraph Agents["Agent 接入层"]
    Native["原生实现 AAP 的 Agent"]
    Prop["头部 Agent 原生适配器<br/>Claude Code · Codex · ..."]
    ACP["通用 ACP 兼容适配器<br/>ACP v2 / v1 Bridge"]
  end

  Client <--> Core
  Core <--> Common
  Core <--> MeshCall
  Common <--> Agents
  MeshCall <--> Agents
```

---

## 3. 为什么比 ACP 更清晰、更有潜力

1. **面向状态投影，而不是只吐原始事件流**
   - ACP（尤其是冷加载历史）倾向于把整段历史事件流重新灌给客户端，消费端必须自己维护复杂的归约状态机；多客户端同时看同一个会话时，断点续传与状态对齐非常脆弱。
   - AAP 对外暴露的是可直接渲染的收敛状态：**`Snapshot(timeline_epoch)` + 按轮对齐的 `before_seq` 向上分页 + 幂等 `watch` 增量 Upsert**。任何客户端随时接入、断线重连或切屏，都能拿到自洽的一帧。
2. **Subagent / 后台任务按需 `Slot` 懒加载**
   - 主快照只携带子任务/子 Agent 的轻量摘要槽位（状态、标题、计数），客户端真正点开时再按需订阅对应 `Slot` 的明细流，避免嵌套子会话把主链路和移动端首屏撑爆。
3. **原生支持多端并发与交互仲裁**
   - `start_turn` 自带客户端幂等键（`client_msg_id`）；
   - `Interaction`（权限审批、表单提问等）天然支持多客户端同时观察、「先答生效、其余同步收敛」，不再假设 1:1 独占连接。
4. **原生私有协议适配器，保留热接力与完整能力**
   - 走 ACP 桥往往导致头部 Agent 的新特性滞后、字段塞进非标 `_meta`，且无法附着到终端里正在运行的原生会话；
   - AAP 允许为头部 Agent 编写原生私有协议适配器（同时用通用 ACP 适配器覆盖长尾生态），在不阉割原生体验的前提下向上暴露一致的 AAP 语义。

---

## 4. 核心业务原语（v0.1 草案）

| 域 | 核心原语 | 说明 |
| --- | --- | --- |
| **发现与能力** | `initialize` / `capabilities` | 协商协议版本，声明会话能力（`steer`、`fork`、`rewind`、附件模态、配置项等），禁止按 Agent 名称写死分支 |
| **会话列表** | `sessions.list` / `sessions.watch_list` | 返回轻量会话元信息列表与增量变更，支持与外部原生会话同步 |
| **快照与分页** | `sessions.get_snapshot` | 返回 `meta`、`load` 状态、`timeline_epoch`、按整 `Turn` 对齐的 `Turn[] / Item(seq)`、`interactions` 与 `slots` 摘要；支持带 `epoch + before_seq` 向上分页 |
| **实时订阅** | `sessions.watch` | 推送订阅时刻之后的幂等 Upsert（`turn_upsert`、`item_upsert`、`slot_upsert`、`interactions_upsert`、`meta_upsert`、`snapshot_required`）；`epoch` 变化或掉线直接重拉快照 |
| **子槽位按需查看** | `sessions.get_slot_snapshot` / `sessions.watch_slot` | 按需读取与订阅单个 subagent 或后台任务的详细 Timeline |
| **对话与控制** | `start_turn`、`steer_turn`、`interrupt_turn`、`answer_interaction`、`fork_turn`、`rewind_turn`、`set_config` | 幂等发送、运行中插话、打断、审批/提问回答、分叉、回退与模型/模式切换 |

---

## 5. 传输层映射原则

AAP 的业务语义不依赖于底层通道形态：

- **`stdio`（NDJSON）**：适合本地 CLI / IDE 直接拉起单个 Agent 或适配器子进程，零网络依赖。
- **`WebSocket`**：适合浏览器、移动端或轻量后台服务通过单条长连接完成请求响应与实时订阅复用。
- **`Streamable HTTP / SSE`**：适合无状态 Web 网关、Webhook 或简单 HTTP 客户端接入（Query/Command 走 POST，订阅走 SSE）。
- **[MeshCall](https://github.com/t4wefan/meshcall)（推荐）**：当需要跨语言强类型客户端代码生成（TS / Python / Go / Swift / Kotlin）、内置信用流控、多边缘 Router 跨网路由与 `Noise_IK` 端到端加密隧道时，直接将 AAP 原语映射为强类型 `@service` 与流式方法即可，零额外胶水层（见 [examples/meshcall/README.md](../examples/meshcall/README.md)）。
