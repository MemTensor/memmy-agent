import type { CaptureQualityFields } from "./mac/capture-quality.js";
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { discoverMemmyMemoryConnection, discoverMemmyMemoryUserId } from "../../memmy-memory/discovery.js";

export type ChatSource = "wechat" | "other" | "unknown";

export interface HistoryEvidence {
  id: string;
  historyId?: string;
  sourceDigest?: string;
  captureQuality?: CaptureQualityFields;
  title: string;
  summary?: string;
  content: string;
  revision: string;
  startedAt: string;
  endedAt: string;
  applications: string[];
  summaryWindow?: "10min" | "6h";
  requiresWeChatConsent?: string;
  chatSource?: ChatSource;
  rawDigest?: string;
  summarySource?: "computer_history_evidence" | "model_narrated_computer_history";
  parentSourceRecordIds?: string[];
}

export interface HistorySkillGroup {
  id: string;
  revision: string;
  sourceRecordIds: string[];
  actions: Array<{ sourceRecordId: string; text: string }>;
}

function evidenceProvenance(item: HistoryEvidence) {
  const provenance = {
    applications: item.applications, historyId: item.historyId ?? item.id,
    summaryWindow: item.summaryWindow ?? "10min",
    summarySource: item.summarySource ?? "model_narrated_computer_history",
    summaryFactCheck: "not_independently_verified",
  };
  if (!item.captureQuality) return provenance;
  // The evidence body already includes capture statistics. The optional structured
  // copy must fit Memory's provenance limit without changing existing source fields.
  const withQuality = { ...provenance, ...item.captureQuality };
  return JSON.stringify(withQuality).length <= 4_000 ? withQuality : provenance;
}

interface ParentReceipt {
  rawDigest?: string;
  revision: string;
  source: ChatSource;
}

interface SkillRetry {
  revision: string;
  sourceRevisions: string;
  attempts: number;
  nextAttemptAt: number;
  error: string;
}

interface SyncState {
  clearedWindow?: { segmentId: string; rollupId: string };
  /** The local namespace this machine's History evidence already uses. */
  namespaceUserId?: string;
  synced: Record<string, string>;
  /** At most one server-reported version per synced segment, independent of upload deduplication. */
  parentReceipts: Record<string, ParentReceipt>;
  skipped: Record<string, string>;
  sourceDigests?: Record<string, string>;
  /** Persist source IDs before posting, so a crash cannot lose revocations. */
  pendingUpserts: Record<string, string>;
  /** Permanent source tombstones prevent stale directory scans from re-uploading. */
  deleted: Record<string, string>;
  deleteAck: Record<string, string>;
  memoryIds: Record<string, string>;
  skillGroups: Record<string, { revision: string; sourceRecordIds: string[]; skillId?: string }>;
  pendingSkillGroups: Record<string, HistorySkillGroup>;
  /** A failed source needs recovery, not another suggestion on every event. */
  skillRetries: Record<string, SkillRetry>;
}

type SyncPayload = {
  action: "upsert" | "delete";
  source: "computer_history";
  sourceRecordId: string;
  revision: string;
  title?: string;
  summary?: string;
  content?: string;
  startedAt?: string;
  endedAt?: string;
  provenance?: Record<string, unknown>;
  parentSourceRecordIds?: string[];
  namespace: { source: "memmy"; profileId: "default"; userId: string };
};

type ProcessedL1Summary = { revision: string; title: string; text: string };
export type LinkedL1Summary = ProcessedL1Summary & { memoryId: string; parentRevisions?: Array<[string, string]> };
type HistoryL1Summary = (ProcessedL1Summary & { status: "ready" })
  | { status: "skipped"; revision: string };

type StatusPayload = {
  includeL1Summary?: boolean;
  source: "computer_history";
  sourceRecordIds: string[];
  skillIds: string[];
  namespace: SyncPayload["namespace"];
};
type StatusResult = {
  evidence: Array<{ sourceRecordId: string; id?: string; status: "activated" | "deleted" | "missing";
    sourceRevision?: string; parentRevisions?: Array<[string, string]>; l1Summary?: ProcessedL1Summary; skippedSummaryRevision?: string }>;
  skills: Array<{ id: string; status: "activated" | "resolving" | "archived" | "deleted" | "missing" }>;
};

/** History text never leaves the machine through this adapter. */
async function postEvidence(payload: SyncPayload): Promise<{ id: string; status?: "activated" | "deleted"; revision?: string }> {
  const connection = discoverMemmyMemoryConnection();
  const url = new URL("/api/v1/evidence/sync", connection.baseUrl);
  const host = url.hostname.replace(/^\[|\]$/gu, "");
  if (url.protocol !== "http:" || !["127.0.0.1", "::1"].includes(host)
    || url.username || url.password) {
    throw new Error("History evidence sync requires a local loopback Memory service");
  }
  const response = await fetch(url, {
    method: "POST",
    redirect: "error",
    headers: {
      "content-type": "application/json",
      ...(connection.token ? { authorization: `Bearer ${connection.token}` } : {}),
    },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(8_000),
  });
  if (!response.ok) throw new Error(`local Memory evidence sync failed (${response.status})`);
  const result: unknown = await response.json();
  if (!result || typeof result !== "object" || typeof (result as { id?: unknown }).id !== "string") {
    throw new Error("local Memory evidence sync returned no memory ID");
  }
  return result as { id: string };
}

const deferredSkillReasons = ["source meaningful memory requires retry", "source summary model is not configured",
  "source meaningful memory is still processing or requires retry", "Skill evolution is disabled",
  "evolution model is not configured"];
const isDeferredSkillError = (message: string) => deferredSkillReasons.some((reason) =>
  message === `local Memory Skill suggestion failed (409): ${reason}`);

async function suggestSkill(payload: {
  source: "computer_history"; groupId: string; revision: string;
  sourceRecordIds: string[]; actions: HistorySkillGroup["actions"];
  namespace: SyncPayload["namespace"];
}): Promise<{ status: "active" | "candidate" | "skipped" | "pending"; id?: string }> {
  const connection = discoverMemmyMemoryConnection();
  const url = new URL("/api/v1/evidence/skills/suggest", connection.baseUrl);
  const host = url.hostname.replace(/^\[|\]$/gu, "");
  if (url.protocol !== "http:" || !["127.0.0.1", "::1"].includes(host)
    || url.username || url.password) {
    throw new Error("History Skill suggestion requires a local loopback Memory service");
  }
  const response = await fetch(url, { method: "POST", redirect: "error",
    headers: { "content-type": "application/json",
      ...(connection.token ? { authorization: `Bearer ${connection.token}` } : {}) },
    body: JSON.stringify(payload), signal: AbortSignal.timeout(30_000) });
  if (!response.ok) {
    // Keep known, actionable service reasons without exposing source text or
    // arbitrary upstream model errors through the settings page.
    const body: unknown = await response.json().catch(() => null);
    const error = body && typeof body === "object" ? (body as { error?: unknown }).error : null;
    const message = error && typeof error === "object" ? (error as { message?: unknown }).message : null;
    const knownReasons = ["source meaningful memory requires retry", "source summary model is not configured",
      "source meaningful memory is still processing or requires retry", "Skill evolution is disabled",
      "evolution model is not configured", "source evidence changed during suggestion"];
    const reason = typeof message === "string" && knownReasons.includes(message) ? `: ${message}` : "";
    throw new Error(`local Memory Skill suggestion failed (${response.status})${reason}`);
  }
  const result: unknown = await response.json();
  if (!result || typeof result !== "object" || !["active", "candidate", "skipped", "pending"].includes((result as { status?: string }).status ?? "")) {
    throw new Error("local Memory Skill suggestion returned an invalid result");
  }
  return result as { status: "active" | "candidate" | "skipped" | "pending"; id?: string };
}

async function fetchStatus(payload: StatusPayload): Promise<StatusResult> {
  const connection = discoverMemmyMemoryConnection();
  const url = new URL("/api/v1/evidence/status", connection.baseUrl);
  const host = url.hostname.replace(/^\[|\]$/gu, "");
  if (url.protocol !== "http:" || !["127.0.0.1", "::1"].includes(host)
    || url.username || url.password) {
    throw new Error("History status reconciliation requires a local loopback Memory service");
  }
  const response = await fetch(url, { method: "POST", redirect: "error",
    headers: { "content-type": "application/json",
      ...(connection.token ? { authorization: `Bearer ${connection.token}` } : {}) },
    body: JSON.stringify(payload), signal: AbortSignal.timeout(8_000) });
  if (!response.ok) throw new Error(`local Memory evidence status failed (${response.status})`);
  const result: unknown = await response.json();
  if (!result || typeof result !== "object" || !Array.isArray((result as StatusResult).evidence)
    || !Array.isArray((result as StatusResult).skills)) {
    throw new Error("local Memory evidence status returned an invalid result");
  }
  return result as StatusResult;
}

/** Pausing sync stops new submissions. Explicit deletions still reach Memory. */
export class HistoryMemoryAdapter {
  private readonly stateFile: string;
  private readonly state: SyncState;
  private readonly timer: ReturnType<typeof setInterval>;
  private pending: Promise<void> | null = null;
  private reschedule = false;
  private closed = false;
  private stateCorrupt = false;
  private stateNeedsPersistence = false;
  private lastError: string | null = null;
  private lastSkillError: string | null = null;
  private lastSyncedAt: string | null = null;
  private statusCursor = 0;
  private needsGroupedStatus = false;

  constructor(private readonly input: {
    historyDirectory: string;
    enabled(): boolean;
    listEvidence(onError?: (error: unknown) => void): HistoryEvidence[];
    chatConsentId?: () => string | null;
    onSummaries?: (items: ReadonlyMap<string, LinkedL1Summary>, consentAtRequest: string | null, pageRevisions: ReadonlyMap<string, string>) => void;
    listSkillGroups?: () => HistorySkillGroup[];
    onSkillCandidate?: (group: HistorySkillGroup, skillId: string | null, previousSkillId?: string) => void;
    mayUpload?: (item: HistoryEvidence) => boolean;
    post?: (payload: SyncPayload) => Promise<void | Awaited<ReturnType<typeof postEvidence>>>;
    suggest?: typeof suggestSkill;
    status?: typeof fetchStatus;
    userId?: () => string;
  }) {
    this.stateFile = path.join(input.historyDirectory, "memory-sync-state.json");
    this.state = this.readState();
    this.timer = setInterval(() => this.schedule(), 60_000);
    this.timer.unref();
    if (input.enabled() || Object.keys(this.state.deleted).length
      || Object.keys(this.state.synced).length || Object.keys(this.state.pendingUpserts).length) this.schedule();
  }

  schedule(): void {
    if (this.closed) return;
    if (this.pending) { this.reschedule = true; return; }
    // Install the guard before flush can schedule work and start a second overlapping flush.
    this.pending = Promise.resolve().then(() => this.flush()).catch((error) => {
      // History remains usable when Memory is absent, old or temporarily down.
      this.lastError = error instanceof Error ? error.message : String(error);
      console.warn(`[computer-history] Memory evidence sync deferred: ${this.lastError}`);
    }).finally(() => {
      this.pending = null;
      if (this.reschedule && !this.closed) {
        this.reschedule = false;
        queueMicrotask(() => this.schedule());
      }
    });
  }

  async flushNow(): Promise<void> {
    this.schedule();
    do {
      const active = this.pending;
      if (active) await active;
      await Promise.resolve();
    } while (this.pending || this.reschedule);
  }

  status(): { lastSyncedAt: string | null; error: string | null; skillError: string | null; pendingDeletionCount: number } {
    return { lastSyncedAt: this.lastSyncedAt, error: this.lastError, skillError: this.lastSkillError,
      pendingDeletionCount: Object.entries(this.state.deleted)
        .filter(([id, revision]) => this.state.deleteAck[id] !== revision).length };
  }

  recordClear(segmentId: string, rollupId: string): void {
    this.state.clearedWindow = { segmentId, rollupId };
    this.writeState();
  }

  /** A time bucket still names its Markdown after a clear. A new recording
   * must never reuse an external source key that Memory may have tombstoned. */
  newSourceId(historyId: string): string {
    const window = this.state.clearedWindow;
    if (!this.state.deleted[historyId] && historyId !== window?.segmentId && historyId !== window?.rollupId) return historyId;
    return historyId.replace(/-(10min|6h)-summary$/u, (suffix) => `~${randomUUID()}${suffix}`);
  }

  memoryIdFor(historyId: string): string | undefined {
    return !this.state.deleted[historyId]
      ? this.state.memoryIds[historyId] : undefined;
  }

  /** A local file supplies its own version. Without it, only an exact server receipt can stand in. */
  rollupParent(id: string, file?: ParentReceipt): ParentReceipt | undefined {
    if (this.stateCorrupt || this.stateNeedsPersistence || this.state.deleted[id] || this.state.pendingUpserts[id]) return;
    const submitted = this.state.synced[id];
    const receipt = this.state.parentReceipts[id];
    if (receipt && receipt.revision !== submitted) return;
    if (file && submitted && submitted !== file.revision) return;
    return file ?? receipt;
  }

  /** A newer server version invalidates local provenance, including state written before receipts existed. */
  private observeParentRevision(id: string, revision: string): void {
    const submitted = this.state.synced[id];
    if (!submitted || !id.endsWith("-10min-summary") || this.state.deleted[id]) return;
    if (revision > (this.state.parentReceipts[id]?.revision ?? submitted)) {
      this.state.parentReceipts[id] = { revision, source: "unknown" };
      this.writeState();
    }
  }

  /** Resolve equal or restored file timestamps against the last submitted input.
   * Record its digest in the same durable write as the pending revision. */
  evidenceRevision(id: string, revision: string, digest: string): string {
    const last = this.state.pendingUpserts[id] ?? this.state.synced[id];
    const previous = this.state.sourceDigests?.[id];
    // A receipt predating sourceDigests cannot authenticate today's file,
    // even when a restore preserved the exact modification time.
    if (!last || revision > last) return revision;
    return previous === digest ? last : new Date(Date.parse(last) + 1).toISOString();
  }

  isSkipped(id: string, revision: string): boolean {
    return !!this.memoryIdFor(id) && this.state.skipped[id] === revision && this.state.synced[id] === revision;
  }

  private readSummary(item: StatusResult["evidence"][number]): HistoryL1Summary | undefined {
    if (item.status !== "activated" || !item.id) return undefined;
    if (typeof item.skippedSummaryRevision === "string") return { status: "skipped", revision: item.skippedSummaryRevision };
    const summary = item.l1Summary;
    if (summary && typeof summary.revision === "string" && typeof summary.title === "string"
      && typeof summary.text === "string" && summary.text.trim()) return { ...summary, status: "ready" };
    return undefined;
  }

  /** A deleted History must not be re-uploaded after a retry or restart. */
  remove(id: string): void {
    this.markDeleted(id, false);
  }

  private markDeleted(id: string, confirmedByMemory: boolean): void {
    if (!id.endsWith("-10min-summary") && !id.endsWith("-6h-summary")) return;
    if (!this.input.enabled() && !this.state.synced[id] && !this.state.pendingUpserts[id]) return;
    delete this.state.skipped[id];
    delete this.state.parentReceipts[id];
    if (this.state.sourceDigests) delete this.state.sourceDigests[id];
    this.state.deleted[id] = new Date().toISOString();
    delete this.state.pendingUpserts[id];
    delete this.state.memoryIds[id];
    for (const [groupId, group] of Object.entries(this.state.skillGroups)) {
      if (!group.sourceRecordIds.includes(id)) continue;
      this.input.onSkillCandidate?.({ id: groupId, revision: group.revision,
        sourceRecordIds: group.sourceRecordIds, actions: [] }, null, group.skillId);
      delete this.state.skillGroups[groupId];
    }
    for (const [groupId, group] of Object.entries(this.state.pendingSkillGroups)) {
      if (group.sourceRecordIds.includes(id)) {
        delete this.state.pendingSkillGroups[groupId];
        delete this.state.skillRetries[groupId];
      }
    }
    if (confirmedByMemory) {
      // A paused status check already confirmed the deletion. Do not send it back.
      this.state.deleteAck[id] = this.state.deleted[id];
      delete this.state.synced[id];
      this.writeState();
      return;
    }
    delete this.state.deleteAck[id];
    try { this.writeState(); } finally { this.schedule(); }
  }

  /** Explicitly revoke all evidence. Pausing sync must not call this. */
  revokeAll(): void {
    this.state.skipped = {};
    this.state.parentReceipts = {};
    this.state.sourceDigests = {};
    for (const id of new Set([...Object.keys(this.state.synced), ...Object.keys(this.state.pendingUpserts)])) {
      this.state.deleted[id] ??= new Date().toISOString();
      delete this.state.memoryIds[id];
      delete this.state.deleteAck[id];
    }
    for (const [groupId, group] of Object.entries(this.state.skillGroups)) {
      this.input.onSkillCandidate?.({ id: groupId, revision: group.revision,
        sourceRecordIds: group.sourceRecordIds, actions: [] }, null, group.skillId);
    }
    this.state.skillGroups = {};
    this.state.pendingSkillGroups = {};
    this.state.skillRetries = {};
    this.state.pendingUpserts = {};
    try { this.writeState(); } finally { this.schedule(); }
  }

  async close(): Promise<void> {
    this.closed = true;
    clearInterval(this.timer);
    await this.pending;
  }

  private async flush(): Promise<void> {
    if (this.stateCorrupt) throw new Error("History Memory sync state is unreadable; refusing to re-upload evidence");
    const errors = new Set<string>();
    const skillErrors = new Set<string>();
    const failedEvidence = new Set<string>();
    const errorMessage = (error: unknown) => error instanceof Error ? error.message : String(error);
    // Retry unsaved acknowledgements even when all sources are acked in RAM.
    // Disk failures hold new uploads, but must not prevent remote revocations.
    if (this.stateNeedsPersistence) {
      try { this.writeState(); } catch (error) { errors.add(errorMessage(error)); }
    }
    const post = this.input.post ?? postEvidence;
    const discoveredUserId = this.input.userId?.() ?? discoverMemmyMemoryUserId();
    // Keep the namespace already used for this machine's History. A later
    // config user id must not fork new copies or miss the rows a clear deletes.
    if (!this.state.namespaceUserId && (Object.keys(this.state.synced).length || Object.keys(this.state.deleted).length
      || Object.keys(this.state.pendingUpserts).length)) {
      this.state.namespaceUserId = discoveredUserId;
      try { this.writeState(); } catch (error) { errors.add(errorMessage(error)); }
    }
    const userId = this.state.namespaceUserId || discoveredUserId;
    const namespace = { source: "memmy" as const, profileId: "default" as const, userId };
    const flushDeletes = async () => {
      let complete = true;
      for (const [id, revision] of Object.entries(this.state.deleted)) {
        if (this.state.deleteAck[id] === revision) continue;
        try {
          await post({ action: "delete", source: "computer_history", sourceRecordId: id, revision, namespace });
          this.lastSyncedAt = new Date().toISOString();
          this.state.deleteAck[id] = revision;
          delete this.state.parentReceipts[id];
          delete this.state.synced[id];
          delete this.state.memoryIds[id];
          delete this.state.pendingUpserts[id];
          this.writeState();
        } catch (error) {
          complete = false;
          errors.add(errorMessage(error));
        }
      }
      return complete;
    };
    if (this.input.enabled()) {
      try {
        let staged = false;
        for (const group of this.input.listSkillGroups?.() ?? []) {
          if (this.state.skillGroups[group.id]?.revision === group.revision) continue;
          if (this.state.pendingSkillGroups[group.id]?.revision === group.revision) continue;
          if (!this.state.pendingSkillGroups[group.id]
            && Object.keys(this.state.pendingSkillGroups).length >= 256) {
            skillErrors.add("History Skill suggestion backlog reached its local limit");
            break;
          }
          this.state.pendingSkillGroups[group.id] = group;
          delete this.state.skillRetries[group.id];
          staged = true;
        }
        if (staged) this.writeState();
      } catch (error) {
        skillErrors.add(errorMessage(error));
        if (this.stateNeedsPersistence) errors.add(errorMessage(error));
      }
    }
    // Apply revocations before any new suggestion. A failed model call must
    // never keep already deleted observations available for retrieval.
    if (!await flushDeletes()) {
      // Finish independent revocations, but never upload new evidence while
      // an earlier revocation is still waiting for acknowledgement.
      this.lastError = [...errors].join("; ");
      if (skillErrors.size) this.lastSkillError = [...skillErrors].join("; ");
      return;
    }
    if (this.stateNeedsPersistence) {
      this.lastError = [...errors].join("; ") || "History Memory sync state could not be saved";
      if (skillErrors.size) this.lastSkillError = [...skillErrors].join("; ");
      return;
    }
    const syncEnabled = this.input.enabled();
    if (syncEnabled || Object.keys(this.state.memoryIds).length) {
      // Memory's own UI can delete observations or Skills. Check a bounded
      // rotating slice so the History shortcuts cannot remain stale forever.
      if (this.input.status || !this.input.post) {
        try {
          const ids = Object.keys(this.state.synced)
            .filter((id) => !this.state.deleted[id] && (syncEnabled || this.state.memoryIds[id])).reverse();
          const start = ids.length ? this.statusCursor % ids.length : 0;
          let sourceRecordIds = ids.length <= 200 ? ids : [
            ...ids.slice(start, start + 200), ...ids.slice(0, Math.max(0, start + 200 - ids.length))
          ];
          if (syncEnabled && ids.length > 200 && this.needsGroupedStatus) {
            // Older services report revisions only on each parent's own row. Keep families in
            // one response and advance by primary rows consumed, including at wrap-around.
            const parents = new Map(this.input.listEvidence(error => errors.add(errorMessage(error)))
              .map(item => [item.id, item.parentSourceRecordIds ?? []]));
            const page = new Set<string>();
            let consumed = 0;
            for (const id of sourceRecordIds) {
              const family = new Set([id, ...(parents.get(id) ?? [])]);
              if (page.size + [...family].filter(member => !page.has(member)).length > 200) break;
              for (const member of family) page.add(member);
              consumed++;
            }
            sourceRecordIds = [...page];
            this.statusCursor = start + consumed;
          } else {
            this.statusCursor = start + sourceRecordIds.length;
          }
          const skillIds = syncEnabled ? [...new Set(Object.values(this.state.skillGroups)
            .flatMap((group) => group.skillId ? [group.skillId] : []))].slice(0, 200) : [];
          if (sourceRecordIds.length || skillIds.length) {
            const consentAtRequest = syncEnabled ? this.input.chatConsentId?.() ?? null : null;
            const result = await (this.input.status ?? fetchStatus)({
              source: "computer_history", includeL1Summary: syncEnabled, sourceRecordIds, skillIds, namespace });
            const deletionsOnly = !syncEnabled || !this.input.enabled();
            const evidenceById = new Map(result.evidence.map((item) => [item.sourceRecordId, item]));
            const pageRevisions = new Map<string, string>();
            const ready = new Map<string, LinkedL1Summary>();
            for (const id of sourceRecordIds) {
              const item = evidenceById.get(id);
              if (!this.state.synced[id] || this.state.deleted[id]) continue;
              if (deletionsOnly) {
                if (item?.status === "deleted" && this.state.memoryIds[id]) this.markDeleted(id, true);
                continue;
              }
              if (!item || !["activated", "deleted", "missing"].includes(item.status)) {
                throw new Error("local Memory evidence status omitted a source");
              }

              if (item.status === "deleted") this.remove(id);
              else if (item.status === "missing") {
                delete this.state.skipped[id];
                delete this.state.parentReceipts[id];
                delete this.state.synced[id];
                if (this.state.sourceDigests) delete this.state.sourceDigests[id];
                delete this.state.memoryIds[id];
                this.writeState();
              } else if (item.id && !this.state.deleted[id]) {
                const relinked = this.state.memoryIds[id] !== item.id;
                if (relinked) {
                  delete this.state.skipped[id];
                  delete this.state.parentReceipts[id];
                  this.state.memoryIds[id] = item.id;
                  this.writeState();
                }
                const summary = this.readSummary(item);
                const remote = item.sourceRevision ?? summary?.revision;
                if (typeof remote === "string" && id.endsWith("-10min-summary")) {
                  if (!relinked) pageRevisions.set(id, remote);
                  this.observeParentRevision(id, remote);
                }
                if (Array.isArray(item.parentRevisions)) {
                  for (const pair of item.parentRevisions) {
                    if (Array.isArray(pair) && typeof pair[0] === "string" && typeof pair[1] === "string")
                      this.observeParentRevision(pair[0], pair[1]);
                  }
                }
                if (relinked || !summary || summary.revision !== this.state.synced[id]) continue;
                if (summary.status === "ready") {
                  if (id.endsWith("-6h-summary") && item.parentRevisions === undefined) this.needsGroupedStatus = true;
                  ready.set(id, { ...summary, memoryId: item.id, parentRevisions: item.parentRevisions });
                }
                const skipped = summary.status === "skipped" ? summary.revision : undefined;
                if (this.state.skipped[id] !== skipped) {
                  if (skipped) this.state.skipped[id] = skipped;
                  else delete this.state.skipped[id];
                  // This terminal hint is advisory. A failed hint write must
                  // not hold the durable upsert/delete acknowledgements hostage.
                  try { this.writeState(false); } catch (error) {
                    errors.add(errorMessage(error));
                  }
                }
              }
            }
            if (ready.size) {
              try { this.input.onSummaries?.(ready, consentAtRequest, pageRevisions); }
              catch (error) { errors.add(errorMessage(error)); }
            }
            const skillsById = new Map(result.skills.map((item) => [item.id, item]));
            for (const [groupId, group] of Object.entries(this.state.skillGroups)) {
              if (deletionsOnly || !group.skillId || !skillIds.includes(group.skillId)) continue;
              const item = skillsById.get(group.skillId);
              if (!item || !["activated", "resolving", "archived", "deleted", "missing"].includes(item.status)) {
                throw new Error("local Memory evidence status omitted a Skill");
              }
              if (item.status !== "deleted" && item.status !== "missing") continue;
              this.input.onSkillCandidate?.({ id: groupId, revision: group.revision,
                sourceRecordIds: group.sourceRecordIds, actions: [] }, null, group.skillId);
              if (item.status === "missing") delete this.state.skillGroups[groupId];
              else delete group.skillId;
              this.writeState();
            }
          }
        } catch (error) {
          // An older or temporarily unavailable Memory service must not block
          // evidence uploads, revocations or the local History timeline.
          errors.add(errorMessage(error));
        }
      }
    }
    if (syncEnabled && this.input.enabled()) {
      const evidence = this.input.listEvidence(error => errors.add(errorMessage(error)));
      const revisions = new Map(evidence.map(item => [item.id, item.revision]));
      for (const item of evidence) {
        if (!this.input.enabled()) break;
        if (this.stateNeedsPersistence) break;
        if (this.input.mayUpload && !this.input.mayUpload(item)) continue;
        if (item.parentSourceRecordIds?.some(id => !this.state.synced[id] || this.state.deleted[id]
          || (this.state.parentReceipts[id] && this.state.parentReceipts[id].revision !== this.state.synced[id])
          || failedEvidence.has(id) || (revisions.has(id) && revisions.get(id) !== this.state.synced[id]))) continue;
        // Older sync state did not retain the Memory ID. Replaying the same
        // revision is idempotent and recovers the direct History → Memory link.
        if (this.state.deleted[item.id] || (this.state.synced[item.id] >= item.revision
          && this.state.memoryIds[item.id])) continue;
        try {
          // Store identity only, before the remote side can commit. The same
          // revision remains idempotent on retry; a user can delete it even
          // after a crash before the local acknowledgement is saved.
          this.state.namespaceUserId ??= discoveredUserId;
          this.state.pendingUpserts[item.id] = item.revision;
          if (item.sourceDigest) (this.state.sourceDigests ??= {})[item.id] = item.sourceDigest;
          this.writeState();
          const result = await post({ action: "upsert", source: "computer_history", sourceRecordId: item.id,
            revision: item.revision, title: item.title, summary: item.summary, content: item.content,
            startedAt: item.startedAt, endedAt: item.endedAt,
            provenance: evidenceProvenance(item),
            ...(item.parentSourceRecordIds?.length ? { parentSourceRecordIds: item.parentSourceRecordIds } : {}),
            namespace });
          if (result?.status === "deleted") {
            // A user may have removed the observation in Memory itself. Its
            // server tombstone is authoritative; do not resurrect or link it.
            this.remove(item.id);
            continue;
          }
          this.lastSyncedAt = new Date().toISOString();
          delete this.state.skipped[item.id];
          this.state.synced[item.id] = item.revision;
          if (item.summaryWindow === "10min" && !this.state.deleted[item.id] && result?.status === "activated"
            && typeof result.revision === "string" && result.revision) {
            this.state.parentReceipts[item.id] = { revision: result.revision,
              source: result.revision === item.revision ? item.chatSource ?? "unknown" : "unknown",
              ...(result.revision === item.revision && item.rawDigest && /^[a-f0-9]{64}$/u.test(item.rawDigest)
                ? { rawDigest: item.rawDigest } : {}) };
          } else {
            delete this.state.parentReceipts[item.id];
          }
          delete this.state.pendingUpserts[item.id];
          if (result?.id) this.state.memoryIds[item.id] = result.id;
          this.writeState();
        } catch (error) {
          // A failing source must remain retryable without starving later
          // independent observations. Only successful revisions are acked.
          errors.add(errorMessage(error));
          failedEvidence.add(item.id);
        }
        if (!this.input.enabled()) break;
      }
      for (const group of Object.values(this.state.pendingSkillGroups)) {
        if (!this.input.enabled()) break;
        if (this.stateNeedsPersistence) break;
        if (this.state.skillGroups[group.id]?.revision === group.revision) continue;
        if (group.sourceRecordIds.some((id) => !this.state.synced[id]
          || this.state.deleted[id] || failedEvidence.has(id))) continue;
        const sourceRevisions = JSON.stringify(group.sourceRecordIds.map((id) => [id, this.state.synced[id]]));
        const previousRetry = this.state.skillRetries[group.id];
        const retry = previousRetry?.revision === group.revision && previousRetry.sourceRevisions === sourceRevisions
          ? previousRetry : undefined;
        if (retry && Date.now() < retry.nextAttemptAt) {
          skillErrors.add(retry.error);
          continue;
        }
        try {
          const result = await (this.input.suggest ?? suggestSkill)({ source: "computer_history",
            groupId: group.id, revision: group.revision, sourceRecordIds: group.sourceRecordIds,
            actions: group.actions, namespace });
          if (group.sourceRecordIds.some((id) => this.state.deleted[id])) continue;
          // A normal response ends the failure streak even if sync paused in flight.
          // Keep the pending group and existing Skill links until a final result can be applied.
          if (!this.input.enabled() || result.status === "pending") {
            if (previousRetry && this.state.skillRetries[group.id] === previousRetry) {
              delete this.state.skillRetries[group.id];
              this.writeState();
            }
            continue;
          }
          const previous = this.state.skillGroups[group.id];
          if (previous?.skillId) this.input.onSkillCandidate?.({ ...group,
            sourceRecordIds: previous.sourceRecordIds }, null, previous.skillId);
          this.state.skillGroups[group.id] = { revision: group.revision,
            sourceRecordIds: group.sourceRecordIds, ...(result.id ? { skillId: result.id } : {}) };
          delete this.state.pendingSkillGroups[group.id];
          delete this.state.skillRetries[group.id];
          if ((result.status === "active" || result.status === "candidate") && result.id) {
            this.input.onSkillCandidate?.(group, result.id);
          }
          this.writeState();
        } catch (error) {
          // A missing evolution model must not block evidence deletion/sync.
          const message = errorMessage(error);
          skillErrors.add(message);
          if (this.state.pendingSkillGroups[group.id] && isDeferredSkillError(message)) {
            const attempts = Math.min((retry?.attempts ?? 0) + 1, 5);
            this.state.skillRetries[group.id] = { revision: group.revision, sourceRevisions, attempts,
              nextAttemptAt: Date.now() + Math.min(60_000 * 2 ** (attempts - 1), 600_000), error: message };
            // Persist both the wait and the error across restarts. Source/group
            // revision changes bypass it; an unchanged manual source retry is
            // detected by a bounded probe within ten minutes. The status API
            // reports activation/deletion only, not extraction/retry state.
            try { this.writeState(); } catch (saveError) { errors.add(errorMessage(saveError)); }
          }
        }
      }
    }
    await flushDeletes();
    this.lastError = errors.size ? [...errors].join("; ") : null;
    this.lastSkillError = skillErrors.size ? [...skillErrors].join("; ") : null;
  }

  private readState(): SyncState {
    try {
      if (fs.statSync(this.stateFile).size > 16 * 1024 * 1024) throw new Error("History Memory sync state is unexpectedly large");
      const parsed = JSON.parse(fs.readFileSync(this.stateFile, "utf8"));
      const validPendingGroups = !parsed?.pendingSkillGroups || (
        typeof parsed.pendingSkillGroups === "object" && !Array.isArray(parsed.pendingSkillGroups)
        && Object.entries(parsed.pendingSkillGroups).every(([id, value]) => {
          const group = value as Partial<HistorySkillGroup> | null;
          return group && group.id === id && typeof group.revision === "string"
            && Array.isArray(group.sourceRecordIds) && group.sourceRecordIds.length <= 12
            && group.sourceRecordIds.every((sourceId) => typeof sourceId === "string")
            && Array.isArray(group.actions) && group.actions.length <= 60
            && group.actions.every((action) => action && typeof action.sourceRecordId === "string"
              && typeof action.text === "string" && action.text.length <= 300);
        })
      );
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)
        && parsed.synced && typeof parsed.synced === "object" && !Array.isArray(parsed.synced)
        && parsed.deleted && typeof parsed.deleted === "object" && !Array.isArray(parsed.deleted)
        && (parsed.namespaceUserId === undefined || (typeof parsed.namespaceUserId === "string"
          && parsed.namespaceUserId.trim().length > 0 && parsed.namespaceUserId.length <= 200))
        && validPendingGroups
        && Object.values(parsed.synced).every((value) => typeof value === "string")
        && Object.values(parsed.deleted).every((value) => typeof value === "string")
        && (!parsed.pendingUpserts || (typeof parsed.pendingUpserts === "object" && !Array.isArray(parsed.pendingUpserts)
          && Object.values(parsed.pendingUpserts).every((value) => typeof value === "string")))
        && (!parsed.skillGroups || (typeof parsed.skillGroups === "object" && !Array.isArray(parsed.skillGroups)
          && Object.values(parsed.skillGroups).every((value) => value && typeof value === "object"
            && typeof (value as { revision?: unknown }).revision === "string"
            && Array.isArray((value as { sourceRecordIds?: unknown }).sourceRecordIds)
            && (value as { sourceRecordIds: unknown[] }).sourceRecordIds.every((id) => typeof id === "string")
            && ((value as { skillId?: unknown }).skillId === undefined
              || typeof (value as { skillId?: unknown }).skillId === "string"))))) {
        return { ...(parsed.namespaceUserId ? { namespaceUserId: parsed.namespaceUserId } : {}),
          ...(typeof parsed.clearedWindow?.segmentId === "string" && typeof parsed.clearedWindow?.rollupId === "string"
            ? { clearedWindow: { segmentId: parsed.clearedWindow.segmentId, rollupId: parsed.clearedWindow.rollupId } } : {}),
          sourceDigests: Object.fromEntries(Object.entries(parsed.sourceDigests ?? {}).filter((pair): pair is [string, string] =>
            typeof pair[1] === "string" && /^[a-f0-9]{64}$/u.test(pair[1])
            && !parsed.deleted[pair[0]] && Boolean(parsed.synced[pair[0]] || parsed.pendingUpserts?.[pair[0]]))),
          skipped: Object.fromEntries(Object.entries(parsed.skipped ?? {}).filter((pair): pair is [string, string] =>
            typeof pair[1] === "string" && parsed.synced[pair[0]] === pair[1] && !parsed.deleted[pair[0]])),
          parentReceipts: Object.fromEntries(Object.entries(parsed.parentReceipts ?? {}).filter(([id, value]) => {
            const receipt = value as Partial<ParentReceipt> | null;
            return receipt && typeof receipt.revision === "string" && receipt.revision.length > 0
              && (receipt.source === "wechat" || receipt.source === "other" || receipt.source === "unknown")
              && (receipt.rawDigest === undefined || (typeof receipt.rawDigest === "string" && /^[a-f0-9]{64}$/u.test(receipt.rawDigest)))
              && typeof parsed.synced[id] === "string" && !parsed.deleted[id];
          })) as SyncState["parentReceipts"],
          synced: { ...parsed.synced }, deleted: { ...parsed.deleted },
          pendingUpserts: { ...parsed.pendingUpserts },
          memoryIds: parsed.memoryIds && typeof parsed.memoryIds === "object" && !Array.isArray(parsed.memoryIds)
            ? { ...parsed.memoryIds } : {},
          skillGroups: parsed.skillGroups && typeof parsed.skillGroups === "object" && !Array.isArray(parsed.skillGroups)
            ? { ...parsed.skillGroups } : {},
          pendingSkillGroups: parsed.pendingSkillGroups && typeof parsed.pendingSkillGroups === "object"
            && !Array.isArray(parsed.pendingSkillGroups) ? { ...parsed.pendingSkillGroups } : {},
          skillRetries: Object.fromEntries(Object.entries(parsed.skillRetries && typeof parsed.skillRetries === "object"
            && !Array.isArray(parsed.skillRetries) ? parsed.skillRetries : {}).filter(([id, value]) => {
            const retry = value as Partial<SkillRetry> | null;
            return parsed.pendingSkillGroups?.[id] && retry && typeof retry.revision === "string"
              && typeof retry.sourceRevisions === "string" && retry.sourceRevisions.length <= 20_000
              && Number.isSafeInteger(retry.attempts) && Number(retry.attempts) >= 1 && Number(retry.attempts) <= 5
              && Number.isSafeInteger(retry.nextAttemptAt) && Number(retry.nextAttemptAt) >= 0
              && typeof retry.error === "string" && isDeferredSkillError(retry.error);
          }).map(([id, value]) => [id, { ...(value as SkillRetry),
            // Wall-clock rollback or an invalid old wait must not postpone
            // recovery beyond the same bounded ten-minute probe interval.
            nextAttemptAt: Math.min((value as SkillRetry).nextAttemptAt, Date.now() + 600_000) }])) as Record<string, SkillRetry>,
          deleteAck: parsed.deleteAck && typeof parsed.deleteAck === "object" && !Array.isArray(parsed.deleteAck)
            ? { ...parsed.deleteAck } : {} };
      }
      this.stateCorrupt = true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") this.stateCorrupt = true;
    }
    return { synced: {}, parentReceipts: {}, skipped: {}, pendingUpserts: {}, deleted: {}, deleteAck: {}, memoryIds: {}, skillGroups: {}, pendingSkillGroups: {}, skillRetries: {} };
  }

  private writeState(durable = true): void {
    if (this.stateCorrupt) throw new Error("History Memory sync state is unreadable; refusing to overwrite it");
    if (durable) this.stateNeedsPersistence = true;
    fs.mkdirSync(path.dirname(this.stateFile), { recursive: true });
    const temp = `${this.stateFile}.${randomUUID()}.tmp`;
    try {
      fs.writeFileSync(temp, JSON.stringify(this.state), { encoding: "utf8", mode: 0o600, flag: "wx" });
      fs.renameSync(temp, this.stateFile);
      this.stateNeedsPersistence = false;
    } finally { fs.rmSync(temp, { force: true }); }
  }
}
