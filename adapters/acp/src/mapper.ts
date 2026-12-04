import * as fs from "node:fs/promises";
import * as path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  AapError,
  cap,
  type AuthMethod,
  type ChecklistEntry,
  type Command,
  type CommandInvocation,
  type ContentPart,
  type DomainError,
  type FormField,
  type Interaction,
  type InteractionAction,
  type Selection,
  type SelectionOption,
  type SessionCapabilities,
  type Tone,
  type ToolItem,
  type ToolKind,
  type ToolStatus,
} from "@anywhere-labs/aap";

import type {
  AcpAuthMethod,
  AcpAvailableCommand,
  AcpConfigSelectGroup,
  AcpConfigSelectOption,
  AcpContentBlock,
  AcpElicitationParams,
  AcpPlanEntry,
  AcpRequestPermissionParams,
  AcpSessionConfigOption,
  AcpSessionModeState,
  AcpToolCall,
} from "./acp-types.js";
import { JsonRpcRemoteError } from "./jsonrpc.js";

const VALID_TOOL_KINDS = new Set<ToolKind>([
  "read",
  "edit",
  "write",
  "delete",
  "execute",
  "search",
  "fetch",
  "mcp",
  "other",
]);

export function mapAcpToolKind(kind?: string | null): ToolKind {
  if (!kind) return "other";
  if (VALID_TOOL_KINDS.has(kind as ToolKind)) return kind as ToolKind;
  if (kind === "move") return "write";
  return "other";
}

export function mapAcpToolStatus(status?: string | null): ToolStatus {
  if (status === "pending" || status === "in_progress" || status === "completed" || status === "failed") {
    return status;
  }
  return "in_progress";
}

/**
 * Converts AAP ContentParts (strictly FS `path`, zero Base64) into ACP ContentBlocks.
 * If the underlying ACP agent requires inline image/audio bytes and does not accept `resource_link`,
 * the local adapter reads `part.path` from disk on the agent host without ever exposing Base64 over AAP.
 */
export async function aapPartsToAcpPrompt(
  parts: readonly ContentPart[],
  command: CommandInvocation | undefined,
  options: { inlineImageBytes?: boolean; inlineAudioBytes?: boolean } = {},
): Promise<AcpContentBlock[]> {
  const blocks: AcpContentBlock[] = [];

  if (command) {
    const cmdLine = command.args ? `/${command.name} ${command.args}` : `/${command.name}`;
    blocks.push({ type: "text", text: cmdLine });
  }

  for (const part of parts) {
    switch (part.type) {
      case "text":
        blocks.push({ type: "text", text: part.text });
        break;
      case "snippet":
        blocks.push({
          type: "resource",
          resource: {
            uri: part.source_path ? pathToFileURL(path.resolve(part.source_path)).href : "snippet://selection",
            text: part.text,
          },
        });
        break;
      case "file_ref": {
        const resolved = path.resolve(part.path);
        const lineSuffix =
          part.start_line !== undefined
            ? `#L${part.start_line}${part.end_line !== undefined ? `-${part.end_line}` : ""}`
            : "";
        blocks.push({
          type: "resource_link",
          uri: `${pathToFileURL(resolved).href}${lineSuffix}`,
          name: part.label ?? path.basename(resolved),
        });
        break;
      }
      case "attachment": {
        const resolved = path.resolve(part.path);
        const mime = part.media_type ?? "application/octet-stream";
        if (options.inlineImageBytes && mime.startsWith("image/")) {
          const buf = await fs.readFile(resolved);
          blocks.push({
            type: "image",
            mimeType: mime,
            data: buf.toString("base64"),
            uri: pathToFileURL(resolved).href,
          });
        } else if (options.inlineAudioBytes && mime.startsWith("audio/")) {
          const buf = await fs.readFile(resolved);
          blocks.push({
            type: "audio",
            mimeType: mime,
            data: buf.toString("base64"),
          });
        } else {
          blocks.push({
            type: "resource_link",
            uri: pathToFileURL(resolved).href,
            name: part.name ?? path.basename(resolved),
            mimeType: mime,
            ...(part.size_bytes !== undefined ? { size: part.size_bytes } : {}),
          });
        }
        break;
      }
    }
  }

  return blocks;
}

/**
 * Maps an inbound ACP ContentBlock into an AAP ContentPart (never emitting Base64).
 */
export function acpBlockToAapPart(block: AcpContentBlock): ContentPart | null {
  switch (block.type) {
    case "text":
      return { type: "text", text: block.text };
    case "resource_link": {
      let fsPath = block.uri;
      if (block.uri.startsWith("file://")) {
        try {
          fsPath = fileURLToPath(new URL(block.uri.split("#")[0]!));
        } catch {
          fsPath = block.uri;
        }
      }
      return {
        type: "file_ref",
        path: fsPath,
        ...(block.name || block.title ? { label: block.title ?? block.name } : {}),
      };
    }
    case "resource":
      if (typeof block.resource.text === "string") {
        return {
          type: "snippet",
          text: block.resource.text,
          ...(block.resource.uri ? { source_path: block.resource.uri } : {}),
        };
      }
      return null;
    case "image":
    case "audio":
      if (block.type === "image" && block.uri) {
        let fsPath = block.uri;
        if (block.uri.startsWith("file://")) {
          try {
            fsPath = fileURLToPath(block.uri);
          } catch {
            fsPath = block.uri;
          }
        }
        return {
          type: "attachment",
          path: fsPath,
          media_type: block.mimeType,
        };
      }
      return null;
  }
}

function normalizePatchHeaderPath(raw: string, stripGitPrefix: boolean): string | undefined {
  let cleaned = raw.trim();
  if (!cleaned || cleaned === "/dev/null") return undefined;
  // Strip optional trailing timestamp after tab (standard unified diff)
  const tabIdx = cleaned.indexOf("\t");
  if (tabIdx !== -1) cleaned = cleaned.slice(0, tabIdx).trim();
  if (cleaned.startsWith('"') && cleaned.endsWith('"') && cleaned.length >= 2) {
    cleaned = cleaned.slice(1, -1);
  }
  if (stripGitPrefix && (cleaned.startsWith("a/") || cleaned.startsWith("b/"))) {
    cleaned = cleaned.slice(2);
  }
  return cleaned.length > 0 && cleaned !== "/dev/null" ? cleaned : undefined;
}

function parseUnifiedGitPatchToDiffs(
  patchText: string,
  changes?: ReadonlyArray<{ operation?: string; path?: string; oldPath?: string }>,
): NonNullable<ToolItem["diffs"]> {
  const out: NonNullable<ToolItem["diffs"]> = [];
  const normalized = patchText.replace(/\r\n/g, "\n");
  const sections = normalized.includes("diff --git ")
    ? normalized.split(/(?=^diff --git )/m).filter((s) => s.trim().length > 0)
    : [normalized];

  for (let idx = 0; idx < sections.length; idx++) {
    const section = sections[idx]!;
    const lines = section.split("\n");
    let minusPathRaw: string | undefined;
    let plusPathRaw: string | undefined;
    const oldLines: string[] = [];
    const newLines: string[] = [];
    let inHunk = false;
    let sawHunk = false;

    for (const line of lines) {
      if (line.startsWith("--- ")) {
        minusPathRaw = line.slice(4);
        continue;
      }
      if (line.startsWith("+++ ")) {
        plusPathRaw = line.slice(4);
        continue;
      }
      if (line.startsWith("@@ ")) {
        if (sawHunk) {
          oldLines.push("...");
          newLines.push("...");
        }
        inHunk = true;
        sawHunk = true;
        continue;
      }
      if (!inHunk) continue;
      if (line.startsWith("\\ No newline at end of file")) continue;
      if (line.startsWith(" ")) {
        const content = line.slice(1);
        oldLines.push(content);
        newLines.push(content);
      } else if (line.startsWith("-")) {
        oldLines.push(line.slice(1));
      } else if (line.startsWith("+")) {
        newLines.push(line.slice(1));
      }
    }

    const usesABPrefix = Boolean(
      minusPathRaw?.trim().startsWith("a/") && plusPathRaw?.trim().startsWith("b/"),
    );
    const plusPath = plusPathRaw ? normalizePatchHeaderPath(plusPathRaw, usesABPrefix) : undefined;
    const minusPath = minusPathRaw ? normalizePatchHeaderPath(minusPathRaw, usesABPrefix) : undefined;
    const changePath = changes?.[idx]?.path ?? (sections.length === 1 ? changes?.[0]?.path : undefined);
    const filePath = changePath || plusPath || minusPath;
    if (!filePath) continue;

    if (sawHunk) {
      const oldText = oldLines.join("\n");
      const newText = newLines.join("\n");
      out.push({
        path: filePath,
        ...(oldText.length > 0 ? { old_text: oldText } : {}),
        new_text: newText,
      });
    } else {
      out.push({
        path: filePath,
        new_text: section.trim(),
      });
    }
  }

  return out;
}

function extractDiffsFromAcpBlock(
  c: Extract<NonNullable<AcpToolCall["content"]>[number], { type: "diff" }>,
): NonNullable<ToolItem["diffs"]> {
  // 1. ACP v1 flat `{ type: "diff", path, oldText?, newText }`
  if (typeof c.path === "string" && c.path.length > 0 && typeof c.newText === "string") {
    return [
      {
        path: c.path,
        ...(typeof c.oldText === "string" ? { old_text: c.oldText } : {}),
        new_text: c.newText,
      },
    ];
  }
  // 2. Nested `{ type: "diff", diff: { path, oldText?, newText } }`
  if (c.diff && typeof c.diff.path === "string" && c.diff.path.length > 0 && typeof c.diff.newText === "string") {
    return [
      {
        path: c.diff.path,
        ...(typeof c.diff.oldText === "string" ? { old_text: c.diff.oldText } : {}),
        new_text: c.diff.newText,
      },
    ];
  }
  // 3. ACP v2 `{ type: "diff", changes?: [...], patch?: { format, text } | string }`
  const patchText =
    typeof c.patch === "string"
      ? c.patch
      : c.patch && typeof c.patch === "object" && typeof c.patch.text === "string"
        ? c.patch.text
        : undefined;
  if (patchText && patchText.trim().length > 0) {
    const parsed = parseUnifiedGitPatchToDiffs(patchText, c.changes);
    if (parsed.length > 0) return parsed;
  }
  if (Array.isArray(c.changes)) {
    const fallback: NonNullable<ToolItem["diffs"]> = [];
    for (const ch of c.changes) {
      if (ch && typeof ch.path === "string" && ch.path.length > 0) {
        fallback.push({ path: ch.path, new_text: "" });
      }
    }
    return fallback;
  }
  return [];
}

export function mergeToolCallIntoItem(
  existing: ToolItem | undefined,
  patch: AcpToolCall,
  seq: number,
): ToolItem {
  const diffs: NonNullable<ToolItem["diffs"]> = [];
  const textOutputs: string[] = [];

  if (Array.isArray(patch.content)) {
    for (const c of patch.content) {
      if (c.type === "diff") {
        for (const d of extractDiffsFromAcpBlock(c)) {
          if (typeof d.path === "string" && d.path.length > 0 && typeof d.new_text === "string") {
            diffs.push(d);
          }
        }
      } else if (c.type === "content" && c.content.type === "text") {
        textOutputs.push(c.content.text);
      } else if (c.type === "terminal" && c.output) {
        textOutputs.push(c.output);
      }
    }
  }

  const locations = Array.isArray(patch.locations)
    ? patch.locations
        .filter((loc) => Boolean(loc && typeof loc.path === "string" && loc.path.length > 0))
        .map((loc) => ({
          path: loc.path,
          ...(typeof loc.line === "number" && loc.line > 0 ? { start_line: loc.line } : {}),
          ...(typeof loc.endLine === "number" && loc.endLine > 0 ? { end_line: loc.endLine } : {}),
        }))
    : existing?.locations;

  const computedOutput =
    patch.rawOutput !== undefined
      ? patch.rawOutput
      : textOutputs.length > 0
        ? textOutputs.join("\n")
        : existing?.output;

  return {
    id: patch.toolCallId,
    stable_id: patch.toolCallId,
    seq: existing?.seq ?? seq,
    type: "tool",
    title: patch.title ?? existing?.title ?? patch.toolCallId,
    kind: patch.kind ? mapAcpToolKind(patch.kind) : (existing?.kind ?? "other"),
    status: patch.status ? mapAcpToolStatus(patch.status) : (existing?.status ?? "in_progress"),
    ...(patch.rawInput !== undefined
      ? { input: patch.rawInput }
      : existing?.input !== undefined
        ? { input: existing.input }
        : {}),
    ...(computedOutput !== undefined ? { output: computedOutput } : {}),
    ...(locations && locations.length > 0 ? { locations } : {}),
    ...(diffs.length > 0 ? { diffs } : existing?.diffs ? { diffs: existing.diffs } : {}),
  };
}

function resolveConfigOptionId(opt: AcpSessionConfigOption): string | undefined {
  return opt.configId ?? opt.id;
}

function inferSelectionRole(opt: AcpSessionConfigOption): string {
  const cat = (opt.category ?? "").toLowerCase();
  const id = (resolveConfigOptionId(opt) ?? "").toLowerCase();
  if (cat === "model" || id === "model") return "model";
  if (cat === "thought_level" || id.includes("effort") || id.includes("thinking")) return "effort";
  if (cat === "permission" || id.includes("permission") || id.includes("approval")) return "permission";
  if (id.includes("sandbox")) return "sandbox";
  if (cat === "mode" || id === "mode") return "mode";
  return cat || "custom";
}

function inferOptionTone(role: string, value: string): Tone | undefined {
  if (role !== "permission" && role !== "sandbox" && role !== "mode") return undefined;
  const v = value.toLowerCase();
  if (v.includes("bypass") || v.includes("danger") || v.includes("never") || v.includes("yolo")) {
    return "danger";
  }
  if (v.includes("auto") || v.includes("accept")) {
    return "warning";
  }
  return undefined;
}

function isGroupOption(entry: AcpConfigSelectOption | AcpConfigSelectGroup): entry is AcpConfigSelectGroup {
  return "options" in entry && Array.isArray(entry.options);
}

export function mapAcpSelections(
  configOptions: readonly AcpSessionConfigOption[] | null | undefined,
  legacyModes?: AcpSessionModeState | null,
): Selection[] {
  const selections: Selection[] = [];

  if (configOptions && configOptions.length > 0) {
    for (const opt of configOptions) {
      const optId = resolveConfigOptionId(opt);
      if (!optId) continue;
      const role = inferSelectionRole(opt);
      const rawValue = opt.currentValue !== undefined ? opt.currentValue : opt.value;
      const isBoolean = opt.type === "boolean" || typeof rawValue === "boolean";

      if (isBoolean) {
        selections.push({
          id: optId,
          kind: "toggle",
          role,
          label: opt.name,
          placement: role === "model" || role === "mode" || role === "permission" || role === "effort" ? "primary" : "overflow",
          value: Boolean(rawValue),
        });
        continue;
      }

      const currentStr = rawValue !== undefined ? String(rawValue) : "";
      const flatOptions: SelectionOption[] = [];
      for (const item of opt.options ?? []) {
        if (isGroupOption(item)) {
          for (const sub of item.options) {
            flatOptions.push({
              value: sub.value,
              label: sub.name,
              ...(sub.description ? { description: sub.description } : {}),
              group: item.name || item.group,
              ...(inferOptionTone(role, sub.value) ? { tone: inferOptionTone(role, sub.value) } : {}),
            });
          }
        } else {
          flatOptions.push({
            value: item.value,
            label: item.name,
            ...(item.description ? { description: item.description } : {}),
            ...(inferOptionTone(role, item.value) ? { tone: inferOptionTone(role, item.value) } : {}),
          });
        }
      }

      selections.push({
        id: optId,
        kind: "single",
        role,
        label: opt.name,
        placement: role === "model" || role === "mode" || role === "permission" || role === "effort" ? "primary" : "overflow",
        ...(inferOptionTone(role, currentStr) ? { tone: inferOptionTone(role, currentStr) } : {}),
        value: currentStr,
        options: flatOptions,
      });
    }
  }

  // Legacy ACP v1 modes fallback if not already covered by a `mode` configOption
  if (legacyModes && !selections.some((s) => s.id === "mode" || s.role === "mode")) {
    selections.push({
      id: "mode",
      kind: "single",
      role: "mode",
      label: "Mode",
      placement: "primary",
      ...(inferOptionTone("mode", legacyModes.currentModeId)
        ? { tone: inferOptionTone("mode", legacyModes.currentModeId) }
        : {}),
      value: legacyModes.currentModeId,
      options: legacyModes.availableModes.map((m) => ({
        value: m.id,
        label: m.name,
        ...(m.description ? { description: m.description } : {}),
        ...(inferOptionTone("mode", m.id) ? { tone: inferOptionTone("mode", m.id) } : {}),
      })),
      ext: { "acp/source": "legacy_modes" },
    });
  }

  return selections;
}

export function mapAcpCommands(commands: readonly AcpAvailableCommand[] | null | undefined): Command[] {
  if (!commands) return [];
  return commands.map((cmd) => {
    const cleanName = cmd.name.replace(/^\/+/, "");
    return {
      id: cleanName,
      name: cleanName,
      ...(cmd.description ? { description: cmd.description } : {}),
      source: "builtin",
      execution: "turn",
      args: cmd.input?.hint
        ? { mode: "optional", placeholder: cmd.input.hint }
        : { mode: "none" },
    };
  });
}

export function mapAcpAuthMethods(methods: readonly AcpAuthMethod[] | undefined): AuthMethod[] {
  if (!methods) return [];
  const mapped: AuthMethod[] = [];
  for (const m of methods) {
    const id = m.methodId ?? m.id;
    if (!id) continue;
    if (m.type === "terminal") {
      mapped.push({
        id,
        kind: "external_cli",
        label: m.name,
        command_hint: m.args?.join(" ") || m.name,
      });
    } else {
      mapped.push({
        id,
        kind: "oauth_url",
        label: m.name,
        ...(m.description ? { description: m.description } : {}),
      });
    }
  }
  return mapped;
}

export function mapAcpPlanEntries(entries: readonly AcpPlanEntry[] | undefined): ChecklistEntry[] {
  if (!entries) return [];
  return entries.map((e, idx) => ({
    id: e.id ?? `step_${idx + 1}`,
    text: e.content,
    status: e.status,
  }));
}

export function mapPermissionRequestToInteraction(
  interactionId: string,
  params: AcpRequestPermissionParams,
  context: { slotId?: string; turnId?: string },
): Interaction {
  const actions: InteractionAction[] = params.options.map((opt) => {
    let tone: Tone = "default";
    if (opt.kind === "allow_once") tone = "accent";
    else if (opt.kind === "allow_always") tone = "warning";
    else if (opt.kind?.startsWith("reject")) tone = "danger";
    return {
      id: opt.optionId,
      kind: "button",
      label: opt.name,
      tone,
    };
  });

  const subjectObj =
    params.subject && typeof params.subject === "object" ? params.subject : undefined;
  const toolCall = params.toolCall ?? subjectObj?.toolCall;

  const title = params.title ?? toolCall?.title ?? subjectObj?.title ?? "Permission required";
  const summaryParts: string[] = [];
  if (typeof params.description === "string" && params.description.trim()) {
    summaryParts.push(params.description.trim());
  }
  if (typeof params.subject === "string" && params.subject.trim()) {
    summaryParts.push(params.subject.trim());
  } else if (subjectObj) {
    const subText =
      (typeof subjectObj.description === "string" && subjectObj.description.trim()) ||
      (typeof subjectObj.summary === "string" && subjectObj.summary.trim()) ||
      (typeof toolCall?.title === "string" && toolCall.title.trim() !== title ? toolCall.title.trim() : "");
    if (subText && !summaryParts.includes(subText)) {
      summaryParts.push(subText);
    }
  }
  const summary = summaryParts.length > 0 ? summaryParts.join("\n") : undefined;

  const ext: Record<string, unknown> = {};
  if (subjectObj) {
    ext["acp/subject"] = subjectObj;
  } else if (toolCall) {
    ext["acp/tool_call"] = toolCall;
  }

  return {
    id: interactionId,
    role: "permission",
    blocking: true,
    title,
    ...(summary ? { summary } : {}),
    ...(context.slotId ? { slot_id: context.slotId } : {}),
    ...(context.turnId ? { turn_id: context.turnId } : {}),
    ...(toolCall?.toolCallId ? { item_id: toolCall.toolCallId } : {}),
    actions,
    created_at: new Date().toISOString(),
    ...(Object.keys(ext).length > 0 ? { ext } : {}),
  };
}

export function mapElicitationToInteraction(
  interactionId: string,
  params: AcpElicitationParams,
  context: { slotId?: string; turnId?: string },
): Interaction {
  if (params.mode === "url" && params.url) {
    return {
      id: interactionId,
      role: "external_action",
      blocking: true,
      title: params.message,
      ...(context.slotId ? { slot_id: context.slotId } : {}),
      ...(context.turnId ? { turn_id: context.turnId } : {}),
      actions: [
        { id: "accept", kind: "open_url", label: "Open & Authorize", url: params.url, confirm_label: "Done" },
        { id: "decline", kind: "button", label: "Cancel", tone: "danger" },
      ],
      created_at: new Date().toISOString(),
    };
  }

  const fields: FormField[] = [];
  const requiredSet = new Set(params.requestedSchema?.required ?? []);
  for (const [key, prop] of Object.entries(params.requestedSchema?.properties ?? {})) {
    if (Array.isArray(prop.enum) && prop.enum.length > 0) {
      fields.push({
        id: key,
        label: prop.title ?? key,
        ...(prop.description ? { description: prop.description } : {}),
        required: requiredSet.has(key),
        input: {
          type: "single_select",
          options: prop.enum.map((val, i) => ({
            value: val,
            label: prop.enumNames?.[i] ?? val,
          })),
        },
      });
    } else {
      fields.push({
        id: key,
        label: prop.title ?? key,
        ...(prop.description ? { description: prop.description } : {}),
        required: requiredSet.has(key),
        input: {
          type: "text",
          ...(prop.default !== undefined ? { default_value: prop.default } : {}),
        },
      });
    }
  }

  return {
    id: interactionId,
    role: "question",
    blocking: true,
    title: params.message,
    ...(context.slotId ? { slot_id: context.slotId } : {}),
    ...(context.turnId ? { turn_id: context.turnId } : {}),
    actions: [
      { id: "accept", kind: "form", label: "Submit", fields, submit_label: "Submit" },
      { id: "decline", kind: "button", label: "Decline" },
    ],
    created_at: new Date().toISOString(),
  };
}

export function buildDynamicSessionCapabilities(flags: {
  running: boolean;
  supportsSteer: boolean;
  supportsDelete: boolean;
  supportsRename: boolean;
  supportsFork: boolean;
  supportsImage: boolean;
  supportsAudio: boolean;
}): SessionCapabilities {
  return {
    send: flags.running ? cap(true, false, "turn_running") : cap(true, true),
    steer: flags.supportsSteer
      ? flags.running
        ? cap(true, true)
        : cap(true, false, "no_active_turn")
      : cap(false),
    queue: flags.running ? cap(true, true) : cap(true, false, "session_idle"),
    interrupt: flags.running ? cap(true, true) : cap(true, false, "no_active_turn"),
    rename: flags.supportsRename ? cap(true, true) : cap(false),
    delete: flags.supportsDelete
      ? flags.running
        ? cap(true, false, "turn_running")
        : cap(true, true)
      : cap(false),
    fork: flags.supportsFork
      ? flags.running
        ? cap(true, false, "turn_running")
        : cap(true, true)
      : cap(false),
    rewind: cap(false),
    set_selections: cap(true, true),
    run_command: cap(false),
    input_image: flags.supportsImage ? cap(true, true) : cap(false),
    input_audio: flags.supportsAudio ? cap(true, true) : cap(false),
    input_file: cap(true, true),
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function acpErrorToAapError(err: unknown): AapError {
  if (err instanceof AapError) return err;
  if (err instanceof JsonRpcRemoteError) {
    const details = isRecord(err.data) ? err.data : undefined;
    if (err.code === -32000) {
      return new AapError("unauthenticated", err.message, {
        retryable: false,
        ...(details ? { details } : {}),
        cause: err,
      });
    }
    if (err.code === -32002) {
      return new AapError("not_found", err.message, {
        retryable: false,
        ...(details ? { details } : {}),
        cause: err,
      });
    }
    if (err.code === -32800) {
      return new AapError("cancelled", err.message, {
        retryable: false,
        ...(details ? { details } : {}),
        cause: err,
      });
    }
    if (details?.reason === "thread_active_writer") {
      return new AapError("busy", err.message, {
        retryable: true,
        details,
        cause: err,
      });
    }
    return new AapError("internal", err.message, {
      retryable: true,
      ...(details ? { details } : {}),
      cause: err,
    });
  }
  return AapError.fromUnknown(err);
}

export function classifyAcpDomainError(err: unknown): DomainError {
  if (err instanceof AapError) {
    if (err.code === "cancelled") {
      return { code: "cancelled", message: err.message, retryable: true };
    }
    if (err.code === "unauthenticated") {
      return { code: "auth_required", message: err.message, retryable: false };
    }
    if (err.code === "not_found") {
      return { code: "not_found", message: err.message, retryable: false };
    }
    return { code: err.code, message: err.message, retryable: err.retryable };
  }
  if (err instanceof JsonRpcRemoteError) {
    if (err.code === -32000) {
      return { code: "auth_required", message: err.message, retryable: false };
    }
    if (err.code === -32002) {
      return { code: "not_found", message: err.message, retryable: false };
    }
    if (err.code === -32800) {
      return { code: "cancelled", message: err.message, retryable: true };
    }
    const lower = err.message.toLowerCase();
    if (lower.includes("rate limit") || lower.includes("429")) {
      return { code: "rate_limited", message: err.message, retryable: true };
    }
    if (lower.includes("context") && (lower.includes("limit") || lower.includes("overflow") || lower.includes("too long"))) {
      return { code: "context_overflow", message: err.message, retryable: false };
    }
    return { code: "provider_error", message: err.message, retryable: true };
  }
  const message = err instanceof Error ? err.message : String(err);
  return { code: "provider_error", message, retryable: true };
}
