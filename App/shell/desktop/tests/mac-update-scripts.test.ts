import { randomUUID } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { beginMacUpdateSession, requestMacUpdateReopen, waitForMacUpdateHelper } from "../src/main/mac-update-session.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createMacDmgUpdateInstallScript, createMacDmgUpdateStageScript } from "../src/main/mac-update-scripts.js";

let root: string;
let destination: string;
let staged: string;
let marker: string;
let log: string;
let tools: Record<string, string>;

function fixture(app: string, tag: string, fields: Record<string, string> = {}) {
  fs.mkdirSync(path.join(app, "Contents", "MacOS"), { recursive: true });
  const values = { CFBundleIdentifier: "cn.memtensor.memmy", CFBundleExecutable: "Memmy", LSMinimumSystemVersion: "12.0", CFBundleShortVersionString: "1.2.2-rc.1", ...fields };
  fs.writeFileSync(path.join(app, "Contents", "Info.plist"), `<?xml version="1.0"?><plist version="1.0"><dict>${Object.entries(values).map(([key, value]) => `<key>${key}</key><string>${value}</string>`).join("")}</dict></plist>`);
  fs.writeFileSync(path.join(app, "Contents", "MacOS", "Memmy"), "#!/bin/sh\nexit 0\n", { mode: 0o700 });
  fs.writeFileSync(path.join(app, "Contents", "MacOS", "architecture"), "arm64 x86_64");
  fs.writeFileSync(path.join(app, "signature"), "valid");
  fs.writeFileSync(path.join(app, "team"), "MEMMYTEAM1");
  fs.writeFileSync(path.join(app, "tag"), tag);
}

function mockTool(name: string, script: string) {
  const file = path.join(root, name);
  fs.writeFileSync(file, `#!/bin/sh\n${script}\n`, { mode: 0o700 });
  return file;
}

function instrument(script: string) {
  // Keep each mock's /bin/sh semantics without loading a new temporary executable.
  for (const [binary, replacement] of Object.entries(tools)) script = script.replaceAll(binary, `/bin/sh '${replacement}'`);
  return script.replace("SECONDS >= 60", "SECONDS >= 2");
}

function install(options: { expectedVersion?: string; currentVersion?: string } = {}, reopen = false) {
  const helper = path.join(root, "install.zsh");
  fs.writeFileSync(helper, instrument(createMacDmgUpdateInstallScript({ architecture: "arm64", teamIdentifier: "MEMMYTEAM1", expectedVersion: "1.2.2-rc.1", currentVersion: "1.2.1", ...options })));
  return spawnSync("/bin/zsh", [helper, "unused.dmg", destination, log, "99999999", reopen ? "1" : "0", marker, staged, `${staged}.ready`, randomUUID()], { encoding: "utf8", timeout: 10_000 });
}

describe.runIf(process.platform === "darwin")("macOS automatic update validation and rollback", () => {
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "memmy-update-兼容-"));
    destination = path.join(root, "Memmy.app");
    staged = path.join(root, "Memmy.staged.app");
    marker = path.join(root, "prepared.json");
    log = path.join(root, "update.log");
    fixture(destination, "original");
    fixture(staged, "replacement");
    fs.writeFileSync(`${staged}.ready`, "");
    fs.writeFileSync(marker, "pending");
    tools = {
      "/usr/bin/open": mockTool("open", `echo "$@" >> '${root}/opened'`),
      "/usr/bin/osascript": mockTool("osascript", `touch '${root}/alert'`),
      "/usr/bin/pgrep": mockTool("pgrep", "exit 1"),
      "/usr/bin/lipo": mockTool("lipo", 'if [ "$1" = "-verify_arch" ]; then exit 2; fi; case " $(cat "$(dirname "$1")/architecture") " in *" $3 "*) exit 0;; *) exit 1;; esac'),
      "/usr/bin/sw_vers": mockTool("sw_vers", "echo 14.0"),
      "/usr/bin/xattr": mockTool("xattr", "exit 0"),
      "/usr/bin/codesign": mockTool("codesign", `app=""
prev=""
requirement=""
for arg in "$@"; do
  if [ "$prev" = "-R" ]; then requirement="$arg"; fi
  prev="$arg"
  app="$arg"
done
if [ "$1" = "-dv" ]; then echo "TeamIdentifier=$(cat "$app/team")" >&2; exit 0; fi
if [ -n "$requirement" ]; then
  case "$requirement" in
    "=anchor apple generic "*"field.1.2.840.113635.100.6.1.13"*) ;;
    *) exit 2 ;;
  esac
  if [ -f "$app/untrusted-chain" ]; then exit 1; fi
fi
if [ -f "$app/fail-after-replace" ] && [ "$app" = '${destination}' ]; then exit 1; fi
[ "$(cat "$app/signature")" = valid ]`),
    };
  });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  it("replaces a compatible app and removes the completion marker", () => {
    const result = install();
    expect(result.error).toBeUndefined();
    expect(result.status, fs.readFileSync(log, "utf8")).toBe(0);
    expect(fs.readFileSync(path.join(destination, "tag"), "utf8")).toBe("replacement");
    expect(fs.existsSync(marker)).toBe(false);
    expect(fs.existsSync(`${destination}.update-backup`)).toBe(false);
  }, 15_000);

  function withReadyProtocol(body: string) {
    fixture(staged, "replacement", { MemmyUpdateReadyProtocol: "1" });
    fs.writeFileSync(path.join(staged, "Contents", "MacOS", "Memmy"), `#!/bin/sh
set -eu
[ "$1" = "--memmy-update-ready-token" ]
session='${marker}.lock/session-'"$2"
[ "$(cat "$session/helper-started")" = "$2" ]
[ "$(cat "$session/target-version")" = "1.2.2-rc.1" ]
[ -d '${destination}.update-backup' ]
${body}
`);
  }

  it("restores the previous app when legacy open fails (MEMMY-1253)", () => {
    tools["/usr/bin/open"] = mockTool("open", "echo simulated-open-error >&2; exit 1");
    expect(install({}, true).status).toBe(1);
    expect(fs.readFileSync(path.join(destination, "tag"), "utf8")).toBe("original");
    expect(fs.readFileSync(log, "utf8")).toContain("simulated-open-error");
    expect(fs.readFileSync(log, "utf8")).not.toContain("background update finished");
    expect(fs.existsSync(path.join(root, "alert"))).toBe(true);
    expect(fs.existsSync(`${marker}.lock`)).toBe(false);
  });

  it("distinguishes legacy open acceptance from a confirmed window", () => {
    expect(install({}, true).status).toBe(0);
    expect(fs.readFileSync(log, "utf8")).toContain("legacy open accepted");
    expect(fs.readFileSync(log, "utf8")).not.toContain("background update finished");
    expect(fs.readFileSync(log, "utf8")).not.toContain("app-ready confirmed");
  });

  it("lets the active progress window claim a late failure without a second alert", async () => {
    withReadyProtocol('touch "$session/data-started"\nexit 1');
    const token = randomUUID();
    const lock = marker + ".lock";
    const session = path.join(lock, "session-" + token);
    const helper = path.join(root, "install.zsh");
    fs.writeFileSync(helper, instrument(createMacDmgUpdateInstallScript({ architecture: "arm64", teamIdentifier: "MEMMYTEAM1" })));
    const child = spawn("/bin/zsh", [helper, "unused.dmg", destination, log, "99999999",
      "1", marker, staged, staged + ".ready", token], { stdio: "ignore" });
    const exited = once(child, "exit");
    await vi.waitFor(() => {
      expect(fs.existsSync(path.join(session, "data-started"))).toBe(true);
      fs.renameSync(path.join(session, "show-failure"), path.join(session, "failure-shown"));
    }, { timeout: 5000, interval: 30 });
    expect((await exited)[0]).toBe(1);
    expect(fs.existsSync(path.join(root, "alert"))).toBe(false);
    expect(fs.existsSync(marker + ".notify")).toBe(false);
    expect(fs.existsSync(lock)).toBe(false);
    expect(fs.existsSync(marker + ".failed")).toBe(true);
  }, 10_000);

  it("leaves a silent quit closed even when the target supports receipts", () => {
    withReadyProtocol(`touch '${root}/opened'`);
    expect(install().status).toBe(0);
    expect(fs.existsSync(path.join(root, "opened"))).toBe(false);
    expect(fs.readFileSync(log, "utf8")).toContain("installed without reopen");
  });

  it("hands off a silent update, accepts a concurrent reopen and receives the renderer receipt", async () => {
    withReadyProtocol(`echo "$2" > '${root}/launched'\nexec /bin/sleep 3`);
    const helper = path.join(root, "install.zsh");
    const token = randomUUID();
    const lock = `${marker}.lock`;
    const script = createMacDmgUpdateInstallScript({ architecture: "arm64", teamIdentifier: "MEMMYTEAM1" });
    fs.writeFileSync(helper, instrument(script));
    // A disposable process stands in for the old app. No real application is launched.
    const previous = spawn("/bin/sh", ["-c", "read line"]);
    const child = spawn("/bin/zsh", [helper, "unused.dmg", destination, log, String(previous.pid),
      "0", marker, staged, `${staged}.ready`, token], { stdio: "ignore" });
    const exited = once(child, "exit");
    try {
      await waitForMacUpdateHelper(child, lock, token);
      expect(await requestMacUpdateReopen(lock)).toBe(child.pid);
    } finally {
      previous.stdin.end("exit\n");
    }
    await vi.waitFor(() => expect(fs.existsSync(path.join(root, "launched"))).toBe(true), { timeout: 3000 });
    expect(fs.readFileSync(path.join(root, "launched"), "utf8").trim()).toBe(token);
    const handoff = await beginMacUpdateSession(["--memmy-update-ready-token", token], lock, "1.2.2-rc.1");
    expect(handoff?.handoffToSplash).toBeUndefined();
    await handoff!.confirm({
      isDestroyed: () => false, isVisible: () => true, isMinimized: () => false,
      webContents: { id: 5, isDestroyed: () => false }
    }, new Set([5]));
    expect((await exited)[0], fs.readFileSync(log, "utf8")).toBe(0);
    expect(fs.readFileSync(log, "utf8")).toContain("app-ready confirmed");
    expect(fs.existsSync(path.join(root, "opened"))).toBe(false);
    expect(fs.existsSync(lock)).toBe(false);
  }, 10_000);

  it("defers silent errors without opening an alert or retrying the same package", () => {
    fs.writeFileSync(path.join(staged, "fail-after-replace"), "");
    expect(install().status).toBe(1);
    expect(fs.existsSync(path.join(root, "alert"))).toBe(false);
    expect(fs.existsSync(path.join(root, "opened"))).toBe(false);
    expect(fs.existsSync(`${marker}.notify`)).toBe(true);
    expect(fs.readFileSync(`${marker}.failed`, "utf8").trim()).toBe("unused.dmg");
  });

  it("keeps the backup until the launched app acknowledges this attempt", () => {
    withReadyProtocol('echo "$2" > "$session/app-ready"\nexec /bin/sleep 1');
    const result = install({}, true);
    expect(result.status, fs.readFileSync(log, "utf8")).toBe(0);
    expect(fs.readFileSync(log, "utf8")).toContain("app-ready confirmed");
    expect(fs.existsSync(`${destination}.update-backup`)).toBe(false);
    expect(fs.existsSync(`${marker}.lock`)).toBe(false);
    expect(fs.existsSync(marker)).toBe(false);
  });

  it("rolls back an early exit before the new app starts using data", () => {
    withReadyProtocol("exit 42");
    expect(install({}, true).status).toBe(1);
    expect(fs.readFileSync(log, "utf8")).toContain("exited before app-ready");
    expect(fs.readFileSync(path.join(destination, "tag"), "utf8")).toBe("original");
  });

  it("rejects a stale receipt and preserves both bundles after data access", () => {
    withReadyProtocol('touch "$session/data-started"\necho stale > "$session/app-ready"\nexec /bin/sleep 6');
    expect(install({}, true).status).toBe(1);
    expect(fs.readFileSync(log, "utf8")).toContain("app-ready timeout");
    expect(fs.readFileSync(path.join(destination, "tag"), "utf8")).toBe("replacement");
    expect(fs.readFileSync(path.join(`${destination}.update-backup`, "tag"), "utf8")).toBe("original");
    expect(fs.readFileSync(log, "utf8")).not.toContain("background update finished");
  }, 10_000);

  it.each([
    ["advertised version", () => fixture(staged, "replacement", { CFBundleShortVersionString: "1.2.1" })],
    ["bundle identifier", () => fixture(staged, "replacement", { CFBundleIdentifier: "other.app" })],
    ["executable escape", () => fixture(staged, "replacement", { CFBundleExecutable: "../Memmy" })],
    ["architecture", () => fs.writeFileSync(path.join(staged, "Contents", "MacOS", "architecture"), "x86_64")],
    ["minimum OS", () => fixture(staged, "replacement", { LSMinimumSystemVersion: "14.1" })],
    ["missing minimum OS", () => fixture(staged, "replacement", { LSMinimumSystemVersion: "" })],
    ["signature", () => fs.writeFileSync(path.join(staged, "signature"), "invalid")],
    ["signing team", () => fs.writeFileSync(path.join(staged, "team"), "OTHERTEAM1")],
    ["Apple Developer ID certificate", () => fs.writeFileSync(path.join(staged, "untrusted-chain"), "")],
  ])("keeps the original app when the update fails %s validation", (_reason, corrupt) => {
    corrupt();
    expect(install().status).not.toBe(0);
    expect(fs.readFileSync(path.join(destination, "tag"), "utf8")).toBe("original");
    expect(fs.existsSync(marker)).toBe(true);
    expect(fs.existsSync(`${destination}.update-backup`)).toBe(false);
  });

  it.each([
    ["1.2.1", "1.2.2-rc.1", false],
    ["1.2.2-rc.1", "1.2.2-rc.1", false],
    ["1.2.2-rc.1", "1.2.2", true],
    ["1.2.2", "1.2.2-rc.1", false],
    ["1.2.2-rc.10", "1.2.2-rc.2", false],
    ["1.2.401", "1.2.4", true],
    ["1.2.402", "1.2.401", true],
    ["1.2.5", "1.2.402", true],
    ["1.2.6", "1.2.5", true],
    ["1.3.0", "1.2.6", true],
    ["1.2.401", "1.2.5", false],
    ["1.2.10", "1.2.9", false],
    ["1.2.5+build.2", "1.2.5+build.1", true],
  ])("compares package %s against current %s by character", (version, currentVersion, allowed) => {
    fixture(staged, "replacement", { CFBundleShortVersionString: version });
    expect(install({ expectedVersion: version, currentVersion }).status === 0).toBe(allowed);
    expect(fs.readFileSync(path.join(destination, "tag"), "utf8")).toBe(allowed ? "replacement" : "original");
  });

  it("stages a 1.2.5 update over 1.2.401", () => {
    const dmg = path.join(root, "dmg");
    fixture(path.join(dmg, "Memmy.app"), "replacement", { CFBundleShortVersionString: "1.2.5" });
    tools["/usr/bin/hdiutil"] = mockTool("hdiutil", 'if [ "$1" = attach ]; then cp -R "$2"/. "$6"; fi');
    fs.rmSync(staged, { recursive: true });
    fs.rmSync(`${staged}.ready`);
    const helper = path.join(root, "stage.zsh");
    fs.writeFileSync(helper, instrument(createMacDmgUpdateStageScript({ architecture: "arm64", teamIdentifier: "MEMMYTEAM1", expectedVersion: "1.2.5", currentVersion: "1.2.401" })));
    const result = spawnSync("/bin/zsh", [helper, dmg, staged, `${staged}.ready`, log], { encoding: "utf8", timeout: 10_000 });
    expect(result.status, fs.readFileSync(log, "utf8")).toBe(0);
    expect(fs.existsSync(`${staged}.ready`)).toBe(true);
    expect(fs.readFileSync(path.join(staged, "tag"), "utf8")).toBe("replacement");
  });

  it("rejects a symlink at the destination without changing its target", () => {
    const original = path.join(root, "original.app");
    fs.renameSync(destination, original);
    fs.symlinkSync(original, destination);
    expect(install().status).not.toBe(0);
    expect(fs.lstatSync(destination).isSymbolicLink()).toBe(true);
    expect(fs.readFileSync(path.join(original, "tag"), "utf8")).toBe("original");
  });

  it("restores the original when validation fails after the new bundle has replaced it", () => {
    fs.writeFileSync(path.join(staged, "fail-after-replace"), "");
    expect(install().status).not.toBe(0);
    expect(fs.readFileSync(path.join(destination, "tag"), "utf8")).toBe("original");
    expect(fs.existsSync(marker)).toBe(true);
    expect(fs.readFileSync(log, "utf8")).toContain("previous app restored");
  });

  it("leaves the active installer's lock in place when a second installer starts", () => {
    fs.mkdirSync(`${marker}.lock`);
    fixture(`${destination}.update-tmp`, "active replacement");
    expect(install().status).toBe(0);
    expect(fs.existsSync(`${marker}.lock`)).toBe(true);
    expect(fs.readFileSync(path.join(`${destination}.update-tmp`, "tag"), "utf8")).toBe("active replacement");
    expect(fs.readFileSync(path.join(destination, "tag"), "utf8")).toBe("original");
  });

  it("preserves the original backup when the failed replacement cannot be removed", () => {
    fs.writeFileSync(path.join(staged, "fail-after-replace"), "");
    tools["/bin/rm"] = mockTool("rm", `for arg in "$@"; do last="$arg"; done
if [ "$last" = '${destination}' ]; then exit 1; fi
exec /bin/rm "$@"`);
    expect(install().status).not.toBe(0);
    expect(fs.readFileSync(path.join(`${destination}.update-backup`, "tag"), "utf8")).toBe("original");
    expect(fs.existsSync(path.join(destination, "Memmy.app.update-backup"))).toBe(false);
    expect(fs.readFileSync(log, "utf8")).toContain("rollback failed; original is at");
  });

  it("preserves a prior rollback backup before starting another update", () => {
    fixture(`${destination}.update-backup`, "original recovery backup");
    fixture(destination, "previous failed replacement");
    expect(install().status).not.toBe(0);
    expect(fs.readFileSync(path.join(`${destination}.update-backup`, "tag"), "utf8")).toBe("original recovery backup");
    expect(fs.readFileSync(path.join(destination, "tag"), "utf8")).toBe("previous failed replacement");
    expect(fs.readFileSync(path.join(staged, "tag"), "utf8")).toBe("replacement");
    expect(fs.existsSync(marker)).toBe(true);
    expect(fs.readFileSync(log, "utf8")).toContain("recovery is required; previous app preserved");
  });

  it("rejects an incompatible package during staging before marking it ready", () => {
    const dmg = path.join(root, "dmg");
    fixture(path.join(dmg, "Memmy.app"), "replacement", { LSMinimumSystemVersion: "15.0" });
    tools["/usr/bin/hdiutil"] = mockTool("hdiutil", 'if [ "$1" = attach ]; then cp -R "$2"/. "$6"; fi');
    const helper = path.join(root, "stage.zsh");
    fs.writeFileSync(helper, instrument(createMacDmgUpdateStageScript({ architecture: "arm64", teamIdentifier: "MEMMYTEAM1", expectedVersion: "1.2.2-rc.1", currentVersion: "1.2.1" })));
    const result = spawnSync("/bin/zsh", [helper, dmg, staged, `${staged}.ready`, log], { encoding: "utf8", timeout: 10_000 });
    expect(result.status).not.toBe(0);
    expect(fs.existsSync(`${staged}.ready`)).toBe(false);
    expect(fs.readFileSync(path.join(destination, "tag"), "utf8")).toBe("original");
  });
});

describe("macOS update architecture command", () => {
  it("passes the executable to lipo before -verify_arch", () => {
    const options = { architecture: "arm64" as const, teamIdentifier: "MEMMYTEAM1", expectedVersion: "1.2.4", currentVersion: "1.2.3" };
    for (const script of [createMacDmgUpdateStageScript(options), createMacDmgUpdateInstallScript(options)]) {
      expect(script).toContain('/usr/bin/lipo "$app_path/Contents/MacOS/$bundle_executable" -verify_arch "$EXPECTED_ARCH"');
      expect(script).toContain(`local signing_requirement='=anchor apple generic and identifier "cn.memtensor.memmy" and certificate leaf[field.1.2.840.113635.100.6.1.13] exists and certificate leaf[subject.OU] = "MEMMYTEAM1"'`);
      expect(script).toContain('codesign --verify --deep --strict -R "$signing_requirement" "$app_path"');
    }
  });
});
