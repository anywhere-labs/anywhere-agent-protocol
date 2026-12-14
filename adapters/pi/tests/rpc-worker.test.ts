import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";

import { PiRpcWorker } from "../src/rpc-worker.js";
import type { PiExtensionUiRequest, PiRpcEvent } from "../src/types.js";

describe("PiRpcWorker strict LF framing", () => {
  it("preserves U+2028 and U+2029 inside JSON strings and correlates commands, events, and extension UI responses", async () => {
    if (process.platform === "win32") return;
    const tmp = mkdtempSync(path.join(os.tmpdir(), "pi-rpc-worker-"));
    try {
      const execScript = path.join(tmp, "fake-pi-bin.mjs");
      writeFileSync(
        execScript,
        `#!${process.execPath}
let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buf += chunk;
  let idx;
  while ((idx = buf.indexOf("\\n")) !== -1) {
    const line = buf.slice(0, idx).replace(/\\r$/, "");
    buf = buf.slice(idx + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    if (msg.type === "get_state") {
      process.stdout.write(JSON.stringify({ type: "message_update", text: "a\\u2028b\\u2029c" }) + "\\r\\n");
      process.stdout.write(JSON.stringify({ id: msg.id, type: "response", command: "get_state", success: true, data: { sessionId: "s1", note: "x\\u2028y" } }) + "\\n");
    } else if (msg.type === "trigger_ui") {
      process.stdout.write(JSON.stringify({ type: "extension_ui_request", id: "ui-1", method: "confirm", title: "Proceed?" }) + "\\n");
      process.stdout.write(JSON.stringify({ id: msg.id, type: "response", command: "trigger_ui", success: true }) + "\\n");
    } else if (msg.type === "extension_ui_response" && msg.id === "ui-1") {
      process.stdout.write(JSON.stringify({ type: "ui_ack", confirmed: msg.confirmed }) + "\\n");
    }
  }
});
process.stdin.on("end", () => process.exit(0));
`,
        { encoding: "utf8", mode: 0o755 },
      );

      const realWorker = PiRpcWorker.spawn({
        command: execScript,
        args: [],
        cwd: tmp,
      });

      const events: PiRpcEvent[] = [];
      const uiReqs: PiExtensionUiRequest[] = [];
      realWorker.onEvent((ev) => events.push(ev));
      realWorker.onExtensionUiRequest((req) => {
        uiReqs.push(req);
        realWorker.sendExtensionUiResponse({ type: "extension_ui_response", id: req.id, confirmed: true });
      });

      const state = await realWorker.command<{ sessionId: string; note: string }>("get_state");
      assert.equal(state.sessionId, "s1");
      assert.equal(state.note, "x\u2028y");
      assert.equal(events[0]?.text, "a\u2028b\u2029c");

      await realWorker.command("trigger_ui");
      await new Promise((r) => setTimeout(r, 80));
      assert.equal(uiReqs.length, 1);
      assert.ok(events.some((e) => e.type === "ui_ack" && e.confirmed === true));

      await realWorker.close();
      assert.equal(realWorker.closed, true);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
