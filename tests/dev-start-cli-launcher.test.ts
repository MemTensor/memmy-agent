import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, readlinkSync, rmSync, writeFileSync } from "node:fs";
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
    is_windows_shell() { return 1; }
    install_user_cli_link "$3" "$4"
  `, "test", resolve("scripts/dev-start.sh"), root, name, source], { encoding: "utf8" });
  return { result, target, source };
}

describe("dev startup CLI replacement", () => {
  it.each(PACKAGED_MAC_CLI_COMMANDS)("replaces the official %s launcher", (name) => {
    const { result, target, source } = install(name, renderMemmyCliLauncher(name, ["/Applications/Memmy.app", "/Users/Test User/Applications/Memmy.app"]));
    expect(result.status, result.stderr).toBe(0);
    expect(readlinkSync(target)).toBe(source);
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
