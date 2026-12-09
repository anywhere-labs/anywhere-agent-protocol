import { AapError } from "./errors.js";
import type {
  AgentDescriptor,
  AgentsWatchEvent,
  Session,
  SessionsWatchEvent,
  SlotSnapshot,
  SlotSummary,
  SlotsWatchEvent,
  SlotWatchEvent,
  Snapshot,
  TimelineItem,
  TimelineSlice,
  Turn,
  WatchEvent,
} from "./schema.js";

export interface ClientSessionView extends Snapshot {
  deleted: boolean;
}

export function sortItems(items: readonly TimelineItem[]): TimelineItem[] {
  return [...items].sort((a, b) => a.seq - b.seq);
}

export function sortTurns(turns: readonly Turn[]): Turn[] {
  return [...turns]
    .map((turn) => ({ ...turn, items: sortItems(turn.items) }))
    .sort((a, b) => a.seq - b.seq);
}

export function upsertItemInList(items: readonly TimelineItem[], incoming: TimelineItem): TimelineItem[] {
  const map = new Map<string, TimelineItem>();
  for (const item of items) map.set(item.id, item);
  map.set(incoming.id, incoming);
  return sortItems([...map.values()]);
}

export function upsertTurnInList(turns: readonly Turn[], incoming: Turn): Turn[] {
  const map = new Map<string, Turn>();
  for (const turn of turns) map.set(turn.id, turn);
  const normalizedIncoming: Turn = { ...incoming, items: sortItems(incoming.items) };
  map.set(normalizedIncoming.id, normalizedIncoming);
  return [...map.values()].sort((a, b) => a.seq - b.seq);
}

export function createClientSessionView(snapshot: Snapshot): ClientSessionView {
  return {
    ...snapshot,
    turns: sortTurns(snapshot.turns),
    deleted: false,
  };
}

export function applyWatchEvent(state: ClientSessionView | undefined, event: WatchEvent): ClientSessionView | undefined {
  if (event.type === "snapshot") {
    return createClientSessionView(event.snapshot);
  }
  if (!state) return undefined;

  switch (event.type) {
    case "session_upsert":
      return { ...state, session: event.session };
    case "session_deleted":
      return { ...state, deleted: true };
    case "load_upsert":
      return { ...state, load: event.load };
    case "turn_upsert":
      if (event.epoch !== state.epoch) return state;
      return { ...state, turns: upsertTurnInList(state.turns, event.turn) };
    case "item_upsert": {
      if (event.epoch !== state.epoch) return state;
      const idx = state.turns.findIndex((t) => t.id === event.turn_id);
      if (idx === -1) return state;
      const target = state.turns[idx]!;
      const updatedTurn: Turn = {
        ...target,
        items: upsertItemInList(target.items, event.item),
      };
      const nextTurns = [...state.turns];
      nextTurns[idx] = updatedTurn;
      return { ...state, turns: nextTurns };
    }
    case "queued_upsert":
      return { ...state, queued: event.queued };
    case "interactions_upsert":
      return { ...state, interactions: event.interactions };
    case "slot_summary_upsert": {
      const map = new Map(state.slots.map((s) => [s.id, s]));
      map.set(event.slot.id, event.slot);
      return { ...state, slots: [...map.values()] };
    }
    case "slot_deleted":
      return { ...state, slots: state.slots.filter((s) => s.id !== event.slot_id) };
  }
}

export function mergeTimelineSlice(state: ClientSessionView, slice: TimelineSlice): ClientSessionView {
  if (slice.epoch !== state.epoch) {
    throw new AapError("epoch_mismatch", `Timeline slice epoch "${slice.epoch}" does not match view epoch "${state.epoch}"`);
  }
  const byId = new Map<string, Turn>();
  for (const turn of slice.turns) {
    byId.set(turn.id, { ...turn, items: sortItems(turn.items) });
  }
  for (const turn of state.turns) {
    byId.set(turn.id, { ...turn, items: sortItems(turn.items) });
  }
  return {
    ...state,
    turns: [...byId.values()].sort((a, b) => a.seq - b.seq),
    has_more: slice.has_more,
  };
}

export function applySlotWatchEvent(
  state: SlotSnapshot | undefined,
  event: SlotWatchEvent,
): SlotSnapshot | undefined {
  if (event.type === "slot_snapshot") {
    if (event.snapshot.kind === "timeline") {
      return {
        ...event.snapshot,
        turns: sortTurns(event.snapshot.turns),
      };
    }
    return event.snapshot;
  }
  if (event.type === "slot_deleted") return undefined;
  if (!state) return undefined;

  if (event.type === "slot_summary_upsert") {
    if (event.slot.kind !== state.kind) return state;
    return { ...state, slot: event.slot as typeof state.slot } as SlotSnapshot;
  }

  if (state.kind !== "timeline") return state;

  if (event.type === "turn_upsert") {
    if (event.epoch !== state.epoch) return state;
    return { ...state, turns: upsertTurnInList(state.turns, event.turn) };
  }
  if (event.type === "item_upsert") {
    if (event.epoch !== state.epoch) return state;
    const idx = state.turns.findIndex((t) => t.id === event.turn_id);
    if (idx === -1) return state;
    const target = state.turns[idx]!;
    const nextTurns = [...state.turns];
    nextTurns[idx] = { ...target, items: upsertItemInList(target.items, event.item) };
    return { ...state, turns: nextTurns };
  }
  return state;
}

export function applyAgentsWatchEvent(
  agents: readonly AgentDescriptor[],
  event: AgentsWatchEvent,
): AgentDescriptor[] {
  if (event.type === "agents_snapshot") return [...event.agents];
  if (event.type === "agent_deleted") return agents.filter((a) => a.id !== event.agent_id);
  const map = new Map(agents.map((a) => [a.id, a]));
  map.set(event.agent.id, event.agent);
  return [...map.values()];
}

export function applySessionsWatchEvent(
  sessions: readonly Session[],
  event: SessionsWatchEvent,
): Session[] {
  if (event.type === "sessions_snapshot") {
    return [...event.sessions].sort((a, b) => b.updated_at.localeCompare(a.updated_at));
  }
  if (event.type === "session_deleted") {
    return sessions.filter((s) => s.id !== event.session_id);
  }
  const map = new Map(sessions.map((s) => [s.id, s]));
  map.set(event.session.id, event.session);
  return [...map.values()].sort((a, b) => b.updated_at.localeCompare(a.updated_at));
}

export function applySlotsWatchEvent(
  slots: readonly SlotSummary[],
  event: SlotsWatchEvent,
): SlotSummary[] {
  if (event.type === "slots_snapshot") {
    return [...event.slots];
  }
  if (event.type === "slot_deleted") {
    return slots.filter((s) => s.id !== event.slot_id);
  }
  const map = new Map(slots.map((s) => [s.id, s]));
  map.set(event.slot.id, event.slot);
  return [...map.values()];
}

/**
 * Stable component render key for UI frameworks: reconciles optimistic user bubbles seamlessly
 * into server-confirmed `user` items without unmounting DOM nodes.
 */
export function resolveItemRenderKey(item: TimelineItem): string {
  if (item.type === "user" && item.client_msg_id) {
    return `cmsg:${item.client_msg_id}`;
  }
  return `item:${item.id}`;
}
