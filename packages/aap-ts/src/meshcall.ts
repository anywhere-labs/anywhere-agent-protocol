import {
  CallCancelledError,
  ErrorCode,
  MeshCallError,
  method,
  service,
  z,
  type MeshCallRpc,
  type RpcContext,
} from "meshcall";

import { AapError, type RpcErrorCode } from "./errors.js";
import { AAP_METHODS, AapClient, type AapHandler, type AapTransportClient, type CallOptions } from "./protocol.js";
import {
  AgentDescriptorSchema,
  AgentsWatchEventSchema,
  AuthenticateResultSchema,
  CommandInvocationSchema,
  CommandSchema,
  ContentPartSchema,
  CreateSessionRequestSchema,
  CreateSessionResponseSchema,
  IDSchema,
  InspectContextRequestSchema,
  InspectContextResponseSchema,
  RunSessionActionResponseSchema,
  SelectionSchema,
  SelectionValueSchema,
  SendResultSchema,
  SessionSchema,
  SessionsWatchEventSchema,
  SlotKindSchema,
  SlotSnapshotSchema,
  SlotSummarySchema,
  SlotsWatchEventSchema,
  SlotWatchEventSchema,
  SnapshotSchema,
  TimelineSliceSchema,
  WatchEventSchema,
  type SlotKind,
} from "./schema.js";

export const AAP_MESHCALL_AGENTS_SERVICE = "aap.v1.Agents" as const;
export const AAP_MESHCALL_SESSIONS_SERVICE = "aap.v1.Sessions" as const;

function toMeshCallError(err: unknown): MeshCallError {
  const aap = AapError.fromUnknown(err);
  let code: ErrorCode;
  switch (aap.code) {
    case "invalid_argument":
    case "not_found":
    case "epoch_mismatch":
    case "interaction_closed":
    case "unsupported_capability":
      code = ErrorCode.INVALID_ARGUMENT;
      break;
    case "unauthenticated":
      code = ErrorCode.UNAUTHENTICATED;
      break;
    case "busy":
    case "payload_too_large":
      code = ErrorCode.RESOURCE_EXHAUSTED;
      break;
    case "cancelled":
      code = ErrorCode.CANCELLED;
      break;
    default:
      code = ErrorCode.INTERNAL;
  }
  return new MeshCallError(code, aap.message, {
    retryable: aap.retryable,
    details: {
      aap_code: aap.code,
      ...(aap.details ?? {}),
    },
  });
}

function fromMeshCallError(err: unknown): AapError {
  if (err instanceof AapError) return err;
  if (err instanceof CallCancelledError) {
    return new AapError("cancelled", err.message);
  }
  if (err instanceof MeshCallError) {
    const aapCode = err.details?.aap_code as RpcErrorCode | undefined;
    if (aapCode) {
      const { aap_code: _omitted, ...rest } = err.details ?? {};
      return new AapError(aapCode, err.message, {
        retryable: err.retryable,
        details: Object.keys(rest).length > 0 ? rest : undefined,
      });
    }
    switch (err.code) {
      case ErrorCode.INVALID_ARGUMENT:
        return new AapError("invalid_argument", err.message);
      case ErrorCode.METHOD_NOT_FOUND:
        return new AapError("unsupported_capability", err.message, {
          details: { ...(err.details ?? {}), mesh_code: err.code },
        });
      case ErrorCode.UNAUTHENTICATED:
        return new AapError("unauthenticated", err.message);
      case ErrorCode.CANCELLED:
        return new AapError("cancelled", err.message);
      case ErrorCode.RESOURCE_EXHAUSTED:
        return new AapError("payload_too_large", err.message, { retryable: err.retryable });
      default:
        return new AapError("internal", err.message, { retryable: err.retryable });
    }
  }
  return AapError.fromUnknown(err);
}

const EmptySchema = z.object({});
const OkSchema = z.object({ ok: z.literal(true) });

@service(AAP_MESHCALL_AGENTS_SERVICE, {
  description: "AAP v0.1 Agent discovery, live authentication status, and pre-session context inspection.",
  targeted: true,
})
export class AapAgentsMeshService {
  constructor(private readonly handler: AapHandler) {}

  @method({
    description: "List available agents on this host and their current authentication/readiness states.",
    readOnly: true,
    idempotent: true,
    request: EmptySchema,
    response: z.object({ agents: z.array(AgentDescriptorSchema) }),
  })
  async get_agents(_req: Record<string, never>, ctx: RpcContext) {
    try {
      return await this.handler.getAgents({}, { signal: ctx.signal });
    } catch (err) {
      throw toMeshCallError(err);
    }
  }

  @method.serverStream({
    description: "Watch real-time agent status and authentication updates.",
    readOnly: true,
    idempotent: true,
    request: EmptySchema,
    outputItem: AgentsWatchEventSchema,
  })
  async *watch_agents(_req: Record<string, never>, ctx: RpcContext) {
    try {
      yield* this.handler.watchAgents({}, { signal: ctx.signal });
    } catch (err) {
      throw toMeshCallError(err);
    }
  }

  @method({
    description: "Initiate or complete agent authentication before or outside a session.",
    idempotent: false,
    request: z.object({
      agent: z.string().min(1).optional(),
      method_id: z.string().min(1),
      input: z.record(z.string(), z.string()).optional(),
    }),
    response: AuthenticateResultSchema,
  })
  async authenticate(
    req: { agent?: string; method_id: string; input?: Record<string, string> },
    ctx: RpcContext,
  ) {
    try {
      return await this.handler.authenticate(req, { signal: ctx.signal });
    } catch (err) {
      throw toMeshCallError(err);
    }
  }

  @method({
    description: "Statelessly inspect available selections, commands, and capabilities for a working directory before creating a session.",
    readOnly: true,
    idempotent: true,
    request: InspectContextRequestSchema,
    response: InspectContextResponseSchema,
  })
  async inspect_context(req: z.infer<typeof InspectContextRequestSchema>, ctx: RpcContext) {
    try {
      return await this.handler.inspectContext(req, { signal: ctx.signal });
    } catch (err) {
      throw toMeshCallError(err);
    }
  }
}

@service(AAP_MESHCALL_SESSIONS_SERVICE, {
  description: "AAP v0.1 Agent sessions: state snapshots, timeline pagination, live updates, selections, commands, interactions, and slots.",
  targeted: true,
})
export class AapSessionsMeshService {
  constructor(private readonly handler: AapHandler) {}

  @method({
    description: "List sessions on this agent host, optionally filtered by agent or working directory.",
    readOnly: true,
    idempotent: true,
    request: z.object({
      agent: z.string().min(1).optional(),
      cwd: z.string().optional(),
      cursor: z.string().optional(),
      limit: z.number().int().positive().optional(),
      summary_only: z.boolean().optional(),
    }),
    response: z.object({
      sessions: z.array(SessionSchema),
      next_cursor: z.string().optional(),
    }),
  })
  async get_sessions(
    req: { agent?: string; cwd?: string; cursor?: string; limit?: number; summary_only?: boolean },
    ctx: RpcContext,
  ) {
    try {
      return await this.handler.getSessions(req, { signal: ctx.signal });
    } catch (err) {
      throw toMeshCallError(err);
    }
  }

  @method.serverStream({
    description: "Watch session list additions, metadata/capability updates, and deletions in real time.",
    readOnly: true,
    idempotent: true,
    request: z.object({
      agent: z.string().min(1).optional(),
      cwd: z.string().optional(),
      summary_only: z.boolean().optional(),
    }),
    outputItem: SessionsWatchEventSchema,
  })
  async *watch_sessions(req: { agent?: string; cwd?: string; summary_only?: boolean }, ctx: RpcContext) {
    try {
      yield* this.handler.watchSessions(req, { signal: ctx.signal });
    } catch (err) {
      throw toMeshCallError(err);
    }
  }

  @method({
    description: "Read a single session's metadata without hydrating its timeline.",
    readOnly: true,
    idempotent: true,
    request: z.object({ session_id: IDSchema }),
    response: z.object({ session: SessionSchema }),
  })
  async get_session(req: { session_id: string }, ctx: RpcContext) {
    try {
      return await this.handler.getSession(req, { signal: ctx.signal });
    } catch (err) {
      throw toMeshCallError(err);
    }
  }

  @method({
    description: "Create a new session, optionally submitting the initial message in one idempotent round-trip.",
    idempotent: true,
    request: CreateSessionRequestSchema,
    response: CreateSessionResponseSchema,
  })
  async create(req: z.infer<typeof CreateSessionRequestSchema>, ctx: RpcContext) {
    try {
      return await this.handler.createSession(req, { signal: ctx.signal });
    } catch (err) {
      throw toMeshCallError(err);
    }
  }

  @method({
    description: "Rename an existing session.",
    idempotent: true,
    request: z.object({ session_id: IDSchema, title: z.string() }),
    response: z.object({ session: SessionSchema }),
  })
  async rename(req: { session_id: string; title: string }, ctx: RpcContext) {
    try {
      return await this.handler.renameSession(req, { signal: ctx.signal });
    } catch (err) {
      throw toMeshCallError(err);
    }
  }

  @method({
    description: "Permanently delete a session.",
    idempotent: true,
    destructive: true,
    request: z.object({ session_id: IDSchema }),
    response: OkSchema,
  })
  async delete(req: { session_id: string }, ctx: RpcContext) {
    try {
      return await this.handler.deleteSession(req, { signal: ctx.signal });
    } catch (err) {
      throw toMeshCallError(err);
    }
  }

  @method({
    description: "Fork a new session up to an optional turn boundary.",
    idempotent: false,
    request: z.object({
      session_id: IDSchema,
      upto_turn_id: IDSchema.optional(),
      title: z.string().optional(),
    }),
    response: z.object({ session: SessionSchema }),
  })
  async fork(req: { session_id: string; upto_turn_id?: string; title?: string }, ctx: RpcContext) {
    try {
      return await this.handler.forkSession(req, { signal: ctx.signal });
    } catch (err) {
      throw toMeshCallError(err);
    }
  }

  @method({
    description: "Rewind a session by truncating all turns after `after_turn_id` (`null` clears all turns).",
    idempotent: false,
    destructive: true,
    request: z.object({
      session_id: IDSchema,
      after_turn_id: IDSchema.nullable(),
      mode: z.enum(["conversation", "files", "both"]).optional(),
    }),
    response: z.object({ epoch: z.string().min(1) }),
  })
  async rewind(
    req: { session_id: string; after_turn_id: string | null; mode?: "conversation" | "files" | "both" },
    ctx: RpcContext,
  ) {
    try {
      return await this.handler.rewindSession(req, { signal: ctx.signal });
    } catch (err) {
      throw toMeshCallError(err);
    }
  }

  @method({
    description: "Execute an extensible session-level action advertised in `Session.actions`.",
    idempotent: false,
    request: z.object({
      session_id: IDSchema,
      action_id: z.string().min(1),
      input: z.string().optional(),
    }),
    response: RunSessionActionResponseSchema,
  })
  async run_action(req: { session_id: string; action_id: string; input?: string }, ctx: RpcContext) {
    try {
      return await this.handler.runSessionAction(req, { signal: ctx.signal });
    } catch (err) {
      throw toMeshCallError(err);
    }
  }

  @method({
    description: "Read the current snapshot of a session.",
    readOnly: true,
    idempotent: true,
    request: z.object({
      session_id: IDSchema,
      max_turns: z.number().int().positive().optional(),
      include_commands: z.boolean().optional(),
      slot_kinds: z.array(SlotKindSchema).optional(),
    }),
    response: SnapshotSchema,
  })
  async get_snapshot(
    req: { session_id: string; max_turns?: number; include_commands?: boolean; slot_kinds?: SlotKind[] },
    ctx: RpcContext,
  ) {
    try {
      return await this.handler.getSnapshot(req, { signal: ctx.signal });
    } catch (err) {
      throw toMeshCallError(err);
    }
  }

  @method({
    description: "Fetch an earlier slice of turns (strictly `<= max_turns`) for the main session or a timeline slot.",
    readOnly: true,
    idempotent: true,
    request: z.object({
      session_id: IDSchema,
      slot_id: IDSchema.optional(),
      epoch: z.string().min(1).optional(),
      before_turn_seq: z.number().int().nonnegative().optional(),
      max_turns: z.number().int().positive(),
    }),
    response: TimelineSliceSchema,
  })
  async get_timeline(
    req: { session_id: string; slot_id?: string; epoch?: string; before_turn_seq?: number; max_turns: number },
    ctx: RpcContext,
  ) {
    try {
      return await this.handler.getTimeline(req, { signal: ctx.signal });
    } catch (err) {
      throw toMeshCallError(err);
    }
  }

  @method.serverStream({
    description: "Subscribe to a session's initial snapshot and real-time whole-item updates.",
    readOnly: true,
    idempotent: true,
    request: z.object({
      session_id: IDSchema,
      max_turns: z.number().int().positive().optional(),
      include_commands: z.boolean().optional(),
      slot_kinds: z.array(SlotKindSchema).optional(),
    }),
    outputItem: WatchEventSchema,
  })
  async *watch(
    req: { session_id: string; max_turns?: number; include_commands?: boolean; slot_kinds?: SlotKind[] },
    ctx: RpcContext,
  ) {
    try {
      yield* this.handler.watchSession(req, { signal: ctx.signal });
    } catch (err) {
      throw toMeshCallError(err);
    }
  }

  @method({
    description: "Submit a user message (start turn, steer active turn, or enqueue) with immediate acceptance receipt.",
    idempotent: true,
    request: z.object({
      session_id: IDSchema,
      slot_id: IDSchema.optional(),
      client_msg_id: z.string().min(1),
      parts: z.array(ContentPartSchema),
      command: CommandInvocationSchema.optional(),
      delivery: z.enum(["auto", "steer", "queue"]).optional(),
    }),
    response: SendResultSchema,
  })
  async send(
    req: {
      session_id: string;
      slot_id?: string;
      client_msg_id: string;
      parts: z.infer<typeof ContentPartSchema>[];
      command?: z.infer<typeof CommandInvocationSchema>;
      delivery?: "auto" | "steer" | "queue";
    },
    ctx: RpcContext,
  ) {
    try {
      return await this.handler.send(req, { signal: ctx.signal });
    } catch (err) {
      throw toMeshCallError(err);
    }
  }

  @method({
    description: "Cancel and remove a pending message from the session input queue.",
    idempotent: true,
    request: z.object({ session_id: IDSchema, queue_id: IDSchema }),
    response: OkSchema,
  })
  async cancel_queued(req: { session_id: string; queue_id: string }, ctx: RpcContext) {
    try {
      return await this.handler.cancelQueued(req, { signal: ctx.signal });
    } catch (err) {
      throw toMeshCallError(err);
    }
  }

  @method({
    description: "Promote a queued message to steer immediately or interrupt the running turn and send.",
    idempotent: false,
    request: z.object({
      session_id: IDSchema,
      queue_id: IDSchema,
      mode: z.enum(["steer", "interrupt_and_send"]),
    }),
    response: SendResultSchema,
  })
  async promote_queued(
    req: { session_id: string; queue_id: string; mode: "steer" | "interrupt_and_send" },
    ctx: RpcContext,
  ) {
    try {
      return await this.handler.promoteQueued(req, { signal: ctx.signal });
    } catch (err) {
      throw toMeshCallError(err);
    }
  }

  @method({
    description: "Interrupt the currently active turn in the main session or a specific slot.",
    idempotent: true,
    request: z.object({ session_id: IDSchema, slot_id: IDSchema.optional() }),
    response: OkSchema,
  })
  async interrupt(req: { session_id: string; slot_id?: string }, ctx: RpcContext) {
    try {
      return await this.handler.interrupt(req, { signal: ctx.signal });
    } catch (err) {
      throw toMeshCallError(err);
    }
  }

  @method({
    description: "Update declarative session selections and return the server-recomputed selection list.",
    idempotent: true,
    request: z.object({
      session_id: IDSchema,
      values: z.record(z.string(), SelectionValueSchema),
    }),
    response: z.object({ selections: z.array(SelectionSchema) }),
  })
  async set_selections(
    req: { session_id: string; values: Record<string, z.infer<typeof SelectionValueSchema>> },
    ctx: RpcContext,
  ) {
    try {
      return await this.handler.setSelections(req, { signal: ctx.signal });
    } catch (err) {
      throw toMeshCallError(err);
    }
  }

  @method({
    description: "Execute an immediate `action`-kind slash command without queuing a chat turn.",
    idempotent: false,
    request: z.object({
      session_id: IDSchema,
      command_id: z.string().min(1),
      args: z.string().optional(),
    }),
    response: z.object({ notice: z.string().optional() }),
  })
  async run_command(req: { session_id: string; command_id: string; args?: string }, ctx: RpcContext) {
    try {
      return await this.handler.runCommand(req, { signal: ctx.signal });
    } catch (err) {
      throw toMeshCallError(err);
    }
  }

  @method({
    description: "Act on an active interaction (approval, question form, plan review, or ongoing controller such as Goal).",
    idempotent: false,
    request: z.object({
      session_id: IDSchema,
      interaction_id: IDSchema,
      action_id: z.string().min(1),
      input: z.unknown().optional(),
    }),
    response: z.object({ resolved: z.boolean() }),
  })
  async interact(
    req: { session_id: string; interaction_id: string; action_id: string; input?: unknown },
    ctx: RpcContext,
  ) {
    try {
      return await this.handler.interact(req, { signal: ctx.signal });
    } catch (err) {
      throw toMeshCallError(err);
    }
  }

  @method({
    description: "Fetch the full slash command catalog for a session on demand.",
    readOnly: true,
    idempotent: true,
    request: z.object({
      session_id: IDSchema,
    }),
    response: z.object({
      commands: z.array(CommandSchema),
    }),
  })
  async get_commands(req: { session_id: string }, ctx: RpcContext) {
    try {
      return await this.handler.getCommands(req, { signal: ctx.signal });
    } catch (err) {
      throw toMeshCallError(err);
    }
  }

  @method({
    description: "List slot summaries for a session on demand, optionally filtered by slot kind.",
    readOnly: true,
    idempotent: true,
    request: z.object({
      session_id: IDSchema,
      kinds: z.array(SlotKindSchema).optional(),
    }),
    response: z.object({
      slots: z.array(SlotSummarySchema),
    }),
  })
  async get_slots(req: { session_id: string; kinds?: SlotKind[] }, ctx: RpcContext) {
    try {
      return await this.handler.getSlots(req, { signal: ctx.signal });
    } catch (err) {
      throw toMeshCallError(err);
    }
  }

  @method.serverStream({
    description: "Subscribe to slot summary snapshots and live updates for a session, optionally filtered by slot kind.",
    readOnly: true,
    idempotent: true,
    request: z.object({
      session_id: IDSchema,
      kinds: z.array(SlotKindSchema).optional(),
    }),
    outputItem: SlotsWatchEventSchema,
  })
  async *watch_slots(req: { session_id: string; kinds?: SlotKind[] }, ctx: RpcContext) {
    try {
      yield* this.handler.watchSlots(req, { signal: ctx.signal });
    } catch (err) {
      throw toMeshCallError(err);
    }
  }

  @method({
    description: "Read the current snapshot of a child slot (subagent timeline, plan document, checklist, or log).",
    readOnly: true,
    idempotent: true,
    request: z.object({
      session_id: IDSchema,
      slot_id: IDSchema,
      max_turns: z.number().int().positive().optional(),
    }),
    response: SlotSnapshotSchema,
  })
  async get_slot(req: { session_id: string; slot_id: string; max_turns?: number }, ctx: RpcContext) {
    try {
      return await this.handler.getSlot(req, { signal: ctx.signal });
    } catch (err) {
      throw toMeshCallError(err);
    }
  }

  @method.serverStream({
    description: "Subscribe to a child slot's initial snapshot and live updates.",
    readOnly: true,
    idempotent: true,
    request: z.object({
      session_id: IDSchema,
      slot_id: IDSchema,
      max_turns: z.number().int().positive().optional(),
    }),
    outputItem: SlotWatchEventSchema,
  })
  async *watch_slot(req: { session_id: string; slot_id: string; max_turns?: number }, ctx: RpcContext) {
    try {
      yield* this.handler.watchSlot(req, { signal: ctx.signal });
    } catch (err) {
      throw toMeshCallError(err);
    }
  }
}

export function createAapMeshServices(handler: AapHandler): [AapAgentsMeshService, AapSessionsMeshService] {
  return [new AapAgentsMeshService(handler), new AapSessionsMeshService(handler)];
}

function resolveMeshTarget(methodName: string): { service: string; method: string } {
  switch (methodName) {
    case AAP_METHODS.GET_AGENTS:
      return { service: AAP_MESHCALL_AGENTS_SERVICE, method: "get_agents" };
    case AAP_METHODS.WATCH_AGENTS:
      return { service: AAP_MESHCALL_AGENTS_SERVICE, method: "watch_agents" };
    case AAP_METHODS.AUTHENTICATE:
      return { service: AAP_MESHCALL_AGENTS_SERVICE, method: "authenticate" };
    case AAP_METHODS.INSPECT_CONTEXT:
      return { service: AAP_MESHCALL_AGENTS_SERVICE, method: "inspect_context" };
    case AAP_METHODS.GET_SESSIONS:
      return { service: AAP_MESHCALL_SESSIONS_SERVICE, method: "get_sessions" };
    case AAP_METHODS.WATCH_SESSIONS:
      return { service: AAP_MESHCALL_SESSIONS_SERVICE, method: "watch_sessions" };
    case AAP_METHODS.GET_SESSION:
      return { service: AAP_MESHCALL_SESSIONS_SERVICE, method: "get_session" };
    case AAP_METHODS.CREATE_SESSION:
      return { service: AAP_MESHCALL_SESSIONS_SERVICE, method: "create" };
    case AAP_METHODS.RENAME_SESSION:
      return { service: AAP_MESHCALL_SESSIONS_SERVICE, method: "rename" };
    case AAP_METHODS.DELETE_SESSION:
      return { service: AAP_MESHCALL_SESSIONS_SERVICE, method: "delete" };
    case AAP_METHODS.FORK_SESSION:
      return { service: AAP_MESHCALL_SESSIONS_SERVICE, method: "fork" };
    case AAP_METHODS.REWIND_SESSION:
      return { service: AAP_MESHCALL_SESSIONS_SERVICE, method: "rewind" };
    case AAP_METHODS.RUN_ACTION:
      return { service: AAP_MESHCALL_SESSIONS_SERVICE, method: "run_action" };
    case AAP_METHODS.GET_SNAPSHOT:
      return { service: AAP_MESHCALL_SESSIONS_SERVICE, method: "get_snapshot" };
    case AAP_METHODS.GET_TIMELINE:
      return { service: AAP_MESHCALL_SESSIONS_SERVICE, method: "get_timeline" };
    case AAP_METHODS.WATCH_SESSION:
      return { service: AAP_MESHCALL_SESSIONS_SERVICE, method: "watch" };
    case AAP_METHODS.SEND:
      return { service: AAP_MESHCALL_SESSIONS_SERVICE, method: "send" };
    case AAP_METHODS.CANCEL_QUEUED:
      return { service: AAP_MESHCALL_SESSIONS_SERVICE, method: "cancel_queued" };
    case AAP_METHODS.PROMOTE_QUEUED:
      return { service: AAP_MESHCALL_SESSIONS_SERVICE, method: "promote_queued" };
    case AAP_METHODS.INTERRUPT:
      return { service: AAP_MESHCALL_SESSIONS_SERVICE, method: "interrupt" };
    case AAP_METHODS.SET_SELECTIONS:
      return { service: AAP_MESHCALL_SESSIONS_SERVICE, method: "set_selections" };
    case AAP_METHODS.RUN_COMMAND:
      return { service: AAP_MESHCALL_SESSIONS_SERVICE, method: "run_command" };
    case AAP_METHODS.INTERACT:
      return { service: AAP_MESHCALL_SESSIONS_SERVICE, method: "interact" };
    case AAP_METHODS.GET_COMMANDS:
      return { service: AAP_MESHCALL_SESSIONS_SERVICE, method: "get_commands" };
    case AAP_METHODS.GET_SLOTS:
      return { service: AAP_MESHCALL_SESSIONS_SERVICE, method: "get_slots" };
    case AAP_METHODS.WATCH_SLOTS:
      return { service: AAP_MESHCALL_SESSIONS_SERVICE, method: "watch_slots" };
    case AAP_METHODS.GET_SLOT:
      return { service: AAP_MESHCALL_SESSIONS_SERVICE, method: "get_slot" };
    case AAP_METHODS.WATCH_SLOT:
      return { service: AAP_MESHCALL_SESSIONS_SERVICE, method: "watch_slot" };
    default:
      throw new AapError("invalid_argument", `Unknown AAP method: ${methodName}`);
  }
}

export function connectMeshCall(rpc: MeshCallRpc, options?: { instance?: string }): AapClient {
  const baseInstance = options?.instance;

  const transport: AapTransportClient = {
    async unary<TRes>(methodName: string, params: Record<string, unknown>, callOpts?: CallOptions): Promise<TRes> {
      const target = resolveMeshTarget(methodName);
      try {
        return await rpc.unary<Record<string, unknown>, TRes>(target.service, target.method, params, {
          ...(baseInstance !== undefined ? { instance: baseInstance } : {}),
          ...(callOpts?.signal ? { signal: callOpts.signal } : {}),
          ...(methodName === AAP_METHODS.SEND && typeof params.client_msg_id === "string"
            ? { idempotencyKey: params.client_msg_id }
            : methodName === AAP_METHODS.CREATE_SESSION && typeof params.client_request_id === "string"
              ? { idempotencyKey: params.client_request_id }
              : {}),
        });
      } catch (err) {
        throw fromMeshCallError(err);
      }
    },

    stream<TEv>(methodName: string, params: Record<string, unknown>, callOpts?: CallOptions): AsyncIterable<TEv> {
      const target = resolveMeshTarget(methodName);
      return {
        async *[Symbol.asyncIterator](): AsyncGenerator<TEv> {
          if (callOpts?.signal?.aborted) return;
          const rpcStream = rpc.serverStream<Record<string, unknown>, TEv>(target.service, target.method, params, {
            ...(baseInstance !== undefined ? { instance: baseInstance } : {}),
            ...(callOpts?.signal ? { signal: callOpts.signal } : {}),
          });
          const onAbort = () => {
            void rpcStream.cancel("caller_cancelled").catch(() => undefined);
          };
          callOpts?.signal?.addEventListener("abort", onAbort, { once: true });

          try {
            for await (const item of rpcStream) {
              yield item;
            }
          } catch (err) {
            if (callOpts?.signal?.aborted || err instanceof CallCancelledError) {
              return;
            }
            throw fromMeshCallError(err);
          } finally {
            callOpts?.signal?.removeEventListener("abort", onAbort);
            await rpcStream.cancel().catch(() => undefined);
          }
        },
      };
    },

    async close(): Promise<void> {
      await rpc.close?.();
    },
  };

  return new AapClient(transport);
}
