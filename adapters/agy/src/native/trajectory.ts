import { statSync } from "node:fs";
import type { MediaCache } from "./media.js";
import { toolDetails } from "./tools.js";
import { modelEntries } from "./models.js";
import { usage } from "./history.js";
import { respond } from "./interaction.js";
import { randomUUID } from "node:crypto";
import { basename, isAbsolute, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { setTimeout as wait } from "node:timers/promises";
import { AapError } from "@anywhere-labs/aap";
import type { Backend, Payload } from "./connect.js";
import { isDeepStrictEqual } from "node:util";
import { readView, type RecordView } from "./handoff.js";
import type { AgyContentBlock } from "../types.js";
import type { AgyRequestHandler } from "../jsonrpc.js";

export function canonicalFolder(path: string, windows = process.platform === "win32") {
  const normalized = resolve(path).replaceAll("\\", "/").replace(/\/$/, "");
  return windows ? normalized.toLowerCase() : normalized;
}

export function localFolder(uri: unknown) {
  if (typeof uri !== "string" || !uri.startsWith("file:")) return;
  try {
    const url = new URL(uri);
    if (!url.hostname) return fileURLToPath(url);
  } catch { /* Ignore a malformed workspace without losing unrelated projects. */ }
}

export function isHomeFolder(folder: string, homeDir: string): boolean {
  return canonicalFolder(folder) === canonicalFolder(homeDir);
}

export function projectFolderPaths(project: Payload): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const resource of project?.projectResources?.resources ?? []) {
    const folder = localFolder(resource?.folderUri ?? resource?.gitFolder?.folderUri);
    if (!folder) continue;
    const key = canonicalFolder(folder);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(folder);
  }
  return out;
}

export async function readProjectFolders(server: Backend, signal?: AbortSignal): Promise<Map<string, string[]>> {
  const map = new Map<string, string[]>();
  const { projectIds } = await server.call("ListProjects", {}, signal);
  const ids = (Array.isArray(projectIds) ? projectIds : []).filter(
    (id): id is string => typeof id === "string" && id.length > 0 && id !== "outside-of-project",
  );
  if (!ids.length) return map;
  const { projects = [] } = await server.call("ReadProjects", { ids }, signal);
  for (const project of projects as Payload[]) {
    if (typeof project?.id !== "string" || !project.id) continue;
    const folders = projectFolderPaths(project);
    if (folders.length) map.set(project.id, folders);
  }
  return map;
}

export function extractWorkspaceFolders(source: Payload | undefined): string[] {
  if (!source) return [];
  const rawUris: unknown[] = [];
  if (Array.isArray(source.workspaces)) {
    for (const w of source.workspaces) rawUris.push(w?.workspaceFolderAbsoluteUri);
  }
  if (!rawUris.length && Array.isArray(source.trajectoryMetadata?.workspaces)) {
    for (const w of source.trajectoryMetadata.workspaces) rawUris.push(w?.workspaceFolderAbsoluteUri);
  }
  if (!rawUris.length && Array.isArray(source.trajectoryMetadata?.workspaceUris)) {
    for (const uri of source.trajectoryMetadata.workspaceUris) rawUris.push(uri);
  }
  if (!rawUris.length && Array.isArray(source.workspaceUris)) {
    for (const uri of source.workspaceUris) rawUris.push(uri);
  }
  const out: string[] = [];
  const seen = new Set<string>();
  for (const uri of rawUris) {
    const folder = localFolder(uri);
    if (!folder) continue;
    const key = canonicalFolder(folder);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(folder);
  }
  return out;
}

/**
 * Picks the best workspace folder from a candidate list. When `$HOME` is mixed with concrete
 * project folders in a multi-workspace session, prefers the first concrete folder over `$HOME`.
 */
export function pickWorkspaceFolder(folders: readonly string[], homeDir: string): string | undefined {
  if (!folders.length) return undefined;
  if (folders.length === 1) return folders[0];
  const nonHome = folders.find(folder => !isHomeFolder(folder, homeDir));
  return nonHome ?? folders[0];
}

/**
 * Resolves a conversation's working directory from its bound `projectId` (via `ReadProjects`) and
 * workspace list, preferring a concrete project directory over `$HOME` while preserving
 * `outside-of-project` fallback to `workspaces` / caller default.
 */
export function resolveRowCwd(params: {
  projectId?: string;
  workspaceFolders: readonly string[];
  projectFolders: ReadonlyMap<string, readonly string[]>;
  homeDir: string;
}): string | undefined {
  const { projectId, workspaceFolders, projectFolders, homeDir } = params;
  if (projectId && projectId !== "outside-of-project") {
    const projDirs = projectFolders.get(projectId);
    if (projDirs && projDirs.length > 0) {
      if (projDirs.length === 1) return projDirs[0];
      const projKeys = new Set(projDirs.map(dir => canonicalFolder(dir)));
      const matchingWorkspace = workspaceFolders.find(
        folder => !isHomeFolder(folder, homeDir) && projKeys.has(canonicalFolder(folder)),
      );
      return matchingWorkspace ?? pickWorkspaceFolder(projDirs, homeDir);
    }
  }
  return pickWorkspaceFolder(workspaceFolders, homeDir);
}

export async function projectFor(server: Backend, cwd: string, signal?: AbortSignal) {
  const { projectIds } = await server.call("ListProjects", {}, signal);
  const ids = (projectIds ?? []).filter((id: string) => id !== "outside-of-project");
  const { projects = [], failedIds = [] } = ids.length ? await server.call("ReadProjects", { ids }, signal) : {};
  const target = canonicalFolder(cwd);
  const matches = (projects as Payload[]).filter(project => !project.archived &&
    projectFolderPaths(project).some(folder => canonicalFolder(folder) === target));
  if (matches.length === 1) return matches[0]!.id;
  if (matches.length || failedIds.length) throw new AapError("busy", "Cannot uniquely match the Antigravity project");
  const id = randomUUID();
  await server.call("CreateProject", { project: {
    id, name: basename(cwd) || cwd, settings: {},
    projectResources: { resources: [{ folderUri: pathToFileURL(cwd).href }] },
  } }, signal);
  return id;
}

export async function models(server: Backend, signal?: AbortSignal, requireReady = false) {
  for (let attempt = 0; ; attempt++) {
    const data = await server.call("GetCascadeModelConfigData", {}, signal);
    const availableModels = modelEntries(data);
    if (availableModels.length || !requireReady) {
      const preferred = data.defaultOverrideModelConfig?.modelOrAlias?.model;
      const currentModelId = availableModels.find(m => m.modelId === preferred)?.modelId ?? availableModels[0]?.modelId;
      return { availableModels, currentModelId, defaultModelId: currentModelId };
    }
    if (attempt >= 24) throw new AapError("unauthenticated", "No native Antigravity models available. Check the desktop login.");
    await wait(300, undefined, { signal });
  }
}

export function message(id: string, blocks: AgyContentBlock[], model?: string) {
  const items: Payload[] = [];
  const media: Payload[] = [];
  const images: { mimeType: string; base64Data: string }[] = [];
  for (const part of blocks) {
    if (part.type === "text") items.push({ text: part.text });
    else if (part.type === "image") images.push({ mimeType: part.mimeType, base64Data: part.data });
    else if (part.type === "resource" && part.resource.blob) {
      media.push({ mimeType: part.resource.mimeType, inlineData: part.resource.blob,
        displayName: basename(localFolder(part.resource.uri) ?? "attachment") });
    } else if (part.type === "audio") media.push({ mimeType: part.mimeType, inlineData: part.data });
    else if (part.type === "resource_link" || part.type === "resource") {
      const uri = part.type === "resource_link" ? part.uri : part.resource.uri;
      const file = localFolder(uri);
      if (file) {
        const absoluteUri = pathToFileURL(file).href;
        const lines = /#L(\d+)(?:-(\d+))?$/.exec(uri);
        const item = lines ? { fileLineRange: { absoluteUri, startLine: Number(lines[1]), endLine: Number(lines[2] ?? lines[1]) } }
          : statSync(file, { throwIfNoEntry: false })?.isDirectory() ? { directory: { absoluteUri } } : { file: { absoluteUri } };
        items.push({ item });
      }
      if (part.type === "resource" && part.resource.text) items.push({ text: part.resource.text });
      else if (!file) items.push({ text: uri });
    }
    else throw new AapError("unsupported_capability", "This attachment cannot be sent through Antigravity");
  }
  return {
    cascadeId: id, items, images, ...(media.length ? { media } : {}),
    ...(model ? { cascadeConfig: { plannerConfig: { planModel: model, requestedModel: { model } } } } : {}),
  };
}

export interface Projection {
  historyOnly?: boolean;
  media?: MediaCache;
  steps: Payload[];
  approvals: Map<number, AbortController>;
  diffs?: Map<number, Payload[]>;
}
export function projectSteps(id: string, view: RecordView, state: Projection, server: Backend,
  emit: (update: Payload) => void, ask: AgyRequestHandler, indices?: number[]) {
  for (const [index, abort] of state.approvals) {
    if (!view.steps[index]?.status?.endsWith("_WAITING")) {
      abort.abort();
      state.approvals.delete(index);
    }
  }
  const startIndex = view.startIndex ?? 0;
  const targets: Array<readonly [number, Payload]> = [];
  if (indices) {
    for (const i of indices) {
      const step = view.steps[i];
      if (step) targets.push([i, step]);
    }
  } else {
    for (let i = startIndex; i < view.steps.length; i++) {
      const step = view.steps[i];
      if (step) targets.push([i, step]);
    }
  }
  for (const [index, step] of targets) {
    const prev = state.steps[index];
    const messageId = view.track + ":" + index;
    const createdAt =
      typeof step.metadata?.createdAt === "string" && step.metadata.createdAt
        ? step.metadata.createdAt
        : undefined;
    const metaCreated = createdAt ? { createdAt } : {};
    const chunk = (sessionUpdate: string, text: string) => {
      if (text) emit({ sessionUpdate, messageId, ...metaCreated, content: { type: "text", text } });
    };
    if (step.userInput) {
      if (!prev) {
        const input = step.userInput;
        const user = (content: AgyContentBlock) => emit({ sessionUpdate: "user_message_chunk", messageId,
          ...metaCreated, clientMessageId: input.clientMessageId, content });
        const text = input.userResponse || (input.items ?? []).map((part: Payload) => {
          const name = part.item?.slashCommand?.info?.name;
          return name ? "/" + name + " " : part.text ?? "";
        }).join("");
        if (text) user({ type: "text", text });
        for (const { item } of input.items ?? []) {
          const ref = item?.file ?? item?.directory ?? item?.fileLineRange;
          if (localFolder(ref?.absoluteUri)) user({ type: "resource_link", uri: ref.absoluteUri });
        }
        for (const entry of [...(input.images ?? []), ...(input.media ?? [])]) {
          const file = [entry.uri, entry.sourceUri].find(value => typeof value === "string" && (localFolder(value) || isAbsolute(value)));
          const uri = file ? (isAbsolute(file) ? pathToFileURL(file).href : file) : state.media?.store(entry);
          if (uri) user({ type: "image", uri, data: "", mimeType: entry.mimeType ?? "application/octet-stream" });
          else user({ type: "text", text: entry.displayName || entry.caption || "[Image]" });
        }
      }
    } else if (step.checkpoint || step.type === "CORTEX_STEP_TYPE_CHECKPOINT") {
      if (!isDeepStrictEqual(prev?.checkpoint, step.checkpoint) || prev?.status !== step.status) {
        let tokensAfter: number | undefined;
        for (let i = index; i < view.steps.length; i++) {
          const candidate = view.steps[i];
          if (!candidate?.metadata?.modelUsage) continue;
          tokensAfter = usage([candidate])?.used;
          if (tokensAfter) break;
        }
        emit({ sessionUpdate: "checkpoint", messageId, ...metaCreated,
          status: step.status.endsWith("_DONE") || step.status.endsWith("_CLEARED") ? "completed" : step.status.endsWith("_CANCELED") ? "cancelled" :
            step.status.endsWith("_ERROR") ? "failed" : "running",
          summary: step.checkpoint?.sessionSummary || step.checkpoint?.userIntent,
          tokensBefore: usage(view.steps.slice(startIndex, index))?.used,
          tokensAfter,
        });
      }
    } else if (step.plannerResponse) {
      for (const call of step.plannerResponse.toolCalls ?? []) {
        if (call.name !== "update_steps" || prev?.plannerResponse?.toolCalls?.some((c: Payload) =>
          c.id === call.id && c.argumentsJson === call.argumentsJson)) continue;
        try {
          const args = JSON.parse(call.argumentsJson);
          if (Array.isArray(args.steps)) emit({ sessionUpdate: "tool_call", toolCallId: call.id ?? messageId,
            ...metaCreated, title: "update_steps", name: "update_steps", rawInput: args, status: "completed" });
        } catch { /* Partial JSON is retried on the next update. */ }
      }
      for (const [field, kind] of [["thinking", "agent_thought_chunk"], ["response", "agent_message_chunk"]] as const) {
        const old = prev?.plannerResponse?.[field] ?? "";
        const next = step.plannerResponse[field] ?? "";
        if (typeof next !== "string" || next === old) continue;
        if (next.startsWith(old)) chunk(kind, next.slice(old.length));
        else emit({ sessionUpdate: kind, messageId, ...metaCreated, replace: true, content: { type: "text", text: next } });
      }
    } else if (step.errorMessage || step.type === "CORTEX_STEP_TYPE_ERROR_MESSAGE") {
      const { error, shouldShowUser } = step.errorMessage ?? {};
      if (shouldShowUser !== false && !isDeepStrictEqual(prev, step)) {
        emit({ sessionUpdate: "notice", messageId, ...metaCreated, kind: "error",
          title: error?.shortError || "Error", detail: error?.userErrorMessage });
      }
    } else if (step.systemMessage) {
      // Only display the UI projection. The raw message can contain instructions for the model.
      const { renderInfo, eventType } = step.systemMessage;
      if (renderInfo && !renderInfo.hidden && !isDeepStrictEqual(prev, step)) {
        const blocks: Payload[] = renderInfo.contentBlocks ?? [];
        const terminalBlock = blocks.find((b: Payload) => b?.terminal)?.terminal;
        const isTaskNotification = eventType === "task_notification" || Boolean(terminalBlock);
        let detail: string | undefined;
        let ext: Record<string, unknown> | undefined;
        if (isTaskNotification) {
          const exitCode = typeof terminalBlock?.exitCode === "number" ? terminalBlock.exitCode : undefined;
          const command = typeof terminalBlock?.command === "string" && terminalBlock.command.trim()
            ? terminalBlock.command.trim()
            : undefined;
          const markdownText = typeof renderInfo.markdown === "string" && renderInfo.markdown.trim()
            ? renderInfo.markdown.trim()
            : blocks
                .map((b: Payload) => b?.markdown)
                .filter((v): v is string => typeof v === "string" && Boolean(v.trim()))
                .join("\n");
          const statusLine = exitCode !== undefined
            ? (exitCode === 0 ? "Completed (exit code 0)" : `Exited with code ${exitCode}`)
            : undefined;
          detail = [statusLine, markdownText].filter(Boolean).join("\n") || undefined;
          const srcStep = step.metadata?.sourceSteps?.[0];
          const sourceItemId =
            typeof srcStep?.stepIndex === "number" && Number.isSafeInteger(srcStep.stepIndex)
              ? `${view.track}:${srcStep.stepIndex}`
              : undefined;
          const meta: Record<string, unknown> = {};
          if (sourceItemId) meta["agy/source_item_id"] = sourceItemId;
          if (exitCode !== undefined) meta["agy/exit_code"] = exitCode;
          if (command) meta["agy/command"] = command;
          if (Object.keys(meta).length) ext = meta;
        } else {
          detail = renderInfo.markdown ?? (blocks.map(b => b.markdown).filter(Boolean).join("\n") || undefined);
        }
        if (renderInfo.title || detail) {
          emit({
            sessionUpdate: "notice",
            messageId,
            ...metaCreated,
            kind: eventType || (isTaskNotification ? "task_notification" : "info"),
            title: renderInfo.title || "Antigravity",
            ...(detail ? { detail } : {}),
            ...(ext ? { ext } : {}),
          });
        }
      }
    } else {
      const waiting = step.status?.endsWith("_WAITING");
      if (!waiting && !prev?.status?.endsWith("_WAITING") && step.generic?.result?.stepRenderInfo?.hidden) continue;
      const stoppedDaemon =
        step.status?.endsWith("_CANCELED") &&
        !step.error &&
        step.taskDetails?.isDaemon === true &&
        Boolean(step.taskDetails?.movedToBackgroundAt);
      const tool = {
        toolCallId: messageId, ...toolDetails(step, state.diffs?.get(index)),
        status: waiting ? "pending" : stoppedDaemon || /_(DONE|SKIPPED|CLEARED)$/.test(step.status) ? "completed" :
          /_(ERROR|CANCELED)$/.test(step.status) ? "failed" : "in_progress",
      };
      if (!isDeepStrictEqual(prev, step)) {
        emit({ sessionUpdate: prev ? "tool_call_update" : "tool_call", ...metaCreated, ...tool });
      }
      for (const result of step.invokeSubagent?.results ?? []) {
        if (result.conversationId && !isDeepStrictEqual(prev, step)) emit({
          sessionUpdate: "subagent_started", subagentId: result.conversationId, toolCallId: messageId,
          title: step.invokeSubagent.subagents?.[0]?.role || "Subagent",
        });
      }
      const request = step.requestedInteraction;
      if (!state.historyOnly && waiting && request && !state.approvals.has(index)) {
        const ctrl = new AbortController();
        state.approvals.set(index, ctrl);
        void respond(ask, id, tool, request, ctrl.signal).then(async interaction => {
          if (ctrl.signal.aborted || !interaction) return;
          await server.call("HandleCascadeUserInteraction", { cascadeId: id, interaction: {
            trajectoryId: view.track, stepIndex: index, ...interaction,
          } }, ctrl.signal);
        }).catch(async () => {
          if (ctrl.signal.aborted) return;
          // A desktop click may have won. Never replay a decision. Reopen
          // the prompt on the next observation only if the step still waits.
          const current = await readView(server, id, ctrl.signal).catch(() => undefined);
          if (state.approvals.get(index) !== ctrl) return;
          if (!current || current.track !== view.track || current.steps[index]?.status?.endsWith("_WAITING")) {
            state.approvals.delete(index);
          }
          ctrl.abort();
        });
      }
    }
  }
  if (state.historyOnly) return;
  if (indices && !view.idle && !indices.some(i => view.steps[i]?.metadata?.modelUsage)) {
    for (const i of indices) state.steps[i] = view.steps[i]!;
    return;
  }
  const next = usage(view.steps, startIndex);
  if (next && !isDeepStrictEqual(next, usage(state.steps, startIndex))) {
    emit({ ...next, size: Number(view.context?.maxContextTokens) || undefined,
      used: Number(view.context?.estimatedTokensUsed) || next.used });
  }
  if (indices) { for (const i of indices) state.steps[i] = view.steps[i]!; }
  else state.steps = view.steps.slice();
}
