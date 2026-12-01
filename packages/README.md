# SDK 包（`packages/`）

各语言的 **Anywhere Agent Protocol（AAP）** SDK：Schema 校验、状态归约函数和传输层实现。

| 包名 / 目录 | 语言 | 状态 | 说明 |
| --- | --- | --- | --- |
| [`@anywhere-labs/aap`](aap-ts/README.md)（`packages/aap-ts/`） | TypeScript | 已完成 | Zod Schema（协议 Schema 的源头）、归约函数、`AapSessionEngine`、`stdio` / `WebSocket` / `HTTP + SSE` / `MeshCall` 传输 |
| `packages/aap-py/` | Python | 计划中 | 基于 `uv` 与 Pydantic v2，与 `spec/v0.1/schema.json` 对齐 |
