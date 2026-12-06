import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import * as path from "node:path";
import { afterEach, describe, it } from "node:test";

import type { CallOptions } from "@anywhere-labs/aap";

import { ClaudeAgentAdapter } from "../src/adapter.js";
import { partsToClaudeContent } from "../src/mapper.js";
import { FakeSdk } from "./fake-sdk.js";

const ctx: CallOptions = { signal: new AbortController().signal };
const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});

describe("ClaudeAgentAdapter — Batch 4 SSoT alignment", () => {
  it("applies permissions.defaultMode from settings.json to historical sessions discovered during refreshSessions", async () => {
    const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "claude-b4-hist-")));
    const cfgDir = realpathSync(mkdtempSync(path.join(os.tmpdir(), "claude-b4-cfg-")));
    cleanups.push(() => {
      rmSync(root, { recursive: true, force: true });
      rmSync(cfgDir, { recursive: true, force: true });
    });

    writeFileSync(
      path.join(cfgDir, "settings.json"),
      JSON.stringify({ permissions: { defaultMode: "acceptEdits" } }),
      "utf8",
    );
    const projClaudeDir = path.join(root, ".claude");
    mkdirSync(projClaudeDir, { recursive: true });
    writeFileSync(
      path.join(projClaudeDir, "settings.local.json"),
      JSON.stringify({ permissions: { defaultMode: "bypassPermissions" } }),
      "utf8",
    );

    const fake = new FakeSdk();
    fake.addSession({ id: "hist-1", cwd: root, title: "Old session", firstPrompt: "hi", messages: [] });
    const adapter = await ClaudeAgentAdapter.connect({
      defaultCwd: root,
      claudeConfigDir: cfgDir,
      sdk: fake.sdk,
    });
    cleanups.push(() => adapter.close());

    const { session } = await adapter.getSession({ session_id: "hist-1" }, ctx);
    assert.equal(session.selections.find((s) => s.id === "mode")?.value, "bypassPermissions");
  });

  it("strips duplicate leading slashes on slash commands in partsToClaudeContent", async () => {
    const blocks = await partsToClaudeContent([], { id: "review", name: "/review", args: "main" });
    assert.deepEqual(blocks, [{ type: "text", text: "/review main" }]);
  });
});
