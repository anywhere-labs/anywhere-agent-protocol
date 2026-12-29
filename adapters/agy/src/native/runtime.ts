import { slice, type StepWindow } from "./window.js";
import { historyPage, type HistoryWindow } from "./pages.js";
import { setTimeout as wait } from "node:timers/promises";
import { changeMode, nativePreset, policyFor, readConfigPermissionPreset, readGlobalMode, readModes } from "./mode.js";
import {
  isAgyPermissionPreset,
  isConversationInternalSync,
  readConversationWorkspaceFolderSync,
  readTranscriptSubagentParentSync,
  type AgyPermissionPreset,
} from "../store.js";
import { MediaCache } from "./media.js";
import { selectCreationModel, selectedModel, setup } from "./models.js";
import { followSteps } from "./feed.js";
import { NativeQueue } from "./queue.js";
import { ChildTimelines } from "./children.js";
import { boundary, hasPrompt } from "./history.js";
import type { Turn } from "@anywhere-labs/aap";
import { commandItems, commandList, commands } from "./commands.js";
import { launchHub } from "./hub.js";
import { randomUUID } from "node:crypto";
import { join, resolve } from "node:path";
import { homedir } from "node:os";
import { isDeepStrictEqual } from "node:util";


import { AapError, type CommandInvocation } from "@anywhere-labs/aap";
import type { AgyNotificationHandler, AgyRequestHandler } from "../jsonrpc.js";
import type { AgyContentBlock, AgySessionSetupResult } from "../types.js";
import type { Backend, Payload } from "./connect.js";
import { Handoff, isBackgroundTaskStep, readView, type RecordView } from "./handoff.js";
import { findSidecar } from "./plugin.js";
import { desktopRunning, isDesktopIntegrationDisabled, launch, serverPath, type NativeOptions } from "./server.js";
import {
  extractWorkspaceFolders,
  isHomeFolder,
  localFolder,
  message,
  models,
  projectFor,
  projectSteps,
  readProjectFolders,
  resolveRowCwd,
  type Projection,
} from "./trajectory.js";
import { toolDetails } from "./tools.js";

const SYNC_DIFF_LIMIT = 4;
const DIFF_CONCURRENCY = 8;
const SYNC_CHECKPOINT_LIMIT = 4;
const MODELS_CACHE_MS = 30_000;
const POLICY_CACHE_MS = 15_000;
const COMMANDS_CACHE_MS = 30_000;
const MODE_CACHE_MS = 10_000;
const PROJECTS_CACHE_MS = 60_000;
const METADATA_SUMMARY_CACHE_MS = 5 * 60_000;
const METADATA_SUMMARY_CACHE_MAX = 512;
const METADATA_BACKFILL_CONCURRENCY = 4;
const METADATA_BACKFILL_BATCH_LIMIT = 24;
const METADATA_STREAM_BACKFILL_LIMIT = 8;

interface CachedMetadataSummary {
  expires: number;
  projectId?: string;
  workspaces: string[];
  isChild?: boolean;
  parentConversationId?: string;
}

function extractChildMetadata(sessionId: string, source: Payload | undefined): {
  isChild: boolean;
  parentConversationId?: string;
} {
  if (!source) return { isChild: false };
  const meta = source.trajectoryMetadata ?? source;
  const topParent = typeof source.parentConversationId === "string" && source.parentConversationId
    ? source.parentConversationId
    : undefined;
  const metaParent = typeof meta?.parentConversationId === "string" && meta.parentConversationId
    ? meta.parentConversationId
    : undefined;
  const rootId = typeof meta?.rootConversationId === "string" && meta.rootConversationId
    ? meta.rootConversationId
    : undefined;
  const topDepth = typeof source.nestingDepth === "number" ? source.nestingDepth : 0;
  const metaDepth = typeof meta?.nestingDepth === "number" ? meta.nestingDepth : 0;
  const hasSubagentSpec = Boolean(meta?.subagentSpec);
  const parentConversationId = topParent || metaParent || (rootId && rootId !== sessionId ? rootId : undefined);
  const isChild = Boolean(parentConversationId || topDepth > 0 || metaDepth > 0 || hasSubagentSpec);
  return { isChild, ...(parentConversationId ? { parentConversationId } : {}) };
}

function extractRowProjectId(source: Payload | undefined): string | undefined {
  if (!source) return undefined;
  const metaPid = typeof source.trajectoryMetadata?.projectId === "string"
    ? source.trajectoryMetadata.projectId.trim()
    : "";
  if (metaPid) return metaPid;
  const topPid = typeof source.projectId === "string" ? source.projectId.trim() : "";
  return topPid || undefined;
}

function awaitSignal<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      value => { signal.removeEventListener("abort", onAbort); resolve(value); },
      err => { signal.removeEventListener("abort", onAbort); reject(err); },
    );
  });
}

function cloneCatalog(catalog: Catalog): Catalog {
  return {
    ...catalog,
    ...(catalog.availableModels ? { availableModels: catalog.availableModels.slice() } : {}),
  };
}

async function mapConcurrent<T, R>(
  items: readonly T[],
  limit: number,
  worker: (item: T) => Promise<R>,
): Promise<R[]> {
  if (!items.length) return [];
  const results = new Array<R>(items.length);
  let cursor = 0;
  const count = Math.min(limit, items.length);
  await Promise.all(Array.from({ length: count }, async () => {
    while (cursor < items.length) {
      const i = cursor++;
      results[i] = await worker(items[i]!);
    }
  }));
  return results;
}

function parseTurnDiffEdits(diff: Payload | undefined): Payload[] {
  return Object.entries<Payload>(diff?.fileDiffs ?? {}).flatMap(([uri, file]) => {
    const path = localFolder(uri);
    return path ? [{ type: "diff", path, oldText: file.originalContents ?? "", newText: file.modifiedContents ?? "" }] : [];
  });
}

type Lease = Awaited<ReturnType<Handoff["acquire"]>>;
type Catalog = NonNullable<AgySessionSetupResult["models"]>;
interface Session extends Projection {
  queue: NativeQueue;
  catalog: Catalog;
  active?: Promise<{ stopReason: string }>;
  wasRunning?: boolean;
  watching?: AbortController;
  reader?: StepWindow;

  reserved?: Lease;
  editing?: boolean;
  previews?: { backend: string; track: string; checked: Map<number, number> };
  backfill?: AbortController;
  command?: Payload[];
  observers: number;
  refreshing?: Promise<void>;
}
export interface RuntimeOptions {
  appDataDir: string;
  agyCommand: string;
  geminiDir: string;
  defaultCwd: string;
  env?: NodeJS.ProcessEnv;
  native: NativeOptions;
}

function outcome(view: RecordView) {
  let last: Payload | undefined;
  for (let i = view.steps.length - 1; i >= (view.startIndex ?? 0); i--) {
    const step = view.steps[i];
    if (step && !step.systemMessage && !isBackgroundTaskStep(step)) { last = step; break; }
  }
  return { stopReason: last?.status?.endsWith("_CANCELED") ? "cancelled" : "end_turn" };
}

function changed(state: Session, view: RecordView) {
  if (state.wasRunning || !view.idle) return true;
  if (state.steps.length !== view.steps.length) return true;
  const start = view.startIndex ?? 0;
  for (let i = start; i < view.steps.length; i++) {
    if (!isDeepStrictEqual(state.steps[i], view.steps[i])) return true;
  }
  return false;
}

/** In-process port for the existing AAP timeline mapper. Only Connect requests cross the process boundary. */
export class NativeRuntime {
  isClosed = false;
  private readonly media = new MediaCache();
  private readonly stop = new AbortController();
  private readonly handoff: Handoff;
  // Drafts survive a session/close + load cycle, but cease to override history after send.
  private readonly draftModels = new Map<string, string>();
  private readonly createdCwds = new Map<string, string>();
  private lastPolicy?: AgyPermissionPreset[];
  private lastGlobalMode?: AgyPermissionPreset;
  private readonly sessions = new Map<string, Session>();
  private foregroundDepth = 0;
  private foregroundIdle?: Promise<void>;
  private releaseForeground?: () => void;
  private activeBackfill?: AbortController;
  private readonly children: ChildTimelines;
  private readonly listeners = new Set<AgyNotificationHandler>();
  private readonly closing = new Set<(reason?: string) => void>();
  private ask: AgyRequestHandler = async () => ({});
  constructor(private readonly options: RuntimeOptions) {
    const { appDataDir, geminiDir, native, defaultCwd, env } = options;
    const shared = appDataDir === "antigravity";
    const desktopDisabled = isDesktopIntegrationDisabled(native);
    this.handoff = new Handoff({
      desktop: shared && !desktopDisabled
        ? (typeof native.desktop === "function"
            ? native.desktop
            : () => findSidecar(native.pluginDirectory ?? join(geminiDir, ".aap")))
        : async () => undefined,
      running: shared ? native.desktopRunning ?? desktopRunning : async () => false,
      desktopDisabled: shared && desktopDisabled,
      managed: () => {
        if (native.managed) return native.managed(appDataDir);
        if (appDataDir === "antigravity-cli" && !(native.serverPath || env?.AGY_LANGUAGE_SERVER || process.env.AGY_LANGUAGE_SERVER || serverPath())) {
          if (resolve(geminiDir) !== resolve(env?.HOME ?? env?.USERPROFILE ?? homedir(), ".gemini")) {
            throw new AapError("unsupported_capability", "CLI Hub requires the configured home directory's .gemini profile");
          }
          return launchHub(options.agyCommand, defaultCwd, env);
        }
        return launch(native, appDataDir, geminiDir, defaultCwd, env);
      },
      idleMs: native.idleMs,
    });
    this.children = new ChildTimelines(this.handoff, this.stop.signal,
      params => this.emit("session/update", params), (...args) => this.ask(...args));
  }

  private homeDir(): string {
    return this.options.env?.HOME || this.options.env?.USERPROFILE || homedir();
  }

  onClose(fn: (reason?: string) => void) { this.closing.add(fn); return () => { this.closing.delete(fn); }; }
  onNotification(fn: AgyNotificationHandler) { this.listeners.add(fn); return () => { this.listeners.delete(fn); }; }
  onRequest(fn: AgyRequestHandler) { this.ask = fn; }
  private emit(method: string, body: Payload) { for (const fn of this.listeners) void fn(method, body); }

  private async withForeground<T>(fn: () => Promise<T>): Promise<T> {
    if (++this.foregroundDepth === 1) {
      this.foregroundIdle = new Promise<void>(resolve => { this.releaseForeground = resolve; });
    }
    try { return await fn(); }
    finally {
      if (--this.foregroundDepth === 0) {
        this.releaseForeground?.();
        this.releaseForeground = undefined;
        this.foregroundIdle = undefined;
      }
    }
  }

  private async waitForForegroundIdle(signal: AbortSignal): Promise<boolean> {
    while (this.foregroundDepth > 0) {
      if (signal.aborted || this.isClosed) return false;
      const waitIdle = this.foregroundIdle;
      if (!waitIdle) break;
      await Promise.race([
        waitIdle,
        new Promise<void>(resolve => {
          if (signal.aborted) resolve();
          else signal.addEventListener("abort", () => resolve(), { once: true });
        }),
      ]);
    }
    return !signal.aborted && !this.isClosed;
  }

  async close() {
    if (this.isClosed) return;
    this.isClosed = true;
    this.activeBackfill?.abort();
    this.stop.abort();
    for (const id of this.sessions.keys()) this.forget(id);
    await this.handoff.close();
    this.media.close();
    for (const fn of this.closing) fn();
  }

  private forget(id: string) {
    const state = this.sessions.get(id);
    state?.watching?.abort();
    state?.reader?.close();
    state?.backfill?.abort();
    state?.reserved?.release();
    state?.approvals.forEach(ctrl => ctrl.abort());
    this.children.forget(id);
    this.sessions.delete(id);
  }
  private session(id: string): Session {
    let session = this.sessions.get(id);
    if (!session) {
      session = { media: this.media, queue: new NativeQueue(), steps: [], catalog: {}, approvals: new Map(), observers: 0 };
      this.sessions.set(id, session);
    }
    return session;
  }

  canCreate() { return this.handoff.canCreate(); }

  private authCache?: {
    backend: string;
    expires: number;
    result: Promise<{ authenticated: boolean; label?: string }>;
  };

  async auth(signal?: AbortSignal, explicit = false) {
    const read = (server: Backend) => {
      const cached = this.authCache;
      if (!explicit && cached?.backend === server.id && cached.expires > Date.now()) return cached.result;
      const result = this.readAuth(server, signal);
      this.authCache = { backend: server.id, expires: Date.now() + 15_000, result };
      void result.catch(() => { if (this.authCache?.result === result) this.authCache = undefined; });
      return result;
    };
    if (explicit) return this.handoff.inspect(read);
    // Discovery must neither launch a server nor extend its idle lifetime.
    const server = await this.handoff.current();
    if (server && !server.exited) return read(server);
  }

  private async readAuth(server: Backend, signal?: AbortSignal) {
    const timeout = AbortSignal.timeout(2000);
    const stop = signal ? AbortSignal.any([signal, timeout]) : timeout;
    const { authResult } = await server.call("GetAuthStatus", {}, stop);
    if (!authResult?.hasValidAuth) return { authenticated: false };
    const { userStatus } = await server.call("GetUserStatus", {}, stop).catch(() => ({ userStatus: undefined }));
    const label = userStatus?.email || userStatus?.name;
    return { authenticated: true, label: typeof label === "string" ? label : undefined };
  }

  private modelsCache = new WeakMap<Backend, { expires: number; catalog: Catalog }>();
  private modelsInFlight = new WeakMap<Backend, Promise<Catalog>>();
  private policyCache = new WeakMap<Backend, { expires: number; allowed: AgyPermissionPreset[] }>();
  private policyInFlight = new WeakMap<Backend, Promise<AgyPermissionPreset[]>>();
  private globalModeCache = new WeakMap<Backend, { expires: number; mode: AgyPermissionPreset }>();
  private globalModeInFlight = new WeakMap<Backend, Promise<AgyPermissionPreset>>();
  private commandsCache = new WeakMap<Backend, Map<string, { expires: number; entries: Map<string, Payload> }>>();
  private commandsInFlight = new WeakMap<Backend, Map<string, Promise<Map<string, Payload>>>>();
  private knownModes = new WeakMap<Backend, Map<string, { mode: AgyPermissionPreset; expires: number }>>();
  private modesInFlight = new WeakMap<Backend, Promise<Map<string, AgyPermissionPreset>>>();
  private projectsCache = new WeakMap<Backend, { expires: number; folders: Map<string, string[]>; missing: Set<string> }>();
  private projectsInFlight = new WeakMap<Backend, Promise<Map<string, string[]>>>();
  private metadataSummaryCache = new WeakMap<Backend, Map<string, CachedMetadataSummary>>();
  private liveSummariesBackend?: Backend;

  private async getProjectFolders(server: Backend, signal?: AbortSignal, fresh = false): Promise<Map<string, string[]>> {
    if (!fresh) {
      const cached = this.projectsCache.get(server);
      if (cached && cached.expires > Date.now()) return cached.folders;
      let pending = this.projectsInFlight.get(server);
      if (!pending) {
        pending = readProjectFolders(server, this.stop.signal)
          .then(folders => {
            this.projectsCache.set(server, { folders, missing: new Set(), expires: Date.now() + PROJECTS_CACHE_MS });
            return folders;
          })
          .catch(() => new Map<string, string[]>())
          .finally(() => {
            if (this.projectsInFlight.get(server) === pending) this.projectsInFlight.delete(server);
          });
        this.projectsInFlight.set(server, pending);
      }
      return awaitSignal(pending, signal);
    }
    try {
      const folders = await readProjectFolders(server, signal);
      this.projectsCache.set(server, { folders, missing: new Set(), expires: Date.now() + PROJECTS_CACHE_MS });
      return folders;
    } catch {
      signal?.throwIfAborted();
      return this.projectsCache.get(server)?.folders ?? new Map<string, string[]>();
    }
  }

  private async ensureProjectFoldersForIds(
    server: Backend,
    projectFolders: Map<string, string[]>,
    projectIds: Iterable<string | undefined>,
    signal?: AbortSignal,
  ): Promise<Map<string, string[]>> {
    const entry = this.projectsCache.get(server);
    const missing = entry?.missing;
    const unknown: string[] = [];
    for (const pid of projectIds) {
      if (!pid || pid === "outside-of-project" || pid === "default-cli-project") continue;
      if (projectFolders.has(pid) || missing?.has(pid)) continue;
      unknown.push(pid);
    }
    if (!unknown.length) return projectFolders;
    const refreshed = await this.getProjectFolders(server, signal, true);
    const refreshedEntry = this.projectsCache.get(server);
    if (refreshedEntry) {
      for (const pid of unknown) {
        if (!refreshed.has(pid)) refreshedEntry.missing.add(pid);
      }
    }
    return refreshed;
  }

  private async getModels(server: Backend, signal?: AbortSignal, requireReady = false): Promise<Catalog> {
    const cached = this.modelsCache.get(server);
    if (cached && cached.expires > Date.now() && (!requireReady || (cached.catalog.availableModels?.length ?? 0) > 0)) {
      return cloneCatalog(cached.catalog);
    }
    let pending = this.modelsInFlight.get(server);
    if (!pending) {
      pending = models(server, this.stop.signal, requireReady).then(catalog => {
        if ((catalog.availableModels?.length ?? 0) > 0) {
          this.modelsCache.set(server, { catalog, expires: Date.now() + MODELS_CACHE_MS });
        }
        return catalog;
      }).finally(() => {
        if (this.modelsInFlight.get(server) === pending) this.modelsInFlight.delete(server);
      });
      this.modelsInFlight.set(server, pending);
    }
    const resolved = await awaitSignal(pending, signal);
    if (requireReady && !(resolved.availableModels?.length ?? 0)) {
      const retry = await models(server, signal, true);
      if ((retry.availableModels?.length ?? 0) > 0) {
        this.modelsCache.set(server, { catalog: retry, expires: Date.now() + MODELS_CACHE_MS });
      }
      return cloneCatalog(retry);
    }
    return cloneCatalog(resolved);
  }

  private async permissionPolicy(backend: Backend, signal?: AbortSignal, fresh = false) {
    if (!fresh) {
      const cached = this.policyCache.get(backend);
      if (cached && cached.expires > Date.now()) {
        return cached.allowed.slice();
      }
      let pending = this.policyInFlight.get(backend);
      if (!pending) {
        pending = policyFor(backend, this.stop.signal).then(allowed => {
          this.policyCache.set(backend, { allowed, expires: Date.now() + POLICY_CACHE_MS });
          this.lastPolicy = backend.kind === "managed" && allowed.length ? allowed : undefined;
          return allowed;
        }).finally(() => {
          if (this.policyInFlight.get(backend) === pending) this.policyInFlight.delete(backend);
        });
        this.policyInFlight.set(backend, pending);
      }
      return (await awaitSignal(pending, signal)).slice();
    }
    const allowed = await policyFor(backend, signal);
    this.policyCache.set(backend, { allowed, expires: Date.now() + POLICY_CACHE_MS });
    // Only a managed backend can be retired and reused without a Sidecar.
    this.lastPolicy = backend.kind === "managed" && allowed.length ? allowed : undefined;
    return allowed;
  }

  private async globalMode(backend: Backend, signal?: AbortSignal, fresh = false): Promise<AgyPermissionPreset> {
    if (!fresh) {
      const cached = this.globalModeCache.get(backend);
      if (cached && cached.expires > Date.now()) return cached.mode;
      let pending = this.globalModeInFlight.get(backend);
      if (!pending) {
        pending = readGlobalMode(backend, {
          geminiDir: this.options.geminiDir,
          configDir: this.options.native.configDir,
          signal: this.stop.signal,
        }).then(mode => {
          this.globalModeCache.set(backend, { mode, expires: Date.now() + POLICY_CACHE_MS });
          this.lastGlobalMode = backend.kind === "managed" ? mode : undefined;
          return mode;
        }).finally(() => {
          if (this.globalModeInFlight.get(backend) === pending) this.globalModeInFlight.delete(backend);
        });
        this.globalModeInFlight.set(backend, pending);
      }
      return awaitSignal(pending, signal);
    }
    const mode = await readGlobalMode(backend, {
      geminiDir: this.options.geminiDir,
      configDir: this.options.native.configDir,
      signal,
    });
    this.globalModeCache.set(backend, { mode, expires: Date.now() + POLICY_CACHE_MS });
    this.lastGlobalMode = backend.kind === "managed" ? mode : undefined;
    return mode;
  }

  private async getCommands(server: Backend, id: string, projectId: string, model?: string, signal?: AbortSignal, fresh = false) {
    if (!model) return new Map<string, Payload>();
    const key = `${projectId}\0${model}`;
    let cache = this.commandsCache.get(server);
    if (!cache) {
      cache = new Map();
      this.commandsCache.set(server, cache);
    }
    if (!fresh) {
      const hit = cache.get(key);
      if (hit && hit.expires > Date.now()) return hit.entries;
      let inFlight = this.commandsInFlight.get(server);
      if (!inFlight) {
        inFlight = new Map();
        this.commandsInFlight.set(server, inFlight);
      }
      let pending = inFlight.get(key);
      if (!pending) {
        const map = inFlight;
        pending = commands(server, id, projectId, model, this.stop.signal).then(entries => {
          cache!.set(key, { entries, expires: Date.now() + COMMANDS_CACHE_MS });
          return entries;
        }).finally(() => {
          if (map.get(key) === pending) map.delete(key);
        });
        map.set(key, pending);
      }
      return awaitSignal(pending, signal);
    }
    const entries = await commands(server, id, projectId, model, signal);
    cache.set(key, { entries, expires: Date.now() + COMMANDS_CACHE_MS });
    return entries;
  }

  private setKnownMode(server: Backend | undefined, id: string, mode: AgyPermissionPreset) {
    if (!server) return;
    let map = this.knownModes.get(server);
    if (!map) {
      map = new Map();
      this.knownModes.set(server, map);
    }
    map.set(id, { mode, expires: Date.now() + MODE_CACHE_MS });
  }

  private recordModes(server: Backend, items: ReadonlyArray<{ sessionId: string; nativeMode?: AgyPermissionPreset }>) {
    let map = this.knownModes.get(server);
    if (!map) {
      map = new Map();
      this.knownModes.set(server, map);
    }
    const expires = Date.now() + MODE_CACHE_MS;
    for (const item of items) {
      if (item.nativeMode) map.set(item.sessionId, { mode: item.nativeMode, expires });
    }
  }

  private async resolveMode(server: Backend, id: string, signal?: AbortSignal): Promise<AgyPermissionPreset | undefined> {
    const hit = this.knownModes.get(server)?.get(id);
    if (hit && (this.liveSummariesBackend === server || hit.expires > Date.now())) {
      return hit.mode;
    }
    let pending = this.modesInFlight.get(server);
    if (!pending) {
      pending = (async () => {
        const fallback = await this.globalMode(server, this.stop.signal);
        const all = await readModes(server, this.stop.signal, fallback);
        let map = this.knownModes.get(server);
        if (!map) {
          map = new Map();
          this.knownModes.set(server, map);
        }
        const expires = Date.now() + MODE_CACHE_MS;
        for (const [sid, mode] of all) map.set(sid, { mode, expires });
        return all;
      })().finally(() => {
        if (this.modesInFlight.get(server) === pending) this.modesInFlight.delete(server);
      });
      this.modesInFlight.set(server, pending);
    }
    return (await awaitSignal(pending, signal)).get(id);
  }

  async permissionOptions(signal?: AbortSignal) {
    if (!await this.handoff.canCreate()) return [];
    const backend = await this.handoff.current();
    if ((!backend || backend.exited) && this.lastPolicy) return this.lastPolicy;
    // Unlike passive agent discovery, opening the composer may probe a cold backend.
    try { return await this.handoff.inspect(server => this.permissionPolicy(server, signal)); }
    catch { signal?.throwIfAborted(); return []; }
  }

  async defaultMode(signal?: AbortSignal): Promise<AgyPermissionPreset> {
    const localFallback = () => readConfigPermissionPreset(this.options.geminiDir, this.options.native.configDir) ?? "default";
    if (!await this.handoff.canCreate()) return localFallback();
    const backend = await this.handoff.current();
    if ((!backend || backend.exited) && this.lastGlobalMode) return this.lastGlobalMode;
    try { return await this.handoff.inspect(server => this.globalMode(server, signal)); }
    catch { signal?.throwIfAborted(); return localFallback(); }
  }

  async catalog(signal?: AbortSignal) {
    return this.handoff.inspect(server => this.getModels(server, signal, true));
  }

  private async list(signal?: AbortSignal) {
    return this.handoff.inspect(async backend => {
      const [{ trajectorySummaries = {} }, fallback, initialProjectFolders] = await Promise.all([
        backend.call("GetAllCascadeTrajectories", {}, signal),
        this.globalMode(backend, signal),
        this.getProjectFolders(backend, signal),
      ]);
      const projectFolders = await this.ensureProjectFoldersForIds(
        backend,
        initialProjectFolders,
        Object.values(trajectorySummaries as Record<string, Payload>).map(row => extractRowProjectId(row)),
        signal,
      );
      const sessions = this.summaries(trajectorySummaries, false, fallback, projectFolders);
      await this.enrichAmbiguousSummaries(
        backend,
        trajectorySummaries,
        sessions,
        projectFolders,
        signal,
        METADATA_BACKFILL_BATCH_LIMIT,
      );
      this.recordModes(backend, sessions);
      return { sessions };
    });
  }

  private summaries(
    rows: Record<string, Payload>,
    partial = false,
    fallback: AgyPermissionPreset = "default",
    projectFolders: ReadonlyMap<string, readonly string[]> = new Map(),
  ) {
    const homeDir = this.homeDir();
    return Object.entries(rows).map(([sessionId, row]) => {
      let { isChild, parentConversationId } = extractChildMetadata(sessionId, row);
      const title = row.annotations?.title || row.summary;
      if (!isChild && isConversationInternalSync(this.options.geminiDir, this.options.appDataDir, sessionId)) {
        isChild = true;
      }
      if ((!isChild || !parentConversationId) && !title) {
        const transcriptParent = readTranscriptSubagentParentSync(
          this.options.geminiDir,
          this.options.appDataDir,
          sessionId,
        );
        if (transcriptParent) {
          parentConversationId = transcriptParent;
          isChild = true;
        }
      }
      const projectId = extractRowProjectId(row);
      const workspaceFolders = extractWorkspaceFolders(row);
      let cwd = resolveRowCwd({ projectId, workspaceFolders, projectFolders, homeDir });
      if (!cwd || isHomeFolder(cwd, homeDir)) {
        const diskFolder = readConversationWorkspaceFolderSync(
          this.options.geminiDir,
          this.options.appDataDir,
          sessionId,
          homeDir,
        );
        if (diskFolder && (!cwd || !isHomeFolder(diskFolder, homeDir))) {
          cwd = diskFolder;
        }
      }
      const createdCwd = this.createdCwds.get(sessionId);
      if (createdCwd && (!cwd || (isHomeFolder(cwd, homeDir) && !isHomeFolder(createdCwd, homeDir)))) {
        cwd = createdCwd;
      }
      return {
        sessionId,
        nativeMode: partial && row.annotations === undefined ? undefined : nativePreset(row.annotations?.permissionPreset, fallback),
        title,
        parentConversationId,
        archived: partial && row.annotations === undefined ? undefined : !!row.annotations?.archived,
        stepCount: typeof row.stepCount === "number" ? row.stepCount : 0,
        ...(isChild ? { isChild: true } : {}),
        cwd,
        updatedAt: row.lastModifiedTime || row.createdTime,
        createdAt: row.createdTime,
      };
    });
  }

  private async enrichAmbiguousSummaries(
    backend: Backend,
    rows: Record<string, Payload>,
    sessions: ReturnType<NativeRuntime["summaries"]>,
    projectFolders: Map<string, string[]>,
    signal: AbortSignal | undefined,
    fetchLimit: number,
  ): Promise<void> {
    const homeDir = this.homeDir();
    const now = Date.now();
    let cache = this.metadataSummaryCache.get(backend);
    if (!cache) {
      cache = new Map();
      this.metadataSummaryCache.set(backend, cache);
    }

    const toFetch: Array<{ entry: (typeof sessions)[number]; row: Payload }> = [];
    const applyMeta = (
      entry: (typeof sessions)[number],
      row: Payload,
      meta: CachedMetadataSummary,
      folders: ReadonlyMap<string, readonly string[]>,
    ) => {
      if (meta.isChild) {
        entry.isChild = true;
        if (meta.parentConversationId && !entry.parentConversationId) {
          entry.parentConversationId = meta.parentConversationId;
        }
        return;
      }
      const workspaceFolders = meta.workspaces.length ? meta.workspaces : extractWorkspaceFolders(row);
      const resolved = resolveRowCwd({
        projectId: meta.projectId,
        workspaceFolders,
        projectFolders: folders,
        homeDir,
      });
      const createdCwd = this.createdCwds.get(entry.sessionId);
      if (createdCwd && (!resolved || (isHomeFolder(resolved, homeDir) && !isHomeFolder(createdCwd, homeDir)))) {
        entry.cwd = createdCwd;
      } else if (resolved) {
        entry.cwd = resolved;
      }
    };

    for (const entry of sessions) {
      if (entry.isChild || entry.archived) continue;
      const createdCwd = this.createdCwds.get(entry.sessionId);
      if (createdCwd && !isHomeFolder(createdCwd, homeDir)) continue;
      const row = rows[entry.sessionId];
      if (!row || extractRowProjectId(row)) continue;
      if (entry.cwd && !isHomeFolder(entry.cwd, homeDir)) continue;

      const hit = cache.get(entry.sessionId);
      if (hit && hit.expires > now) {
        applyMeta(entry, row, hit, projectFolders);
      } else if (fetchLimit > 0) {
        toFetch.push({ entry, row });
      }
    }

    if (!toFetch.length) return;
    toFetch.sort((a, b) => (b.entry.updatedAt ?? "").localeCompare(a.entry.updatedAt ?? ""));
    const batch = toFetch.slice(0, fetchLimit);

    const fetched = await mapConcurrent(batch, METADATA_BACKFILL_CONCURRENCY, async ({ entry, row }) => {
      const timeout = AbortSignal.timeout(2000);
      const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
      const res = await backend
        .call("GetConversationMetadata", { conversationId: entry.sessionId }, combined)
        .catch(() => undefined);
      if (!res?.metadata) return undefined;
      const m = res.metadata as Payload;
      const child = extractChildMetadata(entry.sessionId, m);
      const pid = typeof m.projectId === "string" && m.projectId.trim() ? m.projectId.trim() : undefined;
      const record: CachedMetadataSummary = {
        expires: Date.now() + METADATA_SUMMARY_CACHE_MS,
        ...(pid ? { projectId: pid } : {}),
        workspaces: extractWorkspaceFolders(m),
        ...(child.isChild ? { isChild: true } : {}),
        ...(child.parentConversationId ? { parentConversationId: child.parentConversationId } : {}),
      };
      if (cache!.size >= METADATA_SUMMARY_CACHE_MAX) {
        const oldest = cache!.keys().next().value;
        if (oldest !== undefined) cache!.delete(oldest);
      }
      cache!.set(entry.sessionId, record);
      return { entry, row, record };
    });

    const activeProjectFolders = await this.ensureProjectFoldersForIds(
      backend,
      projectFolders,
      fetched.map(item => item?.record.projectId),
      signal,
    );

    for (const item of fetched) {
      if (!item) continue;
      applyMeta(item.entry, item.row, item.record, activeProjectFolders);
    }
  }

  private subscription?: AbortController;
  private subscribers = 0;
  watchSummaries() {
    if (++this.subscribers === 1) {
      const ctrl = this.subscription = new AbortController();
      const signal = AbortSignal.any([ctrl.signal, this.stop.signal]);
      void this.subscribe(signal).catch(() => {});
    }
    return () => { if (--this.subscribers === 0) this.subscription?.abort(); };
  }

  private async subscribe(signal: AbortSignal) {
    let delay = 500;
    while (!signal.aborted) {
      let activeServer: Backend | undefined;
      try {
        const server = await this.handoff.current();
        if (server?.kind === "desktop") {
          for await (const reply of server.stream("JetboxSubscribeToSummaries", {}, signal)) {
            signal.throwIfAborted();
            activeServer = server;
            this.liveSummariesBackend = server;
            const [fallback, initialProjectFolders] = await Promise.all([
              this.globalMode(server, signal).catch(
                () => readConfigPermissionPreset(this.options.geminiDir, this.options.native.configDir) ?? "default",
              ),
              this.getProjectFolders(server, signal),
            ]);
            const updates = (reply.updates ?? {}) as Record<string, Payload>;
            const projectFolders = await this.ensureProjectFoldersForIds(
              server,
              initialProjectFolders,
              Object.values(updates).map(row => extractRowProjectId(row)),
              signal,
            );
            const sessions = this.summaries(updates, true, fallback, projectFolders);
            await this.enrichAmbiguousSummaries(
              server,
              updates,
              sessions,
              projectFolders,
              signal,
              sessions.length <= METADATA_STREAM_BACKFILL_LIMIT ? METADATA_STREAM_BACKFILL_LIMIT : 0,
            );
            this.recordModes(server, sessions);
            const deletes: string[] = reply.deletes ?? [];
            if (deletes.length) {
              const modeMap = this.knownModes.get(server);
              if (modeMap) for (const deletedId of deletes) modeMap.delete(deletedId);
            }
            this.emit("native/summaries", { sessions, deletes });
            delay = 500;
          }
        }
      } catch { signal.throwIfAborted(); }
      finally {
        if (activeServer && this.liveSummariesBackend === activeServer) this.liveSummariesBackend = undefined;
      }
      await wait(delay, undefined, { signal });
      delay = Math.min(delay * 2, 10000);
    }
  }

  private async create(cwd: string, draft: Payload = {}, signal?: AbortSignal) {
    let allowedModes: AgyPermissionPreset[] = [];
    let hostDefault: AgyPermissionPreset = "default";
    let catalog: Catalog = {};
    let availableCommands: ReturnType<typeof commandList> = [];
    let createdOn: Backend | undefined;
    const id = await this.handoff.create(async server => {
      createdOn = server;
      catalog = await this.getModels(server, signal, true);
      [allowedModes, hostDefault] = await Promise.all([
        this.permissionPolicy(server, signal, true),
        this.globalMode(server, signal, true),
      ]);
      if (draft.mode !== undefined && !isAgyPermissionPreset(draft.mode))
        throw new AapError("invalid_argument", "Unknown Antigravity permission preset");
      if (draft.mode && draft.mode !== hostDefault && !allowedModes.includes(draft.mode))
        throw new AapError("unsupported_capability", "Permission preset unavailable under host policy");
      selectCreationModel(catalog, draft);
      const projectId = await projectFor(server, cwd, signal);
      if (!projectId) throw new AapError("invalid_argument", "Antigravity project unavailable");
      if (!this.projectsCache.get(server)?.folders.has(projectId)) {
        this.projectsCache.delete(server);
      }
      const { cascadeId } = await server.call("StartCascade", {
        source: "CORTEX_TRAJECTORY_SOURCE_JETBOX",
        projectEnvConfig: { projectId, defaultProjectEnvironment: {} }, requestedModel: catalog.currentModelId,
      }, signal);
      if (!cascadeId) throw new Error("Antigravity did not return a conversation ID");
      const meta = await server.call("GetConversationMetadata", { conversationId: cascadeId }, signal);
      if (meta.metadata?.projectId !== projectId) throw new AapError("busy", "Antigravity selected a different project");
      availableCommands = commandList(await this.getCommands(server, cascadeId, projectId, catalog.currentModelId, signal));
      return cascadeId as string;
    });
    this.session(id).catalog = catalog;
    this.createdCwds.set(id, cwd);
    this.setKnownMode(createdOn ?? this.handoff.owner(id), id, hostDefault);
    if ((draft.model || draft.thought_level) && catalog.currentModelId) this.draftModels.set(id, catalog.currentModelId);
    return { ...setup(id, catalog), cwd, nativeMode: hostDefault, allowedModes, availableCommands, supportsRevert: this.handoff.owner(id)?.supportsRevert !== false };
  }

  private recordEditDiffs(state: Session, view: RecordView, index: number, edits: Payload[]): Payload[] {
    // A patch may contain only the latest edit. Earlier diffs still
    // belong to this turn until the nearest user input.
    const minIndex = view.startIndex ?? 0;
    const seen: Payload[] = [];
    for (let i = index - 1; i >= minIndex && !view.steps[i]?.userInput; i--) {
      const earlier = state.diffs?.get(i);
      if (earlier) seen.push(...earlier);
    }
    const changes = edits.filter(edit => !seen.some(old => isDeepStrictEqual(old, edit)));
    if (changes.length) (state.diffs ??= new Map()).set(index, changes);
    return changes;
  }

  private async update(id: string, state: Session, server: Backend, view: RecordView, indices?: number[]) {
    // GetTurnDiff aggregates a whole turn. Attach it once even when a model
    // uses several edit tools for the same file.
    const startIndex = view.startIndex ?? 0;
    // Completed edits in the same replayed turn all return the same cumulative
    // GetTurnDiff. A later live edit can still change it, so fetch that separately.
    const diffCandidates: number[] = [];
    if (indices) {
      for (const index of indices.slice().sort((a, b) => a - b)) {
        const step = view.steps[index];
        if (step?.codeAction && step.status?.endsWith("_DONE") && !isDeepStrictEqual(state.steps[index], step)) {
          diffCandidates.push(index);
        }
      }
    } else {
      let edited = false;
      for (let index = startIndex; index < view.steps.length; index++) {
        const step = view.steps[index];
        if (step?.userInput) edited = false;
        if (!edited && step?.codeAction && step.status?.endsWith("_DONE") && !isDeepStrictEqual(state.steps[index], step)) {
          diffCandidates.push(index);
          edited = true;
        }
      }
    }

    // A windowed replay is already large. Publish the timeline before requesting
    // any file contents or rollback previews, even when a single turn is huge.
    const defer = !indices && startIndex > 0;
    const split = indices ? 0 : defer ? diffCandidates.length : Math.max(0, diffCandidates.length - SYNC_DIFF_LIMIT);
    const syncDiffIndices = diffCandidates.slice(split);
    const olderDiffIndices = diffCandidates.slice(0, split);

    if (syncDiffIndices.length) {
      const fetched = await mapConcurrent(syncDiffIndices, DIFF_CONCURRENCY, async index => {
        const diff = await server.call("GetTurnDiff", { conversationId: id, stepIndex: index }, AbortSignal.timeout(3000))
          .catch(() => undefined);
        return [index, parseTurnDiffEdits(diff)] as const;
      });
      for (const [index, edits] of fetched) {
        this.recordEditDiffs(state, view, index, edits);
      }
    }

    const checklist = await this.checklist(id, state, server, view, indices);
    projectSteps(id, view, state, server, update => this.emit("session/update", { sessionId: id, update }),
      this.ask, indices);
    if (checklist) this.emit("native/checklist", { sessionId: id, args: checklist });
    state.wasRunning = !view.idle;
    const backfillSignal = (!indices && (olderDiffIndices.length || server.supportsRevert !== false))
      ? this.resetBackfill(state)
      : state.backfill?.signal;
    if (olderDiffIndices.length && backfillSignal) {
      void this.backfillDiffs(id, state, server, view, olderDiffIndices, backfillSignal);
    }
    if (server.supportsRevert !== false && view.idle) await this.checkpoints(id, state, server, view, backfillSignal, defer);
    if (!indices || view.idle || indices.some(i => view.steps[i]?.invokeSubagent)) await this.children.update(id, server, view);
  }

  // PROD_UI omits tool arguments. Ask for just the latest completed todo
  // step at FULL verbosity, then discard all fields except its checklist.
  private async checklist(id: string, state: Session, server: Backend, view: RecordView, indices?: number[]) {
    const start = view.startIndex ?? 0;
    for (let i = view.steps.length - 1; i >= start; --i) {
      const step = view.steps[i];
      const call = step?.metadata?.toolCall;
      if (call?.name !== "update_steps" || !call.id || !step?.status?.endsWith("_DONE")) continue;
      if ((indices && !indices.includes(i)) || isDeepStrictEqual(step, state.steps[i])) return;
      try {
        const actual = call.argumentsJson ? call : (await slice(server, id, view.track, i, i + 1,
          AbortSignal.any([this.stop.signal, AbortSignal.timeout(1500)]), true))[0]?.metadata?.toolCall;
        if (actual?.id !== call.id || actual.name !== call.name) return;
        const args = JSON.parse(actual.argumentsJson);
        if (!args?.steps) return;
        return { steps: args.steps };
      } catch { return; }
    }
  }

  private resetBackfill(state: Session): AbortSignal {
    this.activeBackfill?.abort();
    state.backfill?.abort();
    const ctrl = new AbortController();
    state.backfill = ctrl;
    this.activeBackfill = ctrl;
    return AbortSignal.any([this.stop.signal, ctrl.signal]);
  }

  private async backfillDiffs(
    id: string,
    state: Session,
    server: Backend,
    view: RecordView,
    olderIndices: number[],
    signal: AbortSignal,
  ) {
    // Defer slightly so immediate follow-up foreground requests never contend with backfill.
    try { await wait(80, undefined, { signal }); } catch { return; }
    for (const index of olderIndices.reverse()) {
      if (!await this.waitForForegroundIdle(signal)) return;
      if (signal.aborted || this.isClosed || server.exited || this.sessions.get(id) !== state) return;
      const diff = await server.call(
        "GetTurnDiff",
        { conversationId: id, stepIndex: index },
        AbortSignal.any([signal, AbortSignal.timeout(3000)]),
      ).catch(() => undefined);
      if (signal.aborted || this.isClosed || this.sessions.get(id) !== state) return;
      const changes = this.recordEditDiffs(state, view, index, parseTurnDiffEdits(diff));
      const step = view.steps[index];
      if (!changes.length || !step) continue;
      const toolCallId = view.track + ":" + index;
      this.emit("native/tool_diff", {
        sessionId: id,
        toolCallId,
        tool: { toolCallId, ...toolDetails(step, changes), status: "completed" },
      });
    }
  }

  private async checkpoints(id: string, state: Session, server: Backend, view: RecordView, bgSignal?: AbortSignal, defer = false) {
    if (state.previews?.backend !== server.id || state.previews.track !== view.track) {
      state.previews = { backend: server.id, track: view.track, checked: new Map() };
    }
    const { checked } = state.previews;
    const startIndex = view.startIndex ?? 0;
    let lastEdit = -1;
    for (let i = startIndex; i < view.steps.length; i++) {
      if (view.steps[i]?.codeAction) lastEdit = i;
    }
    if (lastEdit < 0) return;
    // The preview includes all edits after this boundary. Retry an empty
    // result after another edit, and retry transient errors on the next read.
    const starts: number[] = [];
    for (let i = startIndex; i <= lastEdit; i++) {
      if (hasPrompt(view.steps[i])) starts.push(i);
    }
    const pending = starts.slice(1).filter(i => (checked.get(i) ?? -1) < lastEdit);
    if (!pending.length) return;

    const runBatch = async (batch: number[], signal?: AbortSignal) => {
      await Promise.all(batch.map(async index => {
        if (signal?.aborted) return;
        const timeout = AbortSignal.timeout(2000);
        const result = await server.call(
          "GetRevertPreview",
          { cascadeId: id, stepIndex: index - 1 },
          signal ? AbortSignal.any([signal, timeout]) : timeout,
        ).catch(() => undefined);
        if (!result || signal?.aborted) return;
        const restorable = Boolean(result.codeEditPreviews?.length);
        checked.set(index, restorable ? Infinity : lastEdit);
        if (restorable) this.emit("native/checkpoint", { sessionId: id, next: view.track + ":" + index });
      }));
    };

    const split = defer ? pending.length : Math.max(0, pending.length - SYNC_CHECKPOINT_LIMIT);
    const olderPending = pending.slice(0, split);
    if (split < pending.length) await runBatch(pending.slice(split));

    if (olderPending.length) {
      const signal = bgSignal ?? this.stop.signal;
      void (async () => {
        try { await wait(120, undefined, { signal }); } catch { return; }
        const newestFirst = olderPending.slice().reverse();
        for (let offset = 0; offset < newestFirst.length; offset += 2) {
          if (!await this.waitForForegroundIdle(signal)) return;
          if (signal.aborted || this.isClosed || server.exited || this.sessions.get(id) !== state) return;
          if (state.active || state.editing || state.previews?.backend !== server.id || state.previews.track !== view.track) return;
          await runBatch(newestFirst.slice(offset, offset + 2), signal);
        }
      })();
    }
  }

  child(id: string, child: string, blocks?: AgyContentBlock[], signal?: AbortSignal) {
    return this.children.control(id, child, this.session(id).catalog.currentModelId, blocks, signal);
  }

  private async load(id: string, replay: boolean, signal?: AbortSignal) {
    return this.withForeground(async () => {
    const lease = await this.handoff.acquire(id, signal, replay);
    const state = this.session(id);
    state.reader?.close();
    state.reader = lease.reader;
    try {
      const [catalog, allowedModes, projectFolders] = await Promise.all([
        this.getModels(lease.backend, signal),
        this.permissionPolicy(lease.backend, signal),
        this.getProjectFolders(lease.backend, signal),
      ]);
      const homeDir = this.homeDir();
      const viewWorkspaces = (lease.view.workspaceUris ?? [])
        .map(uri => localFolder(uri))
        .filter((folder): folder is string => Boolean(folder));
      let resolvedCwd = resolveRowCwd({
        projectId: lease.view.project,
        workspaceFolders: viewWorkspaces,
        projectFolders,
        homeDir,
      });
      const createdCwd = this.createdCwds.get(id);
      if (createdCwd && (!resolvedCwd || (isHomeFolder(resolvedCwd, homeDir) && !isHomeFolder(createdCwd, homeDir)))) {
        resolvedCwd = createdCwd;
      }
      state.catalog = catalog;
      let selected: string | undefined;
      for (let i = lease.view.steps.length - 1; i >= (lease.view.startIndex ?? 0); i--) {
        const step = lease.view.steps[i];
        if (step && hasPrompt(step)) {
          selected = step.userInput.userConfig?.plannerConfig?.planModel;
          break;
        }
      }
      const draft = this.draftModels.get(id);
      const available = (model: string | undefined) => state.catalog.availableModels?.some(e => e.modelId === model);
      if (draft && available(draft)) state.catalog.currentModelId = draft;
      else {
        this.draftModels.delete(id);
        if (selected && available(selected)) state.catalog.currentModelId = selected;
      }
      const commandsTask = this.getCommands(lease.backend, id, lease.view.project, state.catalog.currentModelId, signal);
      const modeTask = allowedModes.length ? this.resolveMode(lease.backend, id, signal).catch(() => undefined) : Promise.resolve(undefined);
      if (replay) {
        state.backfill?.abort();
        state.steps = [];
        state.diffs?.clear();
        state.previews = undefined;
        this.children.forget(id);
        if (lease.view.startIndex) this.emit("native/window", {
          sessionId: id,
          start: lease.view.startIndex,
          track: lease.view.track,
          ...(lease.view.priorTurns !== undefined ? { priorTurns: lease.view.priorTurns } : {}),
        });
        await this.update(id, state, lease.backend, lease.view);
      } else { state.steps = lease.view.steps; state.wasRunning = !lease.view.idle; }
      if (!lease.view.idle && !state.active) {
        setImmediate(() => this.watchExternal(id));
      }
      const [rawCommands, nativeMode] = await Promise.all([commandsTask, modeTask]);
      const availableCommands = commandList(rawCommands);
      return {
        ...setup(id, state.catalog),
        ...(resolvedCwd ? { cwd: resolvedCwd } : {}),
        nativeMode,
        allowedModes,
        availableCommands,
        supportsRevert: lease.backend.supportsRevert !== false,
        ...(lease.view.priorTurns !== undefined ? { priorTurns: lease.view.priorTurns } : {}),
        active: !lease.view.idle,
        ...outcome(lease.view),
      };
    } finally { lease.release(lease.view); }
    });
  }

  async earlier(id: string, window: HistoryWindow, before: number, limit: number, signal?: AbortSignal) {
    if (!Number.isSafeInteger(before) || before <= 0 || before > window.start) return { turns: [], has_more: false };
    const reader = this.sessions.get(id)?.reader;
    return this.withForeground(() => this.handoff.inspect(server =>
      historyPage(server, id, window.track, before, limit, this.media, signal,
        reader?.server.id === server.id ? reader : undefined)));
  }

  async remove(id: string, signal?: AbortSignal, onlyEmpty = false) {
    const lease = await this.handoff.acquire(id, signal);
    try {
      if (!lease.view.idle) throw new AapError("busy", "Cannot remove a running conversation");
      if (onlyEmpty && lease.view.steps.length) throw new AapError("busy", "The conversation already has content");
      await lease.backend.call("DeleteCascadeTrajectory", { cascadeId: id }, signal);
      this.knownModes.get(lease.backend)?.delete(id);
      this.metadataSummaryCache.get(lease.backend)?.delete(id);
      this.createdCwds.delete(id);
      this.draftModels.delete(id);
      this.handoff.forget(id);
      this.forget(id);
    } finally { lease.release(lease.view); }
  }

  async rewind(id: string, turns: Turn[], target: string, files: boolean, signal?: AbortSignal) {
    const state = this.session(id);
    if (state.editing || state.refreshing || state.active || state.reserved || this.children.busy(id)) {
      throw new AapError("busy", "Finish the current task first");
    }
    state.editing = true;
    try { await this.revert(id, state, turns, target, files, signal); }
    finally {
      state.editing = false;
      if (state.observers) this.watchExternal(id);
    }
  }

  private async revert(id: string, state: Session, turns: Turn[], target: string, files: boolean, signal?: AbortSignal) {
    state.watching?.abort();
    state.reader?.close();
    const lease = await this.handoff.acquire(id, signal);
    try {
      if (lease.backend.supportsRevert === false) throw new AapError("unsupported_capability", "Update the Antigravity Sidecar before rewinding");
      const index = boundary(turns, target, lease.view);
      if (index === lease.view.steps.length - 1) return;
      const request = { cascadeId: id, stepIndex: index };
      if (files) {
        const preview = await lease.backend.call("GetRevertPreview", request, signal);
        if (!preview.codeEditPreviews?.length) throw new AapError("unsupported_capability", "No restorable file changes at this turn");
      }
      await lease.backend.call("RevertToCascadeStep", { ...request, conversationOnly: !files }, signal);
      const result = await readView(lease.backend, id);
      lease.release(result);
      if (!result.idle || result.steps.length !== index + 1) throw new AapError("busy", "Check the updated Antigravity history");
      state.steps = result.steps;
    } finally { lease.release(); }
  }

  private async fork(id: string, signal?: AbortSignal, target?: { turns: Turn[]; id: string }) {
    const lease = await this.handoff.acquire(id, signal);
    try {
      if (!lease.view.idle || !lease.view.steps.length) throw new AapError("busy", "A completed turn is required to fork");
      const { newCascadeId } = await lease.backend.call("ForkConversation", {
        sourceCascadeId: id, forkAtStepIndex: target ? boundary(target.turns, target.id, lease.view) : lease.view.steps.length - 1,
      }, signal);
      return { sessionId: newCascadeId };
    } finally { lease.release(lease.view); }
  }

  async setMode(id: string, value: AgyPermissionPreset, signal?: AbortSignal) {
    const lease = await this.handoff.acquire(id, signal);
    try {
      if (!lease.view.idle) throw new AapError("busy", "Wait until the conversation is idle");
      this.lastPolicy = undefined;
      this.policyCache.delete(lease.backend);
      this.globalModeCache.delete(lease.backend);
      const fallback = await this.globalMode(lease.backend, signal, true);
      const allowed = await changeMode(lease.backend, id, value, signal, fallback);
      this.policyCache.set(lease.backend, { allowed, expires: Date.now() + POLICY_CACHE_MS });
      this.setKnownMode(lease.backend, id, value);
      if (lease.backend.kind === "managed") this.lastPolicy = allowed;
      return allowed;
    } finally { lease.release(lease.view); }
  }

  async annotate(id: string, annotations: Payload) {
    const lease = await this.handoff.acquire(id);
    try {
      await lease.backend.call("UpdateConversationAnnotations", { cascadeId: id, annotations, mergeAnnotations: true });
    } finally { lease.release(lease.view); }
  }

  /** A snapshot can be the first read after the desktop appended turns. Never
   * start a server just to refresh an already hydrated, idle conversation. */
  async refresh(id: string, signal?: AbortSignal) {
    const state = this.sessions.get(id);
    if (!state || state.editing || state.active || state.reserved || state.watching || !this.handoff.canObserveDesktop(id)) return;
    return state.refreshing ??= (async () => {
      const current = await this.handoff.current();
      if (current?.kind !== "desktop" || state.active || state.reserved ||
          (state.reader?.server.id === current.id && !state.reader.closed)) return;
      const lease = await this.handoff.acquire(id, signal);
      try {
        if (state.active || state.reserved || !changed(state, lease.view)) return;
        if (!lease.view.idle) {
          this.emit("native/start", { sessionId: id });
          await this.update(id, state, lease.backend, lease.view);
          this.watchExternal(id);
        } else {
          await this.update(id, state, lease.backend, lease.view);
          this.emit("native/end", { sessionId: id, ...outcome(lease.view) });
        }
      } finally { lease.release(lease.view); }
    })().finally(() => { state.refreshing = undefined; });
  }

  async prepare(id: string, signal?: AbortSignal, command?: CommandInvocation) {
    const state = this.session(id);
    if (state.refreshing) await state.refreshing;
    if (state.editing || state.active || state.reserved || state.wasRunning) throw new AapError("busy", "Antigravity is processing this conversation");
    state.watching?.abort();
    state.reader?.close();
    const lease = await this.handoff.acquire(id, signal);
    if (!lease.view.idle || state.editing || state.active || state.reserved) {
      lease.release(lease.view);
      throw new AapError("busy", "Wait for the current Antigravity turn");
    }
    state.reserved = lease;
    try {
      if (changed(state, lease.view)) {
        await this.update(id, state, lease.backend, lease.view);
        this.emit("native/end", { sessionId: id, ...outcome(lease.view) });
      }
      // A previous command catalog may belong to a retired backend or another model.
      if (command) state.command = commandItems(
        await commands(lease.backend, id, lease.view.project, state.catalog.currentModelId, signal), command);
    } catch (err) {
      this.releasePrepared(id);
      throw err;
    }
  }

  releasePrepared(id: string) {
    const state = this.sessions.get(id);
    if (!state) return;
    state.reserved?.release(state.reserved.view);
    state.reserved = undefined;
    state.command = undefined;
    if (state.observers) this.watchExternal(id);
  }

  private async send(id: string, blocks: AgyContentBlock[], clientMessageId = randomUUID() as string) {
    const state = this.session(id);
    const draft = this.draftModels.get(id);
    const body: Payload = (() => {
      try { return message(id, blocks, state.catalog.currentModelId); }
      catch (err) { this.releasePrepared(id); throw err; }
    })();
    body.clientMessageId = clientMessageId;
    body.deliveryStrategy = "MESSAGE_DELIVERY_STRATEGY_NEXT_INVOCATION";
    if (state.command) {
      body.items.unshift(...state.command);
      state.command = undefined;
    }
    if (state.active) {
      const active = state.active;
      const backend = this.handoff.owner(id);
      if (!backend) throw new AapError("busy", "Reconnect to the original conversation");
      await backend.call("SendUserCascadeMessage", body);
      if (draft === this.draftModels.get(id)) this.draftModels.delete(id);
      return active;
    }
    const lease = state.reserved ?? await this.handoff.acquire(id);
    state.reserved = undefined;
    const run = (async () => {
      try {
        await lease.backend.call("SendUserCascadeMessage", body);
        if (draft === this.draftModels.get(id)) this.draftModels.delete(id);
        lease.observe({ ...lease.view, idle: false });
        const final = await this.monitor(id, state, lease, lease.view.steps.length);
        lease.release(final);
        return outcome(final);
      } catch (err) {
        lease.release();
        throw err;
      } finally {
        state.active = undefined;
        if (state.observers && !this.isClosed) this.watchExternal(id);
      }
    })();
    state.active = run;
    return run;
  }

  async enqueue(id: string, blocks: AgyContentBlock[], client: string, signal?: AbortSignal) {
    const state = this.session(id);
    const backend = this.handoff.owner(id);
    if (!backend || !state.active || backend.supportsQueue === false || blocks.some(part => part.type !== "text")) return false;
    const draft = this.draftModels.get(id);
    await backend.call("SendUserCascadeMessage", {
      ...message(id, blocks, state.catalog.currentModelId), clientMessageId: client,
      deliveryStrategy: "MESSAGE_DELIVERY_STRATEGY_WHEN_IDLE",
    }, signal);
    if (draft === this.draftModels.get(id)) this.draftModels.delete(id);
    return true;
  }

  async dequeue(id: string, key: string, signal?: AbortSignal) {
    const target = this.session(id).queue.target(key);
    const server = this.handoff.owner(id);
    if (!server || !target) throw new AapError("busy", "Refresh the Antigravity queue");
    await server.call("DeleteAgentMessage", target, signal);
  }

  private receive(id: string, state: Session) {
    return (update: Payload, first: boolean) => {
      if (this.handoff.owner(id)?.supportsQueue !== false && (update.pendingAgentMessagesUpdate || first)) {
        const queued = state.queue.update(update.pendingAgentMessagesUpdate ?? {}, first);
        this.emit("native/queue", { sessionId: id, queued });
      }
      const window = update.contextWindowUsage;
      if (window) this.emit("session/update", { sessionId: id, update: {
        sessionUpdate: "usage_update", used: Number(window.estimatedTokensUsed) || undefined,
        size: Number(window.maxContextTokens) || undefined,
      } });
    };
  }

  private async monitor(id: string, state: Session, lease: Lease, previous: number) {
    const ctrl = new AbortController();
    const signal = AbortSignal.any([this.stop.signal, ctrl.signal]);
    let seen = previous < 0;
    const timeout = setTimeout(() => ctrl.abort(Error("Antigravity delivery could not be confirmed")), 15000);
    if (seen) clearTimeout(timeout);
    try {
      for await (const { view, indices } of followSteps(lease.backend, id, lease.view, signal, this.receive(id, state))) {
        if (!view.idle || view.steps.length > previous) {
          seen = true;
          clearTimeout(timeout);
        }
        if (!seen) continue;
        await this.update(id, state, lease.backend, view, indices);
        if (view.idle && !state.queue.pending) return view;
      }
      throw Error("Antigravity stream closed");
    } finally { clearTimeout(timeout); ctrl.abort(); }
  }

  observe(id: string) {
    const state = this.session(id);
    state.observers++;
    this.watchExternal(id);
    return () => { if (--state.observers === 0) state.watching?.abort(); };
  }

  private watchExternal(id: string) {
    const state = this.sessions.get(id);
    if (!state || state.editing || state.active || state.reserved || state.watching || this.isClosed) return;
    const ctrl = new AbortController();
    state.watching = ctrl;
    void (async () => {
      const server = await this.handoff.current();
      if (!server || ctrl.signal.aborted || state.active || state.reserved) return;
      if (state.reader && !state.reader.closed && state.reader.server.id === server.id) {
        await state.reader.observe(ctrl.signal, this.receive(id, state));
        if (ctrl.signal.aborted || state.active || state.reserved) return;
      }
      const initial = await this.handoff.acquire(id, ctrl.signal);
      let current = initial.view;
      initial.release(current);
      if (!changed(state, current)) {
        if (!state.observers) return;
        for await (const { view, indices } of followSteps(initial.backend, id, current, ctrl.signal, this.receive(id, state))) {
          if (!view.idle || (indices ? indices.some(i => !isDeepStrictEqual(state.steps[i], view.steps[i])) : changed(state, view))) break;
        }
      }
      if (ctrl.signal.aborted || state.active || state.reserved) return;
      // Acquire a writer hold only when a turn actually starts. Idle readers
      // must not keep a managed process alive or prevent desktop handoff.
      const lease = await this.handoff.acquire(id, ctrl.signal);
      if (ctrl.signal.aborted || state.active || state.reserved) { lease.release(lease.view); return; }
      this.emit("native/start", { sessionId: id });
      const work = (async () => {
        try {
          await this.update(id, state, lease.backend, lease.view);
          const final = lease.view.idle ? lease.view : await this.monitor(id, state, lease, -1);
          lease.release(final);
          return outcome(final);
        } finally { lease.release(); }
      })();
      state.active = work;
      try { this.emit("native/end", { sessionId: id, ...await work }); }
      finally { state.active = undefined; }
    })().catch(() => {
      if (!ctrl.signal.aborted && !this.isClosed) this.emit("native/disconnected", { sessionId: id });
    }).finally(() => {
      if (state.watching === ctrl) state.watching = undefined;
      if (state.observers && !this.isClosed && !state.active && !state.reserved) {
        setTimeout(() => { if (state.observers) this.watchExternal(id); }, 1500).unref();
      }
    });
  }

  async cancel(id: string) {
    const owner = this.handoff.owner(id);
    if (!owner) throw new AapError("busy", "Cannot locate the Antigravity task");
    await owner.call("CancelCascadeInvocation", { cascadeId: id });
  }
  notify(method: string, params?: any) {
    if (method === "session/cancel") void this.cancel(params.sessionId).catch(() => undefined);
  }
  async request<T>(method: string, params: any = {}, signal?: AbortSignal): Promise<T> {
    if (this.isClosed) throw new Error("Antigravity connection closed");
    signal?.throwIfAborted();
    const id: string = params.sessionId;
    switch (method) {
      case "initialize": return { protocolVersion: 1, agentCapabilities: {
        loadSession: true, promptCapabilities: { image: true, audio: true },
        sessionCapabilities: { load: {}, list: {}, resume: {}, close: {}, fork: {} },
      } } as T;
      case "session/fork": return await this.fork(id, signal, params.target) as T;
      case "session/new": return await this.create(params.cwd, params.selections, signal) as T;
      case "session/load":
      case "session/resume": return await this.load(id, method === "session/load", signal) as T;
      case "session/list": return await this.list(signal) as T;
      case "session/prompt": return await this.send(id, params.prompt, params.clientMessageId) as T;
      case "session/close": this.forget(id); return {} as T;
      case "session/set_config_option": {
        const state = this.session(id);
        const model = selectedModel(state.catalog, params.configId, params.value);
        if (!model) {
          throw new AapError("invalid_argument", "Unknown native Antigravity selection");
        }
        const lease = await this.handoff.acquire(id, signal);
        try {
          const availableCommands = commandList(await this.getCommands(lease.backend, id, lease.view.project, model, signal, true));
          state.catalog.currentModelId = model;
          this.draftModels.set(id, model);
          this.emit("session/update", { sessionId: id, update: { sessionUpdate: "available_commands_update", availableCommands } });
          return { ...setup(id, state.catalog), availableCommands } as T;
        } finally { lease.release(lease.view); }
      }
      default: throw new AapError("unsupported_capability", "Unsupported native Antigravity operation: " + method);
    }
  }
}
