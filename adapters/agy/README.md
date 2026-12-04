# `@anywhere-labs/aap-adapter-agy`

把 Antigravity（`agy`）接入 **Anywhere Agent Protocol（AAP v0.1）** 的第一方适配器。底层通过 `agy acp`（ACP v1 over JSON-RPC 2.0 stdio）驱动，历史、标题和子代理则直接读取 Antigravity 的本地数据目录。

## 工作方式

- **双 App Data Dir**：主 worker 使用 `antigravity-cli`（Terminal/CLI 会话），Desktop/IDE 的 `antigravity` 目录按需另起 worker。`session/load` 返回 `-32002`（会话属于另一个 app data dir）或本地能推断出归属时，会自动换到持有该会话的 worker 重试一次。
- **完整的账号模型目录**：`initialize` 使用 `JetBrains IDEA` 作为 `clientInfo`，否则 `agy` 只暴露第三方模型；模型/模式/思考等级来自会话的 `configOptions`（旧版回退到 `models` 和 `modes`）。
- **历史加载**：`session/load` 的回放被合并成一个 epoch，时间戳沿用本地记录。会话被 Desktop/IDE 占用、离线或未登录时，退回到读取 `brain/<id>/.system_generated/logs/transcript.jsonl`，并在 `session.ext["agy/hydrated_from"]` 标明来源，而不是让客户端停在 “Internal error”。
- **本地索引与标题**：会话列表合并 `conversation_summaries.db`、`annotations/` 与分页的 `session/list`，过滤归档和子会话；重命名只原子地改写 `.pbtxt` annotation，不会通过 prompt 让模型执行 `/rename`。
- **Slot**：`plan` 更新映射为 `checklist` slot；子会话（`subagent_update` 或本地 child conversation）映射为 `timeline` slot，子代理内的权限请求带 `slot_id` 出现在父会话中；`brain/<id>/*.md` 文档和任务日志也以 slot 暴露。
- **诚实的 Capability**：`agy` 不能按轮次 rewind，`rewind` 报告为不可用并抛 `unsupported_capability`；子代理 slot 不能单独中断；`fork` 只支持在最新轮次分叉。
- **排队与 steer**：运行中发送默认走 `_session/steering`；`delivery: "queue"` 进入 FIFO，当前 prompt settle 后自动发出；中断使用 `session/cancel`，晚到的 prompt 结果不会覆盖已中断的轮次。

## 使用示例

```typescript
import { serveStdio } from "@anywhere-labs/aap";
import { AgyAgentAdapter } from "@anywhere-labs/aap-adapter-agy";

const adapter = await AgyAgentAdapter.connect({
  geminiDir: "/Users/me/.gemini",
  defaultCwd: process.cwd(),
  // 可选：--dangerously-skip-permissions 等透传给每个 `agy acp` worker
  acpArgs: [],
});

serveStdio(adapter);
```

## CLI

```bash
aap-adapter-agy [--cwd <dir>] [--agy-bin <path>] [--gemini-dir <dir>] \
  [--app-data-dir <dir>] [--agent-id <id>] [--agent-title <title>] \
  [--init-timeout-ms <n>] [-- <extra agy acp flags>]
```

`initialize` 会联网刷新账号模型目录，冷启动或网络不佳时可能长时间不返回；`--init-timeout-ms` 给它设上限（默认 180 秒），超时返回可重试的错误。

## 构建与测试

```bash
yarn --cwd adapters/agy build
yarn --cwd adapters/agy test
```

测试通过 `spawner` 注入一个脚本化的 ACP peer，使用临时 `--gemini-dir`，不触碰真实的 `~/.gemini` 或正在运行的 Antigravity。
