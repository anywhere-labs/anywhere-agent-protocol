# Anywhere Agent Protocol

[English](./README.en.md) · **简体中文**

**Anywhere Agent Protocol（AAP）** 是面向编程与通用 AI Agent 的会话协议与多传输层运行时套件。

当一个 Agent 会话需要同时服务于桌面工作台、Web、移动设备、CLI 或自动化编排器时，会话的生命周期往往长于任何单次网络连接：用户可能在桌面端发起长任务后用手机查看进度并审批权限，客户端可能经历弱网重连或穿过 HTTP 反向代理，而不同 Agent 又各自具备差异化的模型参数、项目级命令、子代理与计划工作流。

AAP 围绕**会话状态投影、声明式交互原语与传输层解耦**设计了一套完整的会话协议机制：

- **首帧快照与整项状态投影（Snapshot-First State Projection）** —— 会话作为独立于单条连接的状态源存在。客户端通过 `sessions.watch` 订阅时，首帧立即获得当前完整快照（`Snapshot`），运行期按实体 `id` 接收完整最新状态（`turn_upsert`、`item_upsert`）。因为每次更新都是自包含的目标状态，客户端通过纯函数即可幂等归约出一致视图，断线重连或跨设备切换无需从头重放历史事件流；传输层在慢消费者背压下也可直接按实体 `id` 原地折叠排队帧，保持实时响应与内存可控。
- **状态化的交互与无锁并发仲裁（Stateful Interactions & Lock-Free Arbitration）** —— 工具权限审批、澄清提问、计划审阅、外部 OAuth 登录以及持续任务控制栏（如 Goal）统一建模为快照中的 `Interaction` 对象，由四种原子动作结构（`button`、`text_input`、`form`、`open_url`）描述并通过 `sessions.interact` 提交响应。一次性门控为每轮请求分配独立的 `interaction.id` 并以首个有效响应原子生效；持续控制挂件采用目标态更新。这样既让重连或新接入的设备能随时接管待决审批，又在多端同时在线与后台高频刷新指标时避免并发冲突。
- **恒定首屏开销的二维时间线与三重身份（Bounded 2D Timeline & Tri-Role Identity）** —— 时间线通过连续性令牌 `epoch` 与二维严格递增序号 `(turn.seq, item.seq)` 组织排序，并将会话内操作主键 `id`、跨重启持久锚点 `stable_id` 与发送端幂等键 `client_msg_id` 职责分离。首屏快照仅携带最近尾部的 `max_turns` 轮次，更早历史经 `sessions.get_timeline` 按需分页读取：上千轮长会话依然具备恒定的首屏加载耗时，发送端本地乐观气泡可无闪烁对齐正式消息，底层运行时在流式结束落盘后也能平滑补填持久 ID 而不触发界面重挂载。
- **二级多态懒加载槽位与交互冒泡（Polymorphic Slots & Interaction Bubbling）** —— 子代理独立对话（`timeline`）、长篇计划与文档产物（`document`）、步骤清单（`checklist`）与构建日志（`log`）存放在独立的二级 `Slot` 容器中。主快照仅下发轻量摘要（`SlotSummary`），客户端在用户展开时再按需读取或订阅详情；当后台子代理内部产生阻塞式审批请求时，该交互会自动携带 `slot_id` 冒泡至父会话顶层，确保折叠视图中的后台等待能够被即时感知和处理。
- **能力驱动的声明式界面原语（Capability-Driven Declarative Primitives）** —— 服务端在新建会话前（`agents.inspect_context`）和会话运行期实时计算各项操作的有效能力 `CapabilityState { supported, available, reason }`，并通过双层配置项 `Selections`（控件形态 `kind` × 语义角色 `role`）与双执行路径 `Commands`（对话轮次 `turn` / 即时动作 `action`）描述 Agent 能力。模型切换或运行态变更时由服务端完成级联重算并推送更新，客户端无需按 Agent 名称编写分支逻辑即可准确呈现各家原生工作流。
- **多传输层无缝切换与 MeshCall 端到端加密（Pluggable Transports & E2EE Routing）** —— 同一套 `AapHandler` 与 `AapClient` 接口可运行于本机子进程 `stdio`（NDJSON）、`WebSocket`、穿透标准网关的 `Streamable HTTP / SSE`，以及基于 [MeshCall](https://github.com/t4wefan/meshcall) 的分布式路由层（支持跨语言客户端代码生成、多工作站定向寻址与 `Noise_IK` 端到端加密隧道），同时提供 `@anywhere-labs/aap-adapter-acp` 自动协商桥接现有 ACP v2 与 ACP v1 生态。

---

## 安装与工作区准备

仓库采用 TypeScript Workspace 组织核心 SDK、ACP 适配器、一致性测试与可运行示例（需 Node.js 20+ 与 Yarn）：

```bash
git clone https://github.com/anywhere-labs/anywhere-agent-protocol.git
cd anywhere-agent-protocol

yarn install
yarn verify
yarn test
```

工作区包含以下包：

| 包名 | 路径 | 说明 |
| --- | --- | --- |
| `@anywhere-labs/aap` | [`packages/aap-ts/`](packages/aap-ts/README.md) | 协议 Zod Schema、客户端纯函数归约器、`AapSessionEngine` 与四类传输层绑定 |
| `@anywhere-labs/aap/meshcall` | [`packages/aap-ts/src/meshcall.ts`](packages/aap-ts/src/meshcall.ts) | 基于 MeshCall 的 `aap.v1.Agents` 与 `aap.v1.Sessions` 强类型定向服务与客户端封装 |
| `@anywhere-labs/aap-adapter-acp` | [`adapters/acp/`](adapters/acp/README.md) | 面向 ACP v2 / v1 进程的自动协商双驱动协议适配器 |

---

## 快速开始

下面通过三段最小代码，演示如何使用 `@anywhere-labs/aap` 暴露会话服务并归约实时状态、如何切换至 MeshCall 路由传输，以及如何接入现有的 ACP Agent。

### 1. 启动会话服务并在客户端归约状态流

`AapSessionEngine` 内置了尾部轮次裁剪、`(turn.seq, item.seq)` 单调分配、`client_msg_id` 发送幂等、子槽位交互自动冒泡与多订阅者广播。同一份 `AapHandler` 可直接挂载到 `stdio`、`WebSocket` 或 `HTTP + SSE`：

```typescript
import {
  applyWatchEvent,
  connectWebSocket,
  serveWebSocket,
  type ClientSessionView,
} from "@anywhere-labs/aap";

// 1. 启动 WebSocket 服务端（同一 handler 也可传入 serveStdio 或 serveHttpSse）
const server = await serveWebSocket(myAgentHandler, { port: 8787 });

// 2. 客户端连接并订阅会话（第 1 帧立即返回当前完整 Snapshot）
const client = await connectWebSocket(server.url);
const { session } = await client.createSession({ cwd: "/workspace/app", title: "Refactor auth" });

let view: ClientSessionView | undefined;
const abort = new AbortController();

const watching = (async () => {
  for await (const event of client.watchSession({ session_id: session.id, max_turns: 20 }, { signal: abort.signal })) {
    view = applyWatchEvent(view, event);
  }
})();

// 3. 提交消息：确认接纳后立即返回 SendResult，实时输出通过上方 watchSession 持续推进
await client.send({
  session_id: session.id,
  client_msg_id: "cmsg_01",
  parts: [
    { type: "text", text: "请检查登录模块的错误处理" },
    { type: "file_ref", path: "/workspace/app/src/auth.ts", start_line: 1, end_line: 80 },
  ],
});
```

### 2. 通过 MeshCall 跨进程与跨网络路由（支持 E2EE 隧道）

在跨语言协同、多工作站边缘路由或公网端到端加密场景下，通过 `@anywhere-labs/aap/meshcall` 将同一 `AapHandler` 挂载为 `aap.v1.Agents` 与 `aap.v1.Sessions` 定向服务：

```typescript
import { LocalRouter, Mesh, Router } from "meshcall";
import { connectMeshCall, createAapMeshServices } from "@anywhere-labs/aap/meshcall";

const router = await LocalRouter.start({ port: 8765 });
const endpoint = new Router(router.url);

// Agent 宿主：挂载 AAP 服务并注册实例标识
const hostMesh = new Mesh(endpoint);
const [agentsService, sessionsService] = createAapMeshServices(myAgentHandler);
hostMesh.mount(agentsService, sessionsService, { instanceId: "workstation-01" });
const serving = await hostMesh.startServing();

// 客户端：指定目标实例连接，获得相同的 AapClient 调用接口
const clientMesh = new Mesh(endpoint);
const client = connectMeshCall(clientMesh, { instance: "workstation-01" });
const { agents } = await client.getAgents();
```

可直接运行仓库内置的完整示例验证该流程：

```bash
yarn --cwd examples/meshcall start
```

### 3. 桥接现有的 ACP v2 / v1 Agent

`AcpAgentAdapter` 管理本地 ACP JSON-RPC 进程管道，优先协商 ACP v2 并在对端为 v1 时自动无缝切换驱动，同时将底层权限请求与表单提问实时投影为 AAP `Interactions`：

```typescript
import { serveWebSocket } from "@anywhere-labs/aap";
import { AcpAgentAdapter, AcpJsonRpcConnection } from "@anywhere-labs/aap-adapter-acp";

const rpc = AcpJsonRpcConnection.spawn("my-acp-agent", ["--acp"]);
const adapter = await AcpAgentAdapter.connect(rpc, {
  agentId: "my-acp-agent",
  agentTitle: "My ACP Agent",
});

await serveWebSocket(adapter, { port: 8788 });
```

---

## 仓库目录

| 目录 | 内容 |
| --- | --- |
| [`spec/`](spec/README.md) | AAP v0.1 逻辑协议规范、状态机不变量、传输层绑定规范与自动导出的 [`schema.json`](spec/v0.1/schema.json) |
| [`packages/aap-ts/`](packages/aap-ts/README.md) | `@anywhere-labs/aap` TypeScript 核心 SDK、状态归约器、`AapSessionEngine` 与四种传输绑定 |
| [`adapters/acp/`](adapters/acp/README.md) | `@anywhere-labs/aap-adapter-acp` ACP v2 / v1 双驱动协议适配器 |
| [`examples/meshcall/`](examples/meshcall/README.md) | 基于 MeshCall `LocalRouter` 承载 AAP 会话服务的独立可运行示例 |
| [`conformance/`](conformance/README.md) | 在 `stdio`、`WebSocket`、`HTTP + SSE` 与 `MeshCall (Noise_IK E2EE)` 上运行的一致性测试套件 |
| [`docs/`](docs/README.md) | 架构设计与核心机制详解、SDK 接入实战指南 |

---

## 本地开发与验证

所有构建、JSON Schema 一致性检查与测试套件均支持在无图形界面（headless）环境下直接运行：

```bash
# 编译全部包，并校验 spec/v0.1/schema.json 与源码 Schema 定义完全一致
yarn verify

# 修改 packages/aap-ts/src/schema.ts 后重新生成 spec/v0.1/schema.json
yarn schema:export

# 运行状态引擎单测、ACP v2/v1 适配器测试及四传输层一致性测试
yarn test

# 在 MESHCALL_STRICT=1 严格契约模式下运行 MeshCall 示例
yarn --cwd examples/meshcall start
```

---

## 核心工程约定

- **基于宿主路径的文件与媒体引用**：代码位置引用（`file_ref`）与图片、音频等附件（`attachment`）统一携带 Agent 所在宿主的文件系统路径 `path` 与元数据，使状态快照和流事件始终保持轻量可预测的帧体积；同机运行的 Agent 或适配器按路径就地读取文件内容。
- **观察流生命周期与任务执行解耦**：客户端取消流订阅（如 `AbortController.abort()`）或关闭连接仅释放当前观察者句柄，后台正在执行的轮次继续运行；需要停止 Agent 执行时通过显式调用 `sessions.interrupt` 触发，保证切页、休眠或网络切换不会中断长任务。
- **以底层运行时为单一历史真源**：协议适配器在内存中实时维护活跃会话投影与短期发送幂等缓存，持久化会话记录由底层 Agent 自身管理，从而消除双份存储同步漂移并支持与本机 CLI 会话直接接力。
- **仓库卫生**：包管理器锁文件与本地凭据文件已由 `.gitignore` 忽略，提交代码与测试录制样本前需确保不包含密钥或未脱敏的本机路径。

---

## 已实现与规划能力

| 模块 | 状态 | 说明 |
| --- | --- | --- |
| `spec/v0.1` 规范套件与 JSON Schema | 已完成 | 25 个标准方法、五大声明式会话原语、双层错误模型与 JSON Schema 2020-12 自动导出 |
| `@anywhere-labs/aap`（TypeScript SDK） | 已完成 | 运行时校验、`applyWatchEvent` / `mergeTimelineSlice` 纯函数归约器、`AapSessionEngine` |
| 内置传输层（`stdio` / `WebSocket` / `HTTP+SSE`） | 已完成 | 6 类逻辑帧多路复用信封、慢消费者按主键折叠缓冲、SSE 周期心跳保活与半开连接回收 |
| MeshCall 传输绑定（`@anywhere-labs/aap/meshcall`） | 已完成 | `MESHCALL_STRICT=1` 强类型契约、多实例定向路由、错误码无损往返映射与 `Noise_IK` E2EE 验证 |
| `@anywhere-labs/aap-adapter-acp` | 已完成 | ACP v2 / v1 自动协商回退、多态 Plan / Subagent `Slots` 映射、子槽位审批冒泡仲裁 |
| `conformance` 一致性测试集 | 已完成 | 同一套黑盒断言矩阵覆盖全部四种传输通道（含双向鉴权加密隧道） |
| `packages/aap-py`（Python SDK） | 规划中 | 基于 `uv` 与 Pydantic v2 的 Python 服务端/客户端实现及跨语言互操作测试 |
| `adapters/codex` · `adapters/claude` | 规划中 | 面向 Codex 与 Claude Code 原生协议的直连适配器 |

---

## 文档导航

| 目标 | 文档 |
| --- | --- |
| 理解核心设计机制、分层架构及与 ACP v1/v2 的映射关系 | [架构设计与核心机制](docs/protocol-overview.md) |
| 集成客户端状态归约器、构建自定义 Agent 或配置加密传输层 | [SDK 与接入实战指南](docs/guide.md) |
| 查阅全部数据结构、25 个方法契约、流事件与错误码 | [AAP 逻辑协议规范 v0.1](spec/v0.1/protocol.md) |
| 核对服务端、适配器与客户端实现的 8 条状态机保证 | [状态机与通信不变量 v0.1](spec/v0.1/invariants.md) |
| 查看 `stdio`、`WebSocket`、`HTTP + SSE` 与 `MeshCall` 帧级规范 | [传输层绑定规范 v0.1](spec/v0.1/transports.md) |
| 浏览完整文档目录与仓库协作规范 | [文档目录](docs/README.md) · [AGENTS.md](AGENTS.md) |

---

## 开源许可

本项目基于 [MIT License](LICENSE) 授权发布。
