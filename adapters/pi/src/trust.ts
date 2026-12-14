/**
 * Pi Project Trust inspection and atomic persistence (`~/.pi/agent/trust.json`).
 * Mirrors `@earendil-works/pi-coding-agent`'s `trust-manager.ts` rules so AA can surface
 * untrusted `.pi/` and `.agents/skills` project resources as a native AAP Interaction
 * instead of Pi silently skipping them in headless RPC mode.
 */

import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

export type DefaultProjectTrust = "ask" | "always" | "never";
export type ProjectTrustDecision = boolean | null;

const TRUST_REQUIRING_PROJECT_CONFIG_RESOURCES = [
  "settings.json",
  "mcp.json",
  "extensions",
  "skills",
  "prompts",
  "themes",
  "SYSTEM.md",
  "APPEND_SYSTEM.md",
] as const;

export interface ProjectTrustStatus {
  /** True if `cwd` has `.pi/*` or ancestor `.agents/skills` resources gated by project trust. */
  hasProtectedResources: boolean;
  /** Matched protected resource paths (human-readable, relative or absolute). */
  protectedResources: string[];
  /** Explicit saved decision from `trust.json` for `cwd` or nearest ancestor, or `null`. */
  savedDecision: ProjectTrustDecision;
  /** Path key that provided `savedDecision`, if any. */
  savedFromPath: string | null;
  /** Effective `defaultProjectTrust` from global `<agentDir>/settings.json` (default `"ask"`). */
  defaultPolicy: DefaultProjectTrust;
  /** Whether Pi would currently load protected resources without an explicit CLI override. */
  effectiveTrusted: boolean;
  /** True when user approval is pending (`hasProtectedResources && savedDecision === null && defaultPolicy === "ask"`). */
  needsDecision: boolean;
}

function stripBom(text: string): string {
  return text.replace(/^\uFEFF/u, "");
}

export function normalizeTrustPath(target: string): string {
  const resolved = path.resolve(target);
  try {
    return realpathSync(resolved);
  } catch {
    return resolved;
  }
}

function pathsEqual(a: string, b: string): boolean {
  if (process.platform === "win32") {
    return a.toLowerCase() === b.toLowerCase();
  }
  return a === b;
}

export function resolvePiAgentDir(env: NodeJS.ProcessEnv = process.env, homeDir: string = os.homedir()): string {
  const explicit = env.PI_CODING_AGENT_DIR?.trim();
  if (explicit) {
    if (explicit === "~") return homeDir;
    if (explicit.startsWith("~/") || explicit.startsWith("~\\")) {
      return path.join(homeDir, explicit.slice(2));
    }
    return path.resolve(explicit);
  }
  return path.join(homeDir, ".pi", "agent");
}

export function readDefaultProjectTrust(agentDir: string): DefaultProjectTrust {
  try {
    const raw = readFileSync(path.join(agentDir, "settings.json"), "utf8");
    const parsed = JSON.parse(stripBom(raw)) as Record<string, unknown>;
    if (parsed?.defaultProjectTrust === "always" || parsed?.defaultProjectTrust === "never" || parsed?.defaultProjectTrust === "ask") {
      return parsed.defaultProjectTrust;
    }
  } catch {
    // Missing or unreadable settings file falls back to Pi's default `"ask"`.
  }
  return "ask";
}

/**
 * Inspects `cwd` for project-local resources gated by Pi's project trust policy:
 * - Any protected entry under `<cwd>/.pi/`
 * - `.agents/skills` in `<cwd>` or an ancestor directory (excluding global `~/.agents/skills`)
 */
export function listTrustRequiringProjectResources(
  cwd: string,
  homeDir: string = os.homedir(),
): string[] {
  const found: string[] = [];
  const normalizedCwd = normalizeTrustPath(cwd);
  const piDir = path.join(normalizedCwd, ".pi");
  for (const name of TRUST_REQUIRING_PROJECT_CONFIG_RESOURCES) {
    const candidate = path.join(piDir, name);
    if (existsSync(candidate)) {
      found.push(`.pi/${name}`);
    }
  }

  const globalAgentsSkills = normalizeTrustPath(path.join(homeDir, ".agents", "skills"));
  let current = normalizedCwd;
  while (true) {
    const candidate = path.join(current, ".agents", "skills");
    if (existsSync(candidate)) {
      const normalizedCandidate = normalizeTrustPath(candidate);
      if (!pathsEqual(normalizedCandidate, globalAgentsSkills)) {
        found.push(current === normalizedCwd ? ".agents/skills" : candidate);
      }
    }
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }

  return found;
}

function readTrustFile(trustPath: string): Record<string, boolean> {
  try {
    if (!existsSync(trustPath)) return {};
    const raw = readFileSync(trustPath, "utf8");
    const parsed = JSON.parse(stripBom(raw)) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: Record<string, boolean> = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof v === "boolean") out[k] = v;
    }
    return out;
  } catch {
    return {};
  }
}

function findNearestTrustEntry(
  data: Record<string, boolean>,
  cwd: string,
): { path: string; decision: boolean } | null {
  let current = normalizeTrustPath(cwd);
  while (true) {
    for (const [key, value] of Object.entries(data)) {
      if (pathsEqual(normalizeTrustPath(key), current)) {
        return { path: key, decision: value };
      }
    }
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return null;
}

export function inspectProjectTrust(
  cwd: string,
  agentDir: string,
  homeDir: string = os.homedir(),
): ProjectTrustStatus {
  const protectedResources = listTrustRequiringProjectResources(cwd, homeDir);
  const hasProtectedResources = protectedResources.length > 0;
  const trustPath = path.join(agentDir, "trust.json");
  const data = readTrustFile(trustPath);
  const nearest = findNearestTrustEntry(data, cwd);
  const defaultPolicy = readDefaultProjectTrust(agentDir);

  if (!hasProtectedResources) {
    return {
      hasProtectedResources: false,
      protectedResources: [],
      savedDecision: nearest?.decision ?? null,
      savedFromPath: nearest?.path ?? null,
      defaultPolicy,
      effectiveTrusted: nearest?.decision ?? true,
      needsDecision: false,
    };
  }

  if (nearest !== null) {
    return {
      hasProtectedResources: true,
      protectedResources,
      savedDecision: nearest.decision,
      savedFromPath: nearest.path,
      defaultPolicy,
      effectiveTrusted: nearest.decision,
      needsDecision: false,
    };
  }

  return {
    hasProtectedResources: true,
    protectedResources,
    savedDecision: null,
    savedFromPath: null,
    defaultPolicy,
    effectiveTrusted: defaultPolicy === "always",
    needsDecision: defaultPolicy === "ask",
  };
}

/**
 * Atomically writes or clears a saved project trust decision in `<agentDir>/trust.json`.
 */
export function saveProjectTrustDecision(
  cwd: string,
  agentDir: string,
  decision: ProjectTrustDecision,
): void {
  const trustPath = path.join(agentDir, "trust.json");
  const normalized = normalizeTrustPath(cwd);
  const data = readTrustFile(trustPath);

  for (const key of Object.keys(data)) {
    if (pathsEqual(normalizeTrustPath(key), normalized)) {
      delete data[key];
    }
  }
  if (decision !== null) {
    data[normalized] = decision;
  }

  mkdirSync(agentDir, { recursive: true });
  const tmpPath = `${trustPath}.${process.pid}.${Date.now()}.tmp`;
  try {
    writeFileSync(tmpPath, `${JSON.stringify(data, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
    renameSync(tmpPath, trustPath);
  } catch (err) {
    try {
      unlinkSync(tmpPath);
    } catch {
      // ignore cleanup failure
    }
    throw err;
  }
}
