import type { ChildProcess } from "node:child_process";
import type { Readable, Writable } from "node:stream";

import {
  JsonRpcRemoteError,
  StdioJsonRpcConnection,
  formatJsonRpcErrorMessage,
  sanitizeChildEnv,
  type JsonRpcNotificationHandler,
  type JsonRpcRequestHandler,
  type JsonRpcReverseRequestContext,
  type StdioJsonRpcSpawnOptions,
} from "@anywhere-labs/aap/adapters";

export { JsonRpcRemoteError, formatJsonRpcErrorMessage, sanitizeChildEnv };
export type AgyReverseRequestContext = JsonRpcReverseRequestContext;
export type AgyNotificationHandler = JsonRpcNotificationHandler;
export type AgyRequestHandler = JsonRpcRequestHandler;

/**
 * Bidirectional JSON-RPC 2.0 connection over NDJSON stdio streams for `agy acp`,
 * backed by the shared {@link StdioJsonRpcConnection}.
 */
export class AgyJsonRpcConnection extends StdioJsonRpcConnection {
  constructor(input: Readable, output: Writable, childProcess?: ChildProcess) {
    super(input, output, childProcess, { label: "Antigravity ACP" });
  }

  static override spawn(
    command: string,
    args: readonly string[] = [],
    options?: Omit<StdioJsonRpcSpawnOptions, "label">,
  ): AgyJsonRpcConnection {
    return StdioJsonRpcConnection.spawn(command, args, { ...options, label: "Antigravity ACP" }) as AgyJsonRpcConnection;
  }
}
