import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { describe, it } from "node:test";

import {
  JsonRpcRemoteError,
  StdioJsonRpcConnection,
  classifyAcpLikeDomainError,
  formatSlashCommandLine,
  isWindowsPosixShim,
  killChildProcessTree,
  mapAcpLikeErrorToAapError,
  mapElicitationFields,
  mapElicitationInputToContent,
  normalizeCommandName,
  resolveWindowsCmdShimToJs,
  resolveWindowsSpawnCommand,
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

  it("mapElicitationFields & mapElicitationInputToContent support titled oneOf/anyOf enums and paired _other fields", () => {
    const schema = {
      type: "object",
      properties: {
        q1: {
          type: "string",
          title: "Q1: Choose one option",
          oneOf: [
            { const: "1", title: "Alpha" },
            { const: "2", title: "Beta" },
          ],
        },
        q1_other: {
          type: "string",
          title: "Other",
          description: "Optional free-form answer to: Q1: Choose one option",
        },
        q2: {
          type: "array",
          title: "Q2: Choose options",
          items: {
            anyOf: [
              { const: "1", title: "Red" },
              { const: "2", title: "Blue" },
            ],
          },
        },
        q2_other: {
          type: "string",
          title: "Other",
          description: "Optional free-form answer to: Q2: Choose options",
        },
        ok: { type: "boolean", title: "Confirm?" },
      },
    };

    const fields = mapElicitationFields(schema);
    // Paired *_other properties fold into allow_custom on q1 & q2 instead of extra wizard steps.
    assert.deepEqual(fields.map((f) => f.id), ["q1", "q2", "ok"]);
    assert.deepEqual(fields[0]?.input, {
      type: "single_select",
      options: [
        { value: "1", label: "Alpha" },
        { value: "2", label: "Beta" },
      ],
      allow_custom: true,
    });
    assert.deepEqual(fields[1]?.input, {
      type: "multi_select",
      options: [
        { value: "1", label: "Red" },
        { value: "2", label: "Blue" },
      ],
      allow_custom: true,
    });

    // Standard enum selection + mixed multi-select with custom "Other" text + boolean coercion.
    assert.deepEqual(
      mapElicitationInputToContent(schema, {
        q1: "2",
        q2: ["1", "Purple"],
        ok: "true",
      }),
      {
        q1: "2",
        q2: ["1"],
        q2_other: "Purple",
        ok: true,
      },
    );

    // Custom single-select text routes strictly to q1_other (without invalid enum q1).
    assert.deepEqual(
      mapElicitationInputToContent(schema, {
        q1: "Something custom",
        q2: ["Only custom"],
        ok: "false",
      }),
      {
        q1_other: "Something custom",
        q2_other: "Only custom",
        ok: false,
      },
    );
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

  it("resolves Windows npm .cmd shims to node + cli.js and skips extensionless POSIX #! shims", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "aap-win-shim-"));
    try {
      const cliJs = path.join(dir, "node_modules", "@openai", "codex", "bin", "codex.js");
      mkdirSync(path.dirname(cliJs), { recursive: true });
      writeFileSync(cliJs, "// codex entrypoint\n");
      const posixShim = path.join(dir, "codex");
      writeFileSync(posixShim, "#!/bin/sh\nexec node cli.js \"$@\"\n");
      const cmdShim = path.join(dir, "codex.cmd");
      writeFileSync(
        cmdShim,
        '@ECHO off\r\n"%_prog%"  "%dp0%\\node_modules\\@openai\\codex\\bin\\codex.js" %*\r\n',
      );
      const plainBat = path.join(dir, "custom.cmd");
      writeFileSync(plainBat, "@echo off\r\necho hello\r\n");

      assert.equal(isWindowsPosixShim(posixShim), true);
      assert.equal(isWindowsPosixShim(cmdShim), false);
      assert.equal(resolveWindowsCmdShimToJs(cmdShim), cliJs);
      assert.equal(resolveWindowsCmdShimToJs(plainBat), undefined);

      // Direct .cmd shim resolves to node + cli.js with zero cmd.exe involvement.
      const fromCmd = resolveWindowsSpawnCommand(cmdShim, ["app-server"], {
        platform: "win32",
        nodeExecPath: "C:\\nvm4w\\nodejs\\node.exe",
      });
      assert.deepEqual(fromCmd, {
        command: "C:\\nvm4w\\nodejs\\node.exe",
        args: [cliJs, "app-server"],
      });

      // Extensionless POSIX shim on Windows resolves sibling .cmd -> cli.js instead of spawning #!/bin/sh.
      const fromPosix = resolveWindowsSpawnCommand(posixShim, ["app-server"], {
        platform: "win32",
        env: { PATHEXT: ".COM;.EXE;.BAT;.CMD" },
        nodeExecPath: "C:\\nvm4w\\nodejs\\node.exe",
      });
      assert.deepEqual(fromPosix, {
        command: "C:\\nvm4w\\nodejs\\node.exe",
        args: [cliJs, "app-server"],
      });

      // Bare command on PATH picks .cmd (skipping extensionless POSIX shim) and resolves to node + cli.js.
      const fromBare = resolveWindowsSpawnCommand("codex", ["app-server"], {
        platform: "win32",
        env: { PATH: dir, PATHEXT: ".COM;.EXE;.BAT;.CMD" },
        nodeExecPath: "C:\\nvm4w\\nodejs\\node.exe",
      });
      assert.deepEqual(fromBare, {
        command: "C:\\nvm4w\\nodejs\\node.exe",
        args: [cliJs, "app-server"],
      });

      // Non-JS .cmd falls back to cmd.exe /d /s /c with windowsVerbatimArguments.
      const fromPlain = resolveWindowsSpawnCommand(plainBat, ["--flag", "a b"], {
        platform: "win32",
        env: { COMSPEC: "C:\\Windows\\System32\\cmd.exe" },
      });
      assert.equal(fromPlain.command, "C:\\Windows\\System32\\cmd.exe");
      assert.equal(fromPlain.windowsVerbatimArguments, true);
      assert.equal(fromPlain.args[0], "/d");
      assert.equal(fromPlain.args[1], "/s");
      assert.equal(fromPlain.args[2], "/c");

      // Node.js built-in `npx.cmd` uses `%~dp0` (with NO trailing `%`) -> resolves to node + npx-cli.js!
      const npxCliJs = path.join(dir, "node_modules", "npm", "bin", "npx-cli.js");
      mkdirSync(path.dirname(npxCliJs), { recursive: true });
      writeFileSync(npxCliJs, "// npx cli\n");
      writeFileSync(
        path.join(dir, "npx.cmd"),
        '@ECHO OFF\r\nSET "NPM_PREFIX_NPX_CLI_JS=%~dp0\\node_modules\\npm\\bin\\npx-cli.js"\r\n"%NODE_EXE%" "%NPM_PREFIX_NPX_CLI_JS%" %*\r\n',
      );
      const fromNpx = resolveWindowsSpawnCommand("npx", ["-y", "@openma/pi-acp"], {
        platform: "win32",
        env: { PATH: dir, PATHEXT: ".COM;.EXE;.BAT;.CMD" },
        nodeExecPath: "C:\\nvm4w\\nodejs\\node.exe",
      });
      assert.deepEqual(fromNpx, {
        command: "C:\\nvm4w\\nodejs\\node.exe",
        args: [npxCliJs, "-y", "@openma/pi-acp"],
      });

      // Stopping a Windows cmd.exe-wrapped agent terminates the full process tree via taskkill /T /F.
      const calls: Array<{ command: string; args: readonly string[] }> = [];
      let directKills = 0;
      killChildProcessTree(
        { pid: 4242, killed: false, exitCode: null, kill: () => { directKills += 1; return true; } },
        {
          platform: "win32",
          spawnFn: (command, args) => {
            calls.push({ command, args });
            return { on: () => undefined };
          },
        },
      );
      assert.deepEqual(calls, [{ command: "taskkill", args: ["/PID", "4242", "/T", "/F"] }]);
      assert.equal(directKills, 0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
