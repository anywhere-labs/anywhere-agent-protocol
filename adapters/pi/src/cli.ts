#!/usr/bin/env node
import { serveStdio } from "@anywhere-labs/aap";

import { PiAgentAdapter } from "./adapter.js";

function parseArgs(argv: string[]): {
  cwd?: string;
  piBin?: string;
  agentDir?: string;
  sessionDir?: string;
  agentId?: string;
  agentTitle?: string;
  piArgs: string[];
} {
  const out: ReturnType<typeof parseArgs> = { piArgs: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "--") {
      out.piArgs.push(...argv.slice(i + 1));
      break;
    }
    if (arg === "--cwd" && argv[i + 1]) out.cwd = argv[++i];
    else if (arg === "--pi-bin" && argv[i + 1]) out.piBin = argv[++i];
    else if (arg === "--agent-dir" && argv[i + 1]) out.agentDir = argv[++i];
    else if (arg === "--session-dir" && argv[i + 1]) out.sessionDir = argv[++i];
    else if (arg === "--agent-id" && argv[i + 1]) out.agentId = argv[++i];
    else if (arg === "--agent-title" && argv[i + 1]) out.agentTitle = argv[++i];
  }
  return out;
}

async function main(): Promise<void> {
  const opts = parseArgs(process.argv.slice(2));
  const adapter = await PiAgentAdapter.connect({
    ...(opts.cwd ? { defaultCwd: opts.cwd } : {}),
    ...(opts.piBin ? { piExecutable: opts.piBin } : {}),
    ...(opts.agentDir ? { agentDir: opts.agentDir } : {}),
    ...(opts.sessionDir ? { sessionDir: opts.sessionDir } : {}),
    ...(opts.agentId ? { agentId: opts.agentId } : {}),
    ...(opts.agentTitle ? { agentTitle: opts.agentTitle } : {}),
    ...(opts.piArgs.length > 0 ? { piArgs: opts.piArgs } : {}),
    onStderr: (line) => process.stderr.write(`[pi] ${line}\n`),
  });

  const server = serveStdio(adapter);
  let shuttingDown = false;
  const shutdown = async (fromSignal: boolean): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    await server.close().catch(() => undefined);
    await adapter.close().catch(() => undefined);
    if (fromSignal) process.exit(0);
  };
  process.on("SIGINT", () => void shutdown(true));
  process.on("SIGTERM", () => void shutdown(true));
  process.stdin.on("end", () => void shutdown(false));
  process.stdin.resume();
}

void main().catch((err) => {
  process.stderr.write(`aap-adapter-pi fatal: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});
