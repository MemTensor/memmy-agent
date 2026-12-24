// A history belongs to a single launcher and is never loaded from storage.
// Only the explicit, typed submit path can append entries.
export class DraftHistory {
  private entries: string[] = [];
  private position?: number;
  private saved = "";

  submit(value: string) {
    this.edited();
    if (!value || value === this.entries.at(-1)) return;
    this.entries.push(value);
    if (this.entries.length > 100) this.entries.shift();
  }
  edited() {
    this.position = undefined;
    this.saved = "";
  }
  clear() {
    const draft = this.position == null ? undefined : this.saved;
    this.edited();
    this.entries.length = 0;
    return draft;
  }

  navigate(value: string, older: boolean, firstLine: () => boolean) {
    if (this.position != null && this.entries[this.position] !== value) this.edited();
    if (this.position == null) {
      if (!older || !this.entries.length || !firstLine()) return;
      this.saved = value;
      this.position = this.entries.length - 1;
    } else if (older) {
      if (this.position === 0) return;
      this.position--;
    } else if (++this.position === this.entries.length) {
      const text = this.saved;
      this.edited();
      return { text, preview: false };
    }
    return { text: this.entries[this.position], preview: true };
  }
}

// Use the editor's actual wrapping, including variable-width fonts and CJK.
// Measuring a prefix alone would reflow the last word. The probe is removed
// synchronously, without changing the real selection, undo stack or scroll.
export function firstEditorLine(field: HTMLTextAreaElement) {
  const value = field.value;
  const caret = field.selectionStart;
  if (caret === 0 && (field.selectionEnd === 0 || field.selectionEnd === value.length)) return true;
  if (caret !== field.selectionEnd || value.slice(0, caret).includes("\n")) return false;
  const style = getComputedStyle(field);
  const lineHeight = parseFloat(style.lineHeight);
  if (field.scrollHeight <= lineHeight + 1) return true;
  if (!field.clientWidth || !Number.isFinite(lineHeight)) return false;

  const probe = document.createElement("div");
  probe.setAttribute("aria-hidden", "true");
  Object.assign(probe.style, {
    position: "fixed", top: "0", left: "0", visibility: "hidden", pointerEvents: "none",
    width: field.clientWidth + "px", boxSizing: "border-box", padding: style.padding,
    whiteSpace: "pre-wrap", overflowWrap: "break-word", wordBreak: style.wordBreak,
    font: style.font, lineHeight: style.lineHeight, letterSpacing: style.letterSpacing,
    wordSpacing: style.wordSpacing, tabSize: style.tabSize, direction: style.direction,
  });
  const text = document.createTextNode(value);
  probe.append(text);
  document.body.append(probe);
  try {
    const range = document.createRange();
    const top = (index: number) => {
      range.setStart(text, index);
      range.collapse(true);
      return range.getClientRects()[0]?.top;
    };
    const first = top(0), current = top(caret);
    return first != null && current != null && Math.abs(current - first) < lineHeight / 2;
  } finally {
    probe.remove();
  }
}
