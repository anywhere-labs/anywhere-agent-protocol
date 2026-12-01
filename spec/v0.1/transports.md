# AAP v0.1 传输层映射规范（Transports）

由于 AAP 严格遵循 **纯单向 `Client → Agent` 调用（仅 `Unary` 与 `Server Stream`）+ 整项幂等替换**，同一套业务语义可零摩擦承载在四类常见与高阶传输层上，并在 SDK 内部统一收敛为标准取消信号（TypeScript `AbortSignal` / Python `asyncio.CancelledError`）。

---

## 1. `stdio`（NDJSON）与 `WebSocket`：共用 5 帧多路复用信封

`stdio`（每行一个 UTF-8 JSON 对象，`\n` 分隔，`stdout` 严禁混入日志）与 `WebSocket`（每条 Text Message 一个 JSON 对象）完全共用同一套 **5 帧多路复用协议**，在单条连接上并发承载任意数量的 Unary 请求与 Stream 订阅。

### 1.1 帧结构定义

#### Client → Agent（共 3 种帧）
```ts
type ClientFrame =
  | { t: "req"; id: string; method: string; params: Record<string, unknown> } // 发起 Unary 调用
  | { t: "sub"; id: string; method: string; params: Record<string, unknown> } // 开启 Server Stream 订阅
  | { t: "cancel"; id: string }; // 统一取消在途 req 或退订活跃 sub
```

#### Agent → Client（共 3 种帧）
```ts
type AgentFrame =
  | { t: "res"; id: string; ok: true; result: unknown }
  | { t: "res"; id: string; ok: false; error: RpcError }
  | { t: "ev"; id: string; data: unknown } // Stream 推送帧
  | { t: "end"; id: string; error?: RpcError }; // Stream 终止帧（正常结束、退订完成或出错终止）
```

### 1.2 取消与竞态处理规则（必选）
1. **单连接内 `id` 单调不复用**：客户端在单条连接生命周期内必须使用严格递增或不重复的 `id`（如 `"1"`, `"2"`, `"3"`），禁止复用刚取消的 `id`，防止在途残留帧串流。
2. **双方静默容忍在途帧**：
   - 客户端发出 `{ t: "cancel", id }` 后可立即从本地活跃表移除该 `id`，随后到达的属于该 `id` 的任何在途 `ev / end / res` 帧**必须静默丢弃，不得抛异常**；
   - 服务端收到 `{ t: "cancel", id }` 后立即触发对应处理器取消并清理订阅；若 `id` 不存在或已结束，**必须静默忽略（幂等 no-op）**。
3. **连接关闭自动全清**：`stdio` 读到 `stdin EOF` 或 `WebSocket` 连接关闭（建议配合 20–30s Ping/Pong 保活）时，服务端必须立即取消并清理该连接名下所有未决 `req` 与活跃 `sub`（注意：**绝不触发业务 `sessions.interrupt`**）。

### 1.3 慢消费者背压折叠（Coalescing Outbox）
当底层管道写缓冲积压（如 `stdout.write()` 返回 `false` 或 `ws.bufferedAmount` 超阈值）时：
- 因 AAP 采用整项幂等替换，服务端发送缓冲对同一订阅下的同类型按主键（如 `(turn_id, item.id)`、`session_upsert`、`interactions_upsert`）**直接用最新态覆盖尚未发出的旧帧**；
- 若缓冲积压仍超过硬上限（如 4 MiB），服务端主动发送 `{ t: "end", id, error: { code: "internal", message: "slow_consumer", retryable: true } }` 断开该慢订阅，客户端恢复后重开 `watch` 拉取最新 `snapshot` 自愈。

---

## 2. `Streamable HTTP / SSE`：无状态网关友好绑定

适用于需要穿过标准 HTTP 反向代理、CDN 或轻量 Web 客户端直连的场景：

- **Unary 方法**：`POST <base_url>/v0.1/<method>`
  - 请求头：`Content-Type: application/json`
  - 响应：`200 OK` 返回 `{ ok: true, result }`，业务错误返回对应 HTTP 状态码与 `{ ok: false, error }`。
  - **取消**：客户端直接 `AbortController.abort()` 中断 HTTP 请求。
- **Server Stream 方法（`watch*`）**：`POST <base_url>/v0.1/<method>`（或 `GET` 查询参数），请求头 `Accept: text/event-stream`
  - 响应头：`Content-Type: text/event-stream; charset=utf-8`、`Cache-Control: no-cache`、`X-Accel-Buffering: no`。
  - 事件推送：`data: <JSON serialized WatchEvent>\n\n`。
  - **取消与半开连接回收（强制心跳）**：客户端通过 `abort()` 关闭连接退订；服务端**必须每 15–20 秒写入一帧注释心跳 `: ping\n\n`**，既防止反向代理空闲超时断流，也确保客户端断开后最多一个心跳周期内服务端即可感知写失败并回收订阅句柄。

---

## 3. `MeshCall`（官方推荐高阶传输层）

在跨语言、跨设备路由、多客户端并发与端到端加密（E2EE）场景下，推荐使用 [MeshCall](https://github.com/t4wefan/meshcall)（`v0.5.0+`）承载 AAP：

- **服务映射**：
  - 将 AAP 方法组定义为强类型 `@service("aap.v1.Agent")` / `@service("aap.v1.Sessions")`（开启 `MESHCALL_STRICT=1`）；
  - 所有 Unary 方法映射为 MeshCall Unary 方法（只读方法标注 `read_only`，幂等写方法标注 `idempotent`）；
  - `watch`、`watch_list`、`watch_slot` 直接映射为 MeshCall `server_stream`（无需 `duplex`）。
- **天然获得的传输增强**：
  1. **强类型多端客户端生成**：由单一服务源码一键生成 TypeScript（Node & Web）、Python、Go、Swift、Kotlin 客户端；
  2. **原生流取消与信用流控**：直接复用 MeshCall 内置的调用取消、流退订与窗口信用流控；
  3. **多边缘 Router 路由与故障转移**：接入任一边缘 Router 即可跨网寻址目标 Agent 实例；
  4. **端到端加密（E2EE）**：开启 `mtun_e2e.` 隧道与 `Noise_IK_25519_AESGCM_SHA256`（`requireE2EPeer + authorizeE2EPeer`）即可在不改动一行 AAP 业务代码的前提下实现全载荷端到端密封。
