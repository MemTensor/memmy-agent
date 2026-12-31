/** Memmy local API contract. */
import { z } from "zod";
import { ApiErrorCodeSchema } from "./memory-runtime.js";
import { ModelThinkingConfigSchema } from "./model-thinking-levels.js";
import { BillingTurnSchema } from "./credits.js";
import { PluginCapabilityEventPayloadSchema } from "./plugin.js";
export * from "@memmy/agent-source-core/scan-state";
export { renderTurnStartMemory, type TurnStartRecall } from "@memmy/agent-source-core/turn-start-memory";
export { resolveMemoryConnection, sameHttpOrigin } from "@memmy/agent-source-core/memory-connection";

export const ScanVersionSchema = z.object({ generation: z.number().int().nonnegative(), sequence: z.number().int().nonnegative() });
export const ScanLifecycleSchema = z.enum(["idle", "running", "paused", "completed", "failed", "cancelled"]);
export const ScanControlInputSchema = z.object({ expectedExecution: z.object({ jobId: z.string().min(1), attemptId: z.string().optional() }).optional(), expectedVersion: ScanVersionSchema.optional() });
import { normalizeOutputLanguage } from "./output-language.js";
import { DesktopContentSchema } from "./desktop-content.js";

export { normalizeOutputLanguage } from "./output-language.js";

export * from "./model-catalog-resolver.js";
export * from "./model-thinking-levels.js";
export { anthropicRequestModelId } from "./anthropic-model-id.js";

export * from "./memory-runtime.js";
export * from "./memory-canonical-json.js";
export * from "./memory-workspace-identity.js";
export * from "./memory-l3-world-model.js";
export * from "./endpoints.js";
export * from "./cloud-service.js";
export * from "./credits.js";
export * from "./scheduled-tasks.js";
export * from "./desktop-content.js";
export * from "./desktop-runtime-manifest.js";
export * from "./plugin.js";
export * from "./event-capture.js";
export * from "./plugin-version.js";
export * from "./computer-use-surface.js";
export * from "./browser-profile-control.js";
export * from "./embedded-browser-control.js";
export * from "./browser-playwright-control.js";
export * from "./browser-access-approval.js";
export * from "./native-app-approval.js";
export * from "./browser-download-approval.js";
export * from "./browser-capability-approval.js";
export * from "./browser-global-approval.js";
export * from "./browser-task-site-permission.js";
export * from "./browser-use-site-policy.js";
export * from "./browser-cdp-readonly.js";
export * from "./browser-cdp-write.js";
export * from "./project-instructions.js";
export * from "./collab-instructions.js";

export const MANAGED_AGENT_DISCOVERY_PENDING_DATA_PATH = "memmy-agent://history-discovery-pending";

export const UserModeSchema = z.enum(["unset", "byok", "account"]);
export type UserMode = z.infer<typeof UserModeSchema>;

export const LanguageSchema = z.enum(["system", "zh-CN", "en-US"]);
export type Language = z.infer<typeof LanguageSchema>;

export const ThemeSchema = z.enum(["system", "light", "dark"]);
export type Theme = z.infer<typeof ThemeSchema>;

export const DefaultLaunchModeSchema = z.enum(["full", "pet", "last"]);
export type DefaultLaunchMode = z.infer<typeof DefaultLaunchModeSchema>;

// Schema for last launch mode.
export const LastLaunchModeSchema = z.enum(["full", "pet"]);
export type LastLaunchMode = z.infer<typeof LastLaunchModeSchema>;

export const OnboardingStepSchema = z.enum([
  "byok_setup_required",
  "account_auth_required",
  "scan_permission_required",
  "initial_report_required",
  "improvement_program_required",
  "product_tour_required",
  "completed"
]);
export type OnboardingStep = z.infer<typeof OnboardingStepSchema>;

export const ScanPermissionSchema = z.enum([
    "unset",
    "none",
    "scan_only",
    "scan_and_write_skill"
]);
export type ScanPermission = z.infer<typeof ScanPermissionSchema>;

export const ImprovementProgramSchema = z.enum([
    "unset",
    "accepted",
    "declined",
    "not_applicable"
]);
export type ImprovementProgram = z.infer<typeof ImprovementProgramSchema>;

export const AppSettingsDtoSchema = z.object({
    // User mode.
    userMode: UserModeSchema,
    // Language.
    language: LanguageSchema,
    // Theme.
    theme: ThemeSchema,
    // Auto update enabled.
    autoUpdateEnabled: z.boolean(),
    // Default launch mode.
    defaultLaunchMode: DefaultLaunchModeSchema.default("last"),
    // Last launch mode.
    lastLaunchMode: LastLaunchModeSchema.default("full"),
    // Avatar id.
    avatarId: z.string().min(1).default("memmy-default"),
    // Skin id.
    skinId: z.string().min(1).default("default"),
    // Task done notification enabled.
    taskDoneNotificationEnabled: z.boolean().default(true),
    // Notification sound enabled.
    notificationSoundEnabled: z.boolean().default(true),
    // Menu bar icon enabled.
    menuBarIconEnabled: z.boolean().default(true),
    // Stop the standalone Memory daemon when Desktop exits.
    stopMemoryServiceOnExit: z.boolean().default(false),
    // Daily custom-key memory pipeline cap in million tokens. 0 means unlimited.
    memoryByokDailyLimitM: z.number().int().min(0).max(99_999).default(10),
    // Lifetime custom-key memory pipeline cap in million tokens. 0 means unlimited.
    memoryByokTotalLimitM: z.number().int().min(0).max(99_999).default(500)
});
export type AppSettingsDto = z.infer<typeof AppSettingsDtoSchema>;

export const MemoryTokenBudgetTriggerSchema = z.enum(["daily", "total"]);
export type MemoryTokenBudgetTrigger = z.infer<typeof MemoryTokenBudgetTriggerSchema>;

export const MemoryTokenBudgetDtoSchema = z.object({
    dailyLimitM: z.number().int().min(0).max(99_999),
    totalLimitM: z.number().int().min(0).max(99_999),
    dailyUsed: z.number().int().nonnegative(),
    lifetimeUsed: z.number().int().nonnegative(),
    paused: z.boolean(),
    trigger: MemoryTokenBudgetTriggerSchema.nullable(),
    nextLocalMidnightAt: z.string().datetime(),
    stale: z.boolean().optional()
});
export type MemoryTokenBudgetDto = z.infer<typeof MemoryTokenBudgetDtoSchema>;

export const MemoryPipelineUsageDtoSchema = z.object({
    dailyLimitM: z.number().int().min(0).max(99_999),
    totalLimitM: z.number().int().min(0).max(99_999),
    dailyUsed: z.number().int().nonnegative(),
    lifetimeUsed: z.number().int().nonnegative(),
    nextLocalMidnightAt: z.string().datetime()
});
export type MemoryPipelineUsageDto = z.infer<typeof MemoryPipelineUsageDtoSchema>;

export const FirstEncounterReportStatusSchema = z.enum(["pending", "shown", "skipped"]);
export type FirstEncounterReportStatus = z.infer<typeof FirstEncounterReportStatusSchema>;

export const OnboardingStateDtoSchema = z.object({
  // Completed.
  completed: z.boolean(),
  // Current step.
  currentStep: OnboardingStepSchema,
  // Has accepted terms.
  hasAcceptedTerms: z.boolean(),
  // Accepted terms version.
  acceptedTermsVersion: z.string().nullable(),
  // Scan permission.
  scanPermission: ScanPermissionSchema,
  // Installation-local first encounter report state.
  firstEncounterReportStatus: FirstEncounterReportStatusSchema.optional(),
  // Improvement program.
  improvementProgram: ImprovementProgramSchema,
  // Completed at.
  completedAt: z.string().datetime().nullable()
});
export type OnboardingStateDto = z.infer<typeof OnboardingStateDtoSchema>;

export const PrivacySettingsDtoSchema = z.object({
    telemetryOptIn: z.boolean(),
    crashReportOptIn: z.boolean(),
    allowMemoryImprovementUpload: z.boolean(),
    localOnlyMode: z.boolean()
});
export type PrivacySettingsDto = z.infer<typeof PrivacySettingsDtoSchema>;

export const TokenUsageSceneSchema = z.enum(["agent_chat", "memory_summary", "memory_evolution"]);
export type TokenUsageScene = z.infer<typeof TokenUsageSceneSchema>;

export const TokenSceneUsageDtoSchema = z.object({
    scene: TokenUsageSceneSchema,
    totalTokens: z.number().int().nonnegative(),
    usedTokens: z.number().int().nonnegative(),
    remainingTokens: z.number().int()
});
export type TokenSceneUsageDto = z.infer<typeof TokenSceneUsageDtoSchema>;

export const TokenUsageDtoSchema = z.object({
    planName: z.string(),
    totalTokens: z.number().int().nonnegative(),
    usedTokens: z.number().int().nonnegative(),
    remainingTokens: z.number().int(),
    expiresAt: z.string().datetime().nullable(),
    lastSyncedAt: z.string().datetime().nullable(),
    sceneUsages: z.array(TokenSceneUsageDtoSchema).default([])
});
export type TokenUsageDto = z.infer<typeof TokenUsageDtoSchema>;

export const ByokTokenUsageSourceSchema = z.enum(["agent", "memory"]);
export type ByokTokenUsageSource = z.infer<typeof ByokTokenUsageSourceSchema>;

export const ByokTokenUsageKindSchema = z.enum(["agent_chat", "memory_summary", "memory_evolution", "embedding"]);
export type ByokTokenUsageKind = z.infer<typeof ByokTokenUsageKindSchema>;

export const ByokTokenUsageCapabilitySchema = z.enum([
    "agent",
    "memory_summary",
    "memory_evolution",
    "embedding"
]);
export type ByokTokenUsageCapability = z.infer<typeof ByokTokenUsageCapabilitySchema>;

export const ByokTokenUsageEventSchema = z.object({
    id: z.string().min(1),
    kind: ByokTokenUsageKindSchema,
    source: ByokTokenUsageSourceSchema,
    operationId: z.string().min(1),
    presetId: z.string().trim().min(1).nullable().default(null),
    provider: z.string().trim().min(1).nullable().default(null),
    model: z.string().trim().min(1).nullable().default(null),
    capability: ByokTokenUsageCapabilitySchema.nullable().default(null),
    inputTokens: z.number().int().nonnegative(),
    outputTokens: z.number().int().nonnegative(),
    totalTokens: z.number().int().nonnegative(),
    cachedInputTokens: z.number().int().nonnegative(),
    cacheCreationInputTokens: z.number().int().nonnegative(),
    metadata: z.record(z.string(), z.unknown()),
    rawUsage: z.record(z.string(), z.unknown()),
    createdAt: z.string().datetime()
});
export type ByokTokenUsageEvent = z.infer<typeof ByokTokenUsageEventSchema>;

export const ByokTokenUsageByKindSchema = z.object({
    kind: ByokTokenUsageKindSchema,
    inputTokens: z.number().int().nonnegative(),
    outputTokens: z.number().int().nonnegative(),
    totalTokens: z.number().int().nonnegative(),
    cachedInputTokens: z.number().int().nonnegative(),
    cacheCreationInputTokens: z.number().int().nonnegative(),
    eventCount: z.number().int().nonnegative(),
    updatedAt: z.string().datetime().nullable()
});
export type ByokTokenUsageByKind = z.infer<typeof ByokTokenUsageByKindSchema>;

export const ByokTokenUsageByProviderSchema = z.object({
    provider: z.string().min(1),
    inputTokens: z.number().int().nonnegative(),
    outputTokens: z.number().int().nonnegative(),
    totalTokens: z.number().int().nonnegative(),
    cachedInputTokens: z.number().int().nonnegative(),
    cacheCreationInputTokens: z.number().int().nonnegative(),
    eventCount: z.number().int().nonnegative(),
    updatedAt: z.string().datetime().nullable(),
    byKind: z.array(ByokTokenUsageByKindSchema)
});
export type ByokTokenUsageByProvider = z.infer<typeof ByokTokenUsageByProviderSchema>;

export const ByokTokenUsageByModelSchema = z.object({
    presetId: z.string().min(1).nullable(),
    provider: z.string().min(1).nullable(),
    model: z.string().min(1).nullable(),
    capability: ByokTokenUsageCapabilitySchema.nullable(),
    inputTokens: z.number().int().nonnegative(),
    outputTokens: z.number().int().nonnegative(),
    totalTokens: z.number().int().nonnegative(),
    cachedInputTokens: z.number().int().nonnegative(),
    cacheCreationInputTokens: z.number().int().nonnegative(),
    eventCount: z.number().int().nonnegative(),
    updatedAt: z.string().datetime().nullable()
});
export type ByokTokenUsageByModel = z.infer<typeof ByokTokenUsageByModelSchema>;

export const ByokTokenUsageSummarySchema = z.object({
    inputTokens: z.number().int().nonnegative(),
    outputTokens: z.number().int().nonnegative(),
    totalTokens: z.number().int().nonnegative(),
    cachedInputTokens: z.number().int().nonnegative(),
    cacheCreationInputTokens: z.number().int().nonnegative(),
    updatedAt: z.string().datetime().nullable(),
    byKind: z.array(ByokTokenUsageByKindSchema),
    byProvider: z.array(ByokTokenUsageByProviderSchema).default([]),
    byModel: z.array(ByokTokenUsageByModelSchema).default([])
});
export type ByokTokenUsageSummary = z.infer<typeof ByokTokenUsageSummarySchema>;

export const AgentGatewayStartupIssueSchema = z.enum(["model_config_invalid"]);
export type AgentGatewayStartupIssue = z.infer<typeof AgentGatewayStartupIssueSchema>;

export const AgentGatewayRuntimeConfigSchema = z.object({
    baseUrl: z.string().url(),
    bootstrapSecret: z.string().min(1).optional(),
    startupIssue: AgentGatewayStartupIssueSchema.optional()
});
export type AgentGatewayRuntimeConfig = z.infer<typeof AgentGatewayRuntimeConfigSchema>;

export const MemoryServiceRuntimeConfigSchema = z.object({
    baseUrl: z.string().url()
});
export type MemoryServiceRuntimeConfig = z.infer<typeof MemoryServiceRuntimeConfigSchema>;

export const RuntimeConfigSchema = z.object({
    baseUrl: z.string().url(),
    localToken: z.string().min(1),
    timeZone: z.string().min(1).optional(),
    memory: MemoryServiceRuntimeConfigSchema.optional(),
    agentGateway: AgentGatewayRuntimeConfigSchema.optional()
});
export type RuntimeConfig = z.infer<typeof RuntimeConfigSchema>;

export const HealthStatusSchema = z.enum(["ok", "mock", "unavailable"]);
export type HealthStatus = z.infer<typeof HealthStatusSchema>;

/** Schema for agent source status. */
export const AgentSourceStatusSchema = z.enum(["not_connected", "skill_installed", "plugin_installed"]);
export type AgentSourceStatus = z.infer<typeof AgentSourceStatusSchema>;

/** Schema for scan phase. */
export const ScanPhaseSchema = z.enum(["scan", "add", "saving_messages", "finding_skills", "skills", "finalizing", "summarize", "done", "stopped"]);
export type ScanPhase = z.infer<typeof ScanPhaseSchema>;

/** Schema for agent source view. */
export const AgentSourceViewSchema = z.object({
    sourceId: z.string().min(1),
    displayName: z.string().min(1),
    dataPath: z.string().min(1),
    builtin: z.boolean(),
    available: z.boolean(),
    status: AgentSourceStatusSchema,
    messageCount: z.number().int().nonnegative(),
    lastScannedAt: z.string().datetime().nullable(),
    syncBoundaryAt: z.string().datetime().nullable().optional(),
    syncReady: z.boolean().optional()
});
export type AgentSourceView = z.infer<typeof AgentSourceViewSchema>;

/** Schema for agent source memory plugin conflict. */
export const AgentSourceMemoryPluginConflictSchema = z.object({
    sourceId: z.string().min(1),
    displayName: z.string().min(1),
    configPath: z.string().min(1),
    installedPluginId: z.string().min(1)
});
export type AgentSourceMemoryPluginConflict = z.infer<typeof AgentSourceMemoryPluginConflictSchema>;

export const AgentSourceMemoryPluginConflictsResponseSchema = z.object({
    conflicts: z.array(AgentSourceMemoryPluginConflictSchema)
});
export type AgentSourceMemoryPluginConflictsResponse = z.infer<typeof AgentSourceMemoryPluginConflictsResponseSchema>;

/** Schema for add manual input. */
export const AddManualInputSchema = z.object({
    displayName: z.string().trim().min(1).max(120)
});
export type AddManualInput = z.infer<typeof AddManualInputSchema>;

export const ManagedAgentSourceMessageSchema = z.object({
    messageId: z.string().min(1),
    conversationId: z.string().min(1),
    role: z.enum(["user", "assistant", "tool", "system"]),
    content: z.string().min(1),
    createdAt: z.string().datetime(),
    workspacePath: z.string().nullable().optional(),
    gitRoot: z.string().nullable().optional(),
    rawMeta: z.record(z.string(), z.unknown()).optional()
});
export type ManagedAgentSourceMessage = z.infer<typeof ManagedAgentSourceMessageSchema>;

export const ManagedAgentSourceImportInputSchema = z.object({
    mode: z.enum(["initial_subset", "incremental"]),
    messages: z.array(ManagedAgentSourceMessageSchema).max(2_000),
    dataPath: z.string().trim().min(1).optional(),
    syncBoundaryAt: z.string().datetime().nullable().optional(),
    latestSeenAt: z.string().datetime().nullable().optional(),
    final: z.boolean().default(false)
});
export type ManagedAgentSourceImportInput = z.infer<typeof ManagedAgentSourceImportInputSchema>;

export const ManagedAgentSourceImportResultSchema = z.object({
    sourceId: z.string().min(1),
    attempted: z.number().int().nonnegative(),
    written: z.number().int().nonnegative(),
    deduped: z.number().int().nonnegative(),
    failed: z.number().int().nonnegative(),
    memoryIds: z.array(z.string()),
    syncBoundaryAt: z.string().datetime().nullable(),
    errors: z.array(z.object({
        conversationId: z.string().min(1),
        reason: z.string().min(1)
    }))
});
export type ManagedAgentSourceImportResult = z.infer<typeof ManagedAgentSourceImportResultSchema>;

const ManagedAgentSyncFieldMapSchema = z.object({
    messageId: z.string().trim().min(1).optional(),
    conversationId: z.string().trim().min(1).optional(),
    role: z.string().trim().min(1),
    content: z.string().trim().min(1),
    createdAt: z.string().trim().min(1),
    workspacePath: z.string().trim().min(1).optional(),
    gitRoot: z.string().trim().min(1).optional()
});

const ManagedAgentSyncRecipeBaseSchema = z.object({
    version: z.literal(1),
    path: z.string().trim().min(1),
    wslDistro: z.string().trim().min(1).refine((value) => !/[\\/\0]/u.test(value), {
        message: "WSL distribution name must not contain path separators"
    }).optional(),
    fields: ManagedAgentSyncFieldMapSchema,
    roleMap: z.record(z.string(), z.enum(["user", "assistant", "tool", "system"])).optional(),
    timestampFormat: z.enum(["auto", "iso", "unix_seconds", "unix_milliseconds"]).default("auto")
});

export const ManagedAgentSyncRecipeSchema = z.discriminatedUnion("format", [
    ManagedAgentSyncRecipeBaseSchema.extend({
        format: z.literal("jsonl"),
        fileSuffix: z.string().min(1).optional()
    }),
    ManagedAgentSyncRecipeBaseSchema.extend({
        format: z.literal("json"),
        fileSuffix: z.string().min(1).optional(),
        recordsPath: z.string().trim().min(1).optional()
    }),
    ManagedAgentSyncRecipeBaseSchema.extend({
        format: z.literal("sqlite"),
        query: z.string().trim().min(1)
    })
]);
export type ManagedAgentSyncRecipe = z.infer<typeof ManagedAgentSyncRecipeSchema>;

export const ManagedAgentSourceUpdateInputSchema = z.object({
    dataPath: z.string().trim().min(1).optional(),
    skillInstalled: z.boolean().optional(),
    syncRecipe: ManagedAgentSyncRecipeSchema.optional()
}).refine((input) =>
    input.dataPath !== undefined ||
    input.skillInstalled !== undefined ||
    input.syncRecipe !== undefined, {
    message: "At least one managed Agent source field is required"
});
export type ManagedAgentSourceUpdateInput = z.infer<typeof ManagedAgentSourceUpdateInputSchema>;

/** Schema for agent source id params. */
export const AgentSourceIdParamsSchema = z.object({
    sourceId: z.string().min(1)
});
export type AgentSourceIdParams = z.infer<typeof AgentSourceIdParamsSchema>;

/** Schema for agent source plugin install trigger. */
export const AgentSourcePluginInstallTypeSchema = z.enum([
    "manual",
    "onboarding",
    "auto_inject",
    "conflict_replace"
]);
export type AgentSourcePluginInstallType = z.infer<typeof AgentSourcePluginInstallTypeSchema>;

/** Schema for agent source plugin action input. */
export const AgentSourcePluginActionInputSchema = z.object({
    installType: AgentSourcePluginInstallTypeSchema.optional()
});
export type AgentSourcePluginActionInput = z.infer<typeof AgentSourcePluginActionInputSchema>;

/** Schema for agent source scan mode. */
export const AgentSourceScanModeSchema = z.enum(["initial_subset", "incremental", "full"]);
export type AgentSourceScanMode = z.infer<typeof AgentSourceScanModeSchema>;

export const AgentSourceScanInputSchema = z.preprocess(
    (value) => value ?? {},
    z.object({
        sourceId: z.string().min(1).optional(),
        mode: AgentSourceScanModeSchema.optional(),
        expectedExecution: ScanControlInputSchema.shape.expectedExecution,
        expectedVersion: ScanVersionSchema.optional()
    }).transform((input) => ({
        sourceId: input.sourceId ?? "all",
        ...(input.mode ? { mode: input.mode } : {}),
        ...(input.expectedExecution ? { expectedExecution: input.expectedExecution } : {}),
        ...(input.expectedVersion ? { expectedVersion: input.expectedVersion } : {})
    }))
);
export type AgentSourceScanInput = z.infer<typeof AgentSourceScanInputSchema>;

export const OnboardingInsightReportInputSchema = z.object({
    locale: z.enum(["zh-CN", "en-US"]).optional(),
    stream: z.boolean().optional(),
    detectedAgents: z.array(z.object({
        sourceId: z.string().min(1),
        displayName: z.string().min(1),
        recentSessionCount: z.number().int().nonnegative()
    })).max(50).optional()
}).default({});
export type OnboardingInsightReportInput = z.infer<typeof OnboardingInsightReportInputSchema>;

export const OnboardingInsightDiagnosticsSchema = z.object({
    discoveredAgentCount: z.number().int().nonnegative(),
    sampledQueryCount: z.number().int().nonnegative(),
    usedLlm: z.boolean(),
    elapsedMs: z.number().int().nonnegative(),
    reportLanguage: z.enum(["zh-CN", "en-US"]).optional(),
    latestWorkspacePath: z.string().nullable().optional(),
    agents: z.array(z.object({
        sourceId: z.string().min(1),
        displayName: z.string().min(1),
        recentSessionCount: z.number().int().nonnegative(),
        queryCount: z.number().int().nonnegative(),
        latestActivityAt: z.string().datetime().nullable()
    })).default([])
});
export type OnboardingInsightDiagnostics = z.infer<typeof OnboardingInsightDiagnosticsSchema>;

export const OnboardingInsightReportResponseSchema = z.object({
    billingTurn: BillingTurnSchema.optional(),
    status: z.enum(["ready", "fallback", "skipped"]),
    reportMarkdown: z.string(),
    diagnostics: OnboardingInsightDiagnosticsSchema
});
export type OnboardingInsightReportResponse = z.infer<typeof OnboardingInsightReportResponseSchema>;

export const OnboardingInsightReportStreamEventSchema = z.discriminatedUnion("type", [
    z.object({
        type: z.literal("sampled"),
        diagnostics: OnboardingInsightDiagnosticsSchema
    }),
    z.object({
        type: z.literal("chunk"),
        delta: z.string()
    }),
    z.object({
        type: z.literal("done"),
        response: OnboardingInsightReportResponseSchema
    })
]);
export type OnboardingInsightReportStreamEvent = z.infer<typeof OnboardingInsightReportStreamEventSchema>;

/** Schema for agent source scan job response. */
export const AgentSourceScanJobResponseSchema = z.object({
    version: ScanVersionSchema.optional(),
    status: ScanLifecycleSchema.optional(),
    attemptId: z.string().min(1).optional(),
    attemptStartedAt: z.string().optional(),
    jobId: z.string().min(1)
});
export type AgentSourceScanJobResponse = z.infer<typeof AgentSourceScanJobResponseSchema>;

export const AgentSourceScanProgressPayloadSchema = z.object({
    requestedSourceId: z.string().min(1).optional(),
    mode: AgentSourceScanModeSchema.optional(),
    version: ScanVersionSchema.optional(),
    status: ScanLifecycleSchema.optional(),
    attemptId: z.string().min(1).optional(),
    attemptStartedAt: z.string().optional(),
    jobId: z.string().min(1),
    sourceId: z.string().min(1),
    phase: ScanPhaseSchema,
    pausedPhase: ScanPhaseSchema.optional(),
    current: z.number().int().nonnegative(),
    total: z.number().int().nonnegative(),
    message: z.string().optional()
});
export type AgentSourceScanProgressPayload = z.infer<typeof AgentSourceScanProgressPayloadSchema>;

export const AgentSourceScanUnavailableSchema = z.object({
    code: z.enum(["memory_scan_upgrade_required", "memory_layer_unavailable"]),
    message: z.string()
});
export type AgentSourceScanUnavailable = z.infer<typeof AgentSourceScanUnavailableSchema>;

/** Schema for scan result. */
export const ScanResultSchema = z.object({
    sourceId: z.string().min(1),
    conversationErrorCount: z.number().int().nonnegative().optional(),
    skills: z.object({
        checked: z.number().int().nonnegative(),
        imported: z.number().int().nonnegative(),
        created: z.number().int().nonnegative(),
        updated: z.number().int().nonnegative(),
        unchanged: z.number().int().nonnegative(),
        skipped: z.number().int().nonnegative(),
        format: z.number().int().nonnegative(),
        restricted: z.number().int().nonnegative(),
        unknown: z.number().int().nonnegative(),
        failed: z.number().int().nonnegative(),
        reason: z.enum(["read", "busy", "write", "history", "catalog"]).optional(),
        failures: z.object({
            read: z.number().int().nonnegative(),
            busy: z.number().int().nonnegative(),
            write: z.number().int().nonnegative(),
            history: z.number().int().nonnegative(),
            catalog: z.number().int().nonnegative()
        }).partial().optional()
    }).optional(),
    discoveredConversations: z.number().int().nonnegative(),
    emittedMessages: z.number().int().nonnegative(),
    skipped: z.number().int().nonnegative(),
    memoryIds: z.array(z.string().min(1)).optional(),
    memoryIdCount: z.number().int().nonnegative().optional(),
    errorCount: z.number().int().nonnegative().optional(),
    detailsTruncated: z.boolean().optional(),
    errors: z.array(
        z.object({
            conversationId: z.string().min(1),
            reason: z.string().min(1)
        })
    )
});
export type ScanResult = z.infer<typeof ScanResultSchema>;

/** Memory stores skill failures alongside conversation failures in the scan detail page. */
export function conversationScanErrors(result: ScanResult) {
    if (result.conversationErrorCount === 0) return [];
    return result.errors.filter(({ conversationId }) => conversationId !== "skills" && !conversationId.startsWith("skill:"));
}

export const AgentSourceScanStatusResponseSchema = z.object({
    version: ScanVersionSchema.optional(),
    status: ScanLifecycleSchema.optional(),
    unavailable: AgentSourceScanUnavailableSchema.optional(),
    active: z.boolean(),
    progress: AgentSourceScanProgressPayloadSchema.nullable(),
    execution: z.object({ jobId: z.string(), attemptId: z.string().optional(), attemptStartedAt: z.string().optional() }).optional(),
    completion: z.object({
        version: ScanVersionSchema.optional(),
        status: ScanLifecycleSchema.optional(),
        attemptId: z.string().min(1).optional(),
        attemptStartedAt: z.string().optional(),
        jobId: z.string().min(1),
        sourceId: z.string().min(1),
        succeeded: z.boolean(),
        results: z.array(ScanResultSchema).optional(),
        completedAt: z.string().datetime()
    }).nullable().optional()
});
export type AgentSourceScanStatusResponse = z.infer<typeof AgentSourceScanStatusResponseSchema>;

/** Schema for scan preferences. */
export const ScanPreferencesSchema = z.object({
    autoScanKnownAgents: z.boolean(),
    watchFileChanges: z.boolean(),
    autoInjectSkill: z.boolean()
});
export type ScanPreferences = z.infer<typeof ScanPreferencesSchema>;

/** Definition for patch scan preferences input. */
export const PatchScanPreferencesInputSchema = ScanPreferencesSchema.partial();
export type PatchScanPreferencesInput = z.infer<typeof PatchScanPreferencesInputSchema>;

/** Schema for agent source auto inject result. */
export const AgentSourceAutoInjectResultSchema = z.object({
    ok: z.literal(true),
    skipped: z.boolean(),
    reason: z.string().optional(),
    installed: z.array(z.string().min(1)).default([]),
    failed: z.array(z.object({
        sourceId: z.string().min(1),
        reason: z.string().min(1)
    })).default([])
});
export type AgentSourceAutoInjectResult = z.infer<typeof AgentSourceAutoInjectResultSchema>;

/** Schema for ok response. */
export const OkResponseSchema = z.object({
    ok: z.literal(true)
});
export type OkResponse = z.infer<typeof OkResponseSchema>;

/** Schema for paged persisted scan details. */
export const ScanResultPageSchema = z.object({
    attemptId: z.string().optional(),
    items: z.array(z.object({
        sourceId: z.string().min(1),
        conversationId: z.string().min(1),
        memoryId: z.string().min(1).optional(),
        error: z.string().min(1).optional()
    })),
    nextCursor: z.string().nullable()
});
export type ScanResultPage = z.infer<typeof ScanResultPageSchema>;

/** Schema for legal agreement locale urls. */
export const LegalAgreementLocaleUrlsSchema = z.object({
    "zh-CN": z.string().url(),
    "en-US": z.string().url()
});
export type LegalAgreementLocaleUrls = z.infer<typeof LegalAgreementLocaleUrlsSchema>;

/** Schema for legal agreement urls. */
export const LegalAgreementUrlsSchema = z.object({
    terms: LegalAgreementLocaleUrlsSchema,
    data: LegalAgreementLocaleUrlsSchema
});
export type LegalAgreementUrls = z.infer<typeof LegalAgreementUrlsSchema>;

/** Schema for promotion flags. */
export const PromotionInvitationSchema = z.object({
    enabled: z.boolean(),
    inviterRewardTokens: z.number().int().nonnegative(),
    inviteeRewardTokens: z.number().int().nonnegative(),
    dailySuccessLimit: z.number().int().positive()
});
export type PromotionInvitation = z.infer<typeof PromotionInvitationSchema>;

export const PromotionFlagsSchema = z.object({
    loginBanner: z.boolean(),
    improvementGift: z.boolean(),
    improvementGiftRewardTokens: z.number().int().nonnegative().default(0),
    improvementGiftRewardCredits: z.string().regex(/^\d+\.\d{2}$/).nullable().optional(),
    improvementGiftValidDays: z.number().int().positive().nullable().optional(),
    applyMore: z.boolean(),
    agentChatTokenTotal: z.number().int().nonnegative(),
    invitation: PromotionInvitationSchema.optional()
});
export type PromotionFlags = z.infer<typeof PromotionFlagsSchema>;

export const LotteryStatusSchema = z.object({
    shouldShow: z.boolean(),
    startAt: z.number().int().nonnegative(),
    endAt: z.number().int().nonnegative(),
    serverNow: z.number().int().nonnegative(),
    landingUrl: z.string().url()
}).refine((status) => status.endAt > status.startAt, {
    message: "Lottery endAt must be later than startAt",
    path: ["endAt"]
});
export type LotteryStatus = z.infer<typeof LotteryStatusSchema>;

export const LotteryRewardSchema = z.discriminatedUnion("hasReward", [
    z.object({
        hasReward: z.literal(false)
    }),
    z.object({
        hasReward: z.literal(true),
        drawId: z.string().min(1).optional(),
        tokenAmount: z.number().int().positive()
    })
]);
export type LotteryReward = z.infer<typeof LotteryRewardSchema>;

export const LotteryRewardAckInputSchema = z.object({
    drawId: z.string().min(1).optional()
});
export type LotteryRewardAckInput = z.infer<typeof LotteryRewardAckInputSchema>;

/** Already-granted task Token benefit awaiting acknowledgement. */
export const TaskTokenGiftNoticeSchema = z.discriminatedUnion("hasGift", [
    z.object({ hasGift: z.literal(false), audience: z.enum(["new", "existing"]).optional() }),
    z.object({
        hasGift: z.literal(true),
        grantId: z.string().min(1),
        audience: z.enum(["new", "existing"]),
        tokenAmount: z.number().int().positive(),
        totalTokens: z.number().int().nonnegative()
    })
]);
export type TaskTokenGiftNotice = z.infer<typeof TaskTokenGiftNoticeSchema>;

export const TaskTokenGiftAckInputSchema = z.object({ grantId: z.string().min(1) });
export type TaskTokenGiftAckInput = z.infer<typeof TaskTokenGiftAckInputSchema>;

export const AppBootstrapResponseSchema = z.object({
    app: AppSettingsDtoSchema,
    onboarding: OnboardingStateDtoSchema,
    privacy: PrivacySettingsDtoSchema,
    scanPreferences: ScanPreferencesSchema.default({
        autoScanKnownAgents: true,
        watchFileChanges: true,
        autoInjectSkill: false
    }),
    tokenUsage: TokenUsageDtoSchema,
    health: z.object({
        localApi: z.literal("ok"),
        memory: HealthStatusSchema.or(z.literal("checking")),
        cloud: HealthStatusSchema
    }),
    // Legal.
    legal: LegalAgreementUrlsSchema.optional(),
    desktopContent: DesktopContentSchema.optional(),
    // Src module.
    // Promotions.
    promotions: PromotionFlagsSchema.optional(),
    lotteryStatus: LotteryStatusSchema.optional()
});
export type AppBootstrapResponse = z.infer<typeof AppBootstrapResponseSchema>;

/** Definition for patch app settings input. */
export const PatchAppSettingsInputSchema = z
    .object({
        userMode: UserModeSchema,
        language: LanguageSchema,
        theme: ThemeSchema,
        autoUpdateEnabled: z.boolean(),
        defaultLaunchMode: DefaultLaunchModeSchema,
        taskDoneNotificationEnabled: z.boolean(),
        notificationSoundEnabled: z.boolean(),
        menuBarIconEnabled: z.boolean(),
        stopMemoryServiceOnExit: z.boolean(),
        memoryByokDailyLimitM: z.number().int().min(0).max(99_999),
        memoryByokTotalLimitM: z.number().int().min(0).max(99_999)
    })
    .partial();
export type PatchAppSettingsInput = z.infer<typeof PatchAppSettingsInputSchema>;

/** Definition for patch privacy input. */
export const PatchPrivacyInputSchema = PrivacySettingsDtoSchema.partial();
export type PatchPrivacyInput = z.infer<typeof PatchPrivacyInputSchema>;

/** Definition for patch onboarding input. */
export const PatchOnboardingInputSchema = OnboardingStateDtoSchema.partial();
export type PatchOnboardingInput = z.infer<typeof PatchOnboardingInputSchema>;

/** Schema for set improvement program input. */
export const SetImprovementProgramInputSchema = z.object({
    improvementProgram: ImprovementProgramSchema
});
export type SetImprovementProgramInput = z.infer<typeof SetImprovementProgramInputSchema>;

/** Schema for set improvement program response. */
export const SetImprovementProgramResponseSchema = z.object({
    onboarding: OnboardingStateDtoSchema,
    privacy: PrivacySettingsDtoSchema,
    tokenUsage: TokenUsageDtoSchema
});
export type SetImprovementProgramResponse = z.infer<typeof SetImprovementProgramResponseSchema>;

export const ModelProviderSchema = z.enum([
    "openai_compatible",
    "anthropic",
    "google",
    "deepseek",
    "zhipu",
    "qwen",
    "kimi",
    "minimax",
    "baidu",
    "doubao",
    "stepfun",
    "xiaomi"
]);
export type ModelProvider = z.infer<typeof ModelProviderSchema>;

/** Connection tests accept the catalog provider custom. Role model config stays on ModelProviderSchema. */
export const ModelConfigTestProviderSchema = z.union([
    ModelProviderSchema,
    z.literal("custom")
]);
export type ModelConfigTestProvider = z.infer<typeof ModelConfigTestProviderSchema>;

export const CatalogProviderIdSchema = z.enum([
    "openai",
    "anthropic",
    "gemini",
    "deepseek",
    "zhipu",
    "dashscope",
    "moonshot",
    "minimax",
    "qianfan",
    "volcengine",
    "stepfun",
    "xiaomi_mimo",
    "memmy_account",
    "bedrock",
    "custom"
]);
export type CatalogProviderId = z.infer<typeof CatalogProviderIdSchema>;

const CATALOG_PROVIDER_ALIASES: Readonly<Record<string, CatalogProviderId>> = {
    openai_compatible: "openai",
    google: "gemini",
    qwen: "dashscope",
    kimi: "moonshot",
    baidu: "qianfan",
    doubao: "volcengine",
    xiaomi: "xiaomi_mimo"
};

export function canonicalCatalogProviderId(value: string): CatalogProviderId | null {
    const normalized = value.trim().toLowerCase();
    const canonical = CATALOG_PROVIDER_ALIASES[normalized] ?? normalized;
    return CatalogProviderIdSchema.safeParse(canonical).data ?? null;
}

export const ModelCapabilitySchema = z.enum([
    "agent",
    "memory_summary",
    "memory_evolution",
    "embedding",
    "asr",
    "image_generation"
]);
export type ModelCapability = z.infer<typeof ModelCapabilitySchema>;

export const ModelSourceSchema = z.enum(["account", "byok"]);
export type ModelSource = z.infer<typeof ModelSourceSchema>;

export const ModelEndpointProtocolSchema = z.enum([
    "openai-chat-completions",
    "openai-responses",
    "anthropic-messages",
    "gemini-generate-content",
    "openai-embeddings",
    "dashscope-input-audio-chat",
    "openai-images",
    "dashscope-multimodal-generation",
    "memmy-account",
    "bedrock-converse"
]);
export type ModelEndpointProtocol = z.infer<typeof ModelEndpointProtocolSchema>;

export const EmbeddingModeSchema = z.enum(["cloud", "local", "custom"]);
export type EmbeddingMode = z.infer<typeof EmbeddingModeSchema>;

export const AgentApiTypeSchema = z.enum(["auto", "chatCompletions", "responses"]);
export type AgentApiType = z.infer<typeof AgentApiTypeSchema>;

export const ModelConfigTestCapabilitySchema = z.enum(["chat", "embedding", "asr", "image"]);
export type ModelConfigTestCapability = z.infer<typeof ModelConfigTestCapabilitySchema>;

/** Schema for model config test secret target. */
export const ModelConfigTestSecretTargetSchema = z.enum(["primary", "memory", "skill", "embedding", "asr", "image"]);
export type ModelConfigTestSecretTarget = z.infer<typeof ModelConfigTestSecretTargetSchema>;

export const ASR_PROVIDER = "aliyun" as const;
export const QWEN_ASR_MODEL_ID = "qwen3-asr-flash" as const;
export const ASR_DEFAULT_BASE_URL = "https://dashscope.aliyuncs.com/compatible-mode/v1" as const;

export const AsrProviderSchema = z.literal(ASR_PROVIDER);
export type AsrProvider = z.infer<typeof AsrProviderSchema>;

export const AsrModelIdSchema = z.literal(QWEN_ASR_MODEL_ID);
export type AsrModelId = z.infer<typeof AsrModelIdSchema>;

/** Schema for asr model config input. */
export const AsrModelConfigInputSchema = z.object({
    provider: AsrProviderSchema,
    baseUrl: z.string().url(),
    modelId: AsrModelIdSchema,
    apiKey: z.string().min(1).optional()
});
export type AsrModelConfigInput = z.infer<typeof AsrModelConfigInputSchema>;

/** Definition for image gen providers. */
export const IMAGE_GEN_PROVIDERS = [
    "openai_compatible",
    "google",
    "zhipu",
    "qwen",
    "minimax",
    "baidu",
    "doubao"
] as const;

export const ImageGenProviderSchema = z.enum(IMAGE_GEN_PROVIDERS);
export type ImageGenProvider = z.infer<typeof ImageGenProviderSchema>;

/** Schema for image gen model config input. */
export const ImageGenModelConfigInputSchema = z.object({
    provider: ImageGenProviderSchema,
    baseUrl: z.string().url(),
    modelId: z.string().min(1),
    apiKey: z.string().min(1).optional()
});
export type ImageGenModelConfigInput = z.infer<typeof ImageGenModelConfigInputSchema>;


/** Schema for local embedding config input. */
export const CloudEmbeddingConfigInputSchema = z.object({
    mode: z.literal("cloud")
});

export const LocalEmbeddingConfigInputSchema = z.object({
    mode: z.literal("local")
});

export const CustomEmbeddingConfigInputSchema = z.object({
    mode: z.literal("custom"),
    custom: z.object({
        baseUrl: z.string().url(),
        modelId: z.string().min(1),
        apiKey: z.string().min(1).optional()
    })
});

export const EmbeddingConfigInputSchema = z.discriminatedUnion("mode", [
    CloudEmbeddingConfigInputSchema,
    LocalEmbeddingConfigInputSchema,
    CustomEmbeddingConfigInputSchema
]);
export type EmbeddingConfigInput = z.infer<typeof EmbeddingConfigInputSchema>;

/** Schema for role model config input. */
export const RoleModelConfigInputSchema = z.object({
    provider: ModelProviderSchema,
    baseUrl: z.string().url(),
    modelId: z.string().min(1),
    apiKey: z.string().min(1).optional()
});
export type RoleModelConfigInput = z.infer<typeof RoleModelConfigInputSchema>;

export const MemoryRoleInputSchema = z.object({
    mode: z.enum(["follow", "fixed"]),
    fixed: RoleModelConfigInputSchema.optional()
}).superRefine((input, context) => {
    if (input.mode === "fixed" && !input.fixed) {
        context.addIssue({
            code: "custom",
            path: ["fixed"],
            message: "fixed model configuration is required"
        });
    }
});
export type MemoryRoleInput = z.infer<typeof MemoryRoleInputSchema>;

/** Schema for memmy memory model config input. */
export const MemmyMemoryModelConfigInputSchema = z.object({
    summary: MemoryRoleInputSchema,
    evolution: MemoryRoleInputSchema
});
export type MemmyMemoryModelConfigInput = z.infer<typeof MemmyMemoryModelConfigInputSchema>;

export const CatalogEndpointInputSchema = z.object({
    endpointId: z.string().trim().min(1),
    apiBase: z.string().url(),
    protocol: ModelEndpointProtocolSchema,
    inheritProviderDefaults: z.boolean().optional(),
    apiKey: z.string().optional(),
    extraHeaders: z.record(z.string(), z.string()).optional(),
    extraBody: z.record(z.string(), z.unknown()).optional(),
    region: z.string().trim().min(1).optional()
});
export type CatalogEndpointInput = z.infer<typeof CatalogEndpointInputSchema>;

export const MODEL_NAME_MAX_LENGTH = 128;

export const ModelInputModalitySchema = z.enum(["text", "image", "video"]);
export type ModelInputModality = z.infer<typeof ModelInputModalitySchema>;

export const TextModelItemInputSchema = z.object({
    presetId: z.string().trim().min(1).optional(),
    endpointId: z.string().trim().min(1),
    model: z.string().trim().min(1).max(MODEL_NAME_MAX_LENGTH),
    source: ModelSourceSchema,
    ownerAccountId: z.string().trim().min(1).optional(),
    capabilities: z.array(ModelCapabilitySchema).min(1),
    thinking: ModelThinkingConfigSchema.optional(),
    custom: z.boolean().optional(),
    inputModalities: z.array(ModelInputModalitySchema).optional()
});
export type TextModelItemInput = z.infer<typeof TextModelItemInputSchema>;

export const TextModelProviderInputSchema = z.object({
    provider: CatalogProviderIdSchema,
    apiKey: z.string().optional(),
    extraHeaders: z.record(z.string(), z.string()).optional(),
    extraBody: z.record(z.string(), z.unknown()).optional(),
    ownerAccountId: z.string().trim().min(1).optional(),
    endpoints: z.array(CatalogEndpointInputSchema).min(1),
    models: z.array(TextModelItemInputSchema).min(1)
});
export type TextModelProviderInput = z.infer<typeof TextModelProviderInputSchema>;

export const AgentModelAssignmentSchema = z.object({
    candidates: z.array(z.string().trim().min(1)),
    default: z.string().trim().min(1).nullable()
});
export type AgentModelAssignment = z.infer<typeof AgentModelAssignmentSchema>;

export const ModelAssignmentSchema = z.object({
    ownerAccountId: z.string().trim().min(1).optional(),
    agent: AgentModelAssignmentSchema,
    memorySummary: z.string().trim().min(1).nullable(),
    memoryEvolution: z.string().trim().min(1).nullable(),
    embedding: z.string().trim().min(1).nullable(),
    asr: z.string().trim().min(1).nullable(),
    imageGeneration: z.string().trim().min(1).nullable()
});
export type ModelAssignment = z.infer<typeof ModelAssignmentSchema>;

export const ModelAssignmentsSchema = z.object({
    byok: ModelAssignmentSchema.omit({ ownerAccountId: true }),
    account: ModelAssignmentSchema
});
export type ModelAssignments = z.infer<typeof ModelAssignmentsSchema>;

/** Schema for model config input. */
export const ModelConfigInputSchema = z.object({
    configRevision: z.string().min(1),
    providers: z.array(TextModelProviderInputSchema),
    modelAssignments: ModelAssignmentsSchema
});
export type ModelConfigInput = z.infer<typeof ModelConfigInputSchema>;

/** Definition for model config test input. */
export const ModelConfigTestInputSchema = z.object({
    provider: ModelConfigTestProviderSchema,
    endpointId: z.string().trim().min(1),
    protocol: ModelEndpointProtocolSchema,
    inheritProviderDefaults: z.boolean().optional(),
    apiBase: z.string().url(),
    modelId: z.string().min(1),
    apiKey: z.string().min(1).optional(),
    capability: ModelConfigTestCapabilitySchema.optional(),
    secretTarget: ModelConfigTestSecretTargetSchema.optional(),
    region: z.string().trim().min(1).optional()
});
export type ModelConfigTestInput = z.infer<typeof ModelConfigTestInputSchema>;

/** Schema for model config test result. */
export const ModelConfigTestResultSchema = z.object({
    ok: z.boolean(),
    message: z.string().min(1),
    checkedAt: z.string().datetime(),
    modelListed: z.boolean().optional()
});
export type ModelConfigTestResult = z.infer<typeof ModelConfigTestResultSchema>;

/** Schema for local embedding config view. */
export const CloudEmbeddingConfigViewSchema = z.object({
    mode: z.literal("cloud"),
    custom: z.object({
        baseUrl: z.string().url(),
        modelId: z.string().min(1),
        hasApiKey: z.boolean(),
        apiKeyMasked: z.string(),
        apiKey: z.string().default("")
    }).nullable()
});

export const LocalEmbeddingConfigViewSchema = z.object({
    mode: z.literal("local"),
    custom: z.object({
        baseUrl: z.string().url(),
        modelId: z.string().min(1),
        hasApiKey: z.boolean(),
        apiKeyMasked: z.string(),
        apiKey: z.string().default("")
    }).nullable()
});

export const CustomEmbeddingConfigViewSchema = z.object({
    mode: z.literal("custom"),
    custom: z.object({
        baseUrl: z.string().url(),
        modelId: z.string().min(1),
        hasApiKey: z.boolean(),
        apiKeyMasked: z.string(),
        apiKey: z.string().default("")
    })
});

export const EmbeddingConfigViewSchema = z.discriminatedUnion("mode", [
    CloudEmbeddingConfigViewSchema,
    LocalEmbeddingConfigViewSchema,
    CustomEmbeddingConfigViewSchema
]);
export type EmbeddingConfigView = z.infer<typeof EmbeddingConfigViewSchema>;

/** Schema for role model config view. */
export const RoleModelConfigViewSchema = z.object({
    provider: ModelProviderSchema,
    baseUrl: z.string().url(),
    modelId: z.string(),
    hasApiKey: z.boolean(),
    apiKeyMasked: z.string(),
    apiKey: z.string().default("")
});
export type RoleModelConfigView = z.infer<typeof RoleModelConfigViewSchema>;

export const MemoryRoleViewSchema = z.object({
    mode: z.enum(["follow", "fixed"]),
    fixed: RoleModelConfigViewSchema.nullable()
});
export type MemoryRoleView = z.infer<typeof MemoryRoleViewSchema>;

/** Schema for memmy memory model config view. */
export const MemmyMemoryModelConfigViewSchema = z.object({
    summary: MemoryRoleViewSchema,
    evolution: MemoryRoleViewSchema
});
export type MemmyMemoryModelConfigView = z.infer<typeof MemmyMemoryModelConfigViewSchema>;

/** Schema for asr model config view. */
export const AsrModelConfigViewSchema = z.object({
    provider: AsrProviderSchema,
    baseUrl: z.string().url(),
    modelId: AsrModelIdSchema,
    hasApiKey: z.boolean(),
    apiKeyMasked: z.string(),
    apiKey: z.string().default("")
});
export type AsrModelConfigView = z.infer<typeof AsrModelConfigViewSchema>;

/** Schema for image gen model config view. */
export const ImageGenModelConfigViewSchema = z.object({
    provider: ImageGenProviderSchema,
    baseUrl: z.string().url(),
    modelId: z.string().min(1),
    hasApiKey: z.boolean(),
    apiKeyMasked: z.string(),
    apiKey: z.string().default("")
});
export type ImageGenModelConfigView = z.infer<typeof ImageGenModelConfigViewSchema>;

export const CatalogEndpointViewSchema = z.object({
    endpointId: z.string().min(1),
    apiBase: z.string().url(),
    protocol: ModelEndpointProtocolSchema,
    inheritProviderDefaults: z.boolean().optional(),
    hasApiKey: z.boolean(),
    apiKeyMasked: z.string(),
    apiKey: z.string().default(""),
    region: z.string().min(1).optional()
});
export type CatalogEndpointView = z.infer<typeof CatalogEndpointViewSchema>;

export const TextModelItemViewSchema = z.object({
    presetId: z.string().min(1),
    provider: CatalogProviderIdSchema,
    endpointId: z.string().min(1),
    protocol: ModelEndpointProtocolSchema,
    model: z.string().min(1),
    source: ModelSourceSchema,
    ownerAccountId: z.string().min(1).optional(),
    capabilities: z.array(ModelCapabilitySchema).min(1),
    available: z.boolean(),
    thinking: ModelThinkingConfigSchema.optional(),
    custom: z.boolean().optional(),
    inputModalities: z.array(ModelInputModalitySchema).optional()
});
export type TextModelItemView = z.infer<typeof TextModelItemViewSchema>;

export const TextModelProviderViewSchema = z.object({
    provider: CatalogProviderIdSchema,
    configured: z.boolean(),
    hasApiKey: z.boolean(),
    apiKeyMasked: z.string(),
    apiKey: z.string().default(""),
    ownerAccountId: z.string().min(1).optional(),
    endpoints: z.array(CatalogEndpointViewSchema),
    accountManaged: z.boolean(),
    editable: z.boolean(),
    models: z.array(TextModelItemViewSchema)
});
export type TextModelProviderView = z.infer<typeof TextModelProviderViewSchema>;

export const EffectiveModelCandidatesSchema = z.object({
    byok: z.array(TextModelItemViewSchema),
    account: z.array(TextModelItemViewSchema)
});
export type EffectiveModelCandidates = z.infer<typeof EffectiveModelCandidatesSchema>;

/** Runtime ownership switches stored under ~/.memmy/config.yaml#memmyMemory. */
export const MemoryRuntimeModelSettingsSchema = z.object({
    roleRouting: z.object({
        summary: z.enum(["follow", "fixed"]),
        evolution: z.enum(["follow", "fixed"])
    }),
    embeddingMode: z.enum(["cloud", "local", "custom"])
});
export type MemoryRuntimeModelSettings = z.infer<typeof MemoryRuntimeModelSettingsSchema>;

/** Schema for model config view. */
export const ModelConfigViewSchema = z.object({
    /** Write-response-only aliases, resolved by the server using real credentials. */
    endpointAliases: z.record(z.string(), z.record(z.string(), z.string())).optional(),
    configRevision: z.string().min(1),
    providers: z.array(TextModelProviderViewSchema),
    modelAssignments: ModelAssignmentsSchema,
    memorySettings: MemoryRuntimeModelSettingsSchema.optional(),
    effectiveCandidates: EffectiveModelCandidatesSchema,
    configured: z.boolean(),
    updatedAt: z.string().datetime()
});
export type ModelConfigView = z.infer<typeof ModelConfigViewSchema>;

/** Schema for asr transcription input. */
/**
 * Largest audio payload a single transcription may carry, in decoded bytes.
 *
 * The upstream file-transcription API caps one inline audio item at 20 MiB of
 * base64, which leaves roughly this much actual audio. An hours-long interview
 * therefore has to be recorded at a bitrate that fits, because splitting it
 * restarts speaker numbering and destroys the diarization.
 */
export const ASR_MAX_AUDIO_BYTES = 15 * 1024 * 1024;

/** Base64 inflates by 4/3; the route needs headroom for that plus the JSON envelope. */
export const ASR_MAX_REQUEST_BYTES = Math.ceil(ASR_MAX_AUDIO_BYTES * 4 / 3) + 64 * 1024;

/** Opaque platform realtime session, valid for three hours and released after capture. */
export const AsrSessionHandleSchema = z.object({ sessionId: z.string().uuid() });
/** BYOK keeps the existing HTTP path without creating a realtime session. */
export const AsrSessionSchema = z.discriminatedUnion("transport", [
    AsrSessionHandleSchema.extend({ transport: z.literal("websocket") }),
    z.object({ transport: z.literal("http"), sessionId: z.undefined().optional() })
]);
export type AsrSession = z.infer<typeof AsrSessionSchema>;

export const AsrTranscriptionInputSchema = z.object({
    /** Present only for the HTTP fallback of a prepared platform realtime input. */
    sessionId: z.string().uuid().optional(),
    audioBase64: z.string().min(1).max(Math.ceil(ASR_MAX_AUDIO_BYTES * 4 / 3)),
    mimeType: z.string().min(1),
    durationMs: z.number().int().nonnegative().optional(),
    /** Requests speaker separation. Honoured only by upstream models that support it. */
    diarization: z.boolean().optional()
});
export type AsrTranscriptionInput = z.infer<typeof AsrTranscriptionInputSchema>;

/**
 * One diarized utterance.
 *
 * `speakerId` is scoped to a single transcription: the same index in two
 * transcriptions does not denote the same person.
 */
export const AsrTranscriptSegmentSchema = z.object({
    text: z.string(),
    speakerId: z.number().int().nonnegative().optional(),
    startMs: z.number().int().nonnegative().optional(),
    endMs: z.number().int().nonnegative().optional()
});
export type AsrTranscriptSegment = z.infer<typeof AsrTranscriptSegmentSchema>;

/** Schema for asr transcription response. */
export const AsrTranscriptionResponseSchema = z.object({
    creditSettlement: z.object({ userId: z.string(), callId: z.string(), accountVersion: z.number().int().nonnegative() }).optional(),
    text: z.string(),
    modelId: z.string().trim().min(1),
    provider: CatalogProviderIdSchema,
    source: z.enum(["account", "byok"]),
    transcribedAt: z.string().datetime(),
    /** Present only when diarization was requested and the upstream model returned it. */
    segments: z.array(AsrTranscriptSegmentSchema).optional()
});
export type AsrTranscriptionResponse = z.infer<typeof AsrTranscriptionResponseSchema>;

/**
 * Events on the live ASR stream (`/api/asr/stream`).
 *
 * The renderer pushes raw 16 kHz mono PCM as binary frames and receives these
 * JSON text frames back. `partial` is a provisional reading of the sentence
 * being spoken; a later frame with the same `sentenceId` replaces it, and
 * `sentence` is the final text for that id. Speaker attribution is never
 * present here: voice input uses the realtime text; recording workflows may
 * request a separate diarized transcription of the finished recording.
 */
export const AsrStreamEventSchema = z.discriminatedUnion("type", [
    z.object({
        type: z.enum(["partial", "sentence"]),
        sentenceId: z.number().int().nonnegative(),
        text: z.string(),
        beginMs: z.number().int().nonnegative(),
        endMs: z.number().int().nonnegative().optional()
    }),
    z.object({ type: z.literal("ready") }),
    z.object({ type: z.literal("finished") }),
    z.object({ type: z.literal("error"), message: z.string(), code: ApiErrorCodeSchema.optional().catch(undefined) })
]);
export type AsrStreamEvent = z.infer<typeof AsrStreamEventSchema>;

/** Control frames the renderer sends on the live ASR stream. */
export const AsrStreamControlSchema = z.discriminatedUnion("type", [
    z.object({ type: z.literal("start"), sampleRate: z.number().int().positive().optional() }),
    z.object({ type: z.literal("finish") })
]);
export type AsrStreamControl = z.infer<typeof AsrStreamControlSchema>;

export const AccountChannelSchema = z.enum(["email", "phone"]);
export type AccountChannel = z.infer<typeof AccountChannelSchema>;

/**
 * Map the desktop language setting onto a language Memory can write in.
 * `system` follows the package channel: phone/CN defaults to Chinese, email/intl to English.
 */
export function resolveMemoryLanguage(
  language: string | undefined,
  accountChannel?: AccountChannel | string
): string {
  return normalizeOutputLanguage(language) ?? (accountChannel === "email" ? "en-US" : "zh-CN");
}

export const AccountLocaleSchema = z.enum(["zh", "en"]);
export type AccountLocale = z.infer<typeof AccountLocaleSchema>;

/** Third-party sign-in providers supported by the international desktop package. */
export const SocialLoginProviderSchema = z.enum(["google", "github"]);
export type SocialLoginProvider = z.infer<typeof SocialLoginProviderSchema>;

/** Definition for send code input. */
export const SendCodeInputSchema = z
    .object({
        channel: AccountChannelSchema,
        email: z.string().email().optional(),
        phoneNumber: z.string().min(3).optional(),
        locale: AccountLocaleSchema
    })
    .refine((input) => (
        input.channel === "email"
            ? Boolean(input.email) && !input.phoneNumber
            : Boolean(input.phoneNumber) && !input.email
    ), {
        message: "channel requires matching email or phoneNumber"
    });
export type SendCodeInput = z.infer<typeof SendCodeInputSchema>;

/** Schema for send code response. */
export const SendCodeResponseSchema = z.object({
    ok: z.literal(true),
    resendAfterSec: z.number().int().nonnegative()
});
export type SendCodeResponse = z.infer<typeof SendCodeResponseSchema>;

/** Definition for verify code input. */
export const VerifyCodeInputSchema = z
    .object({
        channel: AccountChannelSchema,
        email: z.string().email().optional(),
        phoneNumber: z.string().min(3).optional(),
        verificationCode: z.string().min(1),
        loginSource: z.literal("Memmy"),
        invitationCode: z.string().trim().max(12).optional()
    })
    .refine((input) => (
        input.channel === "email"
            ? Boolean(input.email) && !input.phoneNumber
            : Boolean(input.phoneNumber) && !input.email
    ), {
        message: "channel requires matching email or phoneNumber"
    });
export type VerifyCodeInput = z.infer<typeof VerifyCodeInputSchema>;

/** Schema for update account profile input. */
export const UpdateAccountProfileInputSchema = z.object({
    nickname: z.string().min(1)
});
export type UpdateAccountProfileInput = z.infer<typeof UpdateAccountProfileInputSchema>;

/** Lightweight credit state; optional while older cloud login responses remain supported. */
export const CreditAccountStateSchema = z.object({
    currentPlan: z.enum(["FREE", "PRO"]).optional(),
    creditAccountInitialized: z.boolean().optional(),
    creditAccountVersion: z.number().int().nonnegative().optional()
});
export type CreditAccountState = z.infer<typeof CreditAccountStateSchema>;

/** Schema for account profile view. */
export const AccountProfileViewSchema = z.object({
    ...CreditAccountStateSchema.shape,
    userId: z.string().min(1),
    email: z.string().email().nullable(),
    phoneNumber: z.string().min(3).nullable(),
    nickname: z.string().min(1),
    hasCloudNickname: z.boolean().optional(),
    avatarUrl: z.string().nullable(),
    planType: z.string().nullable(),
    hasFinishedGuide: z.boolean().nullable(),
    region: z.string().nullable(),
    registeredAt: z.string().datetime().nullable()
});
export type AccountProfileView = z.infer<typeof AccountProfileViewSchema>;

/** Schema for account session view. */
export const AccountSessionViewSchema = z.discriminatedUnion("authenticated", [
    z.object({
        authenticated: z.literal(false)
    }),
    z.object({
        authenticated: z.literal(true),
        isNewUser: z.boolean(),
        profile: AccountProfileViewSchema
    })
]);
export type AccountSessionView = z.infer<typeof AccountSessionViewSchema>;

/** One-time invitation outcome returned only by account login. */
export const InvitationResultSchema = z.discriminatedUnion("status", [
    z.object({
        status: z.literal("success"),
        inviteeRewardTokens: z.number().int().nonnegative(),
        inviteeRewardCredits: z.string().regex(/^\d+\.\d{2}$/).optional()
    }),
    z.object({
        status: z.enum(["not_provided", "invalid", "not_new_user", "pending"])
    })
]);
export type InvitationResult = z.infer<typeof InvitationResultSchema>;

/** Login result kept separate from the persisted account session. */
export const AccountLoginResultViewSchema = z.object({
    session: AccountSessionViewSchema,
    invitationResult: InvitationResultSchema
});
export type AccountLoginResultView = z.infer<typeof AccountLoginResultViewSchema>;

/** Starts a browser-based social-login flow. */
export const StartSocialLoginInputSchema = z.object({
    provider: SocialLoginProviderSchema,
    locale: AccountLocaleSchema,
    loginSource: z.literal("Memmy"),
    invitationCode: z.string().trim().max(12).optional()
});
export type StartSocialLoginInput = z.infer<typeof StartSocialLoginInputSchema>;

/** Identifies a flow; the credential pair is retained for older cloud servers. */
export const SocialLoginStatusInputSchema = z.union([
    z.object({ state: z.string().min(1).max(385) }),
    z.object({ flowId: z.string().min(16), pollToken: z.string().min(32) })
]);
export type SocialLoginStatusInput = z.infer<typeof SocialLoginStatusInputSchema>;

/** Opaque credentials and timing returned when starting social login. */
export const StartSocialLoginResponseSchema = SocialLoginStatusInputSchema.and(z.object({
    authorizationUrl: z.string().url(),
    expiresInSec: z.number().int().positive().max(1800),
    pollIntervalSec: z.number().int().positive().max(30)
}));
export type StartSocialLoginResponse = z.infer<typeof StartSocialLoginResponseSchema>;

/** Current state of a browser-based social-login flow. */
export const SocialLoginStatusResponseSchema = z.discriminatedUnion("status", [
    z.object({ status: z.literal("pending") }),
    z.object({
        status: z.literal("completed"),
        result: AccountLoginResultViewSchema
    }),
    z.object({
        status: z.literal("failed"),
        code: z.string().min(1).optional(),
        message: z.string().min(1)
    }),
    z.object({ status: z.literal("expired") })
]);
export type SocialLoginStatusResponse = z.infer<typeof SocialLoginStatusResponseSchema>;

/** Current account invitation code and today's reserved-slot summary. */
export const AccountInvitationViewSchema = z.object({
    enabled: z.boolean(),
    invitationCode: z.string().regex(/^MEMMY-[A-Za-z0-9]{6}$/).nullable(),
    usedInviteSlotsToday: z.number().int().nonnegative(),
    dailySuccessLimit: z.number().int().nonnegative(),
    remainingInvitesToday: z.number().int().nonnegative(),
    dailyLimitReached: z.boolean()
});
export type AccountInvitationView = z.infer<typeof AccountInvitationViewSchema>;

/** Schema for avatar option. */
export const AvatarOptionSchema = z.object({
    id: z.string().min(1),
    displayName: z.string().min(1),
    assetKey: z.string().min(1),
    kind: z.enum(["image", "video"])
});
export type AvatarOption = z.infer<typeof AvatarOptionSchema>;

/** Schema for set avatar input. */
export const SetAvatarInputSchema = z.object({
    avatarId: z.string().min(1)
});
export type SetAvatarInput = z.infer<typeof SetAvatarInputSchema>;

/** Schema for set skin input. */
export const SetSkinInputSchema = z.object({
    skinId: z.string().min(1)
});
export type SetSkinInput = z.infer<typeof SetSkinInputSchema>;

/** Schema for export local data input. */
export const ExportLocalDataInputSchema = z.object({
    targetPath: z.string().min(1).optional()
});
export type ExportLocalDataInput = z.infer<typeof ExportLocalDataInputSchema>;

/** Schema for local data export response. */
export const LocalDataExportResponseSchema = z.object({
    exportPath: z.string().min(1),
    bytes: z.number().int().nonnegative()
});
export type LocalDataExportResponse = z.infer<typeof LocalDataExportResponseSchema>;

/** Schema for local data reveal response. */
export const LocalDataRevealResponseSchema = z.object({
    ok: z.literal(true),
    dataPath: z.string().min(1)
});
export type LocalDataRevealResponse = z.infer<typeof LocalDataRevealResponseSchema>;

/** Schema for clear local data input. */
export const ClearLocalDataInputSchema = z.object({
    confirm: z.literal(true)
});
export type ClearLocalDataInput = z.infer<typeof ClearLocalDataInputSchema>;

/** Schema for local data clear response. */
export const LocalDataClearResponseSchema = z.object({
    ok: z.literal(true),
    clearedAt: z.string().datetime()
});
export type LocalDataClearResponse = z.infer<typeof LocalDataClearResponseSchema>;

/** Schema for integration category. */
export const IntegrationCategorySchema = z.enum(["Chat", "Productivity", "Tools & Automation", "Social", "Platform"]);
export type IntegrationCategory = z.infer<typeof IntegrationCategorySchema>;

/** Schema for integration status. */
export const IntegrationStatusSchema = z.enum(["not_configured", "requesting_url", "awaiting_browser_auth", "connected", "error"]);
export type IntegrationStatus = z.infer<typeof IntegrationStatusSchema>;

/** Schema for integration auth kind. */
export const IntegrationAuthKindSchema = z.enum(["oauth", "apiKey", "qrCode", "none"]);
export type IntegrationAuthKind = z.infer<typeof IntegrationAuthKindSchema>;

/** Schema for integration icon kind. */
export const IntegrationIconKindSchema = z.enum(["svg", "letter"]);
export type IntegrationIconKind = z.infer<typeof IntegrationIconKindSchema>;

/** Schema for integration list item. */
export const IntegrationListItemSchema = z.object({
    id: z.string().min(1),
    name: z.string().min(1),
    iconText: z.string().min(1),
    category: IntegrationCategorySchema,
    isChannel: z.boolean(),
    authKind: IntegrationAuthKindSchema,
    brand: z.string().regex(/^#[0-9a-fA-F]{6}$/),
    iconKind: IntegrationIconKindSchema,
    status: IntegrationStatusSchema,
    lastError: z.string().min(1).optional()
});
export type IntegrationListItem = z.infer<typeof IntegrationListItemSchema>;

/** Definition for integration detail. */
export const IntegrationDetailSchema = IntegrationListItemSchema.extend({
    summary: z.string().min(1),
    description: z.string().min(1),
    permissions: z.array(z.string().min(1)),
    authKind: IntegrationAuthKindSchema,
    docsUrl: z.string().url().optional(),
    requiresQrCode: z.boolean().default(false),
    lastError: z.string().min(1).optional()
});
export type IntegrationDetail = z.infer<typeof IntegrationDetailSchema>;

/** Schema for connect integration input. */
export const ConnectIntegrationInputSchema = z.object({
    id: z.string().min(1),
    apiKey: z.string().min(1).optional(),
    oauthCallback: z.string().min(1).optional()
});
export type ConnectIntegrationInput = z.infer<typeof ConnectIntegrationInputSchema>;

/** Schema for request connect url response. */
export const RequestConnectUrlResponseSchema = z.object({
    url: z.union([z.string().url(), z.literal("")]),
    pollToken: z.string().min(1).optional()
});
export type RequestConnectUrlResponse = z.infer<typeof RequestConnectUrlResponseSchema>;

/** Schema for integration capabilities response. */
export const IntegrationCapabilitiesResponseSchema = z.object({
  toolkits: z.array(z.string().min(1))
});
export type IntegrationCapabilitiesResponse = z.infer<typeof IntegrationCapabilitiesResponseSchema>;

/** Schema for integration connection. */
export const IntegrationConnectionSchema = z.object({
    id: z.string().min(1),
    toolkit: z.string().min(1),
    status: z.string().min(1),
    createdAt: z.string().datetime().optional(),
    accountEmail: z.string().min(1).optional(),
    workspace: z.string().min(1).optional(),
    username: z.string().min(1).optional()
});
export type IntegrationConnection = z.infer<typeof IntegrationConnectionSchema>;

/** Schema for authorize integration response. */
export const AuthorizeIntegrationResponseSchema = z.object({
    connectUrl: z.string().url(),
    connectionId: z.string().min(1)
});
export type AuthorizeIntegrationResponse = z.infer<typeof AuthorizeIntegrationResponseSchema>;

/** Schema for integration connections response. */
export const IntegrationConnectionsResponseSchema = z.object({
    connections: z.array(IntegrationConnectionSchema)
});
export type IntegrationConnectionsResponse = z.infer<typeof IntegrationConnectionsResponseSchema>;

/**
 * Schema for UI-reported tool connection outcomes (integration OAuth end-state,
 * channel QR/start abandon, etc.). `errorCode=cancelled` means user closed mid-flow.
 */
export const ReportIntegrationConnectionEventInputSchema = z.object({
  surface: z.enum(["channel", "integration"]),
  toolkit: z.string().min(1),
  event: z.enum(["connected", "failed"]),
  errorCode: z.string().min(1).optional()
});
export type ReportIntegrationConnectionEventInput = z.infer<
  typeof ReportIntegrationConnectionEventInputSchema
>;

/** Schema for execute integration tool input. */
export const ExecuteIntegrationToolInputSchema = z.object({
    toolSlug: z.string().min(1),
    arguments: z.record(z.string(), z.unknown()).optional()
});
export type ExecuteIntegrationToolInput = z.infer<typeof ExecuteIntegrationToolInputSchema>;

/** Definition for integration tool result. */
export const IntegrationToolResultSchema = z
    .object({
        data: z.unknown(),
        successful: z.boolean().optional(),
        error: z.unknown().optional()
    })
    .passthrough();
export type IntegrationToolResult = z.infer<typeof IntegrationToolResultSchema>;

/** Schema for channel provider. */
export const ChannelProviderSchema = z.enum(["telegram", "discord", "imessage", "wechat", "feishu", "dingtalk", "wecom"]);
export type ChannelProvider = z.infer<typeof ChannelProviderSchema>;

/** Schema for channel runtime. */
export const ChannelRuntimeSchema = z.enum(["telegram", "discord", "imessage", "weixin", "feishu", "dingtalk", "wecom"]);
export type ChannelRuntime = z.infer<typeof ChannelRuntimeSchema>;

/** Schema for channel auth kind. */
export const ChannelAuthKindSchema = z.enum(["qrCode", "form", "disabled", "local"]);
export type ChannelAuthKind = z.infer<typeof ChannelAuthKindSchema>;

/** Schema for channel status. */
export const ChannelStatusSchema = z.enum([
  "disabled",
  "pendingQr",
  "starting",
  "connected",
  "restarting",
  "expired",
  "error",
  "unsupported"
]);
export type ChannelStatus = z.infer<typeof ChannelStatusSchema>;

/** Schema for channel capability. */
export const ChannelCapabilitySchema = z.enum(["receiveText", "sendText", "receiveMedia", "sendMedia", "streaming"]);
export type ChannelCapability = z.infer<typeof ChannelCapabilitySchema>;

/** Schema for channel field. */
export const ChannelFieldSchema = z.object({
  key: z.string().min(1),
  label: z.string().min(1),
  kind: z.enum(["text", "secret"]),
  required: z.boolean()
});
export type ChannelField = z.infer<typeof ChannelFieldSchema>;

/** Schema for channel definition. */
export const ChannelDefinitionSchema = z.object({
  id: ChannelProviderSchema,
  runtimeChannel: ChannelRuntimeSchema,
  name: z.string().min(1),
  authKind: ChannelAuthKindSchema,
  enabled: z.boolean(),
  capabilities: z.array(ChannelCapabilitySchema),
  fields: z.array(ChannelFieldSchema).default([])
});
export type ChannelDefinition = z.infer<typeof ChannelDefinitionSchema>;

/** Schema for channel connection. */
export const ChannelConnectionSchema = z.object({
  id: z.string().min(1),
  provider: ChannelProviderSchema,
  runtimeChannel: ChannelRuntimeSchema,
  status: ChannelStatusSchema,
  running: z.boolean(),
  displayName: z.string().min(1),
  // Last error.
  lastError: z.string().nullish(),
  updatedAt: z.string().datetime().optional()
});
export type ChannelConnection = z.infer<typeof ChannelConnectionSchema>;

export const ChannelDefinitionsResponseSchema = z.object({
  channels: z.array(ChannelDefinitionSchema)
});
export type ChannelDefinitionsResponse = z.infer<typeof ChannelDefinitionsResponseSchema>;

export const ChannelConnectionsResponseSchema = z.object({
  connections: z.array(ChannelConnectionSchema)
});
export type ChannelConnectionsResponse = z.infer<typeof ChannelConnectionsResponseSchema>;

/** Schema for connect channel input. */
export const ConnectChannelInputSchema = z.object({
  botId: z.string().min(1).optional(),
  secret: z.string().min(1).optional(),
  appId: z.string().min(1).optional(),
  appSecret: z.string().min(1).optional(),
  clientId: z.string().min(1).optional(),
  clientSecret: z.string().min(1).optional(),
  token: z.string().min(1).optional()
});
export type ConnectChannelInput = z.infer<typeof ConnectChannelInputSchema>;

/** Schema for connect channel response. */
export const ConnectChannelResponseSchema = z.object({
  status: ChannelStatusSchema,
  connectionId: z.string().min(1),
  expiresAt: z.string().datetime().optional(),
  qrCodeDataUrl: z.string().min(1).optional(),
  pollToken: z.string().min(1).optional()
});
export type ConnectChannelResponse = z.infer<typeof ConnectChannelResponseSchema>;

export const PollChannelConnectResponseSchema = ConnectChannelResponseSchema;
export type PollChannelConnectResponse = z.infer<typeof PollChannelConnectResponseSchema>;

export const ConnectedSseEventSchema = z.object({
    id: z.string(),
    type: z.literal("app.connected"),
    timestamp: z.string().datetime(),
    payload: z.object({
        connectedAt: z.string().datetime()
    })
});

export const HeartbeatSseEventSchema = z.object({
    id: z.string(),
    type: z.literal("app.heartbeat"),
    timestamp: z.string().datetime(),
    payload: z.object({
        sentAt: z.string().datetime()
    })
});

/** Schema for scan progress sse event. */
export const ScanProgressSseEventSchema = z.object({
    id: z.string(),
    type: z.literal("agent_source.scan_progress"),
    timestamp: z.string().datetime(),
    payload: AgentSourceScanProgressPayloadSchema
});

/** Schema for scan completed sse event. */
export const ScanCompletedSseEventSchema = z.object({
    id: z.string(),
    type: z.literal("agent_source.scan_completed"),
    timestamp: z.string().datetime(),
    payload: z.object({
        version: ScanVersionSchema.optional(),
        status: ScanLifecycleSchema.optional(),
        attemptId: z.string().min(1).optional(),
        attemptStartedAt: z.string().optional(),
        succeeded: z.boolean().optional(),
        jobId: z.string().min(1),
        sourceId: z.string().min(1),
        results: z.array(ScanResultSchema)
    })
});

export const PluginCapabilitySseEventSchema = z.object({
    id: z.string(),
    type: z.literal("plugin.capability_event"),
    timestamp: z.string().datetime(),
    payload: PluginCapabilityEventPayloadSchema
});

export const PluginCapabilitySnapshotSseEventSchema = z.object({
    id: z.string(),
    type: z.literal("plugin.capability_snapshot"),
    timestamp: z.string().datetime(),
    payload: z.object({
        calls: z.array(PluginCapabilityEventPayloadSchema.pick({ pluginId: true, capabilityId: true, callId: true, conversationId: true }))
    })
});

export const SseEventSchema = z.discriminatedUnion("type", [
    ConnectedSseEventSchema,
    HeartbeatSseEventSchema,
    ScanProgressSseEventSchema,
    ScanCompletedSseEventSchema,
    PluginCapabilitySseEventSchema,
    PluginCapabilitySnapshotSseEventSchema
]);
export type SseEvent = z.infer<typeof SseEventSchema>;

// Schema for request token quota input.
export const RequestTokenQuotaInputSchema = z.union([z.object({
    reason: z.string().trim().min(20).max(1000)
}), z.object({
    requestId: z.string().regex(/^[A-Za-z0-9_:-]{1,128}$/),
    region: z.enum(["CN", "INTL"]).optional(),
    language: z.enum(["zh-CN", "en-US"]).optional()
})]);
export type RequestTokenQuotaInput = z.infer<typeof RequestTokenQuotaInputSchema>;

export const TokenQuotaApplyResultSchema = z.union([z.object({
    accepted: z.literal(true),
    deprecated: z.literal(true),
    formType: z.enum(["CN_ZH", "CN_EN", "INTL_ZH", "INTL_EN"]),
    formUrl: z.url().refine(value => new URL(value).protocol === "https:"),
    latestApplicationApi: z.literal("/api/credits/v1/plan-applications/latest")
}), z.object({
    requestId: z.string().min(1),
    status: z.enum(["pending", "approved", "rejected"])
})]);
export type TokenQuotaApplyResult = z.infer<typeof TokenQuotaApplyResultSchema>;

/** Token quota eligibility states exposed by the local API. */
export const TokenQuotaEligibilityStateSchema = z.enum([
    "available",
    "pending",
    "cooldown",
    "limit_reached"
]);
export type TokenQuotaEligibilityState = z.infer<typeof TokenQuotaEligibilityStateSchema>;

/** Token quota eligibility for the current account. */
export const TokenQuotaEligibilitySchema = z.union([z.object({
    eligible: z.boolean(),
    deprecated: z.literal(true),
    plansApi: z.literal("/api/credits/v1/plans"),
    latestApplicationApi: z.literal("/api/credits/v1/plan-applications/latest"),
    compatibilityEndAt: z.iso.datetime({ offset: true }).nullable()
}), z.object({
    /** Current eligibility state. */
    state: TokenQuotaEligibilityStateSchema,
    /** Number of successfully created requests, capped at five. */
    requestCount: z.number().int().min(0).max(5),
    /** Maximum number of requests allowed for an account. */
    maxRequestCount: z.literal(5),
    /** Cooldown end time in Unix milliseconds; null outside cooldown. */
    nextAllowedAtEpochMs: z.number().int().nonnegative().nullable(),
    /** Status of the latest request; null when no request exists. */
    latestRequestStatus: z.enum(["pending", "approved", "rejected"]).nullable(),
    /** Rejection note for the latest request; null when unavailable or not rejected. */
    latestReviewNote: z.string().nullable()
})]);
export type TokenQuotaEligibility = z.infer<typeof TokenQuotaEligibilitySchema>;
export * from './desktop-screen-capture.js';
export * from './computer-use-onboarding.js';

/** Memory owns scan execution; desktop translates this state into its existing events. */
const MemoryScanPhaseSchema = z.enum([...ScanPhaseSchema.options, "discover", "read", "redact", "emit", "prepare"]);
export const MemoryAgentSourceScanStateSchema = z.object({
    version: ScanVersionSchema.optional(),
    status: ScanLifecycleSchema.optional(),
    running: z.boolean(),
    attemptId: z.string().optional(),
    jobId: z.string().nullable(),
    sourceId: z.string().nullable(),
    mode: AgentSourceScanModeSchema.nullable(),
    progress: AgentSourceScanProgressPayloadSchema.omit({ jobId: true, attemptId: true, attemptStartedAt: true }).extend({
        phase: MemoryScanPhaseSchema,
        pausedPhase: MemoryScanPhaseSchema.optional()
    }).nullable(),
    startedAt: z.string().nullable(),
    completedAt: z.string().nullable(),
    error: z.string().nullable(),
    results: z.array(ScanResultSchema).optional()
});
export type MemoryAgentSourceScanState = z.infer<typeof MemoryAgentSourceScanStateSchema>;
export const MemoryScanControlResponseSchema = z.object({ ok: z.literal(true), outcome: z.enum(["applied", "already_terminal", "conflict"]).optional(), snapshot: MemoryAgentSourceScanStateSchema.optional() });
export type MemoryScanControlResponse = z.infer<typeof MemoryScanControlResponseSchema>;
export const AgentSourceScanControlResponseSchema = z.object({ ok: z.literal(true), outcome: z.enum(["applied", "already_terminal", "conflict"]).optional(), snapshot: AgentSourceScanStatusResponseSchema.optional() });
export type AgentSourceScanControlResponse = z.infer<typeof AgentSourceScanControlResponseSchema>;
export const MemoryAgentSourceListSchema = z.object({
    executorAvailable: z.literal(true),
    sources: z.array(AgentSourceViewSchema)
});
export type MemoryAgentSourceList = z.infer<typeof MemoryAgentSourceListSchema>;

/** A retry keeps its job storage but has a new execution identity. */
export function agentSourceScanExecutionKey(scan: { jobId: string; attemptId?: string }): string {
    return scan.attemptId ? JSON.stringify([scan.jobId, scan.attemptId]) : scan.jobId;
}

export * from "./office-integrations.js";
export * from "./personal-tools.js";
