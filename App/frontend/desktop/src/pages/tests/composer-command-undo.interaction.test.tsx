// @vitest-environment happy-dom
import { act, useState } from "react";
import { createRoot } from "react-dom/client";
import { Hammer, CloudSun } from "lucide-react";
import { expect, it } from "vitest";
import { ComposerHighlightedTextarea } from "../composer-highlighted-textarea.js";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

it("undoes a localized command deletion back to the raw slash command", async () => {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const token = { prefix: "/skill-creator ", label: "创建技能", icon: Hammer };
  let draft = "/skill-creator 帮我写";

  function Harness() {
    const [value, setValue] = useState(draft);
    return <ComposerHighlightedTextarea
      value={value}
      highlightedCommands={["/skill-creator"]}
      leadingToken={value.startsWith(token.prefix) ? token : null}
      onChange={(event) => { draft = event.target.value; setValue(draft); }}
    />;
  }

  try {
    await act(async () => root.render(<Harness />));
    const textarea = container.querySelector("textarea")!;
    const originalDisplay = textarea.value;
    const nativeValueSetter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
    Object.defineProperty(document, "execCommand", {
      configurable: true,
      value: (command: string) => {
        if (command !== "delete") return false;
        const start = textarea.selectionStart;
        const end = textarea.selectionEnd;
        nativeValueSetter?.call(textarea, textarea.value.slice(0, start) + textarea.value.slice(end));
        textarea.setSelectionRange(start, start);
        return true;
      }
    });

    textarea.focus();
    textarea.setSelectionRange(token.label.length + 1, token.label.length + 1);
    await act(async () => {
      textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "Backspace", bubbles: true, cancelable: true }));
    });
    expect(draft).toBe("帮我写");
    expect(textarea.value).toBe("帮我写");
    expect([textarea.selectionStart, textarea.selectionEnd]).toEqual([0, 0]);

    await act(async () => {
      nativeValueSetter?.call(textarea, originalDisplay);
      textarea.setSelectionRange(token.label.length + 1, token.label.length + 1);
      textarea.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "historyUndo" }));
    });
    expect(draft).toBe("/skill-creator 帮我写");
    expect(textarea.value).toBe(originalDisplay);
    expect(container.querySelector(".composer-command-token")?.textContent).toBe("创建技能");
  } finally {
    delete (document as Document & { execCommand?: Document["execCommand"] }).execCommand;
    await act(async () => root.unmount());
    container.remove();
  }
});

it("undoes deletion of a second skill back to its raw slash reference", async () => {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const catalog = new Map([["/weather", { command: "/weather", title: "天气", icon: CloudSun }]]);
  let draft = "先 /weather 再总结";

  function Harness() {
    const [value, setValue] = useState(draft);
    return <ComposerHighlightedTextarea value={value} inlineTokens={catalog}
      onChange={(event) => { draft = event.target.value; setValue(draft); }} />;
  }

  try {
    await act(async () => root.render(<Harness />));
    const textarea = container.querySelector("textarea")!;
    const originalDisplay = textarea.value;
    const nativeValueSetter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
    Object.defineProperty(document, "execCommand", {
      configurable: true,
      value: (command: string) => {
        if (command !== "delete") return false;
        const start = textarea.selectionStart;
        const end = textarea.selectionEnd;
        nativeValueSetter?.call(textarea, textarea.value.slice(0, start) + textarea.value.slice(end));
        textarea.setSelectionRange(start, start);
        return true;
      }
    });

    textarea.focus();
    textarea.setSelectionRange("先 \u3000天气".length, "先 \u3000天气".length);
    await act(async () => textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "Backspace", bubbles: true, cancelable: true })));
    expect(draft).toBe("先 再总结");

    await act(async () => {
      nativeValueSetter?.call(textarea, originalDisplay);
      textarea.setSelectionRange("先 \u3000天气".length, "先 \u3000天气".length);
      textarea.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "historyUndo" }));
    });
    expect(draft).toBe("先 /weather 再总结");
    expect(textarea.value).toBe(originalDisplay);
    expect(container.querySelector(".composer-inline-token")?.textContent).toContain("天气");
  } finally {
    delete (document as Document & { execCommand?: Document["execCommand"] }).execCommand;
    await act(async () => root.unmount());
    container.remove();
  }
});
