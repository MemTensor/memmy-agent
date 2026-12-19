// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, it, expect, vi } from "vitest";
import { ApiRequestError } from "../../../api/http.js";
import { I18nProvider } from "../../../i18n/i18n-provider.js";
import { NotificationCenterProvider } from "../../../components/notification-center.js";
import { SkillsSubPage } from "../skills-sub-page.js";
import { createMemoryRuntimeClientStub, panelItemsOutput, skillPanelDetailFixture } from "./fixtures.js";

vi.mock("../../../analytics/use-analytics.js", () => ({ useAnalytics: () => ({ track: vi.fn() }) }));
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const time = "2026-12-01T00:00:00.000Z";
function make(source: string) {
  return {
    source,
    instance: source,
    record: "record-" + source,
    name: "report",
    status: "activated",
    updatedAt: time,
    createdAt: time,
    pending: false,
    displayTitle: { "zh-CN": "登记缺陷", "en-US": "Record Defects" },
    displayDescription: { "zh-CN": "整理验收记录", "en-US": "Organize the report" }
  };
}
const cleanup: Array<() => void> = [];
afterEach(async () => {
  await act(async () => {
    cleanup.splice(0).forEach((cb) => cb());
  });
  vi.useRealTimers();
});
async function render(duplicate = false) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  cleanup.push(() => {
    root.unmount();
    container.remove();
  });
  const primary = make("teach-mode"),
    other = make("codex");
  const choices = duplicate
    ? [primary, other, { ...make("codex"), instance: "second", record: "record-second" }]
    : [primary, other];
  let allowed = true;
  const getPanelMemory = vi.fn(async (key: string) => {
    const [, instance, part] = key.split(":");
    if (!allowed) throw new ApiRequestError("Skill unavailable", 404);
    const metadata = {
      instance,
      choices,
      historyCount: 1,
      history: part === "history" ? [{ id: "old", time, label: "1" }] : undefined
    };
    return {
      ...skillPanelDetailFixture,
      item: {
        ...skillPanelDetailFixture.item,
        id: "record-" + instance,
        metadata,
        body: part === "version" ? "older procedure" : "current " + instance
      }
    };
  });
  const manageRecordedSkill = vi.fn(async (id: string, action: string) => {
    primary.status = action === "archive" ? "archived" : "activated";
  });
  const client = createMemoryRuntimeClientStub({
    getPanelMemory,
    manageRecordedSkill,
    listPanelItems: async () =>
      panelItemsOutput(
        allowed
          ? [
              {
                ...skillPanelDetailFixture.item,
                metadata: {
                  instance: "teach-mode",
                  availableSources: ["teach-mode", "codex"],
                  choices
                }
              }
            ]
          : []
      )
  });
  const draw = (language: string) =>
    act(async () =>
      root.render(
        <I18nProvider language={language}>
          <NotificationCenterProvider>
            <SkillsSubPage client={client} onOpenMemoryReference={() => {}} />
          </NotificationCenterProvider>
        </I18nProvider>
      )
    );
  await draw("zh-CN");
  const click = (selector: string) => act(async () => container.querySelector<HTMLButtonElement>(selector)!.click());
  return {
    container,
    getPanelMemory,
    manageRecordedSkill,
    draw,
    click,
    access: (value: boolean) =>
      act(async () => {
        allowed = value;
        window.dispatchEvent(new Event("memmy-panel-invalidated"));
      })
  };
}
it("switches language and source, keeps an archived Teach Mode option, confirms deletion only for this instance", async () => {
  const { container, manageRecordedSkill, draw, click } = await render();
  expect(container.querySelectorAll(".sk-card").length).toBe(1);
  expect(container.textContent).toContain("登记缺陷");
  await click(".sk-open");
  expect(container.textContent).toContain("Memmy Teach Mode");
  await click(".sk-status-action");
  expect(manageRecordedSkill).toHaveBeenCalledWith("teach-mode", "archive");
  expect(container.textContent).toContain("已启用 1/2");
  expect(container.querySelector(".sk-paused-source")).not.toBeNull();
  await draw("en-US");
  expect(container.textContent).toContain("Record Defects");
  await click(".sk-status-action");
  expect(manageRecordedSkill).toHaveBeenCalledWith("teach-mode", "reactivate");
  await click(".memory-delete-button");
  expect(container.textContent).toContain("Other sources are unaffected.");
  await click(".memory-delete-cancel-button:not(.sk-status-action)");
  expect(manageRecordedSkill).toHaveBeenCalledTimes(2);
  await click(".sk-source[aria-pressed=false]");
  expect(container.textContent).toContain("current codex");
  await click(".sk-source[aria-pressed=false]");
  await click(".memory-delete-button");
  await click(".memory-delete-button");
  expect(manageRecordedSkill).toHaveBeenCalledWith("teach-mode", "delete");
  expect(container.querySelector("aside")).toBeNull();
});
it("fetches only the expanded version, preserves current reading across withdrawal and dismisses the notification on recovery", async () => {
  const { container, getPanelMemory, click, access } = await render();
  await click(".sk-open");
  expect(getPanelMemory).toHaveBeenCalledTimes(1);
  await click(".sk-previous .sk-summary");
  expect(getPanelMemory.mock.calls.at(-1)?.[0]).toBe("skill-view:teach-mode:history");
  expect(container.textContent).not.toContain("older procedure");
  await click(".sk-ver");
  expect(container.textContent).toContain("older procedure");
  const scroll = container.querySelector<HTMLDivElement>(".memory-drawer__body")!;
  scroll.scrollTop = 115;
  await access(false);
  await access(false);
  expect(container.textContent).toContain("older procedure");
  expect(scroll.scrollTop).toBe(115);
  expect(document.querySelectorAll(".memmy-notification--info")).toHaveLength(1);
  expect(container.querySelector(".sk-card")).toBeNull();
  expect(container.querySelector<HTMLButtonElement>(".sk-status-action")?.disabled).toBe(true);
  await access(true);
  expect(document.querySelector(".memmy-notification--info")).toBeNull();
  await click(".sk-source[aria-pressed=false]");
  expect(container.textContent).not.toContain("older procedure");
  await access(false);
  await click(".memory-drawer__close");
  expect(document.querySelector(".memmy-notification--info")).toBeNull();
});

it("shows one source icon but allows opening each copy of a same-agent skill", async () => {
  const { container, click } = await render(true);
  expect(container.querySelectorAll(".sk-avatar")).toHaveLength(2);
  await click(".sk-open");
  const sources = container.querySelectorAll(".sk-source");
  expect(sources).toHaveLength(3);
  expect(sources[1]?.textContent).toContain("Codex · 1");
  expect(sources[2]?.textContent).toContain("Codex · 2");
  await click(".sk-source:last-child");
  expect(container.textContent).toContain("current second");
});
