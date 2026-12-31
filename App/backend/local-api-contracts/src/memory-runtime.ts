/** Memory runtime module. */
import { z } from "zod";
import {
  L3WorldModelFeaturesSchema,
  L3WorldModelFieldsSchema,
  L3WorldModelRequestEnvelopeSchema
} from "./memory-l3-world-model.js";
import {
  L3WorldModelProtocolVersionSchema,
  L3WorldModelTransitionSchema,
  WorkspaceIdentityFieldsSchema,
  WorkspaceHostIdSchema,
  WorkspaceUriSchema
} from "./memory-workspace-identity.js";

/** Schema for iso time. */
export const IsoTimeSchema = z.string().datetime();
export type IsoTime = z.infer<typeof IsoTimeSchema>;

/** Schema for cursor. */
export const CursorSchema = z.string();
export type Cursor = z.infer<typeof CursorSchema>;

/** Schema for memory kind. */
export const MemoryKindSchema = z.enum(["user_memory", "trace", "span", "policy", "world_model", "skill", "work_memory", "observed_activity"]);
export type MemoryKind = z.infer<typeof MemoryKindSchema>;

/** Schema for memory layer. */
export const MemoryLayerSchema = z.enum(["L1", "L2", "L3", "Skill"]);
export type MemoryLayer = z.infer<typeof MemoryLayerSchema>;
export const RecallMemoryLayerSchema = z.enum(["UserMemory", "L1", "L2", "L3", "Skill"]);
export type RecallMemoryLayer = z.infer<typeof RecallMemoryLayerSchema>;

/** Schema for memory status. */
export const MemoryStatusSchema = z.enum(["activated", "resolving", "archived", "deleted"]);
export type MemoryStatus = z.infer<typeof MemoryStatusSchema>;

/** Schema for job status. */
export const JobStatusSchema = z.enum(["queued", "leased", "succeeded", "failed", "dead_letter"]);
export type JobStatus = z.infer<typeof JobStatusSchema>;

/** Schema for job type. */
export const JobTypeSchema = z.enum([
  "episode_assignment",
  "episode_finalize",
  "episode_idle_close",
  "episode_title",
  "trace_summary",
  "user_memory_embedding",
  "import_summary",
  "reflection",
  "embedding",
  "reward",
  "span_big_turn",
  "l2_association",
  "l2_induction",
  "l3_abstraction",
  "l3_world_model_update",
  "l3_unit_update",
  "project_environment_profile",
  "skill_crystallization",
  "field_display",
  "skill_display",
  "skill_guide_upgrade",
  "skill_trial_resolve",
  "decision_repair",
  "work_memory_extract",
  "work_memory_idle_flush",
  "feedback_experience"
]);
export type JobType = z.infer<typeof JobTypeSchema>;

const NonEmptyStringSchema = z.string().min(1);
const UnknownRecordSchema = z.record(z.string(), z.unknown());

export const InjectedContextSectionSchema = z.object({
  id: NonEmptyStringSchema,
  title: NonEmptyStringSchema,
  kind: MemoryKindSchema,
  memoryLayer: RecallMemoryLayerSchema,
  memoryIds: z.array(NonEmptyStringSchema),
  content: z.string(),
  tokenEstimate: z.number().int().nonnegative().optional()
});

/** Schema for injected context. */
export const InjectedContextSchema = z.object({
  markdown: z.string(),
  sections: z.array(InjectedContextSectionSchema),
  tokenEstimate: z.number().int().nonnegative().optional()
});
export type InjectedContext = z.infer<typeof InjectedContextSchema>;

/** Schema for recall hit. */
export const RecallHitSchema = z.object({
  id: NonEmptyStringSchema,
  kind: MemoryKindSchema,
  memoryLayer: RecallMemoryLayerSchema,
  status: MemoryStatusSchema,
  title: z.string().optional(),
  snippet: z.string(),
  score: z.number(),
  tags: z.array(z.string()),
  createdAt: IsoTimeSchema.optional(),
  updatedAt: IsoTimeSchema.optional(),
  source: z.enum(["search", "episode", "rule", "skill"]),
  sourceTurnId: z.string().optional(),
  memberMemoryIds: z.array(NonEmptyStringSchema).optional(),
  retrievalRoutes: z.array(z.enum(["user_memory", "l1", "agent_memory"])).optional(),
  sourceAgentId: z.string().optional(),
  sourceSkillId: z.string().optional(),
  sourceSkillVersion: z.string().optional(),
  readOnly: z.boolean().optional(),
  members: z.array(z.object({
    id: NonEmptyStringSchema,
    kind: MemoryKindSchema,
    memoryLayer: RecallMemoryLayerSchema,
    status: z.union([MemoryStatusSchema, z.enum(["active", "archived", "deleted"])]),
    content: z.string(),
    createdAt: IsoTimeSchema,
    updatedAt: IsoTimeSchema,
    retrievalRoute: z.enum(["user_memory", "l1", "agent_memory"])
  })).optional()
});
export type RecallHit = z.infer<typeof RecallHitSchema>;

const MemoryCaptureDiagnosticsSchema = z.object({
  status: z.enum(["pending", "completed"]),
  decided_at: IsoTimeSchema.optional(),
  l1: z.array(z.object({
    memory_id: NonEmptyStringSchema,
    written: z.boolean(),
    policy_eligible: z.boolean()
  })).optional(),
  user_memory: z.object({
    written: z.boolean(),
    action: z.enum(["none", "created", "updated", "confirmed", "corrected"]),
    memory_id: NonEmptyStringSchema.optional(),
    target_memory_id: NonEmptyStringSchema.optional()
  }).optional()
});

export const ProjectRecallReferenceSchema = z.object({
  id: NonEmptyStringSchema,
  projectId: NonEmptyStringSchema,
  kind: z.enum(["topics", "decisions", "experiences", "timelines", "episodes", "messages"])
});
export type ProjectRecallReference = z.infer<typeof ProjectRecallReferenceSchema>;

export const ProjectRecallCandidateSchema = ProjectRecallReferenceSchema.extend({
  score: z.number().optional(),
  ranking: z.enum(["kept", "llm_filtered", "not_ranked"])
});
export type ProjectRecallCandidate = z.infer<typeof ProjectRecallCandidateSchema>;
const JointRecallCandidateSchema = z.union([
  z.object({ project: ProjectRecallReferenceSchema, score: z.number().optional() }),
  z.object({ localIds: z.array(NonEmptyStringSchema) })
]);
export const JointRecallRankingSchema = z.object({
  kept: z.array(JointRecallCandidateSchema),
  llmFiltered: z.array(JointRecallCandidateSchema),
  llmApplied: z.boolean(),
  projectRecalled: z.number().int().nonnegative()
});
export type JointRecallRanking = z.infer<typeof JointRecallRankingSchema>;
export const ProjectRecallScopeSchema = z.object({
  source: NonEmptyStringSchema, sessionId: NonEmptyStringSchema, turnId: NonEmptyStringSchema,
  query: z.string().optional()
});
export type ProjectRecallScope = z.infer<typeof ProjectRecallScopeSchema>;

export const RecallEvidenceOutputSchema = z.object({
  recallEventId: NonEmptyStringSchema,
  queryId: NonEmptyStringSchema,
  query: z.string(),
  hits: z.array(RecallHitSchema.extend({ injectedContent: z.string().optional() })),
  projectMemories: z.array(ProjectRecallReferenceSchema.extend({
    position: z.number().int().nonnegative().optional(),
    injectedContent: z.string().optional()
  })).optional(),
  projectRecallScope: ProjectRecallScopeSchema.optional(),
  diagnostics: z.object({
    candidateMemoryIds: z.array(NonEmptyStringSchema),
    injectedMemoryIds: z.array(NonEmptyStringSchema),
    capture: MemoryCaptureDiagnosticsSchema.optional()
  }).optional(),
  createdAt: IsoTimeSchema,
  serverTime: IsoTimeSchema
});
export type RecallEvidenceOutput = z.infer<typeof RecallEvidenceOutputSchema>;

/** Schema for memory metrics. */
export const MemoryMetricsSchema = z.object({
  value: z.number().optional(),
  alpha: z.number().optional(),
  reflectionDone: z.boolean(),
  valuePending: z.boolean().optional(),
  alphaPending: z.boolean().optional()
});
export type MemoryMetrics = z.infer<typeof MemoryMetricsSchema>;

export const MemoryProcessingStateSchema = z.enum([
  "summary_pending",
  "summarizing",
  "embedding_pending",
  "embedding",
  "ready",
  "ready_text_only",
  "failed"
]);
export type MemoryProcessingState = z.infer<typeof MemoryProcessingStateSchema>;

export const MemoryProcessingRecordSchema = z.object({
  memoryId: NonEmptyStringSchema,
  state: MemoryProcessingStateSchema,
  stage: z.enum(["summary", "embedding"]).nullable().optional(),
  activeJobId: NonEmptyStringSchema.nullable().optional(),
  attemptCount: z.number().int().nonnegative(),
  manualRetryCount: z.number().int().nonnegative(),
  retryAction: z.enum(["retry", "open_settings", "none"]),
  errorCode: z.string().nullable().optional(),
  errorMessage: z.string().nullable().optional(),
  failedAt: IsoTimeSchema.nullable().optional(),
  autoRetryScheduled: z.boolean().optional(),
  updatedAt: IsoTimeSchema
});
export type MemoryProcessingRecord = z.infer<typeof MemoryProcessingRecordSchema>;

export const MemoryListItemSchema = z.object({
  id: NonEmptyStringSchema,
  kind: MemoryKindSchema,
  memoryLayer: RecallMemoryLayerSchema,
  status: MemoryStatusSchema,
  title: NonEmptyStringSchema,
  summary: z.string(),
  sourceText: z.string().optional(),
  generatedTitle: z.string().optional(),
  experienceDraft: z.boolean().optional(),
  tags: z.array(z.string()),
  processing: MemoryProcessingRecordSchema.optional(),
  metrics: MemoryMetricsSchema.optional(),
  metadata: UnknownRecordSchema.optional(),
  createdAt: IsoTimeSchema,
  updatedAt: IsoTimeSchema,
  version: z.number().int().nonnegative()
});
export type MemoryListItem = z.infer<typeof MemoryListItemSchema>;

export const WorldModelScopeSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("general") }).strict(),
  z.object({
    kind: z.literal("project"),
    projectLabel: z.string().nullable(),
    workspaceDisplayPath: z.string().nullable()
  }).strict()
]);
export type WorldModelScope = z.infer<typeof WorldModelScopeSchema>;

export const PanelMemoryListItemSchema = MemoryListItemSchema.extend({
  worldModelScope: WorldModelScopeSchema.optional()
});
export type PanelMemoryListItem = z.infer<typeof PanelMemoryListItemSchema>;

/** Definition for memory detail item. */
export const MemoryDetailItemSchema = MemoryListItemSchema.extend({
  body: z.string(),
  createdAt: IsoTimeSchema,
  sourceMemoryIds: z.array(NonEmptyStringSchema),
  metadata: UnknownRecordSchema,
  workMemory: z.object({
    workTopic: z.string().optional(),
    requirement: z.string().optional(),
    reason: z.string().optional(),
    projectId: z.string().nullable().optional()
  }).optional()
});
export type MemoryDetailItem = z.infer<typeof MemoryDetailItemSchema>;

/** Schema for raw turn summary. */
export const RawTurnSummarySchema = z.object({
  rawTurnId: NonEmptyStringSchema,
  episodeId: NonEmptyStringSchema.optional(),
  turnId: NonEmptyStringSchema,
  userText: z.string().optional(),
  assistantText: z.string().optional(),
  reasoningSummary: z.string().optional(),
  toolCalls: z.array(z.unknown()).optional(),
  toolResults: z.array(z.unknown()).optional(),
  createdAt: IsoTimeSchema
});
export type RawTurnSummary = z.infer<typeof RawTurnSummarySchema>;

/** Schema for episode ref. */
export const EpisodeRefSchema = z.object({
  id: NonEmptyStringSchema,
  sessionId: NonEmptyStringSchema,
  title: z.string().optional(),
  summary: z.string().optional(),
  status: z.enum(["open", "processing", "closed"]),
  startedAt: IsoTimeSchema.optional(),
  endedAt: IsoTimeSchema.optional(),
  turnCount: z.number().int().nonnegative().optional(),
  rTask: z.number().optional(),
  rewardSkipped: z.boolean().optional(),
  rewardReason: z.string().optional(),
  closeReason: z.string().optional(),
  topicState: z.string().optional(),
  abandonReason: z.string().optional(),
  pipelineStatus: z.enum(["idle", "running", "succeeded", "failed"]).optional(),
  pipelineError: z.string().optional(),
  skillMemoryIds: z.array(NonEmptyStringSchema).optional(),
  linkedSkillId: NonEmptyStringSchema.optional(),
  skillStatus: z.string().optional(),
  skillReason: z.string().optional(),
  titleGenerated: z.boolean().optional(),
  titlePending: z.boolean().optional()
});
export type EpisodeRef = z.infer<typeof EpisodeRefSchema>;

/** Schema for job ref. */
export const JobRefSchema = z.object({
  jobId: NonEmptyStringSchema,
  jobType: JobTypeSchema,
  status: JobStatusSchema,
  targetMemoryId: NonEmptyStringSchema.optional()
});
export type JobRef = z.infer<typeof JobRefSchema>;

/** Schema for runtime request fields. */
const RuntimeRequestFieldsSchema = z.object({
  requestId: NonEmptyStringSchema.optional(),
  adapterId: NonEmptyStringSchema.optional(),
  source: NonEmptyStringSchema.optional()
});

export const MemoryModelStatusSchema = z.object({
  provider: z.string(),
  model: z.string().optional(),
  configured: z.boolean(),
  remote: z.boolean(),
  lastOkAt: IsoTimeSchema.optional(),
  lastError: z.string().optional()
});
export type MemoryModelStatus = z.infer<typeof MemoryModelStatusSchema>;

export const MemoryModelsStatusSchema = z.object({
  summary: MemoryModelStatusSchema.extend({
    routing: z.enum(["follow", "fixed"]).nullable()
  }),
  evolution: MemoryModelStatusSchema.extend({
    routing: z.enum(["follow", "fixed"]).nullable()
  }),
  embedding: MemoryModelStatusSchema.extend({
    mode: z.enum(["cloud", "local", "custom"]).nullable()
  })
});
export type MemoryModelsStatus = z.infer<typeof MemoryModelsStatusSchema>;

/** Schema for memory health snapshot. */
export const MemoryHealthSnapshotSchema = z.object({
  ok: z.boolean(),
  creditPaused: z.boolean().optional(),
  serviceVersion: NonEmptyStringSchema.optional(),
  protocolVersion: z.number().int().positive().optional(),
  viewerVersion: NonEmptyStringSchema.optional(),
  viewerUrl: z.url().optional(),
  version: NonEmptyStringSchema,
  uptimeMs: z.number().nonnegative(),
  mode: z.enum(["local", "cloud", "dev"]),
  storage: z.object({
    backend: z.enum(["sqlite", "polardb"]),
    schemaVersion: NonEmptyStringSchema,
    ready: z.boolean(),
    lastMigrationId: z.string().optional()
  }),
  capabilities: z.object({
    routes: z.array(z.string()),
    tools: z.array(z.string()),
    memoryLayers: z.array(MemoryLayerSchema),
    supportsCli: z.boolean(),
    service: z.array(z.string()).optional()
  }),
  features: L3WorldModelFeaturesSchema.optional(),
  models: MemoryModelsStatusSchema,
  serverTime: IsoTimeSchema
});
export type MemoryHealthSnapshot = z.infer<typeof MemoryHealthSnapshotSchema>;

export const MemoryReloadConfigInputSchema = RuntimeRequestFieldsSchema.extend({
  reason: z.string().optional(),
  restartFailedProcessing: z.boolean().optional()
});
export type MemoryReloadConfigInput = z.infer<typeof MemoryReloadConfigInputSchema>;

export const MemoryReloadConfigOutputSchema = z.object({
  changed: z.boolean(),
  requiresRestart: z.boolean(),
  models: MemoryModelsStatusSchema,
  reloadedAt: IsoTimeSchema
});
export type MemoryReloadConfigOutput = z.infer<typeof MemoryReloadConfigOutputSchema>;

const LegacyOpenSessionInputSchema = RuntimeRequestFieldsSchema.extend({
  sessionId: NonEmptyStringSchema.optional(),
  workspacePath: z.string().optional(),
  meta: UnknownRecordSchema.optional()
}).strict();

const V2OpenSessionInputSchema = L3WorldModelRequestEnvelopeSchema.safeExtend({
  sessionId: NonEmptyStringSchema.optional(),
  l3WorldModelProtocolVersion: L3WorldModelProtocolVersionSchema,
  l3WorldModelTransition: L3WorldModelTransitionSchema,
  workspaceUri: WorkspaceUriSchema.optional(),
  workspaceHostId: WorkspaceHostIdSchema.optional(),
  meta: UnknownRecordSchema.optional()
}).strict().superRefine((value, context) => {
  const identity = WorkspaceIdentityFieldsSchema.safeParse({
    workspaceUri: value.workspaceUri,
    workspaceHostId: value.workspaceHostId
  });
  if (!identity.success) {
    for (const issue of identity.error.issues) {
      context.addIssue({ ...issue, path: issue.path });
    }
  }
  if (!value.sessionId && (value.namespace.projectId || value.namespace.workspaceId)) {
    context.addIssue({
      code: "custom",
      path: ["namespace", value.namespace.projectId ? "projectId" : "workspaceId"],
      message: "new v2 sessions must derive project scope from workspace identity"
    });
  }
});

/** Definition for open session input. */
export const OpenSessionInputSchema = z.union([V2OpenSessionInputSchema, LegacyOpenSessionInputSchema]);
export type OpenSessionInput = z.infer<typeof OpenSessionInputSchema>;

/** Schema for open session output. */
export const OpenSessionOutputSchema = z.object({
  sessionId: NonEmptyStringSchema,
  status: z.literal("open"),
  episodeId: NonEmptyStringSchema.optional(),
  resumed: z.boolean(),
  projectId: NonEmptyStringSchema.nullable().optional(),
  serverTime: IsoTimeSchema
});
export type OpenSessionOutput = z.infer<typeof OpenSessionOutputSchema>;

/** Definition for close session input. */
export const CloseSessionInputSchema = RuntimeRequestFieldsSchema.passthrough();
export type CloseSessionInput = z.infer<typeof CloseSessionInputSchema>;

/** Schema for close session output. */
export const CloseSessionOutputSchema = z.object({
  ok: z.literal(true),
  sessionId: NonEmptyStringSchema,
  status: z.literal("closed"),
  closedEpisodeIds: z.array(NonEmptyStringSchema),
  changeSeq: z.number().int().nonnegative().optional(),
  syncCursor: CursorSchema.optional(),
  serverTime: IsoTimeSchema
});
export type CloseSessionOutput = z.infer<typeof CloseSessionOutputSchema>;

/** Definition for start turn input. */
export const StartTurnInputSchema = RuntimeRequestFieldsSchema.extend({
  sessionId: NonEmptyStringSchema,
  query: NonEmptyStringSchema,
  turnId: NonEmptyStringSchema.optional(),
  limit: z.number().int().positive().optional(),
  contextHints: UnknownRecordSchema.optional(),
  /** Estimated recalled-context token limit; fixed task instructions are exempt. Default: 1800. */
  contextBudget: z.number().int().nonnegative().optional()
});
export type StartTurnInput = z.infer<typeof StartTurnInputSchema>;

export const ProjectRecallSchema = z.object({
  selectedIds: z.array(NonEmptyStringSchema),
  blocks: z.array(z.string()),
  header: z.string().optional(),
  followUp: z.string().optional(),
  tokenEstimate: z.number().int().nonnegative()
});
export { isStructuredProjectMemoryId } from "@memmy/agent-source-core/project-memory-id";
export { normalizeProjectImageUrl, PROJECT_MEMORY_MAX_REQUEST_BYTES } from "@memmy/agent-source-core/project-image";
export { prepareTurnQuery } from "@memmy/agent-source-core/project-attachments";
const ProjectDegradationSchema = z.array(z.union([z.string(), UnknownRecordSchema]));
export const ProjectCaptureSchema = z.object({
  submissions: z.array(z.object({
    project_id: NonEmptyStringSchema, submission_id: NonEmptyStringSchema, status: NonEmptyStringSchema,
    task_id: NonEmptyStringSchema.optional(), error: z.string().optional()
  })).optional(),
  degraded: ProjectDegradationSchema.optional()
});

/** Schema for start turn output. */
export const StartTurnOutputSchema = z.object({
  projectImagesEnabled: z.boolean().optional(),
  projectMemory: ProjectRecallSchema.optional(),
  degraded: ProjectDegradationSchema.optional(),
  turnId: NonEmptyStringSchema,
  contextPacketId: NonEmptyStringSchema,
  sessionId: NonEmptyStringSchema,
  injectedContext: InjectedContextSchema,
  searchEventId: NonEmptyStringSchema,
  sourceMemoryIds: z.array(NonEmptyStringSchema),
  hits: z.array(RecallHitSchema),
  status: z.array(z.string()),
  serverTime: IsoTimeSchema
});
export type StartTurnOutput = z.infer<typeof StartTurnOutputSchema>;

/** Definition for complete turn input. */
export const CompleteTurnInputSchema = RuntimeRequestFieldsSchema.extend({
  projectImages: z.array(z.string()).optional(),
  sessionId: NonEmptyStringSchema,
  episodeId: NonEmptyStringSchema.optional(),
  query: NonEmptyStringSchema,
  answer: NonEmptyStringSchema,
  reasoningSummary: z.string().optional(),
  tags: z.array(z.string()).optional(),
  toolCalls: z.array(z.unknown()).optional(),
  toolResults: z.array(z.unknown()).optional(),
  artifacts: z.array(z.unknown()).optional(),
  sourceMemoryIds: z.array(NonEmptyStringSchema).optional(),
  usage: z.record(z.string(), z.unknown()).optional(),
  status: z.enum(["succeeded", "failed"]).optional(),
  userMemoryCorrection: z.object({
    targetMemoryId: NonEmptyStringSchema,
    revisedContent: NonEmptyStringSchema
  }).optional()
});
export type CompleteTurnInput = z.infer<typeof CompleteTurnInputSchema>;

/** Schema for complete turn output. */
export const CompleteTurnOutputSchema = z.object({
  projectMemory: ProjectCaptureSchema.optional(),
  turnId: NonEmptyStringSchema,
  sessionId: NonEmptyStringSchema,
  episodeId: NonEmptyStringSchema.optional(),
  assignmentStatus: z.enum(["pending", "assigned"]).optional(),
  rawTurnId: NonEmptyStringSchema,
  userMemoryId: z.string().optional(),
  userMemoryIds: z.array(NonEmptyStringSchema).optional(),
  l1MemoryId: z.string(),
  l1MemoryIds: z.array(NonEmptyStringSchema),
  closedEpisodeIds: z.array(NonEmptyStringSchema),
  scheduledEvolution: z.boolean(),
  jobs: z.array(JobRefSchema),
  changeSeq: z.number().int().nonnegative(),
  serverTime: IsoTimeSchema,
  duplicate: z.boolean().optional()
});
export type CompleteTurnOutput = z.infer<typeof CompleteTurnOutputSchema>;

/** Completed native Agent turn shared by Hook and automatic scanning. */
export const SourceTurnCompleteInputSchema = CompleteTurnInputSchema.omit({ sessionId: true }).extend({
  recallTurnId: NonEmptyStringSchema.optional(),
  sessionId: NonEmptyStringSchema.optional(),
  sourceTurn: z.object({
    source: NonEmptyStringSchema,
    profileId: NonEmptyStringSchema,
    conversationId: NonEmptyStringSchema,
    turnId: NonEmptyStringSchema,
    startedAt: IsoTimeSchema,
    completedAt: IsoTimeSchema,
    sequence: z.number().int().nonnegative().optional(),
    completionEvidence: NonEmptyStringSchema
  }),
  channel: z.enum(["hook", "agent_source_scan"]),
  workspacePath: z.string().optional(),
  captureLegacyHistory: z.boolean().optional(),
  legacyImportTurnId: z.string().min(1).optional()
});
export type SourceTurnCompleteInput = z.infer<typeof SourceTurnCompleteInputSchema>;

export const SourceTurnCompleteOutputSchema = z.object({
  projectMemory: ProjectCaptureSchema.optional(),
  status: z.enum(["stored", "existing", "rejected", "pending", "conflict"]),
  reason: z.string().optional(),
  result: CompleteTurnOutputSchema.partial({ changeSeq: true }).optional()
});
export type SourceTurnCompleteOutput = z.infer<typeof SourceTurnCompleteOutputSchema>;

/** Definition for search input. */
export const SearchInputSchema = RuntimeRequestFieldsSchema.extend({
  query: NonEmptyStringSchema,
  sessionId: z.string().optional(),
  episodeId: z.string().optional(),
  turnId: z.string().optional(),
  limit: z.number().int().positive().optional(),
  layers: z.array(MemoryLayerSchema).optional(),
  recordEvent: z.boolean().optional(),
  verbose: z.boolean().optional()
});
export type SearchInput = z.infer<typeof SearchInputSchema>;

/** Generate vectors with the embedding model currently owned by the Memory runtime. */
export const EmbeddingInferenceInputSchema = z.object({
  texts: z.array(z.string().min(1).max(16_000)).min(1).max(256),
  role: z.enum(["query", "document"]).default("document")
}).superRefine((input, context) => {
  const totalCharacters = input.texts.reduce((sum, text) => sum + text.length, 0);
  if (totalCharacters > 200_000) {
    context.addIssue({
      code: "custom",
      path: ["texts"],
      message: "Total embedding input exceeds 200000 characters"
    });
  }
});
export type EmbeddingInferenceInput = z.input<typeof EmbeddingInferenceInputSchema>;

export const EmbeddingInferenceOutputSchema = z.object({
  embeddings: z.array(z.array(z.number())),
  model: z.object({
    provider: z.string().min(1),
    model: z.string().min(1),
    mode: z.enum(["cloud", "local", "custom"]),
    dimension: z.number().int().positive()
  })
});
export type EmbeddingInferenceOutput = z.infer<typeof EmbeddingInferenceOutputSchema>;

/** Schema for default search output. */
export const DefaultSearchOutputSchema = z.object({
  injectedContext: z.string()
}).strict();

export const VerboseSearchDebugSchema = z.object({
  projectMemory: ProjectRecallSchema.optional(),
  degraded: ProjectDegradationSchema.optional(),
  searchEventId: NonEmptyStringSchema,
  hits: z.array(RecallHitSchema),
  sourceMemoryIds: z.array(NonEmptyStringSchema),
  status: z.array(z.string()),
  sections: z.array(InjectedContextSectionSchema),
  tokenEstimate: z.number().int().nonnegative().optional(),
  serverTime: IsoTimeSchema
});

export const VerboseSearchOutputSchema = z.object({
  injectedContext: z.string(),
  debug: VerboseSearchDebugSchema
}).strict();
export const SearchOutputSchema = z.union([VerboseSearchOutputSchema, DefaultSearchOutputSchema]);
export type SearchOutput = z.infer<typeof SearchOutputSchema>;

/** Definition for add memory input. */
export const AddMemoryInputSchema = RuntimeRequestFieldsSchema.extend({
  content: NonEmptyStringSchema,
  layer: MemoryLayerSchema.optional(),
  title: z.string().optional(),
  tags: z.array(z.string()).optional(),
  source: z.string().optional(),
  sessionId: z.string().optional(),
  turnId: z.string().optional(),
  createdAt: IsoTimeSchema.optional(),
  deferProcessing: z.boolean().optional(),
  sourceAgentId: z.string().optional(),
  sourceSkillId: z.string().optional(),
  sourceSkillPath: z.string().optional(),
  sourceSkillVersion: z.string().optional(),
  sourceContentHash: z.string().optional()
});
export type AddMemoryInput = z.infer<typeof AddMemoryInputSchema>;

/** One SKILL.md found in a source Agent's skill directories. */
export const AgentSkillReconcileSkillSchema = z.object({
  sourceSkillId: NonEmptyStringSchema,
  sourceSkillPath: NonEmptyStringSchema,
  title: NonEmptyStringSchema,
  content: z.string(),
  contentHash: NonEmptyStringSchema,
  modifiedAt: IsoTimeSchema,
  version: z.string().optional(),
  description: z.string().optional(),
  disableModelInvocation: z.boolean().optional(),
  allowImplicitInvocation: z.boolean().optional(),
  policyError: z.string().optional(),
  frontmatterError: z.string().optional(),
  hasSupportingFiles: z.boolean().optional()
});

/** A skill shipped in an enabled plugin of the source Agent; only its identity is sent. */
export const AgentSkillReconcileRegistrationSchema = z.object({
  sourceSkillId: NonEmptyStringSchema,
  sourceSkillPath: NonEmptyStringSchema,
  name: NonEmptyStringSchema,
  pluginId: z.string().optional()
});

/** Definition for agent skill reconcile input: everything one scan found for one source Agent. */
export const AgentSkillConnectionEventSchema = z.object({
  id: NonEmptyStringSchema,
  revision: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional(),
  state: z.enum(["connected", "disconnected"]),
  kind: z.enum(["skill", "plugin"]).optional()
});

export const AgentSkillReconcileInputSchema = RuntimeRequestFieldsSchema.extend({
  sourceAgentId: NonEmptyStringSchema,
  complete: z.boolean(),
  disconnected: z.boolean().optional(),
  connectionState: z.enum(["connected", "disconnected"]).optional(),
  connectionKind: z.enum(["skill", "plugin"]).optional(),
  connectionEventId: NonEmptyStringSchema.optional(),
  skills: z.array(AgentSkillReconcileSkillSchema),
  registrations: z.array(AgentSkillReconcileRegistrationSchema).optional(),
  registrationsComplete: z.boolean().optional()
});
export type AgentSkillReconcileInput = z.infer<typeof AgentSkillReconcileInputSchema>;

/** Schema for agent skill reconcile output. */
export const AgentSkillReconcileOutputSchema = z.object({
  sourceAgentId: NonEmptyStringSchema,
  connectionEvent: AgentSkillConnectionEventSchema.optional(),
  skills: z.array(z.object({
    sourceSkillId: NonEmptyStringSchema,
    outcome: z.enum(["created", "updated", "unchanged", "deleted_by_user", "failed"]),
    memoryId: z.string().optional(),
    error: z.string().optional()
  })),
  archived: z.number(),
  registrations: z.number(),
  serverTime: IsoTimeSchema
});
export type AgentSkillReconcileOutput = z.infer<typeof AgentSkillReconcileOutputSchema>;

/** Schema for skill archive and reactivate output. */
export const SkillArchiveStateOutputSchema = z.object({
  ok: z.literal(true),
  id: NonEmptyStringSchema,
  status: MemoryStatusSchema,
  serverTime: IsoTimeSchema
});
export type SkillArchiveStateOutput = z.infer<typeof SkillArchiveStateOutputSchema>;

/** Schema for add memory output. */
export const AddMemoryOutputSchema = z.object({
  id: NonEmptyStringSchema,
  kind: MemoryKindSchema,
  memoryLayer: MemoryLayerSchema,
  status: MemoryStatusSchema,
  title: NonEmptyStringSchema,
  summary: z.string(),
  tags: z.array(z.string()),
  createdAt: IsoTimeSchema,
  serverTime: IsoTimeSchema,
  duplicate: z.boolean().optional()
});
export type AddMemoryOutput = z.infer<typeof AddMemoryOutputSchema>;

const LegacyWorldModelDetailSchema = z.object({
  sourceMemoryIds: z.array(NonEmptyStringSchema),
  confidence: z.number().optional(),
  summary: z.string().optional()
}).strict();

const V2WorldModelDetailSchema = L3WorldModelFieldsSchema.safeExtend({
  schemaVersion: z.literal(2),
  sourceMemoryIds: z.array(NonEmptyStringSchema),
  summary: z.string().optional()
}).strict();

/** Schema for get memory output. */
export const GetMemoryOutputSchema = z.object({
  item: MemoryDetailItemSchema.extend({
    trace: z
      .object({
        episodeId: NonEmptyStringSchema,
        rawTurnId: NonEmptyStringSchema,
        turnId: NonEmptyStringSchema
      })
      .optional(),
    policy: z
      .object({
        utilityScore: z.number().optional(),
        confidence: z.number().optional(),
        evidenceMemoryIds: z.array(NonEmptyStringSchema),
        repairHints: z.array(z.string()).optional()
      })
      .optional(),
    worldModel: z
      .union([V2WorldModelDetailSchema, LegacyWorldModelDetailSchema])
      .optional(),
    skill: z
      .object({
        invocationGuide: z.string(),
        retrievalBlurb: z.string().optional(),
        triggerContext: z.string().optional(),
        procedure: z.array(z.string()).optional(),
        sourcePolicyIds: z.array(NonEmptyStringSchema),
        sourceWorldModelIds: z.array(NonEmptyStringSchema),
        reliabilityScore: z.number().optional(),
        utilityScore: z.number().optional(),
        evidenceCount: z.number().int().nonnegative().optional()
      })
      .optional()
  }),
  refs: z
    .object({
      rawTurn: RawTurnSummarySchema.optional(),
      episode: EpisodeRefSchema.optional(),
      policyLinks: z
        .array(
          z.object({
            policyMemoryId: NonEmptyStringSchema,
            traceMemoryId: NonEmptyStringSchema,
            relation: NonEmptyStringSchema
          })
        )
        .optional(),
      skillTrials: z
        .array(
          z.object({
            trialId: NonEmptyStringSchema,
            status: z.enum(["pending", "pass", "fail", "unknown"]),
            episodeId: NonEmptyStringSchema.optional(),
            reward: z.number().optional()
          })
        )
        .optional()
    })
    .optional(),
  version: z.number().int().nonnegative(),
  etag: z.string().optional()
});
export type GetMemoryOutput = z.infer<typeof GetMemoryOutputSchema>;

/** Definition for delete memory input. */
export const DeleteMemoryInputSchema = RuntimeRequestFieldsSchema;
export type DeleteMemoryInput = z.infer<typeof DeleteMemoryInputSchema>;

/** Schema for delete memory output. */
export const DeleteMemoryOutputSchema = z.object({
  ok: z.literal(true),
  id: NonEmptyStringSchema,
  kind: MemoryKindSchema,
  status: z.literal("deleted"),
  changeSeq: z.number().int().nonnegative(),
  syncCursor: CursorSchema,
  auditId: NonEmptyStringSchema.optional(),
  serverTime: IsoTimeSchema
});
export type DeleteMemoryOutput = z.infer<typeof DeleteMemoryOutputSchema>;

/** Schema for worker run output. */
export const WorkerRunOutputSchema = z.object({
  leased: z.number().int().nonnegative(),
  succeeded: z.number().int().nonnegative(),
  failed: z.number().int().nonnegative(),
  jobs: z.array(JobRefSchema),
  embeddingRetries: z.object({
    leased: z.number().int().nonnegative(),
    succeeded: z.number().int().nonnegative(),
    failed: z.number().int().nonnegative(),
    items: z.array(z.object({
      id: NonEmptyStringSchema,
      status: z.string(),
      targetKind: z.string(),
      targetMemoryId: NonEmptyStringSchema,
      vectorField: z.string(),
      attempts: z.number().int().nonnegative(),
      lastError: z.string().nullable().optional()
    }))
  }),
  changeSeq: z.number().int().nonnegative(),
  syncCursor: CursorSchema,
  serverTime: IsoTimeSchema
});
export type WorkerRunOutput = z.infer<typeof WorkerRunOutputSchema>;

/** Schema for enqueue import summaries output. */
export const EnqueueImportSummariesOutputSchema = z.object({
  enqueued: z.number().int().nonnegative(),
  memoryIds: z.array(NonEmptyStringSchema),
  serverTime: IsoTimeSchema
});
export type EnqueueImportSummariesOutput = z.infer<typeof EnqueueImportSummariesOutputSchema>;

export const MemoryProcessingStatusInputSchema = RuntimeRequestFieldsSchema.extend({
  memoryIds: z.array(NonEmptyStringSchema).max(10_000)
});
export type MemoryProcessingStatusInput = z.infer<typeof MemoryProcessingStatusInputSchema>;

export const MemoryProcessingStatusOutputSchema = z.object({
  items: z.array(MemoryProcessingRecordSchema),
  serverTime: IsoTimeSchema
});
export type MemoryProcessingStatusOutput = z.infer<typeof MemoryProcessingStatusOutputSchema>;

export const RetryMemoryProcessingOutputSchema = z.object({
  accepted: z.boolean(),
  processing: MemoryProcessingRecordSchema,
  job: JobRefSchema.optional(),
  serverTime: IsoTimeSchema
});
export type RetryMemoryProcessingOutput = z.infer<typeof RetryMemoryProcessingOutputSchema>;

/** Schema for panel items input. */
export const PanelItemsInputSchema = z.object({
  userSummary: z.enum(["true", "false"]).transform(value => value === "true").or(z.boolean()).optional(),
  layer: RecallMemoryLayerSchema.optional(),
  status: MemoryStatusSchema.optional(),
  q: z.string().optional(),
  sourceAgent: z.string().trim().min(1).optional(),
  excludedSourceAgents: z.array(z.string().trim().min(1)).optional(),
  page: z.coerce.number().int().positive().optional()
});
export type PanelItemsInput = z.infer<typeof PanelItemsInputSchema>;

/** Schema for panel task list input. */
export const PanelTasksInputSchema = z.object({
  q: z.string().optional(),
  page: z.coerce.number().int().positive().optional()
});
export type PanelTasksInput = z.infer<typeof PanelTasksInputSchema>;

/** Schema for memory api log tool name. */
export const MemoryApiLogToolNameSchema = z.enum(["memory_add", "memory_search", "skill_generate", "skill_evolve"]);
export type MemoryApiLogToolName = z.infer<typeof MemoryApiLogToolNameSchema>;

/** Schema for memory api logs input. */
export const MemoryApiLogsInputSchema = z.object({
  tools: z.array(MemoryApiLogToolNameSchema).optional(),
  sourceAgent: z.string().trim().min(1).optional(),
  excludedSourceAgents: z.array(z.string().trim().min(1)).optional(),
  limit: z.coerce.number().int().positive().max(500).optional(),
  offset: z.coerce.number().int().nonnegative().optional()
});
export type MemoryApiLogsInput = z.infer<typeof MemoryApiLogsInputSchema>;

/** Schema for panel change kind. */
export const PanelChangeKindSchema = z.union([
  MemoryKindSchema,
  z.enum(["session", "episode", "job", "feedback", "raw_turn", "repair", "skill_trial", "recall", "artifact"])
]);
export type PanelChangeKind = z.infer<typeof PanelChangeKindSchema>;

/** Schema for panel changes input. */
export const PanelChangesInputSchema = z.object({
  cursor: CursorSchema.optional(),
  kind: PanelChangeKindSchema.optional(),
  limit: z.coerce.number().int().positive().optional()
});
export type PanelChangesInput = z.infer<typeof PanelChangesInputSchema>;

/** Schema for panel jobs input. */
export const PanelJobsInputSchema = z.object({
  status: JobStatusSchema.optional(),
  jobType: JobTypeSchema.optional(),
  targetMemoryId: z.string().optional(),
  cursor: CursorSchema.optional(),
  limit: z.coerce.number().int().positive().optional()
});
export type PanelJobsInput = z.infer<typeof PanelJobsInputSchema>;

/** Schema for panel overview output. */
export const PanelOverviewOutputSchema = z.object({
  counts: z.object({
    memories: z.number().int().nonnegative(),
    userMemories: z.number().int().nonnegative().default(0),
    skills: z.number().int().nonnegative(),
    experiences: z.number().int().nonnegative(),
    worldModels: z.number().int().nonnegative()
  }),
  dailyActivity: z.array(z.object({
    date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    count: z.number().int().nonnegative()
  })),
  sourceDistribution: z.array(z.object({
    source: z.string().min(1),
    count: z.number().int().nonnegative(),
    percentage: z.number().min(0).max(100)
  }))
});
export type PanelOverviewOutput = z.infer<typeof PanelOverviewOutputSchema>;

/** Schema for panel analysis output. */
export const PanelAnalysisOutputSchema = z.object({
  metrics: z.object({
    avgRecallScore: z.number().nonnegative(),
    recallEvents: z.number().int().nonnegative(),
    activeSkills: z.number().int().nonnegative(),
    recentlyUsedSkills: z.number().int().nonnegative(),
    avgToolLatencyMs: z.number().int().nonnegative(),
    p95ToolLatencyMs: z.number().int().nonnegative()
  }),
  dailyMemoryWrites: z.array(z.object({
    date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    count: z.number().int().nonnegative()
  })),
  dailySkillEvolutions: z.array(z.object({
    date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    count: z.number().int().nonnegative()
  })),
  toolLatency: z.object({
    tools: z.array(z.object({
      name: z.string().min(1),
      calls: z.number().int().nonnegative(),
      avgMs: z.number().int().nonnegative(),
      p95Ms: z.number().int().nonnegative()
    })),
    series: z.array(z.object({
      name: z.string().min(1),
      points: z.array(z.object({
        date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
        avgMs: z.number().int().nonnegative()
      }))
    }))
  })
});
export type PanelAnalysisOutput = z.infer<typeof PanelAnalysisOutputSchema>;

/** Schema for panel items output. */
export const PanelItemsOutputSchema = z.object({
  items: z.array(PanelMemoryListItemSchema),
  page: z.number().int().positive(),
  pageSize: z.literal(20),
  total: z.number().int().nonnegative(),
  totalPages: z.number().int().positive(),
  hasNext: z.boolean(),
  hasPrev: z.boolean(),
  serverTime: IsoTimeSchema
});
export type PanelItemsOutput = z.infer<typeof PanelItemsOutputSchema>;

/** Schema for a task shown in the memory panel. */
export const PanelTaskItemSchema = z.object({
  id: NonEmptyStringSchema,
  episode: EpisodeRefSchema,
  memoryIds: z.array(NonEmptyStringSchema),
  turns: z.array(RawTurnSummarySchema),
  updatedAt: IsoTimeSchema
});
export type PanelTaskItem = z.infer<typeof PanelTaskItemSchema>;

/** Schema for panel task list output. */
export const PanelTasksOutputSchema = z.object({
  tasks: z.array(PanelTaskItemSchema),
  page: z.number().int().positive(),
  pageSize: z.literal(20),
  total: z.number().int().nonnegative(),
  totalPages: z.number().int().positive(),
  hasNext: z.boolean(),
  hasPrev: z.boolean(),
  serverTime: IsoTimeSchema
});
export type PanelTasksOutput = z.infer<typeof PanelTasksOutputSchema>;


/** Explicit summary contract; legacy panel/tasks keeps its turns field. */
export const PanelTaskSummarySchema = PanelTaskItemSchema.omit({ turns: true }).extend({
  firstUserText: z.string(), firstAssistantText: z.string(), toolCallCount: z.number().int().nonnegative()
});
export type PanelTaskSummary = z.infer<typeof PanelTaskSummarySchema>;
export const PanelTaskSummariesOutputSchema = PanelTasksOutputSchema.extend({ tasks: z.array(PanelTaskSummarySchema) });
export type PanelTaskSummariesOutput = z.infer<typeof PanelTaskSummariesOutputSchema>;
export const PanelTurnFieldSchema = z.enum(["userText", "assistantText", "reasoningSummary", "toolCalls", "toolResults"]);
export const PanelTaskDetailInputSchema = z.object({ cursor: z.string().max(2048).optional() });
export const PanelToolSummarySchema = z.object({id:z.string(),field:z.enum(["toolCalls","toolResults"]),name:z.string(),characters:z.number().int().nonnegative()});
export type PanelToolSummary = z.infer<typeof PanelToolSummarySchema>;
export const PanelTaskDetailOutputSchema = z.object({
  task: PanelTaskSummarySchema,
  turns: z.array(RawTurnSummarySchema.extend({ moreFields: z.array(PanelTurnFieldSchema), toolCallCount: z.number().int().nonnegative(), toolResultCount: z.number().int().nonnegative(), tools:z.array(PanelToolSummarySchema).optional() })),
  nextCursor: z.string().optional(), hasNewer: z.boolean(), serverTime: IsoTimeSchema
});
export type PanelTaskDetailOutput = z.infer<typeof PanelTaskDetailOutputSchema>;
export const PanelTaskCheckOutputSchema = z.object({ latestTurnId: z.string().optional(), serverTime: IsoTimeSchema });
export type PanelTaskCheckOutput = z.infer<typeof PanelTaskCheckOutputSchema>;
export const PanelTaskFieldInputSchema = z.object({ field: PanelTurnFieldSchema, toolId:z.string().max(512).optional(), offset: z.coerce.number().int().nonnegative().optional(), revision: z.string().optional() });
export type PanelTaskFieldInput = z.infer<typeof PanelTaskFieldInputSchema>;
export const PanelTaskFieldOutputSchema = z.object({ text: z.string(), revision: z.string(), tools:z.array(PanelToolSummarySchema).optional(), nextOffset: z.number().int().nonnegative().optional(), serverTime: IsoTimeSchema });
export type PanelTaskFieldOutput = z.infer<typeof PanelTaskFieldOutputSchema>;


export const PanelBrowseInputSchema = z.object({
  op: z.enum(["create","page","check","release"]), viewId: z.string().optional(), page: z.coerce.number().int().positive().optional(),
  filter: PanelItemsInputSchema.extend({section:z.enum(["items","tasks"]).optional()}).optional()
});
export type PanelBrowseInput = z.infer<typeof PanelBrowseInputSchema>;
export const PanelBrowsePageSchema = z.object({
  pageRevision:z.number().int().nonnegative().optional(),
  viewId:z.string(), instanceId:z.string(), safety:z.string(), createdAt:IsoTimeSchema,
  page:z.number().int().positive(), pageSize:z.literal(20), total:z.number().int().nonnegative(),totalPages:z.number().int().positive(),hasNext:z.boolean(),hasPrev:z.boolean(),
  items:z.array(PanelMemoryListItemSchema).optional(), tasks:z.array(PanelTaskSummarySchema).optional(), serverTime:IsoTimeSchema
});
export type PanelBrowsePage = z.infer<typeof PanelBrowsePageSchema>;
export const PanelBrowseCheckSchema = z.object({viewId:z.string(),instanceId:z.string(),safety:z.string(),updated:z.boolean(),pageRevision:z.number().int().nonnegative().optional(),serverTime:IsoTimeSchema});
export const PanelBrowseOutputSchema = z.union([PanelBrowsePageSchema,PanelBrowseCheckSchema,z.object({ok:z.literal(true)})]);
export type PanelBrowseOutput = z.infer<typeof PanelBrowseOutputSchema>;


export const PanelStatsOutputSchema=z.object({status:z.enum(["preparing","ready","error"]),data:z.object({overview:PanelOverviewOutputSchema,analysis:PanelAnalysisOutputSchema}).optional(),generatedAt:IsoTimeSchema.optional(),error:z.string().optional(),serverTime:IsoTimeSchema});
export type PanelStatsOutput=z.infer<typeof PanelStatsOutputSchema>;
export const PanelOverviewStatsOutputSchema=z.object({status:z.enum(["preparing","ready","error"]),data:PanelOverviewOutputSchema.optional(),generatedAt:IsoTimeSchema.optional(),error:z.string().optional(),serverTime:IsoTimeSchema});
export type PanelOverviewStatsOutput=z.infer<typeof PanelOverviewStatsOutputSchema>;

/** Schema for deleting a task from the memory panel. */
export const DeletePanelTaskOutputSchema = z.object({
  ok: z.literal(true),
  id: NonEmptyStringSchema,
  deletedMemoryIds: z.array(NonEmptyStringSchema),
  serverTime: IsoTimeSchema
});
export type DeletePanelTaskOutput = z.infer<typeof DeletePanelTaskOutputSchema>;

/** Schema for memory api log. */
export const MemoryApiLogSchema = z.object({
  detailAvailable:z.boolean().optional(),
  id: z.number().int().nonnegative(),
  toolName: MemoryApiLogToolNameSchema,
  sourceAgent: NonEmptyStringSchema.optional(),
  inputJson: z.string(),
  outputJson: z.string(),
  durationMs: z.number().int().nonnegative(),
  success: z.boolean(),
  calledAt: IsoTimeSchema
});
export type MemoryApiLog = z.infer<typeof MemoryApiLogSchema>;

/** Schema for memory api logs output. */
export const MemoryApiLogsOutputSchema = z.object({
  logs: z.array(MemoryApiLogSchema),
  total: z.number().int().nonnegative(),
  limit: z.number().int().positive(),
  offset: z.number().int().nonnegative(),
  nextOffset: z.number().int().nonnegative().optional(),
  serverTime: IsoTimeSchema
});
export type MemoryApiLogsOutput = z.infer<typeof MemoryApiLogsOutputSchema>;
export const PanelLogsInputSchema=MemoryApiLogsInputSchema.extend({skillId:z.string().optional(),cursor:z.string().max(2048).optional(),q:z.string().optional()});
export type PanelLogsInput=z.infer<typeof PanelLogsInputSchema>;
export const PanelLogsOutputSchema=MemoryApiLogsOutputSchema.extend({nextCursor:z.string().optional()});
export type PanelLogsOutput=z.infer<typeof PanelLogsOutputSchema>;
export const PanelLogDetailOutputSchema=z.object({
  log:MemoryApiLogSchema,projectRecallScope:ProjectRecallScopeSchema.optional(),serverTime:IsoTimeSchema
});
export type PanelLogDetailOutput=z.infer<typeof PanelLogDetailOutputSchema>;


/** Schema for panel item detail output. */
export const PanelItemDetailOutputSchema = z.object({
  item: MemoryDetailItemSchema,
  version: z.number().int().nonnegative(),
  etag: NonEmptyStringSchema
});
export type PanelItemDetailOutput = z.infer<typeof PanelItemDetailOutputSchema>;

/** Schema for panel changes output. */
export const PanelChangesOutputSchema = z.object({
  cursor: CursorSchema,
  serverTime: IsoTimeSchema,
  changes: z.array(
    z.object({
      seq: z.number().int().nonnegative(),
      op: z.enum(["created", "updated", "archived", "deleted"]),
      kind: PanelChangeKindSchema,
      id: NonEmptyStringSchema,
      version: z.number().int().nonnegative().optional(),
      source: z.enum(["turn_complete", "feedback", "worker", "panel", "system"]),
      updatedAt: IsoTimeSchema
    })
  ),
  hasMore: z.boolean()
});
export type PanelChangesOutput = z.infer<typeof PanelChangesOutputSchema>;

/** Schema for panel jobs output. */
export const PanelJobsOutputSchema = z.object({
  jobs: z.array(
    z.object({
      id: NonEmptyStringSchema,
      jobType: JobTypeSchema,
      status: JobStatusSchema,
      targetMemoryId: NonEmptyStringSchema.optional(),
      createdAt: IsoTimeSchema,
      updatedAt: IsoTimeSchema,
      error: z
        .object({
          code: NonEmptyStringSchema,
          message: z.string()
        })
        .optional()
    })
  ),
  nextCursor: CursorSchema.optional()
});
export type PanelJobsOutput = z.infer<typeof PanelJobsOutputSchema>;

/** Schema for api error code. */
export const ApiErrorCodeSchema = z.enum([
  "CREDIT_INSUFFICIENT",
  "CREDIT_BALANCE_RESERVED",
  "invalid_argument",
  "unauthorized",
  "forbidden",
  "not_found",
  "conflict",
  "rate_limited",
  "internal",
  "memory_layer_unavailable",
  "memory_retrieval_deadline_exceeded",
  "memory_starting",
  "memory_upgrading",
  "memory_scan_upgrade_required",
  "missing_idempotency_key",
  "idempotency_body_mismatch",
  "scan_not_permitted",
  "memory_recall_not_permitted",
  "skill_write_not_permitted",
  "agent_source_unavailable",
  "composio_not_configured",
  "toolkit_unsupported",
  "model_config_changed",
  "config_write_busy",
  "account_model_preset_conflict",
  "BUSINESS_REQUEST_REUSED",
  "CHECKIN_ALREADY_CLAIMED",
  "VERIFY_CODE_INVALID",
  "INVITATION_CODE_INVALID",
  "EXPORT_FAILED",
  "EXPORT_TOO_LARGE",
  "EXPORT_RANGE_TOO_LARGE",
  "USAGE_DATE_RANGE_TOO_LARGE",
  "OAUTH_PROVIDER_UNSUPPORTED",
  "REDIRECT_URI_NOT_ALLOWED",
  "VOUCHER_INVALID",
  "VOUCHER_ALREADY_REDEEMED",
  "VOUCHER_EXPIRED",
  "VOUCHER_EXHAUSTED",
  "VOUCHER_INELIGIBLE",
  "USAGE_FORBIDDEN",
  "USAGE_NOT_FOUND",
  "ASR_FORMAT_UNSUPPORTED",
  "RATE_LIMITED",
  "REWARD_RATE_LIMITED",
  "plugin_invalid",
  "plugin_incompatible",
  "plugin_adapter_unsupported",
  "plugin_permission_denied",
  "plugin_entitlement_required",
  "plugin_activation_failed",
  "plugin_runtime_error",
  "plugin_timeout",
  "plugin_unavailable",
  "plugin_interaction_invalid",
  "collab_quota_exceeded",
  "collab_assist_not_receiving",
  "collab_assist_safety_rejected",
  "ALREADY_PRO",
  "INVALID_APPLICATION",
  "ACCOUNT_NOT_REGISTERED",
  "LEGACY_QUOTA_RETIRED",
  "PLAN_APPLICATION_NOT_ELIGIBLE",
  "REWARD_NOT_CONFIGURED"
]);
export type ApiErrorCode = z.infer<typeof ApiErrorCodeSchema>;

/** Schema for api error body. */
export const ApiErrorBodySchema = z.object({
  error: z.object({
    code: ApiErrorCodeSchema,
    message: z.string(),
    requestId: NonEmptyStringSchema.optional(),
    upstreamRequestId: NonEmptyStringSchema.optional()
  })
});
export type ApiErrorBody = z.infer<typeof ApiErrorBodySchema>;

/** A user-initiated learning task or a read-only lookup of the same operation. */
export const SkillLearningInputSchema = z.object({
  instance: z.string().min(1).max(256),
  version: z.string().regex(/^[a-f0-9]{64}$/),
  operationId: z.string().uuid(),
  checkOnly: z.boolean().optional()
}).strict();
export type SkillLearningInput = z.infer<typeof SkillLearningInputSchema>;
export const SkillLearningOutputSchema = z.object({
  status: z.enum(["accepted", "ready", "declined"])
});
export type SkillLearningOutput = z.infer<typeof SkillLearningOutputSchema>;

/** A field view pins item versions, not a database transaction or a mutable page number. */
const fieldKey = z.string().min(1).max(512);
const fieldRef = z
  .object({
    id: fieldKey,
    version: fieldKey,
    kind: z.enum(["project_constraint", "env_fact"]),
    copy: z.boolean()
  })
  .strict();
const fieldScope = z.object({
  id: fieldKey,
  name: z.string(),
  kind: z.enum(["project", "workspace", "machine"]),
  roots: z.array(z.string()),
  historical: z.boolean(),
  agents: z.array(z.string()),
  count: z.number(),
  conversations: z.number(),
  latest: z.string(),
  intro: z.object({ zh: z.string().min(1).optional(), en: z.string().min(1).optional() })
    .refine((value) => !!(value.zh || value.en)).optional()
});
const fieldDirectory = z.object({
  path: z.string(),
  accessible: z.boolean(),
  unit: fieldKey.optional(),
  hasProfile: z.boolean(),
  canGenerate: z.boolean().optional(),
  generating: z.boolean().optional(),
  revision: z.number().int().nonnegative().optional(),
  deviceSummary: z.string().optional()
});
const fieldEvidence = z.object({
  id: fieldKey,
  agent: z.string(),
  at: z.string(),
  summary: z.string(),
  task: fieldKey.optional(),
  turn: fieldKey.optional()
});
const fieldCard = fieldRef.extend({
  raw: z.string(),
  values: z.union([
    z.tuple([z.string(), z.string(), z.string(), z.string()]),
    z.tuple([z.string(), z.string(), z.null(), z.null()]),
    z.tuple([z.null(), z.null(), z.string(), z.string()])
  ]).optional(),
  evidence: z.array(fieldEvidence)
});
const fieldProfile = z.object({
  unit: fieldKey,
  path: z.string(),
  accessible: z.boolean(),
  text: z.string().optional(),
  revision: z.number(),
  shared: z.array(z.string()),
  state: z.string().optional()
});
const fieldProfileTarget = { scope: fieldKey, unit: fieldKey, path: z.string().max(32768).optional() };
export const FieldPanelInputSchema = z.discriminatedUnion("op", [
  z.object({ op: z.literal("catalog"), reference: fieldKey.optional() }).strict(),
  z.object({ op: z.literal("open"), scope: fieldKey, language: z.enum(["zh", "en"]).optional() }).strict(),
  z.object({ op: z.literal("page"), scope: fieldKey, refs: z.array(fieldRef).max(10) }).strict(),
  z
    .object({
      op: z.literal("task"),
      scope: fieldKey,
      ref: fieldRef,
      memory: fieldKey,
      offset: z.number().int().nonnegative()
    })
    .strict(),
  z.object({ op: z.literal("delete"), scope: fieldKey, ref: fieldRef }).strict(),
  z.object({ op: z.literal("profile"), ...fieldProfileTarget }).strict(),
  z.object({ op: z.literal("clear"), ...fieldProfileTarget, revision: z.number().int().nonnegative() }).strict(),
  z.object({ op: z.literal("refresh"), ...fieldProfileTarget, revision: z.number().int().nonnegative() }).strict()
]);
export const FieldPanelOutputSchema = z.object({
  ready: z.boolean().optional(),
  upgrade: z.boolean().optional(),
  guideKey: z.string().optional(),
  projects: z.array(fieldScope).optional(),
  target: z.object({ scope: fieldKey, item: fieldKey }).optional(),
  current: fieldScope.optional(),
  refs: z.array(fieldRef).optional(),
  directories: z.array(fieldDirectory).optional(),
  cards: z.array(fieldCard).optional(),
  profile: fieldProfile.optional(),
  task: PanelTaskItemSchema.optional(),
  nextOffset: z.number().optional(),
  ok: z.boolean().optional(),
  stats: z
    .object({
      generated: z.number(),
      active: z.number(),
      assigned: z.number(),
      displayed: z.number(),
      reasons: z.record(z.string(), z.number())
    })
    .optional()
});
export type FieldPanelInput = z.infer<typeof FieldPanelInputSchema>;
export type FieldPanelOutput = z.infer<typeof FieldPanelOutputSchema>;
export type FieldView = z.infer<typeof fieldScope>;
export type FieldRef = z.infer<typeof fieldRef>;
export type FieldCard = z.infer<typeof fieldCard>;
export type FieldEvidence = z.infer<typeof fieldEvidence>;
export type FieldDirectory = z.infer<typeof fieldDirectory>;
export type FieldProfile = z.infer<typeof fieldProfile>;
