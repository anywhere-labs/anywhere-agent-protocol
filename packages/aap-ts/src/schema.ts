import { z } from "zod";

export const AAP_PROTOCOL_VERSION = "0.1" as const;

export const IDSchema = z.string().min(1);
export type ID = z.infer<typeof IDSchema>;

export const InstantSchema = z.string().min(1);
export type Instant = z.infer<typeof InstantSchema>;

export const SeqSchema = z.number().int().nonnegative();
export type Seq = z.infer<typeof SeqSchema>;

export const ExtMapSchema = z.record(z.string(), z.unknown());
export type ExtMap = z.infer<typeof ExtMapSchema>;

export const ToneSchema = z.enum(["default", "accent", "warning", "danger", "success"]);
export type Tone = z.infer<typeof ToneSchema>;

// ── Errors ─────────────────────────────────────────────────────────────────────────────────────────────────────

export const RpcErrorCodeSchema = z.enum([
  "invalid_argument",
  "not_found",
  "unauthenticated",
  "unsupported_capability",
  "epoch_mismatch",
  "interaction_closed",
  "busy",
  "payload_too_large",
  "cancelled",
  "internal",
]);

export const RpcErrorSchema = z.object({
  code: RpcErrorCodeSchema,
  message: z.string(),
  retryable: z.boolean(),
  details: z.record(z.string(), z.unknown()).optional(),
});

export const DomainErrorSchema = z.object({
  code: z.string().min(1),
  message: z.string(),
  retryable: z.boolean(),
});
export type DomainError = z.infer<typeof DomainErrorSchema>;

// ── Capabilities ───────────────────────────────────────────────────────────────────────────────────────────────

export const CapabilityStateSchema = z.object({
  supported: z.boolean(),
  available: z.boolean(),
  reason: z.string().optional(),
});
export type CapabilityState = z.infer<typeof CapabilityStateSchema>;

export function cap(supported: boolean, available = supported, reason?: string): CapabilityState {
  return {
    supported,
    available: supported ? available : false,
    ...(reason !== undefined ? { reason } : {}),
  };
}

export function isCapabilityAvailable(state: CapabilityState | undefined): boolean {
  return Boolean(state?.supported && state.available);
}

export const SessionCapabilitiesSchema = z
  .object({
    send: CapabilityStateSchema,
    steer: CapabilityStateSchema,
    queue: CapabilityStateSchema,
    interrupt: CapabilityStateSchema,
    rename: CapabilityStateSchema,
    delete: CapabilityStateSchema,
    fork: CapabilityStateSchema,
    rewind: CapabilityStateSchema,
    set_selections: CapabilityStateSchema,
    run_command: CapabilityStateSchema,
    input_image: CapabilityStateSchema,
    input_audio: CapabilityStateSchema,
    input_file: CapabilityStateSchema,
  })
  .catchall(CapabilityStateSchema);
export type SessionCapabilities = z.infer<typeof SessionCapabilitiesSchema>;

export const AgentCapabilitiesSchema = z
  .object({
    create_session: CapabilityStateSchema,
    get_sessions: CapabilityStateSchema,
    watch_sessions: CapabilityStateSchema,
    inspect_context: CapabilityStateSchema,
  })
  .catchall(CapabilityStateSchema);
export type AgentCapabilities = z.infer<typeof AgentCapabilitiesSchema>;

// ── Forms & Auth ───────────────────────────────────────────────────────────────────────────────────────────────

export const SelectChoiceSchema = z.object({
  value: z.string(),
  label: z.string(),
  description: z.string().optional(),
});

export const FormFieldInputSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("text"),
    placeholder: z.string().optional(),
    secret: z.boolean().optional(),
    default_value: z.string().optional(),
  }),
  z.object({
    type: z.literal("single_select"),
    options: z.array(SelectChoiceSchema),
    allow_custom: z.boolean().optional(),
  }),
  z.object({
    type: z.literal("multi_select"),
    options: z.array(SelectChoiceSchema),
    allow_custom: z.boolean().optional(),
  }),
]);

export const FormFieldSchema = z.object({
  id: z.string().min(1),
  label: z.string(),
  description: z.string().optional(),
  required: z.boolean().optional(),
  input: FormFieldInputSchema,
});
export type FormField = z.infer<typeof FormFieldSchema>;

export const AuthMethodSchema = z.discriminatedUnion("kind", [
  z.object({ id: z.string().min(1), kind: z.literal("oauth_url"), label: z.string(), description: z.string().optional() }),
  z.object({ id: z.string().min(1), kind: z.literal("device_code"), label: z.string(), description: z.string().optional() }),
  z.object({ id: z.string().min(1), kind: z.literal("api_key"), label: z.string(), fields: z.array(FormFieldSchema) }),
  z.object({ id: z.string().min(1), kind: z.literal("external_cli"), label: z.string(), command_hint: z.string() }),
]);
export type AuthMethod = z.infer<typeof AuthMethodSchema>;

export const AgentDescriptorSchema = z.object({
  id: z.string().min(1),
  title: z.string(),
  version: z.string().optional(),
  protocol_version: z.literal(AAP_PROTOCOL_VERSION),
  status: z.enum(["ready", "starting", "unauthenticated", "error"]),
  error_message: z.string().optional(),
  auth: z.object({
    status: z.enum(["authenticated", "unauthenticated", "expired"]),
    account_label: z.string().optional(),
    methods: z.array(AuthMethodSchema),
  }),
  capabilities: AgentCapabilitiesSchema,
  ext: ExtMapSchema.optional(),
});
export type AgentDescriptor = z.infer<typeof AgentDescriptorSchema>;

export const AuthenticateResultSchema = z.discriminatedUnion("status", [
  z.object({ status: z.literal("authenticated"), account_label: z.string().optional() }),
  z.object({
    status: z.literal("pending_external"),
    url: z.string().optional(),
    user_code: z.string().optional(),
    instructions: z.string().optional(),
  }),
]);
export type AuthenticateResult = z.infer<typeof AuthenticateResultSchema>;

// ── Selections & Commands ──────────────────────────────────────────────────────────────────────────────────────

export const SelectionValueSchema = z.union([z.string(), z.boolean(), z.array(z.string())]);
export type SelectionValue = z.infer<typeof SelectionValueSchema>;

export const SelectionOptionSchema = z.object({
  value: z.string(),
  label: z.string(),
  short_label: z.string().optional(),
  description: z.string().optional(),
  group: z.string().optional(),
  tone: ToneSchema.optional(),
  badges: z.array(z.string()).optional(),
});
export type SelectionOption = z.infer<typeof SelectionOptionSchema>;

export const SelectionSchema = z.object({
  id: z.string().min(1),
  kind: z.enum(["single", "multi", "toggle"]),
  role: z.string().min(1),
  label: z.string(),
  placement: z.enum(["primary", "overflow"]).optional(),
  tone: ToneSchema.optional(),
  disabled: z.boolean().optional(),
  disabled_reason: z.string().optional(),
  value: z.union([z.string(), z.boolean()]).optional(),
  values: z.array(z.string()).optional(),
  options: z.array(SelectionOptionSchema).optional(),
  ext: ExtMapSchema.optional(),
});
export type Selection = z.infer<typeof SelectionSchema>;

export const CommandSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  title: z.string().optional(),
  description: z.string().optional(),
  source: z.string().optional(),
  execution: z.enum(["turn", "action"]),
  args: z
    .object({
      mode: z.enum(["none", "optional", "required"]),
      placeholder: z.string().optional(),
    })
    .optional(),
  disabled: z.boolean().optional(),
  disabled_reason: z.string().optional(),
  ext: ExtMapSchema.optional(),
});
export type Command = z.infer<typeof CommandSchema>;

// ── Session & Actions ──────────────────────────────────────────────────────────────────────────────────────────

export const SessionActionSchema = z.object({
  id: z.string().min(1),
  label: z.string(),
  description: z.string().optional(),
  kind: z.enum(["button", "text_input"]),
  tone: ToneSchema.optional(),
  confirm: z.string().optional(),
  placeholder: z.string().optional(),
  initial_value: z.string().optional(),
  disabled: z.boolean().optional(),
  disabled_reason: z.string().optional(),
  ext: ExtMapSchema.optional(),
});
export type SessionAction = z.infer<typeof SessionActionSchema>;

export const UsageSummarySchema = z.object({
  context_used_tokens: z.number().int().nonnegative().optional(),
  context_limit_tokens: z.number().int().positive().optional(),
  input_tokens: z.number().int().nonnegative().optional(),
  output_tokens: z.number().int().nonnegative().optional(),
  cost_usd: z.number().nonnegative().optional(),
});
export type UsageSummary = z.infer<typeof UsageSummarySchema>;

export const AgentRefSchema = z.object({
  id: z.string().min(1),
  title: z.string().optional(),
  version: z.string().optional(),
});
export type AgentRef = z.infer<typeof AgentRefSchema>;

export const SessionSchema = z.object({
  id: IDSchema,
  agent: AgentRefSchema,
  native_session_id: z.string().optional(),
  title: z.string(),
  summary: z.string().optional(),
  cwd: z.string().optional(),
  branch: z.string().optional(),
  status: z.enum(["idle", "running", "waiting_interaction", "error"]),
  turn_count: z.number().int().nonnegative().optional(),
  pending_interaction_count: z.number().int().nonnegative().optional(),
  created_at: InstantSchema,
  updated_at: InstantSchema,
  capabilities: SessionCapabilitiesSchema,
  selections: z.array(SelectionSchema),
  commands: z.array(CommandSchema),
  actions: z.array(SessionActionSchema),
  usage: UsageSummarySchema.optional(),
  forked_from: z
    .object({
      session_id: IDSchema,
      turn_id: IDSchema.optional(),
    })
    .optional(),
  ext: ExtMapSchema.optional(),
});
export type Session = z.infer<typeof SessionSchema>;

// ── Content Parts & Timeline Items (Strictly NO Base64 — FS paths only) ────────────────────────────────────────

export const ContentPartSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("text"),
    text: z.string(),
  }),
  z.object({
    type: z.literal("file_ref"),
    path: z.string().min(1),
    label: z.string().optional(),
    start_line: z.number().int().positive().optional(),
    end_line: z.number().int().positive().optional(),
  }),
  z.object({
    type: z.literal("attachment"),
    path: z.string().min(1),
    media_type: z.string().optional(),
    name: z.string().optional(),
    size_bytes: z.number().int().nonnegative().optional(),
  }),
  z.object({
    type: z.literal("snippet"),
    text: z.string(),
    language: z.string().optional(),
    source_path: z.string().optional(),
  }),
]);
export type ContentPart = z.infer<typeof ContentPartSchema>;

export const CommandInvocationSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  args: z.string().optional(),
});
export type CommandInvocation = z.infer<typeof CommandInvocationSchema>;

export const ToolKindSchema = z.enum([
  "read",
  "edit",
  "write",
  "delete",
  "execute",
  "search",
  "fetch",
  "mcp",
  "other",
]);
export type ToolKind = z.infer<typeof ToolKindSchema>;

export const ToolStatusSchema = z.enum(["pending", "in_progress", "completed", "failed"]);
export type ToolStatus = z.infer<typeof ToolStatusSchema>;

const ItemBaseFields = {
  id: IDSchema,
  stable_id: z.string().min(1).optional(),
  seq: SeqSchema,
  ext: ExtMapSchema.optional(),
};

export const UserItemSchema = z.object({
  ...ItemBaseFields,
  type: z.literal("user"),
  client_msg_id: z.string().min(1).optional(),
  command: CommandInvocationSchema.optional(),
  parts: z.array(ContentPartSchema),
});

export const MessageItemSchema = z.object({
  ...ItemBaseFields,
  type: z.literal("message"),
  parts: z.array(ContentPartSchema),
});

export const ThinkingItemSchema = z.object({
  ...ItemBaseFields,
  type: z.literal("thinking"),
  text: z.string(),
  redacted: z.boolean().optional(),
});

export const ToolItemSchema = z.object({
  ...ItemBaseFields,
  type: z.literal("tool"),
  title: z.string(),
  kind: ToolKindSchema,
  status: ToolStatusSchema,
  input: z.unknown().optional(),
  output: z.unknown().optional(),
  locations: z
    .array(
      z.object({
        path: z.string().min(1),
        start_line: z.number().int().positive().optional(),
        end_line: z.number().int().positive().optional(),
      }),
    )
    .optional(),
  diffs: z
    .array(
      z.object({
        path: z.string().min(1),
        old_text: z.string().optional(),
        new_text: z.string(),
      }),
    )
    .optional(),
});

export const SlotRefItemSchema = z.object({
  ...ItemBaseFields,
  type: z.literal("slot_ref"),
  slot_id: IDSchema,
  role: z.string().optional(),
  title: z.string(),
});

export const NoticeItemSchema = z.object({
  ...ItemBaseFields,
  type: z.literal("notice"),
  kind: z.string().min(1),
  title: z.string(),
  detail: z.string().optional(),
});

export const CustomItemSchema = z.object({
  ...ItemBaseFields,
  type: z.templateLiteral(["custom:", z.string().min(1)]),
  title: z.string(),
  data: z.unknown(),
});

export const TimelineItemSchema = z.union([
  UserItemSchema,
  MessageItemSchema,
  ThinkingItemSchema,
  ToolItemSchema,
  SlotRefItemSchema,
  NoticeItemSchema,
  CustomItemSchema,
]);
export type TimelineItem = z.infer<typeof TimelineItemSchema>;
export type ToolItem = z.infer<typeof ToolItemSchema>;

export const TurnSchema = z.object({
  id: IDSchema,
  stable_id: z.string().min(1).optional(),
  seq: SeqSchema,
  status: z.enum(["running", "completed", "interrupted", "error"]),
  started_at: InstantSchema,
  ended_at: InstantSchema.optional(),
  error: DomainErrorSchema.optional(),
  checkpoint: z.object({ files_restorable: z.boolean() }).optional(),
  items: z.array(TimelineItemSchema),
  ext: ExtMapSchema.optional(),
});
export type Turn = z.infer<typeof TurnSchema>;

export const QueuedMessageSchema = z.object({
  id: IDSchema,
  client_msg_id: z.string().min(1).optional(),
  parts: z.array(ContentPartSchema),
  command: CommandInvocationSchema.optional(),
  created_at: InstantSchema,
});
export type QueuedMessage = z.infer<typeof QueuedMessageSchema>;

// ── Interactions (Zero Revisions) ──────────────────────────────────────────────────────────────────────────────

export const InteractionActionSchema = z.discriminatedUnion("kind", [
  z.object({
    id: z.string().min(1),
    kind: z.literal("button"),
    label: z.string(),
    tone: ToneSchema.optional(),
    confirm: z.string().optional(),
  }),
  z.object({
    id: z.string().min(1),
    kind: z.literal("text_input"),
    label: z.string(),
    placeholder: z.string().optional(),
    initial_value: z.string().optional(),
    submit_label: z.string().optional(),
    multiline: z.boolean().optional(),
  }),
  z.object({
    id: z.string().min(1),
    kind: z.literal("form"),
    label: z.string(),
    fields: z.array(FormFieldSchema),
    submit_label: z.string().optional(),
  }),
  z.object({
    id: z.string().min(1),
    kind: z.literal("open_url"),
    label: z.string(),
    url: z.string().min(1),
    confirm_label: z.string().optional(),
  }),
]);
export type InteractionAction = z.infer<typeof InteractionActionSchema>;

export const InteractionSchema = z.object({
  id: IDSchema,
  role: z.string().min(1),
  blocking: z.boolean(),
  title: z.string(),
  summary: z.string().optional(),
  badge: z.object({ label: z.string(), tone: ToneSchema.optional() }).optional(),
  metrics: z.array(z.object({ label: z.string(), value: z.string() })).optional(),
  slot_id: IDSchema.optional(),
  turn_id: IDSchema.optional(),
  item_id: IDSchema.optional(),
  actions: z.array(InteractionActionSchema),
  created_at: InstantSchema,
  expires_at: InstantSchema.optional(),
  ext: ExtMapSchema.optional(),
});
export type Interaction = z.infer<typeof InteractionSchema>;

// ── Polymorphic Slots (Zero Revisions) ─────────────────────────────────────────────────────────────────────────

export const SlotCapabilitiesSchema = z.object({
  interrupt: CapabilityStateSchema.optional(),
  send: CapabilityStateSchema.optional(),
  steer: CapabilityStateSchema.optional(),
});

export const SlotKindSchema = z.enum(["timeline", "document", "checklist", "log"]);
export type SlotKind = z.infer<typeof SlotKindSchema>;

export const SlotSummarySchema = z.object({
  id: IDSchema,
  kind: SlotKindSchema,
  role: z.string().min(1),
  title: z.string(),
  status: z.enum(["running", "waiting_interaction", "ready", "completed", "failed", "cancelled"]),
  summary: z.string().optional(),
  parent_turn_id: IDSchema.optional(),
  parent_item_id: IDSchema.optional(),
  capabilities: SlotCapabilitiesSchema.optional(),
  updated_at: InstantSchema,
  ext: ExtMapSchema.optional(),
});
export type SlotSummary = z.infer<typeof SlotSummarySchema>;

export const ChecklistEntrySchema = z.object({
  id: z.string().min(1),
  text: z.string(),
  status: z.enum(["pending", "in_progress", "completed", "skipped", "failed"]),
});
export type ChecklistEntry = z.infer<typeof ChecklistEntrySchema>;

export const SlotSnapshotSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("timeline"),
    slot: SlotSummarySchema.extend({ kind: z.literal("timeline") }),
    epoch: z.string().min(1),
    turns: z.array(TurnSchema),
    has_more: z.boolean(),
  }),
  z.object({
    kind: z.literal("document"),
    slot: SlotSummarySchema.extend({ kind: z.literal("document") }),
    mime_type: z.string().min(1),
    content: z.string(),
  }),
  z.object({
    kind: z.literal("checklist"),
    slot: SlotSummarySchema.extend({ kind: z.literal("checklist") }),
    entries: z.array(ChecklistEntrySchema),
  }),
  z.object({
    kind: z.literal("log"),
    slot: SlotSummarySchema.extend({ kind: z.literal("log") }),
    text: z.string(),
    truncated: z.boolean().optional(),
    exit_code: z.number().int().optional(),
  }),
]);
export type SlotSnapshot = z.infer<typeof SlotSnapshotSchema>;

// ── Snapshot, TimelineSlice & Events ───────────────────────────────────────────────────────────────────────────

export const LoadStateSchema = z.object({
  state: z.enum(["loading", "ready", "failed"]),
  error: DomainErrorSchema.optional(),
});
export type LoadState = z.infer<typeof LoadStateSchema>;

export const SnapshotSchema = z.object({
  session: SessionSchema,
  load: LoadStateSchema,
  epoch: z.string().min(1),
  turns: z.array(TurnSchema),
  has_more: z.boolean(),
  queued: z.array(QueuedMessageSchema),
  interactions: z.array(InteractionSchema),
  slots: z.array(SlotSummarySchema),
});
export type Snapshot = z.infer<typeof SnapshotSchema>;

export const TimelineSliceSchema = z.object({
  epoch: z.string().min(1),
  turns: z.array(TurnSchema),
  has_more: z.boolean(),
});
export type TimelineSlice = z.infer<typeof TimelineSliceSchema>;

export const SendResultSchema = z.discriminatedUnion("outcome", [
  z.object({ outcome: z.literal("started"), turn_id: IDSchema, item_id: IDSchema }),
  z.object({ outcome: z.literal("steered"), turn_id: IDSchema, item_id: IDSchema }),
  z.object({ outcome: z.literal("queued"), queue_id: IDSchema }),
]);
export type SendResult = z.infer<typeof SendResultSchema>;

export const AgentsWatchEventSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("agents_snapshot"), agents: z.array(AgentDescriptorSchema) }),
  z.object({ type: z.literal("agent_upsert"), agent: AgentDescriptorSchema }),
  z.object({ type: z.literal("agent_deleted"), agent_id: z.string().min(1) }),
]);
export type AgentsWatchEvent = z.infer<typeof AgentsWatchEventSchema>;

export const SessionsWatchEventSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("sessions_snapshot"), sessions: z.array(SessionSchema) }),
  z.object({ type: z.literal("session_upsert"), session: SessionSchema }),
  z.object({ type: z.literal("session_deleted"), session_id: IDSchema }),
]);
export type SessionsWatchEvent = z.infer<typeof SessionsWatchEventSchema>;

export const WatchEventSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("snapshot"), snapshot: SnapshotSchema }),
  z.object({ type: z.literal("session_upsert"), session: SessionSchema }),
  z.object({ type: z.literal("session_deleted"), session_id: IDSchema }),
  z.object({ type: z.literal("load_upsert"), load: LoadStateSchema }),
  z.object({ type: z.literal("turn_upsert"), epoch: z.string().min(1), turn: TurnSchema }),
  z.object({ type: z.literal("item_upsert"), epoch: z.string().min(1), turn_id: IDSchema, item: TimelineItemSchema }),
  z.object({ type: z.literal("queued_upsert"), queued: z.array(QueuedMessageSchema) }),
  z.object({ type: z.literal("interactions_upsert"), interactions: z.array(InteractionSchema) }),
  z.object({ type: z.literal("slot_summary_upsert"), slot: SlotSummarySchema }),
  z.object({ type: z.literal("slot_deleted"), slot_id: IDSchema }),
]);
export type WatchEvent = z.infer<typeof WatchEventSchema>;

export const SlotWatchEventSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("slot_snapshot"), snapshot: SlotSnapshotSchema }),
  z.object({ type: z.literal("slot_summary_upsert"), slot: SlotSummarySchema }),
  z.object({ type: z.literal("turn_upsert"), epoch: z.string().min(1), turn: TurnSchema }),
  z.object({ type: z.literal("item_upsert"), epoch: z.string().min(1), turn_id: IDSchema, item: TimelineItemSchema }),
  z.object({ type: z.literal("slot_deleted"), slot_id: IDSchema }),
]);
export type SlotWatchEvent = z.infer<typeof SlotWatchEventSchema>;

export const SlotsWatchEventSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("slots_snapshot"), slots: z.array(SlotSummarySchema) }),
  z.object({ type: z.literal("slot_summary_upsert"), slot: SlotSummarySchema }),
  z.object({ type: z.literal("slot_deleted"), slot_id: IDSchema }),
]);
export type SlotsWatchEvent = z.infer<typeof SlotsWatchEventSchema>;

// ── Method Request / Response Schemas ──────────────────────────────────────────────────────────────────────────

export const SendInputSchema = z.object({
  client_msg_id: z.string().min(1),
  parts: z.array(ContentPartSchema),
  command: CommandInvocationSchema.optional(),
  delivery: z.enum(["auto", "steer", "queue"]).optional(),
});
export type SendInput = z.infer<typeof SendInputSchema>;

export const InspectContextRequestSchema = z.object({
  agent: z.string().min(1).optional(),
  cwd: z.string().optional(),
  draft_selections: z.record(z.string(), SelectionValueSchema).optional(),
});
export type InspectContextRequest = z.infer<typeof InspectContextRequestSchema>;

export const InspectContextResponseSchema = z.object({
  agent: AgentRefSchema,
  cwd: z.string().optional(),
  capabilities: SessionCapabilitiesSchema,
  selections: z.array(SelectionSchema),
  commands: z.array(CommandSchema),
});
export type InspectContextResponse = z.infer<typeof InspectContextResponseSchema>;

export const CreateSessionRequestSchema = z.object({
  client_request_id: z.string().min(1).optional(),
  agent: z.string().min(1).optional(),
  cwd: z.string().optional(),
  title: z.string().optional(),
  selections: z.record(z.string(), SelectionValueSchema).optional(),
  initial_send: SendInputSchema.optional(),
  ext: ExtMapSchema.optional(),
});
export type CreateSessionRequest = z.infer<typeof CreateSessionRequestSchema>;

export const CreateSessionResponseSchema = z.object({
  session: SessionSchema,
  send_result: SendResultSchema.optional(),
});
export type CreateSessionResponse = z.infer<typeof CreateSessionResponseSchema>;

export const RunSessionActionResponseSchema = z.object({
  session: SessionSchema.optional(),
  created_session: SessionSchema.optional(),
  deleted: z.boolean().optional(),
  notice: z.string().optional(),
});
export type RunSessionActionResponse = z.infer<typeof RunSessionActionResponseSchema>;
