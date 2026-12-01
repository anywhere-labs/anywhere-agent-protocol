# 示例（`examples/`）

可独立运行的 **Anywhere Agent Protocol（AAP）** 服务端与客户端示例。

| 目录 | 传输 | 运行命令 | 说明 |
| --- | --- | --- | --- |
| [`meshcall/`](meshcall/README.md) | [MeshCall](https://github.com/t4wefan/meshcall)（`LocalRouter`） | `yarn --cwd examples/meshcall start` | 用 `createAapMeshServices` 和 `connectMeshCall` 提供并访问 AAP 服务，订阅 `watchSession` 并归约事件（`MESHCALL_STRICT=1`） |

`stdio`、`WebSocket`、`HTTP + SSE` 以及 MeshCall 加密隧道的完整用法，也可以参考 [`conformance/tests/transports-conformance.test.ts`](../conformance/tests/transports-conformance.test.ts)。
