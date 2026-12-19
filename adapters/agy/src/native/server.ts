import { childCloser } from "./process.js";
import { installedVersion } from "./version.js";
import { spawn, execFile } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { promisify } from "node:util";
import { sanitizeChildEnv } from "@anywhere-labs/aap/adapters";
import { connect, type Backend } from "./connect.js";

export interface NativeOptions {
  serverPath?: string;
  serverVersion?: string;
  configDir?: string;
  pluginDirectory?: string;
  installPlugin?: boolean;
  node?: string;
  idleMs?: number;
  /** Optional supervisor hooks for alternate installations and isolated profiles. */
  desktopRunning?: () => Promise<boolean>;
  desktop?: () => Promise<Backend | undefined>;
  managed?: (appDataDir: string) => Promise<Backend>;
}

export function desktopProcess(line: string, platform = process.platform) {
  if (platform === "win32") return /^"Antigravity\.exe"/i.test(line);
  if (platform === "darwin") return /\/Antigravity\.app\/Contents\/MacOS\/Antigravity$/i.test(line.trim());
  return /\/(?:antigravity|Antigravity)\/(?:antigravity|Antigravity)$/.test(line.trim());
}

export async function desktopRunning() {
  const win = process.platform === "win32";
  const { stdout } = await promisify(execFile)(win ? "tasklist" : "ps",
    win ? ["/FO", "CSV", "/NH"] : ["-A", "-o", process.platform === "darwin" ? "comm=" : "exe="], { windowsHide: true, timeout: 5000, maxBuffer: 4 << 20 })
    .catch(() => ({ stdout: "" }));
  // If process inspection fails, never infer that shared data is safe to write.
  if (!stdout.trim()) return true;
  return stdout.split(/\r?\n/).some(line => desktopProcess(line));
}

export function serverPath() {
  const candidates = [
    "/Applications/Antigravity.app/Contents/Resources/bin/language_server",
    join(homedir(), "Applications/Antigravity.app/Contents/Resources/bin/language_server"),
    "/opt/Antigravity/resources/bin/language_server", "/usr/share/antigravity/resources/bin/language_server",
    ...[process.env.LOCALAPPDATA && join(process.env.LOCALAPPDATA, "Programs"), process.env.ProgramFiles]
      .filter(Boolean).map(base => join(base!, "Antigravity", "resources", "bin", "language_server.exe")),
  ];
  return candidates.find(existsSync);
}

export async function launch(options: NativeOptions, appDataDir: string, root: string, cwd: string, env?: NodeJS.ProcessEnv): Promise<Backend> {
  const executable = options.serverPath ?? env?.AGY_LANGUAGE_SERVER ?? process.env.AGY_LANGUAGE_SERVER ?? serverPath();
  if (!executable) throw new Error("Install Antigravity Desktop or specify the native language_server path");
  const csrf = randomBytes(32).toString("hex");
  const args = ["--standalone", "--override_ide_name", "antigravity", "--subclient_type", "hub",
    "--override_user_agent_name", "antigravity", "--https_server_port", "0", "--http_server_port", "0",
    "--app_data_dir", appDataDir, "--config_dir", options.configDir ?? "config",
    "--disable_telemetry", "--api_server_url", "https://generativelanguage.googleapis.com",
    "--cloud_code_endpoint", "https://daily-cloudcode-pa.googleapis.com"];
  const version = options.serverVersion ?? env?.AGY_SERVER_VERSION ?? process.env.AGY_SERVER_VERSION ??
    await installedVersion(executable);
  if (!version) throw new Error("Cannot read the installed Antigravity version. Specify native.serverVersion or AGY_SERVER_VERSION.");
  args.push("--override_ide_version", version);
  if (resolve(root) !== resolve(env?.HOME ?? env?.USERPROFILE ?? homedir(), ".gemini")) args.push("--gemini_dir", root);
  const child = spawn(executable, args, {
    env: { ...sanitizeChildEnv(process.env, env), ANTIGRAVITY_SERVER_CSRF_TOKEN: csrf, AGY_REQUIRE_AUTHENTICATED_UI_BOOTSTRAP: "1" },
    cwd, windowsHide: true, stdio: ["ignore", "pipe", "pipe"],
  });
  const close = childCloser(child);
  try {
    const port = await new Promise<number>((accept, reject) => {
      const timer = setTimeout(() => reject(new Error("Antigravity server startup timed out")), 20_000);
      child.once("error", err => { clearTimeout(timer); reject(err); });
      child.once("exit", () => { clearTimeout(timer); reject(new Error("Antigravity server exited during startup")); });
      for (const input of [child.stdout, child.stderr]) {
        createInterface({ input }).on("line", line => {
          const match = /port at (\d+) for HTTP\b/.exec(line);
          if (match) { clearTimeout(timer); accept(Number(match[1])); }
        });
      }
    });
    const backend = connect(randomUUID(), { hostname: "127.0.0.1", port, csrf }, close);
    await backend.call("ListProjects");
    return { ...backend, get exited() { return child.exitCode !== null || child.signalCode !== null; } };
  } catch (err) { await close(); throw err; }
}
