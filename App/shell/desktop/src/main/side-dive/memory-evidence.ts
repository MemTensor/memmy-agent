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
export type ApplicationResult = { foreground: true; foregroundDisplay?: { imageRect: readonly number[]; primary: boolean } }
  | { reason: string; foreground?: false; launchMayHaveOccurred?: true };

export type RecallResult = {
  application?: ApplicationResult;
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

// A local serialized size guard, not a claim about the provider tokenizer.
// Count UTF-8 JSON including escaping, provenance, guidance and application.
export const maxReceiptBytes = 6144;
export const firstAction = "For an action request, if you know a safe next step, take that one step now before another lookup. " +
  "Do not wait to plan the whole task. If the next step depends on missing information, look it up first. Continue with the rest of the request.";

export function attachApplication(result: RecallResult, application: ApplicationResult) {
  result.application = application;
  if (!application.foreground) result.nextAction += application.launchMayHaveOccurred
    ? " Launch may have occurred. Do not replay or assume focus. Check the screen."
    : " Application action failed. Do not claim it opened or bypass a denial. Address the rest of the request.";
  return result;
}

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
const labels = ["时间", "负责人", "偏好", "操作", "要求", "决定", "代号", "交付", "流程", "设计", "版本"];
type Candidate = Token & { topics: string[] };
function candidate({ text, meta: _meta, ...token }: Hit): Candidate {
  return { ...token, topics: labels.filter(label => text.includes(label)) };
}

// Match validRecheck in the memory service before advertising a continuation.
function checkable(hit: Token) {
  return !!hit.id && hit.id.length <= 256 && !!hit.fieldType &&
    /^(userText|agentText|summary|observation|userMemory)$/.test(hit.fieldType) &&
    !!hit.fingerprint && /^[a-f0-9]{64}$/.test(hit.fingerprint) &&
    hit.start != null && Number.isSafeInteger(hit.start) && hit.start >= 0 &&
    hit.end != null && Number.isSafeInteger(hit.end) && hit.end > hit.start && hit.end - hit.start <= 1024;
}

type Direction = { pool: Candidate[]; until: number; misses: number; exact?: string; pageOnly?: boolean; filteredMiss?: string; ambiguous?: boolean };

// A page is a shortlist, never proof of current access. Only the local
// service may rehydrate it. A new peer can also ask for the first page again.
export class MemoryEvidence {
  private readonly known: Token[] = [];
  private readonly seen: Token[] = [];
  private readonly searched = new Set<string>();
  private readonly directions = new Map<string, Direction>();
  private connection?: string;
  private guided?: symbol;

  constructor(private readonly scope: "standard" | "multi" = "standard") {}

  connect(peer: string) {
    if (this.connection === peer) return;
    this.connection = peer;
    this.guided = undefined;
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

  // A newer unassigned search shadows only the old cursor. Keep delivered
  // facts and allow a fresh search to establish a new page for this task.
  supersedePage(query: string) {
    const key = queryKey(query);
    const prior = this.directions.get(key);
    if (!prior || (!prior.pool.length && !prior.pageOnly)) return;
    const peer = this.connection;
    const masked = { ...prior, pool: [], pageOnly: true };
    this.directions.set(key, masked);
    return () => {
      if (this.connection === peer && this.directions.get(key) === masked) this.directions.set(key, prior);
    };
  }

  // Only the explicitly resumed direction is eligible. Its text must still
  // survive the normal PageRef recheck in the local service.
  continuePage(previous: MemoryEvidence, query: string) {
    if (this.scope === "multi" || previous.scope === "multi") return false;
    if (this.searched.size || this.directions.size || !previous.page(query).length) return false;
    const key = queryKey(query);
    this.directions.set(key, previous.directions.get(key)!);
    this.searched.add(hash(key));
    this.seen.push(...previous.seen);
    this.known.push(...previous.known);
    this.guided = previous.guided;
    return true;
  }

  page(query: string): PageRef[] {
    const entry = this.directions.get(queryKey(query));
    if (!entry || (entry.exact != null && entry.exact !== query) || performance.now() >= entry.until) return [];
    return entry.pool.flatMap(hit => {
      const { id, fieldType, fingerprint, start, end } = hit;
      if (this.seen.some(old => same(hit, old)) || !id || !fieldType || !fingerprint ||
          start == null || end == null) return [];
      return [{ id, fieldType, fingerprint, start, end }];
    });
  }

  select(request: RecallRequest, references: string[], metrics: Metrics, duplicate: boolean, application?: ApplicationResult) {
    const more = request.mode === "more";
    const now = performance.now();
    const query = queryKey(request.query);
    const prior = this.directions.get(query);
    if ((more || duplicate) && (!prior || (prior.exact != null && prior.exact !== request.query))) {
      Object.assign(metrics, { remaining: 0, reused: 1, page: Number(more) });
      const result: RecallResult = { ...blocked("stale_query"), status: "exhausted",
        nextAction: "No page for this direction. Use existing facts or ask for a specific missing detail." };
      if (application) attachApplication(result, application);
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
    const hits: Hit[] = [];
    if (!duplicate) {
      if (this.scope === "multi") direction.exact = request.query;
      for (const hit of windows(references, metrics)) {
        if (more && !direction.pool.some(old => old.digest === hit.digest && old.id === hit.id &&
          old.fingerprint === hit.fingerprint && old.fieldType === hit.fieldType && old.start === hit.start && old.end === hit.end)) continue;
        if (!hits.some(old => same(old, hit))) hits.push(hit);
      }
      if (this.searched.size >= 128) this.searched.delete(this.searched.values().next().value!);
      this.searched.add(hash(query));
    }
    this.directions.delete(query);
    if (this.directions.size >= 128) this.directions.delete(this.directions.keys().next().value!);
    this.directions.set(query, direction);
    // Select by the existing body limits first. Only reserve the final
    // whole passages, keeping every deferred candidate in its original order.
    const unseen = (hit: Token) => !this.seen.some(old => same(old, hit));
    const eligible = hits.filter(unseen);
    const selected: Hit[] = [];
    let budget = 2048;
    if (!duplicate) for (const hit of eligible) {
      if (hit.text.length > budget) continue;
      selected.push(hit);
      budget -= hit.text.length;
      if (selected.length === 4) break;
    }
    const peer = this.connection;
    const first = !this.guided;
    const project = (app?: ApplicationResult) => {
      const metadata: Metrics = { expansion: metrics.expansion ?? 0 };
      const out = selected.map(hit => hit.text);
      selected.forEach((hit, i) => {
        for (const [k, v] of Object.entries(hit.meta)) metadata[k.replace(/^hit\d+/, "hit" + (i + 1))] = v;
      });
      const redelivered = selected.filter(hit => this.known.some(old => same(old, hit))).length;
      // Keep only identifiers, digests and generic topic labels between
      // calls. Every page needs fresh text and source metadata from recall.
      const pool = duplicate ? direction.pool.filter(unseen)
        : eligible.filter(hit => !selected.includes(hit) && (this.scope !== "multi" || checkable(hit))).map(candidate);
      const misses = out.length ? 0 : direction.misses + 1;
      const left = pool.length;
      const fresh = out.length - redelivered;
      const status = out.length ? "found" : !left && (misses >= 2 || more) ? "exhausted" :
        this.seen.length || duplicate ? "no_new_evidence" : "empty";
      const nextAction = out.length
        ? (first ? firstAction : "If sufficient, answer or act now.") + " Do not verify the same facts again. " +
          "recordedAt is the record date, not necessarily the event date. An attachment name is a clue, not its contents."
        : "Use any fallback the user specified now. Do not open or search apps for this history unless the user requested a source. " +
          (status === "empty"
            ? "Only with a specific new clue, rephrase once. Otherwise clarify or continue what you can."
            : "Stop this direction. Use available evidence, clarify, or continue what you can. Only an independent new lead justifies another search.");
      const result: RecallResult = {
        historicalReference: out.length ? out.map((text, i) => reference(text, i, metadata)) : null,
        status, newEvidenceCount: fresh, hasMoreRelevantEvidence: left > 0, remainingRelevantCount: left,
        ...(left && { remainingTopics: labels.filter(label => pool.some(p => p.topics.includes(label))).slice(0, 3) }),
        ...(Number(metadata.expansion) > 0 && { expanded: true }),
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
      if (app) attachApplication(result, app);
      const bytes = Buffer.byteLength(JSON.stringify(result));
      return { result, out, pool, metadata, redelivered, misses, bytes };
    };
    let final = project(application);
    while (selected.length && final.bytes > maxReceiptBytes) {
      if (selected.length === 1) {
        const canPage = !!application && project().bytes <= maxReceiptBytes && checkable(selected[0]);
        selected.pop();
        final = project(application);
        const fallback = blocked("receipt_too_large");
        if (canPage) {
          fallback.retryable = fallback.hasMoreRelevantEvidence = true;
          fallback.remainingRelevantCount = final.pool.length;
          fallback.nextAction = "No references delivered. Use recall_memory with more for this query. Do not launch again.";
        } else final.pool = [];
        if (application) attachApplication(fallback, application);
        final.result = fallback;
        final.bytes = Buffer.byteLength(JSON.stringify(fallback));
        break;
      }
      selected.pop();
      final = project(application);
    }
    const { result, out, pool, redelivered } = final;
    direction.pool = pool;
    direction.misses = final.misses;
    const guide = first && out.length ? Symbol() : undefined;
    if (guide) this.guided = guide;
    const reserved: Token[] = [];
    for (const { id, fieldType, fingerprint, start, end, digest } of selected) {
      const token = { id, fieldType, fingerprint, start, end, digest };
      reserved.push(token);
      this.seen.push(token);
      if (!this.known.some(old => same(old, token))) this.known.push(token);
      if (this.known.length > 128) this.known.shift();
    }
    if (this.seen.length > 128) this.seen.splice(0, this.seen.length - 128);
    for (const key of Object.keys(metrics)) if (/^hit\d/.test(key)) delete metrics[key];
    Object.assign(metrics, final.metadata, { remaining: pool.length, noGain: direction.misses, redelivered,
      fresh: result.newEvidenceCount, reused: Number(more || duplicate), page: Number(more), candidates: references.length,
      firstGuidance: Number(!!guide), receiptBytes: final.bytes, deferred: pool.length });
    metrics.returnedUnits = out.reduce((n, text) => n + text.length, 0);
    // A rejected transport releases this call only. Parallel receipts and
    // the next connection retain their own reservations.
    let released = false;
    const rollback = () => {
      if (this.connection !== peer || released) return;
      released = true;
      if (guide && this.guided === guide) this.guided = undefined;
      for (const token of reserved) for (const entries of [this.seen, this.known]) {
        const i = entries.indexOf(token);
        if (i >= 0) entries.splice(i, 1);
      }
      if (this.directions.get(query) === direction) {
        if (prior && (duplicate || more || prior.filteredMiss)) this.directions.set(query, prior);
        else this.directions.delete(query);
      }
    };
    return { result, out, rollback };
  }
}
