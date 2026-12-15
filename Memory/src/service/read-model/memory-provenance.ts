import { posix, win32 } from "node:path";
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

const TOOL_RESULT_ENVELOPE_KEYS = new Set([
  "id", "call_id", "tool_call_id", "toolCallId", "name", "toolName", "tool_name", "status", "success",
  "input", "args", "arguments", "error", "errorCode", "error_code", "output", "result", "content"
]);

function readStored<T>(read: () => T | undefined): T | undefined {
  try {
    return read();
  } catch {
    return undefined;
  }
}

function absoluteStoredPath(value: unknown): value is string {
  return typeof value === "string" && value.length <= 2048 && !/[\r\n\0]/u.test(value) &&
    (posix.isAbsolute(value) || win32.isAbsolute(value));
}

function sourceWorkspace(runtime: ProvenanceRuntime, sessionId: string | undefined, userId: string): string {
  if (!sessionId) return "";
  const session = readStored(() => runtime.getSession?.(sessionId));
  if (!session || session.userId !== userId) return "";
  if (absoluteStoredPath(session.workspacePath)) return session.workspacePath;

  const uri = session.meta?.workspace_uri;
  if (typeof uri === "string" && uri.length <= 2048 && !/[\r\n\0]/u.test(uri)) {
    try {
      if (new URL(uri).protocol === "file:") return uri;
    } catch {
      return "";
    }
  }
  return "";
}

function storedToolTargetPaths(raw: RawTurnRecord): Pick<SourcePaths, "toolTargetPaths" | "toolTargetPathsOmitted"> {
  const paths = new Set<string>();
  let remaining = 1600;
  let omitted = false;
  for (const call of raw.toolCalls) {
    if (!isRecord(call) || typeof call.name !== "string" || isMemmyRecallToolName(call.name) || !isRecord(call.input)) continue;
    for (const key of ["path", "filePath", "file_path", "directory", "cwd"]) {
      const path = call.input[key];
      if (!absoluteStoredPath(path) || paths.has(path)) continue;
      if (paths.size === 8) return { toolTargetPaths: [...paths], toolTargetPathsOmitted: true };
      if (path.length > remaining) {
        omitted = true;
        continue;
      }
      paths.add(path);
      remaining -= path.length;
    }
  }
  return { toolTargetPaths: [...paths], ...(omitted ? { toolTargetPathsOmitted: true } : {}) };
}

export function pairedToolResults(raw: Pick<RawTurnRecord, "toolCalls" | "toolResults" | "deletedAt" | "redactedAt">): PairedToolResult[] {
  if (raw.deletedAt || raw.redactedAt) return [];
  const resultIndices = matchToolResultIndices(raw.toolCalls, raw.toolResults);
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
    let output = record ? record.output ?? record.result ?? record.content : result;
    const errorValue = record?.error ?? (record?.success === false ? record.message : undefined);
    const error = isRecord(errorValue) ? errorValue.message : errorValue;
    const errorText = typeof error === "string" && error.trim() ? error : undefined;
    if (record && output === undefined && !errorText) {
      const fields = Object.entries(record).filter(([key]) => !TOOL_RESULT_ENVELOPE_KEYS.has(key));
      if (fields.length) output = Object.fromEntries(fields);
    }
    if ((output === undefined || output === null || output === "") && !errorText) continue;
    results.push({ callIndex: position, callId: toolInvocationId(call) ?? `tool-${position + 1}`, output, error: errorText });
  }
  return results;
}

export function readTurnProvenance(runtime: ProvenanceRuntime, raw: RawTurnRecord): MemoryProvenance {
  if (raw.deletedAt || raw.redactedAt) return { sourceWorkspace: "", toolTargetPaths: [], toolResults: [] };
  return {
    sourceWorkspace: sourceWorkspace(runtime, raw.sessionId, raw.userId),
    ...storedToolTargetPaths(raw),
    toolResults: pairedToolResults(raw)
  };
}

export function readMemorySourceTurn(
  runtime: ProvenanceRuntime,
  memory: MemoryRow,
  canRead?: (raw: RawTurnRecord) => boolean
): RawTurnRecord | undefined {
  const id = rawTurnIdFromMemory(memory);
  if (!id) return undefined;
  const raw = readStoredSourceTurn(runtime, id);
  return raw && !raw.deletedAt && !raw.redactedAt && raw.userId === memory.userId &&
    (!memory.sessionId || raw.sessionId === memory.sessionId) && (!canRead || readStored(() => canRead(raw))) ? raw : undefined;
}

export function readStoredSourceTurn(runtime: ProvenanceRuntime, id: string): RawTurnRecord | undefined {
  return readStored(() => runtime.getRawTurn(id));
}

export function readMemoryProvenance(
  runtime: ProvenanceRuntime, memory: MemoryRow, canRead?: (raw: RawTurnRecord) => boolean
): MemoryProvenance {
  const raw = readMemorySourceTurn(runtime, memory, canRead);
  if (raw) return readTurnProvenance(runtime, raw);
  return {
    sourceWorkspace: rawTurnIdFromMemory(memory) ? "" : sourceWorkspace(runtime, memory.sessionId, memory.userId),
    toolTargetPaths: [],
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
  if (source.toolTargetPathsOmitted) lines.push("Additional historical targets omitted.");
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
