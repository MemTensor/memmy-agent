import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { lookup as lookupMime } from "mime-types";
import { getWebuiDir } from "../../config/paths.js";
import { parseTurnSource } from "../../core/runtime-messages/events.js";

export const WEBUI_TRANSCRIPT_SCHEMA_VERSION = 3;

const MAX_TRANSCRIPT_FILE_BYTES = 128 * 1024 * 1024;
const MARKDOWN_LOCAL_IMAGE_RE = /!\[([^\]]*)\]\((<[^>]+>|[^)\s]+)(\s+(?:"[^"]*"|'[^']*'))?\)/g;
const INLINE_MARKDOWN_IMAGE_EXTS = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif"]);
const UNSAFE_FILENAME_CHARS = /[<>:"/\\|?*]/g;
const PHASE_RANK: Record<string, number> = { start: 1, end: 2, error: 3 };

type Dict = Record<string, any>;
type AugmentUserMedia = (paths: string[]) => Dict[];
type AugmentAssistantMedia = (paths: string[]) => Dict[];
type AugmentAssistantText = (text: string) => string;
type TranscriptMediaKind = "image" | "video" | "file";

export interface ReplayTranscriptOptions {
  /** Runtime truth for cards after a gateway restart; does not reorder or settle other messages. */
  isQuestionPending?: (requestId: string) => boolean;
  augmentUserMedia?: AugmentUserMedia | null;
  augmentAssistantMedia?: AugmentAssistantMedia | null;
  augmentAssistantText?: AugmentAssistantText | null;
  sessionMessages?: Dict[] | null;
  surface?: "gui" | "tui";
  /** undefined: offline replay; null: idle; otherwise the live runtime turn. */
  runningTurn?: { turnId: string | null } | null;
}

export interface BuildWebuiThreadResponseOptions extends ReplayTranscriptOptions {
  subagentTasks?: readonly {
    taskId?: string;
    label?: string;
    parentTurnId: string | null;
    state: string;
    resultTurnId?: string | null;
    pausedByTurnId?: string | null;
  }[];
}

function surfaceAwareTranscriptLines(
  lines: Dict[],
  surface: "gui" | "tui",
): Dict[] {
  if (surface === "gui") return lines;
  const visibleTurnIds = new Set<string>();
  for (const line of lines) {
    if (line.event !== "user") continue;
    const turnId = stringValue(line.turn_id) ?? stringValue(line.turnId);
    if (!turnId || parseTurnSource(line.source)?.kind !== "tui") continue;
    visibleTurnIds.add(turnId);
  }
  return lines.filter((line) => {
    const turnId = stringValue(line.turn_id) ?? stringValue(line.turnId);
    return turnId !== null && visibleTurnIds.has(turnId);
  });
}

export interface RewriteLocalMarkdownImagesOptions {
  workspacePath?: string;
  signPath?: (filePath: string) => Dict | null;
}

function isDict(value: any): value is Dict {
  return value != null && typeof value === "object" && !Array.isArray(value);
}

function isCronProactiveRecord(rec: Dict): boolean {
  return isDict(rec.metadata) && rec.metadata.proactiveDelivery === "cron";
}

function isTranscriptMediaKind(value: any): value is TranscriptMediaKind {
  return value === "image" || value === "video" || value === "file";
}

function stringValue(value: any): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function transcriptCreatedAt(rec: Dict): number | undefined {
  const raw = rec.createdAt ?? rec.created_at ?? rec.timestamp;
  if (typeof raw === "number" && Number.isFinite(raw)) {
    return Math.trunc(raw > 10_000_000_000 ? raw : raw * 1000);
  }
  if (typeof raw === "string" && raw.trim()) {
    const time = Date.parse(raw);
    return Number.isNaN(time) ? undefined : time;
  }
  return undefined;
}

function createdAtPatch(rec: Dict): Dict {
  const createdAt = transcriptCreatedAt(rec);
  return createdAt == null ? {} : { createdAt };
}

function mediaKindFromValue(value: string | null | undefined): TranscriptMediaKind | null {
  if (!value) return null;
  const dataUrlMime = /^data:([^;]+)(?:;|,)/i.exec(value)?.[1]?.toLowerCase();
  const mime = dataUrlMime ?? String(lookupMime(value) || "");
  if (mime.startsWith("image/")) return "image";
  if (mime.startsWith("video/")) return "video";
  return mime ? "file" : null;
}

function mediaKindForTranscriptAttachment(values: Array<string | null | undefined>): TranscriptMediaKind {
  for (const value of values) {
    const kind = mediaKindFromValue(value);
    if (kind) return kind;
  }
  return "file";
}

function basenameFromValue(value: string | null | undefined): string | null {
  if (!value) return null;
  const clean = value.split(/[?#]/, 1)[0] ?? value;
  const base = path.basename(clean);
  return base && base !== "/" && base !== "." ? base : null;
}

function normalizeTranscriptMediaAttachments(rec: Dict): Dict[] {
  const mediaUrls = Array.isArray(rec.media_urls) ? rec.media_urls : [];
  const rawMedia = Array.isArray(rec.media) ? rec.media : [];
  const mediaPaths = Array.isArray(rec.media_paths) ? rec.media_paths : [];
  const count = Math.max(mediaUrls.length, rawMedia.length, mediaPaths.length);
  const out: Dict[] = [];
  for (let index = 0; index < count; index += 1) {
    const item = isDict(mediaUrls[index]) ? mediaUrls[index] : {};
    const url = stringValue(item.url);
    const explicitPath = stringValue(item.path);
    const mediaPath = stringValue(rawMedia[index]) ?? stringValue(mediaPaths[index]);
    const attachmentPath = explicitPath ?? mediaPath;
    const name = stringValue(item.name) ?? basenameFromValue(attachmentPath) ?? basenameFromValue(url);
    const kind = isTranscriptMediaKind(item.kind)
      ? item.kind
      : mediaKindForTranscriptAttachment([name, attachmentPath, mediaPath, url]);
    if (!url && !name && !attachmentPath) continue;
    out.push({
      kind,
      ...(url ? { url } : {}),
      ...(name ? { name } : {}),
      ...(attachmentPath ? { path: attachmentPath } : {}),
    });
  }
  return out;
}

function normalizeAssistantMediaAttachments(rec: Dict, augmentAssistantMedia: AugmentAssistantMedia | null): Dict[] {
  const base = normalizeTranscriptMediaAttachments(rec);
  const rawMedia = Array.isArray(rec.media) ? rec.media : [];
  const mediaPaths = rawMedia.filter((item): item is string => typeof item === "string" && Boolean(item.trim()));
  const mediaUrls = Array.isArray(rec.media_urls) ? rec.media_urls : [];
  if (!augmentAssistantMedia || !mediaPaths.length || mediaUrls.length >= mediaPaths.length) {
    return base;
  }

  const augmented = augmentAssistantMedia(mediaPaths);
  if (!augmented.length) {
    return base;
  }
  const merged = [...base];
  for (const item of augmented) {
    const itemPath = stringValue(item.path);
    const itemName = stringValue(item.name);
    const existingIndex = merged.findIndex((candidate) => {
      const candidatePath = stringValue(candidate.path);
      const candidateName = stringValue(candidate.name);
      return (itemPath && candidatePath === itemPath) || (!itemPath && itemName && candidateName === itemName);
    });
    if (existingIndex >= 0) {
      merged[existingIndex] = { ...merged[existingIndex], ...item };
    } else {
      merged.push(item);
    }
  }
  return merged;
}

function safeFilename(name: string): string {
  return name.replace(UNSAFE_FILENAME_CHARS, "_").trim();
}

function safeSessionStem(sessionKey: string): string {
  return safeFilename(String(sessionKey).replace(/:/g, "_"));
}

function legacyTranscriptPath(root: string, id: string): string {
  return path.join(root, `${id}.jsonl`);
}

export function webuiTranscriptPath(sessionKey: string): string;
export function webuiTranscriptPath(root: string, id: string): string;
export function webuiTranscriptPath(sessionKeyOrRoot: string, id?: string): string {
  if (id !== undefined) return legacyTranscriptPath(sessionKeyOrRoot, id);
  return path.join(getWebuiDir(), `${safeSessionStem(sessionKeyOrRoot)}.jsonl`);
}

export function readTranscriptLines(sessionKey: string): Dict[] {
  const file = webuiTranscriptPath(sessionKey);
  if (!fs.existsSync(file) || !fs.statSync(file).isFile()) return [];
  if (fs.statSync(file).size > MAX_TRANSCRIPT_FILE_BYTES) return [];
  const out: Dict[] = [];
  try {
    for (const rawLine of fs.readFileSync(file, "utf8").split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line) continue;
      try {
        const obj = JSON.parse(line);
        if (isDict(obj)) out.push(obj);
      } catch {
        continue;
      }
    }
  } catch {
    return [];
  }
  return out;
}

export function appendTranscriptObject(sessionKey: string, obj: Dict): number;
export function appendTranscriptObject(root: string, id: string, obj: Dict): number;
export function appendTranscriptObject(sessionKeyOrRoot: string, objOrId: Dict | string, maybeObj?: Dict): number {
  const file = typeof objOrId === "string"
    ? webuiTranscriptPath(sessionKeyOrRoot, objOrId)
    : webuiTranscriptPath(sessionKeyOrRoot);
  const obj = typeof objOrId === "string" ? maybeObj : objOrId;
  if (!isDict(obj)) throw new Error("webui transcript object must be a JSON object");

  // The pre-write file size is this record's starting byte offset: appends land
  // at the end, so a file of N bytes puts the new line at byte N. Stamping it
  // here gives live delivery and transcript replay one shared identity for the
  // same chunk — a JSONL line cannot be amended after it is written.
  let startOffset = 0;
  try {
    startOffset = fs.statSync(file).size;
  } catch {
    // No file yet: this is the first record, starting at byte 0.
  }

  const raw = JSON.stringify({ ...obj, transcript_offset: startOffset });
  if (Buffer.byteLength(raw, "utf8") > MAX_TRANSCRIPT_FILE_BYTES) {
    throw new Error("webui transcript line too large");
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const fd = fs.openSync(file, "a");
  try {
    fs.writeSync(fd, `${raw}\n`, undefined, "utf8");
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  // Only a record that actually reached disk gets an identity. If the write
  // threw, the caller keeps an offset-free object and its broadcast omits the
  // field, so the client falls back to applying the chunk. Stamping before the
  // write would push the watermark to an offset that was never persisted, and
  // the next real record — whose start offset equals that value — would be
  // dropped as a duplicate.
  obj.transcript_offset = startOffset;
  return fs.statSync(file).size;
}

export function readTranscriptChunk(
  sessionKey: string,
  offset: number,
): {
  inode: number;
  nextOffset: number;
  completeLines: string[];
  remainder: string;
  size: number;
} | null {
  const file = webuiTranscriptPath(sessionKey);
  let stat: fs.Stats;
  try {
    stat = fs.statSync(file);
  } catch {
    return null;
  }
  if (!stat.isFile() || stat.size > MAX_TRANSCRIPT_FILE_BYTES) return null;
  const start = Math.max(0, Math.min(Math.trunc(offset), stat.size));
  const length = stat.size - start;
  const buffer = Buffer.alloc(length);
  const fd = fs.openSync(file, "r");
  try {
    if (length) fs.readSync(fd, buffer, 0, length, start);
  } finally {
    fs.closeSync(fd);
  }
  const text = buffer.toString("utf8");
  const parts = text.split("\n");
  const remainder = parts.pop() ?? "";
  return {
    inode: Number(stat.ino),
    nextOffset: stat.size - Buffer.byteLength(remainder, "utf8"),
    completeLines: parts.map((line) => line.replace(/\r$/, "")),
    remainder,
    size: stat.size,
  };
}

export function deleteWebuiTranscript(sessionKey: string): boolean;
export function deleteWebuiTranscript(root: string, id: string): boolean;
export function deleteWebuiTranscript(sessionKeyOrRoot: string, id?: string): boolean {
  const file = id === undefined ? webuiTranscriptPath(sessionKeyOrRoot) : webuiTranscriptPath(sessionKeyOrRoot, id);
  if (!fs.existsSync(file) || !fs.statSync(file).isFile()) return false;
  try {
    fs.unlinkSync(file);
    return true;
  } catch {
    return false;
  }
}

export function rewriteLocalMarkdownImages(text: string, options: RewriteLocalMarkdownImagesOptions): string {
  if (!text.includes("![")) return text;
  const workspaceRoot = path.resolve(options.workspacePath ?? ".");
  const signPath = options.signPath;
  if (!signPath) return text;
  const signer = signPath;

  function resolveUrl(rawUrl: string): string | null {
    let url = rawUrl.trim();
    if (url.startsWith("<") && url.endsWith(">")) url = url.slice(1, -1).trim();
    if (!url || url.startsWith("/api/media/") || url.startsWith("#")) return null;
    if (/^[a-zA-Z][a-zA-Z\d+.-]*:/.test(url) || url.startsWith("//") || url.includes("?") || url.includes("#")) {
      return null;
    }
    let pathText = url;
    try {
      pathText = decodeURIComponent(url);
    } catch {
      pathText = url;
    }
    if (!INLINE_MARKDOWN_IMAGE_EXTS.has(path.extname(pathText).toLowerCase())) return null;
    const candidate = path.isAbsolute(pathText) ? path.resolve(pathText) : path.resolve(workspaceRoot, pathText);
    const relative = path.relative(workspaceRoot, candidate);
    if (relative.startsWith("..") || path.isAbsolute(relative)) return null;
    if (!fs.existsSync(candidate) || !fs.statSync(candidate).isFile()) return null;
    const signed = signer(candidate);
    return signed?.url ? String(signed.url) : null;
  }

  return text.replace(MARKDOWN_LOCAL_IMAGE_RE, (full, alt: string, rawUrl: string, title: string = "") => {
    const signedUrl = resolveUrl(rawUrl);
    return signedUrl ? `![${alt}](${signedUrl}${title})` : full;
  });
}

function jsonWithCompactSpacing(value: any): string {
  const raw = JSON.stringify(value);
  if (raw === undefined) return "";
  return raw.replace(/:/g, ": ").replace(/,/g, ", ");
}

function formatToolCallTrace(call: any): string | null {
  if (!isDict(call)) return null;
  const fn = isDict(call.function) ? call.function : null;
  let name = typeof fn?.name === "string" && fn.name ? fn.name : "";
  if (!name && typeof call.name === "string") name = call.name;
  if (!name) return null;
  const args = fn && fn.arguments !== undefined ? fn.arguments : call.arguments;
  if (typeof args === "string" && args.trim()) return `${name}(${args})`;
  if (isDict(args)) return `${name}(${jsonWithCompactSpacing(args)})`;
  return `${name}()`;
}

export function hasTranscriptProgress(text: string, toolEvents: unknown, agentUi: unknown): boolean {
  return !!text.trim() || (Array.isArray(toolEvents) && toolEvents.length > 0) || agentUi != null;
}

export function toolTraceLinesFromEvents(events: any): string[] {
  if (!Array.isArray(events)) return [];
  const lines: string[] = [];
  const seen = new Set<string>();
  for (const event of events) {
    if (!isDict(event)) continue;
    if (!["start", "end", "error"].includes(String(event.phase))) continue;
    const identity = toolEventKey(event);
    if (identity) {
      if (seen.has(identity)) continue;
      seen.add(identity);
    }
    const trace = formatToolCallTrace(event);
    if (trace) lines.push(trace);
  }
  return lines;
}

function normalizeToolEvents(events: any): Dict[] {
  if (!Array.isArray(events)) return [];
  const out: Dict[] = [];
  for (const event of events) {
    if (!isDict(event)) continue;
    if (!["start", "end", "error"].includes(String(event.phase))) continue;
    if (typeof event.name !== "string") {
      const fn = isDict(event.function) ? event.function : null;
      if (typeof fn?.name !== "string") continue;
    }
    out.push({ ...event });
  }
  return out;
}

function toolEventKey(event: Dict): string {
  const uiToolCallId = typeof event.ui_tool_call_id === "string" ? event.ui_tool_call_id : "";
  const callId = typeof event.call_id === "string" ? event.call_id : "";
  const name = toolEventNameValue(event);
  if (uiToolCallId) return `ui:${uiToolCallId}:${name}`;
  return callId ? `call:${callId}:${name}` : formatToolCallTrace(event) ?? jsonWithCompactSpacing(event);
}

function toolEventNameValue(event: Dict): string {
  if (typeof event.name === "string" && event.name) return event.name;
  const fn = isDict(event.function) ? event.function : null;
  return typeof fn?.name === "string" ? fn.name : "";
}

function toolEventsShareActivity(left: Dict, right: Dict): boolean {
  const leftUi = stringValue(left.ui_tool_call_id);
  const rightUi = stringValue(right.ui_tool_call_id);
  if (leftUi && rightUi) {
    return leftUi === rightUi && toolEventNameValue(left) === toolEventNameValue(right);
  }
  const leftCall = stringValue(left.call_id);
  const rightCall = stringValue(right.call_id);
  return Boolean(leftCall && rightCall && leftCall === rightCall && toolEventNameValue(left) === toolEventNameValue(right));
}

function mergeToolEvents(previous: any, incoming: Dict[]): Dict[] {
  if (!Array.isArray(previous) || previous.length === 0) return incoming;
  if (incoming.length === 0) return previous.filter(isDict).map((event) => ({ ...event }));
  const merged = previous.filter(isDict).map((event) => ({ ...event }));
  const indexByKey = new Map<string, number>();
  merged.forEach((event, idx) => indexByKey.set(toolEventKey(event), idx));
  for (const event of incoming) {
    const key = toolEventKey(event);
    const fallbackIndex = merged.findIndex((existing) => toolEventsShareActivity(existing, event));
    const existingIndex = indexByKey.get(key) ?? (fallbackIndex >= 0 ? fallbackIndex : undefined);
    if (existingIndex === undefined) {
      indexByKey.set(key, merged.length);
      merged.push(event);
      continue;
    }
    const existing = merged[existingIndex];
    const incomingRank = PHASE_RANK[String(event.phase)] ?? 0;
    const existingRank = PHASE_RANK[String(existing.phase)] ?? 0;
    if (incomingRank >= existingRank) merged[existingIndex] = { ...existing, ...event };
  }
  return merged;
}

function mergeUniqueToolTraceLines(previousTraces: string[], lines: string[]): [string[], boolean] {
  const seen = new Set(previousTraces);
  const traces = [...previousTraces];
  let added = false;
  for (const line of lines) {
    if (seen.has(line)) continue;
    seen.add(line);
    traces.push(line);
    added = true;
  }
  return [traces, added];
}

function sessionCreatedAts(messages: Dict[] | null, role: "user" | "assistant"): number[] {
  return (messages ?? [])
    .filter(
      (message) => message.role === role && message.internal_context !== "goal_continuation",
    )
    .map(transcriptCreatedAt)
    .filter((createdAt): createdAt is number => createdAt != null);
}

export function replayTranscriptToUiMessages(lines: Dict[], options: ReplayTranscriptOptions = {}): Dict[] {
  const augmentUserMedia = options.augmentUserMedia ?? null;
  const augmentAssistantMedia = options.augmentAssistantMedia ?? null;
  const augmentAssistantText = options.augmentAssistantText ?? null;
  const sessionCreatedAtByRole = {
    user: sessionCreatedAts(options.sessionMessages ?? null, "user"),
    assistant: sessionCreatedAts(options.sessionMessages ?? null, "assistant"),
  };
  const sessionCreatedAtIndexByRole = { user: 0, assistant: 0 };
  let messages: Dict[] = [];
  let bufferMessageId: string | null = null;
  let closedAnswerMessageId: string | null = null;
  let bufferParts: string[] = [];
  let suppressUntilTurnEnd = false;
  let activeActivitySegmentId: string | null = null;
  let activeFileEditSegmentId: string | null = null;
  let activeReplayTurnId: string | null = null;
  let activeReplayKey = "legacy";
  type ReplayState = {
    bufferMessageId: string | null;
    closedAnswerMessageId: string | null;
    bufferParts: string[];
    suppressUntilTurnEnd: boolean;
    activeActivitySegmentId: string | null;
    activeFileEditSegmentId: string | null;
  };
  const replayStates = new Map<string, ReplayState>();
  const closedReplayTurnIds = new Set<string>();
  const cronDeliveryIds = new Set<string>();
  let activitySegmentCounter = 0;
  const newId = (prefix: string, idx: number): string => `${prefix}-${idx}-${randomUUID().slice(0, 8)}`;

  function recordTurnId(rec: Dict): string | null {
    const value = stringValue(rec.turn_id) ?? stringValue(rec.turnId);
    return value?.trim() || null;
  }

  function currentReplayState(): ReplayState {
    return {
      bufferMessageId,
      closedAnswerMessageId,
      bufferParts,
      suppressUntilTurnEnd,
      activeActivitySegmentId,
      activeFileEditSegmentId,
    };
  }

  function activateReplayState(rec: Dict): void {
    replayStates.set(activeReplayKey, currentReplayState());
    activeReplayTurnId = recordTurnId(rec);
    activeReplayKey = activeReplayTurnId ? `turn:${activeReplayTurnId}` : "legacy";
    const state = replayStates.get(activeReplayKey) ?? {
      bufferMessageId: null,
      closedAnswerMessageId: null,
      bufferParts: [],
      suppressUntilTurnEnd: false,
      activeActivitySegmentId: null,
      activeFileEditSegmentId: null,
    };
    bufferMessageId = state.bufferMessageId;
    closedAnswerMessageId = state.closedAnswerMessageId;
    bufferParts = [...state.bufferParts];
    suppressUntilTurnEnd = state.suppressUntilTurnEnd;
    activeActivitySegmentId = state.activeActivitySegmentId;
    activeFileEditSegmentId = state.activeFileEditSegmentId;
  }

  function activeTurnPatch(): Dict {
    return activeReplayTurnId ? { turnId: activeReplayTurnId } : {};
  }

  function messageBelongsToActiveTurn(message: Dict): boolean {
    return activeReplayTurnId == null || message.turnId === activeReplayTurnId;
  }

  function latestActiveMessageIndex(): number {
    for (let index = messages.length - 1; index >= 0; index -= 1) {
      if (messageBelongsToActiveTurn(messages[index])) return index;
    }
    return -1;
  }

  function modelError(value: any): {
    category: "quota_exhausted" | "image_input_unsupported" | "image_analysis_failed" | "model_failed";
    detail?: string;
    presetId?: string;
    source?: "account" | "byok";
    provider?: string;
    model?: string;
    capability?: string;
    failedProvider?: string;
    failedModel?: string;
  } | null {
    if (!value || typeof value !== "object" || Array.isArray(value)) return null;
    return value.category === "quota_exhausted"
      || value.category === "image_input_unsupported"
      || value.category === "image_analysis_failed"
      || value.category === "model_failed"
      ? {
          category: value.category,
          ...(typeof value.detail === "string" ? { detail: value.detail } : {}),
          ...(typeof value.presetId === "string" ? { presetId: value.presetId } : {}),
          ...(value.source === "account" || value.source === "byok" ? { source: value.source } : {}),
          ...(typeof value.provider === "string" ? { provider: value.provider } : {}),
          ...(typeof value.model === "string" ? { model: value.model } : {}),
          ...(typeof value.capability === "string" ? { capability: value.capability } : {}),
          ...(typeof value.failedProvider === "string" ? { failedProvider: value.failedProvider } : {}),
          ...(typeof value.failedModel === "string" ? { failedModel: value.failedModel } : {}),
        }
      : null;
  }

  function roleCreatedAtPatch(role: "user" | "assistant"): Dict {
    const index = sessionCreatedAtIndexByRole[role];
    sessionCreatedAtIndexByRole[role] = index + 1;
    const createdAt = sessionCreatedAtByRole[role][index];
    return createdAt == null ? {} : { createdAt };
  }

  function messageCreatedAtPatch(role: "user" | "assistant", rec: Dict): Dict {
    const eventTime = createdAtPatch(rec);
    if (Object.keys(eventTime).length > 0) {
      // Keep the legacy session-message fallback aligned for later records
      // that still omit an event-level timestamp.
      sessionCreatedAtIndexByRole[role] += 1;
      return eventTime;
    }
    return roleCreatedAtPatch(role);
  }

  function newActivitySegment({ activate = true }: { activate?: boolean } = {}): string {
    activitySegmentCounter += 1;
    const segmentId = `activity-${activitySegmentCounter}`;
    if (activate) activeActivitySegmentId = segmentId;
    return segmentId;
  }

  function ensureActivitySegment(): string {
    return activeActivitySegmentId ?? newActivitySegment();
  }

  function normalizeContextCompactionStatus(value: any): "running" | "done" | "error" {
    return value === "running" || value === "done" || value === "error" ? value : "done";
  }

  function contextCompactionFallbackText(status: "running" | "done" | "error"): string {
    if (status === "running") return "会话压缩中";
    if (status === "error") return "压缩失败";
    return "压缩已完成";
  }

  function upsertContextCompactionDivider(rec: Dict, idx: number): void {
    const compactionId = stringValue(rec.compaction_id) ?? `transcript-${idx}`;
    const status = normalizeContextCompactionStatus(rec.status);
    const content = stringValue(rec.text) ?? stringValue(rec.content) ?? contextCompactionFallbackText(status);
    const existingIndex = messages.findIndex((message) => (
      messageBelongsToActiveTurn(message)
      && message.kind === "context_compaction"
      && message.compactionId === compactionId
    ));
    const next = {
      role: "tool",
      kind: "context_compaction",
      content,
      compactionId,
      compactionStatus: status,
      isStreaming: status === "running",
      ...activeTurnPatch(),
    };
    if (existingIndex >= 0) {
      const { traces, toolEvents, fileEdits, activitySegmentId, ...previous } = messages[existingIndex];
      void traces;
      void toolEvents;
      void fileEdits;
      void activitySegmentId;
      messages[existingIndex] = {
        ...previous,
        ...next,
      };
      return;
    }
    messages.push({
      id: activeReplayTurnId
        ? `context-compaction:${activeReplayTurnId}:${compactionId}`
        : `context-compaction:${compactionId}`,
      ...next,
      ...createdAtPatch(rec),
    });
  }

  function currentTurnStartIndex(): number {
    if (activeReplayTurnId) {
      const index = messages.findIndex((message) => message.turnId === activeReplayTurnId);
      return index >= 0 ? index : messages.length;
    }
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      if (messages[i].role === "user") return i + 1;
    }
    return 0;
  }

  function firstActivitySegmentIdInCurrentTurn(): string | null {
    for (let i = currentTurnStartIndex(); i < messages.length; i += 1) {
      if (!messageBelongsToActiveTurn(messages[i])) continue;
      const segment = messages[i].activitySegmentId;
      if (typeof segment === "string" && segment) return segment;
    }
    return null;
  }

  function currentTurnActivitySegment(): string {
    const segment = firstActivitySegmentIdInCurrentTurn();
    if (segment) {
      activeActivitySegmentId = segment;
      return segment;
    }
    return ensureActivitySegment();
  }

  function closeFileEditPhaseBeforeActivity(): void {
    if (activeFileEditSegmentId) {
      activeFileEditSegmentId = null;
    }
  }

  function attachInterleavedReasoningChunk(prev: Dict[], chunk: string, rec: Dict, idx: number): boolean {
    if (!bufferMessageId) return false;
    const answerIndex = prev.findIndex((message) => (
      message.id === bufferMessageId
      && messageBelongsToActiveTurn(message)
    ));
    if (answerIndex < 0) return false;
    const answer = prev[answerIndex];
    if (
      answer.role !== "assistant"
      || answer.kind === "trace"
      || !answer.isStreaming
      || !String(answer.content ?? "").trim()
    ) {
      return false;
    }

    // Providers may briefly switch back to the reasoning channel between
    // content deltas. Keep the answer buffer open so the next content delta
    // continues the same message; otherwise its first token is stranded as a
    // standalone answer during transcript replay.
    let previousIndex = -1;
    for (let index = answerIndex - 1; index >= 0; index -= 1) {
      if (!messageBelongsToActiveTurn(prev[index])) continue;
      previousIndex = index;
      break;
    }
    const previous = previousIndex >= 0 ? prev[previousIndex] : null;
    if (previous?.role === "assistant" && previous.kind !== "trace" && previous.reasoning) {
      prev[previousIndex] = {
        ...previous,
        reasoning: `${previous.reasoning}${chunk}`,
      };
      return true;
    }

    const segment = currentTurnActivitySegment();
    prev.splice(answerIndex, 0, {
      id: newId("as", idx),
      role: "assistant",
      content: "",
      isStreaming: false,
      reasoning: chunk,
      reasoningStreaming: false,
      activitySegmentId: segment,
      ...activeTurnPatch(),
      ...createdAtPatch(rec),
    });
    return true;
  }

  function attachReasoningChunk(prev: Dict[], chunk: string, rec: Dict, idx: number): void {
    if (attachInterleavedReasoningChunk(prev, chunk, rec, idx)) return;
    detachOpenAnswerBeforeActivity();
    for (let i = prev.length - 1; i >= 0; i -= 1) {
      const candidate = prev[i];
      if (!messageBelongsToActiveTurn(candidate)) continue;
      if (!activeReplayTurnId && candidate.role === "user") break;
      if (candidate.kind === "trace") break;
      if (candidate.role !== "assistant") continue;
      const content = String(candidate.content ?? "");
      const hasAnswer = content.length > 0;
      if (candidate.reasoningStreaming || candidate.reasoning != null || hasAnswer || candidate.isStreaming) {
        prev[i] = {
          ...candidate,
          reasoning: String(candidate.reasoning ?? "") + chunk,
          reasoningStreaming: true,
          activitySegmentId: candidate.activitySegmentId ?? currentTurnActivitySegment(),
        };
        return;
      }
      if (!hasAnswer && candidate.isStreaming) {
        prev[i] = {
          ...candidate,
          reasoning: chunk,
          reasoningStreaming: true,
          activitySegmentId: candidate.activitySegmentId ?? currentTurnActivitySegment(),
        };
        return;
      }
      break;
    }
    const segment = currentTurnActivitySegment();
    prev.push({
      id: newId("as", idx),
      role: "assistant",
      content: "",
      isStreaming: true,
      reasoning: chunk,
      reasoningStreaming: true,
      activitySegmentId: segment,
      ...activeTurnPatch(),
      ...createdAtPatch(rec),
    });
  }

  function findActivePlaceholder(prev: Dict[]): string | null {
    for (let index = prev.length - 1; index >= 0; index -= 1) {
      const candidate = prev[index];
      if (!messageBelongsToActiveTurn(candidate)) continue;
      if (!activeReplayTurnId && candidate.role === "user") return null;
      if (candidate.role !== "assistant" || candidate.kind === "trace") return null;
      if (candidate.reasoning || String(candidate.content ?? "") || !candidate.isStreaming) return null;
      return String(candidate.id);
    }
    return null;
  }

  function closeReasoning(prev: Dict[]): void {
    for (let i = prev.length - 1; i >= 0; i -= 1) {
      if (!messageBelongsToActiveTurn(prev[i])) continue;
      if (prev[i].reasoningStreaming) {
        prev[i] = { ...prev[i], reasoningStreaming: false };
        return;
      }
    }
  }

  function isReasoningOnlyPlaceholder(message: Dict): boolean {
    return (
      message.role === "assistant"
      && message.kind !== "trace"
      && !String(message.content ?? "").trim()
      && Boolean(message.reasoning)
      && !message.media
    );
  }

  function isLikelyNarrativeProgressText(text: string): boolean {
    const trimmed = text.trim();
    if (!trimmed) return false;
    if (/^[A-Za-z_][\w.-]*\s*\(/u.test(trimmed)) return false;
    return trimmed.length > 140
      || trimmed.includes("\n\n")
      || /(^|\n)\s{0,3}(#{1,6}\s|[-*+]\s|\d+[.)]\s|>\s|\|.+\|)/u.test(trimmed);
  }

  function pruneReasoningOnly(): void {
    messages = messages.map((message) => (
      messageBelongsToActiveTurn(message) && isReasoningOnlyPlaceholder(message)
        ? { ...message, reasoningStreaming: false, isStreaming: false }
        : message
    ));
  }

  function isTerminalToolPhase(phase: any): boolean {
    return phase === "end" || phase === "error";
  }

  function finishToolEventsForTurnEnd(events: any): any {
    if (!Array.isArray(events) || events.length === 0) return events;
    let changed = false;
    const finished = events.map((event) => {
      if (!isDict(event) || isTerminalToolPhase(event.phase)) return event;
      changed = true;
      return { ...event, phase: "end" };
    });
    return changed ? finished : events;
  }

  function finishFileEditsForTurnEnd(edits: any): any {
    if (!Array.isArray(edits) || edits.length === 0) return edits;
    let changed = false;
    const finished = edits.map((edit) => {
      if (!isDict(edit) || edit.status === "done" || edit.status === "error") return edit;
      changed = true;
      return { ...edit, phase: "end", status: "done" };
    });
    return changed ? finished : edits;
  }

  function finishActivityProgressForTurnEnd(message: Dict): Dict {
    const toolEvents = finishToolEventsForTurnEnd(message.toolEvents);
    const fileEdits = finishFileEditsForTurnEnd(message.fileEdits);
    const shouldFinishStreaming = Boolean(message.isStreaming || message.reasoningStreaming);
    if (toolEvents === message.toolEvents && fileEdits === message.fileEdits && !shouldFinishStreaming) {
      return message;
    }

    return {
      ...message,
      ...(toolEvents !== message.toolEvents ? { toolEvents } : {}),
      ...(fileEdits !== message.fileEdits ? { fileEdits } : {}),
      ...(shouldFinishStreaming ? { isStreaming: false, reasoningStreaming: false } : {}),
    };
  }

  function stampLatency(latencyMs: number): void {
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      if (!messageBelongsToActiveTurn(messages[i])) continue;
      if (messages[i].role === "assistant" && messages[i].kind !== "trace" && messages[i].kind !== "narration") {
        messages[i] = { ...messages[i], latencyMs, isStreaming: false };
        return;
      }
    }
  }

  function stampAssistantFinishedAt(finishedAt: number): void {
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      if (!messageBelongsToActiveTurn(messages[i])) continue;
      if (messages[i].role === "assistant" && messages[i].kind !== "trace" && messages[i].kind !== "narration") {
        messages[i] = { ...messages[i], createdAt: finishedAt };
        return;
      }
    }
  }

  function absorbComplete(extra: Dict, rec: Dict, idx: number): void {
    const last = messages.at(-1);
    if (last && messageBelongsToActiveTurn(last) && isReasoningOnlyPlaceholder(last)) {
      messages[messages.length - 1] = {
        ...last,
        reasoningStreaming: false,
        isStreaming: false,
        activitySegmentId: last.activitySegmentId ?? currentTurnActivitySegment(),
      };
      messages.push({
        id: newId("as", idx),
        role: "assistant",
        ...messageCreatedAtPatch("assistant", rec),
        ...extra,
        ...activeTurnPatch(),
      });
    } else {
      messages.push({
        id: newId("as", idx),
        role: "assistant",
        ...messageCreatedAtPatch("assistant", rec),
        ...extra,
        ...activeTurnPatch(),
      });
    }
    activeFileEditSegmentId = null;
  }

  function absorbCompleteIntoMessage(messageId: string | null, extra: Dict): boolean {
    if (!messageId) return false;
    const messageIndex = messages.findIndex((message) => (
      message.id === messageId
      && message.role === "assistant"
      && message.kind !== "trace"
    ));
    if (messageIndex < 0) return false;

    const target = messages[messageIndex];
    const content = typeof extra.content === "string" && extra.content ? extra.content : String(target.content ?? "");
    messages[messageIndex] = {
      ...target,
      ...extra,
      content,
      isStreaming: true,
      reasoningStreaming: false,
    };
    activeFileEditSegmentId = null;
    return true;
  }

  function findLatestFoldableAssistantAnswerIndex(): number | null {
    for (let i = messages.length - 1; i >= currentTurnStartIndex(); i -= 1) {
      const candidate = messages[i];
      if (!messageBelongsToActiveTurn(candidate)) continue;
      if (
        candidate.role === "assistant"
        && candidate.kind !== "trace"
        && candidate.kind !== "narration"
        && String(candidate.content ?? "").trim()
        && !candidate.media
      ) {
        return i;
      }
    }
    return null;
  }

  /**
   * Reclassify a mid-turn assistant draft as activity narration.
   *
   * The runtime marks these segments explicitly (`stream_end` with
   * `resuming: true`): the loop will continue with more tools/text, so this
   * text is a working draft, not the turn's answer. It stays verbatim in the
   * message list as `kind: "narration"` and renders inside the activity
   * timeline. This replaces the old behavior of folding the text into tool
   * trace lines (which polluted `traces[]` with prose) — and it never deletes
   * or rewrites content, so live rendering and history replay stay identical.
   */
  function convertAssistantAnswerToNarration(index: number): void {
    const target = messages[index];
    if (
      !target
      || target.role !== "assistant"
      || target.kind === "trace"
      || target.kind === "narration"
      || target.media
    ) {
      return;
    }
    const hasContent = Boolean(String(target.content ?? "").trim());
    const hasReasoning = Boolean(String(target.reasoning ?? "").trim());
    if (!hasContent && !hasReasoning) return;
    const segment = typeof target.activitySegmentId === "string" && target.activitySegmentId
      ? target.activitySegmentId
      : currentTurnActivitySegment();
    messages[index] = {
      ...target,
      ...(hasContent ? { kind: "narration" } : {}),
      isStreaming: false,
      reasoningStreaming: false,
      activitySegmentId: segment,
    };
    activeActivitySegmentId = segment;
  }

  function promoteInterruptedNarration(turnId = activeReplayTurnId): void {
    if (!turnId) return;
    for (let index = messages.length - 1; index >= 0; index -= 1) {
      const message = messages[index];
      if (
        message.turnId !== turnId
        || message.kind !== "narration"
        || !String(message.content ?? "").trim()
      ) {
        continue;
      }
      const promoted = { ...message };
      delete promoted.kind;
      delete promoted.activitySegmentId;
      messages[index] = promoted;
      return;
    }
  }

  function detachOpenAnswerBeforeActivity(): void {
    closedAnswerMessageId = null;
    bufferMessageId = null;
    bufferParts = [];
  }

  function fileEditKey(edit: Dict): string {
    const uiToolCallId = String(edit.ui_tool_call_id ?? "");
    const callId = String(edit.call_id ?? "");
    const tool = String(edit.tool ?? "");
    const identity = uiToolCallId ? `ui:${uiToolCallId}` : callId ? `call:${callId}` : `legacy:${tool}`;
    const editPath = String(edit.absolute_path ?? edit.path ?? "pending").replace(/\\/gu, "/");
    return `${identity}|${tool}|${editPath}`;
  }

  function fileEditsShareActivity(left: Dict, right: Dict): boolean {
    const leftUi = stringValue(left.ui_tool_call_id);
    const rightUi = stringValue(right.ui_tool_call_id);
    if (leftUi && rightUi) {
      return leftUi === rightUi && String(left.tool ?? "") === String(right.tool ?? "");
    }
    const leftCall = stringValue(left.call_id);
    const rightCall = stringValue(right.call_id);
    if (leftCall && rightCall) {
      return leftCall === rightCall && String(left.tool ?? "") === String(right.tool ?? "");
    }
    return !leftUi
      && !rightUi
      && !leftCall
      && !rightCall
      && String(left.tool ?? "") === String(right.tool ?? "");
  }

  function mergeFileEdit(existing: Dict, incoming: Dict): Dict {
    const incomingRank = PHASE_RANK[String(incoming.phase)] ?? 0;
    const existingRank = PHASE_RANK[String(existing.phase)] ?? 0;
    const merged: Dict = incomingRank >= existingRank
      ? { ...existing, ...incoming }
      : {
          ...existing,
          ...(!existing.ui_tool_call_id && incoming.ui_tool_call_id ? { ui_tool_call_id: incoming.ui_tool_call_id } : {}),
          ...(!existing.call_id && incoming.call_id ? { call_id: incoming.call_id } : {}),
          ...(!existing.path && incoming.path ? { path: incoming.path } : {}),
          ...(!existing.absolute_path && incoming.absolute_path ? { absolute_path: incoming.absolute_path } : {}),
        };
    if (incoming.path && !incoming.pending) delete merged.pending;
    return merged;
  }

  function findFileEditTraceIndex(segment: string | null, edits: Dict[]): number | null {
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      const candidate = messages[i];
      if (!messageBelongsToActiveTurn(candidate)) continue;
      if (!activeReplayTurnId && candidate.role === "user") break;
      if (candidate.kind !== "trace" || !candidate.fileEdits) continue;
      const existingEdits = candidate.fileEdits;
      if (!Array.isArray(existingEdits)) continue;
      for (const existing of existingEdits) {
        if (isDict(existing) && edits.some((incoming) => fileEditsShareActivity(existing, incoming))) return i;
      }
    }
    return null;
  }

  function toolEventName(event: Dict): string {
    if (typeof event.name === "string" && event.name) {
      return event.name;
    }
    const fn = isDict(event.function) ? event.function : null;
    return typeof fn?.name === "string" && fn.name ? fn.name : "";
  }

  function toolEventCallId(event: Dict): string {
    return typeof event.call_id === "string" && event.call_id ? event.call_id : "";
  }

  function toolEventUiCallId(event: Dict): string {
    return typeof event.ui_tool_call_id === "string" && event.ui_tool_call_id ? event.ui_tool_call_id : "";
  }

  function fileEditCallId(edit: Dict): string {
    return typeof edit.call_id === "string" && edit.call_id ? edit.call_id : "";
  }

  function fileEditUiCallId(edit: Dict): string {
    return typeof edit.ui_tool_call_id === "string" && edit.ui_tool_call_id ? edit.ui_tool_call_id : "";
  }

  function fileEditMatchesToolEvent(edit: Dict, event: Dict): boolean {
    const editUiCallId = fileEditUiCallId(edit);
    const eventUiCallId = toolEventUiCallId(event);
    if (editUiCallId && eventUiCallId) {
      if (editUiCallId !== eventUiCallId) return false;
      const name = toolEventName(event);
      return !name || String(edit.tool ?? "") === name;
    }
    const editCallId = fileEditCallId(edit);
    const eventCallId = toolEventCallId(event);
    if (!editCallId || !eventCallId || editCallId !== eventCallId) {
      return false;
    }
    const name = toolEventName(event);
    return !name || String(edit.tool ?? "") === name;
  }

  function toolEventsMatch(left: Dict, right: Dict): boolean {
    const leftUiCallId = toolEventUiCallId(left);
    const rightUiCallId = toolEventUiCallId(right);
    if (leftUiCallId && rightUiCallId) {
      if (leftUiCallId !== rightUiCallId) return false;
      const leftName = toolEventName(left);
      const rightName = toolEventName(right);
      return !leftName || !rightName || leftName === rightName;
    }
    const leftCallId = toolEventCallId(left);
    const rightCallId = toolEventCallId(right);
    if (!leftCallId || !rightCallId || leftCallId !== rightCallId) {
      return false;
    }
    const leftName = toolEventName(left);
    const rightName = toolEventName(right);
    return !leftName || !rightName || leftName === rightName;
  }

  function hasFileEdits(message: Dict | undefined): boolean {
    return Boolean(message?.kind === "trace" && Array.isArray(message.fileEdits) && message.fileEdits.length);
  }

  function findFileEditTraceIndexForToolEvents(events: Dict[]): number | null {
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      const candidate = messages[i];
      if (!messageBelongsToActiveTurn(candidate)) continue;
      if (!activeReplayTurnId && candidate.role === "user") break;
      if (candidate.kind !== "trace" || !Array.isArray(candidate.fileEdits)) continue;
      if (candidate.fileEdits.some((edit: unknown) => isDict(edit) && events.some((event) => fileEditMatchesToolEvent(edit, event)))) {
        return i;
      }
    }
    return null;
  }

  function findToolTraceIndexForToolEvents(events: Dict[], segment: string): number | null {
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      const candidate = messages[i];
      if (!messageBelongsToActiveTurn(candidate)) continue;
      if (!activeReplayTurnId && candidate.role === "user") break;
      if (candidate.kind !== "trace" || candidate.activitySegmentId !== segment || !Array.isArray(candidate.toolEvents)) continue;
      if (candidate.toolEvents.some((event: unknown) => isDict(event) && events.some((incoming) => toolEventsMatch(event, incoming)))) {
        return i;
      }
    }
    return null;
  }

  function findToolTraceSegmentIdForFileEdits(edits: Dict[]): string | null {
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      const candidate = messages[i];
      if (!messageBelongsToActiveTurn(candidate)) continue;
      if (!activeReplayTurnId && candidate.role === "user") break;
      if (candidate.kind !== "trace" || !Array.isArray(candidate.toolEvents)) continue;
      if (candidate.toolEvents.some((event: unknown) => isDict(event) && edits.some((edit) => fileEditMatchesToolEvent(edit, event)))) {
        return typeof candidate.activitySegmentId === "string" ? candidate.activitySegmentId : null;
      }
    }
    return null;
  }

  function upsertFileEdits(edits: Dict[], rec: Dict, idx: number): void {
    if (edits.length === 0) return;
    detachOpenAnswerBeforeActivity();
    const relatedToolSegmentId = findToolTraceSegmentIdForFileEdits(edits);
    let segment = activeFileEditSegmentId ?? relatedToolSegmentId ?? currentTurnActivitySegment();
    let targetIndex = findFileEditTraceIndex(segment, edits);
    let last: Dict;
    if (targetIndex !== null) {
      last = messages[targetIndex];
      segment = String(last.activitySegmentId ?? relatedToolSegmentId ?? segment);
      activeFileEditSegmentId = segment;
    } else {
      activeFileEditSegmentId = segment;
      messages.push({
        id: newId("tr", idx),
        role: "tool",
        kind: "trace",
        content: "",
        traces: [],
        fileEdits: [],
        activitySegmentId: segment,
        ...activeTurnPatch(),
        ...createdAtPatch(rec),
      });
      targetIndex = messages.length - 1;
      last = messages[targetIndex];
    }
    if (!segment) {
      segment = relatedToolSegmentId ?? currentTurnActivitySegment();
      activeFileEditSegmentId = segment;
    }
    const existing = Array.isArray(last.fileEdits) ? [...last.fileEdits] : [];
    for (const edit of edits) {
      if (!isDict(edit)) continue;
      if (edit.path && !edit.pending) {
        for (let pos = existing.length - 1; pos >= 0; pos -= 1) {
          const candidate = existing[pos];
          if (isDict(candidate) && candidate.pending && fileEditsShareActivity(candidate, edit)) existing.splice(pos, 1);
        }
      }
      const indexByKey = new Map<string, number>();
      existing.forEach((candidate, pos) => {
        if (isDict(candidate)) indexByKey.set(fileEditKey(candidate), pos);
      });
      const key = fileEditKey(edit);
      const fallbackPos = existing.findIndex((candidate) => (
        isDict(candidate)
        && fileEditsShareActivity(candidate, edit)
        && String(candidate.absolute_path ?? candidate.path ?? "pending").replace(/\\/gu, "/")
          === String(edit.absolute_path ?? edit.path ?? "pending").replace(/\\/gu, "/")
      ));
      const pos = indexByKey.get(key) ?? (fallbackPos >= 0 ? fallbackPos : undefined);
      if (pos !== undefined) {
        existing[pos] = mergeFileEdit(existing[pos], edit);
      } else {
        indexByKey.set(key, existing.length);
        existing.push({ ...edit });
      }
    }
    messages[targetIndex] = {
      ...last,
      content: "",
      traces: [],
      fileEdits: existing,
      activitySegmentId: last.activitySegmentId ?? relatedToolSegmentId ?? segment,
    };
  }

  for (const [idx, rec] of lines.entries()) {
    const previousReplayTurnId = activeReplayTurnId;
    activateReplayState(rec);
    const ev = rec.event;
    if (ev === "user") {
      const interruptedTurnId = previousReplayTurnId && previousReplayTurnId !== activeReplayTurnId
        ? previousReplayTurnId
        : activeReplayTurnId;
      if (
        interruptedTurnId
        && messages.some((message) => message.role === "user" && message.turnId === interruptedTurnId)
        && !messages.some((message) => (
          message.turnId === interruptedTurnId
          && message.role === "assistant"
          && message.kind !== "trace"
          && message.kind !== "narration"
          && String(message.content ?? "").trim()
        ))
      ) {
        promoteInterruptedNarration(interruptedTurnId);
      }
      suppressUntilTurnEnd = false;
      activeActivitySegmentId = null;
      activeFileEditSegmentId = null;
      closedAnswerMessageId = null;
      bufferMessageId = null;
      bufferParts = [];
      const text = typeof rec.text === "string" ? rec.text : "";
      const rawMediaPaths = Array.isArray(rec.media_paths) ? rec.media_paths : [];
      const mediaPaths = rawMediaPaths.filter(Boolean).map((item) => String(item));
      const mediaAttachments = mediaPaths.length && augmentUserMedia ? augmentUserMedia(mediaPaths) : null;
      const row: Dict = {
        id: newId("u", idx),
        role: "user",
        content: text,
        ...activeTurnPatch(),
        ...messageCreatedAtPatch("user", rec),
      };
      const clientRequestId = stringValue(rec.client_request_id)
        ?? stringValue(rec.clientRequestId);
      if (clientRequestId) row.client_request_id = clientRequestId;
      if (mediaAttachments?.length) {
        row.media = mediaAttachments;
        if (mediaAttachments.every((item) => item.kind === "image")) {
          row.images = mediaAttachments.map((item) => ({ url: item.url, name: item.name }));
        }
      }
      if (Array.isArray(rec.mcp_presets) && rec.mcp_presets.length) {
        row.mcpPresets = rec.mcp_presets.filter(isDict).map((preset) => ({ ...preset }));
      }
      messages.push(row);
      continue;
    }

    if (ev === "agent_question_response") {
      const requestId = stringValue(rec.request_id);
      if (!requestId || !Array.isArray(rec.answers)) continue;
      for (let index = messages.length - 1; index >= 0; index -= 1) {
        const candidate = messages[index];
        const ui = isDict(candidate.agent_ui) ? candidate.agent_ui : null;
        const card = ui && isDict(ui.questionCard) ? ui.questionCard : null;
        if (stringValue(card?.requestId) !== requestId) continue;
        messages[index] = {
          ...candidate,
          questionResponse: { requestId, answers: rec.answers, ...(rec.cancelled === true ? { cancelled: true } : {}) },
          ...(rec.cancelled === true ? { questionInterrupted: true } : {}),
        };
        break;
      }
      continue;
    }

    if (ev === "file_edit") {
      if (Array.isArray(rec.edits)) upsertFileEdits(rec.edits.filter(isDict), rec, idx);
      continue;
    }

    if (ev === "context_compaction") {
      upsertContextCompactionDivider(rec, idx);
      continue;
    }

    if (ev === "delta") {
      if (suppressUntilTurnEnd) continue;
      const chunk = rec.text;
      if (typeof chunk !== "string") continue;
      closedAnswerMessageId = null;
      const adopted: string | null = bufferMessageId === null ? findActivePlaceholder(messages) : null;
      if (bufferMessageId === null) {
        if (adopted) {
          bufferMessageId = adopted;
          const messageIndex = messages.findIndex((message) => message.id === adopted);
          if (messageIndex >= 0 && messages[messageIndex].createdAt == null) {
            messages[messageIndex] = { ...messages[messageIndex], ...messageCreatedAtPatch("assistant", rec) };
          }
        } else {
          bufferMessageId = newId("buf", idx);
          messages.push({
            id: bufferMessageId,
            role: "assistant",
            content: "",
            isStreaming: true,
            ...activeTurnPatch(),
            ...messageCreatedAtPatch("assistant", rec),
          });
        }
      }
      bufferParts.push(chunk);
      const combined = bufferParts.join("");
      const messageIndex = messages.findIndex((message) => message.id === bufferMessageId);
      if (messageIndex >= 0) messages[messageIndex] = { ...messages[messageIndex], content: combined, isStreaming: true };
      continue;
    }

    if (ev === "stream_end") {
      if (suppressUntilTurnEnd) {
        closedAnswerMessageId = null;
        bufferMessageId = null;
        bufferParts = [];
        continue;
      }
      let closedId = bufferMessageId;
      const finalText = rec.text;
      if (typeof finalText === "string") {
        if (bufferMessageId === null) {
          bufferMessageId = newId("buf", idx);
          closedId = bufferMessageId;
          messages.push({
            id: bufferMessageId,
            role: "assistant",
            content: finalText,
            isStreaming: true,
            ...activeTurnPatch(),
            ...messageCreatedAtPatch("assistant", rec),
          });
        } else {
          const messageIndex = messages.findIndex((message) => message.id === bufferMessageId);
          if (messageIndex >= 0) messages[messageIndex] = { ...messages[messageIndex], content: finalText, isStreaming: true };
        }
      }
      if (rec.resuming === true) {
        const targetIndex = closedId
          ? messages.findIndex((message) => message.id === closedId && message.role === "assistant" && message.kind !== "trace")
          : findLatestFoldableAssistantAnswerIndex();
        if (targetIndex !== null && targetIndex >= 0) convertAssistantAnswerToNarration(targetIndex);
        closedAnswerMessageId = null;
      } else {
        closedAnswerMessageId = closedId;
      }
      bufferMessageId = null;
      bufferParts = [];
      continue;
    }

    if (ev === "reasoning_delta") {
      if (suppressUntilTurnEnd) continue;
      const chunk = rec.text;
      if (typeof chunk !== "string" || !chunk) continue;
      closeFileEditPhaseBeforeActivity();
      attachReasoningChunk(messages, chunk, rec, idx);
      continue;
    }

    if (ev === "reasoning_end") {
      if (suppressUntilTurnEnd) continue;
      closeReasoning(messages);
      continue;
    }

    if (ev === "message") {
      const kind = rec.kind;
      if (suppressUntilTurnEnd && (kind === "tool_hint" || kind === "progress" || kind === "reasoning")) {
        continue;
      }
      if (kind === "reasoning") {
        const line = rec.text;
        if (typeof line !== "string" || !line) continue;
        closeFileEditPhaseBeforeActivity();
        attachReasoningChunk(messages, line, rec, idx);
        closeReasoning(messages);
        continue;
      }
      if (kind === "tool_hint" || kind === "progress") {
        const structuredEvents = normalizeToolEvents(rec.tool_events);
        const text = typeof rec.text === "string" ? rec.text : "";
        // Older mirrors recorded empty settlement callbacks between stream_end and the final answer.
        if (!hasTranscriptProgress(text, structuredEvents, rec.agent_ui)) continue;
        detachOpenAnswerBeforeActivity();
        if (!structuredEvents.length && isLikelyNarrativeProgressText(text)) {
          absorbComplete({ content: text }, rec, idx);
          continue;
        }
        const structured = toolTraceLinesFromEvents(structuredEvents);
        const traceLines = structured.length ? structured : (text ? [text] : []);
        if (!traceLines.length) continue;
        const relatedFileEditIndex = structuredEvents.length ? findFileEditTraceIndexForToolEvents(structuredEvents) : null;
        const relatedFileEdit = relatedFileEditIndex !== null ? messages[relatedFileEditIndex] : null;
        const segment = typeof relatedFileEdit?.activitySegmentId === "string" ? relatedFileEdit.activitySegmentId : currentTurnActivitySegment();
        if (structuredEvents.length) {
          const existingToolTraceIndex = findToolTraceIndexForToolEvents(structuredEvents, segment);
          if (existingToolTraceIndex !== null) {
            const target = messages[existingToolTraceIndex];
            const prevTraces = Array.isArray(target.traces) ? [...target.traces] : [target.content].filter(Boolean).map(String);
            const [mergedTraces] = structured.length
              ? mergeUniqueToolTraceLines(prevTraces, structured)
              : [[...prevTraces, ...traceLines], true] as [string[], boolean];
            messages[existingToolTraceIndex] = {
              ...target,
              traces: mergedTraces,
              content: mergedTraces.at(-1) ?? "",
              toolEvents: mergeToolEvents(target.toolEvents, structuredEvents),
              activitySegmentId: target.activitySegmentId ?? segment,
            };
            activeActivitySegmentId = segment;
            continue;
          }
        }
        const lastIndex = latestActiveMessageIndex();
        const last = lastIndex >= 0 ? messages[lastIndex] : undefined;
        if (
          last
          && last.kind === "trace"
          && !hasFileEdits(last)
          && !last.isStreaming
          && (last.activitySegmentId == null || last.activitySegmentId === segment)
        ) {
          const prevTraces = Array.isArray(last.traces) ? [...last.traces] : [last.content].filter(Boolean).map(String);
          let mergedTraces: string[];
          if (structured.length) {
            const [traces, added] = mergeUniqueToolTraceLines(prevTraces, structured);
            if (!added && !structuredEvents.length) continue;
            mergedTraces = traces;
          } else {
            mergedTraces = [...prevTraces, ...traceLines];
          }
          messages[lastIndex] = {
            ...last,
            traces: mergedTraces,
            content: mergedTraces.at(-1) ?? "",
            toolEvents: structuredEvents.length ? mergeToolEvents(last.toolEvents, structuredEvents) : last.toolEvents,
            activitySegmentId: last.activitySegmentId ?? segment,
          };
          activeActivitySegmentId = segment;
        } else {
          messages.push({
            id: newId("tr", idx),
            role: "tool",
            kind: "trace",
            content: traceLines.at(-1) ?? "",
            traces: traceLines,
            ...(structuredEvents.length ? { toolEvents: structuredEvents } : {}),
            activitySegmentId: segment,
            ...activeTurnPatch(),
            ...createdAtPatch(rec),
          });
          activeActivitySegmentId = segment;
        }
        continue;
      }

      const content = typeof rec.text === "string" ? rec.text : "";
      const media = normalizeAssistantMediaAttachments(rec, augmentAssistantMedia);
      const structuredModelError = modelError(rec.model_error);
      const agentUi = rec.agent_ui;
      const hasAssistantPayload = Boolean(content.trim() || media.length || structuredModelError || agentUi != null);
      const extra: Dict = { content };
      if (media.length) extra.media = media;
      if (structuredModelError) extra.model_error = structuredModelError;
      if (agentUi != null) extra.agent_ui = agentUi;
      if (typeof rec.latency_ms === "number" && rec.latency_ms >= 0) extra.latencyMs = Math.trunc(rec.latency_ms);
      if (isCronProactiveRecord(rec)) {
        if (!hasAssistantPayload) continue;
        const deliveryId = stringValue(rec.metadata.deliveryId);
        if (deliveryId && cronDeliveryIds.has(deliveryId)) continue;
        if (deliveryId) cronDeliveryIds.add(deliveryId);
        // Preserve the live identity when hydrating history so reconnecting
        // clients can deduplicate the delivery without notifying again.
        extra.metadata = { ...rec.metadata, replayed: true };
        closedAnswerMessageId = null;
        bufferMessageId = null;
        bufferParts = [];
        absorbComplete(extra, rec, idx);
        continue;
      }
      if (agentUi != null) {
        closedAnswerMessageId = null;
        bufferMessageId = null;
        bufferParts = [];
        absorbComplete(extra, rec, idx);
        continue;
      }
      const targetMessageId = bufferMessageId ?? closedAnswerMessageId;
      if (
        (structuredModelError?.category === "image_input_unsupported"
          || structuredModelError?.category === "image_analysis_failed")
        && targetMessageId
      ) {
        const targetIndex = messages.findIndex((message) => message.id === targetMessageId);
        const target = targetIndex >= 0 ? messages[targetIndex] : null;
        if (target && String(target.content ?? "").trim()) {
          messages[targetIndex] = {
            ...target,
            isStreaming: false,
            reasoningStreaming: false,
          };
          absorbComplete(extra, rec, idx);
          closedAnswerMessageId = null;
          bufferMessageId = null;
          bufferParts = [];
          continue;
        }
      }
      if (absorbCompleteIntoMessage(targetMessageId, extra)) {
        closedAnswerMessageId = targetMessageId;
        bufferMessageId = null;
        bufferParts = [];
        if (media.length) suppressUntilTurnEnd = true;
        continue;
      }
      closedAnswerMessageId = null;
      bufferMessageId = null;
      bufferParts = [];
      if (!hasAssistantPayload) continue;
      absorbComplete(extra, rec, idx);
      if (media.length) suppressUntilTurnEnd = true;
      continue;
    }

    if (ev === "turn_end") {
      if (activeReplayTurnId) closedReplayTurnIds.add(activeReplayTurnId);
      suppressUntilTurnEnd = false;
      activeActivitySegmentId = null;
      activeFileEditSegmentId = null;
      messages = messages.map((message) => (
        messageBelongsToActiveTurn(message) ? finishActivityProgressForTurnEnd(message) : message
      ));
      pruneReasoningOnly();
      if (typeof rec.latency_ms === "number" && rec.latency_ms >= 0) stampLatency(Math.trunc(rec.latency_ms));
      const finishedAt = transcriptCreatedAt(rec);
      if (finishedAt != null) stampAssistantFinishedAt(finishedAt);
      closedAnswerMessageId = null;
      bufferMessageId = null;
      bufferParts = [];
    }
  }

  return messages.map((message) => {
    let out = { ...message };
    if (augmentAssistantText && out.role === "assistant" && out.kind !== "trace" && typeof out.content === "string") {
      out = { ...out, content: augmentAssistantText(out.content) };
    }
    const belongsToOpenIdentifiedTurn = typeof out.turnId === "string"
      && !closedReplayTurnIds.has(out.turnId)
      && (options.runningTurn === undefined || (options.runningTurn !== null
        && (!options.runningTurn.turnId || options.runningTurn.turnId === out.turnId)));
    if (out.kind !== "context_compaction" && !belongsToOpenIdentifiedTurn) delete out.isStreaming;
    if (!belongsToOpenIdentifiedTurn) delete out.reasoningStreaming;
    if (options.runningTurn !== undefined && !belongsToOpenIdentifiedTurn) {
      if (Array.isArray(out.toolEvents)) out.toolEvents = out.toolEvents.map((event: Dict) =>
        event.phase === "end" || event.phase === "error" ? event
          : { ...event, phase: "error", error: "Execution interrupted; outcome unknown." });
      if (Array.isArray(out.fileEdits)) out.fileEdits = out.fileEdits.map((edit: Dict) =>
        edit.status === "done" || edit.status === "error" ? edit
          : { ...edit, phase: "error", status: "error", error: "Execution interrupted; outcome unknown." });
    }
    if (options.runningTurn !== undefined && !belongsToOpenIdentifiedTurn && out.compactionStatus === "running") {
      out = { ...out, isStreaming: false, compactionStatus: "error", content: "会话压缩已中断" };
    }
    const card = isDict(out.agent_ui) && isDict(out.agent_ui.questionCard) ? out.agent_ui.questionCard : null;
    if (card && !out.questionResponse && (
      (typeof out.turnId === "string" && closedReplayTurnIds.has(out.turnId))
      || (typeof card.requestId === "string" && options.isQuestionPending?.(card.requestId) === false)
    )) {
      out.questionInterrupted = true;
      delete out.isStreaming;
    }
    return out;
  });
}

export function lastTranscriptUserTurnClosed(lines: Dict[]): boolean {
  let sawUser = false;
  let closed = false;
  for (const rec of lines) {
    if (rec.event === "user") {
      sawUser = true;
      closed = false;
      continue;
    }
    if (sawUser && rec.event === "turn_end") {
      closed = true;
    }
  }
  return sawUser && closed;
}

export function lastTranscriptTurnState(lines: Dict[]): Dict {
  const turnOrder: string[] = [];
  const seenTurnIds = new Set<string>();
  const closedTurnIds = new Set<string>();

  for (const rec of lines) {
    const turnId = stringValue(rec.turn_id) ?? stringValue(rec.turnId);
    if (!turnId) continue;
    const edits = Array.isArray(rec.edits) ? rec.edits : [];
    const cancellationTerminal = rec.cancellation_terminal === true
      || (rec.event === "file_edit" && edits.length > 0 && edits.every((edit) => isDict(edit) && edit.cancellation_terminal === true));
    if (cancellationTerminal && !seenTurnIds.has(turnId)) continue;
    if (!seenTurnIds.has(turnId)) {
      seenTurnIds.add(turnId);
      turnOrder.push(turnId);
    }
    if (rec.event === "turn_end") closedTurnIds.add(turnId);
  }

  const lastTurnId = turnOrder.at(-1);
  if (!lastTurnId) return { last_turn_closed: lastTranscriptUserTurnClosed(lines) };
  return {
    last_turn_id: lastTurnId,
    last_turn_closed: closedTurnIds.has(lastTurnId),
  };
}

/** A parent can have ended its own turn while still waiting for a delegated task. */
export function pausedTranscriptTurn(
  lines: Dict[],
  tasks: BuildWebuiThreadResponseOptions["subagentTasks"],
  turn = lastTranscriptTurnState(lines),
) {
  const turnId = stringValue(turn.last_turn_id);
  if (!turnId) return null;
  const user = lines.findLast(line => line.event === "user");
  if (!user) return null;
  const request = lines.findLast(line => line.event === "user" || line.continue_turn_id)!;
  const parentId = stringValue(request.turn_id) ?? stringValue(request.turnId) ?? turnId;
  const children = Array.isArray(tasks) ? tasks.filter(task => task?.parentTurnId === parentId) : [];
  const held = children.some(task => task.pausedByTurnId === turnId);
  const manual = held || lines.some(line => line.event === "stop_result" && line.turn_id === turnId
    && line.paused === true && line.stopped > 0);
  const delegated = held || (children.some(task => task.state === "interrupted")
    && (parentId === turnId || children.some(task => task.resultTurnId === turnId)));
  if (!manual && !delegated && turn.last_turn_closed !== false) return null;
  return { turnId, manual, delegated, children, originalTask: stringValue(user.text) };
}

function lastTranscriptGoalOutcome(lines: Dict[], lastTurnId: string | null): Dict {
  let lastTurnEnd: Dict | null = null;
  for (const rec of lines) {
    if (rec.event !== "turn_end") continue;
    const turnId = stringValue(rec.turn_id) ?? stringValue(rec.turnId);
    if (!lastTurnId || turnId === lastTurnId) lastTurnEnd = rec;
  }
  if (!lastTurnEnd) return {};
  const goalId = stringValue(lastTurnEnd.goal_id);
  const goalOutcome = lastTurnEnd.goal_outcome;
  if (!goalId || !isGoalStatus(goalOutcome)) return {};
  return {
    last_turn_goal_id: goalId,
    last_turn_goal_outcome: goalOutcome,
  };
}

function isGoalStatus(value: unknown): boolean {
  return value === "active"
    || value === "paused"
    || value === "blocked"
    || value === "usage_limited"
    || value === "budget_limited"
    || value === "completed";
}

function queueSteerRecoveryIdentity(message: Dict): { clientRequestId: string; turnId: string } | null {
  if (!isDict(message.webui_queue_steer_recovery)) return null;
  const clientRequestId = stringValue(message.webui_queue_steer_recovery.client_request_id)
    ?? stringValue(message.client_request_id);
  const turnId = stringValue(message.webui_queue_steer_recovery.turn_id)
    ?? stringValue(message.turn_id)
    ?? stringValue(message.turnId);
  return clientRequestId && turnId ? { clientRequestId, turnId } : null;
}

function queueSteerUiIdentity(message: Dict): { clientRequestId: string; turnId: string } | null {
  if (message.role !== "user") return null;
  const clientRequestId = stringValue(message.client_request_id)
    ?? stringValue(message.clientRequestId);
  const turnId = stringValue(message.turnId) ?? stringValue(message.turn_id);
  return clientRequestId && turnId ? { clientRequestId, turnId } : null;
}

function queueSteerIdentityKey(clientRequestId: string, turnId: string): string {
  return `${clientRequestId}\0${turnId}`;
}

function orderQueueSteerUsersBeforeFinalAnswers(messages: Dict[], sessionMessages: Dict[] | null | undefined): Dict[] {
  const recoveryOrder = new Map<string, number>();
  const turnOrder: string[] = [];
  for (const message of sessionMessages ?? []) {
    const identity = queueSteerRecoveryIdentity(message);
    if (!identity) continue;
    const key = queueSteerIdentityKey(identity.clientRequestId, identity.turnId);
    if (recoveryOrder.has(key)) continue;
    recoveryOrder.set(key, recoveryOrder.size);
    if (!turnOrder.includes(identity.turnId)) turnOrder.push(identity.turnId);
  }
  if (!recoveryOrder.size) return messages;

  let ordered = [...messages];
  for (const turnId of turnOrder) {
    const finalAnswer = [...ordered].reverse().find((message) => (
      message.role === "assistant"
      && stringValue(message.turnId) === turnId
      && message.kind !== "trace"
      && message.kind !== "narration"
      && message.kind !== "context_compaction"
    ));
    if (!finalAnswer) continue;
    const answerIndex = ordered.indexOf(finalAnswer);
    const steerUsers = ordered.filter((message) => {
      const identity = queueSteerUiIdentity(message);
      return identity?.turnId === turnId
        && recoveryOrder.has(queueSteerIdentityKey(identity.clientRequestId, identity.turnId));
    });
    if (!steerUsers.length || steerUsers.every((message) => ordered.indexOf(message) < answerIndex)) {
      continue;
    }
    steerUsers.sort((left, right) => {
      const leftIdentity = queueSteerUiIdentity(left)!;
      const rightIdentity = queueSteerUiIdentity(right)!;
      return recoveryOrder.get(queueSteerIdentityKey(leftIdentity.clientRequestId, leftIdentity.turnId))!
        - recoveryOrder.get(queueSteerIdentityKey(rightIdentity.clientRequestId, rightIdentity.turnId))!;
    });
    const steerSet = new Set(steerUsers);
    ordered = ordered.filter((message) => !steerSet.has(message));
    ordered.splice(ordered.indexOf(finalAnswer), 0, ...steerUsers);
  }
  return ordered;
}

export function buildWebuiThreadResponse(sessionKey: string, messages: any[]): Dict;
export function buildWebuiThreadResponse(sessionKey: string, options?: BuildWebuiThreadResponseOptions | null): Dict | null;
export function buildWebuiThreadResponse(sessionKey: string, messagesOrOptions: any[] | BuildWebuiThreadResponseOptions | null = null): Dict | null {
  if (Array.isArray(messagesOrOptions)) return { id: sessionKey, messages: messagesOrOptions };
  const options = messagesOrOptions ?? {};
  const surface = options.surface ?? "gui";
  const allLines = readTranscriptLines(sessionKey);
  if (!allLines.length) return null;
  const lines = surfaceAwareTranscriptLines(allLines, surface);
  const turnState = lastTranscriptTurnState(lines);
  const lastTurnId = stringValue(turnState.last_turn_id);
  const pause = options.runningTurn === null
    ? pausedTranscriptTurn(lines, surface === "gui" ? options.subagentTasks : undefined, turnState)
    : null;
  const messages = replayTranscriptToUiMessages(lines, {
    ...options,
    sessionMessages: surface === "tui"
      ? (options.sessionMessages ?? []).filter(
          (message) => parseTurnSource(message.turn_source)?.kind === "tui",
        )
      : options.sessionMessages,
  });
  return {
    schemaVersion: WEBUI_TRANSCRIPT_SCHEMA_VERSION,
    sessionKey,
    ...turnState,
    ...(options.runningTurn !== undefined
      ? {
          last_turn_interrupted: Boolean(pause),
          ...(pause?.manual ? { paused_by_user: true } : {}),
          ...(pause?.delegated ? { delegation_interrupted: true } : {}),
        }
      : {}),
    ...lastTranscriptGoalOutcome(lines, lastTurnId),
    messages: surface === "gui"
      ? orderQueueSteerUsersBeforeFinalAnswers(messages, options.sessionMessages)
      : messages,
  };
}
