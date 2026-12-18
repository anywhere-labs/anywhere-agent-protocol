import { sanitizeChildEnv } from "@anywhere-labs/aap/adapters";
import { execFile } from "node:child_process";
import { copyFile, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { promisify } from "node:util";
import { connect, type Backend } from "./connect.js";

export const pluginName = "agents-anywhere";
const version = "0.1.2";
export interface PluginOptions {
  directory: string;
  agyCommand?: string;
  env?: NodeJS.ProcessEnv;
  /** Standalone Node executable. Electron hosts should supply their bundled runtime. */
  node?: string;
}

export async function installAgySidecar(options: PluginOptions) {
  const run = async (...args: string[]) => (await promisify(execFile)(options.agyCommand ?? "agy", ["plugin", ...args], {
    env: sanitizeChildEnv(process.env, options.env), windowsHide: true, timeout: 30_000,
  })).stdout;
  const list = async () => {
    const plugins = JSON.parse(await run("list", "--json"));
    if (!Array.isArray(plugins)) throw new Error("Unexpected Antigravity plugin list");
    return plugins.find(p => p.name === pluginName);
  };
  const found = await list();
  if (found && !found.enabled) return "disabled";
  const node = options.node ?? process.execPath;
  if (!options.node && process.versions.electron) throw new Error("Specify a Node runtime for the Antigravity plugin");
  const config = { command: node, args: ["sidecar.js", options.directory], restart_policy: "never" };
  if (found) {
    if (typeof found.path !== "string" || (found.version !== version && !/^0\.(?:0\.\d+|1\.[01])$/.test(found.version))) {
      throw new Error("A different agents-anywhere plugin is installed. Check compatibility before updating.");
    }
    const manifest = JSON.parse(await readFile(join(found.path, "plugin.json"), "utf8"));
    const path = join(found.path, "sidecars", "aap", "sidecar.json");
    const installed = JSON.parse(await readFile(path, "utf8"));
    if (manifest.description !== "Local AAP desktop conversations" || installed.args?.[0] !== "sidecar.js") {
      throw new Error("Keep the existing plugin. Its installation is not recognized.");
    }
    if (found.version === version && installed.command === config.command && installed.args[1] === options.directory) return "current";
  }
  const root = await mkdtemp(join(tmpdir(), "aap-plugin-"));
  try {
    const plugin = join(root, pluginName);
    const side = join(plugin, "sidecars", "aap");
    await mkdir(side, { recursive: true });
    await writeFile(join(plugin, "plugin.json"), JSON.stringify({ name: pluginName, version, description: "Local AAP desktop conversations" }));
    await writeFile(join(side, "sidecar.json"), JSON.stringify(config));
    await writeFile(join(side, "package.json"), JSON.stringify({ type: "module" }));
    for (const name of ["sidecar.js", "connect.js"]) await copyFile(new URL(name, import.meta.url), join(side, name));
    await run("install", plugin);
    const current = await list();
    if (!current?.enabled || current.version !== version) throw new Error("Sidecar installation was not confirmed");
    return found ? "updated" : "installed";
  } finally { await rm(root, { recursive: true, force: true }); }
}

export async function findSidecar(directory: string): Promise<Backend | undefined> {
  const file = join(directory, "desktop.json");
  try {
    const info = await stat(file);
    if (process.getuid && (info.uid !== process.getuid() || (info.mode & 0o077))) throw new Error("Unsafe sidecar descriptor");
    const { id, socketPath, key, pid } = JSON.parse(await readFile(file, "utf8"));
    if (!Number.isSafeInteger(pid) || pid < 1 || !id || !socketPath || !/^[0-9a-f]{64}$/.test(key)) throw new Error("Invalid sidecar descriptor");
    process.kill(pid, 0);
    const backend = connect(id, { socketPath, key });
    try {
      await backend.call("ListProjects", {}, AbortSignal.timeout(1500));
      return backend;
    } catch { return undefined; }
  } catch (err) {
    if (["ENOENT", "ESRCH"].includes((err as NodeJS.ErrnoException).code ?? "")) return;
    throw err;
  }
}
