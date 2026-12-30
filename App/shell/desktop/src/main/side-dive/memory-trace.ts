import { createHash } from "node:crypto";
import { WorkTiming } from "./work-timing.js";
import { recordedDay } from "./calendar-day.js";
import { join } from "node:path";
import { createRotatingWriter } from "./rotating-log-file.js";
import type { RecallEvent, IndexStatus } from "./realtime-memory.js";

export const traceChannel = "memmy:side-dive:memory-debug";
export type TraceRow = RecallEvent & { at: number; seq: number; count?: number };
export type TraceView = {
  session: string;
  index?: IndexStatus;
  events: TraceRow[];
  tool: string;
};

function scrub(text: string): string {
  if (/password|密码|口令|密钥|api[_ -]?key|token|cookie|authorization|bearer|sk-[\w-]{8,}|BEGIN .*KEY/i.test(text)) return "[敏感查询已隐藏]";
  return text.slice(0, 256).replace(/https?:\/\/\S+|\S+@\S+|\d{7,}|[a-zA-Z0-9_-]{24,}/g, "•••");
}
const textMetrics = new Set(["mode", "status", "fallback", "action", "transportState", "blockedReason", "dateKind",
  "lastBusiness", "inputKind", "inputSource", "networkQuality", "triggerType", "triggerMetric"]);
const fields = new Set(["combined", "firstGuidance", "receiptBytes", "deferred", "partial", "localMs", "applicationMs", "before", "concurrent", "peak", "rejected", "revision", "admittedAt", "executed", "mode",
  "complete", "entries", "apps", "parsed", "changed", "removed", "scanMs", "matchUs", "verifyUs", "lookupMs",
  "targetMs", "accessMs", "dispatchMs", "launchMs", "foregroundMs", "foreground", "launched",
  "inputAcks", "memoryUpdates", "contextRequests", "commandBatches", "toolCalls", "otherPackets", "lastBusiness",
  "inputKind", "activeTasks", "pendingCommands", "pendingLookups", "awaitingFrame", "offered", "incompleteGroup",
  "draining", "labels", "beforeVisible", "layoutToVisibleMs", "receiveToVisibleMs", "receiveToExpandedMs",
  "receiveToDispatchMs", "overflow", "anchored", "expandedMs",
  "returnedUnits", "keywordMs", "fusionMs", "vectorSearches", "vectorHits", "vectorCount", "vectorMs", "windowMs",
  "inputSource", "projectCollision", "projectResolved", "ambiguousProject", "filtered_identifier", "projectNear",
  "projectChecked", "projectKept", "projectSplit", "projectPrefix", "projectArtifact", "projectIdentifier", "projectExplicit", "segmentationRetry",
  "filtered_project", "filtered_code", "filtered_date", "rechecked", "hasProgress", "sensitive", "queryMs", "dim", "keywords", "stored", "dense", "eligible", "local", "scored",
  "storageError", "dbMs", "rerankMs", "totalMs", "fallback", "quietMs", "admitted", "betweenTurns",
  "pendingText", "paused", "continuing", "pendingTask", "speaking", "resumed", "taskId", "hasTitle", "hasRequest",
  "queuedMs", "packets", "maxPollGapMs", "maxPollMs", "captureAgeMs", "dispatchDelayMs", "batch", "rttMs",
  "fresh", "redelivered", "revalidated", "pendingWrites", "pendingAudioBytes", "businessGapMs", "controlGapMs", "pollGapMs",
  "controlMessageCount", "physicalInputChanged", "transportState", "wouldRecover", "blockedReason", "action", "recoveredNaturally",
  "networkQuality", "triggerType", "triggerMetric", "abnormalSamples", "normalSamples", "warningDurationMs",
  "audioPackets", "audioPacketsDelta", "videoFrames", "videoFramesDelta", "videoPackets", "audioLoss", "videoLoss",
  "disconnected", "bufferedAmount", "merged", "retained", "durationMs", "line", "lines", "status", "remaining", "noGain", "reused", "page", "candidates", "initialCandidates", "relativeDate",
  "dateKind", "dateNormalized", "dateExpanded", "dateConflict", "dateCandidateConflicts", "dateMs",
  "expansion", "expansionError", "expansionTimeout", "expansionMs", "replyId", "drawingId", "visibleCount",
  "workX", "workY", "workWidth", "workHeight", "display", "x", "y", "width", "height", "paintMs", "layoutMs"]);

// Disk only. Offsets are [start, end) in the normalized source text.
function loggedHits(metrics: RecallEvent["metrics"], count: number) {
  if (!metrics || !count) return;
  return ["hit1", "hit2", "hit3", "hit4"].slice(0, count).flatMap(key => {
    const id = metrics[key + "Id"], source = metrics[key + "Source"], createdAt = recordedDay(metrics[key + "CreatedAt"]);
    const start = metrics[key + "Start"], end = metrics[key + "End"], length = metrics[key + "Length"];
    if (typeof id !== "string" || !/^[\w-]{1,96}$/.test(id) ||
        typeof source !== "string" || !/^[\w.-]{1,48}$/.test(source) ||
        !createdAt ||
        typeof start !== "number" || typeof end !== "number" || typeof length !== "number" ||
        !(start >= 0 && end > start && end <= length)) return [];
    const fieldType = metrics[key + "FieldType"], fingerprint = metrics[key + "Fingerprint"];
    const dateSource = metrics[key + "DateSource"];
    const ranks = Object.fromEntries(["KeywordRank", "DenseRank", "FusedRank", "RankBefore", "RankAfter"].flatMap(name => {
      const rank = metrics[key + name];
      return typeof rank === "number" ? [[name[0].toLowerCase() + name.slice(1), rank]] : [];
    }));
    return [{ id, source, createdAt, start, end, length, ...ranks,
      ...(typeof dateSource === "string" && /^(body|attachment|created|none)$/.test(dateSource) && { dateSource }),
      ...(typeof fieldType === "string" && /^(userText|agentText|summary|observation)$/.test(fieldType) && { fieldType }),
      ...(typeof fingerprint === "string" && /^[a-f0-9]{64}$/.test(fingerprint) && { fingerprint }) }];
  });
}

export function publicRow(row: TraceRow) {
  const { references: _raw, ...safe } = row;
  return safe;
}

export class MemoryTrace {
  readonly view: TraceView;
  private writer;
  private seq = 0;
  private queue: string[] = [];
  private closed = false;
  private lastProgress = "";
  private tasks = new Map<number, {
    start: number; last: number; calls: number; gap: number; visible?: number; answer?: number; status?: string;
    paused?: number; pausedMs?: number; progress: number; businessGap: number; replyId?: number;
  }>();
  private active = new Set<number>();
  private readonly work = new WorkTiming();
  private application?: Pick<TraceRow, "peer" | "turn" | "call" | "task">;
  private current?: Pick<TraceRow, "peer" | "turn">;
  private overlaySeen = false;
  private clock?: {
    start: number; last: number; longest: number; feedback?: number; meaningful?: number;
    firstResult?: number; firstLookup?: number; lastReceipt?: number; lastAck?: number;
    lastCall?: string; firstPartial?: number; firstFinal?: number;
    afterReceipt?: number; afterAck?: number; calls: number; noGain: number; lastStatus?: string; replyId?: number;
  };
  private calls = new Map<string, { task?: number; fingerprints?: string[] }>();
  private evidence = new Map<number, Set<string>>();
  constructor(directory: string, session: string) {
    this.view = { session, events: [], tool: "waiting" };
    this.writer = createRotatingWriter({ filePath: join(directory, "side-dive-memory.jsonl"),
      maxFiles: 3, maxSize: 2 * 1024 * 1024, mode: 0o600 });
  }

  visual(stage: string, reason: string, metrics: Record<string, number>) {
    const origin = stage.startsWith("app_") && this.application ? this.application : this.current;
    if (!origin) return;
    this.record({ ...origin, diskOnly: true, stage, reason, metrics });
  }

  // The clock starts at the local endpoint estimate, not at the first tool
  // call. A transport ACK is never counted as a user-visible response.
  private timing(row: TraceRow, quiet?: number) {
    const { stage, reason, turn, peer, at } = row;
    if (stage === "voice") this.clock = undefined;
    if (!this.current || this.current.peer !== peer || this.current.turn !== turn) {
      if (!this.current) this.clock = undefined;
      return;
    }
    if (stage === "typing" || quiet != null) {
      this.clock = { start: quiet ?? at, last: quiet ?? at, longest: 0, calls: 0, noGain: 0 };
    }
    const c = this.clock;
    if (!c) return;
    if (stage === "lookup") { c.firstLookup ??= at; c.calls++; }
    if (stage === "sent" && !reason) {
      c.lastReceipt = at;
      c.lastCall = row.call;
      c.lastAck = c.afterReceipt = c.afterAck = undefined;
      if (row.metrics?.status && row.metrics.status !== "found") c.noGain++;
    }
    if (stage === "result_accepted" && row.call === c.lastCall && c.lastReceipt != null) c.lastAck = at;
    const action = stage === "action_dispatched" && !["mark", "move", "wait", "stop"].includes(reason ?? "");
    const answer = stage === "reply_visible" && (row.metrics?.replyId == null || row.metrics.replyId !== c.replyId);
    if (answer && typeof row.metrics?.replyId === "number") c.replyId = row.metrics.replyId;
    const meaningful = answer || action;
    const visible = meaningful || stage === "status_visible";
    if (visible || stage === "task_finished" || stage === "task_done") {
      const kind = stage + "/" + reason;
      if (visible && (stage !== "status_visible" || c.lastStatus !== kind)) {
        c.feedback ??= at;
        if (meaningful) c.meaningful ??= at;
        if (meaningful) {
          if (reason === "progress") c.firstPartial ??= at;
          else if (reason !== "clarification") c.firstFinal ??= at;
          if (reason !== "clarification" && reason !== "progress") c.firstResult ??= at;
          if (c.lastReceipt != null) c.afterReceipt ??= at - c.lastReceipt;
          if (c.lastAck != null) c.afterAck ??= at - c.lastAck;
        }
        c.lastStatus = kind;
        c.longest = Math.max(c.longest, at - c.last);
        c.last = at;
      }
      const since = (value?: number) => value == null ? undefined : Math.max(0, value - c.start);
      return { elapsedMs: since(at), firstFeedbackMs: since(c.feedback), firstMeaningfulMs: since(c.meaningful),
        firstPartialMs: since(c.firstPartial), firstAnswerOrActionMs: since(c.firstFinal),
        firstResultMs: since(c.firstResult), longestSilenceMs: Math.max(c.longest, at - c.last),
        firstLookupMs: since(c.firstLookup), calls: c.calls, noGain: c.noGain,
        receiptToResultMs: c.afterReceipt, ackToResultMs: c.afterAck };
    }
  }

  overlay(source: "marks" | "reply" | "clarification") {
    if (!this.current) return;
    if (!this.overlaySeen || source === "clarification") {
      this.record({ ...this.current, diskOnly: true, stage: this.overlaySeen ? "clarification_visible" :
        "first_overlay_visible", reason: source });
      this.overlaySeen = true;
    }
  }

  // Associate only unambiguous active tasks. Count content delivered to the
  // transport, not accepted answers. Digests never leave this session.
  private attribution(row: TraceRow) {
    const { stage, peer, call, turn, metrics, references } = row;
    if (stage === "registering" || stage === "invalidated" || stage === "peer_closed" || stage === "peer_error") {
      this.active.clear();
      this.current = undefined;
      this.calls.clear();
      this.evidence.clear();
    }
    if (stage === "voice" || stage === "typing" || (stage === "task_active" && row.reason === "resume")) {
      this.current = { peer, turn };
      this.overlaySeen = false;
    }
    const id = typeof metrics?.taskId === "number" ? metrics.taskId : undefined;
    if (stage === "task_active" && id != null) this.active.add(id);
    if (id != null && stage.startsWith("task_") && stage !== "task_active") {
      this.active.delete(id);
      if (stage !== "task_queued" && stage !== "task_done") this.evidence.delete(id);
    }
    const task = row.scope && row.scope !== "task" ? undefined :
      id ?? row.task ?? (peer && this.active.size === 1 ? this.active.values().next().value : undefined);
    if (stage === "task_finished") this.active.clear();
    if (call && stage === "lookup") {
      if (this.calls.size >= 64) this.calls.delete(this.calls.keys().next().value!);
      this.calls.set(call, { task });
    }
    const lookup = call ? this.calls.get(call) : undefined;
    if (!lookup || lookup.task == null) return { task: lookup ? undefined : task };
    if (stage === "retrieved" && references && !row.reason)
      lookup.fingerprints = references.map(text => createHash("sha256").update(text.trim().replace(/\s+/g, " ")).digest("hex"));
    if (stage !== "sent" || !lookup.fingerprints || !this.active.has(lookup.task)) return { task: lookup.task };
    const seen = this.evidence.get(lookup.task) ?? new Set<string>();
    if (!this.evidence.has(lookup.task) && this.evidence.size >= 16) this.evidence.delete(this.evidence.keys().next().value!);
    this.evidence.set(lookup.task, seen);
    let added = 0;
    for (const digest of lookup.fingerprints) {
      if (seen.has(digest)) continue;
      if (seen.size >= 128) seen.delete(seen.values().next().value!);
      seen.add(digest);
      added++;
    }
    const fresh = typeof metrics?.fresh === "number" ? metrics.fresh : added;
    const replay = typeof metrics?.redelivered === "number" ? metrics.redelivered : 0;
    return { task: lookup.task, newReferences: fresh, repeatedReferences: lookup.fingerprints.length - fresh - replay,
      redeliveredReferences: replay };
  }

  // Separate from the per-utterance clock. A speaker may pause or a peer
  // may reconnect without ending the same active task.
  private taskTiming(row: TraceRow, task?: number) {
    const { stage, at, reason } = row;
    if (stage === "invalidated" || (stage === "registered" && !row.metrics?.continuing)) this.tasks.clear();
    if (task == null) return;
    if (stage === "task_active" && !this.tasks.has(task)) {
      if (this.tasks.size >= 16) this.tasks.delete(this.tasks.keys().next().value!);
      this.tasks.set(task, { start: at, last: at, gap: 0, calls: 0, progress: at, businessGap: 0 });
    }
    const clock = this.tasks.get(task);
    if (!clock) return;
    if (clock.paused != null) {
      if (stage === "task_removed" || stage === "task_hidden" || stage === "task_done") this.tasks.delete(task);
      if (stage !== "task_active") return;
      const pause = at - clock.paused;
      clock.pausedMs = (clock.pausedMs ?? 0) + pause;
      clock.start += pause;
      clock.last += pause;
      clock.progress += pause;
      clock.paused = undefined;
    }
    if (stage === "lookup") clock.calls++;
    const end = ["task_hidden", "task_removed", "task_done", "task_finished", "task_inactive"].includes(stage);
    const action = stage === "action_dispatched" && !["mark", "wait", "move", "stop"].includes(reason ?? "");
    const status = stage === "status_visible" && clock.status !== reason;
    const answer = stage === "reply_visible" && (row.metrics?.replyId == null || row.metrics.replyId !== clock.replyId);
    if (answer && typeof row.metrics?.replyId === "number") clock.replyId = row.metrics.replyId;
    if (status) clock.status = reason;
    const progress = stage === "lookup" || stage === "sent" || stage === "command_offered" && reason !== "wait";
    if (progress || action) {
      clock.businessGap = Math.max(clock.businessGap, at - clock.progress);
      clock.progress = at;
    }
    const visible = answer || action || status;
    if (visible) {
      clock.gap = Math.max(clock.gap, at - clock.last);
      clock.last = at;
      clock.visible ??= at - clock.start;
      if (action || (answer && reason !== "clarification" && reason !== "progress")) clock.answer ??= at - clock.start;
    }
    if (stage === "task_queued") clock.paused = at;
    else if (end) this.tasks.delete(task);
    else if (!visible && !stage.startsWith("stall_") && !stage.startsWith("recovery_")) return;
    return { elapsedMs: at - clock.start, pausedMs: clock.pausedMs ?? 0, firstVisibleMs: clock.visible, firstResultMs: clock.answer,
      longestSilenceMs: Math.max(clock.gap, at - clock.last), calls: clock.calls,
      longestBusinessGapMs: Math.max(clock.businessGap, at - clock.progress) };
  }

  record(event: RecallEvent) {
    if (this.closed) return;
    const { stage, peer, turn, query, call, reason, elapsedMs, references, index } = event;
    if (stage === "command_offered" && reason === "open_app") this.application = { peer, turn, call, task: event.task };
    else if (stage === "command_offered" || stage === "peer_closed" || stage === "peer_error" || stage === "invalidated" ||
        (call && this.application?.call === call && (stage === "action_dispatched" || stage === "action_declined")))
      this.application = undefined;
    if (index) {
      this.view.index = index;
      const progress = [index.state, Math.floor(index.indexed / 500), index.total, index.failed, index.modelReady, index.scanning, index.persistent].join("-");
      if (progress === this.lastProgress) return;
      this.lastProgress = progress;
    }
    const metrics = event.metrics && Object.fromEntries(Object.entries(event.metrics)
      .filter(([k, v]) => fields.has(k) && (typeof v === "number" || (textMetrics.has(k) && /^[a-z_]{1,32}$/.test(v)))));
    const row: TraceRow = {
      seq: ++this.seq, at: Date.now(), stage, peer, turn, elapsedMs, reason, index, metrics,
      call: call && createHash("sha256").update(call).digest("hex").slice(0, 16),
      query: query && scrub(query), count: references?.length, references,
    };
    if (["registered", "registering", "tool_unavailable", "peer_closed", "peer_error"].includes(stage)) this.view.tool = stage;
    if (stage === "invalidated") this.view.events = [];
    if (!index && !event.diskOnly) {
      this.view.events.push(row);
      if (this.view.events.length > 100) this.view.events.shift();
    }
    const hits = loggedHits(event.metrics, row.count ?? 0);
    const voiceEndEstimate = stage === "voice_quiet" && typeof metrics?.quietMs === "number"
      ? row.at - metrics.quietMs : undefined;
    const attribution = this.attribution({ ...row, task: event.task, scope: event.scope });
    const line = JSON.stringify({ time: new Date(row.at).toISOString(), session: this.view.session,
      model: event.metrics?.model === "Xenova/bge-small-zh-v1.5" ? event.metrics.model : this.view.index?.model, provider: "local", ...publicRow(row), hits, voiceEndEstimate,
      ...attribution, scope: event.scope, work: this.work.record(row, attribution.task, voiceEndEstimate, event.dispatchAt),
      taskTiming: this.taskTiming(row, attribution.task), timing: this.timing(row, voiceEndEstimate) });
    this.queue.push(line + "\n");
    if (this.queue.length === 1) setImmediate(() => this.flush());
  }
  private flush() {
    if (this.queue.length) this.writer.write(this.queue.splice(0).join(""));
  }
  close() {
    if (this.closed) return;
    this.closed = true;
    this.flush();
    this.writer.close();
    this.view.events = [];
    this.evidence.clear();
    this.calls.clear();
  }
}
