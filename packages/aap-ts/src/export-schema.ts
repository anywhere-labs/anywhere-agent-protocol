import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";

import {
  AgentDescriptorSchema,
  AgentsWatchEventSchema,
  AuthenticateResultSchema,
  CommandSchema,
  ContentPartSchema,
  CreateSessionRequestSchema,
  CreateSessionResponseSchema,
  InspectContextRequestSchema,
  InspectContextResponseSchema,
  InteractionSchema,
  RpcErrorSchema,
  SelectionSchema,
  SendResultSchema,
  SessionSchema,
  SessionsWatchEventSchema,
  SlotKindSchema,
  SlotSnapshotSchema,
  SlotSummarySchema,
  SlotsWatchEventSchema,
  SlotWatchEventSchema,
  SnapshotSchema,
  TimelineItemSchema,
  TimelineSliceSchema,
  TurnSchema,
  WatchEventSchema,
} from "./schema.js";

export function buildProtocolJsonSchema(): Record<string, unknown> {
  const definitions: Record<string, unknown> = {
    AgentDescriptor: z.toJSONSchema(AgentDescriptorSchema),
    AgentsWatchEvent: z.toJSONSchema(AgentsWatchEventSchema),
    AuthenticateResult: z.toJSONSchema(AuthenticateResultSchema),
    InspectContextRequest: z.toJSONSchema(InspectContextRequestSchema),
    InspectContextResponse: z.toJSONSchema(InspectContextResponseSchema),
    Session: z.toJSONSchema(SessionSchema),
    SessionsWatchEvent: z.toJSONSchema(SessionsWatchEventSchema),
    CreateSessionRequest: z.toJSONSchema(CreateSessionRequestSchema),
    CreateSessionResponse: z.toJSONSchema(CreateSessionResponseSchema),
    Snapshot: z.toJSONSchema(SnapshotSchema),
    TimelineSlice: z.toJSONSchema(TimelineSliceSchema),
    Turn: z.toJSONSchema(TurnSchema),
    TimelineItem: z.toJSONSchema(TimelineItemSchema),
    ContentPart: z.toJSONSchema(ContentPartSchema),
    Selection: z.toJSONSchema(SelectionSchema),
    Command: z.toJSONSchema(CommandSchema),
    Interaction: z.toJSONSchema(InteractionSchema),
    SlotKind: z.toJSONSchema(SlotKindSchema),
    SlotSummary: z.toJSONSchema(SlotSummarySchema),
    SlotSnapshot: z.toJSONSchema(SlotSnapshotSchema),
    SendResult: z.toJSONSchema(SendResultSchema),
    WatchEvent: z.toJSONSchema(WatchEventSchema),
    SlotsWatchEvent: z.toJSONSchema(SlotsWatchEventSchema),
    SlotWatchEvent: z.toJSONSchema(SlotWatchEventSchema),
    RpcError: z.toJSONSchema(RpcErrorSchema),
  };

  return {
    $schema: "https://json-schema.org/draft/2020-12/schema",
    title: "Anywhere Agent Protocol (AAP) v0.1",
    protocol_version: "0.1",
    $defs: definitions,
  };
}

const isMain =
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isMain) {
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");
  const targetPath = path.join(repoRoot, "spec/v0.1/schema.json");
  const serialized = `${JSON.stringify(buildProtocolJsonSchema(), null, 2)}\n`;

  if (process.argv.includes("--check")) {
    const existing = fs.existsSync(targetPath) ? fs.readFileSync(targetPath, "utf8") : "";
    if (existing !== serialized) {
      console.error(`Schema drift detected in ${targetPath}. Run 'yarn schema:export' to update.`);
      process.exit(1);
    }
  } else {
    fs.mkdirSync(path.dirname(targetPath), { recursive: true });
    fs.writeFileSync(targetPath, serialized, "utf8");
  }
}
