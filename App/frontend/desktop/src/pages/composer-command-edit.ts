/** A deletion expressed in offsets of the text that is actually in the textarea. */
export interface ComposerDeletionRange {
  start: number;
  end: number;
}

/**
 * Recover the deleted span from an atomic command edit. Its caret is the
 * beginning of the removed span, including any adjacent separator.
 */
export function deletionRangeForEdit(
  before: string,
  edit: { value: string; caret: number }
): ComposerDeletionRange | null {
  const start = edit.caret;
  const end = start + before.length - edit.value.length;
  if (start < 0 || end <= start || end > before.length) return null;
  return before.slice(0, start) + before.slice(end) === edit.value
    ? { start, end }
    : null;
}

/**
 * Let Chromium make the deletion in the focused textarea so the browser keeps
 * the command removal in its normal Cmd/Ctrl+Z history. The native input event
 * updates the controlled React draft, and Chromium leaves the caret at start.
 *
 * Returns false without changing the value when native editing is unavailable;
 * callers can then apply their existing controlled-state fallback.
 */
export function applyUndoableTextareaDeletion(
  textarea: HTMLTextAreaElement,
  range: ComposerDeletionRange
): boolean {
  const before = textarea.value;
  const { start, end } = range;
  if (start < 0 || end <= start || end > before.length) return false;

  if (textarea.ownerDocument.activeElement !== textarea) {
    textarea.focus({ preventScroll: true });
  }
  const previousStart = textarea.selectionStart;
  const previousEnd = textarea.selectionEnd;
  const previousDirection = textarea.selectionDirection;
  textarea.setSelectionRange(start, end);

  let inputFired = false;
  const observeInput = () => { inputFired = true; };
  textarea.addEventListener("input", observeInput);
  try {
    textarea.ownerDocument.execCommand?.("delete", false);
  } catch {
    // The caller handles browsers without native editing commands.
  } finally {
    textarea.removeEventListener("input", observeInput);
  }

  if (textarea.value === before.slice(0, start) + before.slice(end)) {
    // Some engines apply execCommand without an input event. Notify React about
    // the already-native value change without touching the browser undo entry.
    if (!inputFired) textarea.dispatchEvent(new Event("input", { bubbles: true }));
    return true;
  }
  if (textarea.value === before) {
    textarea.setSelectionRange(previousStart, previousEnd, previousDirection);
  }
  return false;
}
