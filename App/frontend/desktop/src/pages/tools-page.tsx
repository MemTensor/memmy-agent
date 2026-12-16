import "./plugin-tools-layout.css";
/** Tools page module. */
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { ArrowLeft, Link2, MessageCircle, Plus, Puzzle, Wrench } from "lucide-react";
import { SearchField } from "../components/search-field.js";
import { useApiClients } from "../app/providers.js";
import { PRODUCT_TOUR_TOOLS_CONTENT_ANCHOR } from "../app/product-tour-layout.js";
import type { ChannelsClient } from "../api/channels-client.js";
import type { IntegrationsClient } from "../api/integrations-client.js";
import { ConnectChannelModal } from "../components/connect-channel-modal.js";
import { ConnectIntegrationModal } from "../components/connect-integration-modal.js";
import { getAllIntegrationMeta, type IntegrationMeta } from "../integrations/integration-meta.js";
import { deriveIntegrationState } from "../integrations/connection-state.js";
import { useTranslation } from "../i18n/use-translation.js";
import { appActions, loadToolConnectionRecords, toolsActions } from "../state/app-actions.js";
import { useAppState } from "../state/app-state.js";
import { selectConnectionForIntegration, selectStatusPrioritizedIntegrations, selectVisibleIntegrations, type ToolsState } from "../state/tools-slice.js";
import { isWindowsDesktopPlatform } from "../utils/window-fullscreen.js";
import { AppFrame } from "./app-frame.js";
import { PluginMarketplace } from "./plugin-marketplace.js";
import { ConnectionCatalogSection } from "./connection-catalog-section.js";
import "./plugin-marketplace.css";
import { Button } from "../components/button.js";
import { MyTools, usePersonalTools } from "./personal-tools-section.js";
import type { PersonalToolsClient } from "../api/personal-tools-client.js";

export type ToolsSection = "connections" | "channels" | "plugins";
export type ConnectionCatalogFilter = "all" | "connected";

const TOOLS_SECTION_HASH_RE = /^#tools-(connections|channels|plugins)$/;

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
  personalTools?: PersonalToolsClient;
  tools: ToolsState;
  client?: IntegrationsClient;
  channelsClient?: ChannelsClient;
  search?: string;
  searchBySection?: Record<"connections" | "channels", string>;
  filterBySection?: Record<"connections" | "channels", ConnectionCatalogFilter>;
  section?: ToolsSection;
  connectionFilter?: ConnectionCatalogFilter;
  onConnectionFilterChange?: (filter: ConnectionCatalogFilter, section?: "connections" | "channels") => void;
  marketplace?: ReactNode;
  pluginFilter?: "all" | "installed";
  pluginInstalledCount?: number;
  onPluginFilterChange?: (filter: "all" | "installed") => void;
  pluginSearch?: string;
  onPluginSearchChange?: (value: string) => void;
  onSectionChange?: (section: ToolsSection) => void;
  onSearchChange: (value: string, section?: "connections" | "channels") => void;
  onOpenIntegration: (integration: IntegrationMeta) => void;
  onModalClose: () => void;
  onConnectionsChanged: () => void;
}

/** Handles tools page. */
export function ToolsPage() {
  const { state, dispatch } = useAppState();
  const { clients } = useApiClients();
  const [searchBySection, setSearchBySection] = useState({ connections: "", channels: "" });
  const [librarySearch, setLibrarySearch] = useState("");
  const [filterBySection, setFilterBySection] = useState<Record<"connections" | "channels", ConnectionCatalogFilter>>(
    () => ({ connections: typeof window !== "undefined" && window.location.hash === "#my-tools" ? "connected" : "all", channels: "all" })
  );
  const [section, setSection] = useState<ToolsSection>(() => takeInitialToolsSection());
  const [pluginFilter, setPluginFilter] = useState<"all" | "installed">("all");
  const [pluginInstalledCount, setPluginInstalledCount] = useState(0);
  const [pluginSearch, setPluginSearch] = useState("");

  useEffect(() => {
    if (section === "plugins" || !clients || !shouldLoadConnectionsForPage(state.tools.status)) {
      return;
    }

    void toolsActions.loadConnections(clients.integrations, clients.channels, dispatch);
  }, [clients, dispatch, section, state.tools.status]);

  useEffect(() => {
    if (section === "plugins" || !clients || state.tools.status !== "ready") {
      return undefined;
    }

    const interval = window.setInterval(() => {
      void toolsActions.refreshConnections(clients.integrations, clients.channels, dispatch);
    }, CONNECTION_REFRESH_INTERVAL_MS);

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

    void toolsActions.refreshConnections(clients.integrations, clients.channels, dispatch);
  }, [clients, dispatch]);

  const changeCatalogSearch = useCallback((value: string, target: "connections" | "channels" = "connections") => {
    setSearchBySection((current) => ({ ...current, [target]: value }));
  }, []);
  const changeCatalogFilter = useCallback((value: ConnectionCatalogFilter, target: "connections" | "channels" = "connections") => {
    if (target === "connections") setLibrarySearch("");
    setFilterBySection((current) => ({ ...current, [target]: value }));
  }, []);
  const inLibrary = section === "connections" && filterBySection.connections === "connected";
  return (
    <ToolsPageView
      key={JSON.stringify([state.bootstrap?.app.userMode, state.account.userId])}
      personalTools={clients?.personalTools}
      tools={state.tools}
      client={clients?.integrations}
      channelsClient={clients?.channels}
      search={section === "plugins" ? "" : searchBySection[section]}
      searchBySection={inLibrary ? { ...searchBySection, connections: librarySearch } : searchBySection}
      filterBySection={filterBySection}
      section={section}
      onSectionChange={(next) => {
        if (next === section) return;
        if (state.tools.modal.kind !== "closed") dispatch(appActions.closeToolModal());
        setSection(next);
      }}
      connectionFilter={section === "plugins" ? "all" : filterBySection[section]}
      onConnectionFilterChange={changeCatalogFilter}
      pluginFilter={pluginFilter}
      pluginInstalledCount={pluginInstalledCount}
      onPluginFilterChange={setPluginFilter}
      pluginSearch={pluginSearch}
      onPluginSearchChange={setPluginSearch}
      marketplace={<PluginMarketplace showHeader={false} showToolbar={false} filter={pluginFilter}
        search={pluginSearch} onSearchChange={setPluginSearch}
        onFilterChange={setPluginFilter} onInstalledCountChange={setPluginInstalledCount} />}
      onSearchChange={inLibrary ? setLibrarySearch : changeCatalogSearch}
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
  const { t } = useTranslation();
  const search = props.search ?? "";
  const section = props.section ?? "connections";
  // Mount each catalog on its first visit, then retain its DOM and local state.
  const [visitedSections, setVisitedSections] = useState<Set<ToolsSection>>(() => new Set([section]));
  useEffect(() => {
    setVisitedSections((current) => current.has(section) ? current : new Set([...current, section]));
  }, [section]);
  const allIntegrations = useMemo(() => getAllIntegrationMeta(), []);
  const unavailableIntegrationsClient = useMemo(
    () => createUnavailableIntegrationsClient(t("tools.error.initializing")),
    [t]
  );
  const unavailableChannelsClient = useMemo(
    () => createUnavailableChannelsClient(t("tools.error.initializing")),
    [t]
  );
  const connectionFilter = props.connectionFilter ?? "all";
  const toolsSearch = props.searchBySection?.connections ?? search;
  const channelsSearch = props.searchBySection?.channels ?? search;
  const toolsFilter = props.filterBySection?.connections ?? connectionFilter;
  const channelsFilter = props.filterBySection?.channels ?? connectionFilter;
  const inLibrary = section === "connections" && toolsFilter === "connected";
  const { tools: personalTools, open: openEditor, addButton, modal: personalModal, loadError } = usePersonalTools(props.personalTools, inLibrary, () => {
    if (toolsSearch) props.onSearchChange("", "connections");
  });
  const scrollRef = useRef<HTMLDivElement>(null);
  const catalogScrollTop = useRef(0);
  // Reuse the catalog React nodes as well as their DOM when only the active tab changes.
  const connectionPanels = useMemo(() => {
    const isConnected = (item: IntegrationMeta) => deriveIntegrationState(selectConnectionForIntegration(props.tools, item)) === "connected";
    return Object.fromEntries((["connections", "channels"] as const).map((panel) => {
      const catalog = allIntegrations.filter((item) => panel === "channels" ? item.isChannel : !item.isChannel);
      const panelSearch = panel === "channels" ? channelsSearch : toolsSearch;
      const panelFilter = panel === "channels" ? channelsFilter : toolsFilter;
      const filtered = selectStatusPrioritizedIntegrations(
        selectVisibleIntegrations(catalog, panelSearch, "All")
          .filter((item) => panelFilter !== "connected" || isConnected(item)), props.tools
      );
      const results = <ConnectionCatalogSection
        showHeader={false}
        showToolbar={false}
        emptyMessage={panel === "connections" && panelFilter === "connected" && !panelSearch.trim()
          ? t("tools.personal.officialEmpty") : undefined}
        kind={panel === "channels" ? "channels" : "tools"}
        items={filtered} tools={props.tools} loading={props.tools.status === "loading"}
        error={panel === "connections" && panelFilter === "connected" && loadError ? loadError : props.tools.loadError}
        search={panelSearch} onSearchChange={(value) => props.onSearchChange(value, panel)}
        filter={panelFilter} onFilterChange={(value) => props.onConnectionFilterChange?.(value, panel)}
        connectedCount={catalog.filter(isConnected).length}
        onOpenIntegration={props.onOpenIntegration} onRefresh={props.onConnectionsChanged}
      />;
      if (panel === "channels" || panelFilter !== "connected") return [panel, results];
      return [panel, <MyTools tools={personalTools} search={panelSearch} hasOfficialMatches={filtered.length > 0}
        onOpen={openEditor}>{results}</MyTools>];
    }));
  }, [allIntegrations, personalTools, openEditor, loadError, props.tools, toolsSearch, channelsSearch, toolsFilter, channelsFilter,
    props.onSearchChange, props.onConnectionFilterChange, props.onOpenIntegration, props.onConnectionsChanged, t]);
  const modalIntegration = getModalIntegration(props.tools, allIntegrations);
  const modalConnection = modalIntegration ? selectConnectionForIntegration(props.tools, modalIntegration) : undefined;
  const libraryTitle = t("tools.personal.title");
  const parentTitle = t("tools.connectionsTab");
  const filterActive = section === "plugins" ? props.pluginFilter === "installed" : channelsFilter === "connected";
  const statusCount = section === "plugins" ? props.pluginInstalledCount ?? 0
    : section === "channels" ? allIntegrations.filter(item => item.isChannel &&
      deriveIntegrationState(selectConnectionForIntegration(props.tools, item)) === "connected").length : 0;

  function navigateLibrary(enter: boolean) {
    if (enter) catalogScrollTop.current = scrollRef.current?.scrollTop ?? 0;
    props.onConnectionFilterChange?.(enter ? "connected" : "all", "connections");
    if (!enter && window.location.hash === "#my-tools") {
      window.history.replaceState(window.history.state, "", window.location.pathname + window.location.search);
    }
    requestAnimationFrame(() => {
      const root = scrollRef.current;
      if (!root) return;
      root.scrollTop = enter ? 0 : catalogScrollTop.current;
      root.querySelector<HTMLButtonElement>(enter ? ".tools-library-back" : ".tools-library-open")?.focus({ preventScroll: true });
    });
  }

  return (
    <AppFrame title={t("tools.hubTitle")} topBarInset={!isWindowsDesktopPlatform()} topBarInsetOffsetPx={-20}>
      <div
        ref={scrollRef}
        className="app-frame-page-content h-full overflow-y-auto tools-page-content"
        style={{ paddingBottom: 24 }}
      >
        <div className="tools-page-navigation" data-window-drag-exclusion="tools-tabs" data-section={section}>
        {inLibrary ? <div className="tools-library-title">
          <button type="button" className="tools-library-back" aria-label={t("tools.personal.back", { name: parentTitle })}
            title={t("tools.personal.back", { name: parentTitle })} onClick={() => navigateLibrary(false)}>
            <ArrowLeft size={16} aria-hidden="true" />
          </button>
          <h1>{libraryTitle}</h1>
        </div> : <div role="tablist" aria-label={t("tools.hubTitle")} className="plugin-marketplace-tabs">
          {(["connections", "channels", "plugins"] as const).map((item) => {
            const label = t(item === "plugins" ? "tools.hubPluginsTab" : item === "channels" ? "tools.hubChannelsTab" : "tools.connectionsTab");
            return <button key={item} type="button" role="tab" id={`tools-tab-${item}`}
              aria-selected={section === item} aria-controls={`tools-panel-${item}`}
              onClick={() => props.onSectionChange?.(item)}
              className="plugin-marketplace-section-button">
              {item === "connections"
                ? <Link2 size={17} strokeWidth={1.8} aria-hidden="true" />
                : item === "channels"
                  ? <MessageCircle size={17} strokeWidth={1.8} aria-hidden="true" />
                  : <Puzzle size={17} strokeWidth={1.8} aria-hidden="true" />}
              <span className="tools-tab-label" data-label={label}>{label}</span>
            </button>;
          })}
        </div>}
        <div className="tools-page-navigation-actions">
          <SearchField key={inLibrary ? "my-tools" : section} className="extension-catalog-search"
              label={inLibrary ? t("tools.personal.search", { name: libraryTitle })
              : section === "plugins" ? t("plugins.ui.searchTaskPlugins")
              : t(section === "channels" ? "connections.catalog.searchChatChannels" : "connections.catalog.searchAppTools")}
              value={section === "plugins" ? props.pluginSearch ?? "" : section === "channels" ? channelsSearch : toolsSearch}
              onChange={(value) => section === "plugins" ? props.onPluginSearchChange?.(value)
                : props.onSearchChange(value, section)} />
          {section !== "connections" && (
            <button type="button" aria-pressed={filterActive}
              className={`memory-log-filter tools-page-status-filter${filterActive ? " memory-log-filter--active" : ""}`}
              disabled={statusCount === 0 && !filterActive}
              onClick={() => section === "plugins"
                ? props.onPluginFilterChange?.(filterActive ? "all" : "installed")
                : props.onConnectionFilterChange?.(filterActive ? "all" : "connected", "channels")}>
              {`${t(section === "plugins" ? "memory.cliInstalled" : "settings.computerUse.connected")} (${statusCount})`}
            </button>
          )}
          {section === "connections" && !inLibrary && (
            <button type="button" className="tools-library-open" onClick={() => navigateLibrary(true)}>
              <Wrench size={16} aria-hidden="true" />{libraryTitle}
            </button>
          )}
          {inLibrary && (
            <Button type="button" ref={addButton} size="sm" variant="primary" className="personal-tools-add"
              onClick={event => openEditor(event.currentTarget)}>
              <Plus size={14} aria-hidden="true" />{t("tools.personal.add")}
            </Button>
          )}
        </div>
        </div>
        {(["connections", "channels", "plugins"] as const).map((panel) => {
          if (panel !== section && !visitedSections.has(panel)) return null;
          return <div key={panel} className="extension-catalog-content"
            hidden={panel !== section}
            data-tour-anchor={panel === section ? PRODUCT_TOUR_TOOLS_CONTENT_ANCHOR : undefined}
            role={inLibrary ? "region" : "tabpanel"} aria-label={inLibrary ? libraryTitle : undefined}
            id={`tools-panel-${panel}`} aria-labelledby={inLibrary ? undefined : `tools-tab-${panel}`}>
            {panel === "plugins" ? props.marketplace : connectionPanels[panel]}
          </div>;
        })}
      </div>

      {personalModal}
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
