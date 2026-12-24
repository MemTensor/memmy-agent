// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { buildSync } from "esbuild";

afterEach(() => {
  window.dispatchEvent(new Event("beforeunload"));
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it("keeps edit and retry separate, preserving IME, menu ownership and complete drafts", () => {
  const html = readFileSync(resolve("src/main/side-dive.html"), "utf8");
  document.body.innerHTML = html.split("<body>")[1].split("</body>")[0];
  const bundle = buildSync({
    entryPoints: [resolve("src/preload/side-dive-preload.cts")], write: false, bundle: true,
    target: "node22", platform: "node", format: "cjs", external: ["electron"],
  });
  type Listener = (event: unknown, ...args: unknown[]) => void;
  const handlers = new Map<string, Listener>();
  const events: [string, unknown][] = [];
  const ipcRenderer = {
    on: (name: string, handler: Listener) => handlers.set(name, handler),
    send: (channel: string, command: string, value?: unknown) => {
      if (channel === "side-dive:panel") events.push([command, value]);
    },
  };
  vi.spyOn(document, "hasFocus").mockReturnValue(true);
  vi.stubGlobal("location", new URL("file:///side-dive.html"));
  new Function("require", bundle.outputFiles[0].text)((name: string) => {
    if (name !== "electron") throw Error(name);
    return { ipcRenderer };
  });
  window.dispatchEvent(new Event("DOMContentLoaded"));
  const notify = (name: string, ...args: unknown[]) => handlers.get("side-dive:" + name)!({}, ...args);
  const state = (phase: string, more: object = {}) => notify("state", {
    phase, busy: false, caption: phase, partial: "", en: false, usage: 0,
    canResume: false, hasMarks: false, listening: false, ...more,
  });
  const edit = document.getElementById("edit") as HTMLButtonElement;
  const retry = document.getElementById("retry") as HTMLButtonElement;
  const editOffer = { id: 1, action: "edit" };
  const field = document.getElementById("draft") as HTMLTextAreaElement;
  const type = (text: string) => {
    field.value = text;
    field.dispatchEvent(new Event("input"));
  };
  const press = (key: string) => field.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true }));
  const sent = () => events.filter(([name]) => name === "submit");
  state("ready");
  field.dispatchEvent(new Event("compositionstart"));
  type("huan");
  press("Enter");
  press("ArrowUp");
  expect(field.value).toBe("huan");
  expect(sent()).toEqual([]);
  notify("menu", true);
  field.value = "换个时间";
  field.dispatchEvent(new Event("compositionend"));
  expect(events.filter(([op]) => op === "composition")).toEqual([
    ["composition", true], ["composition", "换个时间"],
  ]);
  press("Escape");
  press("Enter");
  expect(sent()).toEqual([]);
  expect(field.value).toBe("换个时间");
  field.blur();
  notify("menu", false, false);
  expect(document.activeElement).not.toBe(field);
  field.focus();
  notify("menu", true);
  field.blur();
  notify("menu", false, true);
  expect(document.activeElement).toBe(field);
  press("Enter");
  expect(sent()).toEqual([["submit", "换个时间"]]);
  state("error");
  expect(edit.hidden).toBe(true);
  notify("unsent", "other request", editOffer);
  notify("unsent", "换个时间");
  notify("unsent", "换个时间", { id: 0, action: "retry" });
  expect(retry.hidden).toBe(true);
  expect(edit.hidden).toBe(true);
  state("error", { busy: true });
  notify("unsent", "换个时间", editOffer);
  expect(edit.hidden).toBe(true);
  state("error");
  expect(edit.hidden).toBe(false);
  expect(edit.textContent).toBe("编辑");
  state("error", { en: true });
  expect(edit.textContent).toBe("Edit");
  edit.click();
  expect(field.value).toBe("换个时间");
  expect(field.selectionStart).toBe(field.value.length);
  expect(edit.hidden).toBe(true);
  expect(sent()).toHaveLength(1);
  expect(events.filter(([op]) => op === "draft").at(-1)).toEqual(["draft", "换个时间"]);
  press("Enter");
  state("error");
  type("new draft");
  notify("unsent", "换个时间", editOffer);
  edit.click();
  expect(field.value).toBe("new draft");
  expect(edit.hidden).toBe(true);
  type("");
  expect(edit.hidden).toBe(true);
  state("error", { partial: "voice" });
  notify("unsent", "voice", editOffer);
  expect(edit.hidden).toBe(true);
  state("error");
  type("final request");
  press("Enter");
  notify("unsent", "final request", editOffer);
  expect(edit.hidden).toBe(false);
  expect(retry.hidden).toBe(true);
  notify("reset-history");
  state("ready");
  notify("unsent", "final request", editOffer);
  state("error");
  expect(edit.hidden).toBe(true);
  expect(field.value).toBe("");
  expect(sent()).toHaveLength(3);

  type("retry once");
  press("Enter");
  state("error");
  notify("unsent", "retry once", { id: 7, action: "retry" });
  expect(edit.hidden).toBe(true);
  expect(retry.hidden).toBe(false);
  expect(retry.textContent).toBe("重试");
  state("error", { en: true });
  expect(retry.textContent).toBe("Retry");
  retry.click();
  retry.click();
  expect(document.activeElement).toBe(field);
  expect(events.filter(([op]) => op === "retry")).toEqual([["retry", 7]]);
  expect(sent()).toHaveLength(4);
  notify("unsent", "retry once", { id: 8, action: "retry" });
  expect(retry.hidden).toBe(false);
  type("start over");
  type("");
  retry.click();
  expect(events.filter(([op]) => op === "retry")).toHaveLength(1);
  state("ready");

  // A paste can report its text before insertion or only fire input.
  const insert = (data: string) => field.dispatchEvent(new InputEvent("beforeinput", {
    bubbles: true, cancelable: true, inputType: "insertFromPaste", data,
  }));
  type("原草稿");
  field.setSelectionRange(1, 2);
  const paste = "查看每项进展，分别发了什么。😀".repeat(800);
  expect(field.hasAttribute("maxlength")).toBe(false);
  expect(insert(paste)).toBe(true);
  const full = "原" + paste + "稿";
  type(full);
  press("Enter");
  expect(sent().at(-1)).toEqual(["submit", full]);
  expect(events.some(([op]) => op === "limit")).toBe(false);
  notify("restore", full);
  expect(field.value).toBe(full);
  expect(field.selectionEnd).toBe(full.length);
});
