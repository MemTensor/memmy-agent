import { z } from "zod";
import { lostProjectAccess, type BoardCache } from "../app/collab-board-cache.js";
import { MEMORY_TOPIC_PAGE_SIZE, type MemoryEntry, type MemoryTopic, type MemoryTopicPreview, type ProjectMemoryReader } from "../api/project-memory-reader.js";

const DAY_MS = 86_400_000;
const dateKey = new Intl.DateTimeFormat("sv-SE", { year: "numeric", month: "2-digit", day: "2-digit" });
export const activityDay = (date: Date) => dateKey.format(date);
const dayAt = (day: string) => Date.parse(`${day}T00:00:00Z`);
const time = (value: string) => value.trim() ? Date.parse(value) : NaN;
export const newestFirst = (left: MemoryEntry, right: MemoryEntry) => (time(right.time) || 0) - (time(left.time) || 0);

export function activityDays(now: Date) {
  const end = dayAt(activityDay(now));
  const windowStart = end - 27 * DAY_MS;
  const windowDays = Array.from({ length: 28 }, (_, i) => new Date(windowStart + i * DAY_MS).toISOString().slice(0, 10));
  return { windowDays, days: windowDays.slice(-7) };
}

// Leave connections and CPU available for the active task during cold starts.
const DETAIL_CONCURRENCY = 2;
export interface OverviewResult { topics: MemoryTopic[]; total: number; partial: boolean; unbound: boolean }

interface OverviewCache {
  data?: OverviewResult;
  pending?: Promise<OverviewResult>;
  firstDay?: string;
}
let overviews = new WeakMap<BoardCache, OverviewCache>();

type TopicListItem = Pick<MemoryTopicPreview, "id" | "topic_name" | "topic_summary" | "update_time"> & {
  latestProgress?: string;
  userIds: string[];
};

interface TopicList {
  spaceBound: boolean;
  topics: TopicListItem[];
}

const TOPIC_LIST_FRESH_MS = 15_000;
const LIST_CONCURRENCY = 3;
let topicReads = new WeakMap<BoardCache, { pending?: Promise<TopicList>; completedAt?: number; controller?: AbortController }>();
let topicLists = new WeakMap<BoardCache, TopicList>();

export function clearOverviewCache() {
  overviews = new WeakMap();
  topicLists = new WeakMap();
  topicReads = new WeakMap();
}

/** Drops one topic locally after it was deleted; the next refresh reads the server list again. */
export function removeCachedTopic(cache: BoardCache, topicId: string) {
  topicReads.get(cache)?.controller?.abort();
  topicReads.delete(cache);
  const list = readAllTopicsCache(cache);
  if (list?.topics.some((topic) => topic.id === topicId)) {
    topicLists.set(cache, { ...list, topics: list.topics.filter((topic) => topic.id !== topicId) });
  }
  const data = overviews.get(cache)?.data;
  overviews.delete(cache);
  cache.write("overview", undefined);
  return data ? { ...data, total: Math.max(0, data.total - 1),
    topics: data.topics.filter((topic) => topic.id !== topicId) } : undefined;
}

export function readOverviewCache(cache: BoardCache) {
  return overviews.get(cache)?.data;
}

export function readAllTopicsCache(cache: BoardCache) {
  return cache.controller.signal.aborted ? undefined : topicLists.get(cache);
}

export function refreshAllTopics(cache: BoardCache, reader: ProjectMemoryReader) {
  const current = topicReads.get(cache);
  if (current?.pending) return current.pending;
  const cached = readAllTopicsCache(cache);
  if (cached && current?.completedAt !== undefined && Date.now() - current.completedAt < TOPIC_LIST_FRESH_MS) {
    return Promise.resolve(cached);
  }

  // Navigation can leave and rejoin this read. Deletion and loss of access invalidate it.
  const controller = new AbortController();
  const signal = AbortSignal.any([cache.controller.signal, controller.signal]);
  const pending = loadAllTopics(cache, reader, signal).then((list) => {
    signal.throwIfAborted();
    topicReads.set(cache, { completedAt: Date.now() });
    return list;
  }).catch((error) => {
    controller.abort();
    if (topicReads.get(cache)?.pending === pending) topicReads.delete(cache);
    throw error;
  });
  topicReads.set(cache, { pending, controller });
  return pending;
}

async function loadAllTopics(cache: BoardCache, reader: ProjectMemoryReader, signal: AbortSignal) {
  signal.throwIfAborted();
  const list: TopicList = { spaceBound: true, topics: [] };
  const first = await reader.list(1, signal);
  const pageCount = Math.ceil(first.total / MEMORY_TOPIC_PAGE_SIZE);
  // Merge in storage order so equal timestamps retain their original order.
  const append = (result: typeof first) => {
    if (result.space_bound === false) {
      list.spaceBound = false;
      list.topics = [];
      return;
    }
    for (const topic of result.topics) {
      const { id, topic_name, topic_summary, update_time, timeline, sources } = topic;
      list.topics.push({
        id, topic_name, topic_summary, update_time,
        latestProgress: [...(timeline ?? [])].sort(newestFirst)[0]?.content,
        userIds: [...new Set(sources.flatMap(({ user_id }) => user_id ?? []))]
      });
    }
  };
  append(first);
  for (let start = 2; list.spaceBound && list.topics.length && start <= pageCount; start += LIST_CONCURRENCY) {
    signal.throwIfAborted();
    const count = Math.min(LIST_CONCURRENCY, pageCount - start + 1);
    const pages = await Promise.all(Array.from({ length: count }, (_, i) => reader.list(start + i, signal)));
    for (const page of pages) {
      append(page);
      if (!list.spaceBound) break;
    }
    if (pages.some((page) => !page.topics.length)) break;
  }
  signal.throwIfAborted();
  list.topics.sort((left, right) => (time(right.update_time) || 0) - (time(left.update_time) || 0));
  const previous = readAllTopicsCache(cache);
  if (previous && JSON.stringify(previous) === JSON.stringify(list)) return previous;
  topicLists.set(cache, list);
  return list;
}

// A tab can leave and rejoin a read. Only losing the project cancels it.
export function refreshOverview(cache: BoardCache, reader: ProjectMemoryReader, projectId: string, days: string[]) {
  let entry = overviews.get(cache);
  if (!entry) {
    entry = {};
    overviews.set(cache, entry);
  }
  if (entry.pending) return entry.pending;
  const { signal } = cache.controller;
  const previous = entry.data;
  entry.pending = loadOverview(reader, projectId, days[0]!, signal, previous).then((next) => {
    signal.throwIfAborted();
    if (!next.partial) {
      entry.data = next;
      if (next.unbound) cache.write("overview");
      else if (cache.persistent && (next !== previous || days[0] !== entry.firstDay)) savePreview(cache, next, days);
      entry.firstDay = days[0];
    }
    return next;
  }).finally(() => { entry.pending = undefined; });
  return entry.pending;
}

export async function loadOverview(reader: Pick<ProjectMemoryReader, "versions" | "detail">, projectId: string, firstDay: string, signal: AbortSignal,
  previous?: OverviewResult) {
  const known = new Map(previous?.topics.map((topic) => [topic.id, topic]));
  const topics: MemoryTopic[] = [];
  const seen = new Set<string>();
  let total = 0;
  let partial = false;
  let unbound = false;
  for (let page = 1; ; page++) {
    signal.throwIfAborted();
    let result: Awaited<ReturnType<ProjectMemoryReader["versions"]>>;
    try {
      result = await reader.versions(page, signal);
    } catch (error) {
      if (page === 1 || signal.aborted || lostProjectAccess(error)) throw error;
      partial = true;
      break;
    }
    if (result.space_bound === false) {
      unbound = true;
      break;
    }
    total = result.total;
    // Only changed topics in the activity window need a full detail read.
    const recent = result.topics.filter((topic) => {
      const updated = time(topic.update_time);
      return !Number.isFinite(updated) || activityDay(new Date(updated)) >= firstDay;
    });
    const pending = recent.filter((topic) => {
      if (seen.has(topic.id)) return false;
      seen.add(topic.id);
      return true;
    });
    // Always re-list, including subsequent pages, so deletions and moves across pages are reflected.
    const changed = pending.filter((topic) => {
      const saved = known.get(topic.id);
      return !saved || !Number.isFinite(time(topic.update_time)) || saved.update_time !== topic.update_time;
    });
    const fetched = new Map<string, MemoryTopic>();
    for (let start = 0; start < changed.length; start += DETAIL_CONCURRENCY) {
      signal.throwIfAborted();
      const details = await Promise.allSettled(changed.slice(start, start + DETAIL_CONCURRENCY).map((topic) => reader.detail(topic.id, signal)));
      signal.throwIfAborted();
      for (const detail of details) {
        if (detail.status === "fulfilled") fetched.set(detail.value.id, detail.value);
        else if (lostProjectAccess(detail.reason, false)) throw detail.reason;
        else partial = true;
      }
    }
    for (const topic of pending) {
      const value = fetched.get(topic.id) ?? known.get(topic.id);
      if (value) topics.push(value);
    }
    if (!result.topics.length || recent.length < result.topics.length || total <= page * MEMORY_TOPIC_PAGE_SIZE) break;
  }
  if (unbound) return { topics: [], total: 0, partial: false, unbound: true };
  if (previous && !partial && !previous.unbound && previous.total === total && previous.topics.length === topics.length
    && topics.every((topic, i) => topic === previous.topics[i])) return previous;
  return { topics, total, partial, unbound: false };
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
}
export interface ActivityFeedRow {
  day: string;
  topic: MemoryTopic;
  activity: Activity;
  more: number;
}

// Rendering the same board and persisting its summary share one computation per calendar window.
const activityByTopics = new WeakMap<MemoryTopic[], { window: string; value: ReturnType<typeof computeActivity> }>();

export function overviewActivity(topics: MemoryTopic[], days: string[]) {
  const window = days.join();
  const cached = activityByTopics.get(topics);
  if (cached && cached.window === window) return cached.value;
  const value = computeActivity(topics, days);
  activityByTopics.set(topics, { window, value });
  return value;
}

function rankActivityLanes<Lane extends {
  topic: { update_time?: string };
  days: ReadonlyMap<string, Pick<DayActivity, "count">>;
}>(lanes: Lane[], days: string[]) {
  const recentDays = days.slice(-7);
  return lanes.map((lane) => ({
    lane,
    recentCount: recentDays.reduce((count, day) => count + (lane.days.get(day)?.count ?? 0), 0),
    totalCount: [...lane.days.values()].reduce((count, day) => count + day.count, 0),
    updatedAt: time(lane.topic.update_time ?? "") || 0
  })).filter(({ recentCount }) => recentCount > 0)
    .sort((a, b) => b.recentCount - a.recentCount || b.totalCount - a.totalCount || b.updatedAt - a.updatedAt)
    .map(({ lane }) => lane);
}

function computeActivity(topics: MemoryTopic[], days: string[]) {
  const daySet = new Set(days);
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
    for (const [day, items] of bins) {
      if (!firstActiveDay || day < firstActiveDay) firstActiveDay = day;
      items.sort((a, b) => rank[a.kind] - rank[b.kind] || newestFirst(a.entry, b.entry));
      const people = new Set<string>();
      for (const item of items) for (const id of new Set(item.entry.user_ids)) {
        people.add(id);
        participation.set(id, (participation.get(id) ?? 0) + 1);
      }
      counts.push(items.length);
      bucketViews.set(day, { count: items.length, userCount: people.size, top: items.slice(0, 3) });
      for (const kind of ["progress", "rewrite"] as const) {
        const group = items.filter((item) => item.kind === kind);
        if (group[0]) feed.push({ day, topic, activity: group[0], more: group.length - 1 });
      }
    }
    if (bucketViews.size) lanes.push({ topic, days: bucketViews, latest: timeline[0],
      people: [...participation.keys()].sort((a, b) => participation.get(b)! - participation.get(a)!) });
  }
  counts.sort((a, b) => a - b);
  const quartiles = [.25, .5, .75].map((q) => counts[Math.floor(q * (counts.length - 1))] ?? 0);
  return {
    firstActiveDay,
    lanes: rankActivityLanes(lanes, days).slice(0, 6),
    feed: feed.sort((a, b) => newestFirst(a.activity.entry, b.activity.entry)).slice(0, 5),
    quartiles,
    level: activityLevel(quartiles)
  };
}

function activityLevel(quartiles: number[]) {
  return (n: number) => n ? (quartiles.findIndex((q) => n <= q) + 1 || 4) : 0;
}

// Persist only the visible board. In particular, topic details, quotes and source messages
// stay out of storage and a restored preview can never satisfy a detail request.
const label = z.object({ id: z.string(), topic_name: z.string() });
const line = z.object({ content: z.string(), time: z.string(), user_ids: z.array(z.string()), reason: z.string() });
const item = z.object({
  kind: z.enum(["progress", "rewrite", "decision", "experience"]),
  entry: line, previous: line.optional()
});
const preview = z.object({
  total: z.number(), quartiles: z.array(z.number()), firstActiveDay: z.string().optional(),
  lanes: z.array(z.object({
    topic: label.extend({ update_time: z.string().optional() }),
    latest: z.object({ content: z.string() }).optional(), people: z.array(z.string()),
    days: z.array(z.tuple([z.string(), z.object({ count: z.number(), userCount: z.number(), top: z.array(item) })]))
  })),
  feed: z.array(z.object({ day: z.string(), topic: label, activity: item, more: z.number() }))
});

function savePreview(cache: BoardCache, data: OverviewResult, days: string[]) {
  const activity = overviewActivity(data.topics, days);
  const snapshot = preview.safeParse({ ...activity, total: data.total,
    lanes: activity.lanes.map((lane) => ({ ...lane, days: [...lane.days] })) });
  cache.write("overview", snapshot.data);
}

export function readPreview(cache: BoardCache, days: string[]) {
  return cache.read("overview", (raw) => {
    const saved = preview.parse(raw);
    const lanes = saved.lanes.map((lane) => ({ ...lane, days: new Map(lane.days.filter(([day]) => days.includes(day))) }))
      .filter((lane) => lane.days.size);
    const feed = saved.feed.filter((row) => days.includes(row.day));
    const firstActiveDay = saved.firstActiveDay && days.includes(saved.firstActiveDay) ? saved.firstActiveDay : undefined;
    return { total: saved.total, partial: false, unbound: false,
      activity: { lanes: rankActivityLanes(lanes, days), feed, firstActiveDay, level: activityLevel(saved.quartiles) } };
  });
}
