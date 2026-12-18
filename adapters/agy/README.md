# `@anywhere-labs/aap-adapter-agy`

通过原生 Connect RPC 把 Antigravity 接入 Anywhere Agent Protocol。需要 Node.js 22.5 或更新版本以及已登录的 Antigravity。适配器保留本地历史索引、标题、队列、审批和文档槽位，不再启动 `agy acp`。

## 启动

```ts
import { serveStdio } from "@anywhere-labs/aap";
import { AgyAgentAdapter } from "@anywhere-labs/aap-adapter-agy";

const adapter = await AgyAgentAdapter.connect({
  defaultCwd: process.cwd(),
  native: { installPlugin: true, idleMs: 60_000 },
});
serveStdio(adapter);
```

也可以用 `aap-adapter-agy --cwd <项目目录> --install-plugin`。用 `--server`、`AGY_LANGUAGE_SERVER` 或 `native.serverPath` 指定桌面包内的 `language_server`。适配器从安装包读取版本号，单独部署后台时用 `AGY_SERVER_VERSION` 或 `native.serverVersion` 提供对应版本。用 `--agy-bin` 指定 CLI。查看完整参数请运行 `aap-adapter-agy --help`。

- 安装了桌面版时，新会话默认写入 `antigravity`。适配器按本地文件夹匹配真实项目，找不到时创建项目，存在多个匹配时暂停创建。桌面未运行时，适配器按需启动包内后台，无需打开图形窗口。
- 桌面已运行时，通过已启用的插件连接桌面后台。首次使用须明确选择 `--install-plugin` 或 `native.installPlugin`。它调用官方 `agy plugin install` 安装或更新本地插件，保留手动禁用的状态。Electron 宿主需用 `native.node` 指定可独立运行的 Node 可执行文件。可用 `agy plugin disable agents-anywhere` 或 `agy plugin uninstall agents-anywhere` 停用或卸载。
- 插件通过用户私有的 Unix 套接字或 Windows 命名管道提供有限的操作，后台授权保留在插件进程中。本机发现文件默认位于 `~/.gemini/.aap/desktop.json`。仅在受信任的本机用户配置目录中使用，不要共享该文件。检测到桌面运行但无法连接插件时，等待恢复，避免启动另一份桌面数据写入进程。
- 仅有 CLI 时，使用 `agy --hub`，其数据保存在 `antigravity-cli`。该模式需要默认的 `.gemini` 目录，无法与桌面目录自动交接。已有 CLI 和桌面历史仍按原数据目录读取。宿主显式指定的 `createAppDataDir`、`primaryAppDataDir` 或 `--app-data-dir` 优先。旧的 `acpArgs` 不再传递给后台。

再次安装时，适配器会检查 Node 路径和插件使用的目录。如果配置有变化，会更新插件。已停用的插件保持停用。桌面端正在运行且插件无法连接时，暂时无法在共享目录新建对话。请打开插件后重试。

## 交接规则

新对话优先选择已连接的桌面后台。生成、工具调用和待审批请求留在原进程，连接中断后仅重读状态，发送结果不明时不自动重发。只有所有自管任务均结束后，才可退出自管进程。默认空闲 60 秒释放，设为 0 可关闭定时释放。切换后台前比较项目、轨迹、消息内容和工具结果。原有记录一致时，可接续桌面端新增的轮次。旧步骤缺失或结果不同会阻止写入。空白对话在确认空闲后也会释放。桌面正常退出后，已确认空闲的对话可以沿用原 ID 继续。

假设同一时间只有一个后台写入同一对话。不要在交接完成前同时从两个端发送。首版不移动运行中的终端、子任务，也不合并冲突历史。模型选项来自当前后台，保持后台的原生权限策略。可以在 AA 中回答原生提问、填写表单和处理单次审批。若已在桌面端处理，AA 会关闭对应提示。权限预设和独立自定义角色暂未映射。内部 Connect 接口可能随版本变化。

## 斜杠命令

打开会话后可使用后台提供的系统命令和技能，包括 `/compact`。执行前会在当前项目中重新检查命令是否可用。暂不支持需要具名参数的命令。旧版插件无法提供列表时，仍可正常发送消息。

## 构建与验证

在仓库根目录运行 `yarn verify`、`yarn test` 和 `yarn --cwd examples/meshcall start`。自动测试使用隔离目录和内存后台，覆盖消息去重、流中断、审批归属、取消、双向交接、历史冲突及旧版映射器回归。真实桌面窗口与模型验证需要单独的测试配置。

## 原生会话能力

- 切换模型后会刷新命令。思考等级随模型选择。打开或订阅 Agent 列表时只读取已运行后台的登录状态和账号名称，结果缓存 15 秒。主动认证时会重新检查。无法获取配额时不显示剩余额度。
- 计划会显示为清单。可以查看子代理的时间线、处理子任务审批、单独给空闲的子代理发消息或停止正在执行的子任务。子任务完成前，适配器会保留原后台。
- 会话显示上下文占用、上下文上限及累计输入和输出。后台提供文件变更时，编辑工具会显示文件位置和差异。压缩提示包含可用的摘要及前后用量。
- 在指定轮次分叉时，新对话会保留该轮。纯图片消息在历史回放中显示为 `[Image]`，可作为分叉或回退的目标。回退也保留所选轮次，默认只回退对话。选择同时恢复文件前，请仔细核对改动并备份要保留的文件。后台提供可恢复的文件预览时才可执行此操作。暂不支持单独恢复文件或回到第一轮之前。
- 已安装旧版插件的用户需要再次运行 `--install-plugin` 并重新启动桌面端，才能通过 Sidecar 使用新增的回退、登录状态与文件差异接口。
