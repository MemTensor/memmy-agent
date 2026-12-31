import { axAttemptRecord, type AxAttemptRecord } from "./ax-attempt-coverage.js";
import { summarizeCaptureQuality } from "./capture-quality.js";
import { recordingCheckpointRecord, recordingGapRecord } from "../core/recorder-checkpoint.js";
import { redactSensitive } from "./summarize-history.js";
import { captureGapRecord, captureHealthSignal, type CaptureGapRecord, type RecorderHealthSignal } from "./recorder-health.js";
import { previousControlsAtPoint as projectPreviousControls } from "../win/native-event-adapter.js";

export const MAX_EVIDENCE_CHARS = 12_000;
// Refresh raw-backed archives when their durable evidence projection changes.
export const RETENTION_EVIDENCE_VERSION = 3;

// Compacting the event stream into activity arcs.
//
// A ten-minute window is hundreds of events, most of them one keystroke each.
// Sending that verbatim is both unaffordable and useless: the model would be
// reading a transcript when what it needs is the shape of the work. Group
// consecutive events by application and report each run once, keeping the
// semantic labels — a clicked message, a page title — because those are what
// let the summary say what actually happened.

interface HistoryEvent {
  recordType?: string;
  sequence?: number;
  timestamp?: string;
  eventType?: string;
  application?: { name?: string; bundleId?: string };
  details?: Record<string, unknown>;
  /** The focused window's accessibility tree: a full snapshot, or a diff from the last. */
  ax?: { mode?: string; text?: string; windowKey?: string; truncated?: boolean; readFailures?: number; truncationReasons?: string[] };
}

const MAX_CAPTURE_EVIDENCE_CHARS = 2_000;
const AX_TRUNCATION_REASONS = ["time_budget", "node_limit", "child_limit"];

function captureEvidence(events: HistoryEvent[], signals: RecorderHealthSignal[], gaps: CaptureGapRecord[],
  retain: boolean, quality: ReturnType<typeof summarizeCaptureQuality>, attempts: AxAttemptRecord[]): string {
  const snapshots = events.filter((event) => event.ax && typeof event.ax.text === "string");
  const full = snapshots.filter((event) => event.ax!.mode === "fullTree").length;
  const diffs = snapshots.filter((event) => event.ax!.mode === "diffFromPrevious").length;
  const textBearing = snapshots.filter((event) => event.ax!.text!.split("\n")
    .some((line) => screenLineText(line.replace(/^[+-] /u, ""))));
  const reportedReasons = snapshots.flatMap(({ ax }) => Array.isArray(ax?.truncationReasons) ? [ax.truncationReasons] : []);
  const truncationReasons = AX_TRUNCATION_REASONS.map((reason) =>
    `${reason}=${reportedReasons.filter((reasons) => reasons.includes(reason)).length}`);
  const summaries = new Map<string, { count: number; first: string; last: string }>();
  for (const signal of signals) {
    const previous = summaries.get(signal.code);
    summaries.set(signal.code, { count: Math.min(Number.MAX_SAFE_INTEGER, (previous?.count ?? 0) + (signal.count ?? 1)),
      first: previous && previous.first < signal.timestamp ? previous.first : signal.timestamp,
      last: previous && previous.last > signal.timestamp ? previous.last : signal.timestamp });
  }
  const gapGroups = new Map<string, { count: number; first: string; last: string }>();
  for (const gap of gaps) {
    const key = `${gap.actionKind}${gap.button ? ` button=${gap.button}` : ""} reason=${gap.reason}`;
    const previous = gapGroups.get(key);
    gapGroups.set(key, { count: Math.min(Number.MAX_SAFE_INTEGER, (previous?.count ?? 0) + (gap.count ?? 1)),
      first: previous && previous.first < gap.timestamp ? previous.first : gap.timestamp,
      last: previous && previous.last > gap.timestamp ? previous.last : gap.timestamp });
  }
  const introduction = [
    "Capture evidence (supplied records only; not complete activity coverage):",
    `AX records: ${snapshots.length}; text-bearing: ${textBearing.length}; empty/unreadable: ${snapshots.length - textBearing.length}; partial: ${quality.ax_partial_records}; quality unreported: ${quality.ax_quality_unknown_records}.`,
    ...(reportedReasons.length ? [`Truncation reasons in supplied AX records (not dropped attempts): ${truncationReasons.join("; ")}.`] : []),
    `Full trees: ${full}; diffs: ${diffs}; diffs without a supplied continuous baseline: ${quality.ax_unbased_diff_records}.`,
    `Coverage: ${quality.coverage_quality}; diagnostics: ${quality.capture_diagnostic_count}; known gaps: ${quality.capture_gap_count}; incomplete boundaries: ${quality.capture_incomplete_boundaries}. Counts do not measure lost activity.`,
    ...(quality.ax_attempt_coverage ? [`AX attempts: ${JSON.stringify(quality.ax_attempt_coverage)}`] : []),
    `AX signals: last failure ${summaries.get("ax_snapshot_failed")?.last ?? "not recorded"}; last persisted-ready ${summaries.get("ax_snapshot_ready")?.last ?? "not recorded"}. Signal times do not establish earlier gap boundaries.`,
    ...(gaps.length ? [`Input context gaps: ${gaps.length} record(s); input observed, target/actor/outcome unconfirmed.`] : []),
    ...(!snapshots.length ? ["No window accessibility text records were supplied; other sources may still contain content."] : []),
  ].join("\n");
  const signalLines = retain ? signals.map((signal) => `capture_health ${JSON.stringify(signal)}`)
    : [...summaries].map(([code, entry]) => `capture_health ${code}: count=${entry.count}; first=${entry.first}; last=${entry.last}`);
  const gapLines = retain ? gaps.map((gap) => `capture_gap ${JSON.stringify(gap)}`)
    : [...gapGroups].map(([key, entry]) => `capture_gap ${key}: count=${entry.count}; first=${entry.first}; last=${entry.last}`);
  if (retain) return [introduction, ...signalLines, ...gapLines,
    ...attempts.map(attempt => `capture_ax_attempt ${JSON.stringify(attempt)}`)].join("\n");
  // Always retain the quality counts and latest failure/recovery times. A flood
  // of distinct gap reasons must not sample those facts out of the prefix.
  const shares = shareBudget([joinedLength(signalLines, "\n"), joinedLength(gapLines, "\n")],
    Math.max(0, MAX_CAPTURE_EVIDENCE_CHARS - introduction.length - 2));
  return [introduction, sampleEvidenceLines(signalLines, shares[0], "\n"),
    sampleEvidenceLines(gapLines, shares[1], "\n")].filter(Boolean).join("\n");
}

function previousControlsAtPoint(event: HistoryEvent): Record<string, unknown> | null {
  return projectPreviousControls(event.details?.previousControlsAtPoint, event.timestamp);
}

function retainedControl(value: unknown, depth = 0): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value) || depth > 2) return null;
  const source = value as Record<string, unknown>;
  if (source.role === "AXSecureTextField" || source.subrole === "AXSecureTextField"
    || source.isPassword === true || source.IsPassword === true) return null;
  const result: Record<string, unknown> = {};
  const sensitive = source.sensitive === true || /^(?:password|hidden)$/iu.test(String(source.inputType ?? ""));
  for (const key of ["role", "subrole", "name", "title", "description", "identifier", "value"]) {
    if (key === "value" && sensitive) continue;
    if (typeof source[key] === "string") result[key] = redactSensitive(source[key]);
  }
  for (const key of ["checked", "selected", "expanded", "sensitive"]) {
    if (typeof source[key] === "boolean") result[key] = source[key];
  }
  const focused = retainedControl(source.focused, depth + 1);
  if (focused) result.focused = focused;
  for (const key of ["descendants", "ancestors"]) {
    if (Array.isArray(source[key])) {
      const nodes = source[key].map((node) => retainedControl(node, depth + 1)).filter(Boolean);
      if (nodes.length) result[key] = nodes;
    }
  }
  return Object.keys(result).length ? result : null;
}

function retainedBrowserState(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const source = value as Record<string, unknown>;
  const result: Record<string, unknown> = {};
  for (const field of ["url", "title", "text"]) {
    if (typeof source[field] === "string") result[field] = redactSensitive(source[field]);
  }
  // BrowserHistoryState stores exposed text as ordered lines. Preserve that
  // observation instead of dropping it or flattening it into another action.
  if (Array.isArray(source.text)) result.text = source.text
    .filter((line): line is string => typeof line === "string").map(redactSensitive);
  const target = retainedControl(source.target);
  if (target) result.target = target;
  return Object.keys(result).length ? result : null;
}

const retainedActionTypes = new Set(["recording_started", "recording_stopped", "application_changed", "mouse_click", "mouse_drag",
  "selection_changed", "scroll", "text_input", "key_press", "page_context", "browser_action"]);

/** Durable action order must survive arc aggregation and raw-file expiration. */
function retainedAction(event: HistoryEvent): Record<string, unknown> | null {
  if (!retainedActionTypes.has(event.eventType ?? "")) return null;
  const source = event.details ?? {};
  const details: Record<string, unknown> = {};
  for (const key of ["button", "direction", "textSource", "textPurpose", "url", "title", "action", "interactionId"]) {
    if (typeof source[key] === "string") details[key] = redactSensitive(source[key]);
  }
  for (const key of ["clickCount", "actionCount", "characterCount", "deltaX", "deltaY"]) {
    if (typeof source[key] === "number" && Number.isFinite(source[key])) details[key] = source[key];
  }
  if (typeof source.redacted === "boolean") details.redacted = source.redacted;
  if (source.redacted === false && typeof source.text === "string") details.text = redactSensitive(source.text);
  if (Array.isArray(source.keys)) details.keys = source.keys.filter((key): key is string => typeof key === "string").map(redactSensitive);
  if (["human", "agent", "unknown"].includes(String(source.actor))) details.actor = source.actor;
  if (["attempt", "observed", "context"].includes(String(source.phase))) details.phase = source.phase;
  for (const key of ["accessibility", "target", "origin", "destination"]) {
    const control = retainedControl(source[key]);
    if (control) details[key] = control;
  }
  const previous = previousControlsAtPoint(event);
  if (previous) details.previousControlsAtPoint = previous;
  for (const key of ["before", "after"]) {
    const state = retainedBrowserState(source[key]);
    if (state) details[key] = state;
  }
  return {
    timestamp: event.timestamp ?? null, eventType: event.eventType,
    ...(Number.isSafeInteger(event.sequence) && Number(event.sequence) > 0 ? { sequence: event.sequence } : {}),
    ...(event.application ? { application: {
      ...(typeof event.application.name === "string" ? { name: redactSensitive(event.application.name) } : {}),
      ...(typeof event.application.bundleId === "string" ? { bundleId: redactSensitive(event.application.bundleId) } : {}),
    } } : {}),
    details,
  };
}

const MAX_SCREEN_LINE_CHARS = 200;

/** Keep the beginning, middle and final state of an unusually long field. */
function sampleText(text: string, budget: number): string {
  if (text.length <= budget) return text;
  if (budget <= 0) return "";
  if (budget < 9) return `${text.slice(0, Math.ceil((budget - 1) / 2))}…${text.slice(text.length - Math.floor((budget - 1) / 2))}`;
  const available = budget - 6; // Two explicit omission markers: " … ".
  const first = Math.ceil(available / 3);
  const last = Math.ceil((available - first) / 2);
  const middle = available - first - last;
  const start = Math.floor((text.length - middle) / 2);
  return `${text.slice(0, first)} … ${text.slice(start, start + middle)} … ${text.slice(-last)}`;
}

/** Select across the entire ordered input, including both endpoints. */
function sampleIndexes(length: number, count: number): number[] {
  if (length <= count) return Array.from({ length }, (_, index) => index);
  if (count <= 1) return [length - 1];
  return Array.from({ length: count }, (_, index) => Math.floor(index * (length - 1) / (count - 1)));
}

function sampleSeparators(indexes: number[], separator: string): string[] {
  return indexes.slice(1).map((index, offset) => (
    index === indexes[offset] + 1 ? separator : `${separator}…${separator}`
  ));
}

/** Fair shares with unused space returned by short entries to longer ones. */
function shareBudget(demands: number[], budget: number): number[] {
  const shares = demands.map(() => 0);
  let remaining = Math.max(0, budget);
  let pending = demands.map((_, index) => index).filter((index) => demands[index] > 0);
  while (pending.length && remaining > 0) {
    const share = Math.max(1, Math.floor(remaining / pending.length));
    for (const index of pending) {
      const granted = Math.min(share, demands[index] - shares[index], remaining);
      shares[index] += granted;
      remaining -= granted;
    }
    pending = pending.filter((index) => shares[index] < demands[index]);
  }
  return shares;
}

function joinedLength(lines: string[], separator: string): number {
  return lines.reduce((length, line) => length + line.length, 0) + Math.max(0, lines.length - 1) * separator.length;
}

/** Sample whole semantic lines first, then fit each selected line to its share. */
function sampleEvidenceLines(lines: string[], budget: number, separator: string, preferCompleteLines = false): string {
  if (budget <= 0 || !lines.length) return "";
  if (joinedLength(lines, separator) <= budget) return lines.join(separator);
  // Leave useful text per sample instead of taking a few characters of every
  // event. Both endpoints survive, and marked gaps make the omissions clear.
  const count = Math.max(2, Math.floor(budget / (80 + 2 * separator.length + 1)),
    // A near-limit token adjustment should not drop half a short-line stream.
    // Reserve room for marked gaps, then keep as many complete lines as fit.
    preferCompleteLines ? Math.floor(lines.length * budget / (joinedLength(lines, separator) + 3 * lines.length)) : 0);
  const indexes = sampleIndexes(lines.length, count);
  const separators = sampleSeparators(indexes, separator);
  const separatorChars = separators.reduce((total, value) => total + value.length, 0);
  if (separatorChars >= budget) return sampleText(lines.join(separator), budget);
  const shares = shareBudget(indexes.map((index) => lines[index].length), budget - separatorChars);
  return indexes.map((index, offset) => `${offset ? separators[offset - 1] : ""}${sampleText(lines[index], shares[offset])}`).join("");
}

/** The readable text of one snapshot line, `role|subrole|title|description|identifier|value`. */
function screenLineText(line: string, retain = false): string | null {
  const parts = line.split("|");
  const role = parts[0] ?? "";
  if (!role || role === "AXSecureTextField" || parts[1] === "AXSecureTextField") return null;
  // Chat bubbles can be Buttons or custom controls in some AX/UIA providers.
  // A readable Name/Description is screen evidence whatever its control role.
  const fields = [parts[2], parts[3], parts.slice(5).join("|")]
    .map((field) => (field ?? "").trim())
    .filter((field) => field && field !== "[REDACTED]");
  const unique = [...new Set(fields)];
  if (!unique.length) return null;
  const text = redactSensitive(unique.join(" — ").replace(/\s+/gu, " "));
  return text.length > 1 ? (retain ? text : sampleText(text, MAX_SCREEN_LINE_CHARS)) : null;
}

const MAX_ARC_KEYS = 6;
const MAX_LABEL_CHARS = 120;
const MAX_ARCS = 40;

function directLabel(node: Record<string, unknown> | undefined, retain = false): string | null {
  if (!node) return null;
  if (node.role === "AXSecureTextField" || node.subrole === "AXSecureTextField"
    || node.isPassword === true || node.IsPassword === true) return null;
  // A normal control's label or value may be the readable content.
  const keys = ["title", "description", "value"];
  for (const key of keys) {
    const value = node[key];
    if (typeof value === "string" && value.trim()) {
      const label = redactSensitive(value.trim().replace(/\s+/gu, " "));
      return retain ? label : sampleText(label, MAX_LABEL_CHARS);
    }
  }
  return null;
}

/**
 * Recovers what was clicked.
 *
 * Clicks often land on an anonymous container, which is why the recorder
 * attaches the focused control and the nearest labeled descendants and
 * ancestors. Reading only the top level would throw that away and leave the
 * summary describing an unnamed element.
 */
function elementLabel(details: Record<string, unknown> | undefined, retain = false): string | null {
  const accessibility = details?.accessibility as Record<string, unknown> | undefined;
  if (!accessibility) return null;
  if (accessibility.role === "AXSecureTextField" || accessibility.subrole === "AXSecureTextField"
    || accessibility.isPassword === true || accessibility.IsPassword === true) return null;
  const direct = directLabel(accessibility, retain);
  if (direct) return direct;

  const focused = directLabel(accessibility.focused as Record<string, unknown> | undefined, retain);
  if (focused) return focused;

  for (const key of ["descendants", "ancestors"]) {
    const nodes = accessibility[key];
    if (!Array.isArray(nodes)) continue;
    for (const node of nodes) {
      const label = directLabel(node as Record<string, unknown>, retain);
      if (label) return label;
    }
  }
  return null;
}

function clockTime(timestamp: string | undefined): string {
  if (!timestamp) return "";
  const at = new Date(timestamp);
  return Number.isNaN(at.getTime()) ? "" : at.toISOString().slice(11, 16);
}

function wechatTranscript(messages: Array<{ at: string; heading: string; sender: string; text: string }>): string[] {
  const groups: Array<{ heading: string; lines: string[] }> = [];
  const index = new Map<string, number>();
  for (const message of messages) {
    let slot = index.get(message.heading);
    if (slot === undefined) {
      slot = groups.length;
      index.set(message.heading, slot);
      groups.push({ heading: message.heading, lines: [] });
    }
    groups[slot].lines.push(`    ${message.at} ${message.sender}：${message.text}`);
  }
  return groups.flatMap((group) => [`    ${group.heading}`, ...group.lines]);
}

/**
 * Freshest resolved WeChat display names, keyed the way events store them:
 * `chats` by the chat's table hash (`conversationId`), `people` by sender id.
 * A chat captured before WeChat finished syncing its contact metadata was
 * frozen with a raw `wxid_…`/`…@chatroom` id; this lets it self-heal.
 */
export interface WeChatNameMap {
  chats?: Record<string, { display?: string | null; kind?: string | null } | undefined>;
  people?: Record<string, string | null | undefined>;
}

export function compactEventEvidence(
  lines: string[],
  options: { purpose?: "model" | "retention"; weChatNames?: WeChatNameMap } = {},
): string {
  // Retention is the durable semantic record, not a model input. Keep its
  // complete extracted evidence while the model path keeps its existing budget.
  const retain = options.purpose === "retention";
  const retainedTypes = new Set(["recording_started", "recording_stopped", "application_changed", "accessibility_snapshot",
    "mouse_click", "mouse_drag", "selection_changed", "scroll", "text_input", "key_press", "page_context", "wechat_message", "browser_action"]);
  const records: Record<string, unknown>[] = [];
  const attempts: AxAttemptRecord[] = [];
  let malformed = 0;
  const events: HistoryEvent[] = [];
  const healthSignals: RecorderHealthSignal[] = [];
  const captureGaps: CaptureGapRecord[] = [];
  for (const line of lines) {
    if (!line.trim()) continue;
    try {
      const event = JSON.parse(line);
      if (!event || typeof event !== "object" || Array.isArray(event)) throw new Error("invalid event");
      records.push(event);
      if (event.recordType === "capture_ax_attempt") {
        if (retain) attempts.push(axAttemptRecord.parse(event));
        continue;
      }
      if (event.recordType === "human_event" && ["recording_checkpoint", "recording_gap"].includes(event.eventType)) {
        if (retain) (event.eventType === "recording_checkpoint" ? recordingCheckpointRecord : recordingGapRecord).parse(event);
        continue;
      }
      if (event.recordType === "capture_health") {
        const signal = captureHealthSignal(event);
        if (!signal) throw new Error("invalid capture health");
        healthSignals.push(signal);
        continue;
      }
      if (event.recordType === "capture_gap") {
        const gap = captureGapRecord(event);
        if (!gap) throw new Error("invalid capture gap");
        captureGaps.push(gap);
        continue;
      }
      if (event.recordType === "human_history_metadata") continue;
      if (retain && event.recordType !== "human_history_metadata") {
        if (event.recordType !== "human_event" || !retainedTypes.has(event.eventType)) throw new Error("unsupported record");
        if (event.eventType !== "recording_started" && event.eventType !== "recording_stopped"
          && (typeof event.timestamp !== "string" || !Number.isFinite(Date.parse(event.timestamp)))) throw new Error("missing event time");
      }
      events.push(event as HistoryEvent);
    } catch {
      if (retain) throw new Error("Computer History raw evidence contains an incomplete or invalid record");
      malformed++;
      // A truncated final line is expected while a segment is still open.
    }
  }
  const quality = summarizeCaptureQuality(records, malformed);
  if (!events.length && !healthSignals.length && !captureGaps.length && !quality.ax_attempt_coverage
    && !quality.capture_incomplete_boundaries && !quality.capture_gap_count) return "";
  const coverage = captureEvidence(events, healthSignals, captureGaps, retain, quality, attempts);

  interface Arc {
    app: string;
    from: string;
    to: string;
    clicks: number;
    typedChars: number;
    keys: string[];
    labels: string[];
    searchQueries: string[];
    textEvidence: Array<{ text: string; source: "entered_text" | "focused_field_value" | "selected_text"; fieldId: string }>;
    urls: string[];
    screen: string[];
    chatMessages: string[];
    wechat: Array<{ at: string; heading: string; sender: string; text: string }>;
    retainedDetails: string[];
  }
  const arcs: Arc[] = [];
  // Unchanged snapshots do not add evidence, but text that disappears and
  // later returns (or appears in another window) is a new observation.
  const visibleByWindow = new Map<string, Set<string>>();
  const shownMessageIds = new Set<string>();
  for (const event of events) {
    if (event.eventType === "recording_started" || event.eventType === "recording_stopped") {
      visibleByWindow.clear();
      if (!event.ax && !event.application?.name && !event.application?.bundleId) continue;
    }
    const app = redactSensitive(event.application?.name || event.application?.bundleId || "unknown");
    let arc = arcs.at(-1);
    if (!arc || arc.app !== app) {
      arc = { app, from: clockTime(event.timestamp), to: "", clicks: 0, typedChars: 0, keys: [], labels: [], searchQueries: [], textEvidence: [], urls: [], screen: [], chatMessages: [], wechat: [], retainedDetails: [] };
      arcs.push(arc);
    }
    arc.to = clockTime(event.timestamp) || arc.to;
    // All authorized window text can be useful evidence. WeChat UI text is
    // labeled as screen content; its database events remain canonical messages.
    if (typeof event.ax?.text === "string") {
      if (retain && (event.ax.truncated !== undefined || event.ax.readFailures !== undefined)) {
        const reasons = event.ax.truncationReasons;
        arc.retainedDetails.push(`    AX quality at ${event.timestamp ?? "unknown time"}: ${JSON.stringify({
          truncated: typeof event.ax.truncated === "boolean" ? event.ax.truncated : null,
          readFailures: Number.isSafeInteger(event.ax.readFailures) && Number(event.ax.readFailures) >= 0 ? event.ax.readFailures : null,
          ...(Array.isArray(reasons) ? {
            truncationReasons: AX_TRUNCATION_REASONS.filter((reason) => reasons.includes(reason)),
          } : {}),
        })}`);
      }
      // What came into view: all of a full snapshot, the added lines of a diff.
      const lines = event.ax.text.split("\n");
      const key = `${event.application?.bundleId || app}\0${typeof event.ax.windowKey === "string" ? event.ax.windowKey : ""}`;
      const previous = visibleByWindow.get(key) ?? new Set<string>();
      const shown = event.ax.mode === "diffFromPrevious" ? new Set(previous) : new Set<string>();
      if (event.ax.mode === "diffFromPrevious") {
        for (const line of lines.filter((line) => line.startsWith("- "))) {
          const text = screenLineText(line.slice(2), retain);
          if (text) shown.delete(text);
        }
      }
      const appeared = event.ax.mode === "diffFromPrevious"
        ? lines.filter((line) => line.startsWith("+ ")).map((line) => line.slice(2))
        : lines;
      for (const line of appeared) {
        const text = screenLineText(line, retain);
        if (!text) continue;
        const wasVisible = event.ax.mode === "diffFromPrevious" ? shown.has(text) : previous.has(text);
        shown.add(text);
        if (!wasVisible) arc.screen.push(text);
      }
      visibleByWindow.set(key, shown);
    }
    const details = event.details;
    switch (event.eventType) {
      case "browser_action": {
        const actor = details?.actor === "human" || details?.actor === "agent" ? details.actor : "unknown";
        const target = retainedControl(details?.target) ?? {};
        const label = [target.role, target.name].filter(value => typeof value === "string").join(" ");
        const before = details?.before, after = details?.after;
        const phase = details?.phase === "attempt" || details?.phase === "context" ? details.phase : "observed";
        const line = `    browser ${phase === "context" ? "page context" : "operation"} (${actor} actor, ${phase} phase): ${redactSensitive(String(details?.action ?? "unknown"))}`
          + (label ? `; target: ${redactSensitive(label)}` : "")
          + (typeof details?.url === "string" ? `; page: ${redactSensitive(details.url)}` : "")
          + (typeof details?.interactionId === "string" ? `; interactionId: ${redactSensitive(details.interactionId)}` : "")
          + (phase === "attempt" ? "; attempted input only; outcome unconfirmed" : phase === "context" ? "; page observed; navigation causation unconfirmed" : "");
        arc.retainedDetails.push(line);
        for (const [phase, state] of [["before", before], ["after", after]] as const) {
          // These are observations, never inferred business completion or replay instructions.
          const stateEvidence = retainedBrowserState(state);
          if (stateEvidence) arc.retainedDetails.push(`    ${phase} browser state: ${JSON.stringify(stateEvidence)}`);
        }
        break;
      }
      case "wechat_message": {
        const id = details?.messageId;
        const body = details?.text;
        if (typeof id === "string" && id && !shownMessageIds.has(id)) {
          shownMessageIds.add(id);
          // Prefer the freshest resolved names so a chat or sender captured
          // before WeChat synced its contact metadata self-heals here.
          const conversationId = typeof details?.conversationId === "string" ? details.conversationId : "";
          const freshChat = conversationId ? options.weChatNames?.chats?.[conversationId] : undefined;
          const chatKind = typeof freshChat?.kind === "string" && freshChat.kind ? freshChat.kind : details?.chatKind;
          const freshChatName = typeof freshChat?.display === "string" ? freshChat.display.trim() : "";
          const chatName = freshChatName || (typeof details?.chatName === "string" ? details.chatName.trim() : "");
          const freshSender = typeof details?.senderId === "string" ? options.weChatNames?.people?.[details.senderId] : undefined;
          const sender = details?.fromSelf === true
            ? "自己"
            : typeof freshSender === "string" && freshSender.trim()
              ? freshSender.trim()
              : typeof details?.senderName === "string" && details.senderName
                ? details.senderName
                : typeof details?.senderId === "string" && details.senderId
                  ? details.senderId
                  : "unknown sender";
          const heading = chatKind === "group"
            ? `微信群聊${chatName ? `「${chatName}」` : ""}`
            : chatKind === "private"
              ? `微信私聊${chatName ? `「${chatName}」` : ""}`
              : chatKind === "file_transfer"
                ? "微信文件传输助手"
                : "";
          const spoken = typeof body === "string" && body.trim()
            ? (retain ? redactSensitive(body) : sampleText(redactSensitive(body), 600))
            : "";
          if (heading || details?.senderName || typeof details?.fromSelf === "boolean") {
            arc.wechat.push({
              at: clockTime(event.timestamp),
              heading: heading || "微信",
              sender: redactSensitive(sender),
              text: spoken || "发了一条暂不支持显示的消息",
            });
          } else {
            arc.chatMessages.push(spoken
              ? `    WeChat message: ${redactSensitive(sender)}: ${spoken}`
              : `    WeChat message: ${redactSensitive(sender)} sent an unsupported message type`);
          }
        }
        break;
      }
      case "mouse_click": {
        arc.clicks += 1;
        const label = elementLabel(details, retain);
        if (label && !arc.labels.includes(label)) arc.labels.push(label);
        const previous = previousControlsAtPoint(event);
        if (previous) arc.retainedDetails.push(`    previousControlsAtPoint ${JSON.stringify(previous)}; input at ${event.timestamp}; target/actor/outcome unconfirmed`);
        break;
      }
      case "text_input": {
        const count = details?.characterCount;
        arc.typedChars += typeof count === "number" ? count : 1;
        if (details?.redacted !== false || typeof details.text !== "string") break;
        const text = redactSensitive(details.text).replace(/\s+/gu, " ").trim();
        if (!text || text === "[REDACTED]") break;
        if (details.textPurpose === "search_query") {
          const query = retain ? text : sampleText(text, MAX_LABEL_CHARS);
          if (!arc.searchQueries.includes(query)) arc.searchQueries.push(query);
        } else {
          // Windows UIA gives the current field value, which may include text
          // entered before this action. Do not present it as a fresh key burst.
          const source = details.textSource === "focused_field_value" ? "focused_field_value" : "entered_text";
          const accessibility = details.accessibility as Record<string, unknown> | undefined;
          const fieldId = source === "focused_field_value" && typeof accessibility?.identifier === "string"
            ? accessibility.identifier : "";
          const previous = arc.textEvidence.at(-1);
          if (previous && source === "focused_field_value" && fieldId
            && previous.source === source && previous.fieldId === fieldId && text.startsWith(previous.text)) {
            previous.text = text;
          } else if (!previous || previous.text !== text || previous.source !== source || previous.fieldId !== fieldId) {
            arc.textEvidence.push({ text, source, fieldId });
          }
        }
        break;
      }
      case "key_press": {
        const keys = details?.keys;
        if (Array.isArray(keys)) {
          for (const key of keys) {
            if (typeof key === "string") {
              const label = redactSensitive(key);
              if (!arc.keys.includes(label)) arc.keys.push(label);
            }
          }
        }
        break;
      }
      case "page_context": {
        const url = details?.url;
        if (typeof url === "string") {
          const redacted = redactSensitive(url);
          if (!arc.urls.includes(redacted)) arc.urls.push(redacted);
        }
        break;
      }
      case "selection_changed": {
        const text = details?.redacted === false && typeof details.text === "string"
          ? redactSensitive(details.text).replace(/\s+/gu, " ").trim() : "";
        if (text && text !== "[REDACTED]") {
          const previous = arc.textEvidence.at(-1);
          if (!previous || previous.source !== "selected_text" || previous.text !== text) {
            arc.textEvidence.push({ text, source: "selected_text", fieldId: "" });
          }
        } else if (retain) {
          arc.retainedDetails.push(`    selected ${Number(details?.characterCount) || 0} character(s)`);
        }
        break;
      }
      case "mouse_drag": {
        if (retain) {
          const origin = directLabel(details?.origin as Record<string, unknown> | undefined, true) || "unlabeled control";
          const destination = directLabel(details?.destination as Record<string, unknown> | undefined, true) || "unlabeled control";
          arc.retainedDetails.push(`    dragged from: ${origin}; to: ${destination}`);
        }
        break;
      }
      case "scroll": {
        if (retain) arc.retainedDetails.push(`    scrolled: ${redactSensitive(JSON.stringify(details ?? {}))}`);
        break;
      }
      default:
        break;
    }
  }

  if (retain) {
    return [coverage, ...arcs.map((arc) => {
      const parts = [
        ...(arc.clicks ? [`${arc.clicks} click(s)`] : []),
        ...(arc.typedChars ? [`typed ${arc.typedChars} character(s)`] : []),
        ...(arc.keys.length ? [`keys: ${arc.keys.join(", ")}`] : []),
      ];
      return [
        `[${arc.from}-${arc.to}] ${arc.app}${parts.length ? ` — ${parts.join("; ")}` : ""}`,
        ...arc.labels.map((label) => `    interacted with: ${label}`),
        ...arc.searchQueries.map((query) => `    search query: ${JSON.stringify(query)}`),
        ...arc.textEvidence.map(({ text, source }) => `    ${source === "focused_field_value" ? "focused field value" : source === "selected_text" ? "selected text" : "entered text"}: ${JSON.stringify(text)}`),
        ...arc.urls.map((url) => `    page: ${url}`),
        ...arc.chatMessages,
        ...wechatTranscript(arc.wechat),
        ...arc.retainedDetails,
        ...arc.screen.map((text) => `    on screen: ${text}`),
      ].join("\n");
    }), "Ordered action evidence (source order; actor and outcome require supporting evidence):",
    ...events.flatMap((event) => {
      const action = retainedAction(event);
      return action ? [`recorded_action ${JSON.stringify(action)}`] : [];
    })].join("\n");
  }

  const active = arcs
    // Reading is activity too: a window looked at without a click still counts.
    .filter((arc) => arc.clicks || arc.typedChars || arc.textEvidence.length || arc.keys.length || arc.urls.length
      || arc.labels.length || arc.screen.length || arc.chatMessages.length || arc.wechat.length || arc.retainedDetails.length);
  const indexes = sampleIndexes(active.length, MAX_ARCS);
  const blocks = indexes.map((index) => {
    const arc = active[index];
    const parts: string[] = [];
    if (arc.clicks) parts.push(`${arc.clicks} click(s)`);
    if (arc.typedChars) parts.push(`typed ${arc.typedChars} character(s)`);
    if (arc.keys.length) parts.push(`keys: ${sampleIndexes(arc.keys.length, MAX_ARC_KEYS).map((key) => arc.keys[key]).join(", ")}`);
    const head = `[${arc.from}-${arc.to}] ${arc.app}${parts.length ? ` — ${parts.join("; ")}` : ""}`;
    const detail = [
      ...arc.labels.map((label) => `    interacted with: ${label}`),
      ...arc.searchQueries.map((query) => `    search query: ${JSON.stringify(query)}`),
      ...arc.textEvidence.map(({ text, source }) => `    ${source === "focused_field_value" ? "focused field value" : source === "selected_text" ? "selected text" : "entered text"}: ${JSON.stringify(sampleText(text, 600))}`),
      ...arc.urls.map((url) => `    page: ${url}`),
      ...arc.chatMessages,
      ...wechatTranscript(arc.wechat),
      ...arc.retainedDetails,
    ];
    return { head, detail, screen: arc.screen };
  });
  const screenPrefix = "    on screen: ";
  const demands = blocks.map((block) => [
    block.head.length,
    joinedLength(block.detail, "\n"),
    block.screen.length ? screenPrefix.length + joinedLength(block.screen, " · ") : 0,
  ]);
  const separatorCounts = demands.map((values) => values.filter((value) => value > 0).length - 1);
  const separators = sampleSeparators(indexes, "\n");
  const separatorChars = separators.reduce((total, value) => total + value.length, 0);
  const budgets = shareBudget(demands.map((values, index) => (
    values.reduce((total, value) => total + value, 0) + separatorCounts[index]
  )), MAX_EVIDENCE_CHARS - coverage.length - 1 - separatorChars);
  // Budget the complete output, including headings, URLs and separators. A
  // busy arc uses what short arcs leave over; screen evidence receives a share
  // alongside interactions, so long URLs cannot displace the final state.
  const activity = blocks.map((block, index) => {
    const shares = shareBudget(demands[index], budgets[index] - separatorCounts[index]);
    const rendered = [
      sampleText(block.head, shares[0]),
      sampleEvidenceLines(block.detail, shares[1], "\n"),
      block.screen.length && shares[2] > screenPrefix.length
        ? `${screenPrefix}${sampleEvidenceLines(block.screen, shares[2] - screenPrefix.length, " · ")}`
        : "",
    ].filter(Boolean).join("\n");
    return `${index ? separators[index - 1] : ""}${rendered}`;
  }).join("");
  return [coverage, activity].filter(Boolean).join("\n");
}

/** Whether a summary has been written and is fit to show. */
export function isNarrated(markdown: string): boolean {
  return /^summary_state:\s*ready\s*$/mu.test(markdown);
}

/** Reads the bundle identifiers a mechanical summary recorded. */
export function applicationsFromMarkdown(markdown: string): string[] {
  const match = markdown.match(/^applications:\s*\[(.*)\]\s*$/mu);
  if (!match) return [];
  return match[1]
    .split(",")
    .map((value) => value.trim().replace(/^["']|["']$/gu, ""))
    .filter(Boolean);
}
