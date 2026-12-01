# SDK 与接入实战指南

本文面向使用 `@anywhere-labs/aap` 与 `@anywhere-labs/aap-adapter-acp` 构建客户端界面、开发自定义 Agent 服务端或部署跨进程/跨网络传输层的工程师。协议字段与状态机规则的权威定义见 [`spec/v0.1/protocol.md`](../spec/v0.1/protocol.md)。

---

## 1. 客户端接入：状态归约、分页与渲染键

AAP 客户端无需自行编写增量流拼接逻辑，直接组合 `@anywhere-labs/aap` 提供的 `AapClient` 与纯函数状态归约器（`reducer.ts`）即可驱动任意响应式 UI 框架（Vue、React、SwiftUI、Jetpack Compose 等）。

### 1.1 订阅会话列表与新建前上下文预取

在进入具体会话前，客户端可通过 `watchSessions` 维护实时排序的会话列表，并在用户切换工作目录或草稿模型时调用无状态的 `inspectContext` 获取级联重算后的 `selections`、`commands` 与 `capabilities`：

```typescript
import { applySessionsWatchEvent, type AapClient, type Session } from "@anywhere-labs/aap";

let sessions: Session[] = [];

for await (const event of client.watchSessions({ cwd: "/workspace/app" }, { signal })) {
  sessions = applySessionsWatchEvent(sessions, event);
  renderSessionSidebar(sessions);
}

// 用户尚未点击创建会话，即可获取该目录下的项目斜杠命令与模型级联选项
const preview = await client.inspectContext({
  cwd: "/workspace/app",
  draft_selections: { model: "claude-opus-4-6" },
});
```

### 1.2 订阅活跃会话与向上分页加载历史

`client.watchSession` 建立后的首帧必定是完整的当前快照（`event.type === "snapshot"`）。客户端用 `applyWatchEvent` 消费实时流，并在用户滚动到顶部且 `view.has_more === true` 时调用 `getTimeline` + `mergeTimelineSlice` 拉取更早轮次：

```typescript
import {
  AapError,
  applyWatchEvent,
  mergeTimelineSlice,
  type ClientSessionView,
} from "@anywhere-labs/aap";

let view: ClientSessionView | undefined;

// 1. 实时状态流归约（支持断线重连后首帧 snapshot 自动自愈）
async function startWatching(sessionId: string, signal: AbortSignal) {
  for await (const event of client.watchSession({ session_id: sessionId, max_turns: 30 }, { signal })) {
    view = applyWatchEvent(view, event);
    if (view) renderConversation(view);
  }
}

// 2. 向上翻页拉取更早轮次（严格保证返回轮次数 <= max_turns）
async function loadOlderTurns(sessionId: string) {
  if (!view || !view.has_more || view.turns.length === 0) return;
  try {
    const slice = await client.getTimeline({
      session_id: sessionId,
      epoch: view.epoch,
      before_turn_seq: view.turns[0]!.seq,
      max_turns: 20,
    });
    view = mergeTimelineSlice(view, slice);
    renderConversation(view);
  } catch (err) {
    if (err instanceof AapError && err.code === "epoch_mismatch") {
      // 会话发生了 rewind 或非持久 ID 重水合，直接拉取最新当前快照替换即可
      const fresh = await client.getSnapshot({ session_id: sessionId, max_turns: 30 });
      view = applyWatchEvent(undefined, { type: "snapshot", snapshot: fresh });
      if (view) renderConversation(view);
    }
  }
}
```

### 1.3 列表渲染主键与发送乐观消息无闪烁对齐

渲染时间线条目时，使用 `resolveItemRenderKey(epoch, item)` 生成列表组件 `key`：

- 普通服务端条目返回 `${epoch}:${item.id}`（即使流式结束时服务端通过 `item_upsert` 晚绑定补填了 `stable_id`，`item.id` 保持不变，组件实例不会销毁重建）；
- 带 `client_msg_id` 的用户条目返回 `cmsg:${item.client_msg_id}`，使客户端在调用 `client.send({ client_msg_id, ... })` 瞬间插入的本地乐观气泡或 `queued` 排队气泡能够与服务端广播回来的正式 `UserItem` 原地无缝合并。

### 1.4 遵循动态 `CapabilityState` 与处理 `Interaction`

客户端按钮的显示与禁用完全由 `view.session.capabilities` 驱动：

- `cap.supported === false`：隐藏对应 UI 控件（例如底层 Agent 不支持 `fork` 或 `steer`）；
- `cap.supported === true && cap.available === false`：展示控件但置为禁用态，可读取 `cap.reason` 展示原因提示（如切换至纯文本模型后 `input_image.reason === "model_no_vision"`）。

处理工具审批、表单提问或常驻控制栏时，遍历 `view.interactions` 渲染其声明的 `actions`（`button`、`text_input`、`form`、`open_url`），点击提交时调用 `client.interact` 并妥善处理多端并发下的 `interaction_closed`：

```typescript
try {
  await client.interact({
    session_id: sessionId,
    interaction_id: interaction.id,
    action_id: action.id,
    input: formValues,
  });
} catch (err) {
  if (err instanceof AapError && err.code === "interaction_closed") {
    // 另一台在线设备已完成该审批，属于正常并发结果，无需报错弹窗
    return;
  }
  throw err;
}
```

---

## 2. 服务端与适配器开发：使用 `AapSessionEngine`

实现原生 AAP Agent 或编写新的协议适配器时，只需实现 `AapHandler` 接口，并将内存状态管理委托给 `AapSessionEngine`：

- **轮次与条目更新**：调用 `engine.allocateTurnSeq(sessionId)` 与 `engine.allocateItemSeq(sessionId, turnId)` 获取单调序号，通过 `engine.upsertTurn` / `engine.upsertItem` 推送完整最新状态。高频流式文本可在适配器内做 16–50ms 合批后再调用 `upsertItem`。
- **发送幂等封装**：在 `send` 方法内使用 `engine.deduplicateSend(sessionId, client_msg_id, async () => { ... })`，自动满足同一会话运行期内的重试幂等要求。
- **子槽位与交互冒泡**：
  - 使用 `engine.upsertDocumentSlot`（如 Markdown Plan）、`engine.upsertChecklistSlot`、`engine.upsertLogSlot` 或 `engine.registerTimelineSlot`（如 Subagent）维护二级重内容；
  - 调用 `engine.upsertInteraction(sessionId, interaction)` 时，若 `interaction.blocking === true`，引擎会自动重算会话的 `pending_interaction_count` 并将关联会话（及关联 `slot_id` 的子槽位摘要）状态投影为 `"waiting_interaction"`；调用 `engine.closeInteraction(sessionId, interactionId)` 后自动恢复原运行状态，且对后续重复调用抛出标准的 `interaction_closed`。

---

## 3. 选择与部署传输层

同一个 `AapHandler` 实例可同时或按场景挂载到四种标准传输层：

| 传输方式 | 服务端入口 | 客户端入口 | 典型部署场景 |
| --- | --- | --- | --- |
| **`stdio` (NDJSON)** | `serveStdio(handler, { input, output })` | `connectStdio({ input, output })` | 桌面工作台或 CLI 直接拉起本机 Agent / Adapter 子进程 |
| **`WebSocket`** | `serveWebSocket(handler, { host, port })` | `connectWebSocket(url)` | 局域网直连、本地守护进程与桌面/Web 渲染进程通信 |
| **`HTTP + SSE`** | `serveHttpSse(handler, { port, basePath, heartbeatIntervalMs })` | `connectHttpSse(baseUrl)` | 穿过 Nginx / Cloudflare 等标准 HTTP 反向代理或无状态网关 |
| **`MeshCall`（推荐）** | `createAapMeshServices(handler)` + `mesh.mount(..., { instanceId })` | `connectMeshCall(mesh, { instance })` | 跨语言调用、边缘 Router 多工作站寻址、访问令牌鉴权与 `Noise_IK` 端到端加密隧道 |

### 开启 MeshCall `Noise_IK` 端到端加密隧道示例

当客户端通过公网中转 Router 访问个人工作站上的 Agent 时，可通过 MeshCall 隧道在不修改任何 AAP 业务代码的前提下密封全部会话载荷：

```typescript
import { generateE2EKey, Mesh, Router } from "meshcall";
import { connectMeshCall, createAapMeshServices } from "@anywhere-labs/aap/meshcall";

const router = new Router("wss://router.example.com");
const hostKeys = await generateE2EKey();
const clientKeys = await generateE2EKey();

// 1. 工作站宿主：强制要求对端通过已授权静态公钥建立 E2EE 隧道
const hostMesh = new Mesh(router, { token: process.env.HOST_MESH_TOKEN });
const [agentsSvc, sessionsSvc] = createAapMeshServices(agentHandler);
hostMesh.mount(agentsSvc, sessionsSvc, {
  instanceId: "macbook-pro-work",
  acceptTunnels: true,
  e2ePrivateKey: hostKeys.privateKey,
  requireE2EPeer: true,
  authorizeE2EPeer: (peer) => peer.peerKey === clientKeys.publicKey,
});
await hostMesh.startServing();

// 2. 控制平面签发限定 AAP 服务范围的加密隧道凭据（mtun_e2e. 前缀）
const tunnelGrant = await issuerMesh.tunnels.open({
  instance: "macbook-pro-work",
  principal: "user:alice/device:iphone",
  ttlSeconds: 3600,
  e2eKey: hostKeys.publicKey,
  scopes: ["aap.v1.Agents", "aap.v1.Sessions"],
});

// 3. 远程客户端：使用固定宿主公钥与客户端私钥建立端到端加密 AAP 会话
const clientMesh = new Mesh(router, {
  tunnel: tunnelGrant.credential,
  e2eKey: hostKeys.publicKey,
  e2eIdentity: {
    privateKey: clientKeys.privateKey,
    instanceId: "macbook-pro-work",
  },
});
const aapClient = connectMeshCall(clientMesh);
```
