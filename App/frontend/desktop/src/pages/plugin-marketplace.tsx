import { notifyPluginChange, PLUGIN_CHANGE_EVENT } from "../lib/plugin-change-event.js";
import { useCallback, useEffect, useRef, useState } from "react";
import type { InstalledPlugin, PluginCatalogEntry, PluginManifest } from "@memmy/local-api-contracts";
import { TEACH_MODE_PLUGIN_ID } from "../lib/teach-mode-plugin.js";
import { useApiClients } from "../app/providers.js";
import { useTranslation } from "../i18n/use-translation.js";
import { agentActions, appActions } from "../state/app-actions.js";
import { agentChatScopeKey } from "../state/agent-composer-state.js";
import { useAppState } from "../state/app-state.js";
import {
  declaredPluginIcon,
  PluginMarketplaceSection,
  pluginUseDraft,
  type MarketplacePlugin
} from "./plugin-marketplace-section.js";
import { writeSettingsTabHash } from "./settings-nav.js";
import { isNewerPluginVersion } from "./plugin-version.js";
import { messageCatalogs, resolveLanguage } from "../i18n/messages.js";
import { officialPluginCatalog } from "./official-plugin-catalog.js";

/** Live marketplace: installed state is always read back from the plugin host. */
export function PluginMarketplace({ showHeader = true, showToolbar = true, filter, search, onFilterChange, onSearchChange,
  onInstalledCountChange, refreshRequestId = 0 }: {
  showHeader?: boolean;
  showToolbar?: boolean;
  filter?: "all" | "installed";
  search?: string;
  onFilterChange?: (filter: "all" | "installed") => void;
  onSearchChange?: (value: string) => void;
  onInstalledCountChange?: (count: number) => void;
  refreshRequestId?: number;
}) {
  const { clients } = useApiClients();
  const { state, dispatch } = useAppState();
  const { t, language } = useTranslation();
  const [catalog, setCatalog] = useState<PluginCatalogEntry[] | null>(null);
  const [installed, setInstalled] = useState<InstalledPlugin[]>([]);
  const [loading, setLoading] = useState(true);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [catalogError, setCatalogError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [actionErrorPluginId, setActionErrorPluginId] = useState<string | null>(null);
  const [modelError, setModelError] = useState<string | null>(null);
  const [officialModelReady, setOfficialModelReady] = useState<boolean | undefined>(undefined);
  const busy = useRef(false);
  const generation = useRef(0);
  const previousRefreshRequestId = useRef(refreshRequestId);
  const hostCompletion = useRef<{
    matches: (plugins: InstalledPlugin[]) => boolean;
    resolve: (failed: boolean) => void;
    failed: (plugins: InstalledPlugin[]) => boolean;
  } | null>(null);

  const refresh = useCallback(async (options: { preserveActionError?: boolean } = {}) => {
    if (!clients) return;
    const current = ++generation.current;
    setLoading(true);
    if (!options.preserveActionError) setActionError(null);
    let installedRead = 0;
    async function loadInstalled() {
      const read = ++installedRead;
      try {
        const plugins = await clients!.plugins.list();
        if (generation.current !== current || read !== installedRead) return;
        setInstalled(plugins);
        setError(null);
      } catch {
        if (generation.current !== current || read !== installedRead) return;
        setError(t("plugins.ui.couldNotLoadPluginsPleaseTryAgain"));
      } finally {
        if (generation.current === current && read === installedRead) setLoading(false);
      }
    }
    // Model readiness is supplementary; never hold the catalog behind this request.
    void clients.config.getModelConfig().then((model) => {
      if (generation.current !== current) return;
      setModelError(null);
      setOfficialModelReady(Boolean(state.account.userId)
      && Boolean(model.catalog?.effectiveCandidates.account.some((candidate) => (
        candidate.source === "account" && candidate.available && candidate.capabilities.includes("agent")
        && candidate.ownerAccountId === state.account.userId
      ))));
    }, () => {
      if (generation.current !== current) return;
      setOfficialModelReady(undefined);
      setModelError(t("plugins.ui.couldNotReadModelSettingsRefreshToCheck"));
    });
    // Installation state belongs to the local Host. Load it independently so a
    // slow or unavailable remote registry cannot empty the user's plugin list.
    void (async () => {
      try {
        await clients.account?.getSession?.();
        if (generation.current !== current) return;
        // list() includes eligibility from the refreshed account grants. An
        // installed private plugin can disappear from the remote catalog.
        void loadInstalled();
        const entries = await clients.plugins.catalog?.();
        if (generation.current !== current) return;
        if (entries) setCatalog(entries);
        setCatalogError(null);
      } catch {
        if (generation.current === current) setCatalogError(t("plugins.ui.catalogUnavailable"));
      }
    })();
    await loadInstalled();
  }, [clients, t, state.account.userId]);

  useEffect(() => {
    void refresh();
    const interval = window.setInterval(() => { if (!busy.current) void refresh(); }, 30_000);
    return () => { generation.current += 1; window.clearInterval(interval); };
  }, [refresh]);

  useEffect(() => {
    if (refreshRequestId === previousRefreshRequestId.current) return;
    previousRefreshRequestId.current = refreshRequestId;
    void refresh();
  }, [refreshRequestId, refresh]);

  // Plugin lifecycle can finish in the Host after the original enable request
  // has returned (or after another surface changed it).  The marketplace must
  // refresh on the local change signal instead of waiting for navigation or
  // the 30-second background refresh interval.
  useEffect(() => {
    const onPluginChange = () => { void refresh({ preserveActionError: true }); };
    window.addEventListener(PLUGIN_CHANGE_EVENT, onPluginChange);
    return () => window.removeEventListener(PLUGIN_CHANGE_EVENT, onPluginChange);
  }, [refresh]);

  const hasHostTransition = installed.some(plugin => plugin.state === "enabling" || plugin.state === "disabling" || plugin.update);
  useEffect(() => {
    if (!clients || (!busyId && !hasHostTransition)) return;
    let disposed = false, reading = false;
    const timer = window.setInterval(() => {
      if (reading) return;
      reading = true;
      void clients.plugins.list().then(plugins => {
        if (disposed) return;
        setInstalled(plugins);
        // The Host may have committed the lifecycle change while the original
        // HTTP response is still waiting (e.g. for Agent tool publication).
        const completion = hostCompletion.current;
        if (completion?.matches(plugins)) completion.resolve(false);
        else if (completion?.failed(plugins)) completion.resolve(true);
      }, () => undefined).finally(() => { reading = false; });
    }, 1_000);
    return () => { disposed = true; window.clearInterval(timer); };
  }, [clients, busyId, hasHostTransition]);

  async function mutate(plugin: MarketplacePlugin, kind: "install" | "update" | "enable" | "uninstall",
    operation: () => Promise<unknown>, matches: (plugins: InstalledPlugin[]) => boolean) {
    if (!clients || loading || busy.current || error) return;
    busy.current = true;
    setBusyId(plugin.id);
    setActionError(null);
    setActionErrorPluginId(null);
    let failed = false;
    const completion = {
      matches,
      failed: (records: InstalledPlugin[]) => records.some(record => record.id === plugin.id
        && record.state === "failed" && !record.update
        && (plugin.installed?.state !== "failed" || record.updatedAt !== plugin.installed.updatedAt)),
      resolve: (_failed: boolean) => {}
    };
    const committed = new Promise<{ failed: boolean; fromHost: boolean }>(resolve => {
      completion.resolve = failed => resolve({ failed, fromHost: true });
    });
    hostCompletion.current = completion;
    try {
      // Observe both channels. Late rejection of the original request is handled
      // even when polling has already confirmed the committed result.
      const outcome = await Promise.race([
        operation().then(() => ({ failed: false, fromHost: false }), () => ({ failed: true, fromHost: false })),
        committed
      ]);
      failed = outcome.failed;
      // A confirmed Host result must not wait on another HTTP read to clear busy.
      const refreshed = refresh();
      if (!outcome.fromHost) await refreshed;
      if (failed) {
        setActionError(t(actionFailureKey(kind), { name: plugin.name }));
        setActionErrorPluginId(plugin.id);
      }
    } finally {
      if (hostCompletion.current === completion) hostCompletion.current = null;
      notifyPluginChange();
      setBusyId(null);
      busy.current = false;
    }
  }

  async function activateOfficialPlugin(plugin: InstalledPlugin) {
    // Only this official catalog combines permission approval with installation.
    await clients!.plugins.approvePermissions(plugin.id, plugin.manifest.permissions);
    await clients!.plugins.enable(plugin.id);
  }

  /** A user-requested update check reads fresh metadata and never installs a release. */
  async function checkUpdate(plugin: MarketplacePlugin): Promise<{ version?: string; updateAvailable: boolean }> {
    if (!clients) throw new Error("Plugin service is unavailable");
    // Refresh grants before reading the catalog so private plugins are checked
    // against the current account, just as they are during a regular refresh.
    await clients.account?.getSession?.();
    const [entries, records] = await Promise.all([clients.plugins.catalog(), clients.plugins.list()]);
    // An older background refresh must not replace this explicit check's result.
    generation.current += 1;
    setLoading(false);
    setCatalog(entries);
    setInstalled(records);
    setCatalogError(null);
    setError(null);
    const release = entries.find((entry) => entry.manifest.id === plugin.id
      && entry.eligibility.visible && entry.eligibility.canInstall);
    const installedPlugin = records.find((record) => record.id === plugin.id);
    return {
      ...(release && installedPlugin ? { version: release.manifest.version } : {}),
      updateAvailable: Boolean(release && installedPlugin
        && isNewerPluginVersion(release.manifest.version, installedPlugin.version))
    };
  }

  const plugins = marketplacePlugins(catalog, installed, language);

  return <PluginMarketplaceSection
    showHeader={showHeader}
    showToolbar={showToolbar}
    showFilter={showHeader}
    filter={filter}
    search={search}
    onFilterChange={onFilterChange}
    onSearchChange={onSearchChange}
    onInstalledCountChange={onInstalledCountChange}
    plugins={plugins}
    loading={loading}
    error={error}
    notices={[catalogError, modelError].filter((notice): notice is string => Boolean(notice))}
    actionError={actionError}
    actionErrorPluginId={actionErrorPluginId}
    onActionErrorDismiss={() => { setActionError(null); setActionErrorPluginId(null); }}
    busyId={busyId}
    actionsDisabled={!clients || Boolean(error)}
    officialModelReady={officialModelReady}
    signedIn={Boolean(state.account.userId)}
    onRefresh={() => void refresh()}
    onCheckUpdate={checkUpdate}
    onInstall={(plugin) => {
      if (!plugin.installable) return;
      void mutate(plugin, "install", async () => {
        const installedPlugin = await clients!.plugins.install(plugin.id, plugin.version);
        await activateOfficialPlugin(installedPlugin);
      }, records => records.some(record => record.id === plugin.id && record.state === "active" && record.version === plugin.version));
    }}
    onUpdate={(plugin) => {
      if (!plugin.installable || !plugin.installed || !plugin.version || !isNewerPluginVersion(plugin.version, plugin.installed.version)) return;
      void mutate(plugin, "update", async () => {
        const updated = await clients!.plugins.update(plugin.id, plugin.version!);
        if (updated.state === "pending_approval") {
          await clients!.plugins.approvePermissions(updated.id, updated.manifest.permissions);
          if (plugin.installed?.state === "active") await clients!.plugins.enable(updated.id);
        }
      }, records => records.some(record => record.id === plugin.id && record.version === plugin.version
        && !record.update && record.state === plugin.installed!.state));
    }}
    onEnable={(plugin) => {
      const installedPlugin = plugin.installed;
      if (!installedPlugin) return;
      void mutate(plugin, "enable", () => activateOfficialPlugin(installedPlugin),
        records => records.some(record => record.id === plugin.id && record.state === "active"));
    }}
    onUninstall={(plugin) => void mutate(plugin, "uninstall", () => clients!.plugins.uninstall(plugin.id),
      records => !records.some(record => record.id === plugin.id))}
    onAddToChat={(plugin) => {
      const scopeKey = agentChatScopeKey(state.agent.currentChatId, state.agent.newChatRequestId);
      dispatch(agentActions.composerDraftUpdated(
        scopeKey,
        pluginUseDraft(plugin, state.agent.composerDraftsByScope[scopeKey] ?? "", t)
      ));
      dispatch(appActions.navigate("/main"));
    }}
    onConfigureModel={() => {
      writeSettingsTabHash(state.account.userId ? "model" : "account");
      dispatch(appActions.navigate("/settings"));
    }}
    onSignIn={() => dispatch(appActions.navigate("/welcome"))}
    />;
}

/** Failure copy names the operation the user just started; a retry install reads as an installation. */
function actionFailureKey(kind: "install" | "update" | "enable" | "uninstall") {
  switch (kind) {
    case "update": return "plugins.ui.actionFailed.update" as const;
    case "uninstall": return "plugins.ui.actionFailed.uninstall" as const;
    default: return "plugins.ui.actionFailed.install" as const;
  }
}

/** Merge the remote catalog with Host state, including plugins missing from that catalog. */
export function marketplacePlugins(catalog: PluginCatalogEntry[] | null, installed: InstalledPlugin[], language = "en-US"): MarketplacePlugin[] {
  const installedById = new Map(installed.map((plugin) => [plugin.id, plugin]));
  const listed = new Set((catalog ?? []).map((entry) => entry.manifest.id));
  const plugins = (catalog ?? []).filter((entry) => entry.eligibility.visible
    && installedById.get(entry.manifest.id)?.eligibility?.visible !== false).map((entry): MarketplacePlugin => {
    const local = installedById.get(entry.manifest.id);
    return {
      id: entry.manifest.id, name: entry.manifest.name, eligibility: entry.eligibility,
      description: pluginDescription(entry.manifest),
      category: pluginCategory(entry.manifest.id), version: entry.manifest.version,
      icon: declaredPluginIcon(entry.manifest),
      requiresLogin: entry.eligibility.reason === "login_required" || entry.manifest.rules?.requiresLogin,
      requiresOfficialModel: entry.manifest.rules?.recommendsOfficialModel,
      installable: entry.eligibility.canInstall,
      ...(local ? { installed: local } : {})
    };
  });
  for (const local of installed) {
    if (listed.has(local.id) || local.eligibility?.visible === false) continue;
    plugins.push({
      id: local.id, name: local.manifest.name,
      description: pluginDescription(local.manifest),
      category: pluginCategory(local.id), version: local.version,
      icon: declaredPluginIcon(local.manifest),
      requiresLogin: local.manifest.rules?.requiresLogin,
      requiresOfficialModel: local.manifest.rules?.recommendsOfficialModel,
      // The installed version is usable; a new release needs a registry entry.
      installable: false, eligibility: local.eligibility, installed: local
    });
  }
  // Registry manifests describe runtime tools in English. Use the official UI
  // copy for these plugins, including when only the installed record is available.
  const localized = resolveLanguage(language) === "zh-CN"
    ? new Map(officialPluginCatalog({ language, installed: [] })
      .filter((plugin) => plugin.id === "literature-review" || plugin.id === "office")
      .map((plugin) => [plugin.id, plugin]))
    : new Map<string, MarketplacePlugin>();
  // Teach Mode ships a Chinese runtime manifest, so its marketplace copy follows
  // the interface language instead of the packaged description.
  const officialCopy = new Map<string, string>([
    [TEACH_MODE_PLUGIN_ID, messageCatalogs[resolveLanguage(language)]
      ["plugins.catalog.recordWhatYouDemonstrateAndTurnItIntoAReusableSkill"]]
  ]);
  return plugins.map((plugin) => {
    const presentation = localized.get(plugin.id);
    if (presentation) return { ...plugin, name: presentation.name, description: presentation.description };
    const copy = officialCopy.get(plugin.id);
    return copy ? { ...plugin, description: copy } : plugin;
  });
}

/**
 * Marketplace summary for a plugin. The plugin-declared description is the
 * product explanation the card and detail should show; capability descriptions
 * only describe one runtime tool and can be an interface-internal entry, so they
 * are the fallback for plugins that never declared a description.
 */
function pluginDescription(manifest: PluginManifest): string {
  const declared = manifest.description?.trim();
  if (declared) return declared;
  const agentVisible = manifest.capabilities.find((capability) => capability.agentVisible !== false);
  return agentVisible?.description ?? manifest.capabilities[0]?.description ?? "";
}

function pluginCategory(pluginId: string): MarketplacePlugin["category"] {
  if (pluginId === "legal-labor") return "legal";
  if (pluginId === "literature-review") return "research";
  if (pluginId === "office") return "office";
  return "other";
}
