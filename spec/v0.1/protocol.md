# Anywhere Agent Protocol 逻辑协议规范 v0.1 (`aap/0.1`)

配套规范：[状态机与通信不变量](invariants.md) · [传输层绑定规范](transports.md) · [JSON Schema (`schema.json`)](schema.json)

Anywhere Agent Protocol（AAP）定义客户端（桌面工作台、Web 应用、移动应用、CLI 或自动化编排器）与 Agent 运行时（原生 AAP Agent、多 Agent 宿主或协议适配器）之间的会话协议。

AAP 通过客户端发起的**一元调用（Unary）**与**服务端流（Server Stream）**承载全部交互，将会话建模为一份可随时读取快照、按需分页历史并向多端实时投影更新的状态对象。本规范定义的所有数据结构、方法语义与状态流转规则均独立于底层物理传输协议。

---

## 1. 基础类型与前向兼容规则

### 1.1 基础标量约定

| 标量名 | JSON 类型 | 格式与设计目的 |
| --- | --- | --- |
| `ID` | `string` | 非空 UTF-8 字符串（`minLength: 1`），在同一作用域内区分大小写并精确匹配 |
| `Instant` | `string` | 符合 RFC 3339 的时间戳字符串（例如 `"2026-12-01T10:30:00Z"`） |
| `Seq` | `integer` | 非负安全整数（`0 .. 2^53 - 1`）。**在同一排序作用域内严格单调递增（`a < b`）**；允许不从 `0` 开始或存在间隔，以便服务端直接采用文件字节偏移或数据库自增序号实现尾部快速读取 |
| `Tone` | `string` | 视觉语义强调等级，标准取值为 `"default"`、`"accent"`、`"warning"`、`"danger"`、`"success"` |
| `ExtMap` | `object` | 命名空间扩展字典（`Record<string, unknown>`），键名格式为 `<namespace>/<key>`（例如 `"claude/thinking_budget"`），用于在保持标准模型精简的同时透传特定运行时元数据 |

### 1.2 前向兼容规则

为支持客户端与 Agent 运行时独立升级，在 `0.1` 协议版本内：

- 解码器读取任何请求、响应、快照或流事件对象时，**必须忽略未识别的可选字段与未知 `ext` 键**；
- 对于开放字符串集合的语义分类字段（`Selection.role`、`Command.source`、`Interaction.role`、`SlotSummary.role`、`NoticeItem.kind`、`DomainError.code`），客户端遇到未知取值时**必须回退至该原语对应的通用控件形态**正常渲染；
- 以 `custom:<name>` 命名的扩展时间线条目（`CustomItem`）自带可读 `title` 与结构化 `data`，未针对 `<name>` 定制视图的客户端可按通用信息卡片展示；
- 修改已有必填字段语义、移除标准字段或变更调用形状时，必须升级协议版本号。

---

## 2. Agent 发现、认证与新建前上下文（Agents）

与需要预先执行连接级有状态 `initialize` 握手的 LSP / ACP 管道不同，AAP 采用无状态发现查询与实时状态流结合的方式管理宿主能力，使断线重连、多端并发接入与单次 HTTP 请求均可直接发起调用。单 Agent 进程（返回长度为 `1` 的列表）与多 Agent 聚合宿主共享同一套接口；当宿主仅托管唯一 Agent 时，各请求中的 `agent` 参数可省略。

### 2.1 Agent 描述符（`AgentDescriptor`）与认证流转

`agents.get_agents` 返回当前宿主挂载的 `AgentDescriptor` 列表；`agents.watch_agents` 在建立订阅的首帧推送 `agents_snapshot`，并在外部 OAuth 完成、凭据过期或实例状态变化时实时推送 `agent_upsert` / `agent_deleted`。

| 字段 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `id` | `string` | 是 | Agent 类型或实例标识（如 `"codex"`、`"claude-code"`、`"acp"`） |
| `title` | `string` | 是 | 面向用户的显示名称 |
| `version` | `string` | 否 | Agent 或底层运行时版本字符串 |
| `protocol_version` | `"0.1"` | 是 | 服务端实现的 AAP 逻辑协议版本 |
| `status` | `string` | 是 | `"ready"` \| `"starting"` \| `"unauthenticated"` \| `"error"` |
| `error_message` | `string` | 否 | 当 `status === "error"` 时的可读故障摘要 |
| `auth` | `object` | 是 | `{ status: "authenticated" \| "unauthenticated" \| "expired", account_label?: string, methods: AuthMethod[] }` |
| `capabilities` | `AgentCapabilities` | 是 | 宿主级动态有效能力声明（见第 3.1 节） |
| `ext` | `ExtMap` | 否 | 命名空间扩展字段 |

`AuthMethod` 按 `kind` 描述四种标准认证入口，覆盖浏览器授权、无头服务器设备码、密钥表单与本机 CLI 登录：

| `kind` | 附加字段 | 机制与交互流程 |
| --- | --- | --- |
| `"oauth_url"` | `id`, `label`, `description?` | 调用 `agents.authenticate` 返回外部授权链接 `url`，用户完成后通过 `watch_agents` 自动更新为 `"authenticated"` |
| `"device_code"` | `id`, `label`, `description?` | 调用 `agents.authenticate` 返回验证地址 `url` 与一次性设备码 `user_code` |
| `"api_key"` | `id`, `label`, `fields: FormField[]` | 客户端根据 `fields` 渲染凭据表单，调用 `agents.authenticate({ method_id, input })` 即时校验生效 |
| `"external_cli"` | `id`, `label`, `command_hint: string` | 指示用户在宿主终端执行对应登录命令，`command_hint` 提供命令说明 |

`agents.authenticate` 返回判别联合 `AuthenticateResult`：
- `{ status: "authenticated", account_label?: string }`：认证已即时完成；
- `{ status: "pending_external", url?: string, user_code?: string, instructions?: string }`：等待用户在外部浏览器或终端完成操作。

### 2.2 新建会话前上下文预取（`agents.inspect_context`）

用户在新建会话界面选定工作目录 `cwd` 或调整草稿配置 `draft_selections` 时，客户端调用只读方法 `agents.inspect_context`，即可在真正创建会话前获得该工作区下的有效能力、级联重算后的 `Selections`（如模型与推理强度选项）以及项目专属的斜杠命令 `Commands`：

```json
{
  "agent": "claude-code",
  "cwd": "/workspace/my-service",
  "draft_selections": { "model": "claude-opus-4-6" }
}
```

响应结构为 `{ agent, cwd?, capabilities, selections, commands }`，与已创建会话上的同名字段保持完全一致的数据结构，使新建会话面板与会话内输入栏能够复用同一套前端组件。

---

## 3. 会话模型、动态有效能力与生命周期操作（Sessions）

### 3.1 动态有效能力模型（`CapabilityState`）

不同 Agent 所支持的操作集合不同，且同一会话在空闲、运行中或切换模型后可执行的操作也会动态变化。为使客户端无需编写与特定 Agent 或运行状态耦合的判断逻辑，服务端为每项能力统一计算并实时推送 `CapabilityState`：

```ts
interface CapabilityState {
  supported: boolean; // 该 Agent 是否具备此能力；为 false 时客户端隐藏对应入口
  available: boolean; // 当前时刻在此会话状态下是否可调用；为 false 时客户端禁用入口
  reason?: string;    // 不可用时的原因标识或提示（如 "turn_running"、"no_active_turn"、"model_no_vision"、"locked_by_other_writer"）
}
```

> 当底层会话被其他外部进程持有写入锁（如 Codex Desktop/CLI 或 IDE 窗口）时，适配器应降级只读加载历史并将写能力置为 `available: false, reason: "locked_by_other_writer"`；客户端据此进入只读锁定态并提供重试接管入口。

标准能力项定义如下（支持附加自定义扩展能力键）：

| 作用域 | 能力键 | 对应的协议行为或输入支持 |
| --- | --- | --- |
| `AgentCapabilities` | `create_session` | 调用 `sessions.create` 创建新会话 |
| `AgentCapabilities` | `get_sessions` | 调用 `sessions.get_sessions` 分页读取会话列表 |
| `AgentCapabilities` | `watch_sessions` | 调用 `sessions.watch_sessions` 订阅会话列表实时变更 |
| `AgentCapabilities` | `inspect_context` | 调用 `agents.inspect_context` 按工作目录预取配置与命令 |
| `SessionCapabilities` | `send` | 在会话空闲时提交新轮次输入 |
| `SessionCapabilities` | `steer` | 在轮次运行期间向当前活跃轮次注入引导消息 |
| `SessionCapabilities` | `queue` | 在轮次运行期间将新输入加入会话待发队列 |
| `SessionCapabilities` | `interrupt` | 调用 `sessions.interrupt` 中断当前活跃轮次 |
| `SessionCapabilities` | `rename` | 调用 `sessions.rename` 修改会话标题 |
| `SessionCapabilities` | `delete` | 调用 `sessions.delete` 删除会话 |
| `SessionCapabilities` | `fork` | 调用 `sessions.fork` 从指定历史轮次分叉新会话 |
| `SessionCapabilities` | `rewind` | 调用 `sessions.rewind` 回退会话至指定轮次 |
| `SessionCapabilities` | `set_selections` | 调用 `sessions.set_selections` 修改会话配置项 |
| `SessionCapabilities` | `run_command` | 调用 `sessions.run_command` 执行即时动作类命令 |
| `SessionCapabilities` | `input_image` | 在消息 `parts` 中引用图像附件路径 |
| `SessionCapabilities` | `input_audio` | 在消息 `parts` 中引用音频附件路径 |
| `SessionCapabilities` | `input_file` | 在消息 `parts` 中引用通用文件或代码路径 |

### 3.2 会话元数据（`Session`）

`Session` 汇总了渲染侧边栏会话列表与会话顶栏所需的全部轻量元数据，使列表订阅无需加载时间线正文即可实时展示运行态、待处理审批角标与 Token 用量：

| 字段 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `id` | `ID` | 是 | AAP 会话唯一标识符 |
| `agent` | `{ id: string, title?: string, version?: string }` | 是 | 所属 Agent 标识与显示信息 |
| `native_session_id` | `string` | 否 | 底层运行时的原生会话 ID，便于与本机 CLI 会话续接或外部关联 |
| `title` | `string` | 是 | 会话标题 |
| `summary` | `string` | 否 | 会话摘要或副标题 |
| `cwd` | `string` | 否 | 会话绑定的宿主工作目录路径 |
| `branch` | `string` | 否 | 工作目录当前关联的 Git 分支名 |
| `status` | `string` | 是 | `"idle"` \| `"running"` \| `"waiting_interaction"` \| `"error"` |
| `turn_count` | `integer` | 否 | 当前会话累计轮次数（非负整数） |
| `pending_interaction_count` | `integer` | 否 | 当前 `blocking: true` 的待处理交互数量，供会话列表直接显示待审批提示 |
| `created_at` | `Instant` | 是 | 会话创建时间 |
| `updated_at` | `Instant` | 是 | 会话最近更新时间 |
| `capabilities` | `SessionCapabilities` | 是 | 当前会话的实时有效能力表 |
| `selections` | `Selection[]` | 是 | 当前会话的声明式配置项列表 |
| `commands` | `Command[]` | 是 | 当前会话可用的斜杠命令与技能目录 |
| `actions` | `SessionAction[]` | 是 | 特定运行时提供的声明式扩展会话动作 |
| `usage` | `UsageSummary` | 否 | 用量统计：`{ context_used_tokens?, context_limit_tokens?, input_tokens?, output_tokens?, cost_usd? }` |
| `forked_from` | `{ session_id: ID, turn_id?: ID }` | 否 | 分叉来源会话及截止轮次 ID |
| `ext` | `ExtMap` | 否 | 命名空间扩展字段 |

当会话所属的活跃底层进程内存在正在运行的非环境（non-ambient）后台任务（如后台命令或后台子代理）时，适配器可在 `Session.ext` 中提供可选布尔键 `"aap/background_active": true`，在最后一个后台任务结束或进程关闭、断开时移除该键。该信号经由 `sessions.get_session`、`sessions.get_sessions`、`sessions.watch_sessions` 与 `sessions.watch` 实时同步，供宿主协调空闲回收策略，且不改变前台 `status` 与 `updated_at` 排序，也不跨进程重启或历史水合泄漏。

### 3.3 标准生命周期方法与扩展会话动作（`SessionAction`）

AAP 将高频生命周期操作定义为强类型一元方法，同时通过声明式 `Session.actions` 支持特定 Agent 的自定义会话级操作（如导出归档、清理缓存或固定上下文）：

- **`sessions.create`**：新建会话。支持传入 `client_request_id` 实现网络重试幂等，并支持传入 `initial_send` 在创建会话同一次调用内直接启动首轮对话并返回 `send_result`。
- **`sessions.rename` / `sessions.delete`**：更新标题或删除会话，结果同步广播至 `watch_sessions` 与对应会话的 `watch` 流。
- **`sessions.fork({ session_id, upto_turn_id?, title? })`**：分叉创建新会话。传入 `upto_turn_id` 时保留起始轮次至 `upto_turn_id`（闭区间）的历史；省略时完整复制当前会话历史。
- **`sessions.rewind({ session_id, after_turn_id, mode? })`**：回退当前会话历史。保留 `after_turn_id` 及其之前的轮次，移除其后的全部轮次；传入 `null` 时清空全部轮次。`mode` 支持 `"conversation"`（仅对话）、`"files"`（仅工作区检查点文件）或 `"both"`。回退完成后服务端切换并返回新的 `epoch`。
- **`sessions.run_action({ session_id, action_id, input? })`**：触发 `Session.actions` 中声明的扩展动作（`kind: "button" | "text_input"`），返回 `{ session?, created_session?, deleted?, notice? }`。

---

## 4. 快照、二维时间线分页与内容模型（Snapshot, Timeline & Content）

### 4.1 当前快照（`Snapshot`）与按需历史分页（`TimelineSlice`）

为保证包含数百轮对话的长会话依然能够毫秒级完成首屏渲染，`Snapshot` 定义为会话在**当前时刻**的状态视图，其中 `turns` 仅包含最近尾部的轮次切片（严格满足 `turns.length <= max_turns`）：

| 字段 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `session` | `Session` | 是 | 当前会话元数据、有效能力、配置项与命令目录 |
| `load` | `{ state: "loading" \| "ready" \| "failed", error?: DomainError }` | 是 | 底层历史会话加载状态（支持先返回骨架快照、水合完成后推送更新） |
| `epoch` | `string` | 是 | 时间线连续性令牌，标识当前 `id` 与 `seq` 坐标系的生命周期 |
| `turns` | `Turn[]` | 是 | 当前尾部轮次列表，按 `turn.seq` 严格升序排列 |
| `has_more` | `boolean` | 是 | 是否存在比 `turns[0]` 更早的历史轮次可供翻页加载 |
| `queued` | `QueuedMessage[]` | 是 | 当前排队等待执行的输入消息列表 |
| `interactions` | `Interaction[]` | 是 | 当前所有活跃交互与控制挂件（含从子 `Slot` 冒泡的条目） |
| `slots` | `SlotSummary[]` | 是 | 二级多态槽位的轻量摘要列表 |

客户端可以按需减少列表和快照中的内容。省略这些参数时返回完整目录和全部槽位摘要。

- `sessions.get_sessions` 和 `sessions.watch_sessions` 接受 `summary_only: true`。此时 `selections`、`commands`、`actions` 均为空数组，可通过 `sessions.get_session` 读取完整会话信息。
- `sessions.get_snapshot` 和 `sessions.watch` 接受 `include_commands: false` 和 `slot_kinds`。前者令 `session.commands` 为空数组，客户端可用 `sessions.get_commands` 单独读取命令。后者只保留指定类型的槽位摘要，传空数组时不返回槽位摘要。订阅的后续更新遵循相同的筛选条件。

当用户向上滚动浏览更早历史时，客户端调用 `sessions.get_timeline({ session_id, slot_id?, epoch?, before_turn_seq?, max_turns })`，服务端返回 `TimelineSlice`：

```ts
interface TimelineSlice {
  epoch: string;
  turns: Turn[];     // 按 turn.seq 严格升序排列，且严格保证 turns.length <= max_turns
  has_more: boolean; // 是否仍有更早的历史轮次
}
```

传入 `before_turn_seq` 时，所有返回轮次均满足 `turn.seq < before_turn_seq`；若传入的 `epoch` 与会话当前 `epoch` 不一致（例如期间发生了 `rewind`），服务端返回 `epoch_mismatch` 提示客户端刷新当前快照。

### 4.2 轮次（`Turn`）与三重标识符机制

每个 `Turn` 包含 `{ id, stable_id?, seq, status, started_at, ended_at?, error?, checkpoint?, items, ext? }`，其中 `status` 为 `"running" | "completed" | "interrupted" | "error"`，`checkpoint: { files_restorable: boolean }` 标记该轮次是否具备可恢复的文件检查点。

在集成多种底层 Agent 时，部分运行时在流式输出完毕落盘后才生成持久 UUID，而前端列表渲染与协议调用又需要从首帧起就恒定不变的主键。为此，AAP 将标识符拆分为三个正交字段：

| 字段 | 适用对象 | 必填 | 稳定性范围 | 设计机制与作用 |
| --- | --- | --- | --- | --- |
| **`id`** | `Turn`、`TimelineItem` | 是 | 当前 `epoch` 内唯一且恒定不变 | **协议内归约与调用主键**。`upsert` 整项替换、`Interaction` 的 `turn_id` / `item_id` 关联及 `fork` / `rewind` 入参统一使用 `id`，确保前端组件在流式全周期内无需重挂载 |
| **`stable_id`** | `Turn`、`TimelineItem` | 否 | 跨进程重启、跨 `epoch` 持久不变 | **外部持久化关联锚点**。允许底层在流式结束拿到原生持久 ID 后通过 `turn_upsert` / `item_upsert` 晚绑定补填，无需改动 `id` |
| **`client_msg_id`** | `QueuedMessage`、`UserItem` | 否 | 发送期短期回显 | **发送幂等与乐观气泡对齐键**。服务端据此拦截网络重试造成的重复提交，发送端据此将本地乐观消息或排队消息无闪烁合并为正式 `UserItem` |

### 4.3 时间线条目（`TimelineItem`）

同一 `Turn.items` 数组内的条目按 `item.seq` 严格升序排列，并在流式生成期间以整项替换（`item_upsert`）更新最新内容（取代传统的逐字符 Token Delta 流拼接）：

| `type` | 专有字段 | 说明 |
| --- | --- | --- |
| `"user"` | `client_msg_id?`, `command?: { id, name, args? }`, `parts: ContentPart[]` | 用户提交的输入消息或触发的 `turn` 类斜杠命令 |
| `"message"` | `parts: ContentPart[]` | Agent 生成的正文回复 |
| `"thinking"` | `text: string`, `redacted?: boolean` | 模型的推理过程文本；`redacted: true` 表示推理原文已由模型服务商脱敏 |
| `"tool"` | `title`, `kind`, `status`, `input?`, `output?`, `locations?`, `diffs?` | 工具执行记录。`kind` 取值 `"read" \| "edit" \| "write" \| "delete" \| "execute" \| "search" \| "fetch" \| "mcp" \| "other"`；`status` 取值 `"pending" \| "in_progress" \| "completed" \| "failed"` |
| `"slot_ref"` | `slot_id: ID`, `role?: SlotRole`, `title: string` | 在时间线流中嵌入指向二级 `Slot`（子代理、计划文档、产物）的锚点卡片 |
| `"notice"` | `kind: "compaction" \| "info" \| "warning" \| string`, `title`, `detail?` | 上下文自动压缩提示或会话级系统通知 |
| `"custom:<name>"` | `title: string`, `data: unknown` | 带命名空间前缀的扩展结构化条目 |

### 4.4 内容块（`ContentPart`）与宿主文件路径机制

为使实时控制流与状态快照的体积与媒体文件大小解耦，`ContentPart` 对代码引用与二进制附件统一采用**宿主文件系统路径（`path`）引用机制**：

| `type` | 字段定义 | 机制说明 |
| --- | --- | --- |
| `"text"` | `{ type: "text", text: string }` | UTF-8 纯文本或 Markdown 内容 |
| `"file_ref"` | `{ type: "file_ref", path: string, label?: string, start_line?: integer, end_line?: integer }` | 工作区文件或指定行号范围引用（行号为正整数） |
| `"attachment"` | `{ type: "attachment", path: string, media_type?: string, name?: string, size_bytes?: integer }` | 位于 Agent 宿主文件系统上的图像、音频或文档路径及文件元信息；协议帧本身不内联二进制编码数据 |
| `"snippet"` | `{ type: "snippet", text: string, language?: string, source_path?: string }` | 轻量纯文本代码或选区摘录 |

---

## 5. 声明式常驻控制栏（Selections）

`Selections` 采用**交互控件形态（`kind`）**与**业务语义角色（`role`）**双层解耦设计，使客户端既能为已知角色（模型、模式、权限、推理强度）匹配专属图标与紧凑标签，又能在不修改代码的情况下显示新增的配置项：

| 字段 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `id` | `string` | 是 | 配置项唯一键（如 `"model"`、`"mode"`、`"effort"`） |
| `kind` | `"single" \| "multi" \| "toggle"` | 是 | 控件形态：单选下拉、多选集合或布尔开关 |
| `role` | `string` | 是 | 标准语义角色含 `"model"`、`"mode"`、`"permission"`、`"sandbox"`、`"effort"`、`"toolset"` 及扩展角色 |
| `label` | `string` | 是 | 配置项名称 |
| `placement` | `"primary" \| "overflow"` | 否 | 建议放置在主输入工具栏或二级更多菜单 |
| `tone` | `Tone` | 否 | 当前选中态的语义强调色（例如全自动权限模式使用 `"warning"` 或 `"danger"`） |
| `disabled` | `boolean` | 否 | 当前是否禁用编辑 |
| `disabled_reason` | `string` | 否 | 禁用原因说明 |
| `value` | `string \| boolean` | 否 | `kind` 为 `"single"` 或 `"toggle"` 时的当前选中值 |
| `values` | `string[]` | 否 | `kind` 为 `"multi"` 时的当前选中值数组 |
| `options` | `SelectionOption[]` | 否 | 候选列表，每项含 `{ value, label, short_label?, description?, group?, tone?, badges? }` |
| `ext` | `ExtMap` | 否 | 命名空间扩展字段 |

客户端调用 `sessions.set_selections({ session_id, values })` 提交目标键值后，服务端在同一事务内完成级联重算（例如切换模型后同步刷新可用的 `effort` 档位与 `capabilities.input_image`），返回更新后的完整 `Selection[]` 并广播 `session_upsert`。

---

## 6. 斜杠命令与技能目录（Commands）

`Commands` 同时服务于新建会话前的命令自动补全（经 `agents.inspect_context`）和会话内命令触发，并通过 `execution` 显式区分对话模板与即时系统动作：

| 字段 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `id` | `string` | 是 | 命令唯一标识 |
| `name` | `string` | 是 | 斜杠触发名（不含前导 `/`） |
| `title` | `string` | 否 | 可读标题 |
| `description` | `string` | 否 | 命令功能说明 |
| `source` | `string` | 否 | `"builtin"` \| `"project"` \| `"user"` \| `"mcp"` 或扩展来源 |
| `execution` | `"turn" \| "action"` | 是 | **`"turn"`**：作为对话轮次经 `sessions.send` 发送并在时间线生成用户消息；**`"action"`**：作为即时系统动作经 `sessions.run_command` 直接执行（如上下文整理或状态自检） |
| `args` | `{ mode: "none" \| "optional" \| "required", placeholder?: string }` | 否 | 参数要求与占位提示 |
| `disabled` | `boolean` | 否 | 当前是否禁用 |
| `disabled_reason` | `string` | 否 | 禁用原因说明 |
| `ext` | `ExtMap` | 否 | 命名空间扩展字段 |

---

## 7. 状态化交互与控制挂件（Interactions）

不同于在单条连接上阻塞回调客户端的反向 RPC，AAP 将工具审批、澄清提问、计划审阅、外部授权与运行中目标控制器统一建模为 `Snapshot.interactions` 中的状态条目，由任一在线客户端调用 `sessions.interact({ session_id, interaction_id, action_id, input? })` 响应：

| 字段 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `id` | `ID` | 是 | 交互实例唯一 ID（每轮新的门控请求分配独立 ID） |
| `role` | `string` | 是 | 标准语义含 `"permission"`、`"question"`、`"plan_review"`、`"goal"`、`"external_action"` 及扩展角色 |
| `blocking` | `boolean` | 是 | `true` 表示当前轮次或子槽位正在等待用户决策。`false` 表示任务可以继续，客户端仍应展示可稍后回答的问题或常驻控制器 |
| `title` | `string` | 是 | 交互标题 |
| `summary` | `string` | 否 | 上下文说明文本 |
| `badge` | `{ label: string, tone?: Tone }` | 否 | 状态徽标（如 `"Running"`、`"Step 2/5"`） |
| `metrics` | `{ label: string, value: string }[]` | 否 | 实时统计指标对 |
| `slot_id` | `ID` | 否 | 指向产生该交互的子 `Slot` 或关联审阅的文档 `Slot` |
| `turn_id` | `ID` | 否 | 关联的轮次 `id` |
| `item_id` | `ID` | 否 | 关联的时间线条目 `id`（如请求权限的 `tool` 条目） |
| `actions` | `InteractionAction[]` | 是 | 由四种原子动作组成的交互控件列表 |
| `created_at` | `Instant` | 是 | 创建时间 |
| `expires_at` | `Instant` | 否 | 可选过期时间 |
| `ext` | `ExtMap` | 否 | 命名空间扩展字段 |

四种固定原子动作结构（`InteractionAction`）能够组合表达各 Agent 的原生交互步骤：

1. **`button`**：`{ id, kind: "button", label, tone?, confirm? }` —— 单次触发按钮（如允许执行、拒绝、批准计划、暂停或恢复 Goal）；
2. **`text_input`**：`{ id, kind: "text_input", label, placeholder?, initial_value?, submit_label?, multiline? }` —— 提交文本反馈（如计划修改意见、补充说明），`input` 为 `string`；
3. **`form`**：`{ id, kind: "form", label, fields: FormField[], submit_label? }` —— 多字段结构化表单（含 `text`、`single_select`、`multi_select`，其中 `text` 支持 `secret: true`），`input` 为键值字典；
4. **`open_url`**：`{ id, kind: "open_url", label, url, confirm_label? }` —— 打开外部浏览器完成 OAuth 或第三方鉴权。

---

## 8. 多态懒加载槽位（Slots）

为了在不膨胀主会话首屏快照的前提下承载重型结构化内容，子代理对话、计划文档、步骤清单与长任务输出被隔离在二级容器 `Slot` 中：主会话 `Snapshot.slots` 仅包含轻量 `SlotSummary`，客户端按需调用 `sessions.get_slot` 或订阅 `sessions.watch_slot` 获取完整内容。

### 8.1 槽位摘要（`SlotSummary`）

客户端可以通过 `sessions.get_slots` 读取摘要列表，或通过 `sessions.watch_slots` 订阅列表及其变化。两者都接受可选的 `kinds` 数组，省略时包含全部类型，空数组表示不选取任何类型。读取或订阅单个槽位的完整内容仍使用 `sessions.get_slot` 或 `sessions.watch_slot`。

包含 `{ id, kind, role, title, status, summary?, parent_turn_id?, parent_item_id?, capabilities?, updated_at, ext? }`：
- `kind`：`"timeline" | "document" | "checklist" | "log"`；
- `role`：`"subagent" | "task" | "plan" | "artifact"` 或扩展角色；
- `status`：`"running" | "waiting_interaction" | "ready" | "completed" | "failed" | "cancelled"`；
- `capabilities`：可选的子槽位操作能力 `{ interrupt?, send?, steer? }`，允许客户端单独中断某个子代理或向其直接发送引导消息。

### 8.2 槽位完整快照（`SlotSnapshot`）

`SlotSnapshot` 以顶层 `kind` 作为判别联合标签：

| `kind` | 专有字段 | 承载内容与更新机制 |
| --- | --- | --- |
| `"timeline"` | `slot`, `epoch: string`, `turns: Turn[]`, `has_more: boolean` | 独立子代理（Subagent）对话时间线，复用与主会话完全一致的 `Turn` 归约与 `sessions.get_timeline({ session_id, slot_id })` 分页机制 |
| `"document"` | `slot`, `mime_type: string`, `content: string` | Markdown 计划文档（Plan）或代码文本产物（Artifact），内容变更时推送完整文档快照 |
| `"checklist"` | `slot`, `entries: { id, text, status: "pending" \| "in_progress" \| "completed" \| "skipped" \| "failed" }[]` | 结构化执行步骤或任务清单 |
| `"log"` | `slot`, `text: string`, `truncated?: boolean`, `exit_code?: integer` | 后台任务日志输出与进程退出码 |

清单中单个步骤失败时，其状态为 `failed`。TypeScript 会话引擎在摘要的 `ext` 中提供已完成数 `aap/checklist_done` 和总数 `aap/checklist_total`。只有 `completed` 计入已完成数。存在执行中或失败的步骤时，摘要还会分别提供首个执行中步骤的文本 `aap/checklist_active` 和失败标记 `aap/checklist_failed: true`。

当某个临时 `Slot` 生命周期结束并被移除时，服务端推送 `{ type: "slot_deleted", slot_id }` 事件。

---

## 9. 标准方法总表与流事件定义

### 9.1 方法总表（28 个标准方法）

| 方法名 | 形状 | 只读 | 幂等 | 请求参数 | 返回或流事件类型 |
| --- | --- | --- | --- | --- | --- |
| `agents.get_agents` | Unary | 是 | 是 | `{}` | `{ agents: AgentDescriptor[] }` |
| `agents.watch_agents` | Stream | 是 | 是 | `{}` | `AgentsWatchEvent` |
| `agents.authenticate` | Unary | 否 | 否 | `{ agent?, method_id, input? }` | `AuthenticateResult` |
| `agents.inspect_context` | Unary | 是 | 是 | `{ agent?, cwd?, draft_selections? }` | `InspectContextResponse` |
| `sessions.get_sessions` | Unary | 是 | 是 | `{ agent?, cwd?, cursor?, limit?, summary_only? }` | `{ sessions: Session[], next_cursor? }` |
| `sessions.watch_sessions` | Stream | 是 | 是 | `{ agent?, cwd?, summary_only? }` | `SessionsWatchEvent` |
| `sessions.get_session` | Unary | 是 | 是 | `{ session_id }` | `{ session: Session }` |
| `sessions.create` | Unary | 否 | 是（凭 `client_request_id`） | `{ client_request_id?, agent?, cwd?, title?, selections?, initial_send?, ext? }` | `{ session: Session, send_result?: SendResult }` |
| `sessions.rename` | Unary | 否 | 是 | `{ session_id, title }` | `{ session: Session }` |
| `sessions.delete` | Unary | 否 | 是 | `{ session_id }` | `{ ok: true }` |
| `sessions.fork` | Unary | 否 | 否 | `{ session_id, upto_turn_id?, title? }` | `{ session: Session }` |
| `sessions.rewind` | Unary | 否 | 否 | `{ session_id, after_turn_id: ID \| null, mode? }` | `{ epoch: string }` |
| `sessions.run_action` | Unary | 否 | 否 | `{ session_id, action_id, input? }` | `{ session?, created_session?, deleted?, notice? }` |
| `sessions.get_snapshot` | Unary | 是 | 是 | `{ session_id, max_turns?, include_commands?, slot_kinds?: SlotKind[] }` | `Snapshot` |
| `sessions.get_timeline` | Unary | 是 | 是 | `{ session_id, slot_id?, epoch?, before_turn_seq?, max_turns }` | `TimelineSlice` |
| `sessions.watch` | Stream | 是 | 是 | `{ session_id, max_turns?, include_commands?, slot_kinds?: SlotKind[] }` | `WatchEvent` |
| `sessions.send` | Unary | 否 | 是（凭 `client_msg_id`） | `{ session_id, slot_id?, client_msg_id, parts, command?, delivery? }` | `SendResult` |
| `sessions.cancel_queued` | Unary | 否 | 是 | `{ session_id, queue_id }` | `{ ok: true }` |
| `sessions.promote_queued` | Unary | 否 | 否 | `{ session_id, queue_id, mode: "steer" \| "interrupt_and_send" }` | `SendResult` |
| `sessions.interrupt` | Unary | 否 | 是 | `{ session_id, slot_id? }` | `{ ok: true }` |
| `sessions.set_selections` | Unary | 否 | 是 | `{ session_id, values }` | `{ selections: Selection[] }` |
| `sessions.run_command` | Unary | 否 | 否 | `{ session_id, command_id, args? }` | `{ notice?: string }` |
| `sessions.interact` | Unary | 否 | 否 | `{ session_id, interaction_id, action_id, input? }` | `{ resolved: boolean }` |
| `sessions.get_commands` | Unary | 是 | 是 | `{ session_id }` | `{ commands: Command[] }` |
| `sessions.get_slots` | Unary | 是 | 是 | `{ session_id, kinds?: SlotKind[] }` | `{ slots: SlotSummary[] }` |
| `sessions.watch_slots` | Stream | 是 | 是 | `{ session_id, kinds?: SlotKind[] }` | `SlotsWatchEvent` |
| `sessions.get_slot` | Unary | 是 | 是 | `{ session_id, slot_id, max_turns? }` | `SlotSnapshot` |
| `sessions.watch_slot` | Stream | 是 | 是 | `{ session_id, slot_id, max_turns? }` | `SlotWatchEvent` |

`sessions.send` 与 `sessions.promote_queued` 返回判别联合 `SendResult`：
- `{ outcome: "started", turn_id: ID, item_id: ID }`：已立即启动新轮次；
- `{ outcome: "steered", turn_id: ID, item_id: ID }`：已注入正在执行的当前轮次；
- `{ outcome: "queued", queue_id: ID }`：已进入待发队列。

### 9.2 服务端流事件表

所有 `watch*` 流方法在建立订阅后的**第 1 帧固定发送所选范围的完整当前快照**，从而消除「先拉取快照再建立流订阅」之间的事件丢失窗口。

| 订阅方法 | 事件 `type` | 核心载荷字段 | 说明 |
| --- | --- | --- | --- |
| `agents.watch_agents` | `agents_snapshot` | `agents: AgentDescriptor[]` | 订阅建立首帧必发 |
| `agents.watch_agents` | `agent_upsert` | `agent: AgentDescriptor` | 单个 Agent 状态或认证信息整项更新 |
| `agents.watch_agents` | `agent_deleted` | `agent_id: string` | Agent 已从宿主卸载 |
| `sessions.watch_sessions` | `sessions_snapshot` | `sessions: Session[]` | 订阅建立首帧必发 |
| `sessions.watch_sessions` | `session_upsert` | `session: Session` | 会话创建或元数据、有效能力、用量更新 |
| `sessions.watch_sessions` | `session_deleted` | `session_id: ID` | 会话已删除 |
| `sessions.watch` | `snapshot` | `snapshot: Snapshot` | 订阅建立首帧必发；`epoch` 轮换时亦直接重发完整 `snapshot` |
| `sessions.watch` | `session_upsert` | `session: Session` | 当前会话元数据或有效能力更新 |
| `sessions.watch` | `session_deleted` | `session_id: ID` | 当前会话已删除 |
| `sessions.watch` | `load_upsert` | `load: Snapshot["load"]` | 会话历史水合状态更新 |
| `sessions.watch` | `turn_upsert` | `epoch: string, turn: Turn` | 轮次创建或轮次整体状态替换 |
| `sessions.watch` | `item_upsert` | `epoch: string, turn_id: ID, item: TimelineItem` | 指定轮次内单个条目的整项幂等替换 |
| `sessions.watch` | `queued_upsert` | `queued: QueuedMessage[]` | 待发消息队列整表更新 |
| `sessions.watch` | `interactions_upsert` | `interactions: Interaction[]` | 活跃交互列表整表更新 |
| `sessions.watch` | `slot_summary_upsert` | `slot: SlotSummary` | 单个子槽位摘要更新 |
| `sessions.watch` | `slot_deleted` | `slot_id: ID` | 子槽位已移除 |
| `sessions.watch_slots` | `slots_snapshot` | `slots: SlotSummary[]` | 订阅建立首帧必发，包含符合筛选条件的全部摘要 |
| `sessions.watch_slots` | `slot_summary_upsert` | `slot: SlotSummary` | 新增或更新单个槽位摘要 |
| `sessions.watch_slots` | `slot_deleted` | `slot_id: ID` | 槽位已移除 |
| `sessions.watch_slot` | `slot_snapshot` | `snapshot: SlotSnapshot` | 订阅建立首帧必发；非 `timeline` 型槽位内容变更时亦发送此事件 |
| `sessions.watch_slot` | `slot_summary_upsert` | `slot: SlotSummary` | 当前子槽位摘要更新 |
| `sessions.watch_slot` | `turn_upsert` / `item_upsert` | 同 `sessions.watch` | `kind === "timeline"` 的子槽位在运行期推送 |
| `sessions.watch_slot` | `slot_deleted` | `slot_id: ID` | 当前子槽位已移除 |

---

## 10. 双层错误模型（Errors）

AAP 将**单次调用失败（`RpcError`）**与**会话领域运行异常（`DomainError`）**分开表达，使网络/参数错误与模型限流/配额耗尽拥有各自清晰的处理路径。

### 10.1 调用层错误（`RpcError`）

当请求本身无法被接纳或执行时，返回 `{ code: RpcErrorCode, message: string, retryable: boolean, details?: Record<string, unknown> }`：

| `code` | 默认 `retryable` | 触发条件与客户端恢复方式 |
| --- | --- | --- |
| `invalid_argument` | `false` | 请求参数违反 Schema 约束或调用条件不成立 |
| `not_found` | `false` | 指定的 `agent`、`session_id`、`slot_id`、`queue_id`、`command_id` 或 `action_id` 不存在 |
| `unauthenticated` | `false` | 目标 Agent 需要先完成认证；客户端可读取 `AgentDescriptor.auth.methods` 引导登录 |
| `unsupported_capability` | `false` | 目标操作对应的 `CapabilityState` 当前未开启 |
| `epoch_mismatch` | `false` | `sessions.get_timeline` 携带的 `epoch` 已轮换；客户端重新获取当前 `Snapshot` 即可对齐 |
| `interaction_closed` | `false` | 目标 `interaction_id` 已被其他在线客户端处理或已随轮次结束关闭 |
| `busy` | `true` | 会话正处于互斥变更期，稍后可安全重试 |
| `payload_too_large` | `false` | 请求载荷超出传输帧上限 |
| `cancelled` | `false` | 请求在完成前被客户端主动取消 |
| `internal` | `false` | 服务端或底层运行时未预期错误（瞬态拥塞断流可将 `retryable` 显式设为 `true`） |

### 10.2 领域运行与水合错误（`DomainError`）

当 RPC 调用成功，但模型推理轮次异常中止（写入 `Turn.error`）或历史会话水合失败（写入 `Snapshot.load.error`）时，结构化错误作为快照的一部分广播给所有在线客户端：

```ts
interface DomainError {
  code:
    | "auth_required"
    | "rate_limited"
    | "quota_exceeded"
    | "context_overflow"
    | "model_unavailable"
    | "session_corrupted"
    | "provider_error"
    | (string & {});
  message: string;
  retryable: boolean;
}
```

---

## 11. 安全机制与可选演进方向

1. **纯数据驱动的声明式界面**：所有控制栏、命令与交互表单均由固定 Schema 的声明式数据描述并由客户端原生组件渲染，从根源上隔离跨站脚本执行风险。
2. **敏感凭据单向提交**：标记为 `secret: true` 的表单字段仅在 `agents.authenticate` 或 `sessions.interact` 请求中单向传入，服务端在 `Session`、`Snapshot`、`Selections`、错误详情与日志中均做脱敏隔离。
3. **候选引用检索扩展预留**：针对输入栏 `@` 提及补全（内置子代理、工作区符号、MCP 资源），后续小版本可通过可选只读查询 `agents.search_mentions({ agent?, cwd?, query })` 扩展，生成的消息条目继续复用标准 `file_ref` 内容块。
