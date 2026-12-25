import { readFileSync } from "node:fs";
import { join } from "node:path";
import { AapError, type Selection } from "@anywhere-labs/aap";
import { DEFAULT_AGY_MODES } from "../mapper.js";
import type { AgyPermissionPreset } from "../store.js";
import type { Backend, Payload } from "./connect.js";

const UNSPECIFIED_PRESET = "AGENT_PERMISSION_PRESET_UNSPECIFIED";

// Ordered strictly from most restrictive to most permissive.
const presets = {
  "request-review": "AGENT_PERMISSION_PRESET_REQUEST_REVIEW",
  default: "AGENT_PERMISSION_PRESET_DEFAULT",
  auto: "AGENT_PERMISSION_PRESET_AUTO",
  turbo: "AGENT_PERMISSION_PRESET_TURBO",
} as const;
const keys = Object.keys(presets) as AgyPermissionPreset[];

export function nativePreset(
  value?: string,
  fallback: AgyPermissionPreset = "default",
): AgyPermissionPreset | undefined {
  if (!value || value === UNSPECIFIED_PRESET) return fallback;
  return keys.find(key => presets[key] === value);
}

export function readConfigPermissionPreset(
  geminiDir?: string,
  configDir = "config",
): AgyPermissionPreset | undefined {
  if (!geminiDir) return undefined;
  try {
    const raw = JSON.parse(readFileSync(join(geminiDir, configDir, "config.json"), "utf8")) as {
      userSettings?: { permissionPreset?: unknown };
    };
    const preset = raw?.userSettings?.permissionPreset;
    if (typeof preset !== "string" || !preset || preset === UNSPECIFIED_PRESET) return undefined;
    return nativePreset(preset);
  } catch {
    return undefined;
  }
}

export async function readGlobalMode(
  server: Backend,
  options?: { geminiDir?: string; configDir?: string; signal?: AbortSignal },
): Promise<AgyPermissionPreset> {
  if (server.supportsPermissionSettings !== false) {
    try {
      const res = await server.call("GetPermissionSettings", {}, options?.signal);
      const raw = res?.globalPreset;
      if (typeof raw === "string" && raw && raw !== UNSPECIFIED_PRESET) {
        const mapped = nativePreset(raw);
        if (mapped) return mapped;
      }
    } catch {
      options?.signal?.throwIfAborted();
    }
  }
  return readConfigPermissionPreset(options?.geminiDir, options?.configDir) ?? "default";
}

export function allowedModes(policy: Payload): AgyPermissionPreset[] {
  const controls = policy.agentControls;
  if (controls?.permissionPresetLocked || controls?.permissionPresetFrozen) return [];
  if (!policy.adminControlsApplicable && !controls?.maxPermissionPreset) return [...keys];
  const rawMax = controls?.maxPermissionPreset;
  const max = typeof rawMax === "string" && rawMax && rawMax !== UNSPECIFIED_PRESET
    ? nativePreset(rawMax)
    : undefined;
  return max ? keys.slice(0, keys.indexOf(max) + 1) : ["request-review", "default"];
}

export function modeSelection(value: AgyPermissionPreset, allowed: AgyPermissionPreset[]): Selection {
  if (!allowed.includes(value)) value = allowed.includes("default") ? "default" : allowed[0] ?? "default";
  const matched = DEFAULT_AGY_MODES.find(option => option.value === value);
  return {
    id: "mode",
    kind: "single",
    label: "Local Permissions",
    placement: "primary",
    role: "mode",
    value,
    ...(matched?.tone ? { tone: matched.tone } : {}),
    options: DEFAULT_AGY_MODES
      .filter(option => allowed.includes(option.value))
      .map(option => ({
        value: option.value,
        label: option.label,
        description: option.description,
        ...(option.tone ? { tone: option.tone } : {}),
      })),
  };
}

export async function policyFor(server: Backend, signal?: AbortSignal) {
  if (server.supportsPolicy === false) return [];
  try { return allowedModes(await server.call("FetchAdminControls", {}, signal)); }
  catch { signal?.throwIfAborted(); return []; }
}

export async function readModes(
  server: Backend,
  signal?: AbortSignal,
  fallback: AgyPermissionPreset = "default",
): Promise<Map<string, AgyPermissionPreset>> {
  const rows = await server.call("GetAllCascadeTrajectories", {}, signal);
  const out = new Map<string, AgyPermissionPreset>();
  for (const [id, row] of Object.entries<Payload>(rows.trajectorySummaries ?? {})) {
    const mode = nativePreset(row?.annotations?.permissionPreset, fallback);
    if (mode) out.set(id, mode);
  }
  return out;
}

export async function readMode(
  server: Backend,
  id: string,
  signal?: AbortSignal,
  fallback: AgyPermissionPreset = "default",
) {
  const rows = await server.call("GetAllCascadeTrajectories", {}, signal);
  const row = rows.trajectorySummaries?.[id];
  return row ? nativePreset(row.annotations?.permissionPreset, fallback) : undefined;
}

export async function changeMode(
  server: Backend,
  id: string,
  value: AgyPermissionPreset,
  signal?: AbortSignal,
  fallback: AgyPermissionPreset = "default",
) {
  const allowed = await policyFor(server, signal);
  if (!allowed.includes(value)) throw new AapError("unsupported_capability", "Permission preset unavailable under host policy");
  await server.call("UpdateConversationAnnotations", {
    cascadeId: id, annotations: { permissionPreset: presets[value] }, mergeAnnotations: true,
  }, signal);
  if (await readMode(server, id, signal, fallback) !== value) {
    throw new AapError("busy", "Antigravity did not confirm the permission change");
  }
  return allowed;
}

export async function resetMode(
  server: Backend,
  id: string,
  signal?: AbortSignal,
  fallback: AgyPermissionPreset = "default",
): Promise<AgyPermissionPreset> {
  await server.call("UpdateConversationAnnotations", {
    cascadeId: id, annotations: { permissionPreset: UNSPECIFIED_PRESET }, mergeAnnotations: true,
  }, signal);
  const effective = await readMode(server, id, signal, fallback);
  if (effective !== fallback) {
    throw new AapError("busy", "Antigravity did not confirm resetting the permission override");
  }
  return effective;
}
