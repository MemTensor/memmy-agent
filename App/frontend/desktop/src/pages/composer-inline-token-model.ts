import type { CommandTokenInfo } from "./agent-command-palette.js";

/** A full-width space reserves the same inline width for the decorative icon in the backdrop. */
export const INLINE_TOKEN_ICON_SPACE = "\u3000";

export type InlineTokenInfo = Pick<CommandTokenInfo, "command" | "title" | "icon">;

export interface InlineTokenSpan {
  info: InlineTokenInfo;
  rawStart: number;
  rawEnd: number;
  displayStart: number;
  displayEnd: number;
  displayText: string;
}

export type InlineDisplayPart = { kind: "text"; text: string } | { kind: "token"; text: string; info: InlineTokenInfo };

export interface InlineDisplayModel {
  display: string;
  parts: InlineDisplayPart[];
  tokens: InlineTokenSpan[];
}

/** Replace recognized skill shortcuts with their displayed names while retaining raw offsets. */
export function buildInlineCommandDisplay(raw: string, catalog: ReadonlyMap<string, InlineTokenInfo>): InlineDisplayModel {
  const parts: InlineDisplayPart[] = [];
  const tokens: InlineTokenSpan[] = [];
  let rawCursor = 0;
  let displayCursor = 0;
  for (const match of raw.matchAll(/(^|\s)(\/[^\s/]+)(?=\s)/gu)) {
    const command = match[2]!;
    const info = catalog.get(command.toLowerCase());
    if (!info) continue;
    const rawStart = (match.index ?? 0) + (match[1]?.length ?? 0);
    const before = raw.slice(rawCursor, rawStart);
    if (before) {
      parts.push({ kind: "text", text: before });
      displayCursor += before.length;
    }
    const displayText = `${INLINE_TOKEN_ICON_SPACE}${info.title.replace(/ /gu, "\u00a0")}`;
    parts.push({ kind: "token", text: displayText, info });
    tokens.push({ info, rawStart, rawEnd: rawStart + command.length,
      displayStart: displayCursor, displayEnd: displayCursor + displayText.length, displayText });
    displayCursor += displayText.length;
    rawCursor = rawStart + command.length;
  }
  const after = raw.slice(rawCursor);
  if (after) parts.push({ kind: "text", text: after });
  return { display: parts.map((part) => part.text).join(""), parts, tokens };
}

export interface RetainedInlineToken {
  token: InlineTokenSpan;
  start: number;
  end: number;
}

/** Locate tokens that survived a native text edit; a changed name becomes ordinary text. */
export function retainedInlineTokens(display: string, previousDisplay: string, tokens: readonly InlineTokenSpan[]): RetainedInlineToken[] {
  const found: RetainedInlineToken[] = [];
  let prefix = 0;
  while (prefix < display.length && prefix < previousDisplay.length && display[prefix] === previousDisplay[prefix]) prefix++;
  let suffix = 0;
  while (suffix < display.length - prefix && suffix < previousDisplay.length - prefix
    && display[display.length - 1 - suffix] === previousDisplay[previousDisplay.length - 1 - suffix]) suffix++;
  const previousEditEnd = previousDisplay.length - suffix;
  const shift = display.length - previousDisplay.length;
  for (const token of tokens) {
    const start = token.displayEnd <= prefix ? token.displayStart
      : token.displayStart >= previousEditEnd ? token.displayStart + shift : -1;
    if (start < 0 || display.slice(start, start + token.displayText.length) !== token.displayText) continue;
    const end = start + token.displayText.length;
    found.push({ token, start, end });
  }
  return found;
}

export function rawTextFromInlineDisplay(display: string, previousDisplay: string, tokens: readonly InlineTokenSpan[]): string {
  let raw = "";
  let cursor = 0;
  for (const { token, start, end } of retainedInlineTokens(display, previousDisplay, tokens)) {
    raw += display.slice(cursor, start) + token.info.command;
    cursor = end;
  }
  return raw + display.slice(cursor);
}

export function rawOffsetFromInlineDisplay(display: string, previousDisplay: string, offset: number, tokens: readonly InlineTokenSpan[]): number {
  let rawCursor = 0;
  let displayCursor = 0;
  for (const { token, start, end } of retainedInlineTokens(display, previousDisplay, tokens)) {
    if (offset <= start) return rawCursor + offset - displayCursor;
    rawCursor += start - displayCursor;
    if (offset < end) return rawCursor + token.info.command.length;
    rawCursor += token.info.command.length;
    displayCursor = end;
  }
  return rawCursor + offset - displayCursor;
}

export function displayOffsetFromInlineRaw(offset: number, tokens: readonly InlineTokenSpan[]): number {
  let rawCursor = 0;
  let displayCursor = 0;
  for (const token of tokens) {
    if (offset <= token.rawStart) return displayCursor + offset - rawCursor;
    displayCursor += token.rawStart - rawCursor;
    if (offset < token.rawEnd) return displayCursor + token.displayText.length;
    displayCursor += token.displayText.length;
    rawCursor = token.rawEnd;
  }
  return displayCursor + offset - rawCursor;
}

/** Remove one selected token and its adjacent separator as one edit. */
export function removeInlineTokenAtCaret(
  display: string,
  tokens: readonly RetainedInlineToken[],
  selectionStart: number,
  selectionEnd: number,
  key: "Backspace" | "Delete"
): { value: string; caret: number } | null {
  for (const { start, end } of tokens) {
    const selected = selectionStart === start && selectionEnd === end;
    const backspace = key === "Backspace" && selectionStart === selectionEnd
      && (selectionStart === end || (selectionStart === end + 1 && /[ \t]/u.test(display[end] ?? "")));
    const forwardDelete = key === "Delete" && selectionStart === selectionEnd && selectionStart === start;
    if (!selected && !backspace && !forwardDelete) continue;
    let removeEnd = end;
    while (/[ \t]/u.test(display[removeEnd] ?? "")) removeEnd++;
    const removeStart = removeEnd === end && start > 0 && /[ \t]/u.test(display[start - 1] ?? "")
      ? start - 1 : start;
    return { value: display.slice(0, removeStart) + display.slice(removeEnd), caret: removeStart };
  }
  return null;
}
