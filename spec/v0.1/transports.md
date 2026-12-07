# AAP 传输层绑定规范 v0.1

配套规范：[逻辑协议规范](protocol.md) · [状态机与通信不变量](invariants.md)

AAP 的全部业务交互由客户端发起的一元调用（Unary）与服务端流（Server Stream）组成，且流事件具备整项幂等替换性质。因此，同一份 `AapHandler` 实现可以绑定到本机标准流、WebSocket、经过 HTTP 反向代理的连接，以及 MeshCall 路由网络上。

本文件规范四种标准传输绑定的帧结构、取消传播、背压控制与安全隧道机制。

---

## 1. `stdio`（NDJSON）与 `WebSocket` 多路复用传输

`stdio` 与 `WebSocket` 共用同一套 **6 类逻辑帧多路复用信封**，使单条双向连接能够同时并发承载多个一元调用与多路实时观察流：

- **`stdio` 物理编码**：每帧编码为单行 UTF-8 JSON 对象，以 `\n`（`0x0A`）分隔。服务端 `stdout` 专用于输出协议帧，运行日志统一写入 `stderr` 或日志文件。
- **`WebSocket` 物理编码**：每帧对应一条独立的 WebSocket UTF-8 Text Message。

### 1.1 逻辑帧定义

客户端发送三类帧（以字段 `t` 判别）：

| 帧类型 (`t`) | 字段结构 | 作用 |
| --- | --- | --- |
| `"req"` | `{ t: "req", id: string, method: string, params: object }` | 发起一次一元调用（如 `"sessions.send"`） |
| `"sub"` | `{ t: "sub", id: string, method: string, params: object }` | 开启一条服务端流订阅（如 `"sessions.watch"`） |
| `"cancel"` | `{ t: "cancel", id: string }` | 取消在途 `"req"` 或退订活跃 `"sub"` |

服务端返回三类帧：

| 帧类型 (`t`) | 字段结构 | 作用 |
| --- | --- | --- |
| `"res"` | `{ t: "res", id: string, ok: true, result: unknown }` 或 `{ t: "res", id: string, ok: false, error: RpcError }` | **终止帧**：返回 `"req"` 的执行结果或结构化 `RpcError` |
| `"ev"` | `{ t: "ev", id: string, data: unknown }` | 推送 `"sub"` 订阅的一条流事件 |
| `"end"` | `{ t: "end", id: string, error?: RpcError }` | **终止帧**：标识 `"sub"` 正常结束、已完成退订或因错误终止 |

### 1.2 调用 ID 分配、取消竞态与连接回收

1. **单连接内单调唯一 `id`**：客户端在同一连接生命周期内使用单调递增或不重复的字符串 `id`（如 `"1"`, `"2"`, `"3"`），避免已取消调用的网络在途帧与后续新调用发生串扰。
2. **双端幂等处理取消竞态**：
   - 客户端发送 `{ t: "cancel", id }` 后即可释放本地回调；此后到达的属于该 `id` 的在途 `"res"`、`"ev"` 或 `"end"` 帧直接静默忽略；
   - 服务端收到 `{ t: "cancel", id }` 后触发对应调用的取消信号（`AbortSignal`）并释放订阅资源；若该 `id` 已完成或不存在，作为幂等空操作忽略。
3. **连接关闭自动回收观察句柄**：当 `stdio` 读到 `EOF` 或 `WebSocket` 连接关闭时，服务端自动取消该连接名下所有未决 `"req"` 与活跃 `"sub"`，同时保持后台正在执行的会话轮次继续运行（见 [invariants.md](invariants.md) 第 7 条）。

### 1.3 慢消费者背压与按主键折叠缓冲（Coalescing Outbox）

当客户端处于移动弱网或渲染繁忙导致底层写通道出现背压（如管道写缓冲满或 `WebSocket.bufferedAmount` 达到水位线）时，服务端利用 AAP 整项替换特性，在每条订阅独立的折叠发送队列（`SubscriptionCoalescingOutbox`）内自动合并未发出的旧状态：

- `item_upsert` 按 `(turn_id, item.id)` 保留最新一帧；
- `turn_upsert` 按 `turn.id` 保留最新一帧；
- `session_upsert` 按 `session.id` 保留最新一帧；
- `slot_summary_upsert` 按 `slot.id` 保留最新一帧；
- `interactions_upsert` 与 `queued_upsert` 各自按整表最新态保留一帧；
- `snapshot`、`slot_deleted`、`session_deleted` 等结构性边界事件按顺序排队，事件合并以这些帧为边界。

合并后保留的最新帧按其原始发送顺序出队。若整轮更新和单条更新交错，客户端依次应用保留帧所得的结果必须与按原顺序应用全部帧一致。订阅正常结束时，服务端先发送待发事件，再发送 `end`。

当底层通道恢复可写（`drain`）时，客户端直接收到折叠后的最新状态而无需追赶积压的历史中间帧。若极端情况下单条订阅队列的独立帧数仍达到上限（默认 `1024` 帧），服务端发送 `{ t: "end", id, error: { code: "internal", message: "Subscription slow consumer overflow", retryable: true } }` 结束该慢订阅；客户端重开订阅即可通过首帧 `snapshot` 恢复同步。

---

## 2. `Streamable HTTP / SSE` 传输

适用于穿过 Nginx、Cloudflare、API Gateway 等标准 HTTP/1.1 或 HTTP/2 反向代理的场景，无需升级 WebSocket 连接即可完整承载 AAP。默认路径前缀为 `/v0.1`。

### 2.1 一元方法映射

- **请求**：`POST <base_url>/v0.1/<method>`，`Content-Type: application/json`，请求体为 JSON 参数对象（默认上限 4 MiB）。
- **成功响应**：HTTP `200 OK`，`Content-Type: application/json; charset=utf-8`，返回 `{ "ok": true, "result": <Result> }`。
- **错误响应**：返回 `{ "ok": false, "error": <RpcError> }`，HTTP 状态码映射如下：

| `RpcError.code` | HTTP 状态码 |
| --- | --- |
| `invalid_argument` | `400 Bad Request` |
| `unauthenticated` | `401 Unauthorized` |
| `not_found` | `404 Not Found` |
| `epoch_mismatch` · `interaction_closed` · `busy` | `409 Conflict` |
| `payload_too_large` | `413 Payload Too Large` |
| `unsupported_capability` | `422 Unprocessable Entity` |
| `cancelled` | `499 Client Closed Request` |
| `internal` | `500 Internal Server Error` |

### 2.2 服务端流（SSE）与周期心跳保活回收

- **请求**：对 `watch*` 方法发起 `POST <base_url>/v0.1/<method>`，请求体携带 JSON 过滤或轮次上限参数。
- **响应头**：HTTP `200 OK`，设置 `Content-Type: text/event-stream; charset=utf-8`、`Cache-Control: no-cache, no-transform`、`Connection: keep-alive` 与 `X-Accel-Buffering: no`。
- **帧格式**：状态事件按 `data: <JSON>\n\n` 输出；运行期异常按 `event: error\ndata: <JSON RpcError>\n\n` 输出后关闭流。
- **周期注释心跳**：服务端每隔固定周期（默认 15 秒）写入 `: ping\n\n`。这一机制既避免反向代理因连接空闲而主动断开静默观察流，又保证客户端非正常断网时服务端能在下一个心跳写操作中立即感知套接字关闭并释放订阅句柄。

---

## 3. `MeshCall` 传输绑定（跨语言与分布式路由传输层）

在跨语言协作（TypeScript、Python、Go、Swift、Kotlin）、通过边缘 Router 寻址多台工作站或需要端到端加密（E2EE）的场景下，AAP 通过 `@anywhere-labs/aap/meshcall` 直接映射到 [MeshCall](https://github.com/t4wefan/meshcall)（`v0.5.0+`）。

### 3.1 定向服务契约（`targeted: true`）与流控复用

AAP 映射为两个满足 `MESHCALL_STRICT=1` 规范的定向服务（`targeted: true`，按工作站 `instanceId` 或绑定实例的 Tunnel 精确路由）：

1. **`aap.v1.Agents`**：暴露 `get_agents`（只读幂等 Unary）、`watch_agents`（只读幂等 `server_stream`）、`authenticate`（Unary）与 `inspect_context`（只读幂等 Unary）。
2. **`aap.v1.Sessions`**：暴露全部会话方法，其中 `watch_sessions`、`watch`、`watch_slot` 直接映射为 MeshCall `server_stream`，自动获得基于条目信用窗口（Credit Flow Control）的消费端限速与原生取消传播；`create`（凭 `client_request_id`）与 `send`（凭 `client_msg_id`）同时将幂等键传入 MeshCall 的 `idempotencyKey` 调用选项。

### 3.2 错误码映射

服务端将 `AapError` 封装为 `MeshCallError` 时在 `details.aap_code` 中携带原始 AAP 错误码与 `retryable` 标记，客户端 `connectMeshCall` 据此还原出原来的 `AapError`：

| AAP `RpcErrorCode` | MeshCall `ErrorCode` | `details.aap_code` |
| --- | --- | --- |
| `invalid_argument` · `not_found` · `epoch_mismatch` · `interaction_closed` · `unsupported_capability` | `INVALID_ARGUMENT` | 原始 `RpcErrorCode` |
| `unauthenticated` | `UNAUTHENTICATED` | `"unauthenticated"` |
| `busy` · `payload_too_large` | `RESOURCE_EXHAUSTED` | 原始 `RpcErrorCode` |
| `cancelled` | `CANCELLED` | `"cancelled"` |
| `internal` | `INTERNAL` | `"internal"` |

### 3.3 基于 `Noise_IK` 的端到端加密隧道

当客户端经由公网 Router 连接远程工作站上的 Agent 时，可直接启用 MeshCall 的 `mtun_e2e.` 加密隧道：

- 工作站宿主挂载服务时配置静态 X25519 私钥（`e2ePrivateKey`），开启 `acceptTunnels: true` 与 `requireE2EPeer: true`，并通过 `authorizeE2EPeer` 校验客户端静态公钥；
- 签发方调用 `mesh.tunnels.open` 签发限定 `scopes: ["aap.v1.Agents", "aap.v1.Sessions"]` 并绑定工作站公钥的隧道凭据；
- 客户端与工作站在 Router 转发之上完成 `Noise_IK_25519_AESGCM_SHA256` 双向密钥协商，使中转节点仅负责路由与流控而无法窥探任何提示词、文件路径或会话内容。
