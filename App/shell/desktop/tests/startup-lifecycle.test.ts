import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import { createContext, runInContext } from "node:vm";
import ts from "typescript";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  resolveStartupSplashHtml,
  startupHint,
  resolveUpdateSplashHtml,
  shouldQuitWhenAllWindowsClosed,
} from "../src/main/startup-splash.js";
import { waitForExternalAgentMcpConfig } from "../src/main/runtime-services.js";
import { createUpdateWindowSession } from "../src/main/update-window-session.js";

// Execute the real startup/window callbacks without launching Electron or user services.
// The AST extraction keeps the race tests tied to main.ts rather than a copy of its implementation.
const source = ts.createSourceFile("main.ts", readFileSync(new URL("../src/main/main.ts", import.meta.url), "utf8"), ts.ScriptTarget.Latest, true);
const functionNames = new Set([
  "boot", "setBootStage", "showSplashWindow", "showUpdateInstallSplashWindow", "showDeferredMacUpdateFailure", "showSplashHtml", "closeSplashWindow",
  "createInitialWindow", "createMainWindow", "showPetWindowAfterRendererLayout", "hideAppShellForQuit",
  "startWindowsBrowserPreparationAfterFirstWindow", "installMacDmgUpdateInBackground",
  "watchStartupRenderer", "handleStartupFailure", "handleRendererLoadFailure", "confirmUpdateWindow"
]);
const variableNames = new Set([
  "updateWindowSession", "rendererReadyWebContentsIds", "mainWindow", "memmyPermissionOnboarding", "pipScreenPermissionGuide", "petWindow", "runtimeServices", "runtimeConfig", "isBootReady", "isQuitting",
  "isQuitCleanupInProgress", "isQuitCleanupComplete", "stopMemoryServiceForCurrentQuit",
  "splashWindow", "refreshStartupSplash", "splashCloseTimer", "splashTimer", "SPLASH_MAX_VISIBLE_MS", "STARTUP_SLOW_MS",
  "UPDATE_SPLASH_MAX_VISIBLE_MS", "isManagedUpdateInstallerRunning", "bootStage", "bootStartedAt", "isPetWindowReadyToShow",
  "latestPetWindowLayout", "petMascotScreenAnchor", "startupRendererCleanup", "STARTUP_RENDERER_TIMEOUT_MS",
  "isStartupFailureReported", "localBackend", "computerUseSurfaceWindows", "browserSidebarBridge",
  "embeddedBrowserHistoryStore", "embeddedBrowserDriver", "browserWebviewDownloads",
  "browserWebviewExtensions", "disposeBrowserWebviewPermissions"
]);
const selected = source.statements.filter(statement => {
  if (ts.isFunctionDeclaration(statement)) return functionNames.has(statement.name?.text ?? "");
  if (ts.isVariableStatement(statement)) return statement.declarationList.declarations.some(declaration => variableNames.has(declaration.name.getText(source)));
  if (!ts.isExpressionStatement(statement) || !ts.isCallExpression(statement.expression)) return false;
  const call = statement.expression;
  return call.expression.getText(source) === "app.on"
    && ["window-all-closed", "before-quit"].includes((call.arguments[0] as ts.StringLiteral)?.text);
});
const readyStatement = source.statements.find(statement => ts.isExpressionStatement(statement)
  && statement.expression.getText(source).startsWith("app.whenReady().then(")) as ts.ExpressionStatement;
const failureHandler = (readyStatement.expression as ts.CallExpression).arguments[0]!.getText(source);
const code = ts.transpileModule([
  ...selected.map(statement => statement.getText(source)),
  `globalThis.start = () => boot().catch(${failureHandler});`
].join("\n").replaceAll("import.meta.dirname", '"test-main-directory"'), {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS }
}).outputText;

function setup(options: { cliDelay?: number; delay?: number; gatewayDelay?: number; apiDelay?: number; externalGateway?: boolean; reload?: () => Promise<{ ok: boolean; message: string; requires_restart: boolean }>; error?: Error; apiError?: Error; cleanupHangs?: boolean; platform?: string; mode?: "full" | "pet"; gatewayIssue?: "model_config_invalid" } = {}) {
  vi.useFakeTimers();
  vi.setSystemTime(0);
  const events: string[] = [];
  const windows = new Set<FakeWindow>();
  const app = new EventEmitter() as EventEmitter & Record<string, any>;
  let externalGateway = false;
  let context: ReturnType<typeof createContext>;
  class FakeWindow extends EventEmitter {
    destroyed = false;
    visible: boolean;
    urls: string[] = [];
    webContents = Object.assign(new EventEmitter(), { id: windows.size + 1, send: vi.fn(), isDestroyed: () => this.destroyed });
    constructor(settings: { show?: boolean } = {}) {
      super();
      this.visible = settings.show !== false;
      windows.add(this);
    }
    static getAllWindows() { return [...windows]; }
    isDestroyed() { return this.destroyed; }
    isVisible() { return this.visible; }
    isMinimized() { return false; }
    show() { this.visible = true; this.emit("show"); }
    showInactive() { this.visible = true; this.emit("show"); }
    hide() { this.visible = false; }
    loadURL(url: string) { this.urls.push(url); return Promise.resolve(); }
    close() {
      const event = { defaultPrevented: false, preventDefault() { this.defaultPrevented = true; } };
      this.emit("close", event);
      if (!event.defaultPrevented) this.destroy();
    }
    destroy() {
      if (this.destroyed) return;
      this.destroyed = true;
      windows.delete(this);
      this.emit("closed");
      if (windows.size === 0) app.emit("window-all-closed");
    }
  }
  const services = {
    agentGateway: { configPath: "test-user-data/agent-config.json", startupIssue: undefined as "model_config_invalid" | undefined },
    startAgentGateway: vi.fn(async () => {
      events.push("gateway-started");
      if (options.gatewayDelay) await new Promise(resolve => setTimeout(resolve, options.gatewayDelay));
      if (options.gatewayIssue) services.agentGateway.startupIssue = options.gatewayIssue;
      externalGateway = options.externalGateway ?? false;
      events.push("gateway-settled");
      return options.gatewayIssue ?? null;
    }),
    isAgentGatewayExternal: () => externalGateway,
    startBrowserPreparation: vi.fn(() => { events.push("browser-preparation-started"); }),
    close: vi.fn(() => options.cleanupHangs ? new Promise<void>(() => {}) : Promise.resolve())
  };
  const reload = vi.fn(options.reload ?? (async () => ({ ok: true, message: "ready", requires_restart: false })));
  const quit = vi.fn(() => {
    events.push("quit");
    const event = { defaultPrevented: false, preventDefault() { this.defaultPrevented = true; } };
    app.emit("before-quit", event);
  });
  Object.assign(app, { quit, getPath: () => "test-user-data", getAppPath: () => "test-app", isPackaged: true });
  const noop = () => {};
  const waitForMacUpdateHelper = vi.fn(async () => {});
  const spawn = vi.fn((_file: string, _args: string[]) =>
    Object.assign(new EventEmitter(), { pid: 1234, unref: vi.fn() }));
  context = createContext({
    spawn, existsSync: () => true, mkdir: async () => {}, writeFile: async () => {}, chmod: async () => {},
    resolveUpdatesDirectory: () => "updates", resolveMacUpdateDestinationAppPath: () => "/Applications/Memmy.app",
    resolvePreparedRequiredUpdatePath: () => "prepared.json", resolvePreparedRequiredUpdateLockPath: () => "prepared.json.lock",
    resolveStagedMacUpdateAppPath: () => "staged", resolveStagedMacUpdateReadyPath: () => "staged.ready",
    macUpdateValidationOptions: noop, createMacDmgUpdateInstallScript: () => "fixture",
    randomUUID: () => "update-token", resolveDefaultDesktopDisplayLanguage: () => "zh-CN", waitForMacUpdateHelper,
    scheduleQuitForManualUpdateInstall: () => events.push("installer-quit"),
    app, BrowserWindow: FakeWindow, process: { platform: options.platform ?? "win32", env: {}, resourcesPath: "test-resources" },
    console: { warn: vi.fn(), error: vi.fn() }, Date, setTimeout, clearTimeout,
    join: (...parts: string[]) => parts.join("/"),
    dirname: (path: string) => path.slice(0, path.lastIndexOf("/")),
    writePackagedStartupLog: async (message: string) => { events.push(message); },
    formatStartupError: (error: Error) => error.message,
    createHttpMemmyAgentAdminClient: () => ({ reloadMcpConfig: reload }),
    waitForExternalAgentMcpConfig,
    showPackagedStartupError: () => { events.push("error-dialog"); },
    resolveCurrentDesktopEdition: () => "cn", initLogger: noop, forceLightWindowChrome: noop,
    installPreparedRequiredUpdateBeforeBoot: async () => false,
    registerIpcHandlers: noop, startPackagedRendererServerIfNeeded: async () => {},
    installBundledCliIfNeeded: async () => {
      if (options.cliDelay) await new Promise(resolve => setTimeout(resolve, options.cliDelay));
      events.push("cli-ready");
    },
    resolveCurrentDesktopAccountChannel: () => "phone",
    syncRuntimeConfigForStartup: async () => { events.push("sync-config"); },
    createDesktopScreenCapture: noop, createComputerUseOnboarding: noop, captureComputerUseWindow: noop,
    createComputerUsePIPScreenPermissionGuide: () => ({ request: noop, dispose: noop }),
    createComputerUseSurfaceWindows: () => ({ update: noop, closeAll: noop }),
    createBrowserSidebarBridge: () => ({ update: noop, clear: noop }),
    EmbeddedBrowserDriver: class { setHistoryStore() {} },
    BrowserWebviewDownloads: class { dispose() {} },
    session: { fromPartition: () => ({}) },
    attachBrowserWebviewDownloads: () => noop,
    attachBrowserWebviewPermissions: () => noop,
    BrowserHistoryStore: class { constructor(_path: string) {} },
    BROWSER_NATIVE_ALLOW_ALL_FILE_ENV: 'MEMMY_NATIVE_APP_ALLOW_ALL_FILE',
    allowAllNativeApps: () => ({ filePath: 'test-user-data/computer-use/allow-all-apps.json' }),
    windowsDataLayout: null,
    startManagedRuntimeServices: async (hooks: { beforeStartServices: (paths: object) => Promise<void> }) => {
      events.push("migration-start");
      if (options.delay) await new Promise(resolve => setTimeout(resolve, options.delay));
      if (options.error) throw options.error;
      await hooks.beforeStartServices({});
      return services;
    },
    startLocalApi: async () => {
      events.push("local-api-started");
      if (options.apiDelay) await new Promise(resolve => setTimeout(resolve, options.apiDelay));
      if (options.apiError) throw options.apiError;
      events.push("bridge-config-ready");
      return { agentGateway: { ...services.agentGateway } };
    },
    triggerAgentSourceAutoInject: noop, getCurrentLogLevel: () => "info",
    setDevelopmentDockIcon: noop, startRequiredUpdateBackgroundChecks: noop,
    pruneUpdatesDirectory: noop, pruneWindowsLegacyUpdateCaches: noop, UPDATES_PRUNE_STARTUP_DELAY_MS: 999_999,
    syncMenuBarTray: noop, resolveMenuBarIconEnabled: () => false,
    resolveCurrentStartupSplashLanguage: () => "zh-CN", resolveStartupSplashHtml, startupHint, resolveUpdateSplashHtml,
    resolveInitialWindowMode: () => options.mode ?? "full",
    setPetWindowMode: () => { context.testPet = new FakeWindow({ show: false }); runInContext("petWindow = testPet", context); },
    configurePetWindowPriority: noop, applyPetWindowBounds: noop,
    resolveWindowsTaskbarIconPath: () => undefined, fullWindowOptions: {}, resolveFullWindowChromeOptions: () => ({}),
    resolveFullWindowSize: () => ({}), screen: { getPrimaryDisplay: () => ({ workArea: {} }) }, createWebPreferences: () => ({}),
    hideInWindowMenuBar: noop, updateFullWindowButtonPosition: noop, attachWindowOpenHandler: noop,
    attachRendererContextMenu: noop, attachRendererShortcutGuards: noop, attachMainWindowFullScreenSync: noop,
    attachShellRendererRecovery: noop,
    handleMainWindowClose: noop, handleMainWindowMinimize: noop, resolveRendererUrl: () => "http://test-renderer.invalid",
    captureMacPermissionRestartRequest: () => false,
    readMacQuitContext: () => null,
    shouldIgnoreStaleReopenQuit: () => false,
    readMacQuitContext: () => null,
    shouldQuitWhenAllWindowsClosed,
    hasSingleInstanceLock: true,
    readStopMemoryServiceOnExitSetting: () => false, armQuitCleanupForceExitTimer: noop,
    cleanupBeforeQuit: async () => { await services.close(); }, clearQuitCleanupForceExitTimer: noop, relaunchAfterQuitCleanupIfRequested: noop
  });
  runInContext(code, context);
  return {
    events, app, quit, services, reload, spawn, waitForMacUpdateHelper,
    withInstaller: (visible = true) => {
      const ready = vi.fn(async () => {});
      const failed = vi.fn(async () => {});
      const hideProgress = vi.fn(async () => true);
      context.installerSession = createUpdateWindowSession(visible ? hideProgress : undefined, ready, failed);
      runInContext("updateWindowSession = installerSession", context);
      return { ready, failed, hideProgress };
    },
    start: () => context.start() as Promise<void>,
    run: (code: string) => runInContext(code, context),
    splash: () => runInContext("splashWindow", context) as FakeWindow | null,
    main: () => runInContext("mainWindow", context) as FakeWindow | null,
    pet: () => runInContext("petWindow", context) as FakeWindow | null
  };
}

afterEach(() => vi.useRealTimers());

describe("desktop startup lifecycle", () => {
  it.each(["darwin", "win32"])("hands off the %s installer to the splash, then to a visible, ready main window", async platform => {
    const test = setup({ platform });
    const { ready, failed, hideProgress } = test.withInstaller();
    let hidden!: () => void;
    hideProgress.mockImplementationOnce(() => new Promise<boolean>(resolve => { hidden = () => resolve(true); }));
    await test.start();
    const splash = test.splash()!;
    expect(hideProgress).not.toHaveBeenCalled();
    splash.emit("ready-to-show");
    expect(hideProgress).toHaveBeenCalledOnce();
    expect(splash.isVisible()).toBe(false);
    hidden();
    await vi.advanceTimersByTimeAsync(0);
    expect(splash.isVisible()).toBe(true);
    const win = test.main()!;
    win.hide();
    win.emit("ready-to-show");
    win.webContents.emit("did-finish-load");
    win.show();
    await vi.advanceTimersByTimeAsync(31_000);
    expect(test.splash()).toBe(splash);
    expect(ready).not.toHaveBeenCalled();
    expect(failed).not.toHaveBeenCalled();
    expect(test.quit).not.toHaveBeenCalled();
    win.hide();
    test.run("rendererReadyWebContentsIds.add(mainWindow.webContents.id); confirmUpdateWindow(mainWindow)");
    expect(ready).not.toHaveBeenCalled();
    win.show();
    win.emit("restore");
    await vi.advanceTimersByTimeAsync(0);
    expect(test.splash()).toBeNull();
    expect(ready).toHaveBeenCalledTimes(1);
    expect(failed).not.toHaveBeenCalled();
    expect(test.quit).not.toHaveBeenCalled();
  });

  it("never shows the splash over an updater that did not acknowledge hiding", async () => {
    const test = setup();
    test.withInstaller().hideProgress.mockResolvedValueOnce(false);
    await test.start();
    test.splash()!.emit("ready-to-show");
    await vi.advanceTimersByTimeAsync(0);
    expect(test.splash()!.isVisible()).toBe(false);
  });

  it("uncovers a ready main window even if the installer has already exited", async () => {
    const test = setup({ platform: "win32" });
    const { ready } = test.withInstaller();
    ready.mockRejectedValueOnce(new Error("update window closed"));
    await test.start();
    test.splash()!.emit("ready-to-show");
    await vi.advanceTimersByTimeAsync(0);
    expect(test.splash()!.isVisible()).toBe(true);
    test.main()!.show();
    test.run("rendererReadyWebContentsIds.add(mainWindow.webContents.id); confirmUpdateWindow(mainWindow)");
    await vi.advanceTimersByTimeAsync(0);
    expect(ready).toHaveBeenCalledOnce();
    expect(test.splash()).toBeNull();
    expect(test.main()!.isVisible()).toBe(true);
    expect(test.quit).not.toHaveBeenCalled();
  });

  it("does not flash a late splash after the main window is already ready", async () => {
    const test = setup();
    const { hideProgress } = test.withInstaller();
    let hidden!: () => void;
    hideProgress.mockImplementationOnce(() => new Promise<boolean>(resolve => { hidden = () => resolve(true); }));
    await test.start();
    const splash = test.splash()!;
    const shown = vi.fn();
    splash.on("show", shown);
    splash.emit("ready-to-show");
    test.main()!.show();
    test.run("rendererReadyWebContentsIds.add(mainWindow.webContents.id); confirmUpdateWindow(mainWindow)");
    await vi.advanceTimersByTimeAsync(0);
    expect(test.splash()).toBeNull();
    hidden();
    await vi.advanceTimersByTimeAsync(0);
    expect(shown).not.toHaveBeenCalled();
  });

  it("keeps the normal startup splash when no installer window is present", async () => {
    const test = setup({ platform: "darwin" });
    test.withInstaller(false);
    await test.start();
    expect(test.splash()).not.toBeNull();
    test.main()!.emit("ready-to-show");
    expect(test.splash()).toBeNull();
  });

  it("sends renderer failure back to the waiting installer without stacking a startup alert", async () => {
    const test = setup({ platform: "win32" });
    const { ready, failed } = test.withInstaller();
    await test.start();
    test.main()!.webContents.emit("render-process-gone", {}, { reason: "crashed", exitCode: 1 });
    await vi.advanceTimersByTimeAsync(0);
    expect(failed).toHaveBeenCalledOnce();
    expect(ready).not.toHaveBeenCalled();
    expect(test.events).not.toContain("error-dialog");
    expect(test.quit).toHaveBeenCalled();
  });

  it("waits for the Agent before creating the Windows first window and defers browser preparation", async () => {
    const test = setup();
    await test.start();
    expect(test.main()).not.toBeNull();
    expect(test.services.startAgentGateway).toHaveBeenCalledTimes(1);
    expect(test.events.indexOf("bridge-config-ready")).toBeLessThan(test.events.indexOf("gateway-started"));
    expect(test.reload).not.toHaveBeenCalled();
    expect(test.services.startBrowserPreparation).not.toHaveBeenCalled();
    test.main()!.emit("ready-to-show");
    await vi.waitFor(() => expect(test.services.startBrowserPreparation).toHaveBeenCalledTimes(1));
    expect(test.services.startAgentGateway).toHaveBeenCalledTimes(1);
    expect(test.splash()).toBeNull();
  });

  it("awaits the local MCP bridge configuration before starting the Agent and waits again before showing a window", async () => {
    const test = setup({ apiDelay: 2_000, gatewayDelay: 3_000 });
    const boot = test.start();
    await vi.advanceTimersByTimeAsync(1_999);
    expect(test.services.startAgentGateway).not.toHaveBeenCalled();
    expect(test.main()).toBeNull();
    await vi.advanceTimersByTimeAsync(1);
    expect(test.events).toContain("bridge-config-ready");
    expect(test.services.startAgentGateway).toHaveBeenCalledTimes(1);
    expect(test.main()).toBeNull();
    await vi.advanceTimersByTimeAsync(3_000);
    await boot;
    expect(test.main()).not.toBeNull();
    expect(test.events.indexOf("bridge-config-ready")).toBeLessThan(test.events.indexOf("gateway-started"));
  });

  it("passes a repairable Agent configuration failure into the first renderer bootstrap", async () => {
    const test = setup({ gatewayIssue: "model_config_invalid" });
    await test.start();
    expect(test.main()).not.toBeNull();
    expect(test.run("runtimeConfig.agentGateway.startupIssue")).toBe("model_config_invalid");
  });

  it("waits for an external gateway to reload this Desktop's bridge before showing the first window", async () => {
    const test = setup({ externalGateway: true, reload: () => new Promise(resolve => {
      setTimeout(() => resolve({ ok: true, message: "updated", requires_restart: false }), 4_000);
    }) });
    const boot = test.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(test.reload).toHaveBeenCalledTimes(1);
    expect(test.main()).toBeNull();
    await vi.advanceTimersByTimeAsync(4_000);
    await boot;
    expect(test.main()).not.toBeNull();
  });

  it("uses live ownership when an initializing gateway becomes external during the readiness wait", async () => {
    const test = setup({ externalGateway: true, gatewayDelay: 1_000 });
    const boot = test.start();
    await vi.advanceTimersByTimeAsync(999);
    expect(test.services.isAgentGatewayExternal()).toBe(false);
    expect(test.reload).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await boot;
    expect(test.services.isAgentGatewayExternal()).toBe(true);
    expect(test.reload).toHaveBeenCalledTimes(1);
    expect(test.main()).not.toBeNull();
  });

  it("keeps the repair entrypoint available without external reload after a model config issue", async () => {
    const test = setup({ externalGateway: true, gatewayIssue: "model_config_invalid" });
    await test.start();
    expect(test.reload).not.toHaveBeenCalled();
    expect(test.main()).not.toBeNull();
    expect(test.run("runtimeConfig.agentGateway.startupIssue")).toBe("model_config_invalid");
  });

  it("reports an external reload that stays busy after three attempts without showing the main window", async () => {
    const test = setup({ externalGateway: true,
      reload: async () => ({ ok: false, message: "Agent is busy", requires_restart: false }) });
    const boot = test.start();
    await vi.advanceTimersByTimeAsync(999);
    expect(test.reload).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(test.reload).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(2_000);
    await boot;
    expect(test.reload).toHaveBeenCalledTimes(3);
    expect(test.main()).toBeNull();
    expect(test.events.some(event => event.startsWith("boot:error\n") && event.includes("after 3 attempts"))).toBe(true);
    expect(test.quit).toHaveBeenCalled();
  });

  it("cancels a pending external reload when the user closes the splash", async () => {
    const test = setup({ externalGateway: true, reload: () => new Promise(() => {}) });
    const boot = test.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(test.reload).toHaveBeenCalledTimes(1);
    test.splash()!.close();
    await vi.advanceTimersByTimeAsync(100);
    await boot;
    expect(test.main()).toBeNull();
    expect(test.reload).toHaveBeenCalledTimes(1);
    expect(test.events.some(event => event.startsWith("boot:error\n"))).toBe(false);
  });

  it("keeps browser preparation idle after page load until the first paint", async () => {
    const test = setup();
    await test.start();
    test.main()!.webContents.emit("did-finish-load");
    expect(test.services.startAgentGateway).toHaveBeenCalledTimes(1);
    expect(test.services.startBrowserPreparation).not.toHaveBeenCalled();
    test.main()!.emit("ready-to-show");
    await vi.waitFor(() => expect(test.services.startBrowserPreparation).toHaveBeenCalledTimes(1));
    expect(test.services.startAgentGateway).toHaveBeenCalledTimes(1);
  });

  it("starts browser preparation after a bounded wait when a hidden pet never paints", async () => {
    const test = setup({ mode: "pet" });
    await test.start();
    await vi.advanceTimersByTimeAsync(11_999);
    expect(test.services.startBrowserPreparation).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(test.services.startAgentGateway).toHaveBeenCalledTimes(1);
    expect(test.services.startBrowserPreparation).toHaveBeenCalledTimes(1);
  });

  it("does not launch browser preparation after the user quits", async () => {
    const test = setup();
    await test.start();
    test.app.quit();
    await vi.advanceTimersByTimeAsync(12_000);
    expect(test.services.startAgentGateway).toHaveBeenCalledTimes(1);
    expect(test.services.startBrowserPreparation).not.toHaveBeenCalled();
  });

  it.each(["win32", "darwin"])("keeps the splash until the %s Agent can accept tasks", async platform => {
    const test = setup({ platform, gatewayDelay: 45_000 });
    const boot = test.start();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(test.main()).toBeNull();
    expect(test.splash()?.isDestroyed()).toBe(false);
    expect(test.events).toContain("local-api-started");
    expect(test.quit).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(15_000);
    await boot;
    expect(test.main()).not.toBeNull();
    expect(test.events.indexOf("local-api-started")).toBeLessThan(test.events.indexOf("gateway-started"));
  });

  it("owns service shutdown while waiting for the Agent without showing a late window", async () => {
    const test = setup({ gatewayDelay: 45_000 });
    const boot = test.start();
    await vi.advanceTimersByTimeAsync(1_000);
    test.splash()!.close();
    await vi.advanceTimersByTimeAsync(0);
    expect(test.services.close).toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(44_000);
    await boot;
    expect(test.main()).toBeNull();
    expect(test.events).toContain("local-api-started");
  });

  it("prepares data during CLI installation but waits for PATH before service setup", async () => {
    const test = setup({ cliDelay: 2_000, delay: 1_000 });
    const boot = test.start();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(test.events).toContain("migration-start");
    expect(test.events).not.toContain("sync-config");
    await vi.advanceTimersByTimeAsync(1_000);
    await boot;
    expect(test.events.indexOf("cli-ready")).toBeLessThan(test.events.indexOf("sync-config"));
    expect(test.services.startAgentGateway).toHaveBeenCalledTimes(1);
  });

  it("keeps the startup splash and process alive while runtime startup takes 20 seconds", async () => {
    const test = setup({ delay: 20_000 });
    const boot = test.start();
    await vi.advanceTimersByTimeAsync(0);
    const splash = test.splash()!;
    splash.webContents.emit("did-finish-load");
    expect(splash.webContents.send).toHaveBeenCalledWith("memmy:startup-progress", "正在准备本地数据…", false);
    await vi.advanceTimersByTimeAsync(14_999);
    expect(splash.webContents.send).not.toHaveBeenCalledWith("memmy:startup-progress", "启动时间较长，请稍候…", true);
    await vi.advanceTimersByTimeAsync(1);
    expect(test.quit).not.toHaveBeenCalled();
    expect(test.splash()?.isDestroyed()).toBe(false);
    expect(splash.urls).toHaveLength(1);
    expect(splash.webContents.send).toHaveBeenLastCalledWith("memmy:startup-progress", "启动时间较长，请稍候…", true);
    expect(test.events.some(event => event.startsWith("boot:slow"))).toBe(true);
    await vi.advanceTimersByTimeAsync(5_000);
    await boot;
    expect(test.main()).not.toBeNull();
    expect(splash.webContents.send).toHaveBeenLastCalledWith("memmy:startup-progress", "启动时间较长，请稍候…", true);
    test.main()!.emit("ready-to-show");
    expect(test.splash()).toBeNull();
    expect(test.quit).not.toHaveBeenCalled();
    expect(test.events).toContain("boot:ready");
  });

  it("does not treat losing the only splash as a user-requested quit during boot", () => {
    const test = setup();
    test.run("showSplashWindow()");
    test.splash()!.destroy();
    expect(test.quit).not.toHaveBeenCalled();
  });

  it("closes a fast startup splash on renderer load and cancels the slow-start notice", async () => {
    const test = setup();
    await test.start();
    test.main()!.webContents.emit("did-finish-load");
    expect(test.splash()).toBeNull();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(test.events.some(event => event.startsWith("boot:slow"))).toBe(false);
    expect(test.quit).not.toHaveBeenCalled();
  });

  it("keeps the pet startup splash until the renderer layout makes the pet visible", async () => {
    const test = setup({ mode: "pet" });
    await test.start();
    expect(test.pet()?.visible).toBe(false);
    expect(test.splash()).not.toBeNull();
    test.run("latestPetWindowLayout = {}; petMascotScreenAnchor = {}; showPetWindowAfterRendererLayout()");
    expect(test.pet()?.visible).toBe(true);
    expect(test.splash()).toBeNull();
    expect(test.quit).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(test.services.startBrowserPreparation).toHaveBeenCalledTimes(1));
    expect(test.services.startAgentGateway).toHaveBeenCalledTimes(1);
  });

  it("records and displays a boot error before requesting quit", async () => {
    const test = setup({ error: new Error("runtime startup failed") });
    await test.start();
    expect(test.events.indexOf("boot:error\nruntime startup failed")).toBeLessThan(test.events.indexOf("quit"));
    expect(test.events.indexOf("error-dialog")).toBeLessThan(test.events.indexOf("quit"));
    expect(test.splash()).toBeNull();
    expect(test.quit).toHaveBeenCalled();
  });

  it("honors explicit quit during slow boot without showing a late main window", async () => {
    const test = setup({ delay: 20_000 });
    const boot = test.start();
    await vi.advanceTimersByTimeAsync(1_000);
    test.app.quit();
    await vi.advanceTimersByTimeAsync(19_000);
    await boot;
    expect(test.quit).toHaveBeenCalled();
    expect(test.main()).toBeNull();
    expect(test.services.close).toHaveBeenCalled();
    expect(test.events.some(event => event.startsWith("boot:slow"))).toBe(false);
  });

  it("treats a native close of the startup splash as explicit quit", async () => {
    const test = setup({ delay: 20_000 });
    const boot = test.start();
    await vi.advanceTimersByTimeAsync(1_000);
    test.splash()!.close();
    expect(test.quit).toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(19_000);
    await boot;
    expect(test.main()).toBeNull();
  });

  it("reports local API failure without waiting for runtime cleanup to settle", async () => {
    const test = setup({ apiError: new Error("local API failed"), cleanupHangs: true });
    void test.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(test.events).toContain("boot:error\nlocal API failed");
    expect(test.events).toContain("error-dialog");
    expect(test.quit).toHaveBeenCalled();
    expect(test.services.startAgentGateway).not.toHaveBeenCalled();
  });

  it("starts the renderer deadline only after slow runtime startup has finished", async () => {
    const test = setup({ delay: 40_000, mode: "pet" });
    const boot = test.start();
    await vi.advanceTimersByTimeAsync(40_000);
    await boot;
    expect(test.quit).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(29_999);
    expect(test.quit).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(test.events.some(event => event.startsWith("boot:error\n") && event.includes("30000"))).toBe(true);
    expect(test.events).toContain("error-dialog");
    expect(test.splash()).toBeNull();
    expect(test.quit).toHaveBeenCalled();
  });

  it.each(["full", "pet"] as const)("reports a %s renderer failure and cancels its timeout", async mode => {
    const test = setup({ mode });
    await test.start();
    const window = mode === "pet" ? test.pet()! : test.main()!;
    window.webContents.emit("did-fail-load", {}, -105, "NAME_NOT_RESOLVED", "http://test-renderer.invalid", true);
    await vi.advanceTimersByTimeAsync(0);
    expect(test.events.some(event => event.startsWith("boot:error\n") && event.includes("NAME_NOT_RESOLVED"))).toBe(true);
    expect(test.splash()).toBeNull();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(test.events.filter(event => event.startsWith("boot:error\n"))).toHaveLength(1);
  });

  it("reports a renderer crash before the pet is visible", async () => {
    const test = setup({ mode: "pet" });
    await test.start();
    test.pet()!.webContents.emit("render-process-gone", {}, { reason: "crashed", exitCode: 1 });
    await vi.advanceTimersByTimeAsync(0);
    expect(test.events.some(event => event.startsWith("boot:error\n") && event.includes("crashed"))).toBe(true);
    expect(test.quit).toHaveBeenCalled();
  });

  it("ignores subframe load failures and aborted navigation during startup", async () => {
    const test = setup();
    await test.start();
    test.main()!.webContents.emit("did-fail-load", {}, -105, "NAME_NOT_RESOLVED", "http://test.invalid", false);
    test.main()!.webContents.emit("did-fail-load", {}, -3, "ERR_ABORTED", "http://test.invalid", true);
    test.main()!.emit("ready-to-show");
    await vi.advanceTimersByTimeAsync(40_000);
    expect(test.quit).not.toHaveBeenCalled();
  });

  it("runs one independent Mac progress window after starting an interactive install", async () => {
    const test = setup({ platform: "darwin" });
    await test.run("installMacDmgUpdateInBackground('test.dmg')");
    expect(test.spawn).toHaveBeenCalledTimes(2);
    expect(test.spawn.mock.calls[0]![0]).toBe("/bin/zsh");
    expect(test.waitForMacUpdateHelper).toHaveBeenCalledWith(
      test.spawn.mock.results[0]!.value, "prepared.json.lock", "update-token"
    );
    expect(test.waitForMacUpdateHelper.mock.invocationCallOrder[0]).toBeLessThan(test.spawn.mock.invocationCallOrder[1]!);
    expect(test.spawn).toHaveBeenNthCalledWith(2, "test-resources/native/MemmyUpdateWindow",
      ["zh-CN", "prepared.json.lock", "1234"], expect.objectContaining({ detached: true }));
    expect(test.splash()).toBeNull();
    expect(test.events).toContain("installer-quit");
  });

  it("does not show progress or quit when the Mac installer cannot take ownership", async () => {
    const test = setup({ platform: "darwin" });
    test.waitForMacUpdateHelper.mockRejectedValueOnce(new Error("handoff timed out"));
    await expect(test.run("installMacDmgUpdateInBackground('test.dmg')")).rejects.toThrow("handoff timed out");
    expect(test.spawn).toHaveBeenCalledTimes(1);
    expect(test.splash()).toBeNull();
    expect(test.events).not.toContain("installer-quit");
  });

  it("keeps the Mac installer running when the progress window is unavailable", async () => {
    const test = setup({ platform: "darwin" });
    test.spawn.mockImplementationOnce(() => Object.assign(new EventEmitter(), { pid: 1234, unref: vi.fn() }))
      .mockImplementationOnce(() => { throw new Error("no display"); });
    await expect(test.run("installMacDmgUpdateInBackground('test.dmg')")).resolves.toMatchObject({ willQuit: true });
    expect(test.events).toContain("installer-quit");
  });

  it("does not show a Mac progress window when updating on quit", async () => {
    const test = setup({ platform: "darwin" });
    await test.run("installMacDmgUpdateInBackground('test.dmg', { quitCurrentApp: false, openAfterInstall: false })");
    expect(test.spawn).toHaveBeenCalledTimes(1);
    expect(test.events).not.toContain("installer-quit");
  });

  it("opens the deferred failure card without starting another installer", () => {
    const test = setup({ platform: "darwin" });
    test.run("showDeferredMacUpdateFailure()");
    expect(test.spawn).toHaveBeenCalledExactlyOnceWith("test-resources/native/MemmyUpdateWindow",
      ["zh-CN", "--failed"], expect.objectContaining({ detached: true }));
    expect(test.splash()).toBeNull();
    expect(test.quit).not.toHaveBeenCalled();
  });

  it("falls back to the original warning when the native failure card cannot launch", () => {
    const test = setup({ platform: "darwin" });
    test.run("var warnings = []; var dialog = { showMessageBox: async o => warnings.push(o.message) }");
    test.run("showDeferredMacUpdateFailure()");
    test.spawn.mock.results[0]!.value.emit("error", new Error("missing native helper"));
    expect(test.run("warnings")).toEqual(["上次 Memmy 静默更新未完成"]);
  });

  it("preserves the update splash's separate 60-second timeout", async () => {
    const test = setup();
    test.run("showUpdateInstallSplashWindow('1.1.3')");
    await vi.advanceTimersByTimeAsync(59_999);
    expect(test.splash()).not.toBeNull();
    await vi.advanceTimersByTimeAsync(1);
    expect(test.splash()).toBeNull();
    expect(test.events.some(event => event.startsWith("boot:slow"))).toBe(false);
  });

  it.each(["win32", "linux", "darwin"])("preserves %s close behavior after boot", async platform => {
    const test = setup({ platform });
    await test.start();
    test.main()!.emit("ready-to-show");
    test.main()!.close();
    if (platform === "darwin") expect(test.quit).not.toHaveBeenCalled();
    else expect(test.quit).toHaveBeenCalled();
  });
});
