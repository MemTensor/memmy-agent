// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ScheduledTask } from "@memmy/local-api-contracts";
import type { AppClients } from "../../api/client-types.js";
import { MemmyAgentRequestError } from "../../api/memmy-agent-client.js";
import { ApiClientsContext, AppProviders } from "../../app/providers.js";
import { ScheduledTasksPage } from "../scheduled-tasks/page.js";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const task: ScheduledTask = {
  id: "1", updatedAtMs: 12, name: "汇总", message: "汇总当天进展", enabled: false, system: false,
  channel: "websocket", schedule: { kind: "every", everyMs: 3600000 },
  nextRunAtMs: null, lastRunAtMs: null, lastStatus: null,
};
const mutate = vi.fn();
let root: Root;

beforeEach(async () => {
  const clients = { memmyAgent: {
    listScheduledTasks: async () => [task, { ...task, id: "2", system: true, name: "dream" }],
    mutateScheduledTask: mutate,
  } } as unknown as AppClients;
  root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () => root.render(<AppProviders>
    <ApiClientsContext.Provider value={{ clients, setClients: () => undefined }}>
      <ScheduledTasksPage />
    </ApiClientsContext.Provider>
  </AppProviders>));
});

afterEach(() => {
  act(() => root.unmount());
  document.body.replaceChildren();
  mutate.mockReset();
});

async function click(label: string, scope = ".scheduled-tasks") {
  const button = [...document.querySelectorAll<HTMLButtonElement>(scope + " button")]
    .find(element => (element.getAttribute("aria-label") ?? element.textContent) === label);
  expect(button, label).toBeDefined();
  await act(async () => button!.click());
}

async function submit() {
  await act(async () => {
    document.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  });
}

it("shows protected jobs, toggles a user job and requires confirmation to delete", async () => {
  expect(document.querySelector('article[aria-label="dream"] button')).toBeNull();
  expect(document.querySelector('article[aria-label="dream"]')?.textContent).toContain("只读");
  mutate.mockResolvedValueOnce([{ ...task, enabled: true }]).mockResolvedValueOnce([task]).mockResolvedValueOnce([]);
  await click("恢复");
  expect(mutate).toHaveBeenCalledWith({ id: "1", updatedAtMs: 12, action: "setEnabled", enabled: true });
  await click("暂停");
  expect(mutate).toHaveBeenLastCalledWith(expect.objectContaining({ enabled: false }));
  await click("删除");
  expect(mutate).toHaveBeenCalledTimes(2);
  await click("取消", '[role="dialog"]');
  await click("删除");
  await click("删除", '[role="dialog"]');
  expect(mutate).toHaveBeenLastCalledWith({ id: "1", updatedAtMs: 12, action: "delete" });
  expect(document.body.textContent).toContain("暂无定时任务");
});

it("preserves the editor after a conflict and omits an unchanged interval", async () => {
  mutate.mockRejectedValueOnce(new MemmyAgentRequestError("changed", 409, "task_changed"));
  await click("编辑");
  document.querySelector<HTMLInputElement>('input[name="name"]')!.value = "新标题";
  await submit();
  expect(mutate).toHaveBeenCalledWith({ id: "1", updatedAtMs: 12, action: "update", name: "新标题", message: task.message });
  expect(document.querySelector('[role="alert"]')?.textContent).toContain("刷新");
  expect(document.querySelector<HTMLInputElement>('input[name="name"]')!.value).toBe("新标题");
});

it("creates a daily task and renders the returned snapshot", async () => {
  mutate.mockResolvedValueOnce([{ ...task, name: "早报" }]);
  await click("新建定时任务");
  document.querySelector<HTMLInputElement>('input[name="name"]')!.value = "早报";
  document.querySelector("textarea")!.value = "汇总消息";
  await submit();
  expect(mutate).toHaveBeenCalledWith({ action: "create", language: "zh-CN", name: "早报", message: "汇总消息",
    schedule: { kind: "cron", expr: "0 9 * * *", tz: Intl.DateTimeFormat().resolvedOptions().timeZone } });
  expect(document.querySelector("article h2")?.textContent).toBe("早报");
});
