/**
 * Wire and on-disk types for Pi (`@earendil-works/pi-coding-agent` >= 1.x) RPC mode,
 * JSONL v1/v2/v3 session trees, Project Trust, and the embedded AA extension subprotocol.
 */

export type PiThinkingLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

export type PiPermissionMode = "full-access" | "ask" | "ask_all" | "plan" | "readonly";

export const PI_THINKING_LEVELS: readonly PiThinkingLevel[] = [
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
];

export const PI_PERMISSION_MODES: readonly PiPermissionMode[] = [
  "full-access",
  "ask",
  "ask_all",
  "plan",
  "readonly",
];

export interface PiCostBreakdown {
  input?: number;
  output?: number;
  cacheRead?: number;
  cacheWrite?: number;
  total?: number;
}

export interface PiUsage {
  input?: number;
  output?: number;
  cacheRead?: number;
  cacheWrite?: number;
  totalTokens?: number;
  cost?: PiCostBreakdown;
}

export interface PiModel {
  id: string;
  name?: string;
  api?: string;
  provider: string;
  baseUrl?: string;
  reasoning?: boolean;
  thinkingLevelMap?: Record<string, string | null | undefined>;
  input?: string[];
  contextWindow?: number;
  maxTokens?: number;
  cost?: PiCostBreakdown;
}

export interface PiTextBlock {
  type: "text";
  text: string;
}

export interface PiThinkingBlock {
  type: "thinking";
  thinking: string;
  redacted?: boolean;
}

export interface PiImageBlock {
  type: "image";
  data: string;
  mimeType: string;
}

export interface PiToolCallBlock {
  type: "toolCall";
  id: string;
  name: string;
  arguments?: Record<string, unknown>;
}

export type PiContentBlock =
  | PiTextBlock
  | PiThinkingBlock
  | PiImageBlock
  | PiToolCallBlock
  | { type: string; [key: string]: unknown };

export interface PiAgentMessage {
  role: string;
  content?: string | PiContentBlock[];
  timestamp?: number;
  // Assistant fields
  api?: string;
  provider?: string;
  model?: string;
  thinkingLevel?: string;
  usage?: PiUsage;
  stopReason?: string;
  errorMessage?: string;
  // ToolResult fields
  toolCallId?: string;
  toolName?: string;
  isError?: boolean;
  details?: Record<string, unknown>;
  // BashExecutionMessage fields
  command?: string;
  output?: string;
  exitCode?: number | null;
  cancelled?: boolean;
  truncated?: boolean;
  fullOutputPath?: string;
  excludeFromContext?: boolean;
  // CustomMessage fields
  customType?: string;
  display?: boolean;
  // Branch / compaction summary fields
  summary?: string;
  fromId?: string;
  tokensBefore?: number;
  [key: string]: unknown;
}

// ── On-disk JSONL Session Format (v1/v2/v3) ────────────────────────────────────────────────────────

export interface PiSessionHeader {
  type: "session";
  version?: number;
  id: string;
  timestamp: string;
  cwd: string;
  parentSession?: string;
}

export interface PiSessionEntryBase {
  type: string;
  id: string;
  parentId: string | null;
  timestamp: string;
}

export interface PiSessionMessageEntry extends PiSessionEntryBase {
  type: "message";
  message: PiAgentMessage;
}

export interface PiModelChangeEntry extends PiSessionEntryBase {
  type: "model_change";
  provider: string;
  modelId: string;
}

export interface PiThinkingLevelChangeEntry extends PiSessionEntryBase {
  type: "thinking_level_change";
  thinkingLevel: string;
}

export interface PiUsageEntry extends PiSessionEntryBase {
  type: "usage";
  kind?: string;
  provider?: string;
  model?: string;
  usage: PiUsage;
  note?: string;
}

export interface PiCompactionEntry extends PiSessionEntryBase {
  type: "compaction";
  summary: string;
  firstKeptEntryId: string;
  tokensBefore?: number;
  estimatedTokensAfter?: number;
  usage?: PiUsage;
  details?: Record<string, unknown>;
  fromHook?: boolean;
}

export interface PiBranchSummaryEntry extends PiSessionEntryBase {
  type: "branch_summary";
  fromId: string;
  summary: string;
  usage?: PiUsage;
  details?: Record<string, unknown>;
  fromHook?: boolean;
}

export interface PiCustomEntry extends PiSessionEntryBase {
  type: "custom";
  customType: string;
  data?: unknown;
}

export interface PiCustomMessageEntry extends PiSessionEntryBase {
  type: "custom_message";
  customType: string;
  content: string | PiContentBlock[];
  display?: boolean;
  details?: unknown;
}

export interface PiLabelEntry extends PiSessionEntryBase {
  type: "label";
  targetId: string;
  label?: string;
}

export interface PiSessionInfoEntry extends PiSessionEntryBase {
  type: "session_info";
  name?: string;
}

export interface PiContextEditEntry extends PiSessionEntryBase {
  type: "context_edit";
  targetId: string;
  replacement: { content: unknown } | null;
}

export type PiSessionEntry =
  | PiSessionMessageEntry
  | PiModelChangeEntry
  | PiThinkingLevelChangeEntry
  | PiUsageEntry
  | PiCompactionEntry
  | PiBranchSummaryEntry
  | PiCustomEntry
  | PiCustomMessageEntry
  | PiLabelEntry
  | PiSessionInfoEntry
  | PiContextEditEntry
  | PiSessionEntryBase;

// ── Pi RPC Protocol ────────────────────────────────────────────────────────────────────────────────

export interface PiRpcSessionState {
  model?: PiModel;
  thinkingLevel?: PiThinkingLevel;
  isStreaming: boolean;
  isCompacting: boolean;
  steeringMode?: "all" | "one-at-a-time";
  followUpMode?: "all" | "one-at-a-time";
  sessionFile?: string;
  sessionId: string;
  sessionName?: string;
  autoCompactionEnabled?: boolean;
  messageCount?: number;
  pendingMessageCount?: number;
}

export interface PiRpcSessionStats {
  sessionFile?: string;
  sessionId?: string;
  userMessages?: number;
  assistantMessages?: number;
  toolCalls?: number;
  toolResults?: number;
  totalMessages?: number;
  tokens?: {
    input?: number;
    output?: number;
    cacheRead?: number;
    cacheWrite?: number;
    total?: number;
  };
  cost?: number;
  contextUsage?: {
    tokens?: number | null;
    contextWindow?: number;
    percent?: number | null;
  };
}

export interface PiRpcCommandInfo {
  name: string;
  description?: string;
  source: "extension" | "prompt" | "skill" | string;
  sourceInfo?: {
    path?: string;
    source?: string;
    scope?: string;
    origin?: string;
    baseDir?: string;
  };
}

export interface PiRpcCompactionResult {
  summary: string;
  firstKeptEntryId: string;
  tokensBefore?: number;
  estimatedTokensAfter?: number;
  usage?: PiUsage;
  details?: Record<string, unknown>;
}

export interface PiRpcBashResult {
  output: string;
  exitCode: number | null;
  cancelled: boolean;
  truncated: boolean;
  fullOutputPath?: string;
  fullOutputError?: string;
}

export interface PiRpcResponse {
  id?: string;
  type: "response";
  command: string;
  success: boolean;
  data?: unknown;
  error?: string;
}

export interface PiExtensionUiRequest {
  type: "extension_ui_request";
  id: string;
  method:
    | "select"
    | "confirm"
    | "input"
    | "editor"
    | "notify"
    | "setStatus"
    | "setWidget"
    | "setTitle"
    | "set_editor_text"
    | string;
  title?: string;
  message?: string;
  options?: string[];
  placeholder?: string;
  prefill?: string;
  timeout?: number;
  notifyType?: "info" | "warning" | "error";
  statusKey?: string;
  statusText?: string;
  widgetKey?: string;
  widgetLines?: string[];
  widgetPlacement?: "aboveEditor" | "belowEditor";
  text?: string;
}

export type PiExtensionUiResponse =
  | { type: "extension_ui_response"; id: string; value: string }
  | { type: "extension_ui_response"; id: string; confirmed: boolean }
  | { type: "extension_ui_response"; id: string; cancelled: true };

export interface PiRpcEvent {
  type: string;
  [key: string]: unknown;
}
