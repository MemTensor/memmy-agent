// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { buildSync } from "esbuild";
import { DraftHistory, firstEditorLine } from "../src/preload/side-dive-history.js";

afterEach(() => {
  window.dispatchEvent(new Event("beforeunload"));
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const first = () => true;
describe("typed instruction history", () => {
  it("limits consecutive duplicates and recalls the last 100 in submission order", () => {
    const history = new DraftHistory();
    for (let i = 0; i <= 100; i++) {
      history.submit(String(i));
      history.submit(String(i));
    }
    history.submit("");
    let text = "draft";
    for (let i = 100; i > 0; i--) {
      const item = history.navigate(text, true, first);
      expect(item).toEqual({ text: String(i), preview: true });
      text = item!.text;
    }
    expect(history.navigate(text, true, first)).toBeUndefined();
    expect(history.clear()).toBe("draft");
    expect(history.navigate("draft", true, first)).toBeUndefined();
  });

  it("keeps a multiline draft until Down crosses the newest item and treats edits as a new draft", () => {
    const history = new DraftHistory();
    history.submit("打开窗口");
    history.submit("next\nline");
    const lower = () => false;
    expect(history.navigate("a\nb", true, lower)).toBeUndefined();
    expect(history.navigate("a\nb", false, first)).toBeUndefined();
    expect(history.navigate("a\nb", true, first)?.text).toBe("next\nline");
    expect(history.navigate("next\nline", true, lower)?.text).toBe("打开窗口");
    expect(history.navigate("打开窗口", false, lower)?.text).toBe("next\nline");
    expect(history.navigate("next\nline", false, lower)).toEqual({ text: "a\nb", preview: false });
    expect(history.navigate("a\nb", false, first)).toBeUndefined();
    history.navigate("", true, first);
    expect(history.navigate("changed", false, first)).toBeUndefined();
    expect(history.navigate("changed", true, first)?.text).toBe("next\nline");
    history.edited();
    expect(history.clear()).toBeUndefined();
  });

  it("distinguishes partial and full selections, hard breaks and the actual wrapped line", () => {
    const field = document.createElement("textarea");
    field.style.lineHeight = "20px";
    field.value = "一二三四五六\n七八";
    document.body.append(field);
    Object.defineProperty(field, "scrollHeight", { value: 60 });
    Object.defineProperty(field, "clientWidth", { value: 50 });
    let at = 0;
    const range = {
      setStart: (_node: Node, index: number) => { at = index; },
      collapse: vi.fn(),
      getClientRects: () => [{ top: at < 3 ? 7 : 27 }],
    };
    vi.spyOn(document, "createRange").mockReturnValue(range as unknown as Range);
    const check = (from: number, to = from) => {
      field.setSelectionRange(from, to);
      expect(firstEditorLine(field)).toBe(
        (from === to && from < 3) || (from === 0 && to === field.value.length),
      );
      expect(field.selectionStart).toBe(from);
      expect(field.selectionEnd).toBe(to);
      expect(document.querySelector("div[aria-hidden]")).toBeNull();
    };
    check(0);
    check(1);
    check(4);
    check(8);
    check(0, 1);
    check(1, 3);
    check(0, field.value.length);
    field.remove();
  });

  it("uses only explicit Enter submissions in the actual sandbox preload and keeps unrelated keys intact", () => {
    const html = readFileSync(resolve("src/main/side-dive.html"), "utf8");
    document.head.innerHTML = html.split("<head>")[1].split("</head>")[0];
    document.body.innerHTML = html.split("<body>")[1].split("</body>")[0];
    const bundle = buildSync({
      entryPoints: [resolve("src/preload/side-dive-preload.cts")],
      write: false, bundle: true, target: "node22", platform: "node", format: "cjs", external: ["electron"],
    });
    const handlers = new Map<string, (event: unknown, value?: unknown) => void>();
    const events: [string, unknown][] = [];
    const ipcRenderer = {
      on: (name: string, cb: (event: unknown, value?: unknown) => void) => handlers.set(name, cb),
      send: (channel: string, op: string, value?: unknown) => {
        if (channel === "side-dive:panel") events.push([op, value]);
      },
    };
    const focus = vi.spyOn(document, "hasFocus").mockReturnValue(true);
    vi.stubGlobal("location", new URL("file:///side-dive.html"));
    vi.stubGlobal("innerWidth", 509);
    new Function("require", bundle.outputFiles[0].text)((name: string) => {
      if (name !== "electron") throw Error(name);
      return { ipcRenderer };
    });
    window.dispatchEvent(new Event("DOMContentLoaded"));
    const notify = (name: string, value?: unknown) => handlers.get("side-dive:" + name)!({}, value);
    const field = document.getElementById("draft") as HTMLTextAreaElement;
    const launcher = document.getElementById("launcher")!;
    const bar = document.getElementById("bar")!;
    vi.spyOn(bar, "getBoundingClientRect").mockImplementation(() =>
      new DOMRect(0, 9, launcher.classList.contains("editing") ? 429 : 240, 36),
    );
    const clear = document.getElementById("clear")!;
    vi.spyOn(document.getElementById("controls")!, "getBoundingClientRect").mockImplementation(() => bar.getBoundingClientRect());
    vi.spyOn(clear, "getBoundingClientRect").mockReturnValue(new DOMRect(268, 9, 154, 36));
    let scrollHeight = 20;
    Object.defineProperty(field, "scrollHeight", { get: () => scrollHeight });
    const ready = {
      phase: "ready", caption: "", listening: false, partial: "", busy: false, hasMarks: false,
      usage: 0, en: false, canResume: false,
    };
    const type = (value: string) => {
      field.value = value;
      field.dispatchEvent(new Event("input"));
    };
    const press = (key: string, options: KeyboardEventInit = {}, keyCode?: number) => {
      const event = new KeyboardEvent("keydown", { bubbles: true, cancelable: true, key, ...options });
      if (keyCode != null) Object.defineProperty(event, "keyCode", { value: keyCode });
      field.dispatchEvent(event);
      return event.defaultPrevented;
    };
    notify("layout", { position: "left", editorHeight: 160, maxHeight: 360 });
    notify("state", ready);
    expect(field.placeholder).toBe("操控电脑");
    expect(launcher.style.getPropertyValue("--surface-offset")).toBe("-114.5px");
    notify("state", { ...ready, hasMarks: true });
    expect(launcher.style.getPropertyValue("--surface-offset")).toBe("-114.5px");
    expect(launcher.style.getPropertyValue("--action-space")).toBe("162px");
    notify("state", { ...ready, partial: "仅语音", listening: true });
    expect(launcher.style.getPropertyValue("--action-space")).toBe("0px");
    expect(launcher.style.getPropertyValue("--surface-offset")).toBe("-114.5px");
    notify("state", { ...ready, caption: "仅回复", en: true });
    expect(field.placeholder).toBe("Control computer");
    expect(press("ArrowUp")).toBe(false);
    notify("restore", "saved text");
    expect(press("ArrowUp")).toBe(false);
    type("指令一");
    expect(press("Enter", { shiftKey: true })).toBe(false);
    expect(press("Enter", { isComposing: true })).toBe(false);
    expect(press("Enter")).toBe(true);
    type("second");
    press("Enter");
    type("未提交\n草稿");
    field.setSelectionRange(5, 5);
    expect(press("ArrowUp")).toBe(false);
    field.select();
    for (const options of [{ altKey: true }, { ctrlKey: true }, { shiftKey: true }, { metaKey: true }, { isComposing: true }])
      expect(press("ArrowUp", options)).toBe(false);
    expect(press("ArrowUp", {}, 229)).toBe(false);
    focus.mockReturnValue(false);
    expect(press("ArrowUp")).toBe(false);
    focus.mockReturnValue(true);
    field.blur();
    expect(press("ArrowUp")).toBe(false);
    field.focus();
    field.select();
    expect(press("ArrowUp")).toBe(true);
    expect(field.value).toBe("second");
    expect(events.at(-1)).toEqual(["recall", "second"]);
    expect(press("ArrowUp")).toBe(true);
    expect(field.value).toBe("指令一");
    expect(field.selectionStart).toBe(field.value.length);
    expect(press("ArrowUp")).toBe(false);
    press("ArrowDown");
    press("ArrowDown");
    expect(events.at(-1)).toEqual(["draft", "未提交\n草稿"]);
    expect(events.filter(([op]) => op === "submit")).toEqual([["submit", "指令一"], ["submit", "second"]]);
    field.select();
    press("ArrowUp");
    notify("reset-history");
    expect(field.value).toBe("未提交\n草稿");
    field.select();
    expect(press("ArrowUp")).toBe(false);
    scrollHeight = 250;
    type("多行编辑");
    expect(field.style.height).toBe("160px");
    expect(launcher.style.getPropertyValue("--surface-offset")).toBe("-20px");
    notify("layout", { position: "right", editorHeight: 120, maxHeight: 299 });
    expect(field.style.height).toBe("120px");
    expect(launcher.style.getPropertyValue("--surface-offset")).toBe("20px");
    field.blur();
    expect(field.style.height).toBe("20px");
    field.focus();
    press("Enter");
    window.dispatchEvent(new Event("beforeunload"));
    expect(press("ArrowUp")).toBe(false);
  });
});
