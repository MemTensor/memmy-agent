import { legacyHistoryUsageRecovery } from "../../../integrations/byok-token-usage/register.js";
import type { EventCaptureSubscription, CaptureCheckpoint, CaptureRange } from "../core/event-capture-source.js";
import { CaptureCoverageGaps } from "../core/coverage-gaps.js";
import { checkpointWriter, type RecorderFence } from "../core/writer-checkpoint.js";
import { captureQualityFrontmatter, captureQualityFromMarkdown, summarizeCaptureQuality } from "./capture-quality.js";
import { CAPTURE_ISSUE_CODES } from "./recorder-health.js";
import { startEventWriter } from "../../desktop-capture/native-observer.js";
import { CONTINUOUS_RECORDER_CAPABILITY, RECORDER_MARKER_REPAIR_EXIT, RecorderRotationDeclined, rotateRecorderOutput } from "../core/recorder-rotation.js";
import { computerHistoryPermissionError } from "../../computer-use/mac-permission-settings.js";
import { isMacNativeRuntimeSupported } from "../../computer-use/mac-native-runtime-support.js";
import {
  ObservationSettingsStore, readRecorderPolicy,
} from "./settings-store.js";
import {
  DEFAULT_OBSERVATION_SETTINGS,
  isWeChatApplication,
  evaluateObservation,
  parseObservationSettings,
  type ObservationSettings,
} from "./observation-settings.js";
import {
  applicationsFromMarkdown,
  compactEventEvidence,
  RETENTION_EVIDENCE_VERSION,
  isNarrated,
  type WeChatNameMap,
} from "./summary-writer.js";
import { readHistoryPermissions, openHistoryPermission, type HistoryPermissions, type HistoryPermission } from "./permissions.js";
import {
  frontmatterValue as readFrontmatterValue,
  alignedId,
  instantId,
  SIX_HOUR_MS,
  isLocalSixHourWindow,
  isSixHourWindowClosed,
  isCompletedCapturedSummary,
  rollupCoveredHistoryIds,
  sixHourWindowStart,
  buildSixHourSummary,
  instantFromId,
  type SummaryInput,
} from "./rollup.js";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import timers from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { ApplicationIconReader } from "./application-icon.js";
import { WindowsApplicationIconReader } from "../win/application-icon.js";
import { isPersonalWeChatHistorySupported } from "../platform.js";
import { isWindows11, listWindowsApplications } from "../win/win11.js";
import { HistoryMemoryAdapter, type ChatSource, type HistoryEvidence, type LinkedL1Summary, type HistorySkillGroup } from "../memory-adapter.js";
import { markdownEvidenceHash, sourceMarkdown, withL1Summary } from "./l1-markdown.js";
import { historyEvidenceSummary } from "../memory-evidence-summary.js";
import { isCaptureInterruptionRecord, renderSummary } from "./summarize-history.js";
import { writeWorkflowCandidate } from "../../computer-use/extract-workflow-candidate.js";
import { WeChatHistoryConsentStore, defaultWeChatConsentFile } from "./wechat-consent.js";
import { WeChatMessageBatchReader, WeChatReaderError } from "./wechat-message-batch.js";
import { appendWeChatMessagesToHistory } from "./wechat-history-ingest.js";
import { physicalRuntimeAsset } from "./native-helper.js";
import { resolveMacWeChatPython } from "./wechat-python.js";
import { resolveWindowsWeChatPython } from "../win/python-runtime.js";
import { buildBrowserAuthoritySnapshot, writeBrowserAuthority, type BrowserFocusObservation } from "../browser-privacy.js";
import { appendBrowserHistoryEvent, prepareBrowserHistoryEvent,
  type BrowserHistoryCaptureIntent, type BrowserHistoryTrustedContext } from "../browser-semantic-history.js";
import { connectBrowserHistoryBridge } from "../browser-history-bridge.js";

/** The authority sidecar is a recording too: excluded page identity never goes to disk. */
export function filterHistoryAuthorityObservations(settings: ObservationSettings,
  observations: readonly BrowserFocusObservation[]): BrowserFocusObservation[] {
  return observations.map((entry) => {
    const allowed = evaluateObservation(settings, {
      bundleId: entry.browser === "edge" ? "win32.msedge" : "win32.chrome",
      browser: true, url: entry.url,
    }).observe;
    return allowed ? { ...entry, title: "" }
      : { ...entry, mode: "unknown", title: "", url: "" };
  });
}

export type ComputerHistorySourceType = "captured" | "rollup" | "imported" | "demo_fixture";

export interface WeChatReaderPreparation {
  ready: boolean;
  appPath: string | null;
  error: string | null;
}

/** Where a Mac connection step failed (path, check or call, errno), as the helper reported it. */
function weChatFailureDetail(value: unknown): Record<string, string> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return;
  const entries = Object.entries(value as Record<string, unknown>);
  if (!entries.length || entries.length > 8
    || entries.some(([key, field]) => !/^[a-z_]{1,32}$/u.test(key) || typeof field !== "string" || field.length > 4096)) return;
  return Object.fromEntries(entries) as Record<string, string>;
}

export interface ComputerHistoryReplayPlan {
  sourcePath: string;
  sourceHash: string;
  status: "ready" | "not_replayable";
  steps: string[];
  variables: string[];
}

export interface ComputerHistoryEntry {
  id: string;
  title: string;
  /** One-paragraph account of the window, shown in the timeline. */
  description: string | null;
  /** Bundle identifiers seen during the window. */
  applications: string[];
  /** Which summary layer this entry belongs to, when it is one. */
  summaryWindow: "10min" | "6h" | null;
  /** Exact ten-minute sources verifiable from metadata or citations; empty when unknown. */
  coveredHistoryIds: string[];
  /** Memory Skill IDs explicitly linked by the optional History adapter. */
  skillMemoryIds?: string[];
  /** ID of the synced observation in the separate Memory service, when available. */
  memoryId?: string;
  /** Whether this entry's raw events are exempt from the retention window. */
  pinned: boolean;
  /** The raw event stream this summary was written from, while it still exists. */
  eventStreamPath: string | null;
  sourceType: ComputerHistorySourceType;
  createdAt: string;
  markdown: string;
  filePath: string;
  /** Whether the readable account covers the latest available source version. */
  summaryStatus?: "ready" | "pending" | "skipped";
  replayPlan?: ComputerHistoryReplayPlan | null;
}

export interface ComputerHistoryWorkflow {
  id: string;
  title: string;
  createdAt: string;
  markdown: string;
  filePath: string;
  sourceHistoryId: string | null;
}

export interface ComputerHistorySnapshot {
  memorySync?: { lastSyncedAt: string | null; error: string | null; skillError?: string | null };
  observation: {
    state: ObservationState;
    startedAt: string | null;
    segmentId: string | null;
    segmentStartedAt: string | null;
    error: string | null;
    /** Why the last summary kept its mechanical wording, if it did. */
    narrationError: string | null;
    narrationErrorCategory?: "quota_exhausted" | null;
    /** Raw files remain available while their durable archive needs recovery. */
    retentionDeferred?: boolean;
    modelSource?: "account" | "byok" | null;
    permissions?: HistoryPermissions;
    captureHealth?: ComputerHistoryCaptureHealth;
  };

  histories: ComputerHistoryEntry[];
  workflows: ComputerHistoryWorkflow[];
  wechat?: {
    enabled: boolean;
    connection: "disabled" | "unavailable" | "needs_setup" | "connecting" | "connected" | "error";
    phase: string | null;
    error: string | null;
  };
  privacy: {
    screenshots: false;
    audio: false;
    rawRetentionHours: 48;
    /** Where the readable summaries live. */
    markdownDirectory: string;
    /** Where the raw per-segment event streams live, for direct inspection. */
    eventStreamDirectory: string;
  };
}

export interface ComputerHistoryCaptureHealth {
  status: "starting" | "healthy" | "degraded" | "reconnecting" | "inactive";
  lastEventAt: string | null;
  lastHeartbeatAt: string | null;
  issues: Array<{ code: string; count: number }>;
  /** Recorder diagnostics since start, including recovered issues. */
  diagnosticTotals: Array<{ code: string; count: number }>;
  limitations: string[];
}

export interface ComputerHistoryMatch {
  history: ComputerHistoryEntry;
  score: number;
  matchedTerms: string[];
}



// Observation is a continuous stream sliced into segments, not a set of named
// recordings, so a segment carries no title or starting URL: it is simply the
// window of time it covers.
interface SegmentState {
  child: ChildProcessWithoutNullStreams | null;
  id: string;
  directory: string;
  startedAt: string;
  eventsFile: string;
  metadataFile: string;
  historyFile: string;
  output: string;
  stoppedByUser: boolean;
  recorderStartedAtByte?: number;
}

/**
 * `paused` keeps the current segment open but stops writing to it, so the user
 * can step away from recording without losing the arc they were in the middle
 * of. `stopped` records nothing while every completed segment stays searchable.
 */
export type ObservationState = "running" | "paused" | "stopped" | "stopping" | "failed";

const SEGMENT_DURATION_MS = 10 * 60 * 1000;
const PERMISSION_START_RETRY_MS = 500;
const RECORDER_RECONNECT_DELAYS_MS = [500, 1_500, 5_000] as const;
const RECORDER_RECONNECT_STABLE_MS = 60_000;
const RECORDER_EXIT_DRAIN_MS = 1_000;
const SEGMENTS_DIRECTORY_NAME = "segments";
const CAPTURE_HEARTBEAT_TIMEOUT_MS = 60_000;
const CAPTURE_ISSUE_RECOVERY_MS = 30_000;
const RECORDER_HEALTH_PREFIX = "[recorder-health] ";
interface RetainedSegmentEvidence {
  version: 1;
  projectionVersion?: number;
  segmentId: string;
  rawBytes: number;
  rawMtimeMs: number;
  rawSha256: string;
  evidenceSha256: string;
  evidence: string;
}

function parsedRawRecords(raw: string): { records: Parameters<typeof renderSummary>[0]["records"]; malformedLines: number[] } {
  const records: Parameters<typeof renderSummary>[0]["records"] = [];
  const malformedLines: number[] = [];
  raw.split("\n").forEach((line, index) => {
    if (!line.trim()) return;
    try {
      const record = JSON.parse(line);
      if (!record || typeof record !== "object" || Array.isArray(record)) throw new Error("invalid record");
      records.push(record);
    } catch { malformedLines.push(index + 1); }
  });
  return { records, malformedLines };
}

function completeRawEvidence(raw: Buffer): string {
  const text = raw.toString("utf8");
  if (!Buffer.from(text, "utf8").equals(raw) || (text.length > 0 && !text.endsWith("\n"))) {
    throw new Error("Computer History raw evidence is incomplete; retaining the event stream");
  }
  // The retention compactor rejects every malformed record rather than silently
  // treating a truncated line as a complete source version.
  return compactEventEvidence(text.split("\n"), { purpose: "retention" });
}
// Reads retry every poll; only this many failures in a row ask the user to reconnect.
const WECHAT_READ_FAILURES_BEFORE_ERROR = 4;
// The saved keys no longer open the databases, so retrying cannot recover.
const WECHAT_KEY_FAILURES = new Set(["database_key_rejected", "database_key_missing", "invalid_database_key"]);
// A pinned segment keeps its raw events past the retention window.
const PIN_MARKER = ".pinned";
const SUMMARY_MODEL_UNAVAILABLE = "Computer History summary model is unavailable. Configure a Memory summary model in Memmy settings.";

interface MarkdownEntry {
  sourceDigest: string;
  revision: string;
  id: string;
  title: string;
  description: string | null;
  applications: string[];
  summaryWindow: "10min" | "6h" | null;
  coveredHistoryIds: string[];
  pinned: boolean;
  createdAt: string;
  markdown: string;
  filePath: string;
}

const MAX_MARKDOWN_BYTES = 512 * 1024;
const MAX_LOG_CHARS = 24_000;
const RAW_RETENTION_MS = 48 * 60 * 60 * 1000;

// Codex writes its Skysight summaries as `<utc>-<4 random chars>-10min-memory-summary.md`
// (or `-6h-`). Copies of those were dropped into the history directory during
// earlier experiments, where they are indistinguishable from Memmy's own
// captures. Memmy names its own segments `<segment id>-10min-summary.md`, with
// no random component and no "memory-", so the two cannot collide.
const CODEX_SKYSIGHT_FILE = /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-[A-Za-z]{4}-(?:10min|6h)-memory-summary$/;

/**
 * When a segment's window started.
 *
 * Reads the recorded start time rather than trusting the directory's mtime:
 * writing a pin marker, or any other touch, would otherwise reset the clock and
 * silently grant the segment another full retention window.
 */
function segmentAgeMs(directory: string): number {
  try {
    const metadata = JSON.parse(fs.readFileSync(path.join(directory, "metadata.json"), "utf8"));
    const startedAt = Date.parse(metadata?.startedAt ?? "");
    if (!Number.isNaN(startedAt)) return startedAt;
  } catch {
    // Recordings from before segments carried metadata fall back to mtime.
  }
  return fs.statSync(directory).mtimeMs;
}

export function isCodexSkysightCopy(historyId: string): boolean {
  return CODEX_SKYSIGHT_FILE.test(historyId);
}

/**
 * The moment a summary is about, in order of how well each source knows it.
 *
 * The id carries the start of the window it covers and never changes; imported
 * context carries `captured_at`; only a summary with neither is dated by its
 * file, which is a guess and the reason this exists.
 */
function entryInstant(id: string, markdown: string, modifiedAt: Date): string {
  const fromId = instantFromId(id);
  if (fromId) return fromId.toISOString();
  const captured = readFrontmatterValue(markdown, "captured_at");
  if (captured) {
    const parsed = new Date(captured);
    if (!Number.isNaN(parsed.getTime())) return parsed.toISOString();
  }
  return modifiedAt.toISOString();
}

/** Whether this summary is one the machine produced and the model must write. */
interface CachedEntry {
  ctimeMs: number;
  mtimeMs: number;
  size: number;
  entry: MarkdownEntry;
}

/**
 * The snapshot as the desktop client receives it: every summary without its
 * markdown body.
 *
 * The timeline renders a title, a description and applications, never the
 * body, yet the body was most of every response — and the client asks for one
 * every 1.5 seconds while recording, from a history that is never trimmed.
 * The agent tools read the service in process and still see everything.
 */
export function clientSnapshot(snapshot: ComputerHistorySnapshot): ComputerHistorySnapshot {
  return {
    ...snapshot,
    histories: snapshot.histories.map((entry) => {
      const sent: Partial<ComputerHistoryEntry> = { ...entry };
      delete sent.markdown;
      return sent as ComputerHistoryEntry;
    }),
  };
}

function capturedEvidenceBody(markdown: string): string {
  const body = markdown.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/u, "")
    .split(/^## Citations[ \t]*$/mu)[0].replace(/^## Memory summary[ \t]*$/mu, "")
    .replace(/<!-- skipped malformed JSONL lines:[^>]*-->/gu, "").trim();
  return body === "（尚未生成）" ? "" : body;
}

function isMachineSummary(sourceType: ComputerHistorySourceType): boolean {
  return sourceType === "captured" || sourceType === "rollup";
}

/**
 * Whether a segment recorded anything the user did.
 *
 * Every segment opens with a `recording_started` event, so a segment in which
 * nothing was observed — the Mac locked overnight, or every application
 * excluded — is never empty. Summarizing it anyway wrote "no activity" into
 * the timeline every ten minutes for as long as nobody was there.
 */
function rawHasEvidence(text: string): boolean {
  return text.split("\n").some((line) => {
    if (!line.trim()) return false;
    try {
      const record = JSON.parse(line);
      if (!record || typeof record !== "object" || Array.isArray(record)) return false;
      return isCaptureInterruptionRecord(record) || (record.recordType === "human_event"
        && typeof record.eventType === "string" && record.eventType.length > 0
        && !["recording_started", "recording_stopped", "recording_checkpoint"].includes(record.eventType));
    } catch { return false; }
  });
}

// A failed recorder may have no activity to describe. Its failure evidence
// must still be searchable and checkpointed before raw retention expires.
function segmentHasActivity(eventsFile: string): boolean {
  let text: string;
  try {
    text = fs.readFileSync(eventsFile, "utf8");
  } catch {
    return false;
  }
  return rawHasEvidence(text);
}

function lastRecorderEvent(raw: string): Record<string, unknown> | null {
  for (const line of raw.trimEnd().split("\n").reverse()) {
    if (!line.trim()) continue;
    try {
      const record = JSON.parse(line);
      // The browser bridge can append after the native writer emits its stop marker.
      if (record?.recordType === "human_event" && record.eventType !== "browser_action") return record;
    } catch { return null; }
  }
  return null;
}

function recordingEnded(raw: string): boolean {
  return lastRecorderEvent(raw)?.eventType === "recording_stopped";
}

function recorderUserStopReason(file: string, startedAtByte: number): string | null {
  try {
    const raw = fs.readFileSync(file);
    if (raw.length <= startedAtByte) return null;
    const last = lastRecorderEvent(raw.subarray(startedAtByte).toString("utf8"));
    const details = last?.details as { reason?: unknown } | undefined;
    const reason = String(details?.reason);
    return last?.eventType === "recording_stopped"
      && ["stop_hotkey", "user_stop", "user_interrupt"].includes(reason) ? reason : null;
  } catch { return null; }
}

function isRetryableHistoryConnectionFailure(message: string): boolean {
  if (computerHistoryPermissionError(message)) return false;
  return /(?:^|\n)Memmy (?:Computer (?:History stream disconnected unexpectedly|Use\.app closed the History connection)|Windows History stream disconnected unexpectedly)\.(?:\r?$)/m.test(message)
    || /(?:^|\n)(?:human history recording failed: )?Timed out waiting for (?:the Memmy-owned native agent|Memmy Computer Use\.app agent to start)\.(?:\r?$)/m.test(message);
}

/** Whether the summary on disk has already been written by the model. */
function isSummaryWritten(file: string): boolean {
  try {
    return isNarrated(fs.readFileSync(file, "utf8"));
  } catch {
    return false;
  }
}

function boundedInterval(value: string | undefined, fallback: number, minimum: number, maximum: number): number {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) return fallback;
  return Math.max(minimum, Math.min(maximum, Math.floor(parsed)));
}

export class ComputerHistoryDemoService {
  private readonly eventSubscriptions = new Set<string>();
  private eventCaptureIntent: "running" | "paused" | "stopped" | null = null;
  private eventCaptureStart: AbortController | null = null;
  private eventCaptureOperation: Promise<unknown> | null = null;
  get eventCaptureActive(): boolean { return this.eventSubscriptions.size > 0; }

  /** A temporary capture subscription does not enable the ordinary History inputs. */
  private get backgroundHistoryRunning(): boolean {
    return this.observationState === "running"
      && (this.eventCaptureIntent ?? "running") === "running";
  }

  private setSharedHistoryIntent(intent: "running" | "paused" | "stopped"): ComputerHistorySnapshot {
    this.eventCaptureIntent = intent;
    this.saveRecordingIntent(intent);
    if (intent === "running") {
      this.publishBrowserAuthority?.();
      this.startWeChatPolling();
    } else {
      // The shared child keeps its health generation across this consent boundary.
      this.browserCaptureId = crypto.randomUUID();
      this.clearBrowserAuthority();
      this.clearWeChatPolling();
    }
    return this.snapshot();
  }

  /** Share the existing authorized stream, including across ten-minute rotations. */
  acquireEventCapture(): Promise<EventCaptureSubscription> {
    return this.serializeEventCapture(async () => {
      if (this.shuttingDown) throw new ComputerHistoryApiError(409, "capture_shutting_down");
      // A continuous rotation keeps the writer. Its next checkpoint waits
      // for the file switch, but the subscription must hold the writer now.
      if (this.recorderTransition && (this.recorderTransitionKind !== "rotation" || !this.segment?.child)) {
        await this.recorderTransition;
      }
      // Reserve History's intent before the first await for permissions. Stop
      // can change that intent while the subscriber still needs its own start.
      this.eventCaptureIntent ??= this.observationState === "running" ? "running"
        : this.observationState === "paused" ? "paused" : "stopped";
      try {
        if (this.observationState !== "running") {
          await this.startWithPermissionPreflight(false, "subscription");
        }
        if (this.shuttingDown) throw new ComputerHistoryApiError(409, "capture_shutting_down");
        if (this.observationState !== "running") throw new ComputerHistoryApiError(403, "capture_permission_required");
        if (!this.segment?.child) throw new ComputerHistoryApiError(503, "capture_not_running");
        this.saveRecordingIntent(this.eventCaptureIntent);
      } catch (error) {
        if (!this.eventCaptureActive) {
          // Failed acquisition must not leave a temporary recorder running.
          if (this.observationState === "running") await this.restoreSharedHistoryIntent();
          else this.eventCaptureIntent = null;
        }
        throw error;
      }
      const id = crypto.randomUUID(); this.eventSubscriptions.add(id);
      let released = false;
      return {
        checkpoint: range => this.eventCheckpoint(() => released, range),
        release: () => this.serializeEventCapture(async () => {
          if (released) return; released = true; this.eventSubscriptions.delete(id);
          if (!this.eventCaptureActive) await this.restoreSharedHistoryIntent();
        })
      };
    });
  }

  private async restoreSharedHistoryIntent(): Promise<void> {
    // Pause needs an exclusive transition. Keep exposing the shared intent
    // while the writer finishes rotating, then use the latest user choice.
    if (this.eventCaptureIntent === "paused" && this.recorderTransition) await this.recorderTransition;
    const intent = this.eventCaptureIntent;
    this.eventCaptureIntent = null;
    if (intent === "running" || this.shuttingDown) return;
    if (intent === "paused" && this.observationState === "running") await this.pauseObservation();
    else if (this.observationState !== "stopped") await this.stopObservation();
  }

  private serializeEventCapture<T>(operation: () => Promise<T>): Promise<T> {
    // An idle queue acquires synchronously, before a same-turn Stop can detach the writer.
    const next = this.eventCaptureOperation
      ? this.eventCaptureOperation.catch(() => undefined).then(operation)
      : operation();
    this.eventCaptureOperation = next;
    return next.finally(() => {
      if (this.eventCaptureOperation === next) this.eventCaptureOperation = null;
    });
  }
  private async eventCheckpoint(released: () => boolean, range?: CaptureRange, attempt = 0,
    through = range?.through ?? new Date().toISOString()): Promise<CaptureCheckpoint> {
    if (range && (!Number.isFinite(Date.parse(range.from)) || !Number.isFinite(Date.parse(through)) || Date.parse(through) < Date.parse(range.from))) throw new Error("capture_invalid_range");
    if (this.recorderTransition) await this.recorderTransition;
    const segment = this.segment;
    const child = segment?.child;
    const streams: CaptureCheckpoint["streams"] = [];
    if (fs.existsSync(this.segmentsDirectory)) for (const entry of fs.readdirSync(this.segmentsDirectory, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
      const file = path.join(this.segmentsDirectory, entry.name, "events.jsonl");
      try { const stat = fs.lstatSync(file); if (stat.isFile() && !stat.isSymbolicLink()) streams.push({ id: entry.name, file, size: stat.size }); } catch { /* A rotated empty segment is not a stream. */ }
    }
    const fence: RecorderFence = child ? await this.checkpointRecorder(child, range, through) : { complete: false, rangeEvaluated: false, through };
    // Rotation may begin after the preflight above, while the old writer is
    // acknowledging this fence. Its detached child is not a stopped lease.
    // Wait for the transition and fence the replacement writer, retaining the
    // original cutoff and any coverage gaps. Bound retries if writers churn.
    if (this.recorderTransition || this.segment !== segment || this.segment?.child !== child) {
      if (this.recorderTransition) await this.recorderTransition;
      if (attempt < 2 && !released() && !this.shuttingDown
        && this.observationState === "running" && this.segment?.child) {
        return this.eventCheckpoint(released, range, attempt + 1, through);
      }
    }
    if (fence.watermark && segment) {
      // Use the position captured by the writer at the native marker, not a later stat.
      // A post-marker observation may be written before stdout delivers the acknowledgement.
      const stream = streams.find(value => value.file === segment.eventsFile);
      try {
        const stat = fs.lstatSync(segment.eventsFile);
        if (!stat.isFile() || stat.isSymbolicLink() || stat.size < fence.watermark.bytes) throw new Error();
        if (stream) stream.size = fence.watermark.bytes;
        else streams.push({ id: segment.id, file: segment.eventsFile, size: fence.watermark.bytes });
      } catch { fence.complete = false; fence.watermark = undefined; }
    } else {
      // Legacy recorders have no byte watermark; retain their existing snapshot behavior.
      streams.length = 0;
      if (fs.existsSync(this.segmentsDirectory)) for (const entry of fs.readdirSync(this.segmentsDirectory, { withFileTypes: true })) {
        if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
        const file = path.join(this.segmentsDirectory, entry.name, "events.jsonl");
        try { const stat = fs.lstatSync(file); if (stat.isFile() && !stat.isSymbolicLink()) streams.push({ id: entry.name, file, size: stat.size }); } catch { /* A rotated empty segment is not a stream. */ }
      }
    }
    const health = this.captureHealth();
    const rangeEvaluated = fence.rangeEvaluated;
    const issues = [...new Set([
      ...(range ? this.captureCoverageGaps.within(Date.parse(range.from), Date.parse(fence.through)) : []),
      ...(!rangeEvaluated ? health.issues.map(issue => issue.code) : []),
    ])];
    const heartbeat = this.captureLastHeartbeatAt && Date.parse(this.captureLastHeartbeatAt);
    if (range && rangeEvaluated && heartbeat && heartbeat + CAPTURE_HEARTBEAT_TIMEOUT_MS < Date.parse(fence.through)) issues.push("heartbeat_missing");
    // Coverage errors describe an unreadable foreground window or a restarting
    // UIA provider, not the lifetime of the shared collector. Ending the lease
    // here would turn a recoverable snapshot error into a real recording stop.
    const current = this.segment?.child;
    const boundaryConfirmed = current === child && (fence.complete || (!!fence.watermark && !fence.issues?.includes("native_checkpoint_incomplete")));
    if (!boundaryConfirmed) this.captureCoverageGaps.add("native_checkpoint_incomplete", Date.parse(fence.through));
    return { streams: streams.sort((a, b) => a.id.localeCompare(b.id)),
      running: !released() && this.observationState === "running" && !this.shuttingDown && !!current
        && current.exitCode === null && current.signalCode === null,
      rangeEvaluated,
      boundaryConfirmed,
      complete: fence.complete && current === child && issues.length === 0 && !fence.issues?.length
        && (rangeEvaluated || (this.captureObserverReadyAt > 0 && health.status === "healthy")),
      limitations: [...health.limitations,
        ...[...new Set([...issues, ...(fence.issues ?? [])])].map(code => `Capture coverage is incomplete (${code}).`),
        ...(!rangeEvaluated && this.captureObserverReadyAt === 0 ? ["The accessibility observer is still starting; no readable window has been confirmed yet."] : []),
        ...(!boundaryConfirmed ? ["The native-to-disk checkpoint could not be confirmed; the fragment may omit pending observations."] : [])] };
  }
  private readonly captureCoverageGaps = new CaptureCoverageGaps();
  private readonly captureCheckpoints = new WeakMap<ChildProcessWithoutNullStreams, Map<string, Promise<RecorderFence>>>();
  private checkpointRecorder(child: ChildProcessWithoutNullStreams, range?: CaptureRange, through = new Date().toISOString()): Promise<RecorderFence> {
    let requests = this.captureCheckpoints.get(child);
    if (!requests) { requests = new Map(); this.captureCheckpoints.set(child, requests); }
    const key = range ? `${range.from}/${range.through ?? "live"}` : "latest";
    const existing = requests.get(key); if (existing) return existing;
    const request = checkpointWriter(child, range, through);
    requests.set(key, request);
    void request.finally(() => { if (requests!.get(key) === request) requests!.delete(key); });
    return request;
  }

  private readonly recorderScript: string;
  private readonly historyDirectory: string;
  private readonly recordingDirectory: string;
  private readonly workflowDirectory: string;
  // Windows only: current extension metadata corroborates native window proof.
  private readonly browserAuthorityPath: string;
  private browserAuthorityTimer: ReturnType<typeof setInterval> | null = null;
  private browserAuthorityEnabled = false;
  private browserAuthoritySuspended = true;
  private browserAuthorityCleared = false;
  private publishBrowserAuthority: (() => void) | null = null;
  private browserCaptureId = crypto.randomUUID();
  private readonly browserEventIds = new Set<string>();
  private browserHistoryBridge: ReturnType<typeof connectBrowserHistoryBridge> | null = null;
  private readonly liveSummaryIntervalMs: number;
  private segment: SegmentState | null = null;
  private readonly continuousRecorderChildren = new WeakSet<ChildProcessWithoutNullStreams>();
  private observationState: ObservationState = "stopped";
  private observationStartedAt: string | null = null;
  private observationError: string | null = null;
  private rotationTimer: ReturnType<typeof setTimeout> | null = null;
  private recorderTransition: Promise<void> | null = null;
  private recorderTransitionKind: "rotation" | "exclusive" = "exclusive";
  private readonly recorderSegments = new WeakMap<ChildProcessWithoutNullStreams, SegmentState>();
  private readonly checkpointTargets = new WeakMap<ChildProcessWithoutNullStreams, SegmentState>();
  private readonly recorderChildren = new Set<ChildProcessWithoutNullStreams>();
  private readonly recorderExits = new Map<ChildProcessWithoutNullStreams, Promise<void>>();
  private recorderReconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private recorderReconnectVersion = 0;
  private recorderReconnectAttempts = 0;
  private recorderStableSince: number | null = null;
  private recorderExitDrain: { child: ChildProcessWithoutNullStreams; cancel: () => void } | null = null;
  private captureObserverStartedAt: number | null = null;
  private captureLastEventAt: string | null = null;
  private captureLastHeartbeatAt: string | null = null;
  // Older Windows recorders report written events without native heartbeats.
  // Once this run proves heartbeat support, preserve that expectation across
  // segment rotations rather than treating new event output as liveness.
  private captureHeartbeatSupported = false;
  private captureObserverReadyAt = 0;
  private captureSnapshotReadyAt = 0;
  private captureInputReadyAt = 0;
  private captureHealthGeneration = 0;
  private readonly captureHealthDrainingChildren = new Set<ChildProcessWithoutNullStreams>();
  private readonly captureIssues = new Map<string, { count: number; lastAt: number; active: boolean }>();
  private readonly captureDiagnosticTotals = new Map<string, number>();
  private readonly observationSettings: ObservationSettingsStore;
  private readonly memoryAdapter: HistoryMemoryAdapter;
  private readonly skillGroupCache = new Map<string, { revision: string; group: HistorySkillGroup | null }>();
  private readonly applicationIcons: ApplicationIconReader;
  private readonly windowsApplicationIcons: WindowsApplicationIconReader;
  private shuttingDown = false;
  private stopWatchingFirstActivity?: () => void;
  private maintenanceTimer: ReturnType<typeof setInterval> | undefined;
  private narrationError: string | null = null;
  private narrationErrorCategory: "quota_exhausted" | null = null;
  private retentionDeferred = false;
  private readonly verifiedRetentionSources = new Map<string, string>();
  private modelSource: "account" | "byok" | null = null;
  private readonly markdownCache = new Map<string, Map<string, CachedEntry>>();
  private permissions: HistoryPermissions | undefined;
  private readonly permissionReader: typeof readHistoryPermissions;
  private permissionStart: AbortController | null = null;
  private readonly weChatConsent: WeChatHistoryConsentStore;
  private weChatPollTimer: ReturnType<typeof setInterval> | null = null;
  private weChatPollInFlight = false;
  private weChatPollGeneration = 0;
  // A saved cursor can predate a manual stop. Never import messages from that gap.
  private weChatCaptureSince?: number;
  // A permission failure suspends this reader session without revoking the user's preference.
  private weChatDiskIssue?: "needed" | "error";
  private weChatReadFailures = 0;
  private weChatError: string | null = null;
  private weChatConnectionChild: ChildProcessWithoutNullStreams | null = null;
  private weChatPhase: string | null = null;
  private weChatPreparation: Promise<WeChatReaderPreparation> | null = null;
  private weChatPreparationChild: ChildProcessWithoutNullStreams | null = null;
  private restorationAttempted = false;

  private get recordingIntentFile(): string {
    return path.join(this.historyDirectory, "recording-intent.json");
  }

  private get segmentsDirectory(): string {
    return path.join(this.recordingDirectory, SEGMENTS_DIRECTORY_NAME);
  }
  private liveSummaryTimer: ReturnType<typeof setInterval> | null = null;
  private liveSummarySignature: string | null = null;
  private currentRawCache: { signature: string; history: ComputerHistoryEntry; raw: string } | null = null;
  private readonly retentionCache = new Map<string, { signature: string; checkpoint: RetainedSegmentEvidence }>();

  constructor(input: {
    /**
     * The recorder entry point. Tests pass a stand-in: the real one listens to
     * the keyboard and mouse, and a test that forgets to stop it leaves it
     * running long after the suite has finished.
     */
    recorderScript?: string;
    historyDirectory?: string;
    recordingDirectory?: string;
    workflowDirectory?: string;
    observationSettingsFile?: string;
    weChatConsentFile?: string;
    permissionReader?: typeof readHistoryPermissions;
  } = {}) {
    this.recorderScript = input.recorderScript ?? moduleFile("record-human-history.js");
    const memmyHome = process.env.MEMMY_HOME?.trim() || path.join(os.homedir(), ".memmy");
    this.historyDirectory = path.resolve(input.historyDirectory
      ?? path.join(memmyHome, "computer-history", "histories"));
    this.recordingDirectory = path.resolve(input.recordingDirectory
      ?? path.join(memmyHome, "computer-history", "recordings"));
    this.workflowDirectory = path.resolve(input.workflowDirectory
      ?? path.join(memmyHome, "computer-history", "workflows"));
    this.browserAuthorityPath = path.join(path.dirname(this.historyDirectory), "browser-authority.json");
    this.observationSettings = new ObservationSettingsStore(input.observationSettingsFile);
    this.weChatConsent = new WeChatHistoryConsentStore(input.weChatConsentFile ?? defaultWeChatConsentFile());
    this.applicationIcons = new ApplicationIconReader();
    this.windowsApplicationIcons = new WindowsApplicationIconReader();
    this.permissionReader = input.permissionReader ?? readHistoryPermissions;
    this.liveSummaryIntervalMs = boundedInterval(
      process.env.MEMMY_COMPUTER_HISTORY_LIVE_SUMMARY_INTERVAL_MS,
      60_000,
      15_000,
      10 * 60_000,
    );
    this.memoryAdapter = new HistoryMemoryAdapter({
      historyDirectory: this.historyDirectory,
      enabled: () => this.observationSettings.read().memory.syncEnabled,
      listEvidence: onError => this.memoryEvidence(onError),
      chatConsentId: () => this.weChatConsent.read().consentId,
      onSummaries: (items, consentAtRequest, page) => this.applyL1Summaries(items, consentAtRequest, page),
      mayUpload: item => !item.requiresWeChatConsent || this.weChatConsent.read().consentId === item.requiresWeChatConsent,
      listSkillGroups: () => this.memorySkillGroups(),
      onSkillCandidate: (group, skillId, previousSkillId) => this.updateSkillGroupLinks(group, skillId, previousSkillId),
    });
    // Windows requires window-bound native privacy proof. Extension focus can
    // corroborate it or veto a mismatch; it cannot authorize an unknown window.
    if (process.platform === "win32") {
      this.browserAuthorityEnabled = true;
      this.startBrowserAuthorityPublisher();
    }
    // DOM semantics use the same History consent on both platforms and need no Agent claim.
    void import("../../../core/agent-runtime/tools/external-browser-bridge.js").then(({ externalBrowserBridge }) => {
      if (this.shuttingDown) return;
      this.browserHistoryBridge = connectBrowserHistoryBridge(this, externalBrowserBridge);
    }).catch(() => { /* A missing browser connection must not interrupt native History recording. */ });
  }

  /** Clear page identity immediately, including while an async stop is draining. */
  private clearBrowserAuthority(): void {
    if (!this.browserAuthorityEnabled || this.browserAuthorityCleared) return;
    try {
      writeBrowserAuthority(this.browserAuthorityPath, { version: 2, updatedAt: Date.now(), browsers: {} });
      this.browserAuthorityCleared = true;
    } catch {
      // A failed replacement must not leave a previously authorized URL alive.
      try { fs.rmSync(this.browserAuthorityPath, { force: true }); this.browserAuthorityCleared = true; } catch { /* Unreadable authority cannot authorize native-unknown capture. */ }
    }
  }

  /** Passive browser observation follows the ordinary History switch, independent of Agent chats. */
  getBrowserCaptureIntent(): BrowserHistoryCaptureIntent {
    const disabled = { enabled: false, generation: null, settings: null, captureText: false } as const;
    if (this.shuttingDown || this.browserAuthoritySuspended
      || (this.recorderTransition && this.recorderTransitionKind !== "rotation")
      || !this.backgroundHistoryRunning || !this.segment) return disabled;
    try {
      // Capture cannot use the settings store's UI-friendly fallback on a missing/corrupt file.
      const settings = parseObservationSettings(JSON.parse(fs.readFileSync(this.observationSettings.filePath, "utf8")));
      const policy = crypto.createHash("sha256").update(JSON.stringify(settings)).digest("hex").slice(0, 20);
      // Keep sensors valid across file rotations; restart, clear and policy changes revoke them.
      return { enabled: true, generation: `${this.browserCaptureId}:${this.captureHealthGeneration}:${policy}`,
        settings, captureText: true };
    } catch { return disabled; }
  }

  /** The bridge supplies browser-owned context; DOM messages supply observations only. */
  ingestBrowserSemanticEvent(payload: unknown, context: BrowserHistoryTrustedContext): boolean {
    const intent = this.getBrowserCaptureIntent();
    const segment = this.segment;
    const prepared = prepareBrowserHistoryEvent(payload, context, intent);
    if (!prepared || !segment || this.browserEventIds.has(prepared.deduplicationKey)) return false;
    // Validation and commit are synchronous, so Stop/Pause/policy transitions cannot interleave.
    appendBrowserHistoryEvent(segment.eventsFile, prepared);
    this.browserEventIds.add(prepared.deduplicationKey);
    if (this.browserEventIds.size > 4096) this.browserEventIds.delete(this.browserEventIds.values().next().value!);
    // Like native events, the live narration notices the grown event file on
    // its next check; invalidating here would discard a narration in progress.
    if (!this.captureLastEventAt || prepared.event.timestamp > this.captureLastEventAt) this.captureLastEventAt = prepared.event.timestamp;
    return true;
  }

  // This sidecar obeys the same recording intent and strict policy as raw
  // capture. UI settings reads can default for display, but capture must never
  // treat a missing/corrupt policy as permission to store every focused URL.
  private startBrowserAuthorityPublisher(): void {
    this.clearBrowserAuthority();
    void (async () => {
      const { externalBrowserBridge } = await import("../../../core/agent-runtime/tools/external-browser-bridge.js");
      const publish = () => {
        if (this.shuttingDown || this.browserAuthoritySuspended || !this.backgroundHistoryRunning) {
          this.clearBrowserAuthority();
          return;
        }
        try {
          const settings = parseObservationSettings(JSON.parse(fs.readFileSync(this.observationSettings.filePath, "utf8")));
          const connected = externalBrowserBridge.listConnected?.() ?? [];
          writeBrowserAuthority(this.browserAuthorityPath,
            buildBrowserAuthoritySnapshot(connected, filterHistoryAuthorityObservations(settings,
              externalBrowserBridge.listHistoryFocusObservations())));
          this.browserAuthorityCleared = false;
        } catch { this.clearBrowserAuthority(); }
      };
      if (this.shuttingDown) return;
      this.publishBrowserAuthority = publish;
      publish();
      this.browserAuthorityTimer = setInterval(publish, 1_000);
      this.browserAuthorityTimer.unref?.();
    })().catch(() => { this.clearBrowserAuthority(); });
  }

  /** Restore only a recording explicitly left on before the previous exit. */
  async restoreObservationOnLaunch(): Promise<void> {
    if (this.restorationAttempted || this.shuttingDown) return;
    this.restorationAttempted = true;
    let intent: "running" | "paused" | "stopped" = "stopped";
    try {
      const parsed: unknown = JSON.parse(fs.readFileSync(this.recordingIntentFile, "utf8"));
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        const state = (parsed as { state?: unknown }).state;
        if (state === "running" || state === "paused") {
          intent = state;
          const since = (parsed as { weChatCaptureSince?: unknown }).weChatCaptureSince;
          if (typeof since === "number" && Number.isSafeInteger(since) && since > 0) this.weChatCaptureSince = since;
        }
      }
    } catch { /* Missing or damaged intent fails closed. */ }
    if (intent === "paused") {
      this.observationState = "paused";
      return;
    }
    if (intent !== "running") return;
    await this.startWithPermissionPreflight(false, "restore");
  }

  private saveRecordingIntent(state: "running" | "paused" | "stopped"): void {
    fs.mkdirSync(this.historyDirectory, { recursive: true });
    // A failed pause/stop write must still revoke the previous running intent.
    if (state !== "running") fs.rmSync(this.recordingIntentFile, { force: true });
    const temporary = `${this.recordingIntentFile}.${crypto.randomUUID()}.tmp`;
    try {
      fs.writeFileSync(temporary, JSON.stringify({ state, weChatCaptureSince: this.weChatCaptureSince }), { encoding: "utf8", mode: 0o600, flag: "wx" });
      fs.renameSync(temporary, this.recordingIntentFile);
    } finally { fs.rmSync(temporary, { force: true }); }
  }

  private get weChatStateDirectory(): string {
    return path.dirname(this.weChatConsent.filePath);
  }

  private get weChatNamesFile(): string {
    return path.join(this.weChatStateDirectory, "names.json");
  }

  // The freshest display names the reader resolved. Persisted privately on each
  // poll so a summary can repair a chat or sender that was captured before
  // WeChat had synced its contact metadata. Returns true when it changed.
  private persistWeChatNames(names: unknown): boolean {
    if (!names || typeof names !== "object" || Array.isArray(names)) return false;
    try {
      const serialized = `${JSON.stringify(names)}\n`;
      let previous: string | null = null;
      try { previous = fs.readFileSync(this.weChatNamesFile, "utf8"); } catch { /* first write */ }
      if (previous === serialized) return false;
      fs.mkdirSync(this.weChatStateDirectory, { recursive: true, mode: 0o700 });
      atomicWriteText(this.weChatNamesFile, serialized);
      return true;
    } catch {
      // Best effort: names self-heal on the next poll and the frozen capture
      // remains a correct fallback.
      return false;
    }
  }

  private weChatNameMap(): WeChatNameMap | undefined {
    let raw: unknown;
    try {
      raw = JSON.parse(fs.readFileSync(this.weChatNamesFile, "utf8"));
    } catch {
      return undefined;
    }
    if (!raw || typeof raw !== "object") return undefined;
    const source = raw as { chats?: unknown; people?: unknown };
    const map: WeChatNameMap = {};
    if (source.chats && typeof source.chats === "object") {
      const chats: NonNullable<WeChatNameMap["chats"]> = {};
      for (const [key, value] of Object.entries(source.chats as Record<string, unknown>)) {
        if (value && typeof value === "object") {
          const entry = value as { display?: unknown; kind?: unknown };
          chats[key] = {
            display: typeof entry.display === "string" ? entry.display : null,
            kind: typeof entry.kind === "string" ? entry.kind : null,
          };
        }
      }
      if (Object.keys(chats).length) map.chats = chats;
    }
    if (source.people && typeof source.people === "object") {
      const people: NonNullable<WeChatNameMap["people"]> = {};
      for (const [key, value] of Object.entries(source.people as Record<string, unknown>)) {
        people[key] = typeof value === "string" ? value : null;
      }
      if (Object.keys(people).length) map.people = people;
    }
    return map.chats || map.people ? map : undefined;
  }

  private get weChatPermissionApp(): string {
    return path.join(this.weChatStateDirectory, "connection-helper", "Memmy WeChat Reader.app");
  }

  /** Prepare and check the actual reader identity without consent, login or quitting WeChat. */
  prepareWeChatReader(): Promise<WeChatReaderPreparation> {
    this.assertPersonalWeChatHistorySupported();
    if (process.platform !== "darwin") throw new ComputerHistoryApiError(400, "WeChat reader preparation requires macOS");
    if (this.shuttingDown) throw new ComputerHistoryApiError(409, "Desktop is shutting down");
    if (this.weChatConnectionChild) throw new ComputerHistoryApiError(409, "WeChat connection is busy");
    if (this.weChatPreparation) return this.weChatPreparation;
    const helper = physicalRuntimeAsset(moduleFile("wechat/connect.py"));
    const python = resolveMacWeChatPython();
    if (!python) {
      this.saveWeChatFailure("python_unavailable", "reader_permission_check");
      return Promise.resolve({ ready: false, appPath: null, error: "python_unavailable" });
    }
    this.weChatPreparation = new Promise<WeChatReaderPreparation>((resolve) => {
      const child = spawn(python, ["-B", helper, "--state", this.weChatStateDirectory, "--prepare-only"],
        { stdio: ["pipe", "pipe", "pipe"] });
      this.weChatPreparationChild = child;
      child.stdin.end();
      child.stderr.resume();
      let stdout = "";
      let settled = false;
      const finish = (value: WeChatReaderPreparation) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (this.weChatPreparationChild === child) this.weChatPreparationChild = null;
        resolve(value);
      };
      const unavailable = () => {
        if (settled) return;
        this.saveWeChatFailure("wechat_permission_helper_unavailable", "reader_permission_check");
        finish({ ready: false, appPath: null, error: "wechat_permission_helper_unavailable" });
      };
      const timer = setTimeout(() => { child.kill("SIGINT"); unavailable(); }, 90_000);
      timer.unref?.();
      child.stdout.on("data", (data: Buffer) => {
        stdout += data.toString("utf8");
        if (stdout.length > 16_384) { child.kill("SIGINT"); unavailable(); }
      });
      child.once("error", unavailable);
      child.once("close", (code, signal) => {
        if (code !== 0 || signal) { unavailable(); return; }
        try {
          const result: unknown = JSON.parse(stdout.trim().split("\n").at(-1) ?? "");
          if (!result || typeof result !== "object") { unavailable(); return; }
          const value = result as Record<string, unknown>;
          // Only the managed, fixed app path can be exposed or subsequently revealed.
          if (typeof value.ready !== "boolean"
            || (value.appPath !== null && value.appPath !== this.weChatPermissionApp)
            || (value.error !== null && (typeof value.error !== "string" || !/^[a-z_]{1,128}$/u.test(value.error)))
            || (value.ready && (value.appPath !== this.weChatPermissionApp || value.error !== null))) {
            unavailable(); return;
          }
          const response = { ready: value.ready, appPath: value.appPath as string | null, error: value.error as string | null };
          if (response.error) this.saveWeChatFailure(response.error, "reader_permission_check");
          finish(response);
        } catch { unavailable(); }
      });
    }).finally(() => { this.weChatPreparation = null; });
    return this.weChatPreparation;
  }

  /** Keep the latest failure and where it happened; never key manifests or reader stdout. */
  private saveWeChatFailure(category: string, phase: string | null, detail?: unknown): void {
    if (!/^[a-zA-Z_][a-zA-Z_:0-9-]{0,127}$/u.test(category)) return;
    let failureDetail: Record<string, string | number> | undefined = weChatFailureDetail(detail);
    if (category === "wechat_private_storage_source_changed") {
      const diagnostics: Record<string, string | number> = {};
      if (detail && typeof detail === "object") {
        const value = detail as Record<string, unknown>;
        if (value.kind === "file" || value.kind === "directory" || value.kind === "entry") diagnostics.kind = value.kind;
        if (["cache", "database", "other"].includes(value.area as string)) diagnostics.area = value.area as string;
        if (typeof value.pathHash === "string" && /^[a-f0-9]{16}$/u.test(value.pathHash)) diagnostics.pathHash = value.pathHash;
        if (typeof value.fields === "string" && /^(?:size|dev|ino|mtime_ns|ctime_ns)(?:,(?:size|dev|ino|mtime_ns|ctime_ns)){0,4}$/u.test(value.fields)) diagnostics.fields = value.fields;
        for (const key of ["attempts", "elapsedMs"] as const) {
          if (typeof value[key] === "number" && Number.isSafeInteger(value[key]) && value[key] >= 0) diagnostics[key] = value[key];
        }
      }
      failureDetail = Object.keys(diagnostics).length ? diagnostics : undefined;
    }
    const file = path.join(this.weChatStateDirectory, "last-connection-error.json");
    const temporary = `${file}.${crypto.randomUUID()}.tmp`;
    try {
      const directory = this.weChatStateDirectory;
      fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
      const info = fs.lstatSync(directory);
      if (!info.isDirectory() || info.isSymbolicLink()) return;
      // Windows privacy comes from the NTFS ACL set up with consent; POSIX owner and mode bits do not apply.
      if (process.platform !== "win32" && (info.uid !== process.getuid?.() || (info.mode & 0o077))) return;
      fs.writeFileSync(temporary, JSON.stringify({ category, phase, failedAt: new Date().toISOString(),
        ...(failureDetail ? { detail: failureDetail } : {}) }), { mode: 0o600, flag: "wx" });
      fs.renameSync(temporary, file);
    } catch { /* Diagnostics must not change connection or consent behavior. */ }
    finally { fs.rmSync(temporary, { force: true }); }
  }

  private weixinKeyHelper(): string {
    return physicalRuntimeAsset(path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "win", "weixin_keys.py"));
  }

  private weChatReader(consentId = this.weChatConsent.read().consentId): WeChatMessageBatchReader | null {
    const directory = this.weChatStateDirectory;
    const keyFile = path.join(directory, "keys.json");
    const cursorFile = path.join(directory, "cursor.json");
    const accountFile = path.join(directory, "account.json");
    const library = process.platform === "win32" ? "builtin" : this.weChatSqlcipherLibrary;
    const required = [keyFile, accountFile];
    if (library !== "builtin") required.push(library);
    if (!required.every((file) => fs.existsSync(file))) return null;
    const windowsPython = process.platform === "win32" ? resolveWindowsWeChatPython() : null;
    const python = process.platform === "win32" ? windowsPython?.executable : resolveMacWeChatPython();
    if (!python) return null;
    try {
      const account = JSON.parse(fs.readFileSync(accountFile, "utf8")) as Record<string, unknown>;
      if (typeof account.databaseRoot !== "string" || path.basename(account.databaseRoot) !== "db_storage") return null;
      if (account.consentId !== undefined && account.consentId !== consentId) return null;
      if (account.baselineSince !== undefined
        && (typeof account.baselineSince !== "number" || !Number.isSafeInteger(account.baselineSince)
          || account.baselineSince < 0)) return null;
      return new WeChatMessageBatchReader({
        databaseRoot: account.databaseRoot, keyFile, cursorFile,
        sqlcipherLibrary: library, consent: this.weChatConsent,
        captureSince: this.weChatCaptureSince,
        ...(typeof account.baselineSince === "number" ? { baselineSince: account.baselineSince } : {}),
        python,
        pythonArgs: windowsPython?.args ?? ["-B"],
        // macOS takes its baseline inside the connection helper, before WeChat reopens.
        baselineFromConsent: process.platform === "win32",
      });
    } catch {
      return null;
    }
  }

  private get weChatSqlcipherLibrary(): string {
    if (process.env.MEMMY_SQLCIPHER_LIBRARY) return process.env.MEMMY_SQLCIPHER_LIBRARY;
    const helper = physicalRuntimeAsset(moduleFile("wechat/read_messages.py"));
    const marker = `${path.sep}app.asar.unpacked${path.sep}`;
    const index = helper.indexOf(marker);
    if (index >= 0) {
      return path.join(helper.slice(0, index), "native", "sqlcipher", "libsqlcipher.dylib");
    }
    return "/opt/homebrew/opt/sqlcipher/lib/libsqlcipher.dylib";
  }

  private weChatStatus(): NonNullable<ComputerHistorySnapshot["wechat"]> {
    // One read per status: on Windows each read runs an NTFS check, and two reads
    // that disagree would report a working connection as needing setup.
    const consent = this.weChatConsent.read();
    if (!consent.enabled) {
      return { enabled: false, connection: "disabled", phase: null, error: null };
    }
    if (this.weChatConnectionChild) {
      return { enabled: true, connection: "connecting", phase: this.weChatPhase, error: null };
    }
    if (this.weChatDiskIssue) {
      return { enabled: true, connection: "error", phase: null,
        error: this.weChatDiskIssue === "needed" ? "wechat_read_access_denied" : "wechat_disk_check_failed" };
    }
    const windows = process.platform === "win32";
    const helper = windows
      ? this.weixinKeyHelper()
      : physicalRuntimeAsset(moduleFile("wechat/connect.py"));
    if ((!windows && !fs.existsSync(this.weChatSqlcipherLibrary)) || !fs.existsSync(helper)) {
      return { enabled: true, connection: "unavailable", phase: null, error: null };
    }
    if (this.weChatError) return { enabled: true, connection: "error", phase: null, error: this.weChatError };
    if (windows ? !resolveWindowsWeChatPython() : !resolveMacWeChatPython()) {
      return { enabled: true, connection: "unavailable", phase: null, error: "python_unavailable" };
    }
    return { enabled: true, connection: this.weChatReader(consent.consentId) ? "connected" : "needs_setup",
      phase: null, error: null };
  }

  /** The user's one extra permission gates both the AX recorder and DB reader. */
  setWeChatChatAccess(enabled: boolean): ComputerHistorySnapshot {
    this.assertPersonalWeChatHistorySupported();
    if (enabled) {
      if (this.segment) {
        fs.chmodSync(this.segment.directory, 0o700);
        if (fs.existsSync(this.segment.eventsFile)) fs.chmodSync(this.segment.eventsFile, 0o600);
      }
      try {
        this.weChatConsent.grant();
      } catch (error) {
        if (process.platform === "win32") {
          // The optional interpreter/NTFS check must complete before an enabled
          // consent is written. Return a stable message without private paths.
          throw new ComputerHistoryApiError(503, "Windows WeChat local reader is unavailable");
        }
        throw error;
      }
      this.weChatDiskIssue = undefined;
      if (this.observationState === "running") this.startWeChatPolling();
      this.memoryAdapter.schedule();
    } else {
      this.disableWeChatChatAccess();
    }
    this.weChatError = null;
    this.weChatReadFailures = 0;
    return this.snapshot();
  }

  /** Revocation persists across restart and invalidates in-flight reads/setup. */
  private disableWeChatChatAccess(): void {
    this.clearWeChatPolling();
    this.weChatConsent.revoke();
    this.weChatDiskIssue = undefined;
    const connection = this.weChatConnectionChild;
    this.weChatConnectionChild = null;
    connection?.kill("SIGINT");
    this.weChatPhase = null;
    this.weChatError = null;
    this.weChatReadFailures = 0;
  }

  /** User-initiated setup: the helper reports phases while it restores WeChat. */
  connectWeChat(): ComputerHistorySnapshot {
    this.assertPersonalWeChatHistorySupported();
    if (this.weChatPreparationChild) throw new ComputerHistoryApiError(409, "WeChat reader preparation is busy");
    if (!this.weChatConsent.read().enabled) {
      throw new ComputerHistoryApiError(409, "WeChat chat access is disabled");
    }
    if (this.weChatConnectionChild) return this.snapshot();
    const windows = process.platform === "win32";
    const library = windows ? "builtin" : this.weChatSqlcipherLibrary;
    const helper = windows ? this.weixinKeyHelper() : physicalRuntimeAsset(moduleFile("wechat/connect.py"));
    if ((!windows && !fs.existsSync(library)) || !fs.existsSync(helper)) {
      throw new ComputerHistoryApiError(503, "WeChat local reader is unavailable");
    }
    const windowsPython = windows ? resolveWindowsWeChatPython() : null;
    const command = windows ? windowsPython?.executable : resolveMacWeChatPython();
    if (!command) {
      this.weChatError = "python_unavailable";
      this.weChatPhase = null;
      this.saveWeChatFailure(this.weChatError, "preparing");
      return this.snapshot();
    }
    this.weChatError = null;
    this.weChatReadFailures = 0;
    this.weChatPhase = "preparing";
    // The Windows helper uses Known Folders/config and verifies account keys;
    // do not silently replace an ambiguous custom store with default Documents.
    const args = windows
      ? [...windowsPython!.args, helper, "--output", path.join(this.weChatStateDirectory, "keys.json"),
        "--consent-file", this.weChatConsent.filePath]
      : ["-B", helper, "--state", this.weChatStateDirectory, "--library", library];
    // A pending read belongs to the old account/key setup, even when the user
    // keeps the same consent while switching accounts or refreshing keys.
    this.weChatPollGeneration += 1;
    const child = spawn(command, args, { stdio: ["pipe", "pipe", "pipe"] });
    child.stdin.end();
    this.weChatConnectionChild = child;
    let pending = "";
    const readStatus = (line: string) => {
      if (this.weChatConnectionChild !== child || !this.weChatConsent.read().enabled) return;
      try {
        const status = JSON.parse(line) as { event?: unknown; category?: unknown; detail?: unknown };
        const failedPhase = this.weChatPhase;
        if (typeof status.event === "string" && /^[a-z_]+$/u.test(status.event)
          && status.event !== "connection_error" && status.event !== "capture_error") {
          this.weChatPhase = status.event;
        }
        if ((status.event === "connection_error" || status.event === "capture_error")
          && typeof status.category === "string") {
          // Older helpers report a useful capture error, then a generic parent
          // error. Preserve the cause instead of hiding it with the fallback.
          if (status.category !== this.weChatError
            && (status.category !== "key_capture_failed" || !this.weChatError)) {
            this.weChatError = status.category;
            this.saveWeChatFailure(status.category, failedPhase, status.detail);
          }
        }
      } catch { /* Status output contains no chat content; ignore malformed lines. */ }
    };
    child.stdout.on("data", (chunk: Buffer) => {
      pending += chunk.toString("utf8");
      if (pending.length > 8_192) pending = pending.slice(-8_192);
      while (pending.includes("\n")) {
        const index = pending.indexOf("\n");
        const line = pending.slice(0, index);
        pending = pending.slice(index + 1);
        readStatus(line);
      }
    });
    child.stderr.resume();
    child.once("error", () => {
      if (this.weChatConnectionChild === child) {
        this.weChatConnectionChild = null;
        this.weChatPhase = null;
        this.weChatError = "connection_process_failed";
        this.saveWeChatFailure(this.weChatError, "preparing");
      }
    });
    // stdout can still contain the terminal error after exit. Finalize only
    // after close, when all helper status output has been delivered.
    child.once("close", (code, signal) => {
      if (this.weChatConnectionChild !== child) return;
      if (pending.trim()) readStatus(pending);
      const failedPhase = this.weChatPhase;
      this.weChatConnectionChild = null;
      this.weChatPhase = null;
      if (!this.weChatConsent.read().enabled) return;
      if (signal || code !== 0 || !this.weChatReader()) {
        if (!this.weChatError) {
          this.weChatError = signal ? "connection_process_crashed" : "connection_failed";
          this.saveWeChatFailure(this.weChatError, failedPhase);
        }
      } else {
        this.weChatError = null;
        if (this.observationState === "running") {
          void this.pollWeChatMessages();
        }
      }
    });
    return this.snapshot();
  }

  private activeWeChatReader: WeChatMessageBatchReader | null = null;

  private async pollWeChatMessages(): Promise<void> {
    if (this.weChatDiskIssue || this.weChatPollInFlight || this.weChatConnectionChild || !this.backgroundHistoryRunning || !this.segment
      || !this.weChatConsent.read().enabled) return;
    const reader = this.weChatReader();
    if (!reader) return;
    this.weChatPollInFlight = true;
    this.activeWeChatReader = reader;
    const generation = this.weChatPollGeneration;
    try {
      // The durable cursor decides first connection versus resume. Recorder
      // restarts and pauses must never advance it without accepting messages.
      const batch = await reader.read();
      const segment = this.segment;
      if (generation !== this.weChatPollGeneration || !segment || this.weChatConnectionChild || !this.backgroundHistoryRunning
        || this.weChatConsent.read().consentId !== batch.consentId) return;
      const appended = appendWeChatMessagesToHistory(this.segmentsDirectory,
        segment.eventsFile, batch.messages);
      reader.acknowledge(batch.nextCursor, batch.consentId);
      // Refresh the evidence when the reader resolves a previously unknown name.
      const namesChanged = this.persistWeChatNames(batch.names);
      if (appended || namesChanged) this.liveSummarySignature = null;
      this.weChatError = null;
      this.weChatReadFailures = 0;
    } catch (error) {
      if (generation === this.weChatPollGeneration) this.recordWeChatReadFailure(error);
    } finally {
      if (this.activeWeChatReader === reader) this.activeWeChatReader = null;
      this.weChatPollInFlight = false;
    }
  }

  /**
   * A slow or busy read keeps the connection; the next poll retries from the
   * same checkpoint. Showing it as a failed connection sends the user through
   * reconnecting, which can revoke the keys and skip ahead to a new baseline.
   */
  private recordWeChatReadFailure(error: unknown): void {
    const category = error instanceof WeChatReaderError ? error.category : "wechat_history_intake_failed";
    this.weChatReadFailures += 1;
    this.saveWeChatFailure(category, "reading");
    if (process.platform === "darwin" && category === "wechat_data_access_required") {
      this.weChatDiskIssue = "needed";
      this.clearWeChatPolling();
      return;
    }
    if (WECHAT_KEY_FAILURES.has(category)) this.weChatError = "wechat_keys_outdated";
    else if (this.weChatReadFailures >= WECHAT_READ_FAILURES_BEFORE_ERROR) this.weChatError = "wechat_reader_unavailable";
  }

  private assertPersonalWeChatHistorySupported(): void {
    if (!isPersonalWeChatHistorySupported()) {
      throw new ComputerHistoryApiError(400, "Personal WeChat History is available on Apple silicon macOS and Windows 11 only");
    }
  }

  private startWeChatPolling(): void {
    if (this.weChatDiskIssue || !isPersonalWeChatHistorySupported() || !this.backgroundHistoryRunning || this.weChatPollTimer || !this.weChatConsent.read().enabled) return;
    void this.pollWeChatMessages();
    this.weChatPollTimer = setInterval(() => void this.pollWeChatMessages(), 15_000);
    this.weChatPollTimer.unref();
  }

  private clearWeChatPolling(): void {
    this.weChatPollGeneration += 1;
    this.activeWeChatReader?.cancel();
    if (this.weChatPollTimer) clearInterval(this.weChatPollTimer);
    this.weChatPollTimer = null;
  }

  /** An application's icon for the timeline, as a data URL. */
  applicationIcon(bundleId: string): Promise<string | null> {
    return isWindows11()
      ? this.windowsApplicationIcons.iconFor(bundleId)
      : this.applicationIcons.iconFor(bundleId);
  }

  listApplications(): Promise<Array<{ bundleId: string; name: string }>> {
    return isWindows11() ? listWindowsApplications() : this.applicationIcons.listApplications();
  }

  getObservationSettings(): ObservationSettings {
    return this.observationSettings.read();
  }

  updateObservationSettings(input: unknown): ObservationSettings {
    this.clearBrowserAuthority();
    try {
      const next = this.observationSettings.write(input);
      this.publishBrowserAuthority?.();
      this.memoryAdapter.schedule();
      return next;
    } catch (error) {
      throw new ComputerHistoryApiError(422, error instanceof Error ? error.message : "invalid observation settings");
    }
  }

  private isClosedEvidence(file: string, markdown: string): boolean {
    if (file.endsWith("-10min-summary.md")) return !!canonicalSegmentId(path.basename(file, ".md")) && readSourceType(markdown) === "captured"
      && readFrontmatterValue(markdown, "status") === "completed";
    const at = instantFromId(path.basename(file));
    return file.endsWith("-6h-summary.md") && readSourceType(markdown) === "rollup" && at !== null && isSixHourWindowClosed(at)
      && rollupCoveredHistoryIds(markdown, path.basename(file, ".md")).length > 0;
  }

  private isClosedHistoryEntry(entry: MarkdownEntry): boolean {
    if (this.isClosedEvidence(entry.filePath, entry.markdown)) return true;
    // Early captures could outlive their raw directory without a status field.
    // Their standing body can still reach L1 once the original time bucket is over.
    if (!canonicalSegmentId(entry.id) || readSourceType(entry.markdown) !== "captured"
      || readFrontmatterValue(entry.markdown, "status") !== null) return false;
    const start = instantFromId(entry.id);
    return start !== null && start.getTime() + SEGMENT_DURATION_MS <= Date.now()
      && this.segmentDirectoryFor(entry.id) === null && !fs.existsSync(entry.filePath + ".staging");
  }

  /** Read a newer finalization without replacing the readable Markdown beside it. */
  private evidenceEntry(entry: MarkdownEntry): MarkdownEntry & { staged?: boolean } {
    const staged = entry.filePath + ".staging";
    const prepared = fs.existsSync(staged) ? readText(staged) : null;
    let markdown = sourceMarkdown(entry.markdown);
    let revision = entry.revision;
    let fromStage = false;
    if (prepared && evidenceSourceId(entry.id, prepared) === evidenceSourceId(entry.id, entry.markdown)
      && this.isClosedEvidence(entry.filePath, prepared) && this.preservesRollupCoverage(entry.filePath, prepared)) {
      const at = fs.statSync(staged).mtime.toISOString();
      if (at > revision) { markdown = prepared; revision = at; fromStage = true; }
    }
    const original = markdown;
    if (entry.summaryWindow === "10min" && readFrontmatterValue(markdown, "status") === "completed"
      && markdown.includes("（尚未生成）") && !capturedEvidenceBody(markdown)) {
      const retained = this.readRetentionCheckpoint(entry.id);
      if (retained?.evidence && retained.rawSha256 === readFrontmatterValue(markdown, "summary_input_sha256")) {
        markdown = markdown.replace(/^（尚未生成）[ \t]*$/mu, () => retained.evidence.slice(0, 16_000));
      }
    }
    const sourceDigest = fromStage || markdown !== original ? markdownEvidenceHash(markdown) : entry.sourceDigest;
    revision = this.memoryAdapter.evidenceRevision(evidenceSourceId(entry.id, markdown), revision, sourceDigest);
    if (markdown === entry.markdown) return { ...entry, revision, sourceDigest, staged: fromStage };
    return { ...entry, markdown, revision, sourceDigest, staged: fromStage, title: readFrontmatterValue(markdown, "title") ?? entry.id,
      applications: applicationsFromMarkdown(markdown), description: nullableFrontmatterValue(markdown, "description"),
      coveredHistoryIds: rollupCoveredHistoryIds(markdown, entry.id) };
  }

  private applyL1Summaries(items: ReadonlyMap<string, LinkedL1Summary>, consentAtRequest: string | null = null,
    pageRevisions: ReadonlyMap<string, string> = new Map()): void {
    const entries = this.readMarkdownDirectory(this.historyDirectory);
    const byId = new Map(entries.map(entry => [entry.id, entry]));
    const chatAllowed = !!consentAtRequest && this.weChatConsent.read().consentId === consentAtRequest;
    const errors: string[] = [];
    // Everything after status retrieval is synchronous with recorder finalization and deletion.
    for (const [id, summary] of items) {
      try {
        const entry = byId.get(historyIdForSource(id));
        if (!entry || evidenceSourceId(entry.id, entry.markdown) !== id || entry.filePath === this.segment?.historyFile || fs.existsSync(entry.filePath + ".deleted")) continue;
        const evidence = this.evidenceEntry(entry);
        if (!this.isClosedHistoryEntry(evidence) || evidence.revision !== summary.revision) continue;
        const staged = entry.filePath + ".staging";
        const fromStage = evidence.staged;
        if (!fromStage && readFrontmatterValue(readText(staged) ?? "", "status") === "incomplete") continue;
        const access = this.evidenceAccess(evidence, parent => {
          const source = byId.get(parent);
          return source && this.evidenceEntry(source);
        }, "writeback", summary.parentRevisions, pageRevisions);
        if (!access || (access.requiresChat && !chatAllowed)) continue;
        if (!fromStage && readFrontmatterValue(entry.markdown, "evidence_revision") === summary.revision
          && readFrontmatterValue(entry.markdown, "l1_memory_id") === summary.memoryId && entry.title === summary.title && entry.description === summary.text) continue;
        if (!this.evidenceStillCurrent(evidence)) continue;
        const text = withL1Summary(evidence.markdown, summary);
        atomicWriteText(entry.filePath, text, Math.max(Date.parse(summary.revision), fs.statSync(entry.filePath).mtime.getTime() + 1));
        if (fromStage) fs.unlinkSync(staged);
      } catch (error) {
        errors.push(error instanceof Error ? error.message : String(error));
      }
    }
    if (errors.length) throw new Error(errors.join("; "));
  }

  private evidenceAccess(entry: MarkdownEntry, parentFor: (id: string) => MarkdownEntry | undefined,
    mode: "upload" | "writeback", remoteParents?: Array<[string, string]>, pageRevisions?: ReadonlyMap<string, string>):
    { requiresChat: boolean; source: ChatSource } | undefined {
    const source = this.chatSource(entry);
    let requiresChat = source === "wechat";
    if (entry.summaryWindow !== "6h") return { requiresChat, source };
    const expected = readFrontmatterValue(entry.markdown, "parent_revision_hash");
    const savedIds = readFrontmatterValue(entry.markdown, "memory_parent_source_ids")?.split(",");
    if (!entry.coveredHistoryIds.length || (savedIds && savedIds.length !== entry.coveredHistoryIds.length)) return;
    if (remoteParents !== undefined && (!Array.isArray(remoteParents) || remoteParents.length !== entry.coveredHistoryIds.length)) return;
    const versions: string[][] = [];
    for (const [index, parent] of entry.coveredHistoryIds.entries()) {
      const file = path.join(this.historyDirectory, parent + ".md");
      if (this.segment?.historyFile === file) return;
      const current = parentFor(parent);
      const currentId = current && evidenceSourceId(parent, current.markdown);
      const sourceId = savedIds?.[index] ?? currentId ?? parent;
      if (historyIdForSource(sourceId) !== parent || (currentId && currentId !== sourceId)) return;
      if (current) {
        if (!this.isClosedHistoryEntry(current) || !this.evidenceStillCurrent(current)) return;
      } else if (fs.lstatSync(file, { throwIfNoEntry: false }) || fs.lstatSync(file + ".staging", { throwIfNoEntry: false })) return;
      const local = current && { revision: current.revision, source: this.chatSource(current),
        rawDigest: readFrontmatterValue(current.markdown, "summary_input_sha256") ?? undefined };
      // The upload loop confirms local parents before it posts the rollup.
      const version = local && mode === "upload" ? local : this.memoryAdapter.rollupParent(sourceId, local);
      if (!current && !this.missingParentRecordingMatches(parent, sourceId, version?.rawDigest)) return;
      if (!version) {
        // Legacy prose may be uploaded with consent; writing new prose needs a comparable local version.
        if (expected || mode === "writeback") return;
        requiresChat = true;
        continue;
      }
      // A hashless historical account cannot cover a parent revised after that account was saved.
      if (!expected && Date.parse(version.revision) > Date.parse(entry.revision)) return;
      if (mode === "writeback") {
        // Older Memory versions can prove a parent only if its terminal revision came in this same response.
        const pair = remoteParents?.[index];
        if (remoteParents ? !Array.isArray(pair) || pair[0] !== sourceId || pair[1] !== version.revision
          : pageRevisions?.get(sourceId) !== version.revision) return;
      }
      if ((!current && !expected) || version.source !== "other") requiresChat = true;
      versions.push([sourceId + ".md", version.revision]);
    }
    if (expected && expected !== hashText(JSON.stringify(versions))) return;
    return { requiresChat, source };
  }

  private missingParentRecordingMatches(id: string, sourceId: string, digest?: string): boolean {
    const dir = path.join(this.segmentsDirectory, canonicalSegmentId(id)!);
    if (!fs.lstatSync(dir, { throwIfNoEntry: false })) return true;
    if (this.segmentDirectoryFor(id) !== dir) return false;
    const metadataFile = path.join(dir, "metadata.json");
    // Early recordings used the time bucket itself as identity and had no metadata file.
    const metadataStat = fs.lstatSync(metadataFile, { throwIfNoEntry: false });
    if (metadataStat && !metadataStat.isFile()) return false;
    const metadata = metadataStat ? JSON.parse(fs.readFileSync(metadataFile, "utf8")) : {};
    if ((metadata.state !== undefined && metadata.state !== "closed") || (metadata.memorySourceRecordId ?? id) !== sourceId) return false;
    const events = path.join(dir, "events.jsonl");
    const stat = fs.lstatSync(events, { throwIfNoEntry: false });
    return !stat || (stat.isFile() && !!digest && /^[a-f0-9]{64}$/u.test(digest) && hashBytes(fs.readFileSync(events)) === digest);
  }

  private evidenceStillCurrent(entry: MarkdownEntry): boolean {
    const segmentId = canonicalSegmentId(entry.id);
    if (!segmentId) return true; // A rollup is checked through its parents.
    const dir = path.join(this.segmentsDirectory, segmentId);
    if (!fs.lstatSync(dir, { throwIfNoEntry: false })) return true;
    if (this.segmentDirectoryFor(entry.id) !== dir) return false;
    // Retention may remove the stream. A permission error must reach the per-record error handler.
    const raw = path.join(dir, "events.jsonl");
    const stat = fs.lstatSync(raw, { throwIfNoEntry: false });
    if (!stat) return true;
    if (!stat.isFile()) throw new Error("Computer History event stream is not a regular file");
    const digest = readFrontmatterValue(entry.markdown, "summary_input_sha256");
    return !digest || hashBytes(fs.readFileSync(raw)) === digest;
  }

  private memoryEvidence(onError?: (error: unknown) => void): HistoryEvidence[] {
    const consent = this.weChatConsent.read();
    const entries = this.readMarkdownDirectory(this.historyDirectory).flatMap(entry => {
      try { return [this.evidenceEntry(entry)]; }
      catch (error) { onError?.(error); return []; }
    });
    const sources = new Map(entries.map(entry => [entry.id, evidenceSourceId(entry.id, entry.markdown)]));
    const byId = new Map(entries.map(entry => [entry.id, entry]));
    return entries.filter(entry => entry.filePath !== this.segment?.historyFile && this.isClosedHistoryEntry(entry))
      .flatMap((entry) => {
        let access;
        try {
          access = this.evidenceAccess(entry, id => byId.get(id), "upload");
        } catch (error) {
          onError?.(error);
          return [];
        }
        if (!access || (access.requiresChat && !consent.consentId)) return [];
        const start = instantFromId(entry.id);
        if (!start) return [];
        const legacy = isNarrated(entry.markdown);
        const activity = capturedEvidenceBody(entry.markdown);
        if (entry.summaryWindow === "10min" && !activity) return [];
        const content = legacy ? entry.markdown.replace(/^---\n[\s\S]*?\n---\n/u, "").trim()
          : entry.summaryWindow === "6h" ? `Activity window with ${entry.coveredHistoryIds.length} captured segments.`
          : activity;
        if (!content) return [];
        const windowMs = entry.summaryWindow === "6h" ? SIX_HOUR_MS : SEGMENT_DURATION_MS;
        const storedParents = readFrontmatterValue(entry.markdown, "memory_parent_source_ids")?.split(",");
        const parents = entry.coveredHistoryIds.map((id, index) => {
          const saved = storedParents?.[index];
          return saved && historyIdForSource(saved) === id ? saved : sources.get(id) ?? id;
        });
        return [{ id: sources.get(entry.id)!, historyId: entry.id, sourceDigest: entry.sourceDigest, title: entry.title.slice(0, 160), content: content.slice(0, 16_000),
          ...(entry.summaryWindow === "10min" ? { chatSource: access.source,
            captureQuality: captureQualityFromMarkdown(entry.markdown),
            rawDigest: readFrontmatterValue(entry.markdown, "summary_input_sha256") ?? undefined } : {}),
          ...(access.requiresChat && consent.consentId ? { requiresWeChatConsent: consent.consentId } : {}),
          summary: legacy ? historyEvidenceSummary(entry.markdown, entry.description) : undefined,
          summarySource: legacy ? "model_narrated_computer_history" as const : "computer_history_evidence" as const,
          revision: entry.revision, startedAt: start.toISOString(), endedAt: new Date(start.getTime() + windowMs).toISOString(),
          applications: entry.applications, summaryWindow: entry.summaryWindow ?? "10min", parentSourceRecordIds: parents }];
      })
      .sort((left, right) => Number(left.summaryWindow === "6h") - Number(right.summaryWindow === "6h")
        || left.startedAt.localeCompare(right.startedAt));
  }

  private chatSource(entry: MarkdownEntry): ChatSource {
    const declared = readFrontmatterValue(entry.markdown, "applications");
    if (declared) {
      try {
        const apps: unknown = JSON.parse(declared);
        if (Array.isArray(apps)) {
          if (apps.some(app => typeof app === "string" && isWeChatApplication(app))) return "wechat";
          if (apps.length && apps.every(app => typeof app === "string" && app.toLowerCase() !== "unknown"
            && /^[\w-]+(?:\.[\w-]+)*$/u.test(app))) return "other";
        }
      } catch { /* Older files can lack a usable list. */ }
    }
    // Plain prose can retain a WeChat marker, but cannot prove its absence.
    return /com\.tencent\.(?:xinwechat|wechat)|win32\.(?:wechat|weixin)|^ +WeChat message:/imu.test(entry.markdown)
      ? "wechat" : "unknown";
  }

  private memorySkillGroups(): HistorySkillGroup[] {
    const entries = this.readMarkdownDirectory(this.historyDirectory).map(entry => this.evidenceEntry(entry));
    const byId = new Map(entries.map((entry) => [entry.id, entry]));
    return entries.filter((entry) => entry.summaryWindow === "6h"
      && readSourceType(entry.markdown) === "rollup"
      && entry.coveredHistoryIds.length >= 2)
      .flatMap((rollup) => {
        const at = instantFromId(rollup.id);
        if (!at || !isSixHourWindowClosed(at)) return [];
        const revision = rollup.revision;
        const sourceId = evidenceSourceId(rollup.id, rollup.markdown);
        const cached = this.skillGroupCache.get(rollup.id);
        if (cached?.revision === revision) return cached.group ? [cached.group] : [];
        const allSources = rollup.coveredHistoryIds.flatMap((id) => {
          const entry = byId.get(id);
          if (!entry || entry.summaryWindow !== "10min" || readSourceType(entry.markdown) !== "captured") return [];
          // Chat content can inform History/Memory, but a chat window alone is
          // not evidence of a repeatable computer operation.
          if (entry.applications.some((application) => ["com.tencent.xinwechat", "com.tencent.wechat",
            "win32.wechat", "win32.weixin"].includes(application.toLowerCase()))) return [];
          const steps = this.deriveSteps(id).slice(0, 8);
          return steps.length >= 2 ? [{ id: evidenceSourceId(id, entry.markdown), steps }] : [];
        });
        const sources = allSources.length <= 11 ? allSources : Array.from({ length: 11 }, (_, index) =>
          allSources[Math.round(index * (allSources.length - 1) / 10)]!);
        const actions = sources.flatMap((source) => source.steps.map((text) => ({
          sourceRecordId: source.id, text: text.slice(0, 300)
        }))).slice(0, 60);
        const group: HistorySkillGroup | null = sources.length >= 2 && actions.length >= 4
          ? { id: sourceId, revision, sourceRecordIds: [sourceId, ...sources.map((source) => source.id)], actions }
          : null;
        this.skillGroupCache.set(rollup.id, { revision, group });
        return group ? [group] : [];
      });
  }

  private updateSkillGroupLinks(group: HistorySkillGroup, skillId: string | null, previousSkillId?: string): void {
    const links = this.readSkillLinks();
    let changed = false;
    for (const sourceId of group.sourceRecordIds) {
      const id = historyIdForSource(sourceId);
      const standing = readText(path.join(this.historyDirectory, id + ".md"));
      if (standing && evidenceSourceId(id, standing) !== sourceId) continue;
      const existing = links[id] ?? [];
      const next = existing.filter((candidate) => candidate !== previousSkillId);
      if (skillId && validSkillMemoryId(skillId)
        && fs.existsSync(path.join(this.historyDirectory, `${id}.md`)) && !next.includes(skillId)) next.push(skillId);
      if (next.length) links[id] = next;
      else delete links[id];
      if (next.length !== existing.length || next.some((candidate, index) => candidate !== existing[index])) changed = true;
    }
    if (changed) atomicWriteText(this.skillLinksFile, JSON.stringify(links));
  }

  setSummaryModelSource(source: "account" | "byok" | null): void {
    this.modelSource = source;
    const unavailable = SUMMARY_MODEL_UNAVAILABLE;
    if (!source) this.setNarrationError(unavailable);
    else if (this.narrationError === unavailable) this.setNarrationError(null);
  }

  private setNarrationError(reason: string | null, category: "quota_exhausted" | null = null): void {
    this.narrationError = reason;
    this.narrationErrorCategory = category;
  }

  /** Called on gateway startup and on the existing one-minute maintenance cadence. */
  startHistoryMaintenance(): void {
    if (this.maintenanceTimer || this.shuttingDown) return;
    const recoverUsage = legacyHistoryUsageRecovery();
    const maintain = () => {
      recoverUsage();
      try {
        this.cleanupExpiredRecordings();
        this.recoverStagedEvidence();
        this.realignRollups();
      } catch (error) {
        this.setNarrationError(error instanceof Error ? error.message : String(error));
      }
    };
    maintain();
    this.maintenanceTimer = setInterval(maintain, 60_000);
    this.maintenanceTimer.unref();
  }

  private recoverStagedEvidence(): void {
    if (!fs.existsSync(this.historyDirectory)) return;
    for (const name of fs.readdirSync(this.historyDirectory)) {
      if (!/-(10min|6h)-summary\.md\.staging$/u.test(name)) continue;
      const staged = path.join(this.historyDirectory, name);
      const file = staged.slice(0, -".staging".length);
      if (file === this.segment?.historyFile) continue;
      const standing = readText(file);
      const markdown = readText(staged);
      if (!markdown) continue;
      const id = path.basename(file, ".md");
      if (fs.existsSync(file + ".deleted") || (standing && (evidenceSourceId(id, markdown) !== evidenceSourceId(id, standing)
        || fs.statSync(staged).mtimeMs <= (Date.parse(readFrontmatterValue(standing, "evidence_revision") ?? "") || fs.statSync(file).mtimeMs)
        || !this.preservesRollupCoverage(file, markdown)))) {
        fs.rmSync(staged, { force: true });
        continue;
      }
      // An incomplete orphan can still be recovered from raw activity. A newer
      // complete stage beside readable prose is the durable source for its next L1.
      if (!this.isClosedEvidence(file, markdown)
        || (name.endsWith("-10min-summary.md.staging") && !capturedEvidenceBody(markdown))) continue;
      if (!standing || !isNarrated(standing)) fs.renameSync(staged, file);
    }
  }

  /** Lightweight status for the menu bar; avoids reading summaries and Skill links. */
  observationStatus(): { state: ObservationState } {
    return { state: this.observationState === "running" && this.eventCaptureIntent ? this.eventCaptureIntent : this.observationState };
  }

  snapshot(): ComputerHistorySnapshot {
    this.cleanupExpiredRecordings();
    // Give a real active capture a durable pending entry before its first timer
    // tick. This preparation never calls the model or changes a standing account.
    if (this.segment && !fs.existsSync(this.segment.historyFile) && segmentHasActivity(this.segment.eventsFile)) {
      const error = this.writeSegmentSummary(this.segment);
      if (error) this.setNarrationError(error);
    }
    return this.readSnapshot();
  }

  async timelineSnapshot(): Promise<ComputerHistorySnapshot> {
    const segment = this.segment;
    // Native writes and preview preparation can straddle the first desktop GET.
    // Let the recorder publish its already-observed activity before handing
    // the shell the Markdown path. Ordinary polls complete synchronously.
    if (segment && this.stopWatchingFirstActivity && !fs.existsSync(segment.historyFile) && segmentHasActivity(segment.eventsFile)) {
      const deadline = performance.now() + 500;
      while (this.segment === segment && !fs.existsSync(segment.historyFile) && performance.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, 10));
      }
    }
    return this.readSnapshot();
  }

  private readSnapshot(): ComputerHistorySnapshot {
    const snapshotAt = new Date();
    const historyEntries = this.readMarkdownDirectory(this.historyDirectory);
    const currentId = this.segment ? `${this.segment.id}-10min-summary` : null;
    const standingCurrent = historyEntries.find((entry) => entry.id === currentId);
    const currentRaw = (!standingCurrent || !isNarrated(standingCurrent.markdown)) ? this.currentRawHistory() : null;
    const skillIdsByHistory = this.readSkillLinks();
    return {
      memorySync: this.memoryAdapter.status(),
      observation: {
        state: this.observationState === "running" && this.eventCaptureIntent ? this.eventCaptureIntent : this.observationState,
        startedAt: this.observationStartedAt,
        segmentId: this.segment?.id ?? null,
        segmentStartedAt: this.segment?.startedAt ?? null,
        error: this.observationError,
        narrationError: this.narrationError,
        narrationErrorCategory: this.narrationErrorCategory,
        retentionDeferred: this.retentionDeferred,
        modelSource: this.modelSource,
        ...(this.permissions ? { permissions: this.permissions } : {}),
        captureHealth: this.captureHealth(),
      },
      histories: [
        ...historyEntries.flatMap((entry): Omit<ComputerHistoryEntry, "eventStreamPath">[] => {
          const sourceType = readSourceType(entry.markdown);
          const hasRawEvents = this.segmentDirectoryFor(entry.id) !== null;
          const skillMemoryIds = skillIdsByHistory[entry.id] ?? [];
          const sourceId = evidenceSourceId(entry.id, entry.markdown);
          const memoryId = this.memoryAdapter.memoryIdFor(sourceId);
          const machine = isMachineSummary(sourceType);
          const hasStage = machine && fs.existsSync(entry.filePath + ".staging");
          // Most rows can reuse the parsed file digest on each desktop poll.
          // A placeholder or a stage can refer to evidence outside that file.
          const externalInput = hasStage || (sourceType === "captured" && entry.markdown.includes("（尚未生成）"));
          const evidence = externalInput ? this.evidenceEntry(entry) : entry;
          const revision = externalInput ? evidence.revision : this.memoryAdapter.evidenceRevision(sourceId, entry.revision, entry.sourceDigest);
          const raw = sourceType === "captured" ? this.eventStreamPathFor(entry.id) : null;
          const bytes = readFrontmatterValue(evidence.markdown, "summary_input_bytes");
          const stat = raw ? fs.statSync(raw, { throwIfNoEntry: false }) : undefined;
          const checkpoint = stat && bytes !== null ? this.readRetentionCheckpoint(entry.id) : null;
          const changed = !!stat && bytes !== null && (Number(bytes) !== stat.size
            || (!!checkpoint && checkpoint.rawMtimeMs !== stat.mtimeMs && !this.evidenceStillCurrent(evidence)));
          const materialized = readFrontmatterValue(entry.markdown, "evidence_revision");
          const relinked = !!memoryId && !!materialized && readFrontmatterValue(entry.markdown, "l1_memory_id") !== memoryId;
          const stale = !!materialized && (entry.id === currentId || changed || revision !== materialized || relinked);
          const skipped = machine && entry.id !== currentId && !changed && this.memoryAdapter.isSkipped(sourceId, revision);
          if (machine && !isNarrated(entry.markdown)) {
            if (sourceType !== "captured") return [];
            const visible = entry.id === currentId ? currentRaw !== null : this.hasStoredRawActivity(entry.id);
            if (!visible && !(skipped && capturedEvidenceBody(evidence.markdown))) return [];
          }
          const preview = stale && !externalInput ? this.evidenceEntry(entry) : evidence;
          const { revision: _revision, sourceDigest: _digest, ...stored } = entry;
          // The first local L1 format had no input digest or linked ID. Keep
          // its readable prose while synchronization verifies the current revision.
          const legacyDisplay = !!materialized && !readFrontmatterValue(entry.markdown, "l1_evidence_hash")
            && entry.id !== currentId && !changed && !hasStage;
          const pending = machine && (stale || entry.id === currentId || changed || this.storedSummaryIsPending(entry, revision));
          return [{ ...stored, skillMemoryIds, ...(memoryId ? { memoryId } : {}),
            ...(machine ? { summaryStatus: skipped ? "skipped" as const : pending ? "pending" as const : "ready" as const } : {}),
            ...(stale && !legacyDisplay ? { title: preview.title, description: preview.description } : {}),
            sourceType, replayPlan: replayPlanFor(entry, sourceType, hasRawEvents) }];
        }),
        ...(currentRaw && !standingCurrent ? [currentRaw.history] : []),
      ]
        // Hide partial accounts left by the former incremental implementation.
        // They remain on disk so the closed-window pass can safely replace or
        // retain them, but they are not final history while the window is open.
        .filter((entry) => {
          if (entry.summaryWindow !== "6h") return true;
          const windowStart = instantFromId(entry.id);
          return windowStart !== null && isSixHourWindowClosed(windowStart, snapshotAt);
        })
        .filter((entry) => !isCodexSkysightCopy(entry.id))
        .map((entry) => ({
          ...entry,
          pinned: this.isPinned(entry.id),
          eventStreamPath: this.eventStreamPathFor(entry.id),
        })),
      // Pick the fields explicitly rather than spreading the directory entry: a
      // workflow is not a summary, and spreading leaked summary-only fields
      // into it the moment the reader grew new ones.
      workflows: this.readMarkdownDirectory(this.workflowDirectory).map((entry) => ({
        id: entry.id,
        title: entry.title,
        createdAt: entry.createdAt,
        markdown: entry.markdown,
        filePath: entry.filePath,
        sourceHistoryId: nullableFrontmatterValue(entry.markdown, "source_history_id"),
      })),
      ...(isPersonalWeChatHistorySupported() ? { wechat: this.weChatStatus() } : {}),
      privacy: {
        screenshots: false,
        audio: false,
        rawRetentionHours: 48,
        markdownDirectory: this.historyDirectory,
        eventStreamDirectory: this.segmentsDirectory,
      },
    };
  }

  /** Called by the optional Memory adapter only after a Skill ID is persisted. */
  setHistorySkillLinks(historyId: string, skillIds: string[]): ComputerHistorySnapshot {
    const history = this.readMarkdownDirectory(this.historyDirectory).find((entry) => entry.id === historyId);
    if (!history) throw new ComputerHistoryApiError(404, "history not found");
    if (!Array.isArray(skillIds) || skillIds.length > 20 || skillIds.some((id) => !validSkillMemoryId(id))) {
      throw new ComputerHistoryApiError(400, "invalid memory Skill IDs");
    }
    const links = this.readSkillLinks();
    const unique = [...new Set(skillIds)];
    if (unique.length) links[historyId] = unique;
    else delete links[historyId];
    fs.mkdirSync(this.historyDirectory, { recursive: true });
    atomicWriteText(this.skillLinksFile, JSON.stringify(links));
    return this.snapshot();
  }

  private get skillLinksFile(): string {
    return path.join(this.historyDirectory, "skill-links.json");
  }

  private readSkillLinks(): Record<string, string[]> {
    try {
      if (fs.statSync(this.skillLinksFile).size > 1024 * 1024) return {};
      const parsed: unknown = JSON.parse(fs.readFileSync(this.skillLinksFile, "utf8"));
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
      const result: Record<string, string[]> = Object.create(null);
      for (const [historyId, ids] of Object.entries(parsed)) {
        if (!Array.isArray(ids)) continue;
        const valid = [...new Set(ids.filter(validSkillMemoryId))].slice(0, 20);
        if (valid.length) result[historyId] = valid;
      }
      return result;
    } catch {
      return {};
    }
  }

  importMarkdown(input: { title?: string; markdown: string; sourceType?: ComputerHistorySourceType }): ComputerHistorySnapshot {
    const markdown = input.markdown.trim();
    if (!markdown) throw new ComputerHistoryApiError(400, "markdown is required");
    if (Buffer.byteLength(markdown, "utf8") > MAX_MARKDOWN_BYTES) {
      throw new ComputerHistoryApiError(413, "markdown is too large");
    }
    const sourceType = input.sourceType === "demo_fixture" ? "demo_fixture" : "imported";
    const title = cleanTitle(input.title || readFrontmatterValue(markdown, "title") || "Imported Computer History");
    const id = `${timestampForPath()}-${slug(title)}`;
    const normalized = ensureHistoryFrontmatter(markdown, { title, sourceType });
    fs.mkdirSync(this.historyDirectory, { recursive: true });
    fs.writeFileSync(path.join(this.historyDirectory, `${id}.md`), normalized, { encoding: "utf8", flag: "wx" });
    return this.snapshot();
  }

  private segmentId(at: Date): string {
    // Align segment ids to the ten-minute grid so their names sort and group
    // the same way Codex's do, and so the rollup can parse them back.
    return alignedId(at, SEGMENT_DURATION_MS);
  }

  private openSegment(watchFirstActivity = true): SegmentState {
    const now = new Date();
    const id = this.segmentId(now);
    const directory = path.join(this.segmentsDirectory, id);
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    fs.chmodSync(directory, 0o700);
    fs.mkdirSync(this.historyDirectory, { recursive: true, mode: 0o700 });
    fs.chmodSync(this.historyDirectory, 0o700);
    fs.mkdirSync(this.workflowDirectory, { recursive: true });
    const eventsFile = path.join(directory, "events.jsonl");
    const metadataFile = path.join(directory, "metadata.json");
    const priorMetadata = readText(metadataFile);
    let startedAt = now.toISOString();
    try {
      const previous = JSON.parse(priorMetadata ?? "{}");
      if (typeof previous.startedAt === "string"
        && this.segmentId(new Date(previous.startedAt)) === id) startedAt = previous.startedAt;
    } catch { /* A missing or invalid older timestamp does not prevent recording. */ }
    const historyFile = path.join(this.historyDirectory, `${id}-10min-summary.md`);
    const historyId = id + "-10min-summary";
    const standing = readText(historyFile) ?? readText(historyFile + ".staging");
    let sourceId = recordingSourceId(historyId, metadataFile);
    if (!sourceId) {
      const existing = standing !== null || priorMetadata !== null || fs.existsSync(eventsFile);
      sourceId = existing ? evidenceSourceId(historyId, standing ?? "") : this.memoryAdapter.newSourceId(historyId);
    }
    // A complete stage may be the only durable copy of the previous revision.
    // Reopening hides its L1 immediately; normal finalization writes the next revision.
    fs.writeFileSync(
      metadataFile,
      `${JSON.stringify({ id, startedAt, eventsPath: eventsFile, state: "open", memorySourceRecordId: sourceId }, null, 2)}\n`,
      { encoding: "utf8", mode: 0o600 },
    );
    const segment: SegmentState = {
      child: null,
      id,
      directory,
      startedAt,
      eventsFile,
      metadataFile,
      historyFile,
      output: "",
      stoppedByUser: false,
    };
    if (watchFirstActivity) this.watchFirstActivity(segment);
    return segment;
  }

  private watchFirstActivity(segment: SegmentState): void {
    const { historyFile, eventsFile } = segment;
    // The Markdown button must have a file from the first real activity, even
    // before the minute timer. Prepare it on recorder output, outside UI reads.
    this.stopWatchingFirstActivity?.();
    this.stopWatchingFirstActivity = undefined;
    if (!fs.existsSync(historyFile)) {
      const prepare = () => {
        // During continuous rotation the new file can receive activity before
        // the native writer acknowledges the switch to this segment.
        if (this.segment !== segment) return;
        if (!fs.existsSync(historyFile)) {
          if (!segmentHasActivity(eventsFile)) return;
          this.writeLiveSummary(segment);
        }
        fs.unwatchFile(eventsFile, prepare);
        if (this.stopWatchingFirstActivity === stop) this.stopWatchingFirstActivity = undefined;
      };
      const stop = () => fs.unwatchFile(eventsFile, prepare);
      this.stopWatchingFirstActivity = stop;
      fs.watchFile(eventsFile, { interval: 100, persistent: false }, prepare);
      queueMicrotask(prepare);
    }
  }

  private spawnRecorder(segment: SegmentState): void {
    const recorder = this.recorderScript;
    if (!fs.existsSync(recorder)) throw new ComputerHistoryApiError(503, "recorder script is unavailable");
    segment.recorderStartedAtByte = fs.existsSync(segment.eventsFile) ? fs.statSync(segment.eventsFile).size : 0;
    segment.stoppedByUser = false;
    segment.output = "";
    const child = startEventWriter(recorder, [
      "--title", `Computer History ${segment.id}`,
      "--out", segment.eventsFile,
      "--no-screenshots",
      "--capture-search-text",
      "--capture-text",
      // The recorder evaluates the policy per event, because the website axis
      // depends on the URL each event carries.
      "--observation-settings", this.observationSettings.filePath,
      // Windows requires native window proof; filtered extension focus adds a
      // corroboration/veto rather than granting permission to unknown windows.
      ...(process.platform === "win32" ? ["--browser-authority", this.browserAuthorityPath] : []),
    ], { continuousOutput: true, recipient: { kind: "history", since: Date.now(), permits: (subject, consentId, occurredAt) => {
      const consent = this.weChatConsent.read();
      return this.backgroundHistoryRunning && !this.weChatDiskIssue && consent.enabled && consent.consentId === consentId && occurredAt > Date.parse(consent.consentedAt ?? "")
        && evaluateObservation(readRecorderPolicy(this.observationSettings.filePath, occurredAt), { ...subject, weChatChatAccess: true }).observe;
    } } });
    segment.child = child;
    this.recorderSegments.set(child, segment);
    // A failed write reports via both its callback and the stream's error
    // event. The former may finish the request before the latter is emitted.
    child.stdin.on("error", () => { /* Pending writes handle their own error. */ });
    this.captureObserverStartedAt = Date.now();
    this.captureLastHeartbeatAt = null;
    // A normal segment rotation preserves a continuously healthy observer's
    // stability window; only a disconnect or user transition starts it over.
    this.recorderStableSince ??= Date.now();
    this.recorderChildren.add(child);
    child.once("exit", () => this.recorderChildren.delete(child));

    const append = (chunk: Buffer) => {
      if (this.segment?.child !== child) return;
      this.segment.output = appendLog(this.segment.output, chunk.toString("utf8"));
    };
    let healthBuffer = "";
    let discardHealthLine = false;
    const healthGeneration = this.captureHealthGeneration;
    child.stdout.on("data", (chunk: Buffer) => {
      const finalEventOnly = this.segment?.child !== child;
      if (healthGeneration !== this.captureHealthGeneration || (this.segment !== this.recorderSegments.get(child) && this.observationState === "running")
        || (finalEventOnly && !this.captureHealthDrainingChildren.has(child))) return;
      // Bound incomplete/untrusted stdout lines. No rejected payload is logged
      // or copied to health state, where observed text or credentials could leak.
      for (const piece of chunk.toString("utf8").split(/(?<=\n)/u)) {
        if (!discardHealthLine) healthBuffer += piece;
        if (healthBuffer.length > 4_096) { healthBuffer = ""; discardHealthLine = true; }
        if (piece.endsWith("\n")) {
          if (!discardHealthLine) {
            const line = healthBuffer.trimEnd();
            if (line === CONTINUOUS_RECORDER_CAPABILITY) this.continuousRecorderChildren.add(child);
            else if (line.startsWith(RECORDER_HEALTH_PREFIX)) this.ingestRecorderHealthLine(line, finalEventOnly);
            else append(Buffer.from(healthBuffer));
          }
          healthBuffer = "";
          discardHealthLine = false;
        }
      }
    });
    child.stderr.on("data", append);
    child.once("error", (error) => {
      if (!child.pid) this.recorderChildren.delete(child);
      if (this.segment?.child !== child) return;
      this.failObservation(error.message);
    });
    child.once("exit", (code) => {
      const segment = this.recorderSegments.get(child)!;
      // A hotkey can close the writer in its new file while the parent still awaits a durable ACK.
      const target = this.checkpointTargets.get(child);
      const targetStop = target && recorderUserStopReason(target.eventsFile, target.recorderStartedAtByte!);
      const stopReason = targetStop || recorderUserStopReason(segment.eventsFile, segment.recorderStartedAtByte ?? 0);
      const reason = code === 0 ? stopReason : null;
      // Preserve an explicit stop even when an overlapping pause/rotation has
      // already detached this child. Its own SIGTERM produces user_interrupt,
      // which must continue to mean the API transition rather than a hotkey.
      if (reason === "stop_hotkey" || reason === "user_stop") segment.stoppedByUser = true;
      if (this.segment?.child !== child) return;
      // Pausing, rotating and stopping all detach the child first, so reaching
      // here means the recorder exited independently of an API transition.
      if (this.observationState !== "running") return;
      if (reason) {
        if (target && targetStop) this.finalizeSegment(target);
        segment.child = null;
        // Use the same transition as the API: it closes the window once and
        // prepares narration without waiting for the model. A previous run's
        // stop marker cannot authorize this exit in a reused time bucket.
        void this.stopObservation().catch((error) => {
          if (this.segment === segment) this.failObservation(error instanceof Error ? error.message : String(error));
        });
        return;
      }
      this.clearLiveSummaryTimer();
      this.clearRotationTimer();
      this.clearWeChatPolling();
      const markerRepairFailed = !!target && code === RECORDER_MARKER_REPAIR_EXIT;
      // Exit can precede the last stderr chunk. Keep capture health in
      // reconnecting until close (or the drain limit) gives us a diagnosis.
      // A user transition can cancel this wait immediately: the writer exited,
      // so Stop/Pause need not wait for an inherited stdout/stderr descriptor.
      const version = this.recorderReconnectVersion;
      let drainTimer: ReturnType<typeof setTimeout> | null = null;
      const cancel = () => {
        if (drainTimer) clearTimeout(drainTimer);
        child.removeListener("close", complete);
        if (this.recorderExitDrain?.child === child) this.recorderExitDrain = null;
      };
      const complete = () => {
        cancel();
        if (version !== this.recorderReconnectVersion || this.shuttingDown || this.segment?.child !== child) return;
        const completeMessage = segment.output.trim() || `recorder exited with code ${code}`;
        const retryable = markerRepairFailed
          ? !computerHistoryPermissionError(completeMessage)
          : isRetryableHistoryConnectionFailure(completeMessage);
        if (!stopReason && retryable) {
          this.scheduleRecorderReconnect(segment, completeMessage);
        } else {
          if (stopReason) this.saveRecordingIntent("stopped");
          this.failObservation(completeMessage);
        }
      };
      this.recorderExitDrain = { child, cancel };
      child.once("close", complete);
      drainTimer = setTimeout(complete, RECORDER_EXIT_DRAIN_MS);
    });
  }

  private resetCaptureHealth(): void {
    ++this.captureHealthGeneration;
    this.captureObserverStartedAt = null;
    this.captureLastEventAt = null;
    this.captureLastHeartbeatAt = null;
    this.captureHeartbeatSupported = false;
    this.captureIssues.clear();
    this.captureObserverReadyAt = 0;
    this.captureSnapshotReadyAt = 0;
    this.captureInputReadyAt = 0;
  }

  private ingestRecorderHealthLine(line: string, finalEventOnly = false): void {
    if (!line.startsWith(RECORDER_HEALTH_PREFIX)) return;
    let message: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(line.slice(RECORDER_HEALTH_PREFIX.length));
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
      message = parsed as Record<string, unknown>;
    } catch { return; }
    const { timestamp, code, count } = message;
    if (finalEventOnly && code !== "event_recorded") return;
    if (typeof timestamp !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/u.test(timestamp)
      || typeof code !== "string") return;
    const at = Date.parse(timestamp);
    if (!Number.isFinite(at) || at > Date.now() + 5_000
      || (this.captureObserverStartedAt !== null && at < this.captureObserverStartedAt - 5_000)) return;
    const normalized = new Date(at).toISOString();
    if (code === "heartbeat") {
      this.captureHeartbeatSupported = true;
      if (!this.captureLastHeartbeatAt || at >= Date.parse(this.captureLastHeartbeatAt)) this.captureLastHeartbeatAt = normalized;
    } else if (code === "event_recorded") {
      if (!this.captureLastEventAt || at >= Date.parse(this.captureLastEventAt)) this.captureLastEventAt = normalized;
    } else if (code === "ax_snapshot_ready") {
      // Only the consumer emits this after a complete authorized tree reaches
      // disk (or matches its persisted baseline). Input and heartbeat signals
      // say nothing about whether window contents can be read.
      this.captureSnapshotReadyAt = Math.max(this.captureSnapshotReadyAt, at);
      const previous = this.captureIssues.get("ax_snapshot_failed");
      if (previous && at >= previous.lastAt) previous.active = false;
    } else if (code === "input_monitoring_ready") {
      this.captureInputReadyAt = Math.max(this.captureInputReadyAt, at);
      const previous = this.captureIssues.get("input_monitoring_unavailable");
      if (previous && at >= previous.lastAt) previous.active = false;
    } else if (code === "observer_ready") {
      this.captureHeartbeatSupported = true;
      this.captureObserverReadyAt = Math.max(this.captureObserverReadyAt, at);
      if (!this.captureLastHeartbeatAt || at >= Date.parse(this.captureLastHeartbeatAt)) this.captureLastHeartbeatAt = normalized;
      for (const issue of ["observer_unavailable", "observer_notifications_unavailable"]) {
        const previous = this.captureIssues.get(issue);
        if (previous && at >= previous.lastAt) previous.active = false;
      }
    } else if (CAPTURE_ISSUE_CODES.has(code)) {
      if (count !== undefined && (!Number.isSafeInteger(count) || (count as number) < 1)) return;
      const increment = typeof count === "number" ? count : 1;
      this.captureDiagnosticTotals.set(code, Math.min(Number.MAX_SAFE_INTEGER,
        (this.captureDiagnosticTotals.get(code) ?? 0) + increment));
      this.captureCoverageGaps.add(code, at);
      const previous = this.captureIssues.get(code);
      const readyAt = code === "input_monitoring_unavailable" ? this.captureInputReadyAt
        : code === "ax_snapshot_failed" ? this.captureSnapshotReadyAt
        : code === "observer_unavailable" || code === "observer_notifications_unavailable" ? this.captureObserverReadyAt : 0;
      this.captureIssues.set(code, {
        count: Math.min(Number.MAX_SAFE_INTEGER, (previous?.count ?? 0) + increment),
        lastAt: Math.max(previous?.lastAt ?? 0, at),
        active: at <= readyAt ? (previous?.active ?? false)
          : previous && at <= previous.lastAt ? previous.active : true,
      });
    }
  }

  private captureHealth(): ComputerHistoryCaptureHealth {
    const now = Date.now();
    const windows = process.platform === "win32";
    const issues: Array<{ code: string; count: number }> = [];
    let activeIssue = false;
    for (const [code, issue] of this.captureIssues) {
      if (issue.active && code !== "observer_unavailable" && code !== "observer_notifications_unavailable" && code !== "input_monitoring_unavailable" && code !== "ax_snapshot_failed"
        && now - issue.lastAt >= CAPTURE_ISSUE_RECOVERY_MS
        && this.captureLastEventAt && Date.parse(this.captureLastEventAt) > issue.lastAt
        && ((windows && !this.captureHeartbeatSupported)
          || (this.captureLastHeartbeatAt && Date.parse(this.captureLastHeartbeatAt) > issue.lastAt))) {
        issue.active = false;
      }
      activeIssue ||= issue.active;
      if (issue.active) issues.push({ code, count: issue.count });
    }
    const reconnecting = this.observationState === "running"
      && (this.recorderReconnectTimer !== null || this.recorderExitDrain !== null || !this.segment?.child);
    const expectsHeartbeat = !windows || this.captureHeartbeatSupported;
    const heartbeatMissing = expectsHeartbeat && this.observationState === "running" && !reconnecting
      && this.captureObserverStartedAt !== null
      && now - (this.captureLastHeartbeatAt ? Date.parse(this.captureLastHeartbeatAt) : this.captureObserverStartedAt) > CAPTURE_HEARTBEAT_TIMEOUT_MS;
    if (heartbeatMissing) issues.push({ code: "heartbeat_missing", count: 1 });
    const status: ComputerHistoryCaptureHealth["status"] = this.observationState === "failed" ? "degraded"
      : this.observationState !== "running" ? "inactive"
      : reconnecting ? "reconnecting"
      : activeIssue || heartbeatMissing ? "degraded"
      : (expectsHeartbeat ? !this.captureLastHeartbeatAt : !this.captureLastEventAt) ? "starting"
      : "healthy";
    return { status, lastEventAt: this.captureLastEventAt, lastHeartbeatAt: this.captureLastHeartbeatAt,
      issues: status === "inactive" ? [] : issues,
      diagnosticTotals: Array.from(this.captureDiagnosticTotals, ([code, count]) => ({ code, count })),
      limitations: [windows ? "foreground_events_and_accessibility_only" : "foreground_accessibility_only",
        "screenshots_and_audio_not_recorded"] };
  }

  private cancelRecorderReconnect(): void {
    ++this.recorderReconnectVersion;
    if (this.recorderReconnectTimer) clearTimeout(this.recorderReconnectTimer);
    this.recorderReconnectTimer = null;
    this.recorderStableSince = null;
    this.recorderExitDrain?.cancel();
  }

  private scheduleRecorderReconnect(segment: SegmentState, message: string): void {
    if (this.recorderStableSince !== null && Date.now() - this.recorderStableSince >= RECORDER_RECONNECT_STABLE_MS) {
      this.recorderReconnectAttempts = 0;
    }
    this.recorderStableSince = null;
    const delay = RECORDER_RECONNECT_DELAYS_MS[this.recorderReconnectAttempts];
    if (delay === undefined) {
      console.warn("[Computer History] Native event stream reconnect attempts exhausted:", message);
      this.failObservation(`Computer History recording disconnected after ${RECORDER_RECONNECT_DELAYS_MS.length} reconnect attempts`);
      return;
    }
    ++this.recorderReconnectAttempts;
    segment.child = null;
    // Running is the user's retained intent during a short socket outage.
    // Only the recorder restarts; explicit Stop/Pause and consent checks win.
    this.observationState = "running";
    this.observationError = null;
    const version = ++this.recorderReconnectVersion;
    this.recorderReconnectTimer = setTimeout(() => {
      this.recorderReconnectTimer = null;
      void this.reconnectRecorder(segment, version).catch((error) => {
        if (version !== this.recorderReconnectVersion || this.shuttingDown) return;
        this.failObservation(error instanceof Error ? error.message : String(error));
      });
    }, delay);
  }

  private async reconnectRecorder(previous: SegmentState, version: number): Promise<void> {
    const current = () => version === this.recorderReconnectVersion && !this.shuttingDown
      && this.observationState === "running" && this.segment === previous && !previous.child;
    if (!current()) return;
    let permissions: HistoryPermissions;
    try {
      permissions = await this.checkPermissions({ cache: false });
    } catch (error) {
      if (!current()) return;
      const message = error instanceof Error ? error.message : String(error);
      if (!isRetryableHistoryConnectionFailure(message)) throw error;
      // Replacement permission probes spend the same reconnect budget as recorder exits.
      this.scheduleRecorderReconnect(previous, message);
      return;
    }
    if (!current()) return;
    this.permissions = permissions;
    if (!permissions.supported) throw new ComputerHistoryApiError(400, "Computer History recording requires macOS or Windows 11");
    if (!permissions.accessibility) {
      void this.finalizeSegment(previous);
      this.completeObservationStop();
      return;
    }
    this.ensureObservationSettings();
    this.assertObservesSomething();
    if (previous.id !== this.segmentId(new Date())) {
      this.finalizeSegment(previous);
      this.segment = null;
      this.segment = this.openSegment();
    }
    this.spawnRecorder(this.segment!);
    this.startLiveSummaryTimer();
    this.startRotationTimer();
    this.startWeChatPolling();
  }

  private failObservation(message: string): void {
    const permission = computerHistoryPermissionError(message);
    this.cancelRecorderReconnect();
    this.clearLiveSummaryTimer();
    this.clearRotationTimer();
    this.clearWeChatPolling();
    const segment = this.segment;
    if (segment) {
      const child = segment.child;
      segment.child = null;
      const finalize = () => {
        // Finalization writes the closed evidence before its first await. A
        // fresh same-bucket open then invalidates any pending model response.
        this.finalizeSegment(segment);
        if (this.segment === segment) this.segment = null;
      };
      if (child?.pid && child.exitCode === null && child.signalCode === null) {
        void this.trackRecorderTransition(async () => {
          await this.stopRecorderChild(child);
          finalize();
        });
      } else {
        finalize();
      }
    }
    if (permission === "accessibility" || permission === "inputMonitoring") {
      // Permission can be revoked between preflight and the event tap startup.
      this.permissions = { supported: true, accessibility: !message.includes("Accessibility"), inputMonitoring: !message.includes("Input Monitoring") };
      this.observationError = null;
      this.completeObservationStop();
    } else {
      this.observationError = message;
      this.observationState = "failed";
      this.browserAuthoritySuspended = true;
      this.clearBrowserAuthority();
    }
  }

  private clearRotationTimer(): void {
    if (this.rotationTimer) clearTimeout(this.rotationTimer);
    this.rotationTimer = null;
  }

  private startRotationTimer(delay = SEGMENT_DURATION_MS - Date.now() % SEGMENT_DURATION_MS): void {
    this.clearRotationTimer();
    this.rotationTimer = setTimeout(() => {
      this.rotationTimer = null;
      if (this.observationState !== "running") return;
      this.rotateSegment();
    }, delay);
  }

  private trackRecorderTransition(operation: () => Promise<void>, kind: "rotation" | "exclusive" = "exclusive"): Promise<void> {
    const pending = operation().finally(() => {
      if (this.recorderTransition === pending) this.recorderTransition = null;
    });
    this.recorderTransitionKind = kind;
    this.recorderTransition = pending;
    return pending;
  }

  private stopRecorderChild(child: ChildProcessWithoutNullStreams): Promise<void> {
    const pending = this.recorderExits.get(child);
    if (pending) return pending;
    // Failed spawn has no process to signal and emits error/close, not exit.
    if (!child.pid) {
      this.recorderChildren.delete(child);
      return Promise.resolve();
    }
    // Install the exit listener before signalling, including for test doubles
    // and a child that exits immediately in its signal handler.
    const exited = waitForExit(child, 8_000).then(() => {
      this.recorderChildren.delete(child);
    }).finally(() => this.recorderExits.delete(child));
    this.recorderExits.set(child, exited);
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
    return exited;
  }

  private async detachRecorder(segment: SegmentState): Promise<void> {
    const child = segment.child;
    if (!child) return;
    segment.child = null;
    this.captureHealthDrainingChildren.add(child);
    // Process exit can precede the final stdout chunk. Do not delay the stop
    // transition, but accept this run's final written-event timestamp until
    // stdio closes, with a bound for inherited descriptors that stay open.
    let closed = false;
    let drainTimer: ReturnType<typeof setTimeout> | null = null;
    const finishDrain = () => {
      closed = true;
      if (drainTimer) clearTimeout(drainTimer);
      child.removeListener("close", finishDrain);
      this.captureHealthDrainingChildren.delete(child);
    };
    child.once("close", finishDrain);
    try {
      await this.stopRecorderChild(child);
      if (!closed) {
        drainTimer = setTimeout(finishDrain, RECORDER_EXIT_DRAIN_MS);
        drainTimer.unref?.();
      }
    } catch (error) {
      finishDrain();
      throw error;
    }
  }

  private finalizeSegment(segment: SegmentState): void {
    if (!segmentHasActivity(segment.eventsFile)) return;
    const destination = isSummaryWritten(segment.historyFile) ? segment.historyFile + ".staging" : segment.historyFile;
    const error = this.writeSegmentSummary(segment, destination, true);
    if (error) { this.observationError = error; return; }
    const at = instantFromId(segment.id);
    if (at && isSixHourWindowClosed(sixHourWindowStart(at))) {
      this.writeRollupFor(sixHourWindowStart(at), this.storedTenMinuteSummaries(segment.historyFile));
    }
    this.memoryAdapter.schedule();
  }

  private preservesRollupCoverage(destination: string, candidate: string): boolean {
    const id = path.basename(destination, ".md");
    const standing = readText(destination);
    if (!standing || !id.endsWith("-6h-summary")) return true;
    const proposed = new Set(rollupCoveredHistoryIds(candidate, id));
    return rollupCoveredHistoryIds(sourceMarkdown(standing), id).every((source) => proposed.has(source));
  }

  private storedTenMinuteSummaries(finalizedFile?: string): SummaryInput[] {
    return this.readMarkdownDirectory(this.historyDirectory)
      .filter((entry) => canonicalSegmentId(entry.id) !== null && (entry.filePath !== this.segment?.historyFile || entry.filePath === finalizedFile))
      .map(entry => this.evidenceEntry(entry))
      .filter(entry => this.isClosedHistoryEntry(entry) && capturedEvidenceBody(entry.markdown))
      .map(entry => ({ name: `${entry.id}.md`, revision: entry.revision,
        // status-less, expired legacy captures have already passed the same
        // closure check as uploads. Normalize only the rollup builder's input.
        markdown: readFrontmatterValue(entry.markdown, "status") ? entry.markdown
          : entry.markdown.replace(/^---\r?\n/u, "---\nstatus: completed\n") }));
  }

  /** One preparation per eligible local window, including already-ready history. */
  private prepareRollups(): string[] {
    const summaries = this.storedTenMinuteSummaries();
    const windows = new Map<number, Date>();
    for (const summary of summaries) {
      if (!isCompletedCapturedSummary(summary)) continue;
      const start = sixHourWindowStart(instantFromId(summary.name)!);
      windows.set(start.getTime(), start);
    }
    return [...windows.values()].sort((left, right) => left.getTime() - right.getTime())
      .map((start) => this.writeRollupFor(start, summaries))
      .filter((file): file is string => file !== null);
  }

  /** Persist the exact parent set used by Memory for a closed window. */
  private writeRollupFor(windowStart: Date, summaries = this.storedTenMinuteSummaries()): string | null {
    // Ten-minute summaries provide the live view while this window is open.
    // Preparing a partial rollup here used to trigger up to 36 model rewrites
    // for one final account and made its meaning change every ten minutes.
    if (!isSixHourWindowClosed(windowStart)) return null;
    const rollup = buildSixHourSummary(summaries, windowStart);
    if (!rollup) return null;
    const rollupFile = path.join(this.historyDirectory, rollup.fileName);
    // A user-deleted rollup is different from one an older version forgot to
    // build. Its sources remain readable without recreating the deleted item.
    if (fs.existsSync(`${rollupFile}.deleted`)) return null;
    if (!this.preservesRollupCoverage(rollupFile, rollup.markdown)) return null;
    const sources = new Map(summaries.map(input => [input.name, evidenceSourceId(input.name.slice(0, -3), input.markdown)]));
    const parents = rollup.citedSummaries.map(name => sources.get(name)!);
    const revisions = new Map(summaries.map(input => [input.name, input.revision]));
    const parentHash = hashText(JSON.stringify(rollup.citedSummaries.map(name => [sources.get(name) + ".md", revisions.get(name)])));
    // Recognize existing rollups by the original content digest. New rollups
    // additionally track parent revisions, including changes outside the excerpt.
    const inputHash = hashText(rollup.markdown);
    const standing = readText(rollupFile);
    const staged = `${rollupFile}.staging`;
    const pending = readText(staged);
    const matchesInput = (markdown: string, file: string) => (
      readFrontmatterValue(markdown, "summary_input_hash") === inputHash
      && (readFrontmatterValue(markdown, "parent_revision_hash")
        ? readFrontmatterValue(markdown, "parent_revision_hash") === parentHash
        : rollup.citedSummaries.every(name => (revisions.get(name) ?? "") <=
          (readFrontmatterValue(markdown, "evidence_revision") ?? fs.statSync(file).mtime.toISOString())))
      && JSON.stringify(rollupCoveredHistoryIds(markdown, rollup.id + "-6h-summary")) === JSON.stringify(rollup.coveredHistoryIds)
    );
    const standingTime = fs.statSync(rollupFile, { throwIfNoEntry: false })?.mtimeMs ?? 0;
    // A newer, complete stage can be the last record of a parent whose file
    // has expired. Keep its membership until a replacement covers it too.
    if (pending && this.isClosedEvidence(rollupFile, pending) && fs.statSync(staged).mtimeMs >= standingTime
      && rollupCoveredHistoryIds(pending, rollup.fileName).some(id => !rollup.coveredHistoryIds.includes(id))) return null;
    const sameLegacyCoverage = standing && isNarrated(standing) && !readFrontmatterValue(standing, "summary_input_hash")
      && JSON.stringify(rollupCoveredHistoryIds(standing, rollup.fileName)) === JSON.stringify(rollup.coveredHistoryIds)
      && rollup.coveredHistoryIds.every(id => {
        const sourceFile = path.join(this.historyDirectory, id + ".md");
        return !fs.existsSync(sourceFile + ".staging") && Date.parse(revisions.get(id + ".md") ?? "") <= (Date.parse(readFrontmatterValue(standing, "evidence_revision") ?? "") || Math.round(standingTime));
      });
    if (standing && (matchesInput(standing, rollupFile) || sameLegacyCoverage)) {
      // A completed account wins over any abandoned replacement. Otherwise a
      // staging path queued earlier in the pass could overwrite current prose
      // with older membership even though this preparation needs no new work.
      if (pending !== null) {
        fs.rmSync(staged, { force: true });
      }
      return null;
    }
    if (pending && matchesInput(pending, staged)) return staged;
    const destination = standing && isNarrated(standing) ? staged : rollupFile;
    const id = rollup.fileName.slice(0, -3);
    const previous = standing ?? pending;
    const sourceId = previous !== null ? evidenceSourceId(id, previous) : this.memoryAdapter.newSourceId(id);
    const identities = sourceIdentityHeader(id, sourceId) + (parents.some((parent, index) => parent !== rollup.coveredHistoryIds[index])
      ? `memory_parent_source_ids: ${parents.join(",")}\n` : "");
    const markdown = rollup.markdown.replace(/^---\n/u, `---\n${identities}summary_input_hash: ${inputHash}\nparent_revision_hash: ${parentHash}\n`);
    if (readText(destination) !== markdown) {
      writeEvidenceMarkdown(destination, markdown);
    }
    return destination;
  }

  /**
   * Replaces six-hour summaries cut on the old epoch-aligned windows.
   *
   * Keep written accounts until ready replacements demonstrably cover their
   * cited sources. Removing them before narration lost the only readable copy
   * when the model was unavailable or the old source files no longer existed.
   */
  realignRollups(): number {
    let names: string[];
    try {
      names = fs.readdirSync(this.historyDirectory);
    } catch {
      return 0;
    }
    const misaligned = [...new Set(names.map((name) => name.replace(/\.staging$/u, "")))].filter((name) => {
      if (!name.endsWith("-6h-summary.md")) return false;
      const start = instantFromId(name);
      return start !== null && !isLocalSixHourWindow(start);
    });
    let removed = 0;
    for (const name of misaligned) {
      const file = path.join(this.historyDirectory, name);
      const standing = readText(file);
      if (!standing || (!isNarrated(standing) && !rollupCoveredHistoryIds(standing, name).length)) {
        this.removeStoredHistory(name.slice(0, -3));
        removed += 1;
      } else if (fs.existsSync(`${file}.staging`)) {
        fs.rmSync(`${file}.staging`, { force: true });
      }
    }
    this.prepareRollups();
    return removed + this.removeSupersededRollups();
  }

  private removeSupersededRollups(): number {
    const rollups = this.readMarkdownDirectory(this.historyDirectory)
      .filter((entry) => entry.summaryWindow === "6h" && (isNarrated(entry.markdown)));
    const replaced = new Set(rollups.filter((entry) => {
      const at = instantFromId(entry.id);
      return at && isLocalSixHourWindow(at);
    }).flatMap((entry) => entry.coveredHistoryIds));
    let removed = 0;
    for (const entry of rollups) {
      const at = instantFromId(entry.id);
      if (!at || isLocalSixHourWindow(at) || !entry.coveredHistoryIds.length) continue;
      if (entry.coveredHistoryIds.every((id) => replaced.has(id))) {
        this.removeStoredHistory(entry.id);
        removed += 1;
      }
    }
    return removed;
  }

  private rotateSegment(): void {
    const previous = this.segment;
    if (!previous || this.recorderTransition || this.shuttingDown) return;
    void this.trackRecorderTransition(async () => {
      const child = previous.child;
      if (child && this.continuousRecorderChildren.has(child)) {
        if (this.segmentId(new Date()) === previous.id) {
          this.startRotationTimer();
          return;
        }
        let next: SegmentState;
        try {
          next = this.openSegment(false);
          next.recorderStartedAtByte = fs.existsSync(next.eventsFile) ? fs.statSync(next.eventsFile).size : 0;
        } catch {
          this.startRotationTimer(2_000);
          return;
        }
        this.checkpointTargets.set(child, next);
        try {
          await rotateRecorderOutput(child, { title: `Computer History ${next.id}`, eventsFile: next.eventsFile });
        } catch (error) {
          if (error instanceof RecorderRotationDeclined) {
            // The writer explicitly kept the old file. Continue collecting
            // there and retry without tearing down the native event stream.
            if (previous.child === child && this.observationState === "running" && !this.shuttingDown) {
              this.startRotationTimer(2_000);
            }
            return;
          }
          // An unconfirmed boundary may already have reached disk. Drain both
          // possible destinations before allowing another writer to use either.
          if (this.segment !== previous || previous.child !== child || child.exitCode !== null || child.signalCode !== null) return;
          await this.detachRecorder(previous);
          this.finalizeSegment(previous);
          if (previous.stoppedByUser) {
            this.finalizeSegment(next);
            this.completeObservationStop();
            return;
          }
          this.segment = next;
          this.watchFirstActivity(next);
          if (!this.shuttingDown && this.observationState === "running") {
            this.spawnRecorder(next);
            this.startRotationTimer();
          }
          return;
        } finally {
          this.checkpointTargets.delete(child);
        }
        if (this.segment !== previous || previous.child !== child) return;
        previous.child = null;
        next.child = child;
        this.recorderSegments.set(child, next);
        this.segment = next;
        this.watchFirstActivity(next);
        this.finalizeSegment(previous);
        if (this.observationState === "running" && !this.shuttingDown) this.startRotationTimer();
        return;
      }
      await this.detachRecorder(previous);
      this.finalizeSegment(previous);
      if (previous.stoppedByUser && this.segment === previous) {
        this.completeObservationStop();
        return;
      }
      if (this.observationState !== "running" || this.shuttingDown || this.segment !== previous) return;
      const next = this.openSegment();
      this.segment = next;
      try {
        this.spawnRecorder(next);
        this.startRotationTimer();
      } catch (error) {
        this.failObservation(error instanceof Error ? error.message : String(error));
      }
    }, "rotation").catch((error) => this.failObservation(error instanceof Error ? error.message : String(error)));
  }

  startObservation(forEventSubscription = false, restoring = false): ComputerHistorySnapshot {
    if (!forEventSubscription) this.cancelPermissionStart();
    if (!forEventSubscription && !restoring && (this.eventCaptureIntent ?? this.observationState) === "stopped") {
      this.weChatCaptureSince = this.weChatConsent.read().enabled ? Math.ceil(Date.now() / 1000) : undefined;
    }
    if (this.eventCaptureIntent && this.observationState === "running" && !this.shuttingDown) {
      return forEventSubscription ? this.snapshot() : this.setSharedHistoryIntent("running");
    }
    this.assertNativeRecordingCompatibility();
    if (this.shuttingDown || this.recorderTransition || this.recorderExitDrain || this.observationState === "stopping") {
      throw new ComputerHistoryApiError(409, "Computer History is finishing a recorder transition");
    }
    if (this.observationState === "running") {
      throw new ComputerHistoryApiError(409, "Computer History is already running");
    }
    this.cancelRecorderReconnect();
    this.recorderReconnectAttempts = 0;
    // Resuming starts a fresh recorder but continues the same capture session.
    if (this.observationState !== "paused") this.captureDiagnosticTotals.clear();
    this.resetCaptureHealth();
    this.ensureObservationSettings();
    this.assertObservesSomething();
    this.cleanupExpiredRecordings();
    if (this.segment && this.segment.id !== this.segmentId(new Date())) {
      this.finalizeSegment(this.segment);
      this.segment = null;
    }
    const segment = this.segment ?? this.openSegment();
    this.segment = segment;
    this.observationStartedAt ??= new Date().toISOString();
    this.observationError = null;
    this.observationState = "running";
    if (!forEventSubscription && this.eventCaptureIntent) {
      // A concurrent History start supplied the recorder for the first subscriber.
      this.eventCaptureStart?.abort();
      this.eventCaptureIntent = "running";
    }
    this.browserAuthoritySuspended = false;
    this.publishBrowserAuthority?.();
    try {
      this.spawnRecorder(segment);
    } catch (error) {
      this.failObservation(error instanceof Error ? error.message : String(error));
      throw error;
    }
    this.saveRecordingIntent(this.eventCaptureIntent ?? "running");
    this.startLiveSummaryTimer();
    this.startRotationTimer();
    this.startWeChatPolling();
    return this.snapshot();
  }

  async checkPermissions({ cache = true } = {}): Promise<HistoryPermissions> {
    // Windows UI Automation needs a signed-in desktop, but no TCC-style grant.
    // The app's recording confirmation remains the explicit consent boundary.
    const status = isWindows11()
      ? { supported: true, accessibility: true, inputMonitoring: true }
      : await this.permissionReader();
    if (cache) this.permissions = status;
    return status;
  }

  async openPermission(permission: HistoryPermission, mode: "request" | "settings" = "settings"): Promise<HistoryPermissions> {
    this.permissions = isWindows11()
      ? { supported: true, accessibility: true, inputMonitoring: true }
      : await openHistoryPermission(permission, mode);
    return this.permissions;
  }

  /** Missing consent is an onboarding state, before creating any recording. */
  startObservationWithPermissions(resume = false, weChatDiskIssue?: "needed" | "error"): Promise<ComputerHistorySnapshot> {
    return this.startWithPermissionPreflight(resume, "history", weChatDiskIssue);
  }

  private async startWithPermissionPreflight(
    resume: boolean, source: "history" | "restore" | "subscription", weChatDiskIssue?: "needed" | "error",
  ): Promise<ComputerHistorySnapshot> {
    if (this.shuttingDown) return this.snapshot();
    // A first subscription also supersedes an older launch probe. Once
    // reserved, its own startup survives changes to History's intent.
    this.cancelPermissionStart();
    const request = new AbortController();
    if (source === "subscription") this.eventCaptureStart = request;
    else this.permissionStart = request;
    try {
      this.assertNativeRecordingCompatibility();
      let status: HistoryPermissions;
      try {
        status = await this.checkPermissions({ cache: false });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (request.signal.aborted || !isRetryableHistoryConnectionFailure(message)) throw error;
        await timers.setTimeout(PERMISSION_START_RETRY_MS, undefined, { signal: request.signal });
        if (request.signal.aborted) return this.snapshot();
        status = await this.checkPermissions({ cache: false });
      }
      // An explicit Stop can be finalizing the paused segment while a
      // subscriber is bootstrapping. Start its new writer after that boundary.
      if (source === "subscription" && this.recorderTransition) await this.recorderTransition;
      if (request.signal.aborted) return this.snapshot();
      if (source !== "subscription") this.permissions = status;
      if (!status.supported) throw new ComputerHistoryApiError(400, "Computer History recording requires macOS or Windows 11");
      if (!status.accessibility) {
        this.observationError = null;
        if (this.observationState === "failed") {
          if (this.segment) this.finalizeSegment(this.segment);
          this.completeObservationStop();
        }
        return this.snapshot();
      }
      if (source === "subscription") return this.startObservation(true);
      this.permissionStart = null;
      if (process.platform === "darwin" && !this.backgroundHistoryRunning) this.weChatDiskIssue = weChatDiskIssue;
      return resume ? this.resumeObservation() : this.startObservation(false, source === "restore");
    } catch (error) {
      if (request.signal.aborted) return this.snapshot();
      if (source !== "restore") throw error;
      this.failObservation(error instanceof Error ? error.message : String(error));
      return this.snapshot();
    } finally {
      if (this.permissionStart === request) this.permissionStart = null;
      if (this.eventCaptureStart === request) this.eventCaptureStart = null;
    }
  }

  private cancelPermissionStart(): boolean {
    const request = this.permissionStart;
    this.permissionStart = null;
    request?.abort();
    return request !== null;
  }

  private assertNativeRecordingCompatibility(): void {
    if (!isMacNativeRuntimeSupported()) {
      throw new ComputerHistoryApiError(400, "Computer History recording requires macOS 14 or later. Existing History remains available.");
    }
  }

  /**
   * Makes the policy an explicit document before the recorder reads it.
   *
   * Writing the defaults out on first start means the recorder parses one
   * unambiguous file instead of inferring a policy from a missing one, and it
   * gives the user something to edit. A file that exists but does not parse is
   * an error state rather than a policy, so it stops the start instead of
   * falling back to something they did not choose.
   */
  private ensureObservationSettings(): void {
    const file = this.observationSettings.filePath;
    if (!fs.existsSync(file)) {
      this.observationSettings.write(DEFAULT_OBSERVATION_SETTINGS);
      return;
    }
    try {
      parseObservationSettings(JSON.parse(fs.readFileSync(file, "utf8")));
    } catch (error) {
      throw new ComputerHistoryApiError(
        400,
        `Computer History settings at ${file} are not valid: `
          + `${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  /**
   * Refuses to start when the policy would record nothing.
   *
   * The default observes everything, so this only fires for someone who
   * deliberately switched to an allowlist and then left it empty. Starting
   * anyway would look like it was recording while producing empty segments,
   * so say what is missing instead.
   */
  private assertObservesSomething(): void {
    const { observation } = this.observationSettings.read();
    if (observation.defaultApplicationBehavior === "observe") return;
    const allowsAnyApp = observation.rules.some(
      (rule) => rule.scope === "app" && rule.behavior === "observe",
    );
    if (allowsAnyApp) return;
    throw new ComputerHistoryApiError(
      400,
      "Computer History observes nothing yet: allow at least one application, "
        + `or set defaultApplicationBehavior to "observe", in ${this.observationSettings.filePath}`,
    );
  }

  /** Keeps the current segment but stops writing to it. */
  async pauseObservation(): Promise<ComputerHistorySnapshot> {
    if (this.eventCaptureIntent && this.observationState === "running" && !this.shuttingDown) {
      this.cancelPermissionStart();
      return this.setSharedHistoryIntent("paused");
    }
    if (this.recorderTransition || this.shuttingDown) {
      throw new ComputerHistoryApiError(409, "Computer History is finishing a recorder transition");
    }
    if (this.observationState !== "running") {
      throw new ComputerHistoryApiError(409, "Computer History is not running");
    }
    this.browserAuthoritySuspended = true;
    this.clearBrowserAuthority();
    this.cancelPermissionStart();
    this.cancelRecorderReconnect();
    this.clearLiveSummaryTimer();
    this.clearRotationTimer();
    this.clearWeChatPolling();
    await this.trackRecorderTransition(async () => {
      const segment = this.segment;
      if (segment) await this.detachRecorder(segment);
      if (segment?.stoppedByUser) {
        this.finalizeSegment(segment);
        this.completeObservationStop();
        return;
      }
      this.observationState = "paused";
      this.saveRecordingIntent("paused");
    });
    return this.snapshot();
  }

  resumeObservation(forEventSubscription = false): ComputerHistorySnapshot {
    if (this.eventCaptureIntent && this.observationState === "running") {
      return this.startObservation(forEventSubscription);
    }
    if (this.observationState !== "paused") {
      throw new ComputerHistoryApiError(409, "Computer History is not paused");
    }
    return this.startObservation(forEventSubscription);
  }

  private completeObservationStop(): void {
    this.browserAuthoritySuspended = true;
    this.clearBrowserAuthority();
    this.cancelRecorderReconnect();
    this.clearLiveSummaryTimer();
    this.clearRotationTimer();
    this.clearWeChatPolling();
    this.segment = null;
    this.observationStartedAt = null;
    this.observationState = "stopped";
    if (!this.shuttingDown) this.saveRecordingIntent("stopped");
  }

  async stopObservation(): Promise<ComputerHistorySnapshot> {
    const canceledStart = this.cancelPermissionStart();
    if (this.eventCaptureIntent && !this.shuttingDown) {
      if (this.observationState === "running" || this.observationState === "stopped") {
        return this.setSharedHistoryIntent("stopped");
      }
      this.eventCaptureIntent = "stopped";
    }
    this.browserAuthoritySuspended = true;
    this.clearBrowserAuthority();
    this.cancelRecorderReconnect();
    // A stop also waits for an in-flight pause/rotation to release its child.
    // Concurrent stops share that work instead of clearing each other's state.
    const transitioning = this.recorderTransition !== null;
    if (transitioning && this.observationState !== "stopped") this.observationState = "stopping";
    while (this.recorderTransition) await this.recorderTransition;
    if (this.observationState === "stopped") {
      // Stop must revoke a restored running intent even before a recorder exists.
      if (canceledStart && !this.shuttingDown) this.saveRecordingIntent("stopped");
      if (canceledStart || transitioning) return this.snapshot();
      throw new ComputerHistoryApiError(409, "Computer History is not running");
    }
    // Stop collection, not consent. Only the WeChat switch revokes the saved connection.
    const segment = this.segment;
    this.observationState = "stopping";
    this.clearLiveSummaryTimer();
    this.clearRotationTimer();
    this.clearWeChatPolling();
    await this.trackRecorderTransition(async () => {
      if (segment) {
        await this.detachRecorder(segment);
        this.finalizeSegment(segment);
      }
      await Promise.all([...this.recorderChildren].map((child) => this.stopRecorderChild(child)));
      this.completeObservationStop();
    });
    return this.snapshot();
  }

  /** Called when the desktop app exits: recording does not outlive the app. */
  async shutdown(): Promise<void> {
    this.shuttingDown = true;
    this.cancelPermissionStart();
    this.eventCaptureStart?.abort();
    this.browserHistoryBridge?.close();
    this.browserHistoryBridge = null;
    this.browserAuthoritySuspended = true;
    this.clearBrowserAuthority();
    if (this.browserAuthorityTimer) clearInterval(this.browserAuthorityTimer);
    this.browserAuthorityTimer = null;
    this.weChatPreparationChild?.kill("SIGINT");
    this.cancelRecorderReconnect();
    if (this.weChatConnectionChild) this.weChatConsent.revoke();
    this.clearWeChatPolling();
    clearInterval(this.maintenanceTimer);
    this.stopWatchingFirstActivity?.();
    try {
      if (this.recorderTransition || this.observationState !== "stopped") await this.stopObservation();
    } catch {
      // Shutdown is best effort; a failed segment must not block app exit.
    }
    await Promise.all([...this.recorderChildren].map((child) => this.stopRecorderChild(child)));
    await this.memoryAdapter.close();
  }

  private startLiveSummaryTimer(): void {
    this.clearLiveSummaryTimer();
    this.liveSummarySignature = null;
    this.liveSummaryTimer = setInterval(() => {
      const segment = this.segment;
      if (!segment || this.observationState !== "running") return;
      this.writeLiveSummary(segment);
    }, this.liveSummaryIntervalMs);
  }

  private clearLiveSummaryTimer(): void {
    if (this.liveSummaryTimer) clearInterval(this.liveSummaryTimer);
    this.liveSummaryTimer = null;
    this.liveSummarySignature = null;
  }

  private writeLiveSummary(segment: SegmentState): void {
    let stat: fs.Stats;
    try {
      stat = fs.statSync(segment.eventsFile);
      const raw = fs.readFileSync(segment.eventsFile, "utf8");
      if (!rawHasEvidence(raw)) return;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") this.setNarrationError("Computer History could not read the active event stream");
      return;
    }
    const signature = `${stat.size}:${stat.mtimeMs}`;
    if (!stat.size) return;
    const standing = readText(segment.historyFile);
    const staging = `${segment.historyFile}.staging`;
    const destination = standing && isNarrated(standing) ? staging : segment.historyFile;
    const prepared = readText(destination);
    // A completed account remains readable while its fuller replacement is
    // prepared beside it. Unchanged input needs no second model request.
    if (standing && isNarrated(standing) && !prepared
      && Number(readFrontmatterValue(standing, "summary_input_bytes")) === stat.size) return;
    if (signature !== this.liveSummarySignature || !prepared) {
      const error = this.writeSegmentSummary(segment, destination);
      if (error) { this.setNarrationError(error); return; }
      this.liveSummarySignature = signature;
      if (this.narrationError !== SUMMARY_MODEL_UNAVAILABLE) this.setNarrationError(null);
    }
  }

  /** Prepare abandoned raw segments before retries or retention can lose them. */
  private recoverInterruptedSegments(): void {
    if (!fs.existsSync(this.segmentsDirectory)) return;
    for (const entry of fs.readdirSync(this.segmentsDirectory, { withFileTypes: true })) {
      if (!entry.isDirectory() || !/^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}Z$/u.test(entry.name)) continue;
      if (entry.name === this.segment?.id) continue;
      const directory = path.join(this.segmentsDirectory, entry.name);
      const eventsFile = path.join(directory, "events.jsonl");
      const historyFile = path.join(this.historyDirectory, `${entry.name}-10min-summary.md`);
      const staging = `${historyFile}.staging`;
      try {
        const stat = fs.statSync(eventsFile);
        const checkpoint = this.readRetentionCheckpoint(`${entry.name}-10min-summary`);
        const standing = readText(historyFile);
        const prepared = readText(staging) ?? standing;
        if (prepared && readFrontmatterValue(prepared, "capture_complete") === "true"
          && Number(readFrontmatterValue(prepared, "summary_input_bytes")) === stat.size
          && checkpoint?.rawBytes === stat.size && checkpoint.rawMtimeMs === stat.mtimeMs
          && readFrontmatterValue(prepared, "summary_input_sha256") === checkpoint.rawSha256) {
          if (this.retentionCheckpointMatches(directory)) continue;
          // The raw source is unchanged, but an upgrade may extract more
          // evidence. Refresh only its archive; keep ready summaries and any
          // in-flight narration intact. Never expire raw using an old projection.
          const source = fs.readFileSync(eventsFile);
          if (hashBytes(source) === checkpoint.rawSha256) {
            this.persistRetentionCheckpoint(entry.name, eventsFile, source, stat, completeRawEvidence(source));
            continue;
          }
        }
        let metadata: Record<string, unknown> = {};
        try { metadata = JSON.parse(readText(path.join(directory, "metadata.json")) ?? "{}") ?? {}; } catch { /* Legacy segment. */ }
        // Legacy metadata has no open/closed state or byte marker. A completed
        // summary is safe to retain only if the stream ended before it was
        // written, rather than reopening after an earlier recording_stopped.
        if (this.retentionCheckpointMatches(directory) && checkpoint && prepared && !readFrontmatterValue(prepared, "summary_input_bytes")
          && readFrontmatterValue(prepared, "status") === "completed"
          && metadata.state !== "open"
          && recordingEnded(fs.readFileSync(eventsFile, "utf8"))
          && fs.statSync(eventsFile).mtimeMs <= fs.statSync(fs.existsSync(staging) ? staging : historyFile).mtimeMs) continue;
        if (!segmentHasActivity(eventsFile)) continue;
        fs.mkdirSync(this.historyDirectory, { recursive: true });
        const segment: SegmentState = {
          id: entry.name, directory, eventsFile, historyFile,
          metadataFile: path.join(directory, "metadata.json"),
          startedAt: new Date(segmentAgeMs(directory)).toISOString(),
          child: null, output: "", stoppedByUser: false,
        };

        const error = this.writeSegmentSummary(segment, standing && isNarrated(standing) ? staging : historyFile, true);
        if (error) this.retentionDeferred = true;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
          this.retentionDeferred = true;
        }
      }
    }
  }

  private writeSegmentSummary(segment: SegmentState, destination = segment.historyFile, closed = false): string | null {
    try {
      const sourceStat = fs.statSync(segment.eventsFile);
      const source = fs.readFileSync(segment.eventsFile);
      const raw = source.toString("utf8");
      const retained = closed ? completeRawEvidence(source) : null;
      const interrupted = closed && !recordingEnded(raw);
      const id = segment.id + "-10min-summary";
      const sourceId = recordingSourceId(id, segment.metadataFile) ?? evidenceSourceId(id, readText(segment.historyFile) ?? "");
      const parsed = parsedRawRecords(raw);
      const quality = summarizeCaptureQuality(parsed.records, parsed.malformedLines.length);
      const markdown = renderSummary({ file: segment.eventsFile, ...parsed, title: `Computer History ${segment.id}` })
        .replace(/^source_type:\s*human_computer_history\s*$/m, "source_type: captured")
        .replace(/^status:.*$/m, `status: ${closed ? "completed" : "incomplete"}`)
        .replace(/^---\n/, "---\ncapture_policy: accessibility_events_and_page_urls_no_screenshots\n"
          + captureQualityFrontmatter(quality)
          + sourceIdentityHeader(id, sourceId) + `capture_complete: ${closed}\nsummary_input_bytes: ${source.length}\nsummary_input_sha256: ${hashBytes(source)}\n`
          + (interrupted ? "capture_end_reason: interrupted\n" : ""));
      // Keep the bounded extraction input available after raw-event retention expires.
      const evidence = compactEventEvidence(raw.split("\n"), { weChatNames: this.weChatNameMap() });
      const pending = evidence ? markdown.replace("（尚未生成）", () => evidence) : markdown;
      fs.mkdirSync(path.dirname(destination), { recursive: true });
      const prior = readText(destination) ?? (destination.endsWith(".staging") ? readText(segment.historyFile) : null);
      if (!prior || sourceMarkdown(prior) !== pending) writeEvidenceMarkdown(destination, pending);
      if (closed) {
        this.persistRetentionCheckpoint(segment.id, segment.eventsFile, source, sourceStat, retained!);
        let metadata = {};
        try { metadata = JSON.parse(readText(segment.metadataFile) ?? "{}"); } catch { /* Legacy segment. */ }
        atomicWriteText(segment.metadataFile, `${JSON.stringify({ ...metadata, startedAt: segment.startedAt, state: "closed" }, null, 2)}\n`);
      }
      return null;
    } catch (error) {
      return error instanceof Error ? error.message : String(error);
    }
  }

  private persistRetentionCheckpoint(segmentId: string, eventsFile: string, source: Buffer,
    sourceStat: fs.Stats, evidence: string): void {
    const currentStat = fs.statSync(eventsFile);
    if (currentStat.size !== source.length || currentStat.mtimeMs !== sourceStat.mtimeMs) {
      throw new Error("Computer History raw evidence changed while finalizing; retaining the event stream");
    }
    const file = this.retentionCheckpointPath(`${segmentId}-10min-summary`);
    if (!file) throw new Error("Computer History retention source has an invalid segment identifier");
    const checkpoint: RetainedSegmentEvidence = { version: 1, projectionVersion: RETENTION_EVIDENCE_VERSION, segmentId,
      rawBytes: source.length, rawMtimeMs: sourceStat.mtimeMs, rawSha256: hashBytes(source),
      evidenceSha256: hashText(evidence), evidence };
    atomicWriteText(file, `${JSON.stringify(checkpoint)}\n`);
    this.retentionCache.delete(file);
    this.retentionCheckpointMatches(path.dirname(eventsFile));
  }

  private retentionCheckpointPath(historyId: string): string | null {
    const id = canonicalSegmentId(historyId);
    return id ? path.join(this.historyDirectory, `${id}-10min-summary.md.evidence.json`) : null;
  }

  private readRetentionCheckpoint(historyId: string, verifyPersisted = false): RetainedSegmentEvidence | null {
    const file = this.retentionCheckpointPath(historyId);
    if (!file) return null;
    try {
      const stat = fs.lstatSync(file);
      if (!stat.isFile()) return null;
      const signature = `${stat.size}:${stat.mtimeMs}`;
      const cached = this.retentionCache.get(file);
      if (!verifyPersisted && cached?.signature === signature) return cached.checkpoint;
      const value = JSON.parse(fs.readFileSync(file, "utf8")) as Partial<RetainedSegmentEvidence> | null;
      if (!value || value.version !== 1 || value.segmentId !== canonicalSegmentId(historyId)
        || !Number.isSafeInteger(value.rawBytes) || value.rawBytes! < 0 || !Number.isFinite(value.rawMtimeMs)
        || typeof value.rawSha256 !== "string" || !/^[a-f0-9]{64}$/u.test(value.rawSha256)
        || typeof value.evidence !== "string" || typeof value.evidenceSha256 !== "string"
        || hashText(value.evidence) !== value.evidenceSha256) return null;
      const checkpoint = value as RetainedSegmentEvidence;
      this.retentionCache.set(file, { signature, checkpoint });
      return checkpoint;
    } catch { return null; }
  }

  /** Shared by recovery and deletion; always verify the persisted archive. */
  private retentionCheckpointMatches(directory: string, verifyPersisted = false): boolean {
    try {
      const rawFile = path.join(directory, "events.jsonl");
      const checkpointFile = this.retentionCheckpointPath(`${path.basename(directory)}-10min-summary`);
      if (!checkpointFile) return false;
      const rawStat = fs.statSync(rawFile);
      const checkpointStat = fs.statSync(checkpointFile);
      const signature = `${rawStat.size}:${rawStat.mtimeMs}:${rawStat.ctimeMs}:${checkpointStat.size}:${checkpointStat.mtimeMs}:${checkpointStat.ctimeMs}`;
      if (!verifyPersisted && this.verifiedRetentionSources.get(directory) === signature) return true;
      const raw = fs.readFileSync(rawFile);
      const checkpoint = this.readRetentionCheckpoint(`${path.basename(directory)}-10min-summary`, true);
      const valid = !!checkpoint && checkpoint.projectionVersion === RETENTION_EVIDENCE_VERSION
        && checkpoint.rawBytes === raw.length && checkpoint.rawSha256 === hashBytes(raw)
        && checkpoint.evidence === completeRawEvidence(raw);
      if (valid) this.verifiedRetentionSources.set(directory, signature);
      else this.verifiedRetentionSources.delete(directory);
      return valid;
    } catch { return false; }
  }

  private canExpireRaw(directory: string): boolean {
    const eventsFile = path.join(directory, "events.jsonl");
    if (!fs.existsSync(eventsFile)) return true;
    try {
      const raw = fs.readFileSync(eventsFile);
      completeRawEvidence(raw);
      if (!segmentHasActivity(eventsFile)) return true;
      if (this.retentionCheckpointMatches(directory, true)) return true;
    } catch { /* Keep incomplete or unreadable evidence. Never expose its contents. */ }
    this.retentionDeferred = true;
    return false;
  }

  private activeSummaryIsPending(markdown: string): boolean {
    if (!this.segment || !isNarrated(markdown)) return true;
    try {
      return Number(readFrontmatterValue(markdown, "summary_input_bytes")) !== fs.statSync(this.segment.eventsFile).size
        || fs.existsSync(`${this.segment.historyFile}.staging`);
    } catch { return true; }
  }

  private storedSummaryIsPending(entry: MarkdownEntry, revision: string): boolean {
    if (!isNarrated(entry.markdown)) return true;
    if (fs.existsSync(entry.filePath + ".staging") && (revision !== entry.revision
      || readFrontmatterValue(readText(entry.filePath + ".staging") ?? "", "status") === "incomplete")) return true;
    if (readSourceType(entry.markdown) !== "captured") return false;
    const raw = this.eventStreamPathFor(entry.id);
    if (!raw) return false;
    const bytes = readFrontmatterValue(entry.markdown, "summary_input_bytes");
    return bytes !== null && Number(bytes) !== fs.statSync(raw).size;
  }

  private hasStoredRawActivity(historyId: string): boolean {
    const checkpoint = this.readRetentionCheckpoint(historyId);
    if (checkpoint?.evidence) return true;
    const raw = this.eventStreamPathFor(historyId);
    return raw !== null && segmentHasActivity(raw);
  }

  /** A raw-backed retrieval candidate remains available before model narration. */
  private currentRawHistory(segment = this.segment): { history: ComputerHistoryEntry; raw: string } | null {
    if (!segment) return null;
    try {
      const stat = fs.statSync(segment.eventsFile);
      const signature = `${segment.eventsFile}:${stat.size}:${stat.mtimeMs}`;
      const stage = `${segment.historyFile}.staging`;
      const filePath = fs.existsSync(segment.historyFile) ? segment.historyFile : fs.existsSync(stage) ? stage : segment.eventsFile;
      if (this.currentRawCache?.signature === signature) {
        return { history: { ...this.currentRawCache.history, filePath }, raw: this.currentRawCache.raw };
      }
      const raw = fs.readFileSync(segment.eventsFile, "utf8");
      if (!rawHasEvidence(raw)) return null;
      const parsed = parsedRawRecords(raw);
      const quality = summarizeCaptureQuality(parsed.records, parsed.malformedLines.length);
      const pending = renderSummary({ file: segment.eventsFile, ...parsed, title: `Computer History ${segment.id}` })
        .replace(/^source_type:\s*human_computer_history\s*$/mu, "source_type: captured")
        .replace(/^status:.*$/mu, "status: incomplete")
        .replace(/^---\n/u, `---\ncapture_complete: false\nsummary_input_bytes: ${Buffer.byteLength(raw, "utf8")}\n`
          + captureQualityFrontmatter(quality));
      const evidence = compactEventEvidence(raw.split("\n"));
      const markdown = evidence ? pending.replace("（尚未生成）", () => evidence) : pending;
      // A candidate can be constructed before its first timer tick. In that
      // case the existing source file is raw, and the body explicitly stays pending.
      const history: ComputerHistoryEntry = { id: `${segment.id}-10min-summary`,
        title: readFrontmatterValue(markdown, "title") || `Computer History ${segment.id}`,
        description: nullableFrontmatterValue(markdown, "description"), applications: applicationsFromMarkdown(markdown), summaryWindow: "10min", coveredHistoryIds: [],
        pinned: this.isPinned(`${segment.id}-10min-summary`), eventStreamPath: segment.eventsFile,
        sourceType: "captured", createdAt: instantFromId(segment.id)!.toISOString(), markdown, filePath, summaryStatus: "pending" };
      this.currentRawCache = { signature, history, raw };
      return this.currentRawCache;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") this.setNarrationError("Computer History could not prepare raw evidence for retrieval");
      return null;
    }
  }

  private pendingHistoryForSearch(history: ComputerHistoryEntry): { history: ComputerHistoryEntry; raw: string } | null {
    const id = canonicalSegmentId(history.id);
    if (!id || history.sourceType !== "captured") return null;
    const directory = this.segmentDirectoryFor(history.id);
    if (directory && history.eventStreamPath) {
      return this.currentRawHistory({ id, directory, eventsFile: history.eventStreamPath,
        historyFile: path.join(this.historyDirectory, `${history.id}.md`), metadataFile: path.join(directory, "metadata.json"),
        startedAt: history.createdAt, child: null, output: "", stoppedByUser: false });
    }
    const checkpoint = this.readRetentionCheckpoint(history.id);
    if (!checkpoint) return null;
    const stage = `${path.join(this.historyDirectory, `${history.id}.md`)}.staging`;
    const markdown = readText(stage) ?? history.markdown;
    return { history: { ...history, markdown, filePath: fs.existsSync(stage) ? stage : history.filePath,
      summaryStatus: "pending" }, raw: checkpoint.evidence };
  }



  /** Resolves the segment directory a summary came from, if it still exists. */
  private segmentDirectoryFor(historyId: string): string | null {
    // Only a ten-minute summary has a segment of its own. A six-hour summary is
    // named for its window start, which is also the id of the first segment in
    // that window — mapping it the same way deleted and pinned that segment's
    // raw events whenever the rollup was deleted or pinned.
    const segmentId = canonicalSegmentId(historyId);
    if (!segmentId) return null;
    const directory = path.join(this.segmentsDirectory, segmentId);
    try {
      // A canonical name alone does not make a symlink belong to this store.
      if (!fs.lstatSync(directory).isDirectory()) return null;
      const root = fs.realpathSync(this.segmentsDirectory);
      return fs.realpathSync(directory) === path.join(root, segmentId) ? directory : null;
    } catch { return null; }
  }

  /** The segment's event stream, or null once it has passed retention. */
  private eventStreamPathFor(historyId: string): string | null {
    const directory = this.segmentDirectoryFor(historyId);
    if (!directory) return null;
    const file = path.join(directory, "events.jsonl");
    return fs.existsSync(file) ? file : null;
  }

  private isPinned(historyId: string): boolean {
    const directory = this.segmentDirectoryFor(historyId);
    return directory !== null && fs.existsSync(path.join(directory, PIN_MARKER));
  }

  /**
   * Keeps a segment's raw events past the retention window.
   *
   * Retention exists so a recording of an ordinary afternoon does not live
   * forever, but occasionally a window is worth keeping as the source for a
   * workflow. Pinning is that exception, and it is deliberately explicit.
   */
  pinSegment(historyId: string, pinned: boolean): ComputerHistorySnapshot {
    const id = historyId.trim();
    if (!canonicalSegmentId(id)) {
      throw new ComputerHistoryApiError(422, "only a ten-minute entry with a canonical ID has raw events of its own to pin");
    }
    const directory = this.segmentDirectoryFor(id);
    if (!directory) {
      throw new ComputerHistoryApiError(
        404,
        "the raw events for this entry are no longer on disk, so there is nothing to pin",
      );
    }
    const historyFile = path.join(this.historyDirectory, `${id}.md`);
    if (this.segment?.historyFile === historyFile && !fs.existsSync(historyFile)) {
      const error = this.writeSegmentSummary(this.segment);
      if (error) {
        this.setNarrationError(error);
        throw new ComputerHistoryApiError(503, "Computer History could not prepare the active captured entry");
      }
    }
    try {
      if (!fs.lstatSync(historyFile).isFile() || readSourceType(readText(historyFile) ?? "") !== "captured"
        || !fs.lstatSync(path.join(directory, "events.jsonl")).isFile()) {
        throw new Error("not a captured entry");
      }
    } catch {
      throw new ComputerHistoryApiError(404, "captured history and its raw events were not found");
    }
    const marker = path.join(directory, PIN_MARKER);
    if (pinned) {
      try {
        // Never truncate or follow an existing marker, even if someone has
        // replaced it with a link to another file.
        const fd = fs.openSync(marker, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o600);
        fs.closeSync(fd);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        if (!fs.lstatSync(marker).isFile()) throw new ComputerHistoryApiError(422, "pin marker must be a regular file");
      }
    } else {
      fs.rmSync(marker, { force: true });
    }
    return this.snapshot();
  }

  /**
   * Derives replayable steps from a segment's own event stream, on demand.
   *
   * This used to run for every segment at capture time, which produced a
   * candidate for every ten-minute slice of the day. A window boundary has
   * nothing to do with a task boundary, so almost all of them were noise.
   * Deriving on request means it happens when someone actually wants to repeat
   * something.
   */
  private deriveSteps(historyId: string): string[] {
    const directory = this.segmentDirectoryFor(historyId);
    if (!directory) return [];
    const eventsFile = path.join(directory, "events.jsonl");
    if (!fs.existsSync(eventsFile)) return [];
    const target = path.join(directory, "candidate.md");
    try {
      const written = writeWorkflowCandidate({
        file: eventsFile,
        out: target,
        title: historyId,
        sourceHistoryId: historyId,
      });
      if (!written) return [];
    } catch {
      return [];
    }
    return extractCandidateSteps(fs.readFileSync(target, "utf8"));
  }

  deleteHistory(historyId: string): ComputerHistorySnapshot {
    if (this.segment && historyId.trim() === `${this.segment.id}-10min-summary`) {
      throw new ComputerHistoryApiError(409, "stop recording before deleting the window being recorded");
    }
    // Pending entries are still stored history and must be deletable too.
    const history = this.readMarkdownDirectory(this.historyDirectory)
      .find((entry) => entry.id === historyId.trim());
    if (!history) throw new ComputerHistoryApiError(404, "history not found");
    // The recorder is still writing into this window's directory, paused or
    // not; deleting it out from under the recorder loses everything after.
    if (this.segment && history.filePath === this.segment.historyFile) {
      throw new ComputerHistoryApiError(409, "stop recording before deleting the window being recorded");
    }
    if (history.summaryWindow === "6h") {
      atomicWriteText(`${history.filePath}.deleted`, `${new Date().toISOString()}\n`);
    }
    this.removeStoredHistory(history.id);
    this.removeRollupsContaining(history.id);
    return this.snapshot();
  }

  /** Revoke the Memory link before removing the local evidence. */
  private removeStoredHistory(id: string): void {
    const file = path.join(this.historyDirectory, `${id}.md`);
    const segmentId = canonicalSegmentId(id);
    const rawId = segmentId ? recordingSourceId(id, path.join(this.segmentsDirectory, segmentId, "metadata.json")) : undefined;
    this.memoryAdapter.remove(rawId ?? evidenceSourceId(id, readText(file) ?? readText(file + ".staging") ?? ""));
    this.skillGroupCache.delete(id);
    fs.rmSync(file, { force: true });
    fs.rmSync(`${file}.staging`, { force: true });
    const checkpoint = this.retentionCheckpointPath(id);
    if (checkpoint) {
      fs.rmSync(checkpoint, { force: true });
      this.retentionCache.delete(checkpoint);
    }
    this.currentRawCache = null;
    const links = this.readSkillLinks();
    if (Object.hasOwn(links, id)) {
      delete links[id];
      atomicWriteText(this.skillLinksFile, JSON.stringify(links));
    }
    for (const workflow of this.readMarkdownDirectory(this.workflowDirectory)) {
      if (nullableFrontmatterValue(workflow.markdown, "source_history_id") === id) {
        fs.rmSync(workflow.filePath, { force: true });
      }
    }
    const segment = this.segmentDirectoryFor(id);
    if (segment) {
      fs.rmSync(segment, { recursive: true, force: true });
    } else if (!id.endsWith("-6h-summary") && !id.endsWith("-10min-summary") && id !== SEGMENTS_DIRECTORY_NAME) {
      // A recording from before segments kept its events at `recordings/<id>`.
      // Never for a summary, whose id names a segment it does not own, and
      // never the directory that holds every segment.
      fs.rmSync(path.join(this.recordingDirectory, id), { recursive: true, force: true });
    }
  }

  private removeRollupsContaining(historyId: string): void {
    if (!historyId.endsWith("-10min-summary")) return;
    const at = instantFromId(historyId);
    if (!fs.existsSync(this.historyDirectory)) return;
    const ids = new Set(fs.readdirSync(this.historyDirectory, { withFileTypes: true })
      .filter(entry => entry.isFile() && /-6h-summary\.md(?:\.staging)?$/u.test(entry.name))
      .map(entry => entry.name.replace(/\.md(?:\.staging)?$/u, "")));
    for (const id of ids) {
      const file = path.join(this.historyDirectory, id + ".md");
      const start = instantFromId(id);
      const inWindow = at && start && at >= start && at.getTime() < start.getTime() + SIX_HOUR_MS;
      // Either copy may be the last one after a crash. Old windows with no
      // membership list use the time range to avoid retaining deleted text.
      const includesParent = [readText(file), readText(file + ".staging")].some(markdown => {
        if (markdown === null) return false;
        const parents = rollupCoveredHistoryIds(sourceMarkdown(markdown), id);
        return parents.includes(historyId) || (!parents.length && inWindow);
      });
      if (includesParent) this.removeStoredHistory(id);
    }
  }

  /** Clear stored history, cutting the active stream at the deletion boundary. */
  async clearHistories(scope: "today" | "all"): Promise<ComputerHistorySnapshot> {
    if (scope !== "today" && scope !== "all") throw new ComputerHistoryApiError(400, "scope must be today or all");
    // A rotation or another clear must finish before selecting the active stream.
    while (this.recorderTransition) await this.recorderTransition;
    const now = new Date();
    const today = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
    const tomorrow = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1).getTime();
    const includes = (id: string, modifiedAt: number) => {
      if (scope === "all") return true;
      const at = instantFromId(id)?.getTime() ?? modifiedAt;
      return at >= today && at < tomorrow;
    };
    const previous = this.segment && includes(`${this.segment.id}-10min-summary`, Date.parse(this.segment.startedAt))
      ? this.segment : null;
    await this.trackRecorderTransition(async () => {
      try {
        if (previous) {
          this.cancelRecorderReconnect();
          this.recorderReconnectAttempts = 0;
          this.clearLiveSummaryTimer();
          this.clearRotationTimer();
          // Wait for the native writer to exit before deleting its files. Do not
          // finalize this segment: the user has asked to discard its evidence.
          await this.detachRecorder(previous);
        }
        const ids = new Set<string>();
        if (fs.existsSync(this.historyDirectory)) {
          for (const entry of fs.readdirSync(this.historyDirectory, { withFileTypes: true })) {
            if (!entry.isFile() || !/\.md(?:\.staging|\.evidence\.json)?$/u.test(entry.name)) continue;
            const id = entry.name.replace(/\.md(?:\.staging|\.evidence\.json)?$/u, "");
            if (includes(id, fs.statSync(path.join(this.historyDirectory, entry.name)).mtimeMs)) ids.add(id);
          }
        }
        // A crash can leave raw events before any summary exists.
        if (fs.existsSync(this.segmentsDirectory)) {
          for (const entry of fs.readdirSync(this.segmentsDirectory, { withFileTypes: true })) {
            if (!entry.isDirectory()) continue;
            const id = `${entry.name}-10min-summary`;
            if (includes(id, segmentAgeMs(path.join(this.segmentsDirectory, entry.name)))) ids.add(id);
          }
        }
        if (fs.existsSync(this.recordingDirectory)) {
          for (const entry of fs.readdirSync(this.recordingDirectory, { withFileTypes: true })) {
            if (!entry.isDirectory() || entry.name === SEGMENTS_DIRECTORY_NAME) continue;
            if (includes(entry.name, segmentAgeMs(path.join(this.recordingDirectory, entry.name)))) ids.add(entry.name);
          }
        }
        this.memoryAdapter.recordClear(this.segmentId(now) + "-10min-summary", instantId(sixHourWindowStart(now)) + "-6h-summary");
        for (const id of ids) this.removeStoredHistory(id);
        for (const id of ids) this.removeRollupsContaining(id);
        this.captureDiagnosticTotals.clear();
        if (previous) {
          this.segment = null;
          this.resetCaptureHealth();
          if (previous.stoppedByUser || this.shuttingDown || this.observationState === "stopping") {
            this.completeObservationStop();
          } else if (this.observationState === "running" || this.observationState === "paused") {
            this.segment = this.openSegment();
            if (this.observationState === "running") {
              this.spawnRecorder(this.segment);
              this.startLiveSummaryTimer();
              this.startRotationTimer();
              this.startWeChatPolling();
            }
          }
        }
      } catch (error) {
        if (previous) this.failObservation(error instanceof Error ? error.message : String(error));
        throw error;
      }
    });
    return this.snapshot();
  }

  createWorkflow(historyId: string, userRequest = ""): ComputerHistorySnapshot {
    const history = this.findHistory(historyId);
    const request = cleanUserRequest(userRequest || "按记录中的步骤复现这段操作，完成后停止。");
    if (history.sourceType === "captured") {
      if (history.sourceType === "captured" && readFrontmatterValue(history.markdown, "status") !== "completed") {
        throw new ComputerHistoryApiError(422, "the selected operation-experience recording is incomplete");
      }
      if (history.sourceType === "captured" && readFrontmatterValue(history.markdown, "experience_version") !== "1") {
        throw new ComputerHistoryApiError(422, "the selected recording does not contain reusable semantic operation experience");
      }
      const steps = normalizeRecordedExperienceSteps(this.deriveSteps(history.id));
      if (!steps.length) {
        // Distinguish "nothing repeatable happened" from "the evidence is gone",
        // because only the second one is the user's to prevent next time.
        throw new ComputerHistoryApiError(
          422,
          this.segmentDirectoryFor(history.id)
            ? "the selected recording contains no reusable semantic action"
            : "the raw events for this entry passed the retention window; pin a segment to keep its events for later",
        );
      }
      const id = `${timestampForPath()}-recorded-operation-experience-computer-use`;
      const markdown = buildRecordedExperienceWorkflow({ history, request, steps });
      fs.mkdirSync(this.workflowDirectory, { recursive: true });
      fs.writeFileSync(path.join(this.workflowDirectory, `${id}.md`), markdown, { encoding: "utf8", flag: "wx" });
      return this.snapshot();
    }
    throw new ComputerHistoryApiError(422, "select a completed operation-experience recording");
  }

  searchHistories(query: string, limit = 5, options: { historyId?: string | null } = {}): ComputerHistoryMatch[] {
    const terms = queryTerms(query);
    const snapshot = this.readSnapshot();
    const current = this.currentRawHistory();
    const byId = new Map(snapshot.histories.map((history) => [history.id, history]));
    const rawById = new Map<string, string>();
    for (const history of snapshot.histories) {
      if ((history.summaryStatus !== "pending" && history.summaryStatus !== "skipped") || history.id === current?.history.id
        || (options.historyId && history.id !== options.historyId)) continue;
      const pending = this.pendingHistoryForSearch(history);
      if (pending) { byId.set(history.id, { ...pending.history, summaryStatus: history.summaryStatus }); rawById.set(history.id, pending.raw); }
    }
    if (current && this.activeSummaryIsPending(byId.get(current.history.id)?.markdown ?? "")) byId.set(current.history.id, current.history);
    if (current) rawById.set(current.history.id, current.raw);
    // Searching is evidence retrieval, not replay selection. Filtering by
    // replayability meant an entry vanished from search the moment its raw
    // events expired — exactly when the written summary is all that is left and
    // the only thing that can still answer "what was I doing".
    return [...byId.values()]
      // An entry asked for by id is the answer whatever the query ranks it; it
      // used to be filtered only after the top few were kept, so an entry
      // outside them came back as nothing.
      .filter((history) => !options.historyId || history.id === options.historyId)
      .map((history) => {
        const title = searchableText(history.title);
        const markdown = searchableText(history.markdown + (rawById.has(history.id) ? `\n${rawById.get(history.id)}` : ""));
        const matchedTerms = terms.filter((term) => title.includes(term) || markdown.includes(term));
        const score = matchedTerms.reduce((total, term) => (
          total + (title.includes(term) ? 8 : 0) + (markdown.includes(term) ? 2 : 0)
        ), history.sourceType === "captured" ? 2 : 1);
        return { history, score, matchedTerms };
      })
      .sort((left, right) => right.score - left.score || right.history.createdAt.localeCompare(left.history.createdAt))
      .slice(0, Math.max(1, Math.min(20, limit)));
  }

  private findHistory(id: string): ComputerHistoryEntry {
    const entry = this.snapshot().histories.find((candidate) => candidate.id === id);
    if (!entry) throw new ComputerHistoryApiError(404, "history not found");
    return entry;
  }

  /**
   * Reads every summary in a directory, reusing the parse of any file that has
   * not changed.
   *
   * The timeline polls the snapshot every 1.5 seconds while recording, and a
   * summary is never deleted, so re-reading and re-parsing every file on every
   * poll grew without bound — on the gateway's own event loop.
   */
  private readMarkdownDirectory(directory: string): MarkdownEntry[] {
    if (!fs.existsSync(directory)) return [];
    const cache = this.markdownCache.get(directory) ?? new Map<string, CachedEntry>();
    this.markdownCache.set(directory, cache);
    const present = new Set<string>();
    const entries = fs.readdirSync(directory, { withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name.endsWith(".md"))
      .map((entry) => {
        const filePath = path.join(directory, entry.name);
        present.add(filePath);
        const stat = fs.statSync(filePath, { throwIfNoEntry: false });
        if (!stat) return null;
        const cached = cache.get(filePath);
        if (cached && cached.mtimeMs === stat.mtimeMs && cached.ctimeMs === stat.ctimeMs && cached.size === stat.size) return cached.entry;
        const markdown = readText(filePath);
        if (markdown === null) return null;
        const id = entry.name.slice(0, -3);
        const original = sourceMarkdown(markdown);
        const sourceDigest = markdownEvidenceHash(original);
        const declared = readFrontmatterValue(markdown, "evidence_revision");
        const savedRevision = declared && Number.isFinite(Date.parse(declared)) ? declared : null;
        const evidenceChanged = savedRevision && readFrontmatterValue(markdown, "l1_evidence_hash") !== sourceDigest;
        let revision = evidenceChanged ? new Date(Math.max(stat.mtime.getTime(), Date.parse(savedRevision) + 1)).toISOString()
          : savedRevision ?? stat.mtime.toISOString();
        // Materializing recovered checkpoint evidence replaces a placeholder
        // on disk while preserving the exact version already sent to Memory.
        if ((!savedRevision || evidenceChanged) && cached && revision <= cached.entry.revision && cached.entry.sourceDigest !== sourceDigest) {
          revision = new Date(Date.parse(cached.entry.revision) + 1).toISOString();
        }
        const parsed: MarkdownEntry = {
          revision, sourceDigest,
          id,
          title: readFrontmatterValue(markdown, "title") || id,
          description: readFrontmatterValue(markdown, "evidence_revision")
            ? readFrontmatterValue(markdown, "description") : nullableFrontmatterValue(markdown, "description"),
          applications: applicationsFromMarkdown(markdown),
          coveredHistoryIds: rollupCoveredHistoryIds(original, id),
          pinned: false,
          summaryWindow: id.endsWith("-10min-summary")
            ? ("10min" as const)
            : id.endsWith("-6h-summary")
              ? ("6h" as const)
              : null,
          // When the window happened, not when its file was last touched.
          // A summary is rewritten every time it is regenerated and narrated,
          // so mtime walks forward as the model catches up — which made an
          // entry appear to vanish and a new one take its place, and sorted
          // rollups into the middle of the segments they cover.
          createdAt: entryInstant(id, markdown, stat.mtime),
          markdown,
          filePath,
        };
        cache.set(filePath, { ctimeMs: stat.ctimeMs, mtimeMs: stat.mtimeMs, size: stat.size, entry: parsed });
        return parsed;
      })
      .filter((entry): entry is MarkdownEntry => entry !== null)
      .sort((left, right) => right.createdAt.localeCompare(left.createdAt));
    for (const filePath of cache.keys()) if (!present.has(filePath)) cache.delete(filePath);
    return entries;
  }

  /**
   * Drops raw event streams past the retention window.
   *
   * Segments live one level down, under `segments/`, so the container itself is
   * never a candidate: judging it by its own mtime meant it stayed fresh as
   * long as recording continued and nothing inside was ever cleaned, then
   * expired as a whole once recording stopped for long enough. Each segment is
   * judged on its own age instead, and the open one is left alone because it is
   * still being written to.
   */
  private cleanupExpiredRecordings(): void {
    if (this.eventCaptureActive) return;
    this.retentionDeferred = false;
    if (!fs.existsSync(this.recordingDirectory)) return;
    this.recoverInterruptedSegments();
    const cutoff = Date.now() - RAW_RETENTION_MS;
    const openSegmentId = this.segment?.id ?? null;

    const expire = (directory: string, isOpen: (name: string) => boolean): void => {
      if (!fs.existsSync(directory)) return;
      for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
        if (!entry.isDirectory() || isOpen(entry.name)) continue;
        const target = path.join(directory, entry.name);
        if (fs.existsSync(path.join(target, PIN_MARKER))) continue;
        try {
          if (segmentAgeMs(target) < cutoff && this.canExpireRaw(target)) fs.rmSync(target, { recursive: true, force: true });
        } catch {
          // A segment removed by another pass is already in the desired state.
        }
      }
    };

    expire(this.segmentsDirectory, (name) => name === openSegmentId);
    // Recordings captured before segments existed still sit at the top level.
    expire(this.recordingDirectory, (name) => name === SEGMENTS_DIRECTORY_NAME);
  }
}


function readText(file: string): string | null {
  try {
    return fs.readFileSync(file, "utf8");
  } catch {
    return null;
  }
}

// A generation only changes the external Memory key. Timeline IDs, paths and
// window arithmetic keep the original canonical bucket names.
function historyIdForSource(source: string): string {
  return source.replace(/~[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}(?=-(?:10min|6h)-summary$)/u, "");
}

function evidenceSourceId(id: string, markdown: string): string {
  const saved = readFrontmatterValue(markdown, "memory_source_record_id");
  return saved && historyIdForSource(saved) === id ? saved : id;
}

function sourceIdentityHeader(id: string, source: string): string {
  return source === id ? "" : `memory_source_record_id: ${source}\n`;
}

function recordingSourceId(id: string, metadataFile: string): string | undefined {
  try {
    const value = JSON.parse(readText(metadataFile) ?? "{}").memorySourceRecordId;
    return typeof value === "string" && historyIdForSource(value) === id ? value : undefined;
  } catch { return undefined; }
}

function canonicalSegmentId(historyId: string): string | null {
  const match = historyId.match(/^(\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}Z)-10min-summary$/u);
  if (!match) return null;
  const at = instantFromId(match[1]);
  return at && alignedId(at, SEGMENT_DURATION_MS) === match[1] ? match[1] : null;
}

/** ISO mtime is the existing evidence revision. Preserve its strict ordering even
 * for same-millisecond rewrites or when replacing an older narrated file via staging. */
function writeEvidenceMarkdown(file: string, text: string): void {
  const previous = fs.statSync(file, { throwIfNoEntry: false })?.mtime.getTime() ?? 0;
  const standing = file.endsWith(".staging")
    ? fs.statSync(file.slice(0, -".staging".length), { throwIfNoEntry: false })?.mtime.getTime() ?? 0 : 0;
  atomicWriteText(file, text, Math.max(previous, standing) + 1);
}

function atomicWriteText(file: string, text: string, minimumMtime?: number): void {
  const temporary = `${file}.${crypto.randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temporary, text, { encoding: "utf8", flag: "wx", mode: 0o600 });
    if (minimumMtime && fs.statSync(temporary).mtime.getTime() < minimumMtime) {
      const at = new Date(minimumMtime);
      fs.utimesSync(temporary, at, at);
    }
    fs.renameSync(temporary, file);
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}

function hashText(value: string): string {
  return crypto.createHash("sha256").update(value).digest("hex");
}

function hashBytes(value: Buffer): string {
  return crypto.createHash("sha256").update(value).digest("hex");
}


/**
 * Reports whether an entry can still be turned into a workflow.
 *
 * Steps are derived from the raw event stream on demand, so what decides this
 * is whether that stream is still on disk, not whether the summary happens to
 * contain a section listing actions.
 */
function replayPlanFor(
  entry: Omit<MarkdownEntry, "revision">,
  sourceType: ComputerHistorySourceType,
  hasRawEvents: boolean,
): ComputerHistoryReplayPlan | null {
  if (sourceType !== "captured") return null;
  const steps: string[] = [];
  return {
    sourcePath: entry.filePath,
    sourceHash: hashText(entry.markdown),
    status: hasRawEvents ? "ready" : "not_replayable",
    steps,
    variables: [...entry.markdown.matchAll(/\{\{\s*([^}]+?)\s*\}\}/gu)].map((match) => match[1].trim()),
  };
}

function normalizeRecordedExperienceSteps(steps: string[]): string[] {
  const firstObservedPageIndex = steps.findIndex((step) => (
    /^Confirm the front browser page\b/u.test(step) && /https?:\/\//u.test(step)
  ));
  let normalized = steps;
  if (firstObservedPageIndex >= 0) {
    const prefix = steps.slice(0, firstObservedPageIndex);
    if (prefix.some((step) => /intentionally redacted/u.test(step))) {
      const observedUrl = steps[firstObservedPageIndex].match(/https?:\/\/[^\s（(]+/u)?.[0];
      if (observedUrl) {
        normalized = [
          `Activate Google Chrome (\`com.google.Chrome\`), open ${observedUrl} in the current tab, and verify the page is visible before continuing.`,
          ...steps.slice(firstObservedPageIndex + 1),
        ];
      }
    }
  }
  return normalized.filter((step) => !isRecordedScrollNavigationStep(step));
}

function isRecordedScrollNavigationStep(step: string): boolean {
  return /\b(?:move|scroll)\b.*\b(?:reveal|viewport|page)\b/iu.test(step)
    && /\b(?:up|down|left|right|within|far enough|at most)\b/iu.test(step);
}


function extractCandidateSteps(markdown: string): string[] {
  const heading = markdown.match(/^## Semantic steps\s*$/mu);
  if (!heading || heading.index === undefined) return [];
  const remainder = markdown.slice(heading.index + heading[0].length);
  const nextHeading = remainder.search(/^##\s/mu);
  const section = nextHeading >= 0 ? remainder.slice(0, nextHeading) : remainder;
  return section
    .split("\n")
    .map((line) => line.match(/^\s*\d+\.\s+(.+?)\s*$/u)?.[1] ?? "")
    .filter(Boolean)
    .slice(0, 80);
}


const QUERY_STOP_TERMS = new Set([
  "帮我", "一下", "复现", "重放", "继续", "接着", "刚才", "之前", "那个", "这个", "行为", "操作", "流程",
  "please", "replay", "repeat", "resume", "continue", "previous", "operation", "workflow",
]);

function searchableText(value: string): string {
  return value.normalize("NFKC").toLocaleLowerCase();
}

function queryTerms(value: string): string[] {
  const normalized = searchableText(value);
  const terms = new Set<string>();
  for (const token of normalized.match(/[a-z0-9][a-z0-9._+-]{1,}|[\p{Script=Han}]{2,}/gu) ?? []) {
    if (/^[\p{Script=Han}]+$/u.test(token)) {
      if (token.length <= 6 && !QUERY_STOP_TERMS.has(token)) terms.add(token);
      for (let index = 0; index < token.length - 1; index += 1) {
        const pair = token.slice(index, index + 2);
        if (!QUERY_STOP_TERMS.has(pair)) terms.add(pair);
      }
    } else if (!QUERY_STOP_TERMS.has(token)) {
      terms.add(token);
    }
  }
  return [...terms].slice(0, 32);
}

export function buildRecordedExperienceWorkflow(input: {
  history: ComputerHistoryEntry;
  request: string;
  steps: string[];
}): string {
  const isBrowserStep = (step: string) => /^Recorded browser operation \(/u.test(step);
  const browserSteps = input.steps.filter(isBrowserStep).length;
  const gateSections = input.steps.map((step, index) => [
    `### Gate ${index + 1} of ${input.steps.length}`,
    "",
    `Recorded semantic action: ${step}`,
    "",
    isBrowserStep(step) ? "- Execution surface: browser. Resolve the intended Chrome/Edge tab with browser_list_tabs, then read browser_snapshot immediately before acting."
      : "- Execution surface: desktop. Read the target application's current window state immediately before acting.",
    isBrowserStep(step) ? "- Locate the current page control using its role/name and current state; use browser actions and verify the returned or refreshed browser state. Never replay a recorded reference or coordinate."
      : "- Locate the target from current Accessibility text, role, value, or visible UI; never use a recorded coordinate.",
    "- Perform this gate at most once, then read state again and record concrete evidence that its intended effect occurred.",
    `- Gate ${index + 2} is locked until this evidence exists. If the target or evidence is unavailable, stop and report this gate as blocked.`,
  ].join("\n")).join("\n\n");
  return [
    "---",
    `title: ${JSON.stringify(`从录制经验生成：${input.history.title}`)}`,
    "kind: computer_use_workflow",
    `source_history_id: ${input.history.id}`,
    `source_history_path: ${JSON.stringify(input.history.filePath)}`,
    `user_request: ${JSON.stringify(input.request)}`,
    "generated_from: recorded_operation_experience",
    "experience_version: 1",
    "status: ready",
    "---",
    "",
    `# Workflow：复用“${input.history.title}”操作经验`,
    "",
    "## Current request",
    "",
    `> ${input.request}`,
    "",
    browserSteps ? "This Workflow was distilled from observed operation evidence. Browser steps preserve their human/unknown actor attribution; an unknown actor is not a confirmed human demonstration. Follow semantic targets and state transitions rather than recorded coordinates."
      : "This Workflow was distilled from an explicit human demonstration. It is a semantic state machine, not a macro: raw coordinates and exact scroll distances are deliberately excluded.",
    "",
    "## Execution contract",
    "",
    "1. Start by stating the current request, the source History title, and the safety boundary inferred from the request.",
    browserSteps ? "2. Browser gates use Memmy browser tools: browser_list_tabs, browser_snapshot, browser_click, browser_type, browser_select_option, browser_press_key, and browser_wait_for. Preserve the selected tab and verify every state transition."
      + (browserSteps < input.steps.length ? " Desktop gates use only Memmy Computer Use MCP list_apps/get_app_state/click/type_text/press_key/scroll. Choose the executor from each gate's surface." : "")
      + " If a required tool or target is unavailable, stop at that gate and report it as blocked."
      : "2. Use only the Memmy Computer Use MCP tools `mcp_memmy_computer_use_list_apps`, `mcp_memmy_computer_use_get_app_state`, `mcp_memmy_computer_use_click`, `mcp_memmy_computer_use_type_text`, `mcp_memmy_computer_use_press_key`, and `mcp_memmy_computer_use_scroll`. If these tools are unavailable, stop and report the workflow as blocked; never substitute another desktop executor.",
    "3. Execute the gates below strictly in order. Maintain a visible checklist such as `G1 verified / G2 pending`; never search for a later action while an earlier gate is unresolved.",
    browserSteps ? "4. For browser gates, begin with browser_list_tabs/browser_snapshot and verify the actual state after each action. For desktop gates, use list_apps/get_app_state and the refreshed state returned by the action."
      : "4. Start with `list_apps` and `get_app_state`. Memmy Computer Use action tools return refreshed post-action state; use that result as verification evidence instead of immediately calling `get_app_state` again. Read state again only after an out-of-band UI change or when the action result lacks the evidence needed for the next gate.",
    browserSteps ? "5. Browser element references and desktop element indexes belong to the current observation. Re-observe after navigation, modal changes or stale targets, and locate each gate from live semantics."
      : "5. Element indexes are state-scoped. Use only an `element_index` from the latest returned state, and never reuse an index after a click, key action, scroll, navigation, modal change, or page reload.",
    "6. Recorded scrolls are navigation hints, not workflow gates. If a target is absent, scroll at most one viewport and inspect the state returned by that scroll; stop as soon as the target or its section anchor appears.",
    "7. If the live UI differs from the demonstration, adapt semantic localization but preserve the demonstrated intent and order. Do not guess missing values or choose approximate alternatives.",
    "",
    "## Ordered state gates",
    "",
    gateSections,
    "",
    "## Consequential-action guard",
    "",
    "- Before activating anything equivalent to Add to Bag, Save, Send, Submit, Delete, Checkout, or Pay, verify every earlier selection/input gate and summarize the visible final state.",
    "- Perform an allowed consequential action at most once. A click acknowledgement is not success; verify the resulting UI.",
    "- Adding to a bag never authorizes login, checkout, order submission, payment, credentials, verification codes, addresses, or changes to unrelated items.",
    "- If the current request is narrower than the recorded demonstration, stop at the current request's boundary even when the recording continued farther.",
    "",
    "## Success criteria",
    "",
    "- Every ordered gate has post-action UI evidence from the current run.",
    "- The visible end state satisfies the current request and is semantically equivalent to the demonstrated result.",
    "- No action outside the current request's authorization boundary occurred.",
    "",
    "Only after all three criteria are verified may the Agent report `COMPUTER_USE_RESULT: success`; otherwise it must report failure and the first unresolved gate.",
    "",
  ].join("\n");
}

export class ComputerHistoryApiError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

function waitForExit(child: ChildProcessWithoutNullStreams, timeoutMs: number): Promise<number | null> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve(child.exitCode);
  return new Promise((resolve) => {
    const done = (code: number | null) => {
      clearTimeout(timer);
      child.removeListener("exit", done);
      child.removeListener("close", done);
      resolve(code);
    };
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      // A signal is a request, not proof of termination. Wait for exit before
      // releasing the lifecycle lock or reporting that recording has stopped.
    }, timeoutMs);
    child.once("exit", done);
    child.once("close", done);
  });
}

function ensureHistoryFrontmatter(markdown: string, input: { title: string; sourceType: ComputerHistorySourceType }): string {
  if (markdown.startsWith("---\n")) {
    let result = markdown;
    if (!/^title:/m.test(result)) result = result.replace(/^---\n/, `---\ntitle: ${JSON.stringify(input.title)}\n`);
    if (/^source_type:/m.test(result)) result = result.replace(/^source_type:.*$/m, `source_type: ${input.sourceType}`);
    else result = result.replace(/^---\n/, `---\nsource_type: ${input.sourceType}\n`);
    return `${result.trim()}\n`;
  }
  return [
    "---",
    `title: ${JSON.stringify(input.title)}`,
    `source_type: ${input.sourceType}`,
    `captured_at: ${new Date().toISOString()}`,
    "---",
    "",
    markdown,
    "",
  ].join("\n");
}

function readSourceType(markdown: string): ComputerHistorySourceType {
  const value = readFrontmatterValue(markdown, "source_type");
  if (value === "captured" || value === "rollup" || value === "demo_fixture") return value;
  return "imported";
}

function nullableFrontmatterValue(markdown: string, key: string): string | null {
  const value = readFrontmatterValue(markdown, key);
  return value === "null" || value === "~" ? null : value;
}

function validSkillMemoryId(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 200 && /^[\w:.-]+$/u.test(value);
}

function cleanTitle(value: string): string {
  return value.replace(/[\r\n]+/g, " ").trim().slice(0, 120) || "Computer History";
}

function cleanUserRequest(value: string): string {
  const normalized = value.replace(/[\r\n]+/g, " ").trim();
  if (!normalized) throw new ComputerHistoryApiError(400, "user request is required");
  return normalized.slice(0, 500);
}


function slug(value: string): string {
  const normalized = value.toLowerCase().replace(/[^a-z0-9\u4e00-\u9fff]+/gu, "-").replace(/^-|-$/g, "");
  return normalized.slice(0, 48) || "history";
}

function timestampForPath(date = new Date()): string {
  return date.toISOString().replace(/\.\d{3}Z$/, "Z").replaceAll(":", "-");
}

function appendLog(current: string, next: string): string {
  const merged = current + next;
  return merged.length > MAX_LOG_CHARS ? merged.slice(-MAX_LOG_CHARS) : merged;
}


/**
 * A file shipped beside this module.
 *
 * Everything Computer History runs — the recorder, its Swift helper, the replay
 * script — is compiled or copied into the same tree as this file, so it is
 * found relative to the module rather than by searching upward for a
 * repository checkout that a packaged app does not have.
 */
function moduleFile(relative: string): string {
  return fileURLToPath(new URL(relative, import.meta.url));
}

let defaultComputerHistoryDemoService: ComputerHistoryDemoService | null = null;

export function getComputerHistoryDemoService(): ComputerHistoryDemoService {
  defaultComputerHistoryDemoService ??= new ComputerHistoryDemoService();
  return defaultComputerHistoryDemoService;
}
