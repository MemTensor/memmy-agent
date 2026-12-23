import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { PACKAGED_MAC_CLI_COMMANDS, renderMemmyCliLauncher } from "../App/shell/desktop/src/main/cli-auto-install.js";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function install(name: string, contents: string) {
  const root = mkdtempSync(join(tmpdir(), "memmy-dev-cli-"));
  roots.push(root);
  const target = join(root, name);
  const source = join(root, "source.js");
  writeFileSync(target, contents);
  writeFileSync(source, "#!/usr/bin/env node\n");
  const result = spawnSync("bash", ["-c", `
    source "$1"
    MEMMY_BIN_DIR="$2"
    uname() { echo Darwin; }
    install_user_cli_link "$3" "$4"
  `, "test", resolve("scripts/dev-start.sh"), root, name, source], { encoding: "utf8" });
  return { result, target, source };
}

describe("dev startup CLI replacement", () => {
  it.each(PACKAGED_MAC_CLI_COMMANDS)("replaces an orphaned %s launcher", (name) => {
    const root = mkdtempSync(join(tmpdir(), "memmy-apps-"));
    roots.push(root);
    const { result, target, source } = install(name, renderMemmyCliLauncher(name, [
      join(root, "Old.app"), join(root, "Sam's copy.app"),
    ]));
    expect(result.status, result.stderr).toBe(0);
    expect(readlinkSync(target)).toBe(source);
  });

  it.each(PACKAGED_MAC_CLI_COMMANDS)("keeps a working %s launcher, including its fallback app", (name) => {
    const root = mkdtempSync(join(tmpdir(), "memmy-apps-"));
    roots.push(root);
    const app = join(root, "Sam's copy.app");
    const bin = join(app, "Contents", "Resources", "cli");
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, name), "#!/bin/sh\\n", { mode: 0o755 });
    const script = renderMemmyCliLauncher(name, [join(root, "missing.app"), app]);
    const { result, target } = install(name, script);
    expect(result.status).not.toBe(0);
    expect(readFileSync(target, "utf8")).toBe(script);
  });

  it.each([
    "#!/usr/bin/env bash\n# Memmy CLI launcher\necho custom\n",
    renderMemmyCliLauncher("memmy", ["/Applications/Memmy.app"]),
    renderMemmyCliLauncher("memmy-memory", ["/Applications/Memmy.app"]).replace('exec "$launcher" "$@"', 'echo "$launcher"'),
    "#!/bin/sh\necho unmanaged\n",
  ])("preserves unrelated or incomplete launchers %#", (contents) => {
    const { result, target } = install("memmy-memory", contents);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("refusing to replace non-symlink CLI");
    expect(readFileSync(target, "utf8")).toBe(contents);
  });
});
