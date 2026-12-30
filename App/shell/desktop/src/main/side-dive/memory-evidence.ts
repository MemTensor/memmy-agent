import { createHash } from "node:crypto";
import { recordedDay } from "./calendar-day.js";
import type { RecallEvent } from "./realtime-memory.js";

type Metrics = NonNullable<RecallEvent["metrics"]>;
export type RecallRequest = {
  query: string;
  mode?: "search" | "more" | "refine" | "replace";
  progress?: string;
  progressAnchor?: [number, number];
};
type Reference = { content: string; source?: string; fieldType?: string; recordedAt?: string; attachmentName?: string };
export type RecallResult = {
  historicalReference: Reference[] | null;
  status: "found" | "empty" | "no_new_evidence" | "exhausted" | "unavailable";
  newEvidenceCount: number;
  hasMoreRelevantEvidence: boolean;
  remainingRelevantCount: number;
  remainingTopics?: string[];
  retryable: boolean;
  nextAction: string;
  reason?: string;
  expanded?: boolean;
};

const normalized = (s: string) => s.normalize("NFKC").toLowerCase().replace(/[\s，。；、！？,;!?]+/gu, "");
const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const joinHan = (s: string) => s.replace(/(?<=\p{Script=Han}) (?=\p{Script=Han})/gu, "");
export function queryKey(query: string) {
  // Retain numbers, negation, entity spelling and direction. Only discard
  // punctuation and requests to run the same search again.
  return joinHan(query.normalize("NFKC").toLowerCase()
    .replace(/^(?:麻烦|请|帮我|再查一下|查一下|找一下|搜索一下|please\s+)+/iu, "")
    .replace(/[\s，。；、！？,;!?]+/gu, " ").trim());
}

// A retry may move Han word boundaries only. Keep punctuation and request
// prefixes here so that other changes folded by queryKey cannot open a retry.
const segmentation = (query: string) => query.normalize("NFKC").toLowerCase().trim().replace(/\s+/gu, " ");

export type PageRef = { id: string; fieldType: string; fingerprint: string; start: number; end: number };
type Token = { digest: string; fieldType?: string; fingerprint?: string; id?: string; start?: number; end?: number };
type Hit = Token & { text: string; meta: Metrics };

function windows(references: string[], metrics: Metrics): Hit[] {
  return references.slice(0, 8).flatMap((raw, i) => {
    const text = raw.trim();
    if (!text || text.length > 1024) return [];
    const key = "hit" + (i + 1);
    const id = metrics[key + "Id"], start = metrics[key + "Start"], end = metrics[key + "End"];
    const meta = Object.fromEntries(Object.entries(metrics).filter(([field]) => field.startsWith(key)));
    const span = typeof id === "string" && typeof start === "number" && typeof end === "number" && end > start
      ? { id, start, end } : {};
    const fieldType = metrics[key + "FieldType"], fingerprint = metrics[key + "Fingerprint"];
    return [{ text, fieldType: typeof fieldType === "string" ? fieldType : undefined,
      fingerprint: typeof fingerprint === "string" ? fingerprint : undefined, digest: hash(normalized(text)), meta, ...span }];
  });
}

// Read only the selected, renumbered hit. Internal IDs, locations, search
// statistics and arbitrary service metadata must not enter the model context.
function reference(content: string, index: number, metrics: Metrics): Reference {
  const key = "hit" + (index + 1);
  const source = metrics[key + "Source"], type = metrics[key + "FieldType"];
  const name = metrics[key + "AttachmentName"];
  const result: Reference = { content };
  if (typeof source === "string" && /^(?:codex|claude(?:[-_]code)?|cursor|gemini(?:[-_]cli)?|memmy|sidedive|opencode|openclaw|copilot|computer_history|user_memory)$/i.test(source))
    result.source = source;
  if (typeof type === "string" && /^(?:userText|summary|agentText|observation|userMemory)$/.test(type))
    result.fieldType = type;
  const recordedAt = recordedDay(metrics[key + "CreatedAt"]);
  if (recordedAt) result.recordedAt = recordedAt;
  if (typeof name === "string" && name.length <= 128 && /^[\p{L}\p{M}\p{N} _.,()（）【】《》-]+\.[a-z0-9]{1,12}$/iu.test(name) &&
      !/\d{9,}|(?:^|\D)\d{1,2}[.时_-]\d{2}[.分_-]\d{2}|(?:^|\D)\d{6,8}[ _-]\d{4,6}|(?:UTC|GMT)|\b[a-z]{2}[-_][A-Z]{2}\b/.test(name))
    result.attachmentName = name;
  return result;
}

function same(a: Token, b: Token) {
  if (a.digest === b.digest) return true;
  if (a.fieldType !== b.fieldType || a.fingerprint !== b.fingerprint || !a.id || a.id !== b.id || a.start == null || b.start == null || a.end == null || b.end == null) return false;
  return Math.min(a.end, b.end) - Math.max(a.start, b.start) >= 0.85 * (a.end - a.start) &&
    Math.min(a.end, b.end) - Math.max(a.start, b.start) >= 0.85 * (b.end - b.start);
}

export function blocked(reason: string): RecallResult {
  return { historicalReference: null, status: "unavailable", newEvidenceCount: 0,
    hasMoreRelevantEvidence: false, remainingRelevantCount: 0, retryable: false, reason,
    nextAction: reason === "before_input" || reason === "correction" || reason === "invalidated"
      ? "This call is closed. Wait for the user's next instruction. Do not retry or take action for this call."
      : "Do not retry this lookup. Use available facts, the requested fallback, or ask for clarification." };
}

export function sensitiveCategory(text: string) {
  if (/密码|口令|令牌|密钥|验证码|password|token|secret|api.key|bearer|cookie|authorization/i.test(text)) return "credential";
  if (/[0-9]{7,}|[\w-]{22,}|身份证|手机号/.test(text)) return "identifier";
  if (/https?:|[\\/@]/i.test(text)) return "address";
  return "none";
}
function topics(pool: Hit[]) {
  const labels = ["时间", "负责人", "偏好", "操作", "要求", "决定", "代号", "交付", "流程", "设计", "版本"];
  return labels.filter(label => pool.some(p => p.text.includes(label))).slice(0, 3);
}

type Direction = { pool: Hit[]; until: number; misses: number; pageOnly?: boolean; filteredMiss?: string; ambiguous?: boolean };

// A page is a shortlist, never proof of current access. Only the local
// service may rehydrate it. A new peer can also ask for the first page again.
export class MemoryEvidence {
  private readonly known: Token[] = [];
  private readonly seen: Token[] = [];
  private readonly searched = new Set<string>();
  private readonly directions = new Map<string, Direction>();
  private connection?: string;

  connect(peer: string) {
    if (this.connection === peer) return;
    this.connection = peer;
    this.seen.length = 0;
    for (const entry of this.directions.values()) {
      entry.pageOnly = true;
      entry.misses = 0;
    }
  }
  repeated(query: string) {
    const entry = this.directions.get(queryKey(query));
    return !!entry && !entry.pageOnly;
  }
  canResegment(query: string) {
    const entry = this.directions.get(queryKey(query));
    if (!entry?.filteredMiss || entry.pageOnly) return false;
    const next = segmentation(query);
    return next !== entry.filteredMiss && joinHan(next) === joinHan(entry.filteredMiss);
  }
  previouslySearched(query: string) { return this.searched.has(hash(queryKey(query))); }

  page(query: string): PageRef[] {
    const entry = this.directions.get(queryKey(query));
    if (!entry || performance.now() >= entry.until) return [];
    return entry.pool.flatMap(hit => {
      const { id, fieldType, fingerprint, start, end } = hit;
      if (this.seen.some(old => same(hit, old)) || !id || !fieldType || !fingerprint ||
          start == null || end == null) return [];
      return [{ id, fieldType, fingerprint, start, end }];
    });
  }

  select(request: RecallRequest, references: string[], metrics: Metrics, duplicate: boolean) {
    const more = request.mode === "more";
    const now = performance.now();
    const query = queryKey(request.query);
    const prior = this.directions.get(query);
    if ((more || duplicate) && !prior) {
      Object.assign(metrics, { remaining: 0, reused: 1, page: Number(more) });
      const result: RecallResult = { ...blocked("stale_query"), status: "exhausted",
        nextAction: "No page for this direction. Use existing facts or ask for a specific missing detail." };
      return { result, out: [], rollback: () => {} };
    }
    for (const entry of this.directions.values()) if (now >= entry.until) entry.pool = [];
    const direction: Direction = (duplicate || more) && prior
      ? { ...prior, pool: [...prior.pool] }
      : { pool: [], until: now + 30_000, misses: prior?.filteredMiss ? prior.misses : 0 };
    if (metrics.ambiguousProject === 1) direction.ambiguous = true;
    // One correction per empty project-filtered direction. A successful
    // dispatch replaces the direction, even if the correction also misses.
    if (!direction.ambiguous && !more && !duplicate && (!prior || prior.pageOnly) && !references.length && Number(metrics.filtered_project) > 0)
      direction.filteredMiss = segmentation(request.query);
    if (!duplicate) {
      const pool: Hit[] = [];
      for (const hit of windows(references, metrics)) {
        if (more && !direction.pool.some(old => old.digest === hit.digest && old.id === hit.id &&
          old.fingerprint === hit.fingerprint && old.fieldType === hit.fieldType && old.start === hit.start && old.end === hit.end)) continue;
        if (!pool.some(old => same(old, hit))) pool.push(hit);
      }
      direction.pool = pool;
      if (this.searched.size >= 128) this.searched.delete(this.searched.values().next().value!);
      this.searched.add(hash(query));
    }
    this.directions.delete(query);
    if (this.directions.size >= 128) this.directions.delete(this.directions.keys().next().value!);
    this.directions.set(query, direction);
    const pool = direction.pool = direction.pool.filter(hit => !this.seen.some(old => same(hit, old)));
    const reserved: Token[] = [];
    const peer = this.connection;
    let redelivered = 0;
    const out: string[] = [];
    // Don't turn a repeated search into an implicit request for another page.
    let budget = 2048;
    for (const key of Object.keys(metrics)) if (/^hit\d/.test(key)) delete metrics[key];
    while (!duplicate && pool.length && out.length < 4) {
      const hit = pool[0];
      if (hit.text.length > budget) {
        const next = pool.findIndex(item => item.text.length <= budget);
        if (next < 0) break;
        pool.unshift(...pool.splice(next, 1));
        continue;
      }
      pool.shift();
      budget -= hit.text.length;
      out.push(hit.text);
      for (const [k, v] of Object.entries(hit.meta)) metrics[k.replace(/^hit\d+/, "hit" + out.length)] = v;
      const token = { id: hit.id, fieldType: hit.fieldType, fingerprint: hit.fingerprint, start: hit.start, end: hit.end, digest: hit.digest };
      reserved.push(token);
      this.seen.push(token);
      if (this.known.some(old => same(old, token))) redelivered++;
      else this.known.push(token);
      if (this.known.length > 128) this.known.shift();
    }
    if (this.seen.length > 128) this.seen.splice(0, this.seen.length - 128);
    if (out.length) direction.misses = 0;
    else direction.misses++;
    const left = pool.length;
    const fresh = out.length - redelivered;
    const status = out.length ? "found" : !left && (direction.misses >= 2 || more) ? "exhausted" :
      this.seen.length || duplicate ? "no_new_evidence" : "empty";
    const nextAction = out.length
      ? "If sufficient, answer or act now. Do not verify the same facts again. " +
        "recordedAt is the record date, not necessarily the event date. An attachment name is a clue, not its contents."
      : "Use any fallback the user specified now. Do not open or search apps for this history unless the user requested a source. " +
        (status === "empty"
          ? "Only with a specific new clue, rephrase once. Otherwise clarify or continue what you can."
          : "Stop this direction. Use available evidence, clarify, or continue what you can. Only an independent new lead justifies another search.");
    const result: RecallResult = {
      historicalReference: out.length ? out.map((text, i) => reference(text, i, metrics)) : null,
      status, newEvidenceCount: fresh, hasMoreRelevantEvidence: left > 0, remainingRelevantCount: left,
      ...(left && { remainingTopics: topics(pool) }),
      ...(Number(metrics.expansion) > 0 && { expanded: true }),
      retryable: status !== "exhausted" && !duplicate && (status !== "no_new_evidence" || !!left),
      nextAction: nextAction + " Progress may not have been shown. Give one self-contained final answer including all requested facts, preferably in one label." +
        (out.length ? " You may share findings or uncertainties in progress during a needed lookup. Never call only to give progress." : "") +
        (left ? " Use more only for a specific missing fact from this result set." : ""),
    };
    if (direction.ambiguous) {
      result.reason = "ambiguous_project";
      const clarify = "Project unclear. Do not use unconfirmed codes or repeat this query. Refine with an independent clue from the current request or authorized screen, or ask for the branch or spelling. Do not list other projects or codes.";
      if (!out.length) {
        result.status = "empty";
        result.retryable = false;
        result.nextAction = clarify;
      } else result.nextAction += " " + clarify;
    }
    Object.assign(metrics, { remaining: left, noGain: direction.misses, redelivered, fresh, reused: Number(more || duplicate), page: Number(more),
      candidates: references.length });
    metrics.returnedUnits = out.reduce((n, text) => n + text.length, 0);
    // A rejected transport releases this call only. Parallel receipts and
    // the next connection retain their own reservations.
    const rollback = () => {
      if (this.connection !== peer) return;
      for (const token of reserved) for (const entries of [this.seen, this.known]) {
        const i = entries.indexOf(token);
        if (i >= 0) entries.splice(i, 1);
      }
      if (this.directions.get(query) === direction || reserved.length) {
        if (prior && (more || prior.filteredMiss)) this.directions.set(query, prior);
        else this.directions.delete(query);
      }
    };
    return { result, out, rollback };
  }
}
