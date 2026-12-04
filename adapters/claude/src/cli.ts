#!/usr/bin/env node
import { serveStdio } from "@anywhere-labs/aap";

import { ClaudeAgentAdapter, type ClaudeAdapterOptions } from "./adapter.js";

const USAGE = "Usage: aap-adapter-claude [--cwd <dir>] [--claude-bin <path>] [--agent-id <id>] [--agent-title <title>]";

function parseArgs(argv: string[]): { options: ClaudeAdapterOptions; help: boolean } {
  const options: ClaudeAdapterOptions = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "--help" || arg === "-h") return { options, help: true };
    const value = (): string => {
      const v = argv[i + 1];
      if (v === undefined) throw new Error(`${arg} requires a value`);
      i += 1;
      return v;
    };
    switch (arg) {
      case "--cwd":
        options.defaultCwd = value();
        break;
      case "--claude-bin":
        options.claudeExecutable = value();
        break;
      case "--agent-id":
        options.agentId = value();
        break;
      case "--agent-title":
        options.agentTitle = value();
        break;
      default:
        throw new Error(`Unknown option: ${arg}`);
    }
  }
  return { options, help: false };
}

async function main(): Promise<void> {
  let parsed: ReturnType<typeof parseArgs>;
  try {
    parsed = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`aap-adapter-claude: ${err instanceof Error ? err.message : String(err)}`);
    console.error(USAGE);
    process.exitCode = 2;
    return;
  }
  if (parsed.help) {
    console.log(USAGE);
    return;
  }

  const adapter = await ClaudeAgentAdapter.connect({
    onStderr: (line) => console.error(`[claude] ${line}`),
    ...parsed.options,
  });
  const server = serveStdio(adapter);

  let shuttingDown = false;
  const shutdown = async (fromSignal: boolean): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    try {
      await server.close();
    } catch (err) {
      console.error(`aap-adapter-claude: server close failed: ${String(err)}`);
    }
    try {
      await adapter.close();
    } catch (err) {
      console.error(`aap-adapter-claude: adapter close failed: ${String(err)}`);
    }
    if (fromSignal) process.exit(0);
  };

  process.on("SIGINT", () => void shutdown(true));
  process.on("SIGTERM", () => void shutdown(true));
  process.stdin.on("end", () => void shutdown(false));
  process.stdin.resume();
}

main().catch((err: unknown) => {
  console.error(`aap-adapter-claude: failed to start: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`);
  process.exit(1);
});
