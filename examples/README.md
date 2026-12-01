# 示例工程目录 (`examples/`)

本目录提供独立可运行的 **Anywhere Agent Protocol（AAP）** 服务端与客户端集成示例。

## 示例列表

| 示例目录 | 传输层 | 运行命令 | 说明 |
| --- | --- | --- | --- |
| [`meshcall/`](meshcall/README.md) | [MeshCall](https://github.com/t4wefan/meshcall)（`LocalRouter`） | `yarn --cwd examples/meshcall start` | 通过 `createAapMeshServices` 与 `connectMeshCall` 挂载定向 AAP 会话服务、订阅 `watchSession` 并完成流式归约（`MESHCALL_STRICT=1`） |

`stdio`、`WebSocket`、`Streamable HTTP / SSE` 以及 `MeshCall + Noise_IK E2EE` 加密隧道的完整回环示例也可参考 [`conformance/tests/transports-conformance.test.ts`](../conformance/tests/transports-conformance.test.ts)。
