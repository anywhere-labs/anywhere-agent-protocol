import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";

import { AgyAgentAdapter } from "../src/adapter.js";
import type { Backend, Method, Payload } from "../src/native/connect.js";
import {
  allowedModes,
  changeMode,
  nativePreset,
  readConfigPermissionPreset,
  readGlobalMode,
  resetMode,
} from "../src/native/mode.js";

class ModeFakeBackend implements Backend {
  constructor(
    public kind: Backend["kind"] = "managed",
    public id = String(kind),
    public supportsPermissionSettings?: boolean,
  ) {}
  calls: Array<{ method: Method; body: Payload }> = [];
  globalPreset: string | undefined = "AGENT_PERMISSION_PRESET_TURBO";
  permissionSettingsError = false;
  annotations = new Map<string, Payload>();
  summaryStreamFrames: Payload[] = [];
  closed = false;
  get exited() { return this.closed; }
  async close() { this.closed = true; }
  async *stream(method: string, _body: Payload, signal: AbortSignal): AsyncIterable<Payload> {
    if (method === "JetboxSubscribeToSummaries") {
      for (const frame of this.summaryStreamFrames) {
        if (signal.aborted) return;
        yield frame;
      }
      if (!signal.aborted) {
        await new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }));
      }
      return;
    }
    yield {};
    throw new Error("no stream");
  }
  async call(method: Method, body: Payload = {}): Promise<Payload> {
    this.calls.push({ method, body });
    switch (method) {
      case "GetPermissionSettings":
        if (this.permissionSettingsError) throw new Error("HTTP 404");
        return this.globalPreset ? { globalPreset: this.globalPreset } : {};
      case "FetchAdminControls":
        return {};
      case "GetCascadeModelConfigData":
        return { clientModelConfigs: [{ modelOrAlias: { model: "MODEL_A" }, label: "Model A" }] };
      case "GetSlashCommands":
        return { commands: [] };
      case "ListProjects":
        return { projectIds: ["proj"] };
      case "ReadProjects":
        return {
          projects: [{ id: "proj", projectResources: { resources: [{ folderUri: pathToFileURL(process.cwd()).href }] } }],
        };
      case "StartCascade":
        return { cascadeId: "conv-new" };
      case "GetConversationMetadata":
        return { metadata: { projectId: "proj" }, trajectoryId: "track-1" };
      case "GetCascadeTrajectory":
        return { trajectory: { trajectoryId: "track-1", steps: [] }, status: "CASCADE_RUN_STATUS_IDLE" };
      case "UpdateConversationAnnotations": {
        const id = body.cascadeId as string;
        const preset = body.annotations?.permissionPreset;
        if (preset === "AGENT_PERMISSION_PRESET_UNSPECIFIED") {
          this.annotations.delete(id);
        } else {
          this.annotations.set(id, { ...(this.annotations.get(id) ?? {}), ...body.annotations });
        }
        return {};
      }
      case "GetAllCascadeTrajectories": {
        const summaries: Record<string, Payload> = {
          "conv-inherited": { summary: "Inherited", stepCount: 2 },
          "conv-new": { summary: "New", stepCount: 0 },
        };
        for (const [id, ann] of this.annotations) {
          summaries[id] = { ...(summaries[id] ?? { summary: id, stepCount: 2 }), annotations: ann };
        }
        return { trajectorySummaries: summaries };
      }
      default:
        return {};
    }
  }
}

test("nativePreset maps all four presets accurately, falls back on UNSPECIFIED/missing, and ignores unknown enums", () => {
  assert.equal(nativePreset("AGENT_PERMISSION_PRESET_REQUEST_REVIEW"), "request-review");
  assert.equal(nativePreset("AGENT_PERMISSION_PRESET_DEFAULT"), "default");
  assert.equal(nativePreset("AGENT_PERMISSION_PRESET_AUTO"), "auto");
  assert.equal(nativePreset("AGENT_PERMISSION_PRESET_TURBO"), "turbo");
  assert.equal(nativePreset("AGENT_PERMISSION_PRESET_UNSPECIFIED", "turbo"), "turbo");
  assert.equal(nativePreset(undefined, "auto"), "auto");
  assert.equal(nativePreset("", "request-review"), "request-review");
  assert.equal(nativePreset("AGENT_PERMISSION_PRESET_FUTURE", "turbo"), undefined);
});

test("allowedModes enforces strict ascending restrictiveness order", () => {
  assert.deepEqual(allowedModes({}), ["request-review", "default", "auto", "turbo"]);
  assert.deepEqual(
    allowedModes({ adminControlsApplicable: true, agentControls: { maxPermissionPreset: "AGENT_PERMISSION_PRESET_REQUEST_REVIEW" } }),
    ["request-review"],
  );
  assert.deepEqual(
    allowedModes({ adminControlsApplicable: true, agentControls: { maxPermissionPreset: "AGENT_PERMISSION_PRESET_DEFAULT" } }),
    ["request-review", "default"],
  );
  assert.deepEqual(
    allowedModes({ adminControlsApplicable: true, agentControls: { maxPermissionPreset: "AGENT_PERMISSION_PRESET_AUTO" } }),
    ["request-review", "default", "auto"],
  );
  assert.deepEqual(
    allowedModes({ adminControlsApplicable: true, agentControls: { maxPermissionPreset: "AGENT_PERMISSION_PRESET_TURBO" } }),
    ["request-review", "default", "auto", "turbo"],
  );
  assert.deepEqual(
    allowedModes({ adminControlsApplicable: true }),
    ["request-review", "default"],
  );
  assert.deepEqual(
    allowedModes({ adminControlsApplicable: true, agentControls: { permissionPresetLocked: true } }),
    [],
  );
});

test("readGlobalMode prefers GetPermissionSettings RPC and falls back to local config.json for legacy 0.1.7 Sidecars", async t => {
  const dir = await mkdtemp(join(tmpdir(), "aap-mode-cfg-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(join(dir, "config"), { recursive: true });
  await writeFile(
    join(dir, "config", "config.json"),
    JSON.stringify({ userSettings: { permissionPreset: "AGENT_PERMISSION_PRESET_TURBO" } }),
  );
  assert.equal(readConfigPermissionPreset(dir), "turbo");

  // 1. RPC wins when available and concrete.
  const modern = new ModeFakeBackend("desktop", "desktop-018", true);
  modern.globalPreset = "AGENT_PERMISSION_PRESET_AUTO";
  assert.equal(await readGlobalMode(modern, { geminiDir: dir }), "auto");
  assert.equal(modern.calls.filter(c => c.method === "GetPermissionSettings").length, 1);

  // 2. Legacy 0.1.7 Sidecar (supportsPermissionSettings === false) skips RPC and reads config.json.
  const legacy = new ModeFakeBackend("desktop", "desktop-017", false);
  assert.equal(await readGlobalMode(legacy, { geminiDir: dir }), "turbo");
  assert.equal(legacy.calls.filter(c => c.method === "GetPermissionSettings").length, 0);

  // 3. RPC error or UNSPECIFIED falls back to config.json.
  const failing = new ModeFakeBackend("managed", "managed-err");
  failing.permissionSettingsError = true;
  assert.equal(await readGlobalMode(failing, { geminiDir: dir }), "turbo");

  const unspec = new ModeFakeBackend("managed", "managed-unspec");
  unspec.globalPreset = "AGENT_PERMISSION_PRESET_UNSPECIFIED";
  assert.equal(await readGlobalMode(unspec, { geminiDir: dir }), "turbo");

  // 4. Without RPC or local config, defaults conservatively to "default".
  const emptyDir = await mkdtemp(join(tmpdir(), "aap-mode-empty-"));
  t.after(() => rm(emptyDir, { recursive: true, force: true }));
  assert.equal(await readGlobalMode(legacy, { geminiDir: emptyDir }), "default");
});

test("changeMode writes explicit AGENT_PERMISSION_PRESET_DEFAULT and resetMode clears override with UNSPECIFIED", async () => {
  const server = new ModeFakeBackend("managed");
  server.globalPreset = "AGENT_PERMISSION_PRESET_TURBO";
  await changeMode(server, "conv-inherited", "default", undefined, "turbo");
  assert.equal(server.annotations.get("conv-inherited")?.permissionPreset, "AGENT_PERMISSION_PRESET_DEFAULT");

  const effective = await resetMode(server, "conv-inherited", undefined, "turbo");
  assert.equal(effective, "turbo");
  assert.equal(server.annotations.has("conv-inherited"), false);
});

test("native adapter inherits global Turbo preset, honors explicit Default override on createSession, and restores global mode on summary reset", async t => {
  const dir = await mkdtemp(join(tmpdir(), "aap-mode-e2e-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  // Write a conflicting CLI settings.json to verify native inspectContext ignores it in favor of host globalPreset.
  await mkdir(join(dir, "antigravity"), { recursive: true });
  await writeFile(join(dir, "antigravity", "settings.json"), JSON.stringify({ security: { permissionPreset: "request-review" } }));

  const server = new ModeFakeBackend("desktop", "desktop-live", true);
  server.globalPreset = "AGENT_PERMISSION_PRESET_TURBO";
  server.annotations.set("conv-inherited", { permissionPreset: "AGENT_PERMISSION_PRESET_REQUEST_REVIEW" });

  const adapter = await AgyAgentAdapter.connect({
    geminiDir: dir,
    primaryAppDataDir: "antigravity",
    native: {
      desktop: async () => server,
      desktopRunning: async () => true,
      managed: async () => server,
      idleMs: 0,
    },
  });
  t.after(() => adapter.close());

  // inspectContext uses globalPreset ("turbo"), not CLI settings.json ("request-review").
  const ctx = await adapter.inspectContext({}, {});
  assert.equal(ctx.selections.find(s => s.id === "mode")?.value, "turbo");

  // createSession with mode: "default" when global is "turbo" must explicitly write AGENT_PERMISSION_PRESET_DEFAULT.
  const createdDefault = await adapter.createSession({ cwd: process.cwd(), selections: { mode: "default" } }, {});
  assert.equal(createdDefault.session.selections.find(s => s.id === "mode")?.value, "default");
  assert.equal(server.annotations.get("conv-new")?.permissionPreset, "AGENT_PERMISSION_PRESET_DEFAULT");

  // createSession matching host global ("turbo") skips redundant annotation override.
  server.annotations.delete("conv-new");
  const updateCallsBefore = server.calls.filter(c => c.method === "UpdateConversationAnnotations").length;
  const createdTurbo = await adapter.createSession({ cwd: process.cwd(), selections: { mode: "turbo" } }, {});
  assert.equal(createdTurbo.session.selections.find(s => s.id === "mode")?.value, "turbo");
  assert.equal(server.calls.filter(c => c.method === "UpdateConversationAnnotations").length, updateCallsBefore);

  // getSessions discovers conv-inherited (with explicit override) and respects globalPreset for unannotated sessions.
  const listed = await adapter.getSessions({}, {});
  assert.ok(listed.sessions.some(s => s.id === "conv-inherited"));

  // Summary stream clearing annotations ({}) restores global "turbo" rather than hardcoding "default".
  const snapBefore = await adapter.getSnapshot({ session_id: "conv-inherited" }, {});
  assert.equal(snapBefore.session.selections.find(s => s.id === "mode")?.value, "request-review");

  server.summaryStreamFrames = [
    { updates: { "conv-inherited": { summary: "Inherited", stepCount: 2, annotations: {} } } },
  ];
  const watchCtrl = new AbortController();
  const it = adapter.watchSessions({}, { signal: watchCtrl.signal })[Symbol.asyncIterator]();
  try {
    await it.next(); // initial sessions_snapshot
    for (let i = 0; i < 40; i++) {
      const modeVal = (await adapter.getSnapshot({ session_id: "conv-inherited" }, {})).session.selections.find(s => s.id === "mode")?.value;
      if (modeVal === "turbo") break;
      await new Promise(r => setTimeout(r, 25));
    }
    const snapAfter = await adapter.getSnapshot({ session_id: "conv-inherited" }, {});
    assert.equal(snapAfter.session.selections.find(s => s.id === "mode")?.value, "turbo");
  } finally {
    watchCtrl.abort();
    await it.return?.().catch(() => undefined);
  }
});
