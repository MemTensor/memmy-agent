import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";

const mainSourcePath = fileURLToPath(new URL("../src/main/main.ts", import.meta.url));
const preloadSourcePath = fileURLToPath(new URL("../src/preload/preload.cts", import.meta.url));
const frontendAppSourcePath = fileURLToPath(new URL("../../../frontend/desktop/src/app.tsx", import.meta.url));
const runtimeServicesPath = fileURLToPath(new URL("../src/main/runtime-services.ts", import.meta.url));
const backendSourcePath = fileURLToPath(new URL("../../../backend/src/index.ts", import.meta.url));
const agentCommandsPath = fileURLToPath(
  new URL("../../../memmy-agent/src/entrypoints/cli/commands.ts", import.meta.url)
);
const startupMigrationsPath = fileURLToPath(
  new URL("../../../memmy-agent/src/entrypoints/cli/startup-migrations.ts", import.meta.url)
);
const devStartPath = fileURLToPath(new URL("../../../../scripts/dev-start.sh", import.meta.url));
const clearAllPath = fileURLToPath(new URL("../../../../scripts/clear-all.sh", import.meta.url));
const clearAllWindowsPath = fileURLToPath(new URL("../../../../scripts/clear-all-windows.ps1", import.meta.url));
const packageMacPath = fileURLToPath(new URL("../../../../scripts/package-mac.sh", import.meta.url));
const autoReleaseMacPath = fileURLToPath(new URL("../../../../scripts/auto-release-mac.sh", import.meta.url));
const packageMacDmgPath = fileURLToPath(new URL("../../../../scripts/internal/mac/build-dmg.sh", import.meta.url));
const prepareEmbeddingModelPath = fileURLToPath(new URL("../../../../scripts/internal/shared/prepare-embedding-model.mjs", import.meta.url));
const writeDesktopManifestPath = fileURLToPath(new URL("../../../../scripts/internal/shared/write-desktop-edition-manifest-lib.mjs", import.meta.url));
const pruneRuntimeEnvPath = fileURLToPath(new URL("../../../../scripts/internal/shared/prune-runtime-env-files-lib.mjs", import.meta.url));
const verifyPackageVersionPath = fileURLToPath(new URL("../../../../scripts/internal/shared/verify-package-version-lib.mjs", import.meta.url));
const verifyPackagedAsarPath = fileURLToPath(new URL("../../../../scripts/internal/shared/verify-packaged-asar.mjs", import.meta.url));
const syncProjectVersionPath = fileURLToPath(new URL("../../../../scripts/sync-project-version.mjs", import.meta.url));
const signedMacArm64PackagePath = fileURLToPath(
  new URL("../../../../scripts/internal/mac/signed-arm64.sh", import.meta.url)
);
const packageWinPath = fileURLToPath(new URL("../../../../scripts/package-win.sh", import.meta.url));
const packageWinX64Path = fileURLToPath(new URL("../../../../scripts/internal/win/build-nsis.sh", import.meta.url));
const createMemoryRuntimeManifestPath = fileURLToPath(
  new URL("../../../../scripts/internal/win/create-memory-runtime-manifest.mjs", import.meta.url),
);
const winUnsignedBuilderPath = fileURLToPath(new URL("../electron-builder.win.unsigned.yml", import.meta.url));
const winUnsignedInstallerIncludePath = fileURLToPath(new URL("../build/installer-win-unsigned.nsh", import.meta.url));
const winStandardUpgradeCheckPath = fileURLToPath(new URL("../build/MemmyWindowsStandardUpgradeCheck.ps1", import.meta.url));
const winUpgradeRelayScriptPath = fileURLToPath(new URL("../build/MemmyWindowsUpgradeRelay.ps1", import.meta.url));
const winUpgradeRecoveryScriptPath = fileURLToPath(new URL("../build/MemmyWindowsUpgradeRecovery.ps1", import.meta.url));
const winDataMigrationScriptPath = fileURLToPath(new URL("../build/MemmyWindowsDataMigration.ps1", import.meta.url));
const electronBuilderInstallSectionPath = fileURLToPath(
  new URL("../../../../node_modules/app-builder-lib/templates/nsis/installSection.nsh", import.meta.url)
);
const desktopInterfacePath = fileURLToPath(new URL("../interface/src/index.ts", import.meta.url));
const localApiContractsPath = fileURLToPath(new URL("../../../../App/backend/local-api-contracts/src/index.ts", import.meta.url));
const rootPackagePath = fileURLToPath(new URL("../../../../package.json", import.meta.url));
const rootPackageLockPath = fileURLToPath(new URL("../../../../package-lock.json", import.meta.url));
const migrationsPackagePath = fileURLToPath(new URL("../../../../Migrations/package.json", import.meta.url));
const memoryPackagePath = fileURLToPath(new URL("../../../../Memory/package.json", import.meta.url));
const backendPackagePath = fileURLToPath(new URL("../../../../App/backend/package.json", import.meta.url));
const frontendPackagePath = fileURLToPath(new URL("../../../../App/frontend/desktop/package.json", import.meta.url));
const desktopPackagePath = fileURLToPath(new URL("../package.json", import.meta.url));
const agentPackagePath = fileURLToPath(new URL("../../../../App/memmy-agent/package.json", import.meta.url));
const agentPackageLockPath = fileURLToPath(new URL("../../../../App/memmy-agent/package-lock.json", import.meta.url));
const electronBuilderPath = fileURLToPath(new URL("../electron-builder.yml", import.meta.url));
const unsignedElectronBuilderPath = fileURLToPath(new URL("../electron-builder.unsigned.yml", import.meta.url));
const macEntitlementsPath = fileURLToPath(new URL("../build/entitlements.mac.plist", import.meta.url));
const macEntitlementsInheritPath = fileURLToPath(new URL("../build/entitlements.mac.inherit.plist", import.meta.url));
const winElectronBuilderPath = fileURLToPath(new URL("../electron-builder.win.yml", import.meta.url));
const winUpdatePromptScriptPath = fileURLToPath(new URL("../build/MemmyUpdatePrompt.ps1", import.meta.url));
const legacyApplicationSupportDir = ["Application Support/Memmy", "+"].join("");
const legacyProductPattern = new RegExp([
  "Memmy\\+",
  ["Memmy", "Plus"].join(""),
  ["memmy", "plus"].join(""),
  "Application Support/Memmy\\+"
].join("|"));

interface PackageJson {
  bin?: Record<string, string>;
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  name?: string;
  scripts?: Record<string, string>;
  version?: string;
  workspaces?: string[];
}

describe("desktop packaged runtime boundaries", () => {
  it("migrates only the installed user's old Run command before the first login", () => {
    const source = readFileSync(winUnsignedInstallerIncludePath, "utf8");
    const install = source.split("!macro customInstall\n")[1]!.split("!macroend")[0]!;
    expect(install).toMatch(/Call MemmyInstallLaunchProxy[\s\S]*Call MemmyMigrateLoginLaunchProxy/);
    const migration = source.split("Function MemmyMigrateLoginLaunchProxy\n")[1]!.split("FunctionEnd")[0]!;
    const runValue = 'HKCU "Software\\Microsoft\\Windows\\CurrentVersion\\Run" "${APP_ID}"';
    expect(migration).toContain(`ReadRegStr $0 ${runValue}`);
    // Electron writes each path inside quotes and escapes any literal quotes in an older argv element.
    for (const [host, extension] of [["$2", "ps1"], ["$3", "vbs"]]) {
      for (const arg of [`"$1.${extension}"`, `"\\"$1.${extension}\\""`]) {
        expect(migration).toContain(`StrCmp $0 '${host} ${arg}'`);
      }
    }
    expect(migration.match(/WriteReg[^\n]+/g)).toEqual([`WriteRegStr ${runValue} '$3 "$1.js"'`]);
    expect(migration).not.toMatch(/DeleteReg|StartupApproved/);
  });

  it("keeps the public migration runner behind one Agent startup entry", () => {
    const runtimeServices = readFileSync(runtimeServicesPath, "utf8");
    const backendSource = readFileSync(backendSourcePath, "utf8");
    const agentCommands = readFileSync(agentCommandsPath, "utf8");
    const startupMigrations = readFileSync(startupMigrationsPath, "utf8");

    expect(startupMigrations).toContain('runMigrations');
    expect(startupMigrations).toContain('from "@memmy/migrations";');
    expect(runtimeServices).not.toContain(
      'import { runMigrations } from "@memmy/migrations";'
    );
    expect(backendSource).not.toContain(
      'import { runMigrations } from "@memmy/migrations";'
    );
    expect(agentCommands).not.toContain(
      'import { runMigrations } from "@memmy/migrations";'
    );
    expect(runtimeServices).toContain('"migrate"');
    expect(runtimeServices).toContain("MEMMY_MIGRATIONS_READY_CONFIG");
    expect(runtimeServices).toContain("MEMMY_MIGRATIONS_READY_WORKSPACE");
  });

  it("keeps Memory runtime dependencies owned by the Memory workspace", () => {
    const rootPackage = readJson<PackageJson>(rootPackagePath);
    const memoryPackage = readJson<PackageJson>(memoryPackagePath);
    const backendPackage = readJson<PackageJson>(backendPackagePath);
    const frontendPackage = readJson<PackageJson>(frontendPackagePath);
    const desktopPackage = readJson<PackageJson>(desktopPackagePath);

    expect(rootPackage.workspaces).toContain("Memory");
    expect(rootPackage.bin).toBeUndefined();
    expect(rootPackage.dependencies ?? {}).not.toHaveProperty("better-sqlite3");
    expect(rootPackage.dependencies ?? {}).not.toHaveProperty("@huggingface/transformers");
    expect(rootPackage.dependencies ?? {}).not.toHaveProperty("yaml");
    expect(rootPackage.dependencies ?? {}).not.toHaveProperty("zod");
    expect(rootPackage.devDependencies ?? {}).not.toHaveProperty("@types/better-sqlite3");
    expect(memoryPackage).toMatchObject({
      name: "@memmy/memory",
      bin: { "memmy-memory": "./dist/src/cli/index.js" }
    });
    expect(memoryPackage.dependencies).toMatchObject({
      "@huggingface/transformers": expect.any(String),
      "better-sqlite3": expect.any(String),
      "sqlite-vec": "0.1.9",
      yaml: expect.any(String),
      zod: expect.any(String)
    });
    expect(memoryPackage.version).toBe("2.1.8");
    expect(memoryPackage.dependencies ?? {}).not.toHaveProperty("@memmy/local-api-contracts");
    expect(memoryPackage.dependencies ?? {}).not.toHaveProperty("@memmy/migrations");
    expect(memoryPackage.scripts?.prebuild).toBeUndefined();
    expect(backendPackage.dependencies).toHaveProperty("zod");
    expect(backendPackage.dependencies).toHaveProperty("sqlite-vec", "0.1.9");
    expect(frontendPackage.dependencies).toHaveProperty("zod");
    expect(desktopPackage.dependencies).toHaveProperty("yaml");
    expect(desktopPackage.dependencies ?? {}).not.toHaveProperty("better-sqlite3");
    expect(desktopPackage.dependencies ?? {}).not.toHaveProperty("zod");
  });

  it("pins the in-process Playwright MCP runtime in the agent package", () => {
    const agentPackage = readJson<PackageJson>(agentPackagePath);
    const agentLock = readJson<any>(agentPackageLockPath);

    expect(agentPackage.dependencies).toMatchObject({
      "@playwright/mcp": "0.0.78",
      playwright: "1.62.0-alpha-1783623505000",
    });
    expect(agentLock.packages["node_modules/@playwright/mcp"].version).toBe(
      "0.0.78",
    );
    expect(agentLock.packages["node_modules/playwright"].version).toBe(
      "1.62.0-alpha-1783623505000",
    );
  });

  it("builds migrations as a private root workspace consumed by memmy-agent", () => {
    const rootPackage = readJson<PackageJson>(rootPackagePath);
    const rootLock = readJson<any>(rootPackageLockPath);
    const migrationsPackage = readJson<any>(migrationsPackagePath);
    const agentPackage = readJson<PackageJson>(agentPackagePath);
    const agentLock = readJson<any>(agentPackageLockPath);

    expect(rootPackage.workspaces).toContain("Migrations");
    expect(rootLock.packages.Migrations).toMatchObject({
      name: "@memmy/migrations",
      version: "0.0.0",
      dependencies: { "proper-lockfile": "^4.1.2" },
    });
    expect(rootLock.packages["node_modules/@memmy/migrations"]).toEqual({
      resolved: "Migrations",
      link: true,
    });
    expect(migrationsPackage).toMatchObject({
      name: "@memmy/migrations",
      version: "0.0.0",
      private: true,
      type: "module",
      files: ["dist/**/*"],
      main: "./dist/index.js",
      types: "./dist/index.d.ts",
      exports: {
        ".": {
          types: "./dist/index.d.ts",
          import: "./dist/index.js",
        },
      },
    });
    expect(agentPackage.dependencies).toHaveProperty(
      "@memmy/migrations",
      "file:../../Migrations",
    );
    expect(agentLock.packages[""]?.dependencies).toHaveProperty(
      "@memmy/migrations",
      "file:../../Migrations",
    );
    expect(agentLock.packages["node_modules/@memmy/migrations"]).toEqual({
      resolved: "../../Migrations",
      link: true,
    });
    for (const scriptName of ["prebuild", "pretypecheck", "pretest"]) {
      expect(agentPackage.scripts?.[scriptName]).toBe(
        "npm --prefix ../../Knowledge run build && npm run version:sync && npm --prefix ../../Migrations run build && npm --prefix ../backend/local-api-contracts run build",
      );
    }
  });

  it("materializes the compiled migrations package in macOS and Windows runtimes", () => {
    const macSource = readFileSync(packageMacDmgPath, "utf8");
    const winSource = readFileSync(packageWinX64Path, "utf8");

    for (const source of [macSource, winSource]) {
      expect(source).toContain('MIGRATIONS_DIR="$ROOT_DIR/Migrations"');
      expect(source).toContain('MIGRATIONS_STAGING_DIR="$DESKTOP_DIR/dist/Migrations"');
      expect(source).toContain("install --workspace @memmy/migrations --include=dev");
      expect(source).toContain('cp "$MIGRATIONS_DIR/package.json" "$MIGRATIONS_STAGING_DIR/package.json"');
      expect(source).toContain('cp -R "$MIGRATIONS_DIR/dist" "$MIGRATIONS_STAGING_DIR/dist"');
      expect(source).toContain('RUNTIME_MIGRATIONS_DIR="$RUNTIME_DIR/memmy-agent/node_modules/@memmy/migrations"');
      expect(source).toContain('rm -rf "$RUNTIME_MIGRATIONS_DIR"');
      expect(source).toContain('mkdir -p "$RUNTIME_MIGRATIONS_DIR"');
      expect(source).toContain('cp "$MIGRATIONS_STAGING_DIR/package.json" "$RUNTIME_MIGRATIONS_DIR/package.json"');
      expect(source).toContain('cp -R "$MIGRATIONS_STAGING_DIR/dist" "$RUNTIME_MIGRATIONS_DIR/dist"');
      expect(source).toContain('if [ -L "$RUNTIME_MIGRATIONS_DIR" ]; then');
      expect(source).toContain('if [ ! -f "$RUNTIME_MIGRATIONS_DIR/dist/index.js" ]; then');
      expect(source).toContain('if [ -e "$MIGRATIONS_STAGING_DIR" ]; then');
      expect(source).toContain("CURRENT_MIGRATION_STATE_FORMAT_VERSION");
      expect(source).toContain("SUPPORTED_MIGRATION_STATE_FORMAT_VERSIONS");
      expect(source).toMatch(
        /import \{[\s\S]*CURRENT_MIGRATION_STATE_FORMAT_VERSION,[\s\S]*SUPPORTED_MIGRATION_STATE_FORMAT_VERSIONS,[\s\S]*runMigrations,[\s\S]*\} from "@memmy\/migrations";/u,
      );
      expect(source).toContain(
        'if (typeof runMigrations !== "function") throw new Error("Migrations runtime export is unavailable")',
      );
      expect(source).toContain("Migrations runtime state compatibility mismatch");
      expect(source).toContain(
        '$unpacked_runtime/memmy-agent/node_modules/@memmy/migrations/dist/index.js',
      );
      expect(source).toContain(
        '[ -L "$unpacked_runtime/memmy-agent/node_modules/@memmy/migrations" ]',
      );

      const stageIndex = source.indexOf(
        'cp "$MIGRATIONS_DIR/package.json" "$MIGRATIONS_STAGING_DIR/package.json"',
      );
      const runtimeInstallIndex = source.indexOf(
        source === macSource
          ? 'npm ci --prefix "$RUNTIME_DIR/memmy-agent"'
          : 'npm_ci_win_x64 "$RUNTIME_DIR/memmy-agent"',
      );
      const materializeIndex = source.indexOf('rm -rf "$RUNTIME_MIGRATIONS_DIR"');
      const cleanupIndex = source.indexOf('rm -rf "$MIGRATIONS_STAGING_DIR"', stageIndex + 1);
      const builderIndex = packagingInvocationIndex(source);
      expect(stageIndex).toBeGreaterThanOrEqual(0);
      expect(runtimeInstallIndex).toBeGreaterThan(stageIndex);
      expect(materializeIndex).toBeGreaterThan(runtimeInstallIndex);
      expect(cleanupIndex).toBeGreaterThan(materializeIndex);
      expect(builderIndex).toBeGreaterThan(cleanupIndex);
    }

    expect(macSource.indexOf('npm --prefix "$MIGRATIONS_DIR" run build')).toBeLessThan(
      macSource.indexOf('npm ci --prefix "$AGENT_DIR"'),
    );
    expect(winSource.indexOf('run build --prefix "$MIGRATIONS_DIR"')).toBeLessThan(
      winSource.indexOf('ci --prefix "$AGENT_DIR"'),
    );
    expect(winSource).toContain("verify_migration_state_compatibility_module \\");
    expect(winSource).toContain(
      '"$unpacked_runtime/memmy-agent/node_modules/@memmy/migrations/dist/state-store.js"',
    );
    expect(winSource).toContain("MEMMY_MIGRATION_STATE_MODULE_PATH");
    expect(winSource).toContain('import { pathToFileURL } from "node:url";');
    expect(winSource).toContain("stateStore.validateMigrationState");
    expect(winSource).toContain("Migrations runtime state behavior mismatch");
    expect(winSource.lastIndexOf("verify_packaged_windows_unpacked_artifacts")).toBeGreaterThan(
      packagingInvocationIndex(winSource),
    );
  });

  it("materializes local API contracts in both packaged Agent runtimes", () => {
    const macSource = readFileSync(packageMacDmgPath, "utf8");
    const winSource = readFileSync(packageWinX64Path, "utf8");

    for (const source of [macSource, winSource]) {
      expect(source).toContain('RUNTIME_LOCAL_API_CONTRACTS_DIR="$RUNTIME_DIR/memmy-agent/node_modules/@memmy/local-api-contracts"');
      expect(source).toContain('rm -rf "$RUNTIME_LOCAL_API_CONTRACTS_DIR"');
      expect(source).toContain('cp -R "$LOCAL_API_CONTRACTS_DIR/dist" "$RUNTIME_LOCAL_API_CONTRACTS_DIR/dist"');
      expect(source).toContain('if [ -L "$RUNTIME_LOCAL_API_CONTRACTS_DIR" ]; then');
      expect(source).toContain('if [ ! -f "$RUNTIME_LOCAL_API_CONTRACTS_DIR/dist/index.js" ]; then');
    }
    expect(macSource.indexOf("run build -w @memmy/local-api-contracts")).toBeLessThan(
      macSource.indexOf("run build -w @memmy/memory"),
    );
  });

  it("keeps the Windows Memory runtime independent from private workspaces", () => {
    const source = readFileSync(packageWinX64Path, "utf8");
    const manifestSource = readFileSync(createMemoryRuntimeManifestPath, "utf8");

    expect(source).toContain("run build -w @memmy/local-api-contracts");
    expect(source).not.toContain('memory/node_modules/@memmy/local-api-contracts');
    expect(source).not.toContain('memory/node_modules/@memmy/migrations');
    expect(source).toContain('cp -R "$MEMORY_DIR/dist/viewer" "$RUNTIME_DIR/memory/dist/viewer"');
    expect(source).toContain('cp -R "$MEMORY_DIR/dist/adapters" "$RUNTIME_DIR/memory/adapters"');
    expect(source).toContain('node "$ROOT_DIR/scripts/internal/win/create-memory-runtime-manifest.mjs" \\');
    expect(manifestSource).toContain("protocolVersion: 1");
    expect(source.indexOf("run build -w @memmy/local-api-contracts")).toBeLessThan(
      source.indexOf("run build -w @memmy/memory"),
    );
    expect(source).not.toContain('cp "$MEMORY_DIR/package-lock.json"');
  });

  it("installs and verifies SQLite N-API prebuilds for both Windows runtimes", () => {
    const source = readFileSync(packageWinX64Path, "utf8");

    expect(source).toContain('npm_ci_win_x64 "$RUNTIME_DIR/memory"');
    expect(source).toContain('npm_ci_win_x64 "$RUNTIME_DIR/memmy-agent"');
    for (const runtime of ["$RUNTIME_DIR/memory", "$RUNTIME_DIR/memmy-agent", "$packaged_memory_runtime", "$unpacked_runtime/memmy-agent"]) {
      expect(source).toContain(`${runtime}/node_modules/better-sqlite3/prebuilds/win32-x64.node`);
    }
    expect(source).toContain("verify_windows_x64_native_module");
    expect(source).not.toContain("better-sqlite3/build/Release/better_sqlite3.node");
    const agentDependenciesIndex = source.indexOf('npm_ci_win_x64 "$RUNTIME_DIR/memmy-agent"');
    const pruneIndex = source.indexOf(
      "\nprune_windows_better_sqlite3_artifacts\n",
      agentDependenciesIndex,
    );
    const agentVerifyIndex = source.indexOf("verify_windows_agent_native_artifacts", pruneIndex);
    const agentSmokeIndex = source.indexOf(
      'verify_windows_better_sqlite3_runtime "$RUNTIME_DIR/memmy-agent"',
      agentVerifyIndex,
    );
    const builderIndex = packagingInvocationIndex(source);
    const finalVerifyIndex = source.lastIndexOf("verify_packaged_windows_unpacked_artifacts");
    expect(agentDependenciesIndex).toBeGreaterThanOrEqual(0);
    expect(pruneIndex).toBeGreaterThan(agentDependenciesIndex);
    expect(agentVerifyIndex).toBeGreaterThan(pruneIndex);
    expect(agentSmokeIndex).toBeGreaterThan(agentVerifyIndex);
    expect(builderIndex).toBeGreaterThan(agentSmokeIndex);
    expect(finalVerifyIndex).toBeGreaterThan(builderIndex);
    expect(source).toContain("verify_packaged_file_matches_runtime");
  });

  it("unpacks the migrations runtime in every desktop package variant", () => {
    for (const configPath of [
      electronBuilderPath,
      unsignedElectronBuilderPath,
      winElectronBuilderPath,
      winUnsignedBuilderPath
    ]) {
      const config = parseYaml(readFileSync(configPath, "utf8")) as {
        asarUnpack?: string[];
      };
      expect(config.asarUnpack).toContain(
        "dist/runtime/memmy-agent/node_modules/@memmy/migrations/**"
      );
      expect(config.asarUnpack).not.toContain(
        "dist/runtime/memmy-agent/dist/extra-dependencies/office-rendering/**"
      );
    }
  });

  it("ships the standalone macOS update window and artwork outside the app archive", () => {
    for (const configPath of [electronBuilderPath, unsignedElectronBuilderPath]) {
      const config = parseYaml(readFileSync(configPath, "utf8"));
      expect(config.extraResources).toContainEqual({
        from: "dist/native/MemmyUpdateWindow", to: "native/MemmyUpdateWindow"
      });
      expect(config.extraResources).toContainEqual({
        from: "build/update-window-artwork.png", to: "native/update-window-artwork.png"
      });
      expect(config.files).toContain("!dist/native/MemmyUpdateWindow");
    }
    const build = readFileSync(packageMacDmgPath, "utf8");
    expect(build).toContain("native/UpdateWindow.swift");
    expect(build).toContain('codesign --verify --strict "$update_window"');
    expect(existsSync(new URL("../build/update-window-artwork.png", import.meta.url))).toBe(true);
  });

  it("bundles local models and legacy plugin migration state in every desktop package variant", () => {
    for (const configPath of [
      electronBuilderPath,
      unsignedElectronBuilderPath,
      winElectronBuilderPath,
      winUnsignedBuilderPath
    ]) {
      const config = parseYaml(readFileSync(configPath, "utf8")) as {
        extraResources?: Array<{ from?: string; to?: string; filter?: string[] }>;
      };
      expect(config.extraResources).toContainEqual({
        from: "dist/embedding-models",
        to: "embedding-models",
        filter: ["**/*"]
      });
      const migrationState = config.extraResources?.find(
        (resource) => resource.from === "dist/bundled-plugins"
      );
      expect(migrationState?.to).toBe("bundled-plugins");
      expect(migrationState?.filter ?? ["**/*"]).toEqual(["**/*"]);
    }
  });

  it("ships one standalone Memory runtime outside the ASAR on macOS and Windows", () => {
    for (const configPath of [electronBuilderPath, unsignedElectronBuilderPath,
      winElectronBuilderPath, winUnsignedBuilderPath]) {
      const config = parseYaml(readFileSync(configPath, "utf8")) as {
        files?: string[];
        extraResources?: Array<{ from?: string; to?: string; filter?: string[] }>;
      };
      expect(config.files).toContain("!dist/runtime/memory/**");
      expect(config.extraResources).toContainEqual({
        from: "dist/runtime/memory",
        to: "memory-runtime",
        filter: ["**/*"]
      });
      expect(config.extraResources).toContainEqual({
        from: "dist/runtime/memory/node_modules",
        to: "memory-runtime/node_modules",
        filter: ["**/*"]
      });
    }

    const macSource = readFileSync(packageMacDmgPath, "utf8");
    expect(macSource).toContain(
      'packaged_memory_runtime="$app_path/Contents/Resources/memory-runtime"'
    );
    expect(macSource).toContain(
      '$packaged_memory_runtime/node_modules/onnxruntime-node/bin/napi-v3/darwin/$target_cpu/libonnxruntime*.dylib'
    );
    expect(macSource).not.toContain(
      '$unpacked_runtime/memory/node_modules/onnxruntime-node/bin/napi-v3/darwin/$target_cpu/libonnxruntime*.dylib'
    );
    const asarGuardSource = readFileSync(verifyPackagedAsarPath, "utf8");
    expect(asarGuardSource).toMatch(
      /if \(platform === "win32"\) \{[\s\S]*?requiredFiles\.push\([\s\S]*?"dist\/runtime\/memory\/package\.json"/
    );
  });

  it("excludes dependency root tests and docs from every desktop app archive", () => {
    for (const configPath of [
      electronBuilderPath,
      unsignedElectronBuilderPath,
      winElectronBuilderPath,
      winUnsignedBuilderPath
    ]) {
      const config = parseYaml(readFileSync(configPath, "utf8")) as {
        files?: string[];
      };
      const files = config.files ?? [];

      expect(files).toContain("dist/**/*");
      expect(files).toContain("!**/node_modules/*/{test,tests,__tests__,doc,docs,example,examples,coverage,.github}");
      expect(files).toContain("!**/node_modules/*/{test,tests,__tests__,doc,docs,example,examples,coverage,.github}/**/*");
      expect(files).toContain("!**/node_modules/@*/*/{test,tests,__tests__,doc,docs,example,examples,coverage,.github}");
      expect(files).toContain("!**/node_modules/@*/*/{test,tests,__tests__,doc,docs,example,examples,coverage,.github}/**/*");
      expect(files).toContain("!**/node_modules/**/*.{test,spec}.*");
      expect(files).toContain(
        "!**/node_modules/**/{README,README*.md,README*.mdown,README*.markdown,README*.rst,README*.txt,CHANGELOG,CHANGELOG*.md,CHANGELOG*.mdown,CHANGELOG*.markdown,CHANGELOG*.rst,CHANGELOG*.txt,CONTRIBUTING,CONTRIBUTING*.md,CONTRIBUTING*.mdown,CONTRIBUTING*.markdown,CONTRIBUTING*.rst,CONTRIBUTING*.txt,CODE_OF_CONDUCT,CODE_OF_CONDUCT*.md,CODE_OF_CONDUCT*.mdown,CODE_OF_CONDUCT*.markdown,CODE_OF_CONDUCT*.rst,CODE_OF_CONDUCT*.txt,SECURITY,SECURITY*.md,SECURITY*.mdown,SECURITY*.markdown,SECURITY*.rst,SECURITY*.txt}"
      );
      expect(files).not.toContain("!**/node_modules/**/{test,tests,__tests__,doc,docs,example,examples,coverage,.github}");
      expect(files).not.toContain("!**/node_modules/**/*.md");
    }
  });

  it("unpacks the sqlite-vec native extension in every desktop package variant", () => {
    for (const configPath of [
      electronBuilderPath,
      unsignedElectronBuilderPath,
      winElectronBuilderPath,
      winUnsignedBuilderPath
    ]) {
      const config = readFileSync(configPath, "utf8");
      expect(config).toContain('- "**/node_modules/sqlite-vec-*/vec0.*"');
    }
  });

  it("unpacks ONNX Runtime native libraries next to their native bindings", () => {
    for (const configPath of [electronBuilderPath, unsignedElectronBuilderPath]) {
      const config = readFileSync(configPath, "utf8");
      expect(config).toContain('- "**/onnxruntime-node/bin/napi-v3/darwin/**/*.dylib"');
    }
    for (const configPath of [winElectronBuilderPath, winUnsignedBuilderPath]) {
      const config = readFileSync(configPath, "utf8");
      expect(config).toContain('- "**/onnxruntime-node/bin/napi-v3/win32/x64/**/*.dll"');
    }
  });

  it("unpacks Sharp libvips native libraries next to the Sharp native binding", () => {
    for (const configPath of [electronBuilderPath, unsignedElectronBuilderPath]) {
      const config = readFileSync(configPath, "utf8");
      expect(config).toContain('- "**/@img/sharp-libvips-darwin-*/lib/libvips*.dylib"');
    }
    for (const configPath of [winElectronBuilderPath, winUnsignedBuilderPath]) {
      const config = readFileSync(configPath, "utf8");
      expect(config).toContain('- "**/@img/sharp-win32-x64/lib/libvips*.dll"');
    }
  });

  it("unpacks Windows node-pty ConPTY runtime files for dynamic loading", () => {
    for (const configPath of [winElectronBuilderPath, winUnsignedBuilderPath]) {
      const config = readFileSync(configPath, "utf8");
      expect(config).toContain('- "**/@lydell/node-pty-win32-x64/prebuilds/win32-x64/conpty/**"');
    }
  });

  it("unpacks macOS node-pty spawn helpers used by the native pty binding", () => {
    for (const configPath of [electronBuilderPath, unsignedElectronBuilderPath]) {
      const config = readFileSync(configPath, "utf8");
      expect(config).toContain('- "**/@lydell/node-pty-darwin-*/prebuilds/darwin-*/spawn-helper"');
    }
  });

  it("keeps the desktop main process on the shared Memmy identity and config path", () => {
    const source = readFileSync(mainSourcePath, "utf8");
    const includes = (fragment: string, expected = true) => {
      // Keep failure diagnostics bounded to the missing contract, not the entire main module.
      expect(source.includes(fragment), `Main identity contract: ${fragment}`).toBe(expected);
    };
    includes('app.setName("Memmy");');
    includes("windowsDataLayout = resolveWindowsDataLayout({");
    const devProfile = source.match(/^  const devProfile =[^;]+;/m)?.[0];
    const userDataPath = source.match(/^  const userDataPath =[^;]+;/m)?.[0];
    expect(devProfile).toBeDefined();
    expect(userDataPath).toBeDefined();
    if (!devProfile || !userDataPath) throw new Error("Missing desktop data-path declarations");
    const evaluatePath = (isPackaged: boolean, profile: string | undefined, windowsPath: string | null): unknown =>
      runInNewContext(`${devProfile}\n${userDataPath}\nuserDataPath`, {
        app: { isPackaged }, process: { env: { MEMMY_DEV_PROFILE_DIR: profile } }, join,
        windowsDataLayout: windowsPath ? { userDataPath: windowsPath } : null,
        resolveDesktopUserDataPath: (edition: string) => `/canonical/${edition}`, edition: "cn"
      });
    // Packaged builds ignore the development override; development instances keep separate locks.
    expect(evaluatePath(true, "/dev-profile", "/windows-data")).toBe("/windows-data");
    expect(evaluatePath(true, "/dev-profile", null)).toBe("/canonical/cn");
    expect(evaluatePath(false, "/dev-profile", "/windows-data")).toBe(join("/dev-profile", "userData"));
    expect(evaluatePath(false, undefined, "/windows-data")).toBe("/windows-data");
    expect(evaluatePath(false, undefined, null)).toBe("/canonical/cn");
    includes("const memmyHome = windowsDataLayout?.runtimeHomePath ?? resolveDesktopRuntimeHomePath(edition);");
    includes('app.setPath("userData", userDataPath);');
    includes('return join(dirname(process.execPath), "data");', false);
    includes('windowsDataLayout?.updatesPath ?? join(app.getPath("userData"), "updates")');
    includes("advanceWindowsDataMigrationAfterBoot(");
    includes('[join(homedir(), ".memmy")]');
    includes("process.env.MEMMY_MEMORY_DB = memoryDatabasePath;");
    includes('const appDatabaseFile = join(app.getPath("userData"), "app.sqlite");');
    includes("accountChannel: resolveCurrentDesktopAccountChannel()");
    includes("runtimeServices = await startManagedRuntimeServices({");
    const runtimeServicesSource = readFileSync(runtimeServicesPath, "utf8");
    expect(runtimeServicesSource.indexOf("await runPackagedMigrationCommand({")).toBeLessThan(
      runtimeServicesSource.indexOf("await options.beforeStartServices?.({")
    );
    expect(runtimeServicesSource.indexOf("await options.beforeStartServices?.({")).toBeLessThan(
      runtimeServicesSource.indexOf("browserPreparation ??= startPackagedBrowserPreparation(")
    );
    includes("resolveDevelopmentRuntimeEntryPaths(import.meta.dirname)");
    includes("memmyConfigPath: process.env.MEMMY_CONFIG");
    includes("startDesktopRuntimeServices", false);
  });

  it("waits for an active renderer bootstrap handshake before verifying migrated data", () => {
    const mainSource = readFileSync(mainSourcePath, "utf8");
    const preloadSource = readFileSync(preloadSourcePath, "utf8");
    const frontendSource = readFileSync(frontendAppSourcePath, "utf8");
    const verificationStart = mainSource.indexOf("function waitForInitialRendererVerification");
    const verificationEnd = mainSource.indexOf("function isWindowsDataMigrationConsistencyError", verificationStart);
    const verificationSource = mainSource.slice(verificationStart, verificationEnd);

    expect(mainSource).toContain('ipcMain.on("memmy:renderer-ready"');
    expect(preloadSource).toContain('ipcRenderer.send("memmy:renderer-ready")');
    expect(frontendSource).toContain("window.memmy.notifyRendererReady()");
    expect(frontendSource).toContain("!clients");
    expect(frontendSource).toContain("!state.bootstrap");
    expect(verificationSource).toContain("rendererReadyWaiters.set");
    expect(verificationSource).not.toContain("did-finish-load");
    const finishStart = verificationSource.indexOf("const finish = ");
    const finishEnd = verificationSource.indexOf("const handleFailed", finishStart);
    const finishSource = verificationSource.slice(finishStart, finishEnd);
    const destroyedCheck = finishSource.indexOf("if (!targetWindow.isDestroyed())");
    const webContentsCleanup = finishSource.indexOf("targetWindow.webContents.removeListener");
    expect(destroyedCheck).toBeGreaterThan(-1);
    expect(webContentsCleanup).toBeGreaterThan(destroyedCheck);
  });

  it("journals each prepared Windows data copy before later migration steps can fail", () => {
    const migrationSource = readFileSync(winDataMigrationScriptPath, "utf8");
    const transactionStart = migrationSource.indexOf("function Invoke-TransactionalDirectoryCopy");
    const transactionEnd = migrationSource.indexOf("function Write-UnicodeFileAtomically", transactionStart);
    const transactionSource = migrationSource.slice(transactionStart, transactionEnd);
    const journalIndex = transactionSource.indexOf("Write-PreparedRollbackJournal");
    const destinationBackupMoveIndex = transactionSource.indexOf("Move-Item -LiteralPath $Destination -Destination $backupPath");
    const stagedReplacementMoveIndex = transactionSource.indexOf("Move-Item -LiteralPath $stagingPath -Destination $Destination");

    expect(journalIndex).toBeGreaterThan(-1);
    expect(destinationBackupMoveIndex).toBeGreaterThan(journalIndex);
    expect(stagedReplacementMoveIndex).toBeGreaterThan(journalIndex);
    expect(transactionSource).toContain("-Copies @($PreviouslyPreparedCopies + $copyRecord)");
    expect(transactionSource).toContain("StagingPath = $stagingPath");
    expect(migrationSource).toContain('Prepared copy staging path is outside the validated migration staging path');
    expect(migrationSource).toContain('phase = "recovery-required"');
    expect(migrationSource).toContain("rollback requires recovery from '$StatePath'");
  });

  it("persists gtag client_id into the shared ~/.memmy analytics-client-id file", () => {
    const mainSource = readFileSync(mainSourcePath, "utf8");
    expect(mainSource).toContain('import { persistSharedAnalyticsClientId } from "./analytics-client-id-store.js"');
    expect(mainSource).toContain("persistSharedAnalyticsClientId(clientId)");
  });

  it("omits empty agent gateway bootstrap secrets in development runtime config", () => {
    const mainSource = readFileSync(mainSourcePath, "utf8");
    const contractsSource = readFileSync(localApiContractsPath, "utf8");

    expect(contractsSource).toContain("bootstrapSecret: z.string().min(1).optional()");
    expect(contractsSource).toContain("startupIssue: AgentGatewayStartupIssueSchema.optional()");
    expect(mainSource).toContain("if (agentGateway.bootstrapSecret) {");
    expect(mainSource).toContain("agentGatewayConfig.bootstrapSecret = agentGateway.bootstrapSecret;");
    expect(mainSource).toContain("if (agentGateway.startupIssue) {");
    expect(mainSource).toContain("agentGatewayConfig.startupIssue = agentGateway.startupIssue;");
    expect(mainSource).not.toContain("bootstrapSecret: agentGateway.bootstrapSecret");
  });

  it("surfaces packaged startup failures through a log file and dialog", () => {
    const source = readFileSync(mainSourcePath, "utf8");

    expect(source).toContain("writePackagedStartupLog");
    expect(source).toContain('"startup.log"');
    expect(source).toContain('"boot:start"');
    expect(source).toContain('"boot:ready"');
    expect(source).toContain("boot:error");
    expect(source).toContain("showPackagedStartupError(error)");
    expect(source).toContain("dialog.showErrorBox");
    expect(source).toContain("Memmy 启动失败");
  });

  it("hides the default in-window menu bar outside macOS", () => {
    const source = readFileSync(mainSourcePath, "utf8");

    expect(source).toContain("hideInWindowMenuBar(targetMainWindow)");
    expect(source).toContain('process.platform === "darwin"');
    expect(source).toContain("targetWindow.setMenu(null)");
  });

  it("wires the settings menu bar icon toggle to a native macOS Tray", () => {
    const mainSource = readFileSync(mainSourcePath, "utf8");
    const preloadSource = readFileSync(preloadSourcePath, "utf8");
    const interfaceSource = readFileSync(desktopInterfacePath, "utf8");
    const signedBuilderConfig = readFileSync(electronBuilderPath, "utf8");
    const unsignedBuilderConfig = readFileSync(unsignedElectronBuilderPath, "utf8");

    expect(interfaceSource).toContain("export interface DesktopMenuBarIconResult");
    expect(preloadSource).toContain("setMenuBarIcon(enabled: boolean): Promise<DesktopMenuBarIconResult>;");
    expect(preloadSource).toContain('ipcRenderer.invoke("memmy:set-menu-bar-icon", enabled)');
    expect(mainSource).toContain("let menuBarTray: Tray | null = null");
    expect(mainSource).toContain('if (process.platform === "darwin")');
    expect(mainSource).toContain("syncMenuBarTray(resolveMenuBarIconEnabled())");
    expect(mainSource).toContain('ipcMain.handle("memmy:set-menu-bar-icon"');
    expect(mainSource).toContain("function isNativeTraySupported()");
    expect(mainSource).toContain('process.platform === "darwin" || process.platform === "win32"');
    expect(mainSource).toContain("new Tray(trayImage, MENU_BAR_TRAY_GUID)");
    expect(mainSource).toContain('join(process.resourcesPath, "MenuBarIconTemplate.png")');
    expect(mainSource).toContain('resolve(import.meta.dirname, "../../build/MenuBarIconTemplate.png")');
    expect(mainSource).toContain("setTemplateImage(true)");
    expect(mainSource).toContain("destroyMenuBarTray()");
    expect(mainSource).toContain('ipcMain.removeHandler("memmy:set-menu-bar-icon")');
    expect(mainSource).not.toContain("MenuBarFallbackIcon.png");
    expect(mainSource).not.toContain("syncMenuBarFallbackWindow");
    expect(signedBuilderConfig).toContain("MenuBarIconTemplate.png");
    expect(signedBuilderConfig).toContain("MenuBarIconTemplate@2x.png");
    expect(signedBuilderConfig).not.toContain("MenuBarFallbackIcon.png");
    expect(unsignedBuilderConfig).toContain("MenuBarIconTemplate.png");
    expect(unsignedBuilderConfig).toContain("MenuBarIconTemplate@2x.png");
    expect(unsignedBuilderConfig).not.toContain("MenuBarFallbackIcon.png");
  });

  it("keeps unsigned Windows uninstallers from failing NSIS CRC self-checks", () => {
    const builderConfig = readFileSync(winUnsignedBuilderPath, "utf8");
    const includeSource = readFileSync(winUnsignedInstallerIncludePath, "utf8");

    expect(builderConfig).toContain("include: build/installer-win-unsigned.nsh");
    expect(includeSource).toContain("!ifdef BUILD_UNINSTALLER");
    expect(includeSource).toContain("CRCCheck off");
  });

  it("verifies the source and target before either upgrade shortcut and keeps the standalone uninstaller fallback", () => {
    const includeSource = readFileSync(winUnsignedInstallerIncludePath, "utf8");
    const installerOnlyStart = includeSource.indexOf("!ifndef BUILD_UNINSTALLER");
    const customCheckStart = includeSource.indexOf("!macro customCheckAppRunning");
    const customCheckEnd = includeSource.indexOf("!macroend", customCheckStart);
    const customCheckSource = includeSource.slice(customCheckStart, customCheckEnd);
    const pidDeclaration = includeSource.indexOf("Var pid");

    expect(customCheckStart).toBeGreaterThan(-1);
    expect(customCheckStart).toBeLessThan(installerOnlyStart);
    expect(pidDeclaration).toBeGreaterThan(-1);
    expect(pidDeclaration).toBeLessThan(installerOnlyStart);
    expect(customCheckSource).toContain("!insertmacro _CHECK_APP_RUNNING");
    expect(customCheckSource).toContain('StrCpy $IsPowerShellAvailable "1"');
    expect(customCheckSource).toContain("!ifndef BUILD_UNINSTALLER");
    const guard = customCheckSource.indexOf("!insertmacro MemmyCloseInstalledProcesses");
    expect(guard).toBeGreaterThan(customCheckSource.indexOf("!ifndef BUILD_UNINSTALLER"));
    expect(guard).toBeLessThan(customCheckSource.indexOf("StrCmp $MemmyIsRelayedUpgrade"));
    expect(guard).toBeLessThan(customCheckSource.indexOf("StrCmp $MemmyStandardUpgradeSafe"));
    expect(includeSource).toContain('-SourceDir "$R0" -TargetDir "$INSTDIR"');
    expect(includeSource).toContain('StrCmp $0 "0" memmy_guard_done');
    expect(includeSource).toContain('StrCmp $0 "10" 0 memmy_guard_failed');
    expect(includeSource).toContain("File /oname=MemmyWindowsInstallGuard.ps1");
    expect(customCheckSource).toContain("Call MemmyPrepareDirectDataMigration");
  });

  it("allows slow Windows relay startup and acknowledges readiness before handing off", () => {
    const installer = readFileSync(winUnsignedInstallerIncludePath, "utf8");
    const relay = readFileSync(winUpgradeRelayScriptPath, "utf8");
    const start = installer.indexOf("memmy_relay_wait_ready:");
    const accept = installer.indexOf('Rename "$R8" "$R8.accepted"', start);
    expect(installer).toContain("!define MEMMY_RELAY_READY_TIMEOUT_MS 60000");
    expect(installer).toContain("-RequireParentAck -OriginalInstallerPid");
    expect(start).toBeGreaterThan(-1);
    expect(accept).toBeGreaterThan(start);
    expect(installer.slice(start, accept)).toContain('IfFileExists "$R8.failed" memmy_relay_failed');
    expect(installer.slice(start, accept)).toContain("IntCmpU $5 ${MEMMY_RELAY_READY_TIMEOUT_MS}");
    expect(installer.indexOf("SetErrorLevel 1602", accept)).toBeGreaterThan(accept);
    const wait = relay.indexOf("Wait-MemmyProcessExit -ProcessId $OriginalInstallerPid");
    const check = relay.indexOf('Exists("$ReadyPath.accepted")', wait);
    expect(wait).toBeGreaterThan(-1);
    expect(check).toBeGreaterThan(wait);
    expect(check).toBeLessThan(relay.indexOf("Wait-MemmyInstallProcessesExit -TimeoutSeconds 20"));
  });

  it("relays legacy in-app upgrades outside the installed data directory", () => {
    const signedBuilderConfig = readFileSync(winElectronBuilderPath, "utf8");
    const unsignedBuilderConfig = readFileSync(winUnsignedBuilderPath, "utf8");
    const includeSource = readFileSync(winUnsignedInstallerIncludePath, "utf8");
    const relaySource = readFileSync(winUpgradeRelayScriptPath, "utf8");
    const recoverySource = readFileSync(winUpgradeRecoveryScriptPath, "utf8");
    const mainSource = readFileSync(mainSourcePath, "utf8");

    expect(signedBuilderConfig).toContain("include: build/installer-win-unsigned.nsh");
    expect(unsignedBuilderConfig).toContain("include: build/installer-win-unsigned.nsh");
    expect(includeSource).toContain("!macro customInit");
    expect(includeSource).toContain("--memmy-upgrade-relayed");
    expect(includeSource).toContain("MemmyWindowsUpgradeRelay.ps1");
    expect(includeSource).toContain("MemmyWindowsUpgradeRecovery.ps1");
    expect(includeSource).toContain('$LOCALAPPDATA\\Memmy\\upgrade-staging');
    expect(includeSource).toContain("GetCurrentProcessId");
    expect(includeSource).toContain('ReadRegStr $MemmyPreviousInstalledVersion HKCU "${UNINSTALL_REGISTRY_KEY}" "DisplayVersion"');
    expect(includeSource).not.toContain('ReadRegStr $MemmyPreviousInstalledVersion HKCU "${INSTALL_REGISTRY_KEY}" "DisplayVersion"');
    expect(includeSource).toContain('upgrade-staging\\$2');
    expect(includeSource).toContain("OriginalInstallerPid $2");
    expect(includeSource).toContain("LegacyHelperPid $3");
    expect(includeSource).toContain("ReopenAfterInstall");
    expect(includeSource).toContain('$APPDATA\\Memmy\\prepared-required-update.json');
    expect(includeSource).toContain("MemmyWindowsDataMigration.ps1");
    expect(includeSource).not.toContain("Call MemmyRestoreRelayedUpgradeData");
    expect(includeSource).toContain("Call MemmyClearRelayedUpgradeMarkers");
    expect(includeSource).not.toContain("Call MemmyLaunchRelayedUpgrade");
    expect(includeSource).not.toContain("Call MemmyScheduleRelayedUpgradeCleanup");
    expect(includeSource).toContain("MEMMY_UPGRADE_WORK_DIR");
    expect(includeSource).toContain("MEMMY_UPGRADE_REOPEN_AFTER_INSTALL");
    expect(includeSource).toContain("relay-ready");
    expect(includeSource).toContain("ReadyPath");
    expect(includeSource).toContain("MemmyWindowsUpgradeCleanup.ps1");
    expect(includeSource).toContain('FileOpen $0 "$R4" w');
    expect(includeSource.indexOf('FileOpen $0 "$R4" w')).toBeLessThan(includeSource.indexOf('CopyFiles /SILENT "$EXEPATH" "$R4"'));
    expect(includeSource).toContain('ExecShell "open" "$R5"');
    expect(includeSource.match(/ExecShell "open" .* SW_HIDE/g)).toHaveLength(1);
    expect(includeSource).not.toContain('Exec \'$\\\"$R5$\\\"');
    expect(includeSource).not.toContain('Exec \'$\\\"$INSTDIR\\${PRODUCT_FILENAME}.exe$\\\" --updated\'');
    expect(includeSource).toContain('$LOCALAPPDATA\\Memmy\\upgrade-staging\\active.lock');
    expect(includeSource).toContain('GetFullPathName $4 "$MemmyUpgradeWorkDir"');
    expect(includeSource).not.toContain('GetFullPathName $5 "$MemmyUpgradeBackupRoot"');
    expect(includeSource).toContain('${GetFileName} "$MemmyUpgradeWorkDir" $5');
    expect(includeSource).toContain('StrCpy $0 "$MemmyUpgradeSourceInstallDir.memmy-upgrade-backup\\$4"');
    expect(includeSource).toContain('StrCmp $MemmyUpgradeBackupRoot $0 0 memmy_relay_context_failed');
    expect(includeSource).toContain("MEMMY_UPGRADE_SOURCE_INSTALL_DIR");
    expect(includeSource).toContain("MEMMY_UPGRADE_TARGET_INSTALL_DIR");
    const finishPageMacroStart = includeSource.indexOf("!macro customFinishPage");
    const finishPageMacroEnd = includeSource.indexOf("!macroend", finishPageMacroStart);
    const finishPageMacroSource = includeSource.slice(finishPageMacroStart, finishPageMacroEnd);
    expect(finishPageMacroStart).toBeGreaterThan(-1);
    expect(finishPageMacroSource).toContain("Function MemmySkipRelayedFinishPage");
    expect(finishPageMacroSource).toContain('StrCmp $MemmyIsRelayedUpgrade "1"');
    expect(finishPageMacroSource).toContain("Abort");
    expect(finishPageMacroSource).toContain("Function MemmyStartAppAfterInstall");
    expect(finishPageMacroSource).toContain('${If} ${UAC_IsAdmin}');
    expect(finishPageMacroSource).toContain('${StdUtils.ExecShellAsUser} $MemmyLaunchResult "$launchLink" "open" "$1"');
    expect(finishPageMacroSource).toContain('ExecShell "open" "$launchLink" "$1"');
    expect(finishPageMacroSource).toContain('Call MemmyLogLaunchResult');
    expect(finishPageMacroSource).toContain('MessageBox MB_OK|MB_ICONEXCLAMATION "$3"');
    expect(finishPageMacroSource).toContain("!define MUI_PAGE_CUSTOMFUNCTION_PRE MemmySkipRelayedFinishPage");
    expect(finishPageMacroSource).toContain("!define MUI_FINISHPAGE_RUN_FUNCTION MemmyStartAppAfterInstall");
    expect(finishPageMacroSource).toContain("!insertmacro MUI_PAGE_FINISH");
    const relayInitIndex = includeSource.indexOf("Function MemmyRelayLegacyUpgrade");
    const earlyLaunchProxyIndex = includeSource.indexOf("Call MemmyInstallLaunchProxy", relayInitIndex);
    const relayStartIndex = includeSource.indexOf('ExecShell "open" "$R5"', relayInitIndex);
    expect(earlyLaunchProxyIndex).toBeGreaterThan(relayInitIndex);
    expect(earlyLaunchProxyIndex).toBeLessThan(relayStartIndex);
    expect(includeSource).toContain("SetErrorLevel");
    expect(relaySource).toContain("Move-MemmyDirectory");
    expect(relaySource).toContain("Assert-MemmySameVolume");
    expect(relaySource).toContain(".memmy-upgrade-backup");
    expect(relaySource).toContain("active.lock\\state.json");
    expect(relaySource).toContain("Restore-MemmyData");
    expect(relaySource).toContain("Invoke-MemmyDataMigration -Mode Prepare");
    expect(relaySource).toContain("Invoke-MemmyDataMigration -Mode Complete");
    expect(relaySource).toContain("Invoke-MemmyDataMigration -Mode Rollback");
    expect(relaySource).toContain("migration-completed");
    expect(relaySource).toContain("Resolve-MemmyLegacyHelperReopenIntent");
    expect(relaySource).toContain("Wait-MemmyInstallProcessesExit -TimeoutSeconds 20");
    expect(relaySource).toContain("MemmyWindowsInstallGuard.ps1");
    expect(relaySource).toContain("if ($InstalledVersion)");
    expect(relaySource).toContain("data migration $Mode output:");
    expect(relaySource).toContain("$roamingMarkerPath");
    expect(relaySource).toContain("MEMMY_UPGRADE_WORK_DIR");
    expect(relaySource).toContain("MEMMY_UPGRADE_REOPEN_AFTER_INSTALL");
    expect(relaySource).toContain("$installerProcess.WaitForExit()");
    expect(relaySource).not.toContain("-Wait -PassThru");
    expect(relaySource.indexOf("Write-MemmyRelayState", relaySource.indexOf("$installerProcess = Start-Process"))).toBeGreaterThan(-1);
    expect(relaySource).toContain("MemmyWindowsUpgradeCleanup.ps1");
    expect(relaySource).not.toContain("cmd.exe");
    expect(relaySource).not.toContain("$env:ComSpec");
    expect(relaySource).not.toContain("ping.exe");
    expect(relaySource).toContain("--memmy-upgrade-relayed");
    expect(relaySource).toContain("upgrade verified");
    expect(recoverySource).toContain("Test-MemmyUpgradeProcessRunning");
    expect(recoverySource).toContain("data-backup");
    expect(recoverySource).toContain("installer-created-data");
    expect(recoverySource).toContain("completed migration lock cleared without restoring install-local data");
    expect(recoverySource).toContain("Remove-Item -LiteralPath $LockPath");
    expect(mainSource).toContain('spawn("/bin/zsh", [helperPath, filePath, destinationAppPath, logPath, String(process.pid), options.openAfterInstall ? "1" : "0"');
  });

  it("bridges electron-builder shortcut retention across relayed install-directory changes", () => {
    const includeSource = readFileSync(winUnsignedInstallerIncludePath, "utf8");
    const installSectionSource = readFileSync(electronBuilderInstallSectionPath, "utf8");
    const customCheckStart = includeSource.indexOf("!macro customCheckAppRunning");
    const customCheckEnd = includeSource.indexOf("!macroend", customCheckStart);
    const customCheckSource = includeSource.slice(customCheckStart, customCheckEnd);
    const uninstallCheckStart = includeSource.indexOf("!macro customUnInstallCheck");
    const uninstallCheckEnd = includeSource.indexOf("!macroend", uninstallCheckStart);
    const uninstallCheckSource = includeSource.slice(uninstallCheckStart, uninstallCheckEnd);

    const targetAssignment = installSectionSource.indexOf('StrCpy $appExe "$INSTDIR\\${APP_EXECUTABLE_FILENAME}"');
    const runningCheck = installSectionSource.indexOf("!insertmacro CHECK_APP_RUNNING");
    const shortcutProbe = installSectionSource.indexOf('${FileExists} "$appExe"');
    const oldUninstall = installSectionSource.indexOf("!insertmacro uninstallOldVersion SHELL_CONTEXT");
    const newFiles = installSectionSource.indexOf("!insertmacro installApplicationFiles");
    expect(targetAssignment).toBeGreaterThan(-1);
    expect(targetAssignment).toBeLessThan(runningCheck);
    expect(runningCheck).toBeLessThan(shortcutProbe);
    expect(shortcutProbe).toBeLessThan(oldUninstall);
    expect(oldUninstall).toBeLessThan(newFiles);

    const sourceBridge = 'StrCpy $appExe "$MemmyUpgradeSourceInstallDir\\${PRODUCT_FILENAME}.exe"';
    const targetRestore = 'StrCpy $appExe "$MemmyUpgradeTargetInstallDir\\${PRODUCT_FILENAME}.exe"';
    expect(customCheckSource).toContain(sourceBridge);
    expect(customCheckSource.indexOf("!insertmacro MemmyCloseInstalledProcesses")).toBeLessThan(
      customCheckSource.indexOf(sourceBridge)
    );
    expect(uninstallCheckSource.match(new RegExp(targetRestore.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "g"))).toHaveLength(2);
    expect(uninstallCheckSource.indexOf(targetRestore)).toBeLessThan(
      uninstallCheckSource.indexOf("${If} $R0 != 0")
    );
  });

  it("times the old uninstaller separately from file installation without consuming its result", () => {
    const source = readFileSync(winUnsignedInstallerIncludePath, "utf8");
    const section = readFileSync(electronBuilderInstallSectionPath, "utf8");
    expect(section).toMatch(/CHECK_APP_RUNNING[\s\S]*uninstallOldVersion SHELL_CONTEXT[\s\S]*handleUninstallResult SHELL_CONTEXT[\s\S]*installApplicationFiles[\s\S]*registryAddInstallInfo[\s\S]*!insertmacro customInstall/u);
    expect(source).toMatch(/memmy_check_app_running_complete:[^!]*!insertmacro MemmyStartTiming\s+!endif/u);
    const check = source.slice(source.indexOf("!macro customUnInstallCheck"), source.indexOf("!macro customInstall\n"));
    expect(check.trimStart()).toMatch(/^!macro customUnInstallCheck\s+IfErrors /u);
    expect(check).toContain("MemmyTiming old-uninstall launch-failed");
    expect(check).toMatch(/MemmyTiming old-uninstall "\$R0"[\s\S]*\$\{If\} \$R0 != 0\s+Call MemmyRecoverDirectDataMigration/u);
    expect(source).toMatch(/!macro customInstall\s+!ifdef MEMMY_TIMED_EXTRACTION\s+!insertmacro MemmyTiming uninstaller-and-registration/u);
    expect(source).toContain("MemmyTiming install-files-and-registration");
    expect(source).toContain("installer-timing.log");
    expect(source).toContain("pid=$MemmyInstallerPid route=$MemmyUpgradeRoute $MemmyStageResult elapsedMs=");
    expect(source).toContain("MemmyTiming uninstall-guard");
    expect(source).toContain("MemmyTiming uninstall-files-and-registration failed");
  });

  it("records the final Windows install directory in uninstall metadata", () => {
    const includeSource = readFileSync(winUnsignedInstallerIncludePath, "utf8");
    const installSectionSource = readFileSync(electronBuilderInstallSectionPath, "utf8");
    const registryInfo = installSectionSource.indexOf("!insertmacro registryAddInstallInfo");
    const customInstall = installSectionSource.indexOf("!insertmacro customInstall");

    expect(registryInfo).toBeGreaterThan(-1);
    expect(customInstall).toBeGreaterThan(registryInfo);
    expect(includeSource).toContain(
      'WriteRegStr SHELL_CONTEXT "${UNINSTALL_REGISTRY_KEY}" "InstallLocation" "$INSTDIR"'
    );
  });

  it("validates Windows install and external data permissions before uninstalling the old version", () => {
    const includeSource = readFileSync(winUnsignedInstallerIncludePath, "utf8");
    const customInitIndex = includeSource.indexOf("!macro customInit");
    const customInstallIndex = includeSource.indexOf("!macro customInstall", customInitIndex);
    const customInitEnd = includeSource.indexOf("!macroend", customInitIndex);
    const customInitSource = includeSource.slice(customInitIndex, customInitEnd);
    const customCheckStart = includeSource.indexOf("!macro customCheckAppRunning");
    const customCheckEnd = includeSource.indexOf("!macroend", customCheckStart);
    const customCheckSource = includeSource.slice(customCheckStart, customCheckEnd);
    const installPageStart = includeSource.indexOf("Function MemmyValidateInstallPage");
    const installPageEnd = includeSource.indexOf("FunctionEnd", installPageStart);
    const installPageSource = includeSource.slice(installPageStart, installPageEnd);
    const directPrepareStart = includeSource.indexOf("Function MemmyPrepareDirectDataMigration");
    const directPrepareEnd = includeSource.indexOf("FunctionEnd", directPrepareStart);
    const directPrepareSource = includeSource.slice(directPrepareStart, directPrepareEnd);
    const directCompleteStart = includeSource.indexOf("Function MemmyCompleteDirectDataMigration");
    const directCompleteEnd = includeSource.indexOf("FunctionEnd", directCompleteStart);
    const directCompleteSource = includeSource.slice(directCompleteStart, directCompleteEnd);
    const directCompleteFailureStart = directCompleteSource.indexOf("migration completion failed");
    const directCompleteSuccessLabel = directCompleteSource.indexOf("memmy_direct_complete_succeeded:");
    const directCompleteFailureSource = directCompleteSource.slice(directCompleteFailureStart, directCompleteSuccessLabel);

    expect(includeSource).toContain("!macro customPageAfterChangeDir");
    expect(includeSource).toContain("Function MemmyProbeWritableDirectory");
    expect(includeSource).toContain("Function MemmyValidateSelectedDirectories");
    expect(includeSource).toContain('StrCpy $R0 "$INSTDIR"');
    expect(includeSource).toContain('StrCpy $R0 "$MemmyTargetUserDataPath"');
    expect(includeSource).toContain('StrCpy $R0 "$MemmyTargetRuntimeHomePath"');
    expect(includeSource).toContain('ReadRegStr $MemmyPreviousInstallDir HKCU "${INSTALL_REGISTRY_KEY}" "InstallLocation"');
    expect(includeSource).toContain('StrCpy $MemmyDirectSourceDataPath "$MemmyPreviousInstallDir\\data"');
    expect(includeSource).toContain('StrCpy $MemmyTargetRuntimeHomePath "$0\\MemmyData\\.memmy"');
    expect(includeSource).toContain('StrCpy $MemmyTargetRuntimeHomePath "$PROFILE\\.memmy"');
    expect(includeSource).toContain("Call MemmyPrepareDirectDataMigration");
    expect(includeSource).toContain("Call MemmyCompleteDirectDataMigration");
    expect(includeSource).toContain("Var IsPowerShellAvailable");
    expect(customCheckSource).not.toContain("!insertmacro IS_POWERSHELL_AVAILABLE");
    expect(customCheckSource).toContain("!insertmacro _CHECK_APP_RUNNING");
    expect(includeSource).toContain("Var pid");
    expect(customCheckSource).toContain('StrCpy $IsPowerShellAvailable "1"');
    expect(customCheckSource).not.toContain('StrCpy $INSTDIR "$MemmyPreviousInstallDir"');
    expect(customCheckSource).not.toContain('StrCpy $INSTDIR "$R7"');
    expect(customCheckSource).toContain("Call MemmyPrepareDirectDataMigration");
    expect(customCheckSource.indexOf("!insertmacro MemmyCloseInstalledProcesses"))
      .toBeLessThan(customCheckSource.indexOf("Call MemmyPrepareDirectDataMigration"));
    expect(customInitSource).not.toContain("Call MemmyPrepareDirectDataMigration");
    expect(customCheckSource.indexOf("Call MemmyPrepareDirectDataMigration"))
      .toBeLessThan(customCheckSource.indexOf("${IfNot} ${Silent}"));
    expect(customCheckSource).toContain('StrCmp $MemmyIsRelayedUpgrade "1"');
    expect(installPageSource).not.toContain("Call MemmyPrepareDirectDataMigration");
    expect(includeSource).not.toContain("Function MemmyEnsureManualInstallAppStopped");
    expect(includeSource).not.toContain("MemmyWindowsInstallProcessControl.ps1");
    expect(includeSource).not.toContain("MB_ICONQUESTION|MB_YESNO|MB_DEFBUTTON1");
    expect(includeSource).not.toContain("-GracefulTimeoutSeconds 10");
    expect(directPrepareSource).toContain("-AcquireLock");
    expect(directPrepareSource).toContain("data migration could not be prepared");
    expect(directPrepareSource).toContain("Installation will not continue");
    expect(directPrepareSource).toContain('Push "0"');
    expect(directPrepareSource).not.toContain("installation will continue without automatic migration");
    expect(includeSource).toContain("migration completion failed; the migration will be rolled back and installation will continue");
    expect(directCompleteSource).not.toContain("SetErrorLevel 5");
    expect(directCompleteSource).not.toContain("Quit");
    expect(directCompleteFailureSource).toContain("Call MemmyRecoverDirectDataMigration");
    expect(directCompleteFailureSource).not.toContain('RMDir /r "$MemmyMigrationLockPath"');
    expect(includeSource).toContain("Function MemmyRecoverDirectDataMigration");
    expect(includeSource).toContain("-Mode Recover");
    expect(includeSource).toContain("-Mode RequireRecovery");
    expect(includeSource).toContain("startup will conservatively recover the remaining prepared state");
    expect(includeSource).toContain("Function .onInstFailed");
    expect(includeSource).toContain("Function MemmyOnUserAbort");
    expect(includeSource).toContain('$LOCALAPPDATA\\Memmy\\upgrade-staging\\active.lock');
    expect(customInitIndex).toBeGreaterThan(-1);
    expect(customInstallIndex).toBeGreaterThan(customInitIndex);
  });

  it("explains the existing Windows install directory and requires manual relocation", () => {
    const includeSource = readFileSync(winUnsignedInstallerIncludePath, "utf8");
    const standardUpgradeCheckSource = readFileSync(winStandardUpgradeCheckPath, "utf8");
    const noticeCall = includeSource.indexOf("Call MemmyShowPreviousInstallDirectoryNotice");
    const noticeFunction = includeSource.indexOf("Function MemmyShowPreviousInstallDirectoryNotice");
    const validationFunction = includeSource.indexOf("Function MemmyValidateSelectedDirectories");
    const validationProbe = includeSource.indexOf("Call MemmyProbeWritableDirectory", validationFunction);
    const previousDirectoryGuard = includeSource.indexOf("memmy_validate_previous_directory_failed", validationFunction);

    expect(noticeCall).toBeGreaterThan(-1);
    expect(noticeFunction).toBeGreaterThan(noticeCall);
    expect(includeSource).toContain("$MemmyPreviousInstallDir");
    expect(includeSource).toContain("If you want to move Memmy, manually migrate your files");
    expect(includeSource).toContain("如果要更换目录，请先手动迁移 Memmy 文件");
    expect(previousDirectoryGuard).toBeGreaterThan(validationFunction);
    expect(previousDirectoryGuard).toBeLessThan(validationProbe);
    expect(standardUpgradeCheckSource).toContain("manually migrate files before choosing a new directory");
  });

  it("adds packaged Windows CLI launchers to the user PATH", () => {
    const signedBuilderConfig = readFileSync(winElectronBuilderPath, "utf8");
    const unsignedBuilderConfig = readFileSync(winUnsignedBuilderPath, "utf8");
    const includeSource = readFileSync(winUnsignedInstallerIncludePath, "utf8");
    const updatePromptSource = readFileSync(winUpdatePromptScriptPath, "utf8");

    expect(signedBuilderConfig).toContain("include: build/installer-win-unsigned.nsh");
    expect(unsignedBuilderConfig).toContain("include: build/installer-win-unsigned.nsh");
    expect(signedBuilderConfig).toContain("allowElevation: false");
    expect(unsignedBuilderConfig).toContain("allowElevation: false");
    expect(signedBuilderConfig).toContain("allowToChangeInstallationDirectory: true");
    expect(unsignedBuilderConfig).toContain("allowToChangeInstallationDirectory: true");
    expect(signedBuilderConfig).toContain("createDesktopShortcut: false");
    expect(unsignedBuilderConfig).toContain("createDesktopShortcut: false");
    expect(signedBuilderConfig).toContain("createStartMenuShortcut: true");
    expect(unsignedBuilderConfig).toContain("createStartMenuShortcut: true");
    expect(includeSource).toContain("!macro customInstall");
    expect(includeSource).toContain("Call MemmyAddCliToUserPath");
    expect(includeSource).toContain("Call MemmyInstallLaunchProxy");
    expect(includeSource).toContain("!insertmacro MemmyPointShortcutsToLaunchProxy");
    expect(includeSource).toContain("!macro customUnInstall");
    expect(includeSource).toContain("Call un.MemmyRemoveCliFromUserPath");
    const removeCli = includeSource.slice(includeSource.indexOf("Function un.MemmyRemoveCliFromUserPath"));
    expect(removeCli).toMatch(/StrCpy \$2 \$1[\s\S]*Call un\.MemmyRemovePathSegment\s+Pop \$1[^!]*StrCmpS \$1 \$2 memmy_remove_cli_done\s+WriteRegExpandStr/u);
    expect(includeSource).toContain("Call un.MemmyRemoveLaunchProxy");
    expect(includeSource).not.toContain("Call un.MemmyPointShortcutsToInstalledApp");
    expect(includeSource).toContain('StrCpy $0 "$INSTDIR\\resources\\cli"');
    expect(includeSource).toContain('IfFileExists "$0\\memmy.cmd"');
    expect(includeSource).toContain('IfFileExists "$0\\memmy-memory.cmd"');
    expect(includeSource).toContain('ReadRegStr $1 HKCU "Environment" "Path"');
    expect(includeSource).toContain('WriteRegExpandStr HKCU "Environment" "Path"');
    expect(includeSource).toContain("MEMMY_WM_SETTINGCHANGE");
    expect(includeSource).toContain("!macro customInstallMode");
    expect(includeSource).toContain('StrCpy $isForceCurrentInstall "1"');
    expect(includeSource).toContain('StrCpy $0 "$LOCALAPPDATA\\Memmy\\launcher"');
    expect(includeSource).toContain('File /oname=Memmy.ico "${BUILD_RESOURCES_DIR}\\icon.ico"');
    expect(includeSource).toContain('File /oname=MemmyUpdatePrompt.ps1 "${BUILD_RESOURCES_DIR}\\MemmyUpdatePrompt.ps1"');
    expect(includeSource).toContain('File /oname=MemmyWindowsUpgradeRecovery.ps1 "${BUILD_RESOURCES_DIR}\\MemmyWindowsUpgradeRecovery.ps1"');
    expect(includeSource).toContain('File /oname=MemmyLauncher.ps1 "${BUILD_RESOURCES_DIR}\\MemmyLauncher.ps1"');
    expect(includeSource).toContain('FileOpen $1 "$0\\MemmyLauncher.path" w');
    expect(includeSource).toContain('FileWriteByte $1 "255"');
    expect(includeSource).toContain('FileWriteByte $1 "254"');
    expect(includeSource).toContain("FileWriteUTF16LE $1");
    const guard = readFileSync(new URL("../build/MemmyLauncher.ps1", import.meta.url), "utf8");
    expect(guard).toContain("[IO.File]::ReadAllText($pathFile, [Text.Encoding]::Unicode)");
    expect(guard).toContain("MemmyWindowsUpgradeRecovery.ps1");
    expect(guard).toContain("MemmyWindowsDataMigration.ps1");
    expect(guard).toContain("MemmyUpdatePrompt.ps1");
    expect(guard).toContain("upgrade-staging\\active.lock");
    expect(guard).toContain("prepared-required-update.json.lock");
    expect(guard).not.toContain(".prompt'");
    expect(includeSource).toContain('File /oname=MemmyLauncher.js "${BUILD_RESOURCES_DIR}\\MemmyLauncher.js"');
    expect(includeSource).toContain('StrCpy $3 "$newStartMenuLink"');
    const shortcutCommands = includeSource.split("!macro MemmyPointShortcutsToLaunchProxy")[1]!.split("!macroend")[0]!;
    expect(shortcutCommands).toContain('StrCpy $1 "$0\\MemmyLauncher.js"');
    expect(shortcutCommands.match(/CreateShortCut[^\n]+/g)).toEqual(Array(2).fill(
      'CreateShortCut "$3" "$SYSDIR\\wscript.exe" "$\\"$1$\\" shortcut" "$2" 0 "" "" "${APP_DESCRIPTION}"'
    ));
    expect(includeSource).toContain('Push "no-desktop-shortcut"');
    expect(includeSource).toContain('StrCmp $keepShortcuts "false" memmy_point_new_desktop_shortcut');
    expect(includeSource).toContain("StrCmp $oldDesktopLink $newDesktopLink memmy_point_existing_new_desktop_shortcut");
    expect(includeSource).toContain('Rename "$oldDesktopLink" "$newDesktopLink"');
    expect(includeSource).toContain('StrCpy $3 "$newDesktopLink"');
    expect(includeSource).toContain('StrCpy $4 "1"');
    expect(includeSource).toContain('StrCmp $4 "1" 0 memmy_point_no_shortcut_refresh');
    expect(includeSource).toContain("Shell32::SHChangeNotify");
    expect(includeSource).not.toContain("WinShell::SetLnkAUMI");
    expect(includeSource).not.toContain("Function un.MemmyPointShortcutsToInstalledApp");
    expect(includeSource).not.toContain("MemmyPointExistingShortcutToInstalledApp");
    expect(includeSource).not.toContain('CreateShortCut "${SHORTCUT_PATH}" "$INSTDIR\\${PRODUCT_FILENAME}.exe"');
    expect(includeSource).toContain('StrCpy $R0 "$CMDLINE"');
    expect(includeSource).toContain('StrCpy $R1 "keep-shortcuts"');
    expect(includeSource).toContain("un_memmy_keep_shortcuts_loop:");
    expect(includeSource).toContain("un_memmy_keep_launch_proxy:");
    expect(includeSource).toContain("un_memmy_remove_launch_proxy:");
    expect(includeSource).not.toContain("${if} ${isKeepShortcuts}");
    expect(includeSource).not.toContain("_isKeepShortcuts");
    expect(includeSource).not.toContain("StdUtils::TestParameter");
    expect(includeSource).toContain('ReadRegStr $0 SHELL_CONTEXT "Software\\${APP_GUID}" "ShortcutName"');
    expect(includeSource).toContain('Delete "$DESKTOP\\$0.lnk"');
    expect(includeSource).toContain('Delete "$DESKTOP\\${SHORTCUT_NAME}.lnk"');
    expect(includeSource).toContain('RMDir /r "$LOCALAPPDATA\\Memmy\\launcher"');
    expect(includeSource.indexOf('StrCpy $R1 "keep-shortcuts"')).toBeLessThan(
      includeSource.indexOf('RMDir /r "$LOCALAPPDATA\\Memmy\\launcher"')
    );
    expect(includeSource).not.toContain("MsgBox");
    expect(includeSource).not.toContain("Memmy 将安装到当前用户目录");
    expect(updatePromptSource).toContain("function Resolve-MemmyPromptLanguage");
    expect(updatePromptSource).toContain("function Test-MemmyUpdatePromptDone");
    expect(updatePromptSource).toContain("function Enter-MemmyUpdatePromptSingleton");
    expect(updatePromptSource).toContain("function Exit-MemmyUpdatePromptSingleton");
    expect(updatePromptSource).toContain("System.Threading.Mutex");
    expect(updatePromptSource).toContain(".WaitOne(0)");
    expect(updatePromptSource).toContain("ReleaseMutex");
    expect(updatePromptSource.startsWith("\uFEFF")).toBe(true); // Windows PowerShell 5 reads localized text as UTF-8.
    expect(updatePromptSource).toContain("Test-Path -LiteralPath $LockPath -PathType Container");
    expect(updatePromptSource).not.toContain("Get-Process");
    expect(updatePromptSource).not.toContain("$PromptMarkerPath");
    expect(updatePromptSource).toContain("System.Windows.MessageBox");
    expect(updatePromptSource).not.toContain("Stop-Process");
    expect(updatePromptSource).not.toContain("Start-Process");
    expect(updatePromptSource).toContain("Windows.Threading.DispatcherTimer");
    expect(updatePromptSource).toContain("FromMilliseconds(160)");
    expect(updatePromptSource).toContain("ClientAreaAnimation");
    expect(updatePromptSource).toContain('Columns="16"');
    expect(updatePromptSource).toContain("$window.Close()");
    expect(updatePromptSource).toContain("BitmapCacheOption]::OnLoad");
    expect(updatePromptSource).toContain("update-window-artwork.png");
    expect(includeSource).toContain('File /oname=update-window-artwork.png "${BUILD_RESOURCES_DIR}\\update-window-artwork.png"');
  });

  it("connects both Windows installers to the failure view without treating a relay handoff as failure", () => {
    const main = readFileSync(mainSourcePath, "utf8");
    const relay = readFileSync(winUpgradeRelayScriptPath, "utf8");
    const prompt = readFileSync(winUpdatePromptScriptPath, "utf8");
    const installer = readFileSync(winUnsignedInstallerIncludePath, "utf8");
    expect(installer).toContain("SetErrorLevel 1602");
    expect(main).toContain("$handoffAccepted -and $installExit -notin @(0, 1602)");
    const event = "Local\\MemmyUpdateFailed";
    for (const source of [main.replaceAll("\\\\", "\\"), relay]) {
      const signal = source.indexOf("::OpenExisting('" + event + "')");
      expect(signal).toBeGreaterThan(0);
      expect(source.indexOf("Remove-Item -LiteralPath $lockPath ", signal)).toBeGreaterThan(signal);
    }
    expect(prompt).toContain("ManualReset, '" + event + "'");
    expect(prompt).toContain("if ($failure.WaitOne(0))");
    expect(prompt).toContain("Show-MemmyUpdateFailure");
    expect(main).toMatch(/if \(\$handoffAccepted -and \$installExit -notin @\(0, 1602\)\) \{\s*Send-MemmyUpdateFailure/);
    expect(main).toMatch(/if \(-not \$started\) \{[^}]*Send-MemmyUpdateFailure/);
    expect(prompt).toContain("if ($result -eq 'failed') {");
    expect(prompt).toContain("$done = $result -eq 'ready' -or $readyWait.Elapsed.TotalSeconds -ge 120");
    expect(prompt).toContain("Quit and reopen Memmy");
    expect(prompt).not.toContain("MemMate");
  });

  it("removes the Windows login item only during a full uninstall", () => {
    const includeSource = readFileSync(winUnsignedInstallerIncludePath, "utf8");
    const keepLaunchProxyIndex = includeSource.indexOf("un_memmy_keep_launch_proxy:");
    const removeLaunchProxyIndex = includeSource.indexOf("un_memmy_remove_launch_proxy:");
    const removeLoginItemIndex = includeSource.indexOf(
      'DeleteRegValue HKCU "Software\\Microsoft\\Windows\\CurrentVersion\\Run" "${APP_ID}"'
    );

    expect(keepLaunchProxyIndex).toBeGreaterThan(-1);
    expect(removeLaunchProxyIndex).toBeGreaterThan(keepLaunchProxyIndex);
    expect(includeSource.slice(keepLaunchProxyIndex, removeLaunchProxyIndex)).toContain("Return");
    expect(removeLoginItemIndex).toBeGreaterThan(removeLaunchProxyIndex);
  });

  it("exports Memory through the standalone HTTP service and desktop save dialog", () => {
    const source = readFileSync(mainSourcePath, "utf8");
    const exportSource = extractFunctionSource(source, "async function exportMemoryDatabase");

    expect(source).toContain('ipcMain.handle("memmy:export-memory-database"');
    expect(exportSource).toContain("dialog.showSaveDialog");
    expect(exportSource).toContain("/api/v1/admin/export");
    expect(exportSource).toContain("authorization: `Bearer ${service.token}`");
    expect(exportSource).toContain("await response.arrayBuffer()");
    expect(exportSource).toContain("await writeFile(selected.filePath, payload)");
    expect(exportSource).toContain("memmy-memory-${formatExportTimestamp(new Date())}.json");
    expect(exportSource).toContain("filters:");
    expect(exportSource).not.toContain("backupSqliteDatabase");
  });

  it("saves generated media through native desktop APIs", () => {
    const mainSource = readFileSync(mainSourcePath, "utf8");
    const preloadSource = readFileSync(preloadSourcePath, "utf8");
    const interfaceSource = readFileSync(desktopInterfacePath, "utf8");
    const saveFileSource = extractFunctionSource(mainSource, "async function saveDesktopFile");
    const fetchFileSource = extractFunctionSource(mainSource, "async function fetchDesktopFile");

    expect(interfaceSource).toContain("export interface DesktopImageActionRequest");
    expect(interfaceSource).toContain("export type DesktopImageSaveResult");
    expect(preloadSource).toContain("copyImageToClipboard(request: DesktopImageActionRequest): Promise<void>;");
    expect(preloadSource).toContain("saveImage(request: DesktopImageActionRequest): Promise<DesktopImageSaveResult>;");
    expect(preloadSource).toContain("saveFile(request: DesktopImageActionRequest): Promise<DesktopImageSaveResult>;");
    expect(preloadSource).toContain('ipcRenderer.invoke("memmy:copy-image-to-clipboard", request)');
    expect(preloadSource).toContain('ipcRenderer.invoke("memmy:save-image", request)');
    expect(preloadSource).toContain('ipcRenderer.invoke("memmy:save-file", request)');
    expect(mainSource).toContain('ipcMain.handle("memmy:copy-image-to-clipboard"');
    expect(mainSource).toContain('ipcMain.handle("memmy:save-image"');
    expect(mainSource).toContain('ipcMain.handle("memmy:save-file"');
    expect(mainSource).toContain("saveDesktopFile(request, event.sender.getURL()");
    // Handles expect.
    expect(mainSource).toContain("if (request?.data && request.data.byteLength > 0)");
    expect(mainSource).toContain("Buffer.from(request.data.buffer, request.data.byteOffset, request.data.byteLength)");
    // Handles expect.
    expect(mainSource).toContain("function resolveLocalGatewayMediaFile");
    expect(mainSource).toContain('pathname.match(/^\\/api\\/media\\/[A-Za-z0-9_-]+\\/([A-Za-z0-9_-]+)$/u)');
    expect(mainSource).toContain('Buffer.from(payload, "base64url").toString("utf8")');
    expect(mainSource).toContain('join(dataDir, "media")');
    expect(mainSource).toContain("const buffer = await readFile(localMediaFile)");
    expect(mainSource).toContain("nativeImage.createFromBuffer(imageData.buffer)");
    expect(mainSource).toContain("clipboard.writeImage(image)");
    expect(mainSource).toContain("dialog.showSaveDialog(owner, options)");
    expect(mainSource).toContain("await writeFile(selected.filePath, imageData.buffer)");
    expect(saveFileSource).toContain("const fileData = await fetchDesktopFile(request, senderUrl)");
    expect(saveFileSource).toContain("desktopSaveFileName(request.name ?? fileData.url)");
    expect(saveFileSource).toContain("await writeFile(selected.filePath, fileData.buffer)");
    expect(fetchFileSource).toContain("const localMediaFile = resolveLocalGatewayMediaFile(rawUrl)");
    expect(fetchFileSource).toContain("buffer: await readFile(localMediaFile)");
    expect(fetchFileSource).toContain("const response = await fetchDesktopImageResponse(url)");
    expect(mainSource).toContain('ipcMain.removeHandler("memmy:copy-image-to-clipboard")');
    expect(mainSource).toContain('ipcMain.removeHandler("memmy:save-image")');
    expect(mainSource).toContain('ipcMain.removeHandler("memmy:save-file")');
    // Handles expect.
    expect(mainSource).toContain("async function ensureAgentGatewayToken");
    expect(mainSource).toContain('new URL("/webui/bootstrap", gateway.baseUrl)');
    expect(mainSource).toContain('"X-Memmy-Agent-Auth": gateway.bootstrapSecret');
    expect(mainSource).toContain("Authorization: `Bearer ${bearer}`");
    expect(mainSource).toContain("if (response.status === 401)");
  });

  it("exposes native operating-system file icons for real local files", () => {
    const mainSource = readFileSync(mainSourcePath, "utf8");
    const preloadSource = readFileSync(preloadSourcePath, "utf8");
    const interfaceSource = readFileSync(desktopInterfacePath, "utf8");

    expect(interfaceSource).toContain("export type DesktopSystemFileIconResult = string | null;");
    expect(preloadSource).toContain("getPathForFile(file: File): string;");
    expect(preloadSource).toContain("getSystemFileIcon(filePath: string): Promise<DesktopSystemFileIconResult>;");
    expect(preloadSource).toContain("getSystemFolderIcon(kind: DesktopSystemFolderIconKind): Promise<DesktopSystemFileIconResult>;");
    expect(preloadSource).toContain("showItemInFolder(filePath: string): Promise<void>;");
    expect(preloadSource).toContain("webUtils.getPathForFile(file)");
    expect(preloadSource).toContain('ipcRenderer.invoke("memmy:get-system-file-icon", filePath)');
    expect(preloadSource).toContain('ipcRenderer.invoke("memmy:get-system-folder-icon", kind)');
    expect(preloadSource).toContain('ipcRenderer.invoke("memmy:show-item-in-folder", filePath)');
    expect(mainSource).toContain('ipcMain.handle("memmy:get-system-file-icon"');
    expect(mainSource).toContain('ipcMain.handle("memmy:get-system-folder-icon"');
    expect(mainSource).toContain('ipcMain.handle("memmy:show-item-in-folder"');
    expect(mainSource).toContain("shell.showItemInFolder(target)");
    expect(mainSource).toContain('app.getFileIcon(filePath, { size: "large" })');
    expect(mainSource).toContain('ipcMain.removeHandler("memmy:get-system-file-icon")');
    expect(mainSource).toContain('ipcMain.removeHandler("memmy:get-system-folder-icon")');
    expect(mainSource).toContain('ipcMain.removeHandler("memmy:show-item-in-folder")');
  });

  it("uses packaged .cmd launchers on Windows and keeps the macOS profile flow", () => {
    const mainSource = readFileSync(mainSourcePath, "utf8");
    const preloadSource = readFileSync(preloadSourcePath, "utf8");
    const packageSource = normalizeLineEndings(readFileSync(packageMacDmgPath, "utf8"));

    expect(preloadSource).toContain("installCliTools(): Promise<unknown>;");
    expect(preloadSource).toContain('ipcRenderer.invoke("memmy:install-cli-tools")');
    expect(mainSource).toContain('ipcMain.handle("memmy:install-cli-tools"');
    expect(mainSource).toContain('ipcMain.removeHandler("memmy:install-cli-tools")');
    expect(mainSource).toContain("async function installCliTools");
    expect(mainSource).toContain("installPackagedWindowsCliTools");
    expect(mainSource).toContain("installPackagedWindowsCliOnBoot");
    expect(mainSource).toContain("resolveCliInstallStrategy(");
    expect(mainSource).toContain('Boolean((process as NodeJS.Process & { windowsStore?: boolean }).windowsStore)');
    expect(mainSource).toContain(') === "packaged-windows"');
    expect(mainSource).toContain('join(homedir(), ".local", "bin")');
    expect(mainSource).toContain('{ name: "memmy-memory", source: join(cliDirectory, "memmy-memory") }');
    expect(mainSource).toContain('export PATH="$HOME/.local/bin:$PATH"');
    expect(packageSource).toContain("Default prefix:\n  ~/.local/bin");
    expect(packageSource).toContain('PREFIX="$HOME/.local/bin"');
    expect(packageSource).not.toContain("/usr/local/bin when writable");
  });

  it("restarts the Memory process through the desktop bridge", () => {
    const mainSource = readFileSync(mainSourcePath, "utf8");
    const preloadSource = readFileSync(preloadSourcePath, "utf8");
    const runtimeSource = readFileSync(runtimeServicesPath, "utf8");

    expect(preloadSource).toContain("restartMemoryService(): Promise<DesktopMemoryServiceRestartResult>;");
    expect(preloadSource).toContain('ipcRenderer.invoke("memmy:restart-memory-service")');
    expect(mainSource).toContain('ipcMain.handle("memmy:restart-memory-service"');
    expect(mainSource).toContain('ipcMain.removeHandler("memmy:restart-memory-service")');
    expect(mainSource).toContain("await runtimeServices.restartMemory()");
    expect(runtimeSource).toContain("restartManagedMemoryService");
    expect(runtimeSource).toContain("/api/v1/admin/shutdown");
  });

  it("keeps packaged agent CLI installation on memmy only", () => {
    const mainSource = readFileSync(mainSourcePath, "utf8");
    const packageSource = readFileSync(packageMacDmgPath, "utf8");
    const windowsPackageSource = readFileSync(packageWinX64Path, "utf8");
    const agentPackage = readJson<PackageJson>(agentPackagePath);
    const agentPackageLock = readJson<{ packages?: Record<string, PackageJson> }>(agentPackageLockPath);

    expect(agentPackage.bin).toEqual({ memmy: "./dist/main.js" });
    expect(agentPackageLock.packages?.[""]?.bin).toEqual({ memmy: "dist/main.js" });
    expect(mainSource).toContain("await installPackagedMacCliLaunchers()");
    expect(mainSource).toContain("renderMemmyCliLauncher");
    expect(mainSource).toContain('["memmy", join(cliDirectory, "memmy")]');
    expect(mainSource).toContain('["memmy-project", join(cliDirectory, "memmy-project")]');
    expect(mainSource).toContain("bundledCliInstallDecision");
    expect(mainSource).not.toContain("await Promise.all([access(memoryCli), access(memmyCli), access(sessionCli)])");
    expect(packageSource).toContain('create_cli_launcher "$CLI_BIN_DIR/memmy-project" "dist/cli/memmy-project.js"');
    expect(windowsPackageSource).toContain('require_packaged_runtime_file "$UNPACKED_DIR/resources/cli/memmy-project.cmd"');
    expect(mainSource).toContain("installSymlink(source, join(binDirectory, name))");
    expect(mainSource).toContain("installSystemBinSymlink(source, name)");
    expect(mainSource).not.toContain(['join(cliDirectory, "', 'memmy-agent', '")'].join(""));
    expect(mainSource).not.toContain(['join(binDirectory, "', 'memmy-agent', '")'].join(""));
    expect(packageSource).toContain('create_cli_launcher "$CLI_BIN_DIR/memmy"');
    expect(packageSource).not.toContain(['create_cli_launcher "$CLI_BIN_DIR/', 'memmy-agent', '"'].join(""));
    expect(packageSource).not.toContain(['ln -sf "$SCRIPT_DIR/', 'memmy-agent', '"'].join(""));
    expect(windowsPackageSource).toContain('create_windows_cli_launcher "$CLI_BIN_DIR/memmy.cmd"');
    expect(windowsPackageSource).toContain('require_packaged_runtime_file "$UNPACKED_DIR/resources/cli/memmy-memory.cmd"');
    expect(windowsPackageSource).toContain('require_packaged_runtime_file "$UNPACKED_DIR/resources/cli/memmy.cmd"');
    expect(windowsPackageSource).toContain('for %%I in ("%RESOURCES_DIR%\\..") do set "APP_DIR=%%~fI"');
    expect(windowsPackageSource).toContain('set "APP_EXEC=%APP_DIR%\\Memmy.exe"');
    expect(windowsPackageSource).not.toContain('set "APP_EXEC=%RESOURCES_DIR%\\Memmy.exe"');
    expect(windowsPackageSource).not.toContain(['create_windows_cli_launcher "$CLI_BIN_DIR/', 'memmy-agent', '.cmd"'].join(""));
  });

  it("wires developer diagnostics buttons through the desktop bridge", () => {
    const mainSource = readFileSync(mainSourcePath, "utf8");
    const preloadSource = readFileSync(preloadSourcePath, "utf8");

    expect(preloadSource).toContain("openLogsDirectory(): Promise<void>;");
    expect(preloadSource).toContain("exportDiagnosticsReport(): Promise<DiagnosticsReportExportResult>;");
    expect(preloadSource).toContain('ipcRenderer.invoke("memmy:open-logs-directory")');
    expect(preloadSource).toContain('ipcRenderer.invoke("memmy:export-diagnostics-report")');
    expect(mainSource).toContain('ipcMain.handle("memmy:open-logs-directory"');
    expect(mainSource).toContain('ipcMain.handle("memmy:export-diagnostics-report"');
    expect(mainSource).toContain("async function openLogsDirectory()");
    expect(mainSource).toContain("async function exportDiagnosticsReport");
    expect(mainSource).toContain("await shell.openPath(logsDirectory)");
    expect(mainSource).toContain("buildDiagnosticsReport()");
    expect(mainSource).toContain("await writeFile(selected.filePath, report, \"utf8\")");
    expect(mainSource).toContain('ipcMain.removeHandler("memmy:open-logs-directory")');
    expect(mainSource).toContain('ipcMain.removeHandler("memmy:export-diagnostics-report")');
  });

  it("stops the Windows memory service by default during app exit", () => {
    const mainSource = readFileSync(mainSourcePath, "utf8");
    expect(mainSource).toContain('process.platform === "win32"');
    expect(mainSource).toContain("stopMemoryServiceOnExit");
  });

  it("opens Computer History Markdown through a restricted desktop bridge", () => {
    const mainSource = readFileSync(mainSourcePath, "utf8");
    const preloadSource = readFileSync(preloadSourcePath, "utf8");

    expect(preloadSource).toContain("openComputerHistoryMarkdown(filePath: string): Promise<void>;");
    expect(preloadSource).toContain('ipcRenderer.invoke("memmy:open-computer-history-markdown", filePath)');
    expect(mainSource).toContain('ipcMain.handle("memmy:open-computer-history-markdown"');
    expect(mainSource).toContain("resolveComputerHistoryMarkdownPath(rawPath)");
    expect(mainSource).toContain("await shell.openPath(filePath)");
    expect(mainSource).toContain('ipcMain.removeHandler("memmy:open-computer-history-markdown")');
  });

  it("exposes app version and update checks through the desktop bridge", () => {
    const mainSource = readFileSync(mainSourcePath, "utf8");
    const preloadSource = readFileSync(preloadSourcePath, "utf8");
    const runtimeServicesSource = readFileSync(runtimeServicesPath, "utf8");
    const interfaceSource = readFileSync(desktopInterfacePath, "utf8");
    const windowsPreparedUpdateSource = extractFunctionSource(mainSource, "async function waitForWindowsPreparedRequiredUpdateBeforeBoot");

    expect(interfaceSource).toContain("export interface DesktopAppInfo");
    expect(interfaceSource).toContain("isPackaged: boolean;");
    expect(interfaceSource).toContain("isWindowsStore: boolean;");
    expect(interfaceSource).toContain("export interface DesktopUpdateCheckResult");
    expect(interfaceSource).toContain("export interface DesktopUpdateInstallResult");
    expect(mainSource).toContain("resolveCloudServiceBaseUrl(process.env.MEMMY_CLOUD_SERVICE)");
    expect(mainSource).toContain('const UPDATE_MANIFEST_PATH = "/api/memmy/desktop/latest"');
    expect(mainSource).toContain("const DEFAULT_UPDATE_MANIFEST_URL = `${UPDATE_MANIFEST_BASE_URL}${UPDATE_MANIFEST_PATH}`");
    expect(mainSource).not.toContain("MEMMY_UPDATE_MANIFEST_URL");
    expect(mainSource).toContain("await installPreparedRequiredUpdateBeforeBoot()");
    expect(mainSource).toContain("startRequiredUpdateBackgroundChecks()");
    expect(mainSource).toContain("function startRequiredUpdateBackgroundChecks()");
    expect(mainSource).toContain("async function installPreparedRequiredUpdateBeforeBoot()");
    expect(mainSource).toContain("async function prepareRequiredUpdateAfterBoot()");
    expect(mainSource).toContain('url.searchParams.set("platformType", resolveCurrentDesktopPlatformType())');
    expect(mainSource).toContain("isPackaged: app.isPackaged");
    expect(mainSource).toContain('isWindowsStore: Boolean((process as NodeJS.Process & { windowsStore?: boolean }).windowsStore)');
    expect(mainSource).toContain("REQUIRED_UPDATE_BACKGROUND_FIRST_CHECK_DELAY_MS");
    expect(mainSource).toContain("REQUIRED_UPDATE_BACKGROUND_CHECK_INTERVAL_MS");
    expect(mainSource).toContain("requiredUpdateBackgroundFirstCheckTimer");
    expect(mainSource).toContain("setTimeout(() => {");
    expect(mainSource).toContain("clearTimeout(requiredUpdateBackgroundFirstCheckTimer)");
    expect(mainSource).toContain("isRequiredUpdateBackgroundCheckRunning");
    expect(mainSource).toContain("clearTimeout(requiredUpdateBackgroundCheckTimer)");
    expect(mainSource).toContain("prepared-required-update.json");
    expect(mainSource).toContain("async function resolvePreparedUpdatePackagePath");
    expect(mainSource).toContain("async function writePreparedRequiredUpdate");
    expect(mainSource).toContain("async function clearPreparedRequiredUpdate");
    expect(mainSource).toContain("function isRequiredUpdate(update: DesktopUpdateCheckResult)");
    expect(mainSource).toContain("function isManagedBackgroundUpdate(update: DesktopUpdateCheckResult)");
    expect(mainSource).toContain('update.updateMode === "silent" || isRequiredUpdate(update)');
    expect(mainSource).toContain("preparedManagedBackgroundUpdateVersion");
    expect(mainSource).toContain("await hasPreparedRequiredUpdate(update)");
    expect(mainSource).toContain("const reusablePreparedFilePath = await resolvePreparedUpdatePackagePath(update.downloadUrl, update.latestVersion)");
    expect(mainSource).toContain("const preparedFilePath = reusablePreparedFilePath ?? (await downloadUpdate(update, { openInstaller: false })).filePath");
    expect(mainSource).toContain("await stageMacDmgUpdatePackageOrDiscard(preparedFilePath)");
    expect(mainSource).toContain("await writePreparedRequiredUpdate(update, preparedFilePath)");
    expect(mainSource).toContain("downloadedPackage.size !== totalBytes");
    expect(mainSource).toContain("update package download incomplete:");
    expect(mainSource).toContain("async function stageMacDmgUpdatePackageOrDiscard");
    expect(mainSource).toContain("removeFileIfExists(filePath).catch(() => undefined)");
    expect(mainSource).not.toContain("mac update package staging skipped:");
    expect(mainSource).toContain("async function installPreparedRequiredUpdateOnQuit");
    expect(mainSource).toContain("await installPreparedRequiredUpdateOnQuit()");
    expect(mainSource).toContain("showUpdateInstallSplashWindow(targetVersion)");
    expect(mainSource).toContain("openAfterInstall: false");
    expect(mainSource).not.toContain('openAfterInstall: process.platform === "win32"');
    expect(mainSource).toContain("function resolvePreparedRequiredUpdateLockPath");
    expect(mainSource).toContain("function resolveWindowsUpgradeRelayLockPath");
    expect(mainSource).toContain('join(localAppData, "Memmy", "upgrade-staging", "active.lock")');
    expect(mainSource).toContain("async function waitForPreparedRequiredUpdateLock");
    expect(mainSource).toContain("async function waitForWindowsPreparedRequiredUpdateBeforeBoot");
    expect(mainSource).toContain('boot:prepared-required-update waiting-for-lock win32');
    expect(mainSource).toContain("async function reopenInstalledAppAfterPreparedUpdate");
    expect(mainSource).toContain("WINDOWS_PREPARED_UPDATE_RELAUNCH_DELAY_MS");
    expect(mainSource).toContain("const opener = spawn(process.execPath");
    expect(mainSource).toContain("boot:prepared-required-update waiting-for-lock");
    expect(mainSource).toContain("async function showWindowsUpdateInProgressMessage");
    expect(mainSource).toContain("await showWindowsUpdateInProgressMessage(");
    expect(mainSource).toContain("type WindowsUpdatePromptLanguage");
    expect(mainSource).toContain('const WINDOWS_UPDATE_PROMPT_LANGUAGE_FILE = "update-prompt-language.txt"');
    expect(mainSource).toContain("function resolveWindowsUpdatePromptMarkerPath");
    expect(mainSource).toContain("async function writeWindowsUpdatePromptMarker");
    expect(mainSource).toContain("async function clearWindowsUpdatePromptMarker");
    expect(mainSource).toContain("existsSync(resolveWindowsUpdatePromptMarkerPath())");
    expect(mainSource).toContain("function resolveInstalledWindowsUpdatePromptScriptPath");
    expect(mainSource).toContain("function resolveWindowsPowerShellPath");
    expect(mainSource).toContain("startWindowsUpdatePromptProcess");
    expect(mainSource).toContain('join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe")');
    expect(mainSource).toContain("function resolveWindowsUpdatePromptLanguageFromAppSettings");
    expect(mainSource).toContain('language === "zh-CN" || language === "en-US"');
    expect(mainSource).toContain('resolveCurrentDesktopEdition() === "intl" ? "en-US" : "zh-CN"');
    expect(mainSource).toContain("await writeWindowsUpdatePromptLanguage(resolveWindowsUpdatePromptLanguageFromAppSettings())");
    expect(mainSource).toContain("await writeWindowsUpdatePromptMarker()");
    expect(mainSource).toContain("showUpdatePrompt: shouldShowWindowsUpdatePromptForPreparedUpdate(update)");
    expect(mainSource).toContain("showUpdatePrompt: preparedUpdate.showUpdatePrompt === true");
    expect(mainSource).toContain("function shouldShowWindowsUpdatePromptForPreparedUpdate");
    expect(mainSource).toContain('update.updateMode === "silent" && !isRequiredUpdate(update)');
    expect(mainSource).toContain("options.showUpdatePrompt");
    expect(mainSource).toContain("await clearWindowsUpdatePromptMarker().catch(() => undefined)");
    expect(mainSource).toContain('$promptMarkerPath = "$MarkerPath.prompt"');
    expect(mainSource).not.toContain("WINDOWS_UPDATE_IN_PROGRESS_PROMPTS");
    expect(mainSource).not.toContain("Memmy 正在更新");
    expect(mainSource).toContain("boot:prepared-required-update win32");
    expect(mainSource).toContain("async function waitForPreparedRequiredUpdateLockStart");
    expect(mainSource).toContain("quit:prepared-required-update lock-start-timeout");
    expect(windowsPreparedUpdateSource).toContain("openBackgroundUpdateInstaller(safeFilePath");
    expect(mainSource).toContain("$arguments = @('/S', '--updated', '/currentuser', ('/D=' + $appDir))");
    expect(mainSource).not.toContain("app reopened before install; deferring update");
    expect(mainSource).toContain("app processes still running before install; waiting");
    expect(mainSource).toContain("function Get-MemmyUpdateAppProcesses");
    expect(mainSource).toContain("$AppPid");
    expect(mainSource).toContain("memory-service");
    expect(mainSource).not.toContain("$_.Path -eq $AppExe");
    expect(mainSource).toContain("function hideMacDockForPreparedUpdateInstall");
    expect(mainSource).toContain("app.dock?.hide()");
    expect(mainSource).toContain("isManagedUpdateInstallerRunning");
    expect(mainSource).toContain("async function openBackgroundUpdateInstaller");
    expect(mainSource).toContain('ipcMain.handle("memmy:get-app-info"');
    expect(mainSource).toContain('ipcMain.handle("memmy:check-for-updates"');
    expect(mainSource).toContain('ipcMain.handle("memmy:download-update"');
    expect(mainSource).toContain('ipcMain.handle("memmy:open-update-installer"');
    expect(mainSource).toContain('ipcMain.handle("memmy:notify-update-available"');
    expect(mainSource).toContain('ipcMain.removeHandler("memmy:get-app-info")');
    expect(mainSource).toContain('ipcMain.removeHandler("memmy:check-for-updates")');
    expect(mainSource).toContain('ipcMain.removeHandler("memmy:download-update")');
    expect(mainSource).toContain('ipcMain.removeHandler("memmy:open-update-installer")');
    expect(mainSource).toContain('ipcMain.removeHandler("memmy:notify-update-available")');
    expect(mainSource).toContain("app.getVersion()");
    expect(mainSource).toContain("function resolveDesktopAppVersion()");
    expect(mainSource).toContain("electronAppVersion !== process.versions.electron");
    expect(mainSource).toContain("function resolveDesktopPackageVersion()");
    expect(mainSource).toContain("resolveUpdateDownloadUrl");
    expect(mainSource).toContain("readManifestString(manifest, \"minSupportedVersion\")");
    expect(mainSource).toContain("const updateMode = readUpdateMode(manifest)");
    expect(mainSource).toContain('url.searchParams.set("platformType", resolveCurrentDesktopPlatformType())');
    expect(mainSource).toContain('url.searchParams.set("version", resolveDesktopAppVersion())');
    expect(mainSource).toContain("function readUpdateEnvelopeManifest");
    expect(mainSource).toContain('value.code !== 0');
    expect(mainSource).toContain('readManifestRecord(value, "data") ?? {}');
    expect(mainSource).toContain("async function downloadUpdate");
    expect(mainSource).toContain("await writePreparedRequiredUpdate(update, filePath)");
    expect(mainSource).toContain("function resolveUpdatesDirectory()");
    expect(mainSource).toContain('join(app.getPath("userData"), "updates")');
    expect(mainSource).toContain("function resolveDownloadedUpdatePath");
    expect(mainSource).toContain("shouldInstallMacDmgUpdateInBackground(safeFilePath)");
    expect(mainSource).toContain("function resolveMacUpdateDestinationAppPath()");
    expect(mainSource).toContain('const installedMemmyAppPath = "/Applications/Memmy.app"');
    expect(mainSource).toContain('join("/Applications", basename(currentAppPath))');
    expect(mainSource).toContain("async function installMacDmgUpdateInBackground");
    expect(mainSource).toContain("async function stageMacDmgUpdatePackage");
    expect(mainSource).toContain("function resolveStagedMacUpdateAppPath");
    const macUpdateSource = readFileSync(new URL("../src/main/mac-update-scripts.ts", import.meta.url), "utf8");
    expect(macUpdateSource).toContain("function createMacDmgUpdateStageScript");
    expect(mainSource).toContain("await stageMacDmgUpdatePackageWithLock(filePath, expectedVersion)");
    expect(macUpdateSource).toContain("using staged Memmy app");
    expect(macUpdateSource).toContain("STAGED_APP_PATH");
    expect(mainSource).toContain("function shouldInstallWindowsUpdateInBackground");
    expect(mainSource).toContain("async function installWindowsUpdateInBackground");
    expect(mainSource).toContain("launch-win-update-${attemptId}.ps1");
    expect(mainSource).toContain("install-win-update-${attemptId}.ps1");
    expect(mainSource).toContain("const launcher = spawn(windowsUpdatePowerShellExecutable(), [");
    expect(mainSource).not.toContain('spawn("wscript.exe"');
    expect(mainSource).not.toContain(".vbs");
    expect(mainSource).toContain('import { createWindowsUpdateLauncherFile, waitForWindowsUpdateLauncher } from "./windows-update-launcher.js"');
    expect(mainSource).toContain("await writeFile(launcherPath, createWindowsUpdateLauncherFile([");
    expect(mainSource).toContain("$arguments = @('/S', '--updated', '/currentuser', ('/D=' + $appDir))");
    expect(macUpdateSource).toContain("CURRENT_APP_PID");
    expect(macUpdateSource).toContain("OPEN_AFTER_INSTALL");
    expect(macUpdateSource).toContain('REOPEN_AFTER_INSTALL="$OPEN_AFTER_INSTALL"');
    expect(macUpdateSource).toContain("detected reopen while background update is installing; will reopen after replacement");
    expect(macUpdateSource).toContain('if [[ "$REOPEN_AFTER_INSTALL" == "1" ]]');
    expect(macUpdateSource).toContain('while /bin/kill -0 "$CURRENT_APP_PID"');
    expect(macUpdateSource).toContain("terminating leftover Memmy runtime processes");
    expect(mainSource).toContain("-WindowStyle Hidden");
    expect(mainSource).not.toContain("powershell.exe -NoProfile -ExecutionPolicy Bypass -Command");
    expect(mainSource).not.toContain("install-win-update-${Date.now()}.cmd");
    expect(mainSource).not.toContain('spawn(process.env.ComSpec ?? "cmd.exe"');
    expect(mainSource).not.toContain("findstr /R");
    expect(mainSource).not.toContain("for _ in {1..120}");
    expect(mainSource).not.toContain("for /L %%i in (1,1,120)");
    expect(mainSource).toContain('spawn("/bin/zsh"');
    expect(macUpdateSource).toContain("/usr/bin/hdiutil attach");
    expect(macUpdateSource).toContain('/usr/bin/open -n "$DEST_APP_PATH"');
    expect(mainSource).toContain("await shell.openPath(safeFilePath)");
    expect(mainSource).toContain("function shouldQuitForManualUpdateInstall");
    expect(mainSource).toContain("function scheduleQuitForManualUpdateInstall");
    expect(mainSource).toContain("if (shouldInstallWindowsUpdateInBackground(safeFilePath))");
    expect(mainSource).toContain('...(options.startInstallWindow ? ["-ShowProgressWindow"] : [])');
    const startPrompt = mainSource.indexOf("if ($ShowProgressWindow -and $OpenAfterInstall -eq '1')");
    expect(startPrompt).toBeGreaterThan(mainSource.indexOf("$handoffAccepted = $true"));
    expect(startPrompt).toBeLessThan(mainSource.indexOf("function Get-MemmyUpdateAppProcesses"));
    expect(mainSource.slice(startPrompt, mainSource.indexOf("function Get-MemmyUpdateAppProcesses")))
      .toContain("update prompt unavailable:");
    expect(mainSource).toContain("UPDATE_INSTALL_QUIT_DELAY_MS");
    expect(mainSource).toContain("UPDATE_INSTALL_FORCE_EXIT_DELAY_MS");
    expect(mainSource).toContain("WINDOWS_UPDATE_INSTALL_FORCE_EXIT_DELAY_MS");
    expect(mainSource).toContain("WINDOWS_UPDATE_INSTALL_PROCESS_POLL_MS");
    expect(mainSource).toContain("const forceExitDelayMs = process.platform === \"win32\" ? WINDOWS_UPDATE_INSTALL_FORCE_EXIT_DELAY_MS : UPDATE_INSTALL_FORCE_EXIT_DELAY_MS");
    expect(mainSource).toContain("APP_QUIT_CLEANUP_FORCE_EXIT_DELAY_MS");
    expect(mainSource).toContain("APP_QUIT_ANALYTICS_GRACE_MS");
    expect(mainSource).toContain("const APP_QUIT_ANALYTICS_GRACE_MS = 150;");
    expect(mainSource).toContain("sendAppExitEventBeforeQuit()");
    expect(mainSource).toContain("Promise.race([exitEvent, delay(APP_QUIT_ANALYTICS_GRACE_MS)])");
    expect(mainSource).toContain("armQuitCleanupForceExitTimer()");
    expect(mainSource).toContain("clearQuitCleanupForceExitTimer()");
    expect(mainSource).toContain("hideAppShellForQuit()");
    expect(mainSource).toContain("function hideAppShellForQuit()");
    expect(mainSource).toContain("BrowserWindow.getAllWindows()");
    expect(mainSource).toContain("quit cleanup timed out; forcing app exit");
    expect(mainSource).toContain("quit:cleanup-failed");
    expect(mainSource).toContain("app.exit(0)");
    expect(mainSource).toContain("async function cleanupBeforeQuit()");
    expect(mainSource).toContain("event.preventDefault()");
    expect(mainSource).toContain("readStopMemoryServiceOnExitSetting()");
    expect(mainSource).toContain("await services?.close({ stopMemory: stopMemoryServiceForCurrentQuit })");
    expect(mainSource).toContain("app.quit()");
    expect(runtimeServicesSource).toContain("STOP_MANAGED_CHILD_GRACE_MS");
    expect(runtimeServicesSource).toContain("waitForManagedChildExit(child, STOP_MANAGED_CHILD_GRACE_MS)");
    expect(interfaceSource).toContain("export type DesktopUpdateMode");
    expect(interfaceSource).toContain("export interface DesktopUpdateDownloadOptions");
    expect(interfaceSource).toContain("minSupportedVersion?: string");
    expect(interfaceSource).toContain("updateMode?: DesktopUpdateMode");
    expect(interfaceSource).toContain("force?: boolean");
    expect(interfaceSource).toContain("preparedUpdatePath?: string");
    expect(interfaceSource).toContain("willQuit?: boolean");
    expect(interfaceSource).toContain("background?: boolean");
    expect(preloadSource).toContain("getAppInfo(): Promise<DesktopAppInfo>;");
    expect(preloadSource).toContain("checkForUpdates(): Promise<DesktopUpdateCheckResult>;");
    expect(preloadSource).toContain("downloadUpdate(update: DesktopUpdateCheckResult, options?: DesktopUpdateDownloadOptions): Promise<DesktopUpdateInstallResult>;");
    expect(preloadSource).toContain("openUpdateInstaller(filePath: string): Promise<DesktopUpdateInstallResult>;");
    expect(preloadSource).toContain("notifyUpdateAvailable(payload: { title: string; body: string; silent: boolean }): Promise<void>;");
    expect(preloadSource).toContain('ipcRenderer.invoke("memmy:get-app-info")');
    expect(preloadSource).toContain('ipcRenderer.invoke("memmy:check-for-updates")');
    expect(preloadSource).toContain('ipcRenderer.invoke("memmy:download-update", update, options)');
    expect(preloadSource).toContain('ipcRenderer.invoke("memmy:open-update-installer", filePath)');
    expect(preloadSource).toContain('ipcRenderer.invoke("memmy:notify-update-available", payload)');
  });

  it("declares macOS camera and microphone usage while preserving the existing permission bridge and app identity", () => {
    const mainSource = readFileSync(mainSourcePath, "utf8");
    const preloadSource = readFileSync(preloadSourcePath, "utf8");
    const electronBuilderSource = readFileSync(electronBuilderPath, "utf8");
    const macEntitlementsSource = readFileSync(macEntitlementsPath, "utf8");
    const macEntitlementsInheritSource = readFileSync(macEntitlementsInheritPath, "utf8");
    const packageMacDmgSource = readFileSync(packageMacDmgPath, "utf8");

    expect(electronBuilderSource).toContain("NSMicrophoneUsageDescription");
    for (const configPath of [electronBuilderPath, unsignedElectronBuilderPath]) {
      const config = parseYaml(readFileSync(configPath, "utf8"));
      expect(config.appId).toBe('cn.memtensor.memmy');
      expect(config.mac.extendInfo.NSMicrophoneUsageDescription).toContain('website tasks you request');
      expect(config.mac.extendInfo.NSCameraUsageDescription).toContain('website tasks you request');
      expect(config.mac.entitlements).toBe('build/entitlements.mac.plist');
      expect(config.mac.entitlementsInherit).toBe('build/entitlements.mac.inherit.plist');
    }
    expect(electronBuilderSource).toContain("entitlements: build/entitlements.mac.plist");
    expect(electronBuilderSource).toContain("entitlementsInherit: build/entitlements.mac.inherit.plist");
    expect(macEntitlementsSource).toContain("com.apple.security.device.audio-input");
    expect(macEntitlementsInheritSource).toContain("com.apple.security.device.audio-input");
    expect(macEntitlementsSource).toMatch(/<key>com\.apple\.security\.device\.camera<\/key>\s*<true\/>/);
    expect(macEntitlementsInheritSource).toMatch(/<key>com\.apple\.security\.device\.camera<\/key>\s*<true\/>/);
    expect(mainSource).toContain('ipcMain.handle("memmy:get-microphone-access-status"');
    expect(mainSource).toContain('ipcMain.handle("memmy:request-microphone-access"');
    expect(preloadSource).toContain("getMicrophoneAccessStatus(): Promise<MicrophoneAccessStatus>;");
    expect(preloadSource).toContain("requestMicrophoneAccess(): Promise<MicrophoneAccessStatus>;");
    expect(packageMacDmgSource).toContain("resolve_microphone_usage_description()");
    expect(packageMacDmgSource).toContain("resolve_camera_usage_description()");
    expect(packageMacDmgSource).toContain("--config.mac.extendInfo.NSMicrophoneUsageDescription=");
    expect(packageMacDmgSource).toContain("--config.mac.extendInfo.NSCameraUsageDescription=");
  });

  it.skipIf(process.platform === 'win32').each([
    { edition: 'cn', channel: 'email', language: 'cn' },
    { edition: 'intl', channel: 'phone', language: 'intl' },
    { edition: '', channel: 'email', language: 'intl' },
    { edition: '', channel: 'phone', language: 'cn' },
  ])('resolves localized camera/microphone packaging descriptions for edition=$edition channel=$channel', ({ edition, channel, language }) => {
    const source = readFileSync(packageMacDmgPath, 'utf8');
    const functions = ['resolve_media_usage_description', 'resolve_microphone_usage_description', 'resolve_camera_usage_description']
      .map(name => {
        const match = source.match(new RegExp(`^${name}\\(\\) \\{[\\s\\S]*?^\\}`, 'm'));
        expect(match).not.toBeNull();
        return match![0];
      }).join('\n');
    const resolve = (media: string) => execFileSync('bash', ['-c', `${functions}\nresolve_${media}_usage_description`], {
      encoding: 'utf8', env: { ...process.env, MEMMY_APP_EDITION: edition, MEMMY_ACCOUNT_CHANNEL: channel },
    });
    expect(resolve('microphone')).toBe(language === 'cn'
      ? 'Memmy 会在语音输入和你要求的网页任务中使用麦克风。'
      : 'Memmy uses the microphone for voice input and for website tasks you request.');
    expect(resolve('camera')).toBe(language === 'cn'
      ? 'Memmy 会在你要求的网页任务中使用摄像头。'
      : 'Memmy uses the camera for website tasks you request.');
  });

  it("seals macOS data assets with their containing bundle without skipping native code signing", () => {
    const config = parseYaml(readFileSync(electronBuilderPath, "utf8"));
    const patterns = (config.mac.signIgnore as string[]).map(pattern => new RegExp(pattern));
    const ignored = (path: string) => patterns.some(pattern => pattern.test(path));
    const app = "/Applications/Memmy.app/Contents";
    const resourceRoot = `${app}/Resources`;
    const framework = `${app}/Frameworks/Electron Framework.framework`;

    for (const extension of ["pak", "asar", "png", "jpg", "jpeg", "gif", "webp", "avif", "icns", "ico", "woff", "woff2", "ttf", "otf", "onnx"]) {
      expect(ignored(`${resourceRoot}/app.asar.unpacked/dist/renderer/assets/fixture.${extension}`)).toBe(true);
    }
    expect(ignored(`${resourceRoot}/app.asar`)).toBe(true);
    for (const alias of ["Resources", "Versions/A/Resources", "Versions/Current/Resources"]) {
      expect(ignored(`${framework}/${alias}/zh_CN.lproj/locale.pak`)).toBe(true);
    }

    for (const nativePath of [
      `${app}/MacOS/Memmy`,
      `${framework}/Versions/A/Electron Framework`,
      `${framework}/Versions/A/Libraries/libEGL.dylib`,
      `${app}/Frameworks/Electron Framework.framework`,
      `${app}/Frameworks/Memmy Helper (Renderer).app`,
      `${app}/Frameworks/Memmy Helper (Renderer).app/Contents/MacOS/Memmy Helper (Renderer)`,
      `${resourceRoot}/app.asar.unpacked/dist/runtime/node`,
      `${resourceRoot}/app.asar.unpacked/dist/runtime/memory/node_modules/better-sqlite3/build/Release/better_sqlite3.node`,
      `${resourceRoot}/app.asar.unpacked/dist/native/sqlcipher/libsqlcipher.dylib`,
      `${resourceRoot}/app.asar.unpacked/dist/runtime/memory/lib/libtokenizers.so`,
      `${resourceRoot}/Other.app`,
      `${resourceRoot}/Other.framework`,
      `${app}/MacOS/data.pak`,
      `${app}/Frameworks/Other.framework/Resources/font.ttf`,
    ]) {
      expect(ignored(nativePath), nativePath).toBe(false);
    }
    // The source-built native helper remains an intentional pre-signed bundle.
    expect(ignored(`${resourceRoot}/app.asar.unpacked/dist/native-computer-use/Memmy Computer Use.app/Contents/MacOS/MemmyComputerUse`)).toBe(true);
    expect(config.mac.hardenedRuntime).toBe(true);
    expect(config.mac.forceCodeSigning).toBe(true);
  });

  it("uses the Memmy mascot icon for packaged app artifacts", () => {
    const mainSource = readFileSync(mainSourcePath, "utf8");
    const macBuilderSource = readFileSync(electronBuilderPath, "utf8");
    const unsignedMacBuilderSource = readFileSync(unsignedElectronBuilderPath, "utf8");
    const winBuilderSource = readFileSync(winElectronBuilderPath, "utf8");
    const unsignedWinBuilderSource = readFileSync(winUnsignedBuilderPath, "utf8");

    expect(macBuilderSource).toContain("icon: build/icon.icns");
    expect(unsignedMacBuilderSource).toContain("icon: build/icon.icns");
    expect(winBuilderSource).toContain("icon: build/icon.ico");
    expect(unsignedWinBuilderSource).toContain("icon: build/icon.ico");
    expect(winBuilderSource).toContain("from: build/icon.ico");
    expect(winBuilderSource).toContain("to: icon.ico");
    expect(unsignedWinBuilderSource).toContain("from: build/icon.ico");
    expect(unsignedWinBuilderSource).toContain("to: icon.ico");
    expect(mainSource).toContain('const WINDOWS_APP_USER_MODEL_ID = "cn.memtensor.memmy";');
    expect(mainSource).toContain("app.setAppUserModelId(WINDOWS_APP_USER_MODEL_ID);");
    expect(mainSource).toContain('join(process.resourcesPath, "icon.ico")');
    expect(mainSource).toContain("resolveWindowsTaskbarIconPath()");
    expect(mainSource).toContain("function resolveWindowsTrayImage()");
    expect(mainSource).toContain('resolve(import.meta.dirname, "../../build/icon.ico")');
    expect(mainSource).toContain("syncMenuBarTray(true);");
  });

  it("keeps managed runtime services out of Electron userData", () => {
    const source = readFileSync(runtimeServicesPath, "utf8");

    expect(source).toContain("startManagedRuntimeServices");
    expect(source).toContain("startPackagedRuntimeServices");
    expect(source).toContain('env.MEMMY_CONFIG ?? join(memmyHome, "config.yaml")');
    expect(source).toContain("const explicitWorkspace = stringValue(env.MEMMY_AGENT_WORKSPACE);");
    expect(source).toContain("if (!explicitWorkspace) return { configPath };");
    expect(source).not.toContain("configuredWorkspace");
    expect(source).toContain("syncBundledAgentSkills");
    expect(source).toContain('join(dirname(options.agentEntry), "skills")');
    expect(source).toContain('join(options.agentWorkspace, "skills")');
    expect(source).toContain("copyDirectoryContents");
    expect(source).toContain(
      "browserPreparation ??= startPackagedBrowserPreparation(",
    );
    expect(source).not.toContain("await preparePackagedBrowser(entries, runtimeConfig, options)");
    expect(source).toContain('[entries.agentEntry, "internal", "browser-prepare"]');
    expect(source.indexOf("browserPreparation ??= startPackagedBrowserPreparation")).toBeLessThan(
      source.indexOf("const memoryReady = memoryStartup.run(() => ensureMemoryService"),
    );
    expect(source).toContain("const memoryReady = memoryStartup.run(() => ensureMemoryService");
    expect(source).toContain("Memory service unavailable during desktop startup");
    expect(source).toContain("readLiveMemoryServerLock(runtimeConfig.memoryDatabasePath)");
    expect(source).toContain("browserPreparation?.stop()");
    expect(source).toContain("terminateProcessTreeSync(child)");
    expect(source).toContain('detached: process.platform !== "win32"');
    expect(source).toContain('process.kill(-pid, "SIGKILL")');
    expect(source).toContain('join(options.logDirectory, "browser-prepare.log")');
    expect(source).toContain('ELECTRON_RUN_AS_NODE: "1"');
    expect(source).toContain("await readdir(sourceDirectory, { withFileTypes: true })");
    expect(source).toContain("await writeFile(targetPath, await readFile(sourcePath))");
    expect(source).not.toContain("startDesktopRuntimeServices");
    expect(source).not.toContain("DesktopRuntimeServices");
    expect(source).not.toContain("StartDesktopRuntimeServicesOptions");
    expect(source).not.toContain("userDataPath");
    expect(source).not.toContain("getFreePort");
    expect(source).not.toContain(legacyApplicationSupportDir);
    expect(source).toContain('join(repoRoot, "Memory", "dist", "src", "server", "index.js")');
    expect(source).toContain('join(repoRoot, "App", "memmy-agent", "dist", "main.js")');
  });

  it("publishes managed runtime services while Memory continues initializing", () => {
    const source = readFileSync(runtimeServicesPath, "utf8");
    const startupIndex = source.indexOf("const memoryReady = memoryStartup.run(() => ensureMemoryService");
    const gatewayIndex = source.indexOf(
      "if (!options.deferAgentGatewayStartup) await startAgentGateway();",
      startupIndex,
    );
    const returnIndex = source.indexOf("return {", gatewayIndex);

    expect(startupIndex).toBeGreaterThan(-1);
    expect(gatewayIndex).toBeGreaterThan(startupIndex);
    expect(returnIndex).toBeGreaterThan(gatewayIndex);
    expect(source.slice(startupIndex, returnIndex)).not.toContain("await memoryReady");
    expect(source.slice(startupIndex, returnIndex)).not.toContain("await memoryStartup");
    expect(source).toContain("const startAgentGateway = createAgentGatewayStarter(");
    expect(source.slice(returnIndex, source.indexOf("agentGateway,", returnIndex))).toContain("ready: memoryReady");
    expect(source).toContain("const MEMORY_STARTUP_TIMEOUT_MS = 120_000;");
    expect(readFileSync(mainSourcePath, "utf8")).toContain("memoryReady: services?.memory.ready");
  });

  it("exports shared config and workspace paths from dev-start", () => {
    const source = readFileSync(devStartPath, "utf8");
    const runMainIndex = source.indexOf("run_main() {");
    const migrationIndex = source.indexOf("local migration_args=(dist/main.js migrate", runMainIndex);
    const memoryInitIndex = source.indexOf("build_and_install_memory_cli", runMainIndex);
    const onboardIndex = source.indexOf("node dist/main.js onboard", runMainIndex);
    const concurrentlyIndex = source.indexOf('exec "$CONCURRENTLY_BIN"', runMainIndex);
    const nativeRebuildIndex = source.indexOf("npm rebuild better-sqlite3");
    const electronRuntimeCheckIndex = source.indexOf("ensure_electron_runtime", nativeRebuildIndex);
    const desktopLaunchIndex = source.indexOf("npm run dev -w @memmy/desktop", electronRuntimeCheckIndex);

    expect(source).toContain('MEMORY_CLI_ENTRY="$ROOT_DIR/Memory/dist/src/cli/index.js"');
    expect(source).toContain('MEMMY_CONFIG_PATH="${MEMMY_CONFIG:-$HOME/.memmy/config.yaml}"');
    expect(source).toContain('MEMMY_WORKSPACE_IS_EXPLICIT=0');
    expect(source).toContain('MEMMY_WORKSPACE_DIR="${MEMMY_WORKSPACE:-$HOME/.memmy/workspace}"');
    expect(source).toContain('MEMMY_APP_DATABASE_FILE="${MEMMY_APP_DATABASE:-}"');
    expect(source).toContain('MEMMY_BIN_DIR="$HOME/.local/bin"');
    expect(source).toContain('export MEMMY_CONFIG="$MEMMY_CONFIG_PATH"');
    expect(source.lastIndexOf('export MEMMY_AGENT_WORKSPACE="$MEMMY_WORKSPACE_DIR"')).toBeGreaterThan(migrationIndex);
    expect(source).toContain("unset MEMMY_MIGRATIONS_READY_CONFIG MEMMY_MIGRATIONS_READY_WORKSPACE");
    expect(source).toContain('export MEMMY_MIGRATIONS_READY_CONFIG="$MEMMY_CONFIG_PATH"');
    expect(source).toContain('export MEMMY_MIGRATIONS_READY_WORKSPACE="$MEMMY_WORKSPACE_DIR"');
    expect(source).toContain('export MEMMY_APP_DATABASE="$MEMMY_APP_DATABASE_FILE"');
    expect(source).toContain('export MEMMY_MIGRATIONS_READY_APP_DATABASE="$MEMMY_APP_DATABASE_FILE"');
    expect(source).toContain('--app-database "$MEMMY_APP_DATABASE_FILE"');
    expect(source).toContain('if [[ "$MEMMY_WORKSPACE_IS_EXPLICIT" == "1" ]]');
    expect(source).toContain('runtime_node_dir="$(cd "$(dirname "$MEMMY_RUNTIME_NODE_PATH")" && pwd)"');
    expect(source).toContain('export PATH="$runtime_node_dir:$PATH"');
    expect(source).not.toContain('MEMMY_BIN_DIR="$HOME/.memmy/bin"');
    expect(source).not.toContain('"bash -lc ');
    expect(source.match(/"bash -c /g)).toHaveLength(3);
    expect(source).toContain('const Database = require("better-sqlite3")');
    expect(source).toContain("npm run dev -w @memmy/desktop");
    expect(source).toContain("PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1 npm ci");
    expect(source).toContain("env -u ELECTRON_RUN_AS_NODE npm run dev -w @memmy/desktop");
    expect(source).not.toContain("node scripts/internal/shared/dev-memory-supervisor.mjs");
    expect(source).not.toContain("node dist/main.js gateway");
    expect(source).not.toContain("--gateway)");
    expect(source).toContain('pgrep -f "/Memmy.app/Contents/MacOS/Memmy"');
    expect(source.match(/lsof -tiTCP:18997/g)).toHaveLength(2);
    expect(source.match(/lsof -tiTCP:18999/g)).toHaveLength(2);
    expect(migrationIndex).toBeGreaterThan(runMainIndex);
    expect(memoryInitIndex).toBeGreaterThan(migrationIndex);
    expect(onboardIndex).toBeGreaterThan(migrationIndex);
    expect(concurrentlyIndex).toBeGreaterThan(migrationIndex);
    expect(nativeRebuildIndex).toBeGreaterThanOrEqual(0);
    expect(nativeRebuildIndex).toBeLessThan(migrationIndex);
    expect(electronRuntimeCheckIndex).toBeGreaterThan(nativeRebuildIndex);
    expect(desktopLaunchIndex).toBeGreaterThan(electronRuntimeCheckIndex);
  });

  it("clears persisted Memmy environment and legacy CLI links during full uninstall", () => {
    const source = readFileSync(clearAllPath, "utf8");

    expect(source).toContain("launchctl unsetenv");
    expect(source).toContain("^(MEMMY_|MEMORY_SERVICE_)");
    expect(source).toContain('"$HOME/.zshenv"');
    expect(source).toContain('"$HOME/.bash_profile"');
    expect(source).toContain('"/usr/local/bin/memmy-memory"');
    expect(source).toContain("# Memmy CLI PATH");
    expect(source).toContain("Fully quit and reopen Codex");
  });

  it("keeps Windows full uninstall scoped to verified Memmy assets", () => {
    const source = readFileSync(clearAllWindowsPath, "utf8");

    expect(source).toContain("#Requires -Version 5.1");
    expect(source).toContain('[CmdletBinding(SupportsShouldProcess = $true');
    expect(source).toContain('$script:NsisGuid = "886615f7-a04c-57ec-a2dd-9161dbe1a7c4"');
    expect(source).toContain('Join-Path $env:LOCALAPPDATA "Programs\\Memmy"');
    expect(source).toContain('Join-Path $env:LOCALAPPDATA "Memmy\\launcher"');
    expect(source).toContain('Join-Path $env:USERPROFILE ".memmy"');
    expect(source).toContain('Join-Path $env:APPDATA "Memmy"');
    expect(source).toContain("function Test-IsVerifiedMemmyInstallRoot");
    expect(source).toContain('Join-Path $normalized "resources\\app.asar"');
    expect(source).toContain("function Test-WouldContainProtectedPath");
    expect(source).toContain("function Test-IntersectsProtectedExternalPath");
    expect(source).toContain("function Remove-DirectoryWithoutFollowingLinks");
    expect(source).toContain("external-config-database-retained");
    expect(source).toContain("retained-external-workspace");
    expect(source).toContain("InstallLocation is shared-looking or contains a protected path");
    expect(source).toContain("-IncludeMachineScope requires an already elevated PowerShell session");
    expect(source).toContain("This script can only run on Windows.");
    expect(source).toContain("This permanently deletes Memmy application state and local data.");
    expect(source).not.toContain("Read-Host");
  });

  it("keeps packaged CLI launchers on Memmy.app and ~/.memmy/config.yaml", () => {
    const source = readFileSync(packageMacDmgPath, "utf8");

    expect(source).toContain('APP_EXEC="\\$MACOS_DIR/Memmy"');
    expect(source).toContain('DEFAULT_CONFIG="\\$HOME/.memmy/config.yaml"');
    expect(source).toContain('APP_PATH="/Applications/Memmy.app"');
    expect(source).not.toMatch(legacyProductPattern);
    expect(source).not.toContain("agent/config.yaml");
    expect(source).not.toContain("memory-service/config.yaml");
  });

  it("packages Memory from its own workspace with the target SQLite N-API prebuild", () => {
    const source = readFileSync(packageMacDmgPath, "utf8");

    expect(source).toContain('MEMORY_DIR="$ROOT_DIR/Memory"');
    expect(source).toContain("create_memory_runtime_manifest");
    expect(source).toContain("write_desktop_edition_manifest");
    expect(source).toContain("write-desktop-edition-manifest.mjs");
    expect(source).toContain('--signing "$package_signing"');
    expect(source).toContain("npm run build -w @memmy/memory");
    expect(source).toContain("npm install --workspace @memmy/frontend-desktop --no-package-lock");
    expect(source).toContain('npm ci --prefix "$AGENT_DIR"');
    expect(source).toContain('import { createConnection } from "@playwright/mcp"');
    expect(source).toContain('require.resolve("playwright-core/package.json")');
    expect(source).toContain("./dist/entrypoints/cli/commands.js");
    expect(source).toContain('"browser-prepare"');
    expect(source).not.toContain('fs.readFileSync("./dist/main.js", "utf8").includes("browser-prepare")');
    expect(source).not.toContain('npm install --prefix "$AGENT_DIR"');
    expect(source).not.toContain('if [ ! -x "$AGENT_DIR/node_modules/.bin/tsc" ]');
    expect(source).toContain('cp -R "$MEMORY_DIR/dist/src" "$RUNTIME_DIR/memory/dist/src"');
    expect(source).toContain('cp -R "$MEMORY_DIR/dist/viewer" "$RUNTIME_DIR/memory/dist/viewer"');
    expect(source).toContain('cp -R "$MEMORY_DIR/dist/adapters" "$RUNTIME_DIR/memory/adapters"');
    expect(source).toContain(
      'npm install --prefix "$RUNTIME_DIR/memory" --package-lock-only --ignore-scripts --install-links --os=darwin --cpu="$TARGET_CPU"'
    );
    expect(source).toContain('npm ci --prefix "$RUNTIME_DIR/memory" --omit=dev --install-links --os=darwin --cpu="$TARGET_CPU"');
    expect(source).not.toContain('MEMORY_RUNTIME_CONTRACTS_DIR');
    expect(source).not.toContain('MEMORY_RUNTIME_MIGRATIONS_DIR');
    expect(source).toContain('prune_better_sqlite3_build_artifacts "$module_dir" "$TARGET_CPU"');
    expect(source).toContain('require_packaged_runtime_file "$RUNTIME_DIR/memory/node_modules/better-sqlite3/prebuilds/darwin-$target_cpu.node"');
    expect(source).toContain('require_packaged_runtime_file "$packaged_memory_runtime/node_modules/better-sqlite3/prebuilds/darwin-$target_cpu.node"');
    const pruneIndex = source.lastIndexOf('prune_mac_runtime_artifacts "$TARGET_CPU"');
    const nativeVerifyIndex = source.lastIndexOf('verify_mac_memory_native_artifacts "$TARGET_CPU"');
    const builderIndex = packagingInvocationIndex(source);
    const finalVerifyIndex = source.lastIndexOf('verify_packaged_mac_unpacked_artifacts "$TARGET_CPU"');
    expect(pruneIndex).toBeGreaterThanOrEqual(0);
    expect(nativeVerifyIndex).toBeGreaterThan(pruneIndex);
    expect(builderIndex).toBeGreaterThan(nativeVerifyIndex);
    expect(finalVerifyIndex).toBeGreaterThan(builderIndex);
    expect(source).not.toContain("node_modules/.bin/electron-rebuild");
    expect(source).not.toContain("better-sqlite3/build/Release/better_sqlite3.node");
    expect(source).not.toContain('cp -R "$ROOT_DIR/dist/src" "$RUNTIME_DIR/memory/src"');
  });

  it("builds signed arm64 DMGs through the shared mac packaging script", () => {
    const source = readFileSync(signedMacArm64PackagePath, "utf8");

    expect(source).toMatch(/bash "\$ROOT_DIR\/scripts\/internal\/mac\/build-dmg\.sh" \\\s+--arm64 \\/);
    expect(source).not.toContain("npm run package:mac -- --arm64");
  });

  it("routes Windows x64 package variants through one public win entrypoint", () => {
    const packageWinSource = readFileSync(packageWinPath, "utf8");
    const rootPackage = readJson<PackageJson>(rootPackagePath);
    const scripts = rootPackage.scripts ?? {};

    expect(packageWinSource).toContain("Usage: package-win.sh --version <version> --arch <x64> --edition <cn|intl> --sign <signed|unsigned>");
    expect(packageWinSource).toContain("--version is required. Example: --version 0.0.1");
    expect(packageWinSource).toContain('export MEMMY_DESKTOP_VERSION="$VERSION"');
    expect(packageWinSource).toContain("export MEMMY_ACCOUNT_CHANNEL=phone");
    expect(packageWinSource).toContain("export MEMMY_ACCOUNT_CHANNEL=email");
    expect(packageWinSource).toContain("export MEMMY_SKIP_CODESIGN=1");
    expect(packageWinSource).toContain("unset MEMMY_SKIP_CODESIGN");
    expect(packageWinSource).toContain('BASE_SCRIPT="$ROOT_DIR/scripts/internal/win/$SIGN-$ARCH.sh"');
    expect(packageWinSource).toContain('bash "$BASE_SCRIPT" "${PASSTHROUGH_ARGS[@]}"');

    expect(scripts["package:win:x64"]).toBe("bash scripts/package-win.sh --version $npm_package_version --arch x64 --edition cn --sign signed");
    expect(scripts["package:win:x64:unsigned"]).toBe("bash scripts/package-win.sh --version $npm_package_version --arch x64 --edition cn --sign unsigned");
    expect(scripts["package:win:x64:cn:signed"]).toBe("bash scripts/package-win.sh --version $npm_package_version --arch x64 --edition cn --sign signed");
    expect(scripts["package:win:x64:cn:unsigned"]).toBe("bash scripts/package-win.sh --version $npm_package_version --arch x64 --edition cn --sign unsigned");
    expect(scripts["package:win:x64:intl:signed"]).toBe("bash scripts/package-win.sh --version $npm_package_version --arch x64 --edition intl --sign signed");
    expect(scripts["package:win:x64:intl:unsigned"]).toBe("bash scripts/package-win.sh --version $npm_package_version --arch x64 --edition intl --sign unsigned");
  });

  it("validates the bundled browser runtime during Windows packaging", () => {
    const source = readFileSync(packageWinX64Path, "utf8");

    expect(source).toContain("PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1");
    expect(source).toContain('import { createConnection } from "@playwright/mcp"');
    expect(source).toContain('require.resolve("playwright-core/package.json")');
    expect(source).toContain("./dist/entrypoints/cli/commands.js");
    expect(source).toContain('"browser-prepare"');
    expect(source).not.toContain('fs.readFileSync("./dist/main.js", "utf8").includes("browser-prepare")');
  });

  it("fails package preparation when required native runtime companion files are missing", () => {
    const macSource = readFileSync(packageMacDmgPath, "utf8");
    const winSource = readFileSync(packageWinX64Path, "utf8");

    expect(macSource).toContain("verify_mac_memory_native_artifacts");
    expect(macSource).toContain("verify_mac_agent_native_artifacts");
    expect(macSource).toContain("verify_packaged_mac_unpacked_artifacts");
    expect(macSource).toContain("libonnxruntime*.dylib");
    expect(macSource).toContain("sharp-libvips-darwin-$target_cpu/lib/libvips*.dylib");
    expect(macSource).toContain("node-pty-darwin-$target_cpu/prebuilds/darwin-$target_cpu");
    expect(macSource).toContain("app.asar.unpacked/dist/runtime");
    expect(macSource).toContain("spawn-helper");
    expect(winSource).toContain("verify_windows_onnxruntime_module");
    expect(winSource).toContain("verify_windows_sharp_module");
    expect(winSource).toContain("verify_windows_agent_native_artifacts");
    expect(winSource).toContain("verify_packaged_windows_unpacked_artifacts");
    expect(winSource).toContain('onnxruntime_dir="$(dirname "$onnxruntime_node")"');
    expect(winSource).toContain("onnxruntime.dll");
    expect(winSource).toContain("sharp-win32-x64/lib");
    expect(winSource).toContain("$UNPACKED_DIR/resources/app.asar.unpacked/dist/runtime");
    expect(winSource).toContain("conpty/OpenConsole.exe");
    expect(winSource).toContain("sqlite-vec-windows-x64/vec0.*");
  });

  it("prepares and validates the bundled local embedding model during packaging", () => {
    const macSource = readFileSync(packageMacDmgPath, "utf8");
    const winSource = readFileSync(packageWinX64Path, "utf8");
    const prepareEmbeddingModelSource = readFileSync(prepareEmbeddingModelPath, "utf8");

    for (const source of [macSource, winSource]) {
      expect(source).toContain('EMBEDDING_MODELS_DIR="$DESKTOP_DIR/dist/embedding-models"');
      expect(source).toContain('EMBEDDING_MODEL_ID="${MEMMY_EMBEDDING_MODEL:-Xenova/all-MiniLM-L6-v2}"');
      expect(source).toContain('rm -rf "$EMBEDDING_MODELS_DIR"');
      expect(source).toContain('node "$ROOT_DIR/scripts/internal/shared/prepare-embedding-model.mjs" "$EMBEDDING_MODELS_DIR"');
      expect(source).toContain('$packaged_embedding_model/config.json');
      expect(source).toContain('$packaged_embedding_model/tokenizer.json');
      expect(source).toContain('$packaged_embedding_model/onnx/model_quantized.onnx');
      expect(source.indexOf("prepare-embedding-model.mjs")).toBeLessThan(
        packagingInvocationIndex(source)
      );
    }
    expect(prepareEmbeddingModelSource).toContain('const fallbackRemoteHost = "https://hf-mirror.com/";');
    expect(prepareEmbeddingModelSource).toContain("function resolveRemoteHosts()");
    expect(prepareEmbeddingModelSource).toContain("env.remoteHost = remoteHost");
  });

  it("prunes third-party package docs and tests from macOS runtime before packaging", () => {
    const source = readFileSync(packageMacDmgPath, "utf8");

    expect(source).toContain("prune_node_modules_non_runtime_files");
    expect(source).toContain('prune_node_modules_non_runtime_files "$RUNTIME_DIR"');
    expect(source).toContain('"$package_dir/tests"');
    expect(source).toContain('"$package_dir/docs"');
    expect(source).not.toContain("-name docs");
    expect(source).not.toContain("-name doc");
    expect(source).toContain('-iname "README*.md"');
    expect(source).toContain('-iname "README*.mdown"');
    expect(source).toContain('-iname "CHANGELOG*.md"');
    expect(source).toContain('-iname "SECURITY*.md"');
    expect(source).toContain('-iname "*.test.js"');
    expect(source).toContain('-iname "*.test.ts"');
    expect(source).toContain('! \\( \\');
    expect(source).toContain('-iname "LICENSE*"');
    expect(source).toContain('-iname "NOTICE*"');
    expect(source).toContain('rm -f "$RUNTIME_DIR/memmy-agent/dist/skills/README.md"');

    expect(source.indexOf('prune_node_modules_non_runtime_files "$RUNTIME_DIR"')).toBeLessThan(
      packagingInvocationIndex(source),
    );
  });

  it("routes macOS package variants through one public mac entrypoint", () => {
    const packageMacSource = readFileSync(packageMacPath, "utf8");
    const rootPackage = readJson<PackageJson>(rootPackagePath);
    const scripts = rootPackage.scripts ?? {};

    expect(packageMacSource).toContain("Usage: package-mac.sh --version <version> --arch <arm64> --edition <cn|intl> --sign <signed|unsigned>");
    expect(packageMacSource).toContain("--version is required. Example: --version 0.0.1");
    expect(packageMacSource).toContain('export MEMMY_DESKTOP_VERSION="$VERSION"');
    expect(packageMacSource).toContain("export MEMMY_ACCOUNT_CHANNEL=phone");
    expect(packageMacSource).toContain("export MEMMY_ACCOUNT_CHANNEL=email");
    expect(packageMacSource).toContain("export MEMMY_SKIP_CODESIGN=1");
    expect(packageMacSource).toContain("unset MEMMY_SKIP_CODESIGN");
    expect(packageMacSource).toContain('BASE_SCRIPT="$ROOT_DIR/scripts/internal/mac/$SIGN-$ARCH.sh"');
    expect(packageMacSource).toContain('bash "$BASE_SCRIPT" "${PASSTHROUGH_ARGS[@]}"');

    expect(scripts["package:mac:arm64:cn:signed"]).toBe("bash scripts/package-mac.sh --version $npm_package_version --arch arm64 --edition cn --sign signed");
    expect(scripts["package:mac:arm64:cn:unsigned"]).toBe("bash scripts/package-mac.sh --version $npm_package_version --arch arm64 --edition cn --sign unsigned");
    expect(scripts["package:mac:arm64:intl:signed"]).toBe("bash scripts/package-mac.sh --version $npm_package_version --arch arm64 --edition intl --sign signed");
    expect(scripts["package:mac:arm64:intl:unsigned"]).toBe("bash scripts/package-mac.sh --version $npm_package_version --arch arm64 --edition intl --sign unsigned");
    expect(scripts["package:mac"]).toContain("build-dmg.sh --arm64");
    expect(scripts["package:mac:unsigned"]).toContain("build-dmg.sh --arm64");
    const desktopScripts = readJson<PackageJson>(desktopPackagePath).scripts ?? {};
    expect(desktopScripts["dist:mac"]).toContain("build-dmg.sh --arm64");
    expect(desktopScripts["dist:mac:unsigned"]).toContain("build-dmg.sh --arm64");
    expect(Object.keys(scripts).filter(name => name.startsWith("package:mac:x64"))).toEqual([]);
  });

  it("supports Windows signing through PFX files and SimplySign certificate store thumbprints", () => {
    const source = readFileSync(packageWinX64Path, "utf8");
    const builderConfig = readFileSync(winElectronBuilderPath, "utf8");

    expect(source).toContain("WIN_CSC_LINK");
    expect(source).toContain("WIN_CSC_KEY_PASSWORD");
    expect(source).toContain("WIN_CSC_SHA1");
    expect(source).toContain("WIN_CSC_SUBJECT_NAME");
    expect(source).toContain("WIN_CSC_TIMESTAMP_SERVER");
    expect(source).toContain("--config.win.signtoolOptions.certificateSha1=");
    expect(source).toContain("--config.win.signtoolOptions.certificateSubjectName=");
    expect(source).toContain("--config.win.signtoolOptions.rfc3161TimeStampServer=");
    expect(source).toContain('if [ "${#WINDOWS_SIGNING_BUILDER_ARGS[@]}" -gt 0 ]; then');
    expect(source).toContain('BUILDER_ARGS+=("${WINDOWS_SIGNING_BUILDER_ARGS[@]}")');
    expect(builderConfig).toContain("signingHashAlgorithms:");
    expect(builderConfig).toContain("- sha256");
  });

  it("reads Windows package versions through Node-readable paths", () => {
    const source = readFileSync(packageWinX64Path, "utf8");

    expect(source).toContain("to_node_readable_path");
    expect(source).toContain("cygpath -w");
    expect(source).toContain('DESKTOP_VERSION="$(read_package_version "$DESKTOP_DIR/package.json")"');
    expect(source).toContain('MEMORY_VERSION="$(read_package_version "$MEMORY_DIR/package.json")"');
    expect(source).toContain('package_json_path="$(to_node_readable_path "$1")"');
    expect(source).not.toContain("require('$DESKTOP_DIR/package.json')");
    expect(source).not.toContain("require('$MEMORY_DIR/package.json')");
    expect(source).not.toContain("require('$DESKTOP_DIR/node_modules/electron/package.json')");
  });

  it("runs npm lifecycle scripts through bash during Windows packaging", () => {
    const source = readFileSync(packageWinX64Path, "utf8");

    expect(source).toContain("configure_npm_script_shell");
    expect(source).toContain("npm_with_configured_script_shell");
    expect(source).toContain('npm --script-shell "$npm_config_script_shell" "$@"');
    expect(source).toContain("npm_config_script_shell");
    expect(source).toContain("NPM_CONFIG_SCRIPT_SHELL");
    expect(source).toContain("MEMMY_NPM_SCRIPT_SHELL");
    expect(source).toContain("command -v bash");
  });

  it("skips only the redundant updater cache on updates and keeps relay staging", () => {
    const installer = readFileSync(winUnsignedInstallerIncludePath, "utf8");
    const script = readFileSync(packageWinX64Path, "utf8");
    const hook = script.indexOf("patch-nsis-installer-cache.mjs");
    expect(hook).toBeGreaterThan(-1);
    expect(hook).toBeLessThan(packagingInvocationIndex(script));
    expect(installer).toMatch(/!macro MemmyCacheInstaller[\s\S]*?\$\{If\} \$\{isUpdated\}\s+!insertmacro MemmyTiming installer-cache skipped\s+ClearErrors\s+\$\{Else\}\s+!insertmacro copyFile "\$EXEPATH"/u);
    expect(installer).toContain('CopyFiles /SILENT "$EXEPATH" "$R4"');
    expect(readFileSync(mainSourcePath, "utf8")).toContain('rm(join(localAppData, "@memmydesktop-updater")');
  });

  it("patches the embedded installer cache hook once and rejects unexpected templates", () => {
    const root = mkdtempSync(join(tmpdir(), "memmy-nsis-cache-"));
    const template = join(root, "installer.nsh");
    const patch = join(dirname(packageWinX64Path), "patch-nsis-installer-cache.mjs");
    const run = () => execFileSync(process.execPath, [patch, template], { stdio: "pipe" });
    try {
      const original = readFileSync(join(dirname(electronBuilderInstallSectionPath), "include", "installer.nsh"), "utf8");
      writeFileSync(template, original.replace(/\r?\n/gu, "\r\n"));
      run();
      const patched = readFileSync(template, "utf8");
      expect(patched).toMatch(/extractEmbeddedAppPackage[\s\S]*!ifmacrodef MemmyCacheInstaller\s+!insertmacro MemmyCacheInstaller\s+!else\s+!insertmacro copyFile "\$EXEPATH"/u);
      expect(patched).toContain('File "/oname=${UNINSTALL_FILENAME}"');
      run();
      expect(readFileSync(template, "utf8")).toBe(patched);
      writeFileSync(template, "unknown template");
      expect(run).toThrow(/Unexpected electron-builder installer cache block/u);
      expect(readFileSync(template, "utf8")).toBe("unknown template");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("gates electron-builder uninstaller desktop refresh during keep-shortcuts updates", () => {
    const source = readFileSync(packageWinX64Path, "utf8");

    expect(source).toContain("patch_electron_builder_nsis_refresh");
    expect(source).toContain("app-builder-lib/templates/nsis/uninstaller.nsh");
    expect(source).toContain("refresh the desktop after shortcuts were actually removed");
    expect(source).toContain('source.includes(marker)');
    expect(source).toContain('source.replace(original, replacement)');
    expect(source).toContain('patch_electron_builder_nsis_refresh');
    const patchIndex = source.lastIndexOf("\npatch_electron_builder_nsis_refresh\n");
    expect(patchIndex).toBeGreaterThanOrEqual(0);
    expect(patchIndex).toBeLessThan(packagingInvocationIndex(source));
  });

  it("reuses the installed Electron dist during Windows packaging", () => {
    const source = readFileSync(packageWinX64Path, "utf8");

    expect(source).toContain("resolve_electron_dist");
    expect(source).toContain("node_modules/electron/dist/electron.exe");
    expect(source).toContain('to_node_readable_path "$electron_dist"');
    expect(source).toContain('BUILDER_ARGS+=(--config.electronDist="$ELECTRON_DIST")');
  });

  it("keeps only target SQLite N-API prebuilds without Electron ABI downloads", () => {
    const source = readFileSync(packageWinX64Path, "utf8");
    const macSource = readFileSync(packageMacDmgPath, "utf8");

    expect(source).toContain("run_with_retries");
    expect(source).toContain("Invoke-WebRequest");
    expect(source).toContain("curl.exe -L --fail --retry 3");
    expect(source).not.toContain("prebuild-install");
    expect(source).not.toContain("install_better_sqlite3_prebuild_with_download_fallback");

    const windowsPrune = source.match(/^prune_better_sqlite3_win_artifacts\(\) \{\n[\s\S]*?^\}/m)?.[0];
    const macPrune = macSource.match(/^prune_better_sqlite3_build_artifacts\(\) \{\n[\s\S]*?^\}/m)?.[0];
    expect(windowsPrune).toBeDefined();
    expect(macPrune).toBeDefined();
    const root = mkdtempSync(join(tmpdir(), "memmy-sqlite-napi-boundary-"));
    try {
      for (const target of ["win32-x64", "darwin-arm64", "darwin-x64"]) {
        for (const runtime of ["memory", "memmy-agent"]) {
          const moduleDir = join(root, target, runtime, "node_modules", "better-sqlite3");
          const prebuilds = join(moduleDir, "prebuilds");
          mkdirSync(prebuilds, { recursive: true });
          for (const name of ["win32-x64.node", "win32-arm64.node", "darwin-arm64.node", "darwin-x64.node", "linux-x64.node"]) {
            writeFileSync(join(prebuilds, name), name);
          }
          for (const directory of ["build", "deps", "src"]) mkdirSync(join(moduleDir, directory));
          writeFileSync(join(moduleDir, "package.json"), '{"name":"better-sqlite3"}\n');

          const prune = target === "win32-x64" ? windowsPrune : macPrune;
          const command = target === "win32-x64" ? "prune_better_sqlite3_win_artifacts" : "prune_better_sqlite3_build_artifacts";
          execFileSync("bash", ["-c", `${prune}\n${command} "$1" "$2"`, "--", moduleDir, target.split("-")[1]]);

          expect(readdirSync(prebuilds)).toEqual([`${target}.node`]);
          expect(readFileSync(join(prebuilds, `${target}.node`), "utf8")).toBe(`${target}.node`);
          for (const directory of ["build", "deps", "src"]) expect(existsSync(join(moduleDir, directory))).toBe(false);
          expect(readFileSync(join(moduleDir, "package.json"), "utf8")).toBe('{"name":"better-sqlite3"}\n');
        }
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("keeps Windows packaging from mutating memmy-agent dependency locks", () => {
    const source = readFileSync(packageWinX64Path, "utf8");

    expect(source).toContain('npm_with_configured_script_shell ci --prefix "$AGENT_DIR"');
    expect(source).not.toContain('npm install --prefix "$AGENT_DIR"');
    expect(source).not.toContain('if [ ! -d "$AGENT_DIR/node_modules" ]');
  });

  it("requires the native Windows 11 History recorder in the unpacked installer runtime", () => {
    const source = readFileSync(packageWinX64Path, "utf8");
    expect(source).toContain('require_packaged_runtime_file "$unpacked_runtime/memmy-agent/dist/tools/computer-history/win/win11-observer.ps1"');
    expect(source).toContain('"$RUNTIME_DIR/memmy-agent/dist/tools/computer-history/win/win11-observer.ps1"');
    expect(source).toContain('"Windows 11 Computer History observer"');
    expect(source).toContain('require_packaged_runtime_file "$unpacked_runtime/memmy-agent/dist/tools/computer-history/win/app-icon.ps1"');
    expect(source).toContain('"$RUNTIME_DIR/memmy-agent/dist/tools/computer-history/win/app-icon.ps1"');
    expect(source).toContain('"Windows Computer History application icons"');
    expect(source).toContain('require_packaged_runtime_file "$unpacked_runtime/memmy-agent/dist/native-computer-history/windows/amd64/memmy-computer-history.exe"');
    expect(source).toContain('"$RUNTIME_DIR/memmy-agent/dist/native-computer-history/windows/amd64/memmy-computer-history.exe"');
    expect(source).toContain('build-memmy-computer-history.sh');
    expect(source).toContain('verify-computer-history-runtime.mjs');
    expect(source).toContain('if [ "$PACKAGE_SIGNING" = "unsigned" ]; then');
    expect(source).toContain('Signed package: skipping byte-for-byte comparison');
    expect(source).toContain('"Windows 11 native History recorder"');
  });

  it("writes Windows package edition identity and tagged installer names", () => {
    const source = readFileSync(packageWinX64Path, "utf8");

    expect(source).toContain("write_desktop_edition_manifest");
    expect(source).toContain("desktop-edition.json");
    expect(source).toContain("write-desktop-edition-manifest.mjs");
    expect(source).toContain('--signing "$PACKAGE_SIGNING"');
    expect(source).toContain('RELEASE_DIR="$DESKTOP_DIR/release"');
    expect(source).toContain('FINAL_EXE="$RELEASE_DIR/Memmy-$DESKTOP_VERSION-win32-$PACKAGE_ARCH-$PACKAGE_EDITION-$PACKAGE_SIGNING.exe"');
    expect(source).toContain('ARTIFACT_NAME="Memmy-$DESKTOP_VERSION-win32-$PACKAGE_ARCH-$PACKAGE_EDITION-$PACKAGE_SIGNING.\\${ext}"');
    expect(source).toContain('BUILDER_ARGS+=(--config.extraMetadata.version="$DESKTOP_VERSION")');
    expect(source).toContain('npx electron-builder "${BUILDER_ARGS[@]}" --win nsis --x64 "$@" --config.artifactName="$ARTIFACT_NAME"');
    expect(source).not.toContain("use_final_artifact_name");
    expect(source).not.toContain("mv -f");
  });

  it("does not ask SimplySign to sign the unused per-user NSIS elevate helper", () => {
    const config = parseYaml(readFileSync(winElectronBuilderPath, "utf8"));

    expect(config.win.signExecutable).toBe(true);
    expect(config.win.forceCodeSigning).toBe(true);
    expect(config.win.signExts).toContain("!elevate.exe");
    expect(config.nsis.perMachine).toBe(false);
    expect(config.nsis.allowElevation).toBe(false);
  });

  it("extracts the NSIS uninstaller without executing an unsigned intermediate installer on Windows", () => {
    const source = readFileSync(packageWinX64Path, "utf8");

    expect(source).toContain("patch_electron_builder_nsis_uninstaller_extraction");
    expect(source).toContain("UninstallerReader.exec(installerPath, uninstallerPath)");
    expect(source).toContain("Memmy: extract the NSIS uninstaller before executing the unsigned installer");
  });

  it("fails closed when requested, source, builder, or staged runtime versions diverge", () => {
    const publicMacSource = readFileSync(packageMacPath, "utf8");
    const publicWinSource = readFileSync(packageWinPath, "utf8");
    const macSource = readFileSync(packageMacDmgPath, "utf8");
    const winSource = readFileSync(packageWinX64Path, "utf8");
    const syncSource = readFileSync(syncProjectVersionPath, "utf8");

    for (const source of [publicMacSource, publicWinSource]) {
      expect(source).toContain("verify-package-version.mjs");
      expect(source).toContain("--expected \"$VERSION\"");
      expect(source).toContain("cannot be overridden");
      expect(source).toContain("--config.extraMetadata.version");
      expect(source).toContain("--config.extraMetadata=*");
      expect(source).toContain("--config=*");
    }
    for (const source of [macSource, winSource]) {
      expect(source).toContain("verify-package-version.mjs");
      expect(source).toContain('--expected "$DESKTOP_VERSION"');
      expect(source).toContain("--runtime-root");
      expect(source).toContain("Desktop package version metadata must match");
      expect(source).toContain("Desktop package configuration is managed");
    }
    expect(macSource).toContain('--runtime-root "$RUNTIME_DIR"');
    expect(winSource).toContain('--runtime-root "$RUNTIME_NODE_DIR"');
    expect(syncSource).toContain('process.env.MEMMY_VERSION_SYNC_CHECK_ONLY === "1"');
    expect(macSource).toContain("export MEMMY_VERSION_SYNC_CHECK_ONLY=1");
    expect(winSource).toContain("export MEMMY_VERSION_SYNC_CHECK_ONLY=1");
  });

  it("does not rewrite or print the root cloud-service env during mac release packaging", () => {
    const source = readFileSync(autoReleaseMacPath, "utf8");
    expect(source).toContain('BRANCH="${MEMMY_RELEASE_BRANCH:-}"');
    expect(source).toContain("release/v*.*.*");
    expect(source).not.toContain('BRANCH="dev"');
    expect(source).toContain("Source package version must be newer than the latest online version");
    expect(source).not.toContain("parts[2]");
    expect(source).toContain('export MEMMY_CLOUD_SERVICE="$1"');
    expect(source).toContain("Cloud service configured for packaging.");
    expect(source).not.toContain("sed -i");
    expect(source).not.toContain("grep MEMMY_CLOUD_SERVICE");
  });

  it("packages an allowlisted runtime manifest without repository or dependency env files", () => {
    const configs = [
      readFileSync(electronBuilderPath, "utf8"),
      readFileSync(unsignedElectronBuilderPath, "utf8"),
      readFileSync(winElectronBuilderPath, "utf8"),
      readFileSync(winUnsignedBuilderPath, "utf8")
    ];

    for (const config of configs) {
      expect(config).not.toContain("from: ../../../.env");
      expect(config).not.toContain("to: .env");
      expect(config).toContain('- "!**/.env"');
      expect(config).toContain('- "!**/.env.*"');
    }

    const mainSource = readFileSync(mainSourcePath, "utf8");
    const macSource = readFileSync(packageMacDmgPath, "utf8");
    const winSource = readFileSync(packageWinX64Path, "utf8");
    const writerSource = readFileSync(writeDesktopManifestPath, "utf8");
    const prunerSource = readFileSync(pruneRuntimeEnvPath, "utf8");
    const versionGuardSource = readFileSync(verifyPackageVersionPath, "utf8");
    const asarGuardSource = readFileSync(verifyPackagedAsarPath, "utf8");

    expect(mainSource).toContain("loadCloudServiceEnv({");
    expect(mainSource).toContain('manifestPath: app.isPackaged ? join(import.meta.dirname, "desktop-edition.json") : undefined');
    for (const source of [macSource, winSource]) {
      expect(source).toContain("write-desktop-edition-manifest.mjs");
      expect(source).toContain("prune-runtime-env-files.mjs");
      expect(source).toContain("verify-package-version.mjs");
      expect(source).toContain("verify-packaged-asar.mjs");
      expect(source).toContain("verify_packaged_runtime_config_boundary");
      expect(source.indexOf("prune-runtime-env-files.mjs")).toBeLessThan(
        packagingInvocationIndex(source),
      );
    }
    expect(writerSource).toContain("cloudService");
    expect(writerSource).not.toContain("JSON.stringify(process.env");
    expect(prunerSource).toContain('name === ".env" || name.startsWith(".env.")');
    expect(versionGuardSource).toContain('[["memory", memoryVersion], ["memmy-agent", expected]]');
    expect(versionGuardSource).toContain("`staged ${component}`");
    expect(asarGuardSource).toContain("Packaged ASAR contains a forbidden environment file");
    expect(asarGuardSource).toContain("dist/main/desktop-edition.json");
    expect(asarGuardSource).toContain("dist/runtime/memmy-agent/package.json");
    expect(asarGuardSource).toContain("dist/runtime/memory/package-lock.json");
    expect(asarGuardSource).toContain(
      "node_modules/@memmy/backend/dist/src/adapters/outbound/skill-writer/workspace-bridge/memmy-workspace-bridge.mjs",
    );
  });

  it("points packaged Memory at the bundled local embedding model resources", () => {
    const source = readFileSync(runtimeServicesPath, "utf8");

    expect(source).toContain('MEMMY_EMBEDDING_MODEL_ROOT: join(runtimeDir ?? options.resourcesPath, "embedding-models")');
  });

  it("prunes and verifies only proven Windows x64 packaged runtime waste", () => {
    const source = readFileSync(packageWinX64Path, "utf8");

    expect(source).toContain("verify_windows_agent_html_lint_runtime");
    expect(source).toContain([
      'prune-packaged-runtime.mjs" \\',
      "  --platform win32 \\",
      '  --arch "$PACKAGE_ARCH" \\',
      '  --runtime-root "$RUNTIME_DIR"',
    ].join("\n"));
    expect(source).toContain("verify_pruned_windows_runtime");
    expect(source).toContain('require_packaged_runtime_absent "$RUNTIME_DIR/memory/node_modules/onnxruntime-node/bin/napi-v3/darwin"');
    expect(source).toContain('require_packaged_runtime_absent "$RUNTIME_DIR/memory/node_modules/onnxruntime-node/bin/napi-v3/linux"');
    expect(source).toContain('require_packaged_runtime_absent "$RUNTIME_DIR/memory/node_modules/onnxruntime-node/bin/napi-v3/win32/arm64"');
    expect(source).toContain('require_packaged_runtime_absent "$RUNTIME_DIR/memmy-agent/node_modules/vitest"');
    expect(source).toContain('require_packaged_runtime_absent "$RUNTIME_DIR/memmy-agent/node_modules/@vitest"');
    expect(source).toContain('require_no_packaged_runtime_glob "$RUNTIME_DIR/memmy-agent/node_modules/@rolldown/binding-*"');
    expect(source).toContain("Packaged runtime contains a third-party production source map");
    expect(source.indexOf("verify_windows_agent_html_lint_runtime")).toBeLessThan(
      source.indexOf("prune-packaged-runtime.mjs"),
    );
    expect(source.indexOf("prune-packaged-runtime.mjs")).toBeLessThan(
      source.lastIndexOf("verify_windows_agent_html_lint_runtime"),
    );
    expect(source.lastIndexOf("verify_pruned_windows_runtime")).toBeLessThan(
      packagingInvocationIndex(source),
    );
  });
});

function readJson<T>(path: string): T {
  return JSON.parse(readFileSync(path, "utf8")) as T;
}

function normalizeLineEndings(source: string): string {
  return source.replace(/\r\n/g, "\n");
}

function packagingInvocationIndex(source: string): number {
  // Windows declares electron-builder inside a signing wrapper before the main flow.
  // Match its top-level invocation; macOS still invokes electron-builder directly.
  const invocation = source.includes("run_electron_builder_with_signing_recovery()")
    ? /^run_electron_builder_with_signing_recovery "\$@"\r?$/gm
    : /^npx electron-builder [^\r\n]+\r?$/gm;
  const matches = [...source.matchAll(invocation)];
  expect(matches).toHaveLength(1);
  return matches[0]!.index;
}

function extractFunctionSource(source: string, declaration: string): string {
  const start = source.indexOf(declaration);
  expect(start).toBeGreaterThanOrEqual(0);

  const nextSection = source.indexOf("\n/**", start + declaration.length);
  expect(nextSection).toBeGreaterThan(start);
  return source.slice(start, nextSection);
}
