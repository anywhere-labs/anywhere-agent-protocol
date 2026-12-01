# AAP 架构总览与 ACP 全维度对比

## 1. 共同定位与根本范式代差

**Anywhere Agent Protocol (AAP)** 与 **ACP (Agent Client Protocol v1 / v2)** 共享同一个克制的职责边界：**只做轻量、纯粹的 Agent 会话业务协议**，不捆绑终端（PTY）、文件系统、网盘、房间或云平台账号体系。

两者的根本差异在于底层通信与状态范式：

- **ACP 是「LSP 式本地管道思维」**：假设 `1 个本地客户端 ↔ 1 个 Agent 子进程`，依赖连接级有状态握手、**Agent 反向发 JSON-RPC 请求调 Client**（要权限/提问）、以及吐细粒度增量事件流让客户端自行拼接归约、冷打开从头全量回放。
- **AAP 是「现代多端状态投影思维」**：遵循 **「No Reverse RPCs · No Streaming Deltas · No Revisions」** 三无铁律——纯单向 `Client → Agent` 调用配 `Agent → Client` 幂等状态投影流，天然适配单机子进程、跨网多设备同时在线、断线重连自愈与无状态 HTTP 网关穿透。

---

## 2. 总体分层架构

```mermaid
flowchart TB
  Client["消费端（Web / Desktop / Mobile / CLI / 编排器）"]

  subgraph Core["AAP 轻量业务协议层（传输无关 · 零反向 RPC）"]
    Proto["Auth & Context · Timeline (epoch + turn.seq + item.seq)<br/>Selections · Commands · Interactions · Slots"]
  end

  subgraph Transports["可插拔传输层"]
    Common["内置常见传输层<br/>stdio (NDJSON) · WebSocket (5帧复用信封) · Streamable HTTP/SSE"]
    MeshCall["推荐高阶传输层：MeshCall<br/>多语言强类型生成 · 自动信用流控 · 多边缘路由 · Noise_IK E2EE"]
  end

  subgraph Agents["Agent 接入层（如实投影 · 零正文落盘）"]
    Native["原生实现 AAP 的 Agent"]
    Prop["主力 Agent 原生私有协议适配器<br/>Claude Code · Codex · ..."]
    ACP["通用 ACP 兼容适配器<br/>ACP v2 / v1 Bridge"]
  end

  Client <--> Core
  Core <--> Common
  Core <--> MeshCall
  Common <--> Agents
  MeshCall <--> Agents
```

---

## 3. AAP vs ACP 核心维度逐项对账

| 维度 | ACP（含 v2 Preview） | AAP（v0.1） | AAP 解决的实际痛点 |
| --- | --- | --- | --- |
| **通信方向** | 双向 JSON-RPC（Agent 反向调 Client） | **纯单向 `Client → Agent`（Unary + Server Stream）** | 打通多客户端共管、断线重连恢复与纯 HTTP/SSE 网关穿透 |
| **连接初始化** | 强制连接级有状态 `initialize` 握手锁 | 无状态幂等查询 `agent.info()` / `agent.inspect_context()` | 重连、HTTP 请求与多端接入无需先跑握手状态机 |
| **认证闭环** | 连接握手期认证方法协商 | `agent.info()` 暴露认证态与方式 + `agent.authenticate`，运行中支持 `Interaction` 外部动作门控 | 覆盖「建会话前未登录」与「会话中途授权过期原地恢复」全链路 |
| **时间线与分页** | 增量事件归约；冷加载需 `replayFrom: start` 从头回放 | **`epoch` + `(turn.seq, item.seq)` 严格递增二维坐标** + `before_turn_seq` 分页 | 原生稳定 ID 重启不刷缓存；无持久 ID 后端换 `epoch` 零落盘防错乱；大文件支持只读尾部秒开 |
| **条目身份模型** | 单一可选或必选 `messageId` | 必选渲染主键 **`id`** + 可选跨重启 **`stable_id?`** + 用户输入 **`client_msg_id?`** | 完美解开「流式晚绑定原生 ID 不能中途改主键」与「跨重启 Sidecar 认亲 / 发送乐观气泡无闪烁去重」的矛盾 |
| **流式输出与背压** | 字符级增量 chunk 拼接，丢帧即坏 | **整项幂等替换（`item_upsert`）**，无流式 delta | 客户端零拼接负担；非 MeshCall 传输遇弱网背压可直接按 `item.id` 最新态覆盖折叠 |
| **配置与可选项** | 平面 `configOptions` 通用下拉列表 | **`Selections`**：`kind(single/multi/toggle) + role(model/mode/permission/effort...)` + 风险色 + 紧凑文案 | 前端零硬编码渲染专属胶囊控件；`set_selections` 服务端级联重算；建会话前即可按 `cwd` 无状态预取 |
| **斜杠命令与技能** | 建会话后异步通知命令名，统一当普通文本发 | **`Commands`**：建会话前按 `cwd` 预取，区分 `turn`（对话/Skill）与 `action`（即时动作 `run_command`） | 首条消息即可 `/` 补全项目命令；`/compact`、诊断等系统动作不必伪装成聊天气泡排队 |
| **审批、提问与控制器** | `Elicitation`：Agent 反向阻塞调单个 Client | **声明式 `Interactions`**（`button / text_input / form / open_url` + `blocking`）+ Unary `interact` | 无 `revision` 乐观锁假冲突；一次性门控靠唯一 `id` 首答生效，持续控制条（如 Goal）靠幂等目标态直接承载各家原生交互 |
| **子代理、Plan 与重产物** | Subagent 事件流 / 简单步骤数组 | **多态懒加载 `Slots`**（`timeline` / `document` / `checklist` / `log`） | 主快照只带摘要防撑爆首屏；点开按需订阅子代理对话或长篇 Plan/Artifact；子槽位审批自动带 `slot_id` 冒泡 |
| **请求取消与退订** | JSON-RPC `$/cancelRequest` + 会话 `cancel` | 严格分离**传输取消**与**业务中断（`interrupt`）**：`stdio/WS` 5 帧 `{ t: "cancel", id }`，`SSE` 断流 + 心跳，MeshCall 原生流取消 | 切页/锁屏退订 `watch` 零句柄泄漏，且绝不误杀后台正在运行的 Agent 任务 |
| **生态接入策略** | 头部 Agent 靠第三方桥二次转译，特性滞后且无法接管活跃 CLI 会话 | **原生私有协议 Adapter + 通用 ACP 桥双轨并存** | 主力 Agent 直连私有协议吃满原生能力与活跃会话热接力；长尾生态靠 `adapters/acp` 一份代码通吃 |

---

## 4. 深入阅读

- **完整业务协议定义**：[spec/v0.1/protocol.md](../spec/v0.1/protocol.md)
- **状态机与边界不变量**：[spec/v0.1/invariants.md](../spec/v0.1/invariants.md)
- **传输层帧格式与绑定**：[spec/v0.1/transports.md](../spec/v0.1/transports.md)
