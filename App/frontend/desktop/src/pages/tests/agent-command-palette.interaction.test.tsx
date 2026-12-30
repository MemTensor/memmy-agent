// @vitest-environment happy-dom

import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { AgentCommandPalette, filterSlashCommands, type SlashCommandPaletteItem } from "../agent-command-palette.js";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

it("scrolls to and selects entries beyond the initial visible rows of one list", () => {
  const builtin = ["/new", "/restart", "/status", "/model", "/history", "/history-dag", "/goal", "/help", "/pairing", "/tools"]
    .map((command) => ({ command, title: command, description: "", icon: "activity", argHint: "" }));
  const skills: SlashCommandPaletteItem[] = ["cron", "github", "summarize", "weather", "image-generation", "skill-creator"]
    .map((name) => ({ command: `/${name}`, title: name, description: "", icon: "wand", argHint: "", kind: "skill", skillName: name, source: "builtin" }));
  const commands = filterSlashCommands([...builtin, ...skills], "", []);
  expect(commands.map((command) => command.command)).toEqual([
    "/new", "/model", "/goal", "/status", "/image-generation", "/cron", "/skill-creator", "/weather", "/github", "/tools"
  ]);
  const scrollIntoView = vi.fn();
  const originalScroll = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "scrollIntoView");
  Object.defineProperty(HTMLElement.prototype, "scrollIntoView", { configurable: true, value: scrollIntoView });
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const onSelect = vi.fn();
  const render = (items: SlashCommandPaletteItem[], selectedIndex: number) => act(() => root.render(
    <AgentCommandPalette commands={items} heading="Commands" selectedIndex={selectedIndex} onSelect={onSelect} />
  ));
  try {
    render(commands, 0);
    expect(container.querySelectorAll('[role="option"]')).toHaveLength(commands.length);
    expect(container.querySelector('[role="group"]')).toBeNull();
    scrollIntoView.mockClear();
    render(commands, 9);
    const selected = container.querySelector<HTMLButtonElement>('[aria-selected="true"]')!;
    expect(selected.textContent).toContain("/tools");
    expect(scrollIntoView).toHaveBeenCalledWith({ block: "nearest" });
    expect(scrollIntoView.mock.contexts[0]).toBe(selected);
    act(() => selected.click());
    expect(onSelect).toHaveBeenCalledWith(commands[9]);

    const goalMatches = filterSlashCommands(builtin, "goal ", []);
    scrollIntoView.mockClear();
    render(goalMatches, goalMatches.length - 1);
    const goalOptions = container.querySelectorAll<HTMLButtonElement>('[role="option"]');
    const closest = goalOptions[goalOptions.length - 1]!;
    expect(goalOptions).toHaveLength(9);
    expect(closest.getAttribute("aria-selected")).toBe("true");
    expect(closest.getAttribute("data-command")).toBe("/goal edit");
    expect(scrollIntoView.mock.contexts[0]).toBe(closest);
    expect(container.textContent).toContain("/goal pause");
    expect(container.textContent).toContain("/goal budget none");
    act(() => closest.click());
    expect(onSelect).toHaveBeenLastCalledWith(expect.objectContaining({ command: "/goal edit" }));

    expect(filterSlashCommands(builtin, "model ", ["/model memmy-account-db8cf6de6ab1-agent"])).toEqual([]);
  } finally {
    act(() => root.unmount());
    container.remove();
    if (originalScroll) Object.defineProperty(HTMLElement.prototype, "scrollIntoView", originalScroll);
    else Reflect.deleteProperty(HTMLElement.prototype, "scrollIntoView");
  }
});
