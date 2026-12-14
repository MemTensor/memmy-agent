import { MEMORY_TOPIC_PAGE_SIZE, type MemoryEntry, type MemoryTopic, type ProjectMemoryReader } from "../api/project-memory-reader.js";

const DAY_MS = 86_400_000;
const dateKey = new Intl.DateTimeFormat("sv-SE", { year: "numeric", month: "2-digit", day: "2-digit" });
export const activityDay = (date: Date) => dateKey.format(date);
const dayAt = (day: string) => Date.parse(`${day}T00:00:00Z`);
const time = (value: string) => value.trim() ? Date.parse(value) : NaN;
export const newestFirst = (left: MemoryEntry, right: MemoryEntry) => (time(right.time) || 0) - (time(left.time) || 0);

export function activityDays(now: Date, createdAt: string | null) {
  const end = dayAt(activityDay(now));
  const created = createdAt ? time(createdAt) : NaN;
  const createdDay = Number.isFinite(created) ? activityDay(new Date(created)) : "";
  const windowStart = end - 27 * DAY_MS;
  const start = Math.max(windowStart, Math.min(end - 6 * DAY_MS, createdDay ? dayAt(createdDay) : -Infinity));
  const windowDays = Array.from({ length: 28 }, (_, i) => new Date(windowStart + i * DAY_MS).toISOString().slice(0, 10));
  return { createdDay, windowDays, days: windowDays.slice((start - windowStart) / DAY_MS) };
}

// Browsers cap same-origin HTTP/1.1 connections at six, so this is as wide as the detail reads can go.
const DETAIL_CONCURRENCY = 6;
const CACHE_TTL_MS = 30_000;

export interface OverviewResult { topics: MemoryTopic[]; total: number; partial: boolean; unbound: boolean }

const cache = new Map<string, { at: number; data: OverviewResult }>();

/** A recent result for this project, so reopening the overview does not repeat a dozen cloud round trips. */
export function readOverviewCache(projectId: string) {
  const hit = cache.get(projectId);
  return hit && Date.now() - hit.at < CACHE_TTL_MS ? hit.data : undefined;
}

export function clearOverviewCache() {
  cache.clear();
}

export async function loadOverview(reader: ProjectMemoryReader, projectId: string, firstDay: string, signal: AbortSignal) {
  const topics: MemoryTopic[] = [];
  const seen = new Set<string>();
  let total = 0;
  let partial = false;
  let unbound = false;
  for (let page = 1; ; page++) {
    signal.throwIfAborted();
    let result: Awaited<ReturnType<ProjectMemoryReader["list"]>>;
    try {
      result = await reader.list(page, signal);
    } catch (error) {
      if (page === 1 || signal.aborted) throw error;
      partial = true;
      break;
    }
    if (result.space_bound === false) {
      unbound = true;
      break;
    }
    total = result.total;
    // The list is ordered by update time and contains only previews of each kind of entry.
    const recent = result.topics.filter((topic) => {
      const updated = time(topic.update_time);
      return !Number.isFinite(updated) || activityDay(new Date(updated)) >= firstDay;
    });
    const pending = recent.filter((topic) => {
      if (seen.has(topic.id)) return false;
      seen.add(topic.id);
      return true;
    });
    for (let start = 0; start < pending.length; start += DETAIL_CONCURRENCY) {
      signal.throwIfAborted();
      const details = await Promise.allSettled(pending.slice(start, start + DETAIL_CONCURRENCY).map((topic) => reader.detail(topic.id, signal)));
      signal.throwIfAborted();
      for (const detail of details) {
        if (detail.status === "fulfilled") topics.push(detail.value);
        else partial = true;
      }
    }
    if (!result.topics.length || recent.length < result.topics.length || total <= page * MEMORY_TOPIC_PAGE_SIZE) break;
  }
  if (unbound) return { topics: [], total: 0, partial: false, unbound: true };
  const result = { topics, total, partial, unbound: false };
  cache.set(projectId, { at: Date.now(), data: result });
  return result;
}

const rank = { rewrite: 0, decision: 1, progress: 2, experience: 3 };
export type ActivityKind = keyof typeof rank;
type Activity = { kind: ActivityKind; entry: MemoryEntry; previous?: MemoryEntry };
export type DayActivity = { count: number; userCount: number; top: Activity[] };
export interface ActivityLane {
  topic: MemoryTopic;
  days: Map<string, DayActivity>;
  people: string[];
  latest?: MemoryEntry;
  weekCount: number;
  totalCount: number;
}
export interface ActivityFeedRow {
  day: string;
  topic: MemoryTopic;
  activity: Activity;
  more: number;
}

export function overviewActivity(topics: MemoryTopic[], days: string[]) {
  const daySet = new Set(days);
  const week = new Set(days.slice(-7));
  const lanes: ActivityLane[] = [];
  const feed: ActivityFeedRow[] = [];
  const counts: number[] = [];
  let firstActiveDay: string | undefined;
  for (const topic of topics) {
    const timeline = [...topic.timeline].sort(newestFirst);
    const activity: Activity[] = [
      ...timeline.map((entry): Activity => ({ kind: "progress", entry })),
      ...topic.experiences.map((entry): Activity => ({ kind: "experience", entry }))
    ];
    for (const decision of topic.decisions) {
      const versions = [...decision.history].sort((a, b) => newestFirst(b, a));
      versions.push(decision);
      versions.forEach((entry, i) => activity.push({ kind: i ? "rewrite" : "decision", entry, previous: versions[i - 1] }));
    }
    const bins = new Map<string, Activity[]>();
    for (const item of activity) {
      const at = time(item.entry.time);
      if (!Number.isFinite(at)) continue;
      const key = activityDay(new Date(at));
      if (!daySet.has(key)) continue;
      const bucket = bins.get(key) ?? [];
      bucket.push(item);
      bins.set(key, bucket);
    }
    const bucketViews = new Map<string, DayActivity>();
    const participation = new Map<string, number>();
    let weekCount = 0;
    let totalCount = 0;
    for (const [day, items] of bins) {
      if (!firstActiveDay || day < firstActiveDay) firstActiveDay = day;
      items.sort((a, b) => rank[a.kind] - rank[b.kind] || newestFirst(a.entry, b.entry));
      const people = new Set<string>();
      for (const item of items) for (const id of new Set(item.entry.user_ids)) {
        people.add(id);
        participation.set(id, (participation.get(id) ?? 0) + 1);
      }
      counts.push(items.length);
      totalCount += items.length;
      if (week.has(day)) weekCount += items.length;
      bucketViews.set(day, { count: items.length, userCount: people.size, top: items.slice(0, 3) });
      for (const kind of ["progress", "rewrite"] as const) {
        const group = items.filter((item) => item.kind === kind);
        if (group[0]) feed.push({ day, topic, activity: group[0], more: group.length - 1 });
      }
    }
    if (totalCount) lanes.push({ topic, days: bucketViews, weekCount, totalCount, latest: timeline[0],
      people: [...participation.keys()].sort((a, b) => participation.get(b)! - participation.get(a)!) });
  }
  counts.sort((a, b) => a - b);
  const quartiles = [.25, .5, .75].map((q) => counts[Math.floor(q * (counts.length - 1))] ?? 0);
  return {
    firstActiveDay,
    lanes: lanes.sort((a, b) => b.weekCount - a.weekCount || b.totalCount - a.totalCount
      || (time(b.topic.update_time) || 0) - (time(a.topic.update_time) || 0)).slice(0, 6),
    feed: feed.sort((a, b) => newestFirst(a.activity.entry, b.activity.entry)).slice(0, 5),
    level: (n: number) => n ? (quartiles.findIndex((q) => n <= q) + 1 || 4) : 0
  };
}
