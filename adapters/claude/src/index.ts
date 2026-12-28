export { ClaudeAgentAdapter, resolveClaudeCodeExecutable, type ClaudeAdapterOptions } from "./adapter.js";
export {
  BackgroundTaskTracker,
  DEFAULT_IDLE_CLOSE_MS,
  DEFAULT_MAX_BACKGROUND_IDLE_MS,
  SESSION_BACKGROUND_ACTIVE_EXT,
  withBackgroundActiveExt,
} from "./background-tasks.js";
export { CLAUDE_MODES, EFFORT_LABELS, buildClaudeCapabilities, buildPreSessionSelections } from "./mapper.js";
