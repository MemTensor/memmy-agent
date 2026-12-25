import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  resolveStartupSplashHtml,
  startupHint,
  resolveStartupSplashLanguage,
  resolveUpdateSplashHtml,
  shouldQuitWhenAllWindowsClosed,
  type StartupSplashLanguage
} from "../src/main/startup-splash.js";

const temporaryDirectories: string[] = [];

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

describe("startup splash localization", () => {
  it("does not quit when the last window closes before boot is ready", () => {
    expect(shouldQuitWhenAllWindowsClosed("win32", false)).toBe(false);
  });

  it("quits after boot when the last window closes on Windows", () => {
    expect(shouldQuitWhenAllWindowsClosed("win32", true)).toBe(true);
  });

  it("keeps macOS resident after all windows close", () => {
    expect(shouldQuitWhenAllWindowsClosed("darwin", true)).toBe(false);
  });

  it.each<StartupSplashLanguage>(["zh-CN", "en-US"])("reads the persisted %s application language", (language) => {
    const databasePath = createSettingsDatabase(language);

    expect(resolveStartupSplashLanguage(databasePath, language === "zh-CN" ? "en-US" : "zh-CN")).toBe(language);
  });

  it.each(["system", "fr-FR", null])("falls back for an unsupported or missing setting: %s", (language) => {
    const databasePath = createSettingsDatabase(language);

    expect(resolveStartupSplashLanguage(databasePath, "en-US")).toBe("en-US");
  });

  it("falls back when the database table or file is unavailable", () => {
    const directory = createTemporaryDirectory();
    const emptyDatabasePath = join(directory, "empty.sqlite");
    new DatabaseSync(emptyDatabasePath).close();

    expect(resolveStartupSplashLanguage(emptyDatabasePath, "zh-CN")).toBe("zh-CN");
    expect(resolveStartupSplashLanguage(join(directory, "missing.sqlite"), "en-US")).toBe("en-US");
  });

  it("renders only the selected language hint", () => {
    const englishHtml = resolveStartupSplashHtml("en-US");
    const chineseHtml = resolveStartupSplashHtml("zh-CN");

    expect(englishHtml).toContain("Starting…");
    expect(englishHtml).not.toContain("正在启动…");
    expect(chineseHtml).toContain("正在启动…");
    expect(chineseHtml).not.toContain("Starting…");
  });

  it("shows a single localized startup hint without an elapsed timer", () => {
    for (const language of ["zh-CN", "en-US"] as const) {
      const html = resolveStartupSplashHtml(language);
      expect(html).not.toContain('role="timer"');
      expect(html).not.toContain('class="elapsed"');
    }
    expect(startupHint("zh-CN", "slow")).toBe("启动时间较长，请稍候…");
    expect(startupHint("en-US", "slow")).toBe("Taking longer than usual. Please wait…");
    expect(startupHint("zh-CN", "runtime-services:gateway-start")).toBe("正在启动 Agent…");
    expect(startupHint("en-US", "runtime-services:gateway-recovery")).toBe("Reconnecting to the agent…");
    expect(startupHint("zh-CN", "runtime-services:external-mcp")).toBe("正在连接工具…");
    expect(startupHint("zh-CN", "unknown-stage")).toBe("正在启动…");
  });

  it("renders the update splash without exposing unescaped version text", () => {
    const englishHtml = resolveUpdateSplashHtml("en-US", "1.0.8<script>");
    const chineseHtml = resolveUpdateSplashHtml("zh-CN", "1.0.8");

    expect(englishHtml).toContain("Completing Memmy update");
    expect(englishHtml).toContain("Memmy will reopen automatically");
    expect(englishHtml).toContain("1.0.8&lt;script&gt;");
    expect(englishHtml).not.toContain("1.0.8<script>");
    expect(chineseHtml).toContain("正在完成 Memmy 更新");
    expect(chineseHtml).toContain("安装完成后会自动打开新版。");
  });
});

function createSettingsDatabase(language: string | null): string {
  const databasePath = join(createTemporaryDirectory(), "app.sqlite");
  const database = new DatabaseSync(databasePath);
  database.exec("CREATE TABLE app_settings (id TEXT PRIMARY KEY, language TEXT NOT NULL)");
  if (language !== null) {
    database.prepare("INSERT INTO app_settings (id, language) VALUES ('default', ?)").run(language);
  }
  database.close();
  return databasePath;
}

function createTemporaryDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), "memmy-startup-splash-"));
  temporaryDirectories.push(directory);
  return directory;
}
