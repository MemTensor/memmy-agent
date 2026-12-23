// @vitest-environment happy-dom
import { act, useEffect } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { AppProviders, useApiClients } from "../../app/providers.js";
import { useAgentSourceSync } from "../../app/use-agent-source-sync.js";
import { useAppState } from "../../state/app-state.js";
import { clearDeferredGuidanceStep, readDeferredGuidanceStep, reconcileInitialOnboarding, resolveInitialView } from "../../app/routes.js";
import { appActions } from "../../state/app-actions.js";
import type { AppClients } from "../../api/client-types.js";
import { mockBootstrap } from "./fixtures/bootstrap.js";
import { mountDesktopStyles } from "./fixtures/desktop-styles.js";
import { OnboardingPage } from "../onboarding-page.js";
import { streamFirstEncounterReport } from "../first-encounter-protocol.js";
const setAgentAccess = vi.hoisted(() => vi.fn(async (_granted: boolean) => {}));
vi.mock("../../api/collab-client.js", () => ({ createHttpCollabClient: () => ({ setAgentAccess }) }));
vi.mock("../first-encounter-protocol.js", () => ({ streamFirstEncounterReport: vi.fn() }));
vi.mock("../memory/memory-panel-prefetch.js", () => ({ scheduleMemoryPanelCachePrefetch: vi.fn() }));
vi.mock("../home-page.js", () => ({ HomePage: () => null }));
vi.mock("../../analytics/use-analytics.js", () => ({ useAnalytics: () => ({ track: vi.fn() }) }));
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

afterEach(() => {
  vi.useRealTimers();
  vi.clearAllMocks();
  localStorage.clear();
  sessionStorage.clear();
});

async function mountResume(permission: "unset" | "scan_only" | "scan_and_write_skill", blocked: "list" | "status" | "both" | "neither",
  options: { active?: boolean; conflict?: boolean; reportStatus?: "pending" | "shown" | "skipped"; userMode?: "account" | "byok" } = {}) {
  vi.useFakeTimers();
  const { active = false, conflict = false, reportStatus = "pending", userMode = "account" } = options;
  let online = blocked === "neither";
  const never = () => new Promise<never>(() => {});
  const startScan = vi.fn(async () => ({ jobId: "initial" }));
  const getMemoryPluginConflicts = vi.fn(async () => conflict ? [{ sourceId: "codex" }] : []);
  const installSkill = vi.fn(async () => {});
  const installPlugin = vi.fn(async () => {});
  const updateOnboarding = vi.fn(async (patch: Partial<typeof mockBootstrap.onboarding>) => patch);
  const markGuideFinished = vi.fn(async () => {});
  const clients = {
    config: { updateOnboarding, updatePreferredMode: vi.fn() },
    account: { markGuideFinished },
    agentSources: {
      startScan, getMemoryPluginConflicts, installSkill, installPlugin,
      listSources: vi.fn(async () => online || blocked === "status" ? [] : never()),
      getScanStatus: vi.fn(async () => online || blocked === "list" ? {
        active, status: active ? "running" : "idle", version: { generation: 1, sequence: 1 },
        progress: active ? { jobId: "automatic", sourceId: "all", phase: "scan", current: 1, total: 2 } : null
      } : never())
    }
  } as unknown as AppClients;
  let app!: ReturnType<typeof useAppState>;
  function Harness() {
    const { clients: current, setClients } = useApiClients();
    app = useAppState();
    const { dispatch } = app;
    useAgentSourceSync(current?.agentSources ?? null);
    useEffect(() => {
      setClients(clients);
      dispatch(appActions.startupLoading());
      dispatch(appActions.bootstrapLoaded({ ...mockBootstrap, app: { ...mockBootstrap.app, language: "zh-CN", userMode },
        onboarding: { ...mockBootstrap.onboarding, hasAcceptedTerms: true, scanPermission: permission, firstEncounterReportStatus: reportStatus }
      }, "/onboarding"));
    }, [dispatch, setClients]);
    return app.state.navigation.currentPath === "/onboarding" ? <OnboardingPage /> : <input />;
  }
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  await act(async () => { root.render(<AppProviders><Harness /></AppProviders>); });
  const advance = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
  return { container, startScan, getMemoryPluginConflicts, installSkill, installPlugin, updateOnboarding, markGuideFinished, advance, state: () => app.state,
    recover: () => { online = true; return advance(15_000); },
    close: () => { act(() => root.unmount()); container.remove(); } };
}

const report = { body: "本地采样报告", agents: [{ sourceId: "codex", name: "Codex", conversations: 3 }],
  emptyHistory: false, language: "zh-CN" as const, workspacePath: null, reportPrompt: "生成报告", relayPrompt: "接力" };

async function clickButton(label: string) {
  const button = Array.from(document.body.querySelectorAll("button")).find(item => item.textContent === label);
  expect(button?.disabled, label).toBe(false);
  await act(async () => { button!.click(); });
}

it("remembers a BYOK user's explicit skip after report failure, including after restart", async () => {
  vi.mocked(streamFirstEncounterReport).mockRejectedValueOnce(new Error("report failed"));
  const page = await mountResume("scan_only", "both", { userMode: "byok" });
  try {
    await clickButton("跳过此步骤");
    expect(page.updateOnboarding).toHaveBeenCalledWith(expect.objectContaining({ completed: true, firstEncounterReportStatus: "skipped" }));
    expect(page.markGuideFinished).not.toHaveBeenCalled();
    expect(page.state().navigation.currentPath).toBe("/main");
    sessionStorage.clear();
    expect(readDeferredGuidanceStep(sessionStorage)).toBe("nickname");
    const bootstrap = reconcileInitialOnboarding({ bootstrap: page.state().bootstrap! });
    expect(resolveInitialView({
      bootstrap, preferredMode: "full",
      modelConfig: { catalog: { modelAssignments: { byok: { agent: { candidates: ["local-agent"] } } } } }
    })).toBe("/main");
  } finally { page.close(); }
});

it.each(["account", "byok"] as const)("grants only the permissions displayed by Allow all in %s mode", async userMode => {
  vi.mocked(streamFirstEncounterReport).mockImplementation(() => new Promise(() => {}));
  const page = await mountResume("unset", "neither", { userMode });
  try {
    expect(page.container.textContent?.includes("在常用 Agent 中使用协作项目")).toBe(userMode === "account");
    await clickButton("全部允许");
    expect(page.getMemoryPluginConflicts).toHaveBeenCalledOnce();
    expect(streamFirstEncounterReport).toHaveBeenCalledOnce();
    if (userMode === "account") expect(setAgentAccess).toHaveBeenCalledExactlyOnceWith(true);
    else expect(setAgentAccess).not.toHaveBeenCalled();
  } finally { page.close(); }
});

it.each(["仅 Skill", "替换插件", "返回"])("waits for the plugin conflict choice before granting access or generating a report: %s", async choice => {
  vi.mocked(streamFirstEncounterReport).mockImplementation(() => new Promise(() => {}));
  const page = await mountResume("unset", "neither", { conflict: true });
  try {
    await clickButton("全部允许");
    expect(setAgentAccess).not.toHaveBeenCalled();
    expect(streamFirstEncounterReport).not.toHaveBeenCalled();
    expect(page.startScan).not.toHaveBeenCalled();
    await clickButton(choice);
    if (choice === "返回") {
      await clickButton("不允许");
      expect(page.state().bootstrap?.onboarding.scanPermission).toBe("none");
      expect(setAgentAccess).not.toHaveBeenCalled();
      expect(streamFirstEncounterReport).not.toHaveBeenCalled();
      expect(page.startScan).not.toHaveBeenCalled();
      expect(page.installSkill).not.toHaveBeenCalled();
      expect(page.installPlugin).not.toHaveBeenCalled();
    } else {
      expect(setAgentAccess).toHaveBeenCalledExactlyOnceWith(true);
      expect(streamFirstEncounterReport).toHaveBeenCalledOnce();
      expect(page.startScan).toHaveBeenCalledOnce();
      if (choice === "仅 Skill") expect(page.installSkill).toHaveBeenCalledExactlyOnceWith("codex");
      else expect(page.installPlugin).toHaveBeenCalledExactlyOnceWith("codex", { installType: "conflict_replace" });
    }
  } finally { page.close(); }
});

it("keeps a locally saved refusal and opens nickname even if cloud guide sync fails", async () => {
  const page = await mountResume("unset", "neither");
  try {
    page.markGuideFinished.mockRejectedValueOnce(new Error("offline"));
    await clickButton("不允许");
    expect(page.markGuideFinished).toHaveBeenCalledOnce();
    expect(page.state().bootstrap?.onboarding).toMatchObject({ completed: true, scanPermission: "none", firstEncounterReportStatus: "skipped" });
    expect(page.state().navigation.currentPath).toBe("/main");
    expect(readDeferredGuidanceStep(sessionStorage)).toBe("nickname");
  } finally { page.close(); }
});

it("retries a failed local completion without asking for the scan decision again", async () => {
  const page = await mountResume("unset", "neither");
  try {
    page.updateOnboarding.mockImplementationOnce(async patch => patch).mockRejectedValueOnce(new Error("disk full"));
    await clickButton("不允许");
    expect(page.container.textContent).toContain("新手引导保存失败");
    expect(readDeferredGuidanceStep(sessionStorage)).toBeNull();
    expect(page.markGuideFinished).not.toHaveBeenCalled();
    await clickButton("重试");
    expect(page.updateOnboarding).toHaveBeenCalledTimes(3);
    expect(page.state().bootstrap?.onboarding).toMatchObject({ completed: true, scanPermission: "none" });
    expect(page.state().navigation.currentPath).toBe("/main");
    expect(readDeferredGuidanceStep(sessionStorage)).toBe("nickname");
  } finally { page.close(); }
});

for (const permission of ["scan_only", "scan_and_write_skill"] as const) {
  it.each(["list", "status", "both"] as const)(`resumes ${permission} while %s is unavailable for 120s`, async blocked => {
    vi.mocked(streamFirstEncounterReport).mockImplementation(async (_, handlers) => {
      handlers.onAgents?.(report.agents);
      handlers.onDone(report, { streamed: true });
    });
    const page = await mountResume(permission, blocked);
    try {
      expect(streamFirstEncounterReport).toHaveBeenCalledOnce();
      expect(setAgentAccess).not.toHaveBeenCalled();
      expect(page.getMemoryPluginConflicts).toHaveBeenCalledTimes(permission === "scan_only" ? 0 : 1);
      await page.advance(2_100);
      expect(page.container.textContent).toContain(report.body);
      expect(page.state().bootstrap?.onboarding.firstEncounterReportStatus).toBe("shown");
      const next = Array.from(page.container.querySelectorAll("button")).find(button => button.textContent === "下一步")!;
      expect(next.disabled).toBe(false);
      if (blocked === "list") {
        await act(async () => { next.click(); });
        page.container.querySelector("input")!.value = "继续写";
      }
      await page.advance(117_900);
      expect(page.startScan).not.toHaveBeenCalled();
      await page.recover();
      await page.advance(15_000);
      expect(streamFirstEncounterReport).toHaveBeenCalledOnce();
      if (blocked === "list") {
        expect(page.startScan).not.toHaveBeenCalled();
        expect(page.container.querySelector("input")?.value).toBe("继续写");
      } else {
        expect(page.startScan).toHaveBeenCalledExactlyOnceWith({ mode: "initial_subset", sourceId: "all" });
        expect(page.container.textContent).toContain(report.body);
      }
    } finally { page.close(); }
  });
}

it("uses an automatic scan that is already running when Memory recovers during local sampling", async () => {
  vi.mocked(streamFirstEncounterReport).mockImplementation(() => new Promise(() => {}));
  const page = await mountResume("scan_only", "both", { active: true });
  try {
    await page.recover();
    expect(page.state().agentSources.isScanning).toBe(true);
    expect(page.startScan).not.toHaveBeenCalled();
    expect(streamFirstEncounterReport).toHaveBeenCalledOnce();
  } finally { page.close(); }
});

function expectCenteredBackdrop(dialog: Element) {
  const stylesheet = mountDesktopStyles();
  try {
    const backdrop = getComputedStyle(dialog.parentElement!);
    expect(backdrop.position).toBe("fixed");
    expect(backdrop.display).toBe("flex");
    expect(backdrop.alignItems).toBe("center");
    expect(backdrop.justifyContent).toBe("center");
  } finally {
    stylesheet.remove();
  }
}

it("keeps the existing plugin conflict choice ahead of the local report", async () => {
  vi.mocked(streamFirstEncounterReport).mockImplementation(async (_, handlers) => {
    handlers.onDone(report, { streamed: true });
  });
  const page = await mountResume("scan_and_write_skill", "both", { conflict: true });
  try {
    await page.advance(3_000);
    expect(page.container.textContent).not.toContain(report.body);
    expect(streamFirstEncounterReport).not.toHaveBeenCalled();
    const choice = document.body.querySelector('.memory-plugin-conflict-modal__backdrop [role="dialog"][aria-labelledby="memory-plugin-conflict-title"]')!;
    expect(choice.getAttribute("aria-modal")).toBe("true");
    expectCenteredBackdrop(choice);
    const skillOnly = Array.from(choice.querySelectorAll("button")).find(button => button.textContent === "仅 Skill")!;
    await act(async () => { skillOnly.click(); });
    expect(page.installSkill).toHaveBeenCalledExactlyOnceWith("codex");
    expect(setAgentAccess).not.toHaveBeenCalled();
    await page.advance(2_100);
    expect(page.container.textContent).toContain(report.body);
    expect(page.startScan).not.toHaveBeenCalled();
    expect(streamFirstEncounterReport).toHaveBeenCalledOnce();
  } finally { page.close(); }
});

it.each(["shown", "skipped"] as const)("never starts a new report for a %s report", async reportStatus => {
  const page = await mountResume("scan_only", "both", { reportStatus });
  try {
    await page.recover();
    expect(streamFirstEncounterReport).not.toHaveBeenCalled();
    expect(page.startScan).not.toHaveBeenCalled();
  } finally { page.close(); }
});

it("keeps the permission choice on pending/failure, allows retry, and only advances after server acknowledgement", async () => {
  let reject!: (error: Error) => void;
  let resolve!: (value: unknown) => void;
  const updateOnboarding = vi.fn().mockImplementationOnce(() => new Promise((_resolve, rejectPromise) => { reject = rejectPromise; }))
    .mockImplementationOnce(() => new Promise(resolvePromise => { resolve = resolvePromise; }))
    .mockImplementation(async (patch) => patch);
  const updateScanPreferences = vi.fn();
  const markGuideFinished = vi.fn(async () => undefined);
  const clients = {
    config: { updateOnboarding, updateScanPreferences, updatePreferredMode: vi.fn(async () => undefined) },
    account: { markGuideFinished },
  } as unknown as AppClients;
  let stateApi!: ReturnType<typeof useAppState>;
  function Harness() {
    const { setClients } = useApiClients();
    stateApi = useAppState();
    const { dispatch } = stateApi;
    useEffect(() => {
      setClients(clients);
      dispatch(appActions.bootstrapLoaded({ ...mockBootstrap, app: { ...mockBootstrap.app, userMode: "account", language: "zh-CN" } }, "/onboarding"));
    }, [setClients, dispatch]);
    return <OnboardingPage />;
  }
  const container = document.createElement("div"); document.body.append(container);
  const root = createRoot(container);
  const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    await act(async () => { root.render(<AppProviders><Harness /></AppProviders>); });
    const deny = () => Array.from(container.querySelectorAll("button")).find(button => button.textContent?.includes("不允许"))!;
    expect(deny()).toBeDefined();
    const dialog = container.querySelector('[role="dialog"][aria-labelledby="onboarding-scan-permission-title"]')!;
    expect(dialog.getAttribute("aria-modal")).toBe("true");
    expectCenteredBackdrop(dialog);
    expect(dialog.contains(deny())).toBe(true);
    expect(dialog.querySelectorAll("button")).toHaveLength(3);
    await act(async () => { deny().click(); deny().click(); });
    expect(updateOnboarding).toHaveBeenCalledTimes(1);
    expect(deny().disabled).toBe(true);
    expect(stateApi.state.bootstrap?.onboarding.scanPermission).toBe("unset");
    await act(async () => { reject(new Error("disk full")); });
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("保存扫描设置失败");
    expect(deny().disabled).toBe(false);
    expect(stateApi.state.bootstrap?.onboarding.currentStep).toBe("scan_permission_required");
    await act(async () => { deny().click(); });
    await act(async () => { resolve({ ...mockBootstrap.onboarding, scanPermission: "none", currentStep: "product_tour_required", firstEncounterReportStatus: "skipped" }); });
    expect(stateApi.state.bootstrap?.onboarding.scanPermission).toBe("none");
    expect(stateApi.state.bootstrap?.onboarding.currentStep).toBe("completed");
    expect(stateApi.state.navigation.currentPath).toBe("/main");
    expect(readDeferredGuidanceStep(window.sessionStorage)).toBe("nickname");
    expect(markGuideFinished).toHaveBeenCalledOnce();
    expect(updateScanPreferences).not.toHaveBeenCalled();
  } finally {
    act(() => root.unmount());
    clearDeferredGuidanceStep(window.sessionStorage);
    window.localStorage.removeItem("memmy.guidanceProgress.v1");
    container.remove();
    warning.mockRestore();
  }
});
