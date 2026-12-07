import { WebSocket, WebSocketServer, type ClientOptions as WsClientOptions } from "ws";

import { AapError } from "../errors.js";
import { AapClient, type AapHandler } from "../protocol.js";
import {
  MultiplexedFrameClient,
  MultiplexedFrameServer,
  type AgentFrame,
  type ClientFrame,
  type FramePeer,
} from "./frames.js";

const DEFAULT_WS_HIGH_WATER_MARK = 512 * 1024;

export function createWebSocketFramePeer(
  ws: WebSocket,
  options?: { highWaterMarkBytes?: number },
): FramePeer {
  const frameListeners: ((frame: ClientFrame | AgentFrame) => void)[] = [];
  const drainListeners: (() => void)[] = [];
  const closeListeners: (() => void)[] = [];
  const highWaterMark = options?.highWaterMarkBytes ?? DEFAULT_WS_HIGH_WATER_MARK;
  let closed = false;
  let drainPollTimer: NodeJS.Timeout | null = null;

  ws.on("message", (data) => {
    try {
      const text = typeof data === "string" ? data : data.toString("utf8");
      const parsed = JSON.parse(text) as ClientFrame | AgentFrame;
      for (const fn of frameListeners) fn(parsed);
    } catch {
      // Ignore invalid JSON frames
    }
  });

  const emitClose = () => {
    if (closed) return;
    closed = true;
    if (drainPollTimer) {
      clearInterval(drainPollTimer);
      drainPollTimer = null;
    }
    for (const fn of closeListeners) fn();
  };

  ws.on("close", emitClose);
  ws.on("error", emitClose);

  const scheduleDrainCheck = () => {
    if (drainPollTimer || closed) return;
    drainPollTimer = setInterval(() => {
      if (closed || ws.readyState !== WebSocket.OPEN) {
        if (drainPollTimer) {
          clearInterval(drainPollTimer);
          drainPollTimer = null;
        }
        return;
      }
      if (ws.bufferedAmount < highWaterMark / 2) {
        clearInterval(drainPollTimer!);
        drainPollTimer = null;
        for (const fn of drainListeners) fn();
      }
    }, 20);
  };

  return {
    send(frame) {
      if (closed || ws.readyState !== WebSocket.OPEN) return true;
      ws.send(JSON.stringify(frame));
      if (ws.bufferedAmount >= highWaterMark) {
        scheduleDrainCheck();
        return false;
      }
      return true;
    },
    onFrame(listener) {
      frameListeners.push(listener);
    },
    onDrain(listener) {
      drainListeners.push(listener);
    },
    onClose(listener) {
      closeListeners.push(listener);
    },
    async close() {
      emitClose();
      if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
        await new Promise<void>((resolve) => {
          ws.once("close", () => resolve());
          ws.close();
        });
      }
    },
  };
}

export interface AapWebSocketServerHandle {
  readonly port: number;
  readonly url: string;
  close(): Promise<void>;
}

export async function serveWebSocket(
  handler: AapHandler,
  options: { host?: string; port?: number; pingIntervalMs?: number } = {},
): Promise<AapWebSocketServerHandle> {
  const host = options.host ?? "127.0.0.1";
  const wss = new WebSocketServer({ host, port: options.port ?? 0 });
  const servers = new Set<MultiplexedFrameServer>();

  await new Promise<void>((resolve, reject) => {
    wss.once("listening", () => resolve());
    wss.once("error", reject);
  });

  const pingIntervalMs = options.pingIntervalMs ?? 25_000;
  const pingTimer =
    pingIntervalMs > 0
      ? setInterval(() => {
          for (const client of wss.clients) {
            if (client.readyState === WebSocket.OPEN) {
              client.ping();
            }
          }
        }, pingIntervalMs)
      : null;
  pingTimer?.unref();

  wss.on("connection", (ws) => {
    const peer = createWebSocketFramePeer(ws);
    const srv = new MultiplexedFrameServer(peer, handler);
    servers.add(srv);
    ws.on("close", () => servers.delete(srv));
  });

  const addr = wss.address();
  const actualPort = typeof addr === "object" && addr ? addr.port : (options.port ?? 0);

  return {
    port: actualPort,
    url: `ws://${host}:${actualPort}`,
    async close() {
      if (pingTimer) clearInterval(pingTimer);
      for (const srv of servers) {
        await srv.close();
      }
      await new Promise<void>((resolve) => wss.close(() => resolve()));
    },
  };
}

/**
 * Client options for {@link connectWebSocket}. AAP itself defines no connection authentication; these are passed
 * straight to the `ws` client so an outer system can authenticate the upgrade request.
 */
export interface WebSocketClientOptions {
  /** Extra headers on the HTTP upgrade request, e.g. `{ Authorization: "Bearer ..." }`. */
  headers?: Record<string, string>;
  /** Subprotocols for `Sec-WebSocket-Protocol`. */
  protocols?: string | string[];
  /**
   * Raw `ws` client options (TLS `ca` / `cert` / `key`, `agent`, `handshakeTimeout`, ...). `headers` above is merged
   * on top of `ws.headers`.
   */
  ws?: WsClientOptions;
}

export async function connectWebSocket(url: string, options: WebSocketClientOptions = {}): Promise<AapClient> {
  const headers = { ...options.ws?.headers, ...options.headers };
  const ws = new WebSocket(url, options.protocols, { ...options.ws, headers });
  await new Promise<void>((resolve, reject) => {
    ws.once("open", () => resolve());
    ws.once("error", (err) => reject(AapError.fromUnknown(err)));
    // Rejected upgrades (e.g. an auth proxy answering 401) surface as a structured AapError instead of a bare
    // "Unexpected server response" message.
    ws.once("unexpected-response", (_req, res) => {
      const status = res.statusCode ?? 0;
      res.resume();
      ws.terminate();
      const message = `WebSocket upgrade rejected: HTTP ${status}${res.statusMessage ? ` ${res.statusMessage}` : ""}`;
      const details = { http_status: status };
      if (status === 401 || status === 403) {
        reject(new AapError("unauthenticated", message, { details }));
      } else {
        const retryable = status === 429 || status === 502 || status === 503 || status === 504;
        reject(new AapError("internal", message, { retryable, details }));
      }
    });
  });
  const peer = createWebSocketFramePeer(ws);
  return new AapClient(new MultiplexedFrameClient(peer));
}
