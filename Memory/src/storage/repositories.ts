import { fieldReaderTables } from "./field-reader-schema.js";
import { pendingSkillAccess, skillRevision } from "./skill-permissions.js";
import { cleanupPrefix, protectedRecords, protectApi, protectCopy, protectPayload, protectRequest, redactSkillBody, redactSkillBodyJson } from "./skill-copies.js";
import { creditFailure } from "../model/credit-failure.js";
import {
  agentSkillInstallationsKey,
  agentSkillConnectionKey,
  isImportedSkill,
  hasImportedSkillSourceEvidence,
  isUnverifiedLegacySkillCollision,
  importedSkillMayEmbed,
  type ImportedSkillEligibilityMemory,
  currentImportedSkillVersion,
  importedSkillArchiveReason,
  importedSkillName,
  importedSkillSourceIdentity,
  importedSkillSourceState,
  hasRestrictedImportedSkillContent,
  hasUnobservedCodexSkillPolicy,
  isIdentityOnlyImportedSkill,
  normalizeSkillName,
  stripImportedSkillBody,
  type AgentSkillInstallation,
  type AgentSkillInstallations
} from "./imported-skill.js";
import {
  bigramMatch, indexedGramRead, indexedRead, pendingRecallIds, recallExclusions, recallSnapshot,
  resetRecallIndex, routingReadable, searchableJsonSql, supportsSlimFilter, syncRecallIndex
} from "./recall-index.js";
import type { GramTable } from "./recall-grams.js";
import { RecallValueCache, recallBodyVisibleSql, registerRecallValues, withRecallValueScan } from "./recall-values.js";
import { tagConditions } from "./recall-routing.js";
import { RecallVectorWindows, type SkillVectorWindows } from "./recall-vector-window.js";
import { resetSourceGeneration } from "./source-changes.js";
import { writeFts, repairFts, maintainMemoryFts } from "./fts-maintenance.js";
import { sharedProjectIds, sharedProjectIdentity } from "../service/namespace/shared-project.js";
import { DEVICE_MEMORY_OWNER } from "../service/namespace/memory-owner.js";
import { FOREGROUND_TURN_PRIORITY } from "../service/worker/job-policy-registry.js";
import {
  hasL3FieldDeletion, isL3FieldDeletionBoundaryKey, l3FieldOverrideIdentity,
  preserveExistingL3FieldDeletions, protectedL3FieldOverrideKeys, recordL3FieldDeletion
} from "./l3-field-deletion-boundary.js";
import {
  ensureProjectEnvironmentScanBoundary, isProjectEnvironmentScanBoundaryKey,
  readProjectEnvironmentScanBoundary, recordProjectEnvironmentScanRequest,
  revokeProjectEnvironmentScans
} from "./project-environment-scan-boundary.js";
import { memoryDisplayedSourceSql, panelMemorySourceSql } from "./panel-source-sql.js";
import { ensurePanelCache, panelVisibleMemorySql, visibleFactSql } from "./panel-cache.js";
import { MAIN_DEADLINE, MAIN_TIMED, MAIN_LEASED, RETRY_DEADLINE, RETRY_LEASED } from "./queue-deadline-schema.js";
import { L2_EXTRACTION_OPERATION_PREFIXES, L2_EXTRACTION_SNAPSHOT_PREFIXES } from "./l2-extraction-keys.js";
import type { EmbeddingMaintenanceEntry } from "./sqlite-vec-store.js";
import { sameEmbeddingIdentity, vectorEmbeddingIdentity, type EmbeddingIdentity } from "../model/embedding-identity.js";
import { effectiveEpisodeMemoryIds, maintainMemoryRelations, ownedEpisodeMemoryIds, ownedTaskSpanIds, RAW_SOURCE_SQL, resolveL1Source, turnMigrationMemoryIds } from "./memory-relations.js";
import { invalidatePanelViews } from "./panel-security.js";
import type Database from "better-sqlite3";
import { cachedStatement } from "./cached-statement.js";
import {
  canonicalJson,
  renderL3WorldModelFields,
  sha256Hex,
  type JsonValue,
  type L3WorldModelFieldName,
  type L3WorldModelFields,
  type L3WorldModelTraceHeadResponse,
  type WorkspaceUri
} from "../contracts/index.js";
import { retrievalDocumentForMemory } from "../algorithm/plugin-algorithms.js";
import { displayFieldsForMemory, isTraceMemory, storedBatchSkillTitle, storedTraceSummary } from "../service/read-model/display-fields.js";
import type {
  ProjectEnvironmentKind,
  ProjectEnvironmentStateRecord
} from "../service/project-environment/types.js";
import type {
  FeedbackRequest,
  JointRecallRanking,
  JobRef,
  JobStatus,
  JobType,
  MemoryFilter,
  MemoryKind,
  MemoryLayer,
  MemoryListItem,
  MemoryProcessingRecord,
  MemoryProcessingState,
  MemoryRow,
  MemoryStatsRow,
  MemoryStatus,
  RecallHit,
  SourceTurnCompleteResponse,
  UserMemoryRecord,
  UserMemoryStatus,
  UserMemoryType
} from "../types.js";
import { DEFAULT_NAMESPACE_SOURCE } from "../types.js";
import { agentSourceFamilyRoots, normalizeAgentIdKey } from "../utils/agent-source-id.js";
import { newId, stableHash } from "../utils/id.js";
import { asStringArray, isRecord, parseJson, toJson } from "../utils/json.js";
import { firstSemanticUserLine, semanticUserText } from "../utils/text.js";
import { nowIso } from "../utils/time.js";
import { assertCurrentJobLease, JobLeaseLostError, withoutJobLeaseGuard } from "./job-lease-context.js";
import {
  attachMemoryVectors,
  dirtyMemoryVectorEntries,
  memoryVectorEntries as attachedMemoryVectorEntries,
  transferMemoryVectors,
  type MemoryVectorField,
  type MemoryVectorValue
} from "./memory-vector-state.js";
import {
  SqliteVecStore,
  VECTOR_SEARCH_WINDOW,
  type VectorSearchCandidate
} from "./sqlite-vec-store.js";
import { QueueSchedulingStore, type SchedulingMetadata } from "./queue-scheduling-store.js";
import {
  l3ProfileHeldSql,
  mainQueueEligibility,
  retryQueueEligibility,
  scopedJobReadySql,
  type QueueEligibilityOptions
} from "./queue-eligibility.js";
import { compactHistoryChangePayload, compactHistoryChangeRow } from "./history-change-snapshot.js";
import { L3FieldRepository } from "./l3-field-repository.js";
import { isL3FieldSnapshotMemory } from "../service/l3-field/snapshot-memory.js";
import { DISPLAY_MEMORY_COLUMNS, DISPLAY_USER_MEMORY_COLUMNS, PANEL_MEMORY_COLUMNS } from "./panel-projection.js";

type SqlValue = string | number | Buffer | null;
const memorySearchFunctions = new WeakSet<Database.Database>();
const BUNDLE_TABLES = [
  "memories",
  "memory_capture_claims",
  "source_turn_captures",
  "l3_world_model_scopes",
  "user_memories",
  "sessions",
  "l3_world_model_session_cursors",
  "work_memory_session_cursors",
  "episodes",
  "raw_turns",
  "l3_world_model_input_traces",
  "feedback",
  "l3_world_model_evidence_batches",
  "l3_world_model_batch_targets",
  "decision_repairs",
  "l2_candidate_pool",
  "trace_policy_links",
  "skill_trials",
  "recall_events",
  "api_logs",
  "memory_change_log",
  "l3_world_model_project_environment_state",
  "l3_units",
  "l3_unit_batches",
  "l3_items",
  "l3_user_projects",
  "evolution_jobs",
  "embedding_retry_queue",
  "memory_processing_state",
  "runtime_kv",
  "artifacts",
  "audit_logs"
] as const;
const MAX_INLINE_IMPORT_MEMORIES = 2_000;
const CLEAR_MEMORY_TABLES = [
  ...fieldReaderTables,
  ...BUNDLE_TABLES,
  "codex_stop_jobs",
  "codex_rollout_cursors",
  "skill_dirty", "skill_display_retries", "skill_display_legacy", "skill_guide_upgrade", "skill_display_baseline", "skill_display", "skill_derived_names", "skill_defaults", "skill_versions", "skill_instances",
  "memories_fts",
  "user_memories_fts",
  "memories_fts_ids",
  "user_memories_fts_ids",
  "fts_repair_queue",
  "memory_vector_entries",
  "idempotency_keys",
  "legacy_migration_ledger"
] as const;
type BundleTableName = typeof BUNDLE_TABLES[number];
const LOG_TABLE_RETENTION_LIMIT = 10_000;
const LOG_TABLE_RETENTION_ORDER = {
  api_logs: "called_at DESC, id DESC",
  memory_change_log: "seq DESC",
  audit_logs: "created_at DESC, id DESC"
} as const;
type LogTableName = keyof typeof LOG_TABLE_RETENTION_ORDER;

interface MemorySqlRow {
  id: string;
  timeline: string;
  user_id: string;
  conversation_id: string | null;
  session_id: string | null;
  agent_id: string | null;
  app_id: string | null;
  memory_type: string;
  status: MemoryStatus;
  visibility: string;
  memory_key: string | null;
  memory_value: string;
  tags_json: string;
  info_json: string;
  properties_json: string;
  memory_layer: MemoryLayer;
  content_hash: string | null;
  version: number;
  created_at: string;
  updated_at: string;
  deleted_at: string | null;
}

export interface SessionRecord {
  id: string;
  userId: string;
  source: string;
  profileId: string;
  profileLabel?: string;
  projectId?: string;
  workspaceId?: string;
  workspacePath?: string;
  hostSessionKey?: string;
  conversationId?: string;
  status: "open" | "processing" | "closed";
  meta: Record<string, unknown>;
  openedAt: string;
  lastSeenAt?: string | null;
  closedAt?: string | null;
  updatedAt: string;
}

export interface EpisodeRecord {
  id: string;
  sessionId: string;
  userId: string;
  projectId?: string;
  conversationId?: string;
  status: "open" | "processing" | "closed";
  title?: string;
  summary?: string;
  l1MemoryIds: string[];
  rawTurnIds: string[];
  feedbackIds: string[];
  decisionRepairIds: string[];
  l2PolicyIds: string[];
  l3WorldModelIds: string[];
  skillMemoryIds: string[];
  turnCount: number;
  rTask?: number;
  rewardDetail: Record<string, unknown>;
  pipelineRunId?: string;
  pipelineStatus: "idle" | "running" | "succeeded" | "failed";
  pipelineError?: string;
  meta: Record<string, unknown>;
  openedAt: string;
  closedAt?: string | null;
  updatedAt: string;
}

export interface SkillClusterRecord {
  id: string;
  userId: string;
  projectId?: string;
  tools: string[];
  artifacts: string[];
  toolBigrams: string[];
  centroid: number[] | null;
  skillMemoryId?: string;
  metaSkillMd: string;
  processedEpisodeIds: string[];
  memberCount: number;
  createdAt: string;
  updatedAt: string;
}

export interface SkillClusterMemberRecord {
  clusterId: string;
  episodeId: string;
  outcome: "success" | "failure" | "unknown";
  rTask?: number;
  assignedAt: string;
}

export interface RawTurnRecord {
  id: string;
  sessionId: string;
  episodeId?: string;
  turnId: string;
  userId: string;
  conversationId?: string;
  userText?: string;
  assistantText?: string;
  reasoningSummary?: string;
  toolCalls: unknown[];
  toolResults: unknown[];
  sourceMemoryIds: string[];
  usage: Record<string, unknown>;
  messagePayload?: Record<string, unknown>;
  status: string;
  redactedAt?: string | null;
  deletedAt?: string | null;
  createdAt: string;
}

export type MemoryCaptureClaimOrigin = "turn_complete" | "agent_source_scan";

export interface MemoryCaptureClaimRecord {
  userId: string;
  source: string;
  qaHash: string;
  primaryMemoryId: string;
  capturedBy: MemoryCaptureClaimOrigin;
  createdAt: string;
}

export interface FeedbackRecord {
  id: string;
  userId: string;
  projectId?: string;
  conversationId?: string;
  sessionId?: string;
  episodeId?: string;
  l1MemoryId?: string;
  rawTurnId?: string;
  channel: FeedbackRequest["channel"];
  polarity: FeedbackRequest["polarity"];
  magnitude: number;
  rationale?: string;
  rawPayload: unknown;
  contextHash?: string;
  createdAt: string;
}

export interface RecallEventRecord {
  id: string;
  namespaceId?: string;
  sessionId?: string;
  episodeId?: string;
  turnId?: string;
  userId: string;
  query: string;
  queryHash?: string;
  layers: MemoryLayer[];
  candidateMemoryIds?: string[];
  injectedMemoryIds?: string[];
  queryId?: string;
  userMemoryCandidateIds?: string[];
  l1CandidateIds?: string[];
  mergedSourceTurnIds?: string[];
  memberMemoryIdsBySourceTurnId?: Record<string, string[]>;
  hitMemoryIds: string[];
  dropped?: unknown[];
  outcome?: "pending" | "positive" | "negative" | "ignored";
  request: unknown;
  createdAt: string;
}

export interface RecallEvidenceReadScope {
  userId: string;
  source: string;
  profileId: string;
  tenantId?: string;
  projectId?: string;
  workspaceId?: string;
}

interface UserMemorySqlRow {
  id: string;
  source_turn_id: string;
  user_id: string;
  memory_types_json: string;
  content: string;
  normalized_user_text_hash: string;
  source_turn_refs_json: string;
  status: UserMemoryStatus;
  replaces_memory_id: string | null;
  replaced_by_memory_id: string | null;
  archived_at: string | null;
  archive_reason: string | null;
  embedding_json: string | null;
  embedding_model: string | null;
  embedding_provider: string | null;
  created_at: string;
  updated_at: string;
  deleted_at: string | null;
}

export interface ApiLogRecord {
  id: number;
  toolName: "memory_add" | "memory_search" | "skill_generate" | "skill_evolve";
  sourceAgent?: string;
  inputJson: string;
  outputJson: string;
  durationMs: number;
  success: boolean;
  calledAt: string;
}

export interface TurnSearchLogKey {
  sessionId: string;
  turnId: string;
}

export interface EvolutionJobRecord extends SchedulingMetadata {
  id: string;
  jobType: JobType;
  status: JobStatus;
  dedupeKey?: string;
  userId: string;
  sessionId?: string;
  episodeId?: string;
  targetMemoryId?: string;
  scopeKey?: string;
  scopeSeq?: number;
  payload: Record<string, unknown>;
  attempts: number;
  maxAttempts: number;
  leasedUntil?: string | null;
  leaseOwner?: string | null;
  leaseToken?: string | null;
  availableAt?: string | null;
  blockedReason?: string | null;
  failureCount?: number;
  leaseCount?: number;
  leaseRecoveryCount?: number;
  lastError?: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface EmbeddingMaintenanceTask {
  targetId: string;
  userMemory: boolean;
  vectorField?: MemoryVectorField;
  contentHash?: string;
  sourceText?: string;
  status: "pending" | "active" | "stale" | "failed";
  updatedAt: string;
}

export type L3WorldModelBatchTrigger =
  | "new_task"
  | "token_compaction"
  | "token_compaction_attempt"
  | "session_close"
  | "episode_idle_close"
  /** A finished agent-source scan pass; new L3 only (scans stay out of the old pipeline). */
  | "scan_pass"
  /** A Session that went quiet without a close (its idle flush); new L3 only. */
  | "session_idle";

export type L3WorldModelTargetField = Exclude<L3WorldModelFieldName, "project_environment_profile">;

export interface L3WorldModelScopeRecord {
  scopeKey: string;
  userId: string;
  projectId?: string;
  workspaceUri?: WorkspaceUri;
  memoryId?: string;
  nextScopeSeq: number;
  updatedAt: string;
}

export interface L3WorldModelInputTraceRecord {
  sessionId: string;
  traceSeq: number;
  l1MemoryId: string;
  rawTurnId: string;
  episodeId?: string;
  createdAt: string;
}

export interface WorkMemorySessionCursorRecord {
  sessionId: string;
  lastExtractedSeq: number;
  updatedAt: string;
}

export interface L3WorldModelEvidenceBatchRecord {
  id: string;
  scopeKey: string;
  scopeSeq: number;
  userId: string;
  projectId?: string;
  sessionId: string;
  trigger: L3WorldModelBatchTrigger;
  startTraceSeq: number;
  endTraceSeq: number;
  l1MemoryIds: string[];
  rawTurnIds: string[];
  feedbackIds: string[];
  payloadHash: string;
  terminalOutcome?: "applied" | "partial_dead_letter" | "dead_letter";
  completedAt?: string;
  createdAt: string;
  updatedAt: string;
}

export interface L3WorldModelBatchTargetRecord {
  batchId: string;
  targetField: L3WorldModelTargetField;
  fieldScopeKey: string;
  scopeSeq: number;
  status: "queued" | "applied" | "dead_letter";
  noChange: boolean;
  appliedAt?: string;
  updatedAt: string;
}

export interface FreezeL3WorldModelBatchesResult {
  scheduled: boolean;
  throughL1MemoryId?: string;
  throughTraceSeq?: number;
  batchIds: string[];
  targetCount: number;
}

export type L3WorldModelTraceTargetOperation = "noop" | "create" | "update";

export interface ApplyL3WorldModelTraceTargetResult {
  alreadyApplied: boolean;
  noChange: boolean;
  memory?: MemoryRow;
}

export interface DeleteL3WorldModelScopeResult {
  before: MemoryRow;
  deleted: MemoryRow;
  scope: L3WorldModelScopeRecord;
}

export type EmbeddingRetryTargetKind = "trace" | "policy" | "world_model" | "skill";
export type EmbeddingRetryVectorField = MemoryVectorField;
export type EmbeddingRetryStatus = "pending" | "in_progress" | "failed" | "succeeded";

export interface MemorySearchIdHit {
  id: string;
  score: number;
  channel?: MemorySearchChannel;
}

export type MemorySearchChannel = EmbeddingRetryVectorField | "fts" | "pattern" | "structural";

export interface MemoryVectorSearchOptions {
  windows?: RecallVectorWindows;
  skills?: SkillVectorWindows;
  useRouting?: boolean;
  useIndex?: boolean;
  identity?: EmbeddingIdentity;
  anyOfTags?: string[];
  /** Internal refill metadata, never changes authorization. */
  onWindow?: (ids: string[], hasMore: boolean) => void;
}

export interface UserMemoryRecallOptions {
  excludedIds?: readonly string[];
  excludedSourceTurnIds?: readonly string[];
  includedSourceTurnIds?: readonly string[];
  excludedExpressions?: Array<{sourceTurnId: string; content: string; memoryTypes: string[]}>;
  strict?: boolean;
  windowLimit?: number;
  onWindow?: (ids: string[], hasMore: boolean) => void;
}

export interface EmbeddingRetryRecord extends SchedulingMetadata {
  id: string;
  targetKind: EmbeddingRetryTargetKind;
  targetId: string;
  vectorField: EmbeddingRetryVectorField;
  sourceText: string;
  embedRole: "document" | "query";
  status: EmbeddingRetryStatus;
  attempts: number;
  /** Cumulative claims; migrated history is a lower bound. */
  leaseCount?: number;
  /** Expired-lease recoveries observed since counter migration. */
  leaseRecoveryCount?: number;
  maxAttempts: number;
  nextAttemptAt: number;
  claimedBy?: string | null;
  leaseUntil?: number | null;
  leaseToken?: string | null;
  blockedReason?: string | null;
  lastError?: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface ChangeLogRecord {
  seq: number;
  memoryId: string;
  namespaceId?: string;
  kind?: string;
  op?: string;
  entityId?: string;
  userId: string;
  changeType: string;
  version?: number;
  before?: unknown;
  after?: unknown;
  source: string;
  createdAt: string;
}

export interface SkillTrialRecord {
  id: string;
  userId: string;
  projectId?: string;
  skillMemoryId: string;
  sessionId?: string;
  episodeId?: string;
  l1MemoryId?: string;
  rawTurnId?: string;
  turnId?: string;
  toolCallId?: string;
  status: "pending" | "pass" | "fail" | "unknown";
  outcome: "unknown" | "success" | "failure" | "cancelled";
  feedbackId?: string;
  createdAt: string;
  resolvedAt?: string | null;
}

export interface TracePolicyLinkRecord {
  id: string;
  userId: string;
  l1MemoryId: string;
  l2MemoryId: string;
  relation: string;
  strength: number;
  createdAt: string;
}

export interface DecisionRepairRecord {
  id: string;
  sessionId?: string;
  episodeId?: string;
  rawTurnId?: string;
  userId: string;
  projectId?: string;
  contextHash?: string;
  issue: string;
  suggestion: string;
  preference?: string;
  antiPattern?: string;
  highValueMemoryIds: string[];
  lowValueMemoryIds: string[];
  attachedPolicyMemoryIds: string[];
  feedbackId?: string;
  validated: boolean;
  source: unknown;
  meta: Record<string, unknown>;
  createdAt: string;
}

export interface CandidatePoolRecord {
  id: string;
  userId: string;
  sessionId?: string;
  sourceMemoryId: string;
  candidateKey: string;
  candidateValue: string;
  score: number;
  status: "pending" | "promoted" | "rejected";
  evidence: unknown;
  createdAt: string;
  updatedAt: string;
  expiresAt?: string | null;
}

export interface AuditLogRecord {
  id: string;
  userId: string;
  sessionId?: string;
  actor: Record<string, unknown>;
  action: string;
  targetKind: string;
  targetId: string;
  before?: unknown;
  after?: unknown;
  meta: Record<string, unknown>;
  createdAt: string;
}

interface SqlApiLogRow {
  id: number;
  tool_name: ApiLogRecord["toolName"];
  source_agent: string | null;
  input_json: string;
  output_json: string;
  duration_ms: number;
  success: number;
  called_at: string;
}

export class MemoryRepository {
  observationDependents(userId: string, parentId: string): MemoryRow[] {
    const rows = this.db.prepare(`SELECT * FROM memories WHERE user_id=? AND memory_layer='L1' AND deleted_at IS NULL
      AND status IN ('activated', 'archived', 'resolving')
      AND json_array_length(properties_json, '$.internal_info.external_evidence.parentSourceRecordIds')>0
      AND EXISTS (SELECT 1 FROM json_each(properties_json, '$.internal_info.external_evidence.parentSourceRecordIds')
        WHERE value = ?)`).all(userId, parentId) as MemorySqlRow[];
    return rows.map(row => this.hydrate(memoryFromSql(row)));
  }

  constructor(
    private readonly db: Database.Database,
    private readonly vectors: SqliteVecStore
  ) {
    if (!memorySearchFunctions.has(db)) {
      registerRecallValues(db);
      db.function("memmy_imported_skill_agent_id", { deterministic: true }, value => normalizeAgentIdKey(String(value ?? "")));
      db.function("memmy_is_imported_skill", { deterministic: true }, (properties, info, tags, memoryKey) => {
        const parsed = parseJson(String(properties ?? "{}"), {}) as MemoryRow["properties"];
        const parsedInfo = parseJson(String(info ?? "{}"), {}) as MemoryRow["info"];
        return Number(isImportedSkill({
          memoryLayer: "Skill",
          properties: { ...parsed, internal_info: parsed.internal_info ?? {} },
          tags: [...asStringArray(parseJson(String(tags ?? "[]"), [])), ...asStringArray(parsed.tags), ...asStringArray(parsedInfo.tags)],
          memoryKey: typeof memoryKey === "string" ? memoryKey : undefined
        }));
      });
      db.function("memmy_imported_skill_eligible", { deterministic: true }, (properties, info, tags, memoryKey, body, status, deletedAt) => {
        const parsed = parseJson(String(properties ?? "{}"), {}) as MemoryRow["properties"];
        const parsedInfo = parseJson(String(info ?? "{}"), {}) as MemoryRow["info"];
        return Number(importedSkillMayEmbed({
          memoryLayer: "Skill", memoryValue: String(body ?? ""), status: String(status) as MemoryStatus,
          deletedAt: typeof deletedAt === "string" ? deletedAt : undefined,
          properties: { ...parsed, internal_info: parsed.internal_info ?? { memory_layer: "Skill" } },
          tags: [...asStringArray(parseJson(String(tags ?? "[]"), [])), ...asStringArray(parsed.tags), ...asStringArray(parsedInfo.tags)],
          memoryKey: typeof memoryKey === "string" ? memoryKey : undefined
        }));
      });
      memorySearchFunctions.add(db);
    }
  }

  private memoryWhere(filter: MemoryFilter) {
    return buildMemoryWhere(filter, this.db);
  }

  insert(memory: MemoryRow): MemoryRow {
    return this.db.transaction(() => this.insertRow(memory))();
  }

  private insertRow(memory: MemoryRow): MemoryRow {
    const prepared = prepareMemoryForStorage({ ...memory, userId: DEVICE_MEMORY_OWNER });
    cachedStatement(this.db,
        `INSERT INTO memories (
          id, timeline, user_id, conversation_id, session_id, agent_id, app_id,
          memory_type, status, visibility, memory_key, memory_value,
          tags_json, info_json, properties_json, memory_layer, content_hash,
          version, created_at, updated_at, deleted_at
        ) VALUES (
          @id, @timeline, @userId, @conversationId, @sessionId, @agentId, @appId,
          @memoryType, @status, @visibility, @memoryKey, @memoryValue,
          @tagsJson, @infoJson, @propertiesJson, @memoryLayer, @contentHash,
          @version, @createdAt, @updatedAt, @deletedAt
        )`
      )
      .run(memoryToSql(prepared.memory));
    this.vectors.replace(prepared.memory.id, prepared.vectors, prepared.memory.updatedAt);
    this.reindexFts(prepared.memory);
    maintainMemoryRelations(this.db, prepared.memory.id, false);
    return attachMemoryVectors(prepared.memory, prepared.vectors);
  }

  update(memory: MemoryRow): MemoryRow {
    return this.db.transaction(() => this.updateRow(memory, true))();
  }

  updateMaintenance(memory: MemoryRow): MemoryRow {
    return this.db.transaction(() => this.updateRow(memory, false))();
  }

  updateIfVersion(memory: MemoryRow, expectedVersion: number): MemoryRow {
    return this.db.transaction(() => this.updateRow(memory, true, expectedVersion))();
  }

  private updateRow(memory: MemoryRow, bumpVersion: boolean, expectedVersion?: number): MemoryRow {
    const existing = this.get(memory.id);
    if (!existing) {
      throw new Error(`memory not found: ${memory.id}`);
    }
    const prepared = prepareMemoryForStorage({ ...memory, userId: existing.userId });
    const updated = {
      ...prepared.memory,
      version: bumpVersion ? (expectedVersion ?? memory.version) + 1 : existing.version
    };
    const write = this.db
      .prepare(
        `UPDATE memories
         SET timeline = @timeline,
             user_id = @userId,
             conversation_id = @conversationId,
             session_id = @sessionId,
             agent_id = @agentId,
             app_id = @appId,
             memory_type = @memoryType,
             status = @status,
             visibility = @visibility,
             memory_key = @memoryKey,
             memory_value = @memoryValue,
             tags_json = @tagsJson,
             info_json = @infoJson,
             properties_json = @propertiesJson,
             memory_layer = @memoryLayer,
             content_hash = @contentHash,
             version = @version,
             updated_at = @updatedAt,
             deleted_at = @deletedAt
         WHERE id = @id AND (@expectedVersion IS NULL OR version = @expectedVersion)`
      )
      .run({ ...memoryToSql(updated), expectedVersion: expectedVersion ?? null });
    if (write.changes !== 1) throw new Error(`memory version changed: ${memory.id}`);
    const mergedVectors = mergeMemoryVectors(
      attachedMemoryVectorEntries(existing),
      prepared.vectorUpdates
    );
    if (updated.deletedAt || updated.status === "deleted") {
      this.vectors.deleteMemory(updated.id);
    } else if (prepared.vectorUpdates.length > 0) {
      for (const vector of prepared.vectorUpdates) {
        this.vectors.upsert(updated.id, vector, updated.updatedAt);
      }
    }
    this.reindexFts(updated);
    maintainMemoryRelations(this.db, updated.id);
    const provenance = (value: MemoryRow) => {
      const internal = value.properties.internal_info;
      return JSON.stringify([internal.source_raw_turn_id,internal.raw_turn_id,
        isRecordLike(internal.trace) ? internal.trace.episode_id : undefined,
        internal.source_trace_ids,isRecordLike(internal.policy) ? internal.policy.source_trace_ids : undefined]);
    };
    if (provenance(existing) !== provenance(updated)) invalidatePanelViews(this.db);
    return attachMemoryVectors(updated, updated.deletedAt || updated.status === "deleted" ? [] : mergedVectors);
  }

  upsertByKey(memory: MemoryRow): {
    memory: MemoryRow;
    created: boolean;
    previous?: MemoryRow;
  } {
    const previous = memory.memoryKey
      ? this.getByKey(memory.memoryLayer, memory.memoryKey)
      : undefined;
    if (!previous) {
      return { memory: this.insert(memory), created: true };
    }

    const merged = {
      ...previous,
      timeline: memory.timeline,
      conversationId: memory.conversationId ?? previous.conversationId,
      sessionId: memory.sessionId ?? previous.sessionId,
      agentId: memory.agentId ?? previous.agentId,
      appId: memory.appId ?? previous.appId,
      status: memory.status,
      memoryValue: memory.memoryValue,
      tags: uniq([...previous.tags, ...memory.tags]),
      info: {
        ...previous.info,
        ...memory.info
      },
      properties: mergeProperties(previous.properties, memory.properties),
      contentHash: memory.contentHash,
      updatedAt: memory.updatedAt
    };
    transferMemoryVectors(memory, merged);

    return {
      memory: this.update(merged),
      created: false,
      previous
    };
  }

  deleteVector(memoryId: string, vectorField: MemoryVectorField): void {
    this.vectors.delete(memoryId, vectorField);
  }

  get(id: string): MemoryRow | undefined {
    const row = this.db
      .prepare(`SELECT * FROM memories WHERE id = ? AND deleted_at IS NULL`)
      .get(id) as MemorySqlRow | undefined;
    return row ? this.hydrate(memoryFromSql(row)) : undefined;
  }

  /** Read maintenance source fields without materializing vector blobs. */
  getWithoutVectors(id: string): MemoryRow | undefined {
    const row = this.db
      .prepare(`SELECT * FROM memories WHERE id = ? AND deleted_at IS NULL`)
      .get(id) as MemorySqlRow | undefined;
    return row ? memoryFromSql(row) : undefined;
  }

  /** Batch variant for target progress checks; memory vectors live in a separate table. */
  getManyWithoutVectors(ids: readonly string[], options: { includeDeleted?: boolean } = {}): MemoryRow[] {
    if (ids.length === 0) return [];
    const statement = this.db.prepare(`
      SELECT * FROM memories
      WHERE id IN (SELECT CAST(value AS TEXT) FROM json_each(?)) ${options.includeDeleted ? "" : "AND deleted_at IS NULL"}
    `);
    const rows: MemorySqlRow[] = [];
    for (let offset = 0; offset < ids.length; offset += 500) {
      rows.push(...statement.all(toJson(ids.slice(offset, offset + 500))) as MemorySqlRow[]);
    }
    const byId = new Map(rows.map(row => [row.id, memoryFromSql(row)]));
    return ids.map(id => byId.get(id)).filter((item): item is MemoryRow => Boolean(item));
  }

  getIncludingDeleted(id: string): MemoryRow | undefined {
    const row = this.db
      .prepare(`SELECT * FROM memories WHERE id = ?`)
      .get(id) as MemorySqlRow | undefined;
    return row ? this.hydrate(memoryFromSql(row)) : undefined;
  }

  private getIncludingDeletedForDisplay(id: string): MemoryRow | undefined {
    const row = this.db.prepare(`SELECT ${DISPLAY_MEMORY_COLUMNS} FROM memories WHERE id = ?`)
      .get(id) as MemorySqlRow | undefined;
    return row ? memoryFromSql(row) : undefined;
  }

  /** Read-only display data; do not use as input to storage updates. */
  getForDisplay(id: string): MemoryRow | undefined {
    return this.getManyForDisplay([id])[0];
  }

  getManyForDisplay(ids: readonly string[]): MemoryRow[] {
    return this.readDisplayIds(ids, DISPLAY_MEMORY_COLUMNS);
  }

  getManyForPanel(ids: readonly string[]): MemoryRow[] {
    return this.readDisplayIds(ids, PANEL_MEMORY_COLUMNS);
  }

  private readDisplayIds(ids: readonly string[], columns: string): MemoryRow[] {
    if (ids.length === 0) return [];
    const rows = this.db.prepare(
      `SELECT ${columns} FROM memories
       WHERE id IN (SELECT CAST(value AS TEXT) FROM json_each(?)) AND deleted_at IS NULL`
    ).all(toJson(ids)) as MemorySqlRow[];
    const byId = new Map(rows.map((row) => [row.id, memoryFromSql(row)]));
    return ids.flatMap((id) => byId.has(id) ? [byId.get(id)!] : []);
  }

  listForPanel(filter: MemoryFilter = {}, limit = 50, offset = 0): MemoryRow[] {
    return this.listDisplayRows(filter, limit, offset, PANEL_MEMORY_COLUMNS);
  }

  listForDisplay(filter: MemoryFilter = {}, limit = 50, offset = 0): MemoryRow[] {
    return this.listDisplayRows(filter, limit, offset, DISPLAY_MEMORY_COLUMNS);
  }

  private listDisplayRows(filter: MemoryFilter, limit: number, offset: number, columns: string): MemoryRow[] {
    const built = this.memoryWhere(filter);
    return (this.db.prepare(
      `SELECT ${columns} FROM memories WHERE ${built.where}
       ORDER BY created_at DESC, updated_at DESC, id DESC LIMIT ? OFFSET ?`
    ).all(...built.params, limit, offset) as MemorySqlRow[]).map(memoryFromSql);
  }

  /** Validate evidence endpoints without hydrating their dialogue or vectors. */
  visibleEvidenceIds(ids: readonly string[],local=false): Set<string> {
    if (!ids.length) return new Set();
    return new Set(this.db.prepare(`SELECT m.id FROM memories m
      LEFT JOIN raw_turns r ON r.id=${RAW_SOURCE_SQL}
      WHERE m.id IN (SELECT value FROM json_each(?)) AND m.deleted_at IS NULL AND m.status!='deleted'
      AND (${RAW_SOURCE_SQL} IS NULL OR (r.id IS NOT NULL AND r.deleted_at IS NULL AND r.redacted_at IS NULL AND ${local?'(m.session_id IS NULL OR m.session_id=r.session_id)':'r.user_id=m.user_id'}))`
    ).pluck().all(toJson(ids)) as string[]);
  }

  effectiveEpisodeL1Ids(episodes: Array<{id: string; userId?: string; sessionId?:string; l1MemoryIds: string[]}>,local=false): Map<string, Set<string>> {
    return effectiveEpisodeMemoryIds(this.db, episodes,local);
  }

  ownedEpisodeL1Ids(episode: { id: string; userId: string; l1MemoryIds: string[] }, local = false): string[] {
    return ownedEpisodeMemoryIds(this.db, episode, local);
  }

  /** Historical references remain stored; only live endpoints count in the UI. */
  existingIds(ids: readonly string[]): Set<string> {
    if (ids.length === 0) return new Set();
    return new Set((this.db.prepare(
      `SELECT id FROM memories WHERE id IN (SELECT CAST(value AS TEXT) FROM json_each(?))
       AND deleted_at IS NULL AND status != 'deleted'`
    ).all(toJson(ids)) as Array<{ id: string }>).map((row) => row.id));
  }

  listTaskSpanIds(userId: string, episodeId: string, sourceTraceIds: string[], local = false): string[] {
    return ownedTaskSpanIds(this.db, userId, episodeId, sourceTraceIds, local);
  }

  getByKey(memoryLayer: MemoryLayer, key: string): MemoryRow | undefined {
    const row = cachedStatement(this.db,
        `SELECT *
         FROM memories
         WHERE memory_layer = ?
           AND memory_key = ?
           AND deleted_at IS NULL
         ORDER BY updated_at DESC
         LIMIT 1`
      )
      .get(memoryLayer, key) as MemorySqlRow | undefined;
    return row ? this.hydrate(memoryFromSql(row)) : undefined;
  }

  getByKeyIncludingDeleted(memoryLayer: MemoryLayer, key: string): MemoryRow | undefined {
    const row = cachedStatement(this.db,
        `SELECT * FROM memories
         WHERE memory_layer = ? AND memory_key = ?
         ORDER BY updated_at DESC, id DESC LIMIT 1`
      )
      .get(memoryLayer, key) as MemorySqlRow | undefined;
    return row ? this.hydrate(memoryFromSql(row)) : undefined;
  }

  listMemoryTags(ids: readonly string[]): string[] {
    if (ids.length === 0) return [];
    const placeholders = ids.map(() => "?").join(",");
    const rows = this.db.prepare(`
      SELECT tags_json, info_json, properties_json
      FROM memories
      WHERE id IN (${placeholders}) AND deleted_at IS NULL AND status != 'deleted'
    `).all(...ids) as Array<{ tags_json: string; info_json: string; properties_json: string }>;
    return uniq(rows.flatMap((row) => {
      const info = parseJson<Record<string, unknown>>(row.info_json, {});
      const properties = parseJson<Record<string, unknown>>(row.properties_json, {});
      return [
        ...asStringArray(parseJson(row.tags_json, [])),
        ...asStringArray(info.tags),
        ...asStringArray(properties.tags)
      ];
    }));
  }

  listUserMemoriesByKeyIncludingDeleted(userId: string, memoryKey: string): MemoryRow[] {
    const rows = this.db.prepare(`
      SELECT * FROM memories
      WHERE memory_layer = 'L1' AND memory_key = ?
      ORDER BY updated_at DESC, id DESC
    `).all(memoryKey) as MemorySqlRow[];
    return rows.map((row) => this.hydrate(memoryFromSql(row)));
  }

  /** Raw old writer rows, including deleted manuals; deliberately independent of source classification. */
  listLegacyReadOnlySkills(limit: number, offset = 0, sourceAgentId?: string, sourceSkillId?: string): MemoryRow[] {
    const rows = this.db.prepare(`SELECT * FROM memories
      WHERE memory_layer = 'Skill' AND json_extract(properties_json, '$.internal_info.read_only') = 1
      ${sourceAgentId === undefined ? "" : `AND ${importedSkillAgentIdSql("json_extract(properties_json, '$.internal_info.source_agent_id')")} = ?`}
      ${sourceSkillId === undefined ? "" : `AND ${SKILL_SOURCE_ID_SQL} = ?`}
      ORDER BY created_at, id LIMIT ? OFFSET ?`).all(
        ...(sourceAgentId === undefined ? [] : [normalizeAgentIdKey(sourceAgentId)]), ...(sourceSkillId === undefined ? [] : [sourceSkillId]), limit, offset
      ) as MemorySqlRow[];
    return rows.map(row => this.hydrate(memoryFromSql(row)));
  }

  /** All imported (read-only) Skill records of one source Agent, deleted ones included. */
  listImportedSkillsForSource(sourceAgentId: string, options: { withoutVectors?:boolean; displayOnly?: boolean; sourceSkillId?: string } = {}): MemoryRow[] {
    const rows = this.db.prepare(
      `SELECT ${options.displayOnly ? DISPLAY_MEMORY_COLUMNS : "*"} FROM memories
       WHERE memory_layer = 'Skill'
         AND memmy_is_imported_skill(properties_json, info_json, tags_json, memory_key) = 1
         AND ${importedSkillAgentIdSql("json_extract(properties_json, '$.internal_info.source_agent_id')")} = ?
         ${options.sourceSkillId === undefined ? "" : `AND ${SKILL_SOURCE_ID_SQL} = ?`}
       ORDER BY created_at, id`
    ).all(normalizeAgentIdKey(sourceAgentId), ...(options.sourceSkillId === undefined ? [] : [options.sourceSkillId])) as MemorySqlRow[];
    return rows.map((row) => options.displayOnly || options.withoutVectors ? memoryFromSql(row) : this.hydrate(memoryFromSql(row)));
  }

  /** Candidates include already-repaired R9 rows whose false edge survives only in history. */
  listImportedSkillsWithLegacyCollisionHistory(
    limit: number,
    cursor: { createdAt: string; id: string } | number = 0,
    sourceAgentId?: string, sourceSkillId?: string
  ): MemoryRow[] {
    const keyset = typeof cursor === "object" && cursor !== null ? cursor : undefined;
    const offset = typeof cursor === "number" ? cursor : 0;
    const rows = this.db.prepare(`SELECT m.* FROM memories m
      WHERE m.memory_layer = 'Skill'
        AND memmy_is_imported_skill(m.properties_json, m.info_json, m.tags_json, m.memory_key) = 1
        ${sourceAgentId === undefined ? "" : `AND ${importedSkillAgentIdSql("json_extract(m.properties_json, '$.internal_info.source_agent_id')")} = ?`}
        ${sourceSkillId === undefined ? "" : `AND ${SKILL_SOURCE_ID_SQL} = ?`}
        ${keyset === undefined ? "" : "AND (m.created_at > ? OR (m.created_at = ? AND m.id > ?))"}
        AND ${LEGACY_SKILL_COLLISION_SQL}
      ORDER BY m.created_at, m.id LIMIT ? OFFSET ?`).all(
        ...(sourceAgentId === undefined ? [] : [normalizeAgentIdKey(sourceAgentId)]), ...(sourceSkillId === undefined ? [] : [sourceSkillId]),
        ...(keyset === undefined ? [] : [keyset.createdAt, keyset.createdAt, keyset.id]),
        limit,
        offset
      ) as MemorySqlRow[];
    return rows.map(row => this.hydrate(memoryFromSql(row)));
  }

  /** Pure historical projection; never relabel ambiguous source-shaped rows as manual. */
  resolveLegacyImportedSkillVersion(memory: MemoryRow, options: { displayOnly?: boolean } = {}): MemoryRow {
    const previous = memory.properties.internal_info;
    if (isUnverifiedLegacySkillCollision(memory)) {
      const peers = this.listImportedSkillsForSource(String(previous.source_agent_id ?? ""), options)
        .filter(peer => peer.id !== memory.id && !isUnverifiedLegacySkillCollision(peer)
          && importedSkillSourceIdentity(peer) === importedSkillSourceIdentity(memory)
          && (peer.properties.internal_info.superseded_by_skill_id === memory.id
            || this.db.prepare(`SELECT 1 FROM memory_change_log WHERE memory_id = ?
              AND json_extract(after_json, '$.properties.internal_info.superseded_by_skill_id') = ? LIMIT 1`)
              .get(peer.id, memory.id)));
      const current = currentImportedSkillVersion(peers.map(peer => this.resolveLegacyImportedSkillVersion(peer, options)));
      const missing = current && (importedSkillArchiveReason(current) === "source_missing"
        || current.properties.internal_info.source_state === "source_missing");
      const status = memory.status === "deleted" || memory.deletedAt ? memory.status : "archived";
      const internal = { ...previous, source_review_required: true,
        source_state: missing ? "source_missing" : previous.source_state === "source_missing" ? "source_missing" : "source_review_pending",
        archive_reason: importedSkillArchiveReason(memory) === "user" ? "user" : "source_review_pending" };
      return { ...memory, status, properties: { ...memory.properties, status, internal_info: internal } };
    }
    const untrustedEdge = (row: MemoryRow): MemoryRow | undefined => {
      const targetId = row.properties.internal_info.superseded_by_skill_id;
      const target = typeof targetId === "string"
        ? options.displayOnly ? this.getIncludingDeletedForDisplay(targetId) : this.getIncludingDeleted(targetId)
        : undefined;
      return target && target.memoryLayer === "Skill"
        && (!hasImportedSkillSourceEvidence(target) || isUnverifiedLegacySkillCollision(target)) ? target : undefined;
    };
    const successor = untrustedEdge(memory);
    // Unknown/empty/genuine successor markers retain their historical meaning.
    if (!successor && typeof previous.superseded_by_skill_id === "string") return memory;
    const snapshot = (json: string | null): MemoryRow | undefined => {
      const value: unknown = json === null ? undefined : parseJson(json, undefined);
      if (!isRecord(value) || value.id !== memory.id || value.memoryLayer !== "Skill"
        || !isRecord(value.properties) || !isRecord(value.properties.internal_info)) return undefined;
      const row = value as unknown as MemoryRow;
      const fields = row.properties.internal_info;
      if (normalizeAgentIdKey(String(fields.source_agent_id ?? "")) !== normalizeAgentIdKey(String(previous.source_agent_id ?? ""))
        || importedSkillSourceIdentity(row) !== importedSkillSourceIdentity(memory)
        || fields.imported_at !== previous.imported_at
        || typeof fields.source_content_hash === "string" && typeof previous.source_content_hash === "string"
          && fields.source_content_hash !== previous.source_content_hash) return undefined;
      return row;
    };
    let provedCollision = Boolean(successor);
    let observed: MemoryRow | undefined;
    let laterAbsence: MemoryRow | undefined;
    let userArchived = false;
    let pendingUserSnapshot: MemoryRow | undefined;
    let sourceObservationBarrier = false;
    // Iteration uses (memory_id, seq) and stops at the nearest real observation.
    // User archive/restore and previous repair events never establish presence.
    for (const change of this.db.prepare(`SELECT change_type, source, before_json, after_json
      FROM memory_change_log WHERE memory_id = ? ORDER BY seq DESC`).iterate(memory.id) as Iterable<{
        change_type: string; source: string; before_json: string | null; after_json: string | null;
      }>) {
      const after = snapshot(change.after_json);
      const before = snapshot(change.before_json);
      const afterEdge = after && untrustedEdge(after);
      const beforeEdge = before && untrustedEdge(before);
      if (pendingUserSnapshot && (!after || !Number.isFinite(after.version) || !Number.isFinite(pendingUserSnapshot.version))) {
        sourceObservationBarrier = true;
        break;
      }
      if (pendingUserSnapshot && after && after.version <= pendingUserSnapshot.version) {
        // Follow a neutral user/present snapshot to the event that produced it.
        // A missing version may hide a later real source observation: do not
        // carry an older absence across that pruned segment of the chain.
        if (after.version < pendingUserSnapshot.version) { sourceObservationBarrier = true; break; }
        pendingUserSnapshot = undefined;
      }
      if (after && (change.change_type === "create" || change.change_type === "update")
        && (change.source === "memory.add" || change.source === "agent_skill.reconcile")) {
        if (!provedCollision) return memory;
        if (!afterEdge) observed = after;
        else sourceObservationBarrier = true;
        break;
      }
      if (after && change.change_type === "agent_skill_source_missing") laterAbsence ??= after;
      if (!provedCollision && !afterEdge && !beforeEdge) continue;
      provedCollision = true;
      if (laterAbsence) { observed = laterAbsence; break; }
      // R9 repair and archive logs can contain the bad pre-repair row but an
      // invented after.source_state=present. Only its earlier side is evidence.
      const candidates = change.change_type === "read_only_skill_superseded" ? [before]
        : change.change_type === "legacy_manual_supersession_repaired" || beforeEdge && !afterEdge ? [before]
          : [after, before];
      for (const candidate of candidates) {
        if (!candidate || untrustedEdge(candidate)) continue;
        const reason = importedSkillArchiveReason(candidate);
        if (reason === "user") {
          userArchived = true;
          if (typeof candidate.properties.internal_info.superseded_by_skill_id !== "string"
            && (candidate.properties.internal_info.source_state === "present"
              || candidate.properties.internal_info.source_state === undefined)) {
            // R9 could synthesize present while archiving a repaired collision.
            // Preserve the archive, but trace source facts independently.
            pendingUserSnapshot = candidate;
            continue;
          }
        }
        if (reason === "source_review_pending" || reason === "scan_pending") continue;
        observed = candidate;
        break;
      }
      if (observed) break;
    }
    if (!provedCollision) return memory;
    if (pendingUserSnapshot) sourceObservationBarrier = true;
    const internal = { ...previous };
    const currentReason = importedSkillArchiveReason(memory);
    delete internal.superseded_by_skill_id;
    if (currentReason === "superseded") delete internal.archive_reason;
    if (userArchived && (currentReason === undefined || currentReason === "superseded")) internal.archive_reason = "user";
    if (observed) {
      const restored = observed.properties.internal_info;
      const reason = importedSkillArchiveReason(observed);
      if (typeof restored.superseded_by_skill_id === "string" && !untrustedEdge(observed)) {
        internal.superseded_by_skill_id = restored.superseded_by_skill_id;
      }
      if (!userArchived && (currentReason === undefined || currentReason === "superseded") && reason !== undefined) internal.archive_reason = reason;
      // A no-pointer R9 archive may have overwritten the source state itself.
      // The proven false-edge chain permits replacing that synthesized value.
      if (internal.source_state === undefined || !successor && internal.source_state === "present") {
        if (restored.source_state !== undefined) internal.source_state = restored.source_state;
        else if (reason === "source_missing") internal.source_state = "source_missing";
        else if (!successor) internal.source_state = "source_review_pending";
      }
    } else if (sourceObservationBarrier && userArchived
      || !successor && internal.source_state === "present" && !sourceObservationBarrier) {
      internal.source_state = "source_review_pending";
    }
    const manualMissing = successor && !isUnverifiedLegacySkillCollision(successor)
      && (importedSkillArchiveReason(successor) === "source_missing" || successor.properties.internal_info.source_state === "source_missing");
    const laterSourceEpoch = successor && typeof previous.imported_at === "string"
      && Number.isFinite(Date.parse(previous.imported_at)) && Number.isFinite(Date.parse(successor.updatedAt))
      && Date.parse(previous.imported_at) > Date.parse(successor.updatedAt);
    if (internal.source_state === undefined && manualMissing && !sourceObservationBarrier && !laterSourceEpoch && (!observed
      || Number.isFinite(Date.parse(successor!.updatedAt)) && Number.isFinite(Date.parse(observed.updatedAt))
        && Date.parse(successor!.updatedAt) >= Date.parse(observed.updatedAt))) internal.source_state = "source_missing";
    return { ...memory, properties: { ...memory.properties, internal_info: internal } };
  }

  /** Seeds each installed source identity from its current version before the first scan. */
  legacyInstalledSkillsForAgent(sourceAgentId: string): AgentSkillInstallations {
    const groups = new Map<string, MemoryRow[]>();
    for (const raw of this.listImportedSkillsForSource(sourceAgentId)) {
      const memory = this.resolveLegacyImportedSkillVersion(raw);
      const identity = importedSkillSourceIdentity(memory);
      const versions = groups.get(identity) ?? [];
      versions.push(memory);
      groups.set(identity, versions);
    }
    const skills: AgentSkillInstallation[] = [];
    const registrations: AgentSkillInstallation[] = [];
    for (const [sourceSkillId, versions] of groups) {
      const current = currentImportedSkillVersion(versions);
      if (!current || importedSkillArchiveReason(current) === "source_missing"
        || current.properties.internal_info.source_state === "source_missing") continue;
      const normalizedName = importedSkillName(current);
      if (!normalizedName) continue;
      const entries = current.properties.internal_info.source_kind === "plugin" ? registrations : skills;
      entries.push({ sourceSkillId, normalizedName });
    }
    return { version: 1, skills, registrations };
  }

  /** The same pure inventory projection is used by cold readers and transactional repair. */
  resolvedSkillInstallationsForAgent(sourceAgentId: string, legacyManuals: readonly MemoryRow[] = []): AgentSkillInstallations {
    const saved = this.db.prepare("SELECT value_json FROM runtime_kv WHERE key = ?")
      .get(agentSkillInstallationsKey(sourceAgentId)) as { value_json: string } | undefined;
    const stored = saved ? parseJson(saved.value_json, undefined) as AgentSkillInstallations | undefined : undefined;
    if (stored?.version !== 1) return this.legacyInstalledSkillsForAgent(sourceAgentId);
    const versions = this.listImportedSkillsForSource(sourceAgentId);
    const manuals = new Map<string, MemoryRow>();
    const addManual = (memory: MemoryRow) => {
      if (memory.memoryLayer === "Skill" && !hasImportedSkillSourceEvidence(memory)) manuals.set(memory.id, memory);
    };
    for (const manual of legacyManuals) addManual(manual);
    const oldManuals = this.db.prepare(`SELECT * FROM memories
      WHERE memory_layer = 'Skill' AND json_extract(properties_json, '$.internal_info.read_only') = 1
        AND memmy_is_imported_skill(properties_json, info_json, tags_json, memory_key) = 0
        AND ${importedSkillAgentIdSql("json_extract(properties_json, '$.internal_info.source_agent_id')")} = ?`)
      .all(normalizeAgentIdKey(sourceAgentId)) as MemorySqlRow[];
    for (const row of oldManuals) addManual(this.hydrate(memoryFromSql(row)));
    for (const version of versions) {
      const successorId = version.properties.internal_info.superseded_by_skill_id;
      const successor = typeof successorId === "string" ? this.getIncludingDeleted(successorId) : undefined;
      if (successor) addManual(successor);
    }
    const affected = new Set<string>();
    for (const manual of manuals.values()) {
      for (const identity of [manual.id, manual.memoryKey, importedSkillSourceIdentity(manual)]) if (identity) affected.add(identity);
    }
    const groups = new Map<string, MemoryRow[]>();
    for (const raw of versions) {
      const identity = importedSkillSourceIdentity(raw);
      if (manuals.has(String(raw.properties.internal_info.superseded_by_skill_id ?? ""))) affected.add(identity);
      const resolved = this.resolveLegacyImportedSkillVersion(raw);
      if (isUnverifiedLegacySkillCollision(raw)) { affected.add(identity); continue; }
      if (JSON.stringify(resolved.properties.internal_info) !== JSON.stringify(raw.properties.internal_info)) affected.add(identity);
      const group = groups.get(identity) ?? [];
      group.push(resolved);
      groups.set(identity, group);
    }
    const skills = new Map(stored.skills.map(entry => [entry.sourceSkillId, entry]));
    const missing = (memory: MemoryRow) => importedSkillArchiveReason(memory) === "source_missing"
      || memory.properties.internal_info.source_state === "source_missing";
    for (const identity of affected) {
      const group = groups.get(identity) ?? [];
      const current = currentImportedSkillVersion(group);
      if (current && !missing(current)) {
        const normalizedName = importedSkillName(current);
        if (normalizedName && current.properties.internal_info.source_kind !== "plugin") {
          skills.set(identity, { sourceSkillId: identity, normalizedName });
        }
      } else if (current && missing(current) || group.length === 0 || group.every(missing)) {
        // Equal manual/file titles do not validate a contaminated entry. Only
        // resolved source evidence can retain it; unrelated inventory is kept.
        skills.delete(identity);
      }
      // History-only/deleted groups without absence evidence do not disprove a
      // separately recorded installation. Preserve their existing inventory.
    }
    return { version: 1, skills: [...skills.values()], registrations: stored.registrations };
  }

  /** Most recently modified current imported skill satisfying the request filter. */
  latestImportedSkillsByName(names: readonly string[], filter: MemoryFilter = {}): Map<string, string> {
    const result = new Map<string, string>();
    if (names.length === 0) return result;
    const built = buildMemoryWhere({ ...filter, memoryLayer: "Skill", status: ["activated", "resolving"], eligibleImportedSkillsOnly: true }, this.db);
    const rows = recallSnapshot(this.db, () => this.db.prepare(
        `SELECT id, json_extract(properties_json, '$.internal_info.normalized_name') AS normalizedName,
           json_extract(properties_json, '$.internal_info.name') AS name, json_extract(info_json, '$.title') AS title
         FROM memories
         WHERE ${built.where}${recallExclusions(this.db)}
           AND memmy_is_imported_skill(properties_json, info_json, tags_json, memory_key) = 1
           AND trim(COALESCE(json_extract(properties_json, '$.internal_info.source_agent_id'), '')) != ''
         ORDER BY COALESCE(json_extract(properties_json, '$.internal_info.source_modified_at'), timeline, created_at) DESC, id`
      ).all(...built.params) as Array<{ id: string; normalizedName: unknown; name: unknown; title: unknown }>);
    const wanted = new Set(names.map(normalizeSkillName));
    for (const row of rows) {
      const rawName = [row.normalizedName, row.name, row.title].find(value => typeof value === "string" && value.trim());
      const name = typeof rawName === "string" ? normalizeSkillName(rawName) : "";
      if (!wanted.has(name) || result.has(name)) continue;
      const memory = this.get(row.id);
      if (memory && importedSkillSourceEligible(this.db, memory)) result.set(name, row.id);
    }
    return result;
  }

  /** Live imported Skill records whose retrieval representation version differs from the given one. */
  listImportedSkillsByRetrievalVersion(version: number, mode: "below" | "at", limit: number): MemoryRow[] {
    const rows = this.db.prepare(
      `SELECT * FROM memories
       WHERE memory_layer = 'Skill'
         AND deleted_at IS NULL
         AND memmy_is_imported_skill(properties_json, info_json, tags_json, memory_key) = 1
         AND COALESCE(json_extract(properties_json, '$.internal_info.retrieval_representation_version'), 0) ${mode === "below" ? "<" : "BETWEEN 1 AND"} ?
       ORDER BY created_at, id
       LIMIT ?`
    ).all(version, limit) as MemorySqlRow[];
    return rows.map((row) => this.hydrate(memoryFromSql(row)));
  }

  /** Page by immutable rowid. A failed group may remain eligible until the next startup. */
  listStartupSkillGroups(after: number, limit: number, version: number, phase: "manual" | "state" | "retrieval") {
    const condition = phase === "state" ? `AND (COALESCE(json_extract(properties_json, '$.internal_info.import_state_version'), 0) < ?
      OR ${LEGACY_SKILL_COLLISION_SQL})` : phase === "retrieval" ? `AND deleted_at IS NULL
      AND COALESCE(json_extract(properties_json, '$.internal_info.retrieval_representation_version'), 0) < ?` : "";
    return this.db.prepare(`SELECT m.rowid AS cursor,
      ${importedSkillAgentIdSql("json_extract(properties_json, '$.internal_info.source_agent_id')")} AS sourceAgentId,
      ${SKILL_SOURCE_ID_SQL} AS sourceSkillId
      FROM memories m WHERE m.rowid > ? AND m.memory_layer = 'Skill'
        AND json_extract(properties_json, '$.internal_info.read_only') = 1
        AND memmy_is_imported_skill(properties_json, info_json, tags_json, memory_key) = ?
        ${condition}
      ORDER BY m.rowid LIMIT ?`).all(after, phase === "manual" ? 0 : 1, ...(phase === "manual" ? [] : [version]), limit) as Array<{ cursor: number; sourceAgentId: string; sourceSkillId: string }>;
  }

  /**
   * Rewrites the body and metadata of a row that is already soft-deleted;
   * update() only touches live rows. Status, times and version stay as they are.
   */
  rewriteDeletedRow(memory: MemoryRow): void {
    const sql = memoryToSql(prepareMemoryForStorage(memory).memory);
    this.db.prepare(
      `UPDATE memories
       SET memory_value = @memoryValue, info_json = @infoJson, properties_json = @propertiesJson
       WHERE id = @id AND (deleted_at IS NOT NULL OR status = 'deleted')`
    ).run({ id: sql.id, memoryValue: sql.memoryValue, infoJson: sql.infoJson, propertiesJson: sql.propertiesJson });
    this.db.prepare(`DELETE FROM memories_fts WHERE id = ?`).run(memory.id);
  }

  archivePriorReadOnlySkillVersions(input: {
    sourceAgentId: string;
    sourceSkillIdentity: string;
    currentMemoryId: string;
    at: string;
  }): MemoryRow[] {
    const rows = this.db.prepare(
      `SELECT * FROM memories
       WHERE memory_layer = 'Skill'
         AND id != ?
         AND deleted_at IS NULL
         AND status IN ('activated', 'resolving')
         AND memmy_is_imported_skill(properties_json, info_json, tags_json, memory_key) = 1
         AND ${importedSkillAgentIdSql("json_extract(properties_json, '$.internal_info.source_agent_id')")} = ?
         AND COALESCE(
           json_extract(properties_json, '$.internal_info.source_skill_id'),
           json_extract(properties_json, '$.internal_info.source_skill_path')
         ) = ?`
    ).all(
      input.currentMemoryId,
      normalizeAgentIdKey(input.sourceAgentId),
      input.sourceSkillIdentity
    ) as MemorySqlRow[];
    return rows.map((row) => {
      const memory = this.hydrate(memoryFromSql(row));
      const internalSkill = isRecordLike(memory.properties.internal_info.skill)
        ? memory.properties.internal_info.skill
        : {};
      return this.update({
        ...memory,
        status: "archived",
        properties: {
          ...memory.properties,
          status: "archived",
          internal_info: {
            ...memory.properties.internal_info,
            superseded_by_skill_id: input.currentMemoryId,
            skill: { ...internalSkill, status: "archived" }
          }
        },
        updatedAt: input.at
      });
    });
  }

  getMany(ids: string[], options: { includeVectors?: boolean } = {}): MemoryRow[] {
    if (ids.length === 0) {
      return [];
    }
    const placeholders = ids.map(() => "?").join(", ");
    const rows = this.db
      .prepare(`SELECT * FROM memories WHERE id IN (${placeholders}) AND deleted_at IS NULL`)
      .all(...ids) as MemorySqlRow[];
    const vectors = options.includeVectors === false ? undefined : this.vectors.getMany(rows.map((row) => row.id));
    const byId = new Map(rows.map((row) => {
      const memory = memoryFromSql(row);
      if (vectors) attachMemoryVectors(memory, vectors.get(row.id) ?? []);
      return [row.id, memory];
    }));
    return ids.map((id) => byId.get(id)).filter((row): row is MemoryRow => Boolean(row));
  }

  /** Title scheduling needs provenance, never conversation bodies or vectors. */
  areAllHistoricalCaptureMemories(ids: readonly string[]): boolean {
    const distinctIds = [...new Set(ids)];
    if (distinctIds.length === 0) return false;
    const row = this.db.prepare(`SELECT COUNT(*) AS found,
      COALESCE(SUM(CASE WHEN
        json_extract(properties_json, '$.internal_info.capture_origin') = 'agent_source_scan'
        AND lower(COALESCE(agent_id, '')) != 'memmy-onboarding'
        AND NOT EXISTS (SELECT 1 FROM (
          SELECT value FROM json_each(CASE WHEN json_type(tags_json) = 'array' THEN tags_json ELSE '[]' END)
          UNION ALL
          SELECT value FROM json_each(CASE WHEN json_type(info_json, '$.tags') = 'array'
            THEN json_extract(info_json, '$.tags') ELSE '[]' END)
          UNION ALL
          SELECT value FROM json_each(CASE WHEN json_type(properties_json, '$.tags') = 'array'
            THEN json_extract(properties_json, '$.tags') ELSE '[]' END)
        ) WHERE lower(value) IN ('first-encounter-report', 'onboarding-report'))
        THEN 1 ELSE 0 END), 0) AS historical
      FROM memories
      WHERE id IN (SELECT value FROM json_each(?)) AND deleted_at IS NULL`)
      .get(toJson(distinctIds)) as { found: number; historical: number };
    return row.found === distinctIds.length && row.historical === row.found;
  }

  listStartupPage(filter: MemoryFilter, cursor: number, limit: number) {
    const built = this.memoryWhere(filter);
    const rows = this.db.prepare(`SELECT rowid AS cursor, * FROM memories
      WHERE (${built.where}) AND rowid > ? ORDER BY rowid LIMIT ?`)
      .all(...built.params, cursor, limit) as Array<MemorySqlRow & { cursor: number }>;
    return rows.map(row => ({ cursor: row.cursor, memory: this.hydrate(memoryFromSql(row)) }));
  }

  listIds(filter: MemoryFilter, limit: number): string[] {
    const { where, params } = this.memoryWhere(filter);
    return this.db.prepare(`SELECT id FROM memories WHERE ${where}
      ORDER BY created_at DESC, updated_at DESC, id DESC LIMIT ?`).pluck().all(...params, limit) as string[];
  }

  list(filter: MemoryFilter = {}, limit = 50, offset = 0): MemoryRow[] {
    const built = this.memoryWhere(filter);
    const rows = this.db
      .prepare(
        `SELECT *
         FROM memories
         WHERE ${built.where}
         ORDER BY created_at DESC, updated_at DESC, id DESC
         LIMIT ? OFFSET ?`
      )
      .all(...built.params, limit, offset) as MemorySqlRow[];
    return this.hydrateMany(rows.map(memoryFromSql));
  }

  /** Keep panel, export and maintenance reads independent of recall publication. */
  listForRecall(filter: MemoryFilter, limit = -1): MemoryRow[] {
    return recallSnapshot(this.db, () => {
      const built = this.memoryWhere(filter);
      const rows = this.db.prepare(`SELECT * FROM memories WHERE ${built.where}${recallExclusions(this.db)}
        ORDER BY created_at DESC, updated_at DESC, id DESC LIMIT ?`).all(...built.params, limit) as MemorySqlRow[];
      return this.hydrateMany(rows.map(memoryFromSql));
    });
  }

  listStats(): MemoryStatsRow[] {
    return Array.from(this.iterateStats());
  }

  /** A bounded consumer can yield between rows without materializing a large
   * native SQLite result in one uninterruptible call. */
  *iterateStats(): IterableIterator<MemoryStatsRow> {
    const rows = this.db
      .prepare(
        `SELECT id,
                conversation_id,
                session_id,
                agent_id,
                app_id,
                status,
                memory_layer,
                created_at,
                updated_at,
                ${memoryDisplayedSourceSql("NULL", "memories")} AS displayed_source,
                CASE WHEN json_type(info_json, '$.source')='text' THEN json_extract(info_json, '$.source') END AS info_source,
                CASE WHEN json_type(properties_json, '$.internal_info.source')='text'
                  THEN json_extract(properties_json, '$.internal_info.source') END AS internal_source
         FROM memories
         WHERE deleted_at IS NULL
           AND ${NOT_PLUGIN_REGISTRATION_SQL}`
      )
      .iterate() as IterableIterator<{
        id: string;
        conversation_id: string | null;
        session_id: string | null;
        agent_id: string | null;
        app_id: string | null;
        status: MemoryStatus;
        memory_layer: MemoryLayer;
        created_at: string;
        updated_at: string;
        displayed_source: string | null;
        info_source: unknown;
        internal_source: unknown;
      }>;
    for (const row of rows) yield {
      id: row.id,
      conversationId: row.conversation_id ?? undefined,
      sessionId: row.session_id ?? undefined,
      agentId: row.agent_id ?? undefined,
      appId: row.app_id ?? undefined,
      status: row.status,
      memoryLayer: row.memory_layer,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      displayedSource: row.displayed_source ?? undefined,
      infoSource: row.displayed_source ?? row.info_source,
      internalSource: row.internal_source
    };
  }

  listPendingAgentSourceImportSummaries(limit = 10000, targetMemoryIds?: readonly string[]): MemoryRow[] {
    if (targetMemoryIds && targetMemoryIds.length === 0) return [];
    const targetClause = targetMemoryIds
      ? `AND memories.id IN (${targetMemoryIds.map(() => "?").join(", ")})`
      : "";
    const rows = this.db
      .prepare(
        `SELECT *
         FROM memories
         WHERE deleted_at IS NULL
           AND status != 'deleted'
           AND memory_layer = 'L1'
           ${targetClause}
           AND (
             json_extract(properties_json, '$.internal_info.plugin_algorithm') LIKE 'memory.add.import_async.%'
             OR EXISTS (
               SELECT 1 FROM json_each(memories.tags_json)
               WHERE lower(json_each.value) = 'agent-source'
             )
           )
           AND EXISTS (
             SELECT 1 FROM memory_processing_state
             WHERE memory_processing_state.memory_id = memories.id
               AND memory_processing_state.state = 'summary_pending'
           )
           AND NOT EXISTS (
             SELECT 1
             FROM evolution_jobs
             WHERE evolution_jobs.target_memory_id = memories.id
               AND evolution_jobs.job_type = 'import_summary'
               AND evolution_jobs.status IN ('queued', 'leased')
               AND json_extract(evolution_jobs.payload_json, '$.contentHash') = memories.content_hash
           )
         ORDER BY created_at DESC, updated_at DESC, id DESC
         LIMIT ?`
      )
      .all(...(targetMemoryIds ?? []), limit) as MemorySqlRow[];
    return this.hydrateMany(rows.map(memoryFromSql));
  }

  listUnprocessedAgentSourceImports(limit = 10000): MemoryRow[] {
    const rows = this.db
      .prepare(
        `SELECT *
         FROM memories
         WHERE deleted_at IS NULL
           AND status != 'deleted'
           AND memory_layer = 'L1'
           AND (
             json_extract(properties_json, '$.internal_info.plugin_algorithm') LIKE 'memory.add.import_async.%'
             OR EXISTS (
               SELECT 1 FROM json_each(memories.tags_json)
               WHERE lower(json_each.value) = 'agent-source'
             )
           )
           AND EXISTS (
             SELECT 1 FROM memory_processing_state
             WHERE memory_processing_state.memory_id = memories.id
               AND memory_processing_state.state IN (
                 'summary_pending', 'summarizing', 'embedding_pending', 'embedding'
               )
           )
         ORDER BY created_at DESC, updated_at DESC, id DESC
         LIMIT ?`
      )
      .all(limit) as MemorySqlRow[];
    return this.hydrateMany(rows.map(memoryFromSql));
  }

  listImportMemoriesNeedingSummary(limit = 10000, memoryId?: string): MemoryRow[] {
    const rows = this.db
      .prepare(
        `SELECT *
         FROM memories
         WHERE deleted_at IS NULL
           AND status != 'deleted'
           AND memory_layer = 'L1'
           ${memoryId === undefined ? "" : "AND id = ?"}
           AND (
             json_extract(properties_json, '$.internal_info.plugin_algorithm') LIKE 'memory.add.import_async.%'
             OR EXISTS (
               SELECT 1 FROM json_each(memories.tags_json)
               WHERE lower(json_each.value) = 'agent-source'
             )
           )
           AND LOWER(TRIM(COALESCE(
             json_extract(properties_json, '$.internal_info.trace.summary'),
             json_extract(info_json, '$.summary'),
             json_extract(properties_json, '$.internal_info.summary'),
             ''
           ))) IN ('user', 'assistant', 'system', 'tool', 'developer', '摘要排队中', '摘要整理中', '摘要总结中')
         ORDER BY created_at DESC, updated_at DESC, id DESC
         LIMIT ?`
      )
      .all(...(memoryId === undefined ? [] : [memoryId]), limit) as MemorySqlRow[];
    return this.hydrateMany(rows.map(memoryFromSql));
  }

  /** Bounded, idempotent upgrade pass; deleted observations never re-enter processing. */
  listUnprocessedObservations(limit = 100): MemoryRow[] {
    const rows = this.db.prepare(`SELECT * FROM memories
      WHERE deleted_at IS NULL AND status = 'activated' AND memory_layer = 'L1'
        AND json_extract(properties_json, '$.internal_info.memory_kind') = 'observed_activity'
        AND json_type(properties_json, '$.internal_info.external_evidence') = 'object'
        AND COALESCE(json_extract(properties_json, '$.internal_info.observation_memory.schema_version'), 0) < 1
      ORDER BY created_at DESC, id DESC LIMIT ?`).all(Math.min(Math.max(limit, 0), 1000)) as MemorySqlRow[];
    return this.hydrateMany(rows.map(memoryFromSql));
  }

  listUnindexedL1Imports(limit = 10000): MemoryRow[] {
    const rows = this.db
      .prepare(
        `SELECT memories.*
         FROM memories
         WHERE memories.deleted_at IS NULL
           AND memories.status != 'deleted'
           AND memories.memory_layer = 'L1'
           AND (
             json_extract(memories.properties_json, '$.internal_info.plugin_algorithm') LIKE 'memory.add.import_async.%'
             OR EXISTS (
               SELECT 1 FROM json_each(memories.tags_json)
               WHERE lower(json_each.value) = 'agent-source'
             )
           )
           AND EXISTS (
             SELECT 1 FROM memory_processing_state
             WHERE memory_processing_state.memory_id = memories.id
               AND memory_processing_state.state = 'embedding_pending'
           )
           AND NOT EXISTS (
             SELECT 1
             FROM memory_vector_entries
             WHERE memory_vector_entries.memory_id = memories.id
               AND memory_vector_entries.vector_field = 'vec_summary'
           )
         ORDER BY memories.updated_at ASC, memories.id ASC
         LIMIT ?`
      )
      .all(limit) as MemorySqlRow[];
    return this.hydrateMany(rows.map(memoryFromSql));
  }

  /** Cheap admission hint only. The scoped existence query remains authoritative. */
  hasRetrievalRows(layers: readonly MemoryLayer[]): boolean {
    if (!layers.length) return false;
    return recallSnapshot(this.db, () => Boolean(this.db.prepare(`SELECT 1 FROM memories
        WHERE memory_layer IN (${layers.map(() => "?").join(",")})
          AND status IN ('activated', 'resolving') AND deleted_at IS NULL${recallExclusions(this.db)} LIMIT 1`).get(...layers)));
  }

  exists(filter: MemoryFilter = {}): boolean {
    const built = this.memoryWhere(filter);
    return recallSnapshot(this.db, () => Boolean(this.db.prepare(`SELECT 1 FROM memories WHERE ${built.where}${recallExclusions(this.db)} LIMIT 1`).get(...built.params)));
  }

  count(filter: MemoryFilter = {}): number {
    const built = this.memoryWhere(filter);
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS count
         FROM memories
         WHERE ${built.where}`
      )
      .get(...built.params) as { count: number } | undefined;
    return Number(row?.count ?? 0);
  }

  search(query: string, filter: MemoryFilter = {}, limit = 8, offset = 0): RecallHit[] {
    const built = this.memoryWhere({
      ...filter,
      status: filter.status ?? ["activated", "resolving"]
    });
    const poolLimit = Math.min(Math.max(limit + offset, limit), 500);
    const rows = recallSnapshot(this.db, () => this.db
        .prepare(
          `SELECT *
           FROM memories
           WHERE ${built.where}${recallExclusions(this.db)}
           ORDER BY updated_at DESC
           LIMIT ?`
        )
        .all(...built.params, poolLimit) as MemorySqlRow[]);

    const tagFilter = filter.tags?.map((tag) => tag.toLowerCase()) ?? [];
    const scored = rows
      .map(memoryFromSql)
      .filter((memory) =>
        tagFilter.length === 0
          ? true
          : tagFilter.every((tag) => memory.tags.some((candidate) => candidate.toLowerCase() === tag))
      )
      .map((memory) => ({
        memory,
        score: scoreMemory(query, memory)
      }))
      .filter((item) => query.trim().length === 0 || item.score > 0)
      .sort((a, b) => b.score - a.score || b.memory.updatedAt.localeCompare(a.memory.updatedAt));

    return scored.slice(offset, offset + limit).map(({ memory, score }) => ({
      id: memory.id,
      kind: kindFromMemory(memory),
      memoryLayer: memory.memoryLayer,
      status: memory.status,
      title: listTitleForMemory(memory),
      snippet: snippetForQuery(memory.memoryValue, query),
      score,
      tags: memory.tags,
      updatedAt: memory.updatedAt,
      source: memory.memoryLayer === "Skill" ? "skill" : "search"
    }));
  }

  panelMemberIds(filter: MemoryFilter = {}, query?: string): string[] {
    // Only management reads can use the displayed-source projection. Ownership
    // and other repository filters retain their existing source-table semantics.
    const cachedKeys = new Set(["panelSource", "panelVisible", "memoryLayer", "status", "agentId", "excludedAgentIds", "tags"]);
    if (filter.panelSource && filter.panelVisible &&
        Object.entries(filter).every(([key, value]) => value === undefined || cachedKeys.has(key))) {
      ensurePanelCache(this.db, ["memories"]);
      const clauses = [visibleFactSql("f", filter.memoryLayer === "Skill")];
      const params: SqlValue[] = [];
      const search = query?.trim() ? buildMemorySearchWhere(query, true) : undefined;
      for (const [column, value] of [
        ["memory_layer", filter.memoryLayer],
        ["status", filter.status ?? (search ? ["activated", "resolving"] : undefined)]
      ] as const) {
        const values = value === undefined ? [] : Array.isArray(value) ? value : [value];
        if (values.length) {
          clauses.push(`f.${column} IN (${values.map(() => "?").join(",")})`);
          params.push(...values);
        }
      }
      const source = filter.agentId?.trim()
        ? agentIdMatchClause("sources.source", filter.agentId)
        : agentIdExclusionClause("sources.source", filter.excludedAgentIds ?? []);
      if (source) {
        // Match aliases once per distinct producer, then use the source index.
        clauses.push(`f.source IN (WITH sources AS MATERIALIZED (SELECT DISTINCT source FROM panel_memory_facts)
          SELECT sources.source FROM sources WHERE ${source.sql})`);
        params.push(...source.params);
      }
      // Body/metadata search and tags are evaluated only for candidate facts.
      if (search || filter.tags?.some(tag => tag.trim())) {
        const tags = this.memoryWhere({tags: filter.tags});
        clauses.push(`EXISTS(SELECT 1 FROM memories WHERE memories.id=f.id AND ${tags.where}${search?.where ? ` AND (${search.where})` : ""})`);
        params.push(...tags.params, ...(search?.params ?? []));
      }
      return this.db.prepare(`SELECT f.id FROM panel_memory_facts f WHERE ${clauses.join(" AND ")}
        ORDER BY ${search ? "f.updated_at DESC,f.id DESC" : "f.created_at DESC,f.updated_at DESC,f.id DESC"}`)
        .pluck().all(...params) as string[];
    }
    const built = this.memoryWhere(query?.trim() ? {...filter, status: filter.status ?? ["activated", "resolving"]} : filter);
    const search = query?.trim() ? buildMemorySearchWhere(query, true) : undefined;
    return this.db.prepare(`SELECT id FROM memories WHERE ${built.where} ${search?.where ? `AND (${search.where})` : ""}
      ORDER BY ${search ? "updated_at DESC, id DESC" : "created_at DESC, updated_at DESC, id DESC"}`)
      .pluck().all(...built.params, ...(search?.params ?? [])) as string[];
  }

  searchPanelIds(query: string, filter: MemoryFilter = {}, limit = 20, offset = 0): MemorySearchIdHit[] {
    const built = this.memoryWhere({
      ...filter,
      status: filter.status ?? ["activated", "resolving"]
    });
    const searchBuilt = buildMemorySearchWhere(query, true);
    if (!searchBuilt.where || limit <= 0) {
      return [];
    }

    const rows = this.db
      .prepare(
        `SELECT memories.id AS id
         FROM memories
         WHERE ${built.where}
           AND (${searchBuilt.where})
         ORDER BY memories.updated_at DESC, memories.id DESC
         LIMIT ? OFFSET ?`
      )
      .all(...built.params, ...searchBuilt.params, limit, offset) as Array<{ id: string }>;
    return rows.map((row, index) => ({ id: row.id, score: 1 / (offset + index + 1) }));
  }

  searchCount(query: string, filter: MemoryFilter = {}): number {
    const built = this.memoryWhere({
      ...filter,
      status: filter.status ?? ["activated", "resolving"]
    });
    const needles = searchNeedles(query);
    if (needles.length === 0) {
      return this.count(filter);
    }
    const searchBuilt = buildMemorySearchWhere(query, true);
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS count
         FROM memories
         WHERE ${built.where}
           AND (${searchBuilt.where})`
      )
      .get(...built.params, ...searchBuilt.params) as { count: number } | undefined;
    return Number(row?.count ?? 0);
  }

  recallSourceCandidates(turnId: string, filter: MemoryFilter, limit = 10_000, stepIndex?: number) {
    const built = this.memoryWhere(filter);
    // A valid step identifies the unit without retaining its body. For
    // legacy rows without a step, the original body/hash is part of the key.
    const step = "json_extract(properties_json,'$.internal_info.trace.step_index')";
    const rows = recallSnapshot(this.db, () => this.db.prepare(`SELECT id, memory_layer, content_hash, info_json,
        CASE WHEN json_type(properties_json,'$.internal_info.trace.step_index') IN ('integer','real') AND ${step} >= 0 AND ${step} = CAST(${step} AS INTEGER)
          THEN '' ELSE memory_value END AS memory_value,
        json_object('internal_info', json_object(
          'memory_kind', properties_json -> '$.internal_info.memory_kind',
          'trace', json_object(
            'turn_id', properties_json -> '$.internal_info.trace.turn_id',
            'raw_turn_id', properties_json -> '$.internal_info.trace.raw_turn_id',
            'step_index', properties_json -> '$.internal_info.trace.step_index',
            'unit_version', properties_json -> '$.internal_info.trace.unit_version',
            'sub_step_total', properties_json -> '$.internal_info.trace.sub_step_total'))) AS properties_json
        FROM memories WHERE ${built.where}${recallExclusions(this.db)}
        AND COALESCE(json_extract(info_json,'$.turn_id'),json_extract(properties_json,'$.internal_info.trace.turn_id'))=?
        ${stepIndex === undefined ? "" : `AND ${step}=?`}
        ORDER BY memories.id LIMIT ?`).all(...built.params, turnId, ...(stepIndex === undefined ? [] : [stepIndex]), limit) as
          Array<Pick<MemorySqlRow, "id" | "memory_layer" | "content_hash" | "memory_value" | "info_json" | "properties_json">>);
    return rows.map(row => ({
      id: row.id, memoryLayer: row.memory_layer, contentHash: row.content_hash, memoryValue: row.memory_value,
      info: JSON.parse(row.info_json) as MemoryRow["info"],
      properties: JSON.parse(row.properties_json) as MemoryRow["properties"]
    }));
  }

  searchVectorIds(
    query: number[],
    vectorField: EmbeddingRetryVectorField,
    filter: MemoryFilter = {},
    limit = 20,
    options: MemoryVectorSearchOptions = {}
  ): MemorySearchIdHit[] {
    if (query.length === 0 || limit <= 0) return [];
    // Resolve the route, filter the window and read vec0 in the same snapshot.
    return recallSnapshot(this.db, () => this.readVectorHits(query, vectorField, filter, limit, options));
  }

  private readVectorHits(
    query: number[], vectorField: EmbeddingRetryVectorField, filter: MemoryFilter,
    limit: number, options: MemoryVectorSearchOptions
  ): MemorySearchIdHit[] {
    const scoped: MemoryFilter = { ...filter, status: filter.status ?? ["activated", "resolving"] };
    const anyTag = buildAnyTagWhere(options.anyOfTags);
    const identity = options.identity ?? vectorEmbeddingIdentity(query);
    const candidateWindow = VECTOR_SEARCH_WINDOW;
    const vectorParams = [vectorField, query.length, ...(identity ? [identity.provider, identity.model] : [])];
    const parameters = [...vectorParams, ...anyTag.params];
    if (scoped.memoryLayer === "Skill" && options.skills) {
      const skills = options.skills;
      const key = JSON.stringify([scoped, vectorParams, options.anyOfTags]);
      const page = skills.read(this.db, key, () =>
        this.originalVectorWindow(scoped, Boolean(identity), anyTag.where, parameters));
      const window = page.rows.slice(0, candidateWindow);
      options.onWindow?.(window.map(row => row.id), page.rows.length > candidateWindow);
      const candidates = window.map(row => ({id: row.vector_id, memoryId: row.id, embeddingDim: row.embedding_dim}));
      return this.vectors.search(query, candidates, limit, page.distances).map(hit => ({...hit, channel: vectorField}));
    }
    const indexed = options.useIndex !== false && supportsSlimFilter(scoped) ? indexedRead(this.db, () => {
      const routed = options.useRouting !== false && routingReadable(this.db);
      const built = buildMemoryWhere({ ...scoped, excludedIds: undefined, tags: routed ? undefined : scoped.tags },
        this.db, routed ? "cover" : true);
      return (options.windows ?? new RecallVectorWindows()).read(this.db, {
        where: `${built.where} AND v.vector_field=? AND v.embedding_dim=?
          ${identity ? "AND v.embedding_provider=? AND v.embedding_model=?" : ""}
          ${!routed && anyTag.where ? `AND ${anyTag.where}` : ""}`,
        params: [...built.params, ...(routed ? vectorParams : parameters)]
      }, scoped.excludedIds, routed ? tagConditions(scoped.tags, options.anyOfTags) : undefined);
    }) : undefined;
    const rows = indexed ?? this.originalVectorWindow(scoped, Boolean(identity), anyTag.where, parameters);
    options.onWindow?.(rows.slice(0, candidateWindow).map(row => row.id), rows.length > candidateWindow);
    const candidates: VectorSearchCandidate[] = rows.slice(0, candidateWindow).map(row => ({
      id: row.vector_id, memoryId: row.id, embeddingDim: row.embedding_dim
    }));
    return this.vectors.search(query, candidates, limit).map(hit => ({ ...hit, channel: vectorField }));
  }

  private originalVectorWindow(filter: MemoryFilter, identity: boolean, tags: string, params: SqlValue[]) {
    const built = this.memoryWhere(filter);
    return this.db
      .prepare(
        `SELECT memories.id AS id,
                memory_vector_entries.id AS vector_id,
                memory_vector_entries.embedding_dim AS embedding_dim
         FROM memory_vector_entries
         JOIN memories ON memories.id = memory_vector_entries.memory_id
         WHERE ${built.where}${recallExclusions(this.db)}
           AND memory_vector_entries.vector_field = ?
           AND memory_vector_entries.embedding_dim = ?
           ${identity ? "AND memory_vector_entries.embedding_provider = ? AND memory_vector_entries.embedding_model = ?" : ""}
           ${tags ? `AND ${tags}` : ""}
         ORDER BY memory_vector_entries.updated_at DESC, memory_vector_entries.id DESC
         LIMIT ?`
      )
      .all(...built.params, ...params, VECTOR_SEARCH_WINDOW + 1) as Array<{
        id: string;
        vector_id: number;
        embedding_dim: number;
      }>;
  }

  hasVectorRows(filter: MemoryFilter = {}): boolean {
    const built = this.memoryWhere({
      ...filter,
      status: filter.status ?? ["activated", "resolving"]
    });
    const row = recallSnapshot(this.db, () => this.db
        .prepare(
          `SELECT 1 AS ok
           FROM memory_vector_entries
           JOIN memories ON memories.id = memory_vector_entries.memory_id
           WHERE ${built.where}${recallExclusions(this.db)}
           LIMIT 1`
        )
        .get(...built.params) as { ok: number } | undefined);
    return Boolean(row);
  }

  hasVector(memoryId: string, vectorField: MemoryVectorField = "vec_summary"): boolean {
    const row = this.db.prepare(
      `SELECT 1 AS ok
       FROM memory_vector_entries
       WHERE memory_id = ? AND vector_field = ?
       LIMIT 1`
    ).get(memoryId, vectorField) as { ok: number } | undefined;
    return Boolean(row);
  }

  searchFtsIds(ftsMatch: string | null | undefined, filter: MemoryFilter = {}, limit = 20, strict = false, useIndex = true): MemorySearchIdHit[] {
    if (!ftsMatch || limit <= 0) return [];
    const scoped: MemoryFilter = { ...filter, status: filter.status ?? ["activated", "resolving"] };
    const smallLayer = scoped.memoryLayer === "Skill" || scoped.memoryLayer === "L2" || scoped.memoryLayer === "L3";
    const search = (slim: boolean) => {
      const built = buildMemoryWhere(scoped, this.db, slim && !smallLayer);
      built.where += recallExclusions(this.db, "memories.id", slim && !smallLayer);
      if (slim && smallLayer) {
        // FTS5's id is UNINDEXED. Looking it up for every common L1 hit
        // loads the text pages again for each small layer. The unary + keeps
        // MATCH as the driver instead of re-running it for every rowid.
        // Unmapped legacy rows still pass through the canonical ID check.
        return this.db.prepare(
          `WITH eligible AS MATERIALIZED (
             SELECT memories.id, f.fts_rowid FROM memories
             LEFT JOIN memories_fts_ids f ON f.memory_id=memories.id WHERE ${built.where}
           )
           SELECT memories_fts.id AS id FROM memories_fts
           WHERE memories_fts MATCH ?
             AND (+memories_fts.rowid IN (SELECT fts_rowid FROM eligible)
               OR +memories_fts.rowid NOT IN (SELECT fts_rowid FROM memories_fts_ids))
             AND memories_fts.id IN (SELECT id FROM eligible)
           ORDER BY rank, memories_fts.id LIMIT ?`
        ).all(...built.params, ftsMatch, limit) as Array<{id: string}>;
      }
      if (slim && Number.isSafeInteger(limit)) {
        // ORDER BY rank alone lets FTS5 stream matches. Resolve equal ranks
        // with SQLite's normal ID collation, including ties across LIMIT.
        const probe = limit + 64;
        const rows = this.db.prepare(
          `WITH ranked AS MATERIALIZED (
             SELECT memories.id AS id, rank AS raw_rank
             FROM memories_fts CROSS JOIN recall_meta_v1 AS memories ON memories.id = memories_fts.id
             WHERE ${built.where} AND memories_fts MATCH ?
             ORDER BY rank LIMIT ?
           )
           SELECT id, raw_rank FROM ranked ORDER BY raw_rank, id`
        ).all(...built.params, ftsMatch, probe) as Array<{id: string; raw_rank: number}>;
        if (rows.length < probe || rows[limit - 1]!.raw_rank !== rows.at(-1)!.raw_rank) {
          return rows.slice(0, limit);
        }
        // An unfinished tie could contain a smaller ID. Sort the entire set.
      }
      return this.db.prepare(
        `SELECT memories.id AS id, rank AS raw_rank
         FROM memories_fts
         JOIN ${slim ? "recall_meta_v1" : "memories"} AS memories ON memories.id = memories_fts.id
         WHERE ${built.where} AND memories_fts MATCH ?
         ORDER BY rank, memories.id LIMIT ?`
      ).all(...built.params, ftsMatch, limit) as Array<{id: string}>;
    };
    try {
      const indexed = useIndex && (smallLayer || supportsSlimFilter(scoped))
        ? indexedRead(this.db, () => search(true)) : undefined;
      return (indexed ?? recallSnapshot(this.db, () => search(false))).map((row, index) => ({ id: row.id, score: 1 / (index + 1), channel: "fts" }));
    } catch (error) {
      if (strict) throw error;
      return [];
    }
  }

  searchPatternIds(terms: string[], filter: MemoryFilter = {}, limit = 20, excludeImportedSkills = false,
    useIndex = true, grams?: GramTable | null, values?: RecallValueCache): MemorySearchIdHit[] {
    return this.searchLikeIds(terms, filter, limit, true, "pattern", false, excludeImportedSkills, useIndex, grams, values);
  }

  searchImportedSkillBodyIds(terms: string[], filter: MemoryFilter = {}, limit = 20): MemorySearchIdHit[] {
    return this.searchLikeIds(terms, { ...filter, memoryLayer: "Skill" }, limit, false, "pattern", true);
  }

  searchImportedSkillPatternIds(terms: string[], filter: MemoryFilter = {}, limit = 20): MemorySearchIdHit[] {
    return this.searchLikeIds(terms, { ...filter, memoryLayer: "Skill" }, limit, true, "pattern", true);
  }

  searchStructuralIds(fragments: string[], filter: MemoryFilter = {}, limit = 20, useIndex = true,
    grams?: GramTable | null, values?: RecallValueCache): MemorySearchIdHit[] {
    return this.searchLikeIds(fragments, filter, limit, false, "structural", false, false, useIndex, grams, values);
  }

  archive(id: string, updatedAt = nowIso()): MemoryRow | undefined {
    const memory = this.get(id);
    if (!memory) {
      return undefined;
    }
    return this.update({
      ...memory,
      status: "archived",
      properties: {
        ...memory.properties,
        status: "archived"
      },
      updatedAt
    });
  }

  softDelete(id: string, deletedAt = nowIso()): MemoryRow | undefined {
    const memory = this.get(id);
    if (!memory) {
      return undefined;
    }
    return this.update({
      ...memory,
      status: "deleted",
      properties: {
        ...memory.properties,
        status: "deleted"
      },
      deletedAt,
      updatedAt: deletedAt
    });
  }

  countByLayer(userId?: string): Record<MemoryLayer, number> {
    void userId;
    const rows = this.db
      .prepare(
        `SELECT memory_layer AS layer, COUNT(*) AS count
         FROM memories
         WHERE deleted_at IS NULL
           AND status != 'deleted'
           AND ${NOT_PLUGIN_REGISTRATION_SQL}
         GROUP BY memory_layer`
      )
      .all() as Array<{ layer: MemoryLayer; count: number }>;
    return {
      L1: Number(rows.find((row) => row.layer === "L1")?.count ?? 0),
      L2: Number(rows.find((row) => row.layer === "L2")?.count ?? 0),
      L3: Number(rows.find((row) => row.layer === "L3")?.count ?? 0),
      Skill: Number(rows.find((row) => row.layer === "Skill")?.count ?? 0)
    };
  }

  countByStatus(userId?: string): Record<MemoryStatus, number> {
    void userId;
    const rows = this.db
      .prepare(
        `SELECT status, COUNT(*) AS count
         FROM memories
         WHERE deleted_at IS NULL
           AND ${NOT_PLUGIN_REGISTRATION_SQL}
         GROUP BY status`
      )
      .all() as Array<{ status: MemoryStatus; count: number }>;
    return {
      activated: Number(rows.find((row) => row.status === "activated")?.count ?? 0),
      resolving: Number(rows.find((row) => row.status === "resolving")?.count ?? 0),
      archived: Number(rows.find((row) => row.status === "archived")?.count ?? 0),
      deleted: Number(rows.find((row) => row.status === "deleted")?.count ?? 0)
    };
  }

  toListItem(memory: MemoryRow): MemoryListItem {
    return {
      id: memory.id,
      kind: kindFromMemory(memory),
      memoryLayer: memory.memoryLayer,
      status: memory.status,
      title: listTitleForMemory(memory),
      summary: listSummaryForMemory(memory),
      tags: memory.tags,
      metrics: listMetricsForMemory(memory),
      ...displayFieldsForMemory(memory),
      createdAt: memory.createdAt,
      updatedAt: memory.updatedAt,
      version: memory.version
    };
  }

  reindexFts(memory: MemoryRow): void {
    syncRecallIndex(this.db, memory.id);
    maintainMemoryFts(this.db, memory.id, () => {
      writeFts(this.db, "memories", memory.id, !memory.deletedAt && memory.status !== "deleted"
        && !isIdentityOnlyImportedSkill(memory) && !hasRestrictedImportedSkillContent(memory)
        && !isL3FieldSnapshotMemory(memory)
        ? [memory.id, retrievalDocumentForMemory(memory), memory.tags.join(" ")] : undefined);
    });
  }

  private hydrate(memory: MemoryRow): MemoryRow {
    return attachMemoryVectors(memory, this.vectors.getMany([memory.id]).get(memory.id) ?? []);
  }

  private hydrateMany(memories: MemoryRow[]): MemoryRow[] {
    const vectors = this.vectors.getMany(memories.map((memory) => memory.id));
    return memories.map((memory) => attachMemoryVectors(memory, vectors.get(memory.id) ?? []));
  }

  private searchLikeIds(
    terms: string[],
    filter: MemoryFilter,
    limit: number,
    includeTags: boolean,
    channel: "pattern" | "structural",
    importedSkillOnly = false,
    excludeImportedSkills = false,
    useIndex = true,
    grams?: GramTable | null,
    values?: RecallValueCache
  ): MemorySearchIdHit[] {
    const normalized = terms
      .map((term) => term.trim().toLowerCase())
      .filter(Boolean)
      .slice(0, 16);
    if (normalized.length === 0 || limit <= 0) return [];
    const scoped = {...filter, status: filter.status ?? ["activated", "resolving"]};
    const l1 = l1LikePredicate(normalized, includeTags);
    const scan = <T>(run: () => T) => withRecallValueScan(this.db, normalized,
      normalized.filter(term => !isShortAsciiTerm(term)), includeTags, values ?? new RecallValueCache(), run);
    if (useIndex && supportsSlimFilter(filter) && !importedSkillOnly && !excludeImportedSkills) {
      const indexed = scan(() => indexedGramRead(this.db, grams, table => {
        const match = table ? bigramMatch(normalized, table) : undefined;
        // Sparse postings use docid lookups. For dense or unsupported terms
        // walk the recency index until LIMIT *verified* hits have been found.
        const ordered = !match || this.db.prepare(
          `SELECT 1 FROM ${table} WHERE ${table} MATCH ? LIMIT 1 OFFSET 256`
        ).get(match);
        const slim = buildMemoryWhere(scoped, this.db, true);
        const prefilter = match ? `docid IN (SELECT rowid FROM ${table} WHERE ${table} MATCH ?) AND ` : "";
        const rows = this.db.prepare(`SELECT memories.id
          FROM (SELECT id AS matched, updated_at AS recency, kind FROM recall_meta_v1 AS memories
            ${ordered ? "INDEXED BY recall_recent_v1" : ""}
            WHERE ${prefilter}${slim.where}${recallExclusions(this.db, "memories.id", true)}) AS shortlist
          CROSS JOIN memories ON memories.id = shortlist.matched
          WHERE ${l1.sql(true)}
          ORDER BY shortlist.recency DESC, shortlist.matched DESC LIMIT ?`)
          .all(...(match ? [match] : []), ...slim.params, ...l1.params, limit) as Array<{id: string}>;
        return rows.map((row, index) => ({id: row.id, score: 1 / (index + 1), channel}));
      }));
      if (indexed) return indexed;
    }
    const built = this.memoryWhere(scoped);
    const termColumns = normalized.map((term) => importedSkillOnly && !includeTags
      ? ["lower(memories.memory_value) LIKE ? ESCAPE '\\'"]
      : likeColumnsForTerm(term, includeTags));
    const clauses = termColumns.map((columns) => `(${columns.join(" OR ")})`);
    const legacyParams = normalized.flatMap((term, index) => {
      const pattern = `%${escapeLikePattern(term)}%`;
      return termColumns[index]!.map(() => pattern);
    });
    // A mixed-layer request still has to enforce L1 visibility for each row.
    const layers = filter.memoryLayer;
    const mixed = !layers || (Array.isArray(layers) && (!layers.length || layers.includes("L1")));
    const legacy = clauses.join(" OR ");
    const predicate = layers === "L1" ? l1.sql()
      : mixed ? `CASE WHEN memories.memory_layer='L1' THEN (${l1.sql()}) ELSE (${legacy}) END` : legacy;
    const params = layers === "L1" ? l1.params : mixed ? [...l1.params, ...legacyParams] : legacyParams;
    // Only imported Skill routes use coverage; preserve legacy ranking elsewhere.
    const coverage = clauses.map(clause => `CASE WHEN ${clause} THEN 1.0 ELSE 0.0 END`).join(" + ");
    const imported = "memmy_is_imported_skill(memories.properties_json, memories.info_json, memories.tags_json, memories.memory_key)";
    const read = () => this.db
      .prepare(
        `SELECT memories.id AS id ${importedSkillOnly ? `, (${coverage}) / ${normalized.length} AS coverage` : ""}
         FROM memories
         WHERE ${built.where}${recallExclusions(this.db)}
           ${importedSkillOnly ? `AND ${imported} = 1` : ""}
           ${excludeImportedSkills ? `AND (memories.memory_layer != 'Skill' OR ${imported} = 0)` : ""}
           AND (${predicate})
         ORDER BY ${importedSkillOnly ? "coverage DESC," : ""} memories.updated_at DESC, memories.id DESC
         LIMIT ?`
      )
      .all(...(importedSkillOnly ? params : []), ...built.params, ...params, limit) as Array<{ id: string; coverage?: number }>;
    const rows = recallSnapshot(this.db, () => layers === "L1" || mixed ? scan(read) : read());
    return rows.map((row, index) => ({ id: row.id, score: row.coverage ?? 1 / (index + 1), channel }));
  }
}

export class MemoryCaptureClaimRepository {
  constructor(private readonly db: Database.Database) {}

  claim(input: MemoryCaptureClaimRecord): {
    claimed: boolean;
    claim: MemoryCaptureClaimRecord;
  } {
    const result = this.db.prepare(
      `INSERT OR IGNORE INTO memory_capture_claims (
         user_id, source, qa_hash, primary_memory_id, captured_by, created_at
       ) VALUES (?, ?, ?, ?, ?, ?)`
    ).run(
      input.userId,
      input.source,
      input.qaHash,
      input.primaryMemoryId,
      input.capturedBy,
      input.createdAt
    );
    const claim = this.get(input.userId, input.source, input.qaHash);
    if (!claim) {
      throw new Error("memory capture claim was not persisted");
    }
    return { claimed: result.changes === 1, claim };
  }

  get(userId: string, source: string, qaHash: string): MemoryCaptureClaimRecord | undefined {
    const row = this.db.prepare(
      `SELECT user_id, source, qa_hash, primary_memory_id, captured_by, created_at
       FROM memory_capture_claims
       WHERE user_id = ? AND source = ? AND qa_hash = ?`
    ).get(userId, source, qaHash) as {
      user_id: string;
      source: string;
      qa_hash: string;
      primary_memory_id: string;
      captured_by: MemoryCaptureClaimOrigin;
      created_at: string;
    } | undefined;
    return row ? {
      userId: row.user_id,
      source: row.source,
      qaHash: row.qa_hash,
      primaryMemoryId: row.primary_memory_id,
      capturedBy: row.captured_by,
      createdAt: row.created_at
    } : undefined;
  }
}

export class UserMemoryRepository {
  constructor(private readonly db: Database.Database) {}

  upsertExact(memory: UserMemoryRecord): {
    memory: UserMemoryRecord;
    created: boolean;
    previous?: UserMemoryRecord;
  } {
    const previous = this.getActiveByNormalizedText(memory.userId, memory.normalizedUserTextHash);
    if (!previous) return { memory: this.insert(memory), created: true };
    const updated = this.update({
      ...previous,
      memoryTypes: uniq([...previous.memoryTypes, ...memory.memoryTypes]),
      sourceTurnRefs: uniq([...previous.sourceTurnRefs, ...memory.sourceTurnRefs]),
      updatedAt: Date.parse(memory.updatedAt) > Date.parse(previous.updatedAt)
        ? memory.updatedAt
        : previous.updatedAt
    });
    return { memory: updated, created: false, previous };
  }

  confirmExisting(input: {
    id: string;
    userId: string;
    sourceTurnId: string;
    memoryTypes: UserMemoryType[];
    updatedAt: string;
  }): { memory: UserMemoryRecord; previous: UserMemoryRecord } | undefined {
    const previous = this.get(input.id);
    if (!previous || previous.status !== "active") return undefined;
    const memory = this.update({
      ...previous,
      memoryTypes: uniq([...previous.memoryTypes, ...input.memoryTypes]),
      sourceTurnRefs: uniq([...previous.sourceTurnRefs, input.sourceTurnId]),
      updatedAt: Date.parse(input.updatedAt) > Date.parse(previous.updatedAt)
        ? input.updatedAt
        : previous.updatedAt
    });
    return { memory, previous };
  }

  insert(memory: UserMemoryRecord): UserMemoryRecord {
    memory = { ...memory, userId: DEVICE_MEMORY_OWNER };
    this.db.prepare(
      `INSERT INTO user_memories (
         id, source_turn_id, user_id, memory_types_json, content,
         normalized_user_text_hash, source_turn_refs_json, status,
         replaces_memory_id, replaced_by_memory_id, archived_at, archive_reason,
         embedding_json, embedding_model, embedding_provider,
         created_at, updated_at, deleted_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      memory.id, memory.sourceTurnId, memory.userId, toJson(memory.memoryTypes), memory.content,
      memory.normalizedUserTextHash, toJson(memory.sourceTurnRefs), memory.status,
      memory.replacesMemoryId ?? null, memory.replacedByMemoryId ?? null,
      memory.archivedAt ?? null, memory.archiveReason ?? null,
      memory.embedding ? toJson(memory.embedding) : null,
      memory.embeddingModel ?? null, memory.embeddingProvider ?? null,
      memory.createdAt, memory.updatedAt, memory.deletedAt ?? null
    );
    this.reindexFts(memory);
    return memory;
  }

  update(memory: UserMemoryRecord): UserMemoryRecord {
    this.db.prepare(
      `UPDATE user_memories SET
         source_turn_id = ?, user_id = ?, memory_types_json = ?, content = ?,
         normalized_user_text_hash = ?, source_turn_refs_json = ?, status = ?,
         replaces_memory_id = ?, replaced_by_memory_id = ?, archived_at = ?, archive_reason = ?,
         embedding_json = ?, embedding_model = ?, embedding_provider = ?,
         updated_at = ?, deleted_at = ?
       WHERE id = ?`
    ).run(
      memory.sourceTurnId, memory.userId, toJson(memory.memoryTypes), memory.content,
      memory.normalizedUserTextHash, toJson(memory.sourceTurnRefs), memory.status,
      memory.replacesMemoryId ?? null, memory.replacedByMemoryId ?? null,
      memory.archivedAt ?? null, memory.archiveReason ?? null,
      memory.embedding ? toJson(memory.embedding) : null,
      memory.embeddingModel ?? null, memory.embeddingProvider ?? null,
      memory.updatedAt, memory.deletedAt ?? null, memory.id
    );
    this.reindexFts(memory);
    return memory;
  }

  get(id: string): UserMemoryRecord | undefined {
    const row = this.db.prepare(
      `SELECT * FROM user_memories WHERE id = ? AND deleted_at IS NULL`
    ).get(id) as UserMemorySqlRow | undefined;
    return row ? userMemoryFromSql(row) : undefined;
  }

  getForDisplay(id: string): UserMemoryRecord | undefined {
    const row = this.db.prepare(`SELECT ${DISPLAY_USER_MEMORY_COLUMNS} FROM user_memories WHERE id=? AND deleted_at IS NULL AND status != 'deleted'`).get(id) as UserMemorySqlRow | undefined;
    return row ? userMemoryFromSql(row) : undefined;
  }

  getIncludingDeleted(id: string): UserMemoryRecord | undefined {
    const row = this.db.prepare(`SELECT * FROM user_memories WHERE id = ?`)
      .get(id) as UserMemorySqlRow | undefined;
    return row ? userMemoryFromSql(row) : undefined;
  }

  getMany(ids: readonly string[]): UserMemoryRecord[] {
    if (ids.length === 0) return [];
    const rows = this.db.prepare(
      `SELECT * FROM user_memories
       WHERE id IN (SELECT CAST(value AS TEXT) FROM json_each(?)) AND deleted_at IS NULL`
    ).all(toJson(ids)) as UserMemorySqlRow[];
    const byId = new Map(rows.map((row) => [row.id, userMemoryFromSql(row)]));
    return ids.map((id) => byId.get(id)).filter((item): item is UserMemoryRecord => Boolean(item));
  }

  private activeWhere(userId: string, options: UserMemoryRecallOptions = {}) {
    void userId; // Historical owner is provenance, not a device read boundary.
    const clauses = ["user_memories.status = 'active'", "user_memories.deleted_at IS NULL"];
    const params: SqlValue[] = [];
    if (options.excludedIds?.length) {
      clauses.push("user_memories.id NOT IN (SELECT value FROM json_each(?))");
      params.push(toJson(options.excludedIds));
    }
    if (options.excludedSourceTurnIds?.length) {
      clauses.push("user_memories.source_turn_id NOT IN (SELECT value FROM json_each(?))");
      params.push(toJson(options.excludedSourceTurnIds));
    }
    if (options.includedSourceTurnIds) {
      clauses.push("user_memories.source_turn_id IN (SELECT value FROM json_each(?))");
      params.push(toJson(options.includedSourceTurnIds));
    }
    if (options.excludedExpressions?.length) {
      clauses.push(`NOT EXISTS (SELECT 1 FROM json_each(?) AS expression
        WHERE json_extract(expression.value,'$.sourceTurnId') = user_memories.source_turn_id
          AND json_extract(expression.value,'$.content') = user_memories.content
          AND json_extract(expression.value,'$.memoryTypes') =
            (SELECT json_group_array(value) FROM (SELECT value FROM json_each(user_memories.memory_types_json) ORDER BY value)))`);
      params.push(toJson(options.excludedExpressions.map(item => ({...item, memoryTypes: [...item.memoryTypes].sort()}))));
    }
    return {where: clauses.join(" AND "), params};
  }

  hasActive(userId: string): boolean {
    const built = this.activeWhere(userId);
    return Boolean(this.db.prepare(`SELECT 1 FROM user_memories WHERE ${built.where} LIMIT 1`).get(...built.params));
  }

  countActive(userId: string): number {
    const built = this.activeWhere(userId);
    return (this.db.prepare(`SELECT count(*) AS count FROM user_memories WHERE ${built.where}`)
      .get(...built.params) as {count: number}).count;
  }

  hasRecallVectors(userId: string): boolean {
    const built = this.activeWhere(userId);
    return Boolean(this.db.prepare(`SELECT 1 FROM user_memories WHERE ${built.where}
      AND json_array_length(embedding_json) > 0 LIMIT 1`).get(...built.params));
  }

  listActive(userId: string, limit = 2000, options: UserMemoryRecallOptions = {}): UserMemoryRecord[] {
    const built = this.activeWhere(userId, options);
    return (this.db.prepare(
      `SELECT * FROM user_memories
       WHERE ${built.where}
       ORDER BY updated_at DESC, id DESC LIMIT ?`
    ).all(...built.params, limit) as UserMemorySqlRow[]).map(userMemoryFromSql);
  }

  listForPanel(input: {
    userId?: string;
    status?: UserMemoryStatus;
    query?: string;
    sourceAgent?: string;
    limit: number;
    offset: number;
    summaryOnly?: boolean;
  }): UserMemoryRecord[] {
    const { where, params } = userMemoryPanelFilter(input);
    return (this.db.prepare(
      `SELECT ${input.summaryOnly ? DISPLAY_USER_MEMORY_COLUMNS.replace(" content,", " substr(content,1,180) AS content,") : DISPLAY_USER_MEMORY_COLUMNS} FROM user_memories
       WHERE ${where}
       ORDER BY updated_at DESC, id DESC
       LIMIT ? OFFSET ?`
    ).all(...params, input.limit, input.offset) as UserMemorySqlRow[]).map(userMemoryFromSql);
  }

  panelMemberIds(input: {userId?: string; status?: UserMemoryStatus; query?: string; sourceAgent?: string}): string[] {
    const {where,params} = userMemoryPanelFilter(input);
    return this.db.prepare(`SELECT id FROM user_memories WHERE ${where} ORDER BY updated_at DESC,id DESC`).pluck().all(...params) as string[];
  }

  getManyForPanel(ids: string[], userId?: string): UserMemoryRecord[] {
    const columns = DISPLAY_USER_MEMORY_COLUMNS.replace(" content,", " substr(content,1,180) AS content,");
    const rows = this.db.prepare(`SELECT ${columns} FROM user_memories WHERE ${userId===undefined?"1=1":"user_id=?"} AND deleted_at IS NULL AND status!='deleted' AND id IN (SELECT value FROM json_each(?))`).all(...(userId===undefined?[]:[userId]),JSON.stringify(ids)) as UserMemorySqlRow[];
    const byId = new Map(rows.map(row => [row.id, userMemoryFromSql(row)]));
    return ids.flatMap(id => byId.has(id) ? [byId.get(id)!] : []);
  }

  countForPanel(input: {
    userId?: string;
    status?: UserMemoryStatus;
    query?: string;
    sourceAgent?: string;
  }): number {
    const { where, params } = userMemoryPanelFilter(input);
    const row = this.db.prepare(`SELECT COUNT(*) AS count FROM user_memories WHERE ${where}`)
      .get(...params) as { count: number };
    return row.count;
  }

  embeddingMaintenanceEntries(userId: string): EmbeddingMaintenanceEntry[] {
    const statement = this.db.prepare(`
      SELECT id, 'user_memory' AS kind, COALESCE(json_array_length(embedding_json), 0) AS dimension,
             embedding_model AS embeddingModel, embedding_provider AS embeddingProvider
      FROM user_memories
      WHERE status = 'active' AND deleted_at IS NULL AND id > ?
      ORDER BY id LIMIT ?
    `);
    const entries: EmbeddingMaintenanceEntry[] = [];
    let afterId = "";
    const pageSize = 500;
    while (true) {
      const page = statement.all(afterId, pageSize) as EmbeddingMaintenanceEntry[];
      entries.push(...page);
      if (page.length < pageSize) break;
      afterId = page[page.length - 1]!.id;
    }
    return entries;
  }

  embeddingMaintenanceEntriesByIds(userId: string, ids: readonly string[]): EmbeddingMaintenanceEntry[] {
    if (ids.length === 0) return [];
    const statement = this.db.prepare(`
      SELECT id, 'user_memory' AS kind, COALESCE(json_array_length(embedding_json), 0) AS dimension,
             embedding_model AS embeddingModel, embedding_provider AS embeddingProvider
      FROM user_memories
      WHERE status = 'active' AND deleted_at IS NULL
        AND id IN (SELECT CAST(value AS TEXT) FROM json_each(?))
      ORDER BY id
    `);
    const entries: EmbeddingMaintenanceEntry[] = [];
    for (let offset = 0; offset < ids.length; offset += 500) {
      entries.push(...statement.all(JSON.stringify(ids.slice(offset, offset + 500))) as EmbeddingMaintenanceEntry[]);
    }
    return entries.sort((left, right) => left.id === right.id ? 0 : left.id < right.id ? -1 : 1);
  }

  embeddingMaintenanceSourcesByIds(ids: readonly string[]): Array<{ id: string; content: string; status: string }> {
    if (ids.length === 0) return [];
    const statement = this.db.prepare(`
      SELECT id, content, status FROM user_memories
      WHERE status = 'active' AND deleted_at IS NULL
        AND id IN (SELECT CAST(value AS TEXT) FROM json_each(?))
    `);
    const sources: Array<{ id: string; content: string; status: string }> = [];
    for (let offset = 0; offset < ids.length; offset += 500) {
      sources.push(...statement.all(toJson(ids.slice(offset, offset + 500))) as Array<{
        id: string; content: string; status: string
      }>);
    }
    return sources;
  }

  embeddingDimensionCounts(userId: string): {
    totalSlots: number;
    dimensions: Array<{ dimension: number; count: number }>;
  } {
    const where = "status = 'active' AND deleted_at IS NULL";
    const totalSlots = Number(this.db.prepare(
      `SELECT COUNT(*) FROM user_memories WHERE ${where}`
    ).pluck().get() ?? 0);
    const dimensions = this.db.prepare(
      `SELECT json_array_length(embedding_json) AS dimension, COUNT(*) AS count
       FROM user_memories
       WHERE ${where} AND embedding_json IS NOT NULL
       GROUP BY json_array_length(embedding_json)
       ORDER BY count DESC, dimension DESC`
    ).all() as Array<{ dimension: number; count: number }>;
    return { totalSlots, dimensions };
  }

  getActiveByNormalizedText(userId: string, hash: string): UserMemoryRecord | undefined {
    const row = this.db.prepare(
      `SELECT * FROM user_memories
       WHERE user_id = ? AND normalized_user_text_hash = ?
         AND status = 'active' AND deleted_at IS NULL
       ORDER BY updated_at DESC, id DESC LIMIT 1`
    ).get(DEVICE_MEMORY_OWNER, hash) as UserMemorySqlRow | undefined;
    return row ? userMemoryFromSql(row) : undefined;
  }

  archiveForCorrection(id: string, replacementId: string, at: string): UserMemoryRecord | undefined {
    const memory = this.get(id);
    if (!memory || memory.status !== "active") return undefined;
    return this.update({
      ...memory,
      status: "archived",
      archivedAt: at,
      archiveReason: "user_correction",
      replacedByMemoryId: replacementId,
      updatedAt: at
    });
  }

  softDelete(id: string, at = nowIso()): UserMemoryRecord | undefined {
    const memory = this.get(id);
    return memory
      ? this.update({
          ...memory,
          memoryTypes: [],
          content: "[DELETED]",
          sourceTurnRefs: [],
          status: "deleted",
          embedding: undefined,
          embeddingModel: undefined,
          embeddingProvider: undefined,
          deletedAt: at,
          updatedAt: at
        })
      : undefined;
  }

  updateEmbedding(
    id: string,
    embedding: number[],
    input: { model?: string; provider?: string; updatedAt: string }
  ): UserMemoryRecord | undefined {
    const memory = this.get(id);
    return memory ? this.update({
      ...memory,
      embedding,
      embeddingModel: input.model,
      embeddingProvider: input.provider,
      // updatedAt describes the latest user expression, not background indexing.
      updatedAt: memory.updatedAt
    }) : undefined;
  }

  searchFtsIds(userId: string, ftsMatch: string | undefined | null, limit: number, options: UserMemoryRecallOptions = {}): MemorySearchIdHit[] {
    if (!ftsMatch || limit <= 0) return [];
    const built = this.activeWhere(userId, options);
    try {
      const rows = this.db.prepare(
        `SELECT user_memories.id AS id
         FROM user_memories_fts
         JOIN user_memories ON user_memories.id = user_memories_fts.id
         WHERE ${built.where}
           AND user_memories_fts MATCH ?
         ORDER BY rank LIMIT ?`
      ).all(...built.params, ftsMatch, limit) as Array<{ id: string }>;
      return rows.map((row, index) => ({ id: row.id, score: 1 / (index + 1), channel: "fts" }));
    } catch (error) {
      if (options.strict) throw error;
      return [];
    }
  }

  searchPatternIds(userId: string, terms: readonly string[], limit: number, options: UserMemoryRecallOptions = {}): MemorySearchIdHit[] {
    const normalized = terms.map((term) => term.trim().toLowerCase()).filter(Boolean).slice(0, 16);
    if (normalized.length === 0 || limit <= 0) return [];
    const clauses = normalized.map(() => `lower(content) LIKE ? ESCAPE '\\'`);
    const built = this.activeWhere(userId, options);
    const rows = this.db.prepare(
      `SELECT id FROM user_memories
       WHERE ${built.where}
         AND (${clauses.join(" OR ")})
       ORDER BY updated_at DESC, id DESC LIMIT ?`
    ).all(...built.params, ...normalized.map((term) => `%${escapeLikePattern(term)}%`), limit) as Array<{ id: string }>;
    return rows.map((row, index) => ({ id: row.id, score: 1 / (index + 1), channel: "pattern" }));
  }

  searchVectorIds(userId: string, query: readonly number[], limit: number, identity = vectorEmbeddingIdentity(query), options: UserMemoryRecallOptions = {}): MemorySearchIdHit[] {
    if (query.length === 0 || limit <= 0) return [];
    const cap = Math.max(1, Math.min(2000, options.windowLimit ?? 2000));
    const rows = this.listActive(userId, cap + 1, options);
    const window = rows.slice(0, cap);
    options.onWindow?.(window.map(row => row.id), rows.length > cap);
    return window
      .flatMap((memory) => memory.embedding?.length === query.length && (!identity || sameEmbeddingIdentity(memory, identity))
        ? [{ id: memory.id, score: cosineVectors(query, memory.embedding), channel: "vec" as const }]
        : [])
      .filter((hit) => hit.score > 0)
      .sort((a, b) => b.score - a.score || a.id.localeCompare(b.id))
      .slice(0, limit);
  }

  private reindexFts(memory: UserMemoryRecord): void {
    writeFts(this.db,"user_memories",memory.id,memory.status === "active" && !memory.deletedAt
      ? [memory.content,memory.memoryTypes.join(" ")] : undefined);
  }

}

// A first attempt waiting in the queue has not failed; only a job that already
// recorded an error and still has attempts left is an automatic retry.
const AUTO_RETRY_SCHEDULED_SQL = `EXISTS(
                SELECT 1 FROM evolution_jobs
                WHERE evolution_jobs.id = memory_processing_state.active_job_id
                  AND evolution_jobs.status IN ('failed', 'queued')
                  AND evolution_jobs.attempts > 0
                  AND evolution_jobs.last_error IS NOT NULL
                  AND evolution_jobs.attempts < evolution_jobs.max_attempts
              ) AS auto_retry_scheduled`;

export class MemoryProcessingRepository {
  constructor(private readonly db: Database.Database) {}

  /** Configuration checks need IDs, never memory bodies or hydrated vectors.
   * Drive the join from the small observation index instead of all pending summaries. */
  listObservationConfigurationChanges(configured: boolean, errorCode: string, limit = 10000): string[] {
    return this.db.prepare(`SELECT p.memory_id
      FROM memories m INDEXED BY idx_memories_observation_config_pending
      CROSS JOIN memory_processing_state p ON p.memory_id=m.id
      WHERE m.deleted_at IS NULL
        AND json_extract(m.properties_json, '$.internal_info.memory_kind') = 'observed_activity'
        AND json_type(m.properties_json, '$.internal_info.observation_memory') = 'object'
        AND json_extract(m.properties_json, '$.internal_info.observation_memory.status') = 'pending'
        AND p.state='summary_pending' AND p.error_code IS ${configured ? "" : "NOT "}?
      ORDER BY p.updated_at ASC,p.memory_id ASC LIMIT ?`).pluck().all(errorCode,limit) as string[];
  }

  get(memoryId: string): MemoryProcessingRecord | undefined {
    const row = cachedStatement(this.db,
      `SELECT memory_processing_state.*,
              ${AUTO_RETRY_SCHEDULED_SQL}
       FROM memory_processing_state
       WHERE memory_id = ?`
    ).get(memoryId) as SqlMemoryProcessingRow | undefined;
    return row ? memoryProcessingFromSql(row) : undefined;
  }

  getMany(memoryIds: readonly string[]): MemoryProcessingRecord[] {
    if (memoryIds.length === 0) return [];
    const placeholders = memoryIds.map(() => "?").join(", ");
    const rows = this.db.prepare(
      `SELECT memory_processing_state.*,
              ${AUTO_RETRY_SCHEDULED_SQL}
       FROM memory_processing_state
       WHERE memory_id IN (${placeholders})`
    ).all(...memoryIds) as SqlMemoryProcessingRow[];
    const byId = new Map(rows.map((row) => [row.memory_id, memoryProcessingFromSql(row)]));
    return memoryIds
      .map((memoryId) => byId.get(memoryId))
      .filter((record): record is MemoryProcessingRecord => Boolean(record));
  }

  /** Do not rewrite healthy bindings at startup. Return control even when a
   * whole page was healthy so HTTP can run between indexed scans. */
  *startupRepairIds(limit: number): Generator<string | undefined> {
    const query = this.db.prepare(`SELECT p.memory_id, (p.state='summary_pending' AND p.stage='summary' AND EXISTS (
        SELECT 1 FROM evolution_jobs j JOIN memories m ON m.id=p.memory_id
        WHERE j.id=p.active_job_id AND j.target_memory_id=p.memory_id
          AND j.status IN ('queued','failed','leased') AND j.job_type IN ('trace_summary','import_summary','observation_extract')
          AND json_extract(j.payload_json,'$.contentHash')=m.content_hash
          AND (j.job_type!='observation_extract' OR json_extract(j.payload_json,'$.observationGeneration')
            =json_extract(m.properties_json,'$.internal_info.observation_memory.generation'))
      )) AS healthy
      FROM memory_processing_state p INDEXED BY idx_active_processing_repair
      WHERE p.state IN ('summary_pending','summarizing','embedding_pending','embedding') AND p.memory_id>?
      ORDER BY p.memory_id LIMIT 32`);
    let cursor = "";
    while (limit > 0) {
      const page = query.all(cursor) as { memory_id: string; healthy: number | null }[];
      if (!page.length) return;
      for (const row of page) {
        if (row.healthy) continue;
        yield row.memory_id;
        if (--limit <= 0) return;
      }
      if (page.length < 32) return;
      cursor = page[page.length - 1]!.memory_id;
      yield;
    }
  }

  listByStates(states: readonly MemoryProcessingState[], limit = 10000): MemoryProcessingRecord[] {
    if (states.length === 0) return [];
    const placeholders = states.map(() => "?").join(", ");
    return (this.db.prepare(
      `SELECT memory_processing_state.*,
              ${AUTO_RETRY_SCHEDULED_SQL}
       FROM memory_processing_state
       WHERE state IN (${placeholders})
       ORDER BY updated_at ASC, memory_id ASC
       LIMIT ?`
    ).all(...states, limit) as SqlMemoryProcessingRow[]).map(memoryProcessingFromSql);
  }

  save(record: MemoryProcessingRecord): MemoryProcessingRecord {
    const { autoRetryScheduled: _derived, ...storedRecord } = record;
    cachedStatement(this.db,
      `INSERT INTO memory_processing_state (
         memory_id, state, stage, active_job_id, attempt_count, manual_retry_count,
         retry_action, error_code, error_message, failed_at, updated_at
       ) VALUES (
         @memoryId, @state, @stage, @activeJobId, @attemptCount, @manualRetryCount,
         @retryAction, @errorCode, @errorMessage, @failedAt, @updatedAt
       )
       ON CONFLICT(memory_id) DO UPDATE SET
         state = excluded.state,
         stage = excluded.stage,
         active_job_id = excluded.active_job_id,
         attempt_count = excluded.attempt_count,
         manual_retry_count = excluded.manual_retry_count,
         retry_action = excluded.retry_action,
         error_code = excluded.error_code,
         error_message = excluded.error_message,
         failed_at = excluded.failed_at,
         updated_at = excluded.updated_at`
    ).run({
      ...storedRecord,
      stage: storedRecord.stage ?? null,
      activeJobId: storedRecord.activeJobId ?? null,
      errorCode: storedRecord.errorCode ?? null,
      errorMessage: storedRecord.errorMessage ?? null,
      failedAt: storedRecord.failedAt ?? null
    });
    return this.get(record.memoryId) ?? record;
  }

  update(
    memoryId: string,
    patch: Partial<Omit<MemoryProcessingRecord, "memoryId">>,
    expectedStates?: readonly MemoryProcessingState[]
  ): MemoryProcessingRecord | undefined {
    const current = this.get(memoryId);
    if (!current || (expectedStates && !expectedStates.includes(current.state))) return undefined;
    return this.save({ ...current, ...patch, memoryId });
  }

  delete(memoryId: string): boolean {
    return this.db.prepare(`DELETE FROM memory_processing_state WHERE memory_id = ?`).run(memoryId).changes > 0;
  }
}

export interface SourceTurnCaptureScope {
  userId: string;
  source: string;
  profileId: string;
  namespaceKey: string;
  conversationId: string;
}

export interface SourceTurnCaptureRecord extends SourceTurnCaptureScope {
  turnId: string;
  contentHash: string;
  sessionId?: string;
  episodeId?: string;
  rawTurnId?: string;
  response: SourceTurnCompleteResponse;
  startedAt: string;
  completedAt: string;
  sequence?: number;
  createdAt: string;
}

function sourceTurnCaptureFromSql(row: Record<string, unknown>): SourceTurnCaptureRecord {
  return {
    userId: String(row.user_id), source: String(row.source), profileId: String(row.profile_id),
    namespaceKey: String(row.namespace_key), conversationId: String(row.conversation_id), turnId: String(row.turn_id),
    contentHash: String(row.content_hash), sessionId: typeof row.session_id === "string" ? row.session_id : undefined,
    episodeId: typeof row.episode_id === "string" ? row.episode_id : undefined,
    rawTurnId: typeof row.raw_turn_id === "string" ? row.raw_turn_id : undefined,
    response: parseJson(String(row.response_json), { status: "pending", reason: "source_capture_response_missing" }),
    startedAt: String(row.started_at), completedAt: String(row.completed_at),
    sequence: typeof row.source_sequence === "number" ? row.source_sequence : undefined,
    createdAt: String(row.created_at)
  };
}

export class RuntimeRepository {
  readonly scheduling: QueueSchedulingStore;
  private readonly leaseOwner = newId("worker");
  private readonly scheduledLogPrunes = new Set<LogTableName>();
  private historyLogCompactionScheduled = false;
  private historyLogCompactionCursor = 0;

  constructor(private readonly db: Database.Database) {
    this.scheduling = new QueueSchedulingStore(db);
    this.scheduleHistoryLogCompaction();
  }

  /** Update payloads in bounded batches; IDs, versions and sync cursors never move. */
  private scheduleHistoryLogCompaction(reset = false): void {
    if (reset) this.historyLogCompactionCursor = 0;
    if (this.historyLogCompactionScheduled || !this.db.open || this.db.readonly) return;
    this.historyLogCompactionScheduled = true;
    withoutJobLeaseGuard(() => setImmediate(() => {
      this.historyLogCompactionScheduled = false;
      if (!this.db.open || this.db.readonly) return;
      try {
        const rows = this.db.prepare(
          `SELECT seq, before_json, after_json FROM memory_change_log WHERE seq > ? ORDER BY seq LIMIT 200`
        ).all(this.historyLogCompactionCursor) as Array<Record<string, unknown> & { seq: number }>;
        const update = this.db.prepare(`UPDATE memory_change_log SET before_json = ?, after_json = ?
          WHERE seq = ? AND before_json IS ? AND after_json IS ?`);
        this.db.transaction(() => {
          for (const row of rows) {
            const compact = compactHistoryChangeRow(row);
            if (compact !== row) update.run(compact.before_json, compact.after_json, row.seq, row.before_json, row.after_json);
          }
        })();
        if (rows.length) this.historyLogCompactionCursor = rows[rows.length - 1]!.seq;
        if (rows.length === 200) this.scheduleHistoryLogCompaction();
      } catch {
        // Best-effort maintenance must not interfere with capture or worker writes.
        // An interrupted pass is retried on the next service start.
      }
    }));
  }

  getKv(key: string): { value: unknown; updatedAt: string } | undefined {
    const row = cachedStatement(this.db, `SELECT value_json, updated_at FROM runtime_kv WHERE key = ?`)
      .get(key) as { value_json: string; updated_at: string } | undefined;
    return row
      ? { value: parseJson(row.value_json, undefined), updatedAt: row.updated_at }
      : undefined;
  }

  setKv(key: string, value: unknown, at = nowIso()): void {
    cachedStatement(this.db, `INSERT INTO runtime_kv (key, value_json, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET
           value_json = excluded.value_json,
           updated_at = excluded.updated_at`
      )
      .run(key, toJson(value), at);
  }

  listKv(prefix: string, limit = 200): Array<{ key: string; value: unknown; updatedAt: string }> {
    const rows = this.db
      .prepare(`SELECT key, value_json, updated_at FROM runtime_kv WHERE key LIKE ? ORDER BY updated_at DESC LIMIT ?`)
      .all(`${prefix}%`, Math.max(1, Math.min(limit, 1_000))) as Array<{
        key: string;
        value_json: string;
        updated_at: string;
      }>;
    return rows.map((row) => ({
      key: row.key,
      value: parseJson(row.value_json, undefined),
      updatedAt: row.updated_at
    }));
  }

  // userId is capture provenance. It must not partition the same local native turn
  // when an installed Hook and the desktop scanner submit under different accounts.
  getSourceTurnCapture(scope: SourceTurnCaptureScope, turnId: string): SourceTurnCaptureRecord | undefined {
    const row = this.db.prepare(`SELECT * FROM source_turn_captures
      WHERE source = @source AND profile_id = @profileId
        AND namespace_key = @namespaceKey AND conversation_id = @conversationId AND turn_id = @turnId
      ORDER BY created_at ASC, user_id ASC LIMIT 1`
    ).get({ ...scope, turnId }) as Record<string, unknown> | undefined;
    return row ? sourceTurnCaptureFromSql(row) : undefined;
  }

  findSourceTurnCaptureByContentHash(scope: SourceTurnCaptureScope, contentHash: string): SourceTurnCaptureRecord | undefined {
    const row = this.db.prepare(`SELECT * FROM source_turn_captures
      WHERE user_id = @userId AND source <> @source AND profile_id = @profileId
        AND namespace_key = @namespaceKey AND content_hash = @contentHash
      ORDER BY created_at ASC LIMIT 1`
    ).get({ ...scope, contentHash }) as Record<string, unknown> | undefined;
    return row ? sourceTurnCaptureFromSql(row) : undefined;
  }

  sourceTurnNamespacesForRawTurn(rawTurnId: string): Array<{ source: string; profileId: string; namespaceKey: string }> {
    return this.db.prepare(`SELECT source, profile_id AS profileId, namespace_key AS namespaceKey
      FROM source_turn_captures WHERE raw_turn_id = ?`).all(rawTurnId) as Array<{ source: string; profileId: string; namespaceKey: string }>;
  }

  latestSourceTurnCapture(scope: SourceTurnCaptureScope): SourceTurnCaptureRecord | undefined {
    const row = this.db.prepare(`SELECT * FROM source_turn_captures
      WHERE source = @source AND profile_id = @profileId
        AND namespace_key = @namespaceKey AND conversation_id = @conversationId AND session_id IS NOT NULL
      ORDER BY completed_at DESC, source_sequence DESC LIMIT 1`
    ).get(scope) as Record<string, unknown> | undefined;
    return row ? sourceTurnCaptureFromSql(row) : undefined;
  }

  sourceTurnCaptureNeighbors(scope: SourceTurnCaptureScope, startedAt: string): {
    before?: SourceTurnCaptureRecord;
    after?: SourceTurnCaptureRecord;
  } {
    const prefix = `SELECT * FROM source_turn_captures
      WHERE source = @source AND profile_id = @profileId
        AND namespace_key = @namespaceKey AND conversation_id = @conversationId AND session_id IS NOT NULL`;
    const before = this.db.prepare(`${prefix} AND started_at < @startedAt ORDER BY started_at DESC LIMIT 1`)
      .get({ ...scope, startedAt }) as Record<string, unknown> | undefined;
    const after = this.db.prepare(`${prefix} AND started_at > @startedAt ORDER BY started_at ASC LIMIT 1`)
      .get({ ...scope, startedAt }) as Record<string, unknown> | undefined;
    return { before: before ? sourceTurnCaptureFromSql(before) : undefined,
      after: after ? sourceTurnCaptureFromSql(after) : undefined };
  }

  insertSourceTurnCapture(capture: SourceTurnCaptureRecord): void {
    this.db.prepare(`INSERT INTO source_turn_captures (
      user_id, source, profile_id, namespace_key, conversation_id, turn_id, content_hash,
      session_id, episode_id, raw_turn_id, response_json, started_at, completed_at, source_sequence, created_at
    ) VALUES (@userId, @source, @profileId, @namespaceKey, @conversationId, @turnId, @contentHash,
      @sessionId, @episodeId, @rawTurnId, @responseJson, @startedAt, @completedAt, @sequence, @createdAt)`
    ).run({ ...capture, sessionId: capture.sessionId ?? null, episodeId: capture.episodeId ?? null,
      rawTurnId: capture.rawTurnId ?? null, responseJson: toJson(capture.response), sequence: capture.sequence ?? null });
  }

  orderEpisodeTurnsBySourceTime(episodeId: string): void {
    const episode = this.getEpisode(episodeId);
    if (!episode) throw new Error(`episode not found: ${episodeId}`);
    const rawTimes = new Map(episode.rawTurnIds.map((id) => [id, this.getRawTurn(id)?.createdAt ?? ""]));
    const rawTurnIds = [...episode.rawTurnIds].sort((a, b) => rawTimes.get(a)!.localeCompare(rawTimes.get(b)!));
    const memoryTime = this.db.prepare(`SELECT created_at,
      COALESCE(json_extract(info_json, '$.raw_turn_id'), json_extract(properties_json, '$.internal_info.raw_turn_id')) AS raw_turn_id
      FROM memories WHERE id = ?`);
    const memoryTimes = new Map(episode.l1MemoryIds.map((id) => {
      const row = memoryTime.get(id) as { created_at: string; raw_turn_id: string | null } | undefined;
      return [id, rawTimes.get(row?.raw_turn_id ?? "") ?? row?.created_at ?? ""];
    }));
    const l1MemoryIds = [...episode.l1MemoryIds].sort((a, b) => memoryTimes.get(a)!.localeCompare(memoryTimes.get(b)!));
    this.db.prepare(`UPDATE episodes SET raw_turn_ids_json = ?, l1_memory_ids_json = ? WHERE id = ?`)
      .run(toJson(rawTurnIds), toJson(l1MemoryIds), episodeId);
  }

  sourceConversationSessions(input: { userId?: string; source: string; profileId: string; conversationId: string }): SessionRecord[] {
    return (this.db.prepare(`SELECT * FROM sessions WHERE source = @source
      AND profile_id = @profileId AND (host_session_key = @conversationId OR conversation_id = @conversationId
        OR host_session_key = @source || '-memory-' || @conversationId)
      ORDER BY opened_at DESC`).all(input) as SqlSessionRow[]).map(sessionFromSql);
  }

  bindSessionSourceConversation(id: string, conversationId: string): boolean {
    const result = this.db.prepare(`UPDATE sessions SET conversation_id = @conversationId
      WHERE id = @id AND status = 'open' AND (conversation_id IS NULL OR conversation_id = '')`)
      .run({ id, conversationId });
    return result.changes === 1;
  }

  bindRawTurnSourceConversation(
    scope: Pick<RawTurnRecord, "id" | "sessionId" | "userId" | "turnId">,
    conversationId: string
  ): boolean {
    const result = this.db.prepare(`UPDATE raw_turns SET conversation_id = @conversationId
      WHERE id = @id AND session_id = @sessionId AND turn_id = @turnId
        AND (conversation_id IS NULL OR conversation_id = '' OR conversation_id = @conversationId)`)
      .run({ ...scope, conversationId });
    return result.changes === 1;
  }

  createSession(session: SessionRecord): SessionRecord {
    this.db
      .prepare(
        `INSERT INTO sessions (
          id, user_id, project_id, source, profile_id, profile_label, workspace_id,
          workspace_path, host_session_key, conversation_id, status, meta_json,
          opened_at, last_seen_at, closed_at, updated_at
        ) VALUES (
          @id, @userId, @projectId, @source, @profileId, @profileLabel, @workspaceId,
          @workspacePath, @hostSessionKey, @conversationId, @status, @metaJson,
          @openedAt, @lastSeenAt, @closedAt, @updatedAt
        )`
      )
      .run({
        ...session,
        profileLabel: session.profileLabel ?? null,
        projectId: session.projectId ?? null,
        workspaceId: session.workspaceId ?? null,
        workspacePath: session.workspacePath ?? null,
        hostSessionKey: session.hostSessionKey ?? null,
        conversationId: session.conversationId ?? null,
        metaJson: toJson(session.meta),
        lastSeenAt: session.lastSeenAt ?? session.updatedAt,
        closedAt: session.closedAt ?? null
      });
    return session;
  }

  getSession(id: string): SessionRecord | undefined {
    const row = this.db
      .prepare(`SELECT * FROM sessions WHERE id = ?`)
      .get(id) as SqlSessionRow | undefined;
    return row ? sessionFromSql(row) : undefined;
  }

  findOpenSessionByHostKey(input: {
    userId: string;
    source: string;
    profileId: string;
    hostSessionKey: string;
  }): SessionRecord | undefined {
    const row = this.db
      .prepare(
        `SELECT *
         FROM sessions
         WHERE source = ?
           AND profile_id = ?
           AND host_session_key = ?
           AND status = 'open'
         ORDER BY updated_at DESC
         LIMIT 1`
      )
      .get(input.source, input.profileId, input.hostSessionKey) as SqlSessionRow | undefined;
    return row ? sessionFromSql(row) : undefined;
  }

  updateSessionScope(
    id: string,
    scope: Partial<Pick<SessionRecord, "source" | "profileId" | "projectId" | "workspaceId" | "workspacePath">>,
    at = nowIso()
  ): SessionRecord | undefined {
    const existing = this.getSession(id);
    if (!existing) {
      return undefined;
    }
    const updated: SessionRecord = {
      ...existing,
      source: scope.source ?? existing.source,
      profileId: scope.profileId ?? existing.profileId,
      projectId: scope.projectId ?? existing.projectId,
      workspaceId: scope.workspaceId ?? existing.workspaceId,
      workspacePath: scope.workspacePath ?? existing.workspacePath,
      lastSeenAt: at,
      updatedAt: at
    };
    this.db
      .prepare(
        `UPDATE sessions
         SET source = @source,
             profile_id = @profileId,
             project_id = @projectId,
             workspace_id = @workspaceId,
             workspace_path = @workspacePath,
             last_seen_at = @lastSeenAt,
             updated_at = @updatedAt
         WHERE id = @id`
      )
      .run({
        id: updated.id,
        source: updated.source,
        profileId: updated.profileId,
        projectId: updated.projectId ?? null,
        workspaceId: updated.workspaceId ?? null,
        workspacePath: updated.workspacePath ?? null,
        lastSeenAt: updated.lastSeenAt ?? at,
        updatedAt: updated.updatedAt
      });
    return this.getSession(id);
  }

  updateSessionMeta(
    id: string,
    patch: Record<string, unknown>,
    at = nowIso()
  ): SessionRecord | undefined {
    const existing = this.getSession(id);
    if (!existing) return undefined;
    this.db.prepare(
      `UPDATE sessions SET meta_json = ?, updated_at = ? WHERE id = ?`
    ).run(toJson({ ...existing.meta, ...patch }), at, id);
    return this.getSession(id);
  }

  closeSession(id: string, at = nowIso()): SessionRecord | undefined {
    this.db
      .prepare(
        `UPDATE sessions
         SET status = 'closed', closed_at = ?, last_seen_at = ?, updated_at = ?
         WHERE id = ?`
      )
      .run(at, at, at, id);
    return this.getSession(id);
  }

  touchSession(id: string, at = nowIso()): SessionRecord | undefined {
    this.db
      .prepare(
        `UPDATE sessions
         SET last_seen_at = ?, updated_at = ?
         WHERE id = ?`
      )
      .run(at, at, id);
    return this.getSession(id);
  }

  listEpisodesForSession(sessionId: string): EpisodeRecord[] {
    const rows = this.db
      .prepare(
        `SELECT *
         FROM episodes
         WHERE session_id = ?
         ORDER BY updated_at DESC`
      )
      .all(sessionId) as SqlEpisodeRow[];
    return rows.map(episodeFromSql);
  }

  listIdleEpisodes(
    excludeEpisodeId: string | undefined,
    inactiveBefore: string
  ): EpisodeRecord[] {
    const clauses = [
      "episodes.status != 'closed'",
      `MAX(
        episodes.updated_at,
        COALESCE(
          (SELECT MAX(MAX(
             raw_turns.created_at,
             COALESCE(
               json_extract(raw_turns.message_payload_json, '$.turn_complete.completed_at'),
               raw_turns.created_at
             ),
             COALESCE(
               json_extract(raw_turns.message_payload_json, '$.last_observation.observed_at'),
               raw_turns.created_at
             )
           ))
           FROM raw_turns
           WHERE raw_turns.episode_id = episodes.id),
          episodes.opened_at
        )
      ) < ?`
    ];
    const params: SqlValue[] = [inactiveBefore];
    if (excludeEpisodeId) {
      clauses.push("episodes.id != ?");
      params.push(excludeEpisodeId);
    }
    const rows = this.db
      .prepare(
        `SELECT episodes.*
         FROM episodes
         WHERE ${clauses.join("\n           AND ")}
         ORDER BY episodes.opened_at ASC, episodes.id ASC`
      )
      .all(...params) as SqlEpisodeRow[];
    return rows.map(episodeFromSql);
  }

  closeOpenEpisodesForSession(sessionId: string, at = nowIso()): EpisodeRecord[] {
    const rows = this.listEpisodesForSession(sessionId)
      .filter((episode) => episode.status !== "closed");
    this.db
      .prepare(
        `UPDATE episodes
         SET status = 'closed',
             closed_at = COALESCE(closed_at, ?),
             updated_at = ?
         WHERE session_id = ?
           AND status != 'closed'`
      )
      .run(at, at, sessionId);
    return rows.map((episode) => ({
      ...episode,
      status: "closed" as const,
      closedAt: episode.closedAt ?? at,
      updatedAt: at
    }));
  }

  closeEpisode(episodeId: string, metaPatch: Record<string, unknown> = {}, at = nowIso()): EpisodeRecord | undefined {
    const episode = this.getEpisode(episodeId);
    if (!episode) return undefined;
    const meta = {
      ...episode.meta,
      ...metaPatch
    };
    const result = this.db
      .prepare(
        `UPDATE episodes
         SET status = 'closed',
             closed_at = COALESCE(closed_at, ?),
             meta_json = ?,
             updated_at = ?
         WHERE id = ?
           AND status != 'closed'`
      )
      .run(at, toJson(meta), at, episodeId);
    if (result.changes === 0) return undefined;
    return {
      ...episode,
      status: "closed",
      closedAt: episode.closedAt ?? at,
      meta,
      updatedAt: at
    };
  }

  reopenEpisode(episodeId: string, metaPatch: Record<string, unknown> = {}, at = nowIso()): EpisodeRecord | undefined {
    return this.db.transaction((): EpisodeRecord | undefined => {
      const episode = this.getEpisode(episodeId);
      if (!episode) return undefined;
      const { reward: _staleReward, closeReason: _closeReason, abandonReason: _abandonReason,
        rewardInputVersion: _rewardInputVersion, ...baseMeta } = episode.meta;
      const generation = typeof episode.meta.processingGeneration === "number"
        && Number.isSafeInteger(episode.meta.processingGeneration) && episode.meta.processingGeneration >= 0
        ? episode.meta.processingGeneration : 0;
      const meta = {
        ...baseMeta,
        ...metaPatch,
        processingGeneration: generation + 1,
        rewardDirty: { reason: "episode_reopened", at }
      };
      this.db
        .prepare(
          `UPDATE episodes
           SET status = 'open',
               closed_at = NULL,
               r_task = NULL,
               reward_detail_json = '{}',
               meta_json = ?,
               updated_at = ?
           WHERE id = ?`
        )
        .run(toJson(meta), at, episodeId);
      const cluster = this.getSkillClusterForEpisode(episodeId);
      if (cluster?.skillMemoryId) this.enqueueJobInTransaction({
        id: newId("job"), jobType: "skill_batch_evolve", status: "queued",
        dedupeKey: `skill-revalidate:${cluster.id}:${episodeId}:${generation + 1}`,
        userId: episode.userId, sessionId: episode.sessionId, episodeId, targetMemoryId: cluster.skillMemoryId,
        payload: { reason: "episode.reopened", clusterId: cluster.id, episodeGeneration: generation + 1 },
        attempts: 0, maxAttempts: 3, createdAt: at, updatedAt: at
      });
      return {
        ...episode,
        status: "open",
        closedAt: null,
        rTask: undefined,
        rewardDetail: {},
        meta,
        updatedAt: at
      };
    })();
  }

  countEpisodesByStatus(userId?: string): Record<"open" | "processing" | "closed", number> {
    void userId;
    const clauses = ["1=1"];
    const params: SqlValue[] = [];
    const rows = this.db
      .prepare(
        `SELECT status, COUNT(*) AS count
         FROM episodes
         WHERE ${clauses.join(" AND ")}
         GROUP BY status`
      )
      .all(...params) as Array<{ status: string; count: number }>;
    const counts = { open: 0, processing: 0, closed: 0 };
    for (const row of rows) {
      if (row.status === "open" || row.status === "processing" || row.status === "closed") {
        counts[row.status] = row.count;
      }
    }
    return counts;
  }

  panelEpisodeIds(userId?: string, query?: string, sourceAgent?: string): string[] {
    const built = buildEpisodeWhere(userId, query, sourceAgent, true);
    return this.db.prepare(`SELECT id FROM episodes WHERE ${built.where} ORDER BY opened_at DESC, updated_at DESC, id DESC`).pluck().all(...built.params) as string[];
  }

  getEpisodesForPanel(ids: string[]): EpisodeRecord[] {
    const rows = this.db.prepare(`SELECT * FROM episodes WHERE id IN (SELECT value FROM json_each(?))`).all(JSON.stringify(ids)) as SqlEpisodeRow[];
    const byId = new Map(rows.map(row => [row.id, episodeFromSql(row)]));
    return ids.flatMap(id => byId.has(id) ? [byId.get(id)!] : []);
  }

  countEpisodes(userId?: string, query?: string, sourceAgent?: string, ownerScoped = false): number {
    const built = buildEpisodeWhere(userId, query, sourceAgent, ownerScoped);
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS count
         FROM episodes
         WHERE ${built.where}`
      )
      .get(...built.params) as { count: number } | undefined;
    return Number(row?.count ?? 0);
  }

  listEpisodes(userId?: string, limit = 50, offset = 0, query?: string, sourceAgent?: string, ownerScoped = false): EpisodeRecord[] {
    const built = buildEpisodeWhere(userId, query, sourceAgent, ownerScoped);
    const rows = this.db
      .prepare(
        `SELECT *
         FROM episodes
         WHERE ${built.where}
         ORDER BY opened_at DESC, updated_at DESC, id DESC
         LIMIT ? OFFSET ?`
      )
      .all(...built.params, limit, offset) as SqlEpisodeRow[];
    return rows.map(episodeFromSql);
  }

  hasRawTurnsOutsideOwner(episodeId: string, userId: string): boolean {
    // The FK cascades every attached row, including deleted/redacted and NULL-owner legacy rows.
    return this.db.prepare("SELECT 1 FROM raw_turns WHERE episode_id = ? AND user_id IS NOT ? LIMIT 1")
      .get(episodeId, userId) !== undefined;
  }

  deleteEpisode(id: string): boolean {
    const result = this.db.prepare("DELETE FROM episodes WHERE id = ?").run(id);
    return result.changes === 1;
  }

  createEpisode(episode: EpisodeRecord): EpisodeRecord {
    this.db
      .prepare(
        `INSERT INTO episodes (
          id, session_id, user_id, project_id, conversation_id, status, title, summary,
          l1_memory_ids_json, raw_turn_ids_json, feedback_ids_json,
          decision_repair_ids_json, l2_policy_ids_json, l3_world_model_ids_json,
          skill_memory_ids_json, turn_count, r_task, reward_detail_json,
          pipeline_run_id, pipeline_status, pipeline_error, meta_json,
          opened_at, closed_at, updated_at
        ) VALUES (
          @id, @sessionId, @userId, @projectId, @conversationId, @status, @title, @summary,
          @l1MemoryIdsJson, @rawTurnIdsJson, @feedbackIdsJson,
          @decisionRepairIdsJson, @l2PolicyIdsJson, @l3WorldModelIdsJson,
          @skillMemoryIdsJson, @turnCount, @rTask, @rewardDetailJson,
          @pipelineRunId, @pipelineStatus, @pipelineError, @metaJson,
          @openedAt, @closedAt, @updatedAt
        )`
      )
      .run({
        ...episode,
        projectId: episode.projectId ?? null,
        conversationId: episode.conversationId ?? null,
        title: episode.title ?? null,
        summary: episode.summary ?? null,
        l1MemoryIdsJson: toJson(episode.l1MemoryIds),
        rawTurnIdsJson: toJson(episode.rawTurnIds),
        feedbackIdsJson: toJson(episode.feedbackIds),
        decisionRepairIdsJson: toJson(episode.decisionRepairIds),
        l2PolicyIdsJson: toJson(episode.l2PolicyIds),
        l3WorldModelIdsJson: toJson(episode.l3WorldModelIds),
        skillMemoryIdsJson: toJson(episode.skillMemoryIds),
        turnCount: episode.turnCount,
        rTask: episode.rTask ?? null,
        rewardDetailJson: toJson(episode.rewardDetail),
        pipelineRunId: episode.pipelineRunId ?? null,
        pipelineStatus: episode.pipelineStatus,
        pipelineError: episode.pipelineError ?? null,
        metaJson: toJson(episode.meta),
        closedAt: episode.closedAt ?? null
      });
    return episode;
  }

  getEpisode(id: string | undefined): EpisodeRecord | undefined {
    if (!id) return undefined;
    const row = this.db
      .prepare(`SELECT * FROM episodes WHERE id = ?`)
      .get(id ?? null) as SqlEpisodeRow | undefined;
    return row ? episodeFromSql(row) : undefined;
  }

  updateEpisodeMeta(episodeId: string, patch: Record<string, unknown>, at = nowIso()): EpisodeRecord | undefined {
    const episode = this.getEpisode(episodeId);
    if (!episode) return undefined;
    const meta = {
      ...episode.meta,
      ...patch
    };
    this.db
      .prepare(
        `UPDATE episodes
         SET meta_json = ?,
             updated_at = ?
         WHERE id = ?`
      )
      .run(toJson(meta), at, episodeId);
    return {
      ...episode,
      meta,
      updatedAt: at
    };
  }

  updateEpisodeTitle(
    episodeId: string,
    input: { title: string; summary: string; meta?: Record<string, unknown> },
    at = nowIso()
  ): EpisodeRecord | undefined {
    const episode = this.getEpisode(episodeId);
    if (!episode) return undefined;
    const meta = input.meta ? { ...episode.meta, ...input.meta } : episode.meta;
    this.db
      .prepare(
        `UPDATE episodes
         SET title = ?,
             summary = ?,
             meta_json = ?,
             updated_at = ?
         WHERE id = ?`
      )
      .run(input.title, input.summary, toJson(meta), at, episodeId);
    return {
      ...episode,
      title: input.title,
      summary: input.summary,
      meta,
      updatedAt: at
    };
  }

  latestEpisodeForSession(sessionId: string): EpisodeRecord | undefined {
    const row = this.db
      .prepare(
        `SELECT *
         FROM episodes
         WHERE session_id = ?
         ORDER BY
           CASE status
             WHEN 'open' THEN 0
             WHEN 'processing' THEN 1
             ELSE 2
           END,
           updated_at DESC,
           opened_at DESC,
           rowid DESC
         LIMIT 1`
      )
      .get(sessionId) as SqlEpisodeRow | undefined;
    return row ? episodeFromSql(row) : undefined;
  }

  appendEpisodeTurn(episodeId: string, rawTurnId: string, l1MemoryId: string, at = nowIso()): EpisodeRecord {
    const episode = this.getEpisode(episodeId);
    if (!episode) {
      throw new Error(`episode not found: ${episodeId}`);
    }
    const rawTurnIds = uniq([...episode.rawTurnIds, rawTurnId]);
    const l1MemoryIds = uniq([...episode.l1MemoryIds, l1MemoryId]);
    this.db
      .prepare(
        `UPDATE episodes
         SET raw_turn_ids_json = ?,
             l1_memory_ids_json = ?,
             turn_count = ?,
             updated_at = ?
         WHERE id = ?`
      )
      .run(toJson(rawTurnIds), toJson(l1MemoryIds), rawTurnIds.length, at, episodeId);
    return {
      ...episode,
      rawTurnIds,
      l1MemoryIds,
      turnCount: rawTurnIds.length,
      updatedAt: at
    };
  }

  appendEpisodeRawTurn(episodeId: string, rawTurnId: string, at = nowIso()): EpisodeRecord {
    const episode = this.getEpisode(episodeId);
    if (!episode) {
      throw new Error(`episode not found: ${episodeId}`);
    }
    const rawTurnIds = uniq([...episode.rawTurnIds, rawTurnId]);
    this.db
      .prepare(
        `UPDATE episodes
         SET raw_turn_ids_json = ?,
             turn_count = ?,
             updated_at = ?
         WHERE id = ?`
      )
      .run(toJson(rawTurnIds), rawTurnIds.length, at, episodeId);
    return {
      ...episode,
      rawTurnIds,
      turnCount: rawTurnIds.length,
      updatedAt: at
    };
  }

  // Moves one turn and everything derived from it to another episode in one
  // transaction: the raw turn and its attachments (rebindRawTurnEpisode), the
  // episode lists of its L1, feedback and repairs, L3 input registration,
  // Skill trials, the source-turn ledger and the turn's unfinished jobs.
  // Feedback the turn gave about an earlier result points at that earlier turn
  // and stays where it is. L1 sources are validated and updated by the rebind.
  moveTurnLinks(input: {
    rawTurnId: string;
    l1MemoryIds: readonly string[];
    fromEpisodeId: string;
    toEpisodeId: string;
    at?: string;
  }): void {
    const { rawTurnId, fromEpisodeId, toEpisodeId } = input;
    if (fromEpisodeId === toEpisodeId) return;
    const at = input.at ?? nowIso();
    this.db.transaction(() => {
      // Caller-provided task arrays are historical hints, not migration proof.
      const l1Ids = this.rebindRawTurnEpisode(rawTurnId, fromEpisodeId, toEpisodeId, at);
      const sessionId = this.getRawTurn(rawTurnId)!.sessionId;
      const inSession = "(session_id IS NULL OR session_id = ?)";
      const inL1 = l1Ids.length ? `IN (${l1Ids.map(() => "?").join(", ")})` : "IN (NULL)";
      const movedFeedback = (this.db.prepare(
        `SELECT id FROM feedback WHERE episode_id = ? AND (raw_turn_id = ? OR l1_memory_id ${inL1}) AND ${inSession}`
      ).all(fromEpisodeId, rawTurnId, ...l1Ids, sessionId) as Array<{ id: string }>).map((row) => row.id);
      const movedRepairs = (this.db.prepare(
        `SELECT id FROM decision_repairs WHERE episode_id = ? AND raw_turn_id = ? AND ${inSession}`
      ).all(fromEpisodeId, rawTurnId, sessionId) as Array<{ id: string }>).map((row) => row.id);
      const moveIds = (column: "l1_memory_ids_json" | "feedback_ids_json" | "decision_repair_ids_json", ids: readonly string[]) => {
        if (ids.length === 0) return;
        const read = (episodeId: string) => {
          const row = this.db.prepare(`SELECT ${column} AS value FROM episodes WHERE id = ?`).get(episodeId) as { value: string } | undefined;
          return row ? parseJson<string[]>(row.value, []) : [];
        };
        const moving = new Set(ids);
        this.db.prepare(`UPDATE episodes SET ${column} = ?, updated_at = ? WHERE id = ?`)
          .run(toJson(read(fromEpisodeId).filter((id) => !moving.has(id))), at, fromEpisodeId);
        const target = read(toEpisodeId);
        this.db.prepare(`UPDATE episodes SET ${column} = ?, updated_at = ? WHERE id = ?`)
          .run(toJson([...target, ...ids.filter((id) => !target.includes(id))]), at, toEpisodeId);
      };
      moveIds("l1_memory_ids_json", l1Ids);
      moveIds("feedback_ids_json", movedFeedback);
      moveIds("decision_repair_ids_json", movedRepairs);
      this.db.prepare(`UPDATE feedback SET episode_id = ? WHERE episode_id = ? AND (raw_turn_id = ? OR l1_memory_id ${inL1}) AND ${inSession}`)
        .run(toEpisodeId, fromEpisodeId, rawTurnId, ...l1Ids, sessionId);
      this.db.prepare(`UPDATE decision_repairs SET episode_id = ? WHERE episode_id = ? AND raw_turn_id = ? AND ${inSession}`)
        .run(toEpisodeId, fromEpisodeId, rawTurnId, sessionId);
      this.db.prepare(`UPDATE skill_trials SET episode_id = ? WHERE episode_id = ? AND (raw_turn_id = ? OR l1_memory_id ${inL1}) AND ${inSession}`)
        .run(toEpisodeId, fromEpisodeId, rawTurnId, ...l1Ids, sessionId);
      this.db.prepare(`UPDATE l3_world_model_input_traces SET episode_id = ? WHERE raw_turn_id = ? AND ${inSession}`)
        .run(toEpisodeId, rawTurnId, sessionId);
      this.db.prepare(`UPDATE source_turn_captures SET episode_id = ? WHERE raw_turn_id = ? AND ${inSession}`)
        .run(toEpisodeId, rawTurnId, sessionId);
      this.db.prepare(
        `UPDATE evolution_jobs SET episode_id = ?, updated_at = ?
         WHERE episode_id = ? AND status IN ('queued', 'leased', 'failed') AND target_memory_id ${inL1} AND ${inSession}`
      ).run(toEpisodeId, at, fromEpisodeId, ...l1Ids, sessionId);
      this.db.prepare(
        `UPDATE evolution_jobs
         SET episode_id = ?,
             payload_json = json_set(payload_json, '$.triggerEpisodeId', ?),
             updated_at = ?
         WHERE job_type = 'episode_idle_close' AND dedupe_key = ? AND status IN ('queued', 'leased', 'failed') AND ${inSession}`
      ).run(toEpisodeId, toEpisodeId, at, `episode_idle_close:${rawTurnId}`, sessionId);
      this.orderEpisodeTurnsBySourceTime(toEpisodeId);
    })();
  }

  rebindRawTurnEpisode(
    rawTurnId: string,
    fromEpisodeId: string,
    toEpisodeId: string,
    at = nowIso()
  ): string[] {
    if (fromEpisodeId === toEpisodeId) return [];
    return this.db.transaction(() => {
      const fromEpisode = this.getEpisode(fromEpisodeId);
      const toEpisode = this.getEpisode(toEpisodeId);
      if (!fromEpisode || !toEpisode) {
        throw new Error("cannot rebind a raw turn to a missing episode");
      }
      if (fromEpisode.sessionId !== toEpisode.sessionId || !this.getSession(fromEpisode.sessionId)) {
        throw new Error("cannot rebind a raw turn across sessions");
      }
      const currentRaw = this.getRawTurn(rawTurnId);
      if (!currentRaw || currentRaw.deletedAt || currentRaw.redactedAt ||
          currentRaw.episodeId !== fromEpisodeId || currentRaw.sessionId !== fromEpisode.sessionId) {
        throw new Error("raw turn ownership changed before rebind");
      }
      const ids = turnMigrationMemoryIds(this.db, currentRaw);
      const remainingRawTurnIds = fromEpisode.rawTurnIds.filter((id) => id !== rawTurnId);
      this.db
        .prepare(
          `UPDATE episodes
           SET raw_turn_ids_json = ?,
               turn_count = ?,
               updated_at = ?
           WHERE id = ?`
        )
        .run(toJson(remainingRawTurnIds), remainingRawTurnIds.length, at, fromEpisodeId);
      this.db.prepare("UPDATE raw_turns SET episode_id = ? WHERE id = ?").run(toEpisodeId, rawTurnId);
      this.db.prepare("UPDATE artifacts SET episode_id = ? WHERE raw_turn_id = ? AND (session_id IS NULL OR session_id=?)").run(toEpisodeId, rawTurnId, currentRaw.sessionId);
      this.appendEpisodeRawTurn(toEpisodeId, rawTurnId, at);
      this.rebindTurnMemories({ ...currentRaw, episodeId: toEpisodeId }, ids, fromEpisodeId, at);
      return ids;
    })();
  }

  private rebindTurnMemories(raw: RawTurnRecord & {episodeId:string}, ids: string[], fromEpisodeId: string | undefined, at: string, invalidate = true): void {
    const migration = { id: raw.id, sessionId: raw.sessionId, episodeId: raw.episodeId, memoryIds: new Set(ids) };
    for (const id of ids) {
      const changed = this.db.prepare(`UPDATE memories SET
          info_json=json_set(info_json,'$.episode_id',@to),
          properties_json=json_set(
            CASE WHEN json_extract(properties_json,'$.internal_info.memory_kind')='span'
              THEN json_set(properties_json,'$.internal_info.span.episode_id',@to) ELSE properties_json END,
            '$.internal_info.trace.episode_id',@to),
          updated_at=@at,version=version+1 WHERE id=@id AND (
            json_extract(info_json,'$.episode_id') IS NOT @to
            OR json_extract(properties_json,'$.internal_info.trace.episode_id') IS NOT @to
            OR (json_type(properties_json,'$.info')='object' AND json_extract(properties_json,'$.info.episode_id') IS NOT @to)
            OR (json_type(properties_json,'$.internal_info.episode_id') IS NOT NULL AND json_extract(properties_json,'$.internal_info.episode_id') IS NOT @to)
            OR (json_extract(properties_json,'$.internal_info.memory_kind')='span' AND json_extract(properties_json,'$.internal_info.span.episode_id') IS NOT @to)
            OR (@from IS NOT NULL AND substr(json_extract(properties_json,'$.internal_info.trace.key'),1,length(@from)+1)=@from || ':')
          )`).run({to:raw.episodeId,from:fromEpisodeId??null,at,id}).changes;
      if (changed) {
        this.db.prepare(`UPDATE memories SET properties_json=json_set(properties_json,
          '$.internal_info.trace.key',@to || substr(json_extract(properties_json,'$.internal_info.trace.key'),length(@from)+1))
          WHERE id=@id AND @from IS NOT NULL
            AND substr(json_extract(properties_json,'$.internal_info.trace.key'),1,length(@from)+1)=@from || ':'`)
          .run({to:raw.episodeId!,from:fromEpisodeId??null,id});
        this.db.prepare("UPDATE memories SET properties_json=json_set(properties_json,'$.info.episode_id',?) WHERE id=? AND json_type(properties_json,'$.info')='object'").run(raw.episodeId,id);
        this.db.prepare("UPDATE memories SET properties_json=json_set(properties_json,'$.internal_info.episode_id',?) WHERE id=? AND json_type(properties_json,'$.internal_info.episode_id') IS NOT NULL").run(raw.episodeId,id);
        syncRecallIndex(this.db, id);
      }
      maintainMemoryRelations(this.db,id,invalidate,migration);
      const policies=this.db.prepare(`SELECT DISTINCT l.l2_memory_id FROM trace_policy_links l JOIN memories p ON p.id=l.l2_memory_id
          WHERE l.l1_memory_id=? AND p.memory_layer='L2' AND p.deleted_at IS NULL`).pluck().all(id) as string[];
      for (const policyId of policies) maintainMemoryRelations(this.db,policyId,invalidate,migration);
    }
  }

  appendEpisodeFeedback(episodeId: string, feedbackId: string, at = nowIso()): EpisodeRecord | undefined {
    return this.appendEpisodeArrayValue(episodeId, "feedbackIds", "feedback_ids_json", feedbackId, at);
  }

  appendEpisodeDecisionRepair(episodeId: string, repairId: string, at = nowIso()): EpisodeRecord | undefined {
    return this.appendEpisodeArrayValue(episodeId, "decisionRepairIds", "decision_repair_ids_json", repairId, at);
  }

  appendEpisodeDerivedMemory(
    episodeId: string,
    layer: "L2" | "L3" | "Skill",
    memoryId: string,
    at = nowIso()
  ): EpisodeRecord | undefined {
    if (layer === "L2") {
      return this.appendEpisodeArrayValue(episodeId, "l2PolicyIds", "l2_policy_ids_json", memoryId, at);
    }
    if (layer === "L3") {
      return this.appendEpisodeArrayValue(episodeId, "l3WorldModelIds", "l3_world_model_ids_json", memoryId, at);
    }
    return this.appendEpisodeArrayValue(episodeId, "skillMemoryIds", "skill_memory_ids_json", memoryId, at);
  }

  updateEpisodeReward(
    episodeId: string,
    input: {
      rTask: number;
      rewardDetail: Record<string, unknown>;
      metaPatch?: Record<string, unknown>;
    },
    at = nowIso()
  ): EpisodeRecord | undefined {
    const episode = this.getEpisode(episodeId);
    if (!episode) return undefined;
    const meta = {
      ...episode.meta,
      ...(input.metaPatch ?? {})
    };
    this.db
      .prepare(
        `UPDATE episodes
         SET r_task = ?,
             reward_detail_json = ?,
             meta_json = ?,
             updated_at = ?
         WHERE id = ?`
      )
      .run(input.rTask, toJson(input.rewardDetail), toJson(meta), at, episodeId);
    return {
      ...episode,
      rTask: input.rTask,
      rewardDetail: input.rewardDetail,
      meta,
      updatedAt: at
    };
  }

  private appendEpisodeArrayValue<K extends keyof Pick<
    EpisodeRecord,
    "feedbackIds" | "decisionRepairIds" | "l2PolicyIds" | "l3WorldModelIds" | "skillMemoryIds"
  >>(
    episodeId: string,
    field: K,
    column: string,
    value: string,
    at = nowIso()
  ): EpisodeRecord | undefined {
    const episode = this.getEpisode(episodeId);
    if (!episode) return undefined;
    const values = uniq([...(episode[field] as string[]), value]);
    this.db
      .prepare(
        `UPDATE episodes
         SET ${column} = ?,
             updated_at = ?
         WHERE id = ?`
      )
      .run(toJson(values), at, episodeId);
    return {
      ...episode,
      [field]: values,
      updatedAt: at
    };
  }

  l1MemoryIdsForRawTurn(rawTurnId: string): string[] {
    return this.memoryIdsForRawTurn(rawTurnId, true);
  }

  namespaceProofMemoryIdsForRawTurn(rawTurnId: string): string[] {
    // Authorization reads all stored references instead of trusting a cached ID subset.
    return (this.db.prepare(`SELECT id FROM memories WHERE memory_layer = 'L1' AND (
      json_extract(info_json, '$.raw_turn_id') = @raw
      OR json_extract(properties_json, '$.internal_info.trace.raw_turn_id') = @raw
      OR json_extract(properties_json, '$.internal_info.raw_turn_id') = @raw
      OR json_extract(properties_json, '$.internal_info.source_raw_turn_id') = @raw)`)
      .all({ raw: rawTurnId }) as Array<{ id: string }>).map(row => row.id);
  }

  private memoryIdsForRawTurn(rawTurnId: string, l1Only: boolean, knownRaw?: RawTurnRecord): string[] {
    const raw = knownRaw ?? this.getRawTurn(rawTurnId);
    const layer = l1Only ? "memory_layer = 'L1' AND " : "";
    const reference = l1Only
      ? "(json_extract(info_json, '$.raw_turn_id') = @raw OR json_extract(properties_json, '$.internal_info.trace.raw_turn_id') = @raw)"
      : "json_extract(info_json, '$.raw_turn_id') = @raw";
    // raw_turns.id and memories.id already have primary-key indexes. Only new
    // captures opt in to write-maintained IDs; historical rows retain a full lookup.
    const ids = raw?.messagePayload?.captured_memory_ids;
    if (Array.isArray(ids) && ids.every(id => typeof id === "string")) {
      const lookup = this.db.prepare(`SELECT id FROM memories WHERE id = @id AND ${layer}${reference}`);
      return uniq(ids).flatMap(id => {
        const row = lookup.get({ raw: rawTurnId, id }) as { id: string } | undefined;
        return row ? [row.id] : [];
      });
    }
    if (!l1Only) return (this.db.prepare(`SELECT id FROM memories WHERE ${reference}`)
      .all({ raw: rawTurnId }) as Array<{ id: string }>).map(row => row.id);
    return (this.db.prepare(`SELECT id FROM memories WHERE memory_layer = 'L1' AND
      (json_extract(info_json, '$.raw_turn_id') = ? OR json_extract(properties_json, '$.internal_info.trace.raw_turn_id') = ?)`)
      .all(rawTurnId, rawTurnId) as Array<{ id: string }>).map(r => r.id);
  }

  /** An L1 of a new-L3 batch whose summary is still being written (the batch waits for it), if any. */
  unsummarizedL3BatchL1(batchId: string): string | undefined {
    return this.db.prepare(
      `SELECT batch_l1.value FROM l3_unit_batches AS unit_batch CROSS JOIN json_each(unit_batch.l1_memory_ids_json) AS batch_l1
       CROSS JOIN memory_processing_state AS l1_state ON l1_state.memory_id = batch_l1.value
       JOIN memories AS batch_memory ON batch_memory.id = l1_state.memory_id
       WHERE unit_batch.id = ? AND l1_state.state IN ('summary_pending', 'summarizing')
         AND batch_memory.deleted_at IS NULL AND batch_memory.status != 'deleted'
       LIMIT 1`
    ).pluck().get(batchId) as string | undefined;
  }

  hasUnassignedTurns(sessionId: string): boolean {
    return Boolean(this.db.prepare(`SELECT 1 FROM raw_turns WHERE session_id = ? AND deleted_at IS NULL AND redacted_at IS NULL
      AND json_extract(message_payload_json, '$.episode_assignment.status') IS NOT 'failed'
      AND (episode_id IS NULL OR json_extract(message_payload_json, '$.episode_assignment.status') IN ('pending', 'selected', 'applying')) LIMIT 1`).get(sessionId));
  }

  isRawTurnAttributionPending(rawTurnId: string | undefined): boolean {
    const raw = rawTurnId ? this.getRawTurn(rawTurnId) : undefined;
    if (!raw || raw.deletedAt || raw.redactedAt) return false;
    const assignment = raw.messagePayload?.episode_assignment;
    // Ending a turn's ordering dependency does not supply attribution.
    // Feedback, reward and reflection still need a real episode.
    if (isRecord(assignment) && assignment.status === "failed") return true;
    return !raw.episodeId || (isRecord(assignment) && ["pending", "selected", "applying"].includes(String(assignment.status)));
  }

  bindRawTurnEpisode(rawTurnId: string, episodeId: string, at: string): void {
    this.db.transaction(() => {
      const raw = this.getRawTurn(rawTurnId);
      const episode = this.getEpisode(episodeId);
      if (!raw || raw.deletedAt || raw.redactedAt || !episode || raw.sessionId !== episode.sessionId) throw new Error("invalid first episode binding");
      const maintainedIds = raw.messagePayload?.captured_memory_ids;
      const candidates = !raw.episodeId && Array.isArray(maintainedIds) && maintainedIds.every(id => typeof id === "string")
        ? maintainedIds as string[] : undefined;
      const l1Ids = turnMigrationMemoryIds(this.db, { ...raw, episodeId: raw.episodeId ?? episodeId }, candidates);
      if (raw.episodeId && raw.episodeId !== episodeId) {
        this.moveTurnLinks({ rawTurnId, l1MemoryIds: l1Ids, fromEpisodeId: raw.episodeId, toEpisodeId: episodeId, at });
      } else {
        this.updateRawTurn({ ...raw, episodeId });
        this.rebindTurnMemories({ ...raw, episodeId }, l1Ids, undefined, at, false);
      }
      this.appendEpisodeRawTurn(episodeId, rawTurnId, at);
      for (const table of ['artifacts', 'feedback', 'decision_repairs', 'l3_world_model_input_traces', 'source_turn_captures', 'skill_trials']) {
        this.db.prepare(`UPDATE ${table} SET episode_id = ? WHERE raw_turn_id = ? AND (session_id IS NULL OR session_id=?)`).run(episodeId, rawTurnId, raw.sessionId);
      }
      const targetIds = this.memoryIdsForRawTurn(rawTurnId, false, raw).filter(id => {
        const memory = this.db.prepare("SELECT session_id,memory_layer FROM memories WHERE id=?").get(id) as {session_id:string|null;memory_layer:string};
        return (memory.session_id === null || memory.session_id === raw.sessionId) && (memory.memory_layer !== "L1" || l1Ids.includes(id));
      });
      // Resolve provenance once through primary keys (or the legacy
      // compatibility path), rather than nesting a memories scan inside an UPDATE.
      this.db.prepare(`UPDATE evolution_jobs SET episode_id = ? WHERE (session_id IS NULL OR session_id=?) AND (json_extract(payload_json, '$.rawTurnId') = ?
        OR target_memory_id IN (SELECT value FROM json_each(?)))`)
        .run(episodeId, raw.sessionId, rawTurnId, toJson(targetIds));
      for (const row of this.db.prepare("SELECT id FROM feedback WHERE raw_turn_id = ? AND (session_id IS NULL OR session_id=?)").all(rawTurnId, raw.sessionId) as Array<{ id: string }>) this.appendEpisodeFeedback(episodeId, row.id, at);
      for (const row of this.db.prepare("SELECT id FROM decision_repairs WHERE raw_turn_id = ? AND (session_id IS NULL OR session_id=?)").all(rawTurnId, raw.sessionId) as Array<{ id: string }>) this.appendEpisodeDecisionRepair(episodeId, row.id, at);
      for (const row of this.db.prepare("SELECT skill_memory_id FROM skill_trials WHERE raw_turn_id = ? AND (session_id IS NULL OR session_id=?)").all(rawTurnId, raw.sessionId) as Array<{ skill_memory_id: string }>) this.appendEpisodeDerivedMemory(episodeId, "Skill", row.skill_memory_id, at);
      this.orderEpisodeTurnsBySourceTime(episodeId);
    })();
  }

  insertRawTurn(rawTurn: RawTurnRecord): RawTurnRecord {
    this.db
      .prepare(
        `INSERT INTO raw_turns (
          id, session_id, episode_id, turn_id, user_id, conversation_id,
          user_text, assistant_text, reasoning_summary, tool_calls_json,
          tool_results_json, source_memory_ids_json, usage_json, message_payload_json,
          status, redacted_at, deleted_at, created_at
        ) VALUES (
          @id, @sessionId, @episodeId, @turnId, @userId, @conversationId,
          @userText, @assistantText, @reasoningSummary, @toolCallsJson,
          @toolResultsJson, @sourceMemoryIdsJson, @usageJson, @messagePayloadJson,
          @status, @redactedAt, @deletedAt, @createdAt
        )`
      )
      .run({
        ...rawTurn,
        episodeId: rawTurn.episodeId ?? null,
        conversationId: rawTurn.conversationId ?? null,
        userText: rawTurn.userText ?? null,
        assistantText: rawTurn.assistantText ?? null,
        reasoningSummary: rawTurn.reasoningSummary ?? null,
        toolCallsJson: toJson(rawTurn.toolCalls),
        toolResultsJson: toJson(rawTurn.toolResults),
        sourceMemoryIdsJson: toJson(rawTurn.sourceMemoryIds),
        usageJson: toJson(rawTurn.usage),
        messagePayloadJson: toJson(rawTurn.messagePayload ?? {}),
        redactedAt: rawTurn.redactedAt ?? null,
        deletedAt: rawTurn.deletedAt ?? null
      });
    return rawTurn;
  }

  updateRawTurn(rawTurn: RawTurnRecord): RawTurnRecord {
    this.db
      .prepare(
        `UPDATE raw_turns
         SET episode_id = @episodeId,
             user_text = @userText,
             assistant_text = @assistantText,
             reasoning_summary = @reasoningSummary,
             tool_calls_json = @toolCallsJson,
             tool_results_json = @toolResultsJson,
             source_memory_ids_json = @sourceMemoryIdsJson,
             usage_json = @usageJson,
             message_payload_json = CASE WHEN json_type(message_payload_json,'$.captured_memory_ids')='array'
               THEN json_set(@messagePayloadJson,'$.captured_memory_ids',json_extract(message_payload_json,'$.captured_memory_ids'))
               ELSE @messagePayloadJson END,
             status = @status,
             redacted_at = @redactedAt,
             deleted_at = @deletedAt
         WHERE id = @id`
      )
      .run({
        id: rawTurn.id,
        episodeId: rawTurn.episodeId ?? null,
        userText: rawTurn.userText ?? null,
        assistantText: rawTurn.assistantText ?? null,
        reasoningSummary: rawTurn.reasoningSummary ?? null,
        toolCallsJson: toJson(rawTurn.toolCalls),
        toolResultsJson: toJson(rawTurn.toolResults),
        sourceMemoryIdsJson: toJson(rawTurn.sourceMemoryIds),
        usageJson: toJson(rawTurn.usage),
        messagePayloadJson: toJson(rawTurn.messagePayload ?? {}),
        status: rawTurn.status,
        redactedAt: rawTurn.redactedAt ?? null,
        deletedAt: rawTurn.deletedAt ?? null
      });
    return rawTurn;
  }

  getRawTurn(id: string): RawTurnRecord | undefined {
    const row = this.db
      .prepare(`SELECT * FROM raw_turns WHERE id = ?`)
      .get(id) as SqlRawTurnRow | undefined;
    return row ? rawTurnFromSql(row) : undefined;
  }

  resolveL1Source(id: string): { episodeId?: string; rawTurnId?: string } | undefined {
    return resolveL1Source(this.db, id);
  }

  episodeHasLaterRawTurn(episodeId: string, turnId: string, startedAt: string): boolean {
    const row = this.db.prepare(`
      SELECT 1 AS found
      FROM raw_turns
      WHERE episode_id = ?
        AND turn_id != ?
        AND created_at > ?
      LIMIT 1
    `).get(episodeId, turnId, startedAt) as { found: number } | undefined;
    return row?.found === 1;
  }

  // Completed raw turns of a session that came before the given turn, oldest
  // first. Order is by turn time (created_at), then insertion order, so a
  // judgment made later never reads this turn or any turn after it.
  completedRawTurnsBefore(rawTurnId: string, options: { episodeId?: string } = {}): RawTurnRecord[] {
    const anchor = this.db.prepare(`SELECT rowid AS seq, session_id AS sessionId, created_at AS createdAt
      FROM raw_turns WHERE id = ?`).get(rawTurnId) as { seq: number; sessionId: string; createdAt: string } | undefined;
    if (!anchor) return [];
    const rows = this.db.prepare(`
      SELECT * FROM raw_turns
      WHERE session_id = @sessionId
        AND (@episodeId IS NULL OR episode_id = @episodeId)
        AND id != @rawTurnId
        AND deleted_at IS NULL
        AND json_type(message_payload_json, '$.turn_complete') = 'object'
        AND (created_at < @createdAt OR (created_at = @createdAt AND rowid < @seq))
      ORDER BY created_at ASC, rowid ASC
    `).all({
      sessionId: anchor.sessionId,
      episodeId: options.episodeId ?? null,
      rawTurnId,
      createdAt: anchor.createdAt,
      seq: anchor.seq
    }) as SqlRawTurnRow[];
    return rows.map(rawTurnFromSql);
  }

  // True when a turn of the same session that came after this one has already
  // been judged: this turn arrived late and its judgment must not move it.
  sessionHasJudgedTurnAfter(rawTurnId: string): boolean {
    const anchor = this.db.prepare(`SELECT rowid AS seq, session_id AS sessionId, created_at AS createdAt
      FROM raw_turns WHERE id = ?`).get(rawTurnId) as { seq: number; sessionId: string; createdAt: string } | undefined;
    if (!anchor) return false;
    const row = this.db.prepare(`
      SELECT 1 AS found FROM raw_turns
      WHERE session_id = @sessionId
        AND id != @rawTurnId
        AND (created_at > @createdAt OR (created_at = @createdAt AND rowid > @seq))
        AND json_extract(message_payload_json, '$.turn_judge.status') IN ('judged', 'failed', 'skipped')
      LIMIT 1
    `).get({ sessionId: anchor.sessionId, rawTurnId, createdAt: anchor.createdAt, seq: anchor.seq }) as { found: number } | undefined;
    return row?.found === 1;
  }

  episodeRelationTexts(episodeId: string, rawTurnIds: readonly string[] = []): {
    firstUser: string;
    lastUser: string;
    lastAssistant: string;
    lastCompletedAt?: string;
  } {
    const completed = `json_type(message_payload_json, '$.turn_complete') = 'object'`;
    const boundary = (column: "user_text" | "assistant_text" | "created_at", edge: "first" | "last") => {
      const nonempty = column === "created_at" ? "1 = 1" : `trim(COALESCE(${column}, '')) != ''`;
      const time = this.db.prepare(`
        SELECT ${edge === "first" ? "MIN" : "MAX"}(created_at) AS boundary
        FROM raw_turns
        WHERE episode_id = ? AND ${completed} AND ${nonempty}
      `).get(episodeId) as { boundary: string | null } | undefined;
      if (!time?.boundary) return [];
      return this.db.prepare(`
        SELECT id, created_at AS createdAt, user_text AS userText, assistant_text AS assistantText
        FROM raw_turns
        WHERE episode_id = ? AND ${completed} AND ${nonempty} AND created_at = ?
      `).all(episodeId, time.boundary) as Array<{ id: string; createdAt: string; userText: string | null; assistantText: string | null }>;
    };
    const pick = (
      rows: Array<{ id: string; createdAt: string; userText: string | null; assistantText: string | null }>,
      field: "userText" | "assistantText" | "createdAt",
      edge: "first" | "last"
    ) => {
      const rank = new Map(rawTurnIds.map((id, index) => [id, index]));
      const ordered = [...rows].sort((left, right) =>
        (rank.get(left.id) ?? Number.MAX_SAFE_INTEGER) - (rank.get(right.id) ?? Number.MAX_SAFE_INTEGER)
      );
      const chosen = edge === "first" ? ordered[0] : ordered[ordered.length - 1];
      const value = chosen?.[field];
      return typeof value === "string" ? value.trim() : "";
    };
    const firstUsers = boundary("user_text", "first");
    const lastUsers = boundary("user_text", "last");
    const lastAssistants = boundary("assistant_text", "last");
    const lastCompleted = boundary("created_at", "last");
    const lastCompletedAt = pick(lastCompleted, "createdAt", "last");
    return {
      firstUser: pick(firstUsers, "userText", "first"),
      lastUser: pick(lastUsers, "userText", "last"),
      lastAssistant: pick(lastAssistants, "assistantText", "last"),
      ...(lastCompletedAt ? { lastCompletedAt } : {})
    };
  }

  getRawTurnBySessionTurn(sessionId: string, turnId: string): RawTurnRecord | undefined {
    const row = this.db
      .prepare(`SELECT * FROM raw_turns WHERE session_id = ? AND turn_id = ?`)
      .get(sessionId, turnId) as SqlRawTurnRow | undefined;
    return row ? rawTurnFromSql(row) : undefined;
  }

  hasCompletedSourceTurnInScope(input: {
    userId: string;
    source: string;
    profileId: string;
    conversationId: string;
    turnId: string;
    namespaceKey: string;
    defaultNamespaceKey: string;
    tenantId: string | null;
    storedProjectId: string | null;
    workspaceId: string | null;
  }): boolean {
    const row = this.db.prepare(`
      SELECT 1 AS found
      FROM raw_turns
      WHERE raw_turns.turn_id = @turnId
        AND json_type(raw_turns.message_payload_json, '$.turn_complete') = 'object'
        AND EXISTS (
          SELECT 1
          FROM sessions
          WHERE sessions.id = raw_turns.session_id
            AND sessions.source = @source
            AND sessions.profile_id = @profileId
            AND (
              sessions.host_session_key = @conversationId
              OR sessions.conversation_id = @conversationId
              OR sessions.host_session_key = @source || '-memory-' || @conversationId
            )
            AND (
              json_extract(sessions.meta_json, '$.source_namespace_key') = @namespaceKey
              OR (
                json_extract(sessions.meta_json, '$.source_namespace_key') IS NULL
                AND @tenantId IS NULL
                AND (
                  @namespaceKey = @defaultNamespaceKey
                  OR (
                    sessions.project_id IS @storedProjectId
                    AND sessions.workspace_id IS @workspaceId
                  )
                )
              )
            )
        )
      LIMIT 1
    `).get(input) as { found: number } | undefined;
    return row?.found === 1;
  }

  listUnassignedRawTurnsBySession(sessionId: string): RawTurnRecord[] {
    return (this.db.prepare("SELECT * FROM raw_turns WHERE session_id=? AND episode_id IS NULL AND deleted_at IS NULL ORDER BY created_at,rowid")
      .all(sessionId) as SqlRawTurnRow[]).map(rawTurnFromSql);
  }

  listRecentRawTurnsBySession(sessionId: string, limit = 8): RawTurnRecord[] {
    const rows = this.db
      .prepare(
        `SELECT *
         FROM raw_turns
         WHERE session_id = ?
           AND deleted_at IS NULL
         ORDER BY created_at DESC, rowid DESC
         LIMIT ?`
      )
      .all(sessionId, limit) as SqlRawTurnRow[];
    return rows.map(rawTurnFromSql);
  }

  rawTurnIdsForEpisode(episodeId: string): string[] {
    return (this.db.prepare("SELECT id FROM raw_turns WHERE episode_id = ?").all(episodeId) as Array<{ id: string }>).map(row => row.id);
  }

  visibleTaskTurns(episode: EpisodeRecord, offset: number, limit: number): RawTurnRecord[] {
    const rows = this.db.prepare(
      `SELECT * FROM raw_turns WHERE episode_id=? AND session_id=? AND user_id=?
        AND deleted_at IS NULL AND redacted_at IS NULL ORDER BY created_at,id LIMIT ? OFFSET ?`
    ).all(episode.id, episode.sessionId, episode.userId, limit, offset) as SqlRawTurnRow[];
    return rows.map(rawTurnFromSql);
  }

  listRawTurnsByEpisode(episodeId: string, limit = 100): RawTurnRecord[] {
    const rows = this.db
      .prepare(
        `SELECT *
         FROM raw_turns
         WHERE episode_id = ?
         ORDER BY created_at ASC, id ASC
         LIMIT ?`
      )
      .all(episodeId, limit) as SqlRawTurnRow[];
    return rows.map(rawTurnFromSql);
  }

  countRawTurnsByEpisode(episodeId: string): number {
    const row = this.db
      .prepare(`SELECT COUNT(*) AS count FROM raw_turns WHERE episode_id = ?`)
      .get(episodeId) as { count: number } | undefined;
    return Number(row?.count ?? 0);
  }

  /**
   * Newest-first turns, so callers can read an episode's tail without paging the
   * head.  The ordering mirrors listRawTurnsByEpisode exactly, which keeps a
   * head window and a tail window from overlapping or skipping a turn.
   */
  listLatestRawTurnsByEpisode(episodeId: string, limit = 100): RawTurnRecord[] {
    const rows = this.db
      .prepare(
        `SELECT *
         FROM raw_turns
         WHERE episode_id = ?
         ORDER BY created_at DESC, id DESC
         LIMIT ?`
      )
      .all(episodeId, limit) as SqlRawTurnRow[];
    return rows.map(rawTurnFromSql);
  }

  insertSkillCluster(cluster: SkillClusterRecord): SkillClusterRecord {
    this.db
      .prepare(
        `INSERT INTO skill_clusters (
          id, user_id, project_id, tools_json, artifacts_json, tool_bigrams_json,
          centroid_json, skill_memory_id, meta_skill_md, processed_episode_ids_json,
          member_count, created_at, updated_at
        ) VALUES (
          @id, @userId, @projectId, @toolsJson, @artifactsJson, @toolBigramsJson,
          @centroidJson, @skillMemoryId, @metaSkillMd, @processedEpisodeIdsJson,
          @memberCount, @createdAt, @updatedAt
        )`
      )
      .run({
        id: cluster.id,
        userId: cluster.userId,
        projectId: cluster.projectId ?? null,
        toolsJson: toJson(cluster.tools),
        artifactsJson: toJson(cluster.artifacts),
        toolBigramsJson: toJson(cluster.toolBigrams),
        centroidJson: cluster.centroid ? toJson(cluster.centroid) : null,
        skillMemoryId: cluster.skillMemoryId ?? null,
        metaSkillMd: cluster.metaSkillMd,
        processedEpisodeIdsJson: toJson(cluster.processedEpisodeIds),
        memberCount: cluster.memberCount,
        createdAt: cluster.createdAt,
        updatedAt: cluster.updatedAt
      });
    return cluster;
  }

  updateSkillCluster(cluster: SkillClusterRecord): SkillClusterRecord {
    this.db
      .prepare(
        `UPDATE skill_clusters
         SET project_id = @projectId,
             tools_json = @toolsJson,
             artifacts_json = @artifactsJson,
             tool_bigrams_json = @toolBigramsJson,
             centroid_json = @centroidJson,
             skill_memory_id = @skillMemoryId,
             meta_skill_md = @metaSkillMd,
             processed_episode_ids_json = @processedEpisodeIdsJson,
             member_count = @memberCount,
             updated_at = @updatedAt
         WHERE id = @id`
      )
      .run({
        id: cluster.id,
        projectId: cluster.projectId ?? null,
        toolsJson: toJson(cluster.tools),
        artifactsJson: toJson(cluster.artifacts),
        toolBigramsJson: toJson(cluster.toolBigrams),
        centroidJson: cluster.centroid ? toJson(cluster.centroid) : null,
        skillMemoryId: cluster.skillMemoryId ?? null,
        metaSkillMd: cluster.metaSkillMd,
        processedEpisodeIdsJson: toJson(cluster.processedEpisodeIds),
        memberCount: cluster.memberCount,
        updatedAt: cluster.updatedAt
      });
    return cluster;
  }

  getSkillCluster(id: string): SkillClusterRecord | undefined {
    const row = this.db
      .prepare(`SELECT * FROM skill_clusters WHERE id = ?`)
      .get(id) as SqlSkillClusterRow | undefined;
    return row ? skillClusterFromSql(row) : undefined;
  }

  getSkillClusterForEpisode(episodeId: string): SkillClusterRecord | undefined {
    const row = this.db
      .prepare(
        `SELECT c.*
         FROM skill_cluster_members m
         JOIN skill_clusters c ON c.id = m.cluster_id
         WHERE m.episode_id = ?
         ORDER BY m.assigned_at DESC
         LIMIT 1`
      )
      .get(episodeId) as SqlSkillClusterRow | undefined;
    return row ? skillClusterFromSql(row) : undefined;
  }

  listSkillClustersByScope(input: {
    userId: string;
    projectId?: string;
    limit?: number;
  }): SkillClusterRecord[] {
    const rows = input.projectId
      ? this.db
          .prepare(
            `SELECT *
             FROM skill_clusters
             WHERE (project_id = ? OR project_id IS NULL)
             ORDER BY updated_at DESC
             LIMIT ?`
          )
          .all(input.projectId, input.limit ?? 200) as SqlSkillClusterRow[]
      : this.db
          .prepare(
            `SELECT *
             FROM skill_clusters
             ORDER BY updated_at DESC
             LIMIT ?`
          )
          .all(input.limit ?? 200) as SqlSkillClusterRow[];
    return rows.map(skillClusterFromSql);
  }

  upsertSkillClusterMember(member: SkillClusterMemberRecord): SkillClusterMemberRecord {
    this.db
      .prepare(
        `INSERT INTO skill_cluster_members (
          cluster_id, episode_id, outcome, r_task, assigned_at
        ) VALUES (
          @clusterId, @episodeId, @outcome, @rTask, @assignedAt
        )
        ON CONFLICT(cluster_id, episode_id) DO UPDATE SET
          outcome = excluded.outcome,
          r_task = excluded.r_task,
          assigned_at = excluded.assigned_at`
      )
      .run({
        clusterId: member.clusterId,
        episodeId: member.episodeId,
        outcome: member.outcome,
        rTask: member.rTask ?? null,
        assignedAt: member.assignedAt
      });
    return member;
  }

  listSkillClusterMembers(clusterId: string): SkillClusterMemberRecord[] {
    const rows = this.db
      .prepare(
        `SELECT *
         FROM skill_cluster_members
         WHERE cluster_id = ?
         ORDER BY assigned_at DESC`
      )
      .all(clusterId) as SqlSkillClusterMemberRow[];
    return rows.map(skillClusterMemberFromSql);
  }

  insertFeedback(feedback: FeedbackRecord): FeedbackRecord {
    this.db
      .prepare(
        `INSERT INTO feedback (
          id, user_id, project_id, conversation_id, session_id, episode_id, l1_memory_id,
          raw_turn_id, channel, polarity, magnitude, rationale,
          raw_payload_json, context_hash, created_at
        ) VALUES (
          @id, @userId, @projectId, @conversationId, @sessionId, @episodeId, @l1MemoryId,
          @rawTurnId, @channel, @polarity, @magnitude, @rationale,
          @rawPayloadJson, @contextHash, @createdAt
        )`
      )
      .run({
        ...feedback,
        projectId: feedback.projectId ?? null,
        conversationId: feedback.conversationId ?? null,
        sessionId: feedback.sessionId ?? null,
        episodeId: feedback.episodeId ?? null,
        l1MemoryId: feedback.l1MemoryId ?? null,
        rawTurnId: feedback.rawTurnId ?? null,
        rationale: feedback.rationale ?? null,
        rawPayloadJson: toJson(feedback.rawPayload ?? {}),
        contextHash: feedback.contextHash ?? null
      });
    return feedback;
  }

  getFeedback(id: string): FeedbackRecord | undefined {
    const row = this.db
      .prepare(`SELECT * FROM feedback WHERE id = ?`)
      .get(id) as SqlFeedbackRow | undefined;
    return row ? feedbackFromSql(row) : undefined;
  }

  listFeedback(input: {
    userId?: string;
    sessionId?: string;
    episodeId?: string;
    rawTurnId?: string;
    l1MemoryId?: string;
    limit?: number;
  }): FeedbackRecord[] {
    const clauses = ["1=1"];
    const params: SqlValue[] = [];
    void input.userId;
    addOptional("session_id", input.sessionId);
    addOptional("episode_id", input.episodeId);
    addOptional("raw_turn_id", input.rawTurnId);
    addOptional("l1_memory_id", input.l1MemoryId);
    const rows = this.db
      .prepare(
        `SELECT *
         FROM feedback
         WHERE ${clauses.join(" AND ")}
         ORDER BY created_at DESC
         LIMIT ?`
      )
      .all(...params, input.limit ?? 20) as SqlFeedbackRow[];
    return rows.map(feedbackFromSql);

    function addOptional(column: string, value: string | undefined): void {
      if (value === undefined) return;
      clauses.push(`${column} = ?`);
      params.push(value);
    }
  }

  insertRecallEvent(event: RecallEventRecord): RecallEventRecord {
    event = { ...event, request: protectRequest(event.request, protectedRecords(this.db)) };
    this.db
      .prepare(
        `INSERT INTO recall_events (
          id, namespace_id, session_id, episode_id, turn_id, user_id, query,
          query_hash, layers_json, candidate_memory_ids_json, injected_memory_ids_json,
          hit_memory_ids_json, dropped_json, outcome, request_json,
          query_id, user_memory_candidate_ids_json, l1_candidate_ids_json,
          merged_source_turn_ids_json, member_memory_ids_by_source_turn_id_json,
          created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        event.id,
        event.namespaceId ?? null,
        event.sessionId ?? null,
        event.episodeId ?? null,
        event.turnId ?? null,
        event.userId,
        event.query,
        event.queryHash ?? stableHash(event.query),
        toJson(event.layers),
        toJson(event.candidateMemoryIds ?? event.hitMemoryIds),
        toJson(event.injectedMemoryIds ?? event.hitMemoryIds),
        toJson(event.hitMemoryIds),
        toJson(event.dropped ?? []),
        event.outcome ?? "pending",
        toJson(event.request),
        event.queryId ?? event.turnId ?? null,
        toJson(event.userMemoryCandidateIds ?? []),
        toJson(event.l1CandidateIds ?? []),
        toJson(event.mergedSourceTurnIds ?? []),
        toJson(event.memberMemoryIdsBySourceTurnId ?? {}),
        event.createdAt
      );
    return event;
  }

  listRecallEvents(input: {
    userId?: string;
    limit?: number;
  } = {}): RecallEventRecord[] {
    const clauses = ["1=1"];
    const params: SqlValue[] = [];
    if (input.userId) {
      clauses.push("user_id = ?");
      params.push(input.userId);
    }
    const rows = this.db
      .prepare(
        `SELECT *
         FROM recall_events
         WHERE ${clauses.join(" AND ")}
         ORDER BY created_at DESC
         LIMIT ?`
      )
      .all(...params, input.limit ?? 10_000) as SqlRecallEventRow[];
    const denied = protectedRecords(this.db, true);
    return rows.map(row => recallEventFromSql(row, denied));
  }

  getRecallEvent(id: string): RecallEventRecord | undefined {
    const row = this.db
      .prepare(`SELECT * FROM recall_events WHERE id = ?`)
      .get(id) as SqlRecallEventRow | undefined;
    return row ? recallEventFromSql(row, protectedRecords(this.db, true)) : undefined;
  }

  getRecallEventByQueryId(queryId: string, scope?: RecallEvidenceReadScope): RecallEventRecord | undefined {
    if (scope) {
      // Select the newest authorized event, not the newest global collision.
      // Normalize project aliases exactly as the structured service identity does.
      const projectId = scope.projectId ?? scope.workspaceId ?? null;
      const sourceProjects = new Set<string | null>([scope.projectId ?? null]);
      if (scope.workspaceId && projectId === scope.workspaceId) {
        sourceProjects.add(null);
        sourceProjects.add(scope.workspaceId);
      }
      const sourceKeys = [...sourceProjects].map(project => stableHash({
        tenantId: scope.tenantId ?? null, projectId: project, workspaceId: scope.workspaceId ?? null
      }));
      const contextMatches = (alias: string) => `CASE WHEN json_valid(${alias}.meta_json) THEN (
        ${alias}.source IS @source AND ${alias}.profile_id IS @profileId
        AND COALESCE(${alias}.project_id, ${alias}.workspace_id) IS @projectId
        AND ${alias}.workspace_id IS @workspaceId
        AND CASE WHEN json_type(${alias}.meta_json, '$.source_namespace_key') IS NOT NULL THEN
          json_type(${alias}.meta_json, '$.source_namespace_key') = 'text'
          AND json_extract(${alias}.meta_json, '$.source_namespace_key') IN (SELECT value FROM json_each(@sourceKeys))
        ELSE (@tenantId IS NULL OR @tenantId = '')
          AND COALESCE(json_extract(${alias}.meta_json, '$.tenant_id'), '') = ''
          AND COALESCE(json_extract(${alias}.meta_json, '$.tenantId'), '') = '' END
      ) ELSE 0 END`;
      const namespacePath = '$.namespace';
      const row = this.db.prepare(`SELECT r.* FROM recall_events r
        WHERE r.query_id = @queryId AND r.user_id IN (@userId, @deviceOwner)
          AND json_type(r.request_json, '${namespacePath}') = 'object'
          AND json_type(r.request_json, '${namespacePath}.source') = 'text'
          AND length(trim(json_extract(r.request_json, '${namespacePath}.source'))) > 0
          AND json_type(r.request_json, '${namespacePath}.profileId') = 'text'
          AND length(trim(json_extract(r.request_json, '${namespacePath}.profileId'))) > 0
          AND json_extract(r.request_json, '${namespacePath}.source') IS @source
          AND json_extract(r.request_json, '${namespacePath}.profileId') IS @profileId
          AND (json_type(r.request_json, '${namespacePath}.tenantId') IS NULL OR json_type(r.request_json, '${namespacePath}.tenantId') IN ('text', 'null'))
          AND (json_type(r.request_json, '${namespacePath}.projectId') IS NULL OR json_type(r.request_json, '${namespacePath}.projectId') IN ('text', 'null'))
          AND (json_type(r.request_json, '${namespacePath}.workspaceId') IS NULL OR json_type(r.request_json, '${namespacePath}.workspaceId') IN ('text', 'null'))
          AND COALESCE(json_extract(r.request_json, '${namespacePath}.projectId'), json_extract(r.request_json, '${namespacePath}.workspaceId')) IS @projectId
          AND json_extract(r.request_json, '${namespacePath}.workspaceId') IS @workspaceId
          AND json_extract(r.request_json, '${namespacePath}.tenantId') IS @tenantId
          AND (r.session_id IS NULL OR EXISTS (
            SELECT 1 FROM sessions s WHERE s.id = r.session_id AND ${contextMatches("s")}))
          AND (r.episode_id IS NULL OR EXISTS (
            SELECT 1 FROM episodes e JOIN sessions s ON s.id = e.session_id
            WHERE e.id = r.episode_id AND (r.session_id IS NULL OR e.session_id = r.session_id)
              AND ${contextMatches("s")}))
        ORDER BY r.created_at DESC, r.rowid DESC LIMIT 1`).get({
        queryId, userId: scope.userId, deviceOwner: DEVICE_MEMORY_OWNER,
        source: scope.source, profileId: scope.profileId, projectId,
        workspaceId: scope.workspaceId ?? null, tenantId: scope.tenantId ?? null,
        sourceKeys: JSON.stringify(sourceKeys)
      }) as SqlRecallEventRow | undefined;
      return row ? recallEventFromSql(row, protectedRecords(this.db, true)) : undefined;
    }
    const row = this.db
      .prepare(
        `SELECT * FROM recall_events
         WHERE query_id = ?
         ORDER BY (json_extract(request_json, '$.retrievalMode') IS 'turn_start') DESC,
                  json_extract(request_json, '$.recallEvidence.selectedAt') DESC,
                  created_at DESC, rowid DESC
         LIMIT 1`
      )
      .get(queryId) as SqlRecallEventRow | undefined;
    return row ? recallEventFromSql(row, protectedRecords(this.db, true)) : undefined;
  }

  getTurnStartRecallEvent(sessionId: string, turnId: string): RecallEventRecord | undefined {
    const row = this.db
      .prepare(
        `SELECT *
         FROM recall_events
         WHERE session_id = ?
           AND turn_id = ?
           AND json_extract(request_json, '$.retrievalMode') = 'turn_start'
         ORDER BY json_extract(request_json, '$.recallEvidence.selectedAt') DESC, created_at DESC, rowid DESC
         LIMIT 1`
      )
      .get(sessionId, turnId) as SqlRecallEventRow | undefined;
    return row ? recallEventFromSql(row, protectedRecords(this.db, true)) : undefined;
  }

  updateRecallEventRequest(id: string, request: unknown): RecallEventRecord | undefined {
    this.db
      .prepare(`UPDATE recall_events SET request_json = ? WHERE id = ?`)
      .run(toJson(protectRequest(request, protectedRecords(this.db))), id);
    return this.getRecallEvent(id);
  }

  updateRecallEventSelection(id: string, injectedIds: string[], hitIds: string[], evidence: unknown): void {
    this.db.prepare(`UPDATE recall_events
      SET injected_memory_ids_json = ?, hit_memory_ids_json = ?,
          request_json = json_set(request_json, '$.recallEvidence', json(?))
      WHERE id = ?`).run(toJson(injectedIds), toJson(hitIds), toJson(evidence), id);
  }

  updateRecallEventOutcome(
    id: string,
    outcome: NonNullable<RecallEventRecord["outcome"]>
  ): RecallEventRecord | undefined {
    this.db
      .prepare(`UPDATE recall_events SET outcome = ? WHERE id = ?`)
      .run(outcome, id);
    return this.getRecallEvent(id);
  }

  /**
   * Removes a deleted imported skill's body from the copies kept outside the
   * memory row: embedding retries (all states), change and audit log payloads,
   * search logs and recall snapshots. Ids, times and event structure are kept.
   */
  scrubImportedSkillCopies(memoryId: string): {
    retries: number;
    changeLogs: number;
    auditLogs: number;
    apiLogs: number;
    recallEvents: number;
  } {
    this.invalidateImportedSkillResponseCopies(memoryId);
    const retries = this.deleteEmbeddingRetriesForMemory(memoryId);
    this.db.prepare("DELETE FROM runtime_kv WHERE key GLOB ?").run(`skill-vec:${stableHash(memoryId)}:*`);
    let changeLogs = 0;
    // Embedding retry changes are logged under the retry id with the skill id
    // as targetId and the embedded text as sourceText.
    for (const row of this.db.prepare(
      `SELECT seq, before_json, after_json FROM memory_change_log
       WHERE memory_id = ? OR entity_id = ?
          OR json_extract(after_json, '$.targetId') = ?
          OR json_extract(before_json, '$.targetId') = ?`
    ).all(memoryId, memoryId, memoryId, memoryId) as Array<{ seq: number; before_json: string | null; after_json: string | null }>) {
      this.db.prepare(`UPDATE memory_change_log SET before_json = ?, after_json = ? WHERE seq = ?`)
        .run(redactSkillBodyJson(row.before_json), redactSkillBodyJson(row.after_json), row.seq);
      changeLogs += 1;
    }
    let auditLogs = 0;
    for (const row of this.db.prepare(
      `SELECT id, before_json, after_json FROM audit_logs WHERE target_id = ?`
    ).all(memoryId) as Array<{ id: string; before_json: string | null; after_json: string | null }>) {
      this.db.prepare(`UPDATE audit_logs SET before_json = ?, after_json = ? WHERE id = ?`)
        .run(redactSkillBodyJson(row.before_json), redactSkillBodyJson(row.after_json), row.id);
      auditLogs += 1;
    }
    const needle = `%${escapeLikePattern(memoryId)}%`;
    let apiLogs = 0;
    for (const row of this.db.prepare(
      `SELECT id, tool_name, input_json, output_json FROM api_logs
       WHERE tool_name IN ('memory_search', 'memory_add') AND output_json LIKE ? ESCAPE '\\'`
    ).all(needle) as Array<{ id: number; tool_name: string; input_json: string; output_json: string }>) {
      const output = parseJsonRecord(row.output_json);
      if (row.tool_name === "memory_add") {
        // Both add writers emit one memory per log. Its input content belongs
        // to that single details.traceId, including legacy Skill imports.
        const details = Array.isArray(output.details) ? output.details : [];
        if (!details.some(detail => isRecordLike(detail) && detail.traceId === memoryId)) continue;
        this.db.prepare(`UPDATE api_logs SET input_json = ?, output_json = ? WHERE id = ?`)
          .run(redactSkillBodyJson(row.input_json), redactSkillBodyJson(row.output_json), row.id);
        apiLogs += 1;
        continue;
      }
      let changed = false;
      for (const key of ["candidates", "filtered", "droppedByLlm"]) {
        const entries = output[key];
        if (!Array.isArray(entries)) continue;
        entries.forEach((entry, index) => {
          if (isRecordLike(entry) && entry.refId === memoryId) {
            entries[index] = redactSkillBody(entry);
            changed = true;
          }
        });
      }
      if (!changed) continue;
      this.db.prepare(`UPDATE api_logs SET output_json = ? WHERE id = ?`).run(JSON.stringify(output), row.id);
      apiLogs += 1;
    }
    let recallEvents = 0;
    for (const row of this.db.prepare(
      `SELECT id, request_json FROM recall_events WHERE request_json LIKE ? ESCAPE '\\'`
    ).all(needle) as Array<{ id: string; request_json: string }>) {
      const request = parseJsonRecord(row.request_json);
      const evidence = isRecordLike(request.recallEvidence) ? request.recallEvidence : undefined;
      if (!evidence) continue;
      let changed = false;
      if (Array.isArray(evidence.hits)) {
        const hits = evidence.hits;
        hits.forEach((hit, index) => {
          const memberIds = isRecordLike(hit) && Array.isArray(hit.memberMemoryIds) ? hit.memberMemoryIds : [];
          if (isRecordLike(hit) && (hit.id === memoryId || memberIds.includes(memoryId))) {
            hits[index] = redactSkillBody(hit);
            changed = true;
          }
        });
      }
      if (Array.isArray(evidence.sections)) {
        for (const section of evidence.sections) {
          if (isRecordLike(section) && Array.isArray(section.memoryIds) && section.memoryIds.includes(memoryId)) {
            section.content = "";
            changed = true;
          }
        }
      }
      if (!changed) continue;
      this.db.prepare(`UPDATE recall_events SET request_json = ? WHERE id = ?`).run(JSON.stringify(request), row.id);
      recallEvents += 1;
    }
    return { retries, changeLogs, auditLogs, apiLogs, recallEvents };
  }

  clearVectorGuard(key: string): void {
    cachedStatement(this.db, "DELETE FROM runtime_kv WHERE key=?").run(key);
  }

  deleteEmbeddingRetriesForMemory(memoryId: string): number {
    assertCurrentJobLease();
    return this.db.prepare(`DELETE FROM embedding_retry_queue WHERE target_id = ?`).run(memoryId).changes;
  }

  appendChange(change: Omit<ChangeLogRecord, "seq">): number {
    const kind = change.kind ?? inferChangeKind(change);
    const op = change.op ?? inferChangeOp(change.changeType);
    if (kind === "skill" || kind === "embedding_retry" || (isRecordLike(change.after) && change.after.targetId)) {
      const denied = protectedRecords(this.db);
      change = { ...change, before: protectPayload(change.before, denied, change.memoryId),
        after: protectPayload(change.after, denied, change.memoryId) };
    }
    const result = this.db
      .prepare(
        `INSERT INTO memory_change_log (
          memory_id, namespace_id, kind, op, entity_id, user_id, change_type,
          version, before_json, after_json, source, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        change.memoryId,
        change.namespaceId ?? inferNamespaceId(change),
        kind,
        op,
        change.entityId ?? change.memoryId,
        change.userId,
        change.changeType,
        change.version ?? versionFromChangePayload(change.after),
        change.before === undefined ? null : toJson(compactHistoryChangePayload(change.before)),
        change.after === undefined ? null : toJson(compactHistoryChangePayload(change.after)),
        change.source,
        change.createdAt
    );
    const seq = Number(result.lastInsertRowid);
    this.scheduleLogTablePruneAfterInsert("memory_change_log", seq);
    return seq;
  }

  latestChangeSeq(userId?: string, namespaceId?: string): number {
    void userId;
    void namespaceId;
    const clauses = ["1=1"];
    const params: SqlValue[] = [];
    const row = this.db
      .prepare(`SELECT MAX(seq) AS seq FROM memory_change_log WHERE ${clauses.join(" AND ")}`)
      .get(...params) as
      | { seq: number | null }
      | undefined;
    return Number(row?.seq ?? 0);
  }

  listChanges(userId?: string, limit = 50, cursor?: number, namespaceId?: string): ChangeLogRecord[] {
    void userId;
    void namespaceId;
    const clauses = ["1=1"];
    const params: SqlValue[] = [];
    if (cursor) {
      clauses.push("seq > ?");
      params.push(cursor);
    }
    const rows = this.db
      .prepare(
        `SELECT *
         FROM memory_change_log
         WHERE ${clauses.join(" AND ")}
         ORDER BY seq DESC
         LIMIT ?`
      )
      .all(...params, limit) as SqlChangeRow[];
    const denied = protectedRecords(this.db, true);
    return rows.map((row) => ({
      seq: row.seq,
      memoryId: row.memory_id,
      namespaceId: row.namespace_id ?? undefined,
      kind: row.kind ?? undefined,
      op: row.op ?? undefined,
      entityId: row.entity_id ?? undefined,
      userId: row.user_id,
      changeType: row.change_type,
      version: row.version ?? undefined,
      before: row.before_json ? protectPayload(parseJson(row.before_json, undefined), denied, denied.has(row.memory_id) ? row.memory_id : row.entity_id) : undefined,
      after: row.after_json ? protectPayload(parseJson(row.after_json, undefined), denied, denied.has(row.memory_id) ? row.memory_id : row.entity_id) : undefined,
      source: row.source,
      createdAt: row.created_at
    }));
  }

  /** Invalidates recall snapshots and strips old add summaries without rerunning writes. */
  invalidateImportedSkillResponseCopies(memoryId: string): void {
    for (const row of this.db.prepare(`SELECT DISTINCT k.key, k.response_json FROM idempotency_keys k,
      json_tree(k.response_json) j WHERE j.type = 'text' AND j.value = ?`).all(memoryId) as Array<{ key: string; response_json: string }>) {
      if (row.key.startsWith("memory.search:") || row.key.startsWith("turn.start:")) {
        this.db.prepare("DELETE FROM idempotency_keys WHERE key = ?").run(row.key);
      } else if (row.key.startsWith("memory.add:")) {
        this.db.prepare("UPDATE idempotency_keys SET response_json = ? WHERE key = ?")
          .run(JSON.stringify(redactSkillBody(JSON.parse(row.response_json))), row.key);
      }
    }
  }

  /** Repairs snapshots already persisted by older releases, including current-state tombstones. */
  *repairImportedSkillResponseCopies(pageSize: number): Generator<void> {
    if (!this.db.prepare("SELECT 1 FROM memories WHERE memory_layer = 'Skill' LIMIT 1").get()) return;
    const select = this.db.prepare(`SELECT rowid, key, response_json FROM idempotency_keys
      WHERE rowid > ? AND (key LIKE 'memory.search:%' OR key LIKE 'turn.start:%' OR key LIKE 'memory.add:%')
      ORDER BY rowid LIMIT ?`);
    let cursor = 0;
    for (;;) {
      const last = this.db.transaction(() => {
        const rows = select.all(cursor, pageSize) as Array<{ rowid: number; key: string; response_json: string }>;
        for (const row of rows) {
          const parsed = parseJson(row.response_json, undefined);
          const response = this.sanitizeIdempotencyResponse(row.key, parsed);
          if (response === undefined) this.db.prepare("DELETE FROM idempotency_keys WHERE key = ?").run(row.key);
          else if (response !== parsed) this.db.prepare("UPDATE idempotency_keys SET response_json = ? WHERE key = ?").run(toJson(response), row.key);
        }
        return rows.at(-1)?.rowid;
      })();
      if (last === undefined) return;
      cursor = last;
      yield;
    }
  }

  /** Returning undefined invalidates only a read result. Never replay a write to refresh its response. */
  sanitizeIdempotencyResponse(key: string, response: unknown, currentAgentId?: string, installedNames?: () => ReadonlySet<string>): unknown {
    if (!key.startsWith("memory.search:") && !key.startsWith("turn.start:") && !key.startsWith("memory.add:")) return response;
    if (key.startsWith("memory.add:") && (!isRecordLike(response) || response.memoryLayer !== "Skill")) return response;
    if (!key.startsWith("memory.add:") && isRecordLike(response)) {
      const ids = [...asStringArray(response.candidateMemoryIds), ...asStringArray(response.sourceMemoryIds)];
      for (const hit of Array.isArray(response.hits) ? response.hits : []) {
        if (!isRecordLike(hit)) continue;
        if (typeof hit.id === "string") ids.push(hit.id);
        ids.push(...asStringArray(hit.memberMemoryIds));
      }
      if (pendingRecallIds(this.db, ids).size) return undefined;
    }
    if (!this.db.prepare("SELECT 1 FROM memories WHERE memory_layer = 'Skill' LIMIT 1").get()) return response;
    const rows = this.db.prepare(`SELECT DISTINCT m.* FROM memories m JOIN json_tree(?) j ON j.value = m.id
      WHERE m.memory_layer = 'Skill'
        AND memmy_is_imported_skill(m.properties_json, m.info_json, m.tags_json, m.memory_key) = 1
        AND j.type = 'text'`).all(toJson(response)) as MemorySqlRow[];
    const installed = rows.length && currentAgentId
      ? installedNames?.() ?? installedSkillNames(new MemoryRepository(this.db, new SqliteVecStore(this.db)), currentAgentId) : undefined;
    const revoked = rows.map(memoryFromSql).filter(memory => isImportedSkill(memory)
      && !importedSkillEligibleForRecall(this.db, memory, currentAgentId, installed));
    if (revoked.length === 0) return response;
    return key.startsWith("memory.add:") ? redactSkillBody(response) : undefined;
  }

  saveIdempotency(key: string, requestHash: string, response: unknown, createdAt = nowIso(), currentAgentId?: string, installedNames?: () => ReadonlySet<string>): void {
    response = this.sanitizeIdempotencyResponse(key, response, currentAgentId, installedNames);
    if (response === undefined) return;
    this.db
      .prepare(
        `INSERT INTO idempotency_keys (key, request_hash, response_json, created_at, expires_at)
         VALUES (?, ?, ?, ?, NULL)
         ON CONFLICT(key) DO UPDATE SET
           request_hash = excluded.request_hash,
           response_json = excluded.response_json`
      )
      .run(key, requestHash, toJson(response), createdAt);
  }

  getIdempotency(key: string, currentAgentId?: string, installedNames?: () => ReadonlySet<string>): { requestHash: string; response: unknown } | undefined {
    const row = this.db
      .prepare(`SELECT request_hash, response_json FROM idempotency_keys WHERE key = ?`)
      .get(key) as { request_hash: string; response_json: string } | undefined;
    if (!row) {
      return undefined;
    }
    const parsed = parseJson(row.response_json, undefined);
    const pending = pendingSkillAccess(this.db).records;
    if (pending.size && [...pending].some(id => row.response_json.includes(JSON.stringify(id)))) {
      if (key.startsWith("memory.search:") || key.startsWith("turn.start:")) return;
      if (key.startsWith("memory.add:")) return { requestHash: row.request_hash, response: redactSkillBody(parsed) };
    }
    const response = this.sanitizeIdempotencyResponse(key, parsed, currentAgentId, installedNames);
    if (response === undefined) {
      this.db.prepare("DELETE FROM idempotency_keys WHERE key = ?").run(key);
      return undefined;
    }
    if (response !== parsed) this.db.prepare("UPDATE idempotency_keys SET response_json = ? WHERE key = ?").run(toJson(response), key);
    return { requestHash: row.request_hash, response };
  }

  enqueueJob(job: EvolutionJobRecord): EvolutionJobRecord {
    return this.db.transaction(() => this.enqueueJobInTransaction(job))();
  }

  enqueueJobInTransaction(job: EvolutionJobRecord): EvolutionJobRecord {
    const existing = job.dedupeKey ? this.getActiveJobByDedupeKey(job.dedupeKey) : undefined;
    if (existing) {
      // Capture an older/raw producer's explicit promotion before merging a new
      // delivery's payload. Current projections are a cheap indexed no-op.
      this.scheduling.refreshOne("main", existing.id);
      const updatedAt = job.updatedAt ?? nowIso();
      const payload = mergeJobPayload(existing.payload, job.payload);
      const manualRetry = existing.status === "failed" && job.payload.source === "memory.processing.manual_retry";
      cachedStatement(this.db, `UPDATE evolution_jobs
           SET status = CASE WHEN @manualRetry = 1 THEN 'queued' ELSE status END,
               attempts = CASE WHEN @manualRetry = 1 THEN 0 ELSE attempts END,
               failure_count = CASE WHEN @manualRetry = 1 THEN 0 ELSE failure_count END,
               available_at = CASE WHEN @manualRetry = 1 THEN NULL ELSE available_at END,
               blocked_reason = CASE WHEN @manualRetry = 1 THEN NULL ELSE blocked_reason END,
               lease_owner = CASE WHEN @manualRetry = 1 THEN NULL ELSE lease_owner END,
               lease_token = CASE WHEN @manualRetry = 1 THEN NULL ELSE lease_token END,
               leased_until = CASE WHEN @manualRetry = 1 THEN NULL ELSE leased_until END,
               last_error = CASE WHEN @manualRetry = 1 THEN NULL ELSE last_error END,
               session_id = COALESCE(@sessionId, session_id),
               episode_id = COALESCE(@episodeId, episode_id),
               target_memory_id = COALESCE(@targetMemoryId, target_memory_id),
               payload_json = @payloadJson,
               max_attempts = MAX(max_attempts, @maxAttempts),
               updated_at = @updatedAt
           WHERE id = @id`
        )
        .run({
          id: existing.id,
          manualRetry: manualRetry ? 1 : 0,
          sessionId: job.sessionId ?? null,
          episodeId: job.episodeId ?? null,
          targetMemoryId: job.targetMemoryId ?? null,
          payloadJson: toJson(payload),
          maxAttempts: job.maxAttempts,
          updatedAt
        });
      this.scheduling.refreshOne("main", existing.id);
      return this.getJob(existing.id) ?? {
        ...existing,
        payload,
        updatedAt,
        status: existing.status
      };
    }
    cachedStatement(this.db, `INSERT INTO evolution_jobs (
          id, job_type, status, dedupe_key, user_id, session_id, episode_id, target_memory_id,
          scope_key, scope_seq, payload_json, attempts, max_attempts, leased_until, last_error,
          failure_count, blocked_reason, created_at, updated_at
        ) VALUES (
          @id, @jobType, @status, @dedupeKey, @userId, @sessionId, @episodeId, @targetMemoryId,
          @scopeKey, @scopeSeq, @payloadJson, @attempts, @maxAttempts, @leasedUntil, @lastError,
          @failureCount, @blockedReason, @createdAt, @updatedAt
        )`
      )
      .run({
        ...job,
        dedupeKey: job.dedupeKey ?? null,
        failureCount: job.failureCount ?? 0,
        blockedReason: job.blockedReason ?? null,
        sessionId: job.sessionId ?? null,
        episodeId: job.episodeId ?? null,
        targetMemoryId: job.targetMemoryId ?? null,
        scopeKey: job.scopeKey ?? null,
        scopeSeq: job.scopeSeq ?? null,
        payloadJson: toJson(job.payload),
        leasedUntil: job.leasedUntil ?? null,
        lastError: job.lastError ?? null
      });
    this.scheduling.refreshOne("main", job.id);
    return this.getJob(job.id) ?? job;
  }

  /** Allocate the next FIFO sequence for Work Memory jobs in a merge scope. */
  nextWorkMemoryScopeSeq(scopeKey: string): number {
    const row = this.db.prepare(
      `SELECT COALESCE(MAX(scope_seq), 0) + 1 AS next_seq
       FROM evolution_jobs
       WHERE job_type = 'work_memory_extract' AND scope_key = ?`
    ).get(scopeKey) as { next_seq: number };
    return Number(row.next_seq);
  }

  /**
   * Read the Work Memory extraction cursor for a Session.
   *
   * A missing row is seeded from the L3 cursor so Sessions that predate this
   * table do not re-extract windows the L3 boundary already covered.
   */
  getWorkMemoryCursor(sessionId: string, at = nowIso()): WorkMemorySessionCursorRecord {
    const seed = this.db.prepare(
      `SELECT COALESCE(
         (SELECT last_scheduled_seq FROM l3_world_model_session_cursors WHERE session_id = ?),
         0
       ) AS last_seq`
    ).get(sessionId) as { last_seq: number };
    return this.ensureWorkMemoryCursor(sessionId, Number(seed.last_seq), at);
  }

  /** Create the Work Memory cursor row for a Session when it is still missing. */
  ensureWorkMemoryCursor(
    sessionId: string,
    lastExtractedSeq: number,
    at = nowIso()
  ): WorkMemorySessionCursorRecord {
    this.db.prepare(
      `INSERT INTO work_memory_session_cursors (session_id, last_extracted_seq, updated_at)
       VALUES (?, ?, ?)
       ON CONFLICT(session_id) DO NOTHING`
    ).run(sessionId, lastExtractedSeq, at);
    const row = this.db.prepare(
      `SELECT session_id, last_extracted_seq, updated_at
       FROM work_memory_session_cursors WHERE session_id = ?`
    ).get(sessionId) as { session_id: string; last_extracted_seq: number; updated_at: string };
    return {
      sessionId: row.session_id,
      lastExtractedSeq: Number(row.last_extracted_seq),
      updatedAt: row.updated_at
    };
  }

  /** Advance the Work Memory extraction cursor. */
  setWorkMemoryCursor(sessionId: string, lastExtractedSeq: number, at = nowIso()): void {
    this.db.prepare(
      `UPDATE work_memory_session_cursors
       SET last_extracted_seq = ?, updated_at = ?
       WHERE session_id = ?`
    ).run(lastExtractedSeq, at, sessionId);
  }

  /**
   * Arm the Work Memory idle flush for a Session, pushing `runAfter` forward.
   *
   * The generic enqueue path merges `runAfter` by keeping the earlier value,
   * which is the opposite of re-arming. This upsert therefore reuses terminal
   * rows as well and clears the retry bookkeeping, so the auto worker keeps
   * scheduling the job.
   */
  armWorkMemoryIdleFlush(input: {
    sessionId: string;
    userId: string;
    lastActivityAt: string;
    runAfter: string;
    at?: string;
  }): EvolutionJobRecord {
    const at = input.at ?? nowIso();
    const dedupeKey = `work_memory_idle_flush:${input.sessionId}`;
    const payload = toJson({ lastActivityAt: input.lastActivityAt, runAfter: input.runAfter });
    const existing = this.getJobByDedupeKey(dedupeKey);
    if (existing) {
      this.db.prepare(
        `UPDATE evolution_jobs
         SET status = 'queued',
             payload_json = ?,
             attempts = 0,
             leased_until = NULL,
             lease_owner = NULL, lease_token = NULL,
             available_at = NULL, blocked_reason = NULL, failure_count = 0,
             last_error = NULL,
             updated_at = ?
         WHERE id = ?`
      ).run(payload, at, existing.id);
    } else {
      this.db.prepare(
        `INSERT INTO evolution_jobs (
           id, job_type, status, dedupe_key, user_id, session_id, episode_id,
           target_memory_id, scope_key, scope_seq, payload_json, attempts,
           max_attempts, leased_until, last_error, created_at, updated_at
         ) VALUES (?, 'work_memory_idle_flush', 'queued', ?, ?, ?, NULL, NULL, NULL, NULL, ?, 0, 3, NULL, NULL, ?, ?)`
      ).run(newId("job"), dedupeKey, input.userId, input.sessionId, payload, at, at);
    }
    const job = this.getJobByDedupeKey(dedupeKey);
    if (!job) throw new Error(`failed to arm work memory idle flush: ${input.sessionId}`);
    return job;
  }

  listJobs(status?: JobStatus, limit = 50, userId?: string): EvolutionJobRecord[] {
    void userId;
    const clauses: string[] = [];
    const params: SqlValue[] = [];
    if (status) {
      clauses.push("status = ?");
      params.push(status);
    }
    const rows = this.db
      .prepare(
        `SELECT *
         FROM evolution_jobs
         ${clauses.length ? `WHERE ${clauses.join(" AND ")}` : ""}
         ORDER BY ${evolutionJobOrderSql()}
         LIMIT ?`
      )
      .all(...params, limit) as SqlJobRow[];
    return rows.map(jobFromSql);
  }

  countJobsByStatus(): Record<JobStatus, number> {
    const rows = this.db
      .prepare(`SELECT status, COUNT(*) AS count FROM evolution_jobs GROUP BY status`)
      .all() as Array<{ status: JobStatus; count: number }>;
    const counts: Record<JobStatus, number> = {
      queued: 0,
      leased: 0,
      succeeded: 0,
      failed: 0,
      dead_letter: 0
    };
    for (const row of rows) counts[row.status] = Number(row.count);
    return counts;
  }

  nextWorkerRunAt(options?: {
    jobType?: string;
    jobTypes?: readonly string[];
    excludedJobTypes?: readonly string[];
    includeEmbeddingRetries?: boolean;
    targetMemoryIds?: readonly string[];
    /** Ignore already due rows when scheduling a running pump's next wake. */
    futureAfterMs?: number;
  }): number | undefined {
    const jobTypes = options?.jobTypes ?? (options?.jobType ? [options.jobType] : undefined);
    const jobTypeFilter = jobTypes
      ? jobTypes.length === 0
        ? "AND 1=0"
        : `AND job_type IN (${jobTypes.map(() => "?").join(", ")})`
      : "";
    const excluded = options?.excludedJobTypes?.length ? options.excludedJobTypes : undefined;
    // Same rule as leasing: excluding an L3's update jobs also keeps its profile jobs out.
    const excludeFilter = excluded
      ? `AND job_type NOT IN (${excluded.map(() => "?").join(", ")}) ${l3ProfileHeldSql(excluded)}`
      : "";
    const jobTypeParams = [
      ...(jobTypes && jobTypes.length > 0 ? jobTypes : []),
      ...(excluded ?? [])
    ];
    const targets = options?.targetMemoryIds;
    if (targets?.length === 0) return undefined;
    const targetFilter = targets ? `AND target_memory_id IN (${targets.map(() => "?").join(", ")})` : "";
    const retryTargetFilter = targets ? `AND target_id IN (${targets.map(() => "?").join(", ")})` : "";
    const future = options?.futureAfterMs;
    const futureIso = future === undefined ? undefined : new Date(future).toISOString();
    // A job its scope still holds back is not a reason to wake, neither by its runAfter nor by its lease running out.
    const mainParams = [nowIso(), ...jobTypeParams, ...(targets ?? []), ...(futureIso ? [futureIso] : [])];
    const queuedJob = cachedStatement(this.db, `SELECT ${MAIN_DEADLINE} AS run_after
        FROM evolution_jobs INDEXED BY worker_main_deadline
        WHERE ${MAIN_TIMED} AND (blocked_reason IS NULL OR blocked_reason NOT IN ('dependency','dependency_failed'))
          AND ${scopedJobReadySql()} ${jobTypeFilter} ${excludeFilter} ${targetFilter}
          ${futureIso ? `AND ${MAIN_DEADLINE} > ?` : ""}
        ORDER BY ${MAIN_DEADLINE} ASC LIMIT 1`)
      .get(...mainParams) as { run_after: string } | undefined;
    const leasedJob = cachedStatement(this.db, `SELECT leased_until FROM evolution_jobs INDEXED BY worker_main_lease_deadline
        WHERE ${MAIN_LEASED} AND ${scopedJobReadySql()} ${jobTypeFilter} ${excludeFilter} ${targetFilter}
          ${futureIso ? "AND leased_until > ?" : ""}
        ORDER BY leased_until ASC LIMIT 1`)
      .get(...mainParams) as { leased_until: string } | undefined;
    const includeEmbeddingRetries = options?.includeEmbeddingRetries !== false;
    const pendingEmbedding = includeEmbeddingRetries
      ? cachedStatement(this.db, `SELECT next_attempt_at
           FROM embedding_retry_queue
           WHERE status = 'pending'
             ${retryTargetFilter}
             ${future !== undefined ? "AND next_attempt_at > ?" : ""}
           ORDER BY next_attempt_at ASC
           LIMIT 1`
        )
        .get(...(targets ?? []), ...(future === undefined ? [] : [future])) as { next_attempt_at: number } | undefined
      : undefined;
    const inProgressEmbedding = includeEmbeddingRetries
      ? cachedStatement(this.db, `SELECT ${RETRY_DEADLINE} AS run_at
           FROM embedding_retry_queue INDEXED BY worker_retry_lease_deadline
           WHERE ${RETRY_LEASED}
             ${retryTargetFilter}
             ${future !== undefined ? `AND ${RETRY_DEADLINE} > ?` : ""}
           ORDER BY run_at ASC
           LIMIT 1`
        )
        .get(...(targets ?? []), ...(future === undefined ? [] : [future])) as { run_at: number } | undefined
      : undefined;
    const times = [
      queuedJob ? Date.parse(queuedJob.run_after) : Number.NaN,
      leasedJob ? Date.parse(leasedJob.leased_until) : Number.NaN,
      pendingEmbedding?.next_attempt_at ?? Number.NaN,
      inProgressEmbedding?.run_at ?? Number.NaN
    ].filter((time) => Number.isFinite(time));
    return times.length > 0 ? Math.min(...times) : undefined;
  }

  getJob(id: string): EvolutionJobRecord | undefined {
    const row = cachedStatement(this.db, `SELECT * FROM evolution_jobs WHERE id = ?`)
      .get(id) as SqlJobRow | undefined;
    return row ? jobFromSql(row) : undefined;
  }

  getJobs(ids: readonly string[]): EvolutionJobRecord[] {
    if (ids.length === 0) return [];
    const statement = this.db.prepare(`
      SELECT * FROM evolution_jobs
      WHERE id IN (SELECT CAST(value AS TEXT) FROM json_each(?))
    `);
    const rows: SqlJobRow[] = [];
    for (let offset = 0; offset < ids.length; offset += 500) {
      rows.push(...statement.all(toJson(ids.slice(offset, offset + 500))) as SqlJobRow[]);
    }
    return rows.map(jobFromSql);
  }

  getActiveJobByDedupeKey(dedupeKey: string): EvolutionJobRecord | undefined {
    const row = this.db
      .prepare(
        `SELECT *
         FROM evolution_jobs
         WHERE dedupe_key = ?
           AND status IN ('queued', 'leased', 'failed')
         ORDER BY ${evolutionJobOrderSql()}
         LIMIT 1`
      )
      .get(dedupeKey) as SqlJobRow | undefined;
    return row ? jobFromSql(row) : undefined;
  }

  getJobByDedupeKey(dedupeKey: string): EvolutionJobRecord | undefined {
    const row = this.db
      .prepare(
        `SELECT * FROM evolution_jobs
         WHERE dedupe_key = ?
         ORDER BY created_at ASC, id ASC
         LIMIT 1`
      )
      .get(dedupeKey) as SqlJobRow | undefined;
    return row ? jobFromSql(row) : undefined;
  }

  retrievalEmbeddingOutcome(input: {
    target: string; user: string; hash: string; generation?: string; excludeId?: string;
    modelKey?: string; requestKey?: string; dimension?: number; version?: number;
    legacyContentHash?: string | null; legacyUnboundSince?: string; skipLocalLimits?: boolean;
  }) {
    // Older ordinary jobs can lack both hashes. Preserve an explicit dispatch
    // or block only for jobs created since this revision was saved. Skill
    // jobs still require an exact hash and external generation.
    return cachedStatement(this.db, `SELECT id, status, blocked_reason, updated_at,
        CASE WHEN blocked_reason='input_limit' AND json_extract(payload_json,'$.retrievalLocalLimit')=1
          THEN json_extract(payload_json,'$.retrievalModelKey') END AS local_limit_key
      FROM evolution_jobs
      WHERE target_memory_id=@target AND job_type='embedding' AND user_id=@user
        AND id IS NOT @excludeId AND blocked_reason IS NOT 'skill_covered'
        AND (json_extract(payload_json,'$.retrievalSourceHash')=@hash OR
             (json_extract(payload_json,'$.retrievalSourceHash') IS NULL AND (
              json_extract(payload_json,'$.contentHash')=@legacyContentHash OR
              (json_extract(payload_json,'$.contentHash') IS NULL AND created_at>=@legacyUnboundSince AND
               (blocked_reason IN ('embedding_dispatch','credit_uncertain','credit_reserved_exhausted','credit_risk','input_limit')
                OR last_error='CREDIT_BALANCE_RESERVED')))))
        AND json_extract(payload_json,'$.externalSkillGeneration') IS @generation
        AND (json_extract(payload_json,'$.retrievalVersion') IS NULL OR json_extract(payload_json,'$.retrievalVersion')=@version)
        AND CASE WHEN local_limit_key IS NOT NULL THEN @checkLocalLimits ELSE
          (json_extract(payload_json,'$.retrievalDimension') IS NULL OR json_extract(payload_json,'$.retrievalDimension')=@dimension)
          AND (json_extract(payload_json,'$.retrievalModelKey') IS NULL OR
               json_extract(payload_json,'$.retrievalModelKey') IS @modelKey OR
               json_extract(payload_json,'$.retrievalRequestKey')=@requestKey)
        END
      ORDER BY rowid DESC LIMIT 1`).get({
        target: input.target, user: input.user, hash: input.hash, generation: input.generation ?? null,
        excludeId: input.excludeId ?? null, modelKey: input.modelKey ?? null, requestKey: input.requestKey ?? null,
        dimension: input.dimension ?? null, version: input.version ?? null, checkLocalLimits: input.skipLocalLimits ? 0 : 1,
        legacyContentHash: input.legacyContentHash || null, legacyUnboundSince: input.legacyUnboundSince ?? null
      }) as { id: string; status: JobStatus; blocked_reason: string | null; updated_at: string; local_limit_key: string | null } | undefined;
  }

  // The newest job of a type for a memory, whatever its status; rebuilt jobs
  // copy the per-turn judgment flags from it.
  latestJobForTarget(targetMemoryId: string, jobType: JobType): EvolutionJobRecord | undefined {
    const row = this.db.prepare(
      `SELECT * FROM evolution_jobs
       WHERE target_memory_id = ? AND job_type = ?
       ORDER BY created_at DESC, rowid DESC
       LIMIT 1`
    ).get(targetMemoryId, jobType) as SqlJobRow | undefined;
    return row ? jobFromSql(row) : undefined;
  }

  getPendingJob(
    targetMemoryId: string,
    jobType: JobType,
    contentHash?: string,
    observationGeneration?: string,
    externalSkillGeneration?: string
  ): EvolutionJobRecord | undefined {
    const contentClause = contentHash
      ? "AND json_extract(payload_json, '$.contentHash') = ?"
      : "";
    const generationClause = observationGeneration ? "AND json_extract(payload_json, '$.observationGeneration') = ?" : "";
    const skillGenerationClause = externalSkillGeneration ? "AND json_extract(payload_json, '$.externalSkillGeneration') = ?" : "";
    const row = this.db
      .prepare(
        `SELECT *
         FROM evolution_jobs
         WHERE target_memory_id = ?
           AND job_type = ?
           AND status IN ('queued', 'leased')
           ${contentClause}
           ${generationClause}
           ${skillGenerationClause}
         ORDER BY ${evolutionJobOrderSql()}
         LIMIT 1`
      )
      .get(targetMemoryId, jobType, ...(contentHash ? [contentHash] : []), ...(observationGeneration ? [observationGeneration] : []),
        ...(externalSkillGeneration ? [externalSkillGeneration] : [])) as SqlJobRow | undefined;
    return row ? jobFromSql(row) : undefined;
  }

  /** Narrow upgrade candidates: exhausted legacy aborts for the current, retryable observation source. */
  listLegacyInterruptedObservationJobs(errorMessages: readonly string[], limit = 100): EvolutionJobRecord[] {
    if (!errorMessages.length || limit <= 0) return [];
    const rows = this.db.prepare(`SELECT jobs.* FROM evolution_jobs AS jobs
      JOIN memory_processing_state AS processing ON processing.memory_id = jobs.target_memory_id
      JOIN memories AS memory ON memory.id = jobs.target_memory_id
      WHERE jobs.job_type = 'observation_extract'
        AND jobs.status IN ('failed', 'dead_letter') AND jobs.failure_count >= jobs.max_attempts
        AND jobs.attempts > 0 AND jobs.last_error IN (${errorMessages.map(() => "?").join(", ")})
        AND processing.state = 'failed' AND processing.stage = 'summary' AND processing.retry_action = 'retry'
        AND (processing.active_job_id IS NULL OR processing.active_job_id = jobs.id)
        AND memory.status = 'activated' AND memory.deleted_at IS NULL AND memory.memory_layer = 'L1'
        AND json_extract(memory.properties_json, '$.internal_info.memory_kind') = 'observed_activity'
        AND json_extract(memory.properties_json, '$.internal_info.external_evidence.source') = 'computer_history'
        AND json_extract(memory.properties_json, '$.internal_info.observation_memory.schema_version') = 1
        AND json_extract(memory.properties_json, '$.internal_info.observation_memory.status') = 'pending'
        AND json_type(memory.properties_json, '$.internal_info.observation_memory.execution_interruption_recovery_v1') IS NULL
        AND json_extract(jobs.payload_json, '$.contentHash') = memory.content_hash
        AND json_type(jobs.payload_json, '$.observationGeneration') = 'text'
        AND json_extract(jobs.payload_json, '$.observationGeneration') = json_extract(memory.properties_json, '$.internal_info.observation_memory.generation')
        AND NOT EXISTS (SELECT 1 FROM evolution_jobs AS active
          WHERE active.target_memory_id = jobs.target_memory_id AND active.job_type = 'observation_extract'
            AND active.status IN ('queued', 'leased')
            AND json_extract(active.payload_json, '$.observationGeneration') = json_extract(jobs.payload_json, '$.observationGeneration'))
      ORDER BY jobs.updated_at DESC, jobs.id DESC LIMIT ?`).all(...errorMessages, Math.min(Math.floor(limit), 1000)) as SqlJobRow[];
    return rows.map(jobFromSql);
  }

  hasPendingJob(targetMemoryId: string, jobType: JobType, contentHash?: string): boolean {
    return Boolean(this.getPendingJob(targetMemoryId, jobType, contentHash));
  }

  hasEpisodeJob(episodeId: string, jobType: JobType, statuses: JobStatus[]): boolean {
    if (statuses.length === 0) return false;
    const placeholders = statuses.map(() => "?").join(", ");
    const row = this.db
      .prepare(
        `SELECT 1 AS found
         FROM evolution_jobs
         WHERE episode_id = ?
           AND job_type = ?
           AND status IN (${placeholders})
         LIMIT 1`
      )
      .get(episodeId, jobType, ...statuses) as { found: number } | undefined;
    return Boolean(row);
  }

  /** Legacy order without side effects, for stage-3 shadow comparison only. */
  previewQueuedJobs(input: {
    at: string; limit: number; targetMemoryIds?: readonly string[];
    priorityCohortOnly?: boolean; allowedJobTypes?: readonly string[]; excludedJobTypes?: readonly string[];
  }): EvolutionJobRecord[] {
    const eligibility = mainQueueEligibility(input.at, input);
    const rows = this.db.prepare(`SELECT *, ${evolutionJobPrioritySql()} AS queue_priority
      FROM evolution_jobs WHERE ${eligibility.sql} ORDER BY ${evolutionJobOrderSql()} LIMIT ?`)
      .all(...eligibility.params, input.limit) as Array<SqlJobRow & { queue_priority: number }>;
    return (input.priorityCohortOnly && rows[0]
      ? rows.filter((row) => row.queue_priority === rows[0]!.queue_priority) : rows).map(jobFromSql);
  }

  previewDueEmbeddingRetries(input: { now: number; limit: number; targetMemoryIds?: readonly string[] }): EmbeddingRetryRecord[] {
    if (input.limit <= 0) return [];
    const eligibility = retryQueueEligibility(input.now, input.targetMemoryIds);
    return (this.db.prepare(`SELECT q.* FROM embedding_retry_queue q LEFT JOIN memories m ON m.id = q.target_id
      WHERE ${eligibility.sql} ORDER BY ${embeddingRetryOrderSql()} LIMIT ?`)
      .all(...eligibility.params, input.limit) as SqlEmbeddingRetryRow[]).map(embeddingRetryFromSql);
  }

  /** Legacy ordering for resource admission, paged without acquiring a lease. */
  previewLegacyJobPage(input: QueueEligibilityOptions & {
    at: string; limit: number; offset?: number; excludedIds?: readonly string[];
  }): Array<{ job: EvolutionJobRecord; priority: number }> {
    if (input.limit <= 0) return [];
    const eligibility = mainQueueEligibility(input.at, input);
    const rows = this.db.prepare(`SELECT *, ${evolutionJobPrioritySql()} AS queue_priority
      FROM evolution_jobs WHERE ${eligibility.sql}
      ${input.excludedIds?.length ? "AND id NOT IN (SELECT value FROM json_each(?))" : ""}
      ORDER BY ${evolutionJobOrderSql()} LIMIT ? OFFSET ?`)
      .all(...eligibility.params, ...(input.excludedIds?.length ? [JSON.stringify(input.excludedIds)] : []),
        Math.min(200, Math.floor(input.limit)), Math.max(0, Math.floor(input.offset ?? 0))) as Array<SqlJobRow & { queue_priority: number }>;
    return rows.map(row => ({ job: jobFromSql(row), priority: row.queue_priority }));
  }

  previewLegacyRetryPage(input: { now: number; limit: number; offset?: number; targetMemoryIds?: readonly string[]; excludedIds?: readonly string[] }): EmbeddingRetryRecord[] {
    if (input.limit <= 0) return [];
    const eligibility = retryQueueEligibility(input.now, input.targetMemoryIds);
    return (this.db.prepare(`SELECT q.* FROM embedding_retry_queue q LEFT JOIN memories m ON m.id = q.target_id
      WHERE ${eligibility.sql}
      ${input.excludedIds?.length ? "AND q.id NOT IN (SELECT value FROM json_each(?))" : ""}
      ORDER BY ${embeddingRetryOrderSql()} LIMIT ? OFFSET ?`)
      .all(...eligibility.params, ...(input.excludedIds?.length ? [JSON.stringify(input.excludedIds)] : []),
        Math.min(200, Math.floor(input.limit)), Math.max(0, Math.floor(input.offset ?? 0))) as SqlEmbeddingRetryRow[]).map(embeddingRetryFromSql);
  }

  episodesWithJob(episodeIds: readonly string[], jobType: JobType, statuses: JobStatus[]): Set<string> {
    if (episodeIds.length === 0 || statuses.length === 0) return new Set();
    return new Set((this.db.prepare(
      `SELECT DISTINCT episode_id FROM evolution_jobs
       WHERE episode_id IN (SELECT CAST(value AS TEXT) FROM json_each(?))
       AND job_type = ? AND status IN (SELECT CAST(value AS TEXT) FROM json_each(?))`
    ).all(toJson(episodeIds), jobType, toJson(statuses)) as Array<{ episode_id: string }>).map((row) => row.episode_id));
  }

  leaseQueuedJobs(
    limit = 10,
    leaseSeconds = 60,
    targetMemoryIds?: readonly string[],
    priorityCohortOnly = false,
    allowedJobTypes?: readonly string[],
    excludedJobTypes?: readonly string[],
    owner = this.leaseOwner
  ): EvolutionJobRecord[] {
    if (targetMemoryIds?.length === 0 || allowedJobTypes?.length === 0) {
      return [];
    }
    const at = nowIso();
    const leaseUntil = new Date(Date.now() + leaseSeconds * 1000).toISOString();
    const eligibility = mainQueueEligibility(at, { targetMemoryIds, allowedJobTypes, excludedJobTypes });
    const transaction = this.db.transaction(() => {
      const candidates = this.db.prepare(`SELECT *, ${evolutionJobPrioritySql()} AS queue_priority
        FROM evolution_jobs WHERE ${eligibility.sql} ORDER BY ${evolutionJobOrderSql()} LIMIT ?`)
        .all(...eligibility.params, limit) as Array<SqlJobRow & { queue_priority: number }>;
      const queuePriority = candidates[0]?.queue_priority;
      const rows = priorityCohortOnly && queuePriority !== undefined
        ? candidates.filter((row) => row.queue_priority === queuePriority)
        : candidates;

      const claimed: EvolutionJobRecord[] = [];
      for (const row of rows) {
        const token = newId("lease");
        const recovered = row.status === "leased" ? 1 : 0;
        this.db
          .prepare(
            `UPDATE evolution_jobs
             SET status = 'leased',
                 attempts = attempts + 1 - ?,
                 leased_until = ?,
                 lease_owner = ?, lease_token = ?,
                 lease_count = lease_count + 1,
                 lease_recovery_count = lease_recovery_count + ?,
                 available_at = NULL,
                 updated_at = ?
             WHERE id = ?`
          )
          .run(recovered, leaseUntil, owner, token, recovered, at, row.id);
        claimed.push(this.getJob(row.id)!);
      }
      return claimed;
    });
    return transaction();
  }

  /** Claim the specific WRR-selected candidate; never substitute a legacy head. */
  claimQueuedJob(id: string, input: QueueEligibilityOptions & {
    at?: string; leaseSeconds?: number; owner?: string;
  } = {}): EvolutionJobRecord | undefined {
    const at = input.at ?? nowIso();
    const leaseUntil = new Date(Date.parse(at) + (input.leaseSeconds ?? 60) * 1000).toISOString();
    const eligibility = mainQueueEligibility(at, input);
    return this.db.transaction(() => {
      const row = cachedStatement(this.db, `UPDATE evolution_jobs SET
          attempts = attempts + CASE WHEN status = 'leased' THEN 0 ELSE 1 END,
          lease_recovery_count = lease_recovery_count + CASE WHEN status = 'leased' THEN 1 ELSE 0 END,
          status = 'leased', leased_until = ?, lease_owner = ?, lease_token = ?,
          lease_count = lease_count + 1, available_at = NULL, updated_at = ?
        WHERE id = ? AND (${eligibility.sql}) RETURNING *`)
        .get(leaseUntil, input.owner ?? this.leaseOwner, newId("lease"), at, id, ...eligibility.params) as SqlJobRow | undefined;
      return row ? jobFromSql(row) : undefined;
    })();
  }

  /** A missing claim is reserved for unowned legacy/admin rows only. */
  private jobClaimWhere(claim: EvolutionJobRecord | undefined, at: string): { sql: string; params: SqlValue[] } {
    return claim ? {
      sql: "status = 'leased' AND lease_owner = ? AND lease_token = ? AND leased_until > ?",
      params: [claim.leaseOwner ?? "", claim.leaseToken ?? "", at]
    } : { sql: "status IN ('queued', 'leased') AND lease_owner IS NULL AND lease_token IS NULL", params: [] };
  }

  isJobLeaseHeld(job: EvolutionJobRecord, at = nowIso()): boolean {
    if (!job.leaseOwner || !job.leaseToken) return false;
    const claim = this.jobClaimWhere(job, at);
    return Boolean(cachedStatement(this.db, `SELECT 1 FROM evolution_jobs WHERE id = ? AND ${claim.sql}`)
      .get(job.id, ...claim.params));
  }

  renewJobLease(job: EvolutionJobRecord, leaseSeconds = 60, at = nowIso()): EvolutionJobRecord | undefined {
    if (!job.leaseOwner || !job.leaseToken) return undefined;
    const claim = this.jobClaimWhere(job, at);
    const until = new Date(Date.parse(at) + Math.max(1, leaseSeconds) * 1000).toISOString();
    const result = this.db.prepare(`UPDATE evolution_jobs SET leased_until = MAX(leased_until, ?), updated_at = ?
      WHERE id = ? AND ${claim.sql}`).run(until, at, job.id, ...claim.params);
    return result.changes > 0 ? this.getJob(job.id) : undefined;
  }

  completeJob(id: string, at = nowIso(), claim?: EvolutionJobRecord): EvolutionJobRecord | undefined {
    const where = this.jobClaimWhere(claim, at);
    const result = cachedStatement(this.db, `UPDATE evolution_jobs SET status = 'succeeded',
      payload_json = json_remove(payload_json, '$.modelSteps', '$.fieldDispatch'),
      leased_until = NULL, lease_owner = NULL, lease_token = NULL,
      available_at = NULL, blocked_reason = NULL, updated_at = ?
      WHERE id = ? AND ${where.sql}`).run(at, id, ...where.params);
    return result.changes > 0 ? this.getJob(id) : undefined;
  }

  /**
   * Puts a failed job this run still holds back in the queue to run after `runAfter`. A refunded
   * attempt means the run did not count as a failure (waiting for a configuration fix);
   * `minMaxAttempts` raises the failure limit. Returns undefined when the run lost its lease.
   */
  rescheduleFailedJob(id: string, input: {
    runAfter: string;
    error: string;
    refundAttempt?: boolean;
    minMaxAttempts?: number;
    at?: string;
  }, claim?: EvolutionJobRecord): EvolutionJobRecord | undefined {
    const at = input.at ?? nowIso();
    const where = this.jobClaimWhere(claim, at);
    const result = this.db.prepare(`UPDATE evolution_jobs SET status = 'queued', leased_until = NULL,
      lease_owner = NULL, lease_token = NULL, available_at = ?, blocked_reason = NULL, last_error = ?,
      failure_count = failure_count + CASE WHEN ? THEN 0 ELSE 1 END,
      attempts = CASE WHEN ? THEN MAX(0, attempts - 1) ELSE attempts END,
      max_attempts = MAX(max_attempts, ?), updated_at = ?,
      payload_json = json_set(payload_json, '$.runAfter', ?)
      WHERE id = ? AND ${where.sql}`).run(
      input.runAfter, input.error, input.refundAttempt ? 1 : 0, input.refundAttempt ? 1 : 0,
      input.minMaxAttempts ?? 0, at, input.runAfter, id, ...where.params
    );
    return result.changes > 0 ? this.getJob(id) : undefined;
  }

  pauseForCredits(id: string, at = nowIso(), claim?: EvolutionJobRecord): EvolutionJobRecord | undefined {
    const where = this.jobClaimWhere(claim, at);
    const runAfter = "9999-12-31T00:00:00.000Z";
    const result = this.db.prepare(`UPDATE evolution_jobs SET status = 'queued',
      leased_until = NULL, lease_owner = NULL, lease_token = NULL, available_at = ?, blocked_reason = 'credits',
      attempts = MAX(0, attempts - 1), last_error = 'PAUSED_CREDIT', updated_at = ?,
      payload_json = json_set(payload_json, '$.creditState', 'PAUSED_CREDIT', '$.runAfter', ?)
      WHERE id = ? AND status = 'leased' AND ${where.sql}`).run(runAfter, at, runAfter, id, ...where.params);
    return result.changes ? this.getJob(id) : undefined;
  }

  creditPausedJobs(limit = 100, afterId = ""): EvolutionJobRecord[] {
    return (this.db.prepare(`SELECT * FROM evolution_jobs WHERE status = 'queued'
      AND json_extract(payload_json, '$.creditState') = 'PAUSED_CREDIT' AND id > ?
      ORDER BY id LIMIT ?`).all(afterId, limit) as SqlJobRow[]).map(jobFromSql);
  }

  resumeCreditJob(id: string, at = nowIso()): EvolutionJobRecord | undefined {
    return this.db.transaction(() => {
      const result = this.db.prepare(`UPDATE evolution_jobs SET last_error = NULL, updated_at = ?,
        blocked_reason = NULL, available_at = NULL,
        payload_json = json_remove(payload_json, '$.creditState', '$.runAfter')
        WHERE id = ? AND status = 'queued' AND json_extract(payload_json, '$.creditState') = 'PAUSED_CREDIT'`).run(at, id);
      if (!result.changes) return undefined;
      const ready = this.getJob(id);
      // Older builds marked even confirmed credit refusals unknown. Only release
      // the matching dispatch while consuming its persisted PAUSED_CREDIT proof.
      if (ready?.jobType === "project_environment_profile" && ready.payload.mode === "l3_field" &&
          typeof ready.payload.unitKey === "string") {
        this.db.prepare(`UPDATE field_profile SET state='queued', pending=NULL
          WHERE job=? AND unit=? AND revision=? AND state IN ('failed','unknown')`)
          .run(id, ready.payload.unitKey, ready.payload.revision ?? 0);
      }
      return ready;
    }).immediate();
  }

  // A paid embedding job sends one HTTP batch at a time. A lease recovery
  // preserves this block. A response checkpoint or a classified rejection
  // replaces it in the same write as the outcome.
  markEmbeddingDispatch(job: EvolutionJobRecord, at: string, retrieval?: Record<string, unknown>): void {
    const where = this.jobClaimWhere(job, at);
    const result = cachedStatement(this.db, `UPDATE evolution_jobs SET blocked_reason='embedding_dispatch', updated_at=?
      ${retrieval ? ", payload_json=json_patch(payload_json, ?)" : ""}
      WHERE id=? AND job_type IN ('embedding','user_memory_embedding') AND blocked_reason IS NULL AND ${where.sql}`)
      .run(at, ...(retrieval ? [toJson(retrieval)] : []), job.id, ...where.params);
    if (!result.changes) throw new Error("CREDIT_CALL_UNCERTAIN");
  }

  updateLeasedVectorRequest(job: EvolutionJobRecord, at: string, retrieval: Record<string, unknown>): void {
    const where = this.jobClaimWhere(job, at);
    const result = cachedStatement(this.db, `UPDATE evolution_jobs SET payload_json=json_patch(payload_json, ?)
      WHERE id=? AND job_type='embedding' AND ${where.sql}`).run(toJson(retrieval), job.id, ...where.params);
    if (!result.changes) throw new JobLeaseLostError(job.id);
  }

  saveModelStep(id: string, key: string, value: unknown, at = nowIso(), claim?: EvolutionJobRecord): void {
    if (!/^[a-f0-9]{64}_[0-9]+$/.test(key)) throw new Error("Invalid model step key");
    const where = this.jobClaimWhere(claim, at);
    const result = this.db.prepare(`UPDATE evolution_jobs SET updated_at = ?,
      blocked_reason = NULLIF(blocked_reason, 'embedding_dispatch'),
      payload_json = json_set(payload_json, ?, json(?)) WHERE id = ? AND status = 'leased' AND ${where.sql}`)
      .run(at, `$.modelSteps.${key}`, toJson(value), id, ...where.params);
    if (result.changes !== 1) throw new Error("Model step lost its job lease");
  }

  // Dependency waits carry no deadline. A source update or startup reconciliation
  // is responsible for making the current generation eligible again.
  setObservationDependency(id: string, reason: "dependency" | "dependency_failed" | null, at: string): void {
    this.db.prepare(`UPDATE evolution_jobs SET blocked_reason=?, updated_at=?
      WHERE id=? AND job_type='observation_extract' AND status IN ('queued','failed')
        AND (blocked_reason IS NULL OR blocked_reason IN ('dependency','dependency_failed'))
        AND blocked_reason IS NOT ?`).run(reason, at, id, reason);
  }

  refreshObservationGeneration(id: string, previous: string, generation: string, dedupeKey: string, at: string): boolean {
    const changed = this.db.prepare(`UPDATE evolution_jobs SET dedupe_key=?, updated_at=?,
        payload_json=json_set(payload_json, '$.observationGeneration', ?)
      WHERE id=? AND job_type='observation_extract' AND status IN ('queued','failed')
        AND json_extract(payload_json, '$.observationGeneration')=?`).run(dedupeKey, at, generation, id, previous);
    return changed.changes === 1;
  }

  supersedeObservation(id: string, at: string): void {
    this.db.prepare(`UPDATE evolution_jobs SET status='dead_letter', blocked_reason='superseded', updated_at=?
      WHERE id=? AND job_type='observation_extract' AND status IN ('queued','failed')`).run(at, id);
  }

  supersedeObservations(memoryId: string, keepId: string, at: string): void {
    this.db.prepare(`UPDATE evolution_jobs SET status='dead_letter', blocked_reason='superseded', updated_at=?
      WHERE target_memory_id=? AND job_type='observation_extract' AND status IN ('queued','failed') AND id IS NOT ?`)
      .run(at, memoryId, keepId);
  }

  /** Release a claim and refund its attempt without changing prior failure history. */
  deferProcessingJob(id: string, runAfter: string | null, at = nowIso(), claim?: EvolutionJobRecord): EvolutionJobRecord | undefined {
    const where = this.jobClaimWhere(claim, at);
    const result = this.db.prepare(`UPDATE evolution_jobs SET status = 'queued', leased_until = NULL,
      lease_owner = NULL, lease_token = NULL, available_at = ?, blocked_reason = ?,
      attempts = MAX(0, attempts - 1), updated_at = ?,
      payload_json = CASE WHEN ? IS NULL THEN json_remove(payload_json, '$.runAfter') ELSE json_set(payload_json, '$.runAfter', ?) END
      WHERE id = ? AND ${where.sql}`).run(runAfter, runAfter === null ? "dependency" : null, at, runAfter, runAfter, id, ...where.params);
    return result.changes > 0 ? this.getJob(id) : undefined;
  }

  releaseClaimedJobs(jobs: readonly EvolutionJobRecord[], at = nowIso()): Array<{ before: EvolutionJobRecord; after: EvolutionJobRecord }> {
    return this.db.transaction(() => {
      const result: Array<{ before: EvolutionJobRecord; after: EvolutionJobRecord }> = [];
      for (const job of jobs) {
        if (!this.isJobLeaseHeld(job, at)) continue;
        const before = this.getJob(job.id)!;
        const where = this.jobClaimWhere(job, at);
        const changed = this.db.prepare(`UPDATE evolution_jobs SET status = 'queued',
          leased_until = NULL, lease_owner = NULL, lease_token = NULL,
          attempts = MAX(0, attempts - 1), updated_at = ?
          WHERE id = ? AND ${where.sql}`).run(at, job.id, ...where.params);
        if (changed.changes > 0) result.push({ before, after: this.getJob(job.id)! });
      }
      return result;
    })();
  }

  /** A replacement can itself have terminated without ever saving a selection.
   * Restrict the indexed search to jobs inserted after this one, including ties in created_at. */
  hasLaterAssignment(job: EvolutionJobRecord): boolean {
    return Boolean(this.db.prepare(`SELECT 1 FROM evolution_jobs
      WHERE target_memory_id IS NULL AND job_type='episode_assignment'
        AND rowid > (SELECT rowid FROM evolution_jobs WHERE id=?) AND session_id=?
        AND json_extract(payload_json,'$.rawTurnId')=? AND json_extract(payload_json,'$.generation')=?
      LIMIT 1`).get(job.id, job.sessionId, job.payload.rawTurnId, job.payload.generation));
  }

  setConfirmationBlocked(rawId: string, generation: string, blocked: boolean, at: string): void {
    this.db.prepare(`UPDATE evolution_jobs SET blocked_reason=?, updated_at=?
      WHERE job_type='episode_finalize' AND dedupe_key=? AND status='queued'
        AND blocked_reason IS ?`).run(blocked ? "dependency_failed" : null, at,
        `episode_finalize:${rawId}:${generation}`, blocked ? null : "dependency_failed");
  }

  requeueFailedEpisodeAssignments(at = nowIso(), rawTurnId?: string): Array<{ before: EvolutionJobRecord; after: EvolutionJobRecord }> {
    return this.db.transaction(() => {
      const rows = this.db.prepare(`SELECT * FROM evolution_jobs j WHERE job_type IN ('episode_assignment','episode_finalize')
        AND status IN ('failed','dead_letter')
        AND COALESCE(blocked_reason,'') NOT IN ('credit_uncertain','configuration','input_limit','credit_reserved_exhausted','credit_risk')
        ${rawTurnId ? "AND json_extract(payload_json, '$.rawTurnId') = ?" : "AND status='dead_letter'"}
        AND EXISTS (SELECT 1 FROM raw_turns r WHERE r.id=json_extract(j.payload_json,'$.rawTurnId')
          AND r.deleted_at IS NULL AND r.redacted_at IS NULL
          AND json_extract(r.message_payload_json,'$.episode_assignment.status') <> 'assigned'
          AND json_extract(r.message_payload_json,'$.episode_assignment.generation') = json_extract(j.payload_json,'$.generation'))`)
        .all(...(rawTurnId ? [rawTurnId] : [])) as SqlJobRow[];
      return rows.filter(row => !creditFailure(row.blocked_reason, row.last_error)).map(row => {
        const rawId = jobFromSql(row).payload.rawTurnId;
        this.db.prepare(`UPDATE raw_turns SET message_payload_json=json_set(message_payload_json,'$.episode_assignment.status',
          CASE WHEN json_extract(message_payload_json,'$.episode_assignment.selection') IS NULL THEN 'pending' ELSE 'selected' END)
          WHERE id=? AND json_extract(message_payload_json,'$.episode_assignment.status')='failed'`).run(rawId);
        this.db.prepare("UPDATE evolution_jobs SET status='queued',attempts=0,failure_count=0,leased_until=NULL,lease_owner=NULL,lease_token=NULL,available_at=NULL,blocked_reason=NULL,last_error=NULL,updated_at=?,payload_json=json_remove(payload_json,'$.runAfter') WHERE id=?").run(at,row.id);
        return { before: jobFromSql(row), after: this.getJob(row.id)! };
      });
    })();
  }

  requeueFailedJobs(
    limit = 100,
    at = nowIso(),
    targetMemoryIds?: readonly string[]
  ): Array<{ before: EvolutionJobRecord; after: EvolutionJobRecord }> {
    if (targetMemoryIds?.length === 0) {
      return [];
    }
    const targetFilter = targetMemoryIds
      ? `AND target_memory_id IN (${targetMemoryIds.map(() => "?").join(", ")})`
      : "";
    const transaction = this.db.transaction(() => {
      const rows = this.db
        .prepare(
          `SELECT *
           FROM evolution_jobs
           WHERE status = 'failed'
             AND failure_count < max_attempts
             AND (blocked_reason IS NULL OR blocked_reason NOT IN ('configuration','dependency','dependency_failed'))
             AND (available_at IS NULL OR available_at <= ?)
             ${targetFilter}
           ORDER BY ${evolutionJobOrderSql()}
           LIMIT ?`
        )
        .all(at, ...(targetMemoryIds ?? []), limit) as SqlJobRow[];

      for (const row of rows) {
        this.db
          .prepare(
            `UPDATE evolution_jobs
             SET status = 'queued',
                 leased_until = NULL,
                 lease_owner = NULL, lease_token = NULL,
                 updated_at = ?
             WHERE id = ?`
          )
          .run(at, row.id);
      }

      return rows.map((row) => ({
        before: jobFromSql(row),
        after: jobFromSql({
          ...row,
          status: "queued",
          leased_until: null,
          updated_at: at
        })
      }));
    });
    return transaction();
  }

  requeueLeasedJobsAfterRestart(
    at = nowIso(),
    activeCaptureIds: readonly string[] = []
  ): Array<{ before: EvolutionJobRecord; after: EvolutionJobRecord }> {
    return this.requeueLeasedJobsWhere(
      `status = 'leased' AND (leased_until IS NULL OR leased_until <= ?)
        ${activeCaptureIds.length ? `AND id NOT IN (${activeCaptureIds.map(() => "?").join(", ")})` : ""}`, [at, ...activeCaptureIds], at
    );
  }

  resumeConfigurationBlockedJobs(at = nowIso(), ids?: readonly string[]): Array<{ before: EvolutionJobRecord; after: EvolutionJobRecord }> {
    if (ids?.length === 0) return [];
    return this.db.transaction(() => {
      const filter = ids ? ` AND id IN (${ids.map(() => "?").join(", ")})` : "";
      const rows = this.db.prepare(`SELECT * FROM evolution_jobs
        WHERE status = 'failed' AND blocked_reason = 'configuration'${filter}`).all(...(ids ?? [])) as SqlJobRow[];
      return rows.map((row) => {
        this.db.prepare(`UPDATE evolution_jobs SET status = 'queued', available_at = ?,
          blocked_reason = NULL, updated_at = ? WHERE id = ?`).run(at, at, row.id);
        return { before: jobFromSql(row), after: this.getJob(row.id)! };
      });
    })();
  }

  requeueUnstartedLeasedJobs(
    ids: readonly string[],
    at = nowIso()
  ): Array<{ before: EvolutionJobRecord; after: EvolutionJobRecord }> {
    if (ids.length === 0) {
      return [];
    }
    return this.requeueLeasedJobsWhere(
      `status = 'leased' AND lease_owner IS NULL AND lease_token IS NULL AND id IN (${ids.map(() => "?").join(", ")})`,
      [...ids],
      at,
      false
    );
  }

  requeueExpiredLeasedJobsExcept(
    excludedJobTypes: readonly string[],
    at = nowIso()
  ): Array<{ before: EvolutionJobRecord; after: EvolutionJobRecord }> {
    const excludeFilter = excludedJobTypes.length > 0
      ? `AND job_type NOT IN (${excludedJobTypes.map(() => "?").join(", ")})`
      : "";
    return this.requeueLeasedJobsWhere(
      `status = 'leased'
         AND leased_until IS NOT NULL
         AND leased_until <= ?
         ${excludeFilter}`,
      [at, ...excludedJobTypes],
      at
    );
  }

  private requeueLeasedJobsWhere(
    whereSql: string,
    params: readonly unknown[],
    at: string,
    recovery = true
  ): Array<{ before: EvolutionJobRecord; after: EvolutionJobRecord }> {
    const transaction = this.db.transaction(() => {
      const rows = this.db
        .prepare(
          `SELECT *
           FROM evolution_jobs
           WHERE ${whereSql}
           ORDER BY ${evolutionJobOrderSql()}`
        )
        .all(...params) as SqlJobRow[];

      for (const row of rows) {
        this.db
          .prepare(
            `UPDATE evolution_jobs
             SET status = 'queued',
                 attempts = MAX(0, attempts - 1),
                 leased_until = NULL,
                 lease_owner = NULL, lease_token = NULL,
                 lease_recovery_count = lease_recovery_count + ?,
                 updated_at = ?
             WHERE id = ?`
          )
          .run(recovery ? 1 : 0, at, row.id);
      }

      return rows.map((row) => ({
        before: jobFromSql(row),
        after: this.getJob(row.id)!
      }));
    });
    return transaction();
  }

  failJob(
    id: string,
    error: string,
    at = nowIso(),
    forceDeadLetter = false,
    claim?: EvolutionJobRecord,
    options: { availableAt?: string | null; blockedReason?: string | null; countFailure?: boolean;
      localInputBinding?: Record<string, unknown> } = {}
  ): EvolutionJobRecord | undefined {
    const where = this.jobClaimWhere(claim, at);
    return this.db.transaction(() => {
      const row = this.db
        .prepare(`SELECT * FROM evolution_jobs WHERE id = ? AND ${where.sql}`)
        .get(id, ...where.params) as SqlJobRow | undefined;
      if (!row) return undefined;
      if (row.status === "dead_letter") return jobFromSql(row);
      const failures = row.failure_count + (options.countFailure === false ? 0 : 1);
      const status: JobStatus = forceDeadLetter || failures >= row.max_attempts
        ? "dead_letter"
        : "failed";
      this.db
        .prepare(
          `UPDATE evolution_jobs
           SET status = ?,
               leased_until = NULL, lease_owner = NULL, lease_token = NULL,
               failure_count = ?, attempts = MAX(0, attempts - ?),
               available_at = ?, blocked_reason = ?,
               last_error = ?,
               ${options.localInputBinding ? "payload_json = json_patch(payload_json, ?)," : ""}
               updated_at = ?
           WHERE id = ? AND ${where.sql}`
        )
        .run(status, failures, options.countFailure === false ? 1 : 0,
          options.availableAt ?? null, options.blockedReason ?? null, error,
          ...(options.localInputBinding ? [toJson(options.localInputBinding)] : []), at, id, ...where.params);
      if (status === "dead_letter" && row.job_type === "l3_world_model_update") {
        const payload = parseJson<Record<string, unknown>>(row.payload_json, {});
        const batchId = typeof payload.batchId === "string" ? payload.batchId : undefined;
        const targetField = typeof payload.targetField === "string" ? payload.targetField : undefined;
        if (batchId && isL3WorldModelTargetField(targetField)) {
          this.db.prepare(
            `UPDATE l3_world_model_batch_targets
             SET status = 'dead_letter', no_change = 0, applied_at = NULL, updated_at = ?
             WHERE batch_id = ? AND target_field = ? AND status = 'queued'`
          ).run(at, batchId, targetField);
          updateL3WorldModelBatchTerminalOutcome(this.db, batchId, at);
        }
      }
      if (status === "dead_letter" && row.job_type === "l3_unit_update") {
        const payload = parseJson<Record<string, unknown>>(row.payload_json, {});
        if (typeof payload.batchId === "string") {
          this.db.prepare(
            `UPDATE l3_unit_batches SET status = 'failed', updated_at = ? WHERE id = ? AND status = 'queued'`
          ).run(at, payload.batchId);
        }
      }
      if (status === "dead_letter" && row.job_type === "project_environment_profile") {
        const payload = parseJson<Record<string, unknown>>(row.payload_json, {});
        const userId = typeof payload.userId === "string" ? payload.userId : undefined;
        const projectId = typeof payload.projectId === "string" ? payload.projectId : undefined;
        const scanId = typeof payload.scanId === "string" ? payload.scanId : undefined;
        if (userId && projectId && scanId) {
          this.db.prepare(
            `UPDATE l3_world_model_project_environment_state
             SET status = 'failed', last_error = ?, updated_at = ?
            WHERE user_id = ? AND project_id = ? AND current_scan_id = ?`
          ).run(error, at, userId, projectId, scanId);
        }
      }
      return this.getJob(id);
    })();
  }

  enqueueEmbeddingRetry(input: {
    id?: string;
    targetKind: EmbeddingRetryTargetKind;
    targetId: string;
    vectorField: EmbeddingRetryVectorField;
    sourceText: string;
    embedRole?: "document" | "query";
    maxAttempts?: number;
    now?: number;
  }): EmbeddingRetryRecord {
    const now = input.now ?? Date.now();
    const unchangedActive = `(embedding_retry_queue.source_text = excluded.source_text
      AND embedding_retry_queue.embed_role = excluded.embed_role
      AND embedding_retry_queue.status IN ('pending', 'in_progress'))`;
    const unchangedPending = `(${unchangedActive} AND embedding_retry_queue.status = 'pending')`;
    this.db
      .prepare(
        `INSERT INTO embedding_retry_queue (
          id, target_kind, target_id, vector_field, source_text, embed_role,
          status, attempts, max_attempts, next_attempt_at, claimed_by, lease_until,
          last_error, created_at, updated_at
        ) VALUES (
          @id, @targetKind, @targetId, @vectorField, @sourceText, @embedRole,
          'pending', 0, @maxAttempts, @now, NULL, NULL,
          NULL, @now, @now
        )
        ON CONFLICT(target_kind, target_id, vector_field) DO UPDATE SET
          model_steps_json = CASE
            WHEN embedding_retry_queue.source_text = excluded.source_text
              AND embedding_retry_queue.embed_role = excluded.embed_role THEN embedding_retry_queue.model_steps_json
            ELSE '{}'
          END,
          source_text = excluded.source_text,
          embed_role = excluded.embed_role,
          status = CASE WHEN ${unchangedPending} THEN embedding_retry_queue.status ELSE 'pending' END,
          attempts = CASE WHEN ${unchangedActive} THEN embedding_retry_queue.attempts ELSE 0 END,
          max_attempts = excluded.max_attempts,
          next_attempt_at = CASE WHEN ${unchangedActive} THEN embedding_retry_queue.next_attempt_at ELSE excluded.next_attempt_at END,
          claimed_by = NULL,
          lease_until = NULL,
          lease_token = NULL,
          blocked_reason = CASE WHEN ${unchangedActive} THEN embedding_retry_queue.blocked_reason ELSE NULL END,
          last_error = CASE WHEN ${unchangedActive} THEN embedding_retry_queue.last_error ELSE NULL END,
          updated_at = excluded.updated_at
        WHERE NOT (embedding_retry_queue.status = 'failed'
          AND COALESCE(embedding_retry_queue.blocked_reason,'') IN ('credit_uncertain','input_limit','credit_reserved_exhausted','credit_risk')
          AND embedding_retry_queue.source_text = excluded.source_text
          AND embedding_retry_queue.embed_role = excluded.embed_role)
          AND NOT (${unchangedActive}
          AND embedding_retry_queue.status = 'in_progress'
          AND embedding_retry_queue.claimed_by IS NOT NULL
          AND embedding_retry_queue.lease_until IS NOT NULL
          AND embedding_retry_queue.lease_until > excluded.next_attempt_at)`
      )
      .run({
        id: input.id ?? newId("embed_retry"),
        targetKind: input.targetKind,
        targetId: input.targetId,
        vectorField: input.vectorField,
        sourceText: input.sourceText || "(empty)",
        embedRole: input.embedRole ?? "document",
        maxAttempts: input.maxAttempts ?? 6,
        now
      });
    const record = this.getEmbeddingRetryByTarget(input.targetKind, input.targetId, input.vectorField);
    if (!record) {
      throw new Error(`embedding retry was not persisted: ${input.targetKind}:${input.targetId}`);
    }
    this.scheduling.refreshOne("embedding_retry", record.id);
    return this.getEmbeddingRetry(record.id)!;
  }

  getEmbeddingRetry(id: string): EmbeddingRetryRecord | undefined {
    const row = this.db
      .prepare(`SELECT * FROM embedding_retry_queue WHERE id = ?`)
      .get(id) as SqlEmbeddingRetryRow | undefined;
    return row ? embeddingRetryFromSql(row) : undefined;
  }

  getEmbeddingRetries(ids: readonly string[]): EmbeddingRetryRecord[] {
    if (ids.length === 0) return [];
    const statement = this.db.prepare(`
      SELECT * FROM embedding_retry_queue
      WHERE id IN (SELECT CAST(value AS TEXT) FROM json_each(?))
    `);
    const rows: SqlEmbeddingRetryRow[] = [];
    for (let offset = 0; offset < ids.length; offset += 500) {
      rows.push(...statement.all(toJson(ids.slice(offset, offset + 500))) as SqlEmbeddingRetryRow[]);
    }
    return rows.map(embeddingRetryFromSql);
  }

  // Called in the same immediate transaction as the winning lease check.
  // Keep the existing covered-row marker understood by maintenance and older readers.
  coverPendingVectorRetry(id: string, now: number): boolean {
    return cachedStatement(this.db, `UPDATE embedding_retry_queue
      SET status='failed', blocked_reason='skill_covered', updated_at=?
      WHERE id=? AND status='pending' AND attempts=0 AND blocked_reason IS NULL
        AND model_steps_json='{}' AND next_attempt_at<=?`).run(now, id, now).changes === 1;
  }

  // A BYOK batch has no paid checkpoint. Identify its active owner without
  // turning normal batched rows into individually checkpointed calls.
  markVectorBatch(id: string, claim: { workerId: string; leaseToken: string; leaseUntil: number }, now: number): void {
    const result = cachedStatement(this.db, `UPDATE embedding_retry_queue SET blocked_reason='skill_batch'
      WHERE id=? AND status='in_progress' AND blocked_reason IS NOT 'embedding_dispatch'
        AND claimed_by=? AND lease_token=? AND lease_until=? AND lease_until>?`)
      .run(id, claim.workerId, claim.leaseToken, claim.leaseUntil, now);
    if (!result.changes) throw new JobLeaseLostError(id);
  }

  markEmbeddingRetryDispatch(id: string, claim: { workerId: string; leaseUntil: number; leaseToken: string },
    now: number, skillKey?: string): void {
    const result = cachedStatement(this.db, `UPDATE embedding_retry_queue SET blocked_reason='embedding_dispatch', updated_at=?
      ${skillKey ? ", model_steps_json=json_set(model_steps_json, '$.skillRetryKey', ?)" : ""}
      WHERE id=? AND (blocked_reason IS NULL OR blocked_reason='skill_batch') AND status='in_progress' AND claimed_by=? AND lease_until=? AND lease_token=? AND lease_until>?`)
      .run(now, ...(skillKey ? [skillKey] : []), id, claim.workerId, claim.leaseUntil, claim.leaseToken, now);
    if (!result.changes) throw new Error("CREDIT_CALL_UNCERTAIN");
  }

  saveEmbeddingRetryModelStep(id: string, claim: { workerId: string; leaseUntil: number; leaseToken: string }, key: string, value: unknown, now: number): void {
    if (!/^[a-f0-9]{64}_[0-9]+$/.test(key)) throw new Error("Invalid model step key");
    const result = this.db.prepare(`UPDATE embedding_retry_queue SET updated_at=?,
      blocked_reason = NULLIF(blocked_reason, 'embedding_dispatch'),
      model_steps_json=json_set(model_steps_json, ?, json(?))
      WHERE id=? AND status='in_progress' AND claimed_by=? AND lease_until=? AND lease_token=? AND lease_until>?`)
      .run(now, `$.${key}`, toJson(value), id, claim.workerId, claim.leaseUntil, claim.leaseToken, now);
    if (result.changes !== 1) throw new Error("Model step lost its embedding retry lease");
  }

  getEmbeddingRetryModelSteps(id: string): Record<string, unknown> | undefined {
    const row = this.db.prepare("SELECT model_steps_json FROM embedding_retry_queue WHERE id=?")
      .get(id) as { model_steps_json: string } | undefined;
    return row && row.model_steps_json !== "{}" ? parseJson<Record<string, unknown>>(row.model_steps_json, {}) : undefined;
  }

  getEmbeddingRetryByTarget(
    targetKind: EmbeddingRetryTargetKind,
    targetId: string,
    vectorField: EmbeddingRetryVectorField
  ): EmbeddingRetryRecord | undefined {
    const row = this.db
      .prepare(
        `SELECT *
         FROM embedding_retry_queue
         WHERE target_kind = ?
           AND target_id = ?
           AND vector_field = ?`
      )
      .get(targetKind, targetId, vectorField) as SqlEmbeddingRetryRow | undefined;
    return row ? embeddingRetryFromSql(row) : undefined;
  }

  listEmbeddingRetries(
    status?: EmbeddingRetryStatus,
    limit = 50,
    userId?: string,
    offset = 0
  ): EmbeddingRetryRecord[] {
    void userId;
    const clauses: string[] = [];
    const params: SqlValue[] = [];
    if (status) {
      clauses.push("q.status = ?");
      params.push(status);
    }
    const rows = this.db
      .prepare(
        `SELECT q.*
         FROM embedding_retry_queue q
         LEFT JOIN memories m ON m.id = q.target_id
         ${clauses.length ? `WHERE ${clauses.join(" AND ")}` : ""}
         ORDER BY ${embeddingRetryOrderSql()}
         LIMIT ? OFFSET ?`
      )
      .all(...params, limit, offset) as SqlEmbeddingRetryRow[];
    return rows.map(embeddingRetryFromSql);
  }

  countEmbeddingRetriesByStatus(
    status: EmbeddingRetryStatus,
    userId?: string
  ): number {
    void userId;
    const row = this.db
      .prepare(`SELECT COUNT(*) AS count FROM embedding_retry_queue WHERE status = ?`)
      .get(status) as { count: number } | undefined;
    return row?.count ?? 0;
  }

  embeddingRetryQueueStats(now = Date.now()): {
    pending: number;
    active: number;
    stale: number;
    failed: number;
  } {
    const row = this.db.prepare(
      `SELECT
         COUNT(*) FILTER (WHERE status = 'pending') AS pending,
         COUNT(*) FILTER (WHERE status = 'in_progress'
           AND claimed_by IS NOT NULL AND lease_until > ?) AS active,
         COUNT(*) FILTER (WHERE status = 'in_progress'
           AND (claimed_by IS NULL OR lease_until IS NULL OR lease_until <= ?)) AS stale,
         COUNT(*) FILTER (WHERE status = 'failed' AND blocked_reason IS NOT 'skill_covered') AS failed
       FROM embedding_retry_queue`
    ).get(now, now) as { pending: number; active: number; stale: number; failed: number };
    return row;
  }

  /** Every unresolved embedding queue row, across all users. Global statistics only. */
  embeddingMaintenanceTasks(userId: string, now = Date.now()): EmbeddingMaintenanceTask[] {
    const at = new Date(now).toISOString();
    const pageSize = 500;
    const retries: Array<Pick<SqlEmbeddingRetryRow,
      "target_id" | "vector_field" | "source_text" | "status" | "claimed_by" | "lease_until" | "updated_at">> = [];
    const retryPage = this.db.prepare(
      `SELECT id, target_id, vector_field, source_text, status, claimed_by, lease_until, updated_at
       FROM embedding_retry_queue
       WHERE status != 'succeeded' AND blocked_reason IS NOT 'skill_covered' AND id > ? ORDER BY id LIMIT ?`
    );
    let afterId = "";
    while (true) {
      const page = retryPage.all(afterId, pageSize) as Array<Pick<SqlEmbeddingRetryRow,
        "id" | "target_id" | "vector_field" | "source_text" | "status" | "claimed_by" | "lease_until" | "updated_at">>;
      retries.push(...page);
      if (page.length < pageSize) break;
      afterId = page[page.length - 1]!.id;
    }

    const jobs: Array<Pick<SqlJobRow,
      "target_memory_id" | "job_type" | "payload_json" | "status" | "leased_until" | "updated_at"> & { memory_layer: string | null }> = [];
    const jobPage = this.db.prepare(
      `SELECT j.id, j.target_memory_id, j.job_type, j.payload_json, j.status, j.leased_until, j.updated_at,
         m.memory_layer
       FROM evolution_jobs j LEFT JOIN memories m ON m.id = j.target_memory_id
       WHERE j.id > ? AND j.status != 'succeeded' AND j.blocked_reason IS NOT 'skill_covered' AND (
         j.job_type = 'embedding' OR j.job_type = 'user_memory_embedding')
       ORDER BY j.id LIMIT ?`
    );
    afterId = "";
    while (true) {
      const page = jobPage.all(afterId, pageSize) as Array<Pick<SqlJobRow,
        "id" | "target_memory_id" | "job_type" | "payload_json" | "status" | "leased_until" | "updated_at"> & { memory_layer: string | null }>;
      jobs.push(...page);
      if (page.length < pageSize) break;
      afterId = page[page.length - 1]!.id;
    }
    return this.embeddingTasksFromRows(retries, jobs, now, at);
  }

  /**
   * Unresolved queue rows for a fixed target set. Target progress must not pay
   * for unrelated retry history, so this never reads rows outside `ids`.
   */
  embeddingMaintenanceTasksForTargets(input: {
    memoryIds: readonly string[];
    userMemoryIds: readonly string[];
    now?: number;
  }): EmbeddingMaintenanceTask[] {
    const memoryIds = [...new Set(input.memoryIds)];
    const userMemoryIds = [...new Set(input.userMemoryIds)];
    if (memoryIds.length === 0 && userMemoryIds.length === 0) return [];
    const now = input.now ?? Date.now();
    const at = new Date(now).toISOString();
    const retries: Array<Pick<SqlEmbeddingRetryRow,
      "target_id" | "vector_field" | "source_text" | "status" | "claimed_by" | "lease_until" | "updated_at">> = [];
    const retryStatement = this.db.prepare(
      `SELECT target_id, vector_field, source_text, status, claimed_by, lease_until, updated_at
       FROM embedding_retry_queue
       WHERE status != 'succeeded' AND blocked_reason IS NOT 'skill_covered'
         AND target_id IN (SELECT CAST(value AS TEXT) FROM json_each(?))`
    );
    for (let offset = 0; offset < memoryIds.length; offset += 500) {
      retries.push(...retryStatement.all(toJson(memoryIds.slice(offset, offset + 500))) as Array<Pick<SqlEmbeddingRetryRow,
        "target_id" | "vector_field" | "source_text" | "status" | "claimed_by" | "lease_until" | "updated_at">>);
    }

    const jobs: Array<Pick<SqlJobRow,
      "target_memory_id" | "job_type" | "payload_json" | "status" | "leased_until" | "updated_at"> & { memory_layer: string | null }> = [];
    const jobStatement = this.db.prepare(
      `SELECT j.target_memory_id, j.job_type, j.payload_json, j.status, j.leased_until, j.updated_at,
         m.memory_layer
       FROM evolution_jobs j LEFT JOIN memories m ON m.id = j.target_memory_id
       WHERE j.status != 'succeeded' AND j.blocked_reason IS NOT 'skill_covered' AND j.job_type = ?
         AND j.target_memory_id IN (SELECT CAST(value AS TEXT) FROM json_each(?))`
    );
    for (const [jobType, ids] of [["embedding", memoryIds], ["user_memory_embedding", userMemoryIds]] as const) {
      for (let offset = 0; offset < ids.length; offset += 500) {
        jobs.push(...jobStatement.all(jobType, toJson(ids.slice(offset, offset + 500))) as Array<Pick<SqlJobRow,
          "target_memory_id" | "job_type" | "payload_json" | "status" | "leased_until" | "updated_at"> & { memory_layer: string | null }>);
      }
    }
    return this.embeddingTasksFromRows(retries, jobs, now, at);
  }

  private embeddingTasksFromRows(
    retries: ReadonlyArray<Pick<SqlEmbeddingRetryRow,
      "target_id" | "vector_field" | "source_text" | "status" | "claimed_by" | "lease_until" | "updated_at">>,
    jobs: ReadonlyArray<Pick<SqlJobRow,
      "target_memory_id" | "job_type" | "payload_json" | "status" | "leased_until" | "updated_at"> & { memory_layer: string | null }>,
    now: number,
    at: string
  ): EmbeddingMaintenanceTask[] {
    return [
      ...retries.map(row => ({
        targetId: row.target_id, userMemory: false, vectorField: row.vector_field,
        sourceText: row.source_text, updatedAt: new Date(row.updated_at).toISOString(),
        status: row.status === "pending" ? "pending" as const : row.status === "failed" ? "failed" as const
          : row.claimed_by && row.lease_until !== null && row.lease_until > now ? "active" as const : "stale" as const
      })),
      ...jobs.flatMap(row => {
        const payload = parseJson<Record<string, unknown>>(row.payload_json, {});
        return [{
          targetId: row.target_memory_id ?? "", userMemory: row.job_type === "user_memory_embedding",
          vectorField: row.memory_layer === "L1" ? "vec_summary" as const : "vec" as const,
          contentHash: typeof payload.contentHash === "string" ? payload.contentHash : undefined,
          updatedAt: row.updated_at,
          status: row.status === "queued" ? "pending" as const
            : row.status === "leased" ? row.leased_until && row.leased_until > at ? "active" as const : "stale" as const
              : "failed" as const
        }];
      })
    ];
  }

  embeddingMaintenanceQueueStats(
    userId: string,
    now = Date.now(),
    isCurrentWork: (task: EmbeddingMaintenanceTask) => boolean = () => true
  ): {
    pending: number;
    active: number;
    stale: number;
    failed: number;
  } {
    return countEmbeddingMaintenanceTasks(this.embeddingMaintenanceTasks(userId, now), isCurrentWork);
  }

  hasSuccessfulEmbeddingWork(input: {
    targetId: string;
    userMemory: boolean;
    vectorField: MemoryVectorField;
    contentHash: string;
    sourceTexts: string[];
    since: string;
    primary?: { userId: string; sourceHash: string; generation?: string; dimension: number; version?: number };
  }): boolean {
    if (input.primary) {
      // Scan jobs identify the rendered document. Only legacy jobs without
      // that fingerprint may match by raw content. Zero means model default.
      const { userId, sourceHash, generation, dimension, version } = input.primary;
      const scan = cachedStatement(this.db, `SELECT 1 FROM evolution_jobs
        WHERE target_memory_id = ? AND job_type = 'embedding' AND user_id = ?
          AND status = 'succeeded' AND updated_at >= ?
          AND json_extract(payload_json, '$.externalSkillGeneration') IS ?
          AND (json_extract(payload_json, '$.retrievalVersion') IS NULL OR json_extract(payload_json, '$.retrievalVersion') = ?)
          AND COALESCE(json_extract(payload_json, '$.retrievalDimension'), 0) IN (0, ?)
          AND (json_extract(payload_json, '$.retrievalSourceHash') = ? OR
            (json_type(payload_json, '$.retrievalSourceHash') IS NULL AND json_extract(payload_json, '$.contentHash') = ?))
        LIMIT 1`).get(input.targetId, userId, input.since, generation ?? null, version ?? null, dimension, sourceHash, input.contentHash);
      if (scan) return true;
    } else if (input.vectorField !== "vec_action") {
      const job = this.db.prepare(
        `SELECT 1 FROM evolution_jobs WHERE target_memory_id = ? AND job_type = ?
         AND status = 'succeeded' AND updated_at >= ?
         AND json_extract(payload_json, '$.contentHash') = ? LIMIT 1`
      ).get(input.targetId, input.userMemory ? "user_memory_embedding" : "embedding", input.since, input.contentHash);
      if (job) return true;
    }
    if (input.userMemory) return false;
    return Boolean(this.db.prepare(
      `SELECT 1 FROM embedding_retry_queue WHERE target_id = ? AND vector_field = ?
       AND status = 'succeeded' AND updated_at >= ? AND source_text IN (${input.sourceTexts.map(() => "?").join(",")}) LIMIT 1`
    ).get(input.targetId, input.vectorField, Date.parse(input.since), ...input.sourceTexts));
  }

  // Normal processing failures already restart via restartFailedProcessing.
  // Only revive exhausted vector tasks tied to the broken native binding, once per CRT.
  resumeWindowsOnnxFailures(crtDigest: string, at: string): void {
    const key = "worker.windows_onnx_recovery";
    this.db.transaction(() => {
      if (this.getKv(key)?.value === crtDigest) return;
      const now = Date.parse(at);
      this.db.prepare(`UPDATE embedding_retry_queue
        SET status = 'pending', attempts = 0, next_attempt_at = ?, updated_at = ?
        WHERE status = 'failed' AND blocked_reason IS NULL
          AND instr(last_error, 'onnxruntime_binding.node') > 0`).run(now, now);
      this.db.prepare(`UPDATE evolution_jobs AS job
        SET status = 'queued', attempts = 0, failure_count = 0, available_at = NULL, updated_at = ?
        WHERE job_type = 'user_memory_embedding' AND status = 'dead_letter' AND blocked_reason IS NULL
          AND instr(last_error, 'onnxruntime_binding.node') > 0
          AND EXISTS (SELECT 1 FROM user_memories AS m WHERE m.id = job.target_memory_id
            AND m.status = 'active' AND m.deleted_at IS NULL AND m.embedding_json IS NULL)
          AND NOT EXISTS (SELECT 1 FROM evolution_jobs AS other
            WHERE other.target_memory_id = job.target_memory_id AND other.job_type = job.job_type
              AND other.id != job.id AND (other.rowid > job.rowid OR other.status IN ('queued','leased','failed')))`).run(at);
      this.setKv(key, crtDigest, at);
    })();
  }

  requeueEmbeddingRetriesAfterRestart(
    now = Date.now()
  ): Array<{ before: EmbeddingRetryRecord; after: EmbeddingRetryRecord }> {
    const transaction = this.db.transaction(() => {
      const rows = this.db
        .prepare(
          `SELECT *
           FROM embedding_retry_queue
           WHERE status = 'in_progress' AND (lease_until IS NULL OR lease_until <= ?)
           ORDER BY updated_at ASC, id ASC`
        )
        .all(now) as SqlEmbeddingRetryRow[];

      for (const row of rows) {
        this.db
          .prepare(
            `UPDATE embedding_retry_queue
             SET status = 'pending',
                 next_attempt_at = ?,
                 lease_recovery_count = lease_recovery_count + 1,
                 claimed_by = NULL,
                 lease_until = NULL,
                 lease_token = NULL,
                 updated_at = ?
             WHERE id = ?`
          )
          .run(now, now, row.id);
      }

      return rows.map((row) => ({
        before: embeddingRetryFromSql(row),
        after: embeddingRetryFromSql({
          ...row,
          status: "pending",
          attempts: row.attempts,
          lease_recovery_count: row.lease_recovery_count + 1,
          next_attempt_at: now,
          claimed_by: null,
          lease_until: null,
          lease_token: null,
          updated_at: now
        })
      }));
    });
    return transaction();
  }

  creditPausedEmbeddingRetries(limit = 100): EmbeddingRetryRecord[] {
    const rows = this.db.prepare(`SELECT * FROM embedding_retry_queue
      WHERE status='pending' AND last_error='PAUSED_CREDIT' ORDER BY updated_at LIMIT ?`)
      .all(limit) as SqlEmbeddingRetryRow[];
    return rows.map(embeddingRetryFromSql);
  }

  resumeCreditEmbeddingRetry(id: string, now: number): EmbeddingRetryRecord | undefined {
    const result = this.db.prepare(`UPDATE embedding_retry_queue SET last_error=NULL,next_attempt_at=?,updated_at=?
      WHERE id=? AND status='pending' AND last_error='PAUSED_CREDIT'`).run(now, now, id);
    return result.changes ? this.getEmbeddingRetry(id) : undefined;
  }

  claimDueEmbeddingRetries(input: {
    now: number;
    workerId: string;
    leaseUntil: number;
    limit?: number;
    targetMemoryIds?: readonly string[];
  }): EmbeddingRetryRecord[] {
    if (input.targetMemoryIds?.length === 0) {
      return [];
    }
    const limit = Math.max(1, Math.min(200, Math.floor(input.limit ?? 25)));
    const eligibility = retryQueueEligibility(input.now, input.targetMemoryIds);
    const transaction = this.db.transaction(() => {
      const rows = this.db.prepare(`SELECT q.* FROM embedding_retry_queue q
        LEFT JOIN memories m ON m.id = q.target_id WHERE ${eligibility.sql}
        ORDER BY ${embeddingRetryOrderSql()} LIMIT ?`)
        .all(...eligibility.params, limit) as SqlEmbeddingRetryRow[];
      const claimed: EmbeddingRetryRecord[] = [];
      for (const row of rows) {
        const leaseToken = newId("retry_lease");
        const result = this.db
          .prepare(
            `UPDATE embedding_retry_queue
             SET lease_count = lease_count + 1,
                 lease_recovery_count = lease_recovery_count + CASE WHEN status = 'in_progress' THEN 1 ELSE 0 END,
                 status = 'in_progress',
                 claimed_by = ?,
                 lease_until = ?,
                 lease_token = ?,
                 updated_at = ?
             WHERE id = ?
               AND (
                 status = 'pending'
                 OR (status = 'in_progress' AND (
                   claimed_by IS NULL OR lease_until IS NULL OR lease_until <= ?
                 ))
               )
               AND next_attempt_at <= ?`
          )
          .run(input.workerId, input.leaseUntil, leaseToken, input.now, row.id, input.now, input.now);
        if (result.changes > 0) {
          claimed.push(embeddingRetryFromSql({
            ...row,
            status: "in_progress",
            lease_count: row.lease_count + 1,
            lease_recovery_count: row.lease_recovery_count + (row.status === "in_progress" ? 1 : 0),
            claimed_by: input.workerId,
            lease_until: input.leaseUntil,
            lease_token: leaseToken,
            updated_at: input.now
          }));
        }
      }
      return claimed;
    });
    return transaction();
  }

  /** Claim only the chosen retry id, rechecking readiness under the write lock. */
  claimEmbeddingRetryById(id: string, input: {
    now: number; workerId: string; leaseUntil: number; targetMemoryIds?: readonly string[];
  }): EmbeddingRetryRecord | undefined {
    const eligibility = retryQueueEligibility(input.now, input.targetMemoryIds);
    return this.db.transaction(() => {
      const row = this.db.prepare(`UPDATE embedding_retry_queue AS q SET
          lease_count = lease_count + 1,
          lease_recovery_count = lease_recovery_count + CASE WHEN status = 'in_progress' THEN 1 ELSE 0 END,
          status = 'in_progress',
          claimed_by = ?, lease_until = ?, lease_token = ?, updated_at = ?
        WHERE q.id = ? AND (${eligibility.sql}) RETURNING *`)
        .get(input.workerId, input.leaseUntil, newId("retry_lease"), input.now, id, ...eligibility.params) as SqlEmbeddingRetryRow | undefined;
      return row ? embeddingRetryFromSql(row) : undefined;
    })();
  }

  /** Return unstarted retry claims without changing retry/attempt history. */
  releaseClaimedEmbeddingRetries(retries: readonly EmbeddingRetryRecord[], now = Date.now()): Array<{ before: EmbeddingRetryRecord; after: EmbeddingRetryRecord }> {
    return this.db.transaction(() => {
      const transitions: Array<{ before: EmbeddingRetryRecord; after: EmbeddingRetryRecord }> = [];
      for (const retry of retries) {
        if (!retry.claimedBy || !retry.leaseToken || retry.leaseUntil == null) continue;
        const before = this.getEmbeddingRetry(retry.id);
        const row = this.db.prepare(`UPDATE embedding_retry_queue SET status = 'pending',
            claimed_by = NULL, lease_until = NULL, lease_token = NULL, updated_at = ?
          WHERE id = ? AND status = 'in_progress' AND claimed_by = ? AND lease_token = ?
            AND lease_until = ? AND lease_until > ? RETURNING *`)
          .get(now, retry.id, retry.claimedBy, retry.leaseToken, retry.leaseUntil, now) as SqlEmbeddingRetryRow | undefined;
        if (row && before) transitions.push({ before, after: embeddingRetryFromSql(row) });
      }
      return transitions;
    })();
  }

  markEmbeddingRetryConfigurationBlockedClaimed(id: string, input: {
    workerId: string; leaseUntil: number; leaseToken: string; error: string; now: number;
  }): EmbeddingRetryRecord | undefined {
    const result = this.db.prepare(`UPDATE embedding_retry_queue SET status = 'failed',
      blocked_reason = 'configuration', claimed_by = NULL, lease_until = NULL, lease_token = NULL,
      last_error = ?, updated_at = ?
      WHERE id = ? AND status = 'in_progress' AND claimed_by = ? AND lease_until = ? AND lease_token = ? AND lease_until > ?`)
      .run(input.error, input.now, id, input.workerId, input.leaseUntil, input.leaseToken, input.now);
    return result.changes > 0 ? this.getEmbeddingRetry(id) : undefined;
  }

  resumeConfigurationBlockedEmbeddingRetries(now = Date.now(), ids?: readonly string[]): Array<{ before: EmbeddingRetryRecord; after: EmbeddingRetryRecord }> {
    if (ids?.length === 0) return [];
    const targetFilter = ids ? ` AND id IN (${ids.map(() => "?").join(", ")})` : "";
    return this.db.transaction(() => {
      const rows = this.db.prepare(`SELECT * FROM embedding_retry_queue
        WHERE status = 'failed' AND blocked_reason = 'configuration'${targetFilter}`).all(...(ids ?? [])) as SqlEmbeddingRetryRow[];
      return rows.map((row) => {
        this.db.prepare(`UPDATE embedding_retry_queue SET status = 'pending', blocked_reason = NULL,
          next_attempt_at = ?, updated_at = ? WHERE id = ?`).run(now, now, row.id);
        return { before: embeddingRetryFromSql(row), after: this.getEmbeddingRetry(row.id)! };
      });
    })();
  }

  renewEmbeddingRetryClaim(
    id: string,
    claim: { workerId: string; leaseUntil: number; leaseToken: string },
    newUntil: number,
    now = Date.now()
  ): EmbeddingRetryRecord | undefined {
    if (newUntil <= now) return undefined;
    const result = this.db.prepare(`UPDATE embedding_retry_queue SET lease_until = ?, updated_at = ?
      WHERE id = ? AND status = 'in_progress' AND claimed_by = ? AND lease_until = ? AND lease_token = ? AND lease_until > ?`)
      .run(Math.max(claim.leaseUntil, newUntil), now, id, claim.workerId, claim.leaseUntil, claim.leaseToken, now);
    return result.changes > 0 ? this.getEmbeddingRetry(id) : undefined;
  }

  isEmbeddingRetryClaimHeld(id: string, input: {
    workerId: string;
    leaseUntil: number;
    leaseToken: string;
  }, now = Date.now()): boolean {
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS count
         FROM embedding_retry_queue
         WHERE id = ?
           AND status = 'in_progress'
           AND claimed_by = ?
           AND lease_until = ?
           AND lease_token = ?
           AND lease_until > ?`
      )
      .get(id, input.workerId, input.leaseUntil, input.leaseToken, now) as { count: number } | undefined;
    return (row?.count ?? 0) > 0;
  }

  /** With no failure supplied, retain the current row's attempts and last error. */
  markEmbeddingRetryRetryClaimed(id: string, input: {
    workerId: string;
    leaseUntil: number;
    leaseToken: string;
    nextAttemptAt: number;
    now: number;
  } & ({ attempts: number; error: string } | { attempts?: never; error?: never })): EmbeddingRetryRecord | undefined {
    const result = this.db
      .prepare(
        `UPDATE embedding_retry_queue
         SET status = 'pending', blocked_reason = NULL,
             attempts = COALESCE(?, attempts),
             next_attempt_at = ?,
             claimed_by = NULL,
             lease_until = NULL,
             lease_token = NULL,
             last_error = COALESCE(?, last_error),
             updated_at = ?
         WHERE id = ?
           AND status = 'in_progress'
           AND claimed_by = ?
           AND lease_until = ?
           AND lease_token = ?
           AND lease_until > ?`
      )
      .run(
        input.attempts ?? null,
        input.nextAttemptAt,
        input.error ?? null,
        input.now,
        id,
        input.workerId,
        input.leaseUntil,
        input.leaseToken,
        input.now
      );
    return result.changes > 0 ? this.getEmbeddingRetry(id) : undefined;
  }

  resumeRejectedEmbeddingRetry(retry: EmbeddingRetryRecord, recoveryKey: string, now: number): boolean {
    // Compare the exact failed version. A later claim, a changed input, or a
    // different outcome cannot be reset by a stale repair request.
    const result = this.db.prepare(`UPDATE embedding_retry_queue
      SET status='pending', blocked_reason=NULL, attempts=0, last_error=NULL, next_attempt_at=?, updated_at=?,
          model_steps_json=json_remove(model_steps_json, '$.recoveryKey')
      WHERE id=? AND status='failed' AND blocked_reason IN ('credit_risk','input_limit') AND blocked_reason=?
        AND updated_at=? AND source_text=? AND embed_role=? AND json_extract(model_steps_json,'$.recoveryKey')=?`)
      .run(now, now, retry.id, retry.blockedReason ?? null, retry.updatedAt, retry.sourceText, retry.embedRole, recoveryKey);
    return result.changes === 1;
  }

  markEmbeddingRetryFailedClaimed(id: string, input: {
    workerId: string;
    leaseUntil: number;
    leaseToken: string;
    attempts: number;
    error: string;
    blockedReason?: string;
    recoveryKey?: string;
    skillKey?: string;
    now: number;
  }): EmbeddingRetryRecord | undefined {
    const result = this.db
      .prepare(
        `UPDATE embedding_retry_queue
         SET status = 'failed', blocked_reason = ?,
             model_steps_json = json_patch(model_steps_json, json_object('recoveryKey', ?,
               'skillRetryKey', COALESCE(?, json_extract(model_steps_json, '$.skillRetryKey')))),
             attempts = ?,
             claimed_by = NULL,
             lease_until = NULL,
             lease_token = NULL,
             last_error = ?,
             updated_at = ?
         WHERE id = ?
           AND status = 'in_progress'
           AND claimed_by = ?
           AND lease_until = ?
           AND lease_token = ?
           AND lease_until > ?`
      )
      .run(input.blockedReason ?? null, input.recoveryKey ?? null, input.skillKey ?? null,
        input.attempts, input.error, input.now, id, input.workerId, input.leaseUntil, input.leaseToken, input.now);
    return result.changes > 0 ? this.getEmbeddingRetry(id) : undefined;
  }

  markEmbeddingRetrySucceededClaimed(id: string, input: {
    workerId: string;
    leaseUntil: number;
    leaseToken: string;
    now: number;
  }): EmbeddingRetryRecord | undefined {
    const result = this.db
      .prepare(
        `UPDATE embedding_retry_queue
         SET status = 'succeeded', blocked_reason = NULL,
             model_steps_json = '{}',
             next_attempt_at = ?,
             claimed_by = NULL,
             lease_until = NULL,
             lease_token = NULL,
             updated_at = ?
         WHERE id = ?
           AND status = 'in_progress'
           AND claimed_by = ?
           AND lease_until = ?
           AND lease_token = ?
           AND lease_until > ?`
      )
      .run(input.now, input.now, id, input.workerId, input.leaseUntil, input.leaseToken, input.now);
    return result.changes > 0 ? this.getEmbeddingRetry(id) : undefined;
  }

  insertSkillTrial(trial: SkillTrialRecord): SkillTrialRecord {
    this.db
      .prepare(
        `INSERT INTO skill_trials (
          id, user_id, project_id, skill_memory_id, session_id, episode_id, l1_memory_id,
          raw_turn_id, turn_id, tool_call_id, status, outcome, feedback_id, created_at, resolved_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        trial.id,
        trial.userId,
        trial.projectId ?? null,
        trial.skillMemoryId,
        trial.sessionId ?? null,
        trial.episodeId ?? null,
        trial.l1MemoryId ?? null,
        trial.rawTurnId ?? null,
        trial.turnId ?? null,
        trial.toolCallId ?? null,
        trial.status,
        trial.outcome,
        trial.feedbackId ?? null,
        trial.createdAt,
        trial.resolvedAt ?? null
      );
    return trial;
  }

  getSkillTrial(id: string): SkillTrialRecord | undefined {
    const row = this.db
      .prepare(`SELECT * FROM skill_trials WHERE id = ?`)
      .get(id) as SqlSkillTrialRow | undefined;
    return row ? skillTrialFromSql(row) : undefined;
  }

  listSkillTrials(input: {
    userId?: string;
    skillMemoryId?: string;
    sessionId?: string;
    episodeId?: string;
    l1MemoryId?: string;
    rawTurnId?: string;
    status?: SkillTrialRecord["status"];
    outcome?: SkillTrialRecord["outcome"];
    limit?: number;
  } = {}): SkillTrialRecord[] {
    const clauses = ["1=1"];
    const params: SqlValue[] = [];
    void input.userId;
    addOptional("skill_memory_id", input.skillMemoryId);
    addOptional("session_id", input.sessionId);
    addOptional("episode_id", input.episodeId);
    addOptional("l1_memory_id", input.l1MemoryId);
    addOptional("raw_turn_id", input.rawTurnId);
    addOptional("status", input.status);
    addOptional("outcome", input.outcome);
    const rows = this.db
      .prepare(
        `SELECT *
         FROM skill_trials
         WHERE ${clauses.join(" AND ")}
         ORDER BY created_at DESC
         LIMIT ?`
      )
      .all(...params, input.limit ?? 50) as SqlSkillTrialRow[];
    return rows.map(skillTrialFromSql);

    function addOptional(column: string, value: string | undefined): void {
      if (value === undefined) return;
      clauses.push(`${column} = ?`);
      params.push(value);
    }
  }

  updateSkillTrial(trial: SkillTrialRecord): SkillTrialRecord {
    this.db
      .prepare(
        `UPDATE skill_trials
         SET status = ?,
             outcome = ?,
             feedback_id = ?,
             resolved_at = ?
         WHERE id = ?`
      )
      .run(
        trial.status,
        trial.outcome,
        trial.feedbackId ?? null,
        trial.resolvedAt ?? null,
        trial.id
      );
    return trial;
  }

  insertDecisionRepair(input: {
    id: string;
    sessionId?: string;
    episodeId?: string;
    rawTurnId?: string;
    userId: string;
    projectId?: string;
    contextHash?: string;
    issue: string;
    suggestion: string;
    preference?: string;
    antiPattern?: string;
    highValueMemoryIds?: string[];
    lowValueMemoryIds?: string[];
    attachedPolicyMemoryIds?: string[];
    feedbackId?: string;
    validated?: boolean;
    source?: unknown;
    meta?: Record<string, unknown>;
    createdAt: string;
  }): DecisionRepairRecord {
    const highValueMemoryIds = input.highValueMemoryIds ?? [];
    const lowValueMemoryIds = input.lowValueMemoryIds ?? [];
    const attachedPolicyMemoryIds = input.attachedPolicyMemoryIds ?? [];
    this.db
      .prepare(
        `INSERT INTO decision_repairs (
          id, session_id, episode_id, raw_turn_id, user_id, project_id, context_hash,
          issue, suggestion, preference, anti_pattern,
          high_value_memory_ids_json, low_value_memory_ids_json, attached_policy_memory_ids_json,
          feedback_id, validated, source_json, meta_json, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        input.id,
        input.sessionId ?? null,
        input.episodeId ?? null,
        input.rawTurnId ?? null,
        input.userId,
        input.projectId ?? null,
        input.contextHash ?? null,
        input.issue,
        input.suggestion,
        input.preference ?? null,
        input.antiPattern ?? null,
        toJson(highValueMemoryIds),
        toJson(lowValueMemoryIds),
        toJson(attachedPolicyMemoryIds),
        input.feedbackId ?? null,
        input.validated ? 1 : 0,
        toJson(input.source ?? {}),
        toJson(input.meta ?? {}),
        input.createdAt
      );
    return {
      id: input.id,
      sessionId: input.sessionId,
      episodeId: input.episodeId,
      rawTurnId: input.rawTurnId,
      userId: input.userId,
      projectId: input.projectId,
      contextHash: input.contextHash,
      issue: input.issue,
      suggestion: input.suggestion,
      preference: input.preference,
      antiPattern: input.antiPattern,
      highValueMemoryIds,
      lowValueMemoryIds,
      attachedPolicyMemoryIds,
      feedbackId: input.feedbackId,
      validated: input.validated ?? false,
      source: input.source ?? {},
      meta: input.meta ?? {},
      createdAt: input.createdAt
    };
  }

  listDecisionRepairs(input: {
    userId?: string;
    contextHash?: string;
    since?: string;
    limit?: number;
  } = {}): DecisionRepairRecord[] {
    const clauses = ["1=1"];
    const params: SqlValue[] = [];
    if (input.contextHash) {
      clauses.push("context_hash = ?");
      params.push(input.contextHash);
    }
    if (input.since) {
      clauses.push("created_at >= ?");
      params.push(input.since);
    }
    const rows = this.db
      .prepare(
        `SELECT *
         FROM decision_repairs
         WHERE ${clauses.join(" AND ")}
         ORDER BY created_at DESC
         LIMIT ?`
      )
      .all(...params, input.limit ?? 50) as SqlDecisionRepairRow[];
    return rows.map(decisionRepairFromSql);
  }

  getDecisionRepair(id: string): DecisionRepairRecord | undefined {
    const row = this.db
      .prepare(`SELECT * FROM decision_repairs WHERE id = ?`)
      .get(id) as SqlDecisionRepairRow | undefined;
    return row ? decisionRepairFromSql(row) : undefined;
  }

  updateDecisionRepair(id: string, patch: {
    suggestion?: string;
    preference?: string;
    antiPattern?: string;
    source?: unknown;
    meta?: Record<string, unknown>;
  }): DecisionRepairRecord | undefined {
    const current = this.getDecisionRepair(id);
    if (!current) {
      return undefined;
    }
    this.db
      .prepare(
        `UPDATE decision_repairs
         SET suggestion = ?,
             preference = ?,
             anti_pattern = ?,
             source_json = ?,
             meta_json = ?
         WHERE id = ?`
      )
      .run(
        patch.suggestion ?? current.suggestion,
        patch.preference ?? current.preference ?? null,
        patch.antiPattern ?? current.antiPattern ?? null,
        toJson(patch.source ?? current.source ?? {}),
        toJson(patch.meta ?? current.meta ?? {}),
        id
      );
    return this.getDecisionRepair(id);
  }

  upsertCandidatePoolTrace(input: {
    id: string;
    userId: string;
    sessionId?: string;
    sourceMemoryId: string;
    candidateKey: string;
    candidateValue: string;
    score: number;
    evidence: unknown;
    createdAt: string;
    updatedAt: string;
    expiresAt?: string | null;
  }): void {
    this.db
      .prepare(
        `INSERT INTO l2_candidate_pool (
          id, user_id, session_id, source_memory_id, candidate_key,
          candidate_value, score, status, evidence_json, created_at, updated_at,
          expires_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          candidate_value = excluded.candidate_value,
          score = excluded.score,
          evidence_json = excluded.evidence_json,
          updated_at = excluded.updated_at,
          expires_at = excluded.expires_at`
      )
      .run(
        input.id,
        input.userId,
        input.sessionId ?? null,
        input.sourceMemoryId,
        input.candidateKey,
        input.candidateValue,
        input.score,
        toJson(input.evidence),
        input.createdAt,
        input.updatedAt,
        input.expiresAt ?? null
      );
  }

  listPendingCandidatePool(input: {
    userId?: string;
    candidateKey?: string;
    now?: string;
    limit?: number;
  }): CandidatePoolRecord[] {
    const clauses = ["status = 'pending'", "(expires_at IS NULL OR expires_at >= ?)",
      "COALESCE(json_extract(evidence_json, '$.schemaVersion'), 0) != 2"];
    const params: SqlValue[] = [input.now ?? nowIso()];
    // Preserve the legacy shared candidate pool. Unified candidates use the
    // separately scoped listUnifiedL2Candidates method below.
    if (input.candidateKey) {
      clauses.push("candidate_key = ?");
      params.push(input.candidateKey);
    }
    const rows = this.db
      .prepare(
        `SELECT *
         FROM l2_candidate_pool
         WHERE ${clauses.join(" AND ")}
         ORDER BY score DESC, updated_at DESC
         LIMIT ?`
      )
      .all(...params, input.limit ?? 1000) as SqlCandidatePoolRow[];
    return rows.map(candidatePoolFromSql);
  }

  getUnifiedL2Candidate(id: string, userId: string): CandidatePoolRecord | undefined {
    const row = this.db.prepare(
      `SELECT * FROM l2_candidate_pool
       WHERE id = ? AND user_id = ? AND json_extract(evidence_json, '$.schemaVersion') = 2`
    ).get(id, userId) as SqlCandidatePoolRow | undefined;
    return row ? candidatePoolFromSql(row) : undefined;
  }

  /** Keep a completed candidate completed on replay, and reopen it only for changed source evidence. */
  upsertUnifiedL2Candidate(input: Omit<CandidatePoolRecord, "status" | "expiresAt">): void {
    this.db.prepare(
      `INSERT INTO l2_candidate_pool (
        id, user_id, session_id, source_memory_id, candidate_key, candidate_value,
        score, status, evidence_json, created_at, updated_at, expires_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, NULL)
      ON CONFLICT(id) DO UPDATE SET
        session_id = excluded.session_id,
        candidate_key = excluded.candidate_key,
        candidate_value = excluded.candidate_value,
        score = excluded.score,
        status = CASE
          WHEN json_extract(l2_candidate_pool.evidence_json, '$.sourceVersion') =
               json_extract(excluded.evidence_json, '$.sourceVersion')
          THEN l2_candidate_pool.status ELSE 'pending' END,
        evidence_json = excluded.evidence_json,
        updated_at = excluded.updated_at,
        expires_at = NULL
      WHERE l2_candidate_pool.user_id = excluded.user_id
        AND l2_candidate_pool.source_memory_id = excluded.source_memory_id`
    ).run(input.id, input.userId, input.sessionId ?? null, input.sourceMemoryId,
      input.candidateKey, input.candidateValue, input.score, toJson(input.evidence),
      input.createdAt, input.updatedAt);
  }

  rejectUnifiedL2Candidate(id: string, userId: string, sourceVersion: string, at: string): void {
    this.db.prepare(`UPDATE l2_candidate_pool SET status = 'rejected', updated_at = ?
      WHERE id = ? AND user_id = ? AND json_extract(evidence_json, '$.sourceVersion') = ?`)
      .run(at, id, userId, sourceVersion);
  }

  listUnifiedL2Candidates(input: {
    userId: string;
    episodeId: string | null;
    limit?: number;
  }): CandidatePoolRecord[] {
    const rows = this.db.prepare(
      `SELECT * FROM l2_candidate_pool
       WHERE user_id = ? AND status = 'pending'
         AND json_extract(evidence_json, '$.schemaVersion') = 2
         AND json_extract(evidence_json, '$.episodeId') IS ?
       ORDER BY created_at ASC, id ASC LIMIT ?`
    ).all(input.userId, input.episodeId, input.limit ?? -1) as SqlCandidatePoolRow[];
    return rows.map(candidatePoolFromSql);
  }

  markUnifiedL2CandidateProcessed(input: {
    id: string;
    userId: string;
    sourceVersion: string;
    operations: unknown;
    at: string;
  }): boolean {
    const result = this.db.prepare(
      `UPDATE l2_candidate_pool
       SET status = 'promoted', updated_at = ?,
           evidence_json = json_set(evidence_json, '$.processedAt', ?, '$.operations', json(?))
       WHERE id = ? AND user_id = ? AND status = 'pending'
         AND json_extract(evidence_json, '$.schemaVersion') = 2
         AND json_extract(evidence_json, '$.sourceVersion') = ?`
    ).run(input.at, input.at, toJson(input.operations ?? null), input.id, input.userId, input.sourceVersion);
    return result.changes === 1;
  }

  /** Remove withdrawn source text while retaining committed-operation idempotency tombstones. */
  invalidateUnifiedL2Source(sourceMemoryId: string, userId: string, at = nowIso()): {
    candidates: number;
    snapshots: number;
    operations: number;
  } {
    return this.db.transaction(() => {
      const candidates = this.db.prepare(
        `DELETE FROM l2_candidate_pool WHERE source_memory_id = ? AND user_id = ?
         AND json_extract(evidence_json, '$.schemaVersion') = 2`
      ).run(sourceMemoryId, userId).changes;
      const snapshots = this.db.prepare(
        `UPDATE runtime_kv
         SET value_json = json_set(json_remove(value_json, '$.input', '$.operations'), '$.sourceInvalidatedAt', ?),
             updated_at = ?
         WHERE (${L2_EXTRACTION_SNAPSHOT_PREFIXES.map(() => "key LIKE ?").join(" OR ")})
           AND json_extract(json_extract(value_json, '$.scope'), '$[0]') = ?
           AND EXISTS (SELECT 1 FROM json_each(value_json, '$.input.L1_RECORDS') AS source
                       WHERE json_extract(source.value, '$.id') = ?)`
      ).run(at, at, ...L2_EXTRACTION_SNAPSHOT_PREFIXES.map(prefix => `${prefix}%`), userId, sourceMemoryId).changes;
      const operations = this.db.prepare(
        `UPDATE runtime_kv
         SET value_json = json_set(json_remove(value_json, '$.operation'), '$.sourceInvalidatedAt', ?),
             updated_at = ?
         WHERE (${L2_EXTRACTION_OPERATION_PREFIXES.map(() => "key LIKE ?").join(" OR ")})
           AND EXISTS (SELECT 1 FROM memories WHERE id = ? AND user_id = ?)
           AND EXISTS (SELECT 1 FROM json_each(value_json, '$.operation.l1_ids') AS source
                       WHERE source.value = ?)`
      ).run(at, at, ...L2_EXTRACTION_OPERATION_PREFIXES.map(prefix => `${prefix}%`), sourceMemoryId, userId, sourceMemoryId).changes;
      return { candidates, snapshots, operations };
    })();
  }

  pruneCandidatePool(now = nowIso()): number {
    const result = this.db
      .prepare(`DELETE FROM l2_candidate_pool WHERE expires_at IS NOT NULL AND expires_at < ?`)
      .run(now);
    return result.changes;
  }

  markCandidatePoolPromoted(input: {
    userId?: string;
    candidateKey: string;
    sourceMemoryIds: string[];
    policyId: string;
    at: string;
  }): void {
    const sourceMemoryIds = uniq(input.sourceMemoryIds);
    if (sourceMemoryIds.length === 0) return;
    const placeholders = sourceMemoryIds.map(() => "?").join(", ");
    this.db
      .prepare(
        `UPDATE l2_candidate_pool
         SET status = 'promoted',
             evidence_json = json_set(evidence_json, '$.policyId', ?),
             updated_at = ?
         WHERE candidate_key = ?
           AND source_memory_id IN (${placeholders})`
      )
      .run(input.policyId, input.at, input.candidateKey, ...sourceMemoryIds);
  }

  insertTracePolicyLink(input: {
    id?: string;
    userId: string;
    l1MemoryId: string;
    l2MemoryId: string;
    relation?: string;
    strength?: number;
    createdAt?: string;
  }): string {
    const id = input.id ?? newId("link");
    this.db
      .prepare(
        `INSERT OR IGNORE INTO trace_policy_links (
          id, user_id, l1_memory_id, l2_memory_id, relation, strength, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        id,
        input.userId,
        input.l1MemoryId,
        input.l2MemoryId,
        input.relation ?? "supports",
        input.strength ?? 1,
        input.createdAt ?? nowIso()
      );
    return id;
  }

  /** Current support links plus retained source metadata, without a per-trace global scan or LIMIT. */
  listPolicyIdsForTraceSources(traceIds: readonly string[]): string[] {
    if (!traceIds.length) return [];
    return this.db.prepare(`WITH requested(id) AS (SELECT value FROM json_each(?))
      SELECT p.id FROM memories p
      WHERE p.memory_layer = 'L2' AND p.deleted_at IS NULL AND (
        EXISTS (SELECT 1 FROM trace_policy_links l JOIN requested r ON r.id = l.l1_memory_id
          WHERE l.l2_memory_id = p.id AND l.relation = CASE
            WHEN COALESCE(json_extract(p.properties_json, '$.internal_info.policy.content_revision'), 1) <= 1
            THEN 'supports' ELSE 'supports:r' || json_extract(p.properties_json, '$.internal_info.policy.content_revision') END)
        OR EXISTS (SELECT 1 FROM json_each(COALESCE(json_extract(p.properties_json, '$.internal_info.policy.source_trace_ids'), '[]')) s
          JOIN requested r ON r.id = s.value)
        OR EXISTS (SELECT 1 FROM json_each(COALESCE(json_extract(p.properties_json, '$.internal_info.source_trace_ids'), '[]')) s
          JOIN requested r ON r.id = s.value)
      ) ORDER BY p.id`).pluck().all(toJson([...new Set(traceIds)])) as string[];
  }

  listTracePolicyLinks(input: {
    userId?: string;
    l1MemoryId?: string;
    l2MemoryId?: string;
    limit?: number;
  } = {}): TracePolicyLinkRecord[] {
    const clauses = ["1=1"];
    const params: SqlValue[] = [];
    void input.userId;
    addOptional("l1_memory_id", input.l1MemoryId);
    addOptional("l2_memory_id", input.l2MemoryId);
    const rows = this.db
      .prepare(
        `SELECT *
         FROM trace_policy_links
         WHERE ${clauses.join(" AND ")}
         ORDER BY created_at DESC
         LIMIT ?`
      )
      .all(...params, input.limit ?? 100) as SqlTracePolicyLinkRow[];
    return rows.map(tracePolicyLinkFromSql);

    function addOptional(column: string, value: string | undefined): void {
      if (value === undefined) return;
      clauses.push(`${column} = ?`);
      params.push(value);
    }
  }

  insertAudit(input: Omit<AuditLogRecord, "id" | "createdAt"> & {
    id?: string;
    createdAt?: string;
  }): AuditLogRecord {
    const denied = protectedRecords(this.db);
    const row: AuditLogRecord = {
      id: input.id ?? newId("audit"),
      userId: input.userId,
      sessionId: input.sessionId,
      actor: input.actor,
      action: input.action,
      targetKind: input.targetKind,
      targetId: input.targetId,
      before: protectPayload(input.before, denied, input.targetId),
      after: protectPayload(input.after, denied, input.targetId),
      meta: protectPayload(input.meta, denied, input.targetId),
      createdAt: input.createdAt ?? nowIso()
    };
    const result = this.db
      .prepare(
        `INSERT INTO audit_logs (
          id, user_id, session_id, actor_json, action, target_kind, target_id,
          before_json, after_json, meta_json, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        row.id,
        row.userId,
        row.sessionId ?? null,
        toJson(row.actor),
        row.action,
        row.targetKind,
        row.targetId,
        row.before === undefined ? null : toJson(row.before),
        row.after === undefined ? null : toJson(row.after),
        toJson(row.meta),
        row.createdAt
      );
    this.scheduleLogTablePruneAfterInsert("audit_logs", Number(result.lastInsertRowid));
    return row;
  }

  listAudit(input: {
    userId?: string;
    targetKind?: string;
    targetId?: string;
    limit?: number;
  } = {}): AuditLogRecord[] {
    const clauses = ["1=1"];
    const params: SqlValue[] = [];
    void input.userId;
    addOptional("target_kind", input.targetKind);
    addOptional("target_id", input.targetId);
    const rows = this.db
      .prepare(
        `SELECT *
         FROM audit_logs
         WHERE ${clauses.join(" AND ")}
         ORDER BY created_at DESC
         LIMIT ?`
      )
      .all(...params, input.limit ?? 50) as SqlAuditLogRow[];
    const denied = protectedRecords(this.db, true);
    return rows.map(row => {
      const entry = auditLogFromSql(row);
      return { ...entry, before: protectPayload(entry.before,denied,entry.targetId),
        after: protectPayload(entry.after,denied,entry.targetId), meta: protectPayload(entry.meta,denied,entry.targetId) };
    });

    function addOptional(column: string, value: string | undefined): void {
      if (value === undefined) return;
      clauses.push(`${column} = ?`);
      params.push(value);
    }
  }

  insertApiLog(input: Omit<ApiLogRecord, "id">): ApiLogRecord {
    input = protectApi(input, protectedRecords(this.db));
    const result = this.db
      .prepare(
        `INSERT INTO api_logs (
          tool_name, source_agent, input_json, output_json, duration_ms, success, called_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        input.toolName,
        input.sourceAgent ?? null,
        input.inputJson,
        input.outputJson,
        input.durationMs,
        input.success ? 1 : 0,
        input.calledAt
      );
    this.scheduleLogTablePruneAfterInsert("api_logs", Number(result.lastInsertRowid));
    return {
      ...input,
      id: Number(result.lastInsertRowid)
    };
  }

  upsertTurnSearchLog(input: Omit<ApiLogRecord, "id">, turn: TurnSearchLogKey): void {
    this.db.transaction(() => {
      const id = this.findTurnSearchLog(turn);
      if (id === undefined) {
        this.insertApiLog(input);
        return;
      }
      // A late local search adds candidate diagnostics without overwriting the
      // response's event ID, injection counts, or end-to-end timing.
      this.db.prepare(`UPDATE api_logs
        SET input_json = json_patch(?, input_json), output_json = json_patch(?, output_json)
        WHERE id = ?`).run(input.inputJson, input.outputJson, id);
    }).immediate();
  }

  private findTurnSearchLog({ sessionId, turnId }: TurnSearchLogKey): number | undefined {
    return this.db.prepare(`SELECT id FROM api_logs
      WHERE tool_name = 'memory_search' AND json_extract(input_json, '$.retrievalMode') = 'turn_start'
        AND json_extract(input_json, '$.sessionId') = ? AND json_extract(input_json, '$.turnId') = ?
      ORDER BY called_at DESC, id DESC LIMIT 1`).pluck().get(sessionId, turnId) as number | undefined;
  }

  updateRecallSearchLog(
    eventId: string,
    createdAt: string,
    projectMemories: readonly unknown[],
    localCount: number,
    turn?: TurnSearchLogKey,
    selection?: { durationMs: number; calledAt: string; jointRanking?: JointRecallRanking }
  ): boolean {
    const id = (turn && this.findTurnSearchLog(turn)) ?? this.db.prepare(`SELECT id FROM api_logs
      WHERE tool_name = 'memory_search' AND called_at >= ? AND json_extract(input_json, '$.searchEventId') = ?
      ORDER BY called_at DESC, id DESC LIMIT 1`).pluck().get(createdAt, eventId);
    if (id === undefined) return false;
    return this.db.prepare(`UPDATE api_logs
      SET input_json = json_set(input_json, '$.searchEventId', ?),
        output_json = json_patch(json_set(output_json, '$.injectedProjectMemories', json(?), '$.stats.injectedCount', ?), ?),
        duration_ms = coalesce(?, duration_ms), called_at = coalesce(?, called_at)
      WHERE id = ?`).run(eventId, toJson(projectMemories), localCount,
      selection ? toJson({ jointRanking: selection.jointRanking ?? null, projectRecall: null }) : "{}",
      selection?.durationMs ?? null, selection?.calledAt ?? null, id).changes > 0;
  }

  listApiLogs(input: {
    toolNames?: Array<ApiLogRecord["toolName"]>;
    sourceAgent?: string;
    excludedSourceAgents?: string[];
    limit?: number;
    offset?: number;
  } = {}): {
    logs: ApiLogRecord[];
    total: number;
  } {
    const tools = input.toolNames?.length ? input.toolNames : ["memory_add", "memory_search"] satisfies Array<ApiLogRecord["toolName"]>;
    const placeholders = tools.map(() => "?").join(", ");
    const sourceAgent = input.sourceAgent?.trim();
    const agentFilter = sourceAgent
      ? agentIdMatchClause("source_agent", sourceAgent)
      : agentIdExclusionClause("source_agent", input.excludedSourceAgents ?? []);
    const sourceAgentFilter = agentFilter ? `AND ${agentFilter.sql}` : "";
    const parameters = agentFilter ? [...tools, ...agentFilter.params] : tools;
    const total = this.db
      .prepare(`SELECT COUNT(*) AS n FROM api_logs WHERE tool_name IN (${placeholders}) ${sourceAgentFilter}`)
      .get(...parameters) as { n: number };
    const rows = this.db
      .prepare(
        `SELECT api_logs.*
         FROM api_logs
         WHERE tool_name IN (${placeholders})
         ${sourceAgentFilter}
         ORDER BY called_at DESC, id DESC
         LIMIT ? OFFSET ?`
      )
      .all(...parameters, input.limit ?? 50, input.offset ?? 0) as SqlApiLogRow[];
    const denied = protectedRecords(this.db, true);
    return {
      logs: rows.map(row => protectApi(apiLogFromSql(row), denied)),
      total: total.n
    };
  }

  exportBundleTables(includeRawText = false, options: { includeApiLogs?: boolean } = {}): Record<string, Array<Record<string, unknown>>> {
    const tables: Record<string, Array<Record<string, unknown>>> = {};
    const denied = protectedRecords(this.db, true);
    for (const table of BUNDLE_TABLES) {
      if (table === "api_logs" && options.includeApiLogs === false) continue;
      const rows = this.db.prepare(`SELECT * FROM ${table}`).all() as Array<Record<string, unknown>>;
      tables[table] = rows.flatMap<Record<string, unknown>>((raw) => {
        if (table === "runtime_kv" && String(raw.key).startsWith(cleanupPrefix)) return [];
        const row = protectCopy(table,raw,denied);
        if (!row) return [];
        if (table === "memories" && denied.has(String(row.id))) {
          const stripped = stripImportedSkillBody(memoryFromSql(row as unknown as MemorySqlRow));
          row.memory_value = "";
          row.info_json = toJson(stripped.info);
          row.properties_json = toJson(stripped.properties);
        }
        const projected = table === "memory_change_log" ? compactHistoryChangeRow(row) : row;
        return serializeBundleRow(table, includeRawText ? projected : redactBundleRow(table, projected));
      });
    }
    return includeRawText ? tables : normalizeRedactedL3WorldModelBundle(tables);
  }

  importBundleTables(
    tables: Record<string, unknown>,
    options: {
      conflictStrategy?: "skip" | "replace" | "error";
    } = {}
  ): {
    inserted: Record<string, number>;
    skipped: Record<string, number>;
    replaced: Record<string, number>;
    migrationMap: Record<string, Record<string, string>>;
    conflicts: Array<{
      table: string;
      primaryKey: string;
      sourceId: string;
      targetId: string;
      action: "skipped" | "replaced" | "error";
    }>;
  } {
    const conflictStrategy = options.conflictStrategy ?? "skip";
    const result = {
      inserted: {} as Record<string, number>,
      skipped: {} as Record<string, number>,
      replaced: {} as Record<string, number>,
      migrationMap: {} as Record<string, Record<string, string>>,
      conflicts: [] as Array<{
        table: string;
        primaryKey: string;
        sourceId: string;
        targetId: string;
        action: "skipped" | "replaced" | "error";
      }>
    };
    this.db.transaction(() => {
      // Count accepted writes in bundle order, not input rows or later vector entries.
      const writtenMemories: string[] = [];
      const keptL3Units = this.existingL3Units(tables, conflictStrategy);
      // Unfinished work of a kept unit that this database does not have: its Sessions' traces must be
      // frozen again here, so their cursors are moved back below the first trace no batch here covers.
      const droppedL3Work: Array<{ sessionId: string; startTraceSeq: number }> = [];
      const hadRuntimeData = Boolean(this.db.prepare(`SELECT EXISTS(
        SELECT 1 FROM memories UNION ALL SELECT 1 FROM sessions UNION ALL
        SELECT 1 FROM raw_turns UNION ALL SELECT 1 FROM source_turn_captures
      )`).pluck().get());
      // Freeze target-local publication permission before imported rows can alter
      // current_scan_id or receive new local queue positions.
      const importsProfileJobs = Array.isArray(tables.evolution_jobs) &&
        tables.evolution_jobs.some(row => isRecordLike(row) && row.job_type === "project_environment_profile");
      const existingProjects = importsProfileJobs ? this.db.prepare(`SELECT project_id FROM l3_world_model_scopes
        WHERE project_id IS NOT NULL UNION SELECT project_id FROM l3_world_model_project_environment_state`)
        .all() as Array<{project_id: string}> : [];
      for (const row of existingProjects) ensureProjectEnvironmentScanBoundary(this.db, row.project_id, nowIso());
      const importedScanProjects = new Set<string>();
      const importedTraceTargets: Array<{batchId: string; field: L3WorldModelTargetField; scopeKey?: string}> = [];
      // Metadata-only bundles can arrive before their tasks and overwrite old
      // cleared markers. Preserve local intent before any imported rows change.
      preserveExistingL3FieldDeletions(this.db, nowIso());
      const replacingL3Data = conflictStrategy === "replace" &&
        ((Array.isArray(tables.l3_world_model_scopes) && tables.l3_world_model_scopes.length > 0) ||
         (Array.isArray(tables.memories) && tables.memories.some(row => isRecordLike(row) && row.memory_layer === "L3")));
      const protectedFieldOverrides = protectedL3FieldOverrideKeys(this.db,
        Array.isArray(tables.runtime_kv) ? tables.runtime_kv.filter(isRecordLike).map(row => row.key) : [], replacingL3Data);
      const acceptedL3Scopes = new Set<string>();
      const acceptedL3Memories = new Set<string>();
      for (const table of BUNDLE_TABLES) {
        const rows = Array.isArray(tables[table]) ? tables[table] as Array<Record<string, unknown>> : [];
        if (!rows.length) continue;
        // The schema is stable for this transaction. Reuse it for every
        // conflict probe and column selection, even for large bundles.
        const tableColumns = this.tableColumns(table);
        for (const row of rows) {
          // Runtime panel tokens belong to this database instance, never to an export.
          if (table === "runtime_kv" && (row.key === "panel_safety_token" || String(row.key).startsWith(cleanupPrefix))) continue;
          const defaults = applyBundleDefaults(table, deserializeBundleRow(row));
          const normalized = table === "memory_change_log" ? compactHistoryChangeRow(defaults) : defaults;
          const l3UnitKey = keptL3Units.size > 0 ? bundleRowL3UnitKey(table, normalized) : null;
          if (l3UnitKey && keptL3Units.has(l3UnitKey)) {
            if (table === "l3_unit_batches" && normalized.status !== "applied" && typeof normalized.id === "string" &&
                !this.rowExists("l3_unit_batches", ["id"], [normalized.id]) &&
                typeof normalized.session_id === "string" && typeof normalized.start_trace_seq === "number" &&
                typeof normalized.end_trace_seq === "number") {
              const unfrozen = this.firstUnfrozenL3Trace(normalized.session_id, normalized.start_trace_seq, normalized.end_trace_seq);
              if (unfrozen !== null) droppedL3Work.push({ sessionId: normalized.session_id, startTraceSeq: unfrozen });
            }
            if (table === "l3_units") {
              result.conflicts.push({ table, primaryKey: "unit_key", sourceId: l3UnitKey, targetId: l3UnitKey, action: "skipped" });
            }
            result.skipped[table] = (result.skipped[table] ?? 0) + 1;
            continue;
          }
          // A partial/older bundle can replace a raw turn while retaining newer
          // target memories. Its captured IDs cannot certify the target database.
          if (table === "raw_turns" && typeof normalized.message_payload_json === "string") {
            const payload = parseJson<unknown>(normalized.message_payload_json, undefined);
            if (isRecord(payload) && "captured_memory_ids" in payload) {
              delete payload.captured_memory_ids;
              normalized.message_payload_json = toJson(payload);
            }
          }
          const identity = bundleIdentity(table, normalized);
          if (identity) {
            recordMigrationMap(result.migrationMap, table, identity.sourceId, identity.sourceId);
          }
          const existed = identity !== undefined && this.rowExists(table, identity.columns, identity.values, tableColumns);
          if (table === "runtime_kv" && (isProjectEnvironmentScanBoundaryKey(normalized.key) ||
              isL3FieldDeletionBoundaryKey(normalized.key))) {
            // Local publication and deletion metadata cannot come from a bundle.
            result.skipped[table] = (result.skipped[table] ?? 0) + 1;
            continue;
          }
          if (table === "runtime_kv" && normalized.key === "source_turn_capture_activated_at") {
            const outcome = this.mergeSourceTurnActivation(normalized, hadRuntimeData);
            const counts = result[outcome];
            counts[table] = (counts[table] ?? 0) + 1;
            continue;
          }
          // Old override metadata must not redirect a locally deleted/rebound
          // field. Unprotected fields still follow the requested strategy.
          const protectedOverride = table === "runtime_kv" && typeof normalized.key === "string" &&
            protectedFieldOverrides.has(normalized.key);
          const currentOverride = protectedOverride ? this.db.prepare("SELECT value_json FROM runtime_kv WHERE key=?")
            .get(normalized.key) as {value_json: string} | undefined : undefined;
          // Full replace may already have accepted a different scope/memory.
          // Keep a usable local binding, but let paired valid metadata repair
          // an orphaned binding instead of permanently hiding the restored row.
          const keepOverride = protectedOverride &&
            (usableL3FieldOverride(this.db, String(normalized.key), currentOverride?.value_json) ||
             !usableL3FieldOverride(this.db, String(normalized.key), normalized.value_json));
          if (existed && (conflictStrategy === "skip" || (conflictStrategy === "replace" && keepOverride))) {
            result.conflicts.push({
              table,
              primaryKey: identity!.primaryKey,
              sourceId: identity!.sourceId,
              targetId: identity!.sourceId,
              action: "skipped"
            });
            result.skipped[table] = (result.skipped[table] ?? 0) + 1;
            continue;
          }
          if (existed && conflictStrategy === "error") {
            result.conflicts.push({
              table,
              primaryKey: identity!.primaryKey,
              sourceId: identity!.sourceId,
              targetId: identity!.sourceId,
              action: "error"
            });
            throw new Error(`import conflict for ${table}.${identity!.primaryKey}=${identity!.sourceId}`);
          }
          const columns = Object.keys(normalized)
            .filter((column) => tableColumns.includes(column));
          if (columns.length === 0) {
            continue;
          }
          const placeholders = columns.map(() => "?").join(", ");
          const values = columns.map((column) => normalizeBundleSqlValue(normalized[column]));
          const verb = conflictStrategy === "replace" ? "INSERT OR REPLACE" : "INSERT";
          cachedStatement(this.db, `${verb} INTO ${table} (${columns.join(", ")}) VALUES (${placeholders})`)
            .run(...values);
          if (table === "l3_world_model_scopes" && typeof normalized.scope_key === "string") acceptedL3Scopes.add(normalized.scope_key);
          if (table === "memories" && typeof normalized.id === "string") {
            if (normalized.memory_layer === "Skill") this.db.prepare("DELETE FROM runtime_kv WHERE key=? AND json_extract(value_json,'$.done')=1")
              .run(cleanupPrefix + normalized.id);
            writtenMemories.push(normalized.id);
            if (normalized.memory_layer === "L3") acceptedL3Memories.add(normalized.id);
          }
          if (table === "evolution_jobs" && normalized.job_type === "project_environment_profile" &&
              ["queued", "leased", "failed"].includes(String(normalized.status))) {
            const payload = parseJson<Record<string, unknown>>(String(normalized.payload_json), {});
            if (typeof payload.projectId === "string") importedScanProjects.add(payload.projectId);
          }
          if (table === "l3_world_model_batch_targets" &&
              typeof normalized.batch_id === "string" && isL3WorldModelTargetField(normalized.target_field)) {
            importedTraceTargets.push({batchId: normalized.batch_id, field: normalized.target_field});
          }
          if (table === "evolution_jobs" && normalized.job_type === "l3_world_model_update") {
            const payload = parseJson<Record<string, unknown>>(String(normalized.payload_json), {});
            if (typeof payload.batchId === "string" && isL3WorldModelTargetField(payload.targetField)) {
              importedTraceTargets.push({batchId: payload.batchId, field: payload.targetField,
                scopeKey: typeof normalized.scope_key === "string" ? normalized.scope_key : undefined});
            }
          }
          if (existed) {
            result.conflicts.push({
              table,
              primaryKey: identity!.primaryKey,
              sourceId: identity!.sourceId,
              targetId: identity!.sourceId,
              action: "replaced"
            });
            result.replaced[table] = (result.replaced[table] ?? 0) + 1;
          } else {
            result.inserted[table] = (result.inserted[table] ?? 0) + 1;
          }
        }
      }
      const rewind = this.db.prepare(
        `UPDATE l3_world_model_session_cursors SET last_scheduled_seq = MIN(last_scheduled_seq, ?) WHERE session_id = ?`
      );
      for (const work of droppedL3Work) rewind.run(work.startTraceSeq - 1, work.sessionId);
      if (replacingL3Data) repairRestoredL3FieldOverrides(this.db, protectedFieldOverrides, acceptedL3Scopes, acceptedL3Memories);
      for (const projectId of importedScanProjects) {
        if (!readProjectEnvironmentScanBoundary(this.db, projectId)) {
          // Imported pending work has no local publication grant. An explicit
          // new scan can acquire one without rewriting the imported task.
          revokeProjectEnvironmentScans(this.db, projectId, nowIso());
        }
      }
      for (const target of importedTraceTargets) {
        const batch = this.db.prepare("SELECT project_id FROM l3_world_model_evidence_batches WHERE id=?")
          .get(target.batchId) as {project_id: string | null} | undefined;
        // Jobs can arrive before their batch. An exact existing field scope
        // still proves the local range; absent evidence never expands it.
        const scope = !batch && target.scopeKey ? this.db.prepare(
          "SELECT project_id FROM l3_world_model_scopes WHERE scope_key || ':' || ? = ?"
        ).get(target.field, target.scopeKey) as {project_id: string | null} | undefined : undefined;
        const range = batch ?? scope;
        if (range && hasL3FieldDeletion(this.db, range.project_id, target.field)) {
          cancelL3WorldModelTraceTarget(this.db, target.batchId, target.field, nowIso());
        }
      }
      for (const [position, id] of writtenMemories.entries()) {
        maintainMemoryRelations(this.db, id, false);
        maintainMemoryFts(this.db, id, () => repairFts(this.db, "memories", id));
        // Beyond the cap the durable content marker owns the whole row,
        // including vectors imported in the next transaction.
        if (position < MAX_INLINE_IMPORT_MEMORIES) syncRecallIndex(this.db, id);
      }
      for (const row of Array.isArray(tables.user_memories) ? tables.user_memories : []) {
        if (row && typeof row.id === "string") repairFts(this.db,"user_memories",row.id);
      }
      resetSourceGeneration(this.db);
      invalidatePanelViews(this.db);
    })();
    this.scheduleLogTablesPrune();
    this.scheduleHistoryLogCompaction(true);
    return result;
  }

  /**
   * Row-by-row conflict handling cannot keep an L3 unit consistent (an old item could stay active
   * next to its imported successor), so a unit that already exists here is kept whole: the bundle's
   * rows for it (unit, items, batches, jobs, snapshot) are all skipped, as re-importing one's own
   * backup skips every other existing row. With conflictStrategy "error" the import fails instead.
   */
  private existingL3Units(tables: Record<string, unknown>, conflictStrategy: "skip" | "replace" | "error"): Set<string> {
    const rows = Array.isArray(tables.l3_units) ? tables.l3_units as Array<Record<string, unknown>> : [];
    const exists = this.db.prepare(`SELECT 1 FROM l3_units WHERE unit_key = ?`).pluck();
    const kept = new Set<string>();
    for (const row of rows) {
      const unitKey = deserializeBundleRow(row).unit_key;
      if (typeof unitKey !== "string" || !exists.get(unitKey)) continue;
      if (conflictStrategy === "error") throw new Error(`import conflict: l3 unit already exists: ${unitKey}`);
      kept.add(unitKey);
    }
    return kept;
  }

  private mergeSourceTurnActivation(
    row: Record<string, unknown>,
    hadRuntimeData: boolean
  ): "inserted" | "replaced" | "skipped" {
    const imported = typeof row.value_json === "string" ? parseJson<unknown>(row.value_json, undefined) : undefined;
    if (typeof imported !== "string" || !Number.isFinite(Date.parse(imported))) {
      throw new Error("invalid source turn activation boundary in bundle");
    }
    const key = "source_turn_capture_activated_at";
    const existing = this.getKv(key);
    if (existing && (typeof existing.value !== "string" || !Number.isFinite(Date.parse(existing.value)))) {
      throw new Error("invalid source turn activation boundary in target database");
    }
    // A new database contains only the automatically initialized boundary. A full restore
    // inherits the backup's original start. Merging into existing data must never widen
    // the historical capture window of either database; known identities remain reusable.
    if (existing && (existing.value === imported ||
        (hadRuntimeData && Date.parse(existing.value as string) >= Date.parse(imported)))) {
      return "skipped";
    }
    this.setKv(key, imported, typeof row.updated_at === "string" ? row.updated_at : nowIso());
    return existing ? "replaced" : "inserted";
  }


  /**
   * The first trace in [start, end] that no batch of this database froze, or null when all were
   * (an earlier import of the same bundle refroze them). A batch counts only if it froze the turn now
   * at that position: a replace import can put another turn there, which a batch reading its frozen
   * ids would leave out.
   */
  private firstUnfrozenL3Trace(sessionId: string, start: number, end: number): number | null {
    const covered = this.db.prepare(
      `SELECT EXISTS(
         SELECT 1 FROM l3_world_model_input_traces t JOIN l3_unit_batches b
           ON b.session_id = t.session_id AND b.start_trace_seq <= t.trace_seq AND b.end_trace_seq >= t.trace_seq
         WHERE t.session_id = ? AND t.trace_seq = ?
           AND EXISTS(SELECT 1 FROM json_each(b.l1_memory_ids_json) WHERE value = t.l1_memory_id)
           AND EXISTS(SELECT 1 FROM json_each(b.raw_turn_ids_json) WHERE value = t.raw_turn_id)
       )`
    ).pluck();
    for (let seq = start; seq <= end; seq += 1) {
      if (!covered.get(sessionId, seq)) return seq;
    }
    return null;
  }
  private rowExists(
    table: BundleTableName, columns: string[], values: Array<string | number>, tableColumns = this.tableColumns(table)
  ): boolean {
    if (columns.length === 0 || columns.some((column) => !tableColumns.includes(column))) {
      return false;
    }
    const where = columns.map((column) => `${column} = ?`).join(" AND ");
    const row = cachedStatement(this.db, `SELECT 1 AS ok FROM ${table} WHERE ${where} LIMIT 1`).get(...values) as
      | { ok: number }
      | undefined;
    return Boolean(row);
  }

  private tableColumns(table: BundleTableName): string[] {
    return (this.db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>)
      .map((column) => column.name);
  }

  private scheduleLogTablesPrune(): void {
    this.scheduleLogTablePrune("api_logs");
    this.scheduleLogTablePrune("memory_change_log");
    this.scheduleLogTablePrune("audit_logs");
  }

  private scheduleLogTablePruneAfterInsert(table: LogTableName, insertedRowid: number): void {
    if (insertedRowid <= LOG_TABLE_RETENTION_LIMIT) {
      return;
    }
    this.scheduleLogTablePrune(table);
  }

  private scheduleLogTablePrune(table: LogTableName): void {
    if (this.scheduledLogPrunes.has(table)) {
      return;
    }
    this.scheduledLogPrunes.add(table);
    withoutJobLeaseGuard(() => setImmediate(() => {
      this.scheduledLogPrunes.delete(table);
      try {
        this.pruneLogTable(table);
      } catch {
        // Log retention is best-effort and must not affect memory write paths.
      }
    }));
  }

  private pruneLogTable(table: LogTableName): number {
    const result = this.db
      .prepare(
        `DELETE FROM ${table}
         WHERE rowid IN (
           SELECT rowid
           FROM ${table}
           ORDER BY ${LOG_TABLE_RETENTION_ORDER[table]}
           LIMIT -1 OFFSET ?
         )`
      )
      .run(LOG_TABLE_RETENTION_LIMIT);
    return result.changes;
  }

  insertArtifact(input: {
    id?: string;
    sessionId?: string;
    episodeId?: string;
    rawTurnId?: string;
    userId: string;
    kind: string;
    uri?: string;
    payload: unknown;
    createdAt?: string;
  }): string {
    const id = input.id ?? newId("artifact");
    this.db
      .prepare(
        `INSERT INTO artifacts (
          id, session_id, episode_id, raw_turn_id, user_id, kind, uri,
          payload_json, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        id,
        input.sessionId ?? null,
        input.episodeId ?? null,
        input.rawTurnId ?? null,
        input.userId,
        input.kind,
        input.uri ?? null,
        toJson(input.payload),
        input.createdAt ?? nowIso()
      );
    return id;
  }
}

export class L3WorldModelScopeWorkspaceConflictError extends Error {
  constructor() {
    super("l3_world_model_scope_workspace_conflict");
    this.name = "L3WorldModelScopeWorkspaceConflictError";
  }
}

function l3FieldStateKey(projectId: string | null, field: L3WorldModelFieldName): string {
  return `l3_field_override_v1:${JSON.stringify([projectId, field])}`;
}

function usableL3FieldOverride(db: Database.Database, key: string, valueJson: unknown): boolean {
  const identity = l3FieldOverrideIdentity(key);
  if (!identity || typeof valueJson !== "string") return false;
  const state = parseJson<{cleared?: unknown; revision?: unknown; memoryId?: unknown} | undefined>(valueJson, undefined);
  if (!state || typeof state.cleared !== "boolean" || typeof state.revision !== "string") return false;
  if (state.cleared) return true;
  if (typeof state.memoryId !== "string") return false;
  const [projectId, field] = identity;
  const memory = boundL3FieldMemory(db, projectId, state.memoryId);
  return !!memory && fieldsFromL3WorldModelMemory(memory)[l3WorldModelFieldProperty(field)] !== null;
}

function boundL3FieldMemory(db: Database.Database, projectId: string | null, memoryId: string): MemoryRow | undefined {
  const projects = sharedProjectIds(db, projectId);
  const row = db.prepare(`SELECT m.*,s.project_id AS scope_project_id FROM memories m
    JOIN l3_world_model_scopes s ON s.memory_id=m.id AND s.user_id=m.user_id
    WHERE m.id=? AND m.user_id=? AND m.memory_layer='L3' AND m.status='activated' AND m.deleted_at IS NULL
      AND ${projectId === null ? "s.project_id IS NULL" : "s.project_id IN (SELECT value FROM json_each(?))"}`)
    .get(memoryId, DEVICE_MEMORY_OWNER, ...(projectId === null ? [] : [JSON.stringify(projects)])) as
      (MemorySqlRow & {scope_project_id: string | null}) | undefined;
  if (!row) return undefined;
  const memory = memoryFromSql(row);
  try { validateL3WorldModelMemory(memory, DEVICE_MEMORY_OWNER, row.scope_project_id); }
  catch { return undefined; }
  return memory;
}

/** Data-only replace must also reconcile the binding retained by an earlier
 * metadata-only import. Only actually accepted, validated scopes/rows qualify. */
function repairRestoredL3FieldOverrides(db: Database.Database, keys: Set<string>, scopes: Set<string>, memories: Set<string>): void {
  if (!scopes.size && !memories.size) return;
  for (const key of keys) {
    const current = db.prepare("SELECT value_json FROM runtime_kv WHERE key=?").get(key) as {value_json: string} | undefined;
    if (!current || usableL3FieldOverride(db, key, current.value_json)) continue;
    const identity = l3FieldOverrideIdentity(key);
    if (!identity) continue;
    const [projectId, field] = identity;
    const rows = db.prepare(`SELECT scope_key,project_id,memory_id FROM l3_world_model_scopes
      WHERE user_id=? AND (scope_key IN (SELECT value FROM json_each(?)) OR memory_id IN (SELECT value FROM json_each(?)))
        AND project_id IS ? ORDER BY scope_key`)
      .all(DEVICE_MEMORY_OWNER, JSON.stringify([...scopes]), JSON.stringify([...memories]), projectId) as
        Array<{scope_key: string; project_id: string | null; memory_id: string | null}>;
    for (const scope of rows) {
      const memory = scope.memory_id ? boundL3FieldMemory(db, projectId, scope.memory_id) : undefined;
      // Only positive restored field evidence can repair a value binding.
      // Partial/alias/empty scope data is not an explicit field deletion.
      if (!memory || fieldsFromL3WorldModelMemory(memory)[l3WorldModelFieldProperty(field)] === null) continue;
      db.prepare("UPDATE runtime_kv SET value_json=?,updated_at=? WHERE key=?")
        .run(toJson({cleared: false, memoryId: memory.id, revision: newId("l3revision")}), nowIso(), key);
      break;
    }
  }
}

const L3_FIELD_NAMES: L3WorldModelFieldName[] = ["general_rules_and_safety_constraints", "project_environment_profile", "project_contract", "domain_knowledge"];

const L3_BATCH_RAW_TURNS = 20;

export class L3WorldModelRepository {
  /** When it returns a machine id, frozen batches go to the new L3 (field cognition) instead. */
  private fieldCognitionMachineId?: () => string | null;

  constructor(
    private readonly db: Database.Database,
    private readonly memories: MemoryRepository,
    private readonly l3Field?: L3FieldRepository
  ) {}

  routeBatchesToFieldCognition(machineId: () => string | null): void {
    this.fieldCognitionMachineId = machineId;
  }

  *recoverySessionPages(limit: number): Generator<Array<{ cursor: number; id: string }>> {
    // Later sessions use the normal capture/close path; continuous arrivals must not prolong startup.
    const end = this.db.prepare("SELECT MAX(rowid) FROM sessions").pluck().get() as number | null;
    const page = this.db.prepare("SELECT rowid AS cursor, id FROM sessions WHERE rowid > ? AND rowid <= ? ORDER BY rowid LIMIT ?");
    let cursor = 0;
    while (end !== null && cursor < end) {
      const rows = page.all(cursor, end, limit) as Array<{ cursor: number; id: string }>;
      if (!rows.length) break;
      cursor = rows[rows.length - 1]!.cursor;
      yield rows;
    }
  }

  /** Re-read the session and its committed cursor inside each recovery transaction. */
  recoverUnfrozenSession(sessionId: string, armIdle: (lastActivityAt: string) => void): { pending: boolean; more: boolean } {
    const session = this.db.prepare(`SELECT s.status, COALESCE(c.last_scheduled_seq, 0) AS cursor
      FROM sessions s LEFT JOIN l3_world_model_session_cursors c ON c.session_id=s.id
      WHERE s.id=? AND json_extract(s.meta_json,'$.l3_world_model_protocol_version')=2`)
      .get(sessionId) as { status: string; cursor: number } | undefined;
    if (!session) return { pending: false, more: false };
    if (session.status === "open") {
      const pending = this.db.prepare("SELECT 1 FROM l3_world_model_input_traces WHERE session_id=? AND trace_seq>? LIMIT 1")
        .get(sessionId, session.cursor);
      if (pending) {
        const lastActivityAt = this.db.prepare("SELECT MAX(created_at) FROM l3_world_model_input_traces WHERE session_id=?")
          .pluck().get(sessionId) as string;
        armIdle(lastActivityAt);
      }
      return { pending: !!pending, more: false };
    }

    // Freeze one ordinary L3 batch per commit, including every adjacent trace of its last raw turn.
    const traces = this.db.prepare(`SELECT raw_turn_id, l1_memory_id FROM l3_world_model_input_traces
      WHERE session_id=? AND trace_seq>? ORDER BY trace_seq`).iterate(sessionId, session.cursor) as
      Iterable<{ raw_turn_id: string; l1_memory_id: string }>;
    let rawTurns = 0;
    let previous: string | undefined;
    let through: string | undefined;
    let more = false;
    for (const trace of traces) {
      if (trace.raw_turn_id !== previous && ++rawTurns > L3_BATCH_RAW_TURNS) {
        more = true;
        break;
      }
      previous = trace.raw_turn_id;
      through = trace.l1_memory_id;
    }
    if (through) this.freezeBatches({ sessionId, trigger: "session_close", throughL1MemoryId: through });
    return { pending: through !== undefined, more };
  }

  /**
   * New L3 only: hand a closed task's turns to L3. Called wherever a task closes, so a conversation that
   * simply stops (idle, or the user ended the topic) still reaches L3; what is already frozen is skipped.
   * With the switch off nothing changes.
   */
  freezeClosedTask(input: { sessionId: string; episodeId: string; trigger: L3WorldModelBatchTrigger; at?: string }): void {
    if (!this.l3Field || !this.fieldCognitionMachineId?.()) return;
    const row = this.db.prepare(`SELECT * FROM sessions WHERE id = ?`).get(input.sessionId) as SqlSessionRow | undefined;
    if (!row || sessionFromSql(row).meta.l3_world_model_protocol_version !== 2) return;
    this.freezeBatches({ sessionId: input.sessionId, trigger: input.trigger, episodeId: input.episodeId, at: input.at });
  }

  getScope(userId: string, projectId?: string | null): L3WorldModelScopeRecord | undefined {
    void userId;
    return this.getOwnedScope(DEVICE_MEMORY_OWNER, projectId);
  }

  /** Exact persisted ownership, reserved for validated pre-upgrade jobs. */
  getOwnedScope(userId: string, projectId?: string | null): L3WorldModelScopeRecord | undefined {
    const row = this.db.prepare(
      `SELECT * FROM l3_world_model_scopes
       WHERE user_id = ? AND project_id IS ?`
    ).get(userId, projectId ?? null) as SqlL3WorldModelScopeRow | undefined;
    if (!row) return undefined;
    const scope = l3WorldModelScopeFromSql(row);
    if (scope.scopeKey !== l3WorldModelScopeKey(userId, projectId)) {
      throw new Error("corrupt L3 World Model scope ownership");
    }
    return scope;
  }

  ensureScope(userId: string, projectId?: string | null, at = nowIso()): L3WorldModelScopeRecord {
    userId = DEVICE_MEMORY_OWNER;
    const scopeKey = l3WorldModelScopeKey(userId, projectId);
    this.db.prepare(
      `INSERT INTO l3_world_model_scopes (
         scope_key, user_id, project_id, memory_id, next_scope_seq, updated_at
       ) VALUES (?, ?, ?, NULL, 1, ?)
       ON CONFLICT(scope_key) DO NOTHING`
    ).run(scopeKey, userId, projectId ?? null, at);
    const scope = this.getScope(userId, projectId);
    if (!scope || scope.scopeKey !== scopeKey || scope.userId !== userId || (scope.projectId ?? null) !== (projectId ?? null)) {
      throw new Error("corrupt L3 World Model scope ownership");
    }
    return scope;
  }

  bindWorkspaceUri(
    userId: string,
    projectId: string,
    workspaceUri: WorkspaceUri,
    at = nowIso()
  ): L3WorldModelScopeRecord {
    const scope = this.ensureScope(userId, projectId, at);
    if (scope.workspaceUri && scope.workspaceUri !== workspaceUri) {
      throw new L3WorldModelScopeWorkspaceConflictError();
    }
    if (!scope.workspaceUri) {
      this.db.prepare(
        `UPDATE l3_world_model_scopes
         SET workspace_uri = ?, updated_at = ?
         WHERE scope_key = ? AND workspace_uri IS NULL`
      ).run(workspaceUri, at, scope.scopeKey);
    }
    const bound = this.getScope(userId, projectId);
    if (!bound || bound.workspaceUri !== workspaceUri) {
      throw new L3WorldModelScopeWorkspaceConflictError();
    }
    return bound;
  }

  getScopesByMemoryIds(memoryIds: readonly string[]): L3WorldModelScopeRecord[] {
    const ids = uniq(memoryIds.filter(Boolean));
    if (ids.length === 0) return [];
    const placeholders = ids.map(() => "?").join(", ");
    return (this.db.prepare(
      `SELECT * FROM l3_world_model_scopes WHERE memory_id IN (${placeholders})`
    ).all(...ids) as SqlL3WorldModelScopeRow[]).map(l3WorldModelScopeFromSql);
  }

  registerInputTrace(input: {
    sessionId: string;
    l1MemoryId: string;
    rawTurnId: string;
    episodeId?: string | null;
    createdAt?: string;
  }): L3WorldModelInputTraceRecord {
    const session = this.requireV2Session(input.sessionId);
    const existing = this.db.prepare(
      `SELECT * FROM l3_world_model_input_traces
       WHERE session_id = ? AND l1_memory_id = ?`
    ).get(input.sessionId, input.l1MemoryId) as SqlL3WorldModelInputTraceRow | undefined;
    if (existing) return l3WorldModelInputTraceFromSql(existing);
    const next = this.db.prepare(
      `SELECT COALESCE(MAX(trace_seq), 0) + 1 AS trace_seq
       FROM l3_world_model_input_traces WHERE session_id = ?`
    ).get(session.id) as { trace_seq: number };
    const createdAt = input.createdAt ?? nowIso();
    this.db.prepare(
      `INSERT INTO l3_world_model_input_traces (
         session_id, trace_seq, l1_memory_id, raw_turn_id, episode_id, created_at
       ) VALUES (?, ?, ?, ?, ?, ?)`
    ).run(session.id, next.trace_seq, input.l1MemoryId, input.rawTurnId, input.episodeId ?? null, createdAt);
    return {
      sessionId: session.id,
      traceSeq: next.trace_seq,
      l1MemoryId: input.l1MemoryId,
      rawTurnId: input.rawTurnId,
      episodeId: input.episodeId ?? undefined,
      createdAt
    };
  }

  /** Register retained native-scan history on its existing IDs when its Session first adopts v2. */
  backfillSourceInputTraces(sessionId: string): number {
    const session = this.requireV2Session(sessionId);
    // Keep L1 outermost: resolve each retained raw-turn reference by ID, not every L1 per raw turn.
    // A migrated capture ledger may retain the submitting account, while an old Session can contain
    // retained account-owned turns and new device-owned turns. Require each raw/L1 pair to have the
    // same allowed owner and native identity; never rewrite the Session or capture provenance.
    const rows = this.db.prepare(
      `SELECT DISTINCT r.id AS rawTurnId, r.episode_id AS episodeId, r.created_at AS createdAt, m.id AS l1MemoryId
       FROM memories m
       CROSS JOIN raw_turns r ON r.id IN (json_extract(m.info_json, '$.raw_turn_id'), json_extract(m.properties_json, '$.internal_info.trace.raw_turn_id'))
         AND r.session_id = m.session_id AND r.user_id = m.user_id
       CROSS JOIN source_turn_captures c ON c.source = ? AND c.profile_id = ?
         AND c.namespace_key = ? AND c.conversation_id = ? AND c.turn_id = r.turn_id
         AND c.raw_turn_id = r.id AND c.session_id = r.session_id
       WHERE m.session_id = ? AND m.user_id IN (?, ?) AND m.memory_layer = 'L1'
         AND r.deleted_at IS NULL AND r.redacted_at IS NULL
         AND m.deleted_at IS NULL AND m.status != 'deleted'
         AND json_extract(m.properties_json, '$.internal_info.capture_decision.status') IS NOT 'rejected'
         AND NOT EXISTS (SELECT 1 FROM l3_world_model_input_traces t WHERE t.session_id = r.session_id AND t.l1_memory_id = m.id)
       ORDER BY r.created_at, r.id, m.created_at, m.id`
    ).all(session.source, session.profileId, session.meta.source_namespace_key ?? null,
      session.conversationId ?? session.hostSessionKey ?? null, session.id, session.userId, DEVICE_MEMORY_OWNER) as Array<{
      rawTurnId: string; episodeId: string | null; createdAt: string; l1MemoryId: string;
    }>;
    for (const row of rows) this.registerInputTrace({ sessionId, ...row });
    return rows.length;
  }

  traceHead(sessionId: string): L3WorldModelTraceHeadResponse {
    this.requireV2Session(sessionId);
    const row = this.db.prepare(
      `SELECT l1_memory_id, trace_seq
       FROM l3_world_model_input_traces
       WHERE session_id = ?
       ORDER BY trace_seq DESC LIMIT 1`
    ).get(sessionId) as { l1_memory_id: string; trace_seq: number } | undefined;
    return row
      ? { throughL1MemoryId: row.l1_memory_id, traceSeq: row.trace_seq }
      : { throughL1MemoryId: null, traceSeq: null };
  }

  inputTraceByL1MemoryId(
    sessionId: string,
    l1MemoryId: string
  ): L3WorldModelInputTraceRecord | undefined {
    this.requireV2Session(sessionId);
    const row = this.db.prepare(
      `SELECT * FROM l3_world_model_input_traces
       WHERE session_id = ? AND l1_memory_id = ?`
    ).get(sessionId, l1MemoryId) as SqlL3WorldModelInputTraceRow | undefined;
    return row ? l3WorldModelInputTraceFromSql(row) : undefined;
  }

  /** Highest trace sequence registered for a Session, or 0 when it has none. */
  maxInputTraceSeq(sessionId: string): number {
    const row = this.db.prepare(
      `SELECT COALESCE(MAX(trace_seq), 0) AS trace_seq
       FROM l3_world_model_input_traces WHERE session_id = ?`
    ).get(sessionId) as { trace_seq: number };
    return Number(row.trace_seq);
  }

  /** Input traces for a Session in an inclusive trace sequence range, ascending. */
  listInputTracesInRange(
    sessionId: string,
    afterTraceSeq: number,
    throughTraceSeq: number
  ): L3WorldModelInputTraceRecord[] {
    return (this.db.prepare(
      `SELECT * FROM l3_world_model_input_traces
       WHERE session_id = ? AND trace_seq > ? AND trace_seq <= ?
       ORDER BY trace_seq ASC`
    ).all(sessionId, afterTraceSeq, throughTraceSeq) as SqlL3WorldModelInputTraceRow[])
      .map(l3WorldModelInputTraceFromSql);
  }

  /** Most recent input trace timestamp, used as the real last activity of a Session. */
  latestInputTraceCreatedAt(sessionId: string): string | undefined {
    const row = this.db.prepare(
      `SELECT created_at FROM l3_world_model_input_traces
       WHERE session_id = ?
       ORDER BY trace_seq DESC LIMIT 1`
    ).get(sessionId) as { created_at: string } | undefined;
    return row?.created_at;
  }

  freezeBatches(input: {
    sessionId: string;
    trigger: L3WorldModelBatchTrigger;
    throughL1MemoryId?: string;
    episodeId?: string;
    at?: string;
  }): FreezeL3WorldModelBatchesResult {
    return this.db.transaction(() => this.freezeBatchesInTransaction(input))();
  }

  /** Freeze L3 batches and run boundary-owned work in the same transaction. */
  freezeBatchesWithCallback(
    input: {
      sessionId: string;
      trigger: L3WorldModelBatchTrigger;
      throughL1MemoryId?: string;
      episodeId?: string;
      at?: string;
    },
    callback: (result: FreezeL3WorldModelBatchesResult) => void
  ): FreezeL3WorldModelBatchesResult {
    return this.db.transaction(() => {
      const result = this.freezeBatchesInTransaction(input);
      callback(result);
      return result;
    })();
  }

  getBatch(batchId: string): L3WorldModelEvidenceBatchRecord | undefined {
    const row = this.db.prepare(
      `SELECT * FROM l3_world_model_evidence_batches WHERE id = ?`
    ).get(batchId) as SqlL3WorldModelEvidenceBatchRow | undefined;
    return row ? l3WorldModelEvidenceBatchFromSql(row) : undefined;
  }

  getTarget(batchId: string, targetField: L3WorldModelTargetField): L3WorldModelBatchTargetRecord | undefined {
    const row = this.db.prepare(
      `SELECT * FROM l3_world_model_batch_targets
       WHERE batch_id = ? AND target_field = ?`
    ).get(batchId, targetField) as SqlL3WorldModelBatchTargetRow | undefined;
    return row ? l3WorldModelBatchTargetFromSql(row) : undefined;
  }

  listBatchTraces(batchId: string): L3WorldModelInputTraceRecord[] {
    const batch = this.getBatch(batchId);
    if (!batch) return [];
    return (this.db.prepare(
      `SELECT *
       FROM l3_world_model_input_traces
       WHERE session_id = ? AND trace_seq >= ? AND trace_seq <= ?
       ORDER BY trace_seq ASC`
    ).all(batch.sessionId, batch.startTraceSeq, batch.endTraceSeq) as SqlL3WorldModelInputTraceRow[])
      .map(l3WorldModelInputTraceFromSql);
  }

  getMemory(userId: string, projectId?: string | null): MemoryRow | undefined {
    const scope = this.getScope(userId, projectId);
    if (!scope?.memoryId) return undefined;
    const memory = this.memories.get(scope.memoryId);
    if (!memory) throw new Error(`corrupt L3 World Model scope memory: ${scope.memoryId}`);
    validateL3WorldModelMemory(memory, scope.userId, projectId);
    return memory;
  }

  sharedProjectIds(projectId: string | null): Array<string | null> {
    return sharedProjectIds(this.db, projectId);
  }

  sharedMemories(projectId: string | null): MemoryRow[] {
    const projects = sharedProjectIds(this.db, projectId);
    const rows = this.db.prepare(`
      SELECT memory_id, user_id, project_id FROM l3_world_model_scopes
      WHERE ${projectId === null ? "project_id IS NULL" : `project_id IN (${projects.map(() => "?").join(",")})`}
      AND memory_id IS NOT NULL ORDER BY scope_key
    `).all(...(projectId === null ? [] : projects)) as Array<{ memory_id: string; user_id: string; project_id: string | null }>;
    return rows.flatMap(row => {
      const memory = this.memories.get(row.memory_id);
      if (!memory || memory.status !== "activated" || memory.deletedAt || !isL3WorldModelV2Memory(memory)) return [];
      validateL3WorldModelMemory(memory, row.user_id, row.project_id);
      return [memory];
    });
  }

  /** One effective-field rule for model input, context injection and commit checks. */
  effectiveFields(projectId: string | null): {fields: L3WorldModelFields; memories: MemoryRow[]; revisions: Record<keyof L3WorldModelFields, string>; sources: Record<keyof L3WorldModelFields, string[]>} {
    const memories = this.sharedMemories(projectId);
    const canonicalProject = sharedProjectIdentity(this.db, projectId).deviceProjectId;
    const fields = emptyL3WorldModelFields();
    const revisions = {} as Record<keyof L3WorldModelFields, string>;
    const sources = {} as Record<keyof L3WorldModelFields, string[]>;
    const used = new Map<string, MemoryRow>();
    for (const target of L3_FIELD_NAMES) {
      const property = l3WorldModelFieldProperty(target);
      const marker = this.db.prepare("SELECT value_json FROM runtime_kv WHERE key = ?")
        .get(l3FieldStateKey(canonicalProject, target)) as {value_json:string} | undefined;
      let candidates: MemoryRow[];
      if (marker) {
        const state = parseJson<{memoryId?: string; cleared: boolean; revision: string} | undefined>(marker.value_json, undefined);
        if (!state || typeof state.cleared !== "boolean" || typeof state.revision !== "string") throw new Error("corrupt L3 field override");
        const memory = state.memoryId ? this.memories.get(state.memoryId) : undefined;
        candidates = state.cleared ? [] : memories.filter(row => row.id === memory?.id && row.userId === DEVICE_MEMORY_OWNER);
        // An explicit clear never falls back to historical content.
        revisions[property] = state.revision;
      } else {
        const device = memories.filter(row => row.userId === DEVICE_MEMORY_OWNER && fieldsFromL3WorldModelMemory(row)[property] !== null);
        candidates = device.length ? device.slice(0, 1) : memories.filter(row => row.userId !== DEVICE_MEMORY_OWNER);
        revisions[property] = "unwritten";
      }
      const values: string[] = [];
      sources[property] = [];
      for (const memory of candidates) {
        const value = fieldsFromL3WorldModelMemory(memory)[property];
        if (value === null) continue;
        if (target === "project_environment_profile") {
          const storedProject = memory.info.project_id;
          const scanId = memory.info.project_environment_applied_scan_id;
          if (typeof storedProject !== "string" || typeof scanId !== "string" || !scanId) continue;
          const applied = this.db.prepare(`SELECT applied_scan_id FROM l3_world_model_project_environment_state
            WHERE user_id = ? AND project_id = ?`).get(memory.userId, storedProject) as {applied_scan_id:string | null} | undefined;
          if (applied?.applied_scan_id !== scanId) continue;
        }
        values.push(value); used.set(memory.id, memory);
        sources[property].push(memory.id);
      }
      fields[property] = values.length ? values.join("\n\n") : null;
      revisions[property] = sha256Hex(canonicalJson([revisions[property]!, fields[property]]));
    }
    return {fields, memories: [...used.values()], revisions, sources};
  }

  fields(userId: string, projectId?: string | null): L3WorldModelFields {
    void userId;
    return this.effectiveFields(projectId ?? null).fields;
  }

  private fieldStateKey(projectId: string | null, field: L3WorldModelFieldName): string {
    const canonical = sharedProjectIdentity(this.db, projectId).deviceProjectId;
    return l3FieldStateKey(canonical, field);
  }

  private recordFieldState(projectId: string | null, field: L3WorldModelFieldName, cleared: boolean, at: string, memoryId?: string): void {
    this.db.prepare(`INSERT INTO runtime_kv (key,value_json,updated_at) VALUES (?,?,?)
      ON CONFLICT(key) DO UPDATE SET value_json=excluded.value_json,updated_at=excluded.updated_at`)
      .run(this.fieldStateKey(projectId, field), toJson({cleared, memoryId, revision:newId("l3revision")}), at);
  }

  upsertField(input: {
    userId: string;
    projectId?: string | null;
    targetField: L3WorldModelFieldName;
    value: string | null;
    eligibleL1MemoryIds?: string[];
    projectEnvironmentAppliedScanId?: string | null;
    at?: string;
    source?: string;
  }): MemoryRow | undefined {
    return this.db.transaction(() => this.upsertFieldInTransaction(input))();
  }

  applyTraceTarget(input: {
    batchId: string;
    targetField: L3WorldModelTargetField;
    operation: L3WorldModelTraceTargetOperation;
    value: string;
    expectedFieldHash: string;
    expectedProfileHash?: string;
    expectedFieldRevision?: string;
    expectedProfileRevision?: string;
    eligibleL1MemoryIds: string[];
    at?: string;
  }): ApplyL3WorldModelTraceTargetResult {
    return this.db.transaction(() => {
      const at = input.at ?? nowIso();
      const batch = this.getBatch(input.batchId);
      if (!batch) throw new Error(`L3 World Model batch not found: ${input.batchId}`);
      const target = this.getTarget(input.batchId, input.targetField);
      if (!target) throw new Error(`L3 World Model target not found: ${input.batchId}:${input.targetField}`);
      if (target.status === "applied") {
        return {
          alreadyApplied: true,
          noChange: target.noChange,
          memory: this.getMemory(batch.userId, batch.projectId)
        };
      }
      if (target.status === "dead_letter") {
        throw new Error(`L3 World Model target is terminal: ${input.batchId}:${input.targetField}`);
      }
      const expectedScopeKey = l3WorldModelFieldScopeKey(
        l3WorldModelScopeKey(batch.userId, batch.projectId),
        input.targetField
      );
      if (target.fieldScopeKey !== expectedScopeKey || target.scopeSeq !== batch.scopeSeq) {
        throw new Error("corrupt L3 World Model target ownership");
      }
      assertL3WorldModelFieldOwnership(batch.projectId ?? null, input.targetField);

      const snapshot = this.effectiveFields(batch.projectId ?? null);
      const fields = snapshot.fields;
      if ((input.expectedFieldRevision !== undefined && snapshot.revisions[l3WorldModelFieldProperty(input.targetField)] !== input.expectedFieldRevision) ||
          (input.expectedProfileRevision !== undefined && snapshot.revisions.projectEnvironmentProfile !== input.expectedProfileRevision)) {
        throw new Error("stale_l3_base");
      }
      const currentField = fields[l3WorldModelFieldProperty(input.targetField)];
      if (sha256Hex(currentField ?? "") !== input.expectedFieldHash) {
        throw new Error("stale_l3_base");
      }
      if (input.targetField !== "general_rules_and_safety_constraints") {
        if (!input.expectedProfileHash) throw new TypeError("project target requires expectedProfileHash");
        if (sha256Hex(fields.projectEnvironmentProfile ?? "") !== input.expectedProfileHash) {
          throw new Error("stale_l3_base");
        }
      }

      let noChange = false;
      let memory = this.getMemory(batch.userId, batch.projectId);
      if (input.operation === "noop") {
        if (input.value !== "") throw new TypeError("noop L3 World Model output must be empty");
        noChange = true;
      } else if (input.operation === "create") {
        if (currentField !== null || !input.value.trim()) {
          throw new TypeError("create L3 World Model output requires an empty base and non-empty value");
        }
        memory = this.upsertFieldInTransaction({
          userId: batch.userId,
          projectId: batch.projectId,
          targetField: input.targetField,
          value: input.value,
          eligibleL1MemoryIds: input.eligibleL1MemoryIds,
          at
        });
      } else {
        if (currentField === null || input.value === currentField) {
          throw new TypeError("update L3 World Model output requires a non-empty changed base");
        }
        memory = this.upsertFieldInTransaction({
          userId: batch.userId,
          projectId: batch.projectId,
          targetField: input.targetField,
          value: input.value || null,
          eligibleL1MemoryIds: input.eligibleL1MemoryIds,
          at
        });
      }
      this.db.prepare(
        `UPDATE l3_world_model_batch_targets
         SET status = 'applied', no_change = ?, applied_at = ?, updated_at = ?
         WHERE batch_id = ? AND target_field = ? AND status = 'queued'`
      ).run(noChange ? 1 : 0, at, at, input.batchId, input.targetField);
      updateL3WorldModelBatchTerminalOutcome(this.db, input.batchId, at);
      return { alreadyApplied: false, noChange, memory };
    })();
  }

  deleteScopeMemory(memoryId: string, at = nowIso()): DeleteL3WorldModelScopeResult | undefined {
    return this.db.transaction(() => {
      const scopeRow = this.db.prepare(
        `SELECT * FROM l3_world_model_scopes WHERE memory_id = ?`
      ).get(memoryId) as SqlL3WorldModelScopeRow | undefined;
      if (!scopeRow) return undefined;
      const scope = l3WorldModelScopeFromSql(scopeRow);
      const before = this.memories.get(memoryId);
      if (!before) throw new Error(`corrupt L3 World Model scope memory: ${memoryId}`);
      validateL3WorldModelMemory(before, scope.userId, scope.projectId);
      const snapshot = this.effectiveFields(scope.projectId ?? null);
      const deletesProfile = snapshot.sources.projectEnvironmentProfile.includes(memoryId);
      if (scope.projectId) {
        ensureProjectEnvironmentScanBoundary(this.db, scope.projectId, at);
        if (deletesProfile) {
          revokeProjectEnvironmentScans(this.db, scope.projectId, at);
        }
      }
      for (const field of L3_FIELD_NAMES) {
        const sources = snapshot.sources[l3WorldModelFieldProperty(field)];
        // Other records and explicit overrides keep their own field state.
        // Tombstone only a field whose entire effective value is being deleted.
        if (sources.length === 1 && sources[0] === memoryId) {
          this.recordFieldState(scope.projectId ?? null, field, true, at);
        }
      }
      const deleted = this.memories.softDelete(memoryId, at);
      if (!deleted) throw new Error(`failed to delete L3 World Model memory: ${memoryId}`);
      this.db.prepare(
        `UPDATE l3_world_model_scopes SET memory_id = NULL, updated_at = ? WHERE scope_key = ?`
      ).run(at, scope.scopeKey);

      // A device record may contain the effective fields for historical owners
      // and verified project aliases. Revoke only the fields it actually
      // supplied, using the existing persistent target terminal state so that
      // queued work, in-flight commits and retries all observe the same result.
      const revokedFields = L3_FIELD_NAMES.filter(field =>
        snapshot.sources[l3WorldModelFieldProperty(field)].includes(memoryId));
      for (const field of revokedFields) {
        if (isL3WorldModelTargetField(field)) recordL3FieldDeletion(this.db, scope.projectId ?? null, field, at);
      }
      const projects = this.sharedProjectIds(scope.projectId ?? null);
      const pendingTargets = this.db.prepare(
        `SELECT target.batch_id, target.target_field
         FROM l3_world_model_batch_targets AS target
         JOIN l3_world_model_evidence_batches AS batch ON batch.id = target.batch_id
         WHERE ${scope.projectId == null ? "batch.project_id IS NULL" : "batch.project_id IN (SELECT value FROM json_each(@projects))"}
           AND target.target_field IN (SELECT value FROM json_each(@fields))
           AND target.status = 'queued'`
      ).all({ ...(scope.projectId == null ? {} : {projects: toJson(projects)}), fields: toJson(revokedFields) }) as
        Array<{ batch_id: string; target_field: L3WorldModelTargetField }>;
      for (const target of pendingTargets) {
        cancelL3WorldModelTraceTarget(this.db, target.batch_id, target.target_field, at);
      }

      if (scope.projectId && deletesProfile) {
        this.db.prepare(
          `UPDATE evolution_jobs
           SET status = 'succeeded', leased_until = NULL, last_error = NULL, updated_at = ?
           WHERE job_type = 'project_environment_profile'
             AND user_id = ?
             AND json_extract(payload_json, '$.projectId') = ?
             AND status IN ('queued', 'failed')`
        ).run(at, scope.userId, scope.projectId);
        this.db.prepare(
          `UPDATE l3_world_model_project_environment_state
           SET project_kind = 'unknown', status = 'uninitialized', current_scan_id = NULL,
               applied_scan_id = NULL, fingerprint = NULL, last_error = NULL, updated_at = ?
           WHERE user_id = ? AND project_id = ?`
        ).run(at, scope.userId, scope.projectId);
      }
      return { before, deleted, scope };
    })();
  }

  insertImmutableJob(job: EvolutionJobRecord): EvolutionJobRecord {
    if (
      job.jobType !== "l3_world_model_update" &&
      job.jobType !== "project_environment_profile" &&
      job.jobType !== "l3_unit_update"
    ) {
      throw new TypeError("immutable L3 job must use an L3 World Model job type");
    }
    if (!job.dedupeKey) {
      throw new TypeError("immutable L3 job requires dedupeKey");
    }
    if (
      (job.jobType === "l3_world_model_update" || job.jobType === "l3_unit_update") &&
      (!job.scopeKey || job.scopeSeq === undefined)
    ) {
      throw new TypeError("L3 field update job requires scopeKey and scopeSeq");
    }
    if (job.jobType === "project_environment_profile" && (job.scopeKey || job.scopeSeq !== undefined)) {
      throw new TypeError("project environment job must not enter Trace field FIFO");
    }
    if (job.status !== "queued" || job.attempts !== 0) {
      throw new TypeError("immutable L3 job must start queued with zero attempts");
    }
    this.db.prepare(
      `INSERT INTO evolution_jobs (
         id, job_type, status, dedupe_key, user_id, session_id, episode_id,
         target_memory_id, scope_key, scope_seq, payload_json, attempts,
         max_attempts, leased_until, last_error, created_at, updated_at
       ) VALUES (
         @id, @jobType, @status, @dedupeKey, @userId, @sessionId, @episodeId,
         @targetMemoryId, @scopeKey, @scopeSeq, @payloadJson, @attempts,
         @maxAttempts, @leasedUntil, @lastError, @createdAt, @updatedAt
       )`
    ).run({
      ...job,
      sessionId: job.sessionId ?? null,
      episodeId: job.episodeId ?? null,
      targetMemoryId: job.targetMemoryId ?? null,
      scopeKey: job.scopeKey ?? null,
      scopeSeq: job.scopeSeq ?? null,
      payloadJson: toJson(job.payload),
      leasedUntil: job.leasedUntil ?? null,
      lastError: job.lastError ?? null
    });
    return job;
  }

  /** One new-L3 batch per chunk, run in order per machine through the l3_unit_update FIFO. */
  private freezeL3UnitBatch(
    session: SessionRecord,
    machineId: string,
    trigger: L3WorldModelBatchTrigger,
    chunk: readonly L3WorldModelInputTraceRecord[],
    at: string
  ): string {
    const batch = this.l3Field!.freezeUnitBatch({
      userId: session.userId,
      machineId,
      sessionId: session.id,
      trigger,
      startTraceSeq: chunk[0]!.traceSeq,
      endTraceSeq: chunk.at(-1)!.traceSeq,
      l1MemoryIds: chunk.map((trace) => trace.l1MemoryId),
      rawTurnIds: [...new Set(chunk.map((trace) => trace.rawTurnId))],
      at
    });
    this.insertImmutableJob({
      id: newId("job"),
      jobType: "l3_unit_update",
      status: "queued",
      dedupeKey: `l3_unit_update:${batch.id}`,
      userId: session.userId,
      sessionId: session.id,
      scopeKey: batch.machineUnitKey,
      scopeSeq: batch.scopeSeq,
      payload: { batchId: batch.id },
      attempts: 0,
      maxAttempts: 3,
      createdAt: at,
      updatedAt: at
    });
    return batch.id;
  }

  private freezeBatchesInTransaction(input: {
    sessionId: string;
    trigger: L3WorldModelBatchTrigger;
    throughL1MemoryId?: string;
    episodeId?: string;
    at?: string;
  }): FreezeL3WorldModelBatchesResult {
    const session = this.requireV2Session(input.sessionId);
    // Scanned history only ever goes to the new L3. While it is off (switched off after the scan), the
    // turns wait without moving the cursor, so they reach the new L3 once it is on again.
    if (session.meta.work_memory_disabled === true && !(this.l3Field && this.fieldCognitionMachineId?.())) {
      return { scheduled: false, batchIds: [], targetCount: 0 };
    }
    const at = input.at ?? nowIso();
    this.db.prepare(
      `INSERT INTO l3_world_model_session_cursors (session_id, last_scheduled_seq, updated_at)
       VALUES (?, 0, ?)
       ON CONFLICT(session_id) DO NOTHING`
    ).run(session.id, at);
    const cursor = this.db.prepare(
      `SELECT last_scheduled_seq FROM l3_world_model_session_cursors WHERE session_id = ?`
    ).get(session.id) as { last_scheduled_seq: number };

    let endTraceSeq: number;
    if (input.throughL1MemoryId) {
      const through = this.db.prepare(
        `SELECT trace_seq FROM l3_world_model_input_traces
         WHERE session_id = ? AND l1_memory_id = ?`
      ).get(session.id, input.throughL1MemoryId) as { trace_seq: number } | undefined;
      if (!through) throw new Error("through L1 memory does not belong to the L3 World Model session trace");
      endTraceSeq = through.trace_seq;
    } else if (input.trigger === "episode_idle_close" || input.episodeId) {
      // A new_task found by turn.judge.v1 after later turns were stored freezes
      // only through the old task's last trace.
      if (!input.episodeId) throw new TypeError("episode_idle_close requires episodeId");
      const end = this.db.prepare(
        `SELECT COALESCE(MAX(trace_seq), 0) AS trace_seq
         FROM l3_world_model_input_traces
         WHERE session_id = ? AND episode_id = ?`
      ).get(session.id, input.episodeId) as { trace_seq: number };
      endTraceSeq = end.trace_seq;
    } else {
      const end = this.db.prepare(
        `SELECT COALESCE(MAX(trace_seq), 0) AS trace_seq
         FROM l3_world_model_input_traces WHERE session_id = ?`
      ).get(session.id) as { trace_seq: number };
      endTraceSeq = end.trace_seq;
    }

    if (endTraceSeq <= cursor.last_scheduled_seq) {
      return {
        scheduled: false,
        throughL1MemoryId: input.throughL1MemoryId,
        throughTraceSeq: endTraceSeq || undefined,
        batchIds: [],
        targetCount: 0
      };
    }
    const traces = (this.db.prepare(
      `SELECT * FROM l3_world_model_input_traces
       WHERE session_id = ? AND trace_seq > ? AND trace_seq <= ?
       ORDER BY trace_seq ASC`
    ).all(session.id, cursor.last_scheduled_seq, endTraceSeq) as SqlL3WorldModelInputTraceRow[])
      .map(l3WorldModelInputTraceFromSql);
    if (traces.length === 0) {
      return { scheduled: false, batchIds: [], targetCount: 0 };
    }

    const chunks = splitL3TracesByRawTurn(traces, L3_BATCH_RAW_TURNS);
    const fieldMachineId = this.l3Field ? this.fieldCognitionMachineId?.() ?? null : null;
    if (fieldMachineId) {
      const batchIds = chunks.map((chunk) => this.freezeL3UnitBatch(session, fieldMachineId, input.trigger, chunk, at));
      this.db.prepare(
        `UPDATE l3_world_model_session_cursors
         SET last_scheduled_seq = ?, updated_at = ? WHERE session_id = ?`
      ).run(endTraceSeq, at, session.id);
      return {
        scheduled: true,
        throughL1MemoryId: traces.at(-1)?.l1MemoryId,
        throughTraceSeq: endTraceSeq,
        batchIds,
        targetCount: batchIds.length
      };
    }
    const scope = this.ensureScope(DEVICE_MEMORY_OWNER, session.projectId, at);
    const batchIds: string[] = [];
    let targetCount = 0;
    for (const chunk of chunks) {
      const claimed = this.db.prepare(
        `UPDATE l3_world_model_scopes
         SET next_scope_seq = next_scope_seq + 1, updated_at = ?
         WHERE scope_key = ?
         RETURNING next_scope_seq - 1 AS scope_seq`
      ).get(at, scope.scopeKey) as { scope_seq: number } | undefined;
      if (!claimed) throw new Error("failed to claim L3 World Model scope sequence");
      const l1MemoryIds = chunk.map((trace) => trace.l1MemoryId);
      const rawTurnIds = [...new Set(chunk.map((trace) => trace.rawTurnId))];
      const feedbackIds = this.feedbackIdsForBatch(l1MemoryIds, rawTurnIds);
      const payload = {
        scopeKey: scope.scopeKey,
        scopeSeq: claimed.scope_seq,
        userId: DEVICE_MEMORY_OWNER,
        projectId: session.projectId ?? null,
        sessionId: session.id,
        trigger: input.trigger,
        startTraceSeq: chunk[0]!.traceSeq,
        endTraceSeq: chunk.at(-1)!.traceSeq,
        l1MemoryIds,
        rawTurnIds,
        feedbackIds
      };
      const batchId = newId("l3wm_batch");
      const payloadHash = sha256Hex(canonicalJson(payload));
      this.db.prepare(
        `INSERT INTO l3_world_model_evidence_batches (
           id, scope_key, scope_seq, user_id, project_id, session_id, trigger,
           start_trace_seq, end_trace_seq, l1_memory_ids_json, raw_turn_ids_json,
           feedback_ids_json, payload_hash, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        batchId,
        scope.scopeKey,
        claimed.scope_seq,
        DEVICE_MEMORY_OWNER,
        session.projectId ?? null,
        session.id,
        input.trigger,
        payload.startTraceSeq,
        payload.endTraceSeq,
        toJson(l1MemoryIds),
        toJson(rawTurnIds),
        toJson(feedbackIds),
        payloadHash,
        at,
        at
      );
      const targetFields: L3WorldModelTargetField[] = session.projectId
        ? ["project_contract", "domain_knowledge"]
        : ["general_rules_and_safety_constraints"];
      for (const targetField of targetFields) {
        const fieldScopeKey = l3WorldModelFieldScopeKey(scope.scopeKey, targetField);
        this.db.prepare(
          `INSERT INTO l3_world_model_batch_targets (
             batch_id, target_field, field_scope_key, scope_seq, status, no_change, updated_at
           ) VALUES (?, ?, ?, ?, 'queued', 0, ?)`
        ).run(batchId, targetField, fieldScopeKey, claimed.scope_seq, at);
        this.insertImmutableJob({
          id: newId("job"),
          jobType: "l3_world_model_update",
          status: "queued",
          dedupeKey: `l3_world_model:${batchId}:${targetField}`,
          userId: DEVICE_MEMORY_OWNER,
          sessionId: session.id,
          scopeKey: fieldScopeKey,
          scopeSeq: claimed.scope_seq,
          payload: { batchId, targetField },
          attempts: 0,
          maxAttempts: 3,
          createdAt: at,
          updatedAt: at
        });
        targetCount += 1;
      }
      batchIds.push(batchId);
    }
    this.db.prepare(
      `UPDATE l3_world_model_session_cursors
       SET last_scheduled_seq = ?, updated_at = ? WHERE session_id = ?`
    ).run(endTraceSeq, at, session.id);
    return {
      scheduled: true,
      throughL1MemoryId: traces.at(-1)?.l1MemoryId,
      throughTraceSeq: endTraceSeq,
      batchIds,
      targetCount
    };
  }

  private upsertFieldInTransaction(input: {
    userId: string;
    projectId?: string | null;
    targetField: L3WorldModelFieldName;
    value: string | null;
    eligibleL1MemoryIds?: string[];
    projectEnvironmentAppliedScanId?: string | null;
    at?: string;
    source?: string;
  }): MemoryRow | undefined {
    input = { ...input, userId: DEVICE_MEMORY_OWNER };
    const projectId = input.projectId ?? null;
    assertL3WorldModelFieldOwnership(projectId, input.targetField);
    const at = input.at ?? nowIso();
    const scope = this.ensureScope(input.userId, projectId, at);
    const value = normalizeL3WorldModelFieldValue(input.value);
    if (projectId && input.targetField === "project_environment_profile" && value === null) {
      revokeProjectEnvironmentScans(this.db, projectId, at);
    }
    const existing = scope.memoryId ? this.memories.get(scope.memoryId) : undefined;
    if (scope.memoryId && !existing) throw new Error(`corrupt L3 World Model scope memory: ${scope.memoryId}`);
    if (existing) validateL3WorldModelMemory(existing, input.userId, projectId);
    const fields = existing ? fieldsFromL3WorldModelMemory(existing) : emptyL3WorldModelFields();
    const property = l3WorldModelFieldProperty(input.targetField);
    fields[property] = value;
    const memoryValue = renderL3WorldModelFields(fields);
    if (!existing && !memoryValue) {
      this.recordFieldState(projectId, input.targetField, true, at);
      return undefined;
    }

    const existingSourceMemoryIds = l3WorldModelSourceMemoryIds(existing);
    const sourceMemoryIds = input.eligibleL1MemoryIds === undefined
      ? existingSourceMemoryIds
      : this.orderedRecentSourceMemoryIds(
          scope.scopeKey,
          existingSourceMemoryIds,
          input.eligibleL1MemoryIds,
          256
        );
    const title = projectId ? "项目场域认知" : "通用规则与安全约束";
    const summary = [...memoryValue.replace(/\s+/gu, " ").trim()].slice(0, 240).join("");
    const tags = ["world_model", "l3_world_model", projectId ? "scope:project" : "scope:no_project"];
    const info: Record<string, unknown> = {
      ...(projectId ? { project_id: projectId } : {}),
      source_memory_ids: sourceMemoryIds
    };
    const existingScanId = existing?.info.project_environment_applied_scan_id;
    const scanId = input.projectEnvironmentAppliedScanId === undefined
      ? existingScanId
      : input.projectEnvironmentAppliedScanId;
    if (projectId && typeof scanId === "string" && scanId) {
      info.project_environment_applied_scan_id = scanId;
    }
    const status = memoryValue ? "activated" as const : "archived" as const;
    const memory: MemoryRow = {
      id: existing?.id ?? newId("memory"),
      timeline: existing?.timeline ?? at,
      userId: input.userId,
      memoryType: "LongTermMemory",
      status,
      visibility: "private",
      memoryKey: l3WorldModelMemoryKey(input.userId, projectId),
      memoryValue,
      tags,
      info,
      properties: {
        memory_type: "LongTermMemory",
        status,
        tags,
        info: { ...info },
        internal_info: {
          memory_layer: "L3",
          memory_kind: "world_model",
          schema_version: 2,
          source: "worker.l3_world_model.v1",
          plugin_algorithm: "l3_world_model.v1",
          source_memory_ids: sourceMemoryIds,
          title,
          summary,
          body: memoryValue,
          world_model: {
            general_rules_and_safety_constraints: fields.generalRulesAndSafetyConstraints,
            project_environment_profile: fields.projectEnvironmentProfile,
            project_contract: fields.projectContract,
            domain_knowledge: fields.domainKnowledge
          }
        }
      },
      memoryLayer: "L3",
      contentHash: sha256Hex(memoryValue),
      version: existing?.version ?? 1,
      createdAt: existing?.createdAt ?? at,
      updatedAt: at,
      deletedAt: null
    };
    const saved = existing ? this.memories.update(memory) : this.memories.insert(memory);
    this.recordFieldState(projectId, input.targetField, fields[property] === null, at, saved.id);
    this.db.prepare(
      `UPDATE l3_world_model_scopes SET memory_id = ?, updated_at = ? WHERE scope_key = ?`
    ).run(saved.id, at, scope.scopeKey);
    this.db.prepare(
      `INSERT INTO memory_change_log (
         memory_id, namespace_id, kind, op, entity_id, user_id,
         change_type, version, before_json, after_json, source, created_at
       ) VALUES (?, ?, 'world_model', ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      saved.id,
      scope.scopeKey,
      existing ? (status === "archived" ? "archived" : "updated") : "created",
      saved.id,
      input.userId,
      existing ? "l3_world_model_update" : "l3_world_model_create",
      saved.version,
      existing ? toJson(existing) : null,
      toJson(saved),
      input.source ?? "worker.l3_world_model.v1",
      at
    );
    return saved;
  }

  private feedbackIdsForBatch(l1MemoryIds: string[], rawTurnIds: string[]): string[] {
    const l1Placeholders = l1MemoryIds.map(() => "?").join(", ");
    const rawPlaceholders = rawTurnIds.map(() => "?").join(", ");
    const rows = this.db.prepare(
      `SELECT id FROM feedback
       WHERE raw_turn_id IN (${rawPlaceholders})
          OR l1_memory_id IN (${l1Placeholders})
       ORDER BY created_at ASC, id ASC`
    ).all(...rawTurnIds, ...l1MemoryIds) as Array<{ id: string }>;
    return [...new Set(rows.map((row) => row.id))];
  }

  private orderedRecentSourceMemoryIds(
    scopeKey: string,
    existing: string[],
    incoming: string[],
    limit: number
  ): string[] {
    const candidates = new Set([...existing, ...incoming.filter(Boolean)]);
    if (candidates.size === 0) return [];
    const rows = this.db.prepare(
      `SELECT batch.scope_seq, trace.trace_seq, trace.l1_memory_id
       FROM l3_world_model_evidence_batches AS batch
       JOIN l3_world_model_input_traces AS trace
         ON trace.session_id = batch.session_id
        AND trace.trace_seq BETWEEN batch.start_trace_seq AND batch.end_trace_seq
       WHERE batch.scope_key = ?
       ORDER BY batch.scope_seq ASC, trace.trace_seq ASC, trace.l1_memory_id ASC`
    ).all(scopeKey) as Array<{ scope_seq: number; trace_seq: number; l1_memory_id: string }>;
    const ordered: string[] = [];
    const ranked = new Set<string>();
    for (const row of rows) {
      if (!candidates.has(row.l1_memory_id) || ranked.has(row.l1_memory_id)) continue;
      ranked.add(row.l1_memory_id);
      ordered.push(row.l1_memory_id);
    }
    const unranked = [...candidates].filter((id) => !ranked.has(id));
    const merged = [...unranked, ...ordered];
    return merged.slice(Math.max(0, merged.length - limit));
  }

  private requireV2Session(sessionId: string): SessionRecord {
    const row = this.db.prepare(`SELECT * FROM sessions WHERE id = ?`).get(sessionId) as SqlSessionRow | undefined;
    if (!row) throw new Error(`session not found: ${sessionId}`);
    const session = sessionFromSql(row);
    if (session.meta.l3_world_model_protocol_version !== 2) {
      throw new Error("l3_world_model_protocol_v2_required");
    }
    return session;
  }
}

interface SqlProjectEnvironmentStateRow {
  user_id: string;
  project_id: string;
  project_kind: ProjectEnvironmentKind;
  status: ProjectEnvironmentStateRecord["status"];
  current_scan_id: string | null;
  applied_scan_id: string | null;
  fingerprint: string | null;
  last_error: string | null;
  updated_at: string;
}

export class ProjectEnvironmentRepository {
  constructor(
    private readonly db: Database.Database,
    private readonly l3WorldModels: L3WorldModelRepository,
    private readonly runtime: RuntimeRepository
  ) {}

  getState(userId: string, projectId: string): ProjectEnvironmentStateRecord | undefined {
    const row = this.db.prepare(
      `SELECT * FROM l3_world_model_project_environment_state
       WHERE user_id = ? AND project_id = ?`
    ).get(userId, projectId) as SqlProjectEnvironmentStateRow | undefined;
    return row ? projectEnvironmentStateFromSql(row) : undefined;
  }

  /** Keep original job identity; imported queue positions never grant publication. */
  isCurrentScan(userId: string, projectId: string, scanId: string): boolean {
    if (this.getState(userId, projectId)?.currentScanId !== scanId) return false;
    const job = this.db.prepare(`SELECT id FROM evolution_jobs
      WHERE job_type='project_environment_profile' AND user_id=?
        AND json_extract(payload_json,'$.userId')=?
        AND json_extract(payload_json,'$.projectId')=?
        AND json_extract(payload_json,'$.scanId')=?`).get(userId, userId, projectId, scanId) as {id: string} | undefined;
    return !!job && ensureProjectEnvironmentScanBoundary(this.db, projectId, nowIso()).jobId === job.id;
  }

  requestScan(input: {
    userId: string;
    projectId: string;
    sessionId: string;
    trigger: "session_start" | "token_compaction";
    dedupeKey: string;
    at?: string;
  }): { job: EvolutionJobRecord; enqueued: boolean } {
    return this.db.transaction(() => {
      const existing = this.runtime.getJobByDedupeKey(input.dedupeKey);
      if (existing) return { job: existing, enqueued: false };
      const at = input.at ?? nowIso();
      const scanId = newId("l3wm_scan");
      this.l3WorldModels.ensureScope(input.userId, input.projectId, at);
      this.db.prepare(
        `INSERT INTO l3_world_model_project_environment_state (
           user_id, project_id, project_kind, status, current_scan_id,
           applied_scan_id, fingerprint, last_error, updated_at
         ) VALUES (?, ?, 'unknown', 'queued', ?, NULL, NULL, NULL, ?)
         ON CONFLICT(user_id, project_id) DO UPDATE SET
           status = 'queued', current_scan_id = excluded.current_scan_id,
           last_error = NULL, updated_at = excluded.updated_at`
      ).run(input.userId, input.projectId, scanId, at);
      const job: EvolutionJobRecord = {
        id: newId("job"),
        jobType: "project_environment_profile",
        status: "queued",
        dedupeKey: input.dedupeKey,
        userId: input.userId,
        sessionId: input.sessionId,
        payload: {
          userId: input.userId,
          projectId: input.projectId,
          scanId,
          trigger: input.trigger
        },
        attempts: 0,
        maxAttempts: 3,
        createdAt: at,
        updatedAt: at
      };
      this.l3WorldModels.insertImmutableJob(job);
      recordProjectEnvironmentScanRequest(this.db, input.projectId, job.id, at);
      return { job, enqueued: true };
    })();
  }

  beginScan(userId: string, projectId: string, scanId: string, at = nowIso()): boolean {
    return this.db.transaction(() => {
      if (!this.isCurrentScan(userId, projectId, scanId)) return false;
      const result = this.db.prepare(
        `UPDATE l3_world_model_project_environment_state
         SET status = 'scanning', last_error = NULL, updated_at = ?
         WHERE user_id = ? AND project_id = ? AND current_scan_id = ?`
      ).run(at, userId, projectId, scanId);
      return result.changes === 1;
    })();
  }

  markSummarizing(userId: string, projectId: string, scanId: string, at = nowIso()): boolean {
    if (!this.isCurrentScan(userId, projectId, scanId)) return false;
    const result = this.db.prepare(
      `UPDATE l3_world_model_project_environment_state
       SET status = 'summarizing', updated_at = ?
       WHERE user_id = ? AND project_id = ? AND current_scan_id = ?`
    ).run(at, userId, projectId, scanId);
    return result.changes === 1;
  }

  markCleanWithoutModel(input: {
    userId: string;
    projectId: string;
    scanId: string;
    projectKind: Exclude<ProjectEnvironmentKind, "unknown">;
    at?: string;
  }): boolean {
    if (!this.isCurrentScan(input.userId, input.projectId, input.scanId)) return false;
    const at = input.at ?? nowIso();
    const result = this.db.prepare(
      `UPDATE l3_world_model_project_environment_state
       SET project_kind = ?, status = 'clean', last_error = NULL, updated_at = ?
       WHERE user_id = ? AND project_id = ? AND current_scan_id = ?`
    ).run(
      input.projectKind,
      at,
      input.userId,
      input.projectId,
      input.scanId
    );
    return result.changes === 1;
  }

  applyProfile(input: {
    userId: string;
    projectId: string;
    scanId: string;
    projectKind: Exclude<ProjectEnvironmentKind, "unknown">;
    fingerprint: string;
    expectedCurrentProfile: string | null;
    expectedCurrentRevision?: string;
    operation: "noop" | "create" | "update";
    profile: string;
    at?: string;
  }): { stale: boolean } {
    return this.db.transaction(() => {
      const at = input.at ?? nowIso();
      const state = this.getState(input.userId, input.projectId);
      if (!state || !this.isCurrentScan(input.userId, input.projectId, input.scanId)) return { stale: true };
      const snapshot = this.l3WorldModels.effectiveFields(input.projectId);
      const currentProfile = snapshot.fields.projectEnvironmentProfile;
      if (currentProfile !== input.expectedCurrentProfile || (input.expectedCurrentRevision !== undefined && snapshot.revisions.projectEnvironmentProfile !== input.expectedCurrentRevision)) {
        throw new Error("project_environment_profile_concurrent_update");
      }
      const typeChanged = state.projectKind !== "unknown" && state.projectKind !== input.projectKind;
      if (typeChanged && currentProfile !== null && input.operation === "noop") {
        throw new Error("project_environment_profile_type_change_requires_update");
      }

      let nextProfile = currentProfile;
      if (input.operation === "noop") {
        if (input.profile !== "") throw new TypeError("noop project profile must be empty");
      } else if (input.operation === "create") {
        if (currentProfile !== null || !input.profile.trim()) throw new TypeError("invalid project profile create");
        nextProfile = input.profile;
      } else {
        if (
          currentProfile === null ||
          input.profile === currentProfile ||
          (input.profile !== "" && !input.profile.trim())
        ) throw new TypeError("invalid project profile update");
        nextProfile = input.profile || null;
      }

      const emptyNoop = input.operation === "noop" && nextProfile === null;
      const existingMemory = this.l3WorldModels.getMemory(input.userId, input.projectId);
      let published = false;
      if (input.operation !== "noop" || (!emptyNoop && existingMemory &&
          fieldsFromL3WorldModelMemory(existingMemory).projectEnvironmentProfile !== null)) {
        this.l3WorldModels.upsertField({
          userId: input.userId,
          projectId: input.projectId,
          targetField: "project_environment_profile",
          value: nextProfile,
          projectEnvironmentAppliedScanId: input.scanId,
          at,
          source: "project_environment"
        });
        published = true;
      }
      // A historical noop keeps the provenance on the unchanged source row.
      let appliedScanId = state.appliedScanId ?? null;
      if (published) appliedScanId = input.scanId;
      if (emptyNoop) appliedScanId = null;
      const result = this.db.prepare(
        `UPDATE l3_world_model_project_environment_state
         SET project_kind = ?, status = 'clean', applied_scan_id = ?, fingerprint = ?,
             last_error = NULL, updated_at = ?
         WHERE user_id = ? AND project_id = ? AND current_scan_id = ?`
      ).run(
        input.projectKind,
        appliedScanId,
        emptyNoop ? null : input.fingerprint,
        at,
        input.userId,
        input.projectId,
        input.scanId
      );
      if (published && input.userId !== DEVICE_MEMORY_OWNER) {
        // New content is device-owned, so its applied-scan evidence must be too.
        // Do not rewrite the old scope, job, or Memory row to achieve this.
        this.db.prepare(`INSERT INTO l3_world_model_project_environment_state (
          user_id, project_id, project_kind, status, current_scan_id,
          applied_scan_id, fingerprint, last_error, updated_at
        ) VALUES (?, ?, ?, 'clean', ?, ?, ?, NULL, ?)
        ON CONFLICT(user_id, project_id) DO UPDATE SET project_kind=excluded.project_kind,
          status='clean', current_scan_id=excluded.current_scan_id,
          applied_scan_id=excluded.applied_scan_id, fingerprint=excluded.fingerprint,
          last_error=NULL, updated_at=excluded.updated_at`)
          .run(DEVICE_MEMORY_OWNER, input.projectId, input.projectKind, input.scanId,
            appliedScanId, emptyNoop ? null : input.fingerprint, at);
      }
      return { stale: result.changes !== 1 };
    })();
  }

  failCurrentScan(userId: string, projectId: string, scanId: string, error: string, at = nowIso()): void {
    this.db.prepare(
      `UPDATE l3_world_model_project_environment_state
       SET status = 'failed', last_error = ?, updated_at = ?
       WHERE user_id = ? AND project_id = ? AND current_scan_id = ?`
    ).run(error, at, userId, projectId, scanId);
  }
}

function projectEnvironmentStateFromSql(row: SqlProjectEnvironmentStateRow): ProjectEnvironmentStateRecord {
  return {
    userId: row.user_id,
    projectId: row.project_id,
    projectKind: row.project_kind,
    status: row.status,
    currentScanId: row.current_scan_id ?? undefined,
    appliedScanId: row.applied_scan_id ?? undefined,
    fingerprint: row.fingerprint ?? undefined,
    lastError: row.last_error ?? undefined,
    updatedAt: row.updated_at
  };
}

export class Repositories {
  readonly memories: MemoryRepository;
  readonly captureClaims: MemoryCaptureClaimRepository;
  readonly userMemories: UserMemoryRepository;
  readonly processing: MemoryProcessingRepository;
  readonly runtime: RuntimeRepository;
  readonly l3WorldModels: L3WorldModelRepository;
  readonly l3Field: L3FieldRepository;
  readonly projectEnvironments: ProjectEnvironmentRepository;
  readonly vectors: SqliteVecStore;

  constructor(readonly db: Database.Database) {
    this.vectors = new SqliteVecStore(db);
    this.memories = new MemoryRepository(db, this.vectors);
    this.captureClaims = new MemoryCaptureClaimRepository(db);
    this.userMemories = new UserMemoryRepository(db);
    this.processing = new MemoryProcessingRepository(db);
    this.runtime = new RuntimeRepository(db);
    this.l3Field = new L3FieldRepository(db, this.memories);
    this.l3WorldModels = new L3WorldModelRepository(db, this.memories, this.l3Field);
    this.projectEnvironments = new ProjectEnvironmentRepository(db, this.l3WorldModels, this.runtime);
  }

  /** Explicit authorization wins; legacy row evidence remains authoritative until migrated. */
  isAgentSkillSourceDisconnected(sourceAgentId: string): boolean {
    return agentSkillSourceDisconnected(this.db, sourceAgentId);
  }

  /** Shared source gate for candidates and all embedding queues; reload after await. */
  skillRevision(id: string, permissionOnly = false) { return skillRevision(this.db, id, permissionOnly); }

  isImportedSkillEligibleForEmbedding(memory: MemoryRow): boolean {
    return importedSkillSourceEligible(this.db, memory);
  }

  /** A snapshot freezes the version, never the source authorization. */
  isSkillSnapshotAuthorized(
    previous: MemoryRow, current: MemoryRow | undefined, connections: Map<string, boolean>
  ): boolean {
    if (!current || current.userId !== previous.userId || current.memoryLayer !== "Skill") return false;
    if (!isImportedSkill(previous)) return !isImportedSkill(current);
    const source = previous.properties.internal_info.source_agent_id;
    if (typeof source !== "string" || !source) return false;
    if (!connections.has(source)) connections.set(source, !this.isAgentSkillSourceDisconnected(source));
    if (!connections.get(source)) return false;
    // Follow a version change for policy only. Never supply its text to this request.
    const seen = new Set<string>();
    for (;;) {
      if (!current || seen.has(current.id) || !isImportedSkill(current)
        || current.userId !== previous.userId || current.properties.internal_info.source_agent_id !== source
        || importedSkillSourceIdentity(current) !== importedSkillSourceIdentity(previous)
        || hasRestrictedImportedSkillContent(current) || isUnverifiedLegacySkillCollision(current)) return false;
      const next = current.properties.internal_info.superseded_by_skill_id;
      if (typeof next !== "string" || !next) break;
      seen.add(current.id);
      current = this.memories.getIncludingDeleted(next);
    }
    // User deletion strips the body. Its empty tombstone alone is not a policy change.
    if (current.deletedAt && current.properties.internal_info.deleted_current === true) return true;
    return importedSkillSourceState(current) === "present";
  }

  /** Returns only Skill vector targets that belong to ineligible imported Skills or plugin registrations. */
  ineligibleImportedSkillVectorIds(ids: readonly string[]): Set<string> {
    const out = new Set<string>();
    const unique = [...new Set(ids)];
    for (let offset = 0; offset < unique.length; offset += 500) {
      const batch = unique.slice(offset, offset + 500);
      if (batch.length === 0) continue;
      const rows = this.db
        .prepare(
          `SELECT * FROM memories
           WHERE memory_layer = 'Skill'
             AND id IN (${batch.map(() => "?").join(", ")})`
        )
        .all(...batch) as MemorySqlRow[];
      for (const sqlRow of rows) {
        const memory = memoryFromSql(sqlRow);
        if (
          memory.properties.internal_info.source_kind === "plugin"
          || (isImportedSkill(memory) && !this.isImportedSkillEligibleForEmbedding(memory))
        ) {
          out.add(memory.id);
        }
      }
    }
    return out;
  }

  /** Call with a freshly loaded row at async and response-cache boundaries. */
  isImportedSkillEligibleForRecall(memory: MemoryRow, currentAgentId?: string, installed?: ReadonlySet<string>): boolean {
    return importedSkillEligibleForRecall(this.db, memory, currentAgentId, installed);
  }

  /** Projects cold imported skills without mutating SQLite, redacting restricted bodies. */
  projectMemoryForRead(memory: MemoryRow): MemoryRow {
    if (!isImportedSkill(memory)) return memory;
    const resolved = hasImportedSkillCollisionHistory(this.db, memory)
      ? this.memories.resolveLegacyImportedSkillVersion(memory, { displayOnly: true })
      : memory;
    const sourceAgentId = String(resolved.properties.internal_info.source_agent_id ?? "");
    const sourceState = importedSkillSourceState(resolved);
    if (pendingSkillAccess(this.db).records.has(memory.id) || agentSkillSourceDisconnected(this.db, sourceAgentId)
      || hasRestrictedImportedSkillContent(resolved)
      || hasUnobservedCodexSkillPolicy(resolved)
      || isUnverifiedLegacySkillCollision(resolved)
      || sourceState === "disconnected"
      || sourceState === "invocation_policy"
      || sourceState === "policy_unknown"
      || sourceState === "scan_pending"
      || sourceState === "source_review_pending") {
      return stripImportedSkillBody(resolved, memory.updatedAt);
    }
    return resolved;
  }

  /** Scanned installation identity survives deleting its imported memory. */
  listInstalledSkillNamesForAgent(sourceAgentId: string): Set<string> {
    return installedSkillNames(this.memories, sourceAgentId);
  }

  transaction<T>(fn: () => T, mode: "deferred" | "immediate" = "deferred"): T {
    return this.db.transaction(() => {
      assertCurrentJobLease();
      return fn();
    })[mode]();
  }

  clearAllMemoryData(): Record<string, number> {
    const existing = new Set(
      (this.db.prepare("SELECT name FROM sqlite_master WHERE type IN ('table', 'view')").pluck().all() as unknown[])
        .map(String)
    );
    const vectorTables = [...existing].filter((name) => /^memory_vec_\d+$/.test(name));
    const tables = [...new Set([...vectorTables, ...CLEAR_MEMORY_TABLES])].filter((name) => existing.has(name));
    const foreignKeysEnabled = this.db.pragma("foreign_keys", { simple: true }) === 1;
    this.db.pragma("foreign_keys = OFF");
    try {
      return this.db.transaction(() => {
        // Clearing memory must not grant a source authorization. Before removing
        // unmigrated rows, promote their disconnect evidence to the independent
        // authority that this operation already preserves. Explicit reconnects win.
        const legacySources = this.db.prepare(`SELECT DISTINCT
            ${importedSkillAgentIdSql("json_extract(properties_json, '$.internal_info.source_agent_id')")} AS sourceAgentId
          FROM memories WHERE memory_layer = 'Skill'
            AND json_extract(properties_json, '$.internal_info.read_only') = 1
            AND (json_extract(properties_json, '$.internal_info.archive_reason') = 'disconnected'
              OR json_extract(properties_json, '$.internal_info.source_state') = 'disconnected')`)
          .all() as Array<{ sourceAgentId: string | null }>;
        for (const { sourceAgentId } of legacySources) {
          if (!sourceAgentId) continue;
          const key = agentSkillConnectionKey(sourceAgentId);
          const explicit = this.runtime.getKv(key)?.value;
          if (explicit !== "connected" && explicit !== "disconnected" && this.isAgentSkillSourceDisconnected(sourceAgentId)) {
            this.runtime.setKv(key, "disconnected");
          }
        }
        const cleared: Record<string, number> = {};
        for (const table of tables) {
          if (table === "runtime_kv") {
            cleared[table] = this.db.prepare(`DELETE FROM runtime_kv WHERE key != 'source_turn_capture_activated_at'
              AND key NOT LIKE 'agent-skill-connection:%'`).run().changes;
          } else {
            cleared[table] = this.db.prepare(`DELETE FROM "${table}"`).run().changes;
          }
        }
        if (existing.has("recall_index_state")) resetRecallIndex(this.db);
        // A full clear resets capture identities so explicitly rescanning the same
        // source history can import it again. Individual deletions keep tombstones.
        if (existing.has("sqlite_sequence")) {
          const sequenceTables = tables.filter((table) => !table.startsWith("memory_vec_"));
          if (sequenceTables.length) {
            this.db.prepare(`DELETE FROM sqlite_sequence WHERE name IN (${sequenceTables.map(() => "?").join(", ")})`)
              .run(...sequenceTables);
          }
        }
        resetSourceGeneration(this.db);
        invalidatePanelViews(this.db);
        return cleared;
      })();
    } finally {
      if (foreignKeysEnabled) this.db.pragma("foreign_keys = ON");
    }
  }
}

interface SqlL3WorldModelScopeRow {
  scope_key: string;
  user_id: string;
  project_id: string | null;
  workspace_uri: string | null;
  memory_id: string | null;
  next_scope_seq: number;
  updated_at: string;
}

interface SqlL3WorldModelInputTraceRow {
  session_id: string;
  trace_seq: number;
  l1_memory_id: string;
  raw_turn_id: string;
  episode_id: string | null;
  created_at: string;
}

interface SqlL3WorldModelEvidenceBatchRow {
  id: string;
  scope_key: string;
  scope_seq: number;
  user_id: string;
  project_id: string | null;
  session_id: string;
  trigger: L3WorldModelBatchTrigger;
  start_trace_seq: number;
  end_trace_seq: number;
  l1_memory_ids_json: string;
  raw_turn_ids_json: string;
  feedback_ids_json: string;
  payload_hash: string;
  terminal_outcome: L3WorldModelEvidenceBatchRecord["terminalOutcome"] | null;
  completed_at: string | null;
  created_at: string;
  updated_at: string;
}

interface SqlL3WorldModelBatchTargetRow {
  batch_id: string;
  target_field: L3WorldModelTargetField;
  field_scope_key: string;
  scope_seq: number;
  status: L3WorldModelBatchTargetRecord["status"];
  no_change: number;
  applied_at: string | null;
  updated_at: string;
}

export function l3WorldModelScopeKey(userId: string, projectId?: string | null): string {
  return `l3wm:${sha256Hex(canonicalJson({ userId, projectId: projectId ?? null }))}`;
}

export function l3WorldModelFieldScopeKey(
  scopeKey: string,
  targetField: L3WorldModelTargetField
): string {
  return `${scopeKey}:${targetField}`;
}

export function l3WorldModelMemoryKey(userId: string, projectId?: string | null): string {
  return projectId
    ? `world_model:project:${userId}:${projectId}`
    : `world_model:general_rules:${userId}:no_project`;
}

export function isL3WorldModelV2Memory(memory: MemoryRow): boolean {
  try {
    validateL3WorldModelMemory(
      memory,
      memory.userId,
      projectIdFromL3WorldModelMemory(memory)
    );
    return true;
  } catch {
    return false;
  }
}

export function fieldsFromL3WorldModelMemory(memory: MemoryRow): L3WorldModelFields {
  const world = memory.properties.internal_info.world_model;
  if (!isRecordLike(world)) throw new Error(`invalid L3 World Model v2 fields: ${memory.id}`);
  return {
    generalRulesAndSafetyConstraints: nullableString(world.general_rules_and_safety_constraints, memory.id),
    projectEnvironmentProfile: nullableString(world.project_environment_profile, memory.id),
    projectContract: nullableString(world.project_contract, memory.id),
    domainKnowledge: nullableString(world.domain_knowledge, memory.id)
  };
}

function validateL3WorldModelMemory(
  memory: MemoryRow,
  expectedUserId: string,
  expectedProjectId?: string | null
): void {
  const internal = memory.properties.internal_info;
  const world = internal.world_model;
  const expectedFields = [
    "general_rules_and_safety_constraints",
    "project_environment_profile",
    "project_contract",
    "domain_knowledge"
  ];
  if (internal.schema_version !== 2 || !isRecordLike(world)) {
    throw new Error(`memory is not an L3 World Model v2 record: ${memory.id}`);
  }
  const actualKeys = Object.keys(world).sort();
  if (actualKeys.length !== expectedFields.length || expectedFields.some((field) => !actualKeys.includes(field))) {
    throw new Error(`invalid L3 World Model v2 field set: ${memory.id}`);
  }
  const fields = fieldsFromL3WorldModelMemory(memory);
  const projectId = expectedProjectId ?? null;
  if (memory.memoryLayer !== "L3" || internal.memory_kind !== "world_model") {
    throw new Error(`invalid L3 World Model layer or kind: ${memory.id}`);
  }
  if (memory.userId !== expectedUserId || projectIdFromL3WorldModelMemory(memory) !== projectId) {
    throw new Error(`invalid L3 World Model owner: ${memory.id}`);
  }
  if (memory.memoryKey !== l3WorldModelMemoryKey(expectedUserId, projectId)) {
    throw new Error(`invalid L3 World Model key: ${memory.id}`);
  }
  if (projectId && fields.generalRulesAndSafetyConstraints !== null) {
    throw new Error(`project L3 World Model contains general rules: ${memory.id}`);
  }
  if (!projectId && (
    fields.projectEnvironmentProfile !== null || fields.projectContract !== null || fields.domainKnowledge !== null
  )) {
    throw new Error(`general L3 World Model contains project fields: ${memory.id}`);
  }
}

export function isStrictL3WorldModelV2Memory(memory: MemoryRow): boolean {
  if (memory.properties.internal_info.schema_version !== 2) return false;
  try {
    validateL3WorldModelMemory(memory, memory.userId, projectIdFromL3WorldModelMemory(memory));
    return true;
  } catch {
    return false;
  }
}

function projectIdFromL3WorldModelMemory(memory: MemoryRow): string | null {
  const value = memory.info.project_id;
  if (value === undefined || value === null) return null;
  if (typeof value !== "string" || !value) throw new Error(`invalid L3 World Model project ID: ${memory.id}`);
  return value;
}

function nullableString(value: unknown, memoryId: string): string | null {
  if (value === null || typeof value === "string") return value;
  throw new Error(`invalid L3 World Model field value: ${memoryId}`);
}

function emptyL3WorldModelFields(): L3WorldModelFields {
  return {
    generalRulesAndSafetyConstraints: null,
    projectEnvironmentProfile: null,
    projectContract: null,
    domainKnowledge: null
  };
}

function l3WorldModelFieldProperty(field: L3WorldModelFieldName): keyof L3WorldModelFields {
  if (field === "general_rules_and_safety_constraints") return "generalRulesAndSafetyConstraints";
  if (field === "project_environment_profile") return "projectEnvironmentProfile";
  if (field === "project_contract") return "projectContract";
  return "domainKnowledge";
}

function assertL3WorldModelFieldOwnership(projectId: string | null, field: L3WorldModelFieldName): void {
  if (projectId === null && field !== "general_rules_and_safety_constraints") {
    throw new TypeError("a no-project L3 World Model can only own general rules");
  }
  if (projectId !== null && field === "general_rules_and_safety_constraints") {
    throw new TypeError("a project L3 World Model cannot own general rules");
  }
}

function normalizeL3WorldModelFieldValue(value: string | null): string | null {
  if (value === null) return null;
  return value.trim() ? value : null;
}

function l3WorldModelSourceMemoryIds(memory?: MemoryRow): string[] {
  if (!memory) return [];
  const value = memory.properties.internal_info.source_memory_ids;
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string" && Boolean(item)) : [];
}

export function splitL3TracesByRawTurn(
  traces: L3WorldModelInputTraceRecord[],
  maxRawTurns: number
): L3WorldModelInputTraceRecord[][] {
  const groups: L3WorldModelInputTraceRecord[][] = [];
  for (const trace of traces) {
    const last = groups.at(-1);
    if (last?.[0]?.rawTurnId === trace.rawTurnId) {
      last.push(trace);
    } else {
      groups.push([trace]);
    }
  }
  const chunks: L3WorldModelInputTraceRecord[][] = [];
  for (let index = 0; index < groups.length; index += maxRawTurns) {
    chunks.push(groups.slice(index, index + maxRawTurns).flat());
  }
  return chunks;
}

function l3WorldModelScopeFromSql(row: SqlL3WorldModelScopeRow): L3WorldModelScopeRecord {
  return {
    scopeKey: row.scope_key,
    userId: row.user_id,
    projectId: row.project_id ?? undefined,
    workspaceUri: row.workspace_uri ? row.workspace_uri as WorkspaceUri : undefined,
    memoryId: row.memory_id ?? undefined,
    nextScopeSeq: row.next_scope_seq,
    updatedAt: row.updated_at
  };
}

function l3WorldModelInputTraceFromSql(row: SqlL3WorldModelInputTraceRow): L3WorldModelInputTraceRecord {
  return {
    sessionId: row.session_id,
    traceSeq: row.trace_seq,
    l1MemoryId: row.l1_memory_id,
    rawTurnId: row.raw_turn_id,
    episodeId: row.episode_id ?? undefined,
    createdAt: row.created_at
  };
}

function l3WorldModelEvidenceBatchFromSql(
  row: SqlL3WorldModelEvidenceBatchRow
): L3WorldModelEvidenceBatchRecord {
  return {
    id: row.id,
    scopeKey: row.scope_key,
    scopeSeq: row.scope_seq,
    userId: row.user_id,
    projectId: row.project_id ?? undefined,
    sessionId: row.session_id,
    trigger: row.trigger,
    startTraceSeq: row.start_trace_seq,
    endTraceSeq: row.end_trace_seq,
    l1MemoryIds: asStringArray(parseJson(row.l1_memory_ids_json, [])),
    rawTurnIds: asStringArray(parseJson(row.raw_turn_ids_json, [])),
    feedbackIds: asStringArray(parseJson(row.feedback_ids_json, [])),
    payloadHash: row.payload_hash,
    terminalOutcome: row.terminal_outcome ?? undefined,
    completedAt: row.completed_at ?? undefined,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

function l3WorldModelBatchTargetFromSql(
  row: SqlL3WorldModelBatchTargetRow
): L3WorldModelBatchTargetRecord {
  return {
    batchId: row.batch_id,
    targetField: row.target_field,
    fieldScopeKey: row.field_scope_key,
    scopeSeq: row.scope_seq,
    status: row.status,
    noChange: row.no_change === 1,
    appliedAt: row.applied_at ?? undefined,
    updatedAt: row.updated_at
  };
}

export function memoryFromSql(row: MemorySqlRow): MemoryRow {
  const info = parseJson<Record<string, unknown>>(row.info_json, {});
  const properties = parseJson<MemoryRow["properties"]>(row.properties_json, {
    internal_info: {
      memory_layer: row.memory_layer
    }
  });
  const tags = uniq([
    ...asStringArray(parseJson(row.tags_json, [])),
    ...asStringArray(info.tags),
    ...asStringArray(properties.tags)
  ]);
  const internalInfo = {
    ...(properties.internal_info ?? {}),
    memory_layer: row.memory_layer
  };

  return {
    id: row.id,
    timeline: row.timeline,
    userId: row.user_id,
    conversationId: row.conversation_id ?? undefined,
    sessionId: row.session_id ?? undefined,
    agentId: row.agent_id ?? undefined,
    appId: row.app_id ?? undefined,
    memoryType: row.memory_type,
    status: row.status,
    visibility: row.visibility,
    memoryKey: row.memory_key ?? undefined,
    memoryValue: row.memory_value,
    tags,
    info,
    properties: {
      ...properties,
      internal_info: internalInfo
    },
    memoryLayer: row.memory_layer,
    contentHash: row.content_hash,
    version: row.version,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    deletedAt: row.deleted_at
  };
}

function userMemoryFromSql(row: UserMemorySqlRow): UserMemoryRecord {
  return {
    id: row.id,
    sourceTurnId: row.source_turn_id,
    userId: row.user_id,
    memoryTypes: asStringArray(parseJson(row.memory_types_json, [])) as UserMemoryType[],
    content: row.content,
    normalizedUserTextHash: row.normalized_user_text_hash,
    sourceTurnRefs: asStringArray(parseJson(row.source_turn_refs_json, [])),
    status: row.status,
    replacesMemoryId: row.replaces_memory_id ?? undefined,
    replacedByMemoryId: row.replaced_by_memory_id ?? undefined,
    archivedAt: row.archived_at,
    archiveReason: row.archive_reason ?? undefined,
    embedding: row.embedding_json ? finiteVector(parseJson(row.embedding_json, [])) : undefined,
    embeddingModel: row.embedding_model ?? undefined,
    embeddingProvider: row.embedding_provider ?? undefined,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    deletedAt: row.deleted_at
  };
}

function userMemoryPanelFilter(input: {
  userId?: string;
  status?: UserMemoryStatus;
  query?: string;
  sourceAgent?: string;
}): { where: string; params: Array<string> } {
  const clauses = input.userId===undefined ? ["1=1"] : ["user_id = ?"];
  const params:string[] = input.userId===undefined ? [] : [input.userId];
  if (input.status) {
    clauses.push("status = ?");
    params.push(input.status);
  } else {
    clauses.push("deleted_at IS NULL", "status != 'deleted'");
  }
  const query = input.query?.trim().toLowerCase();
  if (query) {
    clauses.push("lower(content) LIKE ? ESCAPE '\\'");
    params.push(`%${escapeLikePattern(query)}%`);
  }
  const sourceAgent = input.sourceAgent?.trim();
  if (sourceAgent) {
    const match = agentIdMatchClause("sessions.source", sourceAgent);
    clauses.push(`EXISTS (
      SELECT 1
      FROM raw_turns
      INNER JOIN sessions ON sessions.id = raw_turns.session_id
      WHERE (
        raw_turns.id = user_memories.source_turn_id
        OR raw_turns.id IN (
          SELECT CAST(value AS TEXT) FROM json_each(user_memories.source_turn_refs_json)
        )
      )
      AND ${match.sql}
    )`);
    params.push(...match.params);
  }
  return { where: clauses.join(" AND "), params };
}

function cosineVectors(left: readonly number[], right: readonly number[]): number {
  if (left.length === 0 || left.length !== right.length) return 0;
  let dot = 0;
  let leftNorm = 0;
  let rightNorm = 0;
  for (let index = 0; index < left.length; index += 1) {
    const a = left[index] ?? 0;
    const b = right[index] ?? 0;
    dot += a * b;
    leftNorm += a * a;
    rightNorm += b * b;
  }
  return leftNorm > 0 && rightNorm > 0 ? dot / Math.sqrt(leftNorm * rightNorm) : 0;
}

export function memoryToSql(memory: MemoryRow): Record<string, SqlValue> {
  return {
    id: memory.id,
    timeline: memory.timeline,
    userId: memory.userId,
    conversationId: memory.conversationId ?? null,
    sessionId: memory.sessionId ?? null,
    agentId: memory.agentId ?? null,
    appId: memory.appId ?? null,
    memoryType: memory.memoryType,
    status: memory.status,
    visibility: memory.visibility,
    memoryKey: memory.memoryKey ?? null,
    memoryValue: memory.memoryValue,
    tagsJson: toJson(memory.tags),
    infoJson: toJson(memory.info),
    propertiesJson: toJson(memory.properties),
    memoryLayer: memory.memoryLayer,
    contentHash: memory.contentHash ?? stableHash(memory.memoryValue),
    version: memory.version,
    createdAt: memory.createdAt,
    updatedAt: memory.updatedAt,
    deletedAt: memory.deletedAt ?? null
  };
}

export function kindFromMemory(memory: MemoryRow): MemoryKind {
  const kind = memory.properties.internal_info.memory_kind;
  if (kind) {
    return kind;
  }
  if (memory.memoryLayer === "Skill") {
    return "skill";
  }
  if (memory.memoryLayer === "L3") {
    return "world_model";
  }
  if (memory.memoryLayer === "L2") {
    return "policy";
  }
  return "trace";
}

export function titleFromValue(value: string): string {
  const line = firstLine(value);
  if (line.length <= 80) {
    return line || "Untitled memory";
  }
  return `${line.slice(0, 77)}...`;
}

function listTitleForMemory(memory: MemoryRow): string {
  const displayTitle = storedBatchSkillTitle(memory);
  if (displayTitle) return truncateTitle(displayTitle);
  const internal = memory.properties.internal_info;
  if (internal.memory_kind === "work_memory" && typeof internal.work_topic === "string" && internal.work_topic.trim()) {
    return internal.work_topic.trim();
  }
  const policy = recordValue(internal.policy);
  const world = recordValue(internal.world_model);
  const skill = recordValue(internal.skill);
  const placeholderSummary = firstNonEmptyString(stringLike(memory.info.summary), stringLike(internal.summary));
  const importedUserTitle = isPlaceholderMemorySummary(placeholderSummary)
    ? firstUserMemoryValueLine(memory.memoryValue)
    : undefined;
  const pendingTraceUserTitle = memory.memoryLayer === "L1" && !placeholderSummary
    ? firstUserMemoryValueLine(memory.memoryValue)
    : undefined;
  const skillTitleCandidates = memory.memoryLayer === "Skill"
    ? [
        stringLike(internal.title),
        stringLike(skill.title),
        markdownHeadingTitle(memory.memoryValue),
        firstReadableMemoryValueLine(memory.memoryValue),
        humanizeIdentifier(stringLike(skill.name))
      ]
    : [];
  const title = firstNonEmptyString(
    importedUserTitle,
    stringLike(memory.info.title),
    stringLike(internal.title),
    pendingTraceUserTitle,
    stringLike(policy.title),
    stringLike(world.title),
    ...skillTitleCandidates,
    memory.memoryLayer === "Skill" ? undefined : stringLike(skill.name),
    firstReadableMemoryValueLine(memory.memoryValue),
    isInternalMemoryKey(memory.memoryKey) ? undefined : memory.memoryKey,
    memory.id
  );

  return truncateTitle(title ?? "Untitled memory");
}

function listSummaryForMemory(memory: MemoryRow): string {
  if (isTraceMemory(memory)) return storedTraceSummary(memory) ?? "";
  const internal = memory.properties.internal_info;
  if (internal.memory_kind === "work_memory" && typeof internal.requirement === "string") {
    return internal.requirement.trim();
  }
  const policy = recordValue(internal.policy);
  const world = recordValue(internal.world_model);
  const skill = recordValue(internal.skill);
  return firstNonEmptyString(
    stringLike(memory.info.summary),
    stringLike(internal.summary),
    stringLike(policy.procedure),
    stringLike(world.summary),
    stringLike(world.body),
    stringLike(skill.invocation_guide),
    stringLike(skill.invocationGuide),
    firstReadableMemoryValueLine(memory.memoryValue),
    firstLine(memory.memoryValue)
  ) ?? "";
}

function listMetricsForMemory(memory: MemoryRow): MemoryListItem["metrics"] | undefined {
  const internal = memory.properties.internal_info;
  const trace = recordValue(internal.trace);
  const value = numberMetric(internal.value) ?? numberMetric(trace.value);
  const alpha = numberMetric(internal.alpha) ?? numberMetric(trace.alpha);
  const reflection = firstNonEmptyString(
    stringLike(internal.reflection),
    stringLike(trace.reflection)
  );

  if (value === undefined && alpha === undefined && !reflection) {
    return undefined;
  }

  // Capture/import initializes both scores to zero before reflection and reward.
  // Preserve genuine zero results: reward evidence and reflection are independent.
  const isTrace = kindFromMemory(memory) === "trace";
  const rewardRecorded = numberMetric(trace.r_human) !== undefined
    || numberMetric(internal.r_human) !== undefined
    || numberMetric(memory.info.r_human) !== undefined;
  const reflectionRecorded = Boolean(reflection)
    || typeof trace.reflection_scored_at === "string";
  // Older plugin imports discarded r_human. Missing historical evidence must not
  // hide a completed zero. New imports explicitly preserve null for no reward.
  const legacyImport = recordValue(internal.legacy_import);
  const historicalReflectedImport = Boolean(reflection)
    && ["openclaw", "hermes", "dsh"].includes(String(legacyImport.source))
    && typeof legacyImport.source_id === "string"
    && trace.r_human === undefined;

  return {
    ...(value === undefined ? {} : { value }),
    ...(alpha === undefined ? {} : { alpha }),
    reflectionDone: Boolean(reflection),
    ...(isTrace && value === 0 && !rewardRecorded && !historicalReflectedImport ? { valuePending: true } : {}),
    ...(isTrace && alpha === 0 && !reflectionRecorded && !rewardRecorded ? { alphaPending: true } : {})
  };
}

function numberMetric(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function firstNonEmptyString(...values: Array<string | undefined>): string | undefined {
  return values
    .map((value) => value?.trim())
    .find((value): value is string => Boolean(value && !isWorldSectionHeading(value) && !isInternalMemoryKey(value)));
}

function truncateTitle(value: string): string {
  return value.length <= 80 ? value : `${value.slice(0, 77)}...`;
}

function firstReadableMemoryValueLine(value: string): string | undefined {
  return value
    .split(/\r?\n/)
    .map(cleanMemoryValueLine)
    .find((line) => line && !isWorldSectionHeading(line) && !isInternalMemoryKey(line));
}

function firstUserMemoryValueLine(value: string): string | undefined {
  const lines = semanticUserText(value).split(/\r?\n/);
  let fence = "";
  for (const [index, line] of lines.entries()) {
    const marker = line.match(/^ {0,3}(`{3,}|~{3,})/);
    if (marker) {
      if (!fence) fence = marker[1]!;
      else if (marker[1]![0] === fence[0] && marker[1]!.length >= fence.length) fence = "";
      continue;
    }
    if (fence) continue;
    const role = memoryValueRoleMarker(line);
    if (role !== "user") continue;
    const userLines = semanticUserText(lines.slice(index + 1).join("\n")).split(/\r?\n/);
    const nextRole = userLines.findIndex(line => Boolean(memoryValueRoleMarker(line)));
    const title = firstSemanticUserLine((nextRole < 0 ? userLines : userLines.slice(0, nextRole)).join("\n"));
    return title && !isPlaceholderMemorySummary(title) && !isWorldSectionHeading(title) && !isInternalMemoryKey(title)
      ? title : undefined;
  }
  return undefined;
}

function isPlaceholderMemorySummary(value: string | undefined): boolean {
  const first = value
    ?.split(/\r?\n/)
    .map(cleanMemoryValueLine)
    .find(Boolean);
  return Boolean(first && /^(user|assistant|system|tool|developer|摘要排队中|摘要整理中|摘要总结中|建立索引中|索引建立中|索引已建立|反思生成中)$/i.test(first));
}

function memoryValueRoleMarker(value: string): string | undefined {
  const trimmed = value.trim();
  const markdown = trimmed.match(/^#{1,6}\s+(user|assistant|system|tool|developer)\b/i);
  if (markdown) {
    return markdown[1]?.toLowerCase();
  }
  const label = trimmed.match(/^(User|Assistant|Agent|System|Tool|Developer):$/i);
  if (!label) {
    return undefined;
  }
  const role = label[1]?.toLowerCase();
  return role === "agent" ? "assistant" : role;
}

function cleanMemoryValueLine(value: string): string {
  return value
    .replace(/^\s*#{1,6}\s+/, "")
    .replace(/^\s*[-*]\s+/, "")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .trim();
}

function markdownHeadingTitle(value: string): string | undefined {
  const line = value.split(/\r?\n/).find((candidate) => /^\s*#{1,6}\s+/.test(candidate));
  return line?.replace(/^\s*#{1,6}\s+/, "").trim() || undefined;
}

function humanizeIdentifier(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const cleaned = value.trim();
  if (!/^[a-z0-9_:-]+$/i.test(cleaned)) return cleaned;
  return cleaned
    .replace(/^(skill|policy|trace|world)[:_]/i, "")
    .split(/[_:-]+/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1).toLowerCase())
    .join(" ") || undefined;
}

function isWorldSectionHeading(value: string): boolean {
  return /^(Environment|Inference|Constraints|Environment Knowledge|环境|环境拓扑|行为规律|约束禁忌|结构化认知)$/i.test(value.trim());
}

function isInternalMemoryKey(value: string | undefined): boolean {
  return Boolean(value && /^(trace|policy|world|world_model|skill)[:_]/i.test(value.trim()));
}

function recordValue(value: unknown): Record<string, unknown> {
  return isRecordLike(value) ? value : {};
}

function firstLine(value: string): string {
  return value
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find(Boolean) ?? "";
}

function snippetForQuery(value: string, query: string): string {
  const normalized = value.replace(/\s+/g, " ").trim();
  if (normalized.length <= 240) {
    return normalized;
  }
  const lower = normalized.toLowerCase();
  const needle = query.trim().toLowerCase();
  const index = needle ? lower.indexOf(needle) : -1;
  if (index < 0) {
    return `${normalized.slice(0, 237)}...`;
  }
  const start = Math.max(0, index - 80);
  const end = Math.min(normalized.length, index + needle.length + 160);
  return `${start > 0 ? "..." : ""}${normalized.slice(start, end)}${end < normalized.length ? "..." : ""}`;
}

function scoreMemory(query: string, memory: MemoryRow): number {
  const cleaned = query.trim().toLowerCase();
  const body = `${memory.id}\n${memory.memoryKey ?? ""}\n${memory.memoryValue}\n${memory.tags.join(" ")}`.toLowerCase();
  if (!cleaned) {
    return layerWeight(memory.memoryLayer);
  }

  let score = 0;
  if (body.includes(cleaned)) {
    score += 5;
  }
  for (const term of queryTerms(cleaned)) {
    if (term.length < 2) {
      continue;
    }
    if (body.includes(term)) {
      score += 2;
    }
    if (memory.id.toLowerCase().includes(term)) {
      score += 2;
    }
    if ((memory.memoryKey ?? "").toLowerCase().includes(term)) {
      score += 1.5;
    }
    if (memory.tags.some((tag) => tag.toLowerCase().includes(term))) {
      score += 1;
    }
  }
  if (score === 0) {
    return 0;
  }
  return Number((score * layerWeight(memory.memoryLayer)).toFixed(3));
}

function queryTerms(query: string): string[] {
  const terms = query
    .split(/[\s,.;:!?()[\]{}"'`|/\\]+/)
    .map((term) => term.trim())
    .filter(Boolean);
  return terms.length > 0 ? terms : [query];
}

function searchNeedles(query: string): string[] {
  const cleaned = query.trim().toLowerCase();
  if (!cleaned) {
    return [];
  }
  return uniq([cleaned, ...queryTerms(cleaned).filter((term) => term.length >= 2)]);
}

function buildMemorySearchWhere(query: string, includeTags: boolean): { where: string; params: SqlValue[] } {
  const needles = searchNeedles(query);
  if (needles.length === 0) {
    return { where: "", params: [] };
  }

  const clauses = needles.map(() => {
    const columns = [
      "lower(memories.id) LIKE ? ESCAPE '\\'",
      "lower(COALESCE(memories.memory_key, '')) LIKE ? ESCAPE '\\'",
      "lower(memories.memory_value) LIKE ? ESCAPE '\\'"
    ];
    if (includeTags) {
      columns.push("lower(memories.tags_json) LIKE ? ESCAPE '\\'");
    }
    return `(${columns.join(" OR ")})`;
  });
  const params = needles.flatMap((needle) => {
    const pattern = `%${escapeLikePattern(needle)}%`;
    return includeTags
      ? [pattern, pattern, pattern, pattern]
      : [pattern, pattern, pattern];
  });

  return {
    where: clauses.join(" OR "),
    params
  };
}

function escapeLikePattern(value: string): string {
  return value.replace(/[\\%_]/g, (match) => `\\${match}`);
}

const textLikeColumns: [string, string, string] = [
  "lower(memories.id) LIKE ? ESCAPE '\\'",
  "lower(COALESCE(memories.memory_key, '')) LIKE ? ESCAPE '\\'",
  "lower(memories.memory_value) LIKE ? ESCAPE '\\'"
];

function l1LikePredicate(terms: string[], includeTags: boolean) {
  const patterns = terms.map(term => `%${escapeLikePattern(term)}%`);
  const [id, key, body] = textLikeColumns;
  const params = [...patterns, ...patterns, ...patterns];
  const any = (column: string) => patterns.map(() => column).join(" OR ");
  const fields: string[] = [];
  for (const [index, term] of terms.entries()) {
    const short = isShortAsciiTerm(term);
    if (short && !includeTags) continue;
    fields.push(`(${short ? "field.is_tag AND " : ""}lower(field.text_value) LIKE ? ESCAPE '\\')`);
    params.push(patterns[index]!);
  }
  const json = fields.length ? ` OR EXISTS (SELECT 1 FROM memmy_recall_values(memories.id, memories.info_json,
    memories.properties_json, memories.tags_json) AS field WHERE ${fields.join(" OR ")})` : "";
  const sql = (slim = false) => `${any(id)} OR ${any(key)} OR
    ((${any(body)}) AND ${recallBodyVisibleSql(slim)})${json}`;
  return {sql, params};
}

function likeColumnsForTerm(term: string, includeTags: boolean): string[] {
  const columns = [...textLikeColumns];
  // Short ASCII terms ("ts", "id", ...) are substrings of JSON keys present in
  // every row's metadata blobs, so matching them there ranks unrelated recent
  // memories above real hits. Longer terms and CJK bigrams cannot collide with
  // JSON structure and keep their reach into metadata values.
  if (!isShortAsciiTerm(term)) {
    // Raw History is retained for provenance, not as another retrieval corpus
    // after the worker has distilled the useful memory from it.
    columns.push(
      `lower(${searchableJsonSql("properties_json")}) LIKE ? ESCAPE '\\'`,
      `lower(${searchableJsonSql("info_json")}) LIKE ? ESCAPE '\\'`
    );
  }
  if (includeTags) columns.push("lower(memories.tags_json) LIKE ? ESCAPE '\\'");
  return columns;
}

function isShortAsciiTerm(term: string): boolean {
  return /^[\x20-\x7e]{1,2}$/.test(term);
}

function normalizedAgentIdSql(column: string): string {
  return `lower(replace(replace(TRIM(${column}), '-', '_'), ' ', '_'))`;
}

// Matches importedSkillSourceIdentity for persisted source identifiers.
const SKILL_SOURCE_ID_SQL = `CAST(COALESCE(NULLIF(json_extract(properties_json, '$.internal_info.source_skill_id'), ''),
  NULLIF(json_extract(properties_json, '$.internal_info.source_skill_path'), ''),
  NULLIF(json_extract(properties_json, '$.internal_info.source_skill_key'), ''), id) AS TEXT)`;

const LEGACY_SKILL_COLLISION_SQL = `(json_type(m.properties_json, '$.internal_info.superseded_by_skill_id') IS NOT NULL
          OR json_extract(m.properties_json, '$.internal_info.source_review_required') = 1
          OR (json_extract(m.properties_json, '$.internal_info.source_kind') = 'skill'
            AND json_extract(m.properties_json, '$.internal_info.source_skill_id') = json_extract(m.properties_json, '$.internal_info.turn_id'))
          OR EXISTS (SELECT 1 FROM memory_change_log h WHERE h.memory_id = m.id
            AND h.change_type IN ('legacy_manual_supersession_repaired', 'read_only_skill_superseded')))`;

/** Imported-source matching shares the exact canonical TypeScript normalization. */
function importedSkillAgentIdSql(column: string): string {
  return `memmy_imported_skill_agent_id(${column})`;
}

/**
 * Matches one Agent filter value against a source column. Known Agents also match the
 * ids derived from them ("memmy-onboarding" under "memmy-agent"), because the panel
 * shows all of them as the same Agent.
 */
export function agentIdMatchClause(column: string, value: string): { sql: string; params: string[] } {
  const normalizedColumn = normalizedAgentIdSql(column);
  const roots = agentSourceFamilyRoots(value);
  if (roots.length === 0) {
    return { sql: `${normalizedColumn} = ?`, params: [normalizeAgentIdKey(value)] };
  }
  return {
    sql: `(${roots.map(() => `${normalizedColumn} = ? OR ${normalizedColumn} LIKE ? ESCAPE '\\'`).join(" OR ")})`,
    params: roots.flatMap((root) => [root, `${escapeLikePattern(root)}\\_%`])
  };
}

/** True when the column matches none of the excluded Agents (the "other Agents" filter). */
export function agentIdExclusionClause(column: string, values: readonly string[]): { sql: string; params: string[] } | undefined {
  const matches = Array.from(new Set(values.map((value) => value.trim()).filter(Boolean)))
    .map((value) => agentIdMatchClause(column, value));
  if (matches.length === 0) {
    return undefined;
  }
  return {
    sql: `(
      NULLIF(TRIM(${column}), '') IS NULL
      OR NOT (${matches.map((match) => match.sql).join(" OR ")})
    )`,
    params: matches.flatMap((match) => match.params)
  };
}

function layerWeight(layer: MemoryLayer): number {
  switch (layer) {
    case "Skill":
      return 1.25;
    case "L2":
      return 1.15;
    case "L3":
      return 1.05;
    case "L1":
    default:
      return 1;
  }
}

// Plugin skill registrations only record which skills an Agent already has;
// they are never listed, counted or searched as memories.
const NOT_PLUGIN_REGISTRATION_SQL = "NOT (memory_layer = 'Skill' AND COALESCE(json_extract(properties_json, '$.internal_info.source_kind'), '') = 'plugin')";

function ineligibleColdCollisionSkillIds(db: Database.Database): string[] {
  const candidates = db
    .prepare(
      `SELECT memories.*
       FROM memories
       WHERE memories.deleted_at IS NULL
         AND memories.memory_layer = 'Skill'
         AND memories.status IN ('activated', 'resolving')
         AND EXISTS (
           SELECT 1 FROM memory_change_log AS h
           WHERE h.memory_id = memories.id
             AND h.change_type IN ('legacy_manual_supersession_repaired', 'read_only_skill_superseded')
         )`
    )
    .all() as MemorySqlRow[];
  if (candidates.length === 0) return [];
  const repo = new MemoryRepository(db, new SqliteVecStore(db));
  return candidates
    .map(memoryFromSql)
    .filter((row) => isImportedSkill(row) && !importedSkillMayEmbed(repo.resolveLegacyImportedSkillVersion(row)))
    .map((row) => row.id);
}

function filterIncludesSkillLayer(layer: MemoryFilter["memoryLayer"]): boolean {
  if (layer === undefined) return true;
  return Array.isArray(layer) ? layer.includes("Skill") : layer === "Skill";
}

function buildMemoryWhere(filter: MemoryFilter, db: Database.Database, slim: boolean | "cover" = false): { where: string; params: SqlValue[] } {
  const includesSkillLayer = filterIncludesSkillLayer(filter.memoryLayer);
  const clauses = [
    "deleted_at IS NULL",
    ...(includesSkillLayer ? [NOT_PLUGIN_REGISTRATION_SQL] : [])
  ];
  const params: SqlValue[] = [];
  if (filter.panelVisible) clauses.push(panelVisibleMemorySql(filter.memoryLayer === "Skill"));

  // userId is legacy provenance, never a local read boundary.
  addValueClause("session_id", filter.sessionId);
  addValueClause("conversation_id", filter.conversationId);
  addAgentIdClause(filter.agentId, filter.excludedAgentIds);
  addValueClause("app_id", filter.appId);
  addRangeClause("created_at", ">=", filter.createdAtGte);
  addRangeClause("created_at", "<", filter.createdAtLt);
  addArrayClause("memory_layer", filter.memoryLayer);
  addArrayClause("status", filter.status);
  addArrayClause(slim === "cover" ? "v.memory_id" : "memories.id", filter.ids);
  addMemoryKindClause(filter.memoryKind);
  addMemoryKindClause(filter.excludedMemoryKinds, true);
  addWorkMemoryScopeClause(filter.workMemoryUserId, filter.workMemoryProjectId);
  addTagClauses(filter.tags);
  if (filter.importedSkillsMode === "only") {
    if (!includesSkillLayer) {
      clauses.push("0 = 1");
    } else {
      clauses.push("memory_layer = 'Skill'");
      clauses.push("memmy_is_imported_skill(properties_json, info_json, tags_json, memory_key) = 1");
    }
  } else if (filter.importedSkillsMode === "exclude" && includesSkillLayer) {
    clauses.push("NOT (memory_layer = 'Skill' AND memmy_is_imported_skill(properties_json, info_json, tags_json, memory_key) = 1)");
  }
  if (includesSkillLayer) {
    addImportedSkillSourceExclusion(filter.excludedImportedSkillSourceAgentId);
  }
  if (filter.eligibleImportedSkillsOnly && includesSkillLayer) {
    clauses.push(`CASE WHEN memory_layer = 'Skill'
      AND memmy_is_imported_skill(properties_json, info_json, tags_json, memory_key) = 1
      THEN memmy_imported_skill_eligible(memories.properties_json, memories.info_json, memories.tags_json, memories.memory_key, memories.memory_value, memories.status, memories.deleted_at) = 1
        AND NOT (${agentSkillSourceDisconnectedSql("json_extract(memories.properties_json, '$.internal_info.source_agent_id')")})
      ELSE 1 END`);
    if (db) {
      const ineligibleIds = ineligibleColdCollisionSkillIds(db);
      if (ineligibleIds.length > 0) {
        clauses.push("memories.id NOT IN (SELECT value FROM json_each(?))");
        params.push(JSON.stringify(ineligibleIds));
      }
    }
  }
  if (filter.excludedIds?.length) {
    clauses.push("memories.id NOT IN (SELECT value FROM json_each(?))");
    params.push(JSON.stringify(filter.excludedIds));
  }

  return {
    where: clauses.join(" AND "),
    params
  };

  function addImportedSkillSourceExclusion(sourceAgentId: string | undefined): void {
    const normalized = sourceAgentId ? normalizeAgentIdKey(sourceAgentId) : undefined;
    if (!normalized) return;
    clauses.push(`NOT (memory_layer = 'Skill'
      AND memmy_is_imported_skill(properties_json, info_json, tags_json, memory_key) = 1
      AND ${importedSkillAgentIdSql("json_extract(properties_json, '$.internal_info.source_agent_id')")} = ?)`);
    params.push(normalized);
  }

  function addValueClause(column: string, value: string | undefined): void {
    if (value === undefined) {
      return;
    }
    clauses.push(`${column} = ?`);
    params.push(value);
  }

  function addRangeClause(column: string, operator: ">=" | "<", value: string | undefined): void {
    if (value === undefined) return;
    clauses.push(`${column} ${operator} ?`);
    params.push(value);
  }

  function addAgentIdClause(value: string | undefined, excludedValues: string[] | undefined): void {
    // The namespace owner remains Memmy; the panel filters by the producer it
    // displays, including History records written by the old HTTP envelope.
    const displayedSource = filter.panelSource ? panelMemorySourceSql("memories") : memoryDisplayedSourceSql("agent_id");
    if (value?.trim()) {
      const match = agentIdMatchClause(displayedSource, value);
      clauses.push(match.sql);
      params.push(...match.params);
      return;
    }
    const exclusion = agentIdExclusionClause(displayedSource, excludedValues ?? []);
    if (exclusion) {
      clauses.push(exclusion.sql);
      params.push(...exclusion.params);
    }
  }

  function addArrayClause(column: string, value: string | string[] | undefined): void {
    if (value === undefined) {
      return;
    }
    const values = Array.isArray(value) ? value : [value];
    if (values.length === 0) {
      return;
    }
    clauses.push(`${column} IN (${values.map(() => "?").join(", ")})`);
    params.push(...values);
  }

  function addMemoryKindClause(value: MemoryKind | MemoryKind[] | undefined, exclude = false): void {
    if (value === undefined) return;
    const values = Array.isArray(value) ? value : [value];
    if (values.length === 0) return;
    const expression = `COALESCE(
      json_extract(properties_json, '$.internal_info.memory_kind'),
      CASE memory_layer
        WHEN 'L1' THEN 'trace'
        WHEN 'L2' THEN 'policy'
        WHEN 'L3' THEN 'world_model'
        WHEN 'Skill' THEN 'skill'
        ELSE 'trace'
      END
    )`;
    clauses.push(`${expression} ${exclude ? "NOT IN" : "IN"} (${values.map(() => "?").join(", ")})`);
    params.push(...values);
  }

  function addWorkMemoryScopeClause(userId: string | undefined, projectId: string | null | undefined): void {
    if (projectId === undefined) return;
    void userId;
    const alias = slim === "cover" ? "v" : "memories";
    const normalizedProjectExpression = slim ? `${alias}.project_id` : "NULLIF(TRIM(CAST(json_extract(info_json, '$.project_id') AS TEXT)), '')";
    const kind = slim ? `${alias}.kind` : "COALESCE(json_extract(properties_json, '$.internal_info.memory_kind'), 'trace')";
    const projects = sharedProjectIds(db, projectId);
    clauses.push(`(
      ${kind} != 'work_memory'
      OR (${projectId === null ? `${normalizedProjectExpression} IS NULL`
        : `${normalizedProjectExpression} IN (${projects.map(() => "?").join(",")})`})
    )`);
    if (projectId !== null) params.push(...projects);
  }

  function addTagClauses(tags: string[] | undefined): void {
    for (const tag of tags ?? []) {
      const normalized = tag.trim().toLowerCase();
      if (!normalized) {
        continue;
      }
      clauses.push(`(
        EXISTS (
          SELECT 1 FROM json_each(memories.tags_json) AS memory_tag
          WHERE lower(CAST(memory_tag.value AS TEXT)) = ?
        )
        OR EXISTS (
          SELECT 1 FROM json_each(memories.info_json, '$.tags') AS info_tag
          WHERE lower(CAST(info_tag.value AS TEXT)) = ?
        )
        OR EXISTS (
          SELECT 1 FROM json_each(memories.properties_json, '$.tags') AS property_tag
          WHERE lower(CAST(property_tag.value AS TEXT)) = ?
        )
      )`);
      params.push(normalized, normalized, normalized);
    }
  }
}

function buildEpisodeWhere(userId?: string, query?: string, sourceAgent?: string, ownerScoped = false): { where: string; params: SqlValue[] } {
  const clauses = ["1=1"];
  const params: SqlValue[] = [];
  // Local callers omit the owner boundary; authenticated cloud panel reads opt in.
  if (ownerScoped && userId !== undefined) {
    clauses.push("user_id = ?");
    params.push(userId);
  }

  const normalizedSourceAgent = sourceAgent?.trim();
  if (normalizedSourceAgent) {
    const match = agentIdMatchClause("sessions.source", normalizedSourceAgent);
    clauses.push(`EXISTS (
      SELECT 1
      FROM sessions
      WHERE sessions.id = episodes.session_id
        AND ${match.sql}
    )`);
    params.push(...match.params);
  }

  const normalizedQuery = query?.trim();
  if (normalizedQuery) {
    const pattern = `%${escapeLikePattern(normalizedQuery)}%`;
    clauses.push(`(
      episodes.id LIKE ? ESCAPE '\\'
      OR COALESCE(episodes.title, '') LIKE ? ESCAPE '\\'
      OR COALESCE(episodes.summary, '') LIKE ? ESCAPE '\\'
      OR EXISTS (
        SELECT 1
        FROM raw_turns
        WHERE raw_turns.episode_id = episodes.id
          AND raw_turns.redacted_at IS NULL
          AND raw_turns.deleted_at IS NULL
          AND (
            COALESCE(raw_turns.user_text, '') LIKE ? ESCAPE '\\'
            OR COALESCE(raw_turns.assistant_text, '') LIKE ? ESCAPE '\\'
            OR COALESCE(raw_turns.reasoning_summary, '') LIKE ? ESCAPE '\\'
          )
      )
    )`);
    params.push(pattern, pattern, pattern, pattern, pattern, pattern);
  }

  return { where: clauses.join(" AND "), params };
}

function buildAnyTagWhere(tags: string[] | undefined): { where: string; params: SqlValue[] } {
  const normalized = (tags ?? [])
    .map((tag) => tag.trim().toLowerCase())
    .filter(Boolean);
  if (normalized.length === 0) return { where: "", params: [] };
  const clauses = normalized.map(() => `(
    EXISTS (
      SELECT 1 FROM json_each(memories.tags_json) AS memory_tag
      WHERE lower(CAST(memory_tag.value AS TEXT)) = ?
    )
    OR EXISTS (
      SELECT 1 FROM json_each(memories.info_json, '$.tags') AS info_tag
      WHERE lower(CAST(info_tag.value AS TEXT)) = ?
    )
    OR EXISTS (
      SELECT 1 FROM json_each(memories.properties_json, '$.tags') AS property_tag
      WHERE lower(CAST(property_tag.value AS TEXT)) = ?
    )
  )`);
  return {
    where: `(${clauses.join(" OR ")})`,
    params: normalized.flatMap((tag) => [tag, tag, tag])
  };
}

function prepareMemoryForStorage(memory: MemoryRow): {
  memory: MemoryRow;
  vectors: MemoryVectorValue[];
  vectorUpdates: MemoryVectorValue[];
} {
  const vectors = new Map(
    attachedMemoryVectorEntries(memory).map((entry) => [entry.vectorField, entry])
  );
  const vectorUpdates = new Map(
    dirtyMemoryVectorEntries(memory).map((entry) => [entry.vectorField, entry])
  );
  const internal = { ...memory.properties.internal_info };
  const ownerKey = memory.memoryLayer === "L1"
    ? "trace"
    : memory.memoryLayer === "L2"
      ? "policy"
      : memory.memoryLayer === "L3"
        ? "world_model"
        : "skill";
  const ownerValue = internal[ownerKey];
  if (ownerValue && typeof ownerValue === "object" && !Array.isArray(ownerValue)) {
    const owner = { ...ownerValue as Record<string, unknown> };
    const fields: EmbeddingRetryVectorField[] = memory.memoryLayer === "L1"
      ? ["vec_summary", "vec_action"]
      : ["vec"];
    for (const vectorField of fields) {
      const vector = finiteVector(owner[vectorField]);
      if (vector.length > 0) {
        const entry = {
          vectorField,
          vector,
          embeddingModel: stringLike(owner.embedding_model) ?? stringLike(internal.embedding_model),
          embeddingProvider: stringLike(owner.embedding_provider) ?? stringLike(internal.embedding_provider)
        };
        vectors.set(vectorField, entry);
        vectorUpdates.set(vectorField, entry);
      }
      delete owner[vectorField];
    }
    delete owner.embedding_model;
    delete owner.embedding_provider;
    delete owner.embedding_dim;
    internal[ownerKey] = owner;
  }
  delete internal.embedding_model;
  delete internal.embedding_provider;
  delete internal.embedding_dim;

  const clean = { ...memory };
  clean.properties = {
    ...memory.properties,
    internal_info: internal
  };
  return {
    memory: clean,
    vectors: [...vectors.values()],
    vectorUpdates: [...vectorUpdates.values()]
  };
}

function mergeMemoryVectors(
  current: MemoryVectorValue[],
  updates: MemoryVectorValue[]
): MemoryVectorValue[] {
  const merged = new Map(current.map((entry) => [entry.vectorField, entry]));
  for (const update of updates) {
    merged.set(update.vectorField, update);
  }
  return [...merged.values()];
}

function finiteVector(value: unknown): number[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is number => typeof item === "number" && Number.isFinite(item));
}

function stringField(record: Record<string, unknown>, key: string): string | null {
  const value = record[key];
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function mergeProperties(
  previous: MemoryRow["properties"],
  next: MemoryRow["properties"]
): MemoryRow["properties"] {
  return {
    ...previous,
    ...next,
    internal_info: {
      ...(previous.internal_info ?? {}),
      ...(next.internal_info ?? {})
    }
  };
}

function uniq<T>(values: T[]): T[] {
  return Array.from(new Set(values));
}

interface SqlSessionRow {
  id: string;
  user_id: string;
  project_id: string | null;
  source: string;
  profile_id: string;
  profile_label: string | null;
  workspace_id: string | null;
  workspace_path: string | null;
  host_session_key: string | null;
  conversation_id: string | null;
  status: "open" | "processing" | "closed";
  meta_json: string;
  opened_at: string;
  last_seen_at: string | null;
  closed_at: string | null;
  updated_at: string;
}

function sessionFromSql(row: SqlSessionRow): SessionRecord {
  return {
    id: row.id,
    userId: row.user_id,
    source: row.source,
    profileId: row.profile_id,
    profileLabel: row.profile_label ?? undefined,
    projectId: row.project_id ?? undefined,
    workspaceId: row.workspace_id ?? undefined,
    workspacePath: row.workspace_path ?? undefined,
    hostSessionKey: row.host_session_key ?? undefined,
    conversationId: row.conversation_id ?? undefined,
    status: row.status,
    meta: parseJson(row.meta_json, {}),
    openedAt: row.opened_at,
    lastSeenAt: row.last_seen_at ?? row.updated_at,
    closedAt: row.closed_at,
    updatedAt: row.updated_at
  };
}

interface SqlEpisodeRow {
  id: string;
  session_id: string;
  user_id: string;
  project_id: string | null;
  conversation_id: string | null;
  status: "open" | "processing" | "closed";
  title: string | null;
  summary: string | null;
  l1_memory_ids_json: string;
  raw_turn_ids_json: string;
  feedback_ids_json: string;
  decision_repair_ids_json: string;
  l2_policy_ids_json: string;
  l3_world_model_ids_json: string;
  skill_memory_ids_json: string;
  turn_count: number | null;
  r_task: number | null;
  reward_detail_json: string;
  pipeline_run_id: string | null;
  pipeline_status: "idle" | "running" | "succeeded" | "failed" | null;
  pipeline_error: string | null;
  meta_json: string;
  opened_at: string;
  closed_at: string | null;
  updated_at: string;
}

function episodeFromSql(row: SqlEpisodeRow): EpisodeRecord {
  const rawTurnIds = asStringArray(parseJson(row.raw_turn_ids_json, []));
  return {
    id: row.id,
    sessionId: row.session_id,
    userId: row.user_id,
    projectId: row.project_id ?? undefined,
    conversationId: row.conversation_id ?? undefined,
    status: row.status,
    title: row.title ?? undefined,
    summary: row.summary ?? undefined,
    l1MemoryIds: asStringArray(parseJson(row.l1_memory_ids_json, [])),
    rawTurnIds,
    feedbackIds: asStringArray(parseJson(row.feedback_ids_json, [])),
    decisionRepairIds: asStringArray(parseJson(row.decision_repair_ids_json, [])),
    l2PolicyIds: asStringArray(parseJson(row.l2_policy_ids_json, [])),
    l3WorldModelIds: asStringArray(parseJson(row.l3_world_model_ids_json, [])),
    skillMemoryIds: asStringArray(parseJson(row.skill_memory_ids_json, [])),
    turnCount: row.turn_count ?? rawTurnIds.length,
    rTask: row.r_task ?? undefined,
    rewardDetail: parseJson(row.reward_detail_json, {}),
    pipelineRunId: row.pipeline_run_id ?? undefined,
    pipelineStatus: row.pipeline_status ?? "idle",
    pipelineError: row.pipeline_error ?? undefined,
    meta: parseJson(row.meta_json, {}),
    openedAt: row.opened_at,
    closedAt: row.closed_at,
    updatedAt: row.updated_at
  };
}

interface SqlSkillClusterRow {
  id: string;
  user_id: string;
  project_id: string | null;
  tools_json: string;
  artifacts_json: string;
  tool_bigrams_json: string;
  centroid_json: string | null;
  skill_memory_id: string | null;
  meta_skill_md: string;
  processed_episode_ids_json: string;
  member_count: number;
  created_at: string;
  updated_at: string;
}

function skillClusterFromSql(row: SqlSkillClusterRow): SkillClusterRecord {
  const centroid = parseJson<number[] | null>(row.centroid_json, null);
  return {
    id: row.id,
    userId: row.user_id,
    projectId: row.project_id ?? undefined,
    tools: asStringArray(parseJson(row.tools_json, [])),
    artifacts: asStringArray(parseJson(row.artifacts_json, [])),
    toolBigrams: asStringArray(parseJson(row.tool_bigrams_json, [])),
    centroid: Array.isArray(centroid) ? centroid.filter((item): item is number => typeof item === "number") : null,
    skillMemoryId: row.skill_memory_id ?? undefined,
    metaSkillMd: row.meta_skill_md ?? "",
    processedEpisodeIds: asStringArray(parseJson(row.processed_episode_ids_json, [])),
    memberCount: row.member_count ?? 0,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

interface SqlSkillClusterMemberRow {
  cluster_id: string;
  episode_id: string;
  outcome: "success" | "failure" | "unknown";
  r_task: number | null;
  assigned_at: string;
}

function skillClusterMemberFromSql(row: SqlSkillClusterMemberRow): SkillClusterMemberRecord {
  return {
    clusterId: row.cluster_id,
    episodeId: row.episode_id,
    outcome: row.outcome,
    rTask: typeof row.r_task === "number" ? row.r_task : undefined,
    assignedAt: row.assigned_at
  };
}

interface SqlRawTurnRow {
  id: string;
  session_id: string;
  episode_id: string | null;
  turn_id: string;
  user_id: string;
  conversation_id: string | null;
  user_text: string | null;
  assistant_text: string | null;
  reasoning_summary: string | null;
  tool_calls_json: string;
  tool_results_json: string;
  source_memory_ids_json: string;
  usage_json: string;
  message_payload_json: string;
  status: string;
  redacted_at: string | null;
  deleted_at: string | null;
  created_at: string;
}

interface SqlFeedbackRow {
  id: string;
  user_id: string;
  project_id: string | null;
  conversation_id: string | null;
  session_id: string | null;
  episode_id: string | null;
  l1_memory_id: string | null;
  raw_turn_id: string | null;
  channel: FeedbackRequest["channel"];
  polarity: FeedbackRequest["polarity"];
  magnitude: number;
  rationale: string | null;
  raw_payload_json: string;
  context_hash: string | null;
  created_at: string;
}

function rawTurnFromSql(row: SqlRawTurnRow): RawTurnRecord {
  return {
    id: row.id,
    sessionId: row.session_id,
    episodeId: row.episode_id ?? undefined,
    turnId: row.turn_id,
    userId: row.user_id,
    conversationId: row.conversation_id ?? undefined,
    userText: row.user_text ?? undefined,
    assistantText: row.assistant_text ?? undefined,
    reasoningSummary: row.reasoning_summary ?? undefined,
    toolCalls: parseJson(row.tool_calls_json, []),
    toolResults: parseJson(row.tool_results_json, []),
    sourceMemoryIds: asStringArray(parseJson(row.source_memory_ids_json, [])),
    usage: parseJson(row.usage_json, {}),
    messagePayload: parseJson(row.message_payload_json, {}),
    status: row.status,
    redactedAt: row.redacted_at,
    deletedAt: row.deleted_at,
    createdAt: row.created_at
  };
}

function feedbackFromSql(row: SqlFeedbackRow): FeedbackRecord {
  return {
    id: row.id,
    userId: row.user_id,
    projectId: row.project_id ?? undefined,
    conversationId: row.conversation_id ?? undefined,
    sessionId: row.session_id ?? undefined,
    episodeId: row.episode_id ?? undefined,
    l1MemoryId: row.l1_memory_id ?? undefined,
    rawTurnId: row.raw_turn_id ?? undefined,
    channel: row.channel,
    polarity: row.polarity,
    magnitude: row.magnitude,
    rationale: row.rationale ?? undefined,
    rawPayload: parseJson(row.raw_payload_json, {}),
    contextHash: row.context_hash ?? undefined,
    createdAt: row.created_at
  };
}

interface SqlRecallEventRow {
  id: string;
  namespace_id: string | null;
  session_id: string | null;
  episode_id: string | null;
  turn_id: string | null;
  user_id: string;
  query: string;
  query_hash: string | null;
  layers_json: string;
  candidate_memory_ids_json: string;
  injected_memory_ids_json: string;
  hit_memory_ids_json: string;
  dropped_json: string;
  outcome: NonNullable<RecallEventRecord["outcome"]>;
  request_json: string;
  query_id: string | null;
  user_memory_candidate_ids_json: string;
  l1_candidate_ids_json: string;
  merged_source_turn_ids_json: string;
  member_memory_ids_by_source_turn_id_json: string;
  created_at: string;
}

function recallEventFromSql(row: SqlRecallEventRow, denied: Set<string>): RecallEventRecord {
  return {
    id: row.id,
    namespaceId: row.namespace_id ?? undefined,
    sessionId: row.session_id ?? undefined,
    episodeId: row.episode_id ?? undefined,
    turnId: row.turn_id ?? undefined,
    userId: row.user_id,
    query: row.query,
    queryHash: row.query_hash ?? undefined,
    layers: asStringArray(parseJson(row.layers_json, [])) as MemoryLayer[],
    candidateMemoryIds: asStringArray(parseJson(row.candidate_memory_ids_json, [])),
    injectedMemoryIds: asStringArray(parseJson(row.injected_memory_ids_json, [])),
    hitMemoryIds: asStringArray(parseJson(row.hit_memory_ids_json, [])),
    dropped: parseJson(row.dropped_json, []),
    outcome: row.outcome,
    request: protectRequest(parseJson(row.request_json, {}), denied),
    queryId: row.query_id ?? undefined,
    userMemoryCandidateIds: asStringArray(parseJson(row.user_memory_candidate_ids_json, [])),
    l1CandidateIds: asStringArray(parseJson(row.l1_candidate_ids_json, [])),
    mergedSourceTurnIds: asStringArray(parseJson(row.merged_source_turn_ids_json, [])),
    memberMemoryIdsBySourceTurnId: parseJson(row.member_memory_ids_by_source_turn_id_json, {}),
    createdAt: row.created_at
  };
}

interface SqlSchedulingMetadata {
  queue_lane: string | null; resource_class: string | null; enqueue_seq: number | null;
  first_queued_at: string | null; base_priority: number | null; policy_version: number | null;
}
function schedulingMetadataFromSql(row: SqlSchedulingMetadata): SchedulingMetadata {
  return { queueLane: row.queue_lane, resourceClass: row.resource_class, enqueueSeq: row.enqueue_seq,
    firstQueuedAt: row.first_queued_at, basePriority: row.base_priority, policyVersion: row.policy_version };
}

interface SqlJobRow extends SqlSchedulingMetadata {
  id: string;
  job_type: JobType;
  status: JobStatus;
  dedupe_key: string | null;
  user_id: string;
  session_id: string | null;
  episode_id: string | null;
  target_memory_id: string | null;
  scope_key: string | null;
  scope_seq: number | null;
  payload_json: string;
  attempts: number;
  max_attempts: number;
  leased_until: string | null;
  lease_owner: string | null;
  lease_token: string | null;
  available_at: string | null;
  blocked_reason: string | null;
  failure_count: number;
  lease_count: number;
  lease_recovery_count: number;
  last_error: string | null;
  created_at: string;
  updated_at: string;
}

interface SqlMemoryProcessingRow {
  memory_id: string;
  state: MemoryProcessingRecord["state"];
  stage: MemoryProcessingRecord["stage"] | null;
  active_job_id: string | null;
  attempt_count: number;
  manual_retry_count: number;
  retry_action: MemoryProcessingRecord["retryAction"];
  error_code: string | null;
  error_message: string | null;
  failed_at: string | null;
  auto_retry_scheduled?: number;
  updated_at: string;
}

interface SqlEmbeddingRetryRow extends SqlSchedulingMetadata {
  id: string;
  target_kind: EmbeddingRetryTargetKind;
  target_id: string;
  vector_field: EmbeddingRetryVectorField;
  source_text: string;
  embed_role: "document" | "query";
  status: EmbeddingRetryStatus;
  attempts: number;
  lease_count: number;
  lease_recovery_count: number;
  max_attempts: number;
  next_attempt_at: number;
  claimed_by: string | null;
  lease_until: number | null;
  lease_token: string | null;
  blocked_reason: string | null;
  last_error: string | null;
  model_steps_json: string;
  created_at: number;
  updated_at: number;
}

interface SqlSkillTrialRow {
  id: string;
  user_id: string;
  project_id: string | null;
  skill_memory_id: string;
  session_id: string | null;
  episode_id: string | null;
  l1_memory_id: string | null;
  raw_turn_id: string | null;
  turn_id: string | null;
  tool_call_id: string | null;
  status?: SkillTrialRecord["status"];
  outcome: SkillTrialRecord["outcome"];
  feedback_id: string | null;
  created_at: string;
  resolved_at: string | null;
}

interface SqlTracePolicyLinkRow {
  id: string;
  user_id: string;
  l1_memory_id: string;
  l2_memory_id: string;
  relation: string;
  strength: number;
  created_at: string;
}

interface SqlDecisionRepairRow {
  id: string;
  session_id: string | null;
  episode_id: string | null;
  raw_turn_id: string | null;
  user_id: string;
  project_id: string | null;
  context_hash: string | null;
  issue: string;
  suggestion: string;
  preference: string | null;
  anti_pattern: string | null;
  high_value_memory_ids_json: string;
  low_value_memory_ids_json: string;
  attached_policy_memory_ids_json: string;
  feedback_id: string | null;
  validated: number;
  source_json: string;
  meta_json: string;
  created_at: string;
}

interface SqlCandidatePoolRow {
  id: string;
  user_id: string;
  session_id: string | null;
  source_memory_id: string;
  candidate_key: string;
  candidate_value: string;
  score: number;
  status: CandidatePoolRecord["status"];
  evidence_json: string;
  created_at: string;
  updated_at: string;
  expires_at: string | null;
}

interface SqlAuditLogRow {
  id: string;
  user_id: string;
  session_id: string | null;
  actor_json: string;
  action: string;
  target_kind: string;
  target_id: string;
  before_json: string | null;
  after_json: string | null;
  meta_json: string;
  created_at: string;
}

/**
 * Fold embedding maintenance queue rows into the four counters the panel shows.
 * Shared by the global statistics and the fixed-target progress read so both
 * describe queue occupancy the same way.
 */
function countEmbeddingMaintenanceTasks(
  tasks: readonly EmbeddingMaintenanceTask[],
  isCurrentWork: (task: EmbeddingMaintenanceTask) => boolean = () => true
): { pending: number; active: number; stale: number; failed: number } {
  const counts = { pending: 0, active: 0, stale: 0, failed: 0 };
  const failures = new Set<string>();
  for (const task of tasks) {
    if (!isCurrentWork(task)) continue;
    if (task.status === "failed") {
      // History can contain multiple failures for the same still-unresolved target.
      failures.add(`${task.userMemory ? "user" : "memory"}:${task.targetId}:${task.vectorField ?? "default"}`);
    } else counts[task.status]++;
  }
  counts.failed = failures.size;
  return counts;
}

function jobFromSql(row: SqlJobRow): EvolutionJobRecord {
  return {
    ...schedulingMetadataFromSql(row),
    id: row.id,
    jobType: row.job_type,
    status: row.status,
    dedupeKey: row.dedupe_key ?? undefined,
    userId: row.user_id,
    sessionId: row.session_id ?? undefined,
    episodeId: row.episode_id ?? undefined,
    targetMemoryId: row.target_memory_id ?? undefined,
    scopeKey: row.scope_key ?? undefined,
    scopeSeq: row.scope_seq ?? undefined,
    payload: parseJson(row.payload_json, {}),
    attempts: row.attempts,
    maxAttempts: row.max_attempts,
    leasedUntil: row.leased_until,
    leaseOwner: row.lease_owner,
    leaseToken: row.lease_token,
    availableAt: row.available_at,
    blockedReason: row.blocked_reason,
    failureCount: row.failure_count,
    leaseCount: row.lease_count,
    leaseRecoveryCount: row.lease_recovery_count,
    lastError: row.last_error,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

function memoryProcessingFromSql(row: SqlMemoryProcessingRow): MemoryProcessingRecord {
  return {
    memoryId: row.memory_id,
    state: row.state,
    stage: row.stage,
    activeJobId: row.active_job_id,
    attemptCount: row.attempt_count,
    manualRetryCount: row.manual_retry_count,
    retryAction: row.retry_action,
    errorCode: row.error_code,
    errorMessage: row.error_message,
    failedAt: row.failed_at,
    autoRetryScheduled: row.auto_retry_scheduled === 1,
    updatedAt: row.updated_at
  };
}

function mergeJobPayload(existing: Record<string, unknown>, next: Record<string, unknown>): Record<string, unknown> {
  const merged = {
    ...existing,
    ...next
  };
  const existingRunAfter = typeof existing.runAfter === "string" ? Date.parse(existing.runAfter) : Number.NaN;
  const nextRunAfter = typeof next.runAfter === "string" ? Date.parse(next.runAfter) : Number.NaN;
  if (Number.isFinite(existingRunAfter) && Number.isFinite(nextRunAfter)) {
    merged.runAfter = existingRunAfter <= nextRunAfter ? existing.runAfter : next.runAfter;
  }
  return merged;
}

function embeddingRetryFromSql(row: SqlEmbeddingRetryRow): EmbeddingRetryRecord {
  return {
    ...schedulingMetadataFromSql(row),
    id: row.id,
    targetKind: row.target_kind,
    targetId: row.target_id,
    vectorField: row.vector_field,
    sourceText: row.source_text,
    embedRole: row.embed_role,
    status: row.status,
    attempts: row.attempts,
    leaseCount: row.lease_count,
    leaseRecoveryCount: row.lease_recovery_count,
    maxAttempts: row.max_attempts,
    nextAttemptAt: row.next_attempt_at,
    claimedBy: row.claimed_by,
    leaseUntil: row.lease_until,
    leaseToken: row.lease_token,
    blockedReason: row.blocked_reason,
    lastError: row.last_error,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

function skillTrialFromSql(row: SqlSkillTrialRow): SkillTrialRecord {
  return {
    id: row.id,
    userId: row.user_id,
    projectId: row.project_id ?? undefined,
    skillMemoryId: row.skill_memory_id,
    sessionId: row.session_id ?? undefined,
    episodeId: row.episode_id ?? undefined,
    l1MemoryId: row.l1_memory_id ?? undefined,
    rawTurnId: row.raw_turn_id ?? undefined,
    turnId: row.turn_id ?? undefined,
    toolCallId: row.tool_call_id ?? undefined,
    status: row.status ?? statusFromOutcome(row.outcome),
    outcome: row.outcome,
    feedbackId: row.feedback_id ?? undefined,
    createdAt: row.created_at,
    resolvedAt: row.resolved_at
  };
}

function statusFromOutcome(outcome: SkillTrialRecord["outcome"]): SkillTrialRecord["status"] {
  if (outcome === "success") return "pass";
  if (outcome === "failure" || outcome === "cancelled") return "fail";
  return "pending";
}

function tracePolicyLinkFromSql(row: SqlTracePolicyLinkRow): TracePolicyLinkRecord {
  return {
    id: row.id,
    userId: row.user_id,
    l1MemoryId: row.l1_memory_id,
    l2MemoryId: row.l2_memory_id,
    relation: row.relation,
    strength: row.strength,
    createdAt: row.created_at
  };
}

function decisionRepairFromSql(row: SqlDecisionRepairRow): DecisionRepairRecord {
  return {
    id: row.id,
    sessionId: row.session_id ?? undefined,
    episodeId: row.episode_id ?? undefined,
    rawTurnId: row.raw_turn_id ?? undefined,
    userId: row.user_id,
    projectId: row.project_id ?? undefined,
    contextHash: row.context_hash ?? undefined,
    issue: row.issue,
    suggestion: row.suggestion,
    preference: row.preference ?? undefined,
    antiPattern: row.anti_pattern ?? undefined,
    highValueMemoryIds: asStringArray(parseJson(row.high_value_memory_ids_json, [])),
    lowValueMemoryIds: asStringArray(parseJson(row.low_value_memory_ids_json, [])),
    attachedPolicyMemoryIds: asStringArray(parseJson(row.attached_policy_memory_ids_json, [])),
    feedbackId: row.feedback_id ?? undefined,
    validated: row.validated !== 0,
    source: parseJson(row.source_json, {}),
    meta: parseJson(row.meta_json, {}),
    createdAt: row.created_at
  };
}

function candidatePoolFromSql(row: SqlCandidatePoolRow): CandidatePoolRecord {
  return {
    id: row.id,
    userId: row.user_id,
    sessionId: row.session_id ?? undefined,
    sourceMemoryId: row.source_memory_id,
    candidateKey: row.candidate_key,
    candidateValue: row.candidate_value,
    score: row.score,
    status: row.status,
    evidence: parseJson(row.evidence_json, {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    expiresAt: row.expires_at
  };
}

function auditLogFromSql(row: SqlAuditLogRow): AuditLogRecord {
  return {
    id: row.id,
    userId: row.user_id,
    sessionId: row.session_id ?? undefined,
    actor: parseJson(row.actor_json, {}),
    action: row.action,
    targetKind: row.target_kind,
    targetId: row.target_id,
    before: row.before_json ? parseJson(row.before_json, undefined) : undefined,
    after: row.after_json ? parseJson(row.after_json, undefined) : undefined,
    meta: parseJson(row.meta_json, {}),
    createdAt: row.created_at
  };
}

function apiLogFromSql(row: SqlApiLogRow): ApiLogRecord {
  return {
    id: row.id,
    toolName: row.tool_name,
    ...(row.source_agent ? { sourceAgent: row.source_agent } : {}),
    inputJson: row.input_json,
    outputJson: row.output_json,
    durationMs: row.duration_ms,
    success: row.success !== 0,
    calledAt: row.called_at
  };
}

interface SqlChangeRow {
  seq: number;
  memory_id: string;
  namespace_id: string | null;
  kind: string | null;
  op: string | null;
  entity_id: string | null;
  user_id: string;
  change_type: string;
  version: number | null;
  before_json: string | null;
  after_json: string | null;
  source: string;
  created_at: string;
}

function versionFromChangePayload(payload: unknown): number | null {
  if (typeof payload !== "object" || payload === null || Array.isArray(payload)) {
    return null;
  }
  const version = (payload as { version?: unknown }).version;
  return typeof version === "number" && Number.isFinite(version) ? version : null;
}

function inferChangeKind(change: Omit<ChangeLogRecord, "seq">): string | null {
  if (change.changeType.includes("skill_trial")) return "skill_trial";
  if (change.changeType.includes("recall")) return "recall";
  if (change.changeType.includes("feedback")) return "feedback";
  if (change.changeType.includes("raw_turn") || change.memoryId.startsWith("raw_")) return "raw_turn";
  if (change.changeType.includes("session") || change.memoryId.startsWith("session_")) return "session";
  if (change.changeType.includes("episode") || change.memoryId.startsWith("episode_")) return "episode";
  if (change.changeType.includes("job") || change.memoryId.startsWith("job_")) return "job";
  const payload = isRecordLike(change.after) ? change.after : isRecordLike(change.before) ? change.before : undefined;
  const layer = payload?.memoryLayer ?? payload?.memory_layer;
  if (layer === "L1") return "trace";
  if (layer === "L2") return "policy";
  if (layer === "L3") return "world_model";
  if (layer === "Skill") return "skill";
  return null;
}

function inferChangeOp(changeType: string): string {
  if (changeType.includes("delete")) return "deleted";
  if (changeType.includes("archive")) return "archived";
  if (changeType.includes("create") || changeType.includes("insert") || changeType === "upsert") return "created";
  return "updated";
}

function inferNamespaceId(change: Omit<ChangeLogRecord, "seq">): string | null {
  const payload = isRecordLike(change.after) ? change.after : isRecordLike(change.before) ? change.before : undefined;
  const userId = stringLike(payload?.userId ?? payload?.user_id) ?? change.userId;
  const tenantId = stringLike(payload?.tenantId ?? payload?.tenant_id);
  const projectOrWorkspace = stringLike(
    payload?.projectId ??
    payload?.project_id ??
    payload?.workspaceId ??
    payload?.workspace_id ??
    payload?.appId ??
    payload?.app_id
  );
  const source = stringLike(payload?.source ?? payload?.agentId ?? payload?.agent_id) ?? DEFAULT_NAMESPACE_SOURCE;
  const profileId = stringLike(
    payload?.profileId ??
    payload?.profile_id ??
    (payload ? nestedString(payload, "info", "profile_id") : undefined) ??
    (payload ? nestedString(payload, "properties", "info", "profile_id") : undefined)
  ) ?? "default";
  const parts = [
    tenantId,
    userId,
    projectOrWorkspace,
    source,
    profileId
  ].filter(Boolean);
  return parts.length ? parts.join(":") : null;
}

function primaryKeyColumn(table: BundleTableName): string | undefined {
  if (table === "memory_change_log") return "seq";
  if (table === "memory_processing_state") return "memory_id";
  if (table === "runtime_kv") return "key";
  return "id";
}

interface BundleIdentity {
  primaryKey: string;
  sourceId: string;
  columns: string[];
  values: Array<string | number>;
}

/** The new-L3 unit a bundle row belongs to, for the tables that hold one unit's state. */
function bundleRowL3UnitKey(table: string, row: Record<string, unknown>): string | null {
  const record = (value: unknown): Record<string, unknown> => {
    const parsed = typeof value === "string" ? parseJson<unknown>(value, {}) : value;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {};
  };
  const text = (value: unknown) => (typeof value === "string" && value ? value : null);
  switch (table) {
    case "l3_units":
    case "l3_items":
      return text(row.unit_key);
    case "l3_unit_batches":
      return text(row.machine_unit_key);
    case "evolution_jobs": {
      if (row.job_type === "l3_unit_update") return text(row.scope_key);
      const payload = record(row.payload_json);
      return row.job_type === "project_environment_profile" && payload.mode === "l3_field" ? text(payload.unitKey) : null;
    }
    case "memories":
      return text(record(record(record(row.properties_json).internal_info).l3_field).unit_key);
    default:
      return null;
  }
}

function bundleIdentity(
  table: BundleTableName,
  row: Record<string, unknown>
): BundleIdentity | undefined {
  const newTableIdentityColumns: Partial<Record<BundleTableName, string[]>> = {
    memory_capture_claims: ["user_id", "source", "qa_hash"],
    source_turn_captures: ["user_id", "source", "profile_id", "namespace_key", "conversation_id", "turn_id"],
    l3_world_model_scopes: ["scope_key"],
    l3_world_model_session_cursors: ["session_id"],
    work_memory_session_cursors: ["session_id"],
    l3_world_model_input_traces: ["session_id", "trace_seq"],
    l3_world_model_evidence_batches: ["id"],
    l3_world_model_batch_targets: ["batch_id", "target_field"],
    l3_world_model_project_environment_state: ["user_id", "project_id"],
    l3_units: ["unit_key"],
    l3_user_projects: ["user_id", "root_path"]
  };
  const newColumns = newTableIdentityColumns[table];
  if (newColumns) {
    const values = newColumns.map((column) => row[column]);
    if (values.some((value) => typeof value !== "string" && typeof value !== "number")) {
      return undefined;
    }
    const identity: Record<string, string | number> = {};
    for (const [index, column] of newColumns.entries()) {
      identity[column] = values[index] as string | number;
    }
    return {
      primaryKey: newColumns.join("+"),
      sourceId: canonicalJson(identity),
      columns: newColumns,
      values: values as Array<string | number>
    };
  }

  const primaryKey = primaryKeyColumn(table);
  const value = primaryKey ? row[primaryKey] : undefined;
  if (!primaryKey || (typeof value !== "string" && typeof value !== "number")) {
    return undefined;
  }
  return {
    primaryKey,
    sourceId: String(value),
    columns: [primaryKey],
    values: [value]
  };
}

function recordMigrationMap(
  migrationMap: Record<string, Record<string, string>>,
  table: string,
  sourceId: string | number,
  targetId: string | number
): void {
  const tableMap = migrationMap[table] ?? {};
  tableMap[String(sourceId)] = String(targetId);
  migrationMap[table] = tableMap;
}

function isRecordLike(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringLike(value: unknown): string | undefined {
  return typeof value === "string" && value ? value : undefined;
}

function nestedString(record: Record<string, unknown>, ...path: string[]): string | undefined {
  let value: unknown = record;
  for (const key of path) {
    if (!isRecordLike(value)) return undefined;
    value = value[key];
  }
  return stringLike(value);
}

function redactBundleRow(table: BundleTableName, row: Record<string, unknown>): Record<string, unknown> {
  if (table === "evolution_jobs" && row.job_type === "capture_replay") {
    return { ...row, payload_json: JSON.stringify({ rawTextExcluded: true }) };
  }
  if (table !== "raw_turns") {
    return row;
  }
  return {
    ...row,
    user_text: null,
    assistant_text: null,
    reasoning_summary: null,
    tool_calls_json: "[]",
    tool_results_json: "[]",
    redacted_at: row.redacted_at ?? nowIso()
  };
}

function normalizeRedactedL3WorldModelBundle(
  tables: Record<string, Array<Record<string, unknown>>>
): Record<string, Array<Record<string, unknown>>> {
  const batches = tables.l3_world_model_evidence_batches ?? [];
  const terminalBatchIds = new Set(
    batches
      .filter((row) => typeof row.terminal_outcome === "string" && row.terminal_outcome)
      .map((row) => String(row.id))
  );
  tables.l3_world_model_evidence_batches = batches.filter((row) => terminalBatchIds.has(String(row.id)));
  tables.l3_world_model_batch_targets = (tables.l3_world_model_batch_targets ?? [])
    .filter((row) => terminalBatchIds.has(String(row.batch_id)));
  tables.evolution_jobs = (tables.evolution_jobs ?? []).filter((row) => {
    const jobType = row.job_type;
    if (
      jobType !== "l3_world_model_update" &&
      jobType !== "project_environment_profile" &&
      jobType !== "l3_unit_update"
    ) return true;
    return row.status === "succeeded" || row.status === "dead_letter";
  });
  // Unfinished unit batches depend on raw text that a redacted bundle no longer carries.
  tables.l3_unit_batches = (tables.l3_unit_batches ?? []).filter((row) => row.status === "applied");
  tables.l3_world_model_project_environment_state = (
    tables.l3_world_model_project_environment_state ?? []
  ).map((row) => ({
    ...row,
    status: "uninitialized",
    current_scan_id: null,
    last_error: null
  }));

  const exportedAt = nowIso();
  const cursors = new Map<string, Record<string, unknown>>();
  for (const row of tables.l3_world_model_session_cursors ?? []) {
    if (typeof row.session_id === "string") cursors.set(row.session_id, row);
  }
  for (const trace of tables.l3_world_model_input_traces ?? []) {
    if (typeof trace.session_id !== "string" || typeof trace.trace_seq !== "number") continue;
    const current = cursors.get(trace.session_id);
    const lastScheduledSeq = typeof current?.last_scheduled_seq === "number"
      ? current.last_scheduled_seq
      : 0;
    if (trace.trace_seq <= lastScheduledSeq) continue;
    cursors.set(trace.session_id, {
      ...(current ?? { __table: "l3_world_model_session_cursors" }),
      session_id: trace.session_id,
      last_scheduled_seq: trace.trace_seq,
      updated_at: exportedAt
    });
  }
  tables.l3_world_model_session_cursors = [...cursors.values()];
  return tables;
}

function serializeBundleRow(table: BundleTableName, row: Record<string, unknown>): Record<string, unknown> {
  const serialized: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(row)) {
    serialized[key] = Buffer.isBuffer(value)
      ? { __memmy_type: "buffer", base64: value.toString("base64") }
      : value;
  }
  serialized.__table = table;
  return serialized;
}

function deserializeBundleRow(row: Record<string, unknown>): Record<string, unknown> {
  const normalized: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(row)) {
    if (key === "__table") {
      continue;
    }
    normalized[key] = isSerializedBuffer(value)
      ? Buffer.from(value.base64, "base64")
      : value;
  }
  return normalized;
}

function applyBundleDefaults(table: BundleTableName, row: Record<string, unknown>): Record<string, unknown> {
  if (table === "evolution_jobs" || table === "embedding_retry_queue") {
    // A queue position belongs to the database it was taken in: an imported row is numbered on
    // insert, after what is already queued here, instead of colliding with (or, on replace,
    // displacing) a local row that holds the same number.
    const { enqueue_seq: _sourcePosition, ...rest } = row;
    return rest;
  }
  if (table === "sessions" && row.last_seen_at === undefined) {
    return {
      ...row,
      last_seen_at: row.updated_at ?? row.opened_at ?? nowIso()
    };
  }
  if (table === "episodes") {
    const rawTurnIds = typeof row.raw_turn_ids_json === "string"
      ? asStringArray(parseJson(row.raw_turn_ids_json, []))
      : [];
    return {
      ...row,
      project_id: row.project_id ?? null,
      feedback_ids_json: row.feedback_ids_json ?? "[]",
      decision_repair_ids_json: row.decision_repair_ids_json ?? "[]",
      l2_policy_ids_json: row.l2_policy_ids_json ?? "[]",
      l3_world_model_ids_json: row.l3_world_model_ids_json ?? "[]",
      skill_memory_ids_json: row.skill_memory_ids_json ?? "[]",
      turn_count: row.turn_count ?? rawTurnIds.length,
      r_task: row.r_task ?? null,
      reward_detail_json: row.reward_detail_json ?? "{}",
      pipeline_run_id: row.pipeline_run_id ?? null,
      pipeline_status: row.pipeline_status ?? "idle",
      pipeline_error: row.pipeline_error ?? null
    };
  }
  return row;
}

function normalizeBundleSqlValue(value: unknown): SqlValue {
  if (Buffer.isBuffer(value)) {
    return value;
  }
  if (typeof value === "string" || typeof value === "number") {
    return value;
  }
  if (value === null || value === undefined) {
    return null;
  }
  return toJson(value);
}

function isL3WorldModelTargetField(value: unknown): value is L3WorldModelTargetField {
  return value === "general_rules_and_safety_constraints" ||
    value === "project_contract" ||
    value === "domain_knowledge";
}

function updateL3WorldModelBatchTerminalOutcome(
  db: Database.Database,
  batchId: string,
  at: string
): void {
  const rows = db.prepare(
    `SELECT status FROM l3_world_model_batch_targets WHERE batch_id = ?`
  ).all(batchId) as Array<{ status: L3WorldModelBatchTargetRecord["status"] }>;
  if (rows.length === 0 || rows.some((row) => row.status === "queued")) return;
  const applied = rows.filter((row) => row.status === "applied").length;
  const terminalOutcome: NonNullable<L3WorldModelEvidenceBatchRecord["terminalOutcome"]> = applied === rows.length
    ? "applied"
    : applied === 0
      ? "dead_letter"
      : "partial_dead_letter";
  db.prepare(
    `UPDATE l3_world_model_evidence_batches
     SET terminal_outcome = ?, completed_at = ?, updated_at = ?
     WHERE id = ?`
  ).run(terminalOutcome, at, at, batchId);
}

/** Persist revocation even when a partial bundle has not supplied its job yet. */
function cancelL3WorldModelTraceTarget(db: Database.Database, batchId: string, field: L3WorldModelTargetField, at: string): void {
  db.prepare(`UPDATE l3_world_model_batch_targets
    SET status='applied',no_change=1,applied_at=?,updated_at=?
    WHERE batch_id=? AND target_field=? AND status='queued'`).run(at, at, batchId, field);
  const targetStatus = db.prepare("SELECT status FROM l3_world_model_batch_targets WHERE batch_id=? AND target_field=?")
    .pluck().get(batchId, field);
  const jobStatus = targetStatus === "dead_letter" ? "dead_letter" : "succeeded";
  db.prepare(`UPDATE evolution_jobs SET status=?,leased_until=NULL,lease_owner=NULL,lease_token=NULL,
      available_at=NULL,blocked_reason=NULL,last_error=NULL,updated_at=?
    WHERE job_type='l3_world_model_update'
      AND json_extract(payload_json,'$.batchId')=? AND json_extract(payload_json,'$.targetField')=?
      AND status IN ('queued','leased','failed')`).run(jobStatus, at, batchId, field);
  updateL3WorldModelBatchTerminalOutcome(db, batchId, at);
}

function isSerializedBuffer(value: unknown): value is { __memmy_type: "buffer"; base64: string } {
  return typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    (value as { __memmy_type?: unknown }).__memmy_type === "buffer" &&
    typeof (value as { base64?: unknown }).base64 === "string";
}

function evolutionJobOrderSql(): string {
  const memoryProcessingJob = `job_type IN ('trace_summary', 'import_summary', 'observation_extract', 'embedding')
    AND target_memory_id IS NOT NULL`;
  return `${evolutionJobPrioritySql()} ASC,
           CASE WHEN ${memoryProcessingJob}
             THEN COALESCE(
               (SELECT created_at FROM memories WHERE memories.id = evolution_jobs.target_memory_id),
               created_at
             )
             ELSE ''
           END DESC,
           CASE
             WHEN job_type IN ('episode_assignment', 'episode_finalize', 'trace_summary', 'import_summary', 'observation_extract') THEN 0
             WHEN job_type = 'embedding' THEN 1
             ELSE 2
           END ASC,
           CASE WHEN status = 'leased' THEN 0 ELSE 1 END ASC,
           created_at ASC,
           rowid ASC`;
}

function evolutionJobPrioritySql(): string {
  const onboardingFirstReportTarget = targetMemoryMatchesSql(onboardingFirstReportMemorySql("memories"));
  const importedTarget = targetMemoryMatchesSql(agentSourceMemorySql("memories"));
  const interactiveL1Target = targetMemoryMatchesSql(
    `memories.memory_layer = 'L1' AND NOT (${agentSourceMemorySql("memories")})`
  );
  // The background drain leases only the highest tier present. Computer History
  // shares the trace tier so recency, not a backfill of old Agent turns, decides
  // when a fresh History window becomes memory.
  return `CASE
             WHEN base_priority = ${FOREGROUND_TURN_PRIORITY} THEN ${FOREGROUND_TURN_PRIORITY}
             WHEN job_type IN ('trace_summary', 'import_summary', 'observation_extract', 'embedding')
               AND ${onboardingFirstReportTarget} THEN -100
             WHEN json_extract(payload_json, '$.source') = 'memory.processing.manual_retry' THEN 0
             WHEN job_type IN ('trace_summary', 'import_summary')
               AND json_extract(payload_json, '$.source') IN (
                 'startup.processing_repair',
                 'startup.placeholder_summary_repair'
               ) THEN 90
             WHEN job_type IN ('episode_assignment', 'episode_finalize', 'trace_summary', 'observation_extract')
               OR (job_type = 'embedding' AND ${interactiveL1Target}) THEN 1
             WHEN job_type = 'import_summary'
               OR (job_type = 'embedding' AND ${importedTarget}) THEN 2
             WHEN job_type = 'embedding' THEN 3
             WHEN job_type = 'episode_idle_close' THEN 10
             WHEN job_type = 'episode_title' THEN 15
             WHEN job_type = 'reflection' THEN 20
             WHEN job_type = 'decision_repair' THEN 25
             WHEN job_type = 'reward' THEN 30
             WHEN job_type = 'span_big_turn' THEN 35
             WHEN job_type = 'l2_association' THEN 40
             WHEN job_type = 'l2_induction' THEN 50
             WHEN job_type = 'project_environment_profile' THEN 55
             WHEN job_type IN ('l3_abstraction', 'l3_world_model_update', 'l3_unit_update') THEN 60
             WHEN job_type = 'skill_crystallization' THEN 70
             WHEN job_type = 'skill_cluster_assign' THEN 72
             WHEN job_type = 'skill_batch_evolve' THEN 73
             WHEN job_type = 'skill_trial_resolve' THEN 80
             ELSE 100
           END`;
}

function targetMemoryMatchesSql(predicate: string): string {
  return `EXISTS (
    SELECT 1
    FROM memories
    WHERE memories.id = evolution_jobs.target_memory_id
      AND ${predicate}
  )`;
}

function agentSourceMemorySql(alias: string): string {
  return `(
    json_extract(${alias}.properties_json, '$.internal_info.plugin_algorithm') LIKE 'memory.add.import_async.%'
    OR EXISTS (
      SELECT 1
      FROM json_each(${alias}.tags_json)
      WHERE lower(json_each.value) = 'agent-source'
    )
  )`;
}

function onboardingFirstReportMemorySql(alias: string): string {
  return `(
    lower(COALESCE(${alias}.agent_id, '')) = 'memmy-onboarding'
    OR EXISTS (
      SELECT 1
      FROM json_each(${alias}.tags_json)
      WHERE lower(json_each.value) IN ('first-encounter-report', 'onboarding-report')
    )
  )`;
}

function embeddingRetryOrderSql(): string {
  const onboardingFirstReport = onboardingFirstReportMemorySql("m");
  const importedMemory = agentSourceMemorySql("m");
  return `CASE
             WHEN ${onboardingFirstReport} THEN -100
             WHEN q.target_kind = 'trace' AND m.memory_layer = 'L1' AND NOT (${importedMemory}) THEN 0
             WHEN q.target_kind = 'trace' AND m.memory_layer = 'L1' AND ${importedMemory} THEN 1
             ELSE 2
           END ASC,
           m.created_at DESC,
           q.next_attempt_at ASC,
           q.created_at ASC`;
}

export function jobToRef(job: EvolutionJobRecord): JobRef {
  return {
    jobId: job.id,
    jobType: job.jobType,
    status: job.status,
    targetMemoryId: job.targetMemoryId
  };
}

/** SQL and row consumers share connection precedence without recursive SQLite calls. */
function agentSkillSourceDisconnectedSql(sourceAgentIdExpression: string): string {
  const normalized = importedSkillAgentIdSql(sourceAgentIdExpression);
  return `CASE (SELECT CASE WHEN json_valid(value_json) THEN json_extract(value_json, '$') END
    FROM runtime_kv WHERE key = 'agent-skill-connection:' || ${normalized})
    WHEN 'connected' THEN 0 WHEN 'disconnected' THEN 1
    ELSE EXISTS(SELECT 1 FROM memories AS source_connection_evidence
      WHERE source_connection_evidence.memory_layer = 'Skill'
        AND json_extract(source_connection_evidence.properties_json, '$.internal_info.read_only') = 1
        AND ${importedSkillAgentIdSql("json_extract(source_connection_evidence.properties_json, '$.internal_info.source_agent_id')")} = ${normalized}
        AND (json_extract(source_connection_evidence.properties_json, '$.internal_info.archive_reason') = 'disconnected'
          OR json_extract(source_connection_evidence.properties_json, '$.internal_info.source_state') = 'disconnected')) END`;
}

function agentSkillSourceDisconnected(db: Database.Database, sourceAgentId: string): boolean {
  const row = db.prepare(`SELECT ${agentSkillSourceDisconnectedSql("@sourceAgentId")} AS disconnected`)
    .get({ sourceAgentId }) as { disconnected: number };
  return row.disconnected === 1;
}

function hasImportedSkillCollisionHistory(db: Database.Database, memory: MemoryRow): boolean {
  const internal = memory.properties.internal_info;
  if (typeof internal.superseded_by_skill_id === "string" || internal.source_review_required === true) return true;
  if (internal.source_kind === "skill" && typeof internal.source_skill_id === "string" && internal.source_skill_id === internal.turn_id) {
    return true;
  }
  return Boolean(
    db.prepare(
      `SELECT 1 FROM memory_change_log
       WHERE memory_id = ? AND change_type IN ('legacy_manual_supersession_repaired', 'read_only_skill_superseded')
       LIMIT 1`
    ).get(memory.id)
  );
}

function importedSkillSourceEligible(db: Database.Database, memory: ImportedSkillEligibilityMemory): boolean {
  if (!isImportedSkill(memory)) return true;
  if (!importedSkillMayEmbed(memory)) return false;
  if ("id" in memory && pendingSkillAccess(db).records.has(String(memory.id))) return false;
  if (agentSkillSourceDisconnected(db, String(memory.properties.internal_info.source_agent_id ?? ""))) return false;
  if ("id" in memory && typeof (memory as Partial<MemoryRow>).id === "string" && hasImportedSkillCollisionHistory(db, memory as MemoryRow)) {
    const resolved = new MemoryRepository(db, new SqliteVecStore(db)).resolveLegacyImportedSkillVersion(memory as MemoryRow);
    if (!importedSkillMayEmbed(resolved)) return false;
  }
  return true;
}

function installedSkillNames(memories: MemoryRepository, agentId: string): Set<string> {
  const inventory = memories.resolvedSkillInstallationsForAgent(agentId);
  return new Set([...inventory.skills, ...inventory.registrations].map(entry => entry.normalizedName));
}

function importedSkillEligibleForRecall(db: Database.Database, memory: MemoryRow, currentAgentId?: string, installed?: ReadonlySet<string>): boolean {
  if (!isImportedSkill(memory)) return true;
  const internal = memory.properties.internal_info;
  const sourceAgentId = typeof internal.source_agent_id === "string" ? internal.source_agent_id.trim() : "";
  if (!importedSkillSourceEligible(db, memory)) return false;
  if (!currentAgentId) return true;
  if (normalizeAgentIdKey(sourceAgentId) === normalizeAgentIdKey(currentAgentId)) return false;
  const names = installed ?? installedSkillNames(new MemoryRepository(db, new SqliteVecStore(db)), currentAgentId);
  return !names.has(importedSkillName(memory));
}

function parseJsonRecord(json: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(json);
    return isRecordLike(parsed) ? parsed : {};
  } catch {
    return {};
  }
}
