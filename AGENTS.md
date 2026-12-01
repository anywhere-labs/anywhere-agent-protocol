# Anywhere Agent Protocol (AAP) — Agent 工作指南

本文件面向在本仓库中协作的编码 Agent。阅读完本文件后再开始修改代码或规范。

## 定位与边界

**AAP（Anywhere Agent Protocol）是一套轻量、纯粹、传输层无关的 Agent 会话业务协议**（对标 ACP 的轻量职责，但采用面向状态投影与多端并发的更清晰模型）。

核心边界：
1. **只做 Agent 会话业务协议，不做重型平台**：聚焦能力声明、会话列表、状态快照与分页、轮次（`Turn`）与条目（`Item`）流式更新、交互审批仲裁（`Interaction`）、子任务槽位（`Slot`）与会话控制。**禁止**在本协议核心层塞入终端 PTY、文件系统浏览器、端口预览、云盘、房间、账号/鉴权或设备管理等外围平台功能。
2. **传输层完全解耦**：`spec/` 与核心协议包不得强依赖任何特定 RPC 框架或服务端。`stdio`、`WebSocket`、`Streamable HTTP / SSE` 是一等公民的内置常见传输层；[MeshCall](https://github.com/t4wefan/meshcall) 作为官方推荐的高级传输层绑定与最佳实践样例存放在对应传输包及 `examples/meshcall/` 中。
3. **零 AA 业务耦合**：本仓库必须能脱离 Agents Anywhere 服务端独立安装、运行与测试，不引入任何 AA 账号体系或私有平台假设。

## 目录结构

| 目录 | 职责 |
| --- | --- |
| `spec/` | 传输无关的 AAP 协议规范、状态机不变量与跨语言测试向量 |
| `packages/` | 核心协议 Schema、Client/Server SDK 与内置常见传输层（`stdio`、`WebSocket`、`Streamable HTTP`） |
| `adapters/` | 各家 Agent 协议适配器（如 `claude`、`codex` 原生协议适配，及 `acp` 通用兼容桥） |
| `examples/` | 最小可运行示例（本地 `stdio` / `WebSocket` 示例，以及推荐的 `meshcall/` 传输层示例） |
| `conformance/` | 传输无关的一致性测试套件与脱敏协议录制回放样本（JSONL） |
| `docs/` | 架构设计总览与协议演进文档 |

## 工程不变量

1. **规范优先（Spec First）**：任何核心协议字段、状态机或语义变更，先更新 `spec/` 与 Schema 定义，再同步各语言 SDK、传输层与适配器；`MESHCALL_STRICT=1` 下的生成物禁止手改。
2. **拒绝「最大公约数阉割」与「特化字段污染」**：用能力声明（Capabilities）与清晰的扩展机制表达不同 Agent 的差异，既不把头部 Agent 的核心能力削平，也不把特定厂商的私有字段直接硬塞进顶层核心模型。
3. **适配器零正文持久化原则**：适配器负责将底层 Agent 的会话与事件投影为 AAP 状态模型，不自行落盘保存完整对话正文，历史数据以底层 Agent 或驱动侧为真相来源。
4. **不提交 Lockfile 与凭据**：`yarn.lock`、`uv.lock`、`package-lock.json` 等已被 `.gitignore` 忽略，不要提交；禁止提交任何密钥或 `.env` 文件。
5. **以录制回放验证适配器**：所有适配器行为与边界条件应在 `conformance/` 中通过脱敏的 JSONL 录制样本与 headless 测试验证，确保无图形界面环境（headless）可完整运行。
6. **技术栈约定**：TypeScript 使用 `yarn`；Python 使用 `uv`（默认 `pydantic`、`httpx`、`loguru`）。
