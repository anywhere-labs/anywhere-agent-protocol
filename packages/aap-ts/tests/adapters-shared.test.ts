import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { describe, it } from "node:test";

import {
  JsonRpcRemoteError,
  StdioJsonRpcConnection,
  classifyAcpLikeDomainError,
  formatSlashCommandLine,
  mapAcpLikeErrorToAapError,
  mapElicitationFields,
  normalizeCommandName,
  sanitizeChildEnv,
} from "../src/adapters.js";

describe("@anywhere-labs/aap/adapters shared primitives", () => {
  it("sanitizeChildEnv strips ELECTRON_RUN_AS_NODE from base and overlay", () => {
    const clean = sanitizeChildEnv(
      { PATH: "/usr/bin", ELECTRON_RUN_AS_NODE: "1" },
      { EXTRA: "ok", ELECTRON_RUN_AS_NODE: "1" },
    );
    assert.equal(clean.ELECTRON_RUN_AS_NODE, undefined);
    assert.equal(clean.PATH, "/usr/bin");
    assert.equal(clean.EXTRA, "ok");
  });

  it("normalizeCommandName and formatSlashCommandLine strip duplicate leading slashes", () => {
    assert.equal(normalizeCommandName("///review "), "review");
    assert.equal(formatSlashCommandLine({ id: "review", name: "/review", args: "  HEAD~1  " }), "/review HEAD~1");
    assert.equal(formatSlashCommandLine({ id: "compact", name: "compact" }), "/compact");
  });

  it("StdioJsonRpcConnection handles spawn ENOENT without uncaught error and isolates async notification rejections", async () => {
    const missing = StdioJsonRpcConnection.spawn("definitely-missing-aap-binary-xyz-999", [], {
      label: "TestACP",
    });
    const closedReason = await new Promise<string | undefined>((resolve) => {
      missing.onClose((reason) => resolve(reason));
    });
    assert.ok(missing.isClosed);
    assert.match(closedReason ?? "", /Failed to spawn TestACP|ENOENT/i);
    await assert.rejects(() => missing.request("initialize", {}));

    const input = new PassThrough();
    const output = new PassThrough();
    const conn = new StdioJsonRpcConnection(input, output, undefined, { label: "TestACP" });
    let seen = false;
    conn.onNotification(async () => {
      seen = true;
      throw new Error("boom inside async notification");
    });
    input.write(`${JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: {} })}\n`);
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(seen, true);
    assert.equal(conn.isClosed, false);
    await conn.close();
  });

  it("mapElicitationFields maps multi_select, single_select, boolean, and text defaults", () => {
    const fields = mapElicitationFields({
      properties: {
        tags: { type: "array", title: "Tags", items: { type: "string", enum: ["a", "b"], enumNames: ["Alpha", "Beta"] } },
        env: { type: "string", enum: ["dev", "prod"] },
        confirm: { type: "boolean", title: "Proceed?" },
        note: { type: "string", default: "hello" },
      },
      required: ["tags", "confirm"],
    });
    assert.equal(fields.find((f) => f.id === "tags")?.input.type, "multi_select");
    assert.equal(fields.find((f) => f.id === "env")?.input.type, "single_select");
    assert.equal(fields.find((f) => f.id === "confirm")?.input.type, "single_select");
    assert.equal(fields.find((f) => f.id === "note")?.input.type, "text");
    assert.equal((fields.find((f) => f.id === "note")?.input as { default_value?: string }).default_value, "hello");
  });

  it("mapAcpLikeErrorToAapError and classifyAcpLikeDomainError cover -32601, thread_active_writer, and quota", () => {
    const unsup = mapAcpLikeErrorToAapError(new JsonRpcRemoteError({ code: -32601, message: "Method not found" }));
    assert.equal(unsup.code, "unsupported_capability");

    const busy = mapAcpLikeErrorToAapError(
      new JsonRpcRemoteError({ code: -32001, message: "Locked", data: { reason: "thread_active_writer" } }),
    );
    assert.equal(busy.code, "busy");

    const quota = classifyAcpLikeDomainError(new JsonRpcRemoteError({ code: -32000 + 1, message: "Quota exceeded" }));
    assert.equal(quota.code, "rate_limited");
  });
});
