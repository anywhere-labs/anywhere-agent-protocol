import type { AuthMethod, Selection, SelectionValue } from "@anywhere-labs/aap";

import type {
  AcpContentBlock,
  AcpImplementationInfo,
  AcpSessionListEntry,
  AcpSessionSetupResult,
} from "./acp-types.js";

export interface AcpDriverCapabilities {
  supportsList: boolean;
  supportsClose: boolean;
  supportsDelete: boolean;
  supportsRename: boolean;
  supportsFork: boolean;
  supportsSteer: boolean;
  supportsImage: boolean;
  supportsAudio: boolean;
  supportsSessionRead: boolean;
  supportsSessionOptions: boolean;
  supportsResume: boolean;
  supportsAuthStatus: boolean;
}

export type AcpPromptSubmission =
  | {
      mode: "v2_async";
      acceptedMessageId?: string;
    }
  | {
      mode: "v1_blocking";
      completion: Promise<{
        stopReason: string;
        usage?: {
          inputTokens?: number;
          outputTokens?: number;
          totalTokens?: number;
          costUsd?: number;
        };
        _meta?: Record<string, unknown>;
      }>;
    };

export interface AcpVersionDriver {
  readonly protocolVersion: 1 | 2;
  readonly agentInfo: AcpImplementationInfo;
  readonly authMethods: AuthMethod[];
  readonly capabilities: AcpDriverCapabilities;

  authenticate(methodId: string, signal?: AbortSignal): Promise<void>;
  getAuthStatus?(signal?: AbortSignal): Promise<Record<string, unknown> | null>;
  listSessions(
    options?: { cwd?: string; cursor?: string },
    signal?: AbortSignal,
  ): Promise<{ sessions: AcpSessionListEntry[]; nextCursor?: string }>;
  newSession(cwd: string, signal?: AbortSignal): Promise<{ sessionId: string; setup: AcpSessionSetupResult }>;
  hydrateSession(sessionId: string, cwd: string, signal?: AbortSignal): Promise<AcpSessionSetupResult>;
  readSession(
    sessionId: string,
    cwd: string,
    signal?: AbortSignal,
  ): Promise<{ setup: AcpSessionSetupResult; resumed: boolean }>;
  attachSession(sessionId: string, cwd: string, signal?: AbortSignal): Promise<AcpSessionSetupResult>;
  closeSession(sessionId: string, signal?: AbortSignal): Promise<void>;
  deleteSession(sessionId: string, signal?: AbortSignal): Promise<void>;
  renameSession(sessionId: string, title: string, signal?: AbortSignal): Promise<void>;
  forkSession(sessionId: string, cwd: string, signal?: AbortSignal): Promise<{ sessionId: string; setup: AcpSessionSetupResult }>;
  submitPrompt(
    sessionId: string,
    blocks: AcpContentBlock[],
    options?: { idempotencyKey?: string; signal?: AbortSignal },
  ): Promise<AcpPromptSubmission>;
  steerPrompt(sessionId: string, blocks: AcpContentBlock[], signal?: AbortSignal): Promise<void>;
  cancelTurn(sessionId: string): void;
  setSelection(
    sessionId: string,
    selection: Selection,
    value: SelectionValue,
    signal?: AbortSignal,
  ): Promise<AcpSessionSetupResult | null>;
}
