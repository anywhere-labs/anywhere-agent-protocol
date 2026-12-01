# Anywhere Agent Protocol (AAP)

**一套轻量、纯粹、传输层无关的 Agent 会话业务协议** —— 聚焦会话生命周期、状态投影、流式输出与交互控制，配套常见传输层实现（`stdio`、`WebSocket`、`Streamable HTTP / SSE`）、官方推荐的 [MeshCall](https://github.com/t4wefan/meshcall) 传输层绑定样例，以及各家主力 Agent 原生协议适配器。

> 当前仓库处于 **v0.1 架构与规范初始化阶段**，先私有孵化至协议形态稳定后再开源发布。

---

## 为什么做 AAP

相比偏重「本地 IDE ↔ 单 Agent 子进程、原始 JSON-RPC 事件流灌输」的协议（如 ACP），AAP 的核心定位同样保持**极简克制**，但在业务模型上面向现代多端与并发场景重新设计：

1. **只做纯粹的轻量业务协议**：严格收口在 Agent 会话与交互本身，不捆绑终端、文件系统、云盘、房间、账号或重型平台杂项。
2. **状态投影优于原始事件归约**：以 **`Snapshot(timeline_epoch)` + 幂等增量 Upsert + 按轮分页（`before_seq`）+ 子任务 `Slot` 按需拉取** 取代全量事件重放归约，断线重连、弱网首屏与多客户端并发附着天然一致。
3. **传输层完全解耦，开箱即用**：核心协议不绑定任何 RPC 框架，内置 `stdio`（本地子进程）、`WebSocket`、`Streamable HTTP / SSE` 等常见传输层；在需要跨设备路由、多路复用、强类型代码生成与端到端加密（E2EE）时，**推荐使用 MeshCall 作为传输层**（见 [examples/meshcall/README.md](examples/meshcall/README.md)）。
4. **原生私有协议适配 + ACP 兼容桥**：支持直接适配头部 Agent（Claude Code、Codex 等）私有协议以无损保留原生能力与活跃会话接力，同时内置通用 ACP 兼容适配器零成本覆盖长尾 Agent 生态。

---

## 目录结构

| 目录 | 说明 |
| --- | --- |
| [`spec/`](spec/README.md) | 传输无关的 AAP 协议规范、状态机不变量与跨语言测试向量 |
| [`packages/`](packages/README.md) | 核心协议 Schema、Client/Server SDK 与内置常见传输层（`stdio`、`WebSocket`、`Streamable HTTP`） |
| [`adapters/`](adapters/README.md) | Agent 协议适配器（`claude`、`codex` 原生适配器，及 `acp` 通用兼容桥） |
| [`examples/`](examples/README.md) | 最小可运行示例（本地 `stdio`/`WebSocket` 示例，以及推荐的 `meshcall/` 传输层示例） |
| [`conformance/`](conformance/README.md) | 跨适配器行为一致性测试套件与脱敏协议录制回放样本 |
| [`docs/`](docs/protocol-overview.md) | 设计背景、分层架构与核心原语总览 |

---

## 如何运行与开发

当前仓库刚完成骨架与 v0.1 设计基线初始化，SDK 与传输层包将按以下工程约定逐步落地：

- **TypeScript 子包**：使用 `yarn` 管理依赖与构建（不提交 `yarn.lock`）。
- **Python 子包**：使用 `uv` 管理虚拟环境、依赖与测试（`uv run pytest`，不提交 `uv.lock`）。
- **Headless 优先**：所有协议测试、一致性回放与传输层集成测试均可在无图形界面环境直接运行。
- **MeshCall 示例**：运行 `examples/meshcall/` 时使用 `MESHCALL_STRICT=1` 校验强类型服务契约。

---

## 注意事项

- **保持核心协议克制**：不要把设备管理、终端 PTY、云存储、认证体系等外围平台能力塞进 AAP 核心规范。
- **保持传输无关性**：`spec/` 与核心协议包不得强依赖 MeshCall 或任何特定后端；任何适配器和传输层都应能独立运行。
- **适配器不落盘正文**：适配器只负责将底层 Agent 的会话与事件投影为 AAP 模型，不在适配器内持久化完整对话正文。
- **仓库卫生**：不提交 `yarn.lock` / `uv.lock` / `.env` / 任何真实凭据或本机绝对路径。

---

## 已实现与规划功能列表

- [x] 仓库骨架、协作规范（`AGENTS.md`）与 v0.1 轻量协议架构基线（[docs/protocol-overview.md](docs/protocol-overview.md)）
- [ ] `spec/`：AAP v0.1 核心业务原语规范（能力协商、`Snapshot(epoch)`、幂等 `Upsert`、`Interaction`、`Slot`）
- [ ] `packages/`：TypeScript & Python 核心 SDK 与常见传输层（`stdio`、`WebSocket`、`Streamable HTTP / SSE`）
- [ ] `examples/`：`stdio` / `WebSocket` 最小回环示例与推荐的 `meshcall/` 传输层完整样例
- [ ] `conformance/`：传输无关一致性测试套件与录制回放夹具
- [ ] `adapters/acp`：通用 ACP（v2 / v1）兼容适配器
- [ ] `adapters/codex` & `adapters/claude`：头部 Agent 原生私有协议适配器

---

## 相关文档索引

- [架构总览与设计原则](docs/protocol-overview.md)
- [Agent 协作与工程规范](AGENTS.md)
- [协议规范目录](spec/README.md)
- [核心 SDK 与传输层目录](packages/README.md)
- [Agent 适配器目录](adapters/README.md)
- [传输层示例目录](examples/README.md) · [推荐：MeshCall 传输层样例](examples/meshcall/README.md)
- [一致性测试与回放目录](conformance/README.md)
