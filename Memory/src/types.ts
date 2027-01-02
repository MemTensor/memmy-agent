import type {
  ApiErrorBody as RuntimeApiErrorBody,
  L3WorldModelFeatures,
  L3WorldModelProtocolVersion,
  L3WorldModelTransition,
  WorkspaceHostId,
  WorkspaceUri
} from "./contracts/index.js";

export type {
  L3WorldModelBoundaryRequest,
  L3WorldModelBoundaryResponse,
  L3WorldModelBoundaryTrigger,
  L3WorldModelFeatures,
  L3WorldModelFieldName,
  L3WorldModelFields,
  L3WorldModelProtocolVersion,
  L3WorldModelRequestEnvelope,
  L3WorldModelRuntimeNamespace,
  L3WorldModelTraceHeadResponse,
  L3WorldModelTransition,
  SessionL3WorldModelContextResponse,
  WorkspaceHostId,
  WorkspaceIdentityFields,
  WorkspaceUri
} from "./contracts/index.js";

export type IsoTime = string;
export const DEFAULT_NAMESPACE_SOURCE = "unknown";
export type Cursor = string;
export type MemoryLayer = "L1" | "L2" | "L3" | "Skill";
export type RecallMemoryLayer = MemoryLayer | "UserMemory";
export type MemoryKind = "user_memory" | "trace" | "span" | "policy" | "world_model" | "skill" | "work_memory" | "observed_activity";
export type MemoryStatus = "activated" | "resolving" | "archived" | "deleted";
export type RetrievalMode =
  | "search"
  | "turn_start"
  | "tool_driven"
  | "skill_invoke"
  | "sub_agent"
  | "decision_repair"
  | "world_model";
export type JobStatus = "queued" | "leased" | "succeeded" | "failed" | "dead_letter";
export type MemoryProcessingState =
  | "summary_pending"
  | "summarizing"
  | "embedding_pending"
  | "embedding"
  | "ready"
  | "ready_text_only"
  | "failed";
export type MemoryProcessingStage = "summary" | "embedding";
export type MemoryProcessingRetryAction = "retry" | "open_settings" | "none";

export interface MemoryProcessingRecord {
  memoryId: string;
  state: MemoryProcessingState;
  stage?: MemoryProcessingStage | null;
  activeJobId?: string | null;
  attemptCount: number;
  manualRetryCount: number;
  retryAction: MemoryProcessingRetryAction;
  errorCode?: string | null;
  errorMessage?: string | null;
  failedAt?: IsoTime | null;
  autoRetryScheduled?: boolean;
  updatedAt: IsoTime;
}
export type JobType =
  | "episode_assignment"
  | "episode_finalize"
  | "episode_idle_close"
  | "episode_title"
  | "trace_summary"
  | "user_memory_embedding"
  | "import_summary"
  | "observation_extract"
  | "reflection"
  | "embedding"
  | "reward"
  | "span_big_turn"
  | "negative_experience"
  | "decision_repair"
  | "l2_association"
  | "l2_induction"
  | "l3_abstraction"
  | "l3_world_model_update"
  | "l3_unit_update"
  | "project_environment_profile"
  | "skill_crystallization"
  | "skill_cluster_assign"
  | "skill_batch_evolve"
  | "field_display"
  | "skill_display"
  | "skill_guide_upgrade"
  | "skill_trial_resolve"
  | "work_memory_extract"
  | "work_memory_idle_flush"
  | "feedback_experience";

export interface RuntimeNamespace {
  source: string;
  profileId: string;
  profileLabel?: string;
  projectId?: string;
  workspaceId?: string;
  workspacePath?: string;
  sessionKey?: string;
  userId?: string;
  tenantId?: string;
}

export interface RequestEnvelope {
  requestId?: string;
  adapterId?: string;
  source?: string;
  namespace?: RuntimeNamespace;
  /** IANA timezone for user-facing calendar and relative-time semantics. */
  timeZone?: string;
}

export type ApiErrorBody = RuntimeApiErrorBody;

export interface JobRef {
  jobId: string;
  jobType: JobType;
  status: JobStatus;
  targetMemoryId?: string;
}

export interface MemoryRow {
  id: string;
  timeline: IsoTime;
  userId: string;
  conversationId?: string;
  sessionId?: string;
  agentId?: string;
  appId?: string;
  memoryType: "LongTermMemory" | "SkillMemory" | string;
  status: MemoryStatus;
  visibility: "private" | "public" | "session" | string;
  memoryKey?: string;
  memoryValue: string;
  tags: string[];
  info: Record<string, unknown>;
  properties: {
    memory_type?: string;
    status?: MemoryStatus;
    tags?: string[];
    info?: Record<string, unknown>;
    internal_info: Record<string, unknown> & {
      memory_layer: MemoryLayer;
      memory_kind?: MemoryKind;
      schema_version?: number;
    };
    [key: string]: unknown;
  };
  memoryLayer: MemoryLayer;
  contentHash?: string | null;
  version: number;
  createdAt: IsoTime;
  updatedAt: IsoTime;
  deletedAt?: IsoTime | null;
}

/** Narrow projection used by aggregate read models without loading memory payloads or vectors. */
export interface MemoryStatsRow {
  id: string;
  conversationId?: string;
  sessionId?: string;
  agentId?: string;
  appId?: string;
  status: MemoryStatus;
  memoryLayer: MemoryLayer;
  createdAt: IsoTime;
  updatedAt: IsoTime;
  /** Final source from the panel projection, already normalized. */
  displayedSource?: string;
  infoSource?: unknown;
  internalSource?: unknown;
}

export interface MemoryFilter {
  /** Request-local exclusions; applied before candidate windows and LIMIT. */
  excludedIds?: readonly string[];
  userId?: string;
  sessionId?: string;
  conversationId?: string;
  agentId?: string;
  excludedAgentIds?: string[];
  /** Panel producer filtering only; ordinary ownership/retrieval filters keep their semantics. */
  panelSource?: boolean;
  /** Management reads only: reject revoked declared sources before pagination. */
  panelVisible?: boolean;
  appId?: string;
  createdAtGte?: IsoTime;
  createdAtLt?: IsoTime;
  memoryLayer?: MemoryLayer | MemoryLayer[];
  status?: MemoryStatus | MemoryStatus[];
  tags?: string[];
  ids?: string[];
  memoryKind?: MemoryKind | MemoryKind[];
  excludedMemoryKinds?: MemoryKind[];
  workMemoryUserId?: string;
  workMemoryProjectId?: string | null;
  /** Leaves out skills imported from this Agent (compared after normalizing the Agent id). */
  excludedImportedSkillSourceAgentId?: string;
  /** Apply source eligibility before candidate LIMITs, independently of requester installations. */
  eligibleImportedSkillsOnly?: boolean;
  /** Restricts Skill queries to imported Agent skills only or excludes them. */
  importedSkillsMode?: "only" | "exclude";
}

export interface RecallHit {
  id: string;
  kind: MemoryKind;
  memoryLayer: RecallMemoryLayer;
  status: MemoryStatus;
  title?: string;
  snippet: string;
  score: number;
  tags: string[];
  createdAt?: IsoTime;
  updatedAt?: IsoTime;
  source: "search" | "episode" | "rule" | "skill";
  sourceTurnId?: string;
  memberMemoryIds?: string[];
  retrievalRoutes?: Array<"user_memory" | "l1" | "agent_memory">;
  sourceAgentId?: string;
  sourceSkillId?: string;
  sourceSkillVersion?: string;
  readOnly?: boolean;
  members?: Array<{
    id: string;
    kind: MemoryKind;
    memoryLayer: RecallMemoryLayer;
    status: MemoryStatus | UserMemoryStatus;
    content: string;
    createdAt: IsoTime;
    updatedAt: IsoTime;
    retrievalRoute: "user_memory" | "l1" | "agent_memory";
  }>;
}

export interface ProjectRecallReference {
  id: string;
  projectId: string;
  kind: "topics" | "decisions" | "experiences" | "timelines" | "episodes" | "messages";
}

export interface ProjectInjection {
  reference: ProjectRecallReference;
  position: number;
  content: string;
}

export type JointRecallCandidate =
  | { project: ProjectRecallReference; score?: number }
  | { localIds: string[] };

export interface JointRecallRanking {
  kept: JointRecallCandidate[];
  llmFiltered: JointRecallCandidate[];
  llmApplied: boolean;
  projectRecalled: number;
}

export interface ProjectRecallScope {
  source: string;
  sessionId: string;
  turnId: string;
  query?: string;
}

export interface InjectedContext {
  markdown: string;
  sections: Array<{
    id: string;
    title: string;
    kind: MemoryKind;
    memoryLayer: RecallMemoryLayer;
    memoryIds: string[];
    content: string;
    tokenEstimate?: number;
  }>;
  tokenEstimate?: number;
}

export interface MemoryListItem {
  id: string;
  kind: MemoryKind;
  memoryLayer: MemoryLayer;
  status: MemoryStatus;
  title: string;
  summary: string;
  sourceText?: string;
  generatedTitle?: string;
  experienceDraft?: boolean;
  tags: string[];
  metrics?: {
    value?: number;
    alpha?: number;
    reflectionDone: boolean;
    valuePending?: boolean;
    alphaPending?: boolean;
  };
  metadata?: Record<string, unknown>;
  createdAt: IsoTime;
  updatedAt: IsoTime;
  version: number;
  processing?: MemoryProcessingRecord;
}

export type WorldModelScope =
  | { kind: "general" }
  | {
      kind: "project";
      projectLabel: string | null;
      workspaceDisplayPath: string | null;
    };

export interface PanelMemoryListItem extends Omit<MemoryListItem, "memoryLayer"> {
  memoryLayer: RecallMemoryLayer;
  worldModelScope?: WorldModelScope;
}

export interface MemoryDetailItem extends MemoryListItem {
  body: string;
  createdAt: IsoTime;
  sourceMemoryIds: string[];
  metadata: Record<string, unknown>;
  workMemory?: {
    workTopic?: string;
    requirement?: string;
    reason?: string;
    projectId?: string | null;
  };
}

export interface RawTurnSummary {
  rawTurnId: string;
  episodeId?: string;
  turnId: string;
  userText?: string;
  assistantText?: string;
  reasoningSummary?: string;
  toolCalls?: unknown[];
  toolResults?: unknown[];
  createdAt: IsoTime;
}

export interface ToolCallPayload {
  id?: string;
  name: string;
  input?: unknown;
  output?: unknown;
  status?: string;
  error?: string;
  errorCode?: string;
  success?: boolean;
  startedAt?: IsoTime;
  endedAt?: IsoTime;
  thinkingBefore?: string;
  assistantTextBefore?: string;
}

export interface SessionCompactRequest extends RequestEnvelope {
  episodeId?: string;
  summary?: string;
  sourceTurnIds?: string[];
  sourceMemoryIds?: string[];
  tokenEstimate?: number;
  createL1?: boolean;
}

export interface SessionOpenRequest extends RequestEnvelope {
  source?: string;
  profileId?: string;
  l3WorldModelProtocolVersion?: L3WorldModelProtocolVersion;
  l3WorldModelTransition?: L3WorldModelTransition;
  workspaceUri?: WorkspaceUri;
  workspaceHostId?: WorkspaceHostId;
  projectId?: string;
  workspaceId?: string;
  workspacePath?: string;
  sessionId?: string;
  meta?: Record<string, unknown>;
}

export interface TurnStartRequest extends RequestEnvelope {
  sessionId: string;
  query: string;
  turnId?: string;
  layers?: MemoryLayer[];
  contextHints?: Record<string, unknown>;
  /** Estimated recalled-context token limit; fixed task instructions are exempt. Default: 1800. */
  contextBudget?: number;
  limit?: number;
}

export interface TurnCompleteRequest extends RequestEnvelope {
  /** Inline user images for the desktop project write only. Excluded from local memory. */
  projectImages?: string[];
  /** False when automatic recall was not delivered to the model (for example, a host timeout). */
  recallApplied?: boolean;
  sessionId: string;
  episodeId?: string;
  query: string;
  answer: string;
  reasoningSummary?: string;
  tags?: string[];
  toolCalls?: unknown[];
  toolResults?: unknown[];
  artifacts?: unknown[];
  sourceMemoryIds?: string[];
  usage?: Record<string, unknown>;
  status?: "succeeded" | "failed" | "cancelled";
  userMemoryCorrection?: {
    targetMemoryId: string;
    revisedContent: string;
  };
}

/** A completed native source turn; channel is deliberately excluded from its identity. */
export interface SourceTurnIdentity {
  source: string;
  profileId: string;
  conversationId: string;
  turnId: string;
  startedAt: IsoTime;
  completedAt: IsoTime;
  sequence?: number;
  completionEvidence: string;
  externalImport?: {
    sourcePath: string;
    contentHash?: string;
    importedThreadId: string;
  };
}

export interface SourceTurnCompleteRequest extends Omit<TurnCompleteRequest, "sessionId"> {
  sessionId?: string;
  sourceTurn: SourceTurnIdentity;
  channel: "hook" | "agent_source_scan";
  workspacePath?: string;
  /**
   * Set only by initial and full agent-source scans. Those scans backfill history
   * that completed before capture activation. Hooks and incremental scans must omit it.
   */
  captureLegacyHistory?: boolean;
  /** Pre-native import turn id, recomputed from the first user message. */
  legacyImportTurnId?: string;
}

export interface TurnCompletionResult {
  turnId: string;
  sessionId: string;
  episodeId?: string;
  assignmentStatus?: "pending" | "assigned";
  rawTurnId: string;
  userMemoryId: string;
  userMemoryIds: string[];
  l1MemoryId: string;
  l1MemoryIds: string[];
  closedEpisodeIds: string[];
  scheduledEvolution: boolean;
  jobs: JobRef[];
  changeSeq: number;
  syncCursor: string;
  etag: string;
  serverTime: string;
  duplicate?: boolean;
}

export interface SourceTurnCompleteResponse {
  status: "stored" | "existing" | "rejected" | "pending" | "conflict";
  reason?: string;
  result?: TurnCompletionResult;
  legacyImportMemoryId?: string;
}

export type UserMemoryType = "User Fact" | "User Preference" | "User Directive";
export type UserMemoryStatus = "active" | "archived" | "deleted";

export interface UserMemoryRecord {
  id: string;
  sourceTurnId: string;
  userId: string;
  memoryTypes: UserMemoryType[];
  content: string;
  normalizedUserTextHash: string;
  sourceTurnRefs: string[];
  status: UserMemoryStatus;
  replacesMemoryId?: string;
  replacedByMemoryId?: string;
  archivedAt?: IsoTime | null;
  archiveReason?: string;
  embedding?: number[];
  embeddingModel?: string;
  embeddingProvider?: string;
  createdAt: IsoTime;
  updatedAt: IsoTime;
  deletedAt?: IsoTime | null;
}

export interface ToolObserveRequest extends RequestEnvelope {
  sessionId: string;
  episodeId?: string;
  turnId?: string;
  toolName: string;
  toolCallId?: string;
  args?: unknown;
  result?: unknown;
  error?: unknown;
  metadata?: Record<string, unknown>;
}

export interface RepairSuggestionRequest extends RequestEnvelope {
  sessionId: string;
  toolName?: string;
  issue: string;
  error?: unknown;
  context?: string;
  metadata?: Record<string, unknown>;
}

export interface SubagentStartRequest extends RequestEnvelope {
  sessionId: string;
  episodeId?: string;
  subagentId?: string;
  task: string;
  metadata?: Record<string, unknown>;
}

export interface SubagentCompleteRequest extends RequestEnvelope {
  sessionId: string;
  episodeId?: string;
  subagentId?: string;
  result?: string;
  summary?: string;
  status?: "succeeded" | "failed" | "cancelled";
  metadata?: Record<string, unknown>;
}

export interface MemorySearchRequest extends RequestEnvelope {
  query: string;
  /** Absolute working directory for local CLI searches outside an active turn. */
  workspacePath?: string;
  sessionId?: string;
  episodeId?: string;
  turnId?: string;
  layers?: MemoryLayer[];
  tags?: string[];
  limit?: number;
  /** Estimated recalled-context token limit; fixed task instructions are exempt. Default: 1800. */
  contextBudget?: number;
  includeInjectedContext?: boolean;
  /**
   * When false, skip persisting the recall event and memory_search API log.
   * Retrieval model calls, request idempotency records and plugin analytics are unaffected,
   * and the returned searchEventId does not resolve to a stored recall event.
   */
  recordEvent?: boolean;
  verbose?: boolean;
}

export interface MemoryAddRequest extends RequestEnvelope {
  content: string;
  layer?: MemoryLayer;
  title?: string;
  tags?: string[];
  source?: string;
  sessionId?: string;
  turnId?: string;
  createdAt?: string;
  deferProcessing?: boolean;
  sourceAgentId?: string;
  sourceSkillId?: string;
  sourceSkillPath?: string;
  sourceSkillVersion?: string;
  sourceContentHash?: string;
}

/** Passive source evidence. This is deliberately not an agent conversation. */
export interface ExternalEvidenceSyncRequest extends RequestEnvelope {
  action: "upsert" | "delete";
  source: string;
  sourceRecordId: string;
  /** ISO instant; older revisions cannot replace newer evidence. */
  revision: string;
  title?: string;
  /** A source's actual summary, separate from the title and complete evidence body. */
  summary?: string;
  content?: string;
  startedAt?: string;
  endedAt?: string;
  provenance?: Record<string, unknown>;
  parentSourceRecordIds?: string[];
}

export interface ExternalEvidenceL1Summary {
  revision: string;
  title: string;
  text: string;
}

export interface ExternalEvidenceStatusEntry {
  sourceRecordId: string;
  id?: string;
  status: "activated" | "deleted" | "missing";
  /** Current source revision and ordered dependencies read in the same snapshot as the terminal result. */
  sourceRevision?: string;
  parentRevisions?: Array<[string, string]>;
  l1Summary?: ExternalEvidenceL1Summary;
  skippedSummaryRevision?: string;
}

/** Read-only reconciliation for an optional external evidence producer. */
export interface ExternalEvidenceStatusRequest extends RequestEnvelope {
  /** Include processed L1 prose or the revision skipped by the observation worker. */
  includeL1Summary?: boolean;
  source: string;
  sourceRecordIds: string[];
  skillIds?: string[];
}

/** Candidate-only Skill proposal grounded in several passive evidence records. */
export interface ExternalEvidenceSkillSuggestionRequest extends RequestEnvelope {
  source: string;
  groupId: string;
  revision: string;
  sourceRecordIds: string[];
  /** Semantic actions observed locally; each action retains its source record. */
  actions: Array<{ sourceRecordId: string; text: string }>;
}

export interface FeedbackTarget {
  kind: "memory" | "raw_turn" | "recall";
  id: string;
}

export interface FeedbackRequest extends RequestEnvelope {
  sessionId?: string;
  episodeId?: string;
  target?: FeedbackTarget;
  channel: "explicit" | "implicit";
  polarity: "positive" | "negative" | "neutral";
  magnitude?: number;
  rationale?: string;

  // Internal attribution fields. HTTP and CLI expose `target` instead.
  l1MemoryId?: string;
  rawTurnId?: string;
  recallEventId?: string;
  rawPayload?: unknown;
}

export interface SkillUseRequest extends RequestEnvelope {
  sessionId: string;
  episodeId?: string;
  l1MemoryId?: string;
  rawTurnId?: string;
  turnId?: string;
  toolCallId?: string;
}

export interface MemoryExportRequest extends RequestEnvelope {
  includeRawText?: boolean;
  includeAudit?: boolean;
}

export interface MemoryImportRequest extends RequestEnvelope {
  bundle: {
    schemaVersion?: number;
    exportedAt?: IsoTime;
    tables: Record<string, unknown>;
    manifest?: Record<string, unknown>;
  };
  conflictStrategy?: "skip" | "replace" | "error";
}

export interface MemoryGovernanceRequest extends RequestEnvelope {
  reason?: string;
}

export interface RawTurnRedactRequest extends RequestEnvelope {
  reason?: string;
  mode?: "redact" | "delete";
}

export interface HealthResponse {
  ok: boolean;
  status?: "starting" | "upgrading" | "ready" | "failed";
  creditPaused?: boolean;
  buildId?: string;
  serviceVersion: string;
  protocolVersion: number;
  viewerVersion: string;
  viewerUrl: string;
  version: string;
  uptimeMs: number;
  mode: "local" | "cloud" | "dev";
  storage: {
    backend: "sqlite" | "openmem-cloud-rest";
    backendId?: "sqlite-local" | "openmem-cloud-rest";
    schemaVersion: string;
    targetSchemaVersion?: number;
    ready: boolean;
    lastMigrationId?: string;
    fullText?: "fts5" | "tsvector" | "remote" | "none";
    vector?: "sidecar" | "native" | "remote" | "none";
    changeLog?: boolean;
    idempotency?: boolean;
    jobs?: boolean;
    importExport?: boolean;
  };
  startup?: {
    phase: string;
    elapsedMs: number;
    currentSchemaVersion?: number;
    targetSchemaVersion: number;
    error?: string;
  };
  models: {
    summary: {
      provider: string;
      model?: string;
      configured: boolean;
      remote: boolean;
      lastOkAt?: string;
      lastError?: string;
      routing: "follow" | "fixed" | null;
    };
    evolution: {
      provider: string;
      model?: string;
      configured: boolean;
      remote: boolean;
      lastOkAt?: string;
      lastError?: string;
      routing: "follow" | "fixed" | null;
    };
    embedding: {
      provider: string;
      model?: string;
      configured: boolean;
      remote: boolean;
      lastOkAt?: string;
      lastError?: string;
      mode: "cloud" | "local" | "custom" | null;
    };
  };
  capabilities: {
    routes: string[];
    tools: string[];
    memoryLayers: MemoryLayer[];
    supportsCli: boolean;
    service: string[];
  };
  features?: L3WorldModelFeatures;
  serverTime: IsoTime;
}

export interface MemoryReloadConfigRequest extends RequestEnvelope {
  reason?: string;
  restartFailedProcessing?: boolean;
}

export interface MemoryReloadConfigResponse {
  changed: boolean;
  requiresRestart: boolean;
  models: HealthResponse["models"];
  reloadedAt: IsoTime;
}
