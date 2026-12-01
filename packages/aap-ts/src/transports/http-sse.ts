import * as http from "node:http";

import { AapError, type RpcErrorShape } from "../errors.js";
import {
  AAP_METHODS,
  AapClient,
  dispatchStream,
  dispatchUnary,
  type AapHandler,
  type AapTransportClient,
  type CallOptions,
} from "../protocol.js";

const STREAM_METHODS = new Set<string>([
  AAP_METHODS.WATCH_AGENTS,
  AAP_METHODS.WATCH_SESSIONS,
  AAP_METHODS.WATCH_SESSION,
  AAP_METHODS.WATCH_SLOT,
]);

function httpStatusForError(code: RpcErrorShape["code"]): number {
  switch (code) {
    case "invalid_argument":
      return 400;
    case "unauthenticated":
      return 401;
    case "not_found":
      return 404;
    case "epoch_mismatch":
    case "interaction_closed":
    case "busy":
      return 409;
    case "payload_too_large":
      return 413;
    case "unsupported_capability":
      return 422;
    case "cancelled":
      return 499;
    default:
      return 500;
  }
}

async function readJsonBody(req: http.IncomingMessage, maxBytes = 4 * 1024 * 1024): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > maxBytes) {
      throw new AapError("payload_too_large", `HTTP request body exceeds ${maxBytes} bytes`);
    }
    chunks.push(buf);
  }
  if (total === 0) return {};
  const raw = Buffer.concat(chunks).toString("utf8");
  const parsed = JSON.parse(raw) as unknown;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new AapError("invalid_argument", "Request body must be a JSON object");
  }
  return parsed as Record<string, unknown>;
}

export function createHttpSseListener(
  handler: AapHandler,
  options: { basePath?: string; heartbeatIntervalMs?: number } = {},
): http.RequestListener {
  const prefix = (options.basePath ?? "/v0.1").replace(/\/+$/, "");
  const heartbeatMs = options.heartbeatIntervalMs ?? 15_000;

  return (req, res) => {
    void (async () => {
      if (req.method !== "POST" || !req.url) {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: new AapError("not_found", "Not found").toJSON() }));
        return;
      }

      const urlObj = new URL(req.url, "http://localhost");
      if (!urlObj.pathname.startsWith(`${prefix}/`)) {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: new AapError("not_found", "Invalid base path").toJSON() }));
        return;
      }

      const method = decodeURIComponent(urlObj.pathname.slice(prefix.length + 1));
      const ac = new AbortController();
      const onDisconnect = () => ac.abort();
      req.on("aborted", onDisconnect);
      res.on("close", () => {
        if (!res.writableEnded) ac.abort();
      });

      let params: Record<string, unknown>;
      try {
        params = await readJsonBody(req);
      } catch (err) {
        const aapErr = AapError.fromUnknown(err);
        res.writeHead(httpStatusForError(aapErr.code), { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: aapErr.toJSON() }));
        return;
      }

      if (STREAM_METHODS.has(method)) {
        res.writeHead(200, {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-cache, no-transform",
          Connection: "keep-alive",
          "X-Accel-Buffering": "no",
        });
        res.flushHeaders();

        // Mandatory periodic comment heartbeat so reverse proxies surface client disconnects promptly
        const hb = setInterval(() => {
          if (ac.signal.aborted || res.writableEnded || res.destroyed) return;
          res.write(": ping\n\n", (err) => {
            if (err) ac.abort();
          });
        }, heartbeatMs);
        hb.unref();

        try {
          for await (const ev of dispatchStream(handler, method, params, { signal: ac.signal })) {
            if (ac.signal.aborted || res.destroyed) break;
            const canContinue = res.write(`data: ${JSON.stringify(ev)}\n\n`);
            if (!canContinue && !ac.signal.aborted) {
              await new Promise<void>((resolve) => {
                const onDrain = () => {
                  ac.signal.removeEventListener("abort", onAbort);
                  resolve();
                };
                const onAbort = () => {
                  res.off("drain", onDrain);
                  resolve();
                };
                res.once("drain", onDrain);
                ac.signal.addEventListener("abort", onAbort, { once: true });
              });
            }
          }
        } catch (err) {
          if (!ac.signal.aborted && !res.destroyed) {
            const aapErr = AapError.fromUnknown(err);
            res.write(`event: error\ndata: ${JSON.stringify(aapErr.toJSON())}\n\n`);
          }
        } finally {
          clearInterval(hb);
          if (!res.writableEnded && !res.destroyed) {
            res.end();
          }
        }
        return;
      }

      try {
        const result = await dispatchUnary(handler, method, params, { signal: ac.signal });
        if (!res.writableEnded) {
          res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
          res.end(JSON.stringify({ ok: true, result }));
        }
      } catch (err) {
        if (!res.writableEnded) {
          const aapErr = AapError.fromUnknown(err);
          res.writeHead(httpStatusForError(aapErr.code), { "Content-Type": "application/json; charset=utf-8" });
          res.end(JSON.stringify({ ok: false, error: aapErr.toJSON() }));
        }
      }
    })();
  };
}

export interface AapHttpServerHandle {
  readonly port: number;
  readonly baseUrl: string;
  close(): Promise<void>;
}

export async function serveHttpSse(
  handler: AapHandler,
  options: { host?: string; port?: number; basePath?: string; heartbeatIntervalMs?: number } = {},
): Promise<AapHttpServerHandle> {
  const host = options.host ?? "127.0.0.1";
  const basePath = (options.basePath ?? "/v0.1").replace(/\/+$/, "");
  const server = http.createServer(createHttpSseListener(handler, options));

  await new Promise<void>((resolve, reject) => {
    server.once("listening", () => resolve());
    server.once("error", reject);
    server.listen(options.port ?? 0, host);
  });

  const addr = server.address();
  const actualPort = typeof addr === "object" && addr ? addr.port : (options.port ?? 0);

  return {
    port: actualPort,
    baseUrl: `http://${host}:${actualPort}${basePath}`,
    async close() {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

export function connectHttpSse(baseUrl: string): AapClient {
  const normalizedBase = baseUrl.replace(/\/+$/, "");
  const activeControllers = new Set<AbortController>();

  const transport: AapTransportClient = {
    async unary<TRes>(method: string, params: Record<string, unknown>, options?: CallOptions): Promise<TRes> {
      const ac = new AbortController();
      activeControllers.add(ac);
      const onCallerAbort = () => ac.abort();
      options?.signal?.addEventListener("abort", onCallerAbort, { once: true });

      try {
        const res = await fetch(`${normalizedBase}/${encodeURIComponent(method)}`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(params),
          signal: ac.signal,
        });
        const body = (await res.json()) as { ok: true; result: TRes } | { ok: false; error: RpcErrorShape };
        if (!body.ok) {
          throw AapError.fromShape(body.error);
        }
        return body.result;
      } catch (err) {
        if (options?.signal?.aborted) {
          throw new AapError("cancelled", "HTTP request cancelled by caller");
        }
        throw AapError.fromUnknown(err);
      } finally {
        activeControllers.delete(ac);
        options?.signal?.removeEventListener("abort", onCallerAbort);
      }
    },

    stream<TEv>(method: string, params: Record<string, unknown>, options?: CallOptions): AsyncIterable<TEv> {
      return {
        async *[Symbol.asyncIterator](): AsyncGenerator<TEv> {
          const ac = new AbortController();
          activeControllers.add(ac);
          const onCallerAbort = () => ac.abort();
          if (options?.signal) {
            if (options.signal.aborted) {
              activeControllers.delete(ac);
              return;
            }
            options.signal.addEventListener("abort", onCallerAbort, { once: true });
          }

          try {
            const res = await fetch(`${normalizedBase}/${encodeURIComponent(method)}`, {
              method: "POST",
              headers: {
                "Content-Type": "application/json",
                Accept: "text/event-stream",
              },
              body: JSON.stringify(params),
              signal: ac.signal,
            });
            if (!res.ok) {
              const errBody = (await res.json()) as { ok: false; error: RpcErrorShape };
              throw AapError.fromShape(errBody.error);
            }
            if (!res.body) return;

            const reader = res.body.getReader();
            const decoder = new TextDecoder();
            let buf = "";

            try {
              while (true) {
                const { value, done } = await reader.read();
                if (done) break;
                buf += decoder.decode(value, { stream: true });

                let sepIdx: number;
                while ((sepIdx = buf.indexOf("\n\n")) !== -1) {
                  const rawBlock = buf.slice(0, sepIdx);
                  buf = buf.slice(sepIdx + 2);

                  let eventType = "message";
                  const dataLines: string[] = [];
                  for (const line of rawBlock.split("\n")) {
                    if (line.startsWith(":")) continue; // Heartbeat comment `: ping`
                    if (line.startsWith("event:")) {
                      eventType = line.slice(6).trim();
                    } else if (line.startsWith("data:")) {
                      dataLines.push(line.slice(5).trimStart());
                    }
                  }
                  if (dataLines.length === 0) continue;
                  const payload = JSON.parse(dataLines.join("\n")) as unknown;
                  if (eventType === "error") {
                    throw AapError.fromShape(payload as RpcErrorShape);
                  }
                  yield payload as TEv;
                }
              }
            } finally {
              await reader.cancel().catch(() => undefined);
            }
          } catch (err) {
            if (ac.signal.aborted || options?.signal?.aborted) {
              return;
            }
            throw AapError.fromUnknown(err);
          } finally {
            activeControllers.delete(ac);
            options?.signal?.removeEventListener("abort", onCallerAbort);
          }
        },
      };
    },

    async close(): Promise<void> {
      for (const ac of activeControllers) ac.abort();
      activeControllers.clear();
    },
  };

  return new AapClient(transport);
}
