# `adapters/` — Agent 协议适配器

本目录存放将各类 Agent 接入 AAP 的适配器实现。所有适配器均遵循「**不落盘对话正文、面向 `Snapshot(epoch) + Upsert` 实时投影**」原则。

规划适配器：
- `acp/`：通用 **ACP（v2 / v1）兼容桥接器**，一份代码零成本覆盖支持 ACP 的 Agent 生态（如 Pi、OpenCode、Gemini CLI、Hermes 等）。
- `codex/`：**Codex 原生私有协议适配器**，对接原生协议与本地会话状态，避免中间桥接损耗并支持更完整的原生控制能力。
- `claude/`：**Claude Code 原生私有协议适配器**，无损保留原生能力与活跃会话控制。
