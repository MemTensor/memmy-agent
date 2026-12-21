import { useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { ArrowUpRight, ChevronDown, ChevronRight, ChevronUp, History, ListChecks } from "lucide-react";
import { z } from "zod";
import type { GetMemoryOutput } from "@memmy/local-api-contracts";
import { useTranslation } from "../../i18n/use-translation.js";
import { userTimeZone } from "../../lib/user-time-zone.js";
import { SkillBody } from "./skill-original.js";

type ResponseItem = GetMemoryOutput["item"];
export type SkillReader = {
  load: (part: string, signal: AbortSignal) => Promise<ResponseItem>;
  blocked: boolean;
};
type Frame = RefObject<HTMLDivElement | null>;

// A section, a selected row and the full task have independent requests.
// Cancelling a row must never discard an already loaded page.
export function useSkillRead({ load, blocked }: SkillReader) {
  const request = useRef<AbortController | null>(null);
  const [status, setStatus] = useState<"idle" | "loading" | "failed">("idle");
  const { t } = useTranslation();
  const cancel = () => {
    request.current?.abort();
    request.current = null;
    setStatus("idle");
  };
  useLayoutEffect(() => {
    if (blocked) {
      request.current = null;
      setStatus((previous) => (previous === "loading" ? "failed" : previous));
    }
    return () => request.current?.abort();
  }, [blocked]);
  async function read(part: string, accept: (item: ResponseItem) => void) {
    if (blocked) return;
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    setStatus("loading");
    try {
      const item = await load(part, controller.signal);
      if (controller.signal.aborted) return;
      accept(item);
      setStatus("idle");
    } catch {
      if (!controller.signal.aborted) setStatus("failed");
    }
    // Keep this signal until the next selection or unmount. A 404 may still
    // be checking whether access to the whole source was withdrawn.
  }
  const feedback = (retry: () => void) =>
    blocked ? null : status === "failed" ? (
      <div className="sk-read-status" role="alert">
        {t("memory.detailUnavailable")}
        <button type="button" disabled={blocked} onClick={retry}>
          {t("app.error.retry")}
        </button>
      </div>
    ) : status === "loading" ? (
      <div className="sk-read-status" role="status">
        {t("common.loading")}
      </div>
    ) : null;
  return { read, cancel, status, feedback };
}

function SectionHeader({
  expanded,
  blocked,
  bodyRef,
  onToggle,
  collapseLabel,
  children
}: {
  expanded: boolean;
  blocked: boolean;
  bodyRef: Frame;
  onToggle: () => void;
  collapseLabel: string;
  children: ReactNode;
}) {
  const header = useRef<HTMLButtonElement>(null);
  const anchor = useRef<number | null>(null);
  useLayoutEffect(() => {
    const trigger = header.current,
      frame = bodyRef.current;
    if (!trigger || !frame) return;
    if (!expanded) {
      if (anchor.current !== null) {
        frame.scrollTop +=
          trigger.getBoundingClientRect().top - frame.getBoundingClientRect().top - anchor.current;
        anchor.current = null;
      }
      return;
    }
    const section = trigger.parentElement!;
    const measure = () =>
      section.style.setProperty("--section-height", trigger.getBoundingClientRect().height + "px");
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const resize = new ResizeObserver(measure);
    resize.observe(trigger);
    return () => resize.disconnect();
  }, [expanded, bodyRef]);
  return (
    <button
      type="button"
      className="sk-summary"
      aria-expanded={expanded}
      ref={header}
      disabled={blocked && !expanded}
      onClick={(e) => {
        const frame = bodyRef.current;
        if (expanded && frame)
          anchor.current = Math.max(
            0,
            e.currentTarget.getBoundingClientRect().top - frame.getBoundingClientRect().top
          );
        onToggle();
      }}
    >
      {children}
      <span className="sk-section-action" aria-hidden="true">
        {expanded && collapseLabel}
        <ChevronDown className="sk-chevron" size={16} />
      </span>
    </button>
  );
}

const entry = z.object({ id: z.string().min(1), time: z.string() });
const versionRows = z.array(entry.extend({ label: z.string().nullish() }));
const tasksPage = z.object({
  relatedCount: z.number().int().nonnegative(),
  tasks: z.array(entry.extend({ title: z.string() })).max(5)
});
type Entry = z.infer<typeof entry> & { label?: string | null; title?: string };
type ScrollTarget =
  { kind: "section" } | { kind: "append"; index: number } | { kind: "entry"; row: HTMLElement; top: number };

type SectionProps = {
  bodyRef: Frame;
  reader: SkillReader;
  total: number;
  formatTime: (value: string) => string;
  onTotal: (count: number) => void;
  openTask?: (id: string, link: HTMLButtonElement) => void;
};

export function SkillTimeline({ bodyRef, reader, total, formatTime, onTotal, openTask }: SectionProps) {
  const { t, language } = useTranslation();
  const tasks = !!openTask;
  const [expanded, setExpanded] = useState(false);
  const [rows, setRows] = useState<Entry[]>([]);
  const [selected, select] = useState("");
  const [value, setValue] = useState<string>();
  const section = useRef<HTMLElement>(null);
  const action = useRef<ScrollTarget | null>(null);
  const pages = useSkillRead(reader),
    detail = useSkillRead(reader);
  const pageLock = useRef<symbol | null>(null);

  function loadRows() {
    if (pageLock.current || reader.blocked) return;
    const token = Symbol();
    pageLock.current = token;
    void pages
      .read(tasks ? "tasks:" + rows.length : "history", (item) => {
        if (tasks) {
          const page = tasksPage.parse(item.metadata);
          const ids = new Set(rows.map((r) => r.id));
          const added = page.tasks.filter((row) => !ids.has(row.id));
          if (rows.length && added.length) action.current = { kind: "append", index: rows.length };
          else action.current = { kind: "section" };
          setRows([...rows, ...added]);
          onTotal(page.relatedCount);
        } else {
          const history = versionRows.parse(item.metadata.history);
          action.current = { kind: "section" };
          setRows(history);
          onTotal(history.length);
        }
      })
      .finally(() => {
        if (pageLock.current === token) pageLock.current = null;
      });
  }
  function toggle() {
    if (!expanded) loadRows();
    else {
      pages.cancel();
      action.current = null;
      pageLock.current = null;
      detail.cancel();
      setRows([]);
      select("");
      setValue(undefined);
    }
    setExpanded(!expanded);
  }
  function loadEntry(id: string) {
    void detail.read((tasks ? "task:" : "version:") + encodeURIComponent(id), (item) => {
      const target = tasks ? item.metadata.taskId : item.metadata.versionId;
      if (target !== id) throw new Error("Stale skill entry");
      setValue(tasks ? z.string().parse(item.metadata.taskSummary) : item.body);
    });
  }
  function toggleEntry(id: string, button: HTMLButtonElement) {
    const row = button.closest<HTMLElement>(".memory-skill-timeline__item");
    if (row) action.current = { kind: "entry", row, top: button.getBoundingClientRect().top };
    detail.cancel();
    setValue(undefined);
    select(selected === id ? "" : id);
    if (selected !== id) loadEntry(id);
  }
  // Use the unpinned row's geometry. A sticky version button can already be
  // onscreen even though the start of its content is several screens above.
  useLayoutEffect(() => {
    const frame = bodyRef.current,
      el = section.current,
      target = action.current;
    if (!frame || !el || !expanded || !target) return;
    const box = frame.getBoundingClientRect(),
      end = el.getBoundingClientRect().bottom;
    const top = box.top + el.firstElementChild!.getBoundingClientRect().height;
    if (target.kind === "append") {
      const next = el.querySelectorAll<HTMLButtonElement>(".sk-ver")[target.index];
      if (next) {
        frame.scrollTop += Math.max(
          0,
          Math.min(next.getBoundingClientRect().top - top - 8, end - box.bottom + 10)
        );
        next.focus({ preventScroll: true });
      }
    } else if (target.kind === "entry") {
      const rect = target.row.getBoundingClientRect();
      const position = tasks
        ? Math.max(top + 8, Math.min(target.top, box.bottom - 12 - rect.height))
        : selected
          ? top
          : Math.max(top, target.top);
      frame.scrollTop += rect.top - position;
      if (selected && value === undefined && detail.status === "loading") return;
    } else if (end > box.bottom) {
      frame.scrollTop += Math.max(
        0,
        Math.min(el.getBoundingClientRect().top - box.top - 8, end - box.bottom + 10)
      );
    }
    action.current = null;
  }, [expanded, rows, selected, value, detail.status, bodyRef]);

  const caption = t(tasks ? "memory.skills.library.related" : "memory.skills.library.versions", {
    count: total
  });
  return (
    <section ref={section} className={"sk-fold " + (tasks ? "sk-related" : "sk-previous")}>
      <SectionHeader
        expanded={expanded}
        blocked={reader.blocked}
        bodyRef={bodyRef}
        onToggle={toggle}
        collapseLabel={t(tasks ? "memory.skills.library.collapse" : "memory.skills.library.collapseList")}
      >
        {tasks ? <ListChecks size={16} aria-hidden /> : <History size={16} aria-hidden />}
        <span>{caption}</span>
      </SectionHeader>
      {expanded && (
        <>
          <div className="memory-skill-timeline">
            {rows.map((row) => {
              const active = row.id === selected;
              const date = new Date(row.time);
              const time =
                tasks && !Number.isNaN(date.getTime())
                  ? date.toLocaleDateString(language, {
                      timeZone: userTimeZone(),
                      month: "short",
                      day: "numeric"
                    })
                  : formatTime(row.time);
              return (
                <section className="memory-skill-timeline__item" key={row.id}>
                  <div className="memory-skill-timeline__rail" aria-hidden="true">
                    <span
                      className={
                        "memory-skill-timeline__dot" + (active ? " memory-skill-timeline__dot--succeeded" : "")
                      }
                    />
                  </div>
                  <div className="memory-skill-timeline__body">
                    <button
                      type="button"
                      className={"memory-skill-timeline__head sk-ver" + (tasks ? " sk-task-head" : "")}
                      aria-expanded={active}
                      disabled={reader.blocked && !active}
                      onClick={(e) => toggleEntry(row.id, e.currentTarget)}
                    >
                      <ChevronRight className="sk-vchevron" size={15} aria-hidden />
                      {tasks ? (
                        <span className="sk-task-name" dir="auto">
                          {row.title || t("memory.skills.library.untitledTask")}
                        </span>
                      ) : (
                        row.label && (
                          <span>
                            {t("memory.skills.library.version")}
                            {row.label}
                          </span>
                        )
                      )}
                      <time className="memory-skill-timeline__time" dateTime={row.time.replace(" ", "T")}>
                        {time}
                      </time>
                      {!tasks && active && (
                        <span className="sk-collapse">
                          {t("memory.skills.library.collapse")}
                          <ChevronUp size={13} aria-hidden />
                        </span>
                      )}
                    </button>
                    {active && (
                      <div className={tasks ? "sk-task-description" : "sk-version-body"}>
                        {detail.feedback(() => loadEntry(row.id))}
                        {value !== undefined &&
                          (openTask ? (
                            <>
                              <p dir="auto">{value || t("memory.skills.library.noTaskSummary")}</p>
                              <button
                                type="button"
                                className="sk-full-link"
                                disabled={reader.blocked}
                                onClick={(e) => openTask(row.id, e.currentTarget)}
                              >
                                {t("memory.skills.library.viewTask")}
                                <ArrowUpRight aria-hidden size={14} />
                              </button>
                            </>
                          ) : (
                            <SkillBody text={value} />
                          ))}
                      </div>
                    )}
                  </div>
                </section>
              );
            })}
          </div>
          {pages.feedback(loadRows)}
          {tasks && total > rows.length && pages.status === "idle" && (
            <button className="sk-load-next" type="button" disabled={reader.blocked} onClick={loadRows}>
              {t("memory.skills.library.loadTasks")}
              <ChevronDown size={14} aria-hidden />
            </button>
          )}
        </>
      )}
    </section>
  );
}
