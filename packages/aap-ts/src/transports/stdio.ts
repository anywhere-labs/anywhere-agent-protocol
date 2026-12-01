import * as readline from "node:readline";
import type { Readable, Writable } from "node:stream";

import { AapClient, type AapHandler } from "../protocol.js";
import {
  MultiplexedFrameClient,
  MultiplexedFrameServer,
  type AgentFrame,
  type ClientFrame,
  type FramePeer,
} from "./frames.js";

export function createNdjsonFramePeer(input: Readable, output: Writable): FramePeer {
  const frameListeners: ((frame: ClientFrame | AgentFrame) => void)[] = [];
  const drainListeners: (() => void)[] = [];
  const closeListeners: (() => void)[] = [];
  let closed = false;

  const rl = readline.createInterface({ input, crlfDelay: Infinity });
  rl.on("line", (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    try {
      const parsed = JSON.parse(trimmed) as ClientFrame | AgentFrame;
      for (const fn of frameListeners) fn(parsed);
    } catch {
      // Ignore malformed non-JSON lines defensively
    }
  });

  const emitClose = () => {
    if (closed) return;
    closed = true;
    for (const fn of closeListeners) fn();
  };

  rl.on("close", emitClose);
  input.on("error", emitClose);
  output.on("close", emitClose);
  output.on("error", emitClose);
  output.on("drain", () => {
    for (const fn of drainListeners) fn();
  });

  return {
    send(frame) {
      if (closed) return true;
      return output.write(`${JSON.stringify(frame)}\n`);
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
      rl.close();
      if ("end" in output && typeof output.end === "function" && output !== process.stdout) {
        output.end();
      }
    },
  };
}

export function serveStdio(
  handler: AapHandler,
  streams: { input?: Readable; output?: Writable } = {},
): MultiplexedFrameServer {
  const peer = createNdjsonFramePeer(streams.input ?? process.stdin, streams.output ?? process.stdout);
  return new MultiplexedFrameServer(peer, handler);
}

export function connectStdio(streams: { input: Readable; output: Writable }): AapClient {
  const peer = createNdjsonFramePeer(streams.input, streams.output);
  return new AapClient(new MultiplexedFrameClient(peer));
}
