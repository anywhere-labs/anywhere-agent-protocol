import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import * as path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, it } from "node:test";

import { AapError, type CallOptions } from "@anywhere-labs/aap";

import { AgyAgentAdapter } from "../src/adapter.js";
import { AgyJsonRpcConnection } from "../src/jsonrpc.js";
import { buildFallbackConfigOptions, parseAgyModelSlugForConfig } from "../src/mapper.js";
import { readTranscriptLastModel } from "../src/store.js";
import type { AgySessionConfigOption } from "../src/types.js";
import { FakeAgyPeer, FakeRpcError } from "./fake-agy.js";

const ctx: CallOptions = { signal: new AbortController().signal };
const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});

const SAMPLE_CONFIG_OPTIONS: AgySessionConfigOption[] = [
  {
    id: "model",
    name: "Model",
    category: "model",
    type: "select",
    currentValue: "gemini-4-neon",
    options: [
      { value: "gemini-4-neon", name: "Gemini 4 Neon" },
      { value: "gemini-4-carbon", name: "Gemini 4 Carbon" },
      { value: "gemini-4-hydrogen", name: "Gemini 4 Hydrogen" },
      { value: "gemini-pro-orchestrator-neon", name: "Orchestrator Neon" },
      { value: "claude-sonnet-5-5", name: "Claude Sonnet 5.5" },
    ],
  },
  {
    id: "thought_level",
    name: "Thinking Level",
    category: "thought_level",
    type: "select",
    currentValue: "high",
    options: [
      { value: "low", name: "Low" },
      { value: "medium", name: "Medium" },
      { value: "high", name: "High" },
      { value: "xhigh", name: "Extra" },
    ],
  },
];

describe("AGY per-session model restoration and Batch 4 behavior", () => {
  it("parseAgyModelSlugForConfig handles standard, tiered, orchestrator, and retired slugs", () => {
    assert.deepEqual(parseAgyModelSlugForConfig("gemini-4-hydrogen-medium", SAMPLE_CONFIG_OPTIONS), {
      model: "gemini-4-hydrogen",
      thought_level: "medium",
    });
    assert.deepEqual(parseAgyModelSlugForConfig("gemini-4-hydrogen-tiered-high", SAMPLE_CONFIG_OPTIONS), {
      model: "gemini-4-hydrogen",
      thought_level: "high",
    });
    assert.deepEqual(parseAgyModelSlugForConfig("gemini-4-neon-xhigh", SAMPLE_CONFIG_OPTIONS), {
      model: "gemini-4-neon",
      thought_level: "xhigh",
    });
    assert.deepEqual(parseAgyModelSlugForConfig("claude-sonnet-5-5-high", SAMPLE_CONFIG_OPTIONS), {
      model: "claude-sonnet-5-5",
      thought_level: "high",
    });
    assert.deepEqual(parseAgyModelSlugForConfig("gemini-pro-orchestrator-neon", SAMPLE_CONFIG_OPTIONS), {
      model: "gemini-pro-orchestrator-neon",
    });
    assert.deepEqual(parseAgyModelSlugForConfig("gemini-4-argon-medium", SAMPLE_CONFIG_OPTIONS), {});
  });

  it("readTranscriptLastModel recovers the latest model slug from transcript.jsonl", async () => {
    const geminiDir = realpathSync(mkdtempSync(path.join(os.tmpdir(), "agy-model-store-")));
    cleanups.push(() => rmSync(geminiDir, { recursive: true, force: true }));
    const logDir = path.join(geminiDir, "antigravity", "brain", "sess-1", ".system_generated", "logs");
    mkdirSync(logDir, { recursive: true });
    writeFileSync(
      path.join(logDir, "transcript.jsonl"),
      [
        JSON.stringify({ step_index: 0, type: "USER_INPUT", content: "hello" }),
        JSON.stringify({ step_index: 1, type: "PLANNER_RESPONSE", model: "gemini-4-neon-high", response: "hi" }),
        JSON.stringify({ step_index: 2, type: "PLANNER_RESPONSE", model: "gemini-4-hydrogen-medium", response: "done" }),
      ].join("\n"),
      "utf8",
    );
    const model = await readTranscriptLastModel(geminiDir, "antigravity-cli", "sess-1", ["antigravity"]);
    assert.equal(model, "gemini-4-hydrogen-medium");
  });

  it("buildFallbackConfigOptions populates real model & thought_level for locked transcript fallback sessions", () => {
    const opts = buildFallbackConfigOptions(
      [
        { id: "gemini-4-neon", name: "Gemini 4 Neon", thoughtLevels: ["low", "medium", "high", "xhigh"], defaultThoughtLevel: "high" },
        { id: "claude-sonnet-5-5", name: "Claude Sonnet 5.5", thoughtLevels: ["low", "medium", "high"], defaultThoughtLevel: "medium" },
      ],
      "claude-sonnet-5-5-low",
    );
    assert.equal(opts.find((o) => o.id === "model")?.currentValue, "claude-sonnet-5-5");
    assert.equal(opts.find((o) => o.id === "thought_level")?.currentValue, "low");
  });

  it("restores true per-session model on session/load, supports multi-selection model+thought_level updates, drains idle queue, and throws interaction_closed", async () => {
    const geminiDir = realpathSync(mkdtempSync(path.join(os.tmpdir(), "agy-model-live-")));
    const cwd = realpathSync(mkdtempSync(path.join(os.tmpdir(), "agy-model-cwd-")));
    cleanups.push(() => {
      rmSync(geminiDir, { recursive: true, force: true });
      rmSync(cwd, { recursive: true, force: true });
    });

    const sessId = "conv-hydrogen-med";
    const logDir = path.join(geminiDir, "antigravity-cli", "brain", sessId, ".system_generated", "logs");
    mkdirSync(logDir, { recursive: true });
    writeFileSync(
      path.join(logDir, "transcript.jsonl"),
      [
        JSON.stringify({ step_index: 0, type: "USER_INPUT", content: "hi" }),
        JSON.stringify({ step_index: 1, type: "PLANNER_RESPONSE", model: "gemini-4-hydrogen-medium", response: "hello" }),
      ].join("\n"),
      "utf8",
    );

    let currentModel = "gemini-4-neon";
    let currentThought = "high";
    const buildDynamicOptions = (): AgySessionConfigOption[] => {
      const levels =
        currentModel === "claude-sonnet-5-5"
          ? ["low", "medium", "high"]
          : ["low", "medium", "high", "xhigh"];
      return [
        { ...SAMPLE_CONFIG_OPTIONS[0]!, currentValue: currentModel },
        {
          ...SAMPLE_CONFIG_OPTIONS[1]!,
          currentValue: levels.includes(currentThought) ? currentThought : "high",
          options: levels.map((v) => ({ value: v, name: v })),
        },
      ];
    };

    const peers = new Map<string, FakeAgyPeer>();
    const spawner = ({ appDataDir }: { appDataDir: string }) => {
      const toAdapter = new PassThrough();
      const fromAdapter = new PassThrough();
      const peer = new FakeAgyPeer(appDataDir, toAdapter, fromAdapter);
      peer.sessionListEntries = [{ sessionId: sessId, cwd, title: "Hydrogen Chat" }];
      peer.on("session/load", () => {
        // Real agy acp bug: always returns default neon high!
        currentModel = "gemini-4-neon";
        currentThought = "high";
        return { cwd, title: "Hydrogen Chat", configOptions: buildDynamicOptions() };
      });
      peer.on("session/set_config_option", (params) => {
        if (params.configId === "model") currentModel = String(params.value);
        if (params.configId === "thought_level") currentThought = String(params.value);
        return { configOptions: buildDynamicOptions() };
      });
      peer.promptHandler = async () => ({ stopReason: "end_turn" });
      peers.set(appDataDir, peer);
      return new AgyJsonRpcConnection(toAdapter, fromAdapter);
    };

    const adapter = await AgyAgentAdapter.connect({
      geminiDir,
      primaryAppDataDir: "antigravity-cli",
      secondaryAppDataDirs: [],
      defaultCwd: cwd,
      spawner,
      cliRunner: {
        listModels: async () => [],
        listAgents: async () => [],
        cleanConversation: async () => ({ notice: "ok" }),
        compactConversationDb: async () => ({ notice: "ok" }),
        readUsage: async () => ({ status: "ok" as const }),
      },
    });
    cleanups.push(() => adapter.close());

    await adapter.getSessions({}, ctx);
    const { session } = await adapter.getSession({ session_id: sessId }, ctx);
    assert.equal(session.selections.find((s) => s.id === "model")?.value, "gemini-4-hydrogen");
    assert.equal(session.selections.find((s) => s.id === "thought_level")?.value, "medium");

    // Switching from claude-sonnet-5-5 (no xhigh) to gemini-4-neon + xhigh in a single call works
    await adapter.setSelections({ session_id: sessId, values: { model: "claude-sonnet-5-5" } }, ctx);
    const updated = await adapter.setSelections(
      { session_id: sessId, values: { model: "gemini-4-neon", thought_level: "xhigh" } },
      ctx,
    );
    assert.equal(updated.selections.find((s) => s.id === "model")?.value, "gemini-4-neon");
    assert.equal(updated.selections.find((s) => s.id === "thought_level")?.value, "xhigh");

    // delivery: "queue" on idle session drains immediately instead of hanging forever
    const peer = peers.get("antigravity-cli")!;
    const beforePrompts = peer.requestsOf("session/prompt").length;
    const queuedRes = await adapter.send(
      { session_id: sessId, client_msg_id: "q-idle-1", parts: [{ type: "text", text: "wake up" }], delivery: "queue" },
      ctx,
    );
    assert.equal(queuedRes.outcome, "queued");
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(peer.requestsOf("session/prompt").length, beforePrompts + 1);
    assert.equal(adapter.engine.getQueued(sessId).length, 0);

    // interact() on an already-answered interaction throws `interaction_closed`
    const permPromise = peer.requestFromAgent("session/request_permission", {
      sessionId: sessId,
      title: "Run cmd",
      options: [{ optionId: "allow_once", name: "Allow", kind: "allow_once" }],
    });
    await new Promise((r) => setTimeout(r, 20));
    const snap = await adapter.getSnapshot({ session_id: sessId }, ctx);
    const interactionId = snap.interactions[0]!.id;
    await adapter.interact({ session_id: sessId, interaction_id: interactionId, action_id: "allow_once" }, ctx);
    await permPromise;
    await assert.rejects(
      () => adapter.interact({ session_id: sessId, interaction_id: interactionId, action_id: "allow_once" }, ctx),
      (err: unknown) => err instanceof AapError && err.code === "interaction_closed",
    );

    // Locked session transcript fallback preserves real model from transcript.jsonl
    const lockedId = "conv-locked-claude";
    const lockedLogDir = path.join(geminiDir, "antigravity-cli", "brain", lockedId, ".system_generated", "logs");
    mkdirSync(lockedLogDir, { recursive: true });
    writeFileSync(
      path.join(lockedLogDir, "transcript.jsonl"),
      JSON.stringify({ step_index: 1, type: "PLANNER_RESPONSE", model: "claude-sonnet-5-5-low", response: "hi" }) + "\n",
      "utf8",
    );
    peer.sessionListEntries.push({ sessionId: lockedId, cwd, title: "Locked IDE Chat" });
    peer.on("session/load", (p) => {
      if (p.sessionId === lockedId) throw new FakeRpcError(-32001, "Locked by Antigravity IDE");
      return { cwd, configOptions: buildDynamicOptions() };
    });
    (adapter as unknown as { catalogModels: unknown }).catalogModels = {
      at: Date.now(),
      families: [
        { id: "gemini-4-neon", name: "Gemini 4 Neon", thoughtLevels: ["low", "medium", "high", "xhigh"], defaultThoughtLevel: "high" },
        { id: "claude-sonnet-5-5", name: "Claude Sonnet 5.5", thoughtLevels: ["low", "medium", "high"], defaultThoughtLevel: "high" },
      ],
    };
    await adapter.getSessions({}, ctx);
    const lockedSnap = await adapter.getSnapshot({ session_id: lockedId }, ctx);
    assert.equal(lockedSnap.session.selections.find((s) => s.id === "model")?.value, "claude-sonnet-5-5");
    assert.equal(lockedSnap.session.selections.find((s) => s.id === "thought_level")?.value, "low");
  });
});
