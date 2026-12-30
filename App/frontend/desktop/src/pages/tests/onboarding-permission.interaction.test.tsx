// @vitest-environment happy-dom
import { act, useEffect } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { AppProviders, useApiClients } from "../../app/providers.js";
import { useAgentSourceSync } from "../../app/use-agent-source-sync.js";
import { useAppState } from "../../state/app-state.js";
import { appActions } from "../../state/app-actions.js";
import type { AppClients } from "../../api/client-types.js";
import { mockBootstrap } from "./fixtures/bootstrap.js";
import { OnboardingPage } from "../onboarding-page.js";
import { streamFirstEncounterReport } from "../first-encounter-protocol.js";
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

async function mountResume(permission: "scan_only" | "scan_and_write_skill", blocked: "list" | "status" | "both",
  options: { active?: boolean; conflict?: boolean; reportStatus?: "pending" | "shown" | "skipped" } = {}) {
  vi.useFakeTimers();
  const { active = false, conflict = false, reportStatus = "pending" } = options;
  let online = false;
  const never = () => new Promise<never>(() => {});
  const startScan = vi.fn(async () => ({ jobId: "initial" }));
  const getMemoryPluginConflicts = vi.fn(async () => conflict ? [{ sourceId: "codex" }] : []);
  const installSkill = vi.fn(async () => {});
  const clients = {
    config: { updateOnboarding: vi.fn(async patch => patch), updatePreferredMode: vi.fn() },
    account: { markGuideFinished: vi.fn() },
    agentSources: {
      startScan, getMemoryPluginConflicts, installSkill,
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
      dispatch(appActions.bootstrapLoaded({ ...mockBootstrap, app: { ...mockBootstrap.app, language: "zh-CN", userMode: "account" },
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
  return { container, startScan, getMemoryPluginConflicts, installSkill, advance, state: () => app.state,
    recover: () => { online = true; return advance(15_000); },
    close: () => { act(() => root.unmount()); container.remove(); } };
}

const report = { body: "本地采样报告", agents: [{ sourceId: "codex", name: "Codex", conversations: 3 }],
  emptyHistory: false, language: "zh-CN" as const, workspacePath: null, reportPrompt: "生成报告", relayPrompt: "接力" };

for (const permission of ["scan_only", "scan_and_write_skill"] as const) {
  it.each(["list", "status", "both"] as const)(`resumes ${permission} while %s is unavailable for 120s`, async blocked => {
    vi.mocked(streamFirstEncounterReport).mockImplementation(async (_, handlers) => {
      handlers.onAgents?.(report.agents);
      handlers.onDone(report, { streamed: true });
    });
    const page = await mountResume(permission, blocked);
    try {
      expect(streamFirstEncounterReport).toHaveBeenCalledOnce();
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

it("keeps the existing plugin conflict choice ahead of the local report", async () => {
  vi.mocked(streamFirstEncounterReport).mockImplementation(async (_, handlers) => {
    handlers.onDone(report, { streamed: true });
  });
  const page = await mountResume("scan_and_write_skill", "both", { conflict: true });
  try {
    await page.advance(3_000);
    expect(page.container.textContent).not.toContain(report.body);
    const dialog = document.querySelector('[role="dialog"]')!;
    await act(async () => { dialog.querySelectorAll("button")[1]!.click(); });
    expect(page.installSkill).toHaveBeenCalledExactlyOnceWith("codex");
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
    .mockImplementationOnce(() => new Promise(resolvePromise => { resolve = resolvePromise; }));
  const updateScanPreferences = vi.fn();
  const clients = { config: { updateOnboarding, updateScanPreferences } } as unknown as AppClients;
  let stateApi!: ReturnType<typeof useAppState>;
  function Harness() {
    const { setClients } = useApiClients();
    stateApi = useAppState();
    const { dispatch } = stateApi;
    useEffect(() => {
      setClients(clients);
      dispatch(appActions.bootstrapLoaded({ ...mockBootstrap, app: { ...mockBootstrap.app, language: "zh-CN" } }, "/onboarding"));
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
    expect(stateApi.state.bootstrap?.onboarding.currentStep).toBe("product_tour_required");
    expect(updateScanPreferences).not.toHaveBeenCalled();
  } finally { act(() => root.unmount()); container.remove(); warning.mockRestore(); }
});
