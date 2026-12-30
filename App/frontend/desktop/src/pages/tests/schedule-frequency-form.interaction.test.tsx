// @vitest-environment happy-dom

import { act, useRef, useState, type ChangeEvent, type RefObject } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AppProviders } from "../../app/providers.js";
import { I18nProvider } from "../../i18n/i18n-provider.js";
import { emptyEnterpriseScheduleDraft, scheduleRuleKind, type EnterpriseScheduleDraft } from "../enterprise-schedule-model.js";
import { ScheduleExpressionEditor, ScheduleForm, ScheduleFrequencyEditor, scheduleDateFace } from "../schedules-page.js";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe("schedule frequency form", () => {
  let root: Root;
  const onCreateProject = vi.fn();
  const onGoHome = vi.fn();
  let latest: EnterpriseScheduleDraft;

  function Harness() {
    const fileInputRef = useRef<HTMLInputElement | null>(null);
    const [draft, setDraft] = useState(() => emptyEnterpriseScheduleDraft({ instanceId: "sales", engineId: "openclaw" }));
    latest = draft;
    return (
      <ScheduleForm
        draft={draft}
        editingJob={null}
        runs={[]}

        capabilities={{
          imBound: true,
          imChannel: null,
          imRecipientLabel: null,
          imTargets: [
            { channel: "feishu", recipientLabel: "Feishu" },
            { channel: "dingtalk", recipientLabel: "DingTalk" },
            { channel: "wechat", recipientLabel: "WeChat" }
          ]
        }}
        projects={[{ id: "alpha", name: "Alpha" }]}
        busy={false}
        uploading={false}
        error={null}
        fileInputRef={fileInputRef as RefObject<HTMLInputElement | null>}
        onPatch={(partial) => setDraft((current) => ({ ...current, ...partial }))}
        onUpload={(_event: ChangeEvent<HTMLInputElement>) => undefined}
        onRemoveAttachment={() => undefined}
        onCancel={() => undefined}
        onConnectIm={() => undefined}
        onGoHome={onGoHome}
        onSave={() => undefined}
        onRun={() => undefined}
        onDelete={() => undefined}
        onLifecycle={() => undefined}
        onOpenRun={() => undefined}
        onCreateProject={onCreateProject}
      />
    );
  }

  afterEach(() => {
    act(() => root.unmount());
    document.body.replaceChildren();
  });

  it("uses custom selects for project, period, and push channel, and preserves the original modes alongside custom schedules", async () => {
    const container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    await act(async () => root.render(<AppProviders><Harness /></AppProviders>));

    expect(container.querySelector("select")).toBeNull();
    expect(tabLabels()).toEqual(["周期", "按间隔", "单次", "自定义"]);
    expect(container.querySelector('[aria-label="周期"]')?.textContent).toContain("每天");
    expect(container.querySelector('[aria-label="生效开始日期"]')).toHaveProperty("lang", "zh-CN");
    expect(container.querySelector('[aria-label="生效结束日期"]')).toHaveProperty("lang", "zh-CN");
    expect([...container.querySelectorAll(".schedule-date__face")].map((node) => node.textContent)).toEqual(["yyyy/mm/dd", "yyyy/mm/dd"]);
    expect(container.querySelector('[aria-label="执行时间"]')).toHaveProperty("lang", "zh-CN");
    expect(container.querySelector(".schedule-page")?.getAttribute("lang")).toBe("zh-CN");

    clickText("按间隔");
    expect(container.querySelector('[aria-label="间隔小时"]')).not.toBeNull();
    expect(container.querySelectorAll(".schedule-weekday-chip")).toHaveLength(7);
    expect(scheduleRuleKind(latest)).toBe("interval");

    clickText("单次");
    expect(container.querySelector('[aria-label="单次日期"]')).not.toBeNull();
    expect(container.querySelector(".schedule-date__face")?.textContent).toMatch(/^\d{4}\/\d{2}\/\d{2}$/u);
    expect(container.querySelector('[aria-label="生效开始日期"]')).toBeNull();
    expect(scheduleRuleKind(latest)).toBe("once");

    clickText("自定义");
    const expression = container.querySelector<HTMLTextAreaElement>('[aria-label="自定义规则或表达式"]')!;
    expect(expression).not.toBeNull();
    expect(container.querySelector('[aria-label="间隔秒数"]')).toBeNull();
    expect(container.querySelector('[aria-label="自定义周期"]')).toBeNull();
    expect(scheduleRuleKind(latest)).toBe("once");
    act(() => { Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(expression, "*/17 8-18 * * 1-5"); expression.dispatchEvent(new Event("input", { bubbles: true })); });
    expect(scheduleRuleKind(latest)).toBe("cron");
    expect(container.querySelector('.schedule-expression__validation')?.textContent).toContain("规则有效");
    expect(container.querySelector('.schedule-expression__preview')).toBeNull();
    act(() => { Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(expression, '{"rule":{"kind":"every","everySeconds":37},"timeZone":"America/New_York","activeFrom":null,"activeUntil":null,"maxRuns":7}'); expression.dispatchEvent(new Event("input", { bubbles: true })); });
    expect(scheduleRuleKind(latest)).toBe("every");
    expect(container.querySelector('.schedule-expression__validation')?.textContent).toContain(Intl.DateTimeFormat().resolvedOptions().timeZone);
    act(() => { Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(expression, "not a cron"); expression.dispatchEvent(new Event("input", { bubbles: true })); });
    expect(expression.getAttribute('aria-invalid')).toBe("true");
    expect(container.querySelector('.schedule-expression__validation')?.textContent).toContain("规则无效");
    expect(container.querySelectorAll('.schedule-expression__preview li')).toHaveLength(0);
    act(() => { Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(expression, '{"rule":{"kind":"weekly","weekdays":[1,3,5],"time":"09:30"},"maxRuns":12}'); expression.dispatchEvent(new Event("input", { bubbles: true })); });
    expect(scheduleRuleKind(latest)).toBe("weekly");
    expect(JSON.parse(expression.value).maxRuns).toBe(12);
    expect(container.querySelector('[aria-label="生效开始日期"]')).toBeNull();
    clickText("周期");
    openSelect("周期");
    clickText("每周", "[role=option]");
    expect(container.querySelectorAll(".schedule-weekday-chip")).toHaveLength(7);
    expect(scheduleRuleKind(latest)).toBe("weekly");
    expect(latest.weekdays).toEqual([1, 3, 5]);

    openSelect("项目（可选）");
    clickText("Alpha", "[role=option]");
    expect(latest.projectId).toBe("alpha");
    openSelect("项目（可选）");
    clickText("新建项目");
    expect(onCreateProject).toHaveBeenCalledOnce();

    const push = container.querySelector<HTMLInputElement>('input[aria-label="推送运行结果"]');
    expect(push).not.toBeNull();
    await act(async () => push!.click());
    openSelect("推送渠道");
    expect(optionLabels()).toEqual(["飞书", "钉钉", "微信"]);
    clickText("钉钉", "[role=option]");
    expect(latest.pushChannel).toBe("dingtalk");
  });

  it("opens interactive help without switching tabs and supports Escape, outside clicks and the home action", async () => {
    const container = document.createElement("div"); document.body.append(container); root = createRoot(container);
    await act(async () => root.render(<AppProviders><Harness /></AppProviders>));
    const help = container.querySelector<HTMLButtonElement>('[aria-label="定时规则帮助"]')!;
    expect(help.closest('button')).toBe(help);
    expect(help.closest('[role="tablist"]')).toBeNull();
    const before = latest;
    act(() => help.click());
    let panel = document.querySelector<HTMLElement>('.schedule-rule-help-popover')!;
    expect(panel.getAttribute('role')).toBe('dialog');
    expect(panel.textContent).toContain('自定义用于设置常规选项无法配置的定时安排。');
    expect(panel.textContent).toContain('由它帮你创建。');
    expect(panel.querySelector('pre')).toBeNull();
    expect(panel.querySelector('a')).toBeNull();
    expect(latest).toBe(before);
    expect(container.querySelector('.schedule-freq-tab--active')?.textContent).toBe('周期');
    expect(document.activeElement).toBe(panel.querySelector('button'));
    act(() => window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })));
    expect(document.querySelector('.schedule-rule-help-popover')).toBeNull();
    expect(document.activeElement).toBe(help);
    act(() => help.click());
    act(() => document.body.dispatchEvent(new Event('pointerdown', { bubbles: true })));
    expect(document.querySelector('.schedule-rule-help-popover')).toBeNull();
    act(() => help.click());
    panel = document.querySelector<HTMLElement>('.schedule-rule-help-popover')!;
    act(() => panel.querySelector<HTMLButtonElement>('.schedule-rule-help-home')!.click());
    expect(onGoHome).toHaveBeenCalledOnce();
    expect(document.querySelector('.schedule-rule-help-popover')).toBeNull();
    clickText('自定义');
    expect(container.querySelector('#schedule-expression-help')).toBeNull();
    expect(container.querySelector('.schedule-expression__examples')).toBeNull();
    expect(container.querySelector('.schedule-expression__preview')).toBeNull();
    expect(container.querySelector('[aria-label="自定义规则或表达式"]')?.getAttribute('rows')).toBe('8');
  });

  it("shows the English rule help and home action through the translation context", async () => {
    const container = document.createElement("div"); document.body.append(container); root = createRoot(container);
    await act(async () => root.render(<I18nProvider language="en-US"><ScheduleFrequencyEditor draft={emptyEnterpriseScheduleDraft()} onPatch={() => undefined} onGoHome={onGoHome} /></I18nProvider>));
    act(() => container.querySelector<HTMLButtonElement>('[aria-label="Schedule rule help"]')!.click());
    const panel = document.querySelector('.schedule-rule-help-popover')!;
    expect(panel.textContent).toContain('Custom rules cover schedules that the regular options cannot configure.');
    expect(panel.textContent).toContain('It will create the scheduled task for you.');
    expect(panel.querySelector('button')?.textContent).toBe('Go to home');
  });

  it("keeps an incomplete simple time editable when switching to custom", async () => {
    const container = document.createElement("div"); document.body.append(container); root = createRoot(container);
    await act(async () => root.render(<AppProviders><Harness /></AppProviders>));
    const time = container.querySelector<HTMLInputElement>('[aria-label="执行时间"]')!;
    act(() => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(time, ""); time.dispatchEvent(new Event("input", { bubbles: true })); });
    clickText("自定义");
    const expression = container.querySelector<HTMLTextAreaElement>('[aria-label="自定义规则或表达式"]')!;
    expect(expression.value).toContain('"time": ""');
    expect(expression.getAttribute("aria-invalid")).toBe("true");
    expect(container.querySelector('.schedule-expression__validation')?.textContent).toContain("规则无效");
  });

  it("renders invalid restored legacy custom data as editable JSON instead of throwing", async () => {
    const container = document.createElement("div"); document.body.append(container); root = createRoot(container);
    await act(async () => root.render(<AppProviders><ScheduleExpressionEditor draft={{ ...emptyEnterpriseScheduleDraft(), frequencyMode: "custom", customFrequency: "every", everySeconds: 0, timeZone: "Not/AZone" }} editingJob={null} onPatch={() => undefined} /></AppProviders>));
    const expression = container.querySelector<HTMLTextAreaElement>('[aria-label="自定义规则或表达式"]')!;
    expect(expression.value).toContain('"everySeconds": 0');
    expect(expression.value).toContain('"timeZone": "Not/AZone"');
    expect(expression.getAttribute("aria-invalid")).toBe("true");
  });

  function optionLabels(): string[] {
    return [...document.querySelectorAll<HTMLElement>("[role=option]")].map((option) => option.textContent ?? "");
  }

  function tabLabels(): string[] {
    return [...document.querySelectorAll<HTMLButtonElement>(".schedule-freq-tab")].map((button) => button.textContent ?? "");
  }

  function openSelect(label: string) {
    const control = [...document.querySelectorAll<HTMLElement>(".select-control")]
      .find((item) => item.querySelector("button")?.getAttribute("aria-label") === label);
    const button = control?.querySelector<HTMLButtonElement>("button");
    expect(button, label).toBeTruthy();
    act(() => button!.click());
  }

  function clickText(text: string, selector = "button") {
    const button = [...document.querySelectorAll<HTMLButtonElement>(selector)].find((item) => item.textContent === text);
    expect(button, text).toBeTruthy();
    act(() => button!.click());
  }
});

describe("schedule date face", () => {
  it("follows the client language instead of the operating-system date order", () => {
    expect(scheduleDateFace("", "zh-CN")).toBe("yyyy/mm/dd");
    expect(scheduleDateFace("2026-10-26", "zh-CN")).toBe("2026/10/26");
    expect(scheduleDateFace("not-a-date", "zh-CN")).toBe("yyyy/mm/dd");
    expect(scheduleDateFace("", "en-US")).toBe("mm/dd/yyyy");
    expect(scheduleDateFace("2026-10-26", "en-US")).toBe("10/26/2026");
  });
});
