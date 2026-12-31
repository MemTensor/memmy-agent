// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { I18nProvider } from "../../i18n/i18n-provider.js";
import { AgentInterruptedTaskBar } from "../agent-interrupted-task-bar.js";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
it("only continues on a user click and disables continuation while disconnected", () => {
  const container = document.createElement("div");
  const root = createRoot(container);
  const resume = vi.fn();
  const render = (disabled: boolean) => act(() => root.render(<I18nProvider language="zh-CN">
    <AgentInterruptedTaskBar disabled={disabled} onResume={resume} />
  </I18nProvider>));
  try {
    render(true);
    expect(container.textContent).toContain("任务已中断");
    expect(resume).not.toHaveBeenCalled();
    act(() => container.querySelector<HTMLButtonElement>("button")!.click());
    expect(resume).not.toHaveBeenCalled();
    render(false);
    act(() => container.querySelector<HTMLButtonElement>("button")!.click());
    expect(resume).toHaveBeenCalledOnce();
  } finally { act(() => root.unmount()); }
});
