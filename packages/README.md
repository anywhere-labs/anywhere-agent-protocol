# 核心 SDK 目录 (`packages/`)

本目录存放各语言的 **Anywhere Agent Protocol（AAP）** 核心运行时、Schema 校验器、状态归约器与标准传输层绑定。

## 包列表

| 包名 / 目录 | 语言 | 状态 | 说明 |
| --- | --- | --- | --- |
| [`@anywhere-labs/aap`](aap-ts/README.md)（`packages/aap-ts/`） | TypeScript | 已完成 | Zod v4 Schema 真源、纯函数归约器、`AapSessionEngine`、`stdio` / `WebSocket` / `HTTP+SSE` / `MeshCall` 传输绑定 |
| `packages/aap-py/` | Python | 规划中 | 基于 `uv` 与 Pydantic v2 的服务端与客户端实现，与 `spec/v0.1/schema.json` 对齐 |
