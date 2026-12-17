import { AapError, type Selection, type SelectionValue } from "@anywhere-labs/aap";

import type {
  AcpContentBlock,
  AcpImplementationInfo,
  AcpSessionListEntry,
  AcpSessionSetupResult,
  AcpV1InitializeResult,
} from "./acp-types.js";
import type { AcpDriverCapabilities, AcpPromptSubmission, AcpVersionDriver } from "./driver.js";
import { JsonRpcRemoteError, type AcpJsonRpcConnection } from "./jsonrpc.js";
import { mapAcpAuthMethods } from "./mapper.js";

function isSessionAlreadyOpenError(err: unknown): boolean {
  if (!(err instanceof JsonRpcRemoteError)) return false;
  if (err.code === -32601) return true;
  if (typeof err.data === "object" && err.data !== null && !Array.isArray(err.data)) {
    return (err.data as Record<string, unknown>).reason === "session_already_open";
  }
  return false;
}

/**
 * ACP v1 Driver (`protocolVersion: 1`, side-by-side fallback).
 * - Enforces `loadSession === true && sessionCapabilities.list != null` hard gate (configurable).
 * - Hydrates history via `session/load`.
 * - Wraps v1's turn-blocking `session/prompt` into a background promise so AAP `sessions.send` returns immediately!
 * - Supports pre-standard `_session/steering` when `_meta.steering.supported` is advertised, and legacy `session/set_mode`.
 */
export class AcpV1Driver implements AcpVersionDriver {
  readonly protocolVersion = 1 as const;
  readonly agentInfo: AcpImplementationInfo;
  readonly authMethods;
  readonly capabilities: AcpDriverCapabilities;

  constructor(
    private readonly rpc: AcpJsonRpcConnection,
    initResult: AcpV1InitializeResult,
    options?: { strictHardGate?: boolean },
  ) {
    const caps = initResult.agentCapabilities;
    const hasLoad = caps?.loadSession === true;
    const hasList = caps?.sessionCapabilities?.list != null;

    if ((options?.strictHardGate ?? true) && (!hasLoad || !hasList)) {
      throw new AapError(
        "unsupported_capability",
        "ACP v1 agent rejected: must advertise both `agentCapabilities.loadSession === true` and `sessionCapabilities.list`",
      );
    }

    const metaSteering = Boolean(
      (initResult._meta as Record<string, Record<string, unknown>> | undefined)?.steering?.supported,
    );
    const metaSessionRead = Boolean(
      (initResult._meta as Record<string, Record<string, unknown>> | undefined)?.sessionRead?.supported,
    );

    this.agentInfo = initResult.agentInfo ?? { name: "acp-v1-agent", version: "1.0" };
    this.authMethods = mapAcpAuthMethods(initResult.authMethods);
    const authCaps = (caps as { auth?: { status?: unknown } } | undefined)?.auth;
    this.capabilities = {
      supportsList: hasList,
      supportsClose: caps?.sessionCapabilities?.close != null,
      supportsDelete: caps?.sessionCapabilities?.delete != null,
      supportsRename: false,
      supportsFork: caps?.sessionCapabilities?.fork != null,
      supportsSteer: metaSteering,
      supportsImage: Boolean(caps?.promptCapabilities?.image),
      supportsAudio: Boolean(caps?.promptCapabilities?.audio),
      supportsSessionRead: metaSessionRead,
      supportsSessionOptions: caps?.sessionCapabilities?.options != null,
      supportsResume: caps?.sessionCapabilities?.resume != null,
      supportsAuthStatus: authCaps?.status != null,
    };
  }

  static async initialize(
    rpc: AcpJsonRpcConnection,
    clientInfo: AcpImplementationInfo,
    options?: { strictHardGate?: boolean; signal?: AbortSignal },
  ): Promise<AcpV1Driver> {
    const res = await rpc.request<AcpV1InitializeResult>(
      "initialize",
      {
        protocolVersion: 1,
        clientInfo,
        clientCapabilities: {
          fs: { readTextFile: true },
          auth: { terminal: true },
          elicitation: { form: {}, url: {} },
        },
      },
      options?.signal,
    );
    return new AcpV1Driver(rpc, res, options);
  }

  async authenticate(methodId: string, signal?: AbortSignal): Promise<void> {
    await this.rpc.request("authenticate", { methodId }, signal);
  }

  async getAuthStatus(signal?: AbortSignal): Promise<Record<string, unknown> | null> {
    if (!this.capabilities.supportsAuthStatus) return null;
    const res = await this.rpc.request<unknown>("auth/status", {}, signal);
    return res && typeof res === "object" && !Array.isArray(res)
      ? (res as Record<string, unknown>)
      : null;
  }

  async listSessions(
    options?: { cwd?: string; cursor?: string },
    signal?: AbortSignal,
  ): Promise<{ sessions: AcpSessionListEntry[]; nextCursor?: string }> {
    if (!this.capabilities.supportsList) return { sessions: [] };
    const res = await this.rpc.request<
      { sessions?: AcpSessionListEntry[]; nextCursor?: string } | AcpSessionListEntry[]
    >(
      "session/list",
      {
        ...(options?.cwd ? { cwd: options.cwd } : {}),
        ...(options?.cursor ? { cursor: options.cursor } : {}),
      },
      signal,
    );
    if (Array.isArray(res)) {
      return { sessions: res };
    }
    return {
      sessions: res.sessions ?? [],
      ...(res.nextCursor ? { nextCursor: res.nextCursor } : {}),
    };
  }

  async newSession(cwd: string, signal?: AbortSignal): Promise<{ sessionId: string; setup: AcpSessionSetupResult }> {
    const res = await this.rpc.request<AcpSessionSetupResult & { sessionId: string }>(
      "session/new",
      { cwd, mcpServers: [] },
      signal,
    );
    return { sessionId: res.sessionId, setup: res };
  }

  private async requestSessionLoadOrResume(
    method: "session/load" | "session/resume",
    sessionId: string,
    cwd: string,
    signal?: AbortSignal,
  ): Promise<AcpSessionSetupResult> {
    try {
      // Include `replayFrom: { type: "start" }` so ACP v1 bridges that forward `session/load`
      // straight to v2 `session/resume` (notably CodeBuddy's AcpV1Bridge) replay prior history
      // instead of returning an empty turn list. Non-strict v1 servers strip the extra field;
      // strict servers that reject it with -32602 fall back cleanly without `replayFrom`.
      const res = await this.rpc.request<AcpSessionSetupResult>(
        method,
        { sessionId, cwd, mcpServers: [], replayFrom: { type: "start" } },
        signal,
      );
      return res ?? {};
    } catch (err) {
      if (err instanceof JsonRpcRemoteError && err.code === -32602) {
        const res = await this.rpc.request<AcpSessionSetupResult>(
          method,
          { sessionId, cwd, mcpServers: [] },
          signal,
        );
        return res ?? {};
      }
      throw err;
    }
  }

  async hydrateSession(sessionId: string, cwd: string, signal?: AbortSignal): Promise<AcpSessionSetupResult> {
    try {
      return await this.requestSessionLoadOrResume("session/load", sessionId, cwd, signal);
    } catch (err) {
      if (this.capabilities.supportsResume && err instanceof JsonRpcRemoteError && err.code === -32002) {
        return await this.requestSessionLoadOrResume("session/resume", sessionId, cwd, signal);
      }
      throw err;
    }
  }

  async readSession(
    sessionId: string,
    cwd: string,
    signal?: AbortSignal,
  ): Promise<{ setup: AcpSessionSetupResult; resumed: boolean }> {
    if (!this.capabilities.supportsSessionRead) {
      return { setup: await this.hydrateSession(sessionId, cwd, signal), resumed: true };
    }
    try {
      await this.rpc.request(
        "_session/read",
        { sessionId, cwd, replayFrom: { type: "start" } },
        signal,
      );
    } catch (err) {
      if (isSessionAlreadyOpenError(err)) {
        return { setup: await this.hydrateSession(sessionId, cwd, signal), resumed: true };
      }
      throw err;
    }

    let setup: AcpSessionSetupResult = {};
    if (this.capabilities.supportsSessionOptions && !signal?.aborted) {
      try {
        const opts = await this.rpc.request<AcpSessionSetupResult>(
          "session/options",
          { sessionId, cwd },
          signal,
        );
        if (opts) setup = opts;
      } catch {
        // Best-effort options fetch after read-only history replay.
      }
    }
    return { setup, resumed: false };
  }

  async attachSession(sessionId: string, cwd: string, signal?: AbortSignal): Promise<AcpSessionSetupResult> {
    if (this.capabilities.supportsResume) {
      const res = await this.rpc.request<AcpSessionSetupResult>(
        "session/resume",
        { sessionId, cwd, mcpServers: [] },
        signal,
      );
      return res ?? {};
    }
    return this.hydrateSession(sessionId, cwd, signal);
  }

  async closeSession(sessionId: string, signal?: AbortSignal): Promise<void> {
    if (!this.capabilities.supportsClose) {
      throw new AapError("unsupported_capability", "ACP v1 agent does not support `session/close`");
    }
    await this.rpc.request("session/close", { sessionId }, signal);
  }

  async deleteSession(sessionId: string, signal?: AbortSignal): Promise<void> {
    if (!this.capabilities.supportsDelete) {
      throw new AapError("unsupported_capability", "ACP v1 agent does not support `session/delete`");
    }
    await this.rpc.request("session/delete", { sessionId }, signal);
  }

  async renameSession(_sessionId: string, _title: string, _signal?: AbortSignal): Promise<void> {
    throw new AapError("unsupported_capability", "ACP v1 does not support `session/set_title`");
  }

  async forkSession(
    sessionId: string,
    cwd: string,
    signal?: AbortSignal,
  ): Promise<{ sessionId: string; setup: AcpSessionSetupResult }> {
    if (!this.capabilities.supportsFork) {
      throw new AapError("unsupported_capability", "ACP v1 agent does not support `session/fork`");
    }
    const res = await this.rpc.request<AcpSessionSetupResult & { sessionId: string }>(
      "session/fork",
      { sessionId, cwd },
      signal,
    );
    return { sessionId: res.sessionId, setup: res };
  }

  async submitPrompt(
    sessionId: string,
    blocks: AcpContentBlock[],
    _options?: { idempotencyKey?: string; signal?: AbortSignal },
  ): Promise<AcpPromptSubmission> {
    // In ACP v1, `session/prompt` resolves only when the turn finishes (`{ stopReason }`).
    // Do NOT await it here so AAP `sessions.send` returns immediately on dispatch!
    const completion = this.rpc.request<{
      stopReason: string;
      usage?: { inputTokens?: number; outputTokens?: number; totalTokens?: number; costUsd?: number };
      _meta?: Record<string, unknown>;
    }>("session/prompt", {
      sessionId,
      prompt: blocks,
    });
    return {
      mode: "v1_blocking",
      completion,
    };
  }

  async steerPrompt(sessionId: string, blocks: AcpContentBlock[], signal?: AbortSignal): Promise<void> {
    if (!this.capabilities.supportsSteer) {
      throw new AapError("unsupported_capability", "ACP v1 agent does not support `_session/steering`");
    }
    await this.rpc.request("_session/steering", { sessionId, prompt: blocks }, signal);
  }

  cancelTurn(sessionId: string): void {
    this.rpc.notify("session/cancel", { sessionId });
  }

  async setSelection(
    sessionId: string,
    selection: Selection,
    value: SelectionValue,
    signal?: AbortSignal,
  ): Promise<AcpSessionSetupResult | null> {
    if (selection.ext?.["acp/source"] === "legacy_modes") {
      await this.rpc.request("session/set_mode", { sessionId, modeId: String(value) }, signal);
      return null;
    }
    if (selection.ext?.["acp/source"] === "legacy_models") {
      await this.rpc.request("session/set_model", { sessionId, modelId: String(value) }, signal);
      return null;
    }
    const isBoolean = selection.kind === "toggle" || typeof value === "boolean";
    const params = isBoolean
      ? { sessionId, configId: selection.id, type: "boolean", value: Boolean(value) }
      : { sessionId, configId: selection.id, type: "id", value: String(value) };
    try {
      const res = await this.rpc.request<AcpSessionSetupResult>("session/set_config_option", params, signal);
      return res ?? null;
    } catch (err) {
      // Legacy ACP v1 servers without discriminated `type` on string options may reject `type: "id"` with -32602.
      if (!isBoolean && err instanceof JsonRpcRemoteError && err.code === -32602) {
        const res = await this.rpc.request<AcpSessionSetupResult>(
          "session/set_config_option",
          { sessionId, configId: selection.id, value: String(value) },
          signal,
        );
        return res ?? null;
      }
      throw err;
    }
  }
}
