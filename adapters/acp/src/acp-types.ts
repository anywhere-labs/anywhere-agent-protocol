// ACP (Agent Client Protocol) v1 & v2 wire shapes used by `@anywhere-labs/aap-adapter-acp`.

export type JsonRpcId = string | number;

export interface JsonRpcRequest<M extends string = string, P = unknown> {
  jsonrpc: "2.0";
  id: JsonRpcId;
  method: M;
  params?: P;
}

export interface JsonRpcNotification<M extends string = string, P = unknown> {
  jsonrpc: "2.0";
  method: M;
  params?: P;
}

export interface JsonRpcErrorObject {
  code: number;
  message: string;
  data?: unknown;
}

export interface JsonRpcSuccess<R = unknown> {
  jsonrpc: "2.0";
  id: JsonRpcId;
  result: R;
}

export interface JsonRpcFailure {
  jsonrpc: "2.0";
  id: JsonRpcId | null;
  error: JsonRpcErrorObject;
}

export type JsonRpcResponse<R = unknown> = JsonRpcSuccess<R> | JsonRpcFailure;
export type JsonRpcMessage = JsonRpcRequest | JsonRpcNotification | JsonRpcResponse;

// ── ACP Content & Updates ──────────────────────────────────────────────────────────────────────────────────────

export type AcpContentBlock =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: string; uri?: string }
  | { type: "audio"; data: string; mimeType: string }
  | {
      type: "resource_link";
      uri: string;
      name?: string;
      mimeType?: string;
      title?: string;
      size?: number;
    }
  | {
      type: "resource";
      resource: { uri: string; mimeType?: string; text?: string; blob?: string };
    };

export interface AcpDiffChangeEntry {
  operation?: string;
  path?: string;
  oldPath?: string;
}

export type AcpToolCallContent =
  | { type: "content"; content: AcpContentBlock }
  | {
      type: "diff";
      path?: string;
      oldText?: string | null;
      newText?: string;
      diff?: { path?: string; oldText?: string | null; newText?: string };
      changes?: AcpDiffChangeEntry[];
      patch?: { format?: string; text?: string } | string;
    }
  | { type: "terminal"; terminalId: string; output?: string };

export interface AcpToolCallLocation {
  path: string;
  line?: number | null;
  endLine?: number | null;
}

export interface AcpToolCall {
  toolCallId: string;
  title?: string;
  kind?: string;
  status?: "pending" | "in_progress" | "completed" | "failed";
  content?: AcpToolCallContent[];
  locations?: AcpToolCallLocation[];
  rawInput?: unknown;
  rawOutput?: unknown;
}

export interface AcpPlanEntry {
  id?: string;
  content: string;
  priority?: "high" | "medium" | "low";
  status: "pending" | "in_progress" | "completed" | "skipped";
}

export interface AcpConfigSelectOption {
  value: string;
  name: string;
  description?: string | null;
}

export interface AcpConfigSelectGroup {
  group: string;
  name: string;
  options: AcpConfigSelectOption[];
}

export interface AcpSessionConfigOption {
  id?: string;
  configId?: string;
  name: string;
  description?: string | null;
  category?: string | null;
  type?: string;
  currentValue?: string | boolean;
  value?: string | boolean;
  options?: (AcpConfigSelectOption | AcpConfigSelectGroup)[];
  _meta?: Record<string, unknown> | null;
}

export interface AcpSessionModeState {
  currentModeId: string;
  availableModes: { id: string; name: string; description?: string | null }[];
}

export interface AcpSessionModelEntry {
  modelId: string;
  name?: string;
  description?: string | null;
}

export interface AcpSessionModelState {
  currentModelId: string;
  availableModels: AcpSessionModelEntry[];
}

export interface AcpAvailableCommand {
  name: string;
  description?: string;
  input?: { hint?: string } | null;
}

export interface AcpAuthMethod {
  id?: string;
  methodId?: string;
  name: string;
  description?: string | null;
  type?: string;
  args?: string[];
  _meta?: Record<string, unknown>;
}

export interface AcpImplementationInfo {
  name: string;
  title?: string;
  version: string;
}

// ── ACP v2 Handshake & Session Shapes ──────────────────────────────────────────────────────────────────────────

export interface AcpV2InitializeResult {
  protocolVersion: 2;
  info?: AcpImplementationInfo;
  agentInfo?: AcpImplementationInfo;
  capabilities?: {
    session?: {
      prompt?: { image?: Record<string, unknown> | boolean; audio?: Record<string, unknown> | boolean; embeddedContext?: Record<string, unknown> | boolean };
      close?: Record<string, unknown> | boolean;
      delete?: Record<string, unknown> | boolean;
      title?: Record<string, unknown> | boolean;
      setTitle?: Record<string, unknown> | boolean;
      fork?: Record<string, unknown> | boolean;
      steering?: Record<string, unknown> | boolean;
      options?: Record<string, unknown> | boolean;
      [k: string]: unknown;
    } | null;
    [k: string]: unknown;
  };
  authMethods?: AcpAuthMethod[];
  _meta?: Record<string, unknown>;
}

// ── ACP v1 Handshake & Session Shapes ──────────────────────────────────────────────────────────────────────────

export interface AcpV1InitializeResult {
  protocolVersion: 1;
  agentInfo?: AcpImplementationInfo;
  agentCapabilities?: {
    loadSession?: boolean;
    promptCapabilities?: { image?: boolean; audio?: boolean; embeddedContext?: boolean };
    sessionCapabilities?: {
      list?: Record<string, unknown> | null;
      resume?: Record<string, unknown> | null;
      close?: Record<string, unknown> | null;
      delete?: Record<string, unknown> | null;
      fork?: Record<string, unknown> | null;
      options?: Record<string, unknown> | null;
      [k: string]: unknown;
    } | null;
    [k: string]: unknown;
  };
  authMethods?: AcpAuthMethod[];
  _meta?: Record<string, unknown>;
}

export interface AcpSessionListEntry {
  sessionId: string;
  cwd?: string;
  title?: string | null;
  summary?: string | null;
  createdAt?: string;
  updatedAt?: string;
  _meta?: Record<string, unknown> | null;
}

export interface AcpSessionSetupResult {
  sessionId?: string;
  cwd?: string;
  title?: string | null;
  modes?: AcpSessionModeState | null;
  models?: AcpSessionModelState | null;
  configOptions?: AcpSessionConfigOption[] | null;
  availableCommands?: AcpAvailableCommand[] | null;
  _meta?: Record<string, unknown> | null;
}

// ── Reverse Agent → Client Requests ────────────────────────────────────────────────────────────────────────────

export interface AcpPermissionOption {
  optionId: string;
  name: string;
  kind?: "allow_once" | "allow_always" | "reject_once" | "reject_always" | string;
}

export type AcpPermissionSubject =
  | string
  | {
      type?: string;
      toolCall?: AcpToolCall;
      title?: string;
      description?: string;
      summary?: string;
      [k: string]: unknown;
    };

export interface AcpRequestPermissionParams {
  sessionId: string;
  title?: string;
  description?: string;
  subject?: AcpPermissionSubject;
  toolCall?: AcpToolCall;
  options: AcpPermissionOption[];
}

export interface AcpElicitationParams {
  sessionId?: string;
  toolCallId?: string;
  elicitationId?: string;
  mode?: "form" | "url";
  message: string;
  url?: string;
  requestedSchema?: {
    type?: "object";
    properties?: Record<
      string,
      {
        type?: string;
        title?: string;
        description?: string;
        enum?: string[];
        enumNames?: string[];
        oneOf?: Array<{ const: string; title?: string; description?: string }>;
        anyOf?: Array<{ const: string; title?: string; description?: string }>;
        items?: {
          type?: string;
          enum?: string[];
          enumNames?: string[];
          oneOf?: Array<{ const: string; title?: string; description?: string }>;
          anyOf?: Array<{ const: string; title?: string; description?: string }>;
        };
        default?: string | boolean;
      }
    >;
    required?: string[];
  };
}

// ── Session Update Notification Variants (v1 & v2) ─────────────────────────────────────────────────────────────

export type AcpSessionUpdate =
  | { sessionUpdate: "user_message"; messageId?: string; content?: AcpContentBlock[] }
  | { sessionUpdate: "user_message_chunk"; messageId?: string; content: AcpContentBlock }
  | { sessionUpdate: "agent_message"; messageId?: string; content?: AcpContentBlock[] }
  | { sessionUpdate: "agent_message_chunk"; messageId?: string; content: AcpContentBlock }
  | { sessionUpdate: "agent_thought"; messageId?: string; content?: AcpContentBlock[] }
  | { sessionUpdate: "agent_thought_chunk"; messageId?: string; content: AcpContentBlock }
  | { sessionUpdate: "replay_complete" }
  | ({ sessionUpdate: "tool_call" } & AcpToolCall)
  | ({ sessionUpdate: "tool_call_update" } & AcpToolCall)
  | {
      sessionUpdate: "terminal_update";
      terminalId: string;
      command?: string;
      cwd?: string;
      output?: { data?: string; text?: string } | string;
      exitStatus?: { exitCode?: number | null; signal?: string | null } | null;
    }
  | { sessionUpdate: "plan"; entries: AcpPlanEntry[] }
  | {
      sessionUpdate: "plan_update";
      plan: {
        id?: string;
        planId?: string;
        title?: string;
        type: "items" | "markdown";
        entries?: AcpPlanEntry[];
        content?: string;
        markdown?: string;
      };
    }
  | { sessionUpdate: "plan_removed"; planId: string }
  | { sessionUpdate: "available_commands_update"; availableCommands: AcpAvailableCommand[] }
  | { sessionUpdate: "current_mode_update"; currentModeId: string }
  | { sessionUpdate: "current_model_update"; currentModelId: string }
  | { sessionUpdate: "config_option_update"; configOptions: AcpSessionConfigOption[] }
  | {
      sessionUpdate: "state_update";
      state?: "idle" | "running" | "error" | string;
      status?: "idle" | "running" | "error" | string;
      stopReason?: string;
      usage?: {
        used?: number;
        size?: number;
        inputTokens?: number;
        outputTokens?: number;
        totalTokens?: number;
        costUsd?: number;
        cost?: { amount?: number; currency?: string };
      };
      error?: { code?: string | number | null; message?: string | null } | string | null;
    }
  | {
      sessionUpdate: "usage_update";
      used?: number;
      size?: number;
      cost?: { amount?: number; currency?: string };
      contextUsedTokens?: number;
      contextLimitTokens?: number;
      inputTokens?: number;
      outputTokens?: number;
      totalTokens?: number;
      costUsd?: number;
    }
  | {
      sessionUpdate: "subagent_update" | "subagent_started" | "subagent_completed";
      subagentSessionId?: string;
      sessionId?: string;
      childSessionId?: string;
      title?: string | null;
      status?: "running" | "completed" | "failed" | "cancelled";
      state?: { state?: string; status?: string; stopReason?: string } | null;
      toolCallId?: string;
      summary?: string;
    }
  | {
      sessionUpdate: "session_info_update";
      title?: string | null;
      _meta?: Record<string, unknown>;
    };

export interface AcpSessionUpdateNotificationParams {
  sessionId: string;
  parentSessionId?: string;
  update: AcpSessionUpdate;
}

export interface AcpFsReadTextFileParams {
  sessionId?: string;
  path: string;
  line?: number | null;
  limit?: number | null;
}
