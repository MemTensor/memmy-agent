// @vitest-environment happy-dom
import { StrictMode, act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MemmySideDiveBridge, SideDivePermissions, SideDiveSetup } from "@memmy/desktop-interface";
import { I18nProvider } from "../../i18n/i18n-provider.js";
import {
  clearSideDiveCloud,
  hasSideDive,
  hasVisitedSideDive,
  pendingSideDiveCloud,
  rememberSideDiveRestart,
  sideDiveRestart,
} from "../../app/side-dive-entry.js";
import { LoginPage } from "../login-page.js";
import { SideDivePage } from "../side-dive-page.js";
import { PermissionDialog } from "../side-dive-permissions.js";
import { WelcomePage } from "../welcome-page.js";

const mock = vi.hoisted(() => ({
  dispatch: vi.fn(),
  login: vi.fn(),
  reset: vi.fn(),
  persist: vi.fn(),
  state: {
    navigation: { history: ["/main", "/side-dive"], preferredMode: "full" },
    account: { userId: "" },
    bootstrap: {
      app: { userMode: "byok" },
      onboarding: { completed: true, currentStep: "completed", firstEncounterReportStatus: "skipped" },
    },
  },
}));
vi.mock("../../state/app-state.js", () => ({
  useAppState: () => ({ state: mock.state, dispatch: mock.dispatch }),
}));
vi.mock("../../app/providers.js", () => ({
  useApiClients: () => ({ clients: {} }),
}));
vi.mock("../app-frame.js", () => ({ AppFrame: ({ children }: { children: ReactNode }) => <>{children}</> }));
vi.mock("../../analytics/use-analytics.js", () => ({ useAnalytics: () => ({ track: vi.fn() }) }));
vi.mock("../../analytics/analytics-context.js", () => ({ setAnalyticsUserId: vi.fn() }));
vi.mock("../../app/login-mode.js", () => ({ persistLoginModeSelection: mock.persist }));
vi.mock("../../components/use-verification-code-auth.js", () => ({
  useVerificationCodeAuth: () => ({ login: mock.login, resetInteractionState: mock.reset }),
}));
vi.mock("../../components/use-social-login.js", () => ({ useSocialLogin: () => ({ reset: mock.reset }) }));
vi.mock("../../components/auth-code-form.js", () => ({
  AuthCodeForm: (props: { onSubmit(values: object): void }) => (
    <button onClick={() => props.onSubmit({})}>提交</button>
  ),
}));

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const granted: SideDivePermissions = {
  helperAvailable: true,
  screenRecording: "granted",
  captureStatus: "verified",
  microphone: "granted",
  accessibility: "granted",
};
let bridge: MemmySideDiveBridge;
let root: Root;
const done = vi.fn();
const body = () => document.body.textContent || "";
const findButton = (name: string) =>
  [...document.querySelectorAll("button")].find((button) => button.textContent?.trim() === name);
async function render(element: ReactNode, language = "zh-CN") {
  await act(async () =>
    root.render(
      <StrictMode>
        <I18nProvider language={language}>{element}</I18nProvider>
      </StrictMode>,
    ),
  );
}
async function click(name: string) {
  const button = findButton(name);
  expect(button, name).toBeDefined();
  await act(async () => button!.click());
}
function permissions() {
  return <PermissionDialog bridge={bridge} cancel={vi.fn()} switchModel={vi.fn()} done={done} />;
}

function mockReadySetup(source: NonNullable<SideDiveSetup["source"]> = "codex") {
  const realtime = source === "codex" || source === "omni";
  vi.mocked(bridge.setup).mockResolvedValue({ ready: true, signedIn: false, source, supportsThinking: !realtime });
  vi.mocked(bridge.status).mockResolvedValue({
    preferences: {
      shortcut: "", speed: "balanced", instructions: "", position: "center",
      connection: realtime ? "realtime" : "chat", thinkingEnabled: false,
    },
    model: { name: source, realtime },
    open: false,
    shortcutAvailable: true,
  });
}

async function renderSettings() {
  mockReadySetup();
  await render(<SideDivePage bridge={bridge} />);
}

beforeEach(() => {
  vi.clearAllMocks();
  const storage = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    setItem: (key: string, value: string) => storage.set(key, value),
    getItem: (key: string) => storage.get(key) ?? null,
    removeItem: (key: string) => storage.delete(key),
  });
  mock.state.navigation.history = ["/main", "/side-dive"];
  mock.state.account.userId = "";
  mock.state.bootstrap.app.userMode = "byok";
  mock.login.mockResolvedValue({
    invitationResult: { status: "not_provided" },
    session: { authenticated: true, profile: { userId: "fixture", hasFinishedGuide: true } },
  });
  const container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  const setup: SideDiveSetup = { ready: false, signedIn: false };
  bridge = {
    setup: vi.fn().mockResolvedValue(setup),
    permissions: vi.fn().mockResolvedValue(granted),
    select: vi.fn().mockResolvedValue({ ok: true }),
    activate: vi.fn().mockResolvedValue({ ok: true }),
    cancelSelection: vi.fn().mockResolvedValue(undefined),
    open: vi.fn(),
    status: vi.fn(),
    configure: vi.fn(),
  };
  window.memmy = {
    platform: "darwin",
    sideDive: bridge,
    getComputerHistoryPermissionSessionId: vi.fn().mockResolvedValue("session"),
    restartForComputerHistoryPermissions: vi.fn().mockResolvedValue(undefined),
    guideMemmyPermission: vi.fn().mockResolvedValue(true),
    requestMicrophoneAccess: vi.fn().mockResolvedValue("denied"),
    openExternal: vi.fn().mockResolvedValue(undefined),
  } as unknown as NonNullable<Window["memmy"]>;
});
afterEach(() => {
  act(() => root.unmount());
  document.body.replaceChildren();
  Reflect.deleteProperty(window, "memmy");
  clearSideDiveCloud();
  rememberSideDiveRestart();
  vi.unstubAllGlobals();
});

describe("SideDive memory index", () => {
  afterEach(() => vi.useRealTimers());

  const usable = "无需等待，现在就可以使用 SideDive";
  const card = () => document.querySelector(".sd-index")!;
  const title = () => card().querySelector('[role="status"]')?.textContent;
  const progress = () => card().querySelector(".sd-index-progress")?.textContent;
  const bar = () => card().querySelector('[role="progressbar"]');
  const advance = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });

  it("shows availability before the first read settles and throughout the preparation phase", async () => {
    vi.useFakeTimers();
    let finish!: () => void;
    bridge.indexStatus = vi.fn<NonNullable<MemmySideDiveBridge["indexStatus"]>>()
      .mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve({ state: "loading", percent: 0 }); }))
      .mockResolvedValue({ state: "building", percent: 0 });
    await renderSettings();
    const hint = card().querySelector("strong");
    expect(hint?.textContent).toBe(usable);
    expect(title()).toBe("正在检查已有记忆");
    expect(bar()).toBeNull();
    expect(progress()).toBeUndefined();
    expect(findButton("打开 SideDive")?.disabled).toBe(false);
    await act(async () => finish());
    expect(title()).toBe("正在检查已有记忆");
    expect(card().querySelector("strong")).toBe(hint);
    expect(bar()).toBeNull();
    await advance(3000);
    expect(progress()).toBe("已整理 0% · 正在估算时间");
    expect(card().querySelector("strong")).toBe(hint);
    expect(findButton("打开 SideDive")?.disabled).toBe(false);
  });

  it("shows live progress without opening SideDive and collapses to the ready title", async () => {
    vi.useFakeTimers();
    const status = vi.fn<NonNullable<MemmySideDiveBridge["indexStatus"]>>()
      .mockResolvedValueOnce({ state: "building", percent: 3 })
      .mockResolvedValueOnce({ state: "building", percent: 38, remainingSeconds: 241 })
      .mockResolvedValueOnce({ state: "paused", percent: 38, remainingSeconds: 241 })
      .mockResolvedValueOnce({ state: "building", percent: 91, remainingSeconds: 60 })
      .mockResolvedValueOnce({ state: "building", percent: 94, remainingSeconds: 59 })
      .mockResolvedValueOnce({ state: "retrying", percent: 98, remainingSeconds: 15 })
      .mockResolvedValue({ state: "ready", percent: 100 });
    bridge.indexStatus = status;
    await renderSettings();
    expect(status).toHaveBeenCalledOnce();
    function check(label: string, percent: number, detail: string) {
      expect(title()).toBe(label);
      expect(progress()).toBe(detail);
      expect(bar()?.getAttribute("aria-valuenow")).toBe(String(percent));
      expect(card().querySelector("strong")?.textContent).toBe(usable);
      expect(card().textContent).not.toMatch(/向量|索引|BGE|512 维|Token/);
    }
    check("正在后台整理记忆", 3, "已整理 3% · 正在估算时间");
    await advance(1000);
    check("正在后台整理记忆", 38, "已整理 38% · 还需约 5 分钟");
    await advance(1000);
    check("记忆整理已暂停", 38, "已整理 38% · 稍后自动恢复");
    await advance(1000);
    check("正在后台整理记忆", 91, "已整理 91% · 还需约 1 分钟");
    await advance(1000);
    check("正在后台整理记忆", 94, "已整理 94% · 剩余不到 1 分钟");
    await advance(1000);
    check("正在等待重试", 98, "已整理 98%");
    await advance(3000);
    expect(title()).toBe("记忆已就绪");
    expect(bar()).toBeNull();
    expect(progress()).toBeUndefined();
    expect(card().textContent).not.toMatch(/无需等待|100%|试着问/);
    expect(card().querySelector('[aria-label="了解记忆整理"]')).not.toBeNull();
    expect(bridge.open).not.toHaveBeenCalled();
    expect(bridge.activate).not.toHaveBeenCalled();
    await render(<div />);
    await advance(5000);
    expect(status).toHaveBeenCalledTimes(7);
  });

  it("keeps processing and model details in a keyboard-accessible tooltip", async () => {
    bridge.indexStatus = vi.fn().mockResolvedValue({ state: "loading", percent: 0 });
    await renderSettings();
    const tip = card().querySelector<HTMLElement>('[role="tooltip"]')!;
    const info = card().querySelector<HTMLButtonElement>('[aria-label="了解记忆整理"]')!;
    expect(info.getAttribute("aria-describedby")).toBe(tip.id);
    expect(tip.textContent).toContain("本机整理已处理的历史对话和电脑活动记录，不消耗模型额度");
    expect(tip.textContent).toContain("使用 Codex 时");
    expect(tip.textContent).toContain("其他模型使用 Memmy 的通用记忆检索");
    await act(async () => {
      info.focus();
      info.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(tip.hidden).toBe(true);
    await act(async () => { info.blur(); info.focus(); });
    expect(tip.hidden).toBe(false);
  });

  it("recovers from read errors, stops when hidden and never overlaps slow requests", async () => {
    vi.useFakeTimers();
    let finish!: () => void;
    const status = vi.fn<NonNullable<MemmySideDiveBridge["indexStatus"]>>()
      .mockRejectedValueOnce(new Error("offline"))
      .mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve({ state: "ready", percent: 100 }); }))
      .mockResolvedValue({ state: "disabled", percent: 0 });
    bridge.indexStatus = status;
    await renderSettings();
    expect(title()).toBe("暂时无法查看记忆整理进度");
    expect(card().querySelector("strong")?.textContent).toBe(usable);
    expect(progress()).toBeUndefined();
    expect(bar()).toBeNull();
    expect(findButton("打开 SideDive")?.disabled).toBe(false);
    const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(true);
    try {
      document.dispatchEvent(new Event("visibilitychange"));
      await advance(5000);
      expect(status).toHaveBeenCalledOnce();
      hidden.mockReturnValue(false);
      document.dispatchEvent(new Event("visibilitychange"));
      await advance(5000);
      expect(status).toHaveBeenCalledTimes(2);
      await act(async () => finish());
      expect(title()).toBe("记忆已就绪");
      await advance(3000);
      expect(document.querySelector(".sd-index")).toBeNull();
    } finally { hidden.mockRestore(); }
  });

  it("localizes availability, progress and completion in English", async () => {
    vi.useFakeTimers();
    mockReadySetup();
    bridge.indexStatus = vi.fn<NonNullable<MemmySideDiveBridge["indexStatus"]>>()
      .mockResolvedValueOnce({ state: "building", percent: 38, remainingSeconds: 300 })
      .mockResolvedValue({ state: "ready", percent: 100 });
    await render(<SideDivePage bridge={bridge} />, "en-US");
    expect(title()).toBe("Organizing memories in the background");
    expect(progress()).toBe("38% organized · About 5 min left");
    expect(card().querySelector("strong")?.textContent).toBe("No need to wait. You can use SideDive now.");
    expect(card().textContent).not.toMatch(/index|vector|BGE|dimensions|tokens/i);
    await advance(1000);
    expect(title()).toBe("Memories are ready");
    expect(card().querySelector("strong")).toBeNull();
    expect(bar()).toBeNull();
  });

  it("skips the index on other routes", async () => {
    bridge.indexStatus = vi.fn();
    mockReadySetup("omni");
    await render(<SideDivePage bridge={bridge} />);
    expect(document.querySelector(".sd-index")).toBeNull();
    expect(bridge.indexStatus).not.toHaveBeenCalled();
  });
});

describe("SideDive setup", () => {
  it("restores a previous visit only for its owner and consumes pending setup once", () => {
    localStorage.setItem("memmy.skyDive.visited.account.alice", "1");
    localStorage.setItem("memmy.skyDive.permissionSetup", JSON.stringify({ session: "earlier" }));
    expect(hasVisitedSideDive("alice")).toBe(true);
    expect(hasVisitedSideDive(null)).toBe(false);
    expect(hasVisitedSideDive("bob")).toBe(false);
    expect(sideDiveRestart()?.session).toBe("earlier");
    rememberSideDiveRestart("current");
    expect(sideDiveRestart()?.session).toBe("current");
    rememberSideDiveRestart();
    expect(sideDiveRestart()).toBeUndefined();
  });

  it("keeps the welcome page free of SideDive entry points on supported Macs", async () => {
    mock.state.navigation.history = ["/welcome"];
    mock.state.bootstrap.app.userMode = "unset";
    expect(hasSideDive()).toBe(true);
    await render(<WelcomePage />);
    expect(findButton("提交")).toBeDefined();
    expect(body()).toContain("使用自定义大模型 API Key");
    expect(body()).not.toContain("SideDive");
    expect(bridge.setup).not.toHaveBeenCalled();
  });
  it("does not contact a model or prompt for permissions on entry", async () => {
    expect(hasSideDive()).toBe(true);
    await render(<SideDivePage bridge={bridge} />);
    for (const choice of ["退出", "使用自定义模型", "使用 Memmy 云服务", "使用本机 Codex 额度"])
      expect(body()).toContain(choice);
    expect(body()).not.toMatch(/GPT-6\.1 Terra|sd-fast/);
    const cards = [...document.querySelectorAll(".sd-model-list > li")];
    expect(cards.map(card => card.querySelector("h3")?.textContent)).toEqual([
      "本机 Codex首选", "千问 Omni", "Memmy 云服务或自定义模型",
    ]);
    expect(cards[1]?.textContent).toContain("导致实际执行效果并不理想");
    expect(cards[1]?.textContent).toContain("千问 Omni 实时协议");
    expect(cards[2]?.textContent).toContain("DeepSeek 等模型");
    expect(cards[2]?.textContent).toContain("消耗积分");
    expect(cards[2]?.textContent).toContain("「OpenAI 兼容协议」并配置实时语音识别");
    expect(findButton("退出")?.className).toBe(findButton("使用 Memmy 云服务")?.className);
    expect(bridge.select).not.toHaveBeenCalled();
    expect(bridge.permissions).not.toHaveBeenCalled();
    await click("退出");
    expect(hasVisitedSideDive(null)).toBe(false);
    expect(mock.dispatch).toHaveBeenCalledWith({ type: "navigation/changed", path: "/main" });
    Object.assign(window.memmy!, { platform: "win32" });
    expect(hasSideDive()).toBe(false);
  });
  it.each(["zh-CN", "en-US"])("keeps the Codex setup, progress and access error copy consistent in %s", async language => {
    const en = language === "en-US";
    let rejectPlan!: () => void;
    vi.mocked(bridge.select).mockImplementationOnce(() => new Promise(resolve => {
      rejectPlan = () => resolve({ ok: false, error: "codexPlan" });
    }));
    await render(<SideDivePage bridge={bridge} />, language);
    expect(body()).toContain(en ? "Try SideDive" : "体验 SideDive");
    const marks = [...document.querySelectorAll("svg.sd-mark")];
    expect(marks.length).toBeGreaterThan(0);
    const gradients = marks.flatMap(mark => [...mark.querySelectorAll("linearGradient")].map(node => node.id));
    expect(new Set(gradients).size).toBe(3 * marks.length);
    for (const mark of marks) expect(mark.querySelectorAll("rect")).toHaveLength(5);
    const consent = document.querySelector(".sd-model-consent")?.textContent;
    expect(consent).toContain(en ? "OpenAI’s model service" : "Codex 登录信息连接 OpenAI");
    expect(consent).toContain(en ? "usage counts against your account" : "用量由你的账号承担");
    expect(consent).toContain(en ? "Audio and relevant screen images" : "语音和相关屏幕画面");
    expect(body()).toContain(en ? "Qwen Omni Realtime" : "千问 Omni 实时协议");
    expect(body()).not.toMatch(/sd-fast|并检查账号是否可以使用该服务|and check your access/i);
    await click(en ? "Use local Codex quota" : "使用本机 Codex 额度");
    expect(body()).toContain(en ? "realtime connection" : "实时连接");
    expect(body()).not.toMatch(/sd-fast|验证期间不会读取|without accessing your screen or microphone/i);
    await act(async () => rejectPlan());
    expect(body()).toContain(en ? "model permissions" : "模型使用权限");
    expect(body()).not.toMatch(/sd-fast/i);
  });
  it.each(["本机 Codex", "使用本机 Codex 额度"])("checks Codex once and shows login recovery via %s", async choice => {
    vi.mocked(bridge.select).mockResolvedValue({ ok: false, error: "codexLogin" });
    await render(<SideDivePage bridge={bridge} />);
    await click(choice);
    expect(bridge.select).toHaveBeenCalledExactlyOnceWith({ source: "codex" });
    expect(body()).toContain("请打开 Codex");
    expect(bridge.permissions).not.toHaveBeenCalled();
  });
  it("opens Omni from its card without carrying over errors or visiting the protocol picker", async () => {
    vi.mocked(bridge.setup).mockResolvedValue({ ready: false, signedIn: false, issue: "codexLogin" });
    await render(<SideDivePage bridge={bridge} />);
    expect(document.querySelector('[role="alert"]')).not.toBeNull();
    await click("千问 Omni");
    expect(document.querySelector(".sd-dialog h2")?.textContent).toBe("配置千问 Omni");
    expect(document.querySelector(".sd-protocol, #sd-model fieldset, [role=alert]")).toBeNull();
    expect(document.querySelectorAll('#sd-model input[type="password"][required]')).toHaveLength(1);
    expect(bridge.select).not.toHaveBeenCalled();
    await click("返回");
    expect(document.querySelectorAll(".sd-model-card button")).toHaveLength(3);
    expect(bridge.permissions).not.toHaveBeenCalled();
  });
  it("reuses the saved Omni configuration from the card when switching models", async () => {
    mockReadySetup();
    const model = { model: "saved-omni", url: "wss://example.test/realtime" };
    vi.mocked(bridge.setup).mockResolvedValue({
      ready: true, signedIn: true, source: "codex", saved: { source: "omni", model },
    });
    await render(<SideDivePage bridge={bridge} />);
    await click("切换模型");
    await click("千问 Omni");
    expect(document.querySelector<HTMLInputElement>('#sd-model input[type="password"]')?.required).toBe(false);
    expect(bridge.select).not.toHaveBeenCalled();
    mockReadySetup("omni");
    // happy-dom rejects wss:// in URL fields even though Chromium accepts it.
    document.querySelector<HTMLFormElement>("#sd-model")!.noValidate = true;
    await click("保存并继续");
    expect(bridge.select).toHaveBeenCalledExactlyOnceWith({ source: "omni", model });
    expect(document.querySelector(".sd-dialog")).toBeNull();
  });
  it.each([true, false])("uses the cloud card with signedIn=%s", async signedIn => {
    vi.mocked(bridge.setup).mockResolvedValue({ ready: false, signedIn });
    await render(<SideDivePage bridge={bridge} />);
    await click("Memmy 云服务或自定义模型");
    if (signedIn) {
      expect(bridge.select).toHaveBeenCalledExactlyOnceWith({ source: "cloud" });
      expect(mock.dispatch).not.toHaveBeenCalled();
    } else {
      expect(mock.dispatch).toHaveBeenCalledWith({ type: "navigation/changed", path: "/login" });
      expect(bridge.select).not.toHaveBeenCalled();
    }
  });
  it("requires a separate ASR key only for Chat Completions", async () => {
    await render(<SideDivePage bridge={bridge} />);
    await click("使用自定义模型");
    const protocol = (name: string) =>
      [...document.querySelectorAll(".sd-protocol")].find((b) =>
        b.textContent?.startsWith(name),
      )! as HTMLButtonElement;
    await act(async () => protocol("OpenAI").click());
    expect(body()).toContain("实时语音识别（必填）");
    expect(document.querySelectorAll('input[type="password"][required]')).toHaveLength(2);
    await click("返回");
    await act(async () => protocol("千问").click());
    expect(document.querySelectorAll('input[type="password"][required]')).toHaveLength(1);
    await click("返回");
    expect(document.querySelectorAll(".sd-protocol")).toHaveLength(2);
    expect(bridge.select).not.toHaveBeenCalled();
  });
  it.each(["account", "byok"])("returns once after a SideDive cloud sign-in (prior mode %s)", async (mode) => {
    mock.state.bootstrap.app.userMode = mode;
    await render(<SideDivePage bridge={bridge} />);
    await click("使用 Memmy 云服务");
    expect(mock.dispatch).toHaveBeenCalledWith({ type: "navigation/changed", path: "/login" });
    expect(bridge.select).not.toHaveBeenCalled();
    mock.state.navigation.history.push("/login");
    await render(<LoginPage />);
    expect(body()).not.toContain("SideDive");
    await click("提交");
    expect(mock.dispatch).toHaveBeenCalledWith({ type: "navigation/changed", path: "/side-dive" });
    expect(mock.persist).toHaveBeenCalledTimes(mode === "byok" ? 0 : 1);
    expect(pendingSideDiveCloud()).toBeDefined();
    mock.state.navigation.history.push("/side-dive");
    vi.mocked(bridge.setup).mockResolvedValue({ ready: false, signedIn: true, source: "cloud" });
    vi.mocked(bridge.permissions).mockResolvedValue({ ...granted, accessibility: "required" });
    await render(<SideDivePage bridge={bridge} />);
    expect(bridge.select).toHaveBeenCalledExactlyOnceWith({ source: "cloud" });
    expect(pendingSideDiveCloud()).toBeUndefined();
    expect(body()).toContain("允许 SideDive");
    expect(findButton("切换模型")?.classList.contains("button-secondary")).toBe(true);
  });
  it("does not intercept ordinary login", async () => {
    mock.state.navigation.history = ["/welcome", "/login"];
    mock.state.bootstrap.app.userMode = "unset";
    await render(<LoginPage />);
    await click("提交");
    expect(pendingSideDiveCloud()).toBeUndefined();
    expect(mock.dispatch).not.toHaveBeenCalledWith({ type: "navigation/changed", path: "/side-dive" });
    expect(mock.persist).toHaveBeenCalledOnce();
  });
  it("opens with an input hint over SideDive settings and keeps the previous page in history", async () => {
    mock.state.navigation.history = ["/main", "/memory", "/side-dive"];
    await render(<SideDivePage bridge={bridge} />);
    vi.mocked(bridge.setup).mockResolvedValue({ ready: false, signedIn: false, source: "codex" });
    await click("使用本机 Codex 额度");
    expect(document.querySelectorAll(".sd-permissions .sd-granted")).toHaveLength(3);
    expect(findButton("打开 SideDive")?.classList.contains("button-primary")).toBe(true);
    expect(findButton("重新检测")).toBeUndefined();
    expect(body()).not.toContain("请允许屏幕录制、设备控制和麦克风权限");
    expect(bridge.activate).not.toHaveBeenCalled();
    expect(bridge.open).not.toHaveBeenCalled();
    expect(hasVisitedSideDive(null)).toBe(false);
    mockReadySetup();
    await click("打开 SideDive");
    expect(bridge.activate).toHaveBeenCalledOnce();
    expect(bridge.open).toHaveBeenCalledExactlyOnceWith("first-use");
    expect(document.querySelector(".sd-dialog")).toBeNull();
    expect(document.querySelector(".sd-settings .sd-key")).not.toBeNull();
    expect(mock.dispatch).not.toHaveBeenCalled();
    expect(hasVisitedSideDive(null)).toBe(true);
    expect(hasVisitedSideDive("another-account")).toBe(false);
    await click("打开 SideDive");
    expect(bridge.open).toHaveBeenLastCalledWith();
  });
  it("skips the first-use hint when a returning user restores permissions", async () => {
    await renderSettings();
    vi.mocked(bridge.permissions).mockResolvedValue({ ...granted, microphone: "required" });
    await click("打开 SideDive");
    vi.mocked(bridge.permissions).mockResolvedValue(granted);
    await act(async () => window.dispatchEvent(new Event("focus")));
    await act(async () => document.querySelector<HTMLButtonElement>(".sd-dialog .button-primary")!.click());
    expect(bridge.open).toHaveBeenCalledExactlyOnceWith(undefined);
    expect(document.querySelector(".sd-dialog")).toBeNull();
    expect(document.querySelector(".sd-settings .sd-key")).not.toBeNull();
    expect(mock.dispatch).not.toHaveBeenCalled();
  });
  it("reopens the same Codex panel without asking the user to select a version", async () => {
    await renderSettings();
    await click("打开 SideDive");
    await click("打开 SideDive");
    expect(vi.mocked(bridge.open).mock.calls).toEqual([[], []]);
    expect(bridge.configure).not.toHaveBeenCalled();
  });
  it.each(["required", "unknown"] as const)("waits for a microphone grant when access is %s", async (microphone) => {
    vi.mocked(bridge.setup).mockResolvedValue({ ready: false, signedIn: false, source: "codex" });
    vi.mocked(bridge.permissions).mockResolvedValue({ ...granted, microphone, controlStatus: "limited" });
    await render(<SideDivePage bridge={bridge} />);
    expect(body()).toContain("麦克风");
    expect(body()).not.toContain("（必需）");
    expect(body()).toContain("请允许屏幕录制、设备控制和麦克风权限");
    expect(findButton("去允许")?.disabled).toBe(false);
    expect(findButton("打开 SideDive")).toBeUndefined();
    await click("重新检测");
    expect(bridge.activate).not.toHaveBeenCalled();
    expect(bridge.open).not.toHaveBeenCalled();
    expect(window.memmy!.requestMicrophoneAccess).not.toHaveBeenCalled();
    vi.mocked(window.memmy!.requestMicrophoneAccess).mockImplementationOnce(async () => {
      vi.mocked(bridge.permissions).mockResolvedValue({ ...granted, controlStatus: "limited" });
      return "granted";
    });
    await click("去允许");
    expect(window.memmy!.openExternal).not.toHaveBeenCalled();
    expect(bridge.open).not.toHaveBeenCalled();
    await click("打开 SideDive");
    expect(bridge.activate).toHaveBeenCalledOnce();
    expect(bridge.open).toHaveBeenCalledOnce();
    expect(hasVisitedSideDive(null)).toBe(true);
  });
  it("retains New on a failed launch and waits for the panel before completing a retry", async () => {
    vi.mocked(bridge.setup).mockResolvedValue({ source: "codex", ready: false, signedIn: false });
    vi.mocked(bridge.open).mockRejectedValueOnce(new Error("unavailable"));
    await render(<SideDivePage bridge={bridge} />);
    await click("打开 SideDive");
    expect(body()).toContain("无法打开 SideDive");
    expect(hasVisitedSideDive(null)).toBe(false);
    expect(mock.dispatch).not.toHaveBeenCalled();
    let opened!: () => void;
    vi.mocked(bridge.open).mockImplementationOnce(() => new Promise<void>(resolve => { opened = resolve; }));
    await click("打开 SideDive");
    expect(findButton("打开 SideDive")?.disabled).toBe(true);
    expect(hasVisitedSideDive(null)).toBe(false);
    mockReadySetup();
    await act(async () => { opened(); });
    expect(bridge.open).toHaveBeenCalledTimes(2);
    expect(bridge.open).toHaveBeenLastCalledWith("first-use");
    expect(hasVisitedSideDive(null)).toBe(true);
    expect(mock.dispatch).not.toHaveBeenCalled();
    expect(document.querySelector(".sd-dialog")).toBeNull();
    expect(document.querySelector(".sd-settings .sd-key")).not.toBeNull();
  });
  it.each(["codex", "omni", "cloud", "openai"] as const)("shows only supported settings for %s", async (source) => {
    mockReadySetup(source);
    await render(<SideDivePage bridge={bridge} />);
    expect(document.querySelector(".sd-heading h1")?.textContent).toContain("SideDive");
    expect(document.querySelectorAll(".sd-heading .sd-mark rect")).toHaveLength(5);
    expect(document.querySelectorAll(".sd-heading button")).toHaveLength(1);
    expect(findButton("打开 SideDive")?.disabled).toBe(false);
    await click("打开 SideDive");
    expect(bridge.open).toHaveBeenCalledExactlyOnceWith();
    const labels = [...document.querySelectorAll('.sd-settings [role="combobox"]')].map(el => el.getAttribute("aria-label"));
    expect(labels).toEqual(source === "cloud" ? ["操作速度", "悬浮栏位置", "麦克风灵敏度"] : ["操作速度", "悬浮栏位置"]);
    expect(body()).not.toContain("macOS 系统快捷键偏好");
    const thinking = document.querySelector('.sd-settings [role="switch"][aria-label="开启思维链"]');
    expect(!!thinking).toBe(source === "cloud" || source === "openai");
    expect(body()).not.toContain("模型速度");
    if (source === "cloud") {
      expect(body()).toContain("Memmy 云服务");
      expect(body()).not.toContain("DeepSeek");
    }
    expect(document.querySelectorAll(".sd-settings textarea")).toHaveLength(source === "codex" ? 0 : 1);
    expect(findButton("保存") !== undefined).toBe(source !== "codex");
    expect(body()).not.toMatch(/仅文字|实时语音|⌘ D|两次 Esc/);
    expect(body()).toContain("唤起快捷键");
    expect(body()).toContain("系统权限");
    expect(body()).not.toContain("这些权限与 Memmy 共用");
    expect(findButton("切换模型")?.previousElementSibling?.textContent).toBe(source === "cloud" ? "模型与语音" : "模型");
    expect(findButton("重新检测")?.previousElementSibling?.textContent).toBe("系统权限");
    for (const name of ["切换模型", "重新检测"]) {
      const action = findButton(name);
      expect(action?.classList.contains("sd-text-action")).toBe(true);
      expect(action?.querySelector("svg")).toBeNull();
    }
    expect(findButton("管理权限")).toBeUndefined();
    const statuses = [...document.querySelectorAll(".sd-permissions .sd-row > .sd-granted:last-child")];
    expect(statuses.map(el => el.textContent)).toEqual(["已允许", "已允许", "已允许"]);
    expect(bridge.configure).not.toHaveBeenCalled();
  });
  it.each(["zh-CN", "en-US"])("defaults to standard and restores the cloud microphone choice in %s", async language => {
    const en = language === "en-US";
    const label = en ? "Microphone sensitivity" : "麦克风灵敏度";
    const options = en ? ["Sensitive", "Standard", "Noise resistant"] : ["灵敏", "标准", "抗干扰"];
    const control = () => document.querySelector<HTMLButtonElement>(`[role="combobox"][aria-label="${label}"]`)!;
    mockReadySetup("cloud");
    let settings = await bridge.status();
    vi.mocked(bridge.status).mockImplementation(async () => settings);
    vi.mocked(bridge.configure).mockImplementation(async patch => {
      settings = { ...settings, preferences: { ...settings.preferences, ...patch } };
      return settings;
    });
    await render(<SideDivePage bridge={bridge} />, language);
    expect(control().textContent).toBe(options[1]);
    expect(bridge.configure).not.toHaveBeenCalled();
    for (const [index, value] of [[0, "sensitive"], [1, "standard"], [2, "noise_resistant"]] as const) {
      await act(async () => control().click());
      expect([...document.querySelectorAll(".sd-settings [role=option]")].map(item => item.textContent)).toEqual(options);
      await click(options[index]!);
      expect(bridge.configure).toHaveBeenLastCalledWith({ cloudMicSensitivity: value });
      expect(control().textContent).toBe(options[index]);
      expect(control().getAttribute("aria-expanded")).toBe("false");
    }
    await render(null);
    await render(<SideDivePage bridge={bridge} />, language);
    expect(control().textContent).toBe(options[2]);
    vi.mocked(bridge.configure).mockRejectedValueOnce(Error("storage"));
    await act(async () => control().click());
    await click(options[1]!);
    expect(document.querySelector('[role="alert"]')?.textContent).toContain(en ? "Cannot read or save" : "无法读取或保存");
    expect(control().textContent).toBe(options[2]);
    expect(bridge.open).not.toHaveBeenCalled();
    expect(bridge.select).not.toHaveBeenCalled();
  });
  it("removes the cloud microphone setting on a model switch, even with reused cloud ASR", async () => {
    mockReadySetup("cloud");
    await render(<SideDivePage bridge={bridge} />);
    expect(body()).toContain("麦克风灵敏度");
    await click("切换模型");
    mockReadySetup("codex");
    await click("使用本机 Codex 额度");
    expect(body()).not.toContain("麦克风灵敏度");
    await render(null);
    mockReadySetup("openai");
    vi.mocked(bridge.setup).mockResolvedValue({
      ready: true, signedIn: true, source: "openai",
      saved: { source: "openai", model: { model: "chat", url: "https://example.invalid" }, speech: "memmy" },
      reuse: { model: "Cloud ASR", url: "wss://example.invalid" },
    });
    await render(<SideDivePage bridge={bridge} />);
    expect(body()).toContain("Cloud ASR");
    expect(body()).not.toContain("麦克风灵敏度");
    expect(bridge.configure).not.toHaveBeenCalled();
  });
  it.each(["cloud", "openai"] as const)("saves thinking separately from action speed for %s", async source => {
    mockReadySetup(source);
    const status = { ...await bridge.status(), open: true };
    vi.mocked(bridge.status).mockResolvedValue(status);
    vi.mocked(bridge.configure).mockImplementation(async patch => ({
      ...status, preferences: { ...status.preferences, ...patch },
    }));
    await render(<SideDivePage bridge={bridge} />);
    const control = document.querySelector<HTMLButtonElement>('[role="switch"][aria-label="开启思维链"]')!;
    expect(control.getAttribute("aria-checked")).toBe("false");
    expect(body()).toContain("停止当前对话后，新的思维链设置生效");
    for (const thinkingEnabled of [true, false]) {
      await act(async () => control.click());
      expect(bridge.configure).toHaveBeenLastCalledWith({ thinkingEnabled });
      expect(control.getAttribute("aria-checked")).toBe(String(thinkingEnabled));
      expect(document.querySelector('[aria-label="操作速度"]')?.textContent).toBe("均衡");
    }
    vi.mocked(bridge.configure).mockRejectedValueOnce(Error("unavailable"));
    await act(async () => control.click());
    expect(control.getAttribute("aria-checked")).toBe("false");
    expect(body()).toContain("无法读取或保存 SideDive 设置");
  });
  it("omits the switch when a compatible model has no known thinking parameter", async () => {
    mockReadySetup("openai");
    vi.mocked(bridge.setup).mockResolvedValue({ ready: true, signedIn: false, source: "openai", supportsThinking: false });
    await render(<SideDivePage bridge={bridge} />);
    expect(body()).not.toContain("思维链");
    expect(document.querySelector('[aria-label="操作速度"]')).not.toBeNull();
  });
  it("saves the chosen speed through the preferences dropdown and keeps model selection accessible", async () => {
    await renderSettings();
    const settings = await bridge.status();
    vi.mocked(bridge.configure).mockResolvedValue({
      ...settings, preferences: { ...settings.preferences, speed: "fast" },
    });
    const speed = document.querySelector<HTMLButtonElement>('[role="combobox"][aria-label="操作速度"]')!;
    await act(async () => speed.click());
    await click("快速");
    expect(bridge.configure).toHaveBeenCalledExactlyOnceWith({ speed: "fast" });
    expect(speed.textContent).toBe("快速");
    expect(speed.getAttribute("aria-expanded")).toBe("false");
    await click("切换模型");
    expect(document.querySelector(".sd-dialog h2")?.textContent).toBe("选择 SideDive 模型");
    expect(findButton("取消")).toBeDefined();
    expect(findButton("使用本机 Codex 额度")).toBeDefined();
    expect(bridge.select).not.toHaveBeenCalled();
  });
  it("returns to the new model's settings without a permission dialog or opening the panel", async () => {
    mockReadySetup("omni");
    await render(<SideDivePage bridge={bridge} />);
    await click("切换模型");
    mockReadySetup("codex");
    await click("使用本机 Codex 额度");
    expect(bridge.select).toHaveBeenCalledExactlyOnceWith({ source: "codex" });
    expect(document.querySelector(".sd-dialog")).toBeNull();
    expect(body()).toContain("使用本机 Codex 账号的模型额度");
    expect(body()).not.toContain("千问 Omni");
    expect(window.memmy!.getComputerHistoryPermissionSessionId).not.toHaveBeenCalled();
    expect(bridge.open).not.toHaveBeenCalled();
  });
  it("shows the permission dialog if screen recording was revoked during a switch", async () => {
    mockReadySetup("omni");
    await render(<SideDivePage bridge={bridge} />);
    await click("切换模型");
    vi.mocked(bridge.setup).mockResolvedValue({ ready: false, signedIn: false, source: "codex" });
    vi.mocked(bridge.permissions).mockResolvedValue({ ...granted, screenRecording: "required" });
    await click("使用本机 Codex 额度");
    expect(body()).toContain("允许 SideDive 使用这台 Mac");
    expect(findButton("去允许")).toBeDefined();
    expect(findButton("打开 SideDive")).toBeUndefined();
    expect(bridge.open).not.toHaveBeenCalled();
  });
  it("marks only the current account after its settings load, including after a remount", async () => {
    mock.state.account.userId = "alice";
    mock.state.bootstrap.app.userMode = "account";
    mockReadySetup();
    vi.mocked(bridge.status).mockRejectedValue(new Error("unavailable"));
    await render(<SideDivePage bridge={bridge} />);
    expect(hasVisitedSideDive("alice")).toBe(false);
    await render(null);
    await renderSettings();
    expect(hasVisitedSideDive("alice")).toBe(true);
    await render(null);
    expect(hasVisitedSideDive("alice")).toBe(true);
    expect(hasVisitedSideDive("bob")).toBe(false);
    expect(hasVisitedSideDive(null)).toBe(false);
    expect(bridge.open).not.toHaveBeenCalled();
  });
  it.each(["settings", "dialog"])("shows the OS grant in %s without opening the reader until requested", async (view) => {
    vi.mocked(bridge.permissions).mockResolvedValue({ ...granted, captureStatus: undefined });
    if (view === "settings") {
      await renderSettings();
      const calls = vi.mocked(bridge.permissions).mock.calls.length;
      await click("重新检测");
      expect(bridge.permissions).toHaveBeenCalledTimes(calls + 1);
    } else await render(permissions());
    expect(body()).not.toMatch(/打开时验证画面|画面不可用|与 Memmy 共用/);
    expect(document.querySelector(".sd-permissions .sd-row:first-child .sd-granted")?.textContent).toBe("已允许");
    expect(document.querySelectorAll(".sd-permissions .sd-granted")).toHaveLength(3);
    expect(bridge.open).not.toHaveBeenCalled();
    await click("打开 SideDive");
    expect(bridge.open).toHaveBeenCalledOnce();
  });
  it("omits the shared-permissions explanation in the English setup dialog", async () => {
    await render(permissions(), "en-US");
    expect(body()).toContain("Screen Recording");
    expect(body()).toContain("Microphone");
    expect(body()).not.toContain("(required)");
    expect(body()).not.toMatch(/shares these macOS permissions|Existing grants apply automatically/);
  });
  it("replaces a stale recording badge when the first real desktop fails and allows a retry", async () => {
    await render(permissions());
    vi.mocked(bridge.open).mockImplementationOnce(async () => {
      vi.mocked(bridge.permissions).mockResolvedValue({ ...granted, captureStatus: "unavailable" });
      throw Error("frame");
    });
    await click("打开 SideDive");
    expect(body()).toContain("画面不可用");
    expect(body()).toContain("未能读取桌面画面");
    expect(document.querySelectorAll(".sd-permissions .sd-granted")).toHaveLength(2);
    expect(done).not.toHaveBeenCalled();
    expect(window.memmy!.restartForComputerHistoryPermissions).not.toHaveBeenCalled();
    vi.mocked(bridge.permissions).mockResolvedValue(granted);
    await click("打开 SideDive");
    expect(done).toHaveBeenCalledOnce();
  });
  it("shows a new screen grant immediately when returning from the permission dialog without opening the panel", async () => {
    vi.mocked(bridge.permissions).mockResolvedValue({ ...granted, screenRecording: "required", captureStatus: undefined });
    vi.mocked(window.memmy!.guideMemmyPermission!).mockImplementationOnce(async () => {
      vi.mocked(bridge.permissions).mockResolvedValue({ ...granted, captureStatus: undefined });
      return true;
    });
    await renderSettings();
    await click("去允许");
    expect(document.querySelectorAll(".sd-dialog .sd-permissions .sd-granted")).toHaveLength(3);
    await click("返回");
    expect(document.querySelectorAll(".sd-settings .sd-permissions .sd-granted")).toHaveLength(3);
    expect(findButton("去允许")).toBeUndefined();
    expect(bridge.open).not.toHaveBeenCalled();
  });
  it.each(["settings", "dialog"])("refreshes %s when the live reader loses and recovers the screen", async view => {
    let notify!: (status: SideDivePermissions["captureStatus"]) => void;
    const unsubscribe = vi.fn();
    bridge.onCaptureStatus = fn => { notify = fn; return unsubscribe; };
    if (view === "settings") await renderSettings();
    else await render(permissions());
    expect(document.querySelectorAll(".sd-permissions .sd-granted")).toHaveLength(3);
    const polls = vi.mocked(bridge.permissions).mock.calls.length;
    await act(async () => notify("unavailable"));
    expect(body()).toContain("画面不可用");
    expect(document.querySelectorAll(".sd-permissions .sd-granted")).toHaveLength(2);
    await act(async () => notify("verified"));
    expect(document.querySelectorAll(".sd-permissions .sd-granted")).toHaveLength(3);
    await act(async () => notify(undefined));
    expect(body()).not.toMatch(/打开时验证画面|画面不可用/);
    expect(document.querySelectorAll(".sd-permissions .sd-granted")).toHaveLength(3);
    expect(bridge.permissions).toHaveBeenCalledTimes(polls);
    await render(null);
    expect(unsubscribe).toHaveBeenCalled();
  });
  it("never lets a capture notification override a missing OS grant", async () => {
    let notify!: (status: SideDivePermissions["captureStatus"]) => void;
    bridge.onCaptureStatus = fn => { notify = fn; return vi.fn(); };
    vi.mocked(bridge.permissions).mockResolvedValue({ ...granted, screenRecording: "required" });
    await render(permissions());
    await act(async () => notify("verified"));
    expect(document.querySelectorAll(".sd-permissions .sd-granted")).toHaveLength(2);
    expect(findButton("打开 SideDive")).toBeUndefined();
  });
  it("does not keep a granted badge after the running observer loses its grant", async () => {
    await render(permissions());
    vi.mocked(bridge.open).mockImplementationOnce(async () => {
      vi.mocked(bridge.permissions).mockResolvedValue({ ...granted, screenRecording: "required" });
      throw Error("denied");
    });
    await click("打开 SideDive");
    expect(findButton("重新检测")).toBeDefined();
    expect(findButton("打开 SideDive")).toBeUndefined();
    expect(document.querySelectorAll(".sd-permissions .sd-granted")).toHaveLength(2);
  });
  it.each(["screenRecording", "microphone"] as const)("returns to rechecking if %s is revoked before activation", async (permission) => {
    await render(permissions(), "en-US");
    vi.mocked(bridge.permissions).mockResolvedValue({ ...granted, [permission]: "required" });
    await click("Open SideDive");
    expect(findButton("Check again")).toBeDefined();
    expect(findButton("Open SideDive")).toBeUndefined();
    expect(bridge.activate).not.toHaveBeenCalled();
    expect(bridge.open).not.toHaveBeenCalled();
    expect(done).not.toHaveBeenCalled();
  });
  it("enables SideDive in the selected apps without requiring an all-apps grant", async () => {
    vi.mocked(bridge.permissions).mockResolvedValue({ ...granted, controlStatus: "limited" });
    await render(permissions(), "en-US");
    expect(body()).toContain("Only selected apps can be controlled");
    expect(body()).toContain("Partially allowed");
    expect(findButton("Open SideDive")?.disabled).toBe(false);
    await render(permissions());
    expect(body()).toContain("部分允许");
    expect(body()).toContain("仅可操作已选 App");
    expect(body()).not.toContain("覆盖系统保护");
    expect(body()).not.toContain("请允许屏幕录制、设备控制和麦克风权限");
    expect(document.querySelectorAll(".sd-permissions .sd-granted")).toHaveLength(2);
    expect(findButton("重新检测")).toBeUndefined();
    expect(findButton("打开 SideDive")?.disabled).toBe(false);
    expect(bridge.activate).not.toHaveBeenCalled();
    await click("打开 SideDive");
    expect(done).toHaveBeenCalledOnce();
    expect(window.memmy!.guideMemmyPermission).not.toHaveBeenCalled();
    expect(sideDiveRestart()).toBeUndefined();
  });
  it.each(["accessibility", "microphone"] as const)("opens from settings with access to selected apps and rechecks %s", async (permission) => {
    vi.mocked(bridge.permissions).mockResolvedValue({ ...granted, controlStatus: "limited" });
    await renderSettings();
    await click("打开 SideDive");
    expect(bridge.open).toHaveBeenCalledOnce();
    expect(document.querySelector(".sd-dialog")).toBeNull();
    vi.mocked(bridge.permissions).mockResolvedValue({ ...granted, [permission]: "required" });
    await click("打开 SideDive");
    expect(bridge.open).toHaveBeenCalledOnce();
    expect(findButton("去允许")).toBeDefined();
    expect(document.querySelector(".sd-dialog")?.textContent).not.toContain("打开 SideDive");
  });
  it("does not offer a separate management button for a granted permission", async () => {
    vi.mocked(bridge.permissions).mockResolvedValue({ ...granted, microphone: "required" });
    await render(permissions());
    expect(findButton("管理权限")).toBeUndefined();
    expect(window.memmy!.guideMemmyPermission).not.toHaveBeenCalled();
    expect(window.memmy!.requestMicrophoneAccess).not.toHaveBeenCalled();
    expect(sideDiveRestart()).toBeUndefined();
    expect(bridge.activate).not.toHaveBeenCalled();
  });
  it("reflects partial access on focus while the setup guide is still open", async () => {
    let close!: (approved: boolean) => void;
    vi.mocked(window.memmy!.guideMemmyPermission!).mockReturnValueOnce(new Promise((resolve) => { close = resolve; }));
    vi.mocked(bridge.permissions).mockResolvedValue({ ...granted, accessibility: "required" });
    await render(permissions());
    await click("去允许");
    vi.mocked(bridge.permissions).mockResolvedValue({ ...granted, controlStatus: "limited" });
    await act(async () => window.dispatchEvent(new Event("focus")));
    expect(body()).toContain("部分允许");
    expect(bridge.activate).not.toHaveBeenCalled();
    await act(async () => close(true));
    expect(findButton("打开 SideDive")?.disabled).toBe(false);
    expect(findButton("管理权限")).toBeUndefined();
    expect(window.memmy!.guideMemmyPermission).toHaveBeenCalledOnce();
  });
  it("repairs selected-app access on 27.3.x and returns to the permission list", async () => {
    vi.mocked(bridge.permissions).mockResolvedValue({ ...granted, fullControlRequired: true, accessibility: "required", controlStatus: "reset" });
    await render(permissions());
    expect(body()).toContain("整台 Mac 和所有 App");
    expect(body()).not.toMatch(/部分允许|管理权限|麦克风（必需）/);
    expect(findButton("打开 SideDive")).toBeUndefined();
    vi.mocked(bridge.permissions).mockResolvedValue({ ...granted, fullControlRequired: true });
    await click("重新设置");
    expect(window.memmy!.guideMemmyPermission).toHaveBeenCalledExactlyOnceWith("sideDiveControl");
    expect(findButton("打开 SideDive")).toBeDefined();
    expect(findButton("管理权限")).toBeUndefined();
    expect(bridge.activate).not.toHaveBeenCalled();
  });
  it("routes only 27.3.x SideDive recording into its own guide", async () => {
    vi.mocked(bridge.permissions).mockResolvedValue({ ...granted, fullControlRequired: true, screenRecording: "required" });
    await render(permissions());
    await click("去允许");
    expect(window.memmy!.guideMemmyPermission).toHaveBeenCalledExactlyOnceWith("sideDiveScreen");
    expect(bridge.open).not.toHaveBeenCalled();
  });
  it("reflects loss of input on focus in settings without exposing a manage button", async () => {
    await renderSettings();
    expect(findButton("管理权限")).toBeUndefined();
    vi.mocked(bridge.permissions).mockResolvedValue({ ...granted, fullControlRequired: true, accessibility: "required", controlStatus: "inputBlocked" });
    await act(async () => window.dispatchEvent(new Event("focus")));
    expect(body()).toContain("系统尚未允许鼠标和键盘输入");
    vi.mocked(bridge.permissions).mockResolvedValue(granted);
    await click("检查权限");
    expect(window.memmy!.guideMemmyPermission).toHaveBeenCalledExactlyOnceWith("sideDiveControl");
    expect(document.querySelectorAll(".sd-permissions .sd-granted")).toHaveLength(3);
    expect(bridge.activate).not.toHaveBeenCalled();
  });
  it("keeps management available when the control check was inconclusive", async () => {
    vi.mocked(bridge.permissions).mockResolvedValue({ ...granted, accessibility: "unknown" });
    await renderSettings();
    expect(body()).toContain("暂时无法确认设备控制权限");
    expect(body()).not.toContain("部分允许");
    expect(document.querySelectorAll(".sd-permissions .sd-granted")).toHaveLength(2);
    await click("检查权限");
    expect(window.memmy!.guideMemmyPermission).toHaveBeenCalledExactlyOnceWith("sideDiveControl");
    expect(bridge.activate).not.toHaveBeenCalled();
  });
  it("can open System Settings without trying to request access through an unavailable helper", async () => {
    vi.mocked(bridge.permissions).mockResolvedValue({ ...granted, helperAvailable: false, accessibility: "unknown" });
    await render(permissions());
    await click("检查权限");
    expect(window.memmy!.guideMemmyPermission).toHaveBeenCalledExactlyOnceWith("manageDeviceControl");
    expect(sideDiveRestart()).toBeUndefined();
    expect(bridge.activate).not.toHaveBeenCalled();
  });
  it("reports a failed settings launch and allows an immediate retry", async () => {
    vi.mocked(window.memmy!.guideMemmyPermission!).mockResolvedValueOnce(false);
    vi.mocked(bridge.permissions).mockResolvedValue({ ...granted, helperAvailable: false, accessibility: "unknown" });
    await renderSettings();
    await click("检查权限");
    expect(document.querySelector('[role="alert"]')?.textContent).toContain("无法打开设备控制设置");
    await click("检查权限");
    expect(document.querySelector('[role="alert"]')).toBeNull();
    expect(window.memmy!.guideMemmyPermission).toHaveBeenCalledTimes(2);
  });
  it("keeps the screen recording guide separate from device control", async () => {
    vi.mocked(bridge.permissions).mockResolvedValue({ ...granted, screenRecording: "required" });
    await render(permissions());
    await click("去允许");
    expect(window.memmy!.guideMemmyPermission).toHaveBeenCalledExactlyOnceWith("screenRecording");
    expect(bridge.activate).not.toHaveBeenCalled();
  });
  it("continues in the current process after granting device control following a screen-recording restart", async () => {
    rememberSideDiveRestart("previous-session");
    vi.mocked(bridge.permissions).mockResolvedValue({ ...granted, accessibility: "required" });
    await render(permissions());
    expect(bridge.activate).not.toHaveBeenCalled();
    expect(sideDiveRestart()).toBeUndefined();
    await click("去允许");
    expect(body()).toContain("使用鼠标和键盘操作你允许的 App");
    expect(body()).not.toContain("覆盖系统保护");
    expect(window.memmy!.guideMemmyPermission).toHaveBeenCalledExactlyOnceWith("sideDiveControl");
    expect(sideDiveRestart()?.session).toBe("session");
    expect(body()).not.toContain("退出并重新打开 Memmy");

    let activated!: () => void;
    vi.mocked(bridge.activate).mockImplementationOnce(() => new Promise((resolve) => {
      activated = () => resolve({ ok: true });
    }));
    vi.mocked(bridge.permissions).mockResolvedValue(granted);
    await click("重新检测");
    expect(bridge.activate).not.toHaveBeenCalled();
    await click("打开 SideDive");
    expect(findButton("打开 SideDive")?.disabled).toBe(true);
    expect(bridge.activate).toHaveBeenCalledOnce();
    expect(body()).not.toContain("退出并重新打开 Memmy");
    await act(async () => {
      window.dispatchEvent(new Event("focus"));
      document.dispatchEvent(new Event("visibilitychange"));
      activated();
    });
    await act(async () => window.dispatchEvent(new Event("focus")));
    expect(bridge.activate).toHaveBeenCalledOnce();
    expect(done).toHaveBeenCalledOnce();
    expect(sideDiveRestart()).toBeUndefined();
    expect(window.memmy!.restartForComputerHistoryPermissions).not.toHaveBeenCalled();
  });
  it("offers to reopen when activation detects permissions are unusable in the requesting process", async () => {
    rememberSideDiveRestart("session");
    vi.mocked(bridge.activate).mockResolvedValueOnce({ ok: false, error: "permissions" });
    await render(permissions());
    await click("打开 SideDive");
    expect(bridge.activate).toHaveBeenCalledOnce();
    expect(done).not.toHaveBeenCalled();
    await act(async () => window.dispatchEvent(new Event("focus")));
    expect(findButton("打开 SideDive")).toBeUndefined();
    await click("退出并重新打开 Memmy");
    expect(window.memmy!.restartForComputerHistoryPermissions).toHaveBeenCalledOnce();
    const checks = vi.mocked(bridge.permissions).mock.calls.length;
    await act(async () => {
      window.dispatchEvent(new Event("focus"));
    });
    expect(bridge.permissions).toHaveBeenCalledTimes(checks);
    await render(null);
    vi.mocked(window.memmy!.getComputerHistoryPermissionSessionId!).mockResolvedValue("new-session");
    await render(permissions());
    expect(bridge.activate).toHaveBeenCalledOnce();
    await click("打开 SideDive");
    expect(bridge.activate).toHaveBeenCalledTimes(2);
    expect(done).toHaveBeenCalledOnce();
    expect(sideDiveRestart()).toBeUndefined();
  });
  it("displays an activation error unrelated to permissions without offering to reopen", async () => {
    rememberSideDiveRestart("session");
    vi.mocked(bridge.activate).mockResolvedValueOnce({ ok: false, error: "storage" });
    await render(permissions());
    await click("打开 SideDive");
    expect(bridge.activate).toHaveBeenCalledOnce();
    expect(document.querySelector('[role="alert"]')?.textContent).toContain("保存配置");
    expect(bridge.open).not.toHaveBeenCalled();
    expect(body()).not.toContain("退出并重新打开 Memmy");
    expect(done).not.toHaveBeenCalled();
    await click("打开 SideDive");
    expect(done).toHaveBeenCalledOnce();
  });
  it("opens the microphone pane on denial and rechecks on return", async () => {
    vi.mocked(bridge.permissions).mockResolvedValue({ ...granted, microphone: "required" });
    await render(
      <PermissionDialog
        requested="microphone"
        bridge={bridge}
        cancel={vi.fn()}
        switchModel={vi.fn()}
        done={done}
      />,
    );
    expect(window.memmy!.requestMicrophoneAccess).toHaveBeenCalledOnce();
    expect(window.memmy!.openExternal).toHaveBeenCalledWith(expect.stringContaining("Privacy_Microphone"));
    expect(bridge.activate).not.toHaveBeenCalled();
    expect(findButton("打开 SideDive")).toBeUndefined();
    vi.mocked(bridge.permissions).mockResolvedValue(granted);
    await act(async () => {
      window.dispatchEvent(new Event("focus"));
    });
    expect(bridge.activate).not.toHaveBeenCalled();
    await click("打开 SideDive");
    expect(bridge.activate).toHaveBeenCalledOnce();
    expect(done).toHaveBeenCalledOnce();
  });
});
