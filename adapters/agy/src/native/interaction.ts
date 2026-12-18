import type { AgyRequestHandler } from "../jsonrpc.js";
import type { Payload } from "./connect.js";

export async function respond(
  ask: AgyRequestHandler, sessionId: string, tool: Payload, request: Payload, signal: AbortSignal,
): Promise<Payload | undefined> {
  const ctx = { id: tool.toolCallId, signal };
  const { permission, askQuestion, elicitation } = request;
  if (permission) {
    const reply = await ask("session/request_permission", {
      sessionId, title: permission.title ?? tool.title, toolCall: tool,
      description: permission.description ?? permission.message,
      options: [{ optionId: "allow", kind: "allow_once", name: "Allow once" },
        { optionId: "deny", kind: "reject_once", name: "Deny" }],
    }, ctx) as Payload;
    const selected = reply?.outcome;
    if (selected?.outcome !== "selected") return;
    return { permission: { allow: selected.optionId === "allow", scope: "PERMISSION_SCOPE_ONCE" } };
  }
  if (askQuestion?.questions?.length) {
    const questions: Payload[] = askQuestion.questions;
    const properties = Object.fromEntries(questions.map((q, i) => {
      const options: Payload[] = q.options ?? [];
      const entry = { type: "string", ...(options.length ? {
        enum: options.map(o => o.id), enumNames: options.map(o => o.text),
      } : {}) };
      return ["q" + i, { title: q.question, ...(q.isMultiSelect && options.length ? { type: "array", items: entry } : entry) }];
    }));
    const reply = await ask("elicitation/create", {
      sessionId, toolCallId: tool.toolCallId, message: tool.title,
      requestedSchema: { type: "object", properties, required: Object.keys(properties) },
    }, ctx) as Payload;
    if (reply?.action !== "accept") return { askQuestion: { cancelled: true } };
    const responses = questions.map((q, i) => {
      const answer = reply.content?.["q" + i];
      if (!answer || !answer.length) return { ...q, skipped: true };
      if (!q.options?.length) return { ...q, writeInResponse: answer };
      const ids = Array.isArray(answer) ? answer : [answer];
      if (!ids.every(id => q.options.some((o: Payload) => o.id === id))) throw new Error("Unknown answer");
      return { ...q, selectedOptionIds: ids };
    });
    return { askQuestion: { responses } };
  }
  if (elicitation) {
    if (elicitation.mode === "url" && !/^https?:\/\//i.test(elicitation.url)) return;
    const reply = await ask("elicitation/create", {
      sessionId, toolCallId: tool.toolCallId, message: elicitation.message, mode: elicitation.mode,
      url: elicitation.url, requestedSchema: elicitation.requestedSchemaJson ? JSON.parse(elicitation.requestedSchemaJson) : undefined,
    }, ctx) as Payload;
    return { elicitation: { action: reply.action, ...(reply.content ? { contentJson: JSON.stringify(reply.content) } : {}) } };
  }
}
