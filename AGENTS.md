# Anywhere Agent Protocol (AAP) — Agent 工作指南

本文件面向在本仓库中协作的编码 Agent。修改任何规范、Schema、SDK 或适配器前请先阅读。

## 定位与边界

**AAP（Anywhere Agent Protocol）是一套轻量、纯粹、传输层无关的 Agent 会话业务协议**——对标 ACP 的轻量职责边界，但采用面向状态直投、多端并发与声明式交互的现代协议模型。

三条核心边界：
1. **只做轻量 Agent 会话业务协议，不做重型平台**：严格收口在 Agent 发现与认证、会话生命周期、时间线投影（`Timeline`）、二级懒加载槽位（`Slots`）、声明式控制栏（`Selections`）、斜杠命令与动作（`Commands`）、以及活跃交互控件（`Interactions`）。**禁止**把终端 PTY、文件系统管理、端口预览、云盘、房间、账号体系或设备配对塞进协议核心。
2. **传输层完全解耦**：`spec/` 与核心协议逻辑不强依赖任何特定 RPC 框架。`stdio`、`WebSocket`、`Streamable HTTP / SSE` 是一等公民的内置常见传输层；[MeshCall](https://github.com/t4wefan/meshcall) 作为官方推荐的高阶传输层绑定与最佳实践样例提供（见 `examples/meshcall/`）。
3. **零业务平台耦合**：本仓库必须能脱离 Agents Anywhere 服务端在本地或内网独立安装、运行与测试。

## 核心设计铁律（Invariants）

1. **三无铁律：No Reverse RPCs · No Streaming Deltas · No Revisions**
   - **无反向 RPC**：永远只有 `Client → Agent` 的 Unary 调用与 `Agent → Client` 的单向状态流推送，彻底消灭 `Agent → Client` 阻塞式反向请求。
   - **无字符级流式 Delta**：所有实时更新一律采用按 `id` 的**整项幂等替换**（`turn_upsert` / `item_upsert` / `slot_upsert` / `interactions_upsert`），客户端无需维护增量拼接状态机，传输层可在背压时按 `id` 自动折叠合并。
   - **无 `revision` 乐观锁**：禁止设计 `revision` / `expected_revision` 版本号机制。一次性门控靠**换新 `interaction.id`** 隔离先后并首答生效；持续控制条（如 Goal）与 `Selections` 靠**幂等目标态（Desired State / Last-Write-Wins）**直接生效。
2. **二维严格递增排序 + 连续性承诺 `epoch` + 三类明确分工的 ID**
   - 时间线顺序由 `turn.seq`（轮间排序与 `before_turn_seq` 分页）与 `item.seq`（轮内条目排序）决定；`seq` 只要求严格递增（`a.seq < b.seq`），禁止假设从 `0` 开始或步长为 `1`（以便大历史文件直接用字节偏移等实现尾部秒开）。
   - `epoch` 承诺 ID 连续性：原生稳定 ID 的 Agent 跨重启保持同一 `epoch`；无持久 ID 的底层重水合或历史回退重写时切换新 `epoch`。
   - `id` 是当前 `epoch` 内唯一且不可改名的渲染与操作主键（协议内一切调用只认 `id`）；可选 `stable_id` 专供跨重启外部持久化关联（支持晚绑定补填）；可选 `client_msg_id` 专供发送端短期幂等与本地乐观气泡对齐（无需落盘）。
3. **声明式容器承载，绝不强行拉平各家工作流**
   - `Selections`、`Commands`、`Interactions`、`Slots` 均采用「有限固定原子结构 + 可选语义 `role`」设计，如实表达各家 Agent 的原生能力与交互步骤，**禁止在 Adapter 中落本地数据库去伪造底层 Agent 本不存在的状态机**。
4. **规范优先与录制回放验证**
   - 修改协议先改 [`spec/v0.1/`](spec/v0.1/protocol.md)，再改 SDK 与适配器；`MESHCALL_STRICT=1` 生成物禁止手改。
   - 适配器不落盘保存完整对话正文；所有适配器行为在 `conformance/` 中以脱敏 JSONL 录制样本做 headless 回归验证。
5. **仓库与工具链约定**
   - 不提交任何 Lockfile（`yarn.lock`、`uv.lock`、`package-lock.json`）或凭据文件（`.env`）。
   - TypeScript 使用 `yarn`；Python 使用 `uv`（默认 `pydantic`、`httpx`、`loguru`）。

## 目录结构

| 目录 | 职责 |
| --- | --- |
| [`spec/`](spec/README.md) | AAP 协议规范（`protocol.md`、`invariants.md`、`transports.md`） |
| [`packages/`](packages/README.md) | 多语言核心 SDK 与常见传输层（`stdio`、`WebSocket`、`Streamable HTTP / SSE`） |
| [`adapters/`](adapters/README.md) | Agent 协议适配器（`codex`、`claude` 原生私有协议适配，及 `acp` 通用兼容桥） |
| [`examples/`](examples/README.md) | 最小可运行示例与推荐的 [`meshcall/`](examples/meshcall/README.md) 传输层样例 |
| [`conformance/`](conformance/README.md) | 传输无关的一致性测试套件与脱敏 JSONL 录制样本 |
| [`docs/`](docs/protocol-overview.md) | 架构设计总览、与 ACP 的对比及演进说明 |
