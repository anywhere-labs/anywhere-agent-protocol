# 协议一致性测试套件 (`conformance/`)

本包通过统一的参考 Agent 实现（[`src/reference-agent.ts`](src/reference-agent.ts)）与传输无关的黑盒断言矩阵（[`tests/transports-conformance.test.ts`](tests/transports-conformance.test.ts)），验证所有传输层绑定均严格遵守 [`spec/v0.1/`](../spec/v0.1/protocol.md) 与 [`invariants.md`](../spec/v0.1/invariants.md)。

## 覆盖的传输层与测试项

同一组核心行为套件 `runCoreConformanceSuite` 依次在以下四种传输通道上执行：

1. **`stdio`**：基于双向 NDJSON 流与 6 类多路复用帧信封；
2. **`WebSocket`**：基于本地 WebSocket 服务端与客户端的 6 类多路复用帧信封；
3. **`Streamable HTTP / SSE`**：基于 HTTP `POST /v0.1/<method>` 与带周期 `: ping` 心跳的 SSE 流；
4. **`MeshCall + Noise_IK E2EE`**：在 `MESHCALL_STRICT=1` 下启动真实 `LocalRouter`，签发 `mtun_e2e.` 范围隧道凭据，并强制双向 X25519 静态密钥鉴权（`requireE2EPeer: true` + `authorizeE2EPeer`）。

每次运行均逐项校验：
- `agents.get_agents` 发现与 `agents.inspect_context` 新建会话前级联选项计算；
- `sessions.create` 与 `sessions.send` 基于 `client_msg_id` 的重试幂等性；
- `sessions.get_snapshot` 尾部轮次裁剪与 `sessions.get_timeline` 严格受 `max_turns` 约束的向上翻页；
- `sessions.set_selections` 切换模型后对 `SessionCapabilities`（如 `input_image`）的实时级联更新；
- **传输取消与业务中断隔离**：在轮次运行期间主动 `abort()` 取消 `sessions.watch` 流后，验证后台轮次保持 `"running"`，直至显式调用 `sessions.interrupt` 才转为 `"interrupted"`。

## 运行命令

```bash
yarn --cwd conformance test
```
