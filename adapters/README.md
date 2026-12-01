# `adapters/` — Agent 协议适配器

所有适配器均遵循「**不落盘对话正文、不传 Base64（仅传文件系统路径 `path`）、面向整项替换实时投影**」原则。

## 已实现

- **`@anywhere-labs/aap-adapter-acp`**（[`adapters/acp/`](acp/package.json)）：
  - **双驱动隔离架构**：优先协商 [`AcpV2Driver`](acp/src/v2-driver.ts)（`protocolVersion: 2`，`session/resume({ replayFrom: { type: "start" } })`，异步 `session/prompt` 接纳回执 + `state_update`），对仅支持 v1 的 Agent 自动无缝回退至 [`AcpV1Driver`](acp/src/v1-driver.ts)（`protocolVersion: 1`，`session/load`，将阻塞式 `session/prompt` 封装为非阻塞 AAP `send`，支持 `_session/steering` 与旧版 `modes`）。
  - **反向请求转单向 `Interactions`**：拦截 ACP 的 `session/request_permission` 与 `elicitation/create`（表单模式与外部 URL 模式），投影为 AAP `Interactions`，支持子代理 `Slot` 审批自动冒泡与多客户端首答仲裁。
  - **多态 `Slots` 映射**：将 ACP `plan` / `plan_update`（`items` 清单与 `markdown` 长文档）及 `plan_removed`、子代理 `subagent_*` 映射为 AAP `Slots`。

## 规划中

- `codex/`：Codex 原生私有协议适配器
- `claude/`：Claude Code 原生私有协议适配器
