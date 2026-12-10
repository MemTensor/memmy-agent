import type { RuntimeConfig } from "@memmy/local-api-contracts";
import { ArrowLeft, ChevronDown, ChevronRight, Repeat2, Users } from "lucide-react";
import { useEffect, useId, useMemo, useState, type CSSProperties, type ReactNode } from "react";
import { createProjectMemoryReader, MEMORY_TOPIC_PAGE_SIZE, type MemoryEntry, type MemoryTopic, type MemoryTopicPreview, type ProjectMemoryReader } from "../api/project-memory-reader.js";
import { Button } from "../components/button.js";
import { useTranslation } from "../i18n/use-translation.js";
import { memberColor } from "./collab-member-color.js";
import { activityDay, activityDays, loadOverview, newestFirst, overviewActivity, type ActivityKind, type DayActivity } from "./collab-overview-data.js";
import styles from "./collab-overview.module.css";

interface Member { userId: string; name: string; role?: string; joinedAt?: string | null }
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
    day: new Intl.DateTimeFormat(language, { month: "numeric", day: "numeric" }),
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

function DayCell({ day, date, data, level, before, today, roster, onOpen, topicName }: {
  day: string; date: string; data?: DayActivity; level: number; before: boolean; today: boolean;
  roster: Members; onOpen: () => void; topicName: string;
}) {
  const { t } = useTranslation();
  const id = useId();
  const count = data?.count ?? 0;
  return <span className={styles.cellWrap}>
    {count ? <button type="button" className={styles.cell} data-level={level} data-today={today || undefined}
      aria-label={`${topicName} · ${date} · ${t("collab.overview.updates", { count })}`} aria-describedby={id} onClick={onOpen} />
      : <span className={styles.cell} data-before={before || undefined} data-today={today || undefined} aria-hidden="true"
        title={`${date} · ${t(before ? "collab.overview.beforeCreation" : "collab.overview.noUpdates")}`} />}
    {data ? <span id={id} className={styles.heatTip} role="tooltip" data-day={day}>
      <strong>{date} · {t("collab.overview.updates", { count })} · {t("collab.members", { count: data.userCount })}</strong>
      {data.top.map(({ kind, entry }, i) => <span className={styles.tipEntry} key={i}>
        <small>{t(activityKeys[kind])}{people(entry.user_ids, roster).map((member) => ` · ${member.name}`).join("")}</small>
        <span>{entry.content}</span>
      </span>)}
      {count > data.top.length ? <small>{t("collab.overview.moreUpdates", { count: count - data.top.length })}</small> : null}
    </span> : null}
  </span>;
}

export function CollabOverview({ config, project, members, onMembers, onSource }: {
  config: RuntimeConfig;
  project: { id: string; createdAt: string | null; memberCount: number };
  members: readonly Member[];
  onMembers: () => void;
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
  const open = (id: string, from: "overview" | "all") => setView({ kind: "detail", id, from });
  const roleRank = (role?: string) => role === "owner" ? 0 : role === "admin" ? 1 : 2;
  const faces = [...members].sort((a, b) => roleRank(a.role) - roleRank(b.role)
    || (a.joinedAt ?? "").localeCompare(b.joinedAt ?? "")).slice(0, 10);
  const back = (kind: "overview" | "all") => <button className={styles.action} type="button" onClick={() => setView({ kind })}>
    <ArrowLeft size={14} />{t(kind === "all" ? "collab.overview.all" : "collab.tab.overview")}</button>;

  if (view.kind === "all") return <div className={styles.overview}>{back("overview")}
    <AllTopics reader={reader} page={allPage} setPage={setAllPage} roster={roster} onOpen={(id) => open(id, "all")} />
  </div>;
  if (view.kind === "detail") return <div className={styles.overview}>{back(view.from)}
    <TopicDetail key={view.id} id={view.id} reader={reader} roster={roster} onSource={onSource} />
  </div>;

  return <div className={styles.overview}>
    <section className={styles.members}>
      <h2>{t("collab.overview.members")}</h2>
      <button type="button" className={styles.membersButton} onClick={onMembers}>
        {faces.length ? <Avatars members={faces} /> : <Users size={18} aria-hidden="true" />}
        {t("collab.members", { count: project.memberCount })}<ChevronRight size={14} aria-hidden="true" />
      </button>
    </section>
    <section className={styles.activity} aria-busy={!result.data && !result.failed}>
      <div className={styles.heading}>
        <h2>{t("collab.overview.main")}</h2>
        {result.data?.total ? <button type="button" className={styles.action} onClick={() => { setAllPage(1); setView({ kind: "all" }); }}>
          {t("collab.overview.allCount", { count: result.data.total })}<ChevronRight size={14} />
        </button> : null}
      </div>
      {!result.data ? <LoadState failed={result.failed} retry={result.retry} /> : null}
      {result.data?.partial ? <LoadState failed partial retry={result.retry} /> : null}
      {result.data?.unbound ? <div className={styles.empty}>
        <strong>{t("collab.overview.unboundTitle")}</strong><p>{t("collab.overview.unbound")}</p>
      </div> : null}
      {result.data && !result.data.unbound && !result.data.partial && !result.data.total ? <div className={styles.empty}>
        <strong>{t("collab.overview.emptyTitle")}</strong><p>{t("collab.overview.empty")}</p>
      </div> : null}
      {result.data && !result.data.partial && result.data.total > 0 && !activity.lanes.length ?
        <p className={styles.empty}>{t("collab.overview.quiet")}</p> : null}
      {activity.lanes.length ? <div className={styles.lanes} style={{ "--days": days.length } as CSSProperties}>
        <div className={styles.axis} aria-hidden="true"><span />
          <div className={styles.ticks}>{days.map((day, i) => {
            const remaining = days.length - 1 - i;
            return remaining % (days.length <= 10 ? 3 : 7) === 0
              ? <span key={day} style={{ gridColumn: i + 1 }}>{remaining ? calendarLabel(dates.day, day) : t("collab.overview.today")}</span> : null;
          })}</div>
        </div>
        {activity.lanes.map((lane) => {
          const activePeople = people(lane.people, roster);
          return <div className={styles.lane} key={lane.topic.id}>
            <button type="button" className={styles.laneName} onClick={() => open(lane.topic.id, "overview")}>
              <strong>{lane.topic.topic_name}</strong>
              {lane.latest ? <span title={lane.latest.content}>{lane.latest.content}</span> : null}
            </button>
            <div className={styles.cells}>{days.map((day, i) => {
              const data = lane.days.get(day);
              return <DayCell key={day} day={day} date={calendarLabel(dates.day, day)} data={data}
                level={activity.level(data?.count ?? 0)} before={day < createdDay} today={i === days.length - 1}
                roster={roster} topicName={lane.topic.topic_name} onOpen={() => open(lane.topic.id, "overview")} />;
            })}</div>
            <span className={styles.lanePeople} title={activePeople.map((member) => member.name).join(" · ")}>
              <Avatars members={activePeople.slice(0, 3)} small />
              {activePeople.length > 3 ? <small>+{activePeople.length - 3}</small> : null}
            </span>
          </div>;
        })}
      </div> : null}
    </section>
    {activity.feed.length ? <section className={styles.feed}>
      <h2>{t("collab.overview.activity")}</h2>
      {activity.feed.map(({ day, topic, activity: item, more }, i) => <div key={`${day}:${topic.id}:${item.kind}`}>
        {i === 0 || activity.feed[i - 1]?.day !== day ? <h3 className={styles.dayHeading}>
          {day === activityDay(now) ? t("collab.overview.today") : calendarLabel(dates.day, day)}</h3> : null}
        <button type="button" className={styles.feedRow} onClick={() => open(topic.id, "overview")}>
          <span className={styles.feedIcon} data-kind={item.kind} aria-hidden="true">{item.kind === "rewrite" ? <Repeat2 size={14} /> : <i />}</span>
          <span className={styles.feedText}>
            <span>{item.entry.content}{more > 0 ? <small className={styles.more}>{t("collab.overview.moreUpdates", { count: more })}</small> : null}</span>
            {item.previous ? <del>{item.previous.content}</del> : null}
            <small>{[topic.topic_name, ...people(item.entry.user_ids, roster).map((member) => member.name), item.previous?.reason].filter(Boolean).join(" · ")}</small>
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
  return <section className={styles.detailSection}>
    <h2>{t("collab.overview.all")}</h2>
    {!result.data ? <LoadState failed={result.failed} retry={result.retry} /> : result.data.space_bound === false
      ? <div className={styles.empty}><strong>{t("collab.overview.unboundTitle")}</strong><p>{t("collab.overview.unbound")}</p></div>
      : <>
      <div className={styles.topicGrid}>{result.data.topics.map((topic, i) => {
        const latest = [...(topic.timeline ?? [])].sort(newestFirst)[0];
        return <button type="button" key={topic.id} className={styles.topicCard} data-featured={(page === 1 && i === 0) || undefined} onClick={() => onOpen(topic.id)}>
          {page === 1 && i === 0 ? <small>{t("collab.overview.recentlyUpdated")}</small> : null}
          <strong>{topic.topic_name}</strong>
          {topic.topic_summary ? <span>{topic.topic_summary}</span> : null}
          {latest ? <span className={styles.cardLatest}>{latest.content}</span> : null}
          <span className={styles.cardFooter}><Avatars members={topicPeople(topic, roster).slice(0, 3)} small />
            <time dateTime={topic.update_time}>{dateLabel(dates.day, topic.update_time)}</time></span>
        </button>;
      })}</div>
      {!result.data.topics.length ? <p className={styles.empty}>{t("collab.overview.emptyTitle")}</p> : null}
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
    ? [[source.source_session_id, source.source_title] as const] : [])).entries()];
  const meta = (entry: MemoryEntry) => [dateLabel(dates.day, entry.time), ...people(entry.user_ids, roster).map((member) => member.name)].filter(Boolean).join(" · ");
  const entryView = (entry: MemoryEntry) => <><p>{entry.content}</p><small>{meta(entry)}</small></>;
  return <article className={styles.detail}>
    <header><h2>{topic.topic_name}</h2>{topic.topic_summary ? <p>{topic.topic_summary}</p> : null}
      {contributors.length > 0 ? <div className={styles.contributors}><Avatars members={contributors.slice(0, 8)} small />
        <span>{contributors.map((member) => member.name).join(" · ")}</span></div> : null}
    </header>
    {topic.topic_description ? <section className={styles.current}><div className={styles.heading}>
      <h3>{t("collab.overview.current")}</h3><time dateTime={topic.update_time}>{dateLabel(dates.day, topic.update_time)}</time>
    </div><p>{topic.topic_description}</p></section> : null}
    <div className={styles.detailColumns}>
      <div>
        <EntryList kind="decision" entries={topic.decisions} render={(entry: MemoryTopic["decisions"][number]) => <>{entryView(entry)}
          {entry.history.length ? <details className={styles.history}><summary>{t("collab.overview.history", { count: entry.history.length })}<ChevronDown size={13} /></summary>
            {[...entry.history].sort(newestFirst).map((old, i) => <div className={styles.historyItem} key={old.id || i}>
              <del>{old.content}</del>{old.reason ? <p>{old.reason}</p> : null}<small>{meta(old)}</small>
            </div>)}
          </details> : null}
          {entry.conflicts.length ? <details className={styles.history}><summary>{t("collab.overview.conflicts")}<ChevronDown size={13} /></summary>
            {[...entry.conflicts].sort(newestFirst).map((conflict, i) => <div className={styles.historyItem} key={conflict.id || i}>{entryView(conflict)}</div>)}
          </details> : null}
        </>} />
        <EntryList kind="experience" entries={topic.experiences} render={entryView} />
      </div>
      <div><EntryList kind="progress" entries={topic.timeline} render={entryView} />
        {sources.length ? <section className={styles.detailSection}><h3>{t("collab.overview.sources")}</h3>
          {sources.map(([id, title]) => <button type="button" key={id} className={styles.source} onClick={() => onSource(id)}>
            <span>{title}</span><ChevronRight size={14} aria-hidden="true" /></button>)}
        </section> : null}
      </div>
    </div>
  </article>;
}

function EntryList<T extends MemoryEntry>({ kind, entries, render }: { kind: ActivityKind; entries: T[]; render: (entry: T) => ReactNode }) {
  const { t } = useTranslation();
  const [all, setAll] = useState(false);
  const ordered = useMemo(() => [...entries].sort(newestFirst), [entries]);
  const limit = kind === "progress" ? 5 : 3;
  if (!entries.length) return null;
  return <section className={styles.detailSection}>
    <h3>{t(kind === "progress" ? "collab.overview.timeline" : activityKeys[kind])} <small>{entries.length}</small></h3>
    <ul className={styles.entries}>{(all ? ordered : ordered.slice(0, limit)).map((entry, i) => <li key={entry.id || i}>{render(entry)}</li>)}</ul>
    {entries.length > limit ? <button type="button" className={styles.action} aria-expanded={all} onClick={() => setAll(!all)}>
      {t(all ? "collab.overview.collapse" : "collab.overview.showAll")}
    </button> : null}
  </section>;
}
