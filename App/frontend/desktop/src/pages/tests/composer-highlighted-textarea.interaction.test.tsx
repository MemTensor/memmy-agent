// @vitest-environment happy-dom
import { act, useState } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { Hammer, Scale, Disc } from "lucide-react";
import { ComposerHighlightedTextarea, atomicCommandSelection, composerHighlightSegments, removeHighlightedCommandAtCaret } from "../composer-highlighted-textarea.js";
import { buildInlineCommandDisplay, rawTextFromInlineDisplay } from "../composer-inline-token-model.js";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
it("highlights known commands without changing the submitted text or matching prefixes", () => {
  const input = "/literature-review 研究人工智能 /literature-review-extra";
  const segments = composerHighlightSegments(input, ["/literature-review"]);
  expect(segments.filter((segment) => segment.command).map((segment) => segment.text)).toEqual(["/literature-review"]);
  expect(segments.map((segment) => segment.text).join("")).toBe(input);
});
it("keeps a typed slash query editable until the command has a separator", () => {
  const catalog = new Map([["/weather", { command: "/weather", title: "天气", icon: Disc }]]);
  expect(buildInlineCommandDisplay("/weather", catalog).display).toBe("/weather");
  expect(buildInlineCommandDisplay("/weather ", catalog).display).toBe("\u3000天气 ");
});
it("restores the right command when two skills share a title and the first is deleted", () => {
  const catalog = new Map([
    ["/first", { command: "/first", title: "同名技能", icon: Disc }],
    ["/second", { command: "/second", title: "同名技能", icon: Disc }]
  ]);
  const model = buildInlineCommandDisplay("先 /first 再 /second 完成", catalog);
  const edited = model.display.slice(0, model.tokens[0]!.displayStart) + model.display.slice(model.tokens[0]!.displayEnd);
  expect(rawTextFromInlineDisplay(edited, model.display, model.tokens)).toBe("先  再 /second 完成");
});
it("preserves the 1.2.5 command deletion behavior", () => {
  const command = "/literature-review";
  expect(removeHighlightedCommandAtCaret(`${command} topic`, [command], command.length + 1, "Backspace"))
    .toEqual({ value: "topic", caret: 0 });
  expect(removeHighlightedCommandAtCaret(`${command}-extra`, [command], command.length, "Backspace")).toBeNull();
});
it("expands any partial command selection to the whole name", () => {
  expect(atomicCommandSelection("/literature-review topic", ["/literature-review"], 0, 2, 5))
    .toEqual({ start: 0, end: "/literature-review".length });
  expect(atomicCommandSelection("创建技能 帮我写", [], 4, 1, 3))
    .toEqual({ start: 0, end: 4 });
  expect(atomicCommandSelection("创建技能 帮我写", [], 4, 2, 6))
    .toEqual({ start: 0, end: 6 });
  expect(atomicCommandSelection("创建技能 帮我写", [], 4, 7, 9)).toBeNull();
});
it("keeps the native textarea editable while displaying an inaccessible backdrop", async () => {
  const container = document.createElement("div"); document.body.append(container); const root = createRoot(container);
  const changed = vi.fn();
  function Harness() {
    const [value, setValue] = useState("/literature-review topic");
    return <ComposerHighlightedTextarea value={value} highlightedCommands={["/literature-review"]}
      onChange={(event) => { setValue(event.target.value); changed(event.target.value); }} />;
  }
  try {
    await act(async () => root.render(<Harness />));
    const textarea = container.querySelector("textarea")!;
    expect(textarea.value).toBe("/literature-review topic");
    expect(container.querySelector(".composer-slash-chip")).toBeNull();
    expect(container.querySelector(".composer-rich-input__backdrop")?.textContent).toContain("/literature-review");
    expect(container.querySelector(".composer-rich-input__backdrop")?.getAttribute("aria-hidden")).toBe("true");
    textarea.setSelectionRange(2, 5);
    await act(async () => textarea.dispatchEvent(new MouseEvent("click", { bubbles: true })));
    expect(textarea.value.slice(textarea.selectionStart, textarea.selectionEnd)).toBe("/literature-review");
    textarea.setSelectionRange(19, 19);
    await act(async () => textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "Backspace", bubbles: true, cancelable: true })));
    expect(changed).toHaveBeenCalledWith("topic");
    expect(textarea.value).toBe("topic");
  } finally { await act(async () => root.unmount()); container.remove(); }
});

it("shows every selected skill by name and icon while preserving raw commands when edited", async () => {
  const container = document.createElement("div"); document.body.append(container); const root = createRoot(container);
  const catalog = new Map([
    ["/legal-diagnosis", { command: "/legal-diagnosis", title: "用工风险诊断", icon: Scale }],
    ["/teach-mode", { command: "/teach-mode", title: "录制教学并生成技能", icon: Disc }]
  ]);
  const leading = { prefix: "/legal-diagnosis ", label: "用工风险诊断", icon: Scale };
  let draft = "/legal-diagnosis  使用用工风险诊断帮我完成： /teach-mode  录制电脑操作";
  function Harness() {
    const [value, setValue] = useState(draft);
    return <ComposerHighlightedTextarea value={value} leadingToken={leading} inlineTokens={catalog}
      onChange={(event) => { draft = event.target.value; setValue(draft); }} />;
  }
  try {
    await act(async () => root.render(<Harness />));
    const textarea = container.querySelector("textarea")!;
    expect(textarea.value).toContain("用工风险诊断  使用用工风险诊断帮我完成： \u3000录制教学并生成技能  录制电脑操作");
    expect(textarea.value).not.toContain("/teach-mode");
    expect([...container.querySelectorAll(".composer-command-token, .composer-inline-token")]).toHaveLength(2);
    expect(container.querySelector(".composer-inline-token svg.lucide-disc")).not.toBeNull();
    expect(container.querySelector(".composer-slash-chip")).toBeNull();

    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
    await act(async () => {
      setter?.call(textarea, `${textarea.value}，再整理成技能`);
      textarea.setSelectionRange(textarea.value.length, textarea.value.length);
      textarea.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(draft).toBe("/legal-diagnosis  使用用工风险诊断帮我完成： /teach-mode  录制电脑操作，再整理成技能");

    const inlineStart = textarea.value.indexOf("\u3000录制教学并生成技能");
    textarea.setSelectionRange(inlineStart + 2, inlineStart + 5);
    await act(async () => textarea.dispatchEvent(new MouseEvent("click", { bubbles: true })));
    expect(textarea.value.slice(textarea.selectionStart, textarea.selectionEnd)).toBe("\u3000录制教学并生成技能");
    await act(async () => textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "Backspace", bubbles: true, cancelable: true })));
    expect(draft).toBe("/legal-diagnosis  使用用工风险诊断帮我完成： 录制电脑操作，再整理成技能");
    expect(container.querySelector(".composer-inline-token")).toBeNull();
  } finally { await act(async () => root.unmount()); container.remove(); }
});
it("deletes a selected inline capability with one adjacent space", async () => {
  const container = document.createElement("div"); document.body.append(container); const root = createRoot(container);
  function Harness() {
    const [value, setValue] = useState("hello /weather world");
    return <ComposerHighlightedTextarea value={value} highlightedCommands={["/weather"]}
      onChange={(event) => setValue(event.target.value)} />;
  }
  try {
    await act(async () => root.render(<Harness />));
    const textarea = container.querySelector("textarea")!;
    textarea.setSelectionRange("hello ".length, "hello /weather".length);
    await act(async () => textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "Delete", bubbles: true, cancelable: true })));
    expect(textarea.value).toBe("hello world");
    expect([textarea.selectionStart, textarea.selectionEnd]).toEqual(["hello ".length, "hello ".length]);
  } finally { await act(async () => root.unmount()); container.remove(); }
});
it("selects the whole visible capability name beside its decorative icon", async () => {
  const container = document.createElement("div"); document.body.append(container); const root = createRoot(container);
  const changed = vi.fn();
  const token = { prefix: "/skill-creator ", label: "创建技能", icon: Hammer };
  function Harness() {
    const [value, setValue] = useState("/skill-creator 帮我写");
    return <ComposerHighlightedTextarea value={value} leadingToken={token} highlightedCommands={["/skill-creator"]}
      onChange={(event) => { setValue(event.target.value); changed(event.target.value, event.target.selectionStart); }} />;
  }
  try {
    await act(async () => root.render(<Harness />));
    const textarea = container.querySelector("textarea")!;
    expect(textarea.value).toBe("创建技能 帮我写");
    const shown = container.querySelector(".composer-command-token");
    expect(shown?.textContent).toBe("创建技能");
    expect(shown?.querySelector("svg.lucide-hammer")).not.toBeNull();
    expect(container.querySelector(".composer-rich-input__backdrop")?.textContent).not.toContain("/skill-creator");

    textarea.setSelectionRange(1, 3);
    await act(async () => textarea.dispatchEvent(new MouseEvent("click", { bubbles: true })));
    expect(textarea.value.slice(textarea.selectionStart, textarea.selectionEnd)).toBe("创建技能");

    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
    await act(async () => {
      setter?.call(textarea, "创建技能 帮我写一个");
      textarea.setSelectionRange("创建技能 ".length + 5, "创建技能 ".length + 5);
      textarea.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(changed).toHaveBeenLastCalledWith("/skill-creator 帮我写一个", "/skill-creator ".length + 5);
  } finally { await act(async () => root.unmount()); container.remove(); }
});

it("supports native select-all and includes the entire command when selecting across its boundary", async () => {
  const container = document.createElement("div"); document.body.append(container); const root = createRoot(container);
  function Harness() {
    const [value, setValue] = useState("/skill-creator 帮我写");
    return <ComposerHighlightedTextarea value={value} highlightedCommands={["/skill-creator"]}
      leadingToken={{ prefix: "/skill-creator ", label: "创建技能", icon: Hammer }}
      onChange={(event) => setValue(event.target.value)} />;
  }
  try {
    await act(async () => root.render(<Harness />));
    const textarea = container.querySelector("textarea")!;
    textarea.select();
    expect(textarea.value.slice(textarea.selectionStart, textarea.selectionEnd)).toBe("创建技能 帮我写");
    textarea.setSelectionRange(2, 6);
    await act(async () => textarea.dispatchEvent(new MouseEvent("click", { bubbles: true })));
    expect(textarea.value.slice(textarea.selectionStart, textarea.selectionEnd)).toBe("创建技能 帮");
  } finally { await act(async () => root.unmount()); container.remove(); }
});

it("preserves the command chip in a read-only composer and forwards Enter", async () => {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const onChange = vi.fn();
  const onKeyDown = vi.fn();
  try {
    await act(async () => root.render(
      <ComposerHighlightedTextarea value="/teach_mode lesson" readOnly
        leadingToken={{ prefix: "/teach_mode ", label: "Teach", icon: Hammer }}
        onChange={onChange} onKeyDown={onKeyDown} />
    ));
    const field = container.querySelector("textarea")!;
    expect(field.readOnly).toBe(true);
    field.setSelectionRange(0, 5);
    await act(async () => {
      field.dispatchEvent(new KeyboardEvent("keydown", { key: "Backspace", bubbles: true }));
      field.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    expect(onChange).not.toHaveBeenCalled();
    expect(field.value).toBe("Teach lesson");
    expect(onKeyDown.mock.calls.map(([event]) => event.key)).toEqual(["Backspace", "Enter"]);
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});
