# MeshCall 传输绑定示例 (`examples/meshcall/`)

本示例演示如何使用 [MeshCall](https://github.com/t4wefan/meshcall) 承载 **Anywhere Agent Protocol（AAP v0.1）** 会话服务，并在客户端使用标准 `AapClient` 与 `applyWatchEvent` 归约会话状态。

## 演示内容

源码位于 [`src/demo.ts`](src/demo.ts)，完整覆盖以下流程：

1. 在本地自动拉起一个临时端口的 `LocalRouter` 子进程；
2. 基于 `AapSessionEngine` 构建最小 `AapHandler`，通过 `createAapMeshServices` 生成 `aap.v1.Agents` 与 `aap.v1.Sessions` 两个定向服务（`targeted: true`），并以实例标识 `"devbox-1"` 挂载到宿主 `Mesh`；
3. 客户端 `Mesh` 通过 `connectMeshCall(clientMesh, { instance: "devbox-1" })` 获取 `AapClient`；
4. 调用 `createSession` 创建会话，开启 `watchSession` 服务端流订阅，调用 `send` 提交消息，并通过 `applyWatchEvent` 实时归约出完整轮次后正常退订关闭。

## 运行方式

在仓库根目录先完成工作区构建，再执行示例启动命令（脚本默认开启 `MESHCALL_STRICT=1` 契约质量检查）：

```bash
yarn build
yarn --cwd examples/meshcall start
```
