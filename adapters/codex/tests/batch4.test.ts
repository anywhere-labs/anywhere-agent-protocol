import assert from "node:assert/strict";
import { test } from "node:test";

import { CodexAdapter } from "../src/adapter.js";
import { FakeRpc } from "./fake-rpc.js";

test("Codex Batch 4: createSession honors initial_send, exposes /compact command, and toInput encodes images, files, snippets, and slash commands", async () => {
  const fake = new FakeRpc();
  fake.willRespond("initialize", {});
  fake.willRespond("model/list", { data: [{ id: "gpt-6.1-sol", displayName: "GPT-6.1" }] });
  fake.willRespond("permissionProfile/list", { data: [] });
  fake.willRespond("thread/start", { thread: { id: "t-b4" } });
  fake.willRespond("turn/start", { turn: { id: "turn-b4" } });

  const adapter = await CodexAdapter.connect({ rpc: fake, defaultCwd: "/tmp/codex-b4" });
  try {
    const ctx = { signal: new AbortController().signal };
    const created = await adapter.createSession(
      {
        cwd: "/tmp/codex-b4",
        initial_send: {
          client_msg_id: "init-1",
          command: { id: "plan", name: "/plan", args: "auth" },
          parts: [
            { type: "text", text: "Check this" },
            { type: "snippet", text: "const x = 1;", language: "ts", source_path: "/tmp/a.ts" },
            { type: "file_ref", path: "/tmp/b.ts", start_line: 10, end_line: 20 },
            { type: "attachment", path: "/tmp/screen.png", media_type: "image/png" },
            { type: "attachment", path: "/tmp/report.pdf", media_type: "application/pdf" },
          ],
        },
      },
      ctx,
    );

    assert.equal(created.session.capabilities.run_command.supported, true);
    assert.ok(created.session.commands.some((c) => c.name === "compact" && c.execution === "action"));
    assert.equal(created.send_result?.outcome, "started");

    const turnStart = fake.calls.find((c) => c.method === "turn/start");
    assert.ok(turnStart);
    const input = (turnStart.params as { input: unknown[] }).input;
    assert.deepEqual(input, [
      { type: "text", text: "/plan auth", text_elements: [] },
      { type: "text", text: "Check this", text_elements: [] },
      { type: "text", text: "/tmp/a.ts\n```ts\nconst x = 1;\n```", text_elements: [] },
      { type: "text", text: "@/tmp/b.ts#L10-20", text_elements: [] },
      { type: "localImage", path: "/tmp/screen.png" },
      { type: "text", text: "@/tmp/report.pdf", text_elements: [] },
    ]);
  } finally {
    await adapter.close();
  }
});
