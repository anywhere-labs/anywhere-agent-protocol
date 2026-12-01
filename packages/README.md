# `packages/` — 核心 SDK 与内置传输层

本目录存放 AAP 的多语言核心包与常见传输层实现，确保任何开发者无需额外基础设施即可直接使用 AAP。

规划结构：
- `aap-ts/`（TypeScript，使用 `yarn`）：
  - 核心类型与 Schema（协议消息、Snapshot/Timeline 模型、状态归约辅助器）
  - Client / Agent 端抽象接口
  - 内置传输层：`stdio`（NDJSON）、`WebSocket`、`Streamable HTTP / SSE`
  - 可选传输层绑定：`meshcall`
- `aap-py/`（Python，使用 `uv` + `pydantic`）：
  - 与 TS 对齐的 Pydantic v2 模型与核心抽象
  - 内置传输层与可选 `meshcall` 绑定
