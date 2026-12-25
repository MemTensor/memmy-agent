import { existsSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

export type StartupSplashLanguage = "zh-CN" | "en-US";

/**
 * Returns whether closing the last window should terminate the desktop app.
 *
 * During boot the splash can be the only visible window. Treating its native
 * close as a normal post-boot window close would terminate a slow startup
 * before the runtime has finished initializing. macOS keeps the app resident
 * after its windows close, so it follows the platform convention there.
 */
export function shouldQuitWhenAllWindowsClosed(
  platform: NodeJS.Platform,
  isBootReady: boolean,
): boolean {
  return isBootReady && platform !== "darwin";
}

export function resolveStartupSplashLanguage(
  databasePath: string,
  fallback: StartupSplashLanguage
): StartupSplashLanguage {
  if (!existsSync(databasePath)) {
    return fallback;
  }

  let database: DatabaseSync | null = null;
  try {
    database = new DatabaseSync(databasePath, { readOnly: true });
    const row = database
      .prepare("SELECT language FROM app_settings WHERE id = 'default'")
      .get() as { language?: unknown } | undefined;
    return row?.language === "zh-CN" || row?.language === "en-US" ? row.language : fallback;
  } catch {
    return fallback;
  } finally {
    database?.close();
  }
}

/** Group the runtime's internal milestones into user-visible work in progress. */
export function startupHint(language: StartupSplashLanguage, stage: string): string {
  const en = language === "en-US";
  switch (stage) {
    case "data-migration":
    case "runtime-services":
    case "runtime-services:migration-start": return en ? "Preparing local data…" : "正在准备本地数据…";
    case "runtime-services:migration-ready":
    case "runtime-services:config-ready": return en ? "Loading settings…" : "正在加载设置…";
    case "runtime-services:data-ready": return en ? "Loading skills…" : "正在加载技能…";
    case "runtime-services:skills-ready":
    case "local-api": return en ? "Starting local services…" : "正在启动本地服务…";
    case "runtime-services:gateway-start": return en ? "Starting the agent…" : "正在启动 Agent…";
    case "runtime-services:gateway-recovery": return en ? "Reconnecting to the agent…" : "正在重新连接 Agent…";
    case "runtime-services:external-mcp": return en ? "Connecting tools…" : "正在连接工具…";
    case "renderer": return en ? "Loading the interface…" : "正在加载界面…";
    default: return en ? "Starting…" : "正在启动…";
  }
}

export function resolveStartupSplashHtml(language: StartupSplashLanguage): string {
  const hint = startupHint(language, "initializing");
  const elapsed = language === "en-US"
    ? 'First launch can take longer · <span id="seconds"></span>s'
    : '首次启动可能较慢 · 已等待 <span id="seconds"></span> 秒';
  return `<!doctype html><html><head><meta charset="utf-8"><style>
html,body{margin:0;height:100%;overflow:hidden;font-family:-apple-system,"Segoe UI",sans-serif;}
body{display:flex;align-items:center;justify-content:center;background:#1f2937;color:#f9fafb;-webkit-user-select:none;cursor:default;}
.box{display:flex;flex-direction:column;align-items:center;gap:16px;}
.title{font-size:22px;font-weight:600;letter-spacing:1px;}
.hint{font-size:14px;color:#e5e7eb;text-align:center;padding:0 16px;}
.elapsed{position:absolute;bottom:17px;color:#cbd5e1;font-size:12px;font-variant-numeric:tabular-nums;}
.spinner{width:28px;height:28px;border:3px solid rgba(255,255,255,.2);border-top-color:#34d399;border-radius:50%;animation:spin .8s linear infinite;}
@keyframes spin{to{transform:rotate(360deg);}}
</style></head><body><div class="box"><div class="spinner"></div><div class="title">Memmy</div><div class="hint" role="status">${hint}</div></div>
<div class="elapsed" hidden>${elapsed}</div></body></html>`;
}

export function resolveUpdateSplashHtml(language: StartupSplashLanguage, version?: string): string {
  const title = language === "en-US" ? "Completing Memmy update" : "正在完成 Memmy 更新";
  const detail = language === "en-US"
    ? "Memmy will reopen automatically when the update is ready."
    : "安装完成后会自动打开新版。";
  const versionText = version?.trim()
    ? language === "en-US"
      ? `Installing ${escapeSplashText(version)}`
      : `正在安装 ${escapeSplashText(version)}`
    : language === "en-US" ? "Installing update" : "正在安装更新";
  return `<!doctype html><html><head><meta charset="utf-8"><style>
html,body{margin:0;height:100%;overflow:hidden;font-family:-apple-system,"Segoe UI",sans-serif;}
body{display:flex;align-items:center;justify-content:center;background:#1f2937;color:#f9fafb;-webkit-user-select:none;cursor:default;}
.box{display:flex;flex-direction:column;align-items:center;gap:14px;text-align:center;padding:0 24px;}
.title{font-size:20px;font-weight:600;letter-spacing:0;}
.hint{font-size:13px;color:#9ca3af;}
.detail{font-size:12px;color:#6ee7b7;}
.spinner{width:28px;height:28px;border:3px solid rgba(255,255,255,.2);border-top-color:#34d399;border-radius:50%;animation:spin .8s linear infinite;}
@keyframes spin{to{transform:rotate(360deg);}}
</style></head><body><div class="box"><div class="spinner"></div><div class="title">${title}</div><div class="hint">${versionText}</div><div class="detail">${detail}</div></div></body></html>`;
}

function escapeSplashText(value: string): string {
  return value
    .replace(/&/gu, "&amp;")
    .replace(/</gu, "&lt;")
    .replace(/>/gu, "&gt;")
    .replace(/"/gu, "&quot;");
}
