import { traceMetaFromMemory } from "../../algorithm/plugin-algorithms.js";
import { kindFromMemory } from "../../storage/repositories.js";
import { digest } from "../../storage/side-dive-vector-cache.js";
import type { MemoryRow } from "../../types.js";
import { LEGACY_SIDE_DIVE_SOURCE, SIDE_DIVE_SOURCE } from "../../utils/agent-source-id.js";
import { embeddingTextForMemory, traceSummaryEmbeddingText } from "../embedding/embedding-pipeline.js";
import { isComputerHistoryObservation, isObservationMemoryProcessed } from "../observation-memory-state.js";
import { canonicalWorkMemoryText } from "../work-memory/work-memory-pipeline.js";

export const sensitive = /(?:-----BEGIN [A-Z ]*PRIVATE KEY|\bBearer\s+\S+|\bsk-[\w-]{12,}|(?:password|密码|密钥|api[_ -]?key)\s*[=:：])/i;
const filler = /^(?:之前|以前|通常|帮我|记得|查找|历史|用户|我的|请问|那个|这个|麻烦|一下|上次|上回|什么|怎么|the|for|and|my|use|what|was|usual|please)$/i;

export function termsFor(text: string, limit = Infinity) {
  const words = new Set<string>();
  for (const run of text.toLowerCase().match(/[\p{Script=Han}]{2,}|[a-z0-9]{2,}/gu) ?? []) {
    const chars = Array.from(run);
    const width = /^[a-z0-9]/.test(run) ? chars.length : 2;
    for (let i = 0; i <= chars.length - width; i++) {
      const part = chars.slice(i, i + width).join("");
      if (!filler.test(part)) words.add(part);
      if (words.size >= limit) return [...words];
    }
  }
  return [...words];
}

export type Field = { fieldType: string; text: string; fingerprint: string };
export type Document = { id: string; eligible: boolean; fields: Field[]; source: string; createdAt: string; updatedAt: string };

export function makeField(fieldType: string, value: unknown): Field[] {
  if (typeof value !== "string") return [];
  const text = value.replace(/\s+/gu, " ").trim();
  return text && !sensitive.test(text) ? [{ fieldType, text, fingerprint: digest(text) }] : [];
}

export function sideDiveDocument(row: MemoryRow, owner: string, ready: (row: MemoryRow) => boolean): Document | string {
  if (row.userId !== owner || row.deletedAt || row.status !== "activated" || row.visibility === "session") return "visibility";
  if (!ready(row)) return "not_ready";
  const kind = kindFromMemory(row);
  const internal = row.properties.internal_info;
  const eligible = row.memoryLayer === "L1" && (kind === "trace" || kind === "observed_activity");
  let fields: Field[];
  if (kind === "trace") {
    const trace = traceMetaFromMemory(row);
    if (!trace) return "type";
    const raw = internal.trace as Record<string, unknown>;
    const final = typeof raw?.finalAnswer === "string" && raw.finalAnswer.trim() ? raw.finalAnswer : trace.agentText;
    fields = [...makeField("userText", trace.userText), ...makeField("summary", trace.summary), ...makeField("agentText", final)];
  } else if (kind === "observed_activity") {
    if (!isComputerHistoryObservation(row)) return "type";
    if (!isObservationMemoryProcessed(row)) return "not_ready";
    fields = makeField("observation", embeddingTextForMemory(row));
  } else if (kind === "work_memory") {
    const get = (key: string) => typeof internal[key] === "string" ? internal[key] as string : "";
    fields = makeField(kind, canonicalWorkMemoryText(get("work_topic"), get("requirement"), get("reason")));
  } else if (kind === "span") {
    fields = makeField(kind, traceSummaryEmbeddingText(row));
  } else if (kind === "policy" || kind === "world_model" || kind === "skill") {
    fields = makeField(kind, embeddingTextForMemory(row));
  } else return "type";
  if (!fields.length) return "empty";
  const storedSource = kind === "observed_activity" ? "computer_history" : internal.source_agent_id ?? row.agentId ?? row.appId;
  const source = storedSource === LEGACY_SIDE_DIVE_SOURCE ? SIDE_DIVE_SOURCE : storedSource;
  return { id: row.id, fields, eligible, createdAt: row.createdAt, updatedAt: row.updatedAt,
    source: typeof source === "string" && /^[\w.-]{1,48}$/.test(source) ? source : row.memoryLayer };
}
