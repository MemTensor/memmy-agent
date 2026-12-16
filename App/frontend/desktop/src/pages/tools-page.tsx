import "./plugin-tools-layout.css";
/** Tools page module. */
import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import { ChevronDown, Link2, MessageCircle, Puzzle, RefreshCw, Wrench } from "lucide-react";
import { SearchField } from "../components/search-field.js";
import { useApiClients } from "../app/providers.js";
import { PRODUCT_TOUR_TOOLS_CONTENT_ANCHOR } from "../app/product-tour-layout.js";
import type { ChannelsClient } from "../api/channels-client.js";
import type { IntegrationsClient } from "../api/integrations-client.js";
import { ConnectChannelModal } from "../components/connect-channel-modal.js";
import { ConnectIntegrationModal } from "../components/connect-integration-modal.js";
import { CATEGORY_TABS, getAllIntegrationMeta, type IntegrationCategoryTab, type IntegrationMeta } from "../integrations/integration-meta.js";
import { deriveIntegrationState } from "../integrations/connection-state.js";
import { useTranslation } from "../i18n/use-translation.js";
import { useImConnectionsTranslation } from "../i18n/im-connections-messages.js";
import { appActions, loadToolConnectionRecords, toolsActions } from "../state/app-actions.js";
import { useAppState } from "../state/app-state.js";
import { selectConnectionForIntegration, selectStatusPrioritizedIntegrations, selectVisibleIntegrations, type ToolsState } from "../state/tools-slice.js";
import { isWindowsDesktopPlatform } from "../utils/window-fullscreen.js";
import { AppFrame } from "./app-frame.js";
import { PluginMarketplace } from "./plugin-marketplace.js";
import { ConnectionCatalogSection } from "./connection-catalog-section.js";
import { PersonalToolsSection } from "./personal-tools-section.js";
import "./plugin-marketplace.css";

const TOOLS_SECTIONS = [
  { id: "connections", Icon: Link2, label: "tools.connectionsTab" },
  { id: "channels", Icon: MessageCircle, label: "tools.hubChannelsTab" },
  { id: "plugins", Icon: Puzzle, label: "tools.hubPluginsTab" },
  { id: "personal", Icon: Wrench, label: "tools.hubPersonalTab" }
] as const;

export type ToolsSection = typeof TOOLS_SECTIONS[number]["id"];
export type ConnectionCatalogFilter = "all" | "connected";

const TOOLS_SECTION_HASH_RE = /^#tools-(connections|channels|plugins|personal)$/;

/** The URL hash that opens the tools page on one section, used by entries outside the page such as the slash menu. */
export function toolsSectionHash(section: ToolsSection): string {
  return `#tools-${section}`;
}

/**
 * Reads the section a link asked for and clears the hash, so the next visit from the sidebar starts on the default.
 *
 * @returns The requested section, or `connections` when the hash names none.
 */
export function takeInitialToolsSection(
  locationLike: Pick<Location, "hash" | "pathname" | "search"> | undefined = typeof window === "undefined" ? undefined : window.location,
  historyLike: Pick<History, "replaceState" | "state"> | undefined = typeof window === "undefined" ? undefined : window.history
): ToolsSection {
  const match = TOOLS_SECTION_HASH_RE.exec(locationLike?.hash ?? "");
  if (!match || !locationLike) return "connections";
  historyLike?.replaceState(historyLike.state, "", `${locationLike.pathname}${locationLike.search}`);
  return match[1] as ToolsSection;
}

const CONNECTION_REFRESH_INTERVAL_MS = 5_000;

/** Contract for tools page view props. */
export interface ToolsPageViewProps {
  tools: ToolsState;
  client?: IntegrationsClient;
  channelsClient?: ChannelsClient;
  search?: string;
  searchBySection?: Record<"connections" | "channels", string>;
  filterBySection?: Record<"connections" | "channels", ConnectionCatalogFilter>;
  activeCategory?: IntegrationCategoryTab;
  section?: ToolsSection;
  connectionFilter?: ConnectionCatalogFilter;
  onConnectionFilterChange?: (filter: ConnectionCatalogFilter, section?: "connections" | "channels") => void;
  marketplace?: ReactNode;
  pluginFilter?: "all" | "installed";
  pluginInstalledCount?: number;
  onPluginFilterChange?: (filter: "all" | "installed") => void;
  pluginSearch?: string;
  onPluginSearchChange?: (value: string) => void;
  onPluginRefresh?: () => void;
  onSectionChange?: (section: ToolsSection) => void;
  onSearchChange: (value: string, section?: "connections" | "channels") => void;
  onCategoryChange: (category: IntegrationCategoryTab) => void;
  onOpenIntegration: (integration: IntegrationMeta) => void;
  onModalClose: () => void;
  onConnectionsChanged: () => void;
}

/** Handles tools page. */
export function ToolsPage() {
  const { state, dispatch } = useAppState();
  const { clients } = useApiClients();
  const [searchBySection, setSearchBySection] = useState({ connections: "", channels: "" });
  const [filterBySection, setFilterBySection] = useState<Record<"connections" | "channels", ConnectionCatalogFilter>>({ connections: "all", channels: "all" });
  const [activeCategory, setActiveCategory] = useState<IntegrationCategoryTab>("All");
  const [section, setSection] = useState<ToolsSection>(() => takeInitialToolsSection());
  const [pluginFilter, setPluginFilter] = useState<"all" | "installed">("all");
  const [pluginInstalledCount, setPluginInstalledCount] = useState(0);
  const [pluginSearch, setPluginSearch] = useState("");
  const [pluginRefreshRequestId, setPluginRefreshRequestId] = useState(0);

  useEffect(() => {
    if ((section !== "connections" && section !== "channels") || !clients || !shouldLoadConnectionsForPage(state.tools.status)) {
      return;
    }

    void toolsActions.loadConnections(clients.integrations, clients.channels, dispatch);
  }, [clients, dispatch, section, state.tools.status]);

  useEffect(() => {
    if ((section !== "connections" && section !== "channels") || !clients || state.tools.status !== "ready") {
      return undefined;
    }

    const refresh = () => section === "channels"
      ? toolsActions.refreshChannelConnections(clients.channels, dispatch)
      : toolsActions.refreshConnections(clients.integrations, clients.channels, dispatch);
    if (section === "channels") void refresh();
    const interval = window.setInterval(() => void refresh(), CONNECTION_REFRESH_INTERVAL_MS);

    return () => window.clearInterval(interval);
  }, [clients, dispatch, section, state.tools.status]);

  const openIntegration = useCallback(
    (integration: IntegrationMeta) => {
      dispatch(appActions.openToolConnectModal(integration));
    },
    [dispatch]
  );

  const closeModal = useCallback(() => {
    dispatch(appActions.closeToolModal());
  }, [dispatch]);

  const refreshConnections = useCallback(() => {
    if (!clients) {
      return;
    }

    if (section === "channels" || state.tools.modal.kind === "channel") {
      void toolsActions.refreshChannelConnections(clients.channels, dispatch);
    } else {
      void toolsActions.refreshConnections(clients.integrations, clients.channels, dispatch);
    }
  }, [clients, dispatch, section, state.tools.modal.kind]);

  const changeCatalogSearch = useCallback((value: string, target: "connections" | "channels" = "connections") => {
    setSearchBySection((current) => ({ ...current, [target]: value }));
  }, []);
  const changeCatalogFilter = useCallback((value: ConnectionCatalogFilter, target: "connections" | "channels" = "connections") => {
    setFilterBySection((current) => ({ ...current, [target]: value }));
  }, []);
  return (
    <ToolsPageView
      tools={state.tools}
      client={clients?.integrations}
      channelsClient={clients?.channels}
      search={section === "connections" || section === "channels" ? searchBySection[section] : ""}
      searchBySection={searchBySection}
      filterBySection={filterBySection}
      activeCategory={activeCategory}
      section={section}
      onSectionChange={(next) => {
        if (next === section) return;
        if (state.tools.modal.kind !== "closed") dispatch(appActions.closeToolModal());
        setSection(next);
      }}
      connectionFilter={section === "connections" || section === "channels" ? filterBySection[section] : "all"}
      onConnectionFilterChange={changeCatalogFilter}
      pluginFilter={pluginFilter}
      pluginInstalledCount={pluginInstalledCount}
      onPluginFilterChange={setPluginFilter}
      pluginSearch={pluginSearch}
      onPluginSearchChange={setPluginSearch}
      onPluginRefresh={() => setPluginRefreshRequestId((current) => current + 1)}
      marketplace={<PluginMarketplace showHeader={false} showToolbar={false} filter={pluginFilter}
        search={pluginSearch} onSearchChange={setPluginSearch} refreshRequestId={pluginRefreshRequestId}
        onFilterChange={setPluginFilter} onInstalledCountChange={setPluginInstalledCount} />}
      onSearchChange={changeCatalogSearch}
      onCategoryChange={setActiveCategory}
      onOpenIntegration={openIntegration}
      onModalClose={closeModal}
      onConnectionsChanged={refreshConnections}
    />
  );
}

/** Reads load connections for page. */
export async function loadConnectionsForPage(client: IntegrationsClient, channelsClient: ChannelsClient) {
  return loadToolConnectionRecords(client, channelsClient);
}

/** Checks should load connections for page. */
export function shouldLoadConnectionsForPage(status: ToolsState["status"]): boolean {
  return status === "idle";
}

/** Handles tools page view. */
export function ToolsPageView(props: ToolsPageViewProps) {
  const { t, language } = useTranslation();
  const { t: imT } = useImConnectionsTranslation();
  const search = props.search ?? "";
  const activeCategory = props.activeCategory ?? "All";
  const section = props.section ?? "connections";
  // Mount each catalog on its first visit, then retain its DOM and local state.
  const [visitedSections, setVisitedSections] = useState<Set<ToolsSection>>(() => new Set([section]));
  useEffect(() => {
    setVisitedSections((current) => current.has(section) ? current : new Set([...current, section]));
  }, [section]);
  const allIntegrations = useMemo(() => getAllIntegrationMeta(language), [language]);
  const unavailableIntegrationsClient = useMemo(
    () => createUnavailableIntegrationsClient(t("tools.error.initializing")),
    [t]
  );
  const unavailableChannelsClient = useMemo(
    () => createUnavailableChannelsClient(imT("clientUnavailable")),
    [imT]
  );
  const connectionFilter = props.connectionFilter ?? "all";
  const toolsSearch = props.searchBySection?.connections ?? search;
  const channelsSearch = props.searchBySection?.channels ?? search;
  const toolsFilter = props.filterBySection?.connections ?? connectionFilter;
  const channelsFilter = props.filterBySection?.channels ?? connectionFilter;
  // Reuse the catalog React nodes as well as their DOM when only the active tab changes.
  const connectionPanels = useMemo(() => {
    const isConnected = (item: IntegrationMeta) => deriveIntegrationState(selectConnectionForIntegration(props.tools, item)) === "connected";
    return Object.fromEntries((["connections", "channels"] as const).map((panel) => {
      const catalog = allIntegrations.filter((item) => panel === "channels" ? item.isChannel : !item.isChannel);
      const panelSearch = panel === "channels" ? channelsSearch : toolsSearch;
      const panelFilter = panel === "channels" ? channelsFilter : toolsFilter;
      const filtered = selectStatusPrioritizedIntegrations(
        selectVisibleIntegrations(catalog, panelSearch, panel === "channels" ? "All" : activeCategory)
          .filter((item) => panelFilter !== "connected" || isConnected(item)), props.tools
      );
      return [panel, <ConnectionCatalogSection
        showHeader={false}
        showToolbar={false}
        kind={panel === "channels" ? "channels" : "tools"}
        items={filtered} tools={props.tools} loading={props.tools.status === "loading"} error={props.tools.loadError}
        search={panelSearch} onSearchChange={(value) => props.onSearchChange(value, panel)}
        filter={panelFilter} onFilterChange={(value) => props.onConnectionFilterChange?.(value, panel)}
        connectedCount={catalog.filter(isConnected).length}
        onOpenIntegration={props.onOpenIntegration} onRefresh={props.onConnectionsChanged}
        activeCategory={activeCategory} onCategoryChange={panel === "connections" ? props.onCategoryChange : undefined}
      />];
    }));
  }, [allIntegrations, props.tools, toolsSearch, channelsSearch, toolsFilter, channelsFilter, activeCategory,
    props.onSearchChange, props.onConnectionFilterChange, props.onOpenIntegration, props.onConnectionsChanged, props.onCategoryChange]);
  const modalIntegration = getModalIntegration(props.tools, allIntegrations);
  const modalConnection = modalIntegration ? selectConnectionForIntegration(props.tools, modalIntegration) : undefined;
  const statusFilter = section === "plugins" ? props.pluginFilter ?? "all" : section === "channels" ? channelsFilter : toolsFilter;
  const statusCount = section === "plugins" ? props.pluginInstalledCount ?? 0
    : allIntegrations.filter((item) => item.isChannel === (section === "channels")
      && deriveIntegrationState(selectConnectionForIntegration(props.tools, item)) === "connected").length;

  return (
    <AppFrame title={t("tools.hubTitle")} topBarInset={!isWindowsDesktopPlatform()} topBarInsetOffsetPx={-20}>
      <div
        className="app-frame-page-content h-full overflow-y-auto tools-page-content"
        style={{ paddingBottom: 24 }}
      >
        <div className="tools-page-navigation" data-window-drag-exclusion="tools-tabs" data-section={section}>
        <div role="tablist" aria-label={t("tools.hubTitle")} className="plugin-marketplace-tabs">
          {TOOLS_SECTIONS.map(({ id: item, Icon, label }) => (
            <button key={item} type="button" role="tab" id={`tools-tab-${item}`}
              aria-selected={section === item} aria-controls={`tools-panel-${item}`}
              onClick={() => props.onSectionChange?.(item)}
              className="plugin-marketplace-section-button">
              <Icon size={17} strokeWidth={1.8} aria-hidden="true" />
              {t(label)}
            </button>
          ))}
        </div>
        {section !== "personal" && <div className="tools-page-navigation-actions">
          <SearchField className="extension-catalog-search" label={section === "plugins" ? t("plugins.ui.searchTaskPlugins")
              : t(section === "channels" ? "connections.catalog.searchChatChannels" : "connections.catalog.searchAppTools")}
              value={section === "plugins" ? props.pluginSearch ?? "" : section === "channels" ? channelsSearch : toolsSearch}
              onChange={(value) => section === "plugins" ? props.onPluginSearchChange?.(value)
                : props.onSearchChange(value, section)} />
          {section === "connections" ? <label className="extension-catalog-category">
            <span className="sr-only">{t("connections.catalog.toolCategory")}</span>
            <select aria-label={t("connections.catalog.toolCategory")} value={activeCategory}
              onChange={(event) => props.onCategoryChange(event.target.value as IntegrationCategoryTab)}>
              {CATEGORY_TABS.map((category) => <option key={category} value={category}>{category === "All"
                ? t("connections.catalog.allCategories") : category === "Chat" ? t("connections.catalog.chat")
                  : category === "Productivity" ? t("connections.catalog.productivity")
                    : category === "Tools & Automation" ? t("connections.catalog.toolsAutomation")
                      : category === "Social" ? t("connections.catalog.social") : t("connections.catalog.platform")}</option>)}
            </select>
            <ChevronDown className="tools-page-category-chevron" size={15} aria-hidden="true" />
          </label> : null}
          <button type="button" aria-pressed={statusFilter !== "all"}
            className={`memory-log-filter tools-page-status-filter${statusFilter !== "all" ? " memory-log-filter--active" : ""}`}
            disabled={statusCount === 0 && statusFilter === "all"}
            onClick={() => section === "plugins"
              ? props.onPluginFilterChange?.(statusFilter === "all" ? "installed" : "all")
              : props.onConnectionFilterChange?.(statusFilter === "all" ? "connected" : "all", section)}>
            {`${section === "channels" ? imT("cardConnected") : t(section === "plugins" ? "memory.cliInstalled" : "settings.computerUse.connected")} (${statusCount})`}
          </button>
          <button type="button" className="memory-refresh-button tools-page-refresh"
            aria-label={t("common.refresh")} title={t("common.refresh")}
            disabled={section !== "plugins" && props.tools.status === "loading"}
            onClick={() => section === "plugins" ? props.onPluginRefresh?.() : props.onConnectionsChanged()}>
            <RefreshCw size={15} className={section !== "plugins" && props.tools.status === "loading" ? "animate-spin" : ""} aria-hidden="true" />
          </button>
        </div>}
        </div>
        {(["connections", "channels", "plugins"] as const).map((panel) => {
          if (panel !== section && !visitedSections.has(panel)) return null;
          return <div key={panel} className="extension-catalog-content"
            hidden={panel !== section}
            data-tour-anchor={panel === section ? PRODUCT_TOUR_TOOLS_CONTENT_ANCHOR : undefined} role="tabpanel"
            id={`tools-panel-${panel}`} aria-labelledby={`tools-tab-${panel}`}>
            {panel === "plugins" ? props.marketplace : connectionPanels[panel]}
          </div>;
        })}
        {section === "personal" && <div className="extension-catalog-content" role="tabpanel"
          id="tools-panel-personal" aria-labelledby="tools-tab-personal"
          data-tour-anchor={PRODUCT_TOUR_TOOLS_CONTENT_ANCHOR}>
          <PersonalToolsSection />
        </div>}
      </div>

      {props.tools.modal.kind !== "closed" &&
        (modalIntegration?.surface === "channel" ? (
          <ConnectChannelModal
            open={true}
            channel={modalIntegration}
            connection={modalConnection}
            client={props.channelsClient ?? unavailableChannelsClient}
            onClose={props.onModalClose}
            onChanged={props.onConnectionsChanged}
          />
        ) : (
          <ConnectIntegrationModal
            open={true}
            integration={modalIntegration}
            connection={modalConnection}
            client={props.client ?? unavailableIntegrationsClient}
            onClose={props.onModalClose}
            onChanged={props.onConnectionsChanged}
          />
        ))}
    </AppFrame>
  );
}

/**
 * Reads the integration item for the current modal.
 *
 * @param tools The tools state.
 * @param integrations The full integration meta list.
 * @returns The current modal item; null when not open or not found.
 */
function getModalIntegration(tools: ToolsState, integrations: IntegrationMeta[]): IntegrationMeta | null {
  const modal = tools.modal;

  if (modal.kind === "closed") {
    return null;
  }

  return integrations.find((item) => item.slug === modal.slug && item.surface === modal.kind) ?? null;
}

/**
 * Creates a placeholder integrations client for use before the client is initialized.
 *
 * @returns An IntegrationsClient that only throws an initialization error.
 */
function createUnavailableIntegrationsClient(message: string): IntegrationsClient {
  const unavailable = () => {
    throw Object.assign(new Error(message), { code: "internal" as const });
  };

  return {
    listCapabilities: async () => unavailable(),
    authorize: async () => unavailable(),
    listConnections: async () => unavailable(),
    deleteConnection: async () => unavailable(),
    reportConnectionEvent: async () => unavailable()
  };
}

/**
 * Creates a placeholder channels client for use before the client is initialized.
 *
 * @param message The initialization error text.
 * @returns A ChannelsClient that only throws an initialization error.
 */
function createUnavailableChannelsClient(message: string): ChannelsClient {
  const unavailable = () => {
    throw Object.assign(new Error(message), { code: "internal" as const });
  };

  return {
    listDefinitions: async () => unavailable(),
    listConnections: async () => unavailable(),
    connect: async () => unavailable(),
    pollConnect: async () => unavailable(),
    disconnect: async () => unavailable(),
    reportConnectionEvent: async () => unavailable()
  };
}
