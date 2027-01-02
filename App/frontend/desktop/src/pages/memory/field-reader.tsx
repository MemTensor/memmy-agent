import { useTranslation } from "../../i18n/use-translation.js";
import { useEffect, useId, useLayoutEffect, useRef, useState, type CSSProperties } from "react";
import { ChevronDown, ChevronRight } from "lucide-react";
import type {
  FieldCard,
  FieldEvidence,
  FieldPanelInput,
  FieldPanelOutput,
  FieldRef
} from "@memmy/local-api-contracts";
import { userTimeZone } from "../../lib/user-time-zone.js";
import { Tooltip } from "../../components/tooltip.js";
import { Agent, IconButton, Pages } from "./field-controls.js";

export type ReadFields = (input: FieldPanelInput, signal?: AbortSignal) => Promise<FieldPanelOutput>;
export type SourceLink = { type: "memory" | "task"; ref: FieldRef; source: FieldEvidence };
export const fieldPageSize = 10;
export const itemRef = ({ id, kind, version, copy }: FieldRef) => ({ id, kind, version, copy });
const icons = {
  list: (
    <>
      <path
        className="wm-index-fill"
        fill="currentColor"
        stroke="none"
        d="M4.75 2.5H6.5v13H4.75A2.25 2.25 0 0 1 2.5 13.25v-8.5A2.25 2.25 0 0 1 4.75 2.5Z"
      />
      <rect x="2.5" y="2.5" width="13" height="13" rx="2.25" />
      <path d="M6.5 2.5v13" />
    </>
  ),
  original: (
    <path d="M4.75 2.5h5.75l4 4v7.75a1.25 1.25 0 0 1-1.25 1.25h-8.5a1.25 1.25 0 0 1-1.25-1.25V3.75A1.25 1.25 0 0 1 4.75 2.5ZM10.5 2.75v3q0 .75 .75 .75h3M6.5 9.5h5M6.5 12.5h3.4" />
  ),
  remove: (
    <path d="M2.5 5.5h13M6.5 5.5V3.6a1.1 1.1 0 0 1 1.1-1.1h2.8a1.1 1.1 0 0 1 1.1 1.1v1.9M4 5.5l.65 8.6q.1 1.4 1.5 1.4h5.7q1.4 0 1.5-1.4l.65-8.6M7.5 8.5v4m3-4v4" />
  )
};
function ReaderIcon({ name }: { name: keyof typeof icons }) {
  return (
    <svg
      width="18"
      height="18"
      viewBox="0 0 18 18"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.25}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      {icons[name]}
    </svg>
  );
}
export function nextAfterRemoval(refs: FieldRef[], id: string, live: FieldRef[]) {
  const selected = refs.find((r) => r.id === id);
  const remaining = new Set(live.map((r) => r.id));
  if (remaining.has(id)) return id;
  const same = refs.filter((r) => r.kind === selected?.kind);
  const index = same.findIndex((r) => r.id === id);
  return [...same.slice(index + 1), ...same.slice(0, index).reverse(), ...live].find((r) =>
    remaining.has(r.id)
  )?.id;
}
export function fieldCopy(card: FieldCard, english: boolean) {
  const title = card.values?.[english ? 2 : 0];
  const body = card.values?.[english ? 3 : 1];
  return title && body ? { title, body } : undefined;
}
// Layout belongs to the reading session. The selected item, source and
// original text remain local to each project snapshot.
export function useReaderLayout() {
  const [width, setWidth] = useState(38);
  const [folded, fold] = useState(false);
  const [dirs, showDirs] = useState(false);
  const [summaries, showSummaries] = useState(true);
  return { width, setWidth, folded, fold, dirs, showDirs, summaries, showSummaries };
}
function titleClipped(button: HTMLElement) {
  const text = button.firstElementChild;
  return !!text && (text.scrollHeight > text.clientHeight || text.scrollWidth > text.clientWidth);
}
export function FieldReader(props: {
  layout: ReturnType<typeof useReaderLayout>;
  refs: FieldRef[];
  id: string;
  cards: FieldCard[];
  busy: boolean;
  computer?: boolean;
  flash: number;
  select: (id: string) => void;
  remove: (card: FieldCard) => void;
  link: (source: SourceLink) => void;
  recheck: (card: FieldCard) => Promise<boolean>;
}) {
  const { t, language } = useTranslation(),
    english = language === "en-US";
  const { width, setWidth, folded, fold, summaries, showSummaries } = props.layout;
  const indexId = useId();
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set());
  const list = useRef<HTMLDivElement>(null),
    pane = useRef<HTMLElement>(null),
    board = useRef<HTMLDivElement>(null);
  const active = props.refs.find((r) => r.id === props.id),
    card = props.cards.find((r) => r.id === props.id);
  const group = props.refs.filter((r) => r.kind === active?.kind);
  const page = Math.max(0, Math.floor(group.findIndex((r) => r.id === props.id) / fieldPageSize));
  const start = page * fieldPageSize;
  const title = t("memory.field.original");
  const grip = t("memory.field.resize");
  const resize = (value: number) => {
    const size = board.current?.clientWidth || 900;
    setWidth(Math.max(25, 26000 / size, Math.min(56, 100 - 32000 / size, value)));
  };
  const flashed = useRef(0);
  const listScroll = useRef(0);
  const pageFocus = useRef<{ id: string; from: Element | null } | null>(null);
  const changePage = (next: number) => {
    const first = group[next * fieldPageSize];
    if (!first) return;
    pageFocus.current = { id: first.id, from: document.activeElement };
    props.select(first.id);
  };
  useLayoutEffect(() => {
    if (!folded && list.current) list.current.scrollTop = listScroll.current;
  }, [folded]);
  const drag = useRef<{ x: number; start: number } | null>(null);
  useLayoutEffect(() => {
    if (pane.current) pane.current.scrollTop = 0;
  }, [props.id]);
  useLayoutEffect(() => {
    listScroll.current = 0;
    if (list.current) list.current.scrollTop = 0;
  }, [page, active?.kind]);
  // Page rows are disabled until their cards arrive. Respect focus moved during the request.
  useLayoutEffect(() => {
    const pending = pageFocus.current;
    if (!pending) return;
    if (!folded && pending.id === props.id && !card) return;
    pageFocus.current = null;
    if (folded || pending.id !== props.id || list.current?.closest("[hidden], [inert]")) return;
    if (document.activeElement !== document.body && document.activeElement !== pending.from) return;
    list.current?.querySelector<HTMLButtonElement>('button[aria-pressed="true"]')?.focus({ preventScroll: true });
  }, [props.id, card, folded]);
  useEffect(() => {
    if (!props.flash || !card || flashed.current === props.flash) return;
    flashed.current = props.flash;
    const selected = list.current?.querySelector<HTMLElement>('[aria-pressed="true"]');
    selected?.scrollIntoView?.({ block: "nearest" });
    const target = pane.current;
    if (!target) return;
    target.scrollIntoView?.({ block: "nearest" });
    target.classList.add("wm-flash");
    const timer = setTimeout(() => target.classList.remove("wm-flash"), 3500);
    return () => {
      clearTimeout(timer);
      target.classList.remove("wm-flash");
    };
  }, [props.flash, card?.id]);
  const tabs = (
    [
      ["project_constraint", t("memory.field.agreements")],
      ["env_fact", t(props.computer ? "memory.field.deviceNotes" : "memory.field.discoveries")]
    ] as const
  ).map(([kind, label]) => {
    const subset = props.refs.filter((r) => r.kind === kind);
    return subset.length ? (
      <button
        key={kind}
        type="button"
        aria-pressed={kind === active?.kind}
        onClick={() => {
          if (kind !== active?.kind) props.select(subset[0]!.id);
        }}
      >
        {label}
        <small>{subset.length}</small>
      </button>
    ) : null;
  });
  const copy = card && fieldCopy(card, english);
  const hasOriginal = !!copy && card?.raw !== copy.body;
  const raw = hasOriginal && expanded.has(props.id);
  const toggleRaw = async () => {
    if (!card || (!raw && !(await props.recheck(card))) || pane.current?.dataset.item !== card.id) return;
    setExpanded((old) => {
      const next = new Set(old);
      if (raw) next.delete(card.id);
      else next.add(card.id);
      return next;
    });
  };
  const formatter = new Intl.DateTimeFormat(english ? "en-US" : "zh-CN", {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
    timeZone: userTimeZone()
  });
  function timestamp(value: string) {
    const date = new Date(value);
    if (!Number.isFinite(date.getTime())) return value;
    const { month, day, hour, minute } = Object.fromEntries(
      formatter.formatToParts(date).map(({ type, value }) => [type, value])
    );
    if (!month || !day || !hour || !minute) return formatter.format(date);
    return t("memory.field.summaryTime", { month, day, time: `${hour}:${minute}` });
  }
  return (
    <div
      ref={board}
      className={"wm-board" + (folded ? " wm-folded" : "")}
      style={{ "--wm-width": width + "%" } as CSSProperties}
      aria-busy={props.busy}
    >
      <aside id={indexId} className="wm-index" hidden={folded}>
        <div className="wm-tabs" lang={language}>
          {tabs}
        </div>
        <Pages total={group.length} size={fieldPageSize} page={page} select={changePage} />
        <div className="wm-list" ref={list}>
          {group.slice(start, start + fieldPageSize).map((r) => {
            const entry = props.cards.find((c) => c.id === r.id);
            const label = entry ? fieldCopy(entry, english)?.title ?? entry.raw : "";
            return (
              <Tooltip
                key={r.id}
                content={<span className="wm-list-tip">{label}</span>}
                shouldShow={titleClipped}
              >
                <button
                  type="button"
                  aria-pressed={r.id === props.id}
                  disabled={!entry}
                  onClick={() => props.select(r.id)}
                >
                  <span>{label}</span>
                </button>
              </Tooltip>
            );
          })}
        </div>
        <Tooltip content={grip}>
          <div
            className="wm-grip"
            role="separator"
            aria-orientation="vertical"
            tabIndex={0}
            aria-label={grip}
            aria-valuemin={25}
            aria-valuemax={56}
            aria-valuenow={Math.round(width)}
            onKeyDown={(e) => {
              if (["Enter", "ArrowLeft", "ArrowRight"].includes(e.key)) {
                e.preventDefault();
                if (e.key === "Enter") setWidth(38);
                else resize(width + (e.key === "ArrowLeft" ? -2 : 2));
              }
            }}
            onDoubleClick={() => setWidth(38)}
            onPointerDown={(e) => {
              if (e.button !== 0) return;
              e.preventDefault();
              drag.current = { x: e.clientX, start: e.currentTarget.parentElement!.offsetWidth };
              e.currentTarget.classList.add("wm-moving");
              e.currentTarget.setPointerCapture(e.pointerId);
            }}
            onLostPointerCapture={(e) => {
              e.currentTarget.classList.remove("wm-moving");
              drag.current = null;
            }}
            onPointerMove={(e) => {
              if (drag.current)
                resize(
                  (100 * (drag.current.start + e.clientX - drag.current.x)) / board.current!.clientWidth
                );
            }}
          />
        </Tooltip>
      </aside>
      <article className="wm-reader" ref={pane} data-item={card?.id}>
        {card && (
          <>
            <div className="wm-focus">
              <header className="wm-row">
                <h2>{copy?.title ?? title}</h2>
                <div className="wm-tools">
                  <IconButton
                    tone="wm-fold"
                    label={folded ? t("memory.field.expandList") : t("memory.field.collapseList")}
                    controls={indexId}
                    expanded={!folded}
                    onClick={() => {
                      if (!folded) listScroll.current = list.current?.scrollTop ?? 0;
                      fold(!folded);
                    }}
                  >
                    <ReaderIcon name="list" />
                  </IconButton>
                  {hasOriginal && (
                    <IconButton
                      tone="wm-original"
                      label={raw ? t("memory.field.hideOriginal") : t("memory.field.showOriginal")}
                      expanded={raw}
                      onClick={() => void toggleRaw()}
                    >
                      <ReaderIcon name="original" />
                    </IconButton>
                  )}
                  <IconButton
                    tone="wm-remove"
                    label={t("memory.field.deleteInsight")}
                    onClick={() => props.remove(card)}
                  >
                    <ReaderIcon name="remove" />
                  </IconButton>
                </div>
              </header>
              <p>{copy?.body ?? card.raw}</p>
              {raw && (
                <section aria-label={title} className="wm-raw">
                  {card.raw}
                </section>
              )}
            </div>
            {!!card.evidence.length && (
              <section className="wm-evidence">
                <button type="button" aria-expanded={summaries} onClick={() => showSummaries(!summaries)}>
                  {t("memory.field.summaries")}
                  <small>{card.evidence.length}</small>
                  <ChevronDown size={15} />
                </button>
                {summaries &&
                  card.evidence.map((source) => (
                    <div className="wm-source" key={source.id}>
                      <p>{source.summary}</p>
                      <footer>
                        <span>
                          <time dateTime={source.at}>{timestamp(source.at)}</time>
                          <span>·</span>
                          <Agent id={source.agent} />
                        </span>
                        <span className="wm-links">
                          <button
                            type="button"
                            onClick={() => props.link({ type: "memory", ref: itemRef(card), source })}
                          >
                            {t("memory.field.viewMemory")}
                            <ChevronRight size={13} />
                          </button>
                          {source.task && (
                            <button
                              type="button"
                              onClick={() => props.link({ type: "task", ref: itemRef(card), source })}
                            >
                              {t("memory.field.viewTask")}
                              <ChevronRight size={13} />
                            </button>
                          )}
                        </span>
                      </footer>
                    </div>
                  ))}
              </section>
            )}
          </>
        )}
      </article>
    </div>
  );
}
