import { posix, win32 } from "node:path";
import { traceMetaFromMemory } from "../../algorithm/plugin-algorithms.js";
import type { RawTurnRecord, Repositories } from "../../storage/repositories.js";
import type { MemoryRow } from "../../types.js";
import { isRecord } from "../../utils/json.js";
import { isMemmyRecallToolName } from "../../utils/memmy-context-tags.js";
import { matchToolResultIndices, toolInvocationId } from "../../utils/tool-call-pairing.js";
import { rawTurnIdFromMemory } from "../evolution/trace-meta-with-source.js";

export const HISTORICAL_EVIDENCE_BOUNDARY = "Historical assistant responses and summaries are claims, not independent verification. A past tool result describes only its recorded target and time. A missing file in the current workspace, an access error, or a recalled assertion does not establish that the original file was deleted. Answer supported historical facts without adding a current file-state claim; if current state matters, check the recorded original path with a current tool result. Never expand an abbreviated path or substitute the current workspace for the source workspace.";

export interface PairedToolResult {
  callIndex: number;
  callId: string;
  output: unknown;
  error?: string;
}

export interface SourcePaths {
  sourceWorkspace: string;
  toolTargetPaths: string[];
  toolTargetPathsOmitted?: boolean;
}

export interface MemoryProvenance extends SourcePaths {
  toolResults: PairedToolResult[];
}

type ProvenanceRuntime = Pick<Repositories["runtime"], "getRawTurn"> & Partial<Pick<Repositories["runtime"], "getSession">>;

// A legacy positional return may be a bare object. A tool-call or result
// envelope, however, must supply an explicit output or error.
const TOOL_RESULT_ENVELOPE_KEYS = new Set([
  "id", "call_id", "tool_call_id", "toolCallId", "name", "toolName", "tool_name", "status", "success",
  "input", "args", "arguments", "parameters", "function", "error", "errorCode", "error_code", "output", "result", "content",
  "assistantTextBefore", "assistant_text_before", "thinkingBefore", "thinking_before", "startedAt", "started_at", "endedAt", "ended_at"
]);

function readStored<T>(read: () => T | undefined): T | undefined {
  try {
    return read();
  } catch {
    return undefined;
  }
}

/** Preserve stored provenance; never derive a path from assistant prose or the current request. */
function sourceWorkspace(runtime: ProvenanceRuntime, sessionId: string | undefined, userId: string, localMemory: boolean): string {
  if (!sessionId) return "";
  const session = readStored(() => runtime.getSession?.(sessionId));
  if (!session || session.id !== sessionId || (!localMemory && session.userId !== userId)) return "";
  const path = session.workspacePath;
  if (typeof path === "string" && (posix.isAbsolute(path) || win32.isAbsolute(path))) return path;
  const uri = session.meta?.workspace_uri;
  if (typeof uri === "string") {
    try { if (new URL(uri).protocol === "file:") return uri; } catch { /* absent provenance */ }
  }
  return "";
}

function storedToolTargetPaths(toolCalls: unknown[]): Pick<SourcePaths, "toolTargetPaths" | "toolTargetPathsOmitted"> {
  if (!Array.isArray(toolCalls)) return { toolTargetPaths: [] };
  const targets = new Set<string>();
  for (const call of toolCalls) {
    if (!isRecord(call) || typeof call.name !== "string" || isMemmyRecallToolName(call.name) || !isRecord(call.input)) continue;
    for (const key of ["path", "filePath", "file_path", "directory", "cwd"]) {
      const path = call.input[key];
      if (typeof path !== "string" || path.length > 2048 || !(posix.isAbsolute(path) || win32.isAbsolute(path))) continue;
      targets.add(path);
    }
  }
  let remaining = 1600;
  const emitted: string[] = [];
  for (const target of targets) {
    if (target.length > remaining || emitted.length >= 8) continue;
    emitted.push(target); remaining -= target.length;
  }
  return { toolTargetPaths: emitted, ...(targets.size > emitted.length ? { toolTargetPathsOmitted: true } : {}) };
}

export function pairedToolResults(raw: Pick<RawTurnRecord, "toolCalls" | "toolResults" | "deletedAt" | "redactedAt">): PairedToolResult[] {
  if (raw.deletedAt || raw.redactedAt || !Array.isArray(raw.toolCalls) || !Array.isArray(raw.toolResults)) return [];
  const resultIndices = readStored(() => matchToolResultIndices(raw.toolCalls, raw.toolResults));
  if (!resultIndices) return [];
  const results: PairedToolResult[] = [];
  let callIndex = 0;
  for (const [index, call] of raw.toolCalls.entries()) {
    if (!isRecord(call) || typeof call.name !== "string") continue;
    const position = callIndex++;
    const resultIndex = resultIndices[index];
    if (resultIndex === undefined || isMemmyRecallToolName(call.name)) continue;

    const result = raw.toolResults[resultIndex];
    const record = isRecord(result) ? result : undefined;
    const resultName = record?.name ?? record?.toolName ?? record?.tool_name;
    if (typeof resultName === "string" && resultName !== call.name) continue;
    const callId = toolInvocationId(call);
    const output = record ? record.output ?? record.result ?? record.content : result;
    const errorValue = record?.error ?? (record?.success === false ? record.message : undefined);
    const error = isRecord(errorValue) ? errorValue.message : errorValue;
    const errorText = typeof error === "string" && error.trim() ? error : undefined;
    const keys = !callId && record ? Object.keys(record) : [];
    const value = keys.length && !keys.some(key => TOOL_RESULT_ENVELOPE_KEYS.has(key)) ? record : output;
    if ((value == null || value === "") && !errorText) continue;
    results.push({ callIndex: position, callId: callId ?? `tool-${position + 1}`, output: value, error: errorText });
  }
  return results;
}

export function toolObservationMetadata(observations: PairedToolResult[], at: string) {
  const info = { observed_at: at, evidence_status: "verified", evidence_status_scope: "tool_observation_only" };
  return {
    info,
    internal: {
      ...info,
      assistant_evidence_status: "unverified",
      claims: observations.map(result => ({
        source_role: "tool", evidence_status: "verified", observed_at: at, tool_call_id: result.callId
      }))
    }
  };
}

export function readTurnProvenance(runtime: ProvenanceRuntime, raw: RawTurnRecord | undefined, localMemory = false): MemoryProvenance {
  const source: MemoryProvenance = { sourceWorkspace: "", toolTargetPaths: [], toolResults: [] };
  if (!raw || raw.deletedAt || raw.redactedAt) return source;
  source.sourceWorkspace = sourceWorkspace(runtime, raw.sessionId, raw.userId, localMemory);
  Object.assign(source, storedToolTargetPaths(raw.toolCalls));
  source.toolResults = pairedToolResults(raw);
  return source;
}

export function provenanceRawTurnId(memory: MemoryRow): string | undefined {
  const span = memory.properties.internal_info.span;
  return [rawTurnIdFromMemory(memory), memory.info?.raw_turn_id, isRecord(span) && span.raw_turn_id]
    .find((id): id is string => typeof id === "string" && Boolean(id));
}

export function readMemorySourceTurn(
  runtime: ProvenanceRuntime,
  memory: MemoryRow,
  canRead?: (raw: RawTurnRecord) => boolean,
  localMemory = false
): RawTurnRecord | undefined {
  const id = provenanceRawTurnId(memory);
  if (!id || memory.deletedAt || memory.status === "deleted") return undefined;
  const raw = readStoredSourceTurn(runtime, id, canRead);
  if (!raw || (memory.sessionId && raw.sessionId !== memory.sessionId)) return undefined;
  // Historical local account IDs may differ, but the stored session must still match.
  if (raw.userId !== memory.userId && !(localMemory && memory.sessionId && raw.sessionId === memory.sessionId)) return undefined;
  if (memory.properties.internal_info.memory_kind !== "span") return raw;
  const span = memory.properties.internal_info.span;
  if (!isRecord(span) || raw.id !== span.raw_turn_id) return undefined;
  const { tool_call_start: start, tool_call_end: end } = span;
  const calls = Array.isArray(raw.toolCalls) && typeof start === "number" && typeof end === "number"
    && Number.isInteger(start) && Number.isInteger(end) && start >= 0 && end >= start && end < raw.toolCalls.length
    ? raw.toolCalls.slice(start, end + 1) : [];
  return { ...raw, toolCalls: calls, toolResults: [] };
}

export function readStoredSourceTurn(
  runtime: ProvenanceRuntime, id: string, canRead?: (raw: RawTurnRecord) => boolean
): RawTurnRecord | undefined {
  return readStored(() => {
    const raw = runtime.getRawTurn(id);
    return raw && raw.id === id && !raw.redactedAt && !raw.deletedAt && (!canRead || canRead(raw)) ? raw : undefined;
  });
}

export function readMemoryProvenance(
  runtime: ProvenanceRuntime, memory: MemoryRow, canRead?: (raw: RawTurnRecord) => boolean, localMemory = false
): MemoryProvenance {
  if (memory.deletedAt || memory.status === "deleted") return readTurnProvenance(runtime, undefined);
  if (provenanceRawTurnId(memory) || memory.properties.internal_info.memory_kind === "span") {
    return readTurnProvenance(runtime, readMemorySourceTurn(runtime, memory, canRead, localMemory), localMemory);
  }
  // Older traces without a raw turn still carry tool inputs, but no separately paired results.
  return {
    sourceWorkspace: sourceWorkspace(runtime, memory.sessionId, memory.userId, localMemory),
    ...storedToolTargetPaths(readStored(() => traceMetaFromMemory(memory)?.toolCalls) ?? []),
    toolResults: []
  };
}

/** One packet can refer to the same complete stored path without repeating it per trace. */
export function renderSourcePaths(paths: ReadonlyMap<string, string>): string {
  return paths.size ? ["Recorded source paths (historical, not current checks):",
    ...[...paths].map(([path, ref]) => `${ref}: ${JSON.stringify(path)}`)].join("\n") : "";
}

export function renderTraceProvenance(source: SourcePaths, paths: Map<string, string>): string[] {
  const reference = (path: string): string => {
    if (!paths.has(path)) paths.set(path, `[path${paths.size + 1}]`);
    return paths.get(path)!;
  };
  const lines = source.sourceWorkspace ? [`Source workspace: ${reference(source.sourceWorkspace)}`] : [];
  if (source.toolTargetPaths.length) {
    lines.push(`Historical tool targets: ${source.toolTargetPaths.map(reference).join(", ")}`);
  }
  if (source.toolTargetPathsOmitted) lines.push("Additional historical targets omitted; use memmy_memory_get for the stored tool evidence.");
  return lines;
}

export function renderSourceProvenance(source: SourcePaths, maxChars = Infinity): string {
  const label = "SOURCE PROVENANCE:";
  const workspace = source.sourceWorkspace ? `Source workspace: ${JSON.stringify(source.sourceWorkspace)}` : "";
  const lines = [label];
  let remaining = maxChars - label.length;
  if (workspace && workspace.length + 1 <= remaining) {
    lines.push(workspace);
    remaining -= workspace.length + 1;
  }

  const targets: string[] = [];
  let targetLine = "";
  for (const path of source.toolTargetPaths) {
    const next = `Historical tool targets: ${JSON.stringify([...targets, path])}`;
    if (next.length + 1 > remaining) continue;
    targets.push(path);
    targetLine = next;
  }
  if (targetLine) lines.push(targetLine);
  return lines.length > 1 ? lines.join("\n") : "";
}
