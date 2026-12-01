# 一致性测试（`conformance/`）

用一个参考 Agent（[`src/reference-agent.ts`](src/reference-agent.ts)）和一组与传输无关的测试（[`tests/transports-conformance.test.ts`](tests/transports-conformance.test.ts)），检查各传输层的行为是否符合 [`spec/v0.1/`](../spec/v0.1/protocol.md) 和 [`invariants.md`](../spec/v0.1/invariants.md)。

## 覆盖范围

同一组测试 `runCoreConformanceSuite` 依次在四种传输上运行：

1. **`stdio`**：NDJSON 多路复用帧；
2. **`WebSocket`**：本地 WebSocket 服务端与客户端；
3. **`HTTP + SSE`**：`POST /v0.1/<method>` 加带 `: ping` 心跳的 SSE；
4. **`MeshCall + Noise_IK`**：在 `MESHCALL_STRICT=1` 下启动 `LocalRouter`，签发限定 AAP 服务范围的隧道凭据，并要求双方用 X25519 静态密钥认证（`requireE2EPeer: true` + `authorizeE2EPeer`）。

每次运行检查：

- `agents.get_agents` 发现 Agent，`agents.inspect_context` 在新建会话前返回配置项；
- `sessions.create`，以及 `sessions.send` 按 `client_msg_id` 去重；
- `sessions.get_snapshot` 只返回尾部轮次，`sessions.get_timeline` 翻页结果不超过 `max_turns`；
- `sessions.set_selections` 切换模型后，`SessionCapabilities`（如 `input_image`）随之更新；
- **退订不中断任务**：轮次运行中 `abort()` 掉 `sessions.watch` 订阅后，会话仍是 `"running"`；调用 `sessions.interrupt` 后才变为 `"idle"`，最后一轮标记为 `"interrupted"`。

## 运行

```bash
yarn --cwd conformance test
```
