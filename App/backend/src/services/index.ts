import { ProjectMemoryService } from "./project-memory/service.js";
import { getActiveAccountUuid } from "../infrastructure/app-state-store/account-context.js";
import { createPluginSkillContentService, type PluginSkillContentService } from "./plugin-skill-content-service.js";
import { MEMMY_VERSION } from "../project-version.js";
import { createGeneratedPluginSkills } from "./plugin-generated-skills.js";
import { createPluginNativeHostServices } from "./plugin-native-host-services.js";
import { createPluginUpdateService } from "./plugin-update-service.js";
import type { AccountChannel } from "@memmy/local-api-contracts";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { isPublicHttpDevelopmentCloud, resolveCloudClientConfig, resolvePluginRegistryBaseUrl } from "../config/service-urls.js";
import type { AppStateStore } from "../infrastructure/app-state-store/index.js";
import { type MemmyConfigWriter } from "../infrastructure/memmy-config/index.js";
import type { ScanPreferencesStore } from "../infrastructure/memmy-config/agent-access.js";
import type { AgentAdapterRegistry } from "../adapters/outbound/agent-adapter/index.js";
import {
  createBuiltinOnboardingInsightSamplers,
  createSourceRegistryOnboardingConversationWindowReader
} from "../adapters/outbound/agent-source/onboarding-insight-samplers.js";
import type { SourceRegistry } from "@memmy/agent-source-readers/adapters/source-registry";
import { createHttpMemmyAgentAdminClient } from "../adapters/outbound/memmy-agent-admin-client/http-memmy-agent-admin-client.js";
import type { MemmyAgentAdminClient } from "../adapters/outbound/memmy-agent-admin-client/index.js";
import type { SkillTargetRegistry } from "../adapters/outbound/skill-writer/target-registry.js";
import type { CloudClient } from "../adapters/outbound/cloud-client/index.js";
import type { MemoryClient } from "../adapters/outbound/memory-client/index.js";
import {
  createCommandPluginAdapter,
  createHttpPluginAdapter,
  createMcpPluginAdapter,
  createPluginRuntimeHost,
  PluginAdapterRegistry,
  type PluginHostServiceInvoker
} from "../adapters/outbound/plugin-runtime/index.js";
import { createPluginArtifactManager, type PluginArtifactManager } from "../adapters/outbound/plugin-artifact/index.js";
import { createPluginSkillManager } from "../adapters/outbound/plugin-skill/index.js";
import type { PluginRegistry } from "../adapters/outbound/plugin-registry/index.js";
import type { PermissionManager } from "../permission/index.js";
import {
  createAgentSourceLifecycleAnalytics,
  resolveLoggedInAnalyticsUserId,
} from "../analytics/agent-source-analytics.js";
import { createMemoryDesktopAddAnalytics } from "../analytics/memory-add-analytics.js";
import { createToolConnectionAnalytics } from "../analytics/tool-connection-analytics.js";
import { createAgentSourceService, type AgentSourceService } from "./agent-source-service.js";
import { createAgentSourceAutoInjectService, type AgentSourceAutoInjectService } from "./agent-source-auto-inject-service.js";
import { createBuiltinAgentSourceRegistry } from "./builtin-agent-source-registry.js";
import { createBuiltinSkillTargetRegistry } from "./builtin-skill-target-registry.js";
import { createAppConfigService, type AppConfigService } from "./app-config-service.js";
import { createPersonalToolsRepository, type PersonalToolsRepository } from "../infrastructure/app-state-store/repositories/personal-tools-repo.js";
import { createAccountService, type AccountService } from "./account-service.js";
import { createCreditsService, type CreditsService } from "./credits-service.js";
import { createAsrService, type AsrService } from "./asr-service.js";
import { createAsrStreamService, type AsrStreamService } from "./asr-stream-service.js";
import { createTokenQuotaService, type TokenQuotaService } from "./token-quota-service.js";
import {
  createByokTokenUsageService,
  type ByokTokenUsageService
} from "./byok-token-usage-service.js";
import {
  createBootstrapService,
  type BootstrapScenario,
  type BootstrapService
} from "./bootstrap-service.js";
import { createChannelService, type ChannelService } from "./channel-service.js";
import { createIntegrationService, type IntegrationService } from "./integration-service.js";
import { createIngestionService, type IngestionService } from "./ingestion-service.js";
import { createLocalDataService, type LocalDataService } from "./local-data-service.js";
import { createMemoryDetailService, type MemoryDetailService } from "./memory-detail-service.js";
import {
  createOnboardingInsightService,
  type OnboardingInsightAgentTaskModelResolver,
  type OnboardingInsightService
} from "./onboarding-insight-service.js";
import { createOnboardingFirstReportMemoryWriter } from "./onboarding-first-report-memory-writer.js";
import { createPanelService, type PanelService } from "./panel-service.js";
import { ProjectActivity } from "./project-memory/activity.js";
import { createProgressBus, type ProgressBus } from "./progress-bus.js";
import { createSearchService, type SearchService } from "./search-service.js";
import { createSessionService, type SessionService } from "./session-service.js";
import {
  createSkillDistributionService,
  type SkillDistributionService
} from "./skill-distribution-service.js";
import { readCollabAgentAccess } from "./collab-agent-access.js";
import { createTurnService, type TurnService } from "./turn-service.js";
import {
  createProjectInstructionsService,
  type ProjectInstructionsService
} from "./project-instructions-service.js";
import {
  createCollabInstructionsService,
  type CollabInstructionsService
} from "./collab-instructions-service.js";
import { createPluginService, type PluginRuntimeHost, type PluginService } from "./plugin-service.js";
import { createPluginLocalArtifactService } from "./plugin-local-artifact-service.js";
import { createPluginModelInferenceService } from "./plugin-model-inference-service.js";
import { entitledPluginIds, reconcileEntitledPlugins } from "./plugin-entitlement-reconcile-service.js";
import { createPluginAsrService } from "./plugin-asr-service.js";
import { createPluginAssetKeyService } from "./plugin-asset-key-service.js";
import { createPluginHostServiceRouter } from "./plugin-host-service-router.js";
import { resolvePluginModelSelection } from "./plugin-model-policy.js";

export interface BackendServices {
  projectMemory: ProjectMemoryService;
  generatedSkills?: ReturnType<typeof createGeneratedPluginSkills>;
  credits: CreditsService;
  memoryClient: MemoryClient;
  agentAdapterRegistry: AgentAdapterRegistry;
  bootstrap: BootstrapService;
  appConfig: AppConfigService;
  account: AccountService;
  /** Integrations. */
  integrations: IntegrationService;
  personalTools: PersonalToolsRepository;
  /** Channels. */
  channels: ChannelService;
  localData: LocalDataService;
  agentSources: AgentSourceService;
  agentSourceAutoInject: AgentSourceAutoInjectService;
  onboardingInsight: OnboardingInsightService;
  progressBus: ProgressBus;
  session: SessionService;
  turn: TurnService;
  search: SearchService;
  memoryDetail: MemoryDetailService;
  panel: PanelService;
  byokTokenUsage: ByokTokenUsageService;
  /** Asr. */
  asr: AsrService;
  /** Live ASR stream relay to the Cloud. */
  asrStream: AsrStreamService;
  /** Token quota. */
  tokenQuota: TokenQuotaService;
  /** 本机项目的项目指令：按文件夹归属，只属于这台电脑。 */
  projectInstructions: ProjectInstructionsService;
  /** 协作项目指令的本机缓存：按云端项目 id 归属，只读于任务注入。 */
  collabInstructions: CollabInstructionsService;
  /** Third-party plugins. */
  plugins: PluginService;
  pluginLifecycle?: { start(): Promise<void>; startUpdates(): void; close(): Promise<void> };
  /** 给其他 Agent 写技能的入口：协作项目的 `memmy-project` 由授权状态决定装与不装。 */
  skillDistribution: SkillDistributionService;
  pluginSkillContent?: PluginSkillContentService;
}

export interface CreateBackendServicesOptions {
  appStateStore: AppStateStore;
  agentAdapterRegistry: AgentAdapterRegistry;
  memoryClient: MemoryClient;
  cloudClient: CloudClient;
  permissionManager: PermissionManager;
  bootstrapScenario?: BootstrapScenario;
  timeZone?: string;
  sourceRegistry?: SourceRegistry;
  ingestionService?: IngestionService;
  skillDistributionService?: SkillDistributionService;
  skillTargetRegistry?: SkillTargetRegistry;
  progressBus?: ProgressBus;
  pluginRegistry?: PluginRegistry;
  pluginArtifactManager?: PluginArtifactManager;
  /** Canonical resource roots trusted to provide immutable bundled plugin archives. */
  trustedBundledPluginRoots?: readonly string[];
  pluginRuntimeHost?: PluginRuntimeHost;
  pluginPlatform?: NodeJS.Platform;
  trustedNativeRegistryOrigins?: readonly string[];
  agentGatewayReady?: Promise<void>;
  personalToolsChanged?: () => Promise<void>;
  /** Optional Host-service dispatcher, primarily for embedding and tests. */
  pluginHostServices?: PluginHostServiceInvoker;
  /** Exact hosts local command plugins may request. Defaults to MEMMY_COMMAND_PLUGIN_NETWORK_ALLOWLIST. */
  commandPluginNetworkAllowlist?: readonly string[];
  /** Memmy config writer. */
  memmyConfigWriter?: MemmyConfigWriter;
  /** Memmy config path. */
  memmyConfigPath?: string;
  /** Memmy agent admin client. */
  memmyAgentAdminClient?: MemmyAgentAdminClient;
  /** Memmy agent admin bootstrap secret. */
  memmyAgentAdminBootstrapSecret?: string | null;
  /** Verification channel supported by the current desktop package. */
  accountChannel?: AccountChannel;
  scanPreferencesStore?: ScanPreferencesStore;
}

/** Exact network surface required by the first-party literature-review Providers. */
export const DEFAULT_COMMAND_PLUGIN_NETWORK_ALLOWLIST = [
  "export.arxiv.org",
  "arxiv.org",
  "eutils.ncbi.nlm.nih.gov",
  "pmc.ncbi.nlm.nih.gov",
  "api.openalex.org",
  "api.crossref.org"
] as const;

export function createBackendServices(options: CreateBackendServicesOptions): BackendServices {
  const progressBus = options.progressBus ?? createProgressBus();
  const memmyConfigWriter = options.memmyConfigWriter ?? createUnavailableMemmyConfigWriter();
  const accountSessionRepository = options.appStateStore.repositories.accountSession;
  const pluginRepository = options.appStateStore.repositories.plugins;
  const cloudBaseUrl = resolveCloudClientConfig(process.env).baseUrl;
  const pluginRegistryBaseUrl = resolvePluginRegistryBaseUrl(process.env);
  const privateCloudPluginsEnabled = !isPublicHttpDevelopmentCloud(process.env, cloudBaseUrl);
  const isEntitlementGranted = (entitlement: string) => accountSessionRepository.getEntitlements().includes(entitlement);
  /** Lets the plugin registry gate entitlement-restricted releases and downloads. */
  const pluginRegistryAuthHeaders = (): Record<string, string> => {
    const cloudUuid = accountSessionRepository.getCloudUuid();
    return cloudUuid ? { authorization: `Bearer ${cloudUuid}` } : {};
  };
  const asrService = createAsrService({
    bootstrapRepository: options.appStateStore.repositories.bootstrap,
    accountSessionRepository: options.appStateStore.repositories.accountSession,
    memmyConfigWriter,
    cloudClient: options.cloudClient
  });
  const asrStreamService = createAsrStreamService({
    getSession: asrService.getSession,
    bootstrapRepository: options.appStateStore.repositories.bootstrap,
    accountSessionRepository: options.appStateStore.repositories.accountSession,
    cloudBaseUrl
  });
  const agentWorkspace = resolveAgentWorkspace(process.env);
  const uploadedMediaRoot = join(resolveAgentDataRoot(process.env), "media");
  // Plugins may read user-provided inputs anywhere in the default workspace,
  // including recordings and future Host-owned input folders. Writes remain
  // confined to plugin-data and the artifact-host publishing service.
  const pluginFileInputRoots = [uploadedMediaRoot, agentWorkspace];
  // ASR only needs audio upload locations; do not let it turn an arbitrary
  // workspace file into a base64 cloud request merely because it has a path.
  const pluginAudioRoots = [uploadedMediaRoot, join(agentWorkspace, "recordings")];
  const pluginSkillBaseUrl = pluginRegistryBaseUrl ?? (privateCloudPluginsEnabled ? cloudBaseUrl : undefined);
  const pluginSkillContent = pluginSkillBaseUrl ? createPluginSkillContentService({
    baseUrl: pluginSkillBaseUrl,
    getPlugin: (id) => plugins.list().find(plugin => plugin.id === id) ?? null,
    authHeaders: pluginRegistryAuthHeaders
  }) : undefined;
  const pluginModelInference = createPluginModelInferenceService({
    resolveModel: (pluginId, requestedPreset) => resolvePluginModelSelection({
      accountOnly: pluginRepository.get(pluginId)?.manifest.modelPolicy?.requiredSource === "account",
      userMode: options.appStateStore.repositories.bootstrap.getAppSettings().userMode,
      account: accountSessionRepository.get(),
      requestedPreset,
      resolveAssignedModel: memmyConfigWriter.resolveAssignedModel
    }),
    embeddingInference: options.memoryClient.embeddingInference
      ? (input, inferenceOptions) => options.memoryClient.embeddingInference!(input, inferenceOptions)
      : undefined
  });
  const memmyAgentAdminClient =
    options.memmyAgentAdminClient ??
    createHttpMemmyAgentAdminClient({ bootstrapSecret: options.memmyAgentAdminBootstrapSecret });
  const pluginDataRoot = join(dirname(options.appStateStore.databasePath), "plugin-data");
  const generated = createGeneratedPluginSkills(pluginDataRoot,
    join(dirname(options.appStateStore.databasePath), "plugin-skills", "active.json"), join(agentWorkspace, "skills"));
  const native = createPluginNativeHostServices({ repository: pluginRepository, admin: memmyAgentAdminClient,
    dataRoot: pluginDataRoot, legacyDataRoot: join(resolveAgentDataRoot(process.env), "plugin-data"), generated,
    language: () => options.appStateStore.repositories.bootstrap.getAppSettings().language });
  const pluginHostServices = options.pluginHostServices ?? createPluginHostServiceRouter([
    { services: ["model-inference", "embedding-inference"], invoker: pluginModelInference },
    ...(privateCloudPluginsEnabled ? [{
      services: ["asset-key"],
      invoker: createPluginAssetKeyService({
        baseUrl: cloudBaseUrl,
        getPlugin: (id) => pluginRepository.get(id),
        authHeaders: pluginRegistryAuthHeaders,
        isEntitlementGranted
      })
    }] : []),
    {
      services: ["asr"],
      invoker: createPluginAsrService({ asr: asrService, audioRoots: pluginAudioRoots })
    },
    { services: ["plugin-context", "skills", "event-sessions"], invoker: native.hostServices }
  ]);
  const staticPluginSkills = createPluginSkillManager({ skillsRoot: join(agentWorkspace, "skills") });
  const pluginSkills = {
    async activate(plugin: import("../adapters/outbound/plugin-runtime/types.js").PluginRuntimeRecord) {
      await generated.assertStaticNames(plugin.id, (plugin.manifest.skills ?? []).map(skill => skill.id));
      await staticPluginSkills.activate(plugin);
    },
    deactivate: (id: string) => staticPluginSkills.deactivate(id)
  };
  const trustedNativeOrigins = [...(options.trustedNativeRegistryOrigins ?? (privateCloudPluginsEnabled ? [new URL(cloudBaseUrl).origin] : []))];
  if (process.env.MEMMY_TRUST_LOCAL_PLUGIN_REGISTRY === "1" && process.env.MEMMY_PLUGIN_REGISTRY_URL) {
    const local = new URL(process.env.MEMMY_PLUGIN_REGISTRY_URL);
    if (local.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(local.hostname)) {
      trustedNativeOrigins.push(local.origin);
    }
  }
  const pluginRuntimeHost = options.pluginRuntimeHost ?? createPluginRuntimeHost(new PluginAdapterRegistry([
    createMcpPluginAdapter({ platform: options.pluginPlatform, pluginDataRoot,
      trustedNativeOrigins, hostServices: pluginHostServices, onExit(id, expected) {
      if (expected) return;
      void pluginRuntimeHost.deactivate(id).catch(() => undefined);
      const record = pluginRepository.get(id);
      if (record && ["active", "enabling"].includes(record.state)) pluginRepository.setState(id, "failed", "Plugin process exited");
      void Promise.allSettled([native.release(id), pluginSkills.deactivate(id)]);
    } }),
    createHttpPluginAdapter(),
    createCommandPluginAdapter({
      allowedNetworkHosts: options.commandPluginNetworkAllowlist ?? resolveCommandPluginNetworkAllowlist(process.env),
      fileInputRoots: pluginFileInputRoots,
      pluginDataRoot: join(dirname(options.appStateStore.databasePath), "plugin-data"),
      hostServices: pluginHostServices,
      isEntitlementGranted
    })
  ]));
  const plugins = createPluginService({
    repository: pluginRepository,
    hasActiveAgentTasks: async signal => {
      if (!memmyAgentAdminClient.hasActiveTasks) throw new Error("Agent task activity is unavailable; update the runtime and retry");
      return memmyAgentAdminClient.hasActiveTasks(signal);
    },
    tryAcquireAgentUpdateLease: async signal => {
      if (!memmyAgentAdminClient.tryAcquirePluginUpdateLease) throw new Error("Agent update coordination is unavailable; update deferred");
      return memmyAgentAdminClient.tryAcquirePluginUpdateLease(signal);
    },
    secretStore: options.appStateStore.secretStore,
    registry: options.pluginRegistry ?? unavailablePluginRegistry,
    runtimeHost: pluginRuntimeHost,
    artifactManager: options.pluginArtifactManager ?? createPluginArtifactManager({
      installRoot: join(dirname(options.appStateStore.databasePath), "plugins"),
      trustedLocalRoots: options.trustedBundledPluginRoots,
      authOrigin: pluginRegistryBaseUrl,
      authHeaders: pluginRegistryAuthHeaders
    }),
    onSkillContentInvalidated: (id) => pluginSkillContent?.clear(id),
    skillManager: pluginSkills,
    hostVersion: MEMMY_VERSION, platform: options.pluginPlatform, hasResourceLease: native.isBusy,
    releaseResources: native.release, activateGeneratedSkills: id => generated.activate(id),
    gatewayReady: options.agentGatewayReady,
    onRestored: () => memmyAgentAdminClient.reloadMcpConfig(),
    localArtifactService: createPluginLocalArtifactService({
      pluginDataRoot: join(dirname(options.appStateStore.databasePath), "plugin-data"),
      resolveWorkspace: async (conversationId) => {
        try {
          return await memmyAgentAdminClient.getSessionWorkspace?.(conversationId) ?? null;
        } catch {
          // Non-WebUI invocations do not have a conversation workspace to publish into.
          return null;
        }
      }
    }),
    isAuthenticated: () => accountSessionRepository.get().authenticated,
    isEntitlementGranted,
    catalogPluginIds: () => entitledPluginIds(accountSessionRepository.getEntitlements())
  });
  const pluginUpdates = createPluginUpdateService(plugins, () => memmyAgentAdminClient.reloadMcpConfig());
  const pluginLifecycle = {
    async start() {
      await generated.reset();
      for (const plugin of pluginRepository.list()) await pluginSkills.deactivate(plugin.id);
      native.start();
    },
    startUpdates() { pluginUpdates.start(); },
    async close() {
      const updatesClosing = pluginUpdates.close();
      try { await plugins.shutdown(); }
      finally { await updatesClosing; await native.close(); }
    }
  };
  const pluginToolSignature = () => JSON.stringify(plugins.list()
    .filter((plugin) => plugin.state === "active" && plugin.eligibility?.canUse !== false)
    .map((plugin) => [plugin.id, plugin.version, plugin.manifest.capabilities])
    .sort((a, b) => String(a[0]).localeCompare(String(b[0]))));
  let publishedPluginTools = pluginToolSignature();
  const activeOwner = () => {
    const session = accountSessionRepository.get();
    return session.authenticated ? session.profile.userId : null;
  };
  let toolOwner = activeOwner();
  const sourceRegistry =
    options.sourceRegistry ??
    createBuiltinAgentSourceRegistry();
  const skillTargetRegistry =
    options.skillTargetRegistry ??
    createBuiltinSkillTargetRegistry(options.memmyConfigPath);
  const skillDistributionService =
    options.skillDistributionService ??
    createSkillDistributionService({
      targetRegistry: skillTargetRegistry,
      // 协作项目单独授权：没授权时启动也不写 `memmy-project`，关掉的 Agent 同样跳过。
      projectSkillPermission: () => readCollabAgentAccess()
    });
  const resolveAnalyticsUserId = () => {
    const session = accountSessionRepository.get();
    if (!session.authenticated) return null;
    return resolveLoggedInAnalyticsUserId({
      cloudUuid: accountSessionRepository.getCloudUuid(),
      userId: session.profile.userId,
    });
  };
  const resolveAnalyticsUserMode = () => {
    const mode = options.appStateStore.repositories.bootstrap.getAppSettings().userMode;
    return mode === "account" || mode === "byok" ? mode : null;
  };
  const resolveMemoryUserId = () => {
    const session = accountSessionRepository.get();
    return session.authenticated ? session.profile.userId : "local-user";
  };
  const memoryAddAnalytics = createMemoryDesktopAddAnalytics({
    getUserId: resolveAnalyticsUserId,
    getUserMode: resolveAnalyticsUserMode,
  });
  const ingestionService =
    options.ingestionService ??
    createIngestionService({
      memoryClient: options.memoryClient,
      agentSourceRepository: options.appStateStore.repositories.agentSources,
      memoryAddAnalytics,
    });
  const agentSources = createAgentSourceService({
    sourceRegistry,
    agentSourceRepository: options.appStateStore.repositories.agentSources,
    ingestionService,
    memoryClient: options.memoryClient,
    skillDistributionService,
    getScanPermission: () => options.permissionManager.getScanPermission(),
    agentSourceAnalytics: createAgentSourceLifecycleAnalytics({
      getUserId: resolveAnalyticsUserId,
      getUserMode: resolveAnalyticsUserMode,
    }),
    memoryAddAnalytics,
  });
  const toolConnectionAnalytics = createToolConnectionAnalytics({
    getUserId: resolveAnalyticsUserId,
    getUserMode: resolveAnalyticsUserMode,
  });

  return {
    projectMemory: new ProjectMemoryService(options.appStateStore.db, () => {
      const id = getActiveAccountUuid(options.appStateStore.db);
      const credential = options.appStateStore.repositories.accountSession.getCloudUuid();
      return id && credential ? { id, credential } : null;
    }, options.cloudClient, () => options.appStateStore.repositories.bootstrap.getPrivacySettings().localOnlyMode),
    memoryClient: options.memoryClient,
    credits: createCreditsService(options.cloudClient, options.appStateStore.repositories.accountSession),
    agentAdapterRegistry: options.agentAdapterRegistry,
    bootstrap: createBootstrapService({
      ...options,
      getMemoryUserId: resolveMemoryUserId,
      scanPreferencesStore: options.scanPreferencesStore
    }),
    appConfig: createAppConfigService({
      bootstrapRepository: options.appStateStore.repositories.bootstrap,
      cloudClient: options.cloudClient,
      accountSessionRepository: options.appStateStore.repositories.accountSession,
      memmyConfigWriter: options.memmyConfigWriter,
      memoryClient: options.memoryClient,
      scanPreferencesStore: options.scanPreferencesStore
    }),
    account: createAccountService({
      cloudClient: options.cloudClient,
      accountSessionRepository: options.appStateStore.repositories.accountSession,
      bootstrapRepository: options.appStateStore.repositories.bootstrap,
      memmyConfigWriter: options.memmyConfigWriter,
      memoryClient: options.memoryClient,
      accountChannel: options.accountChannel,
      onAccountGrantsRefreshed: async () => {
        const owner = activeOwner();
        if (owner !== toolOwner) {
          toolOwner = owner;
          await options.personalToolsChanged?.();
        }
        pluginSkillContent?.clear();
        const failures = await reconcileEntitledPlugins({
          plugins,
          userUninstalledIds: new Set(pluginRepository.listUserUninstalledIds()),
          entitlements: accountSessionRepository.getEntitlements()
        });
        for (const failure of failures) {
          console.warn(`Entitled plugin reconciliation failed for ${failure.pluginId}: ${failure.message}`);
        }
        // Reconciliation bypasses management routes; retry publishing changes after a failed reload.
        const nextPluginTools = pluginToolSignature();
        if (nextPluginTools !== publishedPluginTools) {
          try {
            const result = await memmyAgentAdminClient.reloadMcpConfig();
            if (result.ok) publishedPluginTools = nextPluginTools;
            else console.warn(`Agent plugin tools refresh did not complete: ${result.message}`);
          } catch (error) {
            console.warn(`Agent plugin tool reload unavailable: ${error instanceof Error ? error.message : String(error)}`);
          }
        }
      }
    }),
    generatedSkills: generated,
    personalTools: createPersonalToolsRepository(options.appStateStore),
    integrations: createIntegrationService({
      cloudClient: options.cloudClient,
      composioMachineTokenRepository: options.appStateStore.repositories.composioMachineToken,
      toolConnectionAnalytics,
    }),
    channels: createChannelService({
      memmyConfigWriter,
      memmyAgentAdminClient,
      toolConnectionAnalytics,
    }),
    localData: createLocalDataService({
      localDataStore: options.appStateStore.localDataStore,
      memoryClient: options.memoryClient
    }),
    agentSources,
    agentSourceAutoInject: createAgentSourceAutoInjectService({
      agentSources,
      isScanAllowed: () => {
        const permission = options.scanPreferencesStore?.getScanPermission()
          ?? options.appStateStore.repositories.bootstrap.getOnboardingState().scanPermission;
        return permission === "scan_only" || permission === "scan_and_write_skill";
      },
      permissionManager: options.permissionManager,
      isAutoInjectSuppressed: (sourceId) => options.appStateStore.repositories.agentSources.isAutoInjectSuppressed(sourceId),
      getScanPreferences: () => options.scanPreferencesStore?.getScanPreferences()
        ?? options.appStateStore.repositories.bootstrap.getScanPreferences()
    }),
    // First-report sampling stays inside Desktop: it reads a small recent-history
    // window for onboarding and is separate from Memory's persistent Agent scan.
    onboardingInsight: createOnboardingInsightService({
      samplers: createBuiltinOnboardingInsightSamplers(),
      conversationWindowReader: createSourceRegistryOnboardingConversationWindowReader(sourceRegistry),
      memoryWriter: createOnboardingFirstReportMemoryWriter(options.memoryClient),
      agentModelResolver: createCatalogAgentTaskModelResolver(options.appStateStore, memmyConfigWriter)
    }),
    progressBus,
    session: createSessionService({
      memoryClient: options.memoryClient,
      idempotencyStore: options.appStateStore.repositories.idempotency
    }),
    turn: createTurnService({
      memoryClient: options.memoryClient,
      idempotencyStore: options.appStateStore.repositories.idempotency
    }),
    search: createSearchService({
      memoryClient: options.memoryClient
    }),
    memoryDetail: createMemoryDetailService({
      getUserId: resolveMemoryUserId,
      memoryClient: options.memoryClient
    }),
    panel: createPanelService({
      projectActivity: new ProjectActivity(options.appStateStore.db, () =>
        options.appStateStore.repositories.accountSession.getCloudUuid() ? getActiveAccountUuid(options.appStateStore.db) : null),
      memoryClient: options.memoryClient,
      getUserId: resolveMemoryUserId
    }),
    byokTokenUsage: createByokTokenUsageService({
      repository: options.appStateStore.repositories.byokTokenUsage,
      bootstrapRepository: options.appStateStore.repositories.bootstrap,
      memoryClient: options.memoryClient
    }),
    asr: asrService,
    asrStream: asrStreamService,
    tokenQuota: createTokenQuotaService({
      cloudClient: options.cloudClient,
      accountSessionRepository: options.appStateStore.repositories.accountSession
    }),
    projectInstructions: createProjectInstructionsService({
      // 与 Memmy 任务、其他 Agent 的钩子读同一份文件：配置目录下的 project-instructions.json。
      memmyConfigPath: options.memmyConfigPath ?? join(homedir(), ".memmy", "config.yaml")
    }),
    collabInstructions: createCollabInstructionsService({
      // 与协作项目的注入钩子读同一份文件：配置目录下的 collab-project-instructions.json。
      // 它与上面的本机项目指令文件互不读写，只靠装配处各自接好。
      memmyConfigPath: options.memmyConfigPath ?? join(homedir(), ".memmy", "config.yaml")
    }),
    plugins,
    pluginLifecycle,
    pluginSkillContent,
    skillDistribution: skillDistributionService
  };
}

export function resolveCommandPluginNetworkAllowlist(env: NodeJS.ProcessEnv): string[] {
  const configured = env.MEMMY_COMMAND_PLUGIN_NETWORK_ALLOWLIST?.trim();
  if (!configured) return [...DEFAULT_COMMAND_PLUGIN_NETWORK_ALLOWLIST];
  return configured
    .split(",")
    .map((host) => host.trim().toLowerCase())
    .filter(Boolean);
}

function resolveAgentWorkspace(env: NodeJS.ProcessEnv): string {
  const configured = env.MEMMY_AGENT_WORKSPACE?.trim() || "~/.memmy/workspace";
  if (configured === "~") return homedir();
  if (configured.startsWith("~/")) return resolve(homedir(), configured.slice(2));
  return resolve(configured);
}

function resolveAgentDataRoot(env: NodeJS.ProcessEnv): string {
  const configured = env.MEMMY_AGENT_DATA_DIR?.trim() || "~/.memmy";
  if (configured === "~") return homedir();
  if (configured.startsWith("~/")) return resolve(homedir(), configured.slice(2));
  return resolve(configured);
}

export { createBootstrapService };
export type { BootstrapScenario, BootstrapService };

export function createCatalogAgentTaskModelResolver(
  appStateStore: AppStateStore,
  memmyConfigWriter: MemmyConfigWriter
): OnboardingInsightAgentTaskModelResolver {
  const { bootstrap, accountSession } = appStateStore.repositories;

  return {
    async getAgentTaskModel() {
      const userMode = bootstrap.getAppSettings().userMode;
      if (userMode !== "account" && userMode !== "byok") return null;
      const account = accountSession.get();
      const resolved = await memmyConfigWriter.resolveAssignedModel?.({
        mode: userMode,
        activeAccountId: account.authenticated ? account.profile.userId : null,
        capability: "agent"
      });
      if (!resolved?.ok) return null;
      return {
        providerName: resolved.context.provider,
        model: resolved.context.model,
        apiBase: resolved.provider.apiBase,
        apiKey: resolved.provider.apiKey ?? "",
        apiType: agentApiType(resolved.context.protocol),
        extraHeaders: resolved.provider.extraHeaders,
        extraBody: resolved.provider.extraBody
      };
    }
  };
}

function agentApiType(protocol: string): "auto" | "chatCompletions" | "responses" {
  if (protocol === "openai-responses") return "responses";
  if (protocol === "openai-chat-completions" || protocol === "memmy-account") return "chatCompletions";
  return "auto";
}

function createUnavailableMemmyConfigWriter(): MemmyConfigWriter {
  const unavailable = () => {
    throw new Error("Memmy config writer is not configured");
  };

  return {
    writeAccountModelProjection: async () => unavailable(),
    clearAccountModelProjection: async () => unavailable(),
    patchChannelConfig: async () => unavailable(),
    patchMcpServerConfig: async () => unavailable()
  };
}

const unavailablePluginRegistry: PluginRegistry = {
  async resolve() {
    throw Object.assign(new Error("Plugin registry is not configured"), { code: "plugin_unavailable" });
  }
};
