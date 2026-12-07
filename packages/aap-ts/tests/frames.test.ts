import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate } from "node:timers/promises";

import type { AapHandler } from "../src/protocol.js";
import {
  MultiplexedFrameServer,
  type AgentFrame,
  type ClientFrame,
  type FramePeer,
} from "../src/transports/frames.js";

async function watchWithBackpressure(events: readonly unknown[]) {
  const frames: (ClientFrame | AgentFrame)[] = [];
  let receive!: Parameters<FramePeer["onFrame"]>[0];
  let drain!: () => void;
  new MultiplexedFrameServer({
    send(frame) {
      frames.push(frame);
      return false;
    },
    onFrame(listener) { receive = listener; },
    onDrain(listener) { drain = listener; },
    onClose() {},
    async close() {},
  }, {
    async *watchSession() { yield* events; },
  } as unknown as AapHandler);
  receive({ t: "sub", id: "watch", method: "sessions.watch", params: { session_id: "session" } });
  await setImmediate();
  return { frames, drain };
}

const snapshot = { type: "snapshot" };
const oldItem = { id: "item", value: "old" };
const newItem = { id: "item", value: "new" };
const itemUpsert = (item: typeof oldItem) => ({ type: "item_upsert", turn_id: "turn", item });
const turnUpsert = (item: typeof oldItem) => ({ type: "turn_upsert", turn: { id: "turn", items: [item] } });
const eventFrame = (data: unknown) => ({ t: "ev", id: "watch", data });
const endFrame = { t: "end", id: "watch" };

test("Backpressure coalesces turn and item updates in the order of their latest occurrence", async () => {
  const scenarios = [
    { events: [itemUpsert(oldItem), turnUpsert(oldItem), itemUpsert(newItem)], kept: [turnUpsert(oldItem), itemUpsert(newItem)] },
    { events: [turnUpsert(oldItem), itemUpsert(oldItem), turnUpsert(newItem)], kept: [itemUpsert(oldItem), turnUpsert(newItem)] },
  ];
  for (const { events, kept } of scenarios) {
    const { frames, drain } = await watchWithBackpressure([snapshot, ...events]);
    assert.deepEqual(frames, [eventFrame(snapshot)]);
    for (const _ of kept) drain();
    drain();
    assert.deepEqual(frames, [eventFrame(snapshot), ...kept.map(eventFrame), endFrame]);
  }
});

test("Snapshot and deletion events preserve the order of queued updates across their boundaries", async () => {
  const slot = { id: "slot" };
  const events = [
    snapshot,
    itemUpsert(oldItem),
    { type: "snapshot", epoch: "new" },
    itemUpsert(newItem),
    { type: "slot_summary_upsert", slot: { ...slot, status: "running" } },
    { type: "slot_deleted", slot_id: slot.id },
    { type: "slot_summary_upsert", slot: { ...slot, status: "completed" } },
  ];
  const { frames, drain } = await watchWithBackpressure(events);
  assert.deepEqual(frames, [eventFrame(snapshot)]);
  for (const _ of events) drain();
  assert.deepEqual(frames, [...events.map(eventFrame), endFrame]);
});

test("A completed subscription drains each queued event before sending end", async () => {
  const load = { type: "load_upsert", load: { state: "ready" } };
  const deleted = { type: "session_deleted", session_id: "session" };
  const { frames, drain } = await watchWithBackpressure([snapshot, load, deleted]);

  assert.deepEqual(frames, [eventFrame(snapshot)]);
  drain();
  assert.deepEqual(frames, [eventFrame(snapshot), eventFrame(load)]);
  drain();
  assert.deepEqual(frames, [eventFrame(snapshot), eventFrame(load), eventFrame(deleted)]);
  drain();
  drain();
  assert.deepEqual(frames, [eventFrame(snapshot), eventFrame(load), eventFrame(deleted), endFrame]);
});
