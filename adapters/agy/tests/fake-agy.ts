import * as readline from "node:readline";
import { PassThrough } from "node:stream";

import { AgyJsonRpcConnection } from "../src/jsonrpc.js";

export class FakeRpcError extends Error {
  constructor(
    readonly code: number,
    message: string,
    readonly data?: unknown,
  ) {
    super(message);
  }
}

interface PendingReverse {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
}

/**
 * Scripted stand-in for one `agy acp` process. Writes JSON-RPC 2.0 NDJSON to the adapter's connection
 * and answers requests with defaults or per-method overrides, so adapter tests never touch a real
 * Antigravity install, its local database, or the network.
 */
export class FakeAgyPeer {
  readonly requests: Array<{ method: string; params: Record<string, unknown> }> = [];
  readonly notifications: Array<{ method: string; params: Record<string, unknown> }> = [];
  readonly reverseResponses: Array<Record<string, unknown>> = [];
  promptHandler: ((params: Record<string, unknown>) => Promise<unknown>) | null = null;
  /** What `session/list` answers; the real Antigravity server returns auto-generated titles here. */
  sessionListEntries: Array<Record<string, unknown>> = [];

  private readonly handlers = new Map<string, (params: Record<string, unknown>) => unknown | Promise<unknown>>();
  private readonly pendingReverse = new Map<string, PendingReverse>();
  private reverseCounter = 0;
  private sessionCounter = 0;

  constructor(
    readonly appDataDir: string,
    private readonly toAdapter: PassThrough,
    private readonly fromAdapter: PassThrough,
  ) {
    const rl = readline.createInterface({ input: fromAdapter, crlfDelay: Infinity });
    rl.on("line", (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      void this.dispatch(trimmed);
    });
  }

  on(method: string, handler: (params: Record<string, unknown>) => unknown | Promise<unknown>): this {
    this.handlers.set(method, handler);
    return this;
  }

  requestsOf(method: string): Array<Record<string, unknown>> {
    return this.requests.filter((req) => req.method === method).map((req) => req.params);
  }

  hasNotification(method: string): boolean {
    return this.notifications.some((notification) => notification.method === method);
  }

  /** Push an ACP `session/update` notification toward the adapter. */
  update(sessionId: string, update: Record<string, unknown>, parentSessionId?: string): void {
    this.send({
      jsonrpc: "2.0",
      method: "session/update",
      params: { sessionId, update, ...(parentSessionId ? { parentSessionId } : {}) },
    });
  }

  notify(method: string, params: Record<string, unknown>): void {
    this.send({ jsonrpc: "2.0", method, params });
  }

  /** Send a reverse JSON-RPC request (permissions, elicitation) and await the adapter's answer. */
  requestFromAgent(method: string, params: Record<string, unknown>): Promise<Record<string, unknown>> {
    const id = `rev-${++this.reverseCounter}`;
    this.send({ jsonrpc: "2.0", id, method, params });
    return new Promise((resolve, reject) => {
      this.pendingReverse.set(id, { resolve: resolve as (value: unknown) => void, reject });
    });
  }

  private send(message: unknown): void {
    this.toAdapter.write(`${JSON.stringify(message)}\n`);
  }

  private async dispatch(line: string): Promise<void> {
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(line) as Record<string, unknown>;
    } catch {
      return;
    }
    if (msg.jsonrpc !== "2.0") return;

    if (typeof msg.method === "string") {
      const params = (msg.params as Record<string, unknown> | undefined) ?? {};
      this.requests.push({ method: msg.method, params });
      if (msg.id === undefined) {
        this.notifications.push({ method: msg.method, params });
        return;
      }
      try {
        const handler = this.handlers.get(msg.method);
        const result = handler ? await handler(params) : await this.defaultResult(msg.method, params);
        // JSON.stringify drops `undefined`; an ACP handler may legitimately return nothing.
        this.send({ jsonrpc: "2.0", id: msg.id, result: result === undefined ? null : result });
      } catch (err) {
        const error =
          err instanceof FakeRpcError
            ? { code: err.code, message: err.message, ...(err.data !== undefined ? { data: err.data } : {}) }
            : { code: -32603, message: err instanceof Error ? err.message : String(err) };
        this.send({ jsonrpc: "2.0", id: msg.id, error });
      }
      return;
    }

    if (typeof msg.id === "string" && this.pendingReverse.has(msg.id)) {
      const pending = this.pendingReverse.get(msg.id)!;
      this.pendingReverse.delete(msg.id);
      this.reverseResponses.push(msg);
      if ("error" in msg) {
        pending.reject(new FakeRpcError(-32603, String((msg.error as { message?: string }).message ?? "error")));
      } else {
        pending.resolve(msg.result);
      }
    }
  }

  private async defaultResult(method: string, params: Record<string, unknown>): Promise<unknown> {
    switch (method) {
      case "initialize":
        return {
          protocolVersion: 1,
          agentInfo: { name: "agy", title: "Antigravity", version: "1.2.3-test" },
          authMethods: [],
          agentCapabilities: {
            loadSession: true,
            sessionCapabilities: { list: {}, resume: {}, load: {}, close: {}, fork: {} },
          },
        };
      case "session/new": {
        this.sessionCounter += 1;
        const sessionId = `sess-${this.sessionCounter}`;
        return {
          sessionId,
          cwd: params.cwd,
          models: {
            availableModels: [
              { modelId: "gemini-3-pro", name: "Gemini 3 Pro" },
              { modelId: "claude-sonnet-5-5", name: "Claude Sonnet 5.5" },
            ],
            currentModelId: "gemini-3-pro",
          },
          configOptions: [
            {
              id: "model",
              name: "Model",
              type: "select",
              currentValue: "gemini-3-pro",
              options: [
                { value: "gemini-3-pro", name: "Gemini 3 Pro" },
                { value: "claude-sonnet-5-5", name: "Claude Sonnet 5.5" },
              ],
            },
            {
              id: "mode",
              name: "Mode",
              type: "select",
              currentValue: "agent",
              options: [
                { value: "agent", name: "Agent" },
                { value: "plan", name: "Plan" },
              ],
            },
          ],
          availableCommands: [{ name: "compact", description: "Compact the conversation" }],
        };
      }
      case "session/list":
        return { sessions: this.sessionListEntries };
      case "session/prompt":
        return this.promptHandler ? await this.promptHandler(params) : { stopReason: "end_turn" };
      case "session/load":
      case "session/resume":
        return { sessionId: params.sessionId, cwd: "/tmp" };
      case "session/fork": {
        this.sessionCounter += 1;
        return { sessionId: `sess-${this.sessionCounter}` };
      }
      case "session/close":
      case "session/set_config_option":
      case "session/set_model":
      case "session/set_mode":
        return {};
      case "authenticate":
        return {};
      case "logout":
        return {};
      default:
        throw new FakeRpcError(-32601, `Method not found: ${method}`);
    }
  }
}

export class FakeAgy {
  readonly peers: FakeAgyPeer[] = [];
  readonly spawnedArgs: string[][] = [];

  constructor(private readonly onPeer?: (peer: FakeAgyPeer) => void) {}

  /** Adapter `spawner` implementation: one in-memory JSON-RPC worker per app data dir. */
  readonly spawner = (params: {
    appDataDir: string;
    agentPersona?: string;
    args: string[];
  }): AgyJsonRpcConnection => {
    const toAdapter = new PassThrough();
    const fromAdapter = new PassThrough();
    this.peers.push(new FakeAgyPeer(params.appDataDir, toAdapter, fromAdapter));
    this.spawnedArgs.push([...params.args]);
    this.onPeer?.(this.peers[this.peers.length - 1]!);
    return new AgyJsonRpcConnection(toAdapter, fromAdapter);
  };

  peerFor(appDataDir: string): FakeAgyPeer {
    const peer = this.peers.find((candidate) => candidate.appDataDir === appDataDir);
    if (!peer) throw new Error(`No fake worker for ${appDataDir}`);
    return peer;
  }

  primary(): FakeAgyPeer {
    const [first] = this.peers;
    if (!first) throw new Error("No fake worker spawned");
    return first;
  }
}
