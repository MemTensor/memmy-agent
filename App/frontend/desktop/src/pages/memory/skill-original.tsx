import { Component, memo, useLayoutEffect, useMemo, useState, type RefObject } from "react";
import { MemoryMarkdown } from "./memory-markdown.js";
import { parseDocument, isMap, isSeq } from "yaml";

// Look only at the beginning of this version. Never convert parsed data back to text.
export function frontMatter(text: string): string {
  const open = /^\uFEFF?---[ \t]*\r?\n/u.exec(text);
  if (!open) return "";
  const tail = text.slice(open[0].length);
  const close = /^(?:---|\.\.\.)[ \t]*(?:\r?\n|$)/mu.exec(tail);
  if (!close) return "";
  try {
    const parsed = parseDocument(tail.slice(0, close.index), {
      schema: "failsafe",
      uniqueKeys: false,
      prettyErrors: false,
      logLevel: "silent"
    });
    if (parsed.errors.length || !(isMap(parsed.contents) || isSeq(parsed.contents))) return "";
    return text.slice(0, open[0].length + close.index + close[0].length);
  } catch {
    return "";
  }
}

export function previewHeight(full: number, available: number, button: number) {
  return full <= available ? null : Math.max(0, Math.floor(available - button));
}

// Keep the collapsed rows in the budget even when their panels are open.
// Read the uncut original, never the height of its masked preview.
export function useBodyFit(
  bodyRef: RefObject<HTMLDivElement | null>,
  instance: string,
  editing: boolean,
  language: number,
  content: string,
  hasTasks: boolean,
  hasHistory: boolean
) {
  const [limit, setLimit] = useState<number | null>(null);
  useLayoutEffect(() => {
    const frame = bodyRef.current;
    if (editing || !frame?.querySelector(".sk-reading")) {
      setLimit(null);
      return;
    }
    const source = frame.querySelector<HTMLElement>(".sk-source-area")!;
    const card = frame.querySelector<HTMLElement>(".sk-text")!;
    const title = card.querySelector<HTMLElement>(".sk-text-heading")!;
    const clip = card.querySelector<HTMLElement>(".sk-reading")!;
    const full = clip.querySelector<HTMLElement>(".sk-original")!;
    const extras = frame.querySelector<HTMLElement>(".sk-extras")!;
    const entries = Array.from(extras.querySelectorAll<HTMLElement>(".sk-fold > .sk-summary"));
    const height = (node: HTMLElement) => node.getBoundingClientRect().height;
    const px = (x: string) => Number.parseFloat(x) || 0;
    const measure = () => {
      const outer = getComputedStyle(frame),
        box = getComputedStyle(card);
      const control = px(box.getPropertyValue("--read-space"));
      const currentControl = card.dataset.body === "preview" ? control : 0;
      const fixed = height(card) - height(clip) - currentControl;
      const links = entries.reduce(
        (total, row) => total + height(row) + px(getComputedStyle(row.parentElement!).borderTopWidth),
        0
      );
      const used =
        px(outer.paddingTop) +
        px(outer.paddingBottom) +
        px(outer.rowGap) * 2 +
        height(source) +
        px(getComputedStyle(source).marginTop) +
        px(getComputedStyle(extras).marginTop) +
        links +
        fixed;
      const available = height(frame) - used;
      const next = previewHeight(height(full), available, control);
      setLimit((previous) => (previous === next ? previous : next));
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    for (const node of [frame, source, title, full, ...entries]) observer.observe(node);
    return () => observer.disconnect();
  }, [instance, editing, language, content, hasTasks, hasHistory]);
  return editing ? null : limit;
}

const Original = memo(function Original({ text, language }: { text: string; language?: string }) {
  const head = useMemo(() => frontMatter(text), [text]);
  const rest = head ? text.slice(head.length) : text;
  return (
    <div className="sk-original" lang={language === "zh" ? "zh-CN" : language === "en" ? "en-US" : undefined}>
      {head && (
        <pre className="sk-yaml" aria-label="YAML">
          <code>
            {head.match(/[^\n]*\n|[^\n]+$/g)?.map((line, index) => {
              const offset = (line.match(/^ */)?.[0].length ?? 0) + 2;
              return (
                <span key={index} style={{ paddingLeft: offset + "ch", textIndent: "-" + offset + "ch" }}>
                  {line}
                </span>
              );
            })}
          </code>
        </pre>
      )}
      {rest.trim() && <MemoryMarkdown text={rest} literalHtml />}
    </div>
  );
});

export class SkillBody extends Component<{ text: string; language?: string }> {
  state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  render() {
    return this.state.failed ? (
      <div className="sk-original">
        <pre className="sk-plain">{this.props.text}</pre>
      </div>
    ) : (
      <Original {...this.props} />
    );
  }
}
