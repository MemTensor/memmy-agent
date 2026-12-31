import type { RuntimeConfig } from "@memmy/local-api-contracts";
import { ArrowLeft, ChevronDown, ChevronLeft, ChevronRight, Link2, Quote, Repeat2, Search, Trash2 } from "lucide-react";
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode, type RefObject } from "react";
import { createProjectMemoryReader, MEMORY_TOPIC_PAGE_SIZE, type MemoryEntry, type MemoryExperience, type MemorySource, type MemoryTopic, type MemoryTopicPreview, type ProjectMemoryReader } from "../api/project-memory-reader.js";
import { boardCache, lostProjectAccess, type BoardCache } from "../app/collab-board-cache.js";
import { removeCollabProject } from "../app/collab-projects-store.js";
import { Button } from "../components/button.js";
import { ConfirmDialog } from "../components/confirm-dialog.js";
import { useTranslation } from "../i18n/use-translation.js";
import { memberColor } from "./collab-member-color.js";
import { CollabSourceConversation, CollabSourceReader, firstQuestion, isToolOutput, type SourceReference } from "./collab-source-conversation.js";
import { activityDay, activityDays, newestFirst, overviewActivity, readAllTopicsCache, readOverviewCache, readPreview, refreshAllTopics, refreshOverview, removeCachedTopic, type ActivityKind, type OverviewResult } from "./collab-overview-data.js";
import { InlineText, parseSteps, proseParagraphs } from "./collab-overview-prose.js";
import styles from "./collab-overview.module.css";
import boardStyles from "./collab-page.module.css";

interface Member { userId: string; name: string }
type Members = ReadonlyMap<string, Member>;
type View = { kind: "overview" } | { kind: "all" } | { kind: "detail"; id: string; from: "overview" | "all" };
const activityKeys = {
  decision: "collab.overview.decisions", rewrite: "collab.overview.rewrite", experience: "collab.overview.experiences", progress: "collab.overview.progress"
} as const;
type EntryKind = Exclude<ActivityKind, "rewrite">;
const entryLabelKey = (kind: EntryKind) => kind === "progress" ? "collab.overview.timeline" : activityKeys[kind];
// The detail page previews a few entries; the rest open in the side panel, 20 at a time like the prototype.
const ENTRY_PREVIEW = { decision: 3, experience: 3, progress: 5 } as const;
const ENTRY_PAGE_SIZE = 20;
const OVERVIEW_REFRESH_MS = 3 * 60_000;
const OVERVIEW_RESUME_MS = 60_000;

function useRead<T>(read: (signal: AbortSignal) => Promise<T>) {
  const [attempt, retry] = useState(0);
  const [result, setResult] = useState<{ attempt: number; read: typeof read; data?: T; failed?: true }>();
  useEffect(() => {
    const controller = new AbortController();
    void read(controller.signal).then(
      (data) => { if (!controller.signal.aborted) setResult({ attempt, read, data }); },
      () => { if (!controller.signal.aborted) setResult({ attempt, read, failed: true }); }
    );
    return () => controller.abort();
  }, [read, attempt]);
  return { ...(result?.read === read && result.attempt === attempt ? result : undefined), retry: () => retry(attempt + 1) };
}

function Avatars({ members, small = false }: { members: readonly Member[]; small?: boolean }) {
  return <span className={`${styles.avatars} ${small ? styles.small : ""}`}>
    {members.map(({ userId, name }) => <span className={styles.avatar} key={userId} title={name}
      style={{ "--avatar-tint": memberColor(name) } as CSSProperties}>{Array.from(name.trim())[0]?.toLocaleUpperCase() || "?"}</span>)}
  </span>;
}

function people(ids: readonly string[], roster: Members) {
  return [...new Set(ids)].flatMap((id) => roster.get(id) ?? []);
}

function topicPeople(topic: MemoryTopicPreview, roster: Members) {
  return people(topic.sources.flatMap(({ user_id }) => user_id ?? []), roster);
}

function useDates() {
  const { language } = useTranslation();
  return useMemo(() => ({
    day: new Intl.DateTimeFormat(language, { month: "long", day: "numeric" }),
    tick: new Intl.DateTimeFormat(language, { month: "numeric", day: "numeric" }),
    time: new Intl.DateTimeFormat(language, { hour: "2-digit", minute: "2-digit" })
  }), [language]);
}

const dateLabel = (formatter: Intl.DateTimeFormat, time: string) => {
  const value = Date.parse(time);
  return Number.isFinite(value) ? formatter.format(value) : "";
};
const calendarLabel = (formatter: Intl.DateTimeFormat, day: string) => formatter.format(new Date(`${day}T12:00:00`));

function LoadState({ failed, retry, partial = false }: { failed?: boolean; retry: () => void; partial?: boolean }) {
  const { t } = useTranslation();
  return <div className={styles.loadState} role={failed ? "alert" : "status"}>
    {t(partial ? "collab.overview.partial" : failed ? "collab.overview.unavailable" : "collab.loading")}
    {failed ? <Button size="sm" variant="ghost" onClick={retry}>{t("collab.retry")}</Button> : null}
  </div>;
}

function useOverview(cache: BoardCache, reader: ProjectMemoryReader, projectId: string, visible: boolean) {
  const [now, setNow] = useState(() => new Date());
  const calendar = useMemo(() => activityDays(now), [now]);
  const { windowDays } = calendar;
  const [attempt, retry] = useState(0);
  const [state, setState] = useState<{ cache: BoardCache; data?: OverviewResult; failed?: boolean }>();
  const current = state?.cache === cache ? state : undefined;
  const loaded = current?.data ?? readOverviewCache(cache);
  const preview = useMemo(() => loaded ? undefined : readPreview(cache, windowDays), [cache, windowDays, loaded]);
  const result = { data: loaded ?? preview, failed: current?.failed, retry: () => retry((n) => n + 1) };
  const forgetTopic = (topicId: string) => {
    const data = removeCachedTopic(cache, topicId);
    setState((before) => before?.data ? { cache, data: data ?? { ...before.data,
      total: Math.max(0, before.data.total - 1), topics: before.data.topics.filter((topic) => topic.id !== topicId) } } : before);
  };
  useEffect(() => {
    if (!visible) return;
    let active = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let pending = false;
    let foreground = document.hasFocus();
    let finishedAt = 0;
    const { signal } = cache.controller;
    const canRead = () => active && foreground && !document.hidden && !signal.aborted;
    const refresh = async () => {
      if (pending || !canRead()) return;
      clearTimeout(timer);
      const today = new Date();
      if (activityDay(today) !== windowDays.at(-1)) {
        setNow(today);
        return;
      }
      pending = true;
      try {
        const data = await refreshOverview(cache, reader, projectId, windowDays);
        if (!active || signal.aborted) return;
        // With a snapshot, failed and unchanged reads should not even rerender the board.
        if (data.partial && (readOverviewCache(cache) || readPreview(cache, windowDays))) return;
        setState((before) => before?.cache === cache && before.data === data && !before.failed
          ? before : { cache, data });
      } catch (error) {
        if (signal.aborted) return;
        if (lostProjectAccess(error)) removeCollabProject(projectId);
        else if (active && !readOverviewCache(cache) && !readPreview(cache, windowDays)) {
          setState((before) => before?.cache === cache && before.data ? before : { cache, failed: true });
        }
      } finally {
        pending = false;
        finishedAt = Date.now();
        if (canRead()) timer = setTimeout(refresh, OVERVIEW_REFRESH_MS);
      }
    };
    const resume = () => {
      clearTimeout(timer);
      if (!canRead() || pending) return;
      const age = Date.now() - finishedAt;
      if (!finishedAt || age >= OVERVIEW_RESUME_MS || activityDay(new Date()) !== windowDays.at(-1)) {
        void refresh();
      } else {
        timer = setTimeout(refresh, OVERVIEW_REFRESH_MS - age);
      }
    };
    const onBlur = () => { foreground = false; clearTimeout(timer); };
    const onFocus = () => { foreground = true; resume(); };
    document.addEventListener("visibilitychange", resume);
    window.addEventListener("blur", onBlur);
    window.addEventListener("focus", onFocus);
    window.addEventListener("online", resume);
    void refresh();
    return () => {
      active = false;
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", resume);
      window.removeEventListener("blur", onBlur);
      window.removeEventListener("focus", onFocus);
      window.removeEventListener("online", resume);
    };
  }, [cache, reader, projectId, windowDays, attempt, visible]);
  return { calendar, loaded, preview, result, forgetTopic };
}

export function CollabOverview({ scrollRef, config, project, members, cache = boardCache("", project.id) }: {
  cache?: BoardCache;
  scrollRef?: RefObject<HTMLDivElement | null>;
  config: RuntimeConfig;
  project: { id: string; createdAt: string | null; role?: string };
  members: readonly Member[];
}) {
  const { t } = useTranslation();
  const dates = useDates();
  const reader = useMemo(() => createProjectMemoryReader(config, project.id), [config, project.id]);
  const [view, setView] = useState<View>({ kind: "overview" });
  const { calendar, loaded, preview, result, forgetTopic } = useOverview(cache, reader, project.id, view.kind === "overview");
  const preload = view.kind === "overview" && !!loaded?.total;
  useEffect(() => {
    if (!preload) return;
    const timer = setTimeout(() => {
      if (document.hidden || !document.hasFocus() || cache.controller.signal.aborted) return;
      void refreshAllTopics(cache, reader).catch((error) => {
        if (!cache.controller.signal.aborted && lostProjectAccess(error)) removeCollabProject(project.id);
      });
    }, 350);
    return () => clearTimeout(timer);
  }, [cache, reader, project.id, preload]);
  const { windowDays, days } = calendar;
  const activity = useMemo(() => preview?.activity ?? overviewActivity(loaded?.topics ?? [], windowDays), [loaded, preview, windowDays]);
  const roster = useMemo(() => new Map(members.map((member) => [member.userId, member])), [members]);
  const [allPage, setAllPage] = useState(1);
  const [allQuery, setAllQuery] = useState("");
  const changeAllQuery = (query: string) => {
    setAllQuery(query);
    setAllPage(1);
  };
  const [tip, setTip] = useState<{ lane: string; day: string } | null>(null);
  const boardRef = useRef<HTMLDivElement>(null);
  const tipRef = useRef<HTMLDivElement>(null);
  const open = (id: string, from: "overview" | "all") => setView({ kind: "detail", id, from });
  useLayoutEffect(() => {
    if (view.kind === "detail" && scrollRef?.current) scrollRef.current.scrollTop = 0;
  }, [view, scrollRef]);
  const canDelete = project.role === "owner";
  const deleted = (id: string, from: "overview" | "all") => {
    forgetTopic(id);
    setView({ kind: from });
  };
  const back = (kind: "overview" | "all") => <button className={styles.back} type="button" onClick={() => setView({ kind })}>
    <ArrowLeft size={14} />{t(kind === "all" ? "collab.overview.all" : "collab.overview.back")}</button>;

  // The tip sits inside the board so it can be clamped to the board edges, like the prototype.
  useLayoutEffect(() => {
    const board = boardRef.current;
    const tipNode = tipRef.current;
    if (!tip || !board || !tipNode) return;
    const cell = [...board.querySelectorAll<HTMLElement>("[data-cell]")].find((node) => node.dataset.cell === `${tip.lane}|${tip.day}`);
    if (!cell) return;
    const bounds = board.getBoundingClientRect();
    const box = cell.getBoundingClientRect();
    const width = tipNode.offsetWidth;
    const height = tipNode.offsetHeight;
    const above = box.top - bounds.top - height - 8;
    tipNode.style.left = `${Math.min(Math.max(box.left - bounds.left + box.width / 2 - width / 2, 0), Math.max(bounds.width - width, 0))}px`;
    tipNode.style.top = `${above >= 0 ? above : box.bottom - bounds.top + 8}px`;
  }, [tip]);

  if (view.kind === "all") return <div className={styles.overview}>{back("overview")}
    <AllTopics cache={cache} projectId={project.id} reader={reader} page={allPage} setPage={setAllPage} query={allQuery}
      onQueryChange={changeAllQuery} roster={roster} onOpen={(id) => open(id, "all")} />
  </div>;
  if (view.kind === "detail") return <div className={styles.overview}>{back(view.from)}
    <TopicDetail key={view.id} id={view.id} reader={reader} roster={roster} canDelete={canDelete}
      initialTopic={loaded?.topics.find((topic) => topic.id === view.id)} onDeleted={() => deleted(view.id, view.from)} />
  </div>;

  if (result.data && !result.data.unbound && !result.data.partial && result.data.total === 0) {
    return <div className={`${boardStyles.guide} ${boardStyles.guideBare}`}>
      <p className={boardStyles.guideEmptyLine}>{t("collab.overview.empty")}</p>
    </div>;
  }

  const tipLane = tip ? activity.lanes.find((lane) => lane.topic.id === tip.lane) : undefined;
  const tipDay = tip ? tipLane?.days.get(tip.day) : undefined;
  const tipDate = tip ? calendarLabel(dates.day, tip.day) : "";

  return <div className={styles.overview}>
    <section className={styles.card} aria-busy={!result.data && !result.failed}>
      <div className={styles.cardHead}>
        <h3>{t("collab.overview.main")}</h3>
        <span className={styles.cardNote}>{t("collab.overview.autoOrganized")}</span>
        {result.data?.total ? <button type="button" className={styles.more} onClick={() => { changeAllQuery(""); setView({ kind: "all" }); }}>
          {t("collab.overview.allCount", { count: result.data.total })}<ChevronRight size={12} />
        </button> : null}
      </div>
      {!result.data ? <LoadState failed={result.failed} retry={result.retry} /> : null}
      {result.data?.partial ? <LoadState failed partial retry={result.retry} /> : null}
      {result.data?.unbound ? <div className={styles.empty}>
        <strong>{t("collab.overview.unboundTitle")}</strong>{t("collab.overview.unbound")}
      </div> : null}
      {result.data && !result.data.partial && result.data.total > 0 && !activity.lanes.length ?
        <p className={styles.quiet}>{t("collab.overview.quiet")}</p> : null}
      {activity.lanes.length ? <div className={styles.board} ref={boardRef}
        style={{ "--days": days.length, "--heat": `${days.length * 20 - 4}px` } as CSSProperties}
        onMouseLeave={() => setTip(null)} onBlurCapture={() => setTip(null)}>
        <div className={styles.axis} aria-hidden="true"><span />
          <div className={styles.ticks}>{days.map((day, i) => {
            const remaining = days.length - 1 - i;
            return remaining % 3 === 0
              ? <span key={day} style={{ gridColumn: i + 1 }} data-now={remaining ? undefined : true}>
                {remaining ? calendarLabel(dates.tick, day) : t("collab.overview.today")}
              </span> : null;
          })}</div>
          <span />
        </div>
        {activity.lanes.map((lane) => {
          const activePeople = people(lane.people, roster);
          return <div className={styles.lane} key={lane.topic.id}>
            <button type="button" className={styles.label} onClick={() => open(lane.topic.id, "overview")}>
              <strong>{lane.topic.topic_name}</strong>
              {lane.latest ? <span title={lane.latest.content}>{lane.latest.content}</span> : null}
            </button>
            <div className={styles.cells}>{days.map((day, i) => {
              const data = lane.days.get(day);
              const count = data?.count ?? 0;
              const shared = {
                className: styles.cell, "data-cell": `${lane.topic.id}|${day}`, "data-today": i === days.length - 1 || undefined,
                onMouseEnter: () => setTip({ lane: lane.topic.id, day }), onFocus: () => setTip({ lane: lane.topic.id, day })
              };
              return <span className={styles.cellWrap} key={day}>
                {count ? <button type="button" {...shared} data-level={activity.level(count)}
                  aria-label={`${lane.topic.topic_name} · ${calendarLabel(dates.day, day)} · ${t("collab.overview.updates", { count })}`}
                  onClick={() => open(lane.topic.id, "overview")} />
                  : <span {...shared} aria-hidden="true" />}
              </span>;
            })}</div>
            <span className={styles.lanePeople} title={activePeople.map((member) => member.name).join(" · ")}>
              <Avatars members={activePeople.slice(0, 3)} small />
              {activePeople.length > 3 ? <small>+{activePeople.length - 3}</small> : null}
            </span>
          </div>;
        })}
        {tip ? <div className={styles.heatTip} ref={tipRef} role="tooltip">
          <div className={styles.tipHead}>{tipDate} · {tipDay
            ? `${t("collab.overview.updates", { count: tipDay.count })} · ${t("collab.members", { count: tipDay.userCount })}`
            : t("collab.overview.noUpdates")}</div>
          {tipDay?.top.map(({ kind, entry }, i) => <div className={styles.tipEntry} key={i}>
            <i data-kind={kind} />
            <span><b>{entry.content}</b><em>{t(activityKeys[kind])} · {people(entry.user_ids, roster).map((member) => member.name).join(" · ")}</em></span>
          </div>)}
          {tipDay && tipDay.count > tipDay.top.length
            ? <div className={styles.tipFoot}>{t("collab.overview.moreUpdates", { count: tipDay.count - tipDay.top.length })}</div> : null}
        </div> : null}
      </div> : null}
    </section>
    {activity.feed.length ? <section className={`${styles.card} ${styles.feedCard}`}>
      <div className={styles.cardHead}><h3>{t("collab.overview.activity")}</h3></div>
      {activity.feed.map(({ day, topic, activity: item, more }, i) => <div key={`${day}:${topic.id}:${item.kind}`}>
        {i === 0 || activity.feed[i - 1]?.day !== day ? <h3 className={styles.dayHeading}>
          {day === windowDays.at(-1) ? t("collab.overview.today") : calendarLabel(dates.day, day)}</h3> : null}
        <button type="button" className={styles.feedRow} onClick={() => open(topic.id, "overview")}>
          <span className={styles.feedIcon} data-kind={item.kind} aria-hidden="true">{item.kind === "rewrite" ? <Repeat2 size={14} /> : <i />}</span>
          <span className={styles.feedMain}>
            <span className={styles.feedText}>{item.entry.content}
              {item.kind === "rewrite" && more > 0 ? <em>{t("collab.overview.moreRewrites", { count: more })}</em> : null}
            </span>
            {item.previous ? <span className={styles.feedOld}>{item.previous.content}</span> : null}
            <span className={styles.feedMeta}>{[topic.topic_name, ...people(item.entry.user_ids, roster).map((member) => member.name),
              item.previous?.reason ? t("collab.overview.because", { reason: item.previous.reason }) : ""].filter(Boolean).join(" · ")}</span>
          </span>
          <time dateTime={item.entry.time}>{dateLabel(dates.time, item.entry.time)}</time>
        </button>
      </div>)}
    </section> : null}
  </div>;
}

function AllTopics({ cache, projectId, reader, page, setPage, query, onQueryChange, roster, onOpen }: {
  cache: BoardCache; projectId: string; reader: ProjectMemoryReader; page: number; setPage: (page: number) => void;
  query: string; onQueryChange: (query: string) => void; roster: Members; onOpen: (id: string) => void;
}) {
  const { t } = useTranslation();
  const dates = useDates();
  const read = useMemo(() => (signal: AbortSignal) => refreshAllTopics(cache, reader).catch((error) => {
    if (!signal.aborted && !cache.controller.signal.aborted && lostProjectAccess(error)) removeCollabProject(projectId);
    throw error;
  }), [cache, projectId, reader]);
  const result = useRead(read);
  const data = result.data ?? readAllTopicsCache(cache);
  const keyword = query.trim().toLowerCase();
  const topics = useMemo(() => {
    const all = data?.topics ?? [];
    if (!keyword) return all;
    return all.filter((topic) => topic.topic_name.toLowerCase().includes(keyword) ||
      people(topic.userIds, roster).some(({ name }) => name.toLowerCase().includes(keyword)));
  }, [data, keyword, roster]);
  // On the first page the featured topic occupies its own row above the regular cards.
  const featuredCount = keyword ? 0 : 1;
  const pages = Math.max(1, Math.ceil((topics.length - featuredCount) / MEMORY_TOPIC_PAGE_SIZE));
  const currentPage = Math.min(page, pages);
  const start = currentPage === 1 ? 0 : (currentPage - 1) * MEMORY_TOPIC_PAGE_SIZE + featuredCount;
  const visible = topics.slice(start, currentPage * MEMORY_TOPIC_PAGE_SIZE + featuredCount);
  const searchLabel = t("collab.overview.searchPlaceholder");
  return <section>
    <div className={`${styles.cardHead} ${styles.allHead}`}>
      <h3>{t("collab.overview.all")}</h3>
      {data?.spaceBound !== false ? <label className={boardStyles.searchBox}>
        <Search size={14} aria-hidden="true" className={boardStyles.searchIcon} />
        <input type="search" value={query} placeholder={searchLabel} aria-label={searchLabel}
          onChange={(event) => onQueryChange(event.target.value)}
          onKeyDown={(event) => { if (event.key === "Escape") onQueryChange(""); }} />
      </label> : null}
    </div>
    {!data ? <LoadState failed={result.failed} retry={result.retry} /> : !data.spaceBound
      ? <div className={styles.empty}><strong>{t("collab.overview.unboundTitle")}</strong>{t("collab.overview.unbound")}</div>
      : <>
      <div className={styles.items}>{visible.map((topic, i) => {
        const featured = featuredCount > 0 && currentPage === 1 && i === 0;
        return <button type="button" key={topic.id} className={styles.topicCard} data-featured={featured || undefined} onClick={() => onOpen(topic.id)}>
          {featured ? <span className={styles.eyebrow}>{t("collab.overview.recentlyUpdated")}</span> : null}
          <strong>{topic.topic_name}</strong>
          {topic.topic_summary ? <span className={styles.sum}>{topic.topic_summary}</span> : null}
          {topic.latestProgress !== undefined ? <span className={styles.latest}><i className={styles.pulse} /><span>{topic.latestProgress}</span></span> : null}
          <span className={styles.cardFoot}><Avatars members={people(topic.userIds, roster).slice(0, 3)} small />
            <time dateTime={topic.update_time}>{dateLabel(dates.day, topic.update_time)}</time></span>
        </button>;
      })}</div>
      {!topics.length ? <p className={styles.quiet} role="status">
        {t(keyword ? "collab.overview.searchEmpty" : "collab.overview.emptyTitle")}
      </p> : null}
      {pages > 1 ? <div className={styles.pagination}>
        <Button size="sm" variant="ghost" disabled={currentPage <= 1} onClick={() => setPage(currentPage - 1)}>{t("collab.overview.previous")}</Button>
        <Button size="sm" variant="ghost" disabled={currentPage >= pages} onClick={() => setPage(currentPage + 1)}>{t("collab.overview.next")}</Button>
      </div> : null}
    </>}
  </section>;
}

const sourceConversation = (source: MemorySource) => source.conversation_key?.trim() || source.conversation_id?.trim();
// The cloud also cites tool output; only what a person said can name a source or be read as an excerpt.
const sourceQuote = (source: MemorySource) => {
  if (source.role && source.role !== "user" && source.role !== "assistant") return "";
  const text = source.quote?.trim() || source.content?.trim();
  return text && !isToolOutput(text) ? text : "";
};

function entrySources(entry: MemoryEntry) {
  const sources = entry.sources?.length ? [...entry.sources] : entry.source ? [entry.source] : [];
  if (entry.change_source) sources.push(entry.change_source);
  if (!sources.length && sourceConversation(entry)) sources.push(entry);
  const seen = new Set<string>();
  return sources.filter((source) => {
    const conversation = sourceConversation(source);
    const quote = sourceQuote(source);
    if (!conversation && !quote) return false;
    const key = JSON.stringify([conversation, source.message_id, quote]);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

const plainExcerpt = (text: string) => text.replace(/[*`]/gu, "").replace(/\s+/gu, " ").trim();

/** What each source conversation contributed: the entries citing it, with the latest excerpt a person said and its date. */
function citationIndex(topic: MemoryTopic) {
  const index = new Map<string, { quote?: string; time?: string }>();
  for (const entry of [...topic.decisions, ...topic.experiences]) {
    for (const source of entrySources(entry)) {
      const conversation = sourceConversation(source);
      if (!conversation) continue;
      const current = index.get(conversation);
      const time = source.chat_time?.trim() || entry.time;
      const quote = sourceQuote(source);
      const latest = quote && (!current?.time || Date.parse(time) >= Date.parse(current.time));
      index.set(conversation, { quote: latest ? quote : current?.quote, time: latest ? time : current?.time });
    }
  }
  return index;
}

type SourceConversation = { conversation: string; title: string; references: SourceReference[] };
type SourceSelection = { trigger: HTMLButtonElement } & (
  { kind: "quotes"; sources: MemorySource[] } | {
    kind: "conversation"; conversations: SourceConversation[]; conversationIndex: number; referenceIndex: number;
  }
);

function TopicDetail({ id, reader, roster, initialTopic, canDelete, onDeleted }: {
  id: string; reader: ProjectMemoryReader; roster: Members; initialTopic?: MemoryTopic;
  canDelete: boolean; onDeleted: () => void;
}) {
  const { t } = useTranslation();
  const dates = useDates();
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [selectedSource, setSelectedSource] = useState<SourceSelection | null>(null);
  const [entriesPanel, setEntriesPanel] = useState<EntryKind | null>(null);
  const [descriptionOpen, setDescriptionOpen] = useState(false);
  // Experience cards keep the problem, approach and pitfall visible; the rest unfolds on demand.
  const [openDetails, setOpenDetails] = useState<Set<string>>(() => new Set());
  const [openSteps, setOpenSteps] = useState<Set<string>>(() => new Set());
  const toggleKey = (setter: typeof setOpenDetails, key: string) => setter((before) => {
    const next = new Set(before);
    if (next.has(key)) next.delete(key); else next.add(key);
    return next;
  });
  const entriesTrigger = useRef<HTMLButtonElement | null>(null);
  const read = useMemo(() => (signal: AbortSignal) => initialTopic ? Promise.resolve(initialTopic) : reader.detail(id, signal), [reader, id, initialTopic]);
  const result = useRead(read);
  const topic = initialTopic ?? result.data;
  if (!topic) return <LoadState failed={result.failed} retry={result.retry} />;
  const contributors = topicPeople(topic, roster);
  const sources = new Map<string, MemorySource>();
  for (const source of topic.sources) {
    const conversation = sourceConversation(source);
    if (conversation && (!sources.has(conversation) || source.source_title?.trim())) sources.set(conversation, source);
  }
  const cited = citationIndex(topic);
  // A source that matches a board task is named by the task; otherwise the latest excerpt it contributed names it.
  const summary = (source: MemorySource) => {
    const conversation = sourceConversation(source);
    const peer = conversation ? sources.get(conversation) : undefined;
    const task = source.source_title?.trim() || peer?.source_title?.trim();
    const citation = conversation ? cited.get(conversation) : undefined;
    const time = task ? source.source_last_active_at?.trim() || peer?.source_last_active_at?.trim() : citation?.time;
    return { title: task || (citation?.quote ? plainExcerpt(citation.quote) : t("collab.overview.sourceConversation")), time };
  };
  const referenceOf = (source: MemorySource) => {
    if (source.role && !["user", "assistant", "tool"].includes(source.role)) return;
    const quote = source.quote?.trim() || source.content?.trim();
    const messageId = source.message_id?.trim();
    return quote || messageId ? { quote, messageId, role: source.role ?? undefined } : undefined;
  };
  const openSourceConversations = (conversations: SourceConversation[], trigger: HTMLButtonElement) => {
    setSelectedSource({ kind: "conversation", conversations, trigger, conversationIndex: 0, referenceIndex: 0 });
  };
  const openEntrySource = (entrySources: MemorySource[], trigger: HTMLButtonElement) => {
    const conversations = new Map<string, SourceConversation>();
    for (const source of entrySources) {
      const conversation = sourceConversation(source);
      if (!conversation) continue;
      const reference = referenceOf(source);
      const existing = conversations.get(conversation);
      if (!existing) conversations.set(conversation, { conversation, title: summary(source).title, references: reference ? [reference] : [] });
      else if (reference) existing.references.push(reference);
    }
    if (conversations.size) openSourceConversations([...conversations.values()], trigger);
    else setSelectedSource({ kind: "quotes", sources: entrySources, trigger });
  };
  const activeConversation = selectedSource?.kind === "conversation"
    ? selectedSource.conversations[selectedSource.conversationIndex] : undefined;
  const entrySourceButton = (entry: MemoryEntry) => {
    const sources = entrySources(entry);
    return sources.length ? <button type="button" className={styles.entrySource}
      onClickCapture={(event) => event.preventDefault()}
      onClick={(event) => {
        // The link sits inside the decision card, which is the summary of its history: opening a source must not fold it.
        event.stopPropagation();
        openEntrySource(sources, event.currentTarget);
      }}>
      <Link2 size={13} aria-hidden="true" />{t("collab.overview.viewSource")}
    </button> : null;
  };
  const closeSource = () => {
    setSelectedSource(null);
    if (selectedSource?.trigger.isConnected) selectedSource.trigger.focus({ preventScroll: true });
  };
  const openEntries = (kind: EntryKind, trigger: HTMLButtonElement) => {
    entriesTrigger.current = trigger;
    setEntriesPanel(kind);
  };
  const closeEntries = () => {
    setEntriesPanel(null);
    if (entriesTrigger.current?.isConnected) entriesTrigger.current.focus({ preventScroll: true });
  };
  const meta = (entry: MemoryEntry) => [dateLabel(dates.day, entry.time), ...people(entry.user_ids, roster).map((member) => member.name)].filter(Boolean).join(" · ");
  const decision = (entry: MemoryTopic["decisions"][number]) => {
    const { conflicts, history } = entry;
    const section = (items: MemoryEntry[], label: string, showReason: boolean) => (
      <details>
        <summary className={styles.dToggle}>{label}<ChevronDown size={13} /></summary>
        <div className={styles.historyList}>
          {[...items].sort(newestFirst).map((item, i) => (
            <div className={styles.historyItem} key={item.id || i}>
              {showReason && item.reason ? <span className={styles.why}><b>{t("collab.overview.reason")}</b><InlineText text={item.reason} /></span> : null}
              <p><InlineText text={item.content} /></p>
              <div className={styles.entryMeta}><small>{meta(item)}</small>{entrySourceButton(item)}</div>
            </div>
          ))}
        </div>
      </details>
    );
    return <div className={styles.decision} key={entry.id || entry.content}>
      {entry.subject && <div className={styles.decisionSubject}>
        <span>{t("collab.overview.decisionSubject")}</span>
        <strong>{entry.subject}</strong>
      </div>}
      <p><InlineText text={entry.content} /></p>
      <div className={styles.dMeta}><span>{meta(entry)}</span>{entrySourceButton(entry)}</div>
      {conflicts.length || history.length ? <div className={styles.decisionActions}>
        {conflicts.length ? section(conflicts, t("collab.overview.conflicts", { count: conflicts.length }), false) : null}
        {history.length ? section(history, t("collab.overview.history", { count: history.length }), true) : null}
      </div> : null}
    </div>;
  };
  const STEP_PREVIEW = 3;
  const experience = (entry: MemoryExperience) => {
    const key = entry.id || entry.content;
    const card = entry.card;
    const task = card?.task || entry.task_intent.trim();
    // A card sometimes writes a whole summary into task; only a short one reads as a heading.
    const title = task && task.length <= 48 && !/[。！？\n]/u.test(task) ? task : "";
    const steps = card?.method ? parseSteps(card.method) : null;
    const stepsOpen = openSteps.has(key);
    const shownSteps = steps && !stepsOpen ? steps.slice(0, STEP_PREVIEW) : steps;
    const primary: ReactNode[] = [];
    const detail: ReactNode[] = [];
    const fact = (list: ReactNode[], id: string, label: string, content: ReactNode) => list.push(
      <div className={styles.fact} data-fact={id} key={id}><dt>{label}</dt><dd>{content}</dd></div>);
    if (task && !title) fact(primary, "task", t("collab.overview.expTask"), <InlineText text={task} />);
    if (card) {
      if (card.problem) fact(primary, "problem", t("collab.overview.expProblem"), <InlineText text={card.problem} />);
      if (card.method) fact(primary, "method", t("collab.overview.expMethod"), steps ? <>
        <ol className={styles.steps}>{shownSteps!.map((step, i) => <li key={i}><span><InlineText text={step} /></span></li>)}</ol>
        {steps.length > STEP_PREVIEW ? <button type="button" className={styles.expMore} aria-expanded={stepsOpen}
          onClick={() => toggleKey(setOpenSteps, key)}>
          {t(stepsOpen ? "collab.overview.lessSteps" : "collab.overview.moreSteps", { count: steps.length - STEP_PREVIEW })}
          <ChevronDown size={12} aria-hidden="true" />
        </button> : null}
      </> : <InlineText text={card.method} />);
      if (card.failed) fact(primary, "failed", t("collab.overview.pitfall"),
        <span className={styles.expFailed}><InlineText text={card.failed} /></span>);
      if (card.conditions) fact(detail, "conditions", t("collab.overview.expConditions"), <InlineText text={card.conditions} />);
      if (card.why) fact(detail, "why", t("collab.overview.expWhy"), <InlineText text={card.why} />);
      if (card.validation) fact(detail, "validation", t("collab.overview.expValidation"), <InlineText text={card.validation} />);
      if (card.anchors.length) fact(detail, "anchors", t("collab.overview.expFiles"), <span className={styles.anchors}>
        {card.anchors.map((anchor, i) => <code key={`${anchor}:${i}`}>{anchor}</code>)}</span>);
    }
    const detailsOpen = openDetails.has(key);
    // Older records have no card: the cloud writes the pitfall note behind this marker inside the text.
    const pitfall = entry.content.search(/踩坑：/u);
    const fallback = pitfall < 0 ? <p><InlineText text={entry.content} /></p> : <>
      <p><InlineText text={entry.content.slice(0, pitfall).trim()} /></p>
      <span className={styles.expFailed}><b>{t("collab.overview.pitfall")}</b><InlineText text={entry.content.slice(pitfall + 3).trim()} /></span>
    </>;
    return <div className={styles.expCard} key={key} data-detail-open={detailsOpen || undefined}>
      {title ? <div className={styles.expHead}>
        <h4><InlineText text={title} /></h4>
        {entry.exp_status === "verified" ? <span className={styles.expBadge} data-status="verified">{t("collab.overview.verified")}</span>
          : entry.exp_status === "failed_attempt" ? <span className={styles.expBadge} data-status="failed">{t("collab.overview.failedAttempt")}</span> : null}
      </div> : null}
      {primary.length ? <dl className={styles.facts}>{primary}</dl> : null}
      {!primary.length && !detail.length ? <div className={styles.expText}>{fallback}</div> : null}
      {detail.length && detailsOpen ? <dl className={`${styles.facts} ${styles.expDetail}`}>{detail}</dl> : null}
      <span className={styles.dMeta}><span>{meta(entry)}</span>{entrySourceButton(entry)}
        {detail.length ? <button type="button" className={styles.expMore} aria-expanded={detailsOpen}
          onClick={() => toggleKey(setOpenDetails, key)}>
          {t(detailsOpen ? "collab.overview.lessDetail" : "collab.overview.moreDetail")}
          <ChevronDown size={12} aria-hidden="true" />
        </button> : null}
      </span>
    </div>;
  };
  const timeline = (entry: MemoryEntry) => {
    const at = dateLabel(dates.time, entry.time);
    const owners = people(entry.user_ids, roster).map((member) => member.name).join(" · ");
    return <li key={entry.id || entry.content}>
      <span className={styles.dot} />
      <div className={styles.tlMeta}>
        {at ? <time dateTime={entry.time}>{at}</time> : null}
        {owners ? <span>{owners}</span> : null}
        {entrySourceButton(entry)}
      </div>
      <p><InlineText text={entry.content} /></p>
    </li>;
  };
  const entriesOf = (kind: EntryKind) => kind === "decision" ? topic.decisions : kind === "experience" ? topic.experiences : topic.timeline;
  const renderEntry = (kind: EntryKind, entry: MemoryEntry) => kind === "decision" ? decision(entry as MemoryTopic["decisions"][number])
    : kind === "experience" ? experience(entry as MemoryExperience) : timeline(entry);
  const remove = async () => {
    if (deleting) return;
    setDeleting(true);
    setDeleteError(null);
    const codeOf = (value: unknown) => typeof value === "object" && value !== null && "code" in value
      ? (value as { code?: unknown }).code : undefined;
    try {
      await reader.removeTopic(id);
      setConfirmDelete(false);
      onDeleted();
    } catch (error) {
      const code = codeOf(error);
      if (code === "not_found") {
        // A 404 can also mean the gateway does not expose the endpoint yet, so confirm the topic is really gone.
        let gone = false;
        try {
          await reader.detail(id, new AbortController().signal);
        } catch (verify) {
          gone = codeOf(verify) === "not_found";
        }
        if (gone) {
          setConfirmDelete(false);
          onDeleted();
          return;
        }
      }
      setDeleteError(code === "forbidden" ? t("collab.overview.deleteForbidden")
        : code === "conflict" ? t("collab.overview.deleteBusy")
        : t("collab.overview.deleteFailed"));
    } finally {
      setDeleting(false);
    }
  };
  return <article className={styles.detail}>
    <header className={styles.hero}>
      <div className={styles.heroHead}>
        <h2>{topic.topic_name}</h2>
        {canDelete ? <button type="button" className={styles.deleteTopic}
          onClick={() => { setDeleteError(null); setConfirmDelete(true); }}>
          <Trash2 size={14} aria-hidden="true" />{t("collab.overview.deleteTopic")}
        </button> : null}
      </div>
      {topic.topic_summary ? <p className={styles.lede}>{topic.topic_summary}</p> : null}
      {contributors.length ? <div className={styles.contributors}><Avatars members={contributors.slice(0, 8)} small />
        <span>{contributors.map((member) => member.name).join(" · ")}</span></div> : null}
    </header>
    {topic.topic_description.trim() ? (() => {
      const description = topic.topic_description.trim();
      const long = description.length > 240;
      return <section className={styles.now}>
        <div className={styles.nowHead}>{t("collab.overview.current")}<time dateTime={topic.update_time}>{t("collab.overview.updatedAt", { date: dateLabel(dates.day, topic.update_time) })}</time></div>
        {long && !descriptionOpen
          ? <p className={styles.nowClamped}><InlineText text={description} /></p>
          : <div className={styles.nowBody}>{proseParagraphs(description).map((paragraph, i) => <p key={i}><InlineText text={paragraph} /></p>)}</div>}
        {long ? <button type="button" className={styles.nowMore} aria-expanded={descriptionOpen} onClick={() => setDescriptionOpen((open) => !open)}>
          {t(descriptionOpen ? "collab.overview.collapse" : "collab.overview.expand")}<ChevronDown size={13} aria-hidden="true" />
        </button> : null}
      </section>;
    })() : null}
    <div className={styles.cols}>
      <div>
        <EntrySection kind="decision" entries={topic.decisions} render={decision} onShowAll={(trigger) => openEntries("decision", trigger)} />
        <EntrySection kind="experience" entries={topic.experiences} render={experience} onShowAll={(trigger) => openEntries("experience", trigger)} />
      </div>
      <aside className={styles.rail}>
        <EntrySection kind="progress" entries={topic.timeline} render={timeline} onShowAll={(trigger) => openEntries("progress", trigger)} />
        {sources.size ? <section>
          <h3 className={styles.secTitle}>{t("collab.overview.sources")}</h3>
          {[...sources].map(([conversation, source]) => {
            const { title, time } = summary(source);
            const owners = people([source.user_id ?? []].flat(), roster);
            const detail = [owners.map((member) => member.name).join(" · "), time ? dateLabel(dates.day, time) : ""]
              .filter(Boolean).join(" · ");
            return <button type="button" key={conversation} className={styles.source}
              onClick={(event) => openSourceConversations([{ conversation, title, references: [] }], event.currentTarget)}>
              {owners.length ? <Avatars members={owners.slice(0, 1)} small /> : null}
              <span className={styles.sourceText}><b>{title}</b>
                {detail ? <span>{detail}</span> : null}</span>
              <ChevronRight size={14} aria-hidden="true" />
            </button>;
          })}
        </section> : null}
      </aside>
    </div>
    {entriesPanel ? <EntriesReader key={entriesPanel} kind={entriesPanel} topicName={topic.topic_name} entries={entriesOf(entriesPanel)}
      render={(entry) => renderEntry(entriesPanel, entry)} onClose={closeEntries} suspended={!!selectedSource} /> : null}
    {selectedSource?.kind === "conversation" && activeConversation ? <SourceMessages key={activeConversation.conversation} reader={reader}
      conversation={activeConversation.conversation} title={activeConversation.title}
      reference={activeConversation.references[selectedSource.referenceIndex]}
      position={selectedSource.conversations.length > 1 ? {
        index: selectedSource.conversationIndex, count: selectedSource.conversations.length,
        onChange: (conversationIndex) => setSelectedSource({ ...selectedSource, conversationIndex, referenceIndex: 0 })
      } : undefined}
      citationPosition={activeConversation.references.length > 1 ? {
        index: selectedSource.referenceIndex, count: activeConversation.references.length,
        onChange: (referenceIndex) => setSelectedSource({ ...selectedSource, referenceIndex })
      } : undefined}
      onClose={closeSource} /> : null}
    {selectedSource?.kind === "quotes" ? <CollabSourceReader title={t("collab.overview.entrySources")} onClose={closeSource}>
      {selectedSource.sources.map((source, index) => {
        const quote = sourceQuote(source);
        return quote ? <div className={styles.evidence} key={`${source.message_id ?? "excerpt"}:${index}`}><blockquote>{quote}</blockquote></div> : null;
      })}
    </CollabSourceReader> : null}
    <ConfirmDialog
      open={confirmDelete}
      title={t("collab.overview.deleteTitle")}
      message={t("collab.overview.deleteMessage", {
        name: topic.topic_name,
        decisions: String(topic.decisions.length),
        experiences: String(topic.experiences.length),
        timeline: String(topic.timeline.length)
      })}
      cancelLabel={t("collab.cancel")}
      confirmLabel={deleting ? t("collab.overview.deleting") : t("collab.overview.deleteTopic")}
      confirmVariant="danger"
      confirmDisabled={deleting}
      icon={null}
      error={deleteError ?? undefined}
      onCancel={() => { if (!deleting) { setConfirmDelete(false); setDeleteError(null); } }}
      onConfirm={() => void remove()}
    />
  </article>;
}

type SourcePosition = { index: number; count: number; onChange: (index: number) => void };

function SourceMessages({ reader, conversation, title, reference, position, citationPosition, onClose }: {
  reader: ProjectMemoryReader;
  conversation: string;
  title: string;
  reference?: SourceReference;
  position?: SourcePosition;
  citationPosition?: SourcePosition;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const read = useMemo(() => (signal: AbortSignal) => reader.messages(conversation, signal), [reader, conversation]);
  const { data, failed, retry } = useRead(read);
  const fallbackQuote = reference?.role !== "tool" && reference?.quote && !isToolOutput(reference.quote) ? reference.quote : "";
  // A conversation with no task and no excerpt is named by its earliest question once the messages are in.
  const named = data && title === t("collab.overview.sourceConversation")
    ? firstQuestion(data, t("collab.overview.sourceRedactedLink")) || title
    : title;
  const actions = position ? <span className={styles.sourceSwitch}>
    <button type="button" className={boardStyles.readerAction} aria-label={t("collab.overview.previousSource")}
      disabled={position.index === 0} onClick={() => position.onChange(position.index - 1)}><ChevronLeft size={16} aria-hidden="true" /></button>
    <span>{t("collab.overview.sourcePosition", { index: position.index + 1, count: position.count })}</span>
    <button type="button" className={boardStyles.readerAction} aria-label={t("collab.overview.nextSource")}
      disabled={position.index === position.count - 1} onClick={() => position.onChange(position.index + 1)}><ChevronRight size={16} aria-hidden="true" /></button>
  </span> : null;
  const stepCitation = (step: number) => {
    if (!citationPosition) return;
    const index = citationPosition.index + step;
    if (index >= 0 && index < citationPosition.count) citationPosition.onChange(index);
  };
  const navigation = citationPosition ? <div className={styles.citationBar}>
    <div className={styles.citationPosition}>
      <span className={styles.citationIcon}><Quote size={14} aria-hidden="true" /></span>
      <span aria-live="polite">{t("collab.overview.citationPosition", { index: citationPosition.index + 1, count: citationPosition.count })}</span>
    </div>
    <div className={styles.citationActions} role="group" aria-label={t("collab.overview.citationNavigation")}
      onKeyDown={(event) => {
        if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
        event.preventDefault();
        stepCitation(event.key === "ArrowLeft" ? -1 : 1);
      }}>
      <button type="button" className={boardStyles.readerAction} aria-label={t("collab.overview.previousCitation")}
        title={t("collab.overview.previousCitation")} aria-disabled={citationPosition.index === 0} onClick={() => stepCitation(-1)}>
        <ChevronLeft size={16} aria-hidden="true" />
      </button>
      <button type="button" className={boardStyles.readerAction} aria-label={t("collab.overview.nextCitation")}
        title={t("collab.overview.nextCitation")} aria-disabled={citationPosition.index === citationPosition.count - 1} onClick={() => stepCitation(1)}>
        <ChevronRight size={16} aria-hidden="true" />
      </button>
    </div>
  </div> : null;
  return <CollabSourceConversation title={named} subtitle={reference || position || citationPosition ? t("collab.overview.entrySources") : undefined}
    actions={actions} navigation={navigation} onClose={onClose} messages={data} reference={reference} fallback={<>
      {fallbackQuote ? <div className={styles.evidence}><blockquote>{fallbackQuote}</blockquote></div> : null}
      {failed ? <div className={styles.sourceState} role="alert">
        {t("collab.overview.sourceFailed")}
        <Button size="sm" variant="ghost" onClick={retry}>{t("collab.retry")}</Button>
      </div> : <p className={styles.sourceNote} role="status">{data ? t("collab.overview.sourceEmpty") : t("collab.loading")}</p>}
    </>} />;
}

function TimelineList<T extends MemoryEntry>({ entries, render }: { entries: readonly T[]; render: (entry: T) => ReactNode }) {
  const { t } = useTranslation();
  const dates = useDates();
  const groups: { day: string; entries: T[] }[] = [];
  for (const entry of entries) {
    const at = Date.parse(entry.time);
    const day = Number.isFinite(at) ? activityDay(new Date(at)) : "";
    const last = groups.at(-1);
    if (last && last.day === day) last.entries.push(entry);
    else groups.push({ day, entries: [entry] });
  }
  return <div className={styles.timeline}>
    {groups.map((group, index) => <section className={styles.tlGroup} key={`${group.day}:${index}`}>
      {group.day ? <h4 className={styles.tlDay}>
        {group.day === activityDay(new Date()) ? t("collab.overview.today") : calendarLabel(dates.day, group.day)}
      </h4> : null}
      <ol>{group.entries.map(render)}</ol>
    </section>)}
  </div>;
}

function EntrySection<T extends MemoryEntry>({ kind, entries, render, onShowAll }: {
  kind: EntryKind; entries: T[]; render: (entry: T) => ReactNode; onShowAll: (trigger: HTMLButtonElement) => void;
}) {
  const { t } = useTranslation();
  const ordered = useMemo(() => [...entries].sort(newestFirst), [entries]);
  const limit = ENTRY_PREVIEW[kind];
  if (!entries.length) return null;
  return <section>
    <h3 className={styles.secTitle}>{t(entryLabelKey(kind))} <small>{entries.length}</small></h3>
    {kind === "progress"
      ? <TimelineList entries={ordered.slice(0, limit)} render={render} />
      : ordered.slice(0, limit).map(render)}
    {entries.length > limit ? <button type="button" className={styles.entryMore} onClick={(event) => onShowAll(event.currentTarget)}>
      {t("collab.overview.viewAllCount", { count: entries.length })}<ChevronRight size={12} />
    </button> : null}
  </section>;
}

/** All entries of one kind in the side panel: the same rows as the page, 20 at a time. */
function EntriesReader({ kind, topicName, entries, render, onClose, suspended }: {
  kind: EntryKind; topicName: string; entries: readonly MemoryEntry[]; render: (entry: MemoryEntry) => ReactNode;
  onClose: () => void; suspended: boolean;
}) {
  const { t } = useTranslation();
  const [limit, setLimit] = useState(ENTRY_PAGE_SIZE);
  const ordered = useMemo(() => [...entries].sort(newestFirst), [entries]);
  const shown = ordered.slice(0, limit);
  return <CollabSourceReader title={t("collab.overview.entryPanelTitle", { label: t(entryLabelKey(kind)), count: entries.length })}
    subtitle={topicName} onClose={onClose} suspended={suspended} footerClassName={styles.entryFooter}
    footer={<>
      <span>{t("collab.overview.shownCount", { shown: shown.length, total: entries.length })}</span>
      {shown.length < entries.length ? <button type="button" className={styles.entryLoadMore} onClick={() => setLimit(limit + ENTRY_PAGE_SIZE)}>
        {t("collab.overview.loadMore")}<ChevronDown size={12} aria-hidden="true" />
      </button> : null}
    </>}>
    <div className={styles.entryList}>
      {kind === "progress" ? <TimelineList entries={shown} render={render} /> : shown.map(render)}
    </div>
  </CollabSourceReader>;
}
