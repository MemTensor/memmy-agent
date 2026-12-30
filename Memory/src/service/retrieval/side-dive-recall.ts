import { setTimeout, clearTimeout } from "node:timers";
import type { RetrievalResult } from "../../algorithm/plugin-algorithms.js";
import { embedSideDiveQuery, sideDiveEmbedding } from "../../model/embedder.js";
import type { Repositories } from "../../storage/repositories.js";
import type { DenseHit } from "../../storage/side-dive-vector-cache.js";
import { mergeRetrievalResults } from "./query-rewrite.js";
import { codes, projectGuard, requestedName } from "./side-dive-project.js";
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
  inputSource?: "typed" | "spoken_summary";
}

const filler = /^(?:之前|以前|通常|帮我|记得|查找|历史|用户|我的|请问|那个|这个|麻烦|一下|上次|上回|什么|怎么|the|for|and|my|use|what|was|usual|please)$/i;
const operation = /^(?:整理|查找|查询|回忆|打开|启动|告诉我|搜索|写下|看一下|请|帮我|我要|我想|麻烦)/u;

function subjectFor(query: string): string | undefined {
  const text = query.trim().toLowerCase();
  if (operation.test(text) || /^(?:我|帮|把|给|找|查|按|在|为|发给|搜|如何|能否|之前|上回|上次|那个|(?:what|how|find|show|my)\b)/u.test(text)) return;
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

const identifier = /代号|编号|标识|代码|序列号|\bid\b/iu;
const projectAtStart = /^([\p{L}\d_-]{2,16}?)项目/u;

// Resolve the subject once, using only eligible candidates of this search.
// Never rewrite the text used for BGE, keyword lookup or exact code checks.
function projectQuery(query: string, texts: string[], metrics: SideDiveMetrics) {
  const literal = query.match(projectAtStart)?.[0];
  if (literal && (!operation.test(query) || texts.some(text => text.startsWith(literal)))) return query;
  const stripped = query
    .replace(/^(?:(?:麻烦|请问|请|帮我|我想|我要)\s*)+/u, "")
    .replace(/^(?:打开|启动|在)\s*[a-z0-9_.-]+(?:\s+|[里中，,])\s*[里中，,]?\s*/u, "")
    .replace(/^(?:(?:再|并)?(?:用[^，,。]{1,12}告诉我|查找|整理|回忆|查询|告诉我|搜索|写下|看一下)\s*){1,3}/u, "");
  if (stripped !== query && projectAtStart.test(stripped)) {
    metrics.projectPrefix = 1;
    return stripped;
  }
  const token = query.match(/^([\p{Script=Han}]{4,16}?)(?=\s|(?:代号|编号|标识|代码|序列号)$)/u)?.[1];
  if (!token || token.includes("项目") || operation.test(token) || !identifier.test(query) || codes(query).length) return query;
  if (texts.some(text => text.includes(token + "项目"))) return token + " " + query.slice(token.length).trimStart();
  // "白云周报 代号" can mean 白云 + 周报. Require an explicit project
  // marker and the remaining topic in the same document, with no rival split.
  let split: number | undefined;
  for (let i = 2; i <= token.length - 2; i++) {
    const project = token.slice(0, i) + "项目", topic = token.slice(i);
    // A suffix of a different project name and a topic contained only in
    // the name itself are not evidence of two separate terms.
    const marker = new RegExp("(?<![\\p{L}\\p{N}_-])" + project, "u");
    if (!texts.some(text => {
      if (!text.includes(project) || !text.includes(topic)) return false;
      const at = text.search(marker);
      return at >= 0 && (text.indexOf(topic) < at || text.includes(topic, at + project.length));
    })) continue;
    if (split != null) return query;
    split = i;
  }
  if (split == null) return query;
  metrics.projectSplit = 1;
  return query.slice(0, split) + " " + query.slice(split);
}

function conflictCheck(raw: string, query: string, subject: string | undefined) {
  const expected = codes(raw);
  const project = query.match(projectAtStart)?.[1];
  const target = query.match(/^([\p{Script=Han}]{2,6}?)(?:项目)?\s*(周报|日报|月报|交接单|投标)/u);
  const artifact = target && new RegExp("[\\p{Script=Han}]{2,6}(?:项目)?" + target[2], "u");
  const leading = query.match(/^([\p{Script=Han}a-z0-9_-]{2,16})\s+/u)?.[1];
  const named = project ?? (leading === subject ? subject : undefined);
  const checkIdentifier = identifier.test(query);
  return (text: string) => {
    if (expected.length) {
      const actual = codes(text);
      if (actual.length && !actual.some(value => expected.includes(value))) return "code";
    }
    if (project && !text.includes(project + "项目") && /[\p{L}\d]{2,}项目/u.test(text)) return "projectExplicit";
    if (target && !text.includes(target[1]!) && artifact?.test(text)) return "projectArtifact";
    if (checkIdentifier && named) {
      const other = text.match(projectAtStart)?.[1];
      // A substring of another heading (新白云项目 or 白云湖项目) is
      // insufficient for an identifier. Keep independent mentions.
      if (other && other !== named && !text.includes(named, operation.test(other) ? 0 : other.length))
        return "projectIdentifier";
    }
  };
}

async function rank(query: string, options: Options, date?: DatePlan) {
  const { repos, userId, signal, metrics, index } = options;
  const raw = (date?.subject ?? query).trim().toLowerCase();
  if (signal?.aborted || !query.trim() || query.length > 256) return { picks: [], scope: raw };
  const subjectTerms = termsFor(date?.subject ?? query, 48);
  const terms = date ? [...new Set([...subjectTerms, ...date.keywords, ...termsFor(date.keywords.join(" "))])] : subjectTerms;
  const started = performance.now();
  const encoding = queryVector(query, metrics);
  // Keep the ordinary 24 lexical hits for RRF. A bounded wider sample
  // can veto an unsafe voice match but cannot seed an extra result.
  const checkVoice = options.inputSource === "spoken_summary" && !!requestedName(raw);
  const lexical = index.keywords(terms, checkVoice ? 96 : 24);
  const keywords = lexical.slice(0, 24);
  if (options.includeUserMemory && terms.length) {
    for (const hit of repos.userMemories.searchPatternIds(userId, terms, 12)) keywords.push({ id: hit.id, score: hit.score });
    keywords.sort((a, b) => b.score - a.score);
    keywords.splice(24);
  }
  metrics.keywordMs = Math.round(performance.now() - started);
  metrics.keywords = keywords.length;
  const vector = await encoding;
  if (signal?.aborted) return { picks: [], scope: raw };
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
  const docs = documents([...new Set([...ids, ...lexical.slice(24).map(h => h.id)])], options);
  metrics.dbMs = Math.round(performance.now() - fuseAt);
  metrics.eligible = docs.size;
  const windowAt = performance.now();
  const candidates = ids.flatMap((id, i) => {
    const doc = docs.get(id);
    return doc?.eligible ? [{ doc, id, i, text: doc.fields.map(f => f.text).join(" ").toLowerCase() }] : [];
  });
  const texts = candidates.map(c => c.text);
  const available = checkVoice ? [...docs.values()].flatMap(d => d.eligible ? d.fields.map(f => f.text.toLowerCase()) : []) : texts;
  const guard = projectGuard(projectQuery(raw, texts, metrics), available, options.inputSource === "spoken_summary", metrics);
  const { scope } = guard;
  const subject = subjectFor(scope);
  const conflict = conflictCheck(raw, scope, subject);
  let checked = 0, kept = 0;
  const windows: { primary: PickWindow; others: PickWindow[]; penalty: number; boost: number }[] = [];
  let dateMs = Number(metrics.dateMs ?? 0);
  for (const { doc, id, i, text } of candidates) {
    const dateStart = date ? performance.now() : 0;
    const calendar = date && dateSignal(date, doc);
    if (calendar) {
      if (calendar.conflict) metrics.dateCandidateConflicts = Number(metrics.dateCandidateConflicts ?? 0) + 1;
      dateMs += performance.now() - dateStart;
    }
    const mismatch = guard.unresolved ? (guard.accept(text) ? undefined : "projectAmbiguous") : conflict(text);
    if (mismatch !== "code") checked++;
    if (!mismatch) kept++;
    const reason = mismatch ?? (calendar?.exclude ? "date" : undefined);
    if (reason) {
      const project = reason.startsWith("project");
      if (project) metrics[reason] = Number(metrics[reason] ?? 0) + 1;
      const key = project ? "filtered_project" : "filtered_" + reason;
      metrics[key] = Number(metrics[key] ?? 0) + 1;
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
      return results.filter(({ hit }) => {
        if (guard.accept(hit.text.toLowerCase())) return true;
        metrics.filtered_identifier = Number(metrics.filtered_identifier ?? 0) + 1;
        return false;
      });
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
  metrics.projectChecked = checked;
  metrics.projectKept = kept;
  return { scope, guard, picks: [...windows.map(w => w.primary), ...windows.flatMap(w => w.others)] };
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
  const voicePage = options.inputSource === "spoken_summary" && !!requestedName(query);
  const end = index.begin(!recheck || voicePage);
  try {
    if (recheck) {
      metrics.rechecked = recheck.length;
      const raw = (datePlan(query)?.subject ?? query).trim().toLowerCase();
      const documentsToCheck = new Set(recheck.map(hit => hit.id));
      // Include newly visible homophones even if the other project wasn't on
      // this page. Reuse the local lexical channel without another embedding.
      if (voicePage) {
        for (const hit of index.keywords(termsFor(raw, 48), 96)) documentsToCheck.add(hit.id);
      }
      const docs = documents([...documentsToCheck], options);
      const texts = [...docs.values()].flatMap(d => d.eligible ? d.fields.map(f => f.text.toLowerCase()) : []);
      const guard = projectGuard(projectQuery(raw, texts, metrics), texts, options.inputSource === "spoken_summary", metrics);
      const conflict = conflictCheck(raw, guard.scope, subjectFor(guard.scope));
      return materialize(recheck.filter(hit => {
        const field = docs.get(hit.id)?.fields.find(f => f.fieldType === hit.fieldType && f.fingerprint === hit.fingerprint);
        if (!field || hit.end > field.text.length) return false;
        const text = windowText(field.text, hit.start, hit.end).toLowerCase();
        return guard.accept(text) && (guard.unresolved || !conflict(text));
      }), options);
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
  const { picks, scope, guard } = await rank(query, options, date);
  metrics.initialCandidates = picks.length;
  const plan = !signal?.aborted && !guard?.unresolved && expansion(scope, picks);
  // When a project explicitly scopes a document, the lexical channel must
  // respect that same scope too. Do not generalize from an inferred subject.
  const named = subjectFor(scope);
  const anchors = named ? picks.filter(p => p.item.text.toLowerCase().includes(named)) : [];
  const exactProjectCode = /^[\p{L}\d_-]{2,16}项目\s+.*(?:编号|代号|序列号)/u.test(scope);
  if (!guard?.unresolved && named && anchors?.length && (exactProjectCode || anchors.some(p => /《.+》/.test(p.text)))) {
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
        const additional = await Promise.race([rank(plan.query, { ...options, signal: stop, metrics: extraMetrics }).then(r => r.picks), fallback]);
        metrics.vectorSearches = Number(metrics.vectorSearches ?? 0) + Number(extraMetrics.vectorSearches ?? 0);
        if (!stop.aborted && performance.now() - at <= ms) {
          const conflict = conflictCheck(scope, scope, named);
          const extra = additional.filter(p => plan.accept(p) && !conflict(p.text.toLowerCase()) &&
            guard?.accept(p.text.toLowerCase(), true) &&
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
