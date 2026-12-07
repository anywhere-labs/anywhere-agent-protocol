import assert from "node:assert/strict";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import test from "node:test";

import {
  AapError,
  MultiplexedFrameServer,
  connectHttpSse,
  connectWebSocket,
  createHttpSseListener,
  createWebSocketFramePeer,
} from "@anywhere-labs/aap";
import { WebSocketServer } from "ws";

import { ReferenceAapAgent } from "../src/reference-agent.js";

// AAP defines no connection auth. These tests stand in for an outer auth layer (a bearer-token gate in front of the
// built-in listeners) and check that the official clients can carry credentials through it.

const TOKEN = "s3cret";

async function listen(server: http.Server): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return (server.address() as AddressInfo).port;
}

async function closeServer(server: http.Server): Promise<void> {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
}

test("HTTP+SSE client passes headers and custom fetch through an auth gate", async () => {
  const agent = new ReferenceAapAgent();
  const inner = createHttpSseListener(agent);
  const seenAuth: (string | undefined)[] = [];
  const server = http.createServer((req, res) => {
    seenAuth.push(req.headers.authorization);
    if (req.headers.authorization !== `Bearer ${TOKEN}`) {
      res.writeHead(401, { "Content-Type": "text/plain" }).end("unauthorized");
      return;
    }
    inner(req, res);
  });
  const port = await listen(server);
  const base = `http://127.0.0.1:${port}/v0.1`;

  try {
    // No credentials: the proxy's non-AAP 401 body becomes a structured AapError.
    const anon = connectHttpSse(base);
    await assert.rejects(anon.getAgents(), (err: unknown) => {
      assert.ok(err instanceof AapError);
      assert.equal(err.code, "unauthenticated");
      assert.equal(err.details?.http_status, 401);
      return true;
    });
    await anon.close();

    // Dynamic headers are re-evaluated per request (token refresh) and a custom fetch is used.
    let headerCalls = 0;
    let fetchCalls = 0;
    const client = connectHttpSse(base, {
      headers: async () => {
        headerCalls++;
        return { Authorization: `Bearer ${TOKEN}`, "Content-Type": "text/plain" };
      },
      fetch: (input, init) => {
        fetchCalls++;
        return fetch(input, init);
      },
    });
    const { agents } = await client.getAgents();
    assert.equal(agents.length, 1);

    // Streams carry the same credentials.
    const abort = new AbortController();
    const it = client.watchAgents({ signal: abort.signal })[Symbol.asyncIterator]();
    const first = await it.next();
    assert.equal(first.done, false);
    abort.abort();
    await it.return?.();

    // AAP-level errors still round-trip through the gate unchanged.
    await assert.rejects(client.getSession("missing"), (err: unknown) => {
      assert.ok(err instanceof AapError);
      assert.equal(err.code, "not_found");
      return true;
    });

    assert.ok(headerCalls >= 3);
    assert.equal(fetchCalls, headerCalls);
    await client.close();
  } finally {
    await closeServer(server);
  }
});

test("WebSocket client passes upgrade headers through an auth gate", async () => {
  const agent = new ReferenceAapAgent();
  const server = http.createServer();
  const wss = new WebSocketServer({ noServer: true });
  const frameServers = new Set<MultiplexedFrameServer>();
  server.on("upgrade", (req, socket, head) => {
    if (req.headers.authorization !== `Bearer ${TOKEN}`) {
      socket.end("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      frameServers.add(new MultiplexedFrameServer(createWebSocketFramePeer(ws), agent));
    });
  });
  const port = await listen(server);
  const url = `ws://127.0.0.1:${port}`;

  try {
    await assert.rejects(connectWebSocket(url), (err: unknown) => {
      assert.ok(err instanceof AapError);
      assert.equal(err.code, "unauthenticated");
      assert.equal(err.details?.http_status, 401);
      return true;
    });

    const client = await connectWebSocket(url, {
      headers: { Authorization: `Bearer ${TOKEN}` },
      ws: { handshakeTimeout: 5_000 },
    });
    const { agents } = await client.getAgents();
    assert.equal(agents.length, 1);
    await client.close();
  } finally {
    for (const srv of frameServers) await srv.close();
    wss.close();
    await closeServer(server);
  }
});
