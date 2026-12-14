import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";

import {
  inspectProjectTrust,
  listTrustRequiringProjectResources,
  saveProjectTrustDecision,
} from "../src/trust.js";

describe("Pi Project Trust", () => {
  it("reports no decision needed when cwd has no protected .pi/ or .agents/skills resources", () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), "pi-trust-clean-"));
    try {
      const home = path.join(tmp, "home");
      const agentDir = path.join(home, ".pi", "agent");
      const proj = path.join(home, "work", "clean");
      mkdirSync(proj, { recursive: true });
      mkdirSync(path.join(home, ".agents", "skills"), { recursive: true }); // global skills must be ignored

      const status = inspectProjectTrust(proj, agentDir, home);
      assert.equal(status.hasProtectedResources, false);
      assert.equal(status.needsDecision, false);
      assert.equal(status.effectiveTrusted, true);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("detects .pi/extensions & project .agents/skills and persists trust decisions atomically", () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), "pi-trust-res-"));
    try {
      const home = path.join(tmp, "home");
      const agentDir = path.join(home, ".pi", "agent");
      const parentDir = path.join(home, "monorepo");
      const subDir = path.join(parentDir, "pkg-a");
      mkdirSync(path.join(subDir, ".pi", "extensions"), { recursive: true });
      mkdirSync(path.join(parentDir, ".agents", "skills"), { recursive: true });
      writeFileSync(path.join(subDir, ".pi", "mcp.json"), "{}", "utf8");

      const resources = listTrustRequiringProjectResources(subDir, home);
      assert.ok(resources.includes(".pi/extensions"));
      assert.ok(resources.includes(".pi/mcp.json"));
      assert.ok(resources.some((r) => r.endsWith(path.join(".agents", "skills"))));

      // Default policy is "ask" -> needsDecision = true, effectiveTrusted = false
      const before = inspectProjectTrust(subDir, agentDir, home);
      assert.equal(before.needsDecision, true);
      assert.equal(before.effectiveTrusted, false);

      // Save trust on parent directory -> subDir inherits it
      saveProjectTrustDecision(parentDir, agentDir, true);
      const inherited = inspectProjectTrust(subDir, agentDir, home);
      assert.equal(inherited.needsDecision, false);
      assert.equal(inherited.effectiveTrusted, true);
      assert.equal(inherited.savedDecision, true);

      // Explicit deny on subDir overrides parent trust
      saveProjectTrustDecision(subDir, agentDir, false);
      const denied = inspectProjectTrust(subDir, agentDir, home);
      assert.equal(denied.needsDecision, false);
      assert.equal(denied.effectiveTrusted, false);
      assert.equal(denied.savedDecision, false);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("honors defaultProjectTrust: always in settings.json", () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), "pi-trust-always-"));
    try {
      const home = path.join(tmp, "home");
      const agentDir = path.join(home, ".pi", "agent");
      const proj = path.join(home, "proj");
      mkdirSync(agentDir, { recursive: true });
      mkdirSync(path.join(proj, ".pi", "skills"), { recursive: true });
      writeFileSync(path.join(agentDir, "settings.json"), JSON.stringify({ defaultProjectTrust: "always" }), "utf8");

      const status = inspectProjectTrust(proj, agentDir, home);
      assert.equal(status.hasProtectedResources, true);
      assert.equal(status.defaultPolicy, "always");
      assert.equal(status.effectiveTrusted, true);
      assert.equal(status.needsDecision, false);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
