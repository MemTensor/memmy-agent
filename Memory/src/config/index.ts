import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { DEFAULT_MEMORY_URL, resolveMemoryConnection } from "@memmy/agent-source-core/memory-connection";
import { normalizeMemoryByokLimitM } from "@memmy/agent-source-core";
import { parse as parseYaml } from "yaml";
import {
  BUILTIN_LOCAL_EMBEDDING_ASSIGNMENT_ID,
  resolveAssignedModel,
  type ActualModelContext,
  type ModelCapability,
  type ModelSelectionResolution,
  type RuntimeModelCatalog
} from "../contracts/index.js";
import { resolveTimeZone } from "../utils/time.js";

export type LlmProviderName =
  | ""
  | "local_only"
  | "openai_compatible"
  | "openai_responses"
  | "gemini"
  | "anthropic"
  | "bedrock"
  | "host";

export type LlmVendorName =
  | ""
  | "openai_compatible"
  | "anthropic"
  | "google"
  | "deepseek"
  | "zhipu"
  | "qwen"
  | "kimi"
  | "minimax"
  | "baidu"
  | "doubao"
  | "stepfun"
  | "xiaomi";

export type EmbeddingProviderName =
  | "local"
  | "openai_compatible"
  | "gemini"
  | "cohere"
  | "voyage"
  | "mistral";

export type StorageModeName = "local" | "cloud" | "dev";
export type StorageBackendName = "sqlite" | "openmem-cloud-rest";
export type MemoryProfileName = "account" | "byok";
export type MemoryRoleRoutingName = "follow" | "fixed";
export type MemoryEmbeddingModeName = "cloud" | "local" | "custom";
export type MemoryDomainName = "" | "research";
export type ReadOnlyInjectionProfile =
  | "all"
  | "experience"
  | "skill"
  | "skill_experience";
export type CaptureBatchMode = "windowed";
export type ReflectionContextMode = "none" | "task" | "downstream" | "task_downstream";
export type LongEpisodeReflectMode = "per_step_parallel" | "per_step_downstream";

export interface LlmConfig {
  provider: LlmProviderName;
  sourceProvider?: string;
  vendor?: LlmVendorName;
  endpoint?: string;
  model?: string;
  apiKey?: string;
  extraHeaders?: Record<string, string>;
  extraBody?: Record<string, unknown>;
  actualModelContext?: ActualModelContext;
  selectionError?: "model_selection_unavailable";
  enableThinking: boolean;
  thinkingBudget?: number;
  temperature: number;
  maxTokens?: number;
  maxInputTokens?: number;
  contextWindowTokens?: number;
  timeoutMs: number;
  maxRetries: number;
  malformedRetries: number;
}

export interface EmbeddingConfig {
  provider: EmbeddingProviderName;
  mode: MemoryEmbeddingModeName;
  sourceProvider?: string;
  endpoint?: string;
  model?: string;
  apiKey?: string;
  extraHeaders?: Record<string, string>;
  extraBody?: Record<string, unknown>;
  actualModelContext?: ActualModelContext;
  selectionError?: "model_selection_unavailable";
  maxInputTokens?: number;
  maxInputBytes?: number;
  batchSize: number;
  timeoutMs: number;
  maxRetries: number;
  cache: boolean;
  normalize: boolean;
}

export interface StorageConfig {
  mode: StorageModeName;
  backend: StorageBackendName;
  sqlitePath?: string;
  endpoint?: string;
  token?: string;
}

export interface AgentAccessConfig {
  /** Desktop authorization. Absent for standalone CLI installations. */
  scanPermission?: "unset" | "none" | "scan_only" | "scan_and_write_skill";
  autoScanKnownAgents: boolean;
  watchFileChanges: boolean;
  autoInjectSkill: boolean;
}

export interface AlgorithmConfig {
  enableMemoryAdd: boolean;
  enableMemorySearch: boolean;
  /** Controls agent-facing User Memory recall; capture and management remain available. */
  enableUserMemoryRecall: boolean;
  enableQueryRewrite: boolean;
  capture: {
    maxTextChars: number;
    maxToolOutputChars: number;
    synthReflection: boolean;
    embedAfterCapture: boolean;
    alphaScoring: boolean;
    batchMode: CaptureBatchMode;
    batchThreshold: number;
    reflectionContextMode: ReflectionContextMode;
    longEpisodeReflectMode: LongEpisodeReflectMode;
    downstreamStepCount: number;
    taskContextMaxChars: number;
    downstreamContextMaxChars: number;
    downstreamPerStepMaxChars: number;
    synthOutcomeMaxChars: number;
    reflectionBatchWindowSize: number;
    reflectionBatchOverlap: number;
    reflectionBatchDegradedWindowSize: number;
    reflectionBatchDegradedOverlap: number;
    reflectionBatchPrimaryMaxRetries: number;
    reflectionBatchDegradedMaxRetries: number;
    reflectionBatchStepStateChars: number;
    reflectionBatchStepThinkingChars: number;
    reflectionBatchStepActionChars: number;
    reflectionBatchToolInputChars: number;
    reflectionBatchToolOutputChars: number;
    reflectionBatchToolErrorChars: number;
    reflectionBatchOutcomeChars: number;
    reflectionBatchReflectionChars: number;
  };
  reward: {
    llmScoring: boolean;
    gamma: number;
    lambda: number;
    delta: number;
    tauSoftmax: number;
    decayHalfLifeDays: number;
    implicitThreshold: number;
    feedbackWindowSec: number;
    summaryMaxChars: number;
    llmConcurrency: number;
    minExchangesForCompletion: number;
    minContentCharsForCompletion: number;
    toolHeavyRatio: number;
    minAssistantCharsForToolHeavy: number;
  };
  feedback: {
    failureThreshold: number;
    failureWindow: number;
    valueDelta: number;
    valueDistributionRepairEnabled: boolean;
    minLowValueThreshold: number;
    useLlm: boolean;
    attachToPolicy: boolean;
    cooldownMs: number;
    traceCharCap: number;
    evidenceLimit: number;
  };
  negativeExperience: {
    enabled: boolean;
    failureRTaskThreshold: number;
    maxAntiPatterns: number;
    maxPreferences: number;
    maxSourceIds: number;
    implicitConfidenceCap: number;
  };
  l2Induction: {
    mode: "unified" | "legacy";
    recallCosine: number;
    recallTopK: number;
    maxInputChars: number;
    maxOutputTokens: number;
    useLlm: boolean;
    minEpisodesForInduction: number;
    minEpisodesForActivation: number;
    minSimilarity: number;
    candidateTtlDays: number;
    minTraceValue: number;
    minGain: number;
    archiveGain: number;
    traceCharCap: number;
    tauSoftmax: number;
    gainEmaAlpha: number;
  };
  l3Abstraction: {
    useLlm: boolean;
    minPolicies: number;
    minPolicyGain: number;
    minPolicySupport: number;
    clusterMinSimilarity: number;
    policyCharCap: number;
    traceCharCap: number;
    traceEvidencePerPolicy: number;
    cooldownDays: number;
    confidenceDelta: number;
    minConfidenceForRetrieval: number;
  };
  skill: {
    useLlm: boolean;
    minEtaForRetrieval: number;
    minSupport: number;
    minGain: number;
    candidateTrials: number;
    cooldownMs: number;
    traceCharCap: number;
    evidenceLimit: number;
    etaDelta: number;
    archiveEta: number;
    repairCandidateMinEta: number;
    outputLanguageMode: "follow_policy" | "zh" | "en";
    outcomeRTaskSuccessThreshold: number;
    outcomeRTaskFailureThreshold: number;
    failureEpisodeScorePenalty: number;
    failureEpisodeMaxRatio: number;
    directFromTrace: boolean;
    clusterJoinThreshold: number;
    clusterJoinThresholdEmpty: number;
    toolJaccardFloor: number;
    artifactJaccardFloor: number;
    batchSuccessLimit: number;
    batchFailureLimit: number;
  };
  session: {
    followUpMode: "merge_follow_ups" | "episode_per_turn";
    mergeMaxGapMs: number;
    // Test-period switch for the per-turn judgment (turn.judge.v1): one model call
    // after each turn judges the task relation, feedback, L1 and User Memory. Off
    // keeps the start-of-turn relation call and the capture-only decision.
    turnJudge: boolean;
    // Keep the full stored input of a judged turn (for checking what the model
    // saw). Off: after a successful judgment only the small fields stay.
    turnJudgeKeepInput: boolean;
  };
  /** Itemized machine/project L3; on by default (local SQLite only, see isL3FieldCognitionActive). */
  l3FieldCognition: {
    enabled: boolean;
    inactiveRetentionDays: number;
  };
  retrieval: {
    tier1TopK: number;
    tier2TopK: number;
    tier3TopK: number;
    candidatePoolFactor: number;
    weightCosine: number;
    weightPriority: number;
    mmrLambda: number;
    rrfConstant: number;
    relativeThresholdFloor: number;
    minRecallScore: number;
    minSkillEta: number;
    minTraceSim: number;
    episodeGoalMinSim: number;
    includeLowValue: boolean;
    tagFilter: "auto" | "on" | "off";
    keywordTopK: number;
    skillEtaBlend: number;
    smartSeed: boolean;
    smartSeedRatio: number;
    multiChannelBypass: boolean;
    skillInjectionMode: "summary" | "full";
    skillSummaryChars: number;
    skillFullMaxChars: number;
    llmFilterEnabled: boolean;
    llmFilterMaxKeep: number;
    llmFilterFallbackMaxKeep: number;
    llmFilterMinCandidates: number;
    llmFilterCandidateBodyChars: number;
    queryExtractHistoryTurns: number;
    queryExtractHistoryTextChars: number;
    readOnlyInjectionProfile: ReadOnlyInjectionProfile;
  };
}

/** A canonical, concrete BCP 47 locale validated when host configuration is loaded. */
export type MemoryLanguage = string;

export interface ProjectMemoryConfig {
  evaluationDualWrite: boolean;
  gatewayUrl?: string;
  projectId?: string;
}

export interface MemmyConfig {
  version: 1;
  domain: MemoryDomainName;
  roleRouting: {
    summary: MemoryRoleRoutingName;
    evolution: MemoryRoleRoutingName;
  };
  userId?: string;
  timeZone?: string;
  /** Interface language the host app is set to, when it has one. */
  language?: MemoryLanguage;
  storage: StorageConfig;
  summary: LlmConfig;
  evolution: LlmConfig;
  embedding: EmbeddingConfig;
  agentAccess: AgentAccessConfig;
  algorithm: AlgorithmConfig;
  projectMemory?: ProjectMemoryConfig;
  tokenBudget: {
    dailyLimitM: number;
    totalLimitM: number;
  };
}

const ACCOUNT_EVOLUTION_THINKING_BUDGET = 1_000;
const ASYNC_EVOLUTION_TIMEOUT_MS = 3 * 60_000;
export const MEMORY_SUMMARY_MAX_TOKENS = 512;

export function defaultMemoryDatabasePath(): string {
  const baseDir =
    process.env.MEMMY_MEMORY_HOME ??
    process.env.MEMORY_SERVICE_HOME ??
    join(homedir(), ".memmy", "memory-service");
  return join(baseDir, "memory.sqlite");
}

export const DEFAULT_MEMMY_CONFIG: MemmyConfig = {
  version: 1,
  domain: "",
  roleRouting: {
    summary: "follow",
    evolution: "follow"
  },
  storage: {
    mode: "local",
    backend: "sqlite",
    sqlitePath: defaultMemoryDatabasePath(),
    endpoint: DEFAULT_MEMORY_URL,
    token: undefined
  },
  summary: {
    provider: "",
    vendor: "",
    endpoint: undefined,
    model: "",
    apiKey: undefined,
    enableThinking: false,
    temperature: 0,
    maxTokens: MEMORY_SUMMARY_MAX_TOKENS,
    timeoutMs: 180_000,
    maxRetries: 3,
    malformedRetries: 1
  },
  evolution: {
    provider: "",
    vendor: "",
    endpoint: undefined,
    model: "",
    apiKey: undefined,
    enableThinking: true,
    temperature: 0,
    maxTokens: 4096,
    timeoutMs: ASYNC_EVOLUTION_TIMEOUT_MS,
    maxRetries: 2,
    malformedRetries: 1
  },
  embedding: {
    provider: "local",
    mode: "local",
    endpoint: undefined,
    model: "Xenova/all-MiniLM-L6-v2",
    apiKey: undefined,
    batchSize: 32,
    timeoutMs: 60_000,
    maxRetries: 2,
    cache: true,
    normalize: false
  },
  agentAccess: {
    autoScanKnownAgents: true,
    watchFileChanges: true,
    autoInjectSkill: false
  },
  projectMemory: { evaluationDualWrite: false },
  tokenBudget: {
    dailyLimitM: 10,
    totalLimitM: 500
  },
  algorithm: {
    enableMemoryAdd: true,
    enableMemorySearch: true,
    enableUserMemoryRecall: false,
    enableQueryRewrite: false,
    capture: {
      maxTextChars: 4_000,
      maxToolOutputChars: 2_000,
      synthReflection: true,
      embedAfterCapture: true,
      alphaScoring: true,
      batchMode: "windowed",
      batchThreshold: 12,
      reflectionContextMode: "task_downstream",
      longEpisodeReflectMode: "per_step_downstream",
      downstreamStepCount: 3,
      taskContextMaxChars: 800,
      downstreamContextMaxChars: 1_200,
      downstreamPerStepMaxChars: 400,
      synthOutcomeMaxChars: 600,
      reflectionBatchWindowSize: 6,
      reflectionBatchOverlap: 1,
      reflectionBatchDegradedWindowSize: 3,
      reflectionBatchDegradedOverlap: 1,
      reflectionBatchPrimaryMaxRetries: 1,
      reflectionBatchDegradedMaxRetries: 2,
      reflectionBatchStepStateChars: 600,
      reflectionBatchStepThinkingChars: 300,
      reflectionBatchStepActionChars: 600,
      reflectionBatchToolInputChars: 120,
      reflectionBatchToolOutputChars: 160,
      reflectionBatchToolErrorChars: 160,
      reflectionBatchOutcomeChars: 240,
      reflectionBatchReflectionChars: 300
    },
    reward: {
      llmScoring: true,
      gamma: 0.9,
      lambda: 0.5,
      delta: 0.1,
      tauSoftmax: 0.5,
      decayHalfLifeDays: 30,
      implicitThreshold: 0.2,
      feedbackWindowSec: 30,
      summaryMaxChars: 2_000,
      llmConcurrency: 2,
      minExchangesForCompletion: 1,
      minContentCharsForCompletion: 40,
      toolHeavyRatio: 0.7,
      minAssistantCharsForToolHeavy: 80
    },
    feedback: {
      failureThreshold: 3,
      failureWindow: 5,
      valueDelta: 0.5,
      valueDistributionRepairEnabled: false,
      minLowValueThreshold: 0.01,
      useLlm: true,
      attachToPolicy: true,
      cooldownMs: 60_000,
      traceCharCap: 500,
      evidenceLimit: 4
    },
    negativeExperience: {
      enabled: true,
      failureRTaskThreshold: -0.15,
      maxAntiPatterns: 3,
      maxPreferences: 3,
      maxSourceIds: 20,
      implicitConfidenceCap: 0.65
    },
    l2Induction: {
      mode: "unified",
      recallCosine: 0.55,
      recallTopK: 5,
      maxInputChars: 48_000,
      maxOutputTokens: 8_192,
      useLlm: true,
      minEpisodesForInduction: 1,
      minEpisodesForActivation: 3,
      minSimilarity: 0.65,
      candidateTtlDays: 30,
      minTraceValue: 0.005,
      minGain: 0.02,
      archiveGain: -0.05,
      traceCharCap: 3_000,
      tauSoftmax: 0.5,
      gainEmaAlpha: 0.4
    },
    l3Abstraction: {
      useLlm: true,
      minPolicies: 1,
      minPolicyGain: 0.02,
      minPolicySupport: 1,
      clusterMinSimilarity: 0.3,
      policyCharCap: 800,
      traceCharCap: 500,
      traceEvidencePerPolicy: 1,
      cooldownDays: 0,
      confidenceDelta: 0.05,
      minConfidenceForRetrieval: 0.2
    },
    skill: {
      useLlm: true,
      minEtaForRetrieval: 0.1,
      minSupport: 1,
      minGain: 0.02,
      candidateTrials: 1,
      cooldownMs: 0,
      traceCharCap: 500,
      evidenceLimit: 6,
      etaDelta: 0.1,
      archiveEta: 0.1,
      repairCandidateMinEta: 0.5,
      outputLanguageMode: "follow_policy",
      outcomeRTaskSuccessThreshold: 0.5,
      outcomeRTaskFailureThreshold: -0.15,
      failureEpisodeScorePenalty: 0,
      failureEpisodeMaxRatio: 0.4,
      directFromTrace: true,
      clusterJoinThreshold: 0.5,
      clusterJoinThresholdEmpty: 0.7,
      toolJaccardFloor: 0.4,
      artifactJaccardFloor: 0.3,
      batchSuccessLimit: 3,
      batchFailureLimit: 3
    },
    session: {
      followUpMode: "merge_follow_ups",
      mergeMaxGapMs: 2 * 60 * 60 * 1000,
      turnJudge: true,
      turnJudgeKeepInput: false
    },
    l3FieldCognition: {
      enabled: true,
      inactiveRetentionDays: 15
    },
    retrieval: {
      tier1TopK: 3,
      tier2TopK: 5,
      tier3TopK: 2,
      candidatePoolFactor: 4,
      weightCosine: 0.6,
      weightPriority: 0.4,
      mmrLambda: 0.7,
      rrfConstant: 60,
      relativeThresholdFloor: 0.2,
      minRecallScore: 0.12,
      minSkillEta: 0.1,
      minTraceSim: 0.25,
      episodeGoalMinSim: 0.45,
      includeLowValue: false,
      tagFilter: "auto",
      keywordTopK: 20,
      skillEtaBlend: 0.15,
      smartSeed: true,
      smartSeedRatio: 0.7,
      multiChannelBypass: true,
      skillInjectionMode: "summary",
      skillSummaryChars: 200,
      skillFullMaxChars: 16_384,
      llmFilterEnabled: true,
      llmFilterMaxKeep: 8,
      llmFilterFallbackMaxKeep: 6,
      llmFilterMinCandidates: 1,
      llmFilterCandidateBodyChars: 500,
      queryExtractHistoryTurns: 5,
      queryExtractHistoryTextChars: 200,
      readOnlyInjectionProfile: "all"
    }
  }
};

export function defaultConfigPaths(): string[] {
  return [
    process.env.MEMMY_CONFIG,
    join(homedir(), ".memmy", "config.yaml")
  ].filter((value): value is string => Boolean(value));
}

export function loadMemmyConfig(configPath?: string, connectionEnv = process.env): {
  config: MemmyConfig;
  path: string;
} {
  const selectedPath = configPath
    ? resolve(configPath)
    : defaultConfigPaths().find((candidate) => existsSync(candidate))
      ?? defaultConfigPaths().at(-1)!;
  const rootConfig = selectedPath && existsSync(selectedPath)
    ? parseConfigFile(selectedPath)
    : {};
  const configuredTimeZone = optionalString(asRecord(asRecord(rootConfig.agents).defaults).timezone);
  const memmyMemoryConfig = asRecord(rootConfig.memmyMemory);
  const fileConfig = resolveRuntimeMemmyMemoryConfig(memmyMemoryConfig, rootConfig);
  const envConfig = configFromEnv();
  const defaults = {
    ...DEFAULT_MEMMY_CONFIG,
    storage: {
      ...DEFAULT_MEMMY_CONFIG.storage,
      sqlitePath: defaultMemoryDatabasePath()
    }
  };
  const merged = normalizeConfig(deepMerge(
    defaults as unknown as Record<string, unknown>,
    fileConfig,
    envConfig
  ));
  const storage = asRecord(fileConfig.storage);
  const connection = resolveMemoryConnection(
    optionalString(storage.endpoint) ?? optionalString(fileConfig.endpoint) ?? DEFAULT_MEMORY_URL,
    optionalString(storage.token) ?? optionalString(fileConfig.token), connectionEnv
  );
  return {
    config: {
      ...merged,
      storage: { ...merged.storage, endpoint: connection.endpoint, token: connection.token },
      ...(configuredTimeZone ? { timeZone: resolveTimeZone(configuredTimeZone) } : {})
    },
    path: selectedPath
  };
}

export function resolveEvolutionConfig(config: MemmyConfig): LlmConfig {
  return config.evolution;
}

function parseConfigFile(path: string): Record<string, unknown> {
  const raw = readFileSync(path, "utf8");
  const parsed = parseYaml(raw) as unknown;
  return isRecord(parsed) ? parsed : {};
}

function configFromEnv(): Record<string, unknown> {
  return compactRecord({
    domain: process.env.MEMMY_MEMORY_DOMAIN ?? process.env.MEMMY_DOMAIN,
    userId: process.env.MEMMY_MEMORY_USER_ID ?? process.env.MEMMY_USER_ID ?? process.env.MEMORY_SERVICE_USER_ID,
    storage: compactRecord({
      mode: process.env.MEMMY_MEMORY_MODE,
      backend: process.env.MEMMY_MEMORY_BACKEND,
      sqlitePath: process.env.MEMMY_MEMORY_DB ?? process.env.MEMORY_SERVICE_DB
    }),
    summary: compactRecord({
      provider: process.env.MEMMY_SUMMARY_PROVIDER,
      vendor: process.env.MEMMY_SUMMARY_VENDOR,
      endpoint: process.env.MEMMY_SUMMARY_ENDPOINT,
      model: process.env.MEMMY_SUMMARY_MODEL,
      apiKey: process.env.MEMMY_SUMMARY_API_KEY,
      temperature: numberEnv("MEMMY_SUMMARY_TEMPERATURE"),
      maxTokens: numberEnv("MEMMY_SUMMARY_MAX_TOKENS"),
      timeoutMs: numberEnv("MEMMY_SUMMARY_TIMEOUT_MS"),
      maxRetries: numberEnv("MEMMY_SUMMARY_MAX_RETRIES")
    }),
    evolution: compactRecord({
      provider: process.env.MEMMY_EVOLUTION_PROVIDER,
      vendor: process.env.MEMMY_EVOLUTION_VENDOR,
      endpoint: process.env.MEMMY_EVOLUTION_ENDPOINT,
      model: process.env.MEMMY_EVOLUTION_MODEL,
      apiKey: process.env.MEMMY_EVOLUTION_API_KEY,
      enableThinking: booleanEnv("MEMMY_EVOLUTION_ENABLE_THINKING"),
      temperature: numberEnv("MEMMY_EVOLUTION_TEMPERATURE"),
      maxTokens: numberEnv("MEMMY_EVOLUTION_MAX_TOKENS"),
      timeoutMs: numberEnv("MEMMY_EVOLUTION_TIMEOUT_MS"),
      maxRetries: numberEnv("MEMMY_EVOLUTION_MAX_RETRIES")
    }),
    embedding: compactRecord({
      provider: process.env.MEMMY_EMBEDDING_PROVIDER,
      endpoint: process.env.MEMMY_EMBEDDING_ENDPOINT,
      model: process.env.MEMMY_EMBEDDING_MODEL,
      apiKey: process.env.MEMMY_EMBEDDING_API_KEY,
      maxInputTokens: numberEnv("MEMMY_EMBEDDING_MAX_INPUT_TOKENS"),
      maxInputBytes: numberEnv("MEMMY_EMBEDDING_MAX_INPUT_BYTES"),
      batchSize: numberEnv("MEMMY_EMBEDDING_BATCH_SIZE"),
      timeoutMs: numberEnv("MEMMY_EMBEDDING_TIMEOUT_MS"),
      maxRetries: numberEnv("MEMMY_EMBEDDING_MAX_RETRIES")
    }),
    algorithm: compactRecord({
      enableMemoryAdd: booleanEnv("MEMMY_ENABLE_MEMORY_ADD"),
      enableMemorySearch: booleanEnv("MEMMY_ENABLE_MEMORY_SEARCH"),
      enableUserMemoryRecall: booleanEnv("MEMMY_ENABLE_USER_MEMORY_RECALL"),
      enableQueryRewrite: booleanEnv("MEMMY_ENABLE_QUERY_REWRITE"),
      retrieval: compactRecord({
        readOnlyInjectionProfile:
          process.env.MEMMY_RETRIEVAL_INJECTION_PROFILE ??
          process.env.MEMMY_READONLY_INJECTION_PROFILE,
        skillInjectionMode: process.env.MEMMY_SKILL_INJECTION_MODE,
        skillSummaryChars: numberEnv("MEMMY_SKILL_SUMMARY_CHARS"),
        skillFullMaxChars: numberEnv("MEMMY_SKILL_FULL_MAX_CHARS")
      }),
      l3FieldCognition: compactRecord({
        enabled: booleanEnv("MEMMY_L3_FIELD_COGNITION")
      })
    })
  });
}

/**
 * Anything the host cannot resolve to a concrete language is left unset, so
 * callers fall back to reading the language from the content itself.
 */
export function normalizeMemoryLanguage(value: unknown): MemoryLanguage | undefined {
  if (typeof value !== "string" || !value.trim() || value.trim().toLowerCase() === "system") return undefined;
  try {
    const canonical = Intl.getCanonicalLocales(value.trim())[0];
    if (!canonical) return undefined;
    const locale = new Intl.Locale(canonical);
    // Match the host's concrete output-language contract without importing App.
    if (!/^[a-z]{2,3}$/u.test(locale.language)
      || /^(?:und|mul|mis|zxx|qps)$/u.test(locale.language)
      || /^q[a-t][a-z]$/u.test(locale.language)
      || locale.region === "XA" || locale.region === "XB") return undefined;
    return canonical;
  } catch {
    return undefined;
  }
}

function normalizeConfig(input: Record<string, unknown>): MemmyConfig {
  const storage = normalizeStorage(asRecord(input.storage));
  const summary = {
    ...normalizeLlm(asRecord(input.summary), DEFAULT_MEMMY_CONFIG.summary),
    enableThinking: false
  };
  const normalizedEvolution = normalizeLlm(asRecord(input.evolution), DEFAULT_MEMMY_CONFIG.evolution);
  const evolution = input.evolutionSourceProvider === "memmy_account"
    ? {
        ...normalizedEvolution,
        thinkingBudget: ACCOUNT_EVOLUTION_THINKING_BUDGET,
        timeoutMs: ASYNC_EVOLUTION_TIMEOUT_MS
      }
    : normalizedEvolution;
  const embedding = normalizeEmbedding(asRecord(input.embedding));
  const agentAccess = normalizeAgentAccess(asRecord(input.agentAccess));
  const algorithm = normalizeAlgorithm(asRecord(input.algorithm));
  const projectMemory = normalizeProjectMemory(asRecord(input.projectMemory), storage, algorithm);
  const language = normalizeMemoryLanguage(input.language);
  return {
    version: 1,
    domain: memoryDomainName(input.domain, DEFAULT_MEMMY_CONFIG.domain),
    roleRouting: normalizeRoleRouting(asRecord(input.roleRouting)),
    userId: optionalString(input.userId),
    ...(language ? { language } : {}),
    storage,
    summary,
    evolution,
    embedding,
    agentAccess,
    algorithm,
    projectMemory,
    tokenBudget: normalizeTokenBudget(asRecord(input.tokenBudget))
  };
}

function normalizeProjectMemory(
  input: Record<string, unknown>, storage: StorageConfig, algorithm: AlgorithmConfig
): ProjectMemoryConfig {
  const evaluationDualWrite = booleanValue(input.evaluationDualWrite, false);
  const gatewayUrl = optionalString(input.gatewayUrl) ?? optionalString(process.env.MEMMY_PROJECT_MEMORY_GATEWAY_URL);
  const projectId = optionalString(input.projectId);
  if (evaluationDualWrite) {
    if (storage.backend !== "sqlite" || storage.mode === "cloud" || !algorithm.enableMemoryAdd) {
      throw new Error("Project memory evaluation dual write requires local SQLite and enabled memory writes");
    }
    if (!projectId || !gatewayUrl) {
      throw new Error("Project memory evaluation dual write requires projectMemory.projectId and projectMemory.gatewayUrl");
    }
    projectMemoryGatewayUrl(gatewayUrl);
  }
  return { evaluationDualWrite, gatewayUrl, projectId };
}

export function projectMemoryGatewayUrl(value: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error("projectMemory.gatewayUrl must be an absolute HTTP or HTTPS base URL");
  }
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error("projectMemory.gatewayUrl must be an HTTP or HTTPS base URL without credentials, query or fragment");
  }
  return url.href.replace(/\/+$/u, "");
}

function normalizeTokenBudget(input: Record<string, unknown>): MemmyConfig["tokenBudget"] {
  return {
    dailyLimitM: normalizeMemoryByokLimitM(
      input.dailyLimitM,
      DEFAULT_MEMMY_CONFIG.tokenBudget.dailyLimitM
    ),
    totalLimitM: normalizeMemoryByokLimitM(
      input.totalLimitM,
      DEFAULT_MEMMY_CONFIG.tokenBudget.totalLimitM
    )
  };
}

function resolveRuntimeMemmyMemoryConfig(
  input: Record<string, unknown>,
  rootConfig: Record<string, unknown>
): Record<string, unknown> {
  if (Object.prototype.hasOwnProperty.call(input, "profiles")
    || Object.prototype.hasOwnProperty.call(input, "activeProfile")) {
    throw new Error("memmyMemory legacy profiles require the registered runtime config migration");
  }

  const routing = normalizeRoleRouting(asRecord(input.roleRouting));
  const assignmentMode = runtimeAssignmentMode(rootConfig);
  const hasCatalog = isRecord(rootConfig.modelAssignments);
  const accountMode = assignmentMode === "account" && hasCatalog;
  const evolution = accountMode
    ? resolveAssignedLlm(rootConfig, assignmentMode, "memory_evolution", DEFAULT_MEMMY_CONFIG.evolution)
    : routing.evolution === "follow" && hasCatalog
      ? resolveAssignedLlm(rootConfig, assignmentMode, "agent", DEFAULT_MEMMY_CONFIG.evolution)
      : asRecord(input.evolution);
  const rawSummary = asRecord(input.summary);
  // Account assignments are authoritative for both roles, even when an old
  // config file contains a stale fixed connection from another mode.
  const accountSummaryNeedsAssignment = accountMode;
  const summary = accountSummaryNeedsAssignment
    ? resolveAssignedLlm(rootConfig, assignmentMode, "memory_summary", DEFAULT_MEMMY_CONFIG.summary)
    : routing.summary === "follow" && assignmentMode !== "account"
      ? inheritLlmConnection(
          evolution,
          deepMerge(
            DEFAULT_MEMMY_CONFIG.summary as unknown as Record<string, unknown>,
            rawSummary
          )
        )
      : rawSummary;
  const effectiveRouting = assignmentMode === "account"
    ? { ...routing, summary: "fixed" as const, evolution: "fixed" as const }
    : routing;
  return {
    ...input,
    roleRouting: effectiveRouting,
    summary,
    evolution,
    evolutionSourceProvider: optionalString(evolution.sourceProvider),
    embedding: resolveMemoryEmbedding(input, rootConfig, assignmentMode, hasCatalog)
  };
}

function normalizeStorage(input: Record<string, unknown>): StorageConfig {
  return {
    mode: storageMode(input.mode, DEFAULT_MEMMY_CONFIG.storage.mode),
    backend: storageBackend(input.backend, DEFAULT_MEMMY_CONFIG.storage.backend),
    sqlitePath: optionalPathString(input.sqlitePath),
    endpoint: optionalString(input.endpoint) ?? DEFAULT_MEMMY_CONFIG.storage.endpoint,
    token: optionalString(input.token)?.trim() || undefined
  };
}

function normalizeLlm(input: Record<string, unknown>, defaults: LlmConfig): LlmConfig {
  return {
    provider: llmProvider(input.provider, defaults.provider),
    sourceProvider: optionalString(input.sourceProvider)
      ?? optionalString(input.vendor)
      ?? optionalString(input.provider)
      ?? defaults.sourceProvider,
    vendor: llmVendor(input.vendor, defaults.vendor ?? ""),
    endpoint: optionalString(input.endpoint),
    model: optionalString(input.model) ?? defaults.model,
    apiKey: optionalString(input.apiKey),
    extraHeaders: stringRecord(input.extraHeaders),
    extraBody: unknownRecord(input.extraBody),
    actualModelContext: actualModelContext(input.actualModelContext),
    selectionError: input.selectionError === "model_selection_unavailable"
      ? input.selectionError
      : undefined,
    enableThinking: booleanValue(input.enableThinking, defaults.enableThinking),
    temperature: numberValue(input.temperature, defaults.temperature),
    maxTokens: numberValue(input.maxTokens, defaults.maxTokens ?? 1200),
    maxInputTokens: positiveInteger(input.maxInputTokens),
    contextWindowTokens: positiveInteger(input.contextWindowTokens),
    timeoutMs: numberValue(input.timeoutMs, defaults.timeoutMs),
    maxRetries: numberValue(input.maxRetries, defaults.maxRetries),
    malformedRetries: numberValue(input.malformedRetries, defaults.malformedRetries)
  };
}

function normalizeEmbedding(input: Record<string, unknown>): EmbeddingConfig {
  return {
    provider: embeddingProvider(input.provider, DEFAULT_MEMMY_CONFIG.embedding.provider),
    mode: memoryEmbeddingMode(input.mode, DEFAULT_MEMMY_CONFIG.embedding.mode),
    sourceProvider: optionalString(input.sourceProvider),
    endpoint: optionalString(input.endpoint),
    model: optionalString(input.model) ?? DEFAULT_MEMMY_CONFIG.embedding.model,
    apiKey: optionalString(input.apiKey),
    extraHeaders: stringRecord(input.extraHeaders),
    extraBody: unknownRecord(input.extraBody),
    actualModelContext: actualModelContext(input.actualModelContext),
    selectionError: input.selectionError === "model_selection_unavailable"
      ? input.selectionError
      : undefined,
    maxInputTokens: positiveInteger(input.maxInputTokens),
    maxInputBytes: positiveInteger(input.maxInputBytes),
    batchSize: numberValue(input.batchSize, DEFAULT_MEMMY_CONFIG.embedding.batchSize),
    timeoutMs: numberValue(input.timeoutMs, DEFAULT_MEMMY_CONFIG.embedding.timeoutMs),
    maxRetries: numberValue(input.maxRetries, DEFAULT_MEMMY_CONFIG.embedding.maxRetries),
    cache: booleanValue(input.cache, DEFAULT_MEMMY_CONFIG.embedding.cache),
    normalize: booleanValue(input.normalize, DEFAULT_MEMMY_CONFIG.embedding.normalize)
  };
}

function normalizeAgentAccess(input: Record<string, unknown>): AgentAccessConfig {
  return {
    ...(input.scanPermission !== undefined ? {
      scanPermission: input.scanPermission === "scan_only" || input.scanPermission === "scan_and_write_skill"
        ? input.scanPermission : input.scanPermission === "none" ? "none" : "unset"
    } : {}),
    autoScanKnownAgents: booleanValue(
      input.autoScanKnownAgents,
      DEFAULT_MEMMY_CONFIG.agentAccess.autoScanKnownAgents
    ),
    watchFileChanges: booleanValue(
      input.watchFileChanges,
      DEFAULT_MEMMY_CONFIG.agentAccess.watchFileChanges
    ),
    autoInjectSkill: booleanValue(
      input.autoInjectSkill,
      DEFAULT_MEMMY_CONFIG.agentAccess.autoInjectSkill
    )
  };
}

function normalizeRoleRouting(
  input: Record<string, unknown>
): MemmyConfig["roleRouting"] {
  return {
    summary: memoryRoleRouting(input.summary, DEFAULT_MEMMY_CONFIG.roleRouting.summary),
    evolution: memoryRoleRouting(input.evolution, DEFAULT_MEMMY_CONFIG.roleRouting.evolution)
  };
}

function resolveAssignedLlm(
  rootConfig: Record<string, unknown>,
  mode: "account" | "byok" | null,
  capability: "agent" | "memory_summary" | "memory_evolution",
  defaults: LlmConfig
): Record<string, unknown> {
  const resolved = resolveMemoryAssignment(rootConfig, mode, capability);
  if (!resolved.ok || !llmProtocolSupported(resolved.context.protocol)) {
    return unavailableLlm(defaults);
  }
  const runtimeProvider = memoryRuntimeProvider(resolved.context.provider, resolved.context.protocol);
  return {
    ...defaults,
    provider: runtimeProvider,
    sourceProvider: resolved.context.provider,
    vendor: memoryLlmVendor(resolved.context.provider, runtimeProvider),
    endpoint: resolved.provider.apiBase,
    model: resolved.context.model,
    apiKey: resolved.provider.apiKey,
    extraHeaders: resolved.provider.extraHeaders,
    extraBody: resolved.provider.extraBody,
    actualModelContext: resolved.context
  };
}

function inheritLlmConnection(
  source: Record<string, unknown>,
  target: Record<string, unknown>
): Record<string, unknown> {
  const inherited = { ...target };
  for (const key of [
    "provider",
    "sourceProvider",
    "vendor",
    "endpoint",
    "model",
    "apiKey",
    "extraHeaders",
    "extraBody",
    "actualModelContext",
    "selectionError"
  ]) {
    inherited[key] = source[key];
  }
  return inherited;
}

function unavailableLlm(defaults: LlmConfig): Record<string, unknown> {
  return {
    ...defaults,
    provider: "",
    model: "",
    selectionError: "model_selection_unavailable"
  };
}

function memoryRuntimeProvider(
  provider: string,
  protocol: ActualModelContext["protocol"]
): LlmProviderName {
  if (protocol === "bedrock-converse") return "bedrock";
  if (protocol === "openai-responses") return "openai_responses";
  if (protocol === "anthropic-messages") return "anthropic";
  if (protocol === "gemini-generate-content") return "gemini";
  return memoryLlmProvider(provider);
}

function memoryLlmProvider(provider: string): LlmProviderName {
  switch (provider) {
    case "anthropic":
      return "anthropic";
    case "google":
    case "gemini":
      return "gemini";
    case "bedrock":
      return "bedrock";
    case "host":
      return "host";
    default:
      return "openai_compatible";
  }
}

function memoryLlmVendor(
  provider: string,
  runtimeProvider: LlmProviderName
): LlmVendorName {
  switch (provider) {
    case "anthropic":
      return "anthropic";
    case "google":
    case "gemini":
      return "google";
    case "deepseek":
    case "zhipu":
    case "qwen":
    case "dashscope":
    case "kimi":
    case "moonshot":
    case "minimax":
    case "baidu":
    case "qianfan":
    case "doubao":
    case "volcengine":
    case "stepfun":
    case "xiaomi":
    case "xiaomi_mimo":
      return ({
        dashscope: "qwen",
        moonshot: "kimi",
        qianfan: "baidu",
        volcengine: "doubao",
        xiaomi_mimo: "xiaomi"
      } as const)[provider as "dashscope" | "moonshot" | "qianfan" | "volcengine" | "xiaomi_mimo"]
        ?? provider as LlmVendorName;
    default:
      return runtimeProvider === "openai_compatible" ? "openai_compatible" : "";
  }
}

function resolveMemoryEmbedding(
  memory: Record<string, unknown>,
  rootConfig: Record<string, unknown>,
  mode: "account" | "byok" | null,
  hasCatalog: boolean
): Record<string, unknown> {
  const embedding = asRecord(memory.embedding);
  const activeAssignment = mode
    ? asRecord(asRecord(rootConfig.modelAssignments)[mode])
    : {};
  const rawAssignedPreset = activeAssignment.embedding;
  const hasExplicitAssignment = rawAssignedPreset !== undefined && rawAssignedPreset !== null;
  const resolved = resolveMemoryAssignment(rootConfig, mode, "embedding");
  const configuredMode = optionalString(embedding.mode);
  const embeddingMode = configuredMode === "cloud"
    || configuredMode === "local"
    || configuredMode === "custom"
    ? configuredMode
    : rawAssignedPreset === BUILTIN_LOCAL_EMBEDDING_ASSIGNMENT_ID
      || (mode === "byok" && hasCatalog && !hasExplicitAssignment)
      ? "local"
      : hasExplicitAssignment && resolved.ok && embeddingProtocolSupported(resolved.context.protocol)
        ? resolved.context.source === "account" ? "cloud" : "custom"
        : mode === "account" && hasCatalog
          ? "cloud"
          : DEFAULT_MEMMY_CONFIG.embedding.mode;
  if (rawAssignedPreset === BUILTIN_LOCAL_EMBEDDING_ASSIGNMENT_ID) {
    const assignmentOwner = optionalString(activeAssignment.ownerAccountId);
    const activeAccountId = optionalString(asRecord(rootConfig.app).userId);
    if (
      mode === "account"
      && (!assignmentOwner || !activeAccountId || assignmentOwner !== activeAccountId)
    ) {
      return {
        ...embedding,
        mode: "cloud",
        provider: "openai_compatible",
        model: "",
        selectionError: "model_selection_unavailable"
      };
    }
    return localEmbeddingConfig(embedding);
  }

  if (mode === "account" && !hasExplicitAssignment) {
    return {
      ...embedding,
      mode: "cloud",
      provider: "openai_compatible",
      model: "",
      selectionError: "model_selection_unavailable"
    };
  }

  if (mode === "byok" && hasCatalog && !hasExplicitAssignment) {
    return localEmbeddingConfig(embedding);
  }

  if (embeddingMode === "local") {
    if (hasExplicitAssignment && !resolved.ok) {
      return {
        ...embedding,
        provider: "openai_compatible",
        model: "",
        selectionError: "model_selection_unavailable"
      };
    }
    return localEmbeddingConfig(embedding);
  }

  if (embeddingMode === "custom" && (configuredMode === "custom" || !hasExplicitAssignment)) {
    const custom = asRecord(embedding.custom);
    return {
      ...embedding,
      ...custom,
      mode: embeddingMode,
      provider: optionalString(custom.provider)
        ?? optionalString(embedding.provider)
        ?? DEFAULT_MEMMY_CONFIG.embedding.provider
    };
  }
  if (!hasCatalog) {
    return {
      ...embedding,
      mode: "cloud",
      provider: "openai_compatible",
      model: "",
      selectionError: "model_selection_unavailable"
    };
  }
  if (!resolved.ok) {
    return {
      ...embedding,
      mode: "cloud",
      provider: "openai_compatible",
      model: "",
      selectionError: "model_selection_unavailable"
    };
  }
  if (!embeddingProtocolSupported(resolved.context.protocol)) {
    return {
      ...embedding,
      provider: "openai_compatible",
      model: "",
      selectionError: "model_selection_unavailable"
    };
  }
  return {
    ...embedding,
    mode: resolved.context.source === "account" ? "cloud" : "custom",
    sourceProvider: resolved.context.provider,
    provider: "openai_compatible",
    endpoint: resolved.provider.apiBase,
    model: resolved.context.model,
    apiKey: resolved.provider.apiKey,
    extraHeaders: resolved.provider.extraHeaders,
    extraBody: resolved.provider.extraBody,
    actualModelContext: resolved.context
  };
}

function localEmbeddingConfig(embedding: Record<string, unknown>): Record<string, unknown> {
  return {
    ...embedding,
    mode: "local",
    provider: "local",
    sourceProvider: "local",
    endpoint: undefined,
    model: DEFAULT_MEMMY_CONFIG.embedding.model,
    apiKey: undefined,
    extraHeaders: undefined,
    extraBody: undefined,
    actualModelContext: undefined,
    selectionError: undefined
  };
}

function resolveMemoryAssignment(
  rootConfig: Record<string, unknown>,
  mode: "account" | "byok" | null,
  capability: ModelCapability
): ModelSelectionResolution {
  if (!mode) return { ok: false, code: "model_selection_unavailable" };
  return resolveAssignedModel({
    catalog: rootConfig as RuntimeModelCatalog,
    mode,
    activeAccountId: optionalString(asRecord(rootConfig.app).userId),
    capability
  });
}

function runtimeAssignmentMode(rootConfig: Record<string, unknown>): "account" | "byok" | null {
  const mode = optionalString(asRecord(rootConfig.app).userMode);
  return mode === "account" || mode === "byok" ? mode : null;
}

function llmProtocolSupported(protocol: ActualModelContext["protocol"]): boolean {
  return protocol === "openai-chat-completions"
    || protocol === "openai-responses"
    || protocol === "anthropic-messages"
    || protocol === "gemini-generate-content"
    || protocol === "bedrock-converse"
    || protocol === "memmy-account";
}

function embeddingProtocolSupported(protocol: ActualModelContext["protocol"]): boolean {
  return protocol === "openai-embeddings" || protocol === "memmy-account";
}


function normalizeAlgorithm(input: Record<string, unknown>): AlgorithmConfig {
  const capture = asRecord(input.capture);
  const reward = asRecord(input.reward);
  const feedback = asRecord(input.feedback);
  const negativeExperience = asRecord(input.negativeExperience);
  const l2 = asRecord(input.l2Induction);
  const l3 = asRecord(input.l3Abstraction);
  const skill = asRecord(input.skill);
  const session = asRecord(input.session);
  const l3FieldCognition = asRecord(input.l3FieldCognition);
  const retrieval = asRecord(input.retrieval);
  return {
    enableMemoryAdd: booleanValue(input.enableMemoryAdd, DEFAULT_MEMMY_CONFIG.algorithm.enableMemoryAdd),
    enableMemorySearch: booleanValue(input.enableMemorySearch, DEFAULT_MEMMY_CONFIG.algorithm.enableMemorySearch),
    enableUserMemoryRecall: booleanValue(input.enableUserMemoryRecall, DEFAULT_MEMMY_CONFIG.algorithm.enableUserMemoryRecall),
    enableQueryRewrite: booleanValue(input.enableQueryRewrite, DEFAULT_MEMMY_CONFIG.algorithm.enableQueryRewrite),
    capture: {
      maxTextChars: numberValue(capture.maxTextChars, DEFAULT_MEMMY_CONFIG.algorithm.capture.maxTextChars),
      maxToolOutputChars: numberValue(capture.maxToolOutputChars, DEFAULT_MEMMY_CONFIG.algorithm.capture.maxToolOutputChars),
      synthReflection: booleanValue(capture.synthReflection, DEFAULT_MEMMY_CONFIG.algorithm.capture.synthReflection),
      embedAfterCapture: booleanValue(capture.embedAfterCapture, DEFAULT_MEMMY_CONFIG.algorithm.capture.embedAfterCapture),
      alphaScoring: booleanValue(capture.alphaScoring, DEFAULT_MEMMY_CONFIG.algorithm.capture.alphaScoring),
      batchMode: captureBatchMode(capture.batchMode, DEFAULT_MEMMY_CONFIG.algorithm.capture.batchMode),
      batchThreshold: numberValue(capture.batchThreshold, DEFAULT_MEMMY_CONFIG.algorithm.capture.batchThreshold),
      reflectionContextMode: reflectionContextMode(capture.reflectionContextMode, DEFAULT_MEMMY_CONFIG.algorithm.capture.reflectionContextMode),
      longEpisodeReflectMode: longEpisodeReflectMode(capture.longEpisodeReflectMode, DEFAULT_MEMMY_CONFIG.algorithm.capture.longEpisodeReflectMode),
      downstreamStepCount: numberValue(capture.downstreamStepCount, DEFAULT_MEMMY_CONFIG.algorithm.capture.downstreamStepCount),
      taskContextMaxChars: numberValue(capture.taskContextMaxChars, DEFAULT_MEMMY_CONFIG.algorithm.capture.taskContextMaxChars),
      downstreamContextMaxChars: numberValue(capture.downstreamContextMaxChars, DEFAULT_MEMMY_CONFIG.algorithm.capture.downstreamContextMaxChars),
      downstreamPerStepMaxChars: numberValue(capture.downstreamPerStepMaxChars, DEFAULT_MEMMY_CONFIG.algorithm.capture.downstreamPerStepMaxChars),
      synthOutcomeMaxChars: numberValue(capture.synthOutcomeMaxChars, DEFAULT_MEMMY_CONFIG.algorithm.capture.synthOutcomeMaxChars),
      reflectionBatchWindowSize: numberValue(capture.reflectionBatchWindowSize, DEFAULT_MEMMY_CONFIG.algorithm.capture.reflectionBatchWindowSize),
      reflectionBatchOverlap: numberValue(capture.reflectionBatchOverlap, DEFAULT_MEMMY_CONFIG.algorithm.capture.reflectionBatchOverlap),
      reflectionBatchDegradedWindowSize: numberValue(capture.reflectionBatchDegradedWindowSize, DEFAULT_MEMMY_CONFIG.algorithm.capture.reflectionBatchDegradedWindowSize),
      reflectionBatchDegradedOverlap: numberValue(capture.reflectionBatchDegradedOverlap, DEFAULT_MEMMY_CONFIG.algorithm.capture.reflectionBatchDegradedOverlap),
      reflectionBatchPrimaryMaxRetries: numberValue(capture.reflectionBatchPrimaryMaxRetries, DEFAULT_MEMMY_CONFIG.algorithm.capture.reflectionBatchPrimaryMaxRetries),
      reflectionBatchDegradedMaxRetries: numberValue(capture.reflectionBatchDegradedMaxRetries, DEFAULT_MEMMY_CONFIG.algorithm.capture.reflectionBatchDegradedMaxRetries),
      reflectionBatchStepStateChars: numberValue(capture.reflectionBatchStepStateChars, DEFAULT_MEMMY_CONFIG.algorithm.capture.reflectionBatchStepStateChars),
      reflectionBatchStepThinkingChars: numberValue(capture.reflectionBatchStepThinkingChars, DEFAULT_MEMMY_CONFIG.algorithm.capture.reflectionBatchStepThinkingChars),
      reflectionBatchStepActionChars: numberValue(capture.reflectionBatchStepActionChars, DEFAULT_MEMMY_CONFIG.algorithm.capture.reflectionBatchStepActionChars),
      reflectionBatchToolInputChars: numberValue(capture.reflectionBatchToolInputChars, DEFAULT_MEMMY_CONFIG.algorithm.capture.reflectionBatchToolInputChars),
      reflectionBatchToolOutputChars: numberValue(capture.reflectionBatchToolOutputChars, DEFAULT_MEMMY_CONFIG.algorithm.capture.reflectionBatchToolOutputChars),
      reflectionBatchToolErrorChars: numberValue(capture.reflectionBatchToolErrorChars, DEFAULT_MEMMY_CONFIG.algorithm.capture.reflectionBatchToolErrorChars),
      reflectionBatchOutcomeChars: numberValue(capture.reflectionBatchOutcomeChars, DEFAULT_MEMMY_CONFIG.algorithm.capture.reflectionBatchOutcomeChars),
      reflectionBatchReflectionChars: numberValue(capture.reflectionBatchReflectionChars, DEFAULT_MEMMY_CONFIG.algorithm.capture.reflectionBatchReflectionChars)
    },
    reward: {
      llmScoring: booleanValue(reward.llmScoring, DEFAULT_MEMMY_CONFIG.algorithm.reward.llmScoring),
      gamma: numberValue(reward.gamma, DEFAULT_MEMMY_CONFIG.algorithm.reward.gamma),
      lambda: numberValue(reward.lambda, DEFAULT_MEMMY_CONFIG.algorithm.reward.lambda),
      delta: numberValue(reward.delta, DEFAULT_MEMMY_CONFIG.algorithm.reward.delta),
      tauSoftmax: numberValue(reward.tauSoftmax, DEFAULT_MEMMY_CONFIG.algorithm.reward.tauSoftmax),
      decayHalfLifeDays: numberValue(reward.decayHalfLifeDays, DEFAULT_MEMMY_CONFIG.algorithm.reward.decayHalfLifeDays),
      implicitThreshold: numberValue(reward.implicitThreshold, DEFAULT_MEMMY_CONFIG.algorithm.reward.implicitThreshold),
      feedbackWindowSec: numberValue(reward.feedbackWindowSec, DEFAULT_MEMMY_CONFIG.algorithm.reward.feedbackWindowSec),
      summaryMaxChars: numberValue(reward.summaryMaxChars, DEFAULT_MEMMY_CONFIG.algorithm.reward.summaryMaxChars),
      llmConcurrency: numberValue(reward.llmConcurrency, DEFAULT_MEMMY_CONFIG.algorithm.reward.llmConcurrency),
      minExchangesForCompletion: numberValue(
        reward.minExchangesForCompletion,
        DEFAULT_MEMMY_CONFIG.algorithm.reward.minExchangesForCompletion
      ),
      minContentCharsForCompletion: numberValue(
        reward.minContentCharsForCompletion,
        DEFAULT_MEMMY_CONFIG.algorithm.reward.minContentCharsForCompletion
      ),
      toolHeavyRatio: numberValue(reward.toolHeavyRatio, DEFAULT_MEMMY_CONFIG.algorithm.reward.toolHeavyRatio),
      minAssistantCharsForToolHeavy: numberValue(
        reward.minAssistantCharsForToolHeavy,
        DEFAULT_MEMMY_CONFIG.algorithm.reward.minAssistantCharsForToolHeavy
      )
    },
    feedback: {
      failureThreshold: numberValue(feedback.failureThreshold, DEFAULT_MEMMY_CONFIG.algorithm.feedback.failureThreshold),
      failureWindow: numberValue(feedback.failureWindow, DEFAULT_MEMMY_CONFIG.algorithm.feedback.failureWindow),
      valueDelta: numberValue(feedback.valueDelta, DEFAULT_MEMMY_CONFIG.algorithm.feedback.valueDelta),
      valueDistributionRepairEnabled: booleanValue(
        feedback.valueDistributionRepairEnabled,
        DEFAULT_MEMMY_CONFIG.algorithm.feedback.valueDistributionRepairEnabled
      ),
      minLowValueThreshold: numberValue(feedback.minLowValueThreshold, DEFAULT_MEMMY_CONFIG.algorithm.feedback.minLowValueThreshold),
      useLlm: booleanValue(feedback.useLlm, DEFAULT_MEMMY_CONFIG.algorithm.feedback.useLlm),
      attachToPolicy: booleanValue(feedback.attachToPolicy, DEFAULT_MEMMY_CONFIG.algorithm.feedback.attachToPolicy),
      cooldownMs: numberValue(feedback.cooldownMs, DEFAULT_MEMMY_CONFIG.algorithm.feedback.cooldownMs),
      traceCharCap: numberValue(feedback.traceCharCap, DEFAULT_MEMMY_CONFIG.algorithm.feedback.traceCharCap),
      evidenceLimit: numberValue(feedback.evidenceLimit, DEFAULT_MEMMY_CONFIG.algorithm.feedback.evidenceLimit)
    },
    negativeExperience: {
      enabled: booleanValue(
        negativeExperience.enabled,
        DEFAULT_MEMMY_CONFIG.algorithm.negativeExperience.enabled
      ),
      failureRTaskThreshold: numberValue(
        negativeExperience.failureRTaskThreshold,
        DEFAULT_MEMMY_CONFIG.algorithm.negativeExperience.failureRTaskThreshold
      ),
      maxAntiPatterns: numberValue(
        negativeExperience.maxAntiPatterns,
        DEFAULT_MEMMY_CONFIG.algorithm.negativeExperience.maxAntiPatterns
      ),
      maxPreferences: numberValue(
        negativeExperience.maxPreferences,
        DEFAULT_MEMMY_CONFIG.algorithm.negativeExperience.maxPreferences
      ),
      maxSourceIds: numberValue(
        negativeExperience.maxSourceIds,
        DEFAULT_MEMMY_CONFIG.algorithm.negativeExperience.maxSourceIds
      ),
      implicitConfidenceCap: numberValue(
        negativeExperience.implicitConfidenceCap,
        DEFAULT_MEMMY_CONFIG.algorithm.negativeExperience.implicitConfidenceCap
      )
    },
    l2Induction: {
      mode: l2.mode === "legacy" ? "legacy" : "unified",
      recallCosine: Math.max(-1, Math.min(1, numberValue(l2.recallCosine, 0.55))),
      recallTopK: Math.max(1, Math.floor(numberValue(l2.recallTopK, 5))),
      maxInputChars: Math.max(1_000, numberValue(l2.maxInputChars, 48_000)),
      maxOutputTokens: Math.max(256, numberValue(l2.maxOutputTokens, 8_192)),
      useLlm: booleanValue(l2.useLlm, DEFAULT_MEMMY_CONFIG.algorithm.l2Induction.useLlm),
      minEpisodesForInduction: numberValue(l2.minEpisodesForInduction, DEFAULT_MEMMY_CONFIG.algorithm.l2Induction.minEpisodesForInduction),
      minEpisodesForActivation: numberValue(l2.minEpisodesForActivation, DEFAULT_MEMMY_CONFIG.algorithm.l2Induction.minEpisodesForActivation),
      minSimilarity: numberValue(l2.minSimilarity, DEFAULT_MEMMY_CONFIG.algorithm.l2Induction.minSimilarity),
      candidateTtlDays: numberValue(l2.candidateTtlDays, DEFAULT_MEMMY_CONFIG.algorithm.l2Induction.candidateTtlDays),
      minTraceValue: numberValue(l2.minTraceValue, DEFAULT_MEMMY_CONFIG.algorithm.l2Induction.minTraceValue),
      minGain: numberValue(l2.minGain, DEFAULT_MEMMY_CONFIG.algorithm.l2Induction.minGain),
      archiveGain: numberValue(l2.archiveGain, DEFAULT_MEMMY_CONFIG.algorithm.l2Induction.archiveGain),
      traceCharCap: numberValue(l2.traceCharCap, DEFAULT_MEMMY_CONFIG.algorithm.l2Induction.traceCharCap),
      tauSoftmax: numberValue(l2.tauSoftmax, DEFAULT_MEMMY_CONFIG.algorithm.l2Induction.tauSoftmax),
      gainEmaAlpha: numberValue(l2.gainEmaAlpha, DEFAULT_MEMMY_CONFIG.algorithm.l2Induction.gainEmaAlpha)
    },
    l3Abstraction: {
      useLlm: booleanValue(l3.useLlm, DEFAULT_MEMMY_CONFIG.algorithm.l3Abstraction.useLlm),
      minPolicies: numberValue(l3.minPolicies, DEFAULT_MEMMY_CONFIG.algorithm.l3Abstraction.minPolicies),
      minPolicyGain: numberValue(l3.minPolicyGain, DEFAULT_MEMMY_CONFIG.algorithm.l3Abstraction.minPolicyGain),
      minPolicySupport: numberValue(l3.minPolicySupport, DEFAULT_MEMMY_CONFIG.algorithm.l3Abstraction.minPolicySupport),
      clusterMinSimilarity: numberValue(l3.clusterMinSimilarity, DEFAULT_MEMMY_CONFIG.algorithm.l3Abstraction.clusterMinSimilarity),
      policyCharCap: numberValue(l3.policyCharCap, DEFAULT_MEMMY_CONFIG.algorithm.l3Abstraction.policyCharCap),
      traceCharCap: numberValue(l3.traceCharCap, DEFAULT_MEMMY_CONFIG.algorithm.l3Abstraction.traceCharCap),
      traceEvidencePerPolicy: numberValue(l3.traceEvidencePerPolicy, DEFAULT_MEMMY_CONFIG.algorithm.l3Abstraction.traceEvidencePerPolicy),
      cooldownDays: numberValue(l3.cooldownDays, DEFAULT_MEMMY_CONFIG.algorithm.l3Abstraction.cooldownDays),
      confidenceDelta: numberValue(l3.confidenceDelta, DEFAULT_MEMMY_CONFIG.algorithm.l3Abstraction.confidenceDelta),
      minConfidenceForRetrieval: numberValue(l3.minConfidenceForRetrieval, DEFAULT_MEMMY_CONFIG.algorithm.l3Abstraction.minConfidenceForRetrieval)
    },
    skill: {
      useLlm: booleanValue(skill.useLlm, DEFAULT_MEMMY_CONFIG.algorithm.skill.useLlm),
      minEtaForRetrieval: numberValue(skill.minEtaForRetrieval, DEFAULT_MEMMY_CONFIG.algorithm.skill.minEtaForRetrieval),
      minSupport: numberValue(skill.minSupport, DEFAULT_MEMMY_CONFIG.algorithm.skill.minSupport),
      minGain: numberValue(skill.minGain, DEFAULT_MEMMY_CONFIG.algorithm.skill.minGain),
      candidateTrials: numberValue(skill.candidateTrials, DEFAULT_MEMMY_CONFIG.algorithm.skill.candidateTrials),
      cooldownMs: numberValue(skill.cooldownMs, DEFAULT_MEMMY_CONFIG.algorithm.skill.cooldownMs),
      traceCharCap: numberValue(skill.traceCharCap, DEFAULT_MEMMY_CONFIG.algorithm.skill.traceCharCap),
      evidenceLimit: numberValue(skill.evidenceLimit, DEFAULT_MEMMY_CONFIG.algorithm.skill.evidenceLimit),
      etaDelta: numberValue(skill.etaDelta, DEFAULT_MEMMY_CONFIG.algorithm.skill.etaDelta),
      archiveEta: numberValue(skill.archiveEta, DEFAULT_MEMMY_CONFIG.algorithm.skill.archiveEta),
      repairCandidateMinEta: numberValue(skill.repairCandidateMinEta, DEFAULT_MEMMY_CONFIG.algorithm.skill.repairCandidateMinEta),
      outputLanguageMode: skillOutputLanguageMode(skill.outputLanguageMode, DEFAULT_MEMMY_CONFIG.algorithm.skill.outputLanguageMode),
      outcomeRTaskSuccessThreshold: numberValue(skill.outcomeRTaskSuccessThreshold, DEFAULT_MEMMY_CONFIG.algorithm.skill.outcomeRTaskSuccessThreshold),
      outcomeRTaskFailureThreshold: numberValue(skill.outcomeRTaskFailureThreshold, DEFAULT_MEMMY_CONFIG.algorithm.skill.outcomeRTaskFailureThreshold),
      failureEpisodeScorePenalty: numberValue(skill.failureEpisodeScorePenalty, DEFAULT_MEMMY_CONFIG.algorithm.skill.failureEpisodeScorePenalty),
      failureEpisodeMaxRatio: numberValue(skill.failureEpisodeMaxRatio, DEFAULT_MEMMY_CONFIG.algorithm.skill.failureEpisodeMaxRatio),
      directFromTrace: booleanValue(skill.directFromTrace, DEFAULT_MEMMY_CONFIG.algorithm.skill.directFromTrace),
      clusterJoinThreshold: numberValue(skill.clusterJoinThreshold, DEFAULT_MEMMY_CONFIG.algorithm.skill.clusterJoinThreshold),
      clusterJoinThresholdEmpty: numberValue(skill.clusterJoinThresholdEmpty, DEFAULT_MEMMY_CONFIG.algorithm.skill.clusterJoinThresholdEmpty),
      toolJaccardFloor: numberValue(skill.toolJaccardFloor, DEFAULT_MEMMY_CONFIG.algorithm.skill.toolJaccardFloor),
      artifactJaccardFloor: numberValue(skill.artifactJaccardFloor, DEFAULT_MEMMY_CONFIG.algorithm.skill.artifactJaccardFloor),
      batchSuccessLimit: numberValue(skill.batchSuccessLimit, DEFAULT_MEMMY_CONFIG.algorithm.skill.batchSuccessLimit),
      batchFailureLimit: numberValue(skill.batchFailureLimit, DEFAULT_MEMMY_CONFIG.algorithm.skill.batchFailureLimit)
    },
    session: {
      followUpMode: "merge_follow_ups",
      mergeMaxGapMs: numberValue(session.mergeMaxGapMs, DEFAULT_MEMMY_CONFIG.algorithm.session.mergeMaxGapMs),
      turnJudge: booleanValue(session.turnJudge, DEFAULT_MEMMY_CONFIG.algorithm.session.turnJudge),
      turnJudgeKeepInput: booleanValue(session.turnJudgeKeepInput, DEFAULT_MEMMY_CONFIG.algorithm.session.turnJudgeKeepInput)
    },
    l3FieldCognition: {
      enabled: booleanValue(l3FieldCognition.enabled, DEFAULT_MEMMY_CONFIG.algorithm.l3FieldCognition.enabled),
      inactiveRetentionDays: numberValue(
        l3FieldCognition.inactiveRetentionDays,
        DEFAULT_MEMMY_CONFIG.algorithm.l3FieldCognition.inactiveRetentionDays
      )
    },
    retrieval: {
      tier1TopK: numberValue(retrieval.tier1TopK, DEFAULT_MEMMY_CONFIG.algorithm.retrieval.tier1TopK),
      tier2TopK: numberValue(retrieval.tier2TopK, DEFAULT_MEMMY_CONFIG.algorithm.retrieval.tier2TopK),
      tier3TopK: numberValue(retrieval.tier3TopK, DEFAULT_MEMMY_CONFIG.algorithm.retrieval.tier3TopK),
      candidatePoolFactor: numberValue(retrieval.candidatePoolFactor, DEFAULT_MEMMY_CONFIG.algorithm.retrieval.candidatePoolFactor),
      weightCosine: numberValue(retrieval.weightCosine, DEFAULT_MEMMY_CONFIG.algorithm.retrieval.weightCosine),
      weightPriority: numberValue(retrieval.weightPriority, DEFAULT_MEMMY_CONFIG.algorithm.retrieval.weightPriority),
      mmrLambda: numberValue(retrieval.mmrLambda, DEFAULT_MEMMY_CONFIG.algorithm.retrieval.mmrLambda),
      rrfConstant: numberValue(retrieval.rrfConstant, DEFAULT_MEMMY_CONFIG.algorithm.retrieval.rrfConstant),
      relativeThresholdFloor: numberValue(retrieval.relativeThresholdFloor, DEFAULT_MEMMY_CONFIG.algorithm.retrieval.relativeThresholdFloor),
      minRecallScore: numberValue(retrieval.minRecallScore, DEFAULT_MEMMY_CONFIG.algorithm.retrieval.minRecallScore),
      minSkillEta: numberValue(retrieval.minSkillEta, DEFAULT_MEMMY_CONFIG.algorithm.retrieval.minSkillEta),
      minTraceSim: numberValue(retrieval.minTraceSim, DEFAULT_MEMMY_CONFIG.algorithm.retrieval.minTraceSim),
      episodeGoalMinSim: numberValue(retrieval.episodeGoalMinSim, DEFAULT_MEMMY_CONFIG.algorithm.retrieval.episodeGoalMinSim),
      includeLowValue: booleanValue(retrieval.includeLowValue, DEFAULT_MEMMY_CONFIG.algorithm.retrieval.includeLowValue),
      tagFilter: retrievalTagFilter(retrieval.tagFilter, DEFAULT_MEMMY_CONFIG.algorithm.retrieval.tagFilter),
      keywordTopK: numberValue(retrieval.keywordTopK, DEFAULT_MEMMY_CONFIG.algorithm.retrieval.keywordTopK),
      skillEtaBlend: numberValue(retrieval.skillEtaBlend, DEFAULT_MEMMY_CONFIG.algorithm.retrieval.skillEtaBlend),
      smartSeed: booleanValue(retrieval.smartSeed, DEFAULT_MEMMY_CONFIG.algorithm.retrieval.smartSeed),
      smartSeedRatio: numberValue(retrieval.smartSeedRatio, DEFAULT_MEMMY_CONFIG.algorithm.retrieval.smartSeedRatio),
      multiChannelBypass: booleanValue(retrieval.multiChannelBypass, DEFAULT_MEMMY_CONFIG.algorithm.retrieval.multiChannelBypass),
      skillInjectionMode: skillInjectionMode(retrieval.skillInjectionMode, DEFAULT_MEMMY_CONFIG.algorithm.retrieval.skillInjectionMode),
      skillSummaryChars: numberValue(retrieval.skillSummaryChars, DEFAULT_MEMMY_CONFIG.algorithm.retrieval.skillSummaryChars),
      skillFullMaxChars: numberValue(retrieval.skillFullMaxChars, DEFAULT_MEMMY_CONFIG.algorithm.retrieval.skillFullMaxChars),
      llmFilterEnabled: booleanValue(retrieval.llmFilterEnabled, DEFAULT_MEMMY_CONFIG.algorithm.retrieval.llmFilterEnabled),
      llmFilterMaxKeep: numberValue(retrieval.llmFilterMaxKeep, DEFAULT_MEMMY_CONFIG.algorithm.retrieval.llmFilterMaxKeep),
      llmFilterFallbackMaxKeep: numberValue(retrieval.llmFilterFallbackMaxKeep, DEFAULT_MEMMY_CONFIG.algorithm.retrieval.llmFilterFallbackMaxKeep),
      llmFilterMinCandidates: numberValue(retrieval.llmFilterMinCandidates, DEFAULT_MEMMY_CONFIG.algorithm.retrieval.llmFilterMinCandidates),
      llmFilterCandidateBodyChars: numberValue(retrieval.llmFilterCandidateBodyChars, DEFAULT_MEMMY_CONFIG.algorithm.retrieval.llmFilterCandidateBodyChars),
      queryExtractHistoryTurns: numberValue(retrieval.queryExtractHistoryTurns, DEFAULT_MEMMY_CONFIG.algorithm.retrieval.queryExtractHistoryTurns),
      queryExtractHistoryTextChars: numberValue(retrieval.queryExtractHistoryTextChars, DEFAULT_MEMMY_CONFIG.algorithm.retrieval.queryExtractHistoryTextChars),
      readOnlyInjectionProfile: readOnlyInjectionProfile(
        retrieval.readOnlyInjectionProfile,
        DEFAULT_MEMMY_CONFIG.algorithm.retrieval.readOnlyInjectionProfile
      )
    }
  };
}

function memoryDomainName(value: unknown, fallback: MemoryDomainName): MemoryDomainName {
  const domain = optionalString(value);
  if (domain === "" || domain === "research") return domain;
  return fallback;
}

function readOnlyInjectionProfile(
  value: unknown,
  fallback: ReadOnlyInjectionProfile
): ReadOnlyInjectionProfile {
  const profile = optionalString(value);
  if (
    profile === "all" ||
    profile === "experience" ||
    profile === "skill" ||
    profile === "skill_experience"
  ) {
    return profile;
  }
  return fallback;
}

function skillOutputLanguageMode(value: unknown, fallback: "follow_policy" | "zh" | "en"): "follow_policy" | "zh" | "en" {
  const mode = optionalString(value);
  if (mode === "follow_policy" || mode === "zh" || mode === "en") return mode;
  return fallback;
}

function retrievalTagFilter(value: unknown, fallback: "auto" | "on" | "off"): "auto" | "on" | "off" {
  const mode = optionalString(value);
  if (mode === "auto" || mode === "on" || mode === "off") return mode;
  return fallback;
}

function skillInjectionMode(value: unknown, fallback: "summary" | "full"): "summary" | "full" {
  const mode = optionalString(value);
  if (mode === "summary" || mode === "full") return mode;
  return fallback;
}

function llmProvider(value: unknown, fallback: LlmProviderName): LlmProviderName {
  const provider = optionalString(value) as LlmProviderName | undefined;
  if (
    provider === "" ||
    provider === "local_only" ||
    provider === "openai_compatible" ||
    provider === "openai_responses" ||
    provider === "gemini" ||
    provider === "anthropic" ||
    provider === "bedrock" ||
    provider === "host"
  ) {
    return provider;
  }
  return fallback;
}

function llmVendor(value: unknown, fallback: LlmVendorName): LlmVendorName {
  const vendor = optionalString(value) as LlmVendorName | undefined;
  if (
    vendor === "" ||
    vendor === "openai_compatible" ||
    vendor === "anthropic" ||
    vendor === "google" ||
    vendor === "deepseek" ||
    vendor === "zhipu" ||
    vendor === "qwen" ||
    vendor === "kimi" ||
    vendor === "minimax" ||
    vendor === "baidu" ||
    vendor === "doubao" ||
    vendor === "stepfun" ||
    vendor === "xiaomi"
  ) {
    return vendor;
  }
  return fallback;
}

function embeddingProvider(value: unknown, fallback: EmbeddingProviderName): EmbeddingProviderName {
  const provider = optionalString(value) as EmbeddingProviderName | undefined;
  if (
    provider === "local" ||
    provider === "openai_compatible" ||
    provider === "gemini" ||
    provider === "cohere" ||
    provider === "voyage" ||
    provider === "mistral"
  ) {
    return provider;
  }
  return fallback;
}

function storageMode(value: unknown, fallback: StorageModeName): StorageModeName {
  const mode = optionalString(value) as StorageModeName | undefined;
  if (mode === "local" || mode === "cloud" || mode === "dev") {
    return mode;
  }
  return fallback;
}

function memoryRoleRouting(
  value: unknown,
  fallback: MemoryRoleRoutingName
): MemoryRoleRoutingName {
  const routing = optionalString(value);
  return routing === "follow" || routing === "fixed" ? routing : fallback;
}

function memoryEmbeddingMode(
  value: unknown,
  fallback: MemoryEmbeddingModeName
): MemoryEmbeddingModeName {
  const mode = optionalString(value);
  return mode === "cloud" || mode === "local" || mode === "custom"
    ? mode
    : fallback;
}

function storageBackend(value: unknown, fallback: StorageBackendName): StorageBackendName {
  const backend = optionalString(value) as StorageBackendName | undefined;
  if (backend === "sqlite" || backend === "openmem-cloud-rest") {
    return backend;
  }
  return fallback;
}

function captureBatchMode(value: unknown, fallback: CaptureBatchMode): CaptureBatchMode {
  const mode = optionalString(value) as CaptureBatchMode | undefined;
  if (mode === "windowed") {
    return mode;
  }
  return fallback;
}

function reflectionContextMode(value: unknown, fallback: ReflectionContextMode): ReflectionContextMode {
  const mode = optionalString(value) as ReflectionContextMode | undefined;
  if (mode === "none" || mode === "task" || mode === "downstream" || mode === "task_downstream") {
    return mode;
  }
  return fallback;
}

function longEpisodeReflectMode(value: unknown, fallback: LongEpisodeReflectMode): LongEpisodeReflectMode {
  const mode = optionalString(value) as LongEpisodeReflectMode | undefined;
  if (mode === "per_step_parallel" || mode === "per_step_downstream") {
    return mode;
  }
  return fallback;
}

function deepMerge(...values: Array<Record<string, unknown>>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const value of values) {
    for (const [key, next] of Object.entries(value)) {
      const current = out[key];
      out[key] = isRecord(current) && isRecord(next)
        ? deepMerge(current, next)
        : next;
    }
  }
  return out;
}

function compactRecord(input: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(input).filter(([, value]) =>
      value !== undefined &&
      (!isRecord(value) || Object.keys(value).length > 0)
    )
  );
}

function numberEnv(name: string): number | undefined {
  const value = process.env[name];
  if (!value) return undefined;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function booleanEnv(name: string): boolean | undefined {
  const value = process.env[name]?.trim().toLowerCase();
  if (!value) return undefined;
  if (value === "1" || value === "true" || value === "yes" || value === "on") return true;
  if (value === "0" || value === "false" || value === "no" || value === "off") return false;
  return undefined;
}

function optionalString(value: unknown): string | undefined {
  return typeof value === "string" ? expandEnvString(value) : undefined;
}

function stringRecord(value: unknown): Record<string, string> | undefined {
  if (!isRecord(value)) return undefined;
  const entries = Object.entries(value);
  return entries.every((entry): entry is [string, string] => typeof entry[1] === "string")
    ? Object.fromEntries(entries)
    : undefined;
}

function unknownRecord(value: unknown): Record<string, unknown> | undefined {
  return isRecord(value) ? { ...value } : undefined;
}

function actualModelContext(value: unknown): ActualModelContext | undefined {
  if (!isRecord(value) || !Array.isArray(value.capabilities)) return undefined;
  return value as unknown as ActualModelContext;
}

function optionalPathString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const expanded = expandEnvString(value);
  return expanded === "~" || expanded.startsWith("~/")
    ? join(homedir(), expanded.slice(2))
    : expanded;
}

function expandEnvString(value: string): string {
  return value.replace(/\$\{([A-Z0-9_]+)\}/g, (_match, name: string) => process.env[name] ?? "");
}

function numberValue(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function positiveInteger(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? Math.floor(value)
    : undefined;
}

function booleanValue(value: unknown, fallback: boolean): boolean {
  return typeof value === "boolean" ? value : fallback;
}

function asRecord(value: unknown): Record<string, unknown> {
  return isRecord(value) ? value : {};
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
