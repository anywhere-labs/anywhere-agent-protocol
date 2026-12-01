# `conformance/` — 一致性测试与录制回放

本目录用于验证所有传输层与 Agent 适配器在行为语义上严格符合 `spec/` 定义：

- `suites/`（规划）：传输无关的行为一致性测试（握手能力协商、首轮流式更新、`before_seq` 分页对齐、`timeline_epoch` 重置、并发 `Interaction` 抢答、幂等去重）。
- `fixtures/`（规划）：从真实 Agent 交互录制的脱敏 JSONL 样本（路径与凭据已替换为占位符），用于无外部依赖的 headless 回归测试。
