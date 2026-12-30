import { Link2, MessageCircle, MoreHorizontal, Plus, RefreshCw } from "lucide-react";
import { SearchField } from "../components/search-field.js";
import { Memmy } from "../components/mascot/memmy.js";
import { deriveIntegrationState, type IntegrationConnectionState } from "../integrations/connection-state.js";
import { CATEGORY_TABS, IntegrationLogoBadge, type IntegrationCategoryTab, type IntegrationMeta } from "../integrations/integration-meta.js";
import { useTranslation } from "../i18n/use-translation.js";
import { useImConnectionsTranslation } from "./channels/i18n/im-connections-messages.js";
import { IM_CHANNEL_CARD_TEXT } from "./channels/channel-card-status.js";
import { selectConnectionForIntegration, type ToolsState } from "../state/tools-slice.js";

export interface ConnectionCatalogSectionProps {
  kind: "tools" | "channels";
  showHeader?: boolean;
  emptyMessage?: string;
  showFilter?: boolean;
  showToolbar?: boolean;
  /** The parent owns filtering and ordering; this view renders the supplied results. */
  items: IntegrationMeta[];
  tools: ToolsState;
  loading?: boolean;
  error?: string | null;
  search: string;
  onSearchChange(value: string): void;
  filter: "all" | "connected";
  onFilterChange(value: "all" | "connected"): void;
  connectedCount: number;
  onOpenIntegration(integration: IntegrationMeta): void;
  onRefresh(): void;
  activeCategory?: IntegrationCategoryTab;
  onCategoryChange?(category: IntegrationCategoryTab): void;
}

/** App tools and chat channels share a catalog, while preserving connection identity. */
export function ConnectionCatalogSection(props: ConnectionCatalogSectionProps) {
  const { t } = useTranslation();
  const { t: imT, channel: channelCatalog } = useImConnectionsTranslation();
  const channels = props.kind === "channels";
  const title = channels ? imT("title") : t("tools.connectionsTab");
  const searchLabel = channels ? t("connections.catalog.searchChatChannels") : t("connections.catalog.searchAppTools");
  const loading = props.loading ?? props.tools.status === "loading";
  const error = props.error === undefined ? props.tools.loadError : props.error;
  const timedOut = error && /timeout|timed out/i.test(error);

  return (
    <section className="memory-panel plugin-marketplace-section" aria-label={title}>
      {props.showHeader !== false ? <div className="memory-panel__header">
        <div className="memory-panel__header-main extension-catalog-heading">
          <Memmy pose={channels ? "chat" : "connect"} size={56} />
          <div className="extension-catalog-heading-copy">
            <h2 className="memory-panel__title">{title}</h2>
            <p className="memory-panel__subtitle">{channels
              ? imT("subtitle")
              : t("connections.catalog.connectYourAppAccountsSoMemmyCanUse")}</p>
          </div>
        </div>
        <button type="button" className="memory-refresh-button" disabled={loading} onClick={props.onRefresh}
          aria-label={t("common.refresh")} title={t("common.refresh")}>
          <RefreshCw size={15} className={loading ? "animate-spin" : ""} aria-hidden="true" />
        </button>
      </div> : null}

      {props.showToolbar !== false ? <div className="extension-catalog-toolbar">
        {props.showFilter !== false ? <div className="memory-log-filter-group" aria-label={t("connections.catalog.filterByConnectionStatus")}>
          {(["all", "connected"] as const).map((filter) => (
            <button key={filter} type="button" aria-pressed={props.filter === filter}
              className={`memory-log-filter${props.filter === filter ? " memory-log-filter--active" : ""}`}
              onClick={() => props.onFilterChange(filter)}>
              {filter === "all" ? t("memory.memories.all") : `${channels ? imT("cardConnected") : t("settings.computerUse.connected")} (${props.connectedCount})`}
            </button>
          ))}
        </div> : null}
        <SearchField className="extension-catalog-search" label={searchLabel} value={props.search} onChange={props.onSearchChange} />
        {!channels && props.onCategoryChange ? (
          <label className="extension-catalog-category">
            <span className="sr-only">{t("connections.catalog.toolCategory")}</span>
            <select aria-label={t("connections.catalog.toolCategory")} value={props.activeCategory ?? "All"}
              onChange={(event) => props.onCategoryChange?.(event.target.value as IntegrationCategoryTab)}>
              {CATEGORY_TABS.map((category) => <option key={category} value={category}>{categoryLabel(category, t)}</option>)}
            </select>
          </label>
        ) : null}
        {props.showHeader === false ? <button type="button" className="memory-refresh-button" disabled={loading} onClick={props.onRefresh}
          aria-label={t("common.refresh")} title={t("common.refresh")}>
          <RefreshCw size={15} className={loading ? "animate-spin" : ""} aria-hidden="true" />
        </button> : null}
      </div> : null}

      {timedOut ? (
        <div role="alert" className="tools-status-timeout">
          <span>{t("connections.catalog.statusTimeout")}</span>
          <button type="button" onClick={props.onRefresh}>{t("tools.connect.retry")}</button>
        </div>
      ) : error ? <p role="alert" className="mb-4 rounded-card border border-status-error/20 bg-status-error/5 p-3 text-sm text-status-error">{error}</p> : null}
      {loading ? <p role="status" className="mb-4 text-sm text-text-ink/55">{channels ? imT("loading") : t("connections.catalog.loadingConnectionStatus")}</p> : null}
      {!loading && props.items.length === 0 && !(error && props.emptyMessage) ? (
        <div className="memory-state-box extension-catalog-empty-state">
          <span className="extension-catalog-empty-state__icon">
            {channels ? <MessageCircle size={20} aria-hidden="true" /> : <Link2 size={20} aria-hidden="true" />}
          </span>
          <p>{props.emptyMessage ?? (channels && !props.search ? imT("empty") : props.filter === "connected" && !props.search
            ? t("connections.catalog.noConnectedItemsYet")
            : t("connections.catalog.noMatchingResults"))}</p>
        </div>
      ) : null}

      <div className="plugin-marketplace-grid connection-catalog-grid">
        {props.items.map((original) => {
          const copy = original.isChannel ? channelCatalog[original.slug as keyof typeof channelCatalog] : undefined;
          const item = copy ? { ...original, ...copy } : original;
          const state = deriveIntegrationState(selectConnectionForIntegration(props.tools, item));
          const manage = state === "connected" || state === "pending";
          const wholeCard = !item.isChannel && state === "connected";
          const imCopy = IM_CHANNEL_CARD_TEXT[state];
          const action = item.isChannel ? imT(imCopy.action) : manage ? t("settings.computerUse.extensionManage") : state === "expired" || state === "error" ? t("computerHistory.wechat.reconnectButton") : t("tools.connect.btn");
          const kind = item.surface === "channel" ? t("connections.catalog.chatChannel") : t("connections.catalog.appTool");
          const actionLabel = t("connections.catalog.label", { action: action, name: item.name, kind: kind });
          const statusLabel = item.isChannel ? imT(imCopy.label) : connectionStatusLabel(state, t);
          return (
            <article key={item.identity} className="plugin-marketplace-row" data-surface={item.surface} data-whole-card={wholeCard || undefined} aria-label={`${item.name} · ${kind}`}>
              <button type="button" className="plugin-marketplace-summary" disabled={loading}
                title={item.isChannel ? item.description : undefined}
                aria-label={wholeCard ? actionLabel : item.isChannel
                  ? `${item.name}, ${statusLabel}. ${imT(imCopy.description)}.`
                  : t("connections.catalog.view", { name: item.name, kind: kind })}
                onClick={() => props.onOpenIntegration(item)}>
                <IntegrationLogoBadge slug={item.slug} name={item.name} surface={item.surface} sizeClassName="plugin-marketplace-icon" />
                <span className="plugin-marketplace-text">
                  <span className="plugin-marketplace-name" title={item.name}>{item.name}</span>
                  {statusLabel ? <span role="status" className={`extension-catalog-connection-status extension-catalog-connection-status--${state}`}>{statusLabel}</span> : null}
                </span>
              </button>
              {!wholeCard && <div className="plugin-marketplace-row-actions">
                <button type="button" className="plugin-marketplace-icon-button" aria-label={actionLabel} title={actionLabel}
                  disabled={loading} onClick={() => props.onOpenIntegration(item)}>
                  {manage ? <MoreHorizontal size={18} aria-hidden="true" /> : <Plus size={18} aria-hidden="true" />}
                </button>
              </div>}
            </article>
          );
        })}
      </div>
    </section>
  );
}

type CatalogTranslate = ReturnType<typeof useTranslation>["t"];

function categoryLabel(category: IntegrationCategoryTab, t: CatalogTranslate): string {
  switch (category) {
    case "All": return t("connections.catalog.allCategories");
    case "Chat": return t("connections.catalog.chat");
    case "Productivity": return t("connections.catalog.productivity");
    case "Tools & Automation": return t("connections.catalog.toolsAutomation");
    case "Social": return t("connections.catalog.social");
    case "Platform": return t("connections.catalog.platform");
  }
}

function connectionStatusLabel(state: IntegrationConnectionState, t: CatalogTranslate): string | null {
  switch (state) {
    case "connected": return t("settings.computerUse.connected");
    case "pending": return t("tools.card.connecting");
    case "expired": return t("connections.catalog.expired");
    case "error": return t("settings.modelWorkspace.testFailed");
    case "disconnected": return null;
  }
}
