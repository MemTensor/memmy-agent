import { execFile as execFileCallback } from "node:child_process";
import { existsSync } from "node:fs";
import { copyFile, cp, mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";

const execFile = promisify(execFileCallback);
const windowsExecutable = process.platform === "win32"
  ? join(process.env.SystemRoot ?? "C:\\Windows", "System32", "where.exe")
  : process.env.MEMMY_NSIS_TEST_EXE;
const desktopRoot = resolve(import.meta.dirname, "..");
const repoRoot = resolve(desktopRoot, "../../..");
const dependencies = join(repoRoot, "node_modules");
const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((directory) =>
    rm(directory, { recursive: true, force: true })
  ));
});

describe.runIf(Boolean(windowsExecutable))("Windows installer NSIS compilation", () => {
  it("compiles the real installer include with electron-builder's generated NSIS macros", async () => {
    const root = await mkdtemp(join(tmpdir(), "memmy-nsis-compile-"));
    temporaryDirectories.push(root);
    // Exercise the same cache hook as signed and unsigned builds without
    // changing templates under the shared workspace's node_modules.
    const modules = join(root, "node_modules");
    for (const name of ["electron-builder", "app-builder-lib"]) {
      await cp(join(dependencies, name), join(modules, name), { recursive: true });
    }
    await execFile(process.execPath, [
      join(repoRoot, "scripts/internal/win/patch-nsis-installer-cache.mjs"),
      join(modules, "app-builder-lib/templates/nsis/include/installer.nsh")
    ]);
    const prepackagedRoot = join(root, "win-unpacked");
    const outputRoot = join(root, "out");
    const artifactPath = join(outputRoot, "Memmy-nsis-compile-check.exe");
    await mkdir(join(prepackagedRoot, "resources"), { recursive: true });
    await copyFile(windowsExecutable!, join(prepackagedRoot, "Memmy.exe"));

    await execFile(process.execPath, [
      join(modules, "electron-builder/cli.js"),
      "--config",
      "electron-builder.win.unsigned.yml",
      "--config.extraMetadata.version=1.1.0",
      `--config.directories.output=${outputRoot}`,
      "--config.win.signAndEditExecutable=false",
      "--config.compression=store",
      "--prepackaged",
      prepackagedRoot,
      "--win",
      "nsis",
      "--x64",
      "--config.artifactName=Memmy-nsis-compile-check.exe"
    ], {
      cwd: desktopRoot,
      env: {
        ...process.env,
        NODE_PATH: dependencies,
        CSC_IDENTITY_AUTO_DISCOVERY: "false"
      },
      timeout: 120_000,
      windowsHide: true,
      maxBuffer: 10 * 1024 * 1024
    });

    expect(existsSync(artifactPath)).toBe(true);
  }, 120_000);
});
