import { useLayoutEffect, useMemo, useRef, useState, type ChangeEvent, type ChangeEventHandler, type ClipboardEvent, type ClipboardEventHandler, type CSSProperties, type FormEventHandler, type KeyboardEventHandler, type Ref } from "react";
import type { LucideIcon } from "lucide-react";
import { applyUndoableTextareaDeletion, deletionRangeForEdit } from "./composer-command-edit.js";
import "./command-token.css";
import "./composer-highlighted-textarea.css";


interface ComposerHighlightSegment {
  text: string;
  command: boolean;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Splits selected slash commands from surrounding text without changing textarea layout. */
export function composerHighlightSegments(
  input: string,
  highlightedCommands: readonly string[]
): ComposerHighlightSegment[] {
  const commands = [...new Set(highlightedCommands.filter(Boolean))]
    .sort((left, right) => right.length - left.length);
  if (!commands.length || !input) return [{ text: input, command: false }];

  const commandPattern = commands.map(escapeRegExp).join("|");
  const matcher = new RegExp(`(^|\\s)(${commandPattern})(?=\\s|$)`, "gi");
  const segments: ComposerHighlightSegment[] = [];
  let cursor = 0;

  for (const match of input.matchAll(matcher)) {
    const matchIndex = match.index ?? 0;
    const leadingSpace = match[1] ?? "";
    const command = match[2] ?? "";
    const commandStart = matchIndex + leadingSpace.length;
    if (commandStart > cursor) {
      segments.push({ text: input.slice(cursor, commandStart), command: false });
    }
    segments.push({ text: command, command: true });
    cursor = commandStart + command.length;
  }
  if (cursor < input.length) {
    segments.push({ text: input.slice(cursor), command: false });
  }
  return segments.length ? segments : [{ text: input, command: false }];
}

export function removeHighlightedCommandAtCaret(
  input: string,
  highlightedCommands: readonly string[],
  caret: number,
  key: "Backspace" | "Delete"
): { value: string; caret: number } | null {
  const commands = [...new Set(highlightedCommands.filter(Boolean))]
    .sort((left, right) => right.length - left.length);
  if (!commands.length) return null;
  const matcher = new RegExp(
    `(^|\\s)(${commands.map(escapeRegExp).join("|")})(?=\\s|$)`,
    "gi"
  );
  for (const match of input.matchAll(matcher)) {
    const start = (match.index ?? 0) + (match[1]?.length ?? 0);
    const end = start + (match[2]?.length ?? 0);
    const backspaceMatch = key === "Backspace"
      && (caret === end || (caret === end + 1 && /[ \t]/.test(input[end] ?? "")));
    const deleteMatch = key === "Delete" && caret === start;
    if (!backspaceMatch && !deleteMatch) continue;

    const removeEnd = /[ \t]/.test(input[end] ?? "") ? end + 1 : end;
    const removeStart = removeEnd === end && start > 0 && /[ \t]/.test(input[start - 1] ?? "")
      ? start - 1
      : start;
    return {
      value: `${input.slice(0, removeStart)}${input.slice(removeEnd)}`,
      caret: removeStart
    };
  }
  return null;
}

/** Expands a selection touching a command so its name can only be selected as a unit. */
export function atomicCommandSelection(
  value: string,
  highlightedCommands: readonly string[],
  leadingTokenLength: number,
  start: number,
  end: number
): { start: number; end: number } | null {
  const ranges: Array<{ start: number; end: number }> = [];
  if (leadingTokenLength > 0) ranges.push({ start: 0, end: leadingTokenLength });
  const rest = value.slice(leadingTokenLength);
  let offset = leadingTokenLength;
  for (const segment of composerHighlightSegments(rest, highlightedCommands)) {
    if (segment.command) ranges.push({ start: offset, end: offset + segment.text.length });
    offset += segment.text.length;
  }
  let nextStart = start;
  let nextEnd = end;
  for (const range of ranges) {
    if (start === end) {
      if (start > range.start && start < range.end) {
        nextStart = range.start;
        nextEnd = range.end;
        break;
      }
    } else if (nextStart < range.end && nextEnd > range.start) {
      nextStart = Math.min(nextStart, range.start);
      nextEnd = Math.max(nextEnd, range.end);
    }
  }
  return nextStart === start && nextEnd === end ? null : { start: nextStart, end: nextEnd };
}

/**
 * A skill or plugin command the draft starts with, shown as its icon and name.
 *
 * The draft keeps the `/command` and its separator (`prefix`); the textarea
 * only holds what follows. Selecting from the start of the text selects the
 * token as well, the way a rich input selects its inline chips.
 */
export interface ComposerLeadingToken {
  prefix: string;
  label: string;
  icon: LucideIcon;
}

interface LeadingTokenUndoSnapshot {
  display: string;
  draft: string;
  prefix: string;
  labelLength: number;
}

/**
 * A native textarea keeps the command name as real text. Only the icon is painted
 * in the backdrop; the displayed name and message are one selectable string.
 */
export function ComposerHighlightedTextarea(props: {
  value: string;
  className?: string;
  style?: CSSProperties;
  placeholder?: string;
  rows?: number;
  highlightedCommands?: readonly string[];
  /** The slash prefix is represented in the textarea by this visible name. */
  leadingToken?: ComposerLeadingToken | null;
  textareaRef?: Ref<HTMLTextAreaElement>;
  onChange?: ChangeEventHandler<HTMLTextAreaElement>;
  onKeyDown?: KeyboardEventHandler<HTMLTextAreaElement>;
  onPaste?: ClipboardEventHandler<HTMLTextAreaElement>;
  onInput?: FormEventHandler<HTMLTextAreaElement>;
  onSelectionChange?: (start: number, end: number) => void;
}) {
  const fieldRef = useRef<HTMLTextAreaElement | null>(null);
  const backdropRef = useRef<HTMLDivElement | null>(null);
  const iconRef = useRef<HTMLSpanElement | null>(null);
  const suppressAtomicSelectionRef = useRef(false);
  const selectionFrameRef = useRef<number | null>(null);
  const scheduleSelectionSnapRef = useRef<() => void>(() => undefined);
  const pendingFallbackSelectionRef = useRef<{ value: string; caret: number } | null>(null);
  const undoSnapshotsRef = useRef<LeadingTokenUndoSnapshot[]>([]);
  const token = props.leadingToken && props.value.startsWith(props.leadingToken.prefix) ? props.leadingToken : null;
  const prefix = token?.prefix ?? "";
  const fieldValue = prefix ? props.value.slice(prefix.length) : props.value;
  const commandLength = prefix.match(/^\/[^\s/]+/)?.[0].length ?? prefix.length;
  const tokenSeparator = token ? prefix.slice(commandLength) : "";
  const visibleTokenText = token ? `${token.label}${tokenSeparator}` : "";
  const displayValue = token ? `${visibleTokenText}${fieldValue}` : props.value;
  const [tokenIndent, setTokenIndent] = useState(0);
  const [scrollTop, setScrollTop] = useState(0);

  useLayoutEffect(() => {
    const onNativeSelectionChange = () => {
      if (document.activeElement === fieldRef.current) scheduleSelectionSnapRef.current();
    };
    document.addEventListener("selectionchange", onNativeSelectionChange);
    document.addEventListener("pointerup", onNativeSelectionChange);
    document.addEventListener("mouseup", onNativeSelectionChange);
    return () => {
      document.removeEventListener("selectionchange", onNativeSelectionChange);
      document.removeEventListener("pointerup", onNativeSelectionChange);
      document.removeEventListener("mouseup", onNativeSelectionChange);
      if (selectionFrameRef.current !== null) window.cancelAnimationFrame(selectionFrameRef.current);
    };
  }, []);

  useLayoutEffect(() => {
    const request = pendingFallbackSelectionRef.current;
    if (!request || request.value !== displayValue || !fieldRef.current) return;
    pendingFallbackSelectionRef.current = null;
    fieldRef.current.setSelectionRange(request.caret, request.caret);
  }, [displayValue]);

  useLayoutEffect(() => {
    const icon = iconRef.current;
    if (!icon) {
      setTokenIndent(0);
      return;
    }
    const measure = () => {
      const style = window.getComputedStyle(icon);
      setTokenIndent(icon.getBoundingClientRect().width + (Number.parseFloat(style.marginRight) || 0));
    };
    measure();
    const observer = typeof ResizeObserver !== "undefined" ? new ResizeObserver(measure) : null;
    observer?.observe(icon);
    return () => observer?.disconnect();
  }, [token?.label, token?.icon]);

  useLayoutEffect(() => {
    const field = fieldRef.current;
    const backdrop = backdropRef.current;
    if (!field || !backdrop) return;
    const sync = () => {
      const computed = window.getComputedStyle(field);
      for (const property of ["font-family", "font-size", "font-weight", "font-style", "line-height", "letter-spacing", "padding-top", "padding-right", "padding-bottom", "padding-left", "text-align", "word-break", "overflow-wrap", "tab-size"]) {
        backdrop.style.setProperty(property, computed.getPropertyValue(property));
      }
      backdrop.style.width = field.clientWidth + "px";
      backdrop.style.height = field.clientHeight + "px";
    };
    sync();
    const observer = typeof ResizeObserver !== "undefined" ? new ResizeObserver(sync) : null;
    observer?.observe(field);
    window.addEventListener("resize", sync);
    return () => { observer?.disconnect(); window.removeEventListener("resize", sync); };
  }, [displayValue, props.className, props.style]);

  const segments = useMemo(
    () => composerHighlightSegments(fieldValue, props.highlightedCommands ?? []),
    [fieldValue, props.highlightedCommands]
  );

  function draftValueFromDisplay(display: string): string {
    // Preserve the command while its visible name and separator are intact.
    // Once the person edits the name itself, it becomes ordinary editable text.
    return token && display.startsWith(visibleTokenText)
      ? `${prefix}${display.slice(visibleTokenText.length)}`
      : display;
  }

  function draftOffsetFromDisplay(offset: number, display: string): number {
    if (!token || !display.startsWith(visibleTokenText)) return offset;
    if (offset === 0) return 0;
    if (offset <= token.label.length) return commandLength;
    if (offset <= visibleTokenText.length) return prefix.length;
    return prefix.length + offset - visibleTokenText.length;
  }

  function parentChangeEvent(
    event: ChangeEvent<HTMLTextAreaElement>,
    display: string,
    selectionStart: number,
    selectionEnd: number,
    restoredToken?: LeadingTokenUndoSnapshot
  ): ChangeEvent<HTMLTextAreaElement> {
    const textarea = event.currentTarget ?? event.target;
    const draft = restoredToken?.draft ?? draftValueFromDisplay(display);
    const restoredOffset = (offset: number) => {
      if (!restoredToken) return draftOffsetFromDisplay(offset, display);
      if (offset === 0) return 0;
      const commandEnd = restoredToken.prefix.match(/^\/[^\s/]+/)?.[0].length ?? restoredToken.prefix.length;
      if (offset <= restoredToken.labelLength) return commandEnd;
      return restoredToken.prefix.length + offset - (restoredToken.labelLength + restoredToken.prefix.length - commandEnd);
    };
    const start = restoredOffset(selectionStart);
    const end = restoredOffset(selectionEnd);
    const targetProxy = new Proxy(textarea, {
      get(target, property) {
        if (property === "value") return draft;
        if (property === "selectionStart") return start;
        if (property === "selectionEnd") return end;
        const value = Reflect.get(target, property, target);
        return typeof value === "function"
          ? (value as (...args: unknown[]) => unknown).bind(target)
          : value;
      }
    }) as HTMLTextAreaElement;
    return { ...event, target: targetProxy, currentTarget: targetProxy };
  }

  function handleKeyDown(event: Parameters<KeyboardEventHandler<HTMLTextAreaElement>>[0]) {
    const textarea = event.currentTarget;
    const selectionStart = textarea.selectionStart;
    const selectionEnd = textarea.selectionEnd;
    const selectionTouchesToken = Boolean(token) && selectionStart < visibleTokenText.length && selectionEnd > 0;
    const caretAtToken = Boolean(token)
      && selectionStart === selectionEnd
      && (event.key === "Backspace"
        ? selectionStart > 0 && selectionStart <= visibleTokenText.length
        : selectionStart < visibleTokenText.length);
    if (
      token
      && props.onChange
      && (event.key === "Backspace" || event.key === "Delete")
      && (selectionTouchesToken || caretAtToken)
      && !event.nativeEvent.isComposing
    ) {
      event.preventDefault();
      const selectedBodyEnd = Math.max(0, selectionEnd - visibleTokenText.length);
      const remainder = fieldValue.slice(selectedBodyEnd);
      const snapshot: LeadingTokenUndoSnapshot = {
        display: displayValue,
        draft: props.value,
        prefix,
        labelLength: token.label.length
      };
      undoSnapshotsRef.current.unshift(snapshot);
      undoSnapshotsRef.current.length = Math.min(undoSnapshotsRef.current.length, 10);
      suppressAtomicSelectionRef.current = true;
      const nativeDeleted = applyUndoableTextareaDeletion(textarea, {
        start: 0,
        end: visibleTokenText.length + selectedBodyEnd
      });
      suppressAtomicSelectionRef.current = false;
      if (nativeDeleted) return;
      undoSnapshotsRef.current.shift();
      const changeEvent = {
        ...event,
        target: textarea,
        currentTarget: textarea
      } as unknown as ChangeEvent<HTMLTextAreaElement>;
      pendingFallbackSelectionRef.current = { value: remainder, caret: 0 };
      props.onChange(parentChangeEvent(changeEvent, remainder, 0, 0));
      return;
    }

    if ((event.key === "Backspace" || event.key === "Delete") && !event.nativeEvent.isComposing) {
      const selectedCommand = selectionStart < selectionEnd
        && (props.highlightedCommands ?? []).some((command) =>
          command.toLowerCase() === displayValue.slice(selectionStart, selectionEnd).toLowerCase());
      const edit = selectionStart === selectionEnd || selectedCommand
        ? removeHighlightedCommandAtCaret(
          displayValue,
          props.highlightedCommands ?? [],
          selectedCommand ? selectionEnd : selectionStart,
          selectedCommand ? "Backspace" : event.key
        )
        : null;
      if (edit && props.onChange) {
        event.preventDefault();
        const textarea = event.currentTarget;
        const range = deletionRangeForEdit(displayValue, edit);
        if (range) {
          suppressAtomicSelectionRef.current = true;
          const nativeDeleted = applyUndoableTextareaDeletion(textarea, range);
          suppressAtomicSelectionRef.current = false;
          if (nativeDeleted) return;
        }
        const changeEvent = {
          ...event,
          target: textarea,
          currentTarget: textarea
        } as unknown as ChangeEvent<HTMLTextAreaElement>;
        pendingFallbackSelectionRef.current = { value: edit.value, caret: edit.caret };
        props.onChange(parentChangeEvent(changeEvent, edit.value, edit.caret, edit.caret));
        return;
      }
    }

    props.onKeyDown?.(event);
  }

  function handleSelectionChange(textarea: HTMLTextAreaElement) {
    if (suppressAtomicSelectionRef.current || textarea.value !== displayValue) return;
    const selection = atomicCommandSelection(
      displayValue,
      props.highlightedCommands ?? [],
      token?.label.length ?? 0,
      textarea.selectionStart,
      textarea.selectionEnd
    );
    if (selection) textarea.setSelectionRange(selection.start, selection.end, textarea.selectionDirection);
    props.onSelectionChange?.(
      draftOffsetFromDisplay(textarea.selectionStart, displayValue),
      draftOffsetFromDisplay(textarea.selectionEnd, displayValue)
    );
  }

  function scheduleSelectionSnap() {
    if (selectionFrameRef.current !== null) window.cancelAnimationFrame(selectionFrameRef.current);
    selectionFrameRef.current = window.requestAnimationFrame(() => {
      selectionFrameRef.current = null;
      if (fieldRef.current) handleSelectionChange(fieldRef.current);
    });
  }
  scheduleSelectionSnapRef.current = scheduleSelectionSnap;

  const TokenIcon = token?.icon;
  return (
    <div className="composer-rich-input composer-rich-input--highlighted">
      <div ref={backdropRef} className="composer-rich-input__backdrop" aria-hidden="true">
        <div style={{ transform: `translateY(${-scrollTop}px)` }}>
          {token && TokenIcon ? (
            <span className="command-token composer-command-token">
              <span ref={iconRef} className="composer-command-token__icon-wrap">
                <TokenIcon size={14} strokeWidth={2} aria-hidden="true" className="command-token__icon" />
              </span>
              {token.label}
            </span>
          ) : null}
          {token ? tokenSeparator : null}
          {segments.map((segment, index) => segment.command ? (
            <span key={index} className="composer-slash-chip">{segment.text}</span>
          ) : (
            <span key={index}>{segment.text}</span>
          ))}
          {fieldValue.endsWith("\n") ? "\n" : null}
        </div>
      </div>
      <textarea
        ref={(element) => {
          fieldRef.current = element;
          if (typeof props.textareaRef === "function") props.textareaRef(element);
          else if (props.textareaRef) props.textareaRef.current = element;
        }}
        value={displayValue}
        placeholder={props.placeholder}
        rows={props.rows}
        style={token ? { ...props.style, textIndent: tokenIndent } : props.style}
        onKeyDown={handleKeyDown}
        onChange={props.onChange
          ? (event) => {
            const textarea = event.currentTarget;
            const restoredToken = (event.nativeEvent as InputEvent).inputType === "historyUndo"
              ? undoSnapshotsRef.current.find((snapshot) => snapshot.display === textarea.value)
              : undefined;
            props.onChange!(parentChangeEvent(event, textarea.value, textarea.selectionStart, textarea.selectionEnd, restoredToken));
          }
          : undefined
        }
        onPaste={props.onPaste}
        onInput={props.onInput}
        onSelect={(event) => { handleSelectionChange(event.currentTarget); scheduleSelectionSnap(); }}
        onClick={(event) => { handleSelectionChange(event.currentTarget); scheduleSelectionSnap(); }}
        onMouseUp={(event) => { handleSelectionChange(event.currentTarget); scheduleSelectionSnap(); }}
        onPointerUp={(event) => { handleSelectionChange(event.currentTarget); scheduleSelectionSnap(); }}
        onKeyUp={(event) => { handleSelectionChange(event.currentTarget); scheduleSelectionSnap(); }}
        onScroll={(event) => setScrollTop(event.currentTarget.scrollTop)}
        className={`${props.className ?? ""} composer-rich-input__field--highlighted`}
      />
    </div>
  );
}
