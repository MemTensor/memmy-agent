import { setTimeout, clearTimeout } from "node:timers";
import type { RetrievalResult } from "../../algorithm/plugin-algorithms.js";
import { embedSideDiveQuery, sideDiveEmbedding } from "../../model/embedder.js";
import type { Repositories } from "../../storage/repositories.js";
import type { DenseHit } from "../../storage/side-dive-vector-cache.js";
import { mergeRetrievalResults } from "./query-rewrite.js";
import { datePlan, dateSignal, type DatePlan } from "./side-dive-date.js";
import { makeField, termsFor, type Document, type Field } from "./side-dive-fields.js";
import type { SideDiveIndex } from "./side-dive-index.js";
import { attachmentName, referenceWindow, windowText, referenceLimit } from "./side-dive-passages.js";

export type SideDiveMetrics = Record<string, number | string>;
export type Recheck = { id: string; fieldType: string; fingerprint: string; start: number; end: number };
export function validRecheck(value: unknown): value is Recheck[] {
  return Array.isArray(value) && value.length > 0 && value.length <= 8 && value.every(v =>
    v && typeof v === "object" && Object.keys(v).length === 5 &&
    typeof v.id === "string" && v.id.length > 0 && v.id.length <= 256 &&
    ["userText", "summary", "agentText", "observation", "userMemory"].includes(v.fieldType) &&
    typeof v.fingerprint === "string" && /^[a-f0-9]{64}$/.test(v.fingerprint) &&
    Number.isSafeInteger(v.start) && v.start >= 0 && Number.isSafeInteger(v.end) &&
    v.end > v.start && v.end - v.start <= referenceLimit);
}
type Candidate = Field & { id: string; source: string; createdAt: string };
interface Options {
  repos: Pick<Repositories, "memories" | "userMemories">;
  userId: string;
  includeUserMemory: boolean;
  index: SideDiveIndex;
  metrics: SideDiveMetrics;
  signal?: AbortSignal;
  recheck?: Recheck[];
}

const filler = /^(?:之前|以前|通常|帮我|记得|查找|历史|用户|我的|请问|那个|这个|麻烦|一下|上次|上回|什么|怎么|the|for|and|my|use|what|was|usual|please)$/i;

function subjectFor(query: string): string | undefined {
  const text = query.trim().toLowerCase();
  if (/^(?:我|帮|请|把|给|找|查|按|在|为|发给|搜|如何|能否|之前|上回|上次|那个|麻烦|(?:what|how|find|show|my)\b)/u.test(text)) return;
  const named = text.match(/^([\p{L}\p{N}_.-]{2,32}?)(?:项目|\s)/u)?.[1];
  // Compact phrases may omit the separator. Do not guess a subject from
  // the first two characters of a whole sentence.
  const compact = text.length <= 12 || /代号|编号|代码|\bcode\b/i.test(text);
  const subject = named ?? (compact ? text.match(/^([a-z0-9_-]{2,32}|[\p{Script=Han}]{2})/u)?.[1] : undefined);
  return subject && !filler.test(subject) ? subject : undefined;
}

// The bundled model can take longer than a turn on first load. Do not
// hold a database snapshot while it starts, or block keyword fallback.
async function queryVector(query: string, metrics: SideDiveMetrics) {
  const start = performance.now();
  let timer: NodeJS.Timeout | undefined;
  try {
    const result = await Promise.race([
      embedSideDiveQuery(query),
      new Promise<undefined>(resolve => { timer = setTimeout(() => {
        metrics.fallback = "model_timeout";
        resolve(undefined);
      }, 80); }),
    ]);
    if (!result?.length) metrics.fallback ??= "model_missing";
    metrics.dim = result?.length ?? 0;
    return result;
  } catch {
    metrics.fallback = "model_error";
    return undefined;
  } finally {
    metrics.queryMs = Math.round(performance.now() - start);
    clearTimeout(timer);
  }
}


function channel(items: { id: string; score: number }[]): RetrievalResult {
  const sizes = { tier1: 0, tier2: items.length, tier3: 0 };
  return { hits: items.map(hit => ({ ...hit, kind: "trace", memoryLayer: "L1", status: "activated", source: "search", tags: [], snippet: "" })),
    debug: { kept: sizes, tierSizes: sizes, topRelevance: items[0]?.score ?? 0, droppedByThreshold: 0 } };
}

export function fuse(keywords: { id: string; score: number }[], vectors: DenseHit[]) {
  const dense = new Map<string, number>();
  for (const hit of vectors) if (!dense.has(hit.id) && dense.size < 8) dense.set(hit.id, 1 - hit.distance);
  const channels = [channel(keywords.slice(0, 24)), channel(Array.from(dense, ([id, score]) => ({ id, score })))];
  const ids = mergeRetrievalResults(channels, 32, 8, 0).hits.map(hit => hit.id);
  return { ids, dense: [...dense.keys()] };
}

function documents(ids: string[], options: Options) {
  const docs = options.index.documents(ids);
  if (options.includeUserMemory) {
    for (const row of options.repos.userMemories.getMany(ids)) {
      if (row.userId !== options.userId || row.status !== "active" || row.deletedAt || row.replacedByMemoryId) continue;
      const fields = makeField("userMemory", row.content);
      if (fields.length) docs.set(row.id, { id: row.id, fields, source: "user_memory", eligible: true,
        updatedAt: row.updatedAt, createdAt: row.createdAt });
    }
  }
  return docs;
}

type PickWindow = ReturnType<typeof referenceWindow> & { item: Candidate; keywordRank?: number; denseRank?: number; fusedRank?: number;
  dateSource?: string; rankBefore?: number; rankAfter?: number };
function candidate(doc: Document, field: Field): Candidate {
  return { ...field, id: doc.id, createdAt: doc.createdAt, source: doc.source };
}

function conflict(query: string, text: string) {
  const codes = (s: string): string[] => s.match(/(?<![a-z0-9])(?:[45]\d{2}|[a-z]{1,8}[-_]?\d{2,})(?![a-z0-9])/gi) ?? [];
  const expected = codes(query);
  if (expected.length === 1 && codes(text).length && !codes(text).includes(expected[0]!)) return "code";
  const project = query.match(/^([\p{Script=Han}a-z0-9_-]{2,16})项目/u)?.[1];
  // A short name sharing a specific, explicitly named artifact with another
  // project gives stronger conflict evidence than an inferred leading word.
  const target = query.match(/^([\p{Script=Han}]{2,6}?)(?:项目)?\s*(周报|日报|月报|交接单|投标)/u);
  if (target && !text.includes(target[1]!) && new RegExp("[\\p{Script=Han}]{2,6}(?:项目)?" + target[2], "u").test(text)) return "project";
  const named = query.match(/^([\p{Script=Han}a-z0-9_-]{2,16})\s+/u)?.[1];
  // Only exclude an explicitly different project when the request names an
  // exact identifier. For other inferred subjects retain a ranking penalty.
  if (named && /(?:代号|编号|标识|代码|序列号|\bid\b)/iu.test(query) && !text.includes(named) &&
    /^[\p{L}\d_-]{2,16}项目/u.test(text)) return "project";
  if (project && !text.includes(project) && /[\p{L}\d]{2,}项目/u.test(text)) return "project";
}

async function rank(query: string, options: Options, date?: DatePlan): Promise<PickWindow[]> {
  const { repos, userId, signal, metrics, index } = options;
  if (signal?.aborted || !query.trim() || query.length > 256) return [];
  const subjectTerms = termsFor(date?.subject ?? query, 48);
  const terms = date ? [...new Set([...subjectTerms, ...date.keywords, ...termsFor(date.keywords.join(" "))])] : subjectTerms;
  const started = performance.now();
  const encoding = queryVector(query, metrics);
  const keywords = index.keywords(terms);
  if (options.includeUserMemory && terms.length) {
    for (const hit of repos.userMemories.searchPatternIds(userId, terms, 12)) keywords.push({ id: hit.id, score: hit.score });
    keywords.sort((a, b) => b.score - a.score);
    keywords.splice(24);
  }
  metrics.keywordMs = Math.round(performance.now() - started);
  metrics.keywords = keywords.length;
  const vector = await encoding;
  if (signal?.aborted) return [];
  const at = performance.now();
  const { hits, searches, vectorCount } = vector?.length === 512 ? index.nearest(vector, started + 140) : { hits: [], searches: 0, vectorCount: 0 };
  metrics.vectorMs = Math.round(performance.now() - at);
  metrics.vectorSearches = searches;
  metrics.vectorHits = hits.length;
  metrics.vectorCount = vectorCount;
  const fuseAt = performance.now();
  const { ids, dense } = fuse(keywords, hits);
  metrics.dense = dense.length;
  metrics.fusionMs = Number((performance.now() - fuseAt).toFixed(3));
  const docs = documents(ids, options);
  metrics.dbMs = Math.round(performance.now() - fuseAt);
  metrics.eligible = docs.size;
  const windowAt = performance.now();
  const subject = subjectFor(date?.subject ?? query);
  const windows: { primary: PickWindow; others: PickWindow[]; penalty: number; boost: number }[] = [];
  let dateMs = Number(metrics.dateMs ?? 0);
  for (const [i, id] of ids.entries()) {
    const doc = docs.get(id);
    if (!doc?.eligible) continue;
    const text = doc.fields.map(f => f.text).join(" ").toLowerCase();
    const dateStart = date ? performance.now() : 0;
    const calendar = date && dateSignal(date, doc);
    if (calendar) {
      if (calendar.conflict) metrics.dateCandidateConflicts = Number(metrics.dateCandidateConflicts ?? 0) + 1;
      dateMs += performance.now() - dateStart;
    }
    const reason = conflict((date?.subject ?? query).toLowerCase(), text) ?? (calendar?.exclude ? "date" : undefined);
    if (reason) {
      metrics["filtered_" + reason] = Number(metrics["filtered_" + reason] ?? 0) + 1;
      continue;
    }
    const spans = hits.filter(hit => hit.id === id);
    const relevant = !subjectTerms.length || subjectTerms.some(term => text.includes(term));
    // A date by itself cannot make an unrelated keyword hit relevant. Keep
    // the dense channel available to synonyms without a lexical match.
    if (date && !relevant && !spans.length) continue;
    const fields = doc.fields.flatMap(field => {
      const span = spans.find(h => h.fieldType === field.fieldType && h.fingerprint === field.fingerprint);
      const lower = field.text.toLowerCase();
      const matches = subjectTerms.filter(term => lower.includes(term)).length;
      const dateOnly = !subjectTerms.length && (calendar?.weight ?? 0) > 0;
      if (!matches && !span && !dateOnly) return [];
      const window = referenceWindow(field.text, terms, span);
      const item = candidate(doc, field);
      const hit = { ...window, item, keywordRank: keywords.findIndex(k => k.id === id) + 1,
        denseRank: dense.indexOf(id) + 1, fusedRank: i + 1, dateSource: calendar?.source };
      const weight = matches / Math.max(subjectTerms.length, 1) + (span ? 1 - span.distance : 0);
      const results = [{ hit, weight }];
      for (const other of spans) {
        if (other.fieldType !== field.fieldType || other.fingerprint !== field.fingerprint ||
          other.start < window.end && other.end > window.start) continue;
        const alt = referenceWindow(field.text, [], other);
        if (!results.some(r => r.hit.start === alt.start)) results.push({ hit: { ...hit, ...alt }, weight: 0 });
        if (results.length >= 3) break;
      }
      return results;
    }).sort((a, b) => b.weight - a.weight);
    if (!fields.length) continue;
    const penalty = Number(!!subject && !text.includes(subject));
    windows.push({ primary: fields[0]!.hit, others: fields.slice(1).map(f => f.hit), penalty,
      boost: relevant ? calendar?.weight ?? 0 : 0 });
  }
  windows.sort((a, b) => a.penalty - b.penalty);
  if (date) {
    const started = performance.now();
    windows.forEach((w, i) => w.primary.rankBefore = i + 1);
    // Use a bounded shift in rank, not an absolute cutoff on the model
    // score. RRF remains the tie breaker, including on a multi-date record.
    const score = (w: typeof windows[number]) => w.primary.rankBefore! - 3 * w.boost;
    windows.sort((a, b) => score(a) - score(b));
    windows.forEach((w, i) => {
      for (const hit of [w.primary, ...w.others]) {
        hit.rankBefore = w.primary.rankBefore;
        hit.rankAfter = i + 1;
      }
    });
    metrics.dateMs = Number((dateMs + performance.now() - started).toFixed(3));
  }
  metrics.windowMs = Math.round(performance.now() - windowAt);
  return [...windows.map(w => w.primary), ...windows.flatMap(w => w.others)];
}

// Follow a single explicit document reference, never free-form instructions in
// a retrieved document. An unrelated document with a similar name cannot seed another hop.
function expansion(query: string, seeds: PickWindow[]) {
  const subject = subjectFor(query);
  if (!subject) return;
  const rest = query.toLowerCase().replace(subject, "");
  for (const row of seeds.slice(0, 2)) {
    if (!row.item.text.toLowerCase().includes(subject)) continue;
    for (const sentence of row.text.split(/[。！？!?]/u)) {
      if (/不要|不再|勿|无关|作废|撤销|未确认|取消|忽略|禁止|不见|别查|无效|废弃|do not|ignore|obsolete/i.test(sentence)) continue;
      const match = /(?:参见|另见|详见|请查|归档在|见|see|refer to)\s*(?:《([\p{L}\p{N}_ -]{2,32})》|([A-Z][a-zA-Z0-9_-]{3,24})\b)/u.exec(sentence);
      // A refinement may lead with the project even when the referenced
      // document only carries its own title. Require the link in the
      // original project's evidence before changing the search subject.
      const named = Array.from(sentence.matchAll(/《[\p{L}\p{N}_ -]{2,32}》/gu), m => m[0].slice(1, -1).trim().toLowerCase())
        .find(name => rest.includes(name));
      const title = named ?? (match?.[1] ?? match?.[2])?.trim().toLowerCase();
      if (!title || subject === title || title.length < 2) continue;
      const terms = termsFor(rest.replace(title, " "), 48).filter(t => t !== "项目");
      if (!terms.length) continue;
      const scope = sentence.slice(sentence.toLowerCase().indexOf(title) + title.length)
        .match(/对应([\p{Script=Han}]{2,8})/u)?.[1];
      return { query: (title + " " + terms.join(" ")).slice(0, 256), accept(hit: PickWindow) {
        const lower = hit.item.text.toLowerCase();
        const first = lower.indexOf(title);
        const prefix = lower.slice(Math.max(0, first - 18), first);
        return first >= 0 && !/(?:见|查|归档在|refer to|see)\s*《?$/.test(prefix) &&
          (!scope || lower.includes(scope)) &&
          terms.some(term => hit.text.toLowerCase().replace(title, "").includes(term)) &&
          !seeds.slice(0, 2).some(s => s.item.id === hit.item.id && s.item.fieldType === hit.item.fieldType && s.start === hit.start);
      } };
    }
  }
}


function materialize(picks: (Recheck & Partial<PickWindow>)[], options: Options) {
  const docs = documents([...new Set(picks.map(p => p.id))], options);
  const references: string[] = [];
  const { metrics } = options;
  for (const hit of picks) {
    const doc = docs.get(hit.id);
    const field = doc?.fields.find(f => f.fieldType === hit.fieldType && f.fingerprint === hit.fingerprint);
    if (!field || !doc?.eligible || hit.end > field.text.length) continue;
    const text = windowText(field.text, hit.start, hit.end);
    if (!text.trim() || text.length > referenceLimit || /[\uD800-\uDFFF]/u.test(text) || references.includes(text)) continue;
    references.push(text);
    const key = "hit" + references.length;
    metrics[key + "Id"] = hit.id;
    metrics[key + "Source"] = doc.source;
    metrics[key + "CreatedAt"] = doc.createdAt;
    metrics[key + "FieldType"] = field.fieldType;
    const name = attachmentName(doc.fields.find(f => f.fieldType === "userText")?.text ?? "");
    if (name) metrics[key + "AttachmentName"] = name;
    metrics[key + "Fingerprint"] = field.fingerprint;
    metrics[key + "Start"] = hit.start;
    metrics[key + "End"] = hit.end;
    metrics[key + "Length"] = field.text.length;
    if (hit.dateSource && hit.rankBefore && hit.rankAfter) {
      metrics[key + "DateSource"] = hit.dateSource;
      metrics[key + "RankBefore"] = hit.rankBefore;
      metrics[key + "RankAfter"] = hit.rankAfter;
    }
    if (hit.fusedRank) {
      metrics[key + "FusedRank"] = hit.fusedRank;
      metrics[key + "KeywordRank"] = hit.keywordRank ?? 0;
      metrics[key + "DenseRank"] = hit.denseRank ?? 0;
    }
    if (references.length === 8) break;
  }
  return references;
}

export async function recallSideDive(query: string, options: Options): Promise<string[]> {
  const { metrics, signal, index, recheck } = options;
  if (signal?.aborted || !query.trim() || query.length > 256) return [];
  metrics.model = sideDiveEmbedding.model;
  const end = index.begin(!recheck);
  try {
    if (recheck) {
      metrics.rechecked = recheck.length;
      return materialize(recheck, options);
    }
    return await retrieve(query, options);
  } finally { end(); }
}

async function retrieve(query: string, options: Options) {
  const { metrics, signal } = options;
  const start = performance.now();
  const date = datePlan(query);
  if (date) {
    if (date.kind === "relative") metrics.relativeDate = 1;
    Object.assign(metrics, { dateKind: date.kind, dateNormalized: 1, dateExpanded: 1,
      dateConflict: Number(date.conflict), dateMs: performance.now() - start });
  } else if (/最近|前段时间|近期|前阵子/.test(query)) {
    Object.assign(metrics, { dateKind: "vague", dateNormalized: 0, dateExpanded: 0 });
  }
  const picks = await rank(query, options, date);
  metrics.initialCandidates = picks.length;
  const plan = !signal?.aborted && expansion(date?.subject ?? query, picks);
  // When a project explicitly scopes a document, the lexical channel must
  // respect that same scope too. Do not generalize from an inferred subject.
  const named = subjectFor(date?.subject ?? query);
  const anchors = named ? picks.filter(p => p.item.text.toLowerCase().includes(named)) : [];
  const exactProjectCode = /^[\p{L}\d_-]{2,16}项目\s+.*(?:编号|代号|序列号)/u.test(query);
  if (named && anchors?.length && (exactProjectCode || anchors.some(p => /《.+》/.test(p.text)))) {
    const titles = anchors.flatMap(p => Array.from(p.text.matchAll(/《([^》]{2,32})》/gu), m => m[1]!));
    for (let i = picks.length - 1; i >= 0; i--) {
      const hit = picks[i]!;
      if (hit.item.text.toLowerCase().includes(named)) continue;
      if (titles.some(t => hit.text.includes(t)) || (plan && !hit.denseRank) ||
          (exactProjectCode && /(?:编号|代号|序列号).{0,8}[a-z]+[-_]?\d+/i.test(hit.text))) {
        picks.splice(i, 1);
        metrics.filtered_project = (Number(metrics.filtered_project) || 0) + 1;
      }
    }
  }
  if (plan) {
    const at = performance.now();
    const ms = Math.floor(Math.min(60, 165 - (at - start)));
    metrics.expansion = 0;
    if (ms > 0) {
      const timeout = AbortSignal.timeout(ms);
      const stop = signal ? AbortSignal.any([signal, timeout]) : timeout;
      let cancel!: () => void;
      const fallback = new Promise<PickWindow[]>(resolve => {
        cancel = () => resolve([]);
        stop.addEventListener("abort", cancel, { once: true });
      });
      try {
        const extraMetrics: SideDiveMetrics = {};
        const additional = await Promise.race([rank(plan.query, { ...options, signal: stop, metrics: extraMetrics }), fallback]);
        metrics.vectorSearches = Number(metrics.vectorSearches ?? 0) + Number(extraMetrics.vectorSearches ?? 0);
        if (!stop.aborted && performance.now() - at <= ms) {
          const extra = additional.filter(p => plan.accept(p) &&
            (!date || dateSignal(date, { fields: [p.item], createdAt: p.item.createdAt }).weight > 0)).slice(0, 2);
          metrics.expansion = extra.length;
          picks.splice(1, 0, ...extra);
        } else metrics.expansionTimeout = 1;
      } catch {
        metrics.expansionError = 1;
      } finally {
        stop.removeEventListener("abort", cancel);
        metrics.expansionMs = Math.round(performance.now() - at);
      }
    } else metrics.expansionTimeout = 1;
  }
  if (signal?.aborted) return [];
  return materialize(picks.map(p => ({ ...p, id: p.item.id, fieldType: p.item.fieldType, fingerprint: p.item.fingerprint })), options);
}
