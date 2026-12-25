import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import WebSocket from "ws";

import { CodexAdapter } from "../src/adapter.js";
import { DesktopRouter, connectBridge, type CodexBridgeEndpoint } from "../src/desktop.js";
import { FakeRpc } from "./fake-rpc.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BRIDGE_SRC_DIR = path.resolve(__dirname, "..", "..", "bridge");

interface ServiceDesc {
  port: number;
  key: string;
  chatgptBaseUrl: string;
  pid: number;
}

interface RcEnvelope {
  type: string;
  client_id: string;
  stream_id: string;
  seq_id?: number;
  message?: any;
}

class MockCodexDesktopHost {
  ws!: WebSocket;
  serverId = "";
  private seq = 0;
  readonly clientStreams = new Set<string>();
  readonly received: Array<{ clientId: string; msg: any }> = [];
  private onRpc: (msg: any, clientId: string) => any | typeof DROP_RESPONSE;

  constructor(
    private readonly baseUrl: string,
    private readonly installationId: string,
    onRpc: (msg: any, clientId: string) => any | typeof DROP_RESPONSE,
  ) {
    this.onRpc = onRpc;
  }

  setHandler(fn: (msg: any, clientId: string) => any | typeof DROP_RESPONSE): void {
    this.onRpc = fn;
  }

  async connect(mode: "enroll" | "refresh", existingServerId = ""): Promise<void> {
    const cleanBase = this.baseUrl.replace(/\/$/, "");
    const res = await fetch(`${cleanBase}/wham/remote/control/server/${mode}`, {
      method: "POST",
      headers: {
        Authorization: "Bearer test-account-token",
        "x-codex-installation-id": this.installationId,
        "chatgpt-account-id": "test-account",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ installation_id: this.installationId, server_id: existingServerId }),
    });
    assert.equal(res.status, 200, `${mode} expected 200, got ${res.status}`);
    const body = (await res.json()) as { server_id: string; remote_control_token: string };
    this.serverId = body.server_id;
    const wsUrl = cleanBase.replace(/^http:/, "ws:") + "/wham/remote/control/server";
    await new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(wsUrl, {
        headers: { Authorization: `Bearer ${body.remote_control_token}` },
      });
      this.ws = ws;
      ws.once("open", () => resolve());
      ws.once("error", reject);
      ws.on("message", (raw) => {
        const env = JSON.parse(raw.toString()) as RcEnvelope;
        if (env.type === "client_closed") {
          this.clientStreams.delete(env.client_id);
          return;
        }
        if (env.type !== "client_message" || !env.message) return;
        this.clientStreams.add(env.client_id);
        this.received.push({ clientId: env.client_id, msg: env.message });
        if (env.message.id === undefined) return;
        const reply = this.onRpc(env.message, env.client_id);
        if (reply === DROP_RESPONSE) return;
        this.sendToClient(env.client_id, { id: env.message.id, result: reply });
      });
    });
  }

  sendToClient(clientId: string, message: unknown): void {
    this.seq += 1;
    this.ws.send(
      JSON.stringify({
        type: "server_message",
        client_id: clientId,
        stream_id: clientId,
        seq_id: this.seq,
        message,
      }),
    );
  }

  broadcastNotification(method: string, params: unknown): void {
    for (const clientId of this.clientStreams) {
      this.sendToClient(clientId, { method, params });
    }
  }

  close(): void {
    this.ws?.terminate();
  }
}

const DROP_RESPONSE = Symbol("drop-response");

async function waitForServiceFile(serviceDir: string, timeoutMs = 5_000): Promise<ServiceDesc> {
  const file = path.join(serviceDir, "service.json");
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (existsSync(file)) {
      try {
        const parsed = JSON.parse(readFileSync(file, "utf8")) as ServiceDesc;
        if (parsed.port > 0 && parsed.key && parsed.chatgptBaseUrl) return parsed;
      } catch {
        // Retry until atomic write completes.
      }
    }
    await delay(25);
  }
  throw new Error(`Timed out waiting for ${file}`);
}

test("end-to-end Go codex-bridge + TS connectBridge: multi-client, live push, wedged failover, and host replacement", async () => {
  if (!existsSync(path.join(BRIDGE_SRC_DIR, "go.mod"))) return;
  const goVer = spawnSync("go", ["version"], { encoding: "utf8" });
  if (goVer.status !== 0) return;

  const tmp = mkdtempSync(path.join(os.tmpdir(), "aa-codex-e2e-"));
  const binPath = path.join(tmp, process.platform === "win32" ? "codex-bridge.exe" : "codex-bridge");
  const serviceDir = path.join(tmp, "service");
  const build = spawnSync("go", ["build", "-o", binPath, "."], { cwd: BRIDGE_SRC_DIR, encoding: "utf8" });
  assert.equal(build.status, 0, build.stderr);

  const daemon = spawn(binPath, ["--service-dir", serviceDir], { stdio: ["ignore", "ignore", "pipe"] });
  let host1: MockCodexDesktopHost | undefined;
  let host2: MockCodexDesktopHost | undefined;
  let adapterAlpha: CodexAdapter | undefined;
  let adapterStable: CodexAdapter | undefined;

  try {
    const desc = await waitForServiceFile(serviceDir);
    const endpoint: CodexBridgeEndpoint = { port: desc.port, key: desc.key };

    // 1. Host #1 enrolls and connects over real WebSocket.
    let dropReads = false;
    host1 = new MockCodexDesktopHost(desc.chatgptBaseUrl, "inst-e2e", (msg) => {
      switch (msg.method) {
        case "initialize":
          return {};
        case "model/list":
        case "permissionProfile/list":
        case "skills/list":
        case "collaborationMode/list":
        case "thread/loaded/list":
          return { data: [] };
        case "thread/list":
          return { data: [{ id: "existing-1", cwd: process.cwd(), name: "Existing", createdAt: Date.now() / 1000 }] };
        case "thread/read":
          if (dropReads) return DROP_RESPONSE;
          return { thread: { id: msg.params.threadId, cwd: process.cwd(), turns: [] } };
        default:
          return {};
      }
    });
    await host1.connect("enroll");

    // 2. Two independent adapters (Alpha + Stable) attach concurrently without kicking each other.
    const managedAlpha = new FakeRpc();
    managedAlpha.willRespond("initialize", {});
    managedAlpha.willRespond("thread/read", {
      thread: {
        id: "existing-1",
        cwd: process.cwd(),
        turns: [{ id: "m-turn-1", status: "completed", items: [{ id: "m-msg-1", type: "agentMessage", text: "from managed failover" }] }],
      },
    });
    managedAlpha.willRespond("skills/list", { data: [] });
    managedAlpha.willRespond("collaborationMode/list", { data: [] });

    const routerAlpha = new DesktopRouter(
      {
        desktop: () => connectBridge(endpoint, { instance: "alpha-e2e" }),
        managed: () => managedAlpha,
      },
      { busy: () => false, locked: () => false },
      { idleMs: 0, desktopReadTimeoutMs: 150, desktopFollowTimeoutMs: 120, desktopCooldownMs: 200, desktopReconnectDelaysMs: [40, 40] },
    );
    const routerStable = new DesktopRouter(
      {
        desktop: () => connectBridge(endpoint, { instance: "stable-e2e" }),
        managed: () => new FakeRpc(),
      },
      { busy: () => false, locked: () => false },
      { idleMs: 0, desktopReconnectDelaysMs: [40, 40] },
    );

    adapterAlpha = await CodexAdapter.connect({ rpc: routerAlpha });
    adapterStable = await CodexAdapter.connect({ rpc: routerStable });

    const acAlpha = new AbortController();
    const acStable = new AbortController();
    const watchAlpha = adapterAlpha.watchSessions({}, { signal: acAlpha.signal })[Symbol.asyncIterator]();
    const watchStable = adapterStable.watchSessions({}, { signal: acStable.signal })[Symbol.asyncIterator]();

    const snapA = await watchAlpha.next();
    const snapS = await watchStable.next();
    assert.equal(snapA.value.type, "sessions_snapshot");
    assert.equal(snapS.value.type, "sessions_snapshot");

    // Verify /aa/health sees BOTH adapters attached concurrently.
    const healthRes = await fetch(`http://127.0.0.1:${desc.port}/aa/health`, {
      headers: { Authorization: `Bearer ${desc.key}` },
    });
    const health = (await healthRes.json()) as { host_connected: boolean; adapter_attached: boolean; adapter_count: number };
    assert.equal(health.host_connected, true);
    assert.equal(health.adapter_attached, true);
    assert.equal(health.adapter_count, 2);

    // 3. Host pushes a newly created conversation + title update -> BOTH adapters receive it live!
    host1.broadcastNotification("thread/started", {
      thread: { id: "live-desk-1", cwd: process.cwd(), name: "Draft", createdAt: Date.now() / 1000 },
    });
    const upsertA = await watchAlpha.next();
    const upsertS = await watchStable.next();
    assert.equal(upsertA.value.type, "session_upsert");
    assert.equal(upsertA.value.session.id, "live-desk-1");
    assert.equal(upsertS.value.type, "session_upsert");
    assert.equal(upsertS.value.session.id, "live-desk-1");

    host1.broadcastNotification("thread/name/updated", { threadId: "live-desk-1", threadName: "Renamed Live" });
    const renameA = await watchAlpha.next();
    assert.equal(renameA.value.type, "session_upsert");
    assert.equal(renameA.value.session.title, "Renamed Live");

    // 4. Host #1 becomes wedged on thread/read -> Alpha times out in ~150ms, evicts desktop, and opens via managed!
    dropReads = true;
    const t0 = Date.now();
    const failoverSnap = await adapterAlpha.getSnapshot({ session_id: "existing-1" }, {});
    const elapsedMs = Date.now() - t0;
    assert.ok(elapsedMs < 2_500, `expected fast failover, took ${elapsedMs}ms`);
    assert.match(JSON.stringify(failoverSnap.turns), /from managed failover/);

    // 5. Host #2 replaces stale Host #1 via /refresh without waiting 45s -> Alpha auto-reattaches and syncs bidirectionally!
    host2 = new MockCodexDesktopHost(desc.chatgptBaseUrl, "inst-e2e", (msg) => {
      switch (msg.method) {
        case "initialize":
          return {};
        case "skills/list":
        case "collaborationMode/list":
          return { data: [] };
        case "thread/list":
          return {
            data: [
              { id: "existing-1", cwd: process.cwd(), name: "Existing", createdAt: Date.now() / 1000 },
              { id: "after-host-replace", cwd: process.cwd(), name: "Opened After Reconnect", createdAt: Date.now() / 1000 },
            ],
          };
        case "thread/start":
          return { thread: { id: "aa-to-host2", name: "From AA" } };
        default:
          return {};
      }
    });
    await host2.connect("refresh", host1.serverId);

    // Wait for watchAlpha to receive the new conversation from Host #2 after auto-reattach.
    let syncedFromHost2 = false;
    const syncDeadline = Date.now() + 4_000;
    while (Date.now() < syncDeadline) {
      const nextEv = await Promise.race([watchAlpha.next(), delay(3_000).then(() => null)]);
      if (nextEv && !nextEv.done && nextEv.value.type === "session_upsert" && nextEv.value.session.id === "after-host-replace") {
        syncedFromHost2 = true;
        break;
      }
    }
    assert.equal(syncedFromHost2, true, "expected Alpha to auto-reattach to Host #2 and sync new thread");

    // Reverse direction: createSession from Alpha routes straight to Host #2!
    const created = await adapterAlpha.createSession({}, {});
    assert.equal(created.session.id, "aa-to-host2");
    assert.ok(host2.received.some((r) => r.msg.method === "thread/start"));

    acAlpha.abort();
    acStable.abort();
    await watchAlpha.return?.();
    await watchStable.return?.();
  } finally {
    await adapterAlpha?.close().catch(() => undefined);
    await adapterStable?.close().catch(() => undefined);
    host1?.close();
    host2?.close();
    daemon.kill("SIGTERM");
    await new Promise<void>((resolve) => daemon.once("exit", () => resolve()));
    rmSync(tmp, { recursive: true, force: true });
  }
});
