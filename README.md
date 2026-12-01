# Anywhere Agent Protocol (AAP)

**一套轻量、纯粹、传输层无关的 Agent 会话业务协议** —— 对标 ACP 的轻量职责边界，以「纯单向调用 + 幂等状态投影 + 声明式交互原语」取代「双向 JSON-RPC + 增量事件流归约」，配套常见传输层实现（`stdio`、`WebSocket`、`Streamable HTTP / SSE`）、官方推荐的 [MeshCall](https://github.com/t4wefan/meshcall) 传输层绑定样例，以及各家主力 Agent 原生协议适配器。

> 当前仓库处于 **v0.1 规范定稿与 SDK 起步阶段**（私有孵化，稳定后开源）。完整规范见 [`spec/v0.1/protocol.md`](spec/v0.1/protocol.md)。

---

## 核心特性与设计哲学

1. **三无铁律：No Reverse RPCs · No Streaming Deltas · No Revisions**
   - **零反向 RPC**：仅保留 `Client → Agent` 的 Unary 调用与 `Agent → Client` 的单向状态流，天然打通多端同时在线、断线重连恢复与无状态 HTTP/SSE 网关穿透。
   - **整项幂等替换（无字符级 Delta）**：流式输出直接按 `id` 整项覆盖（`item_upsert`），客户端零拼接状态机，弱网背压时传输层可自动按 `id` 折叠合并。
   - **零 `revision` 乐观锁**：一次性审批/提问靠唯一 `interaction.id` 首答生效，持续控制条与配置项靠幂等目标态直接生效，彻底杜绝后台指标刷新引发的假冲突。
2. **五大正交业务原语（一页纸覆盖完整现代 Agent 界面）**
   - **`Timeline`**：`epoch`（连续性承诺）+ `(turn.seq, item.seq)` 二维严格递增序号 + 明确分工的 `id / stable_id? / client_msg_id?`，兼顾稳定缓存、晚绑定 ID 与大历史尾部秒开。
   - **`Slots`**：多态懒加载二级容器（承载 `subagent` 子会话、`plan / artifact` 长文档、`checklist / log` 任务流），主快照只挂轻量摘要，点开按需订阅。
   - **`Selections`**：`kind(single/multi/toggle) + role` 双层声明式常驻控制栏（模型、模式、权限、推理强度、开关），服务端级联重算，建会话前即可按 `cwd` 无状态预取。
   - **`Commands`**：建会话前可按 `cwd` 预取的斜杠命令与技能目录，显式区分 `turn`（对话/Skill 模板）与 `action`（即时系统动作 `run_command`）。
   - **`Interactions`**：声明式活跃交互控件（有限原子动作 `button / text_input / form / open_url` + `blocking` 标记），不伪造统一工作流即可无损承载各家原生审批、提问、Plan 审阅与 Goal 控制栏，支持子槽位自动冒泡。
3. **传输层完全解耦 + 推荐 MeshCall 高阶绑定**
   - 内置开箱即用的 `stdio`（NDJSON）、`WebSocket`（共用 5 帧多路复用取消信封）与 `Streamable HTTP / SSE`（带周期心跳）；
   - 跨进程、跨公网多端路由、强类型客户端代码生成与 `Noise_IK` 端到端加密场景，推荐使用 **MeshCall** 传输层（见 [`examples/meshcall/`](examples/meshcall/README.md)）。
4. **原生私有协议直连 + 通用 ACP 桥双轨并存**
   - 主力头部 Agent（Claude Code、Codex 等）直连私有协议，无损保留原生能力与本地活跃 CLI 会话热接力；长尾生态通过 `adapters/acp` 一份代码零成本覆盖。

---

## 目录结构

| 目录 | 说明 |
| --- | --- |
| [`spec/`](spec/README.md) | AAP v0.1 完整协议规范（[`protocol.md`](spec/v0.1/protocol.md)、[`invariants.md`](spec/v0.1/invariants.md)、[`transports.md`](spec/v0.1/transports.md)） |
| [`packages/`](packages/README.md) | 核心协议 Schema、Client/Server SDK 与内置常见传输层（`stdio`、`WebSocket`、`Streamable HTTP`） |
| [`adapters/`](adapters/README.md) | Agent 协议适配器（`claude`、`codex` 原生适配器，及 `acp` 通用兼容桥） |
| [`examples/`](examples/README.md) | 最小可运行示例（本地 `stdio`/`WebSocket` 示例，以及推荐的 [`meshcall/`](examples/meshcall/README.md) 传输层样例） |
| [`conformance/`](conformance/README.md) | 传输无关的一致性测试套件与脱敏协议录制回放样本 |
| [`docs/`](docs/protocol-overview.md) | 架构总览、设计背景与 **AAP vs ACP 完整对比** |

---

## 如何运行与开发

当前已完成 v0.1 规范定稿，各代码包按以下工程约定推进：

- **TypeScript 子包**：使用 `yarn` 管理依赖、类型检查与测试（不提交 `yarn.lock`）。
- **Python 子包**：使用 `uv` 管理环境与运行测试（`uv run pytest`，不提交 `uv.lock`）。
- **Headless 兼容**：全部单元测试、传输层回环与 `conformance/` 录制回放均支持无图形界面环境直接运行。
- **MeshCall 严格契约检查**：运行或修改 `examples/meshcall/` 及 MeshCall 绑定时开启 `MESHCALL_STRICT=1`。

---

## 注意事项

- **守住轻量协议边界**：不在 AAP 内耦合终端 PTY、文件管理器、云盘、设备注册或账号鉴权。
- **如实承载，不造假状态机**：适配器只将底层原生能力投影为 AAP 声明式原语，不在本地落库伪造底层不支持的工作流。
- **适配器零正文持久化**：不在适配器层落盘保存完整对话消息正文，也不持久化短生命周期的 `client_msg_id`。
- **仓库卫生**：严禁提交 Lockfile、`.env`、凭据或本机真实敏感路径。

---

## 已实现与规划功能列表

- [x] 仓库骨架与协作规范（[`AGENTS.md`](AGENTS.md)）
- [x] 架构总览与 AAP vs ACP 全维度对比（[`docs/protocol-overview.md`](docs/protocol-overview.md)）
- [x] `spec/v0.1` 协议核心规范、状态机不变量与四类传输层绑定规范（[`spec/v0.1/`](spec/README.md)）
- [ ] `packages/aap-ts` & `packages/aap-py`：核心类型/Schema 与 `stdio` / `WebSocket` / `Streamable HTTP` 传输实现
- [ ] `examples/`：`stdio` / `WebSocket` 最小回环示例与 `examples/meshcall/` 推荐传输层完整样例
- [ ] `conformance/`：传输无关一致性黑盒测试集与录制回放夹具
- [ ] `adapters/acp`：通用 ACP（v2 / v1）兼容适配器
- [ ] `adapters/codex` & `adapters/claude`：主力 Agent 原生私有协议适配器

---

## 相关文档索引

- [架构总览与 AAP vs ACP 对比](docs/protocol-overview.md)
- [AAP v0.1 业务协议规范](spec/v0.1/protocol.md)
- [AAP v0.1 状态机与通信不变量](spec/v0.1/invariants.md)
- [AAP v0.1 传输层映射规范（stdio / WS / HTTP+SSE / MeshCall）](spec/v0.1/transports.md)
- [Agent 协作与工程规范](AGENTS.md)
