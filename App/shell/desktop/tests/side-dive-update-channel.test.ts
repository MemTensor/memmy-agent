import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import { describe, expect, it, vi } from "vitest";

// Exercise the actual main-process entry points without starting Electron or
// touching the user's installer cache. The other desktop update tests use the
// same extraction technique.
const names = [
  "usesManualSideDiveUpdates", "shouldManageRequiredUpdates", "checkForUpdates",
  "resolveUpdateManifestUrl", "installPreparedRequiredUpdateBeforeBoot",
  "installPreparedRequiredUpdateOnQuit", "prepareRequiredUpdateAfterBoot",
  "openUpdateInstaller", "downloadUpdate", "pruneUpdatesDirectory",
];
const source = ts.createSourceFile("main.ts", readFileSync(new URL("../src/main/main.ts", import.meta.url), "utf8"), ts.ScriptTarget.Latest, true);
const functions = source.statements
  .filter(node => ts.isFunctionDeclaration(node) && names.includes(node.name?.text ?? ""))
  .map(node => node.getText(source)).join("\n");
const code = ts.transpileModule(functions, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;

function runtime(platform: string, packaged: boolean, marked: boolean, local = false) {
  const fetch = vi.fn();
  const readPreparedRequiredUpdate = vi.fn();
  const resolveUpdatesDirectory = vi.fn();
  const api = runInNewContext(code + "\n({" + names.join(",") + "})", {
    app: { isPackaged: packaged }, process: { platform }, URL,
    sideDiveManualUpdates: marked, isLocalSideDive: () => local,
    localTestProfile: null, isBootReady: true, isManagedUpdateInstallerRunning: false,
    isInstalledApplicationsApp: () => true, fetch, readPreparedRequiredUpdate, resolveUpdatesDirectory,
    existsSync: () => false, resolvePreparedRequiredUpdateLockPath: () => "lock",
    DEFAULT_UPDATE_MANIFEST_URL: "https://example.test/latest", normalizeHttpUrl: (url: string) => url,
    resolveCurrentDesktopPlatformType: () => platform, resolveDesktopAppVersion: () => "2.0.0",
  });
  return { api, fetch, readPreparedRequiredUpdate, resolveUpdatesDirectory };
}

describe("SideDive experimental Mac distribution", () => {
  it.each([[true, true, false], [false, false, true]])(
    "does not read the stable manifest or install an existing package (packaged %s)",
    async (packaged, marked, local) => {
      const { api, fetch, readPreparedRequiredUpdate, resolveUpdatesDirectory } = runtime("darwin", packaged, marked, local);
      expect(api.resolveUpdateManifestUrl()).toBeNull();
      expect(await api.checkForUpdates()).toEqual({ status: "not-configured", currentVersion: "2.0.0" });
      expect(await api.installPreparedRequiredUpdateBeforeBoot()).toBe(false);
      await api.prepareRequiredUpdateAfterBoot();
      await api.pruneUpdatesDirectory();
      expect(resolveUpdatesDirectory).not.toHaveBeenCalled();
      await api.installPreparedRequiredUpdateOnQuit();
      await expect(api.downloadUpdate({ status: "available", downloadUrl: "https://example.test/a.dmg" })).rejects.toThrow("manual");
      await expect(api.openUpdateInstaller("saved.dmg")).rejects.toThrow("manual");
      expect(fetch).not.toHaveBeenCalled();
      expect(readPreparedRequiredUpdate).not.toHaveBeenCalled();
    }
  );

  it.each(["darwin", "win32"])("retains the normal %s release update policy", platform => {
    const { api } = runtime(platform, true, false);
    expect(api.shouldManageRequiredUpdates()).toBe(true);
    expect(api.resolveUpdateManifestUrl()).toBe("https://example.test/latest?platformType=" + platform + "&version=2.0.0");
  });
});
