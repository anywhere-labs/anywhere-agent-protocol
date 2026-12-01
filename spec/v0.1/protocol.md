# Anywhere Agent Protocol (AAP) — v0.1 业务协议规范

> 状态：v0.1 定稿草案（Draft）
> 配套文档：[状态机与通信不变量](invariants.md) · [传输层映射规范](transports.md)

---

## 1. 概述与基础约定

AAP 定义消费端（UI 客户端、CLI、上层编排器）与 Agent 运行时（原生 AAP Agent 或各类 Adapter）之间的**轻量会话业务协议**。

### 1.1 基础标量与扩展槽
- `ID`：非空 UTF-8 字符串（`minLength: 1`）。
- `Instant`：RFC 3339 时间戳字符串（如 `"2026-12-01T10:30:00Z"`）。
- `Seq`：非负安全整数（`0 .. 2^53 - 1`）。**仅要求在同一作用域内严格单调递增（`a < b`），禁止客户端假设从 `0` 开始或步长为 `1`。**
- `ExtMap`：`Record<string, unknown>`，所有键必须带厂商/模块命名空间前缀（格式 `"<namespace>/<key>"`，如 `"claude/thinking_budget"`）。客户端遇到不认识的 `ext` 键或未知可选字段时**必须静默忽略**。

### 1.2 通信形态限制
AAP 协议层**仅使用两种单向调用形态**（严禁任何 `Agent → Client` 反向请求）：
- **Unary**：`Client → Agent` 单次请求-响应；
- **Server Stream**：`Client → Agent` 发起订阅，`Agent → Client` 持续推送状态帧。

---

## 2. 发现、认证与新建前上下文（Agent-Level）

AAP **不设连接级有状态握手锁**。客户端连接建立后可按需随时调用以下幂等方法：

### 2.1 `agent.info`（Unary）
返回协议版本、Agent 基本信息、当前认证状态与静态基础能力：

```ts
interface AgentInfo {
  protocol_version: "0.1";
  agent: {
    name: string; // 如 "codex" | "claude-code" | "my-agent"
    title: string;
    version?: string;
  };
  auth: {
    status: "authenticated" | "unauthenticated" | "expired";
    account_label?: string;
    methods: AuthMethod[];
  };
  capabilities: AgentCapabilities;
  ext?: ExtMap;
}

type AuthMethod =
  | { id: string; kind: "oauth_url"; label: string; description?: string }
  | { id: string; kind: "device_code"; label: string; description?: string }
  | { id: string; kind: "api_key"; label: string; fields: FormField[] }
  | { id: string; kind: "external_cli"; label: string; command_hint: string };
```

### 2.2 `agent.authenticate`（Unary）
当 `auth.status !== "authenticated"` 时，客户端可在未创建任何会话前直接发起认证（例如提交 API Key，或启动 OAuth / Device Code 流程并返回授权链接与核对码）：

```ts
// Request: { method_id: string, input?: Record<string, string> }
type AuthenticateResult =
  | { status: "authenticated"; account_label?: string }
  | { status: "pending_external"; url?: string; user_code?: string; instructions?: string };
```

### 2.3 `agent.inspect_context`（Unary，新建会话前无状态预取）
在用户尚未创建会话、仅选定工作目录 `cwd`（或正在切换草稿选项）时，一次性返回该目录下的可用 `selections`（模型/模式/权限等）、`commands`（含项目级自定义命令与 Skills）及有效能力，彻底取代有状态预热进程池：

```ts
interface InspectContextRequest {
  cwd?: string;
  draft_selections?: Record<string, SelectionValue>;
}

interface InspectContextResponse {
  cwd?: string;
  capabilities: SessionCapabilities;
  selections: Selection[];
  commands: Command[];
}
```

---

## 3. 会话元信息与能力（Session）

```ts
interface Session {
  id: ID;
  title: string;
  cwd?: string;
  status: "idle" | "running" | "error";
  created_at: Instant;
  updated_at: Instant;
  capabilities: SessionCapabilities;
  selections: Selection[];
  commands: Command[];
  usage?: UsageSummary; // 纯只读数值指标（上下文占用、token 与开销）
  forked_from?: { session_id: ID; turn_id?: ID };
  ext?: ExtMap;
}

interface SessionCapabilities {
  steer: boolean; // 是否支持运行中插话
  queue: boolean; // 是否支持运行中消息排队
  fork: boolean; // 是否支持从指定 Turn 分叉新会话
  rewind: boolean; // 是否支持回退截断历史 Turn
  input_modalities: ("text" | "image" | "audio" | "file")[];
}

interface UsageSummary {
  context_used_tokens?: number;
  context_limit_tokens?: number;
  input_tokens?: number;
  output_tokens?: number;
  cost_usd?: number;
}
```

> **边界约束**：`Session` 不包含上层工作台私有的 UI 偏好字段（如 `device_id`、`pinned`、`unread`、`sort_key`），这些应由宿主应用在本地或自有业务层维护。

---

## 4. 时间线、身份分工与内容模型（Timeline & Content）

### 4.1 快照 `Snapshot` 与二维序号 `(turn.seq, item.seq)`

```ts
interface Snapshot {
  session: Session;
  load: {
    state: "loading" | "ready" | "failed";
    error?: DomainError;
  };
  /** 时间线 ID 连续性承诺标识（Continuity Token） */
  epoch: string;
  turns: Turn[]; // 按 turn.seq 严格升序排列
  has_more: boolean; // 是否还有更早的 Turn 可通过 before_turn_seq 拉取
  queued: QueuedMessage[]; // 当前排队待发的输入
  interactions: Interaction[]; // 当前活跃交互与控制挂件（含从子 Slot 冒泡的项）
  slots: SlotSummary[]; // 二级重内容槽位摘要列表
}

interface Turn {
  id: ID; // 当前 epoch 内绝对稳定主键
  stable_id?: string; // 跨重启/跨 epoch 持久身份（可选）
  seq: Seq; // 轮间严格递增序号（用于排序与 before_turn_seq 分页）
  status: "running" | "completed" | "interrupted" | "error";
  started_at: Instant;
  ended_at?: Instant;
  error?: DomainError;
  items: TimelineItem[]; // 按 item.seq 严格升序排列
  ext?: ExtMap;
}
```

### 4.2 三类 ID 的严格分工（必读）

| 字段 | 必选性 | 稳定性保证 | 职责边界 |
| --- | --- | --- | --- |
| **`id`** | **必选** | 当前 `epoch` 内绝对唯一、永不改名 | **协议内唯一渲染与调用主键**：客户端列表 `key`、`upsert` 覆盖、`Interaction` 关联的 `turn_id / item_id`、`fork / rewind` 入参，**一律只传 `id`** |
| **`stable_id`** | 可选 | 跨进程重启、跨 `epoch` 持久不变 | **外部持久化外挂锚点**：供上层产品挂载发信人/设备 Sidecar、书签或跨重启深链接。支持**晚绑定补填**（流式首帧为空、落盘拿到原生 UUID 后经 `item_upsert` 补填而不改 `id`）；无持久 ID 的底层诚实留空 |
| **`client_msg_id`** | 可选（仅用户侧输入） | 发送端生成的幂等键回显 | **发送端短期去重与乐观气泡认亲**：供发送端防重试双发，以及将本地乐观气泡/排队气泡无闪烁过渡为正式 `user` Item；**无需落盘持久化** |

### 4.3 条目 `TimelineItem` 与标准内容块 `ContentPart`

所有流式更新一律整项替换（`item_upsert`），不做字符级 delta 拼接：

```ts
interface ItemBase {
  id: ID;
  stable_id?: string;
  seq: Seq; // 本 Turn 内严格递增序号
  ext?: ExtMap;
}

type TimelineItem =
  | (ItemBase & {
      type: "user";
      client_msg_id?: string;
      command?: { id: string; name: string; args?: string };
      parts: ContentPart[];
    })
  | (ItemBase & {
      type: "message";
      parts: ContentPart[];
    })
  | (ItemBase & {
      type: "thinking";
      text: string;
      redacted?: boolean;
    })
  | (ItemBase & {
      type: "tool";
      title: string;
      kind: "read" | "edit" | "write" | "delete" | "execute" | "search" | "fetch" | "mcp" | "other";
      status: "pending" | "in_progress" | "completed" | "failed";
      input?: unknown;
      output?: unknown;
      locations?: { path: string; start_line?: number; end_line?: number }[];
      diffs?: { path: string; old_text?: string; new_text: string }[];
    })
  | (ItemBase & {
      type: "slot_ref"; // 在聊天时间线原位锚定某张子代理/Plan/Artifact 卡片
      slot_id: ID;
      role?: SlotRole;
      title: string;
    })
  | (ItemBase & {
      type: "notice";
      kind: "compaction" | "info" | "warning" | (string & {});
      title: string;
      detail?: string;
    })
  | (ItemBase & {
      type: `custom:${string}`; // 自定义扩展条目，未知类型客户端按 title 折叠展示
      title: string;
      data: unknown;
    });

type ContentPart =
  | { type: "text"; text: string }
  | { type: "file_ref"; uri: string; label?: string; start_line?: number; end_line?: number }
  | { type: "snippet"; text: string; language?: string; source_uri?: string }
  | {
      type: "media";
      media_type: string; // MIME，如 "image/png"
      name?: string;
      data_base64?: string; // 内联小附件
      uri?: string; // 本地路径或外部存储引用
    };
```

---

## 5. `Selections`：声明式常驻控制栏

用「基础值形态 `kind` + 预设语义角色 `role`」统一表达模型、模式、权限、沙箱、推理强度与工具开关。服务端负责处理跨项联动，客户端零硬编码分支：

```ts
type SelectionValue = string | boolean | string[];
type Tone = "default" | "accent" | "warning" | "danger" | "success";

interface Selection {
  id: string;
  kind: "single" | "multi" | "toggle";
  role: "model" | "mode" | "permission" | "sandbox" | "effort" | "toolset" | (string & {});
  label: string;
  placement?: "primary" | "overflow";
  tone?: Tone;
  disabled?: boolean;
  disabled_reason?: string;

  value?: string | boolean; // single 为 string，toggle 为 boolean
  values?: string[]; // multi 为 string[]
  options?: {
    value: string;
    label: string;
    short_label?: string; // 输入框紧凑胶囊文案
    description?: string;
    group?: string;
    tone?: Tone;
    badges?: string[]; // 如 ["vision", "1M"]
  }[];
  ext?: ExtMap;
}
```

- **降级规则**：客户端不认识某个扩展 `role` 时，必须按 `kind`（单选下拉、多选勾选、布尔开关）正常渲染。

---

## 6. `Commands`：斜杠命令、技能与动作目录

显式区分「进入对话轮次的模板/Skill（`turn`）」与「立即执行的系统动作（`action`）」：

```ts
interface Command {
  id: string;
  name: string; // 不带前导 "/"，如 "compact"、"review"、"goal"
  title?: string;
  description?: string;
  source?: "builtin" | "project" | "user" | "mcp" | (string & {});
  execution: "turn" | "action";
  args?: {
    mode: "none" | "optional" | "required";
    placeholder?: string;
  };
  disabled?: boolean;
  disabled_reason?: string;
  ext?: ExtMap;
}
```

- `execution === "turn"`：通过 `sessions.send` 发送（携带 `command: { id, args }` 及可选 `parts`），生成或插入对话 `Turn`。
- `execution === "action"`：通过 Unary `sessions.run_command` 直接执行（如 `/compact`、状态自检、重载配置、触发登录交互等），不伪装成普通聊天气泡排队。

---

## 7. `Interactions`：声明式活跃交互与状态挂件（无 `revision`）

不强求不同 Agent 拥有相同的业务工作流，而是通过**展示头 + 4 种有限原子动作**如实承载各家原生的权限审批、提问表单、计划确认（如 `ExitPlanMode`）与持续控制条（如 Codex / Claude 的 `Goal`）：

```ts
interface Interaction {
  id: ID; // 唯一身份；新一轮审阅必须分配新 id，严禁复用旧 id 累加版本号
  role: "permission" | "question" | "plan_review" | "goal" | "external_action" | (string & {});
  /**
   * true  = 阻塞门控（Agent 正等待用户拍板，侧栏/通知应高亮提醒）
   * false = 非阻塞常驻控制条（如运行中/已暂停的 Goal 状态栏）
   */
  blocking: boolean;
  title: string;
  summary?: string;
  badge?: { label: string; tone?: Tone };
  metrics?: { label: string; value: string }[]; // 如 [{ label: "轮次", value: "3" }]

  // 关联上下文（来自子 Slot 时携带 slot_id 自动冒泡到主会话）
  slot_id?: ID;
  turn_id?: ID;
  item_id?: ID;

  actions: InteractionAction[];
  created_at: Instant;
  expires_at?: Instant;
  ext?: ExtMap;
}

type InteractionAction =
  | {
      id: string;
      kind: "button"; // 一键动作：允许一次、本会话允许、暂停、恢复、清除、同意并执行…
      label: string;
      tone?: Tone;
      confirm?: string; // 可选二次确认提示文案
    }
  | {
      id: string;
      kind: "text_input"; // 展开文本输入：拒绝并给反馈、提交计划修改意见、编辑 Goal 正文…
      label: string;
      placeholder?: string;
      initial_value?: string;
      submit_label?: string;
      multiline?: boolean;
    }
  | {
      id: string;
      kind: "form"; // 结构化问答表单（对齐 AskUserQuestion / MCP elicitation）
      label: string;
      fields: FormField[];
      submit_label?: string;
    }
  | {
      id: string;
      kind: "open_url"; // 外部网页授权跳转 + 确认
      label: string;
      url: string;
      confirm_label?: string;
    };

interface FormField {
  id: string;
  label: string;
  description?: string;
  required?: boolean;
  input:
    | { type: "text"; placeholder?: string; secret?: boolean; default_value?: string }
    | { type: "single_select"; options: { value: string; label: string; description?: string }[]; allow_custom?: boolean }
    | { type: "multi_select"; options: { value: string; label: string; description?: string }[]; allow_custom?: boolean };
}
```

---

## 8. `Slots`：多态重内容懒加载容器（无 `revision`）

凡是体积可能较大、独立演进、在主对话中只需挂摘要或引用卡片、用户点开才拉详情的内容，统一放入 `Slots`：

```ts
type SlotRole = "subagent" | "task" | "plan" | "artifact" | (string & {});

interface SlotSummary {
  id: ID;
  kind: "timeline" | "document" | "checklist" | "log";
  role: SlotRole;
  title: string;
  status: "running" | "waiting_interaction" | "ready" | "completed" | "failed" | "cancelled";
  summary?: string;
  parent_turn_id?: ID;
  parent_item_id?: ID;
  capabilities?: {
    interrupt?: boolean; // 是否支持单独中断该 Slot
    send?: boolean; // 是否支持向该 timeline Slot 直接发消息/插话
  };
  updated_at: Instant;
  ext?: ExtMap;
}

type SlotSnapshot =
  | {
      slot: SlotSummary & { kind: "timeline" };
      epoch: string;
      turns: Turn[]; // 与主会话完全同构的 Turn/Item 结构
      has_more: boolean;
    }
  | {
      slot: SlotSummary & { kind: "document" }; // 如长篇 Markdown Plan、设计稿、代码产物（整份最新态替换）
      mime_type: string; // 如 "text/markdown"
      content: string;
    }
  | {
      slot: SlotSummary & { kind: "checklist" }; // 如实时步骤看板
      entries: { id: string; text: string; status: "pending" | "in_progress" | "completed" | "skipped" }[];
    }
  | {
      slot: SlotSummary & { kind: "log" }; // 如后台常驻进程标准输出快照
      text: string;
      truncated?: boolean;
      exit_code?: number;
    };
```

---

## 9. 核心方法全表（Method Surface）

| 方法 | 形态 | 请求核心参数 | 返回 / 推送内容 |
| --- | --- | --- | --- |
| `agent.info` | Unary | `{}` | `AgentInfo` |
| `agent.authenticate` | Unary | `{ method_id, input? }` | `AuthenticateResult` |
| `agent.inspect_context` | Unary | `{ cwd?, draft_selections? }` | `{ cwd?, capabilities, selections, commands }` |
| `sessions.list` | Unary | `{ cwd?, cursor?, limit? }` | `{ sessions: SessionSummary[], next_cursor? }` |
| `sessions.watch_list` | Stream | `{ cwd? }` | `session_list_upsert` / `session_deleted` |
| `sessions.create` | Unary | `{ cwd?, title?, selections?, initial_send? }` | `{ session: Session, send_result?: SendResult }` |
| `sessions.delete` | Unary | `{ session_id }` | `{ ok: true }` |
| `sessions.get_snapshot` | Unary | `{ session_id, epoch?, before_turn_seq?, limit_turns? }` | `Snapshot`（分页时返回更早的 `turns` 切片与 `has_more`） |
| `sessions.watch` | Stream | `{ session_id, include_snapshot?: boolean }` | `WatchEvent`（见 9.1） |
| `sessions.send` | Unary | `{ session_id, slot_id?, client_msg_id, parts, command?, delivery?: "auto" \| "steer" \| "queue" }` | `SendResult`（接纳即毫秒级返回，绝不阻塞等回合跑完） |
| `sessions.cancel_queued` | Unary | `{ session_id, queue_id }` | `{ ok: true }` |
| `sessions.interrupt` | Unary | `{ session_id, slot_id? }` | `{ ok: true }` |
| `sessions.set_selections` | Unary | `{ session_id, values: Record<string, SelectionValue> }` | `{ selections: Selection[] }`（服务端级联重算后整份返回） |
| `sessions.run_command` | Unary | `{ session_id, command_id, args? }` | `{ notice?: string }` |
| `sessions.interact` | Unary | `{ session_id, interaction_id, action_id, input? }` | `{ resolved: boolean }`（首答或幂等目标态生效） |
| `sessions.fork` | Unary | `{ session_id, turn_id, title? }` | `{ session: Session }` |
| `sessions.rewind` | Unary | `{ session_id, to_turn_id }` | `{ epoch: string }` |
| `sessions.get_slot` | Unary | `{ session_id, slot_id, epoch?, before_turn_seq?, limit_turns? }` | `SlotSnapshot` |
| `sessions.watch_slot` | Stream | `{ session_id, slot_id, include_snapshot?: boolean }` | `SlotWatchEvent`（整份替换或同构 `turn_upsert / item_upsert`） |

### 9.1 `SendResult` 与 `WatchEvent`

```ts
type SendResult =
  | { outcome: "started"; turn_id: ID; item_id: ID }
  | { outcome: "steered"; turn_id: ID; item_id: ID }
  | { outcome: "queued"; queue_id: ID };

type WatchEvent =
  | { type: "snapshot"; snapshot: Snapshot } // 首帧，或 epoch 切换/rewind 后整份重置
  | { type: "session_upsert"; session: Session }
  | { type: "load_upsert"; load: Snapshot["load"] }
  | { type: "turn_upsert"; epoch: string; turn: Turn }
  | { type: "item_upsert"; epoch: string; turn_id: ID; item: TimelineItem }
  | { type: "queued_upsert"; queued: QueuedMessage[] }
  | { type: "interactions_upsert"; interactions: Interaction[] }
  | { type: "slot_summary_upsert"; slot: SlotSummary };
```

---

## 10. 错误分类（Errors）

### 10.1 调用层错误（RPC Error）
请求当场失败时返回 `{ code: RpcErrorCode, message: string, retryable: boolean, details?: Record<string, unknown> }`：
- `invalid_argument`（参数不合法或重复冲突的 `client_msg_id`）
- `not_found`（`session_id` / `slot_id` / `turn_id` 不存在）
- `unauthenticated`（Agent 尚未认证，引导读取 `agent.info().auth`）
- `unsupported_capability`（调用了当前 `capabilities` 未开启的能力，如 `fork` / `rewind` / `steer`）
- `epoch_mismatch`（携带过期 `epoch` 请求 `before_turn_seq` 分页时返回，客户端重拉最新 `Snapshot` 即可）
- `interaction_closed`（一次性 `Interaction` 已被其他端率先处理或已取消，属于良性幂等竞态提示）
- `busy`（显式要求立即执行但当前正忙且未允许排队）
- `cancelled`（客户端主动取消该次传输请求）
- `internal`（未预期内部异常）

### 10.2 领域运行/加载错误（`DomainError`，挂载在 `Turn.error` 或 `Snapshot.load.error`）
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

## 11. 安全注意事项

1. **禁止动态下发可执行脚本**：`Selections`、`Commands` 与 `Interactions` 仅传递纯数据描述与文案，严禁由服务端下发供客户端执行的任意代码或 HTML。
2. **敏感信息隔离**：API Key 类型表单字段必须标记 `secret: true`，且敏感凭据值绝不回显在 `Snapshot`、`Selections` 或日志中。
3. **文件路径引用边界**：`ContentPart(type: "file_ref")` 中的路径相对于会话所在的 Agent 运行环境解释，Adapter 应对越界路径与符号链接逃逸遵循底层 Agent 的沙箱与审批策略。
