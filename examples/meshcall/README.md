# `examples/meshcall/` — 推荐的 MeshCall 传输层样例

当 AAP 用于跨进程、跨语言、跨公网多端控制，或需要端到端加密（E2EE）与强类型客户端代码生成时，**推荐使用 [MeshCall](https://github.com/t4wefan/meshcall) 作为传输层**。

本样例（规划）将演示：
1. 用 `@service` + Schema（`MESHCALL_STRICT=1`）暴露 AAP 核心会话服务；
2. 将 `sessions.watch` / `sessions.watch_slot` 直接映射为 MeshCall `server_stream`（自动具备信用流控与断线感知）；
3. 一键生成强类型客户端，并通过本机或边缘 Router 在多客户端间共享同一 Agent 会话（含 E2EE 隧道选配）。
