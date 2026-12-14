import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";

import {
  appendPiRewindMarker,
  appendPiSessionName,
  createEmptyPiSessionFile,
  deletePiSessionFile,
  forkPiSessionFile,
  parsePiSessionFile,
} from "../src/store.js";

function writeJsonl(filePath: string, records: unknown[]): void {
  writeFileSync(filePath, `${records.map((r) => JSON.stringify(r)).join("\n")}\n`, "utf8");
}

describe("Pi JSONL store", () => {
  it("parses v3 tree sessions with compaction, diffs, bash executions, custom messages, and usage", () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), "pi-store-test-"));
    try {
      const agentDir = path.join(tmp, ".pi", "agent");
      const cwd = path.join(tmp, "proj");
      const created = createEmptyPiSessionFile({ cwd, agentDir, sessionId: "sess-1" });
      const patch = [
        "--- a/src/app.ts",
        "+++ b/src/app.ts",
        "@@ -1,2 +1,2 @@",
        "-const x = 1;",
        "+const x = 2;",
        " export { x };",
      ].join("\n");

      writeJsonl(created.filePath, [
        { type: "session", version: 3, id: "sess-1", timestamp: "2026-12-01T10:00:00.000Z", cwd },
        { type: "model_change", id: "e1", parentId: null, timestamp: "2026-12-01T10:00:00.100Z", provider: "anthropic", modelId: "claude-sonnet-4-5" },
        { type: "thinking_level_change", id: "e2", parentId: "e1", timestamp: "2026-12-01T10:00:00.200Z", thinkingLevel: "xhigh" },
        {
          type: "message",
          id: "e3",
          parentId: "e2",
          timestamp: "2026-12-01T10:00:01.000Z",
          message: { role: "user", content: "Update x to 2", timestamp: 1764583201000 },
        },
        {
          type: "message",
          id: "e4",
          parentId: "e3",
          timestamp: "2026-12-01T10:00:02.000Z",
          message: {
            role: "assistant",
            provider: "anthropic",
            model: "claude-sonnet-4-5",
            thinkingLevel: "xhigh",
            stopReason: "toolUse",
            usage: { input: 1000, output: 120, cacheRead: 200, cacheWrite: 0, totalTokens: 1320, cost: { total: 0.015 } },
            content: [
              { type: "thinking", thinking: "Need to edit src/app.ts" },
              { type: "text", text: "Editing now." },
              {
                type: "toolCall",
                id: "call_1",
                name: "edit",
                arguments: { path: "src/app.ts", edits: [{ oldText: "const x = 1;", newText: "const x = 2;" }] },
              },
            ],
          },
        },
        {
          type: "message",
          id: "e5",
          parentId: "e4",
          timestamp: "2026-12-01T10:00:03.000Z",
          message: {
            role: "toolResult",
            toolCallId: "call_1",
            toolName: "edit",
            isError: false,
            content: [{ type: "text", text: "Edited src/app.ts" }],
            details: { patch, firstChangedLine: 1 },
          },
        },
        {
          type: "compaction",
          id: "e6",
          parentId: "e5",
          timestamp: "2026-12-01T10:00:04.000Z",
          summary: "Updated x in src/app.ts",
          firstKeptEntryId: "e5",
          tokensBefore: 120000,
          estimatedTokensAfter: 18000,
          usage: { input: 500, output: 100, cost: { total: 0.005 } },
        },
        {
          type: "message",
          id: "e7",
          parentId: "e6",
          timestamp: "2026-12-01T10:00:05.000Z",
          message: { role: "bashExecution", command: "npm test", output: "ok", exitCode: 0 },
        },
        {
          type: "custom_message",
          id: "e8",
          parentId: "e7",
          timestamp: "2026-12-01T10:00:06.000Z",
          customType: "my-ext",
          content: "Extension note",
          display: true,
        },
        {
          type: "session_info",
          id: "e9",
          parentId: "e8",
          timestamp: "2026-12-01T10:00:07.000Z",
          name: "Refactor x",
        },
      ]);

      const parsed = parsePiSessionFile(created.filePath, {
        knownContextWindow: () => 200_000,
      });
      assert.ok(parsed);
      assert.equal(parsed.meta.title, "Refactor x");
      assert.equal(parsed.meta.hasExplicitName, true);
      assert.equal(parsed.meta.modelProvider, "anthropic");
      assert.equal(parsed.meta.modelId, "claude-sonnet-4-5");
      assert.equal(parsed.meta.thinkingLevel, "xhigh");
      assert.equal(parsed.turns.length, 1);

      const items = parsed.turns[0]!.items;
      assert.equal(items[0]?.type, "user");
      assert.equal(items[1]?.type, "thinking");
      assert.equal(items[2]?.type, "message");
      assert.equal(items[3]?.type, "tool");
      if (items[3]?.type === "tool") {
        assert.equal(items[3].kind, "edit");
        assert.equal(items[3].status, "completed");
        assert.equal(items[3].diffs?.length, 1);
        assert.equal(items[3].diffs?.[0]?.old_text, "const x = 1;\nexport { x };");
        assert.equal(items[3].diffs?.[0]?.new_text, "const x = 2;\nexport { x };");
        assert.equal(items[3].locations?.[0]?.start_line, 1);
      }
      assert.equal(items[4]?.type, "notice");
      if (items[4]?.type === "notice") {
        assert.equal(items[4].kind, "compaction");
        assert.equal(items[4].ext?.["aap/tokens_before"], 120000);
        assert.equal(items[4].ext?.["aap/tokens_after"], 18000);
        assert.equal(items[4].ext?.["aap/status"], "completed");
      }
      assert.equal(items[5]?.type, "tool");
      assert.equal(items[6]?.type, "custom:pi_extension");

      // Totals include both assistant and compaction usage
      assert.equal(parsed.usage?.input_tokens, 1700);
      assert.equal(parsed.usage?.output_tokens, 220);
      assert.equal(parsed.usage?.cost_usd, 0.02);
      assert.equal(parsed.usage?.context_limit_tokens, 200_000);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("supports native rename, inclusive turn fork (stripping dangling tool calls), and non-destructive tree rewind", () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), "pi-store-mut-"));
    try {
      const agentDir = path.join(tmp, ".pi", "agent");
      const cwd = path.join(tmp, "proj");
      const created = createEmptyPiSessionFile({ cwd, agentDir, sessionId: "sess-mut" });

      writeJsonl(created.filePath, [
        { type: "session", version: 3, id: "sess-mut", timestamp: "2026-12-01T10:00:00.000Z", cwd },
        { type: "message", id: "u1", parentId: null, timestamp: "2026-12-01T10:00:01.000Z", message: { role: "user", content: "Turn 1" } },
        {
          type: "message",
          id: "a1",
          parentId: "u1",
          timestamp: "2026-12-01T10:00:02.000Z",
          message: { role: "assistant", content: [{ type: "text", text: "Answer 1" }] },
        },
        { type: "message", id: "u2", parentId: "a1", timestamp: "2026-12-01T10:00:03.000Z", message: { role: "user", content: "Turn 2" } },
        {
          type: "message",
          id: "a2",
          parentId: "u2",
          timestamp: "2026-12-01T10:00:04.000Z",
          message: {
            role: "assistant",
            content: [
              { type: "text", text: "Running tool..." },
              { type: "toolCall", id: "call_dangling", name: "bash", arguments: { command: "ls" } },
            ],
          },
        },
        {
          type: "message",
          id: "t2",
          parentId: "a2",
          timestamp: "2026-12-01T10:00:05.000Z",
          message: { role: "toolResult", toolCallId: "call_dangling", toolName: "bash", content: [{ type: "text", text: "a.txt" }] },
        },
      ]);

      // 1. Native rename writes session_info entry
      appendPiSessionName(created.filePath, "Renamed Native");
      const afterRename = parsePiSessionFile(created.filePath)!;
      assert.equal(afterRename.meta.title, "Renamed Native");
      assert.equal(afterRename.turns.length, 2);

      // 2. Inclusive fork at a2 strips dangling toolCall whose result is excluded
      const forked = forkPiSessionFile({
        sourceFilePath: created.filePath,
        uptoEntryId: "a2",
        title: "Forked at a2",
        agentDir,
      });
      const parsedFork = parsePiSessionFile(forked.filePath)!;
      assert.equal(parsedFork.header.parentSession, created.filePath);
      assert.equal(parsedFork.meta.title, "Forked at a2");
      assert.equal(parsedFork.turns.length, 2);
      assert.equal(parsedFork.turns[1]!.items.some((i) => i.type === "tool"), false);

      // 3. Non-destructive tree rewind to after turn 1 (entry a1)
      const originalLineCount = readFileSync(created.filePath, "utf8").trim().split("\n").length;
      appendPiRewindMarker(created.filePath, "a1");
      const afterRewind = parsePiSessionFile(created.filePath)!;
      assert.equal(afterRewind.turns.length, 1);
      assert.equal(afterRewind.turns[0]!.items[0]?.type, "user");
      // File is append-only (abandoned branch preserved!)
      const newLineCount = readFileSync(created.filePath, "utf8").trim().split("\n").length;
      assert.equal(newLineCount, originalLineCount + 1);

      // 4. Rewind to root (null) empties active branch without deleting file
      appendPiRewindMarker(created.filePath, null);
      const afterRootRewind = parsePiSessionFile(created.filePath)!;
      assert.equal(afterRootRewind.turns.length, 0);

      // 5. Delete removes file cleanly
      deletePiSessionFile(forked.filePath);
      assert.equal(parsePiSessionFile(forked.filePath), null);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
