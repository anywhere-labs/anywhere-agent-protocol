import { execFile } from "node:child_process";

import { AapError } from "@anywhere-labs/aap";
import { resolveWindowsSpawnCommand } from "@anywhere-labs/aap/adapters";

import { sanitizeChildEnv } from "./jsonrpc.js";
import type { AgyCustomAgentEntry, AgyModelEntry, AgyModelFamily, AgyUsageReport } from "./types.js";

export interface AgyCliRunner {
  listModels(signal?: AbortSignal): Promise<AgyModelEntry[]>;
  listAgents(signal?: AbortSignal): Promise<AgyCustomAgentEntry[]>;
  cleanConversation(sessionId: string, signal?: AbortSignal): Promise<{ notice: string }>;
  compactConversationDb(
    sessionId: string,
    mode: "compact" | "undo" | "delete-backups",
    signal?: AbortSignal,
  ): Promise<{ notice: string }>;
  readUsage(signal?: AbortSignal): Promise<AgyUsageReport>;
}

const ANSI_ESCAPE_RE = /\u001b\[[0-9;?]*[ -/]*[@-~]/gu;
const THOUGHT_LEVEL_ORDER = ["low", "medium", "high", "xhigh", "max"] as const;
const THOUGHT_SUFFIX_RE = /^(.*?)-(low|medium|high|xhigh|max)$/u;
const DISPLAY_LEVEL_SUFFIX_RE = /\s*\((Low|Medium|High|XHigh|Extra|Max)\)\s*$/iu;

export function stripTerminalNoise(raw: string): string {
  // Collapse carriage-return spinner frames by keeping only text after the last \r on each line.
  return raw
    .replace(ANSI_ESCAPE_RE, "")
    .split("\n")
    .map((line) => {
      const idx = line.lastIndexOf("\r");
      return idx >= 0 ? line.slice(idx + 1) : line;
    })
    .join("\n");
}

export function parseAgyModelsOutput(raw: string): AgyModelEntry[] {
  const cleaned = stripTerminalNoise(raw);
  const out: AgyModelEntry[] = [];
  const seen = new Set<string>();
  for (const line of cleaned.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (/^(fetching|loading|available models|usage:)/iu.test(trimmed)) continue;
    // Current CLIs separate the slug from its display name with a single tab (`id\tName`); older
    // column-aligned builds used runs of spaces, so accept either or parsing silently yields nothing.
    const match = /^([A-Za-z0-9][A-Za-z0-9._:/-]{1,120})(?:\t+|\s{2,})(.+)$/u.exec(trimmed);
    if (!match) continue;
    const modelId = match[1]!.trim();
    const displayName = match[2]!.trim();
    if (!modelId || !displayName || seen.has(modelId)) continue;
    seen.add(modelId);
    out.push({ modelId, displayName });
  }
  return out;
}

/**
 * Groups concrete `agy models` slugs (e.g. `gemini-4-neon-high`, `claude-sonnet-5-5-medium`,
 * `gemini-pro-orchestrator`) into the exact model family + per-family `thought_level` options
 * that `agy acp` exposes in `configOptions`.
 */
export function groupAgyModelFamilies(entries: readonly AgyModelEntry[]): AgyModelFamily[] {
  const families = new Map<string, { name: string; levels: Set<string>; defaultLevel?: string }>();
  const order: string[] = [];

  for (const entry of entries) {
    const suffixMatch = THOUGHT_SUFFIX_RE.exec(entry.modelId);
    if (suffixMatch) {
      const familyId = suffixMatch[1]!;
      const level = suffixMatch[2]!;
      const familyName = entry.displayName.replace(DISPLAY_LEVEL_SUFFIX_RE, "").trim() || familyId;
      let existing = families.get(familyId);
      if (!existing) {
        existing = { name: familyName, levels: new Set<string>(), defaultLevel: level };
        families.set(familyId, existing);
        order.push(familyId);
      }
      existing.levels.add(level);
    } else {
      if (!families.has(entry.modelId)) {
        families.set(entry.modelId, { name: entry.displayName, levels: new Set<string>() });
        order.push(entry.modelId);
      }
    }
  }

  return order.map((id) => {
    const fam = families.get(id)!;
    const sortedLevels = [...fam.levels].sort((a, b) => {
      const ai = THOUGHT_LEVEL_ORDER.indexOf(a as (typeof THOUGHT_LEVEL_ORDER)[number]);
      const bi = THOUGHT_LEVEL_ORDER.indexOf(b as (typeof THOUGHT_LEVEL_ORDER)[number]);
      return (ai === -1 ? 99 : ai) - (bi === -1 ? 99 : bi);
    });
    const preferredDefault =
      fam.defaultLevel && sortedLevels.includes(fam.defaultLevel)
        ? fam.defaultLevel
        : sortedLevels.includes("medium")
          ? "medium"
          : sortedLevels[0];
    return {
      id,
      name: fam.name,
      thoughtLevels: sortedLevels,
      ...(preferredDefault ? { defaultThoughtLevel: preferredDefault } : {}),
    };
  });
}

export function parseAgyAgentsOutput(raw: string): AgyCustomAgentEntry[] {
  const cleaned = stripTerminalNoise(raw);
  const out: AgyCustomAgentEntry[] = [];
  const seen = new Set<string>();
  for (const line of cleaned.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (/^(no agents|available agents|fetching|usage:|id\s+name)/iu.test(trimmed)) continue;
    const match = /^([A-Za-z0-9][A-Za-z0-9._:/-]{0,120})(?:(?:\t+|\s{2,})(.+))?$/u.exec(trimmed);
    if (!match) continue;
    const id = match[1]!.trim();
    const rest = match[2]?.trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push({
      id,
      name: rest || id,
      ...(rest && rest !== id ? { description: rest } : {}),
    });
  }
  return out;
}

function runExecFile(
  command: string,
  args: readonly string[],
  options: { env?: NodeJS.ProcessEnv; cwd?: string; timeoutMs?: number; signal?: AbortSignal },
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    if (options.signal?.aborted) {
      reject(new AapError("cancelled", `agy ${args[0] ?? ""} aborted`));
      return;
    }
    const env = sanitizeChildEnv(process.env, options.env);
    const resolved = resolveWindowsSpawnCommand(command, args, { env });
    execFile(
      resolved.command,
      resolved.args,
      {
        cwd: options.cwd,
        env,
        timeout: options.timeoutMs ?? 20_000,
        maxBuffer: 4 * 1024 * 1024,
        signal: options.signal,
        windowsHide: true,
        ...(resolved.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
      },
      (err, stdout, stderr) => {
        if (err) {
          const outText = stripTerminalNoise(`${stdout ?? ""}\n${stderr ?? ""}`).trim();
          const detail = outText || err.message;
          if ((err as NodeJS.ErrnoException).code === "ABORT_ERR" || options.signal?.aborted) {
            reject(new AapError("cancelled", detail, { cause: err }));
            return;
          }
          reject(new Error(detail, { cause: err }));
          return;
        }
        resolve({ stdout: stdout ?? "", stderr: stderr ?? "" });
      },
    );
  });
}

export function createProcessAgyCliRunner(
  agyCommand: string,
  options?: { cwd?: string; env?: NodeJS.ProcessEnv; timeoutMs?: number },
): AgyCliRunner {
  const base = { cwd: options?.cwd, env: options?.env, timeoutMs: options?.timeoutMs ?? 20_000 };

  return {
    async listModels(signal?: AbortSignal): Promise<AgyModelEntry[]> {
      const { stdout, stderr } = await runExecFile(agyCommand, ["models"], { ...base, signal });
      return parseAgyModelsOutput(`${stdout}\n${stderr}`);
    },

    async listAgents(signal?: AbortSignal): Promise<AgyCustomAgentEntry[]> {
      const { stdout, stderr } = await runExecFile(agyCommand, ["agents"], { ...base, signal });
      return parseAgyAgentsOutput(`${stdout}\n${stderr}`);
    },

    async cleanConversation(sessionId: string, signal?: AbortSignal): Promise<{ notice: string }> {
      let stdout = "";
      let stderr = "";
      try {
        const res = await runExecFile(agyCommand, ["conversations", "clean", "--yes", sessionId], {
          ...base,
          signal,
        });
        stdout = res.stdout;
        stderr = res.stderr;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        const lower = msg.toLowerCase();
        if (lower.includes("active") || lower.includes("open in another") || lower.includes("in use")) {
          throw new AapError("busy", msg, { retryable: true, cause: err });
        }
        if (lower.includes("not found") || lower.includes("no saved conversation") || lower.includes("no matching")) {
          throw new AapError("not_found", msg, { retryable: false, cause: err });
        }
        throw new AapError("internal", msg, { retryable: true, cause: err });
      }
      const combined = stripTerminalNoise(`${stdout}\n${stderr}`).trim();
      const lower = combined.toLowerCase();
      if (
        (lower.includes("skipped") && lower.includes("active")) ||
        lower.includes("currently open in another")
      ) {
        throw new AapError("busy", combined || `Conversation ${sessionId} is active in another Antigravity process`, {
          retryable: true,
        });
      }
      if (lower.includes("no saved conversation") || lower.includes("matched 0 ")) {
        throw new AapError("not_found", combined || `Conversation not found: ${sessionId}`);
      }
      return { notice: combined || `Deleted conversation ${sessionId}` };
    },

    async compactConversationDb(
      sessionId: string,
      mode: "compact" | "undo" | "delete-backups",
      signal?: AbortSignal,
    ): Promise<{ notice: string }> {
      const args = ["conversations", "compact", "--yes"];
      if (mode === "undo") args.push("--undo");
      else if (mode === "delete-backups") args.push("--delete-backups");
      args.push(sessionId);

      try {
        const { stdout, stderr } = await runExecFile(agyCommand, args, { ...base, signal, timeoutMs: 60_000 });
        const combined = stripTerminalNoise(`${stdout}\n${stderr}`).trim();
        const lower = combined.toLowerCase();
        if (lower.includes("skipped") && (lower.includes("active") || lower.includes("open in another"))) {
          throw new AapError("busy", combined, { retryable: true });
        }
        return { notice: combined || `Conversation ${mode} completed.` };
      } catch (err) {
        if (err instanceof AapError) throw err;
        const msg = err instanceof Error ? err.message : String(err);
        const lower = msg.toLowerCase();
        if (lower.includes("active") || lower.includes("open in another") || lower.includes("in use")) {
          throw new AapError("busy", msg, { retryable: true, cause: err });
        }
        if (lower.includes("not found") || lower.includes("no backup")) {
          throw new AapError("not_found", msg, { retryable: false, cause: err });
        }
        throw new AapError("internal", msg, { retryable: true, cause: err });
      }
    },

    async readUsage(signal?: AbortSignal): Promise<AgyUsageReport> {
      const { stdout, stderr } = await runExecFile(agyCommand, ["usage", "--json"], { ...base, signal });
      const cleaned = stripTerminalNoise(stdout).trim();
      const jsonStart = cleaned.indexOf("{");
      if (jsonStart === -1) {
        throw new AapError("internal", stripTerminalNoise(stderr).trim() || "agy usage --json returned no JSON");
      }
      return JSON.parse(cleaned.slice(jsonStart)) as AgyUsageReport;
    },
  };
}
