/** Src module. */
import { RuntimeConfigSchema, type PersonalToolConfig, type AccountChannel, type AppSettingsDto, type LastLaunchMode, type RuntimeConfig } from "@memmy/local-api-contracts";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import YAML from "yaml";
import { DEFAULT_MEMORY_URL, MEMORY_CONNECTION_ENV_ALIASES, resolveMemoryConnection, sameHttpOrigin } from "@memmy/agent-source-core/memory-connection";
import { removeLegacyKnowledgeCredentials } from "@memmy/knowledge";
import type { AddressInfo } from "node:net";
import { createDefaultAgentAdapterRegistry, type AgentAdapterRegistry } from "./adapters/outbound/agent-adapter/index.js";
import { createAppStateStore } from "./infrastructure/app-state-store/index.js";
import { createHttpCloudClient, type CloudClient } from "./adapters/outbound/cloud-client/index.js";
import {
  createHttpMemoryClient,
  type CreateHttpMemoryClientOptions,
  type MemoryClient,
  type MemoryLayerConfig
} from "./adapters/outbound/memory-client/index.js";
import { resolveDefaultRuntimeConfigPath, writeRuntimeConfigFile } from "./infrastructure/cli-binary/index.js";
import {
  createMemmyConfigWriter,
  resolveAssignedModelFromMemmyConfig,
  resolveMemmyAccountApiBase,
  readBundledPluginPreferences,
  readConfiguredAgentTimeZone,
  readAgentGatewayBootstrapSecret
} from "./infrastructure/memmy-config/index.js";
import {
  createMemoryScanPreferencesStore,
  ensureMemoryScanPreferences
} from "./infrastructure/memmy-config/agent-access.js";
import { toCloudStreamUrl } from "./services/asr-stream-service.js";
import { createPermissionManager } from "./permission/index.js";
import { createLocalApiServer } from "./adapters/inbound/local-api/server.js";
import { createBackendServices, createCatalogAgentTaskModelResolver, type BootstrapScenario } from "./services/index.js";
import { createSideDiveMemory, withMemoryInvalidation } from "./services/side-dive-memory.js";
import { migrateLegacyCollabInstructions } from "./services/collab-instructions-service.js";
import { createCollabCloudRequest, createCollabService } from "./services/collab-service.js";
import { createCollabAssistService } from "./services/collab-assist-service.js";
import { createAcpAssistRunner, createAssistRunner } from "./services/assist/runner.js";
import { createMemmyAssistRunner } from "./services/assist/memmy-runner.js";
import { MEMMY_SOURCE_ID, assistAsksForApproval, assistRunnable } from "./services/assist/recipes.js";
import { createAssistReviewer } from "./services/assist/review.js";
import { assistEnv } from "./services/assist/shell-env.js";
import { createLocalSessionReader } from "./adapters/outbound/agent-source/session-reference/local-session-reader.js";
import { codexSessionFileFor } from "./adapters/outbound/agent-source/session-reference/session-metadata/codex-index.js";
import { createBuiltinAgentSourceRegistry } from "./services/builtin-agent-source-registry.js";
import { defaultCollabHome, refreshCollabAgentSkills } from "./services/collab-added-agents.js";
import { createCollabAgentAccessService } from "./services/collab-agent-access-service.js";
import { createSessionScanOffload } from "./services/collab-session-scan-offload.js";
import { createProjectDirectoryService } from "./services/project-directory-service.js";
import type { PluginService } from "./services/plugin-service.js";
import {
  resolveCloudClientConfig,
  resolvePluginRegistryBaseUrl,
  type CloudClientConfig
} from "./config/service-urls.js";
import { resetAccountRuntimeForDesktopInstallChange } from "./services/desktop-install-state-service.js";
import {
  syncRuntimeConfigForStartup,
  syncRuntimeConfigWithAppState
} from "./services/runtime-config-sync-service.js";
import { loadCloudServiceEnv } from "./load-env.js";
import type { MemmyAgentAdminClient } from "./adapters/outbound/memmy-agent-admin-client/index.js";
import {
  createCompositePluginRegistry,
  createHttpPluginRegistry,
  loadBundledPluginCatalog,
  type BundledPluginCatalog,
  type PluginRegistry
} from "./adapters/outbound/plugin-registry/index.js";
import {
  reconcileBundledPlugins,
  suppressBundledPlugins
} from "./services/bundled-plugin-bootstrap-service.js";
import { reconcileEntitledPlugins } from "./services/plugin-entitlement-reconcile-service.js";

export type { BootstrapScenario };
export { loadCloudServiceEnv };
export { syncRuntimeConfigForStartup };
export { trackAnalyticsEvent } from "./analytics/analytics-transport.js";
export { createHttpMemmyAgentAdminClient } from "./adapters/outbound/memmy-agent-admin-client/http-memmy-agent-admin-client.js";

const DEFAULT_MEMORY_LAYER_TIMEOUT_MS = 20_000;
const MCP_BRIDGE_CONFIG_RETRY_DELAY_MS = 5_000;
/** New sessions of associated groups reach the project within about a minute. */
const COLLAB_SYNC_INTERVAL_MS = 60_000;

export interface CreateLocalBackendOptions {
  /** Agent gateway readiness for plugin Host lifecycle recovery. */
  agentGatewayReady?: Promise<void>;
  personalToolsChanged?: () => Promise<void>;
  databasePath: string;
  localToken?: string;
  bootstrapScenario?: BootstrapScenario;
  heartbeatIntervalMs?: number;
  memoryClient?: MemoryClient;
  onMemoryReadInterrupted?: CreateHttpMemoryClientOptions["onReadInterrupted"];
  cloudClient?: CloudClient;
  agentAdapterRegistry?: AgentAdapterRegistry;
  agentAdapterPluginDirectories?: string[];
  runtimeConfigPath?: string;
  /** Memmy config path. Required unless MEMMY_CONFIG is set. */
  memmyConfigPath?: string;
  /** Memory service address exposed to desktop and browser-debug clients. */
  memoryBaseUrl?: string;
  /** Resolves when the managed Memory service is ready for startup config reload. */
  memoryReady?: Promise<void>;
  /** Desktop install fingerprint. */
  desktopInstallFingerprint?: string;
  desktopVersion?: string;
  /** Login channel supported by the current desktop package. */
  accountChannel?: AccountChannel;
  /** Running Agent Gateway client; when present, refreshes MCP after startup config writes. */
  memmyAgentAdminClient?: MemmyAgentAdminClient;
  /** Directory containing immutable `*.release.json` files and their MPP archives. */
  bundledPluginDirectory?: string;
  /** Skip only the startup MCP reload when the caller will start the Agent after bridge config is written. */
  skipAgentMcpReload?: boolean;
}

/** Main-process only. These functions never become local API routes or renderer data. */
export interface SideDiveBackend {
  memory?: ReturnType<typeof createSideDiveMemory>["port"];
  account(): { accountId: string; credential: string; apiBase: string; asrUrl: string; region: string } | null;
  byokSpeech(): Promise<{ apiBase: string; apiKey: string; model: string } | null>;
}

export interface LocalBackend {
  sideDive?: SideDiveBackend;
  runtimeConfig: RuntimeConfig;
  getPersonalToolConfigs(): PersonalToolConfig[];
  /** Reads get app settings. */
  getAppSettings(): AppSettingsDto;
  /** Handles record launch mode. */
  recordLaunchMode(mode: LastLaunchMode): AppSettingsDto;
  close(): Promise<void>;
}

export async function createLocalBackend(options: CreateLocalBackendOptions): Promise<LocalBackend> {
  loadCloudServiceEnv();
  const memmyConfigPath = options.memmyConfigPath ?? process.env.MEMMY_CONFIG;
  if (!memmyConfigPath) {
    throw new Error("memmyConfigPath or MEMMY_CONFIG is required");
  }
  const appStateStore = createAppStateStore({ databasePath: options.databasePath });
  let server: Awaited<ReturnType<typeof createLocalApiServer>> | null = null;
  let collabSyncTimer: ReturnType<typeof setInterval> | undefined;
  /** The member-assist poller, stopped together with the backend. */
  let collabAssistTimer: (() => void) | undefined;
  let pluginService: PluginService | null = null;
  let pluginLifecycle: import("./services/index.js").BackendServices["pluginLifecycle"];
  let mcpBridgeRetryTimer: ReturnType<typeof setTimeout> | undefined;
  let mcpBridgeClosed = false;
  let committingMcpBridgeWrite: Promise<void> | undefined;

  async function stopMcpBridgeWrites(): Promise<void> {
    mcpBridgeClosed = true;
    clearTimeout(mcpBridgeRetryTimer);
    mcpBridgeRetryTimer = undefined;
    // Only drain a mutation already inside its commit guard. A pending lock or
    // Agent reload must not hold shutdown open; pre-commit writes reject below.
    await committingMcpBridgeWrite?.catch(() => undefined);
  }

  try {
    if (options.desktopInstallFingerprint) {
      await resetAccountRuntimeForDesktopInstallChange({
        appStateStore,
        databasePath: options.databasePath,
        memmyConfigPath,
        installFingerprint: options.desktopInstallFingerprint
      });
    }
    await syncRuntimeConfigWithAppState({
      appStateStore,
      memmyConfigPath,
      accountChannel: options.accountChannel
    });
    await ensureMemoryScanPreferences(
      memmyConfigPath,
      appStateStore.repositories.bootstrap.getScanPreferences(),
      appStateStore.repositories.bootstrap.getOnboardingState().scanPermission
    );
    const scanPreferencesStore = createMemoryScanPreferencesStore(memmyConfigPath);
    // Recover a permission save interrupted between config publication and DB update.
    const scanPermission = scanPreferencesStore.getScanPermission();
    if (scanPermission !== undefined && scanPermission !== appStateStore.repositories.bootstrap.getOnboardingState().scanPermission) {
      appStateStore.repositories.bootstrap.updateOnboarding({ scanPermission });
    }

    const permissionManager = createPermissionManager({
      appStateStore,
      runtimeToken: options.localToken
    });
    const memoryClient = options.memoryClient ?? createDefaultMemoryClient(process.env, memmyConfigPath, options.onMemoryReadInterrupted);
    const sideDiveMemory = createSideDiveMemory(memoryClient);
    const memmyConfigWriter = createMemmyConfigWriter({
      configPath: memmyConfigPath,
      accountChannel: options.accountChannel
    });
    await memmyConfigWriter.writeMemoryLanguage?.(
      appStateStore.repositories.bootstrap.getAppSettings().language
    );
    const memoryConfigReload = options.memoryReady
      ? options.memoryReady.then(() => memoryClient.reloadConfig({ reason: "desktop_startup" }))
      : memoryClient.reloadConfig({ reason: "desktop_startup" });
    void memoryConfigReload.catch((error) => {
      console.warn(
        `Memory config reload failed during desktop startup: ${error instanceof Error ? error.message : String(error)}`
      );
    });
    const cloudConfig = resolveCloudClientConfig(process.env);
    const cloudClient = options.cloudClient ?? createDefaultCloudClient(
      cloudConfig,
      tryGetInstallationId(appStateStore),
      options.desktopVersion
    );
    const agentAdapterRegistry =
      options.agentAdapterRegistry ??
      createDefaultAgentAdapterRegistry({
        pluginDirectories: options.agentAdapterPluginDirectories
      });
    const configuredTimeZone = await readConfiguredAgentTimeZone(memmyConfigPath);
    const bundledCatalog = await tryLoadBundledPluginCatalog(
      options.bundledPluginDirectory ?? process.env.MEMMY_BUNDLED_PLUGINS_DIR
    );
    const bundledPreferences = bundledCatalog
      ? await readBundledPluginPreferences(
          memmyConfigPath,
          bundledCatalog.managedPluginIds
        )
      : {};
    const services = createBackendServices({
      appStateStore,
      agentAdapterRegistry,
      memoryClient: withMemoryInvalidation(memoryClient, sideDiveMemory.invalidate),
      onAccountChanged: sideDiveMemory.invalidate,
      cloudClient,
      permissionManager,
      bootstrapScenario: options.bootstrapScenario,
      timeZone: configuredTimeZone,
      memmyConfigWriter,
      memmyConfigPath,
      scanPreferencesStore,
      accountChannel: options.accountChannel,
      memmyAgentAdminClient: options.memmyAgentAdminClient,
      agentGatewayReady: options.agentGatewayReady,
      personalToolsChanged: options.personalToolsChanged,
      memmyAgentAdminBootstrapSecret: await readAgentGatewayBootstrapSecret(memmyConfigPath),
      pluginRegistry: configuredPluginRegistry(process.env, bundledCatalog?.registry, (): Record<string, string> => {
        const cloudUuid = appStateStore.repositories.accountSession.getCloudUuid();
        return cloudUuid ? { authorization: `Bearer ${cloudUuid}` } : {};
      }),
      trustedBundledPluginRoots: bundledCatalog ? [bundledCatalog.trustedArtifactRoot] : undefined
    });
    pluginService = services.plugins;
    pluginLifecycle = services.pluginLifecycle;
    await pluginLifecycle?.start();
    if (bundledCatalog) {
      const failures = await suppressBundledPlugins({
        plugins: services.plugins,
        releases: bundledCatalog.releases,
        managedPluginIds: bundledCatalog.managedPluginIds,
        enabledById: Object.fromEntries(
          bundledCatalog.managedPluginIds.map((pluginId) => [
            pluginId,
            bundledPreferences?.[pluginId]?.enabled !== false
          ])
        )
      });
      for (const failure of failures) {
        console.warn(
          `Suppressed bundled plugin deactivation failed for ${failure.pluginId}: ${failure.message}`
        );
      }
    }
    await services.plugins.restoreActive();
    if (bundledCatalog && bundledPreferences) {
      const failures = await reconcileBundledPlugins({
        plugins: services.plugins,
        releases: bundledCatalog.releases,
        userUninstalledIds: new Set(appStateStore.repositories.plugins.listUserUninstalledIds()),
        enabledById: Object.fromEntries(
          bundledCatalog.releases.map((release) => [
            release.id,
            bundledPreferences[release.id]?.enabled !== false
          ])
        )
      });
      for (const failure of failures) {
        console.warn(`Bundled plugin bootstrap failed for ${failure.pluginId}: ${failure.message}`);
      }
    }
    // Runs on every launch so an entitled plugin missing after an upgrade is reinstalled.
    const reconcileEntitlements = async () => {
      const failures = await reconcileEntitledPlugins({
        plugins: services.plugins,
        userUninstalledIds: new Set(appStateStore.repositories.plugins.listUserUninstalledIds()),
        entitlements: appStateStore.repositories.accountSession.getEntitlements()
      });
      for (const failure of failures) {
        console.warn(`Entitled plugin reconciliation failed for ${failure.pluginId}: ${failure.message}`);
      }
    };
    await reconcileEntitlements();
    const localToken = await permissionManager.getRuntimeToken();
    const composioMcpToken = `mmt_${randomBytes(32).toString("base64url")}`;
    await removeLegacyKnowledgeCredentials(memmyConfigPath);
    // Older versions mirrored a collaboration project's cloud instructions into the local project instructions file.
    // After the move to the collaboration side's own file they are deleted from the old file, otherwise the same
    // instructions would be injected twice, once by each hook.
    const legacyInstructions = await services.projectInstructions.snapshot();
    const legacyCloudEntries = Object.entries(legacyInstructions.projects)
      .filter(([, entry]) => entry.origin === "cloud" && Boolean(entry.cloudProjectId))
      .map(([directory, entry]) => ({ directory, text: entry.text, cloudProjectId: entry.cloudProjectId }));
    if (legacyCloudEntries.length) {
      const moved = await migrateLegacyCollabInstructions({
        collabInstructions: services.collabInstructions,
        legacyEntries: legacyCloudEntries,
        forgetLegacy: (directory) => services.projectInstructions.forget(directory)
      });
      if (moved) console.log(`Moved ${moved} cloud project instruction(s) out of the local project instructions file`);
    }
    // Knowledge bases and online projects both act as the signed-in Memmy account.
    const getCloudAccount = () => {
      const account = appStateStore.repositories.accountSession;
      const session = account.get();
      const credential = account.getCloudUuid();
      if (!session.authenticated || !credential) return null;
      return {
        accountId: session.profile.userId,
        credential,
        // Shown on the person's own sessions, so members see the same name everywhere.
        memberName: session.profile.nickname
      };
    };
    /** Reads the login mode on every call: switching between account and API Key takes effect without a restart. */
    const userMode = () => appStateStore.repositories.bootstrap.getAppSettings().userMode;
    /**
     * Collaboration projects are available in account mode only. API Key mode (byok) does not reach the cloud, but
     * credentials left behind by a previous sign-in are still on this machine, so without this check projects and
     * members would appear in a purely local environment. Knowledge bases are not handled this way: they have their
     * own account session semantics.
     */
    const getCollabAccount = () => (userMode() === "byok" ? null : getCloudAccount());
    /**
     * Agents added by the user only get memmy-project installed, and Memmy does not read their task records, so only
     * the built-in sources are used here; their skills are refreshed to the current version during startup.
     */
    const collabHome = defaultCollabHome();
    const collabAgentRegistry = createBuiltinAgentSourceRegistry();
    /**
     * The authorization to use collaboration projects in other agents. Both reading tasks and installing
     * `memmy-project` consult it: when it is not granted, the local session reader is given no adapter at all and
     * never scans their records.
     */
    const collabAgentAccess = createCollabAgentAccessService({
      homeDirectory: collabHome,
      skillDistributionService: services.skillDistribution,
      sourceRegistry: collabAgentRegistry
    });
    // Agents added by the user are outside this authorization: adding them is itself the grant, so their skills are
    // refreshed to the current version as usual at startup.
    void refreshCollabAgentSkills({ homeDirectory: collabHome }).then((updated) => {
      if (updated > 0) console.log(`Refreshed the memmy-project skill of ${updated} added agent(s)`);
    }).catch((error: unknown) => {
      console.warn(`Refreshing added agents' skills did not complete: ${error instanceof Error ? error.message : String(error)}`);
    });
    // Built-in agents follow the collaboration project authorization: while it is granted, agents that appear later
    // get the install too; without it nothing is written.
    void collabAgentAccess.read()
      .then(async (access) => (access.granted ? await collabAgentAccess.install() : null))
      .then((result) => {
        const failed = result?.results.filter((item) => !item.ok) ?? [];
        if (failed.length) console.warn(`memmy-project install did not complete for: ${failed.map((item) => item.sourceId).join(", ")}`);
      })
      .catch((error: unknown) => {
        console.warn(`Installing memmy-project at startup did not complete: ${error instanceof Error ? error.message : String(error)}`);
      });
    const collab = createCollabService({
      cloudBaseUrl: cloudConfig.baseUrl,
      getAccount: getCollabAccount,
      userMode,
      // The backend reads this machine's agent sessions itself, so association works without the Memory service.
      localSessions: createLocalSessionReader({
        registry: collabAgentRegistry,
        // None are read without authorization; a disabled agent also stays out of the scan scope rather than being
        // filtered after the read.
        adapters: async () => {
          const allowed = new Set(await collabAgentAccess.readableSourceIds());
          return collabAgentRegistry.list().filter((adapter) => allowed.has(adapter.descriptor.sourceId));
        },
        // Reading one store is a multi-second synchronous parse: moving it to another thread means messages, page
        // switches and syncs that arrive meanwhile do not wait for it.
        offloadScan: createSessionScanOffload(),
        // An upload needs the body: Codex's index database knows where the session file is, so that one file is read
        // directly (compressed ones included) instead of scanning the whole history.
        locateSessionFile: async (sourceId, conversationId) => {
          if (sourceId !== "codex") return null;
          const adapter = collabAgentRegistry.get(sourceId);
          return adapter ? codexSessionFileFor(adapter, conversationId) : null;
        }
      }),
      agentAccess: () => collabAgentAccess.read(),
      ...(process.env.MEMMY_SESSION_LINK_BASE_URL?.trim() ? { linkBaseUrl: process.env.MEMMY_SESSION_LINK_BASE_URL.trim() } : {}),
      // Collaboration project instructions live in the collaboration side's own file and never affect a local
      // project's instructions.
      collabInstructions: services.collabInstructions,
      // Written in one direction only: stopping sharing writes the background and conventions back to the creator's
      // local project.
      projectInstructions: services.projectInstructions
    });
    // Groups associated with an online project pick up new sessions, and associated sessions their new turns.
    collabSyncTimer = setInterval(() => {
      // API Key mode does not reach the cloud: with no account there is no collaboration project to sync, so the
      // scheduled job need not try.
      if (userMode() === "byok") return;
      void collab.syncLinkedSessions().catch((error: unknown) => {
        console.warn(`Online project sync did not complete: ${error instanceof Error ? error.message : String(error)}`);
      });
    }, COLLAB_SYNC_INTERVAL_MS);
    collabSyncTimer.unref();
    /**
     * Member assist: the executor polls its inbox, brings up the agent the other side chose, and delivers the result
     * back; the requester's requests and its waiting for results live here too. It uses the same cloud signing as
     * collaboration projects. The first choice an executor can make is Memmy itself (creating one task under the
     * corresponding project to run it), followed by the agents this computer can run (command lines are looked up
     * from the launch recipe, and adapters that need one use their own); those switched off one by one under "Use
     * collaboration projects in other agents" are not listed. Tiers and defaults are computed per project in
     * collab-assist-service.
     */
    const memmyAgentAdmin = options.memmyAgentAdminClient;
    const memmyCanAssist = Boolean(memmyAgentAdmin?.startAssistRun && memmyAgentAdmin.readAssistRun);
    const collabAssist = createCollabAssistService({
      cloud: createCollabCloudRequest({ cloudBaseUrl: cloudConfig.baseUrl, getAccount: getCollabAccount, userMode }),
      userMode,
      projectDirectory: async (projectId: string, projectName?: string) =>
        (await collab.ensureWorkingDirectory(projectId, projectName)).localDirectory ?? null,
      agents: async () => {
        const view = await collabAgentAccess.view();
        // The check uses an environment with the login shell's PATH added: a packaged Memmy process has no Homebrew
        // or nvm directories in PATH, so judging by the process PATH would call someone who installed a command line
        // unavailable (see services/assist/shell-env).
        // Only runnable agents appear: a data directory or installed collaboration components do not mean it can be
        // started (Pi has a data directory but no command line).
        const assistEnvironment = assistEnv();
        const external = view.agents
          .filter((agent) => agent.enabled && agent.available && assistRunnable(agent.sourceId, assistEnvironment))
          .map((agent) => ({ sourceId: agent.sourceId, name: agent.name, available: true }));
        return memmyCanAssist
          ? [{ sourceId: MEMMY_SOURCE_ID, name: "Memmy", available: true }, ...external]
          : external;
      },
      // Usage of each agent in this machine's link records: the ones linked inside this project come first.
      agentUsage: (projectId: string) => collab.agentUsage(projectId),
      // Only the executor's review is left: it uses the "agent task model" of her own local account, that is, her own
      // quota. The requester only looks up keys by rule and never calls a model.
      reviewer: createAssistReviewer({
        resolveModel: async () =>
          (await createCatalogAgentTaskModelResolver(appStateStore, memmyConfigWriter).getAgentTaskModel()) ?? null
      }),
      // Whether the agent asks for approval while executing: this decides whether a time-limited grant can run it
      // automatically (an agent that never asks for approval must be reviewed by her first).
      agentAsksForApproval: assistAsksForApproval,
      runner: createAssistRunner({
        acp: createAcpAssistRunner(),
        memmy: createMemmyAssistRunner({
          client: memmyAgentAdmin ?? {},
          localProjectId: (projectId) => collab.localProjectIdFor(projectId)
        })
      }),
      // A request started inside a Memmy task: once the result comes back it is delivered into that task, and Memmy
      // continues the analysis.
      ...(memmyAgentAdmin?.deliverAssistResult
        ? { deliverResult: (input: { chatId: string; content: string }) => memmyAgentAdmin.deliverAssistResult!(input) }
        : {}),
      // The reply of Memmy's turn after the result was delivered back: recorded into the assist session as "the reply
      // the requester's agent got".
      ...(memmyAgentAdmin?.readAssistRun
        ? {
            readDeliveryReply: async (chatId: string) => {
              const run = await memmyAgentAdmin.readAssistRun!(chatId);
              return run ? { status: run.status, reply: run.reply } : null;
            }
          }
        : {})
    });
    // Polling runs in the backend: the inbox is checked every 5 seconds, and a request under a valid time-limited
    // grant starts executing right away.
    collabAssistTimer = collabAssist.start();
    server = createLocalApiServer({
      knowledge: {
        baseUrl: cloudConfig.baseUrl,
        getSession: getCloudAccount
      },
      collab,
      collabAgentAccess,
      collabAssist,
      projectDirectory: createProjectDirectoryService(),
      permissionManager,
      services,
      composioMcpToken,
      timeZone: configuredTimeZone,
      heartbeatIntervalMs: options.heartbeatIntervalMs,
      personalToolsChanged: options.personalToolsChanged,
      pluginCapabilitiesChanged: () => reloadAgentMcp(options.memmyAgentAdminClient)
    });
    await server.listen({ host: "127.0.0.1", port: 0 });

    const address = server.server.address();
    if (!address || typeof address === "string") {
      throw new Error("Local API did not bind to a TCP port");
    }

    const writeMcpBridgeServer = async (name: string, config: Record<string, unknown>): Promise<boolean> => {
      if (mcpBridgeClosed) return false;
      const writing: Promise<void> = memmyConfigWriter.patchMcpServerConfig(name, config, {
        beforeCommit() {
          if (mcpBridgeClosed) throw new Error("Backend closed before MCP bridge configuration commit");
          committingMcpBridgeWrite = writing;
        }
      });
      try {
        await writing;
        return !mcpBridgeClosed;
      } finally {
        if (committingMcpBridgeWrite === writing) committingMcpBridgeWrite = undefined;
      }
    };
    const writeMcpBridgeConfig = async (): Promise<boolean> => {
      if (!await writeMcpBridgeServer("composio", {
        type: "streamableHttp",
        url: `http://127.0.0.1:${(address as AddressInfo).port}/mcp/composio`,
        headers: { "x-memmy-mcp-token": composioMcpToken },
        toolTimeout: 60
      })) return false;
      return writeMcpBridgeServer("plugins", {
        type: "streamableHttp",
        url: `http://127.0.0.1:${(address as AddressInfo).port}/mcp/plugins`,
        headers: { "x-memmy-mcp-token": composioMcpToken },
        // User interactions may outlive the command runtime's own timeout.
        toolTimeout: 7 * 24 * 60 * 60
      });
    };
    const requestMcpReload = () => {
      const client = options.memmyAgentAdminClient;
      if (!client || options.skipAgentMcpReload || mcpBridgeClosed) return;
      // Both bridge entries must be current, while Agent connectivity must not
      // delay the first window or shutdown.
      void Promise.resolve()
        .then(() => mcpBridgeClosed ? undefined : client.reloadMcpConfig())
        .then((result) => {
          if (result && !mcpBridgeClosed && !result.ok) console.warn(`Agent MCP reload did not complete: ${result.message}`);
        })
        .catch((error: unknown) => {
          if (!mcpBridgeClosed) console.warn(`Agent MCP reload unavailable during backend startup: ${error instanceof Error ? error.message : String(error)}`);
        });
    };
    let initialBridgeConfigWritten = false;
    try {
      initialBridgeConfigWritten = await writeMcpBridgeConfig();
    } catch (error) {
      // This fallback covers only the launch-specific MCP entries. Earlier
      // startup migrations and scan-preference writes retain their own errors.
      console.warn(`MCP bridge config write skipped during backend startup: ${error instanceof Error ? error.message : String(error)}`);
      mcpBridgeRetryTimer = setTimeout(() => {
        mcpBridgeRetryTimer = undefined;
        if (mcpBridgeClosed) return;
        void writeMcpBridgeConfig()
          .then((written) => { if (written) requestMcpReload(); })
          .catch((retryError: unknown) => {
            if (!mcpBridgeClosed) console.warn(`MCP bridge config retry failed after backend startup: ${retryError instanceof Error ? retryError.message : String(retryError)}`);
          });
      }, MCP_BRIDGE_CONFIG_RETRY_DELAY_MS);
      mcpBridgeRetryTimer.unref?.();
    }

    const runtimeConfig = RuntimeConfigSchema.parse({
      baseUrl: `http://127.0.0.1:${(address as AddressInfo).port}`,
      localToken,
      timeZone: configuredTimeZone,
      memory: options.memoryBaseUrl ? { baseUrl: options.memoryBaseUrl } : undefined
    });
    await writeRuntimeConfigFile(runtimeConfig, options.runtimeConfigPath ?? resolveDefaultRuntimeConfigPath());
    if (initialBridgeConfigWritten) requestMcpReload();
    // Agents connected before this build keep their old skill unless it is rewritten; do it in the background
    // so the first window is not delayed.
    void Promise.resolve()
      .then(() => services.agentSources.refreshInstalledSkills())
      .then((refreshed) => {
        if (refreshed.length) console.info(`Memmy skill refreshed for: ${refreshed.join(", ")}`);
      })
      .catch((error: unknown) => {
        console.warn(`Memmy skill refresh did not complete: ${error instanceof Error ? error.message : String(error)}`);
      });
    const boundServer = server;
    const boundPluginService = services.plugins;
    pluginLifecycle?.startUpdates();
    return {
      runtimeConfig,
      getPersonalToolConfigs: services.personalTools.forAgent,
      sideDive: {
        memory: sideDiveMemory.port,
        account() {
          const current = getCloudAccount();
          if (!current) return null;
          return {
            accountId: current.accountId, credential: current.credential,
            apiBase: resolveMemmyAccountApiBase(), asrUrl: toCloudStreamUrl(cloudConfig.baseUrl),
            region: process.env.MEMMY_APP_EDITION?.trim().toLowerCase() === "intl" ? "intl" : "cn"
          };
        },
        async byokSpeech() {
          const result = await resolveAssignedModelFromMemmyConfig(memmyConfigPath, {
            mode: "byok", activeAccountId: getCloudAccount()?.accountId ?? null, capability: "asr"
          });
          if (!result.ok || result.context.source !== "byok" || !result.provider.apiKey) return null;
          return { apiBase: result.provider.apiBase, apiKey: result.provider.apiKey, model: result.context.model };
        }
      },
      getAppSettings() {
        return appStateStore.repositories.bootstrap.getAppSettings();
      },
      recordLaunchMode(mode: LastLaunchMode) {
        return appStateStore.repositories.bootstrap.recordLastLaunchMode(mode);
      },
      async close() {
        sideDiveMemory.invalidate();
        clearInterval(collabSyncTimer);
        collabAssistTimer?.();
        await stopMcpBridgeWrites();
        try {
          await boundServer.close();
        } finally {
          if (pluginLifecycle) await pluginLifecycle.close();
          else await boundPluginService.shutdown();
          appStateStore.close();
        }
      }
    };
  } catch (error) {
    clearInterval(collabSyncTimer);
    collabAssistTimer?.();
    await stopMcpBridgeWrites();
    await server?.close().catch(() => undefined);
    if (pluginLifecycle) await pluginLifecycle.close();
    else await pluginService?.shutdown();
    appStateStore.close();
    throw error;
  }
}

function configuredPluginRegistry(
  env: NodeJS.ProcessEnv,
  bundledRegistry?: PluginRegistry,
  authHeaders?: () => Record<string, string>
): PluginRegistry | undefined {
  const baseUrl = resolvePluginRegistryBaseUrl(env);
  const officialOrigin = new URL(resolveCloudClientConfig(env).baseUrl).origin;
  const explicit = env.MEMMY_PLUGIN_REGISTRY_URL?.trim();
  let trustedNativeOrigin = officialOrigin;
  if (explicit && env.MEMMY_TRUST_LOCAL_PLUGIN_REGISTRY === "1") {
    const local = new URL(explicit);
    if (local.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(local.hostname)) {
      trustedNativeOrigin = local.origin;
    }
  }
  const remoteRegistry = baseUrl ? createHttpPluginRegistry({ baseUrl, authHeaders, trustedNativeOrigin }) : undefined;
  // Explicit remote distribution must never fall back to a locally bundled package.
  if (env.MEMMY_PLUGIN_REGISTRY_URL?.trim()) return remoteRegistry;
  return bundledRegistry ? createCompositePluginRegistry(bundledRegistry, remoteRegistry) : remoteRegistry;
}

async function tryLoadBundledPluginCatalog(directory: string | undefined): Promise<BundledPluginCatalog | null> {
  const normalized = directory?.trim();
  if (!normalized) return null;
  try {
    return await loadBundledPluginCatalog(normalized);
  } catch (error) {
    console.warn(`Bundled plugins are unavailable: ${error instanceof Error ? error.message : String(error)}`);
    return null;
  }
}

async function reloadAgentMcp(client: MemmyAgentAdminClient | undefined): Promise<void> {
  if (!client) return;
  try {
    const result = await client.reloadMcpConfig();
    if (!result.ok) console.warn(`Agent MCP reload did not complete: ${result.message}`);
  } catch (error) {
    console.warn(`Agent MCP reload unavailable: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/**
 * Creates the default CloudClient.
 *
 * @param config the Cloud HTTP configuration.
 * @returns an HTTP CloudClient pointing at the real cloud account service.
 */
function createDefaultCloudClient(config: CloudClientConfig, deviceId?: string, desktopVersion?: string): CloudClient {
  return createHttpCloudClient({
    baseUrl: config.baseUrl,
    timeoutMs: config.timeoutMs,
    deviceId,
    desktopVersion
  });
}

function tryGetInstallationId(appStateStore: ReturnType<typeof createAppStateStore>): string | undefined {
  try {
    return appStateStore.repositories.deviceIdentity.getOrCreateInstallationId();
  } catch {
    return undefined;
  }
}

const MEMORY_LAYER_ENV_ALIASES = [
  ["MEMMY_MEMORY_LAYER_URL", "MEMMY_MEMORY_LAYER_TOKEN"],
  ...MEMORY_CONNECTION_ENV_ALIASES
] as const;

export function readMemoryLayerConfig(env: NodeJS.ProcessEnv, configPath = env.MEMMY_CONFIG): MemoryLayerConfig | null {
  const baseUrl = MEMORY_LAYER_ENV_ALIASES.map(([url]) => env[url]?.trim()).find(Boolean);
  if (!baseUrl) return null;

  let fileEndpoint = DEFAULT_MEMORY_URL;
  let fileToken: string | undefined;
  if (configPath) {
    try {
      const memory = YAML.parse(readFileSync(configPath, "utf8"))?.memmyMemory;
      fileEndpoint = memory?.storage?.endpoint || memory?.endpoint || DEFAULT_MEMORY_URL;
      fileToken = memory?.storage?.token || memory?.token;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  const { token } = resolveMemoryConnection(fileEndpoint, fileToken, env, baseUrl, MEMORY_LAYER_ENV_ALIASES);
  return {
    baseUrl,
    token: token ?? "",
    timeoutMs: Number.parseInt(env.MEMMY_MEMORY_LAYER_TIMEOUT_MS ?? String(DEFAULT_MEMORY_LAYER_TIMEOUT_MS), 10),
    maxRetries: Number.parseInt(env.MEMMY_MEMORY_LAYER_MAX_RETRIES ?? "3", 10)
  };
}

/**
 * Creates the default MemoryClient.
 *
 * Memory is a process boundary: Desktop always talks to it over HTTP and never
 * reads the service-owned SQLite database.
 */
function createDefaultMemoryClient(
  env: NodeJS.ProcessEnv,
  configPath: string,
  onReadInterrupted?: CreateHttpMemoryClientOptions["onReadInterrupted"]
): MemoryClient {
  const memoryLayerConfig = readMemoryLayerConfig(env, configPath);
  if (memoryLayerConfig) {
    return createHttpMemoryClient(memoryLayerConfig, {
      onReadInterrupted,
      resolveToken: () => {
        // The managed desktop supplies the highest-priority URL/token pair.
        // Avoid a synchronous read and YAML parse on each background request.
        const token = env.MEMMY_MEMORY_LAYER_TOKEN?.trim();
        if (token && sameHttpOrigin(memoryLayerConfig.baseUrl, env.MEMMY_MEMORY_LAYER_URL?.trim() ?? "")) return token;
        const current = readMemoryLayerConfig(env, configPath);
        return current && sameHttpOrigin(memoryLayerConfig.baseUrl, current.baseUrl) ? current.token : undefined;
      }
    });
  }

  throw new Error("MEMMY_MEMORY_LAYER_URL is required");
}
