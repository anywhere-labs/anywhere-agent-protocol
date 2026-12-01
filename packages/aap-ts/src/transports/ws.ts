import { WebSocket, WebSocketServer } from "ws";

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

export async function connectWebSocket(url: string): Promise<AapClient> {
  const ws = new WebSocket(url);
  await new Promise<void>((resolve, reject) => {
    ws.once("open", () => resolve());
    ws.once("error", reject);
  });
  const peer = createWebSocketFramePeer(ws);
  return new AapClient(new MultiplexedFrameClient(peer));
}
