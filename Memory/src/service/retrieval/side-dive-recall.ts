import { setTimeout, clearTimeout } from "node:timers";
import { traceMetaFromMemory, policyMetaFromMemory } from "../../algorithm/plugin-algorithms.js";
import { embedSideDiveQuery, sideDiveEmbedding } from "../../model/embedder.js";
import type { MemorySearchIdHit, Repositories } from "../../storage/repositories.js";
import type { MemoryRow } from "../../types.js";
import type { SideDiveIndex } from "./side-dive-index.js";
import { passageWidth, referenceWindow } from "./side-dive-passages.js";

export type SideDiveMetrics = Record<string, number | string>;
type Candidate = {
  id: string; text: string; updatedAt: string; createdAt: string; source: string;
  score?: number; rarity?: number; similarities?: number[];
};

interface Options {
  repos: Pick<Repositories, "memories" | "userMemories">;
  userId: string;
  includeUserMemory: boolean;
  ready(row: MemoryRow): boolean;
  index: SideDiveIndex;
  metrics: SideDiveMetrics;
  signal?: AbortSignal;
}

const filler = /^(?:之前|以前|通常|帮我|记得|查找|历史|用户|我的|请问|那个|这个|麻烦|一下|上次|上回|什么|怎么|the|for|and|my|use|what|was|usual|please)$/i;

function termsFor(text: string): string[] {
  const words = new Set<string>();
  // Keep overlapping Han pairs so that project names need no dictionary.
  for (const run of text.toLowerCase().match(/[\p{Script=Han}]{2,}|[a-z0-9]{2,}/gu) ?? []) {
    const chars = Array.from(run);
    const width = /^[a-z0-9]/.test(run) ? chars.length : 2;
    for (let i = 0; i <= chars.length - width; i++) {
      const part = chars.slice(i, i + width).join("");
      if (!filler.test(part)) words.add(part);
      if (words.size >= 48) return [...words];
    }
  }
  return [...words];
}

// The tool requests a leading project/app name. A generic topic shared
// across projects (e.g. "contract approval") is not enough on its own.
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

function excerpt(row: MemoryRow) {
  const trace = traceMetaFromMemory(row);
  if (trace) return trace.userText.trim() || trace.summary;
  const policy = policyMetaFromMemory(row);
  if (policy) return [policy.trigger || policy.title, policy.procedure, policy.boundary].filter(Boolean).join(" ");
  return "";
}

const sensitive = /(?:-----BEGIN [A-Z ]*PRIVATE KEY|\bBearer\s+\S+|\bsk-[\w-]{12,}|(?:password|密码|密钥|api[_ -]?key)\s*[=:：])/i;

export function sideDiveText(row: MemoryRow, owner: string, ready: (row: MemoryRow) => boolean) {
  if (row.userId !== owner || row.deletedAt || row.status !== "activated" || row.visibility === "session" ||
    (row.memoryLayer !== "L1" && row.memoryLayer !== "L2") || !ready(row)) return;
  const text = excerpt(row).replace(/\s+/g, " ").trim();
  if (text && !sensitive.test(text)) return text;
}

// Read the current owner's active references. Reuse existing Bigram indexes
// (and their legacy fallback) and only vectors with matching model provenance.
export async function recallSideDive(query: string, options: Options): Promise<string[]> {
  const { repos, userId, signal, metrics, index } = options;
  if (signal?.aborted || !query.trim() || query.length > 256) return [];
  const terms = termsFor(query);
  if (!terms.length) { metrics.fallback = "no_terms"; return []; }
  const vector = await queryVector(query, metrics);
  if (signal?.aborted) return [];
  const started = performance.now();
  const dense = vector ? index.nearest(vector) : [];
  metrics.dense = dense.length;
  const picks: { text: string; score: number; item: Candidate; start: number; end: number }[] = [];
  const anchor = subjectFor(query);

  function collect(item: Candidate) {
    const { text, score: cosine = 0, rarity = 0 } = item;
    if (!text || sensitive.test(text)) return;
    const lower = text.toLowerCase();
    if (anchor && !lower.includes(anchor)) return;
    const matches = terms.filter(term => lower.includes(term));
    const coverage = matches.length / terms.length;
    if (!matches.length || (coverage < 0.4 && cosine < 0.7 && rarity < 0.45)) return;
    const score = coverage + Math.min(1, rarity) * 0.65 + Math.max(0, cosine) * 0.5;
    picks.push({ ...referenceWindow(text, terms, item.similarities), score, item });
  }

  function candidates(keywords: MemorySearchIdHit[], nearest: () => MemorySearchIdHit[]) {
    metrics.keywords = Number(metrics.keywords ?? 0) + keywords.length;
    const byId = new Map<string, number | undefined>(keywords.map(hit => [hit.id, undefined]));
    if (vector?.length) {
      try {
        const stored = nearest();
        metrics.stored = Number(metrics.stored ?? 0) + stored.length;
        for (const hit of stored) byId.set(hit.id, hit.score);
      } catch {
        metrics.storageError = 1;
      }
    }
    return byId;
  }

  const ranked = new Map<string, { score?: number; rarity?: number }>();
  for (const memoryLayer of ["L1", "L2"] as const) {
    const filter = { userId, memoryLayer, status: "activated" as const };
    const keywords = repos.memories.searchSideDiveGrams(terms, filter, 24);
    const rarity = new Map(keywords.map(hit => [hit.id, hit.score]));
    // Rerank an older shortlist directly, outside the recent-vector window.
    const ids = candidates(keywords, () => memoryLayer === "L1" && keywords.length
      ? repos.memories.rerankSideDiveTraces([...rarity.keys()], vector!, sideDiveEmbedding)
      : repos.memories.searchVectorIds(vector!, memoryLayer === "L1" ? "vec_summary" : "vec", filter, 12,
        { identity: sideDiveEmbedding }));
    for (const [id, score] of ids) ranked.set(id, { score, rarity: rarity.get(id) });
  }
  for (const id of dense) if (!ranked.has(id)) ranked.set(id, {});
  const history: Candidate[] = repos.memories.getManyWithoutVectors([...ranked.keys()]).flatMap(row => {
    const text = sideDiveText(row, userId, options.ready);
    const source = row.properties.internal_info.source_agent_id ?? row.agentId ?? row.appId;
    return text ? [{ id: row.id, updatedAt: row.updatedAt, createdAt: row.createdAt,
      source: typeof source === "string" && /^[\w.-]{1,48}$/.test(source) ? source : row.memoryLayer,
      text, ...ranked.get(row.id) }] : [];
  });
  if (options.includeUserMemory) {
    const ids = candidates(repos.userMemories.searchPatternIds(userId, terms, 12),
      () => repos.userMemories.searchVectorIds(userId, vector!, 8, sideDiveEmbedding));
    for (const item of repos.userMemories.getMany([...ids.keys()])) {
      if (item.userId === userId && item.status === "active" && !item.deletedAt && !item.replacedByMemoryId)
        if (!sensitive.test(item.content)) history.push({ id: item.id, text: item.content.replace(/\s+/g, " ").trim(),
          updatedAt: item.updatedAt, createdAt: item.createdAt, source: "user_memory", score: ids.get(item.id) });
    }
  }
  metrics.dbMs = Math.round(performance.now() - started);
  metrics.eligible = history.length;
  const pending = history.filter(item => item.score == null || item.text.length > passageWidth);
  const rerank = performance.now();
  if (vector?.length && pending.length) {
    try {
      const local = await index.score(vector, pending, signal);
      metrics.local = local.size;
      for (const item of pending) {
        const scores = local.get(item.id);
        if (scores?.length) {
          item.similarities = scores;
          item.score = scores.reduce((best, value) => Math.max(best, value));
        }
      }
    } catch {
      metrics.fallback = "document_error";
    }
  }
  if (signal?.aborted) return [];
  metrics.rerankMs = Math.round(performance.now() - rerank);
  metrics.scored = history.filter(item => item.score != null).length;
  if (history.length && !metrics.scored) metrics.fallback ??= "no_compatible_vectors";
  for (const item of history) collect(item);
  picks.sort((a, b) => b.score - a.score || b.item.updatedAt.localeCompare(a.item.updatedAt));
  const cutoff = (picks[0]?.score ?? 0) * 0.7;
  const references: string[] = [];
  for (const hit of picks) {
    if (hit.score < cutoff || references.includes(hit.text)) continue;
    references.push(hit.text);
    const key = "hit" + references.length;
    metrics[key + "Id"] = hit.item.id;
    metrics[key + "Source"] = hit.item.source;
    metrics[key + "CreatedAt"] = hit.item.createdAt;
    metrics[key + "Start"] = hit.start;
    metrics[key + "End"] = hit.end;
    metrics[key + "Length"] = hit.item.text.length;
    if (references.length === 2) break;
  }
  return references;
}
