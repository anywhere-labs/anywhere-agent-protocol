# Anywhere Agent Protocol (AAP) — v0.1 业务协议规范

> 状态：v0.1 定稿草案（Draft）
> 配套文档：[状态机与通信不变量](invariants.md) · [传输层映射规范](transports.md)

---

## 1. 概述与基础约定

AAP 定义消费端（UI 客户端、CLI、上层编排器）与 Agent 运行时（原生 AAP Agent、多 Agent 宿主或各类 Adapter）之间的**轻量会话业务协议**。

### 1.1 基础标量与扩展槽
- `ID`：非空 UTF-8 字符串（`minLength: 1`）。
- `Instant`：RFC 3339 时间戳字符串（如 `"2026-12-01T10:30:00Z"`）。
- `Seq`：非负安全整数（`0 .. 2^53 - 1`）。**仅要求在同一作用域内严格单调递增（`a < b`），禁止客户端假设从 `0` 开始或步长为 `1`。**
- `ExtMap`：`Record<string, unknown>`，所有键必须带厂商/模块命名空间前缀（格式 `"<namespace>/<key>"`，如 `"claude/thinking_budget"`）。客户端遇到不认识的 `ext` 键或未知可选字段时**必须静默忽略**。

### 1.2 核心约束摘要
- **仅单向调用与状态流**：只使用 `Client → Agent` 的 **Unary** 调用与 **Server Stream** 订阅，严禁任何 `Agent → Client` 反向 RPC。
- **严禁内联 Base64 二进制**：所有图片、音频、PDF 等文件与代码引用一律传递**文件系统路径 `path`**，不在协议帧中传输任何 Base64 编码文件内容。
- **无流式 Delta、无 `revision` 版本锁**：实时流一律采用按 `id` 的整项幂等替换。

---

## 2. Agent 发现、认证监听与新建前上下文（Agents）

AAP 不设连接级有状态握手锁，且统一兼容「单 Agent 进程（返回长度为 1 的数组）」与「多 Agent 聚合宿主」。

### 2.1 `agents.get_agents` 与 `agents.watch_agents`
查询或实时订阅当前端点可用的 Agent 列表及其认证/就绪状态（例如用户在外部浏览器完成 OAuth 登录后，通过 `watch_agents` 实时收到 `agent_upsert`）：

```ts
interface AgentDescriptor {
  id: string; // 如 "codex" | "claude-code" | "pi"
  title: string;
  version?: string;
  protocol_version: "0.1";
  status: "ready" | "starting" | "unauthenticated" | "error";
  error_message?: string;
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

type AgentsWatchEvent =
  | { type: "agents_snapshot"; agents: AgentDescriptor[] }
  | { type: "agent_upsert"; agent: AgentDescriptor }
  | { type: "agent_deleted"; agent_id: string };
```

### 2.2 `agents.authenticate`（Unary）
```ts
// Request: { agent?: string, method_id: string, input?: Record<string, string> }
type AuthenticateResult =
  | { status: "authenticated"; account_label?: string }
  | { status: "pending_external"; url?: string; user_code?: string; instructions?: string };
```

### 2.3 `agents.inspect_context`（Unary，新建会话前无状态预取）
在创建会话前按选定 `agent` 与目录 `cwd`（及草稿 `selections`）无状态预取有效能力、`selections` 与项目级 `commands`：

```ts
interface InspectContextRequest {
  agent?: string;
  cwd?: string;
  draft_selections?: Record<string, SelectionValue>;
}

interface InspectContextResponse {
  agent: { id: string; title?: string; version?: string };
  cwd?: string;
  capabilities: SessionCapabilities;
  selections: Selection[];
  commands: Command[];
}
```

---

## 3. 会话元信息、动态有效能力与扩展动作（Session）

### 3.1 动态有效能力模型（Effective Capability，无 `revision`）
客户端**禁止**根据 `session.status` 或模型名自行推断按钮可用性，一律以服务端实时计算并随 `session_upsert` 推送的 `CapabilityState` 为准：

```ts
interface CapabilityState {
  /** 该 Agent/驱动是否支持此项能力（false 时客户端直接隐藏入口） */
  supported: boolean;
  /** 此刻在该会话状态下是否可调用（false 时客户端置灰禁用，可展示 reason） */
  available: boolean;
  /** 不可用原因标识或简短提示，如 "turn_running" | "no_active_turn" | "model_no_vision" */
  reason?: string;
}

interface SessionCapabilities {
  send: CapabilityState; // 空闲直发新 Turn
  steer: CapabilityState; // 运行中向当前 Turn 插话
  queue: CapabilityState; // 运行中将输入加入排队区
  interrupt: CapabilityState; // 中断当前活跃 Turn
  rename: CapabilityState; // 修改会话标题（sessions.rename）
  delete: CapabilityState; // 删除会话（sessions.delete）
  fork: CapabilityState; // 分叉新会话（sessions.fork）
  rewind: CapabilityState; // 回退截断历史轮次（sessions.rewind）
  set_selections: CapabilityState; // 修改 selections
  run_command: CapabilityState; // 执行 action 类斜杠命令
  input_image: CapabilityState; // 当前会话/所选模型是否接受图片路径附件
  input_audio: CapabilityState; // 当前会话/所选模型是否接受音频路径附件
  input_file: CapabilityState; // 当前会话/所选模型是否接受通用文件路径引用
  [customKey: string]: CapabilityState | undefined;
}

interface AgentCapabilities {
  create_session: CapabilityState;
  get_sessions: CapabilityState;
  watch_sessions: CapabilityState;
  inspect_context: CapabilityState;
  [customKey: string]: CapabilityState | undefined;
}
```

### 3.2 `Session` 与会话扩展动作 `SessionAction`

```ts
interface Session {
  id: ID;
  agent: {
    id: string;
    title?: string;
    version?: string;
  };
  /** 底层运行时原生会话 ID（供本机 CLI 续接或对账） */
  native_session_id?: string;
  title: string;
  summary?: string;
  cwd?: string;
  branch?: string;
  status: "idle" | "running" | "waiting_interaction" | "error";
  turn_count?: number;
  /** 当前 blocking=true 的待处理交互数量（列表无需水合 Snapshot 即可展示待处理徽标） */
  pending_interaction_count?: number;
  created_at: Instant;
  updated_at: Instant;
  capabilities: SessionCapabilities;
  selections: Selection[];
  commands: Command[];
  actions: SessionAction[]; // 除 rename/delete/fork/rewind 外的额外声明式会话动作
  usage?: UsageSummary;
  forked_from?: { session_id: ID; turn_id?: ID };
  ext?: ExtMap;
}

interface SessionAction {
  id: string;
  label: string;
  description?: string;
  kind: "button" | "text_input";
  tone?: Tone;
  confirm?: string;
  placeholder?: string;
  initial_value?: string;
  disabled?: boolean;
  disabled_reason?: string;
  ext?: ExtMap;
}

interface UsageSummary {
  context_used_tokens?: number;
  context_limit_tokens?: number;
  input_tokens?: number;
  output_tokens?: number;
  cost_usd?: number;
}
```

---

## 4. 快照、历史时间线切片与内容模型（Snapshot, Timeline & Content）

### 4.1 当前快照 `Snapshot`、历史切片 `TimelineSlice` 与排队项 `QueuedMessage`

```ts
interface Snapshot {
  session: Session;
  load: {
    state: "loading" | "ready" | "failed";
    error?: DomainError;
  };
  /** 时间线 ID 连续性承诺标识（Continuity Token） */
  epoch: string;
  turns: Turn[]; // 当前尾部轮次，按 turn.seq 严格升序排列
  has_more: boolean; // 是否还有更早的 Turn 可通过 sessions.get_timeline 拉取
  queued: QueuedMessage[]; // 当前排队待发的输入
  interactions: Interaction[]; // 当前活跃交互与控制挂件（含从子 Slot 冒泡的项）
  slots: SlotSummary[]; // 二级重内容槽位摘要列表
}

/** `sessions.get_timeline` 返回的历史时间线切片（严格保证 turns.length <= max_turns） */
interface TimelineSlice {
  epoch: string;
  turns: Turn[]; // 按 turn.seq 严格升序排列，且 turns.length <= max_turns
  has_more: boolean;
}

interface QueuedMessage {
  id: ID;
  client_msg_id?: string;
  parts: ContentPart[];
  command?: { id: string; name: string; args?: string };
  created_at: Instant;
}

interface Turn {
  id: ID; // 当前 epoch 内绝对稳定主键
  stable_id?: string; // 跨重启/跨 epoch 持久身份（可选）
  seq: Seq; // 轮间严格递增序号
  status: "running" | "completed" | "interrupted" | "error";
  started_at: Instant;
  ended_at?: Instant;
  error?: DomainError;
  /** 可选检查点信息，指示回滚到本轮时是否支持连带恢复工作区文件 */
  checkpoint?: { files_restorable: boolean };
  items: TimelineItem[]; // 按 item.seq 严格升序排列
  ext?: ExtMap;
}
```

### 4.2 三类 ID 的严格分工

| 字段 | 必选性 | 稳定性保证 | 职责边界 |
| --- | --- | --- | --- |
| **`id`** | **必选** | 当前 `epoch` 内绝对唯一、永不改名 | **协议内唯一渲染与调用主键**：前端列表 `key`、`upsert` 覆盖、`Interaction` 关联的 `turn_id / item_id`、`fork / rewind` 入参，**一律只传 `id`** |
| **`stable_id`** | 可选 | 跨进程重启、跨 `epoch` 持久不变 | **外部持久化外挂锚点**：支持**晚绑定补填**（流式结束落盘拿到原生 UUID 后经 `item_upsert` 补填而不改 `id`）；无持久 ID 的底层诚实留空 |
| **`client_msg_id`** | 可选（仅用户侧输入） | 发送端生成的幂等键回显 | **发送端短期去重与乐观气泡认亲**：防网络重试双发，并将乐观气泡/排队气泡无闪烁过渡为正式 `user` Item；**无需落盘持久化** |

### 4.3 条目 `TimelineItem` 与标准内容块 `ContentPart`（仅传 FS 路径，严禁 Base64）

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
      type: "slot_ref";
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
      type: `custom:${string}`;
      title: string;
      data: unknown;
    });

/**
 * 标准内容块：严禁任何内联 Base64 二进制！
 * 图片、音频、文档与代码引用一律传递 Agent 所在文件系统的路径 `path`。
 */
type ContentPart =
  | { type: "text"; text: string }
  | {
      type: "file_ref"; // 代码/文档路径及可选行号范围引用（如 @src/index.ts:10-25）
      path: string;
      label?: string;
      start_line?: number;
      end_line?: number;
    }
  | {
      type: "attachment"; // 本地文件系统上的图片/音频/二进制附件路径
      path: string;
      media_type?: string; // MIME，如 "image/png"
      name?: string;
      size_bytes?: number;
    }
  | {
      type: "snippet"; // 轻量纯文本选区摘录
      text: string;
      language?: string;
      source_path?: string;
    };
```

---

## 5. `Selections`：声明式常驻控制栏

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

  value?: string | boolean;
  values?: string[];
  options?: {
    value: string;
    label: string;
    short_label?: string;
    description?: string;
    group?: string;
    tone?: Tone;
    badges?: string[];
  }[];
  ext?: ExtMap;
}
```

---

## 6. `Commands`：斜杠命令、技能与动作目录

```ts
interface Command {
  id: string;
  name: string;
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

---

## 7. `Interactions`：声明式活跃交互与状态挂件（无 `revision`）

```ts
interface Interaction {
  id: ID;
  role: "permission" | "question" | "plan_review" | "goal" | "external_action" | (string & {});
  blocking: boolean;
  title: string;
  summary?: string;
  badge?: { label: string; tone?: Tone };
  metrics?: { label: string; value: string }[];

  slot_id?: ID;
  turn_id?: ID;
  item_id?: ID;

  actions: InteractionAction[];
  created_at: Instant;
  expires_at?: Instant;
  ext?: ExtMap;
}

type InteractionAction =
  | { id: string; kind: "button"; label: string; tone?: Tone; confirm?: string }
  | {
      id: string;
      kind: "text_input";
      label: string;
      placeholder?: string;
      initial_value?: string;
      submit_label?: string;
      multiline?: boolean;
    }
  | { id: string; kind: "form"; label: string; fields: FormField[]; submit_label?: string }
  | { id: string; kind: "open_url"; label: string; url: string; confirm_label?: string };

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
    interrupt?: CapabilityState;
    send?: CapabilityState;
    steer?: CapabilityState;
  };
  updated_at: Instant;
  ext?: ExtMap;
}

type SlotSnapshot =
  | {
      kind: "timeline";
      slot: SlotSummary & { kind: "timeline" };
      epoch: string;
      turns: Turn[];
      has_more: boolean;
    }
  | {
      kind: "document";
      slot: SlotSummary & { kind: "document" };
      mime_type: string;
      content: string;
    }
  | {
      kind: "checklist";
      slot: SlotSummary & { kind: "checklist" };
      entries: { id: string; text: string; status: "pending" | "in_progress" | "completed" | "skipped" }[];
    }
  | {
      kind: "log";
      slot: SlotSummary & { kind: "log" };
      text: string;
      truncated?: boolean;
      exit_code?: number;
    };
```

---

## 9. 核心方法全表（Method Surface）

| 方法 | 形态 | 请求核心参数 | 返回 / 推送内容 |
| --- | --- | --- | --- |
| `agents.get_agents` | Unary | `{}` | `{ agents: AgentDescriptor[] }` |
| `agents.watch_agents` | Stream | `{}` | `AgentsWatchEvent`（首帧推 `agents_snapshot`，后续推 `agent_upsert` / `agent_deleted`） |
| `agents.authenticate` | Unary | `{ agent?, method_id, input? }` | `AuthenticateResult` |
| `agents.inspect_context` | Unary | `{ agent?, cwd?, draft_selections? }` | `{ agent, cwd?, capabilities, selections, commands }` |
| `sessions.get_sessions` | Unary | `{ agent?, cwd?, cursor?, limit? }` | `{ sessions: Session[], next_cursor? }` |
| `sessions.watch_sessions` | Stream | `{ agent?, cwd? }` | `SessionsWatchEvent`（首帧推 `sessions_snapshot`，后续推 `session_upsert` / `session_deleted`） |
| `sessions.get_session` | Unary | `{ session_id }` | `{ session: Session }` |
| `sessions.create` | Unary | `{ agent?, cwd?, title?, selections?, initial_send?, ext? }` | `{ session: Session, send_result?: SendResult }` |
| `sessions.rename` | Unary | `{ session_id, title }` | `{ session: Session }` |
| `sessions.delete` | Unary | `{ session_id }` | `{ ok: true }` |
| `sessions.fork` | Unary | `{ session_id, upto_turn_id?, title? }` | `{ session: Session }`（含开头至 `upto_turn_id` 闭区间；省略则分叉整条会话） |
| `sessions.rewind` | Unary | `{ session_id, after_turn_id: ID \| null, mode?: "conversation" \| "files" \| "both" }` | `{ epoch: string }`（保留 `after_turn_id` 及其之前轮次，移除其后全部轮次；传 `null` 清空全部轮次） |
| `sessions.run_action` | Unary | `{ session_id, action_id, input? }` | `{ session?: Session, created_session?: Session, deleted?: boolean, notice?: string }` |
| `sessions.get_snapshot` | Unary | `{ session_id, max_turns? }` | `Snapshot`（当前时刻快照，尾部 `turns.length <= max_turns`） |
| `sessions.get_timeline` | Unary | `{ session_id, slot_id?, epoch?, before_turn_seq?, max_turns }` | `TimelineSlice`（严格保证 `turns.length <= max_turns`） |
| `sessions.watch` | Stream | `{ session_id, max_turns? }` | `WatchEvent`（首帧必发 `snapshot`，见 9.1） |
| `sessions.send` | Unary | `{ session_id, slot_id?, client_msg_id, parts, command?, delivery?: "auto" \| "steer" \| "queue" }` | `SendResult`（接纳即毫秒级返回） |
| `sessions.cancel_queued` | Unary | `{ session_id, queue_id }` | `{ ok: true }` |
| `sessions.promote_queued` | Unary | `{ session_id, queue_id, mode: "steer" \| "interrupt_and_send" }` | `SendResult` |
| `sessions.interrupt` | Unary | `{ session_id, slot_id? }` | `{ ok: true }` |
| `sessions.set_selections` | Unary | `{ session_id, values: Record<string, SelectionValue> }` | `{ selections: Selection[] }` |
| `sessions.run_command` | Unary | `{ session_id, command_id, args? }` | `{ notice?: string }` |
| `sessions.interact` | Unary | `{ session_id, interaction_id, action_id, input? }` | `{ resolved: boolean }` |
| `sessions.get_slot` | Unary | `{ session_id, slot_id, max_turns? }` | `SlotSnapshot` |
| `sessions.watch_slot` | Stream | `{ session_id, slot_id, max_turns? }` | `SlotWatchEvent`（首帧必发 `slot_snapshot`，见 9.1） |

### 9.1 流事件结构定义

```ts
type SendResult =
  | { outcome: "started"; turn_id: ID; item_id: ID }
  | { outcome: "steered"; turn_id: ID; item_id: ID }
  | { outcome: "queued"; queue_id: ID };

type SessionsWatchEvent =
  | { type: "sessions_snapshot"; sessions: Session[] }
  | { type: "session_upsert"; session: Session }
  | { type: "session_deleted"; session_id: ID };

type WatchEvent =
  | { type: "snapshot"; snapshot: Snapshot }
  | { type: "session_upsert"; session: Session }
  | { type: "session_deleted"; session_id: ID }
  | { type: "load_upsert"; load: Snapshot["load"] }
  | { type: "turn_upsert"; epoch: string; turn: Turn }
  | { type: "item_upsert"; epoch: string; turn_id: ID; item: TimelineItem }
  | { type: "queued_upsert"; queued: QueuedMessage[] }
  | { type: "interactions_upsert"; interactions: Interaction[] }
  | { type: "slot_summary_upsert"; slot: SlotSummary }
  | { type: "slot_deleted"; slot_id: ID };

type SlotWatchEvent =
  | { type: "slot_snapshot"; snapshot: SlotSnapshot }
  | { type: "slot_summary_upsert"; slot: SlotSummary }
  | { type: "turn_upsert"; epoch: string; turn: Turn } // 仅 timeline 型 Slot
  | { type: "item_upsert"; epoch: string; turn_id: ID; item: TimelineItem } // 仅 timeline 型 Slot
  | { type: "slot_deleted"; slot_id: ID };
```

---

## 10. 错误分类（Errors）

### 10.1 调用层错误（`RpcError`）
`{ code: RpcErrorCode, message: string, retryable: boolean, details?: Record<string, unknown> }`：
- `invalid_argument` · `not_found` · `unauthenticated` · `unsupported_capability` · `epoch_mismatch` · `interaction_closed` · `busy` · `payload_too_large` · `cancelled` · `internal`

### 10.2 领域运行/加载错误（`DomainError`）
`{ code: "auth_required" | "rate_limited" | "quota_exceeded" | "context_overflow" | "model_unavailable" | "session_corrupted" | "provider_error" | (string & {}); message: string; retryable: boolean }`

---

## 11. 安全约束与后续待演进备忘

1. **禁止内联 Base64 与可执行脚本**：协议不传输 Base64 文件载荷（统一传 `path`），不下发供客户端执行的任意脚本或 HTML。
2. **敏感凭据隔离**：`secret: true` 表单字段与环境变量值绝不回显在 `Session`、`Snapshot`、`Selections` 或日志中。
3. **待演进备忘（暂不纳入 v0.1 必选集）**：
   - **`@` 引用候选补全（Mentions）**：后续可按需增加可选的 `agents.search_mentions({ agent?, cwd?, query })`，供纯 AAP 客户端查询内置子代理（如 `@explore`）、MCP Resources 或工作区符号提示。
