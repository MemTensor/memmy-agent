import { randomUUID } from "node:crypto";
import { constants, existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { access, mkdir, readFile, rename, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import { afterEach, describe, expect, it, vi } from "vitest";

const source = ts.createSourceFile("main.ts", readFileSync(new URL("../src/main/main.ts", import.meta.url), "utf8"), ts.ScriptTarget.Latest, true);
const names = new Set([
  "waitForWindowsPreparedRequiredUpdateBeforeBoot", "installPreparedRequiredUpdateOnQuit", "openUpdateInstaller",
  "keepWindowsUpdateForManualRetry", "showWindowsUpdateRetryMessage",
  "armQuitCleanupForceExitTimer", "clearQuitCleanupForceExitTimer",
  "readPreparedRequiredUpdateAttempt", "writePreparedRequiredUpdateAttempt", "clearPreparedRequiredUpdateAttempt",
  "readPreparedRequiredUpdate", "isPreparedRequiredUpdate", "isMissingFileError"
]);
const quitDeadlines = new Set(["APP_QUIT_CLEANUP_FORCE_EXIT_DELAY_MS", "WINDOWS_UPDATE_HANDOFF_QUIT_DEADLINE_MS"]);
const code = ts.transpileModule(source.statements
  .filter(node => (ts.isFunctionDeclaration(node) && names.has(node.name?.text ?? ""))
    || (ts.isVariableStatement(node) && node.declarationList.declarations.some(declaration => quitDeadlines.has(declaration.name.getText(source)))))
  .map(node => node.getText(source)).join("\n"), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
const directories: string[] = [];

class WindowsUpdateHandoffError extends Error {}

function setup(language = "zh-CN", argv: string[] = []) {
  const directory = mkdtempSync(join(tmpdir(), "memmy-update-boot-"));
  directories.push(directory);
  const marker = join(directory, "prepared-required-update.json");
  const installer = join(directory, "Memmy.exe");
  const prepared = { latestVersion: "1.2.9", filePath: installer, preparedAt: "2026-12-09T00:00:00Z" };
  writeFileSync(installer, "test");
  writeFileSync(marker, JSON.stringify(prepared));
  const attempt = marker + ".attempt";
  const openInstaller = vi.fn(async () => ({ willQuit: true }));
  const installWindows = vi.fn(async () => ({ background: true, willQuit: true }));
  const prompt = vi.fn(async () => ({ response: 0 }));
  const progress = vi.fn(async () => true);
  const persist = vi.fn(rename);
  const exit = vi.fn();
  const actions = runInNewContext(code + "\n({ boot: waitForWindowsPreparedRequiredUpdateBeforeBoot, quit: installPreparedRequiredUpdateOnQuit, manual: openUpdateInstaller, armQuitDeadline: armQuitCleanupForceExitTimer })", {
    process: { platform: "win32", argv }, console: { warn: vi.fn() }, isBootReady: true, isManagedUpdateInstallerRunning: false,
    join, showWindowsUpdateInProgressMessage: progress, waitForPreparedRequiredUpdateLockStart: async () => true,
    resolveWindowsUpdatePromptMarkerPath: () => marker + ".prompt",
    app: { exit }, runtimeServices: null, quitCleanupForceExitTimer: null, relaunchAfterQuitCleanupIfRequested: vi.fn(),
    setTimeout, clearTimeout, stageMacDmgUpdatePackageOrDiscard: vi.fn(),
    shouldManageRequiredUpdates: () => true, resolvePreparedRequiredUpdateLockPath: () => marker + ".lock",
    localTestProfile: null, validateWindowsDownloadedUpdate: async () => ({ version: prepared.latestVersion }), shouldInstallMacDmgUpdateInBackground: () => false,
    shouldInstallWindowsUpdateInBackground: () => true, installWindowsUpdateInBackground: installWindows,
    resolvePreparedRequiredUpdatePath: () => marker, resolvePreparedRequiredUpdateAttemptPath: () => attempt,
    resolveDownloadedUpdatePath: (path: string) => path, clearPreparedRequiredUpdate: () => rm(marker, { force: true }),
    WindowsUpdateHandoffError, openBackgroundUpdateInstaller: openInstaller, dialog: { showMessageBox: prompt },
    resolveWindowsUpdatePromptLanguageFromAppSettings: () => language, writePackagedStartupLog: vi.fn(), formatStartupError: String,
    isRecord: (value: unknown) => value !== null && typeof value === "object", fsConstants: constants,
    access, dirname, existsSync, mkdir, randomUUID, readFile, rename: persist, rm, unlink, writeFile
  }) as { boot: () => Promise<boolean>; quit: () => Promise<void>; armQuitDeadline: () => void; manual: (path: string) => Promise<{ willQuit?: boolean }> };
  return { ...actions, marker, attempt, prepared, openInstaller, installWindows, prompt, progress, persist, exit };
}

afterEach(async () => {
  vi.useRealTimers();
  await Promise.all(directories.splice(0).map(directory => rm(directory, { recursive: true, force: true })));
});

describe("Windows update handoff recovery at startup", () => {
  it("hands the progress window to the install helper before the old desktop exits", async () => {
    const run = setup();
    await expect(run.manual(run.prepared.filePath)).resolves.toMatchObject({ willQuit: true });
    expect(run.installWindows).toHaveBeenCalledWith(run.prepared.filePath, {
      quitCurrentApp: true, openAfterInstall: true, startInstallWindow: true
    });
    expect(run.progress).not.toHaveBeenCalled();
    expect(run.prompt).not.toHaveBeenCalled();
  });

  it("does not open a progress window for a background update on quit", async () => {
    const run = setup();
    await run.quit();
    expect(run.openInstaller).toHaveBeenCalledWith(run.prepared.filePath,
      expect.objectContaining({ openAfterInstall: false }));
    expect(run.progress).not.toHaveBeenCalled();
  });

  it.each(["--memmy-shortcut", "--memmy-login"])("honors %s when starting a prepared update", async (source) => {
    const run = setup("zh-CN", [source]);
    const interactive = source === "--memmy-shortcut";
    await expect(run.boot()).resolves.toBe(true);
    expect(run.openInstaller).toHaveBeenCalledWith(run.prepared.filePath,
      expect.objectContaining({ openAfterInstall: interactive, showUpdatePrompt: interactive }));
    expect(run.progress).toHaveBeenCalledTimes(interactive ? 1 : 0);
    if (interactive) expect(run.progress).toHaveBeenCalledWith(true, run.prepared.latestVersion);
  });

  it.each(["--memmy-shortcut", "--memmy-login"])("handles a lock appearing during %s startup", async (source) => {
    const run = setup("zh-CN", [source]);
    const lock = run.marker + ".lock";
    await mkdir(lock);
    await writeFile(join(lock, "reopen-on-click"), "owner");
    if (source === "--memmy-login") await writeFile(run.marker + ".prompt", "");
    await expect(run.boot()).resolves.toBe(true);
    expect(run.openInstaller).not.toHaveBeenCalled();
    expect(run.exit).toHaveBeenCalledWith(0);
    expect(existsSync(join(lock, "reopen-requested"))).toBe(source === "--memmy-shortcut");
    expect(run.progress).toHaveBeenCalledTimes(source === "--memmy-shortcut" ? 1 : 0);
    if (source === "--memmy-shortcut") expect(run.progress).toHaveBeenCalledWith(true);
  });

  it("claims a pending silent update once on a direct user launch, including repeated clicks", async () => {
    const run = setup();
    const lock = run.marker + ".lock";
    await mkdir(lock);
    await writeFile(run.marker + ".prompt", "");
    const offer = JSON.stringify({ targetVersion: run.prepared.latestVersion });
    await writeFile(join(lock, "reopen-on-click"), offer);
    await expect(run.boot()).resolves.toBe(true);
    await expect(run.boot()).resolves.toBe(true);
    expect(await readFile(join(lock, "reopen-requested"), "utf8")).toBe(offer);
    expect(run.openInstaller).not.toHaveBeenCalled();
    expect(run.progress).toHaveBeenLastCalledWith(true);
  });

  it.each([["zh-CN", "重启安装"], ["en-US", "Restart to install"]])("keeps the verified package for manual retry in %s", async (language, actionLabel) => {
    const run = setup(language);
    run.openInstaller.mockRejectedValueOnce(new WindowsUpdateHandoffError("helper timed out"));
    await expect(run.boot()).resolves.toBe(false);
    expect(JSON.parse(await readFile(run.marker, "utf8"))).toEqual({ ...run.prepared, manualRetryOnly: true });
    expect(existsSync(run.prepared.filePath)).toBe(true);
    expect(existsSync(run.attempt)).toBe(false);
    expect(run.prompt).toHaveBeenCalledWith(expect.objectContaining({ detail: expect.stringContaining(actionLabel) }));

    await run.quit();
    await expect(run.boot()).resolves.toBe(false);
    expect(run.openInstaller).toHaveBeenCalledTimes(1);
    expect(run.prompt).toHaveBeenCalledTimes(1);
    await expect(run.manual(run.prepared.filePath)).resolves.toMatchObject({ willQuit: true });

    await writeFile(run.marker, JSON.stringify({ ...run.prepared, latestVersion: "1.3.0" }));
    await expect(run.boot()).resolves.toBe(true);
    expect(run.openInstaller).toHaveBeenLastCalledWith(run.prepared.filePath, expect.objectContaining({ expectedVersion: "1.3.0" }));
  });

  it("drops the prepared record after validation fails", async () => {
    const run = setup();
    run.openInstaller.mockRejectedValueOnce(new Error("Windows installer signature mismatch"));
    await expect(run.boot()).resolves.toBe(false);
    expect(existsSync(run.marker)).toBe(false);
    expect(existsSync(run.attempt)).toBe(false);
    expect(run.prompt).not.toHaveBeenCalled();
  });

  it("still boots and preserves the attempt guard if the retry preference cannot be saved", async () => {
    const run = setup();
    run.openInstaller.mockRejectedValueOnce(new WindowsUpdateHandoffError("helper exited"));
    run.persist.mockRejectedValueOnce(new Error("marker is locked"));
    await expect(run.boot()).resolves.toBe(false);
    expect(JSON.parse(await readFile(run.marker, "utf8"))).toEqual(run.prepared);
    expect(await readFile(run.attempt, "utf8")).toBe("1.2.9");
    await expect(run.boot()).resolves.toBe(false);
    expect(run.openInstaller).toHaveBeenCalledTimes(1);
  });
});

describe("Windows quit deadline during a prepared update", () => {
  it.each(["success", "failure"])("restores the ordinary deadline after a slow handoff ends in %s", async outcome => {
    vi.useFakeTimers();
    const run = setup();
    run.armQuitDeadline();
    run.openInstaller.mockImplementationOnce(async () => {
      await vi.advanceTimersByTimeAsync(6_000);
      if (outcome === "failure") throw new WindowsUpdateHandoffError("helper timed out");
      return { willQuit: false };
    });

    await run.quit();
    expect(run.openInstaller).toHaveBeenCalledOnce();
    expect(run.exit).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(4_999);
    expect(run.exit).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(run.exit).toHaveBeenCalledOnce();
  });

  it("bounds the extra time for a stalled Windows handoff", async () => {
    vi.useFakeTimers();
    const run = setup();
    run.openInstaller.mockImplementationOnce(async () => {
      await vi.advanceTimersByTimeAsync(120_000);
      return { willQuit: false };
    });
    run.armQuitDeadline();
    await run.quit();
    expect(run.openInstaller).toHaveBeenCalledOnce();
    expect(run.exit).toHaveBeenCalledOnce();
  });

  it("keeps the original quit deadline when there is no prepared update", async () => {
    vi.useFakeTimers();
    const run = setup();
    await rm(run.marker);
    run.armQuitDeadline();
    await vi.advanceTimersByTimeAsync(3_000);
    await run.quit();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(run.openInstaller).not.toHaveBeenCalled();
    expect(run.exit).toHaveBeenCalledOnce();
  });
});
