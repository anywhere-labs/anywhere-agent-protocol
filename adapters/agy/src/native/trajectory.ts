import { usage } from "./history.js";
import { respond } from "./interaction.js";
import { randomUUID } from "node:crypto";
import { basename, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { setTimeout as wait } from "node:timers/promises";
import { AapError } from "@anywhere-labs/aap";
import type { Backend, Payload } from "./connect.js";
import { isDeepStrictEqual } from "node:util";
import { readView, type RecordView } from "./handoff.js";
import type { AgyContentBlock, AgySessionSetupResult } from "../types.js";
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

export async function projectFor(server: Backend, cwd: string, signal?: AbortSignal) {
  const { projectIds } = await server.call("ListProjects", {}, signal);
  const ids = (projectIds ?? []).filter((id: string) => id !== "outside-of-project");
  const { projects = [], failedIds = [] } = ids.length ? await server.call("ReadProjects", { ids }, signal) : {};
  const target = canonicalFolder(cwd);
  const matches = (projects as Payload[]).filter(project => !project.archived &&
    project.projectResources?.resources?.some((resource: Payload) => {
      const folder = localFolder(resource.folderUri);
      return folder && canonicalFolder(folder) === target;
    }));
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
    const availableModels: Array<{ modelId: string; name: string }> = [];
    for (const entry of data.clientModelConfigs ?? []) {
      const modelId = entry.modelOrAlias?.model;
      if (!entry.disabled && modelId) availableModels.push({ modelId, name: entry.label ?? modelId });
    }
    if (availableModels.length || !requireReady) {
      const preferred = data.defaultOverrideModelConfig?.modelOrAlias?.model;
      const currentModelId = availableModels.find(m => m.modelId === preferred)?.modelId ?? availableModels[0]?.modelId;
      return { availableModels, currentModelId };
    }
    if (attempt >= 24) throw new AapError("unauthenticated", "No native Antigravity models available. Check the desktop login.");
    await wait(300, undefined, { signal });
  }
}

export function setup(id: string, catalog: NonNullable<AgySessionSetupResult["models"]>): AgySessionSetupResult {
  return {
    sessionId: id, models: catalog, configOptions: catalog.availableModels?.length ? [{
      id: "model", category: "model", name: "Model", type: "select", currentValue: catalog.currentModelId,
      options: catalog.availableModels.map(m => ({ value: m.modelId, name: m.name })),
    }] : [],
  };
}

export function message(id: string, blocks: AgyContentBlock[], model?: string) {
  const items: Payload[] = [];
  const images: { mimeType: string; base64Data: string }[] = [];
  for (const part of blocks) {
    if (part.type === "text") items.push({ text: part.text });
    else if (part.type === "image") images.push({ mimeType: part.mimeType, base64Data: part.data });
    else if (part.type === "resource_link") items.push({ text: part.uri });
    else if (part.type === "resource") items.push({ text: part.resource.text ?? part.resource.uri });
    else throw new AapError("unsupported_capability", "This attachment cannot be sent through Antigravity");
  }
  return {
    cascadeId: id, items, images,
    ...(model ? { cascadeConfig: { plannerConfig: { planModel: model, requestedModel: { model } } } } : {}),
  };
}

export interface Projection {
  steps: Payload[];
  approvals: Map<number, AbortController>;
  diffs?: Map<number, Payload[]>;
}
export function projectSteps(id: string, view: RecordView, state: Projection, server: Backend,
  emit: (update: Payload) => void, ask: AgyRequestHandler) {
  for (const [index, abort] of state.approvals) {
    if (!view.steps[index]?.status?.endsWith("_WAITING")) {
      abort.abort();
      state.approvals.delete(index);
    }
  }
  for (const [index, step] of view.steps.entries()) {
    const prev = state.steps[index];
    const messageId = view.track + ":" + index;
    const chunk = (sessionUpdate: string, text: string) => {
      if (text) emit({ sessionUpdate, messageId, content: { type: "text", text } });
    };
    if (step.userInput) {
      if (!prev) chunk("user_message_chunk", step.userInput.userResponse ||
        (step.userInput.items ?? []).map((item: Payload) => {
          const name = item.item?.slashCommand?.info?.name;
          return name ? "/" + name + " " : item.text ?? "";
        }).join("").trimEnd() || (step.userInput.images?.length ? "[Image]" : ""));
    } else if (step.checkpoint || step.type === "CORTEX_STEP_TYPE_CHECKPOINT") {
      if (!isDeepStrictEqual(prev?.checkpoint, step.checkpoint) || prev?.status !== step.status) {
        let tokensAfter: number | undefined;
        for (let i = index; i < view.steps.length; i++) {
          const candidate = view.steps[i]!;
          if (!candidate.metadata?.modelUsage) continue;
          tokensAfter = usage([candidate])?.used;
          if (tokensAfter) break;
        }
        emit({ sessionUpdate: "checkpoint", messageId,
          status: step.status.endsWith("_DONE") ? "completed" : step.status.endsWith("_CANCELED") ? "cancelled" :
            step.status.endsWith("_ERROR") ? "failed" : "running",
          summary: step.checkpoint?.sessionSummary || step.checkpoint?.userIntent,
          tokensBefore: usage(view.steps.slice(0, index))?.used,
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
            title: "update_steps", name: "update_steps", rawInput: args, status: "completed" });
        } catch { /* Partial JSON is retried on the next update. */ }
      }
      for (const [field, kind] of [["response", "agent_message_chunk"], ["thinking", "agent_thought_chunk"]] as const) {
        const old = prev?.plannerResponse?.[field] ?? "";
        const next = step.plannerResponse[field] ?? "";
        if (typeof next !== "string" || next === old) continue;
        if (next.startsWith(old)) chunk(kind, next.slice(old.length));
        else emit({ sessionUpdate: kind, messageId, replace: true, content: { type: "text", text: next } });
      }
    } else if (step.systemMessage) {
      // A restart notice is server metadata, never an assistant response.
    } else {
      const name = String(step.type ?? "tool").replace(/^CORTEX_STEP_TYPE_/, "").toLowerCase();
      const detail = step[name.replace(/_([a-z])/g, (_, c) => c.toUpperCase())] ?? {};
      const waiting = step.status?.endsWith("_WAITING");
      const tool = {
        toolCallId: messageId, name, title: detail.commandLine ?? detail.absolutePathUri ?? name,
        status: waiting ? "pending" : /_(DONE|SKIPPED)$/.test(step.status) ? "completed" :
          /_(ERROR|CANCELED)$/.test(step.status) ? "failed" : "in_progress",
        ...(step.codeAction ? { kind: "edit", content: state.diffs?.get(index),
          locations: state.diffs?.get(index)?.map((d: Payload) => ({ path: d.path })) } : {}),
        rawInput: detail, rawOutput: detail.output ?? detail.result ?? step.error,
      };
      if (!isDeepStrictEqual(prev, step)) {
        emit({ sessionUpdate: prev ? "tool_call_update" : "tool_call", ...tool });
      }
      for (const result of step.invokeSubagent?.results ?? []) {
        if (result.conversationId && !isDeepStrictEqual(prev, step)) emit({
          sessionUpdate: "subagent_started", subagentId: result.conversationId, toolCallId: messageId,
          title: step.invokeSubagent.subagents?.[0]?.role || "Subagent",
        });
      }
      const request = step.requestedInteraction;
      if (waiting && request && !state.approvals.has(index)) {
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
  const next = usage(view.steps);
  if (next && !isDeepStrictEqual(next, usage(state.steps))) {
    emit({ ...next, size: Number(view.context?.maxContextTokens) || undefined,
      used: Number(view.context?.estimatedTokensUsed) || next.used });
  }
  state.steps = view.steps;
}
