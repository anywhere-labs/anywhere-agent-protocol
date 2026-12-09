import type {
  AgentDescriptor,
  AgentsWatchEvent,
  AuthenticateResult,
  Command,
  CommandInvocation,
  ContentPart,
  CreateSessionRequest,
  CreateSessionResponse,
  ID,
  InspectContextRequest,
  InspectContextResponse,
  RunSessionActionResponse,
  Selection,
  SelectionValue,
  SendResult,
  Session,
  SessionsWatchEvent,
  SlotKind,
  SlotSnapshot,
  SlotSummary,
  SlotsWatchEvent,
  SlotWatchEvent,
  Snapshot,
  TimelineSlice,
  WatchEvent,
} from "./schema.js";

export interface CallOptions {
  signal?: AbortSignal;
}

export interface AapHandler {
  // Agents
  getAgents(params: Record<string, never>, ctx: CallOptions): Promise<{ agents: AgentDescriptor[] }>;
  watchAgents(params: Record<string, never>, ctx: CallOptions): AsyncIterable<AgentsWatchEvent>;
  authenticate(
    params: { agent?: string; method_id: string; input?: Record<string, string> },
    ctx: CallOptions,
  ): Promise<AuthenticateResult>;
  inspectContext(params: InspectContextRequest, ctx: CallOptions): Promise<InspectContextResponse>;

  // Sessions lifecycle & list
  getSessions(
    params: { agent?: string; cwd?: string; cursor?: string; limit?: number; summary_only?: boolean },
    ctx: CallOptions,
  ): Promise<{ sessions: Session[]; next_cursor?: string }>;
  watchSessions(
    params: { agent?: string; cwd?: string; summary_only?: boolean },
    ctx: CallOptions,
  ): AsyncIterable<SessionsWatchEvent>;
  getSession(params: { session_id: ID }, ctx: CallOptions): Promise<{ session: Session }>;
  createSession(params: CreateSessionRequest, ctx: CallOptions): Promise<CreateSessionResponse>;
  renameSession(params: { session_id: ID; title: string }, ctx: CallOptions): Promise<{ session: Session }>;
  deleteSession(params: { session_id: ID }, ctx: CallOptions): Promise<{ ok: true }>;
  forkSession(
    params: { session_id: ID; upto_turn_id?: ID; title?: string },
    ctx: CallOptions,
  ): Promise<{ session: Session }>;
  rewindSession(
    params: { session_id: ID; after_turn_id: ID | null; mode?: "conversation" | "files" | "both" },
    ctx: CallOptions,
  ): Promise<{ epoch: string }>;
  runSessionAction(
    params: { session_id: ID; action_id: string; input?: string },
    ctx: CallOptions,
  ): Promise<RunSessionActionResponse>;

  // Snapshot, Timeline & Live Watch
  getSnapshot(
    params: { session_id: ID; max_turns?: number; include_commands?: boolean; slot_kinds?: SlotKind[] },
    ctx: CallOptions,
  ): Promise<Snapshot>;
  getTimeline(
    params: { session_id: ID; slot_id?: ID; epoch?: string; before_turn_seq?: number; max_turns: number },
    ctx: CallOptions,
  ): Promise<TimelineSlice>;
  watchSession(
    params: { session_id: ID; max_turns?: number; include_commands?: boolean; slot_kinds?: SlotKind[] },
    ctx: CallOptions,
  ): AsyncIterable<WatchEvent>;

  // Turn Input, Controls, Selections, Commands, Interactions
  send(
    params: {
      session_id: ID;
      slot_id?: ID;
      client_msg_id: string;
      parts: ContentPart[];
      command?: CommandInvocation;
      delivery?: "auto" | "steer" | "queue";
    },
    ctx: CallOptions,
  ): Promise<SendResult>;
  cancelQueued(params: { session_id: ID; queue_id: ID }, ctx: CallOptions): Promise<{ ok: true }>;
  promoteQueued(
    params: { session_id: ID; queue_id: ID; mode: "steer" | "interrupt_and_send" },
    ctx: CallOptions,
  ): Promise<SendResult>;
  interrupt(params: { session_id: ID; slot_id?: ID }, ctx: CallOptions): Promise<{ ok: true }>;
  setSelections(
    params: { session_id: ID; values: Record<string, SelectionValue> },
    ctx: CallOptions,
  ): Promise<{ selections: Selection[] }>;
  runCommand(
    params: { session_id: ID; command_id: string; args?: string },
    ctx: CallOptions,
  ): Promise<{ notice?: string }>;
  interact(
    params: { session_id: ID; interaction_id: ID; action_id: string; input?: unknown },
    ctx: CallOptions,
  ): Promise<{ resolved: boolean }>;

  // Commands & Slots (on-demand)
  getCommands(params: { session_id: ID }, ctx: CallOptions): Promise<{ commands: Command[] }>;
  getSlots(params: { session_id: ID; kinds?: SlotKind[] }, ctx: CallOptions): Promise<{ slots: SlotSummary[] }>;
  watchSlots(
    params: { session_id: ID; kinds?: SlotKind[] },
    ctx: CallOptions,
  ): AsyncIterable<SlotsWatchEvent>;
  getSlot(params: { session_id: ID; slot_id: ID; max_turns?: number }, ctx: CallOptions): Promise<SlotSnapshot>;
  watchSlot(params: { session_id: ID; slot_id: ID; max_turns?: number }, ctx: CallOptions): AsyncIterable<SlotWatchEvent>;
}

export const AAP_METHODS = {
  GET_AGENTS: "agents.get_agents",
  WATCH_AGENTS: "agents.watch_agents",
  AUTHENTICATE: "agents.authenticate",
  INSPECT_CONTEXT: "agents.inspect_context",
  GET_SESSIONS: "sessions.get_sessions",
  WATCH_SESSIONS: "sessions.watch_sessions",
  GET_SESSION: "sessions.get_session",
  CREATE_SESSION: "sessions.create",
  RENAME_SESSION: "sessions.rename",
  DELETE_SESSION: "sessions.delete",
  FORK_SESSION: "sessions.fork",
  REWIND_SESSION: "sessions.rewind",
  RUN_ACTION: "sessions.run_action",
  GET_SNAPSHOT: "sessions.get_snapshot",
  GET_TIMELINE: "sessions.get_timeline",
  WATCH_SESSION: "sessions.watch",
  SEND: "sessions.send",
  CANCEL_QUEUED: "sessions.cancel_queued",
  PROMOTE_QUEUED: "sessions.promote_queued",
  INTERRUPT: "sessions.interrupt",
  SET_SELECTIONS: "sessions.set_selections",
  RUN_COMMAND: "sessions.run_command",
  INTERACT: "sessions.interact",
  GET_COMMANDS: "sessions.get_commands",
  GET_SLOTS: "sessions.get_slots",
  WATCH_SLOTS: "sessions.watch_slots",
  GET_SLOT: "sessions.get_slot",
  WATCH_SLOT: "sessions.watch_slot",
} as const;

export interface AapTransportClient {
  unary<TRes>(method: string, params: Record<string, unknown>, options?: CallOptions): Promise<TRes>;
  stream<TEv>(method: string, params: Record<string, unknown>, options?: CallOptions): AsyncIterable<TEv>;
  close(): Promise<void>;
}

export async function dispatchUnary(
  handler: AapHandler,
  method: string,
  params: Record<string, unknown>,
  ctx: CallOptions,
): Promise<unknown> {
  switch (method) {
    case AAP_METHODS.GET_AGENTS:
      return handler.getAgents({} as Record<string, never>, ctx);
    case AAP_METHODS.AUTHENTICATE:
      return handler.authenticate(params as Parameters<AapHandler["authenticate"]>[0], ctx);
    case AAP_METHODS.INSPECT_CONTEXT:
      return handler.inspectContext(params as InspectContextRequest, ctx);
    case AAP_METHODS.GET_SESSIONS:
      return handler.getSessions(params as Parameters<AapHandler["getSessions"]>[0], ctx);
    case AAP_METHODS.GET_SESSION:
      return handler.getSession(params as { session_id: ID }, ctx);
    case AAP_METHODS.CREATE_SESSION:
      return handler.createSession(params as CreateSessionRequest, ctx);
    case AAP_METHODS.RENAME_SESSION:
      return handler.renameSession(params as { session_id: ID; title: string }, ctx);
    case AAP_METHODS.DELETE_SESSION:
      return handler.deleteSession(params as { session_id: ID }, ctx);
    case AAP_METHODS.FORK_SESSION:
      return handler.forkSession(params as Parameters<AapHandler["forkSession"]>[0], ctx);
    case AAP_METHODS.REWIND_SESSION:
      return handler.rewindSession(params as Parameters<AapHandler["rewindSession"]>[0], ctx);
    case AAP_METHODS.RUN_ACTION:
      return handler.runSessionAction(params as Parameters<AapHandler["runSessionAction"]>[0], ctx);
    case AAP_METHODS.GET_SNAPSHOT:
      return handler.getSnapshot(params as Parameters<AapHandler["getSnapshot"]>[0], ctx);
    case AAP_METHODS.GET_TIMELINE:
      return handler.getTimeline(params as Parameters<AapHandler["getTimeline"]>[0], ctx);
    case AAP_METHODS.SEND:
      return handler.send(params as Parameters<AapHandler["send"]>[0], ctx);
    case AAP_METHODS.CANCEL_QUEUED:
      return handler.cancelQueued(params as { session_id: ID; queue_id: ID }, ctx);
    case AAP_METHODS.PROMOTE_QUEUED:
      return handler.promoteQueued(params as Parameters<AapHandler["promoteQueued"]>[0], ctx);
    case AAP_METHODS.INTERRUPT:
      return handler.interrupt(params as { session_id: ID; slot_id?: ID }, ctx);
    case AAP_METHODS.SET_SELECTIONS:
      return handler.setSelections(params as Parameters<AapHandler["setSelections"]>[0], ctx);
    case AAP_METHODS.RUN_COMMAND:
      return handler.runCommand(params as Parameters<AapHandler["runCommand"]>[0], ctx);
    case AAP_METHODS.INTERACT:
      return handler.interact(params as Parameters<AapHandler["interact"]>[0], ctx);
    case AAP_METHODS.GET_COMMANDS:
      return handler.getCommands(params as { session_id: ID }, ctx);
    case AAP_METHODS.GET_SLOTS:
      return handler.getSlots(params as Parameters<AapHandler["getSlots"]>[0], ctx);
    case AAP_METHODS.GET_SLOT:
      return handler.getSlot(params as Parameters<AapHandler["getSlot"]>[0], ctx);
    default: {
      const { AapError } = await import("./errors.js");
      throw new AapError("invalid_argument", `Unknown unary method: ${method}`);
    }
  }
}

export async function* dispatchStream(
  handler: AapHandler,
  method: string,
  params: Record<string, unknown>,
  ctx: CallOptions,
): AsyncIterable<unknown> {
  switch (method) {
    case AAP_METHODS.WATCH_AGENTS:
      yield* handler.watchAgents({} as Record<string, never>, ctx);
      return;
    case AAP_METHODS.WATCH_SESSIONS:
      yield* handler.watchSessions(params as { agent?: string; cwd?: string; summary_only?: boolean }, ctx);
      return;
    case AAP_METHODS.WATCH_SESSION:
      yield* handler.watchSession(
        params as { session_id: ID; max_turns?: number; include_commands?: boolean; slot_kinds?: SlotKind[] },
        ctx,
      );
      return;
    case AAP_METHODS.WATCH_SLOTS:
      yield* handler.watchSlots(params as { session_id: ID; kinds?: SlotKind[] }, ctx);
      return;
    case AAP_METHODS.WATCH_SLOT:
      yield* handler.watchSlot(params as { session_id: ID; slot_id: ID; max_turns?: number }, ctx);
      return;
    default: {
      const { AapError } = await import("./errors.js");
      throw new AapError("invalid_argument", `Unknown stream method: ${method}`);
    }
  }
}

export class AapClient {
  constructor(private readonly transport: AapTransportClient) {}

  getAgents(options?: CallOptions): Promise<{ agents: AgentDescriptor[] }> {
    return this.transport.unary(AAP_METHODS.GET_AGENTS, {}, options);
  }

  watchAgents(options?: CallOptions): AsyncIterable<AgentsWatchEvent> {
    return this.transport.stream(AAP_METHODS.WATCH_AGENTS, {}, options);
  }

  authenticate(
    params: { agent?: string; method_id: string; input?: Record<string, string> },
    options?: CallOptions,
  ): Promise<AuthenticateResult> {
    return this.transport.unary(AAP_METHODS.AUTHENTICATE, params, options);
  }

  inspectContext(params: InspectContextRequest = {}, options?: CallOptions): Promise<InspectContextResponse> {
    return this.transport.unary(AAP_METHODS.INSPECT_CONTEXT, params as Record<string, unknown>, options);
  }

  getSessions(
    params: { agent?: string; cwd?: string; cursor?: string; limit?: number; summary_only?: boolean } = {},
    options?: CallOptions,
  ): Promise<{ sessions: Session[]; next_cursor?: string }> {
    return this.transport.unary(AAP_METHODS.GET_SESSIONS, params, options);
  }

  watchSessions(
    params: { agent?: string; cwd?: string; summary_only?: boolean } = {},
    options?: CallOptions,
  ): AsyncIterable<SessionsWatchEvent> {
    return this.transport.stream(AAP_METHODS.WATCH_SESSIONS, params, options);
  }

  getSession(sessionId: ID, options?: CallOptions): Promise<{ session: Session }> {
    return this.transport.unary(AAP_METHODS.GET_SESSION, { session_id: sessionId }, options);
  }

  createSession(params: CreateSessionRequest = {}, options?: CallOptions): Promise<CreateSessionResponse> {
    return this.transport.unary(AAP_METHODS.CREATE_SESSION, params as Record<string, unknown>, options);
  }

  renameSession(sessionId: ID, title: string, options?: CallOptions): Promise<{ session: Session }> {
    return this.transport.unary(AAP_METHODS.RENAME_SESSION, { session_id: sessionId, title }, options);
  }

  deleteSession(sessionId: ID, options?: CallOptions): Promise<{ ok: true }> {
    return this.transport.unary(AAP_METHODS.DELETE_SESSION, { session_id: sessionId }, options);
  }

  forkSession(
    params: { session_id: ID; upto_turn_id?: ID; title?: string },
    options?: CallOptions,
  ): Promise<{ session: Session }> {
    return this.transport.unary(AAP_METHODS.FORK_SESSION, params, options);
  }

  rewindSession(
    params: { session_id: ID; after_turn_id: ID | null; mode?: "conversation" | "files" | "both" },
    options?: CallOptions,
  ): Promise<{ epoch: string }> {
    return this.transport.unary(AAP_METHODS.REWIND_SESSION, params, options);
  }

  runSessionAction(
    params: { session_id: ID; action_id: string; input?: string },
    options?: CallOptions,
  ): Promise<RunSessionActionResponse> {
    return this.transport.unary(AAP_METHODS.RUN_ACTION, params, options);
  }

  getSnapshot(
    params: { session_id: ID; max_turns?: number; include_commands?: boolean; slot_kinds?: SlotKind[] },
    options?: CallOptions,
  ): Promise<Snapshot> {
    return this.transport.unary(AAP_METHODS.GET_SNAPSHOT, params, options);
  }

  getTimeline(
    params: { session_id: ID; slot_id?: ID; epoch?: string; before_turn_seq?: number; max_turns: number },
    options?: CallOptions,
  ): Promise<TimelineSlice> {
    return this.transport.unary(AAP_METHODS.GET_TIMELINE, params, options);
  }

  watchSession(
    params: { session_id: ID; max_turns?: number; include_commands?: boolean; slot_kinds?: SlotKind[] },
    options?: CallOptions,
  ): AsyncIterable<WatchEvent> {
    return this.transport.stream(AAP_METHODS.WATCH_SESSION, params, options);
  }

  send(
    params: {
      session_id: ID;
      slot_id?: ID;
      client_msg_id: string;
      parts: ContentPart[];
      command?: CommandInvocation;
      delivery?: "auto" | "steer" | "queue";
    },
    options?: CallOptions,
  ): Promise<SendResult> {
    return this.transport.unary(AAP_METHODS.SEND, params, options);
  }

  cancelQueued(sessionId: ID, queueId: ID, options?: CallOptions): Promise<{ ok: true }> {
    return this.transport.unary(AAP_METHODS.CANCEL_QUEUED, { session_id: sessionId, queue_id: queueId }, options);
  }

  promoteQueued(
    params: { session_id: ID; queue_id: ID; mode: "steer" | "interrupt_and_send" },
    options?: CallOptions,
  ): Promise<SendResult> {
    return this.transport.unary(AAP_METHODS.PROMOTE_QUEUED, params, options);
  }

  interrupt(sessionId: ID, slotId?: ID, options?: CallOptions): Promise<{ ok: true }> {
    return this.transport.unary(
      AAP_METHODS.INTERRUPT,
      { session_id: sessionId, ...(slotId !== undefined ? { slot_id: slotId } : {}) },
      options,
    );
  }

  setSelections(
    sessionId: ID,
    values: Record<string, SelectionValue>,
    options?: CallOptions,
  ): Promise<{ selections: Selection[] }> {
    return this.transport.unary(AAP_METHODS.SET_SELECTIONS, { session_id: sessionId, values }, options);
  }

  runCommand(
    params: { session_id: ID; command_id: string; args?: string },
    options?: CallOptions,
  ): Promise<{ notice?: string }> {
    return this.transport.unary(AAP_METHODS.RUN_COMMAND, params, options);
  }

  interact(
    params: { session_id: ID; interaction_id: ID; action_id: string; input?: unknown },
    options?: CallOptions,
  ): Promise<{ resolved: boolean }> {
    return this.transport.unary(AAP_METHODS.INTERACT, params, options);
  }

  getCommands(sessionId: ID, options?: CallOptions): Promise<{ commands: Command[] }> {
    return this.transport.unary(AAP_METHODS.GET_COMMANDS, { session_id: sessionId }, options);
  }

  getSlots(
    params: { session_id: ID; kinds?: SlotKind[] },
    options?: CallOptions,
  ): Promise<{ slots: SlotSummary[] }> {
    return this.transport.unary(AAP_METHODS.GET_SLOTS, params, options);
  }

  watchSlots(
    params: { session_id: ID; kinds?: SlotKind[] },
    options?: CallOptions,
  ): AsyncIterable<SlotsWatchEvent> {
    return this.transport.stream(AAP_METHODS.WATCH_SLOTS, params, options);
  }

  getSlot(params: { session_id: ID; slot_id: ID; max_turns?: number }, options?: CallOptions): Promise<SlotSnapshot> {
    return this.transport.unary(AAP_METHODS.GET_SLOT, params, options);
  }

  watchSlot(
    params: { session_id: ID; slot_id: ID; max_turns?: number },
    options?: CallOptions,
  ): AsyncIterable<SlotWatchEvent> {
    return this.transport.stream(AAP_METHODS.WATCH_SLOT, params, options);
  }

  close(): Promise<void> {
    return this.transport.close();
  }
}
