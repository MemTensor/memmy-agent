// @vitest-environment happy-dom
import { act, StrictMode, useEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AppProviders, useApiClients } from "../../app/providers.js";
import type { AppClients } from "../../api/client-types.js";
import { agentActions, appActions } from "../../state/app-actions.js";
import { useAppState, type AppStateContextValue } from "../../state/app-state.js";
import { FOCUSED_AGENT_CHAT_STORAGE_KEY } from "../../app/routes.js";
import { SCHEDULE_FORM_RETURN_KEY } from "../schedule-form-return.js";
import { SchedulesPage } from "../schedules-page.js";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe("schedule form return from IM Assistant", () => {
  let root: Root | null = null;
  let app: AppStateContextValue;
  let imBound = false;

  function Seeder() {
    app = useAppState();
    const { dispatch } = app;
    const { setClients } = useApiClients();
    useEffect(() => {
      dispatch(appActions.navigate("/scheduled-tasks"));
      setClients({
        memmyAgent: {
          listScheduledTasks: vi.fn(async () => ({
            revision: 1,
            jobs: [], runs: [],
            capabilities: {
              imBound,
              imChannel: null,
              imRecipientLabel: null,
              imTargets: imBound ? [{ channel: "feishu", recipientLabel: "飞书" }] : []
            }
          })),
        }
      } as unknown as AppClients);
    }, [dispatch, setClients]);
    return null;
  }

  afterEach(() => {
    if (root) act(() => root?.unmount());
    root = null;
    imBound = false;
    document.body.replaceChildren();
    window.sessionStorage.removeItem(SCHEDULE_FORM_RETURN_KEY);
    window.history.replaceState(null, "", "/");
  });

  it("opens IM Assistant directly and restores the new-task form draft on return", async () => {
    await renderPage(false);
    clickText("添加定时任务");
    setControlValue('input[placeholder="给这个定时任务起个名字"]', "晨会简报");
    setControlValue('textarea[aria-label="提示词与附件"]', "汇总昨天的销售");
    clickText("按间隔");
    expect(document.querySelector('[aria-label="间隔小时"]')).not.toBeNull();

    clickText("去连接");

    expect(app.state.navigation.currentPath).toBe("/im-assistant");
    expect(app.state.navigation.history).toEqual(["/welcome", "/scheduled-tasks", "/im-assistant"]);
    expect(window.location.hash).not.toBe("#tools-channels");
    expect(window.sessionStorage.getItem(SCHEDULE_FORM_RETURN_KEY)).toContain("晨会简报");

    imBound = true;
    await renderPage(true);

    expect(document.querySelector(".schedule-page--form")).not.toBeNull();
    expect(document.querySelector(".schedule-form-title")?.textContent).toBe("添加定时任务");
    expect(document.querySelector<HTMLInputElement>('input[placeholder="给这个定时任务起个名字"]')?.value).toBe("晨会简报");
    expect(document.querySelector<HTMLTextAreaElement>('textarea[aria-label="提示词与附件"]')?.value).toBe("汇总昨天的销售");
    expect(document.querySelector('[aria-label="间隔小时"]')).not.toBeNull();
    expect(document.querySelector(".schedule-link-btn")).toBeNull();
    const push = document.querySelector<HTMLInputElement>('input[aria-label="推送运行结果"]');
    expect(push?.disabled).toBe(false);
    expect(push?.checked).toBe(false);
    expect(window.sessionStorage.getItem(SCHEDULE_FORM_RETURN_KEY)).toBeNull();

    await renderPage(false);

    expect(document.querySelector(".schedule-page--form")).toBeNull();
    expect(document.querySelector(".schedule-empty h2")?.textContent).toBe("开启你的第一个定时任务吧");
  });

  it.each([false, true])("opens a blank home composer, preserves the unfinished schedule and returns intact (old session=%s)", async (oldSession) => {
    await renderPage(false);
    if (oldSession) {
      act(() => app.dispatch(agentActions.historyLoading("websocket:old-task", "old-task", "old-history")));
      expect(app.state.agent.currentSessionKey).toBe("websocket:old-task");
      act(() => app.dispatch(agentActions.composerDraftUpdated(`draft-${app.state.agent.newChatRequestId}`, "已有主页草稿")));
    }
    act(() => app.dispatch(agentActions.composerDraftUpdated("old-task", "旧会话未发送的内容")));
    window.sessionStorage.setItem(FOCUSED_AGENT_CHAT_STORAGE_KEY, "old-task");
    window.history.replaceState(null, "", "/?agentChatId=old-task");
    clickText("添加定时任务");
    setControlValue('input[placeholder="给这个定时任务起个名字"]', "需要继续编辑的计划");
    setControlValue('textarea[aria-label="提示词与附件"]', "草稿内容保留");
    clickText("自定义");
    const incomplete = '{"rule":{"kind":"weekly"';
    setControlValue('textarea[aria-label="自定义规则或表达式"]', incomplete);
    act(() => document.querySelector<HTMLButtonElement>('[aria-label="定时规则帮助"]')!.click());
    clickText("去主页", ".schedule-rule-help-popover button");
    expect(app.state.navigation.currentPath).toBe("/main");
    expect(app.state.agent.currentSessionKey).toBeNull();
    expect(app.state.agent.currentChatId).toBeNull();
    expect(app.state.agent.blankDraftActive).toBe(true);
    expect(app.state.agent.composerDraftsByScope["old-task"]).toBe("旧会话未发送的内容");
    if (oldSession) expect(app.state.agent.composerDraftsByScope[`draft-${app.state.agent.newChatRequestId}`]).toBe("已有主页草稿");
    expect(window.sessionStorage.getItem(FOCUSED_AGENT_CHAT_STORAGE_KEY)).toBeNull();
    expect(JSON.parse(window.sessionStorage.getItem(SCHEDULE_FORM_RETURN_KEY)!).draft).toMatchObject({ name: "需要继续编辑的计划", prompt: "草稿内容保留", customExpression: incomplete });
    await renderPage(false);
    expect(document.querySelector<HTMLInputElement>('input[placeholder="给这个定时任务起个名字"]')?.value).toBe("需要继续编辑的计划");
    expect(document.querySelector<HTMLTextAreaElement>('textarea[aria-label="自定义规则或表达式"]')?.value).toBe(incomplete);
    expect(window.sessionStorage.getItem(SCHEDULE_FORM_RETURN_KEY)).toBeNull();
  });

  it("keeps the draft when navigation remounts only the page under an already initialized client", async () => {
    await renderPage(false);
    clickText("添加定时任务");
    setControlValue('input[placeholder="给这个定时任务起个名字"]', "晨会简报");
    clickText("去连接");
    await act(async () => root!.render(<AppProviders><Seeder />{null}</AppProviders>));
    await act(async () => root!.render(<AppProviders><Seeder /><SchedulesPage /></AppProviders>));
    expect(document.querySelector<HTMLInputElement>('input[placeholder="给这个定时任务起个名字"]')?.value).toBe("晨会简报");
    expect(window.sessionStorage.getItem(SCHEDULE_FORM_RETURN_KEY)).toBeNull();
  });

  async function renderPage(strict: boolean) {
    if (root) act(() => root?.unmount());
    document.body.replaceChildren();
    const container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    const page = <AppProviders><Seeder /><SchedulesPage /></AppProviders>;
    await act(async () => {
      root?.render(strict ? <StrictMode>{page}</StrictMode> : page);
    });
  }

  function clickText(text: string, selector = "button") {
    const button = [...document.querySelectorAll<HTMLButtonElement>(selector)].find((item) => item.textContent === text);
    expect(button, text).toBeTruthy();
    act(() => button!.click());
  }

  function setControlValue(selector: string, value: string) {
    const element = document.querySelector<HTMLInputElement | HTMLTextAreaElement>(selector);
    expect(element, selector).toBeTruthy();
    const prototype = element instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(prototype, "value")!.set!.call(element, value);
    act(() => element!.dispatchEvent(new Event("input", { bubbles: true })));
  }
});
