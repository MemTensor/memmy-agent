// @vitest-environment happy-dom
import { act, useEffect, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { CreditsGrant, DesktopContent } from "@memmy/local-api-contracts";
import type { AppClients } from "../../api/client-types.js";
import type { CreditsClient } from "../../api/credits-client.js";
import { AppProviders, useApiClients } from "../../app/providers.js";
import { readCreditGrants, useCreditAccount } from "../../app/use-credit-account.js";
import { describeCreditPool, readCreditDemo } from "../../app/credits-preview-quota.js";
import { useCreditsExhaustedPrompt, requestCreditsExhaustedPrompt } from "../../app/credits-exhausted-prompt.js";
import { creditDisplayBuckets, creditUsagePercent, formatCreditAmount } from "../../app/credit-display.js";
import { ApiRequestError } from "../../api/http.js";
import { NotificationCenterProvider } from "../../components/notification-center.js";
import { useAppState } from "../../state/app-state.js";
import { appActions } from "../../state/app-actions.js";
import { CreditsSettingsPanel, CreditsSourceDetailPage, HomeCheckinCard } from "../credits-in-app.js";
import { CreditsPlansPage } from "../credits-commerce.js";
import { mockBootstrap } from "./fixtures/bootstrap.js";
vi.mock("../app-frame.js", () => ({ AppFrame: ({ children }: { children: ReactNode }) => <>{children}</> }));
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root, host: HTMLDivElement;
let switchAccount: (id: string) => void;
let openPlans: () => void;
const summary = {
  account: { balance: "1234.56", held: "20.00", spendable: "1214.56", version: 2 },
  plan: { code: "FREE" as const, cycleStart: "2026-11-03T00:00+08:00", cycleEnd: "2026-12-03T00:00+08:00", nextCycleGrant: "1000.00" },
  balanceBySource: { plan: "1000.00", reward: "214.56" }, checkin: { claimedToday: false, reward: "100.00" },
  knowledgeEntitlement: { baseLimit: 10, storageBytes: 1024, membersPerBase: 5 }
};
const reward: CreditsGrant = { grantId: "9007199254740993", sourceType: "INVITATION", sourceId: "invite", sourceName: "真实邀请奖励", granted: "250.00", remaining: "214.56", reserved: "20.00", grantedAt: "2026-11-03T00:00+08:00", expiresAt: null, status: "AVAILABLE" };
function fixture() {
  return { submitApplication: vi.fn(async () => ({applicationId: "1", status: "APPROVED" as const, plan: "PRO" as const, submittedAt: "2026-11-04T10:00:00+08:00", processedAt: "2026-11-04T10:00:00+08:00", failureReason: null})), checkin: vi.fn(), redeem: vi.fn(), invitationSummary: vi.fn(), invitations: vi.fn(), plans: vi.fn<CreditsClient["plans"]>(),
    latestApplication: vi.fn(async () => null), usage: vi.fn(async () => ({ items: [], hasMore: false, nextCursor: null })), usageDetail: vi.fn(), usageExport: vi.fn(), usageDownload: vi.fn(), summary: vi.fn(async () => summary),
    grants: vi.fn(async () => ({ items: [reward, { ...reward, grantId: "2", sourceType: "PLAN" as const, sourceName: "Free", granted: "1000.00", remaining: "1000.00", reserved: "0.00" }], hasMore: false, nextCursor: null as string | null })),
    ledger: vi.fn(async () => ({ items: [], hasMore: false, nextCursor: null })) } satisfies CreditsClient;
}
function Harness({ client, desktopContent, home = false, language = "zh-CN" }: { client: CreditsClient; desktopContent?: DesktopContent; home?: boolean; language?: "zh-CN" | "en-US" }) {
  const { state, dispatch } = useAppState(); const { setClients } = useApiClients();
  switchAccount = id => dispatch(appActions.accountUpdated({ userId: id }));
  openPlans = () => dispatch(appActions.navigate("/plans"));
  useEffect(() => {
    setClients({ credits: client } as AppClients);
    dispatch(appActions.bootstrapLoaded({ ...mockBootstrap, desktopContent, app: { ...mockBootstrap.app, userMode: "account", language } }, "/settings"));
    switchAccount("100001");
  }, [client, desktopContent, dispatch, language, setClients]);
  if (state.bootstrap?.app.userMode !== "account") return null;
  if (state.navigation.currentPath === "/credit-reward-details") return <CreditsSourceDetailPage source="reward" />;
  if (state.navigation.currentPath === "/plans") return <CreditsPlansPage />;
  return home ? <HomeCheckinCard dismissible /> : <CreditsSettingsPanel />;
}
async function mount(client: CreditsClient, language?: "zh-CN" | "en-US") { await act(async () => root.render(<AppProviders><Harness client={client} language={language} /></AppProviders>)); }
async function click(label: string) {
  const button = [...document.querySelectorAll<HTMLButtonElement>("button")].find(el => el.getAttribute("aria-label") === label || el.textContent?.trim() === label);
  expect(button).toBeTruthy(); await act(async () => { button!.click(); });
}
beforeEach(() => {
  window.history.replaceState({}, "", "/"); window.sessionStorage.clear(); window.localStorage.clear(); vi.stubEnv("MEMMY_APP_EDITION", "cn");
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); vi.unstubAllEnvs(); });
it("uses original balance/source/usage layout with real data and no simulated usage", async () => {
  const client = fixture(); await mount(client);
  expect(host.querySelector("#credits-balance")).not.toBeNull(); expect(host.textContent).toContain("1,214.56");
  expect(host.textContent).not.toContain("1,234.56");
  expect([...host.querySelectorAll('dl dd')].map(el => el.textContent)).toEqual(["1,000.00", "214.56"]);
  expect(host.textContent).toContain("已用 15.44 / 250.00");
  expect(host.textContent).toContain("Agent 任务"); expect(host.textContent).toContain("记忆服务");
  expect([...host.querySelectorAll("button")].some(button => button.textContent?.trim() === "导出")).toBe(false);
  expect(host.textContent).not.toContain("消费明细尚未接入"); expect(client.usage).toHaveBeenCalled(); expect(host.querySelectorAll("tbody tr")).toHaveLength(0);
  await click("刷新"); expect(client.summary).toHaveBeenCalledTimes(2);
  await click("兑换码"); expect(host.textContent).toContain("兑换后积分将发放至您的个人账户");
  expect(host.querySelector<HTMLButtonElement>('button[type="submit"]')?.disabled).toBe(true);
  expect(client.ledger).not.toHaveBeenCalled(); // Accounting entries cannot be relabelled as model calls.
});
it("opens original reward details and plan cards", async () => {
  await mount(fixture()); await click("平台奖励积分");
  expect(host.textContent).toContain("真实邀请奖励"); expect(host.textContent).toContain("214.56"); expect(host.textContent).not.toContain("234.56"); expect(host.textContent).toContain("发放于");
  expect(host.querySelector('[role="progressbar"]')?.getAttribute("aria-valuenow")).toBe("6");
  await click("已过期"); expect(host.textContent).not.toContain("真实邀请奖励");
  await click("积分余额"); await click("申请升级");
  expect(host.querySelectorAll("article")).toHaveLength(2); expect(host.textContent).toContain("5,000.00");
  expect([...host.querySelectorAll("button")].some(button => button.textContent === "现在申请")).toBe(true);
});
it("displays improvement rewards with the server-provided name and amount", async () => {
  const client = fixture();
  client.grants.mockResolvedValue({ items: [{ ...reward, sourceType: "IMPROVEMENT", sourceName: "改进计划奖励", granted: "123.45", remaining: "123.45", reserved: "0.00" }], hasMore: false, nextCursor: null });
  await mount(client); await click("平台奖励积分");
  expect(host.textContent).toContain("改进计划奖励");
  expect(host.textContent).toContain("123.45");
});
it("does not fall back to demo data after failed requests", async () => {
  const client = fixture(); client.summary.mockRejectedValueOnce(new ApiRequestError("expired", 401)); await mount(client);
  expect(host.textContent).toContain("登录已失效"); expect(host.textContent).not.toContain("1,000.00");
  await click("重试"); expect(host.textContent).toContain("1,214.56");
});
it("shows a recoverable balance error in the settings layout", async () => {
  const client = fixture(); client.summary.mockRejectedValueOnce(new Error("offline")); await mount(client);
  const status = host.querySelector<HTMLDivElement>('#credits-balance [role="alert"]');
  expect(status?.className).toContain("creditLoadNotice");
  expect(status?.textContent).toContain("积分加载失败");
  expect(host.querySelector("#credits-balance")?.textContent).toContain("总剩余积分");
  expect(host.querySelector("#credits-balance strong")?.textContent).toBe("—");
  expect([...host.querySelectorAll("button")].some(button => button.textContent?.includes("查看套餐"))).toBe(true);
  expect(host.textContent).not.toContain("1,000.00");
  await click("重试"); expect(host.textContent).toContain("1,214.56");
});
it("opens fixed plans from the failed balance card", async () => {
  const client = fixture(); client.summary.mockRejectedValueOnce(new Error("offline")); await mount(client);
  await click("查看套餐");
  expect(host.querySelector("h1")?.textContent).toBe("套餐");
  expect(host.querySelectorAll("article")).toHaveLength(2);
});
it("keeps fixed plan cards and the application available when account credits fail", async () => {
  const client = fixture(); client.summary.mockRejectedValueOnce(new Error("offline")); await mount(client);
  await act(async () => openPlans());
  const notice = host.querySelector<HTMLElement>('[role="alert"]');
  expect(notice?.textContent).toContain("当前套餐待确认");
  expect(host.querySelectorAll("article")).toHaveLength(2);
  expect(host.textContent).toContain("每月 1,000.00 积分");
  expect(host.textContent).toContain("每月 5,000.00 积分");
  expect([...host.querySelectorAll("button")].some(button => button.textContent === "现在申请")).toBe(true);
  await click("现在申请");
  expect(document.body.textContent).toContain("Memmy 进阶版申请");
  await click("关闭");
  await click("重试读取积分");
  expect(host.querySelector('[role="alert"]')).toBeNull();
  expect(host.textContent).toContain("当前套餐：免费版");
});
it("shares one snapshot across pages and the modal while credits are held, then reports actual exhaustion", async () => {
  const client = fixture();
  client.summary.mockResolvedValue({ ...summary, account: { balance: "83.27", held: "83.27", spendable: "0.00", version: 3 } });
  function Balance() {
    const account = useCreditAccount();
    return <span data-balance>{account.summary?.account.spendable ?? "—"}</span>;
  }
  function Prompt() {
    const { state } = useAppState();
    const account = useCreditAccount();
    const prompt = useCreditsExhaustedPrompt({ enabled: account.live, userId: state.account.userId, balance: account.summary?.account.balance, preview: false });
    return prompt.open ? <span data-exhausted>exhausted</span> : null;
  }
  function SharedHarness({ page }: { page: number }) {
    const { dispatch } = useAppState(); const { setClients } = useApiClients();
    useEffect(() => {
      setClients({ credits: client } as AppClients);
      dispatch(appActions.bootstrapLoaded({ ...mockBootstrap, app: { ...mockBootstrap.app, userMode: "account" } }, "/settings"));
      dispatch(appActions.accountUpdated({ userId: "100001" }));
    }, [dispatch, setClients]);
    return <><Prompt /><Balance /><Balance key={page} /></>;
  }
  const render = (page: number) => act(async () => root.render(<AppProviders><SharedHarness page={page}/></AppProviders>));
  await render(1);
  expect(client.summary).toHaveBeenCalledTimes(1);
  expect([...host.querySelectorAll('[data-balance]')].map(el => el.textContent)).toEqual(["0.00", "0.00"]);
  expect(host.querySelector('[data-exhausted]')).toBeNull();
  await render(2);
  expect(client.summary).toHaveBeenCalledTimes(1);
  expect(host.textContent).not.toContain("—");
  client.summary.mockRejectedValueOnce(new Error("offline"));
  await act(async () => window.dispatchEvent(new Event("memmy:credits-refresh")));
  expect(host.textContent).not.toContain("—");
  expect(host.querySelector('[data-exhausted]')).toBeNull();
  client.summary.mockResolvedValue({ ...summary, account: { balance: "0.00", held: "0.00", spendable: "0.00", version: 4 } });
  await act(async () => window.dispatchEvent(new CustomEvent("credits.changed", { detail: { userId: "100001", accountVersion: 4 } })));
  expect(host.querySelector('[data-exhausted]')).toBeNull();
  await act(async () => requestCreditsExhaustedPrompt());
  expect(host.querySelector('[data-exhausted]')).not.toBeNull();
});
it("discards old account responses after switching", async () => {
  const client = fixture(); let resolveOld!: (value: typeof summary) => void;
  client.summary.mockImplementationOnce(() => new Promise(resolve => { resolveOld = resolve; })); await mount(client);
  client.summary.mockResolvedValue({ ...summary, account: { ...summary.account, balance: "88.00", held: "0.00", spendable: "88.00" } });
  await act(async () => switchAccount("100002")); await act(async () => resolveOld(summary));
  expect(host.textContent).toContain("88.00"); expect(host.textContent).not.toContain("1,214.56");
});
it("shows the same spendable balance and source amounts used by the low-credit notice", async () => {
  const client = fixture();
  client.summary.mockResolvedValue({ ...summary,
    account: { ...summary.account, balance: "1000.00", held: "950.00", spendable: "50.00" },
    balanceBySource: { plan: "40.00", reward: "10.00" }
  });
  await mount(client);
  expect(host.textContent).toContain("可用积分低于本周期套餐额度的 10%");
  expect([...host.querySelectorAll('#credits-balance strong')].some(el => el.textContent === "50.00")).toBe(true);
  expect([...host.querySelectorAll('dl dd')].map(el => el.textContent)).toEqual(["40.00", "10.00"]);
});
it("loads all grant pages for original page counts and rejects broken cursors", async () => {
  const client = fixture(); client.grants.mockResolvedValueOnce({ items: [reward], hasMore: true, nextCursor: "next" });
  client.grants.mockResolvedValueOnce({ items: [{ ...reward, grantId: "2" }], hasMore: false, nextCursor: null });
  expect(await readCreditGrants(client)).toHaveLength(2); expect(client.grants).toHaveBeenLastCalledWith({ limit: 100, cursor: "next" });
  client.grants.mockResolvedValue({ items: [], hasMore: true, nextCursor: "repeat" });
  await expect(readCreditGrants(client)).rejects.toThrow("Invalid credit pagination");
});
it("keeps precise spendable amounts without treating held credits as consumed", () => {
  expect(formatCreditAmount("9007199254740993.01", "en-US")).toBe("9,007,199,254,740,993.01");
  expect(formatCreditAmount("-0.01", "en-US")).toBe("-0.01");
  expect(creditDisplayBuckets([], [reward])[0]).toMatchObject({ remaining: 21456n, reserved: 2000n, used: 1544n });
  expect(creditDisplayBuckets([], [{ ...reward, status: "EXPIRED", remaining: "0.00" }])[0]?.usageKnown).toBe(false); expect(creditUsagePercent(1544n, 25000n)).toBe(6.17);
});

it("opens both complete plans using fixed benefits and the shared account summary", async () => {
  const client = fixture();
  const cycleEnd = "2026-12-18T10:52:00+08:00";
  client.summary.mockResolvedValue({
    ...summary,
    plan: { ...summary.plan, code: "PRO", cycleEnd, nextCycleGrant: "6000.00" },
    balanceBySource: { ...summary.balanceBySource, plan: "973.25" },
  } as never);
  await mount(client);
  await click("查看权益");

  expect(host.querySelector("h1")?.textContent).toBe("套餐");
  const cards = Array.from(host.querySelectorAll("article"));
  expect(cards.map(card => card.querySelector("h2")?.textContent)).toEqual(["免费版", "进阶版"]);
  expect(cards[0]?.textContent).toContain("1,000.00");
  expect(cards[0]?.textContent).toContain("10 个知识库");
  expect(cards[0]?.textContent).toContain("10G 知识库容量");
  expect(cards[0]?.textContent).toContain("5 人共享");
  expect(cards[1]?.textContent).toContain("5,000.00");
  expect(cards[1]?.textContent).toContain("50 个知识库");
  expect(cards[1]?.textContent).toContain("50G 知识库容量");
  expect(cards[1]?.textContent).toContain("10 人共享");
  expect(host.textContent).toContain("当前套餐：进阶版");
  expect(host.textContent).toContain("本周期套餐积分973.25");
  const nextGrant = new Date(cycleEnd).toLocaleString("zh-CN", { year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" });
  expect(host.textContent).toContain(`下次积分发放${nextGrant}`);
  expect(host.textContent).not.toContain("正在读取积分");
  expect(client.summary).toHaveBeenCalledTimes(1);
  expect(client.plans).not.toHaveBeenCalled();
  expect(client.latestApplication).not.toHaveBeenCalled();
});

it("animates a manual plan refresh until it completes and allows retry after failure", async () => {
  const client = fixture();
  await mount(client);
  await act(async () => openPlans());
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  try {
    const request = Promise.withResolvers<typeof summary>();
    client.summary.mockReturnValueOnce(request.promise);
    const header = host.querySelector("h1")!.closest("header")!;
    const originalText = header.textContent;
    await click("刷新权益");

    const button = host.querySelector<HTMLButtonElement>('button[aria-label="刷新权益"]')!;
    expect(button.disabled).toBe(true);
    expect(header.textContent).toBe(originalText);
    expect(button.getAttribute("aria-busy")).toBe("true");
    expect(button.querySelector("svg")?.getAttribute("class")).toContain("creditsRefreshSpin");
    await act(async () => {
      button.click();
      await vi.advanceTimersByTimeAsync(500);
    });
    expect(button.disabled).toBe(true);
    expect(client.summary).toHaveBeenCalledTimes(2);

    await act(async () => { request.reject(new Error("offline")); });
    await act(async () => { await vi.advanceTimersByTimeAsync(1); });
    expect(button.disabled).toBe(false);
    expect(header.textContent).toBe(originalText);

    await click("刷新权益");
    expect(button.disabled).toBe(true);
    await act(async () => { await vi.advanceTimersByTimeAsync(450); });
    expect(button.disabled).toBe(false);
    expect(button.querySelector("svg")?.getAttribute("class")).not.toContain("creditsRefreshSpin");
    expect(header.textContent).toBe(originalText);
  } finally {
    vi.useRealTimers();
  }
});

it("opens a local questionnaire, keeps failed answers and retry ID, then refreshes the real Pro plan", async () => {
  const client = fixture(); const openExternal = vi.fn(); const previous=window.memmy;
  Object.defineProperty(window,"memmy",{value:{openExternal}, configurable:true});
  try {
    await mount(client); await click("申请升级"); await click("现在申请");
    expect(document.querySelector('[role="dialog"]')).not.toBeNull();
    expect(document.querySelector('#upgrade-account')).toBeNull();
    expect(openExternal).not.toHaveBeenCalled();
    await act(async () => document.querySelector('form')!.dispatchEvent(new Event("submit", {bubbles:true,cancelable:true})));
    expect(client.submitApplication).not.toHaveBeenCalled();
    async function fill(id:string,value:string) {
      const el=document.querySelector<HTMLInputElement|HTMLTextAreaElement>(id)!;
      await act(async () => {
        Object.getOwnPropertyDescriptor(el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype,"value")!.set!.call(el,value);
        el.dispatchEvent(new Event("input",{bubbles:true}));
      });
    }
    await fill('#upgrade-organization','个人'); await fill('#upgrade-upgradeReason','需要更多知识库容量');
    await act(async () => document.querySelector<HTMLInputElement>('input[value="CODING"]')!.click());
    await act(async () => window.dispatchEvent(new Event("focus")));
    expect(document.querySelector<HTMLInputElement>('#upgrade-organization')!.value).toBe("个人");
    client.submitApplication.mockRejectedValueOnce(new Error("网络暂时不可用"));
    await click("提交申请"); expect(document.body.textContent).toContain("网络暂时不可用");
    expect(document.querySelector<HTMLInputElement>('#upgrade-organization')!.value).toBe("个人");
    const first=client.submitApplication.mock.calls[0]![0];
    expect(first.answers.additionalContact).toBe('');
    expect(first).not.toHaveProperty('userId'); expect(first).not.toHaveProperty('phoneNumber');
    client.summary.mockResolvedValue({...summary,plan:{...summary.plan,code:'PRO'},account:{...summary.account,balance:'5234.56',version:3}} as never);
    await click("提交申请");
    expect(client.submitApplication.mock.calls[1]![0]).toEqual(first);
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(host.textContent).toContain("已成功升级进阶版");
    expect(host.textContent).not.toContain("现在申请");
  } finally { Object.defineProperty(window,"memmy",{value:previous,configurable:true}); }
});
it("keeps the questionnaire local and closes it when the account changes", async () => {
  const client = fixture();
  await mount(client); await click("申请升级"); await click("现在申请");
  expect(document.querySelector('a[target="_blank"]')).toBeNull();
  expect(document.querySelector('[role="dialog"]')).not.toBeNull();
  await act(async () => switchAccount("another-user"));
  expect(document.querySelector('[role="dialog"]')).toBeNull();
});
it.each([
  ["CN_ZH", ["usageFrequency", "useCases", "upgradeReason", "organization", "role"]],
  ["CN_EN", ["role", "useCases", "organization", "usageFrequency", "upgradeReason"]],
  ["INTL_ZH", ["upgradeReason", "useCases", "usageFrequency", "organization", "role"]],
  ["INTL_EN", ["upgradeReason", "useCases", "role", "organization", "usageFrequency"]]
] as const)("preserves the source questionnaire field order for %s", async (formType, order) => {
  const client = fixture();
  const english = formType.endsWith("_EN");
  vi.stubEnv("MEMMY_APP_EDITION", formType.startsWith("INTL_") ? "intl" : "cn");
  await mount(client, english ? "en-US" : "zh-CN");
  await click(english ? "Apply for upgrade" : "申请升级");
  await click(english ? "Apply now" : "现在申请");
  const form=document.querySelector('[role="dialog"] form')!;
  const fields=[...form.children].slice(0,5).map(el => el.tagName==='FIELDSET' ? el.querySelector('input')!.name : el.querySelector('input,textarea')!.id.replace('upgrade-',''));
  expect(fields).toEqual(order);
  expect(form.querySelectorAll('input[type="checkbox"]')).toHaveLength(7);
  expect(form.querySelector<HTMLInputElement>('#upgrade-organization')?.required).toBe(true);
  expect(form.querySelector<HTMLTextAreaElement>('#upgrade-upgradeReason')?.required).toBe(true);
  expect(form.querySelector('#upgrade-additionalContact')).toBeNull();
  expect(form.firstElementChild?.textContent).toMatch(/^01/);
});
const usageRow = { callId: "local-test-call", requestId: "local-test-request", domain: "agent", operation: "CHAT", model: "actual-test-model", inputTokens: 100, outputTokens: 20, chargedCredits: "1.01", status: "SETTLED", businessDate: "2026-11-03", callCount: 1, startedAt: "2026-11-03T10:00:00+08:00", settledAt: "2026-11-03T10:01:00+08:00", requestContent: null, requestContentStatus: "UNAVAILABLE" };
it("shows only the turn query and dismisses it on account change", async () => {
  const client = fixture();
  const query = "第一行\n请整理成表格";
  client.usage.mockResolvedValueOnce({ items: [{ ...usageRow, operation: "AGENT_TURN", requestContent: query,
    requestContentStatus: "AVAILABLE", callCount: 2, model: "" }], hasMore: false, nextCursor: null } as never);
  await mount(client);
  expect(host.querySelector("tbody td:nth-child(3)")?.textContent).toBe("Memmy Agent 模型");
  await act(async () => host.querySelector<HTMLElement>('tbody span[tabindex="0"]')!.focus());
  expect(document.querySelector('[role="tooltip"]')?.textContent).toBe(query);
  expect(client.usageDetail).not.toHaveBeenCalled();
  await act(async () => switchAccount("100002"));
  expect(document.querySelector('[role="tooltip"]')).toBeNull();
});
it("shows the actual result of a manual balance refresh even when the amount is unchanged", async () => {
  const client = fixture();
  await act(async () => root.render(<AppProviders><NotificationCenterProvider><Harness client={client} /></NotificationCenterProvider></AppProviders>));
  const button = host.querySelector<HTMLButtonElement>('button[aria-label="刷新"]')!;
  expect(document.querySelector(".memmy-notification-stack")).toBeNull();

  let finishRefresh!: (value: typeof summary) => void;
  client.summary.mockImplementationOnce(() => new Promise(resolve => { finishRefresh = resolve; }));
  await click("刷新");
  expect(button.disabled).toBe(true);
  expect(button.getAttribute("aria-busy")).toBe("true");
  expect(button.title).toBe("刷新中");
  expect(document.querySelector(".memmy-notification-stack")).toBeNull();

  await act(async () => finishRefresh(summary));
  expect(button.disabled).toBe(false);
  expect(button.title).toMatch(/^已更新 /);
  expect(document.querySelector(".memmy-notification--success")?.textContent).toContain("积分余额已刷新");
  expect(host.textContent).toContain("1,214.56");

  const updatedTitle = button.title;
  client.summary.mockRejectedValueOnce(new Error("offline"));
  await click("刷新");
  expect(button.disabled).toBe(false);
  expect(button.title).toBe(updatedTitle);
  expect(document.querySelector(".memmy-notification--warning")?.textContent).toContain("积分余额刷新失败，请重试。");
  expect(host.textContent).toContain("1,214.56");
});

it("keeps cached balance, usage and rewards visible after a refresh fails", async () => {
  const client = fixture();
  client.usage.mockResolvedValueOnce({ items: [usageRow], hasMore: false, nextCursor: null } as never);
  await mount(client);
  client.summary.mockRejectedValueOnce(new Error("offline"));
  client.usage.mockRejectedValueOnce(new Error("offline"));
  await act(async () => window.dispatchEvent(new Event("memmy:credits-refresh")));
  expect(host.textContent).toContain("1,214.56");
  expect(host.querySelector("tbody td:nth-child(3)")?.textContent).toBe("Memmy Agent 模型");
  expect(host.textContent).not.toContain("数据可能不是最新");
  await click("平台奖励积分");
  expect(host.textContent).toContain(reward.sourceName);
  expect(host.textContent).not.toContain("数据可能不是最新");
});
it("renders real usage in the original table without new detail or balance panels", async () => {
  const client = fixture();
  client.usage.mockResolvedValueOnce({ items: [usageRow], hasMore: true, nextCursor: "signed-next", total: 11 } as never);
  client.usage.mockResolvedValue({ items: [usageRow], hasMore: false, nextCursor: null, total: 11 } as never);
  await mount(client);
  expect(host.querySelector("tbody td:nth-child(3)")?.textContent).toBe("Memmy Agent 模型"); expect(host.textContent).toContain("1.01");
  expect(host.textContent).toContain("请求内容不可用（未保存或已过保留期）");
  expect(host.querySelector('tbody button')).toBeNull();
  expect(host.textContent).not.toContain("余额变动流水");
  const pagination = host.querySelector('nav[aria-label="消耗明细分页"]');
  expect(pagination?.textContent).toContain("1 / 2");
  expect(pagination?.textContent).toContain("共 11 条");
  await click("下一页"); expect(client.usage).toHaveBeenLastCalledWith(expect.objectContaining({ cursor: "signed-next", limit: 10 }), expect.any(AbortSignal));
  expect(pagination?.textContent).toContain("2 / 2");
  await click("记忆服务"); expect(client.usage).toHaveBeenLastCalledWith(expect.objectContaining({ domain: "memory" }), expect.any(AbortSignal));
  expect(client.usage.mock.calls.at(-1)?.[0]).not.toHaveProperty("cursor");
  expect(host.querySelector('tbody')?.textContent).toContain("Agent 执行");
  expect(client.ledger).not.toHaveBeenCalled(); expect(client.usageDetail).not.toHaveBeenCalled();
});

it("shows daily memory totals with today's refresh time and historical dates per PRD", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    vi.setSystemTime(new Date(2026, 10, 19, 11, 13));
    const client = fixture();
    const memoryRow = { ...usageRow, domain: "memory", operation: "MEMORY_SUMMARY", callId: null, callCount: 2 };
    const items = [
      { ...memoryRow, chargedCredits: "0.59", businessDate: "2026-11-19", startedAt: new Date(2026, 10, 19, 9, 42).toISOString() },
      { ...memoryRow, chargedCredits: "0.30", businessDate: "2026-11-18", startedAt: new Date(2026, 10, 18, 16, 27).toISOString() },
    ];
    client.usage.mockResolvedValue({ items, total: 2, hasMore: false, nextCursor: null } as never);
    await mount(client);
    await click("记忆服务");
    const dates = () => [...host.querySelectorAll("#usage-list tbody td:first-child")].map(cell => cell.textContent);
    const amounts = () => [...host.querySelectorAll("#usage-list tbody td:last-child")].map(cell => cell.textContent);
    expect(dates()).toEqual([expect.stringMatching(/11\/19.*11:13/), "2026-11-18"]);
    expect(amounts()).toEqual(["0.59", "0.30"]);
    expect(host.querySelector("tbody td:nth-child(3)")?.textContent).toBe(memoryRow.model);
    expect(host.textContent).toContain("共 2 条");
    expect(host.querySelector("#usage-list th")?.textContent).toBe("日期");
    vi.setSystemTime(new Date(2026, 10, 19, 12, 25));
    await click("刷新消耗明细");
    expect(dates()).toEqual([expect.stringMatching(/11\/19.*12:25/), "2026-11-18"]);
    expect(amounts()).toEqual(["0.59", "0.30"]); // Refreshing does not add another charge.
  } finally {
    vi.useRealTimers();
  }
});

it("holds the previous height only while loading, then fits the actual rows", async () => {
  const bounds = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({ height: 480 } as DOMRect);
  const client = fixture();
  client.usage.mockResolvedValue({ items: [usageRow], hasMore: false, nextCursor: null, total: 1 } as never);
  await mount(client);
  let resolve!: (value: never) => void;
  client.usage.mockImplementationOnce(() => new Promise(done => { resolve = done; }));
  await click("记忆服务");
  expect(host.querySelector('[role="tabpanel"]')?.getAttribute("aria-busy")).toBe("true");
  expect(host.querySelector<HTMLElement>('[role="tabpanel"]')?.style.minHeight).toBe("480px");
  expect(host.textContent).not.toContain("正在读取积分");
  expect(host.querySelector("tbody")?.textContent).not.toContain("local-test-request");
  await act(async () => resolve({ items: [], hasMore: false, nextCursor: null, total: 0 } as never));
  expect(host.querySelector('nav[aria-label="消耗明细分页"]')?.textContent).toContain("共 0 条");
  expect(host.querySelector<HTMLElement>('[role="tabpanel"]')?.style.minHeight).toBe("");
  bounds.mockRestore();
});

it("uses ledger-derived consumed amounts for expired grants", () => {
  const bucket = creditDisplayBuckets([], [{ ...reward, used: "15.44", remaining: "0.00", reserved: "0.00", status: "EXPIRED" }])[0]!;
  expect(bucket.usageKnown).toBe(true); expect(bucket.used).toBe(1544n);
});

it.each([
  ["0.00", "0.00", "250.00"],
  ["15.44", "0.00", "234.56"],
  ["15.44", "20.00", "214.56"],
])("shows expired credits excluding consumed %s and held %s", async (used, reserved, expected) => {
  const client = fixture();
  client.grants.mockResolvedValue({ items: [{ ...reward, used, remaining: "0.00", reserved, status: "EXPIRED", expiresAt: "2026-01-01T00:00+08:00" }], hasMore: false, nextCursor: null });
  await mount(client); await click("平台奖励积分"); await click("已过期");
  expect(host.textContent).toContain(`失效积分${expected}`);
  expect(host.textContent).toContain(`已使用 ${used} / 250.00`);
});

it("shows the spendable balance in the account menu when the server includes holds in balance", async () => {
  const { AppFrame } = await vi.importActual<typeof import("../app-frame.js")>("../app-frame.js");
  const client = fixture();
  function MenuHarness() {
    const { dispatch } = useAppState(); const { setClients } = useApiClients();
    useEffect(() => {
      setClients({ credits: client } as AppClients);
      dispatch(appActions.bootstrapLoaded({ ...mockBootstrap, app: { ...mockBootstrap.app, userMode: "account", language: "zh-CN" } }, "/settings"));
      dispatch(appActions.accountUpdated({ userId: "100001", email: "menu-test@example.invalid" }));
    }, [dispatch, setClients]);
    return <AppFrame title="test"><div>test</div></AppFrame>;
  }
  await act(async () => root.render(<AppProviders><MenuHarness /></AppProviders>));
  const trigger = host.querySelector<HTMLButtonElement>('[data-account-menu-trigger="true"]'); expect(trigger).not.toBeNull();
  await act(async () => trigger!.click());
  const menu = document.querySelector('[role="menu"]');
  expect(menu?.textContent).toContain("免费版"); expect(menu?.textContent).toContain("1,214.56");
  expect(menu?.textContent).not.toContain("1,234.56");
  expect(menu?.textContent).not.toContain("套餐积分"); expect(menu?.textContent).not.toContain("平台奖励积分");
  let resolveRefresh!: (value: typeof summary) => void;
  client.summary.mockImplementationOnce(() => new Promise(resolve => { resolveRefresh = resolve; }));
  await click("刷新积分余额");
  expect(menu?.textContent).toContain("1,214.56");
  expect(menu?.textContent).not.toContain("正在读取积分");
  expect(menu?.textContent).not.toContain("—");
  await act(async () => resolveRefresh({
    ...summary,
    account: { balance: "1233.56", held: "0.00", spendable: "1233.56", version: 3 },
    balanceBySource: { plan: "1000.00", reward: "233.56" },
  }));
  expect(menu?.textContent).toContain("1,233.56");
  client.summary.mockRejectedValueOnce(new Error("offline"));
  await click("刷新积分余额");
  expect(menu?.textContent).toContain("1,233.56");
  expect(menu?.textContent).not.toContain("数据可能不是最新");
});
it("shows a failed read inside the account menu balance field", async () => {
  const { AppFrame } = await vi.importActual<typeof import("../app-frame.js")>("../app-frame.js");
  const client = fixture(); client.summary.mockRejectedValueOnce(new Error("offline"));
  function MenuHarness() {
    const { dispatch } = useAppState(); const { setClients } = useApiClients();
    useEffect(() => {
      setClients({ credits: client } as AppClients);
      dispatch(appActions.bootstrapLoaded({ ...mockBootstrap, app: { ...mockBootstrap.app, userMode: "account", language: "zh-CN" } }, "/settings"));
      dispatch(appActions.accountUpdated({ userId: "100001" }));
    }, [dispatch, setClients]);
    return <AppFrame title="test"><div>test</div></AppFrame>;
  }
  await act(async () => root.render(<AppProviders><MenuHarness /></AppProviders>));
  const trigger = host.querySelector<HTMLButtonElement>('[data-account-menu-trigger="true"]');
  await act(async () => trigger!.click());
  const menu = document.querySelector('[role="menu"]');
  expect(menu?.textContent).toContain("积分余额读取失败");
  expect(menu?.querySelector(".app-frame-sidebar-menu__quota-status")).toBeNull();
  await click("重试读取积分");
  expect(menu?.textContent).toContain("1,214.56");
});
it("opens the balance redemption form from a promotion and keeps it open on a second click", async () => {
  const client = fixture();
  const now = Date.now();
  const desktopContent: DesktopContent = { locale: "zh-CN", pages: [], agreements: [], promotions: [{
    promotionId: "voucher", title: "兑换活动", description: "活动说明", targetUrl: "memmy://credits/redemptions",
    startAt: new Date(now - 60_000).toISOString(), endAt: new Date(now + 60_000).toISOString(),
    rewardRule: { type: "VOUCHER", amount: "20.00", validDays: null },
  }] };
  await act(async () => root.render(<AppProviders><Harness client={client} desktopContent={desktopContent} /></AppProviders>));
  expect(host.querySelector("#credits-redeem-panel")).toBeNull();
  await click("兑换活动");
  const input = host.querySelector<HTMLInputElement>("#credits-balance #credit-redemption-code")!;
  expect(input).toBeTruthy();
  await vi.waitFor(() => expect(document.activeElement).toBe(input));
  await click("兑换活动");
  expect(host.querySelector("#credit-redemption-code")).toBe(input);
  expect(client.redeem).not.toHaveBeenCalled();
  await click("兑换码");
  expect(host.querySelector("#credits-redeem-panel")).toBeNull();
});
it("retries a live redemption with the same request ID and displays its actual result", async () => {
  const client = fixture();
  client.redeem.mockRejectedValueOnce(new Error("timeout"));
  client.redeem.mockResolvedValueOnce({ redeemed: true, activityName: "测试活动", grant: { grantId: "3", amount: "123.45", expiresAt: null }, balance: "1358.01", accountVersion: 3 });
  await mount(client); await click("兑换码");
  const input = host.querySelector<HTMLInputElement>("#credit-redemption-code")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "TEST-123");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  const submit = () => act(async () => { host.querySelector<HTMLButtonElement>('button[type="submit"]')!.click(); });
  await submit(); expect(host.querySelector('[role="alert"]')?.textContent).toBe("timeout");
  await submit();
  expect(client.redeem.mock.calls[0]).toEqual(client.redeem.mock.calls[1]);
  expect(client.redeem.mock.calls[0]?.[1]).toBe("TEST-123");
  expect(host.textContent).toContain("测试活动 +123.45"); expect(input.value).toBe("");
});
it("hides the home reminder when today's check-in is already claimed", async () => {
  const client = fixture();
  client.summary.mockResolvedValue({ ...summary, checkin: { ...summary.checkin, claimedToday: true } });
  await act(async () => root.render(<AppProviders><Harness client={client} home /></AppProviders>));
  expect(host.querySelector(".home-checkin")).toBeNull();
  expect(client.checkin).not.toHaveBeenCalled();
});
it("closes today's reminder without claiming and keeps it available for another account", async () => {
  const client = fixture();
  await act(async () => root.render(<AppProviders><Harness client={client} home /></AppProviders>));
  await act(async () => host.querySelector<HTMLButtonElement>(".home-checkin__close")!.click());
  expect(host.querySelector(".home-checkin")).toBeNull();
  expect(client.checkin).not.toHaveBeenCalled();
  await act(async () => switchAccount("100002"));
  expect(host.querySelector(".home-checkin")).not.toBeNull();
});
it("home check-in reminder collapses after a successful claim and confirms with a toast", async () => {
  const client = fixture();
  client.checkin.mockImplementationOnce(async () => {
    client.summary.mockResolvedValue({ ...summary, account: { ...summary.account, version: 3 }, checkin: { ...summary.checkin, claimedToday: true } });
    return { claimed: true, alreadyClaimed: false, businessDate: "2026-11-12", grant: { grantId: "3", amount: "100.00", expiresAt: "2026-12-12T00:00:00+08:00" }, balance: "1334.56", accountVersion: 3 };
  });
  window.localStorage.removeItem("memmy.home.checkinDismissedOn:100001");
  await act(async () => root.render(<AppProviders><NotificationCenterProvider><Harness client={client} home /></NotificationCenterProvider></AppProviders>));
  expect(host.querySelector(".home-checkin")).not.toBeNull();
  await act(async () => host.querySelector<HTMLButtonElement>(".home-checkin__action")!.click());
  // The reminder is gone for today and the confirmation moved into the notification center.
  expect(host.querySelector(".home-checkin")).toBeNull();
  expect(window.localStorage.getItem("memmy.home.checkinDismissedOn:100001")).not.toBeNull();
  expect(document.body.textContent).toContain("今日已签到");
  expect(document.body.textContent).toContain("100 积分已到账");
  expect(document.querySelector(".memmy-notification-stack--bottom-left")?.textContent).toContain("100 积分已到账");
  expect(document.querySelector(".memmy-notification-stack--top-right")).toBeNull();
});
it("confirms a preview check-in once, adds the reward once, and avoids live requests", async () => {
  window.history.replaceState({}, "", "/?credits-preview=1");
  const client = fixture();
  await act(async () => root.render(<AppProviders><NotificationCenterProvider><Harness client={client} home /></NotificationCenterProvider></AppProviders>));
  const balanceBefore = describeCreditPool(readCreditDemo()).totalRemaining;
  const button = host.querySelector<HTMLButtonElement>(".home-checkin__action")!;
  await act(async () => {
    button.click();
    button.click();
  });
  const toasts = document.querySelectorAll(".memmy-notification-stack--bottom-left .memmy-notification--success");
  expect(toasts).toHaveLength(1);
  expect(toasts[0]?.textContent).toContain("今日已签到");
  expect(toasts[0]?.textContent).toContain("100 积分已到账");
  expect(describeCreditPool(readCreditDemo()).totalRemaining).toBeCloseTo(balanceBefore + 100);
  expect(host.querySelector(".home-checkin")).toBeNull();
  expect(client.checkin).not.toHaveBeenCalled();
});
it("shows the check-in confirmation for three seconds before sliding out", async () => {
  const client = fixture();
  client.checkin.mockResolvedValue({ claimed: true, alreadyClaimed: false, grant: { amount: "100.00" }, accountVersion: 3 });
  await act(async () => root.render(<AppProviders><NotificationCenterProvider><Harness client={client} home /></NotificationCenterProvider></AppProviders>));
  vi.useFakeTimers();
  try {
    await click("领取");
    const card = document.querySelector(".memmy-notification-stack .memmy-notification");
    expect(card?.textContent).toContain("100 积分已到账");
    act(() => vi.advanceTimersByTime(2999));
    expect(card?.classList.contains("memmy-notification--leaving")).toBe(false);
    act(() => vi.advanceTimersByTime(1));
    expect(card?.classList.contains("memmy-notification--leaving")).toBe(true);
    act(() => vi.advanceTimersByTime(240));
    expect(card?.isConnected).toBe(false);
  } finally {
    vi.useRealTimers();
  }
});
it("check-in retries reuse the request ID and refresh the authoritative status", async () => {
  window.localStorage.removeItem("memmy.home.checkinDismissedOn:100001");
  const client = fixture();
  client.checkin.mockRejectedValueOnce(new Error("timeout"));
  client.checkin.mockImplementationOnce(async () => {
    client.summary.mockResolvedValue({ ...summary, account: { ...summary.account, version: 3 }, checkin: { ...summary.checkin, claimedToday: true } });
    return { claimed: true, alreadyClaimed: false, businessDate: "2026-11-03", grant: { grantId: "3", amount: "100.00", expiresAt: "2026-12-03T00:00:00+08:00" }, balance: "1334.56", accountVersion: 3 };
  });
  await act(async () => root.render(<AppProviders><Harness client={client} home /></AppProviders>));
  await act(async () => host.querySelector<HTMLButtonElement>(".home-checkin__action")!.click());
  expect(host.querySelector('[role="alert"]')?.textContent).toBe("timeout");
  await act(async () => host.querySelector<HTMLButtonElement>(".home-checkin__action")!.click());
  expect(client.checkin.mock.calls[0]).toEqual(client.checkin.mock.calls[1]);
  // A successful claim collapses the dismissible home reminder instead of leaving a "done" row.
  expect(host.querySelector(".home-checkin")).toBeNull();
});
it("an already claimed check-in refreshes the status without showing a new reward toast", async () => {
  window.localStorage.removeItem("memmy.home.checkinDismissedOn:100001");
  const client = fixture();
  client.checkin.mockImplementationOnce(async () => {
    client.summary.mockResolvedValue({ ...summary, checkin: { ...summary.checkin, claimedToday: true } });
    throw new ApiRequestError("今日已签到", 409, "CHECKIN_ALREADY_CLAIMED");
  });
  await act(async () => root.render(<AppProviders><NotificationCenterProvider><Harness client={client} home /></NotificationCenterProvider></AppProviders>));
  const reads = client.summary.mock.calls.length;
  await act(async () => host.querySelector<HTMLButtonElement>(".home-checkin__action")!.click());
  expect(client.summary.mock.calls.length).toBeGreaterThan(reads);
  expect(host.querySelector(".home-checkin")).toBeNull();
  expect(document.body.textContent).not.toContain("100 积分已到账");
});
