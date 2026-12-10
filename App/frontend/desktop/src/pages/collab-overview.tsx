import type { RuntimeConfig } from "@memmy/local-api-contracts";
import { ArrowLeft, ChevronDown, ChevronRight, Repeat2 } from "lucide-react";
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { createProjectMemoryReader, MEMORY_TOPIC_PAGE_SIZE, type MemoryEntry, type MemoryTopic, type MemoryTopicPreview, type ProjectMemoryReader } from "../api/project-memory-reader.js";
import { Button } from "../components/button.js";
import { useTranslation } from "../i18n/use-translation.js";
import { memberColor } from "./collab-member-color.js";
import { activityDay, activityDays, loadOverview, newestFirst, overviewActivity, type ActivityKind } from "./collab-overview-data.js";
import styles from "./collab-overview.module.css";
import boardStyles from "./collab-page.module.css";

interface Member { userId: string; name: string }
type Members = ReadonlyMap<string, Member>;
type View = { kind: "overview" } | { kind: "all" } | { kind: "detail"; id: string; from: "overview" | "all" };
const activityKeys = {
  decision: "collab.overview.decisions", rewrite: "collab.overview.rewrite", experience: "collab.overview.experiences", progress: "collab.overview.progress"
} as const;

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

export function CollabOverview({ config, project, members, onSource }: {
  config: RuntimeConfig;
  project: { id: string; createdAt: string | null };
  members: readonly Member[];
  onSource: (id: string) => void;
}) {
  const { t } = useTranslation();
  const dates = useDates();
  const reader = useMemo(() => createProjectMemoryReader(config, project.id), [config, project.id]);
  const [now] = useState(() => new Date());
  const { createdDay, windowDays, days: defaultDays } = useMemo(() => activityDays(now, project.createdAt), [now, project.createdAt]);
  const read = useMemo(() => (signal: AbortSignal) => loadOverview(reader, windowDays[0]!, signal), [reader, windowDays]);
  const result = useRead(read);
  const activity = useMemo(() => overviewActivity(result.data?.topics ?? [], windowDays), [result.data, windowDays]);
  // Imported activity can predate the project; keep its original day without expanding an otherwise short calendar.
  const { firstActiveDay } = activity;
  const days = firstActiveDay && firstActiveDay < defaultDays[0]!
    ? windowDays.filter((day) => day >= firstActiveDay) : defaultDays;
  const roster = useMemo(() => new Map(members.map((member) => [member.userId, member])), [members]);
  const [view, setView] = useState<View>({ kind: "overview" });
  const [allPage, setAllPage] = useState(1);
  const [tip, setTip] = useState<{ lane: string; day: string } | null>(null);
  const boardRef = useRef<HTMLDivElement>(null);
  const tipRef = useRef<HTMLDivElement>(null);
  const open = (id: string, from: "overview" | "all") => setView({ kind: "detail", id, from });
  const back = (kind: "overview" | "all") => <button className={styles.back} type="button" onClick={() => setView({ kind })}>
    <ArrowLeft size={14} />{t(kind === "all" ? "collab.overview.all" : "collab.tab.overview")}</button>;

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
    <AllTopics reader={reader} page={allPage} setPage={setAllPage} roster={roster} onOpen={(id) => open(id, "all")} />
  </div>;
  if (view.kind === "detail") return <div className={styles.overview}>{back(view.from)}
    <TopicDetail key={view.id} id={view.id} reader={reader} roster={roster} onSource={onSource} />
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
        {result.data?.total ? <button type="button" className={styles.more} onClick={() => { setAllPage(1); setView({ kind: "all" }); }}>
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
        style={{ "--days": days.length, "--heat": `${days.length * 12 - 2}px` } as CSSProperties}
        onMouseLeave={() => setTip(null)} onBlurCapture={() => setTip(null)}>
        <div className={styles.axis} aria-hidden="true"><span />
          <div className={styles.ticks}>{days.map((day, i) => {
            const remaining = days.length - 1 - i;
            return remaining % (days.length <= 10 ? 3 : 7) === 0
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
              const before = day < createdDay;
              const shared = {
                className: styles.cell, "data-cell": `${lane.topic.id}|${day}`, "data-today": i === days.length - 1 || undefined,
                onMouseEnter: () => setTip({ lane: lane.topic.id, day }), onFocus: () => setTip({ lane: lane.topic.id, day })
              };
              return <span className={styles.cellWrap} key={day}>
                {count ? <button type="button" {...shared} data-level={activity.level(count)}
                  aria-label={`${lane.topic.topic_name} · ${calendarLabel(dates.day, day)} · ${t("collab.overview.updates", { count })}`}
                  onClick={() => open(lane.topic.id, "overview")} />
                  : <span {...shared} data-before={before || undefined} aria-hidden="true" />}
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
            : t(tip.day < createdDay ? "collab.overview.beforeCreation" : "collab.overview.noUpdates")}</div>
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
          {day === activityDay(now) ? t("collab.overview.today") : calendarLabel(dates.day, day)}</h3> : null}
        <button type="button" className={styles.feedRow} onClick={() => open(topic.id, "overview")}>
          <span className={styles.feedIcon} data-kind={item.kind} aria-hidden="true">{item.kind === "rewrite" ? <Repeat2 size={14} /> : <i />}</span>
          <span className={styles.feedMain}>
            <span className={styles.feedText}>{item.entry.content}
              {more > 0 ? <em>{t(item.kind === "rewrite" ? "collab.overview.moreRewrites" : "collab.overview.moreProgress", { count: more })}</em> : null}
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

function AllTopics({ reader, page, setPage, roster, onOpen }: {
  reader: ProjectMemoryReader; page: number; setPage: (page: number) => void; roster: Members; onOpen: (id: string) => void;
}) {
  const { t } = useTranslation();
  const dates = useDates();
  const read = useMemo(() => (signal: AbortSignal) => reader.list(page, signal), [reader, page]);
  const result = useRead(read);
  return <section>
    <div className={styles.cardHead}><h3>{t("collab.overview.all")}</h3></div>
    {!result.data ? <LoadState failed={result.failed} retry={result.retry} /> : result.data.space_bound === false
      ? <div className={styles.empty}><strong>{t("collab.overview.unboundTitle")}</strong>{t("collab.overview.unbound")}</div>
      : <>
      <div className={styles.items}>{result.data.topics.map((topic, i) => {
        const latest = [...(topic.timeline ?? [])].sort(newestFirst)[0];
        const featured = page === 1 && i === 0;
        return <button type="button" key={topic.id} className={styles.topicCard} data-featured={featured || undefined} onClick={() => onOpen(topic.id)}>
          {featured ? <span className={styles.eyebrow}>{t("collab.overview.recentlyUpdated")}</span> : null}
          <strong>{topic.topic_name}</strong>
          {topic.topic_summary ? <span className={styles.sum}>{topic.topic_summary}</span> : null}
          {latest ? <span className={styles.latest}><i className={styles.pulse} /><span>{latest.content}</span></span> : null}
          <span className={styles.cardFoot}><Avatars members={topicPeople(topic, roster).slice(0, 3)} small />
            <time dateTime={topic.update_time}>{dateLabel(dates.day, topic.update_time)}</time></span>
        </button>;
      })}</div>
      {!result.data.topics.length ? <p className={styles.quiet}>{t("collab.overview.emptyTitle")}</p> : null}
      {page > 1 || result.data.total > MEMORY_TOPIC_PAGE_SIZE ? <div className={styles.pagination}>
        <Button size="sm" variant="ghost" disabled={page <= 1} onClick={() => setPage(page - 1)}>{t("collab.overview.previous")}</Button>
        <Button size="sm" variant="ghost" disabled={page * MEMORY_TOPIC_PAGE_SIZE >= result.data.total} onClick={() => setPage(page + 1)}>{t("collab.overview.next")}</Button>
      </div> : null}
    </>}
  </section>;
}

function TopicDetail({ id, reader, roster, onSource }: { id: string; reader: ProjectMemoryReader; roster: Members; onSource: (id: string) => void }) {
  const { t } = useTranslation();
  const dates = useDates();
  const read = useMemo(() => (signal: AbortSignal) => reader.detail(id, signal), [reader, id]);
  const result = useRead(read);
  const topic = result.data;
  if (!topic) return <LoadState failed={result.failed} retry={result.retry} />;
  const contributors = topicPeople(topic, roster);
  const sources = [...new Map(topic.sources.flatMap((source) => source.source_session_id && source.source_title
    ? [[source.source_session_id, { title: source.source_title,
      users: Array.isArray(source.user_id) ? source.user_id : source.user_id ? [source.user_id] : [] }] as const] : [])).entries()];
  const meta = (entry: MemoryEntry) => [dateLabel(dates.day, entry.time), ...people(entry.user_ids, roster).map((member) => member.name)].filter(Boolean).join(" · ");
  const decision = (entry: MemoryTopic["decisions"][number]) => {
    const card = <><p>{entry.content}</p>
      <span className={styles.dMeta}><span>{meta(entry)}</span>
        {entry.history.length ? <span className={styles.dToggle}>{t("collab.overview.history", { count: entry.history.length })}<ChevronDown size={13} /></span> : null}
      </span></>;
    return <div key={entry.id || entry.content}>
      {entry.history.length ? <details className={styles.decision} data-history>
        <summary className={styles.dCard}>{card}</summary>
        <div className={styles.historyList}>{[...entry.history].sort(newestFirst).map((old, i) => <div className={styles.historyItem} key={old.id || i}>
          {old.reason ? <span className={styles.why}><b>{t("collab.overview.reason")}</b>{old.reason}</span> : null}
          <p>{old.content}</p><small>{meta(old)}</small>
        </div>)}</div>
      </details> : <div className={styles.decision}><div className={styles.dCard}>{card}</div></div>}
      {entry.conflicts.length ? <details className={styles.conflict}>
        <summary>{t("collab.overview.conflicts")}<ChevronDown size={13} /></summary>
        <div className={styles.historyList}>{[...entry.conflicts].sort(newestFirst).map((conflict, i) => <div className={styles.historyItem} key={conflict.id || i}>
          <p>{conflict.content}</p><small>{meta(conflict)}</small>
        </div>)}</div>
      </details> : null}
    </div>;
  };
  const experience = (entry: MemoryEntry) => {
    // The cloud writes the pitfall note behind this marker inside the experience text; it is data, not UI copy.
    const pitfall = entry.content.search(/踩坑：/u);
    return <div className={styles.exp} key={entry.id || entry.content}>
      {pitfall < 0 ? <p>{entry.content}</p> : <>
        <p>{entry.content.slice(0, pitfall).trim()}</p>
        <p className={styles.expPit}><b>{t("collab.overview.pitfall")}</b>{entry.content.slice(pitfall + 3).trim()}</p>
      </>}
      <span className={styles.dMeta}><span>{meta(entry)}</span></span>
    </div>;
  };
  const timeline = (entry: MemoryEntry) => <li key={entry.id || entry.content}>
    <span className={styles.dot} /><time dateTime={entry.time}>{meta(entry)}</time><p>{entry.content}</p>
  </li>;
  return <article className={styles.detail}>
    <header className={styles.hero}>
      <h2>{topic.topic_name}</h2>
      {topic.topic_summary ? <p className={styles.lede}>{topic.topic_summary}</p> : null}
      {contributors.length ? <div className={styles.contributors}><Avatars members={contributors.slice(0, 8)} small />
        <span>{contributors.map((member) => member.name).join(" · ")}</span></div> : null}
    </header>
    {topic.topic_description ? <section className={styles.now}>
      <div className={styles.nowHead}>{t("collab.overview.current")}<time dateTime={topic.update_time}>{t("collab.overview.updatedAt", { date: dateLabel(dates.day, topic.update_time) })}</time></div>
      <p>{topic.topic_description}</p>
    </section> : null}
    <div className={styles.cols}>
      <div>
        <EntrySection kind="decision" entries={topic.decisions} render={decision} />
        <EntrySection kind="experience" entries={topic.experiences} render={experience} />
      </div>
      <aside className={styles.rail}>
        <EntrySection kind="progress" entries={topic.timeline} render={timeline} />
        {sources.length ? <section>
          <h3 className={styles.secTitle}>{t("collab.overview.sources")}</h3>
          {sources.map(([sessionId, { title, users }]) => {
            const owners = people(users, roster);
            return <button type="button" key={sessionId} className={styles.source} onClick={() => onSource(sessionId)}>
              {owners.length ? <Avatars members={owners.slice(0, 1)} small /> : null}
              <span className={styles.sourceText}><b>{title}</b>
                {owners.length ? <span>{owners.map((member) => member.name).join(" · ")}</span> : null}</span>
              <ChevronRight size={14} aria-hidden="true" />
            </button>;
          })}
        </section> : null}
      </aside>
    </div>
  </article>;
}

function EntrySection<T extends MemoryEntry>({ kind, entries, render }: { kind: ActivityKind; entries: T[]; render: (entry: T) => ReactNode }) {
  const { t } = useTranslation();
  const [all, setAll] = useState(false);
  const ordered = useMemo(() => [...entries].sort(newestFirst), [entries]);
  const limit = kind === "progress" ? 5 : 3;
  if (!entries.length) return null;
  return <section>
    <h3 className={styles.secTitle}>{t(kind === "progress" ? "collab.overview.timeline" : activityKeys[kind])} <small>{entries.length}</small></h3>
    {kind === "progress"
      ? <ol className={styles.timeline}>{(all ? ordered : ordered.slice(0, limit)).map(render)}</ol>
      : (all ? ordered : ordered.slice(0, limit)).map(render)}
    {entries.length > limit ? <button type="button" className={styles.entryMore} aria-expanded={all} onClick={() => setAll(!all)}>
      {t(all ? "collab.overview.collapse" : "collab.overview.viewAllCount", { count: entries.length })}
      <ChevronRight size={12} style={{ transform: all ? "rotate(90deg)" : undefined }} />
    </button> : null}
  </section>;
}
