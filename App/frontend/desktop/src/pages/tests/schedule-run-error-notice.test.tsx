// @vitest-environment happy-dom

import { readFileSync } from "node:fs";
import path from "node:path";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { I18nProvider } from "../../i18n/i18n-provider.js";
import { ScheduleRunErrorNotice } from "../schedules-page.js";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const ENGINE_ERROR = '{"code":"ENGINE_EXECUTION_FAILED","message":"Engine codex returned an invalid startTurn response"}';

describe("ScheduleRunErrorNotice", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    document.body.replaceChildren();
  });

  it("separates user guidance from engine diagnostics", () => {
    act(() => {
      root.render(<I18nProvider language="zh-CN"><ScheduleRunErrorNotice code="error" message={ENGINE_ERROR} fallbackLabel="执行失败" /></I18nProvider>);
    });

    const card = container.querySelector<HTMLElement>(".schedule-run-detail__error")!;
    const text = container.querySelector<HTMLElement>(".schedule-run-detail__error-text")!;
    expect(card.textContent).toContain("Engine codex returned an invalid startTurn response");
    expect(card.querySelector(".agent-model-error-notice__detail")?.textContent).toContain("ENGINE_EXECUTION_FAILED");
    expect(card.textContent).not.toContain("{");
    expect(text.textContent).toBe("请按提示处理后重试。若问题持续出现，请复制诊断信息并联系管理员。");
    expect(text.textContent).not.toContain("Engine codex");

    const css = readFileSync(path.resolve("src/pages/schedules-page.css"), "utf8");
    const rule = css.slice(css.indexOf(".schedule-run-detail__error-text {"), css.indexOf(".schedule-run-detail__error-text {") + 240);
    expect(rule).toContain("overflow-wrap: anywhere");
    expect(rule).toContain("white-space: pre-wrap");
    expect(rule).not.toContain("text-overflow");
    expect(rule).not.toContain("line-clamp");
    expect(rule).not.toContain("overflow: hidden");
  });

  it.each([
    ["zh-CN", "引擎执行失败，请稍后重试。"],
    ["en-US", "The engine failed. Try again later."],
  ])("uses the %s engine fallback for a missing diagnostic", (language, message) => {
    act(() => root.render(<I18nProvider language={language}><ScheduleRunErrorNotice code={null} message=" " fallbackLabel="Failed" /></I18nProvider>));
    expect(container.querySelector(".schedule-run-detail__error-text")?.textContent).toBe(message);
  });

  it("keeps a plain failure message and falls back when no code is stored", () => {
    act(() => {
      root.render(<I18nProvider language="zh-CN"><ScheduleRunErrorNotice code={null} message="上一次执行尚未结束。" fallbackLabel="执行失败" /></I18nProvider>);
    });

    expect(container.querySelector(".schedule-run-detail__error span")?.textContent).toBe("执行失败");
    expect(container.querySelector(".schedule-run-detail__error-text")?.textContent).toBe("上一次执行尚未结束。");
    expect(container.querySelector(".agent-model-error-notice__detail")?.textContent).toContain("上一次执行尚未结束。");
  });
});
