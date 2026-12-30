import { chmodSync, mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { adapterFor, adapterLaunch, adaptersDirectory, bundledAdapterPath, ensureAdapter, installedAdapterPath } from "../assist/adapters.js";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function home(): string {
  const root = mkdtempSync(join(tmpdir(), "memmy-assist-adapters-"));
  roots.push(root);
  return root;
}

/** Build an adapter that counts as "already installed": the file exists in node_modules/.bin. */
function installFake(homeDirectory: string, bin: string): string {
  const binDir = join(adaptersDirectory(homeDirectory), "node_modules", ".bin");
  mkdirSync(binDir, { recursive: true });
  const path = join(binDir, bin);
  writeFileSync(path, "#!/bin/sh\nexit 0\n");
  return path;
}

/**
 * Recreate a real npm layout: `.bin/<name>` is a symlink to the package's `dist/index.js`,
 * and the executable bit of the target is decided by `mode`. The missing executable bit is
 * exactly the failure seen in production.
 */
function installLinked(homeDirectory: string, bin: string, mode: number): { bin: string; target: string } {
  const root = adaptersDirectory(homeDirectory);
  const packageDir = join(root, "node_modules", "@agentclientprotocol", "claude-agent-acp", "dist");
  mkdirSync(packageDir, { recursive: true });
  const target = join(packageDir, "index.js");
  writeFileSync(target, "#!/usr/bin/env node\n");
  chmodSync(target, mode);
  const binDir = join(root, "node_modules", ".bin");
  mkdirSync(binDir, { recursive: true });
  const link = join(binDir, bin);
  symlinkSync(join("..", "@agentclientprotocol", "claude-agent-acp", "dist", "index.js"), link);
  return { bin: link, target };
}

describe("assist adapters", () => {
  it("only the three agents that lack native ACP need an adapter", () => {
    expect(adapterFor("claude_code")?.bin).toBe("claude-agent-acp");
    expect(adapterFor("codex")?.bin).toBe("codex-acp");
    expect(adapterFor("pi")?.bin).toBe("pi-acp");
    // The six agents that support ACP natively need no adapter: one more layer only adds one more thing that can break.
    for (const sourceId of ["cursor", "opencode", "openclaw", "hermes", "qwenwork", "deepseek_harness"]) {
      expect(adapterFor(sourceId)).toBeNull();
    }
  });

  it("reuses an adapter that is already there instead of installing again", async () => {
    const root = home();
    const bin = installFake(root, "claude-agent-acp");
    let announced = false;

    const result = await ensureAdapter("claude_code", {
      home: root,
      onInstalling: () => { announced = true; }
    });

    expect(result).toMatchObject({ executable: bin, installed: false });
    // Once it is installed there is no reason to bother the UI again.
    expect(announced).toBe(false);
    expect(installedAdapterPath(adapterFor("claude_code")!, root)).toBe(bin);
  });

  it("gives back the executable bit when npm left the target without it", async () => {
    // This is how it failed in production: the symlink in `.bin` exists, but the dist/index.js it points at
    // is -rw-r--r--, so spawn fails with EACCES and the UI says "this agent cannot be started". The same
    // install only needs the executable bit, not a reinstall.
    if (process.platform === "win32") return;
    const root = home();
    const { bin, target } = installLinked(root, "claude-agent-acp", 0o644);
    let announced = false;

    const result = await ensureAdapter("claude_code", {
      home: root,
      onInstalling: () => { announced = true; }
    });

    expect(result).toMatchObject({ executable: bin, installed: false });
    expect(announced).toBe(false);
    // The fix applies to the real file behind the symlink, not to the link itself.
    expect(statSync(target).mode & 0o111).not.toBe(0);
  });

  it("says plainly that it cannot install when there is no npm on this machine", async () => {
    const root = home();
    const result = await ensureAdapter("claude_code", { home: root, env: { PATH: "" } });

    // A failed install still needs a reason a person can read: someone who allowed it and then waits forever is the
    // worst case.
    expect(result?.executable).toBeNull();
    expect(result?.failure).toContain("没有 npm");
  });

  it("does nothing for an agent with native ACP", async () => {
    expect(await ensureAdapter("cursor", { home: home() })).toBeNull();
  });

  it("installs once when several executions need the same adapter at the same time", async () => {
    const root = home();
    let announced = 0;
    // Requests from different diagnostics run at the same time: when two people happen to pick this agent, it must not
    // install twice into the same node_modules. No network here: inject a failing fetch, take the "cannot install"
    // path, and only verify that the concurrent work is merged.
    const offline: typeof fetch = () => Promise.reject(new Error("offline"));
    const installs = [0, 1, 2].map(() => ensureAdapter("codex", {
      home: root,
      env: { PATH: "" },
      fetch: offline,
      onInstalling: () => { announced += 1; }
    }));
    const results = await Promise.all(installs);

    // All three must reach the same conclusion instead of each installing its own copy.
    expect(results[0]).toEqual(results[1]);
    expect(results[1]).toEqual(results[2]);
    // The UI should see "preparing runtime components" only once.
    expect(announced).toBe(1);
  });

  it("runs the adapter with Memmy's own runtime when the package entry is there", () => {
    // This runs on machines without node: the entry JS goes to process.execPath with ELECTRON_RUN_AS_NODE.
    const root = home();
    const entry = join(adaptersDirectory(root), "node_modules", "@agentclientprotocol", "codex-acp", "dist", "index.js");
    mkdirSync(join(entry, ".."), { recursive: true });
    writeFileSync(entry, "console.log('acp')\n");

    const spec = adapterLaunch(adapterFor("codex")!, { home: root });
    expect(spec).toEqual({ command: process.execPath, args: [entry], env: { ELECTRON_RUN_AS_NODE: "1" } });
  });

  it("uses the copy shipped inside the app before downloading anything", () => {
    const root = home();
    const bundled = join(root, "assist-adapters");
    const entry = join(bundled, "node_modules", "@agentclientprotocol", "codex-acp", "dist", "index.js");
    mkdirSync(join(entry, ".."), { recursive: true });
    writeFileSync(entry, "console.log('acp')\n");

    // The bundled directory comes from the installer (resources/assist-adapters after packaging); an environment
    // variable can point at it while debugging.
    expect(bundledAdapterPath(adapterFor("codex")!, { MEMMY_ASSIST_ADAPTERS_DIR: bundled } as NodeJS.ProcessEnv)).toBe(entry);
    expect(adapterLaunch(adapterFor("codex")!, { env: { MEMMY_ASSIST_ADAPTERS_DIR: bundled } as NodeJS.ProcessEnv })?.args).toEqual([entry]);
  });

  it("keeps adapters beside the rest of the assist state", () => {
    expect(adaptersDirectory("/tmp/example-home")).toBe("/tmp/example-home/assist/adapters");
  });
});