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
export type AcpReverseRequestContext = JsonRpcReverseRequestContext;
export type AcpNotificationHandler = JsonRpcNotificationHandler;
export type AcpRequestHandler = JsonRpcRequestHandler;

/**
 * Bidirectional JSON-RPC 2.0 connection over NDJSON streams (`stdin`/`stdout` of an ACP agent subprocess
 * or in-memory duplex test streams), backed by the shared {@link StdioJsonRpcConnection}.
 */
export class AcpJsonRpcConnection extends StdioJsonRpcConnection {
  constructor(input: Readable, output: Writable, childProcess?: ChildProcess) {
    super(input, output, childProcess, { label: "ACP" });
  }

  static override spawn(
    command: string,
    args: readonly string[] = [],
    options?: Omit<StdioJsonRpcSpawnOptions, "label">,
  ): AcpJsonRpcConnection {
    return StdioJsonRpcConnection.spawn(command, args, { ...options, label: "ACP" }) as AcpJsonRpcConnection;
  }
}
