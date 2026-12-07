# SDK 使用指南

本文介绍如何用 `@anywhere-labs/aap` 和 `@anywhere-labs/aap-adapter-acp` 编写客户端、实现 Agent 服务端，以及选择传输层。字段和状态机规则以 [`spec/v0.1/protocol.md`](../spec/v0.1/protocol.md) 为准。

---

## 1. 客户端

客户端一般用 `AapClient` 发起调用，再用 `reducer.ts` 中的纯函数把事件流归约成视图状态，然后交给所用的 UI 框架渲染。

### 1.1 会话列表与新建前预取

`watchSessions` 维护一个会话列表。用户选择工作目录或调整草稿配置时，可以调用 `inspectContext` 获取该目录下的 `selections`、`commands` 和 `capabilities`，此时会话还不存在：

```typescript
import { applySessionsWatchEvent, type AapClient, type Session } from "@anywhere-labs/aap";

let sessions: Session[] = [];

for await (const event of client.watchSessions({ cwd: "/workspace/app" }, { signal })) {
  sessions = applySessionsWatchEvent(sessions, event);
  renderSessionSidebar(sessions);
}

// 在创建会话前获取该目录可用的命令和配置项
const preview = await client.inspectContext({
  cwd: "/workspace/app",
  draft_selections: { model: "<model-id>" },
});
```

### 1.2 订阅会话与加载更早的历史

`watchSession` 的第一帧总是完整快照（`event.type === "snapshot"`），用 `applyWatchEvent` 归约即可。用户滚动到顶部且 `view.has_more` 为 `true` 时，用 `getTimeline` 拉取更早的轮次，再用 `mergeTimelineSlice` 合并：

```typescript
import {
  AapError,
  applyWatchEvent,
  mergeTimelineSlice,
  type ClientSessionView,
} from "@anywhere-labs/aap";

let view: ClientSessionView | undefined;

// 实时归约；断线后重新订阅，第一帧的 snapshot 会直接替换旧视图
async function startWatching(sessionId: string, signal: AbortSignal) {
  for await (const event of client.watchSession({ session_id: sessionId, max_turns: 30 }, { signal })) {
    view = applyWatchEvent(view, event);
    if (view) renderConversation(view);
  }
}

// 向上翻页（返回的轮次数不超过 max_turns）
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
      // 会话的 epoch 已经变化（例如发生了 rewind），重新获取快照替换当前视图
      const fresh = await client.getSnapshot({ session_id: sessionId, max_turns: 30 });
      view = applyWatchEvent(undefined, { type: "snapshot", snapshot: fresh });
      if (view) renderConversation(view);
    }
  }
}
```

### 1.3 列表渲染的 key

渲染时间线条目时，可以用 `resolveItemRenderKey(item)` 生成组件的 `key`：

- 带 `client_msg_id` 的用户条目返回 `cmsg:${item.client_msg_id}`。客户端在调用 `client.send({ client_msg_id, ... })` 时先插入的本地消息（或排队中的消息）使用同一个 key，服务端广播的正式 `UserItem` 到达后会原地替换它。
- 其他条目返回 `item:${item.id}`。服务端之后通过 `item_upsert` 补填 `stable_id` 时 `item.id` 不变，所以组件不会被重建。

`item.id` 只在同一个 `epoch` 内有意义；`epoch` 变化时会收到新的快照，整个列表本来就会重新渲染。

### 1.4 能力与交互

按钮是否显示、是否可用，由 `view.session.capabilities` 决定：

- `cap.supported === false`：底层 Agent 不支持该操作（例如不支持 `fork` 或 `steer`），隐藏对应控件。
- `cap.supported === true && cap.available === false`：当前暂不可用，显示为禁用，并可用 `cap.reason` 提示原因（例如切换到不支持图片的模型后，`input_image.reason === "model_no_vision"`）。

工具审批、表单提问等待处理的交互在 `view.interactions` 中，按其 `actions`（`button`、`text_input`、`form`、`open_url`）渲染。用户提交时调用 `client.interact`。多个客户端同时在线时，别的设备可能已经先处理了同一个交互，这时会收到 `interaction_closed`，属于正常情况：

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
    // 已在其他设备上处理，不需要提示错误
    return;
  }
  throw err;
}
```

---

## 2. 服务端与适配器：`AapSessionEngine`

实现一个 AAP Agent 或新的适配器时，需要实现 `AapHandler` 接口；会话的内存状态可以交给 `AapSessionEngine` 管理。

- **轮次与条目**：用 `engine.allocateTurnSeq(sessionId)` 和 `engine.allocateItemSeq(sessionId, turnId)` 分配序号，用 `engine.upsertTurn` / `engine.upsertItem` 推送实体的完整最新状态。流式文本更新很频繁时，可以在适配器里攒 16–50ms 再调用一次 `upsertItem`。
- **发送去重**。在 `send` 的实现中用 `engine.deduplicateSend(sessionId, client_msg_id, async () => { ... })` 包住实际逻辑。同一会话中使用相同 `client_msg_id` 的并发请求共享一次接纳操作。接纳成功后，最近 256 条结果可供后续重试复用。
- **Slot**：用 `engine.upsertTimelineSlot`（如子代理对话）、`engine.upsertDocumentSlot`（如 Markdown 计划）、`engine.upsertChecklistSlot` 或 `engine.upsertLogSlot` 维护二级内容，`engine.deleteSlot` 删除。
- **交互**：
  - `engine.putInteraction(sessionId, interaction)` 添加或更新一个交互。引擎会重新计算会话的 `pending_interaction_count`；如果交互是阻塞式的，会话状态（以及 `slot_id` 对应的 Slot 摘要）会显示为 `"waiting_interaction"`。
  - `engine.closeInteraction(sessionId, interactionId)` 关闭一次性交互，状态随之恢复。对同一个 ID 再次调用会抛出 `interaction_closed`；用已经关闭的 ID 再次 `putInteraction` 会抛出 `invalid_argument`，新一轮审批需要分配新的 ID。

---

## 3. 传输层

同一个 `AapHandler` 可以同时挂在多种传输上：

| 传输 | 服务端 | 客户端 | 适用场景 |
| --- | --- | --- | --- |
| **`stdio`（NDJSON）** | `serveStdio(handler, { input, output })` | `connectStdio({ input, output })` | 桌面应用或 CLI 以子进程方式启动本机 Agent / 适配器 |
| **`WebSocket`** | `serveWebSocket(handler, { host, port })` | `connectWebSocket(url, { headers, protocols, ws })` | 本机或局域网内的守护进程与前端通信 |
| **`HTTP + SSE`** | `serveHttpSse(handler, { port, basePath, heartbeatIntervalMs })` | `connectHttpSse(baseUrl, { headers, fetch })` | 需要经过 Nginx、Cloudflare 等 HTTP 反向代理 |
| **`MeshCall`** | `createAapMeshServices(handler)` + `mesh.mount(..., { instanceId })` | `connectMeshCall(mesh, { instance })` | 跨语言调用、通过 Router 访问多台机器、需要访问控制或端到端加密 |

### 接入外层鉴权

AAP 本身不定义连接认证与传输加密，这些由承载它的系统负责。SDK 在两端都留了接入点：

- **服务端**：`createHttpSseListener(handler)` 返回普通的 `(req, res)` 监听函数，可以挂到自己的 HTTP 服务或中间件链后面；WebSocket 可以在自己的 `upgrade` 处理中校验请求，再用 `createWebSocketFramePeer(ws)` + `new MultiplexedFrameServer(peer, handler)` 接管连接。
- **客户端**：`connectHttpSse` 的 `headers` 可以是函数，每次请求前重新取值，便于刷新短期 token；`fetch` 可替换为携带客户端证书的实现。`connectWebSocket` 的 `headers` 随升级请求发送，`ws` 透传 TLS 证书、`agent` 等原始选项。
- **错误**：中间层返回的非 AAP 响应按 HTTP 状态映射为 `AapError`：401 / 403 为 `unauthenticated`，429 / 502 / 503 / 504 为可重试的 `internal`，原始状态码放在 `details.http_status`。

```typescript
const client = connectHttpSse("https://agent.example.com/v0.1", {
  headers: async () => ({ Authorization: `Bearer ${await tokens.current()}` }),
});

const wsClient = await connectWebSocket("wss://agent.example.com", {
  headers: { Authorization: `Bearer ${token}` },
});
```

完整用法见 [`conformance/tests/client-auth-passthrough.test.ts`](../conformance/tests/client-auth-passthrough.test.ts)。

### MeshCall 端到端加密示例

客户端经公网 Router 访问个人工作站上的 Agent 时，可以使用 MeshCall 的 `Noise_IK` 加密隧道。Router 只负责转发，看不到会话内容；AAP 层的代码不需要改动。下面的写法与 [`conformance/tests/transports-conformance.test.ts`](../conformance/tests/transports-conformance.test.ts) 中的测试一致：

```typescript
import { generateE2EKey, Mesh, Router } from "meshcall";
import { connectMeshCall, createAapMeshServices } from "@anywhere-labs/aap/meshcall";

const router = new Router("wss://router.example.com");
const hostKeys = await generateE2EKey();
const clientKeys = await generateE2EKey();

// 1. 工作站：只接受持有指定公钥的客户端通过加密隧道访问
const hostMesh = new Mesh(router);
const [agentsSvc, sessionsSvc] = createAapMeshServices(agentHandler);
hostMesh.mount(agentsSvc, sessionsSvc, {
  instanceId: "my-workstation",
  acceptTunnels: true,
  e2ePrivateKey: hostKeys.privateKey,
  requireE2EPeer: true,
  authorizeE2EPeer: (peer) => peer.peerKey === clientKeys.publicKey,
});
await hostMesh.startServing();

// 2. 签发方：签发一个只能访问 AAP 服务、绑定工作站公钥的隧道凭据
//    （实际部署中签发方通常是单独的控制面服务）
const issuerMesh = new Mesh(router);
const tunnelGrant = await issuerMesh.tunnels.open({
  instance: "my-workstation",
  principal: "user:alice/device:phone",
  ttlSeconds: 3600,
  e2eKey: hostKeys.publicKey,
  scopes: ["aap.v1.Agents", "aap.v1.Sessions"],
});

// 3. 远程客户端：用隧道凭据、工作站公钥和自己的私钥建立连接
const clientMesh = new Mesh(router, {
  tunnel: tunnelGrant.credential,
  e2eKey: hostKeys.publicKey,
  e2eIdentity: {
    privateKey: clientKeys.privateKey,
    instanceId: "my-workstation",
  },
});
const aapClient = connectMeshCall(clientMesh, { instance: "my-workstation" });
```
