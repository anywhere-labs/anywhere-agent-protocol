# MeshCall 示例（`examples/meshcall/`）

演示如何通过 [MeshCall](https://github.com/t4wefan/meshcall) 提供 **Anywhere Agent Protocol（AAP v0.1）** 会话服务，并在客户端用 `AapClient` 和 `applyWatchEvent` 归约会话状态。

## 流程

源码在 [`src/demo.ts`](src/demo.ts)：

1. 在本地随机端口启动一个 `LocalRouter`；
2. 基于 `AapSessionEngine` 实现一个最小的 `AapHandler`，用 `createAapMeshServices` 生成 `aap.v1.Agents` 与 `aap.v1.Sessions` 两个定向服务（`targeted: true`），以实例 ID `"devbox-1"` 挂载；
3. 客户端通过 `connectMeshCall(clientMesh, { instance: "devbox-1" })` 得到 `AapClient`；
4. 调用 `createSession` 创建会话，订阅 `watchSession`，调用 `send` 发送消息，用 `applyWatchEvent` 归约出完整的一轮对话后退订。

## 运行

在仓库根目录先构建，再启动示例（脚本默认设置 `MESHCALL_STRICT=1`）：

```bash
yarn build
yarn --cwd examples/meshcall start
```
