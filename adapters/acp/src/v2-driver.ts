import { AapError, type Selection, type SelectionValue } from "@anywhere-labs/aap";

import type {
  AcpContentBlock,
  AcpImplementationInfo,
  AcpSessionListEntry,
  AcpSessionSetupResult,
  AcpV2InitializeResult,
} from "./acp-types.js";
import type { AcpDriverCapabilities, AcpPromptSubmission, AcpVersionDriver } from "./driver.js";
import { JsonRpcRemoteError, type AcpJsonRpcConnection } from "./jsonrpc.js";
import { mapAcpAuthMethods } from "./mapper.js";

function isPresentCapability(val: unknown): boolean {
  return val !== undefined && val !== null && val !== false;
}

function isSessionAlreadyOpenError(err: unknown): boolean {
  if (!(err instanceof JsonRpcRemoteError)) return false;
  if (err.code === -32601) return true;
  if (typeof err.data === "object" && err.data !== null && !Array.isArray(err.data)) {
    return (err.data as Record<string, unknown>).reason === "session_already_open";
  }
  return false;
}

/**
 * ACP v2 Driver (`protocolVersion: 2`).
 * - Negotiates v2 `initialize({ protocolVersion: 2, info, capabilities })` (no legacy IDE fs/terminal callbacks).
 * - Enforces baseline `capabilities.session != null`.
 * - Hydrates history via `session/resume({ sessionId, cwd, replayFrom: { type: "start" } })`.
 * - Uses v2 non-blocking `session/prompt` acceptance (`{ messageId }`), with turn completion driven by `state_update`.
 */
export class AcpV2Driver implements AcpVersionDriver {
  readonly protocolVersion = 2 as const;
  readonly agentInfo: AcpImplementationInfo;
  readonly authMethods;
  readonly capabilities: AcpDriverCapabilities;

  constructor(
    private readonly rpc: AcpJsonRpcConnection,
    initResult: AcpV2InitializeResult,
    options?: { strictHardGate?: boolean },
  ) {
    if ((options?.strictHardGate ?? true) && initResult.capabilities?.session == null) {
      throw new AapError(
        "unsupported_capability",
        "ACP v2 agent rejected: baseline `capabilities.session` (`session/list` + `session/resume`) is missing",
      );
    }

    const sessionCaps = initResult.capabilities?.session ?? {};
    const promptCaps = sessionCaps.prompt ?? {};
    const metaSteering = Boolean(
      (initResult._meta as Record<string, Record<string, unknown>> | undefined)?.steering?.supported,
    );
    const metaSessionRead = Boolean(
      (initResult._meta as Record<string, Record<string, unknown>> | undefined)?.sessionRead?.supported,
    );

    this.agentInfo = initResult.info ?? initResult.agentInfo ?? { name: "acp-v2-agent", version: "2.0" };
    this.authMethods = mapAcpAuthMethods(initResult.authMethods);
    const authCaps = (initResult.capabilities as { auth?: { status?: unknown } } | undefined)?.auth;
    this.capabilities = {
      supportsList: true,
      supportsClose: isPresentCapability(sessionCaps.close),
      supportsDelete: isPresentCapability(sessionCaps.delete),
      supportsRename: isPresentCapability(sessionCaps.title) || isPresentCapability(sessionCaps.setTitle),
      supportsFork: isPresentCapability(sessionCaps.fork),
      supportsSteer: isPresentCapability(sessionCaps.steering) || metaSteering,
      supportsImage: isPresentCapability(promptCaps.image),
      supportsAudio: isPresentCapability(promptCaps.audio),
      supportsSessionRead: metaSessionRead,
      supportsSessionOptions: isPresentCapability(sessionCaps.options),
      supportsResume: true,
      supportsAuthStatus: isPresentCapability(authCaps?.status),
    };
  }

  static async initialize(
    rpc: AcpJsonRpcConnection,
    clientInfo: AcpImplementationInfo,
    options?: { strictHardGate?: boolean; signal?: AbortSignal },
  ): Promise<AcpV2Driver> {
    const res = await rpc.request<AcpV2InitializeResult>(
      "initialize",
      {
        protocolVersion: 2,
        info: clientInfo,
        capabilities: {
          fs: { readTextFile: {} },
          auth: { terminal: {} },
          elicitation: { form: {}, url: {} },
        },
      },
      options?.signal,
    );
    if (res.protocolVersion !== 2) {
      throw new AapError("unsupported_capability", `Agent negotiated protocolVersion ${res.protocolVersion}, not 2`);
    }
    return new AcpV2Driver(rpc, res, options);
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

  async hydrateSession(sessionId: string, cwd: string, signal?: AbortSignal): Promise<AcpSessionSetupResult> {
    const res = await this.rpc.request<AcpSessionSetupResult>(
      "session/resume",
      {
        sessionId,
        cwd,
        mcpServers: [],
        replayFrom: { type: "start" },
      },
      signal,
    );
    return res ?? {};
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
        {
          sessionId,
          cwd,
          replayFrom: { type: "start" },
        },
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
        // Session options are best-effort on read-only history inspection; history replay already succeeded.
      }
    }
    return { setup, resumed: false };
  }

  async attachSession(sessionId: string, cwd: string, signal?: AbortSignal): Promise<AcpSessionSetupResult> {
    const res = await this.rpc.request<AcpSessionSetupResult>(
      "session/resume",
      {
        sessionId,
        cwd,
        mcpServers: [],
      },
      signal,
    );
    return res ?? {};
  }

  async closeSession(sessionId: string, signal?: AbortSignal): Promise<void> {
    if (!this.capabilities.supportsClose) {
      throw new AapError("unsupported_capability", "ACP v2 agent does not advertise `session/close`");
    }
    await this.rpc.request("session/close", { sessionId }, signal);
  }

  async deleteSession(sessionId: string, signal?: AbortSignal): Promise<void> {
    if (!this.capabilities.supportsDelete) {
      throw new AapError("unsupported_capability", "ACP v2 agent does not advertise `session/delete`");
    }
    await this.rpc.request("session/delete", { sessionId }, signal);
  }

  async renameSession(sessionId: string, title: string, signal?: AbortSignal): Promise<void> {
    if (!this.capabilities.supportsRename) {
      throw new AapError("unsupported_capability", "ACP v2 agent does not advertise `session/set_title`");
    }
    await this.rpc.request("session/set_title", { sessionId, title }, signal);
  }

  async forkSession(
    sessionId: string,
    cwd: string,
    signal?: AbortSignal,
  ): Promise<{ sessionId: string; setup: AcpSessionSetupResult }> {
    if (!this.capabilities.supportsFork) {
      throw new AapError("unsupported_capability", "ACP v2 agent does not advertise `session/fork`");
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
    options?: { idempotencyKey?: string; signal?: AbortSignal },
  ): Promise<AcpPromptSubmission> {
    const res = await this.rpc.request<{ messageId?: string }>(
      "session/prompt",
      {
        sessionId,
        prompt: blocks,
        ...(options?.idempotencyKey ? { idempotencyKey: options.idempotencyKey } : {}),
      },
      options?.signal,
    );
    return {
      mode: "v2_async",
      ...(res?.messageId ? { acceptedMessageId: res.messageId } : {}),
    };
  }

  async steerPrompt(sessionId: string, blocks: AcpContentBlock[], signal?: AbortSignal): Promise<void> {
    if (!this.capabilities.supportsSteer) {
      throw new AapError("unsupported_capability", "ACP v2 agent does not advertise steering");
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
    const res = await this.rpc.request<AcpSessionSetupResult>("session/set_config_option", params, signal);
    return res ?? null;
  }
}
