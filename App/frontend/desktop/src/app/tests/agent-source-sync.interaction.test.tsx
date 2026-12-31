// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { AgentSourceScanStatusResponse, AgentSourceView } from "@memmy/local-api-contracts";
import type { DesktopMemoryStartupState } from "@memmy/desktop-interface";
import type { AgentSourceClient } from "../../api/agent-source-client.js";
import { I18nProvider } from "../../i18n/i18n-provider.js";
import { appActions as actions } from "../../state/app-actions.js";
import { AppStateProvider, useAppState } from "../../state/app-state.js";
import { creditErrorPreviewBootstrap } from "../credits-error-preview-bootstrap.js";
import { useAgentSourceSync } from "../use-agent-source-sync.js";
import { startAgentSourceScan } from "../../pages/memory-source-scan.js";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const idle = { active: false, progress: null, status: "idle", version: { generation: 1, sequence: 0 } } as const;
const source = { sourceId: "test", displayName: "Test" } as AgentSourceView;
const listSources = vi.fn<AgentSourceClient["listSources"]>();
const getScanStatus = vi.fn<AgentSourceClient["getScanStatus"]>();
const client = { listSources, getScanStatus } as AgentSourceClient;
let app: ReturnType<typeof useAppState>;
let reconcile: ReturnType<typeof useAgentSourceSync>;
let root: Root;

function Host() {
  app = useAppState();
  reconcile = useAgentSourceSync(client);
  return null;
}

async function mount() {
  await act(async () => {
    root.render(<AppStateProvider><I18nProvider language="zh-CN"><Host /></I18nProvider></AppStateProvider>);
  });
  await act(async () => {
    app.dispatch(actions.startupLoading());
    app.dispatch(actions.bootstrapLoaded(creditErrorPreviewBootstrap(), "/main"));
    app.dispatch(actions.accountUpdated({ userId: "first" }));
  });
}

const advance = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });

beforeEach(() => {
  vi.useFakeTimers();
  root = createRoot(document.createElement("div"));
  listSources.mockReset().mockResolvedValue([source]);
  getScanStatus.mockReset().mockResolvedValue(idle);
});

afterEach(() => {
  act(() => root.unmount());
  Reflect.deleteProperty(window, "memmy");
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it("keeps Home ready for 120s with no replies, retries independently and ignores abandoned requests", async () => {
  let oldList!: (items: AgentSourceView[]) => void;
  let oldStatus!: (value: AgentSourceScanStatusResponse) => void;
  listSources.mockImplementationOnce(() => new Promise(resolve => { oldList = resolve; }));
  getScanStatus.mockImplementationOnce(() => new Promise(resolve => { oldStatus = resolve; }));
  listSources.mockImplementation(() => new Promise(() => {}));
  getScanStatus.mockImplementation(() => new Promise(() => {}));
  await mount();
  expect(app.state.navigation.currentPath).toBe("/main");
  expect(app.state.agentSources.sourcesStatus).toBe("pending");
  expect(app.state.agentSources.scanStamp).toBeUndefined();
  reconcile("connected");
  await advance(9_999);
  expect(listSources).toHaveBeenCalledOnce();
  expect(getScanStatus).toHaveBeenCalledOnce();
  await advance(110_000);
  expect(listSources.mock.calls[0]![0]!.signal!.aborted).toBe(true);
  expect(getScanStatus.mock.calls[0]![0]!.signal!.aborted).toBe(true);
  expect(app.state.startup).toMatchObject({ status: "ready", message: null });
  expect(app.state.agentSources.error).toBeNull();
  listSources.mockResolvedValue([]);
  getScanStatus.mockResolvedValue(idle);
  await advance(1);
  expect(app.state.agentSources.sourcesStatus).toBe("ready");
  expect(app.state.agentSources.scanStamp?.status).toBe("idle");
  await act(async () => {
    oldList([source]);
    oldStatus({ ...idle, version: { generation: 9, sequence: 9 } });
  });
  expect(app.state.agentSources.items).toEqual([]);
  expect(app.state.agentSources.scanStamp?.version).toEqual(idle.version);
  const counts = [listSources.mock.calls.length, getScanStatus.mock.calls.length];
  reconcile("heartbeat");
  await advance(60_000);
  expect([listSources.mock.calls.length, getScanStatus.mock.calls.length]).toEqual(counts);
});

it("retries just the missing list and preserves a valid list on a later timeout", async () => {
  listSources.mockRejectedValueOnce(new Error("timeout"));
  await mount();
  expect(app.state.agentSources.scanStamp?.version).toEqual(idle.version);
  await advance(5_000);
  expect(app.state.agentSources.items).toEqual([source]);
  listSources.mockRejectedValueOnce(new Error("timeout")).mockResolvedValue([]);
  await act(async () => { app.dispatch(actions.agentSourcesRefreshRequested()); });
  expect(app.state.agentSources.items).toEqual([source]);
  await advance(5_000);
  expect(app.state.agentSources.items).toEqual([]);
  expect(getScanStatus).toHaveBeenCalledOnce();
});

it("merges manual additions into the latest list without accepting partial statistics as ready", async () => {
  const codex = { ...source, sourceId: "codex", messageCount: 55 };
  const manual = { ...source, sourceId: "manual", messageCount: 0 };
  let finish!: (items: AgentSourceView[]) => void;
  listSources.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; })).mockRejectedValue(new Error("offline"));
  await mount();
  const generation = app.state.agentSources.scanStateSyncGeneration;
  await act(async () => { app.dispatch(actions.agentSourceManualAdded(manual, generation)); });
  await act(async () => { finish([]); });
  expect(app.state.agentSources).toMatchObject({ sourcesStatus: "pending", items: [manual] });
  listSources.mockResolvedValue([codex, { ...manual, messageCount: 3 }]);
  await advance(5_000);
  expect(app.state.agentSources.sourcesStatus).toBe("ready");
  const complete = app.state.agentSources.items;
  expect(complete).toEqual([codex, { ...manual, messageCount: 3 }]);
  listSources.mockRejectedValue(new Error("offline"));
  await act(async () => { app.dispatch(actions.agentSourceManualAdded(manual, generation)); });
  expect(app.state.agentSources).toMatchObject({ sourcesStatus: "stale", items: complete });
  await act(async () => { app.dispatch(actions.accountUpdated({ userId: "other" })); });
  await act(async () => { app.dispatch(actions.agentSourceManualAdded(manual, generation)); });
  expect(app.state.agentSources.items).toEqual([]);
  expect(listSources.mock.calls.every(([options]) => options?.requireMemory)).toBe(true);
});

it("continues strict reads on Home after the 12-second scan fallback until statistics recover", async () => {
  const codex = { ...source, messageCount: 55 };
  listSources.mockRejectedValue(new Error("offline"));
  await mount();
  await act(async () => {
    await startAgentSourceScan({ clients: { agentSources: { startScan: async () => ({ jobId: "j" }) } },
      dispatch: app.dispatch, queuedMessage: "queued", scheduleFallback: (fn, delay) => setTimeout(fn, delay) });
  });
  await advance(12_000);
  expect(app.state.agentSources.sourcesStatus).toBe("pending");
  listSources.mockResolvedValue([codex]);
  await advance(5_000);
  expect(listSources.mock.calls.every(([options]) => options?.requireMemory)).toBe(true);
  expect(app.state.agentSources).toMatchObject({ sourcesStatus: "ready", items: [codex] });
});

it("recovers a missing scan snapshot on Home without overlapping heartbeats or losing newer progress", async () => {
  let resolve!: (value: AgentSourceScanStatusResponse) => void;
  getScanStatus.mockResolvedValueOnce({
    active: false, progress: null, unavailable: { code: "memory_layer_unavailable", message: "busy" }
  }).mockImplementationOnce(() => new Promise(done => { resolve = done; }));
  await mount();
  expect(app.state.agentSources.scanStamp).toBeUndefined();
  await advance(5_000);
  reconcile("heartbeat");
  reconcile("connected");
  expect(getScanStatus).toHaveBeenCalledTimes(2);
  const progress = { ...idle, phase: "scan" as const, jobId: "new", sourceId: "all", status: "running" as const,
    current: 1, total: 2, version: { generation: 1, sequence: 3 } };
  await act(async () => { app.dispatch(actions.agentSourceScanProgressReceived(progress)); });
  await act(async () => { resolve(idle); });
  expect(app.state.agentSources.scanProgress).toEqual(progress);
  expect(app.state.agentSources.scanUnavailable).toBeNull();
  getScanStatus.mockRejectedValueOnce(new Error("timeout"));
  await act(async () => { reconcile("heartbeat"); });
  getScanStatus.mockResolvedValue({ ...idle, version: { generation: 1, sequence: 4 } });
  await advance(5_000);
  expect(app.state.agentSources.isScanning).toBe(false);
  expect(listSources).toHaveBeenCalledOnce();
});

it("replaces an unfinished read when a refresh invalidates its source data", async () => {
  let finish!: (items: AgentSourceView[]) => void;
  listSources.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  await mount();
  await act(async () => { app.dispatch(actions.agentSourcesRefreshRequested()); });
  expect(listSources.mock.calls[0]![0]!.signal!.aborted).toBe(true);
  await act(async () => { finish([]); });
  expect(app.state.agentSources.items).toEqual([source]);
  expect(getScanStatus).toHaveBeenCalledOnce();
});

it("waits for the existing managed readiness signal in the background", async () => {
  let notify!: (state: DesktopMemoryStartupState) => void;
  const watch = vi.fn(async () => ({ status: "waiting", phase: "upgrading", startedAt: Date.now(), confirmed: true }));
  Object.defineProperty(window, "memmy", { configurable: true, value: {
    watchMemoryStartup: watch,
    onMemoryStartup: (listener: typeof notify) => { notify = listener; return () => {}; }
  } });
  await mount();
  await advance(150_000);
  expect(watch).toHaveBeenCalledWith(false);
  expect(app.state.navigation.currentPath).toBe("/main");
  expect(listSources).not.toHaveBeenCalled();
  expect(getScanStatus).not.toHaveBeenCalled();
  await act(async () => { notify({ status: "ready" }); });
  expect(app.state.agentSources.items).toEqual([source]);
  expect(getScanStatus).toHaveBeenCalledOnce();
});

it.each(["account", "restart", "clear"])("invalidates in-flight results across %s", async transition => {
  let finish!: (items: AgentSourceView[]) => void;
  let finishStatus!: (value: AgentSourceScanStatusResponse) => void;
  listSources.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; })).mockResolvedValue([]);
  getScanStatus.mockImplementationOnce(() => new Promise(resolve => { finishStatus = resolve; }));
  await mount();
  await act(async () => {
    app.dispatch(transition === "account" ? actions.accountUpdated({ userId: "second" })
      : transition === "clear" ? actions.agentSourceClearStarted(null) : actions.agentSourceRestartStarted(null));
  });
  await act(async () => {
    finish([source]);
    finishStatus({ ...idle, version: { generation: 9, sequence: 1 } });
    reconcile("connected");
  });
  expect(app.state.agentSources.items).toEqual([]);
  if (transition === "account") {
    expect(app.state.agentSources.scanStamp?.version).toEqual(idle.version);
    expect(app.state.agentSources.sourcesStatus).toBe("ready");
  } else {
    expect(app.state.agentSources.scanStateSyncRequired).toBe(true);
    expect(app.state.agentSources.scanStamp).toBeUndefined();
    expect(getScanStatus).toHaveBeenCalledOnce();
  }
});

it("counts timeout, rejection and unavailable once each, discarding late failures and resetting on equal version", async () => {
  await mount();
  const progress = { jobId: "current", sourceId: "codex", phase: "skills" as const, current: 328, total: 420,
    version: { generation: 1, sequence: 1 } };
  await act(async () => app.dispatch(actions.agentSourceScanProgressReceived(progress)));
  let late!: (error: Error) => void;
  getScanStatus.mockImplementationOnce(() => new Promise((_, reject) => { late = reject; }))
    .mockRejectedValueOnce(new Error("offline"))
    .mockResolvedValueOnce({ active: false, progress: null, unavailable: { code: "memory_layer_unavailable", message: "timeout" } })
    .mockResolvedValueOnce({ active: true, progress, version: progress.version });
  reconcile("heartbeat");
  await advance(10_000);
  expect(app.state.agentSources.scanQueryFailures?.count).toBe(1);
  await advance(5_000);
  await act(async () => late(new Error("late rejection")));
  expect(app.state.agentSources.scanQueryFailures?.count).toBe(2);
  expect(app.state.agentSources.scanUnavailable).toBeNull();
  await advance(5_000);
  expect(app.state.agentSources.scanQueryFailures?.count).toBe(3);
  expect(app.state.agentSources.scanUnavailable).toBeTruthy();
  await advance(5_000);
  expect(app.state.agentSources.scanQueryFailures).toBeUndefined();
  expect(app.state.agentSources.scanUnavailable).toBeNull();
  expect(app.state.agentSources.scanProgress).toEqual(progress);
  getScanStatus.mockImplementationOnce(() => new Promise(() => {}));
  reconcile("heartbeat");
  await act(async () => app.dispatch(actions.agentSourceScanProgressReceived({
    ...progress, jobId: "new", version: { generation: 1, sequence: 2 }
  })));
  await advance(10_000);
  expect(app.state.agentSources.scanQueryFailures).toBeUndefined();
});
