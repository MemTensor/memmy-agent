// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";
import { applyUndoableTextareaDeletion, deletionRangeForEdit } from "../composer-command-edit.js";

afterEach(() => {
  vi.restoreAllMocks();
  delete (document as Document & { execCommand?: Document["execCommand"] }).execCommand;
  document.body.replaceChildren();
});

it("keeps the deletion at the inline command instead of moving it to the start", () => {
  const before = "Intro /skill topic";
  const edit = { value: "Intro topic", caret: "Intro ".length };
  expect(deletionRangeForEdit(before, edit)).toEqual({
    start: "Intro ".length,
    end: "Intro /skill ".length
  });
  expect(deletionRangeForEdit(before, { value: "unrelated", caret: edit.caret })).toBeNull();
});

it("restores the existing selection if native deletion is unavailable", () => {
  const textarea = document.createElement("textarea");
  textarea.value = "Intro /skill topic";
  document.body.append(textarea);
  textarea.focus();
  textarea.setSelectionRange(2, 4);

  expect(applyUndoableTextareaDeletion(textarea, { start: 6, end: 13 })).toBe(false);
  expect(textarea.value).toBe("Intro /skill topic");
  expect([textarea.selectionStart, textarea.selectionEnd]).toEqual([2, 4]);
});

it("notifies the controlled editor when a browser deletes without an input event", () => {
  const textarea = document.createElement("textarea");
  textarea.value = "Intro /skill topic";
  document.body.append(textarea);
  textarea.focus();
  const values: string[] = [];
  textarea.addEventListener("input", () => values.push(textarea.value));
  Object.defineProperty(document, "execCommand", {
    configurable: true,
    value: () => {
      textarea.setRangeText("", textarea.selectionStart, textarea.selectionEnd, "start");
      return true;
    }
  });

  expect(applyUndoableTextareaDeletion(textarea, { start: 6, end: 13 })).toBe(true);
  expect(values).toEqual(["Intro topic"]);
  expect([textarea.selectionStart, textarea.selectionEnd]).toEqual([6, 6]);
});
