# 更新日志

## 未发布

- 宿主可以为 Codex 新对话开启首轮自动命名。生成标题会额外调用一次模型，并保留手动指定的名字。首轮极快返回时也能正确处理完成事件。（[046f32f1](https://github.com/anywhere-labs/anywhere-agent-protocol/commit/046f32f1d76c2d1347006b808f5e0144252d50e1)）
- Codex 压缩完成后会立即报告完成状态，即使当前任务还在继续。（[3bccf0b7](https://github.com/anywhere-labs/anywhere-agent-protocol/commit/3bccf0b7bc854bfc1db3a339ad6c70cff23cf1d2)）
- Codex 支持非阻塞提问，任务完成或重新打开对话后仍可补答。已处理的提问可以通过宿主保存的记录去重。（[476d0b4d](https://github.com/anywhere-labs/anywhere-agent-protocol/commit/476d0b4d139999b854d48ff8d0b0e180a731a381)）
- ACP、Antigravity、Claude Code 和 Codex 可以显示表单与外部授权请求，并在授权完成后关闭提示。（[#2](https://github.com/anywhere-labs/anywhere-agent-protocol/pull/2)）
- Antigravity 改用原生后台。桌面关闭时可独立对话，启用插件后可接续桌面新增的轮次、回答提问和处理审批。可使用斜杠命令和技能、查看计划和用量、控制子代理、从指定轮次分叉或回退，并在有文件预览时同时恢复文件。打开 Agent 列表不会启动后台。纯图片对话也可分叉或回退，多轮编辑的文件恢复点会在重开时显示。仅安装 CLI 时使用 Hub。桌面新对话、归档和文本队列可自动同步。可以切换思考等级、查看模型额度、发送多媒体附件和恢复图片历史。宿主可选用原有 ACP 接口。原生模式可以单独设置每个对话的权限，也可沿用宿主设置。新建页会保留默认模型、思考等级和可用的权限选项。回退后保留尚未发送的模型选择，至少两轮对话后才能回退。修复模型分组后剩余额度消失、连续编辑时重复显示文件差异，以及部分 Linux 环境无法启动后台的问题。（[#26](https://github.com/anywhere-labs/anywhere-agent-protocol/pull/26)）
- Antigravity 历史对话打开更快，宿主可以为新对话选择 CLI 或桌面端的数据目录。（[#3](https://github.com/anywhere-labs/anywhere-agent-protocol/pull/3)、[#4](https://github.com/anywhere-labs/anywhere-agent-protocol/pull/4)）
- 客户端可以按需加载命令、单独订阅槽位摘要，并在清单里区分失败和跳过的步骤。（[#5](https://github.com/anywhere-labs/anywhere-agent-protocol/pull/5)、[#6](https://github.com/anywhere-labs/anywhere-agent-protocol/pull/6)）
- 只读查看 Codex 历史对话时，侧边栏会保留原有的活跃时间排序。（[#7](https://github.com/anywhere-labs/anywhere-agent-protocol/pull/7)）
