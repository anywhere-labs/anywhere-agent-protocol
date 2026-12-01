# Agent 协议适配器目录 (`adapters/`)

本目录包含将各类外部 Agent 运行时桥接为标准 **Anywhere Agent Protocol（AAP）** `AapHandler` 的协议适配器。

适配器统一采用以下工程机制：
1. **能力驱动的声明式映射**：将底层运行时的真实能力映射为 `CapabilityState`、`Selections`、`Commands`、`Interactions` 与多态 `Slots`，保留各 Agent 的原生交互特征。
2. **以底层运行时为单一历史真源**：适配器在内存中维护活跃会话的实时状态投影与短期发送幂等缓存，持久会话历史由底层 Agent 自身管理，避免双份存储漂移并支持与本机 CLI 会话直接接力。
3. **同机路径按需读取**：AAP 通道内统一传递宿主文件系统路径 `path`；当对接需要内联字节的外部协议时，由同机运行的适配器按路径就地读取转换。

## 适配器列表

| 包名 / 目录 | 状态 | 说明 |
| --- | --- | --- |
| [`@anywhere-labs/aap-adapter-acp`](acp/README.md)（`adapters/acp/`） | 已完成 | 通用 ACP v2 / v1 双驱动协议适配器（自动版本协商回退、权限与提问状态化投影、多态 `Slots` 映射） |
| `adapters/codex/` | 规划中 | Codex 原生协议适配器 |
| `adapters/claude/` | 规划中 | Claude Code 原生协议适配器 |
