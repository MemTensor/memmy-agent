import { useEffect, useLayoutEffect, useState } from "react";
import { createPortal } from "react-dom";
import { BookOpen, Clock3, FileText, Loader2, MessageSquare, MoreHorizontal, Puzzle, RefreshCw, Scale, Trash2, X } from "lucide-react";
import { SearchField } from "../components/search-field.js";
import type { InstalledPlugin, PluginEligibility, PluginManifest } from "@memmy/local-api-contracts";
import { Banner } from "../components/banner.js";
import { ConfirmDialog } from "../components/confirm-dialog.js";
import { Modal } from "../components/modal.js";
import { Tooltip } from "../components/tooltip.js";
import { useTranslation } from "../i18n/use-translation.js";
import { pluginStarterPrompt } from "../lib/plugin-starter-prompt.js";
import { TEACH_MODE_PLUGIN_ID } from "../lib/teach-mode-plugin.js";
import { Memmy } from "../components/mascot/memmy.js";
import { PluginDetailPreview } from "./plugin-detail-preview.js";
import { resolvePluginIcon } from "./plugin-icons.js";
import { isNewerPluginVersion } from "./plugin-version.js";

export interface MarketplacePlugin {
  id: string;
  name: string;
  description: string;
  category: "legal" | "research" | "office" | "other";
  version?: string;
  defaultInstalled?: boolean;
  /** Icon name declared by the plugin's first command that specifies one. */
  icon?: string;
  /** Declared by the plugin: needs a signed-in account to install/use. */
  requiresLogin?: boolean;
  /** Presentation recommendation only; never restricts installation or use. */
  requiresOfficialModel?: boolean;
  installed?: InstalledPlugin;
  eligibility?: PluginEligibility;
  installable: boolean;
}

export interface PluginMarketplaceSectionProps {
  showHeader?: boolean;
  showFilter?: boolean;
  showToolbar?: boolean;
  filter?: "all" | "installed";
  search?: string;
  onFilterChange?: (filter: "all" | "installed") => void;
  onSearchChange?: (value: string) => void;
  onInstalledCountChange?: (count: number) => void;
  /** The parent supplies the catalog after applying account visibility rules. */
  plugins: MarketplacePlugin[];
  loading?: boolean;
  error?: string | null;
  /** Ambient reminders (catalog or model state); shown as warnings, not errors. */
  notices?: string[];
  actionError?: string | null;
  actionErrorPluginId?: string | null;
  /** Clears the action error in the owner, so a repeated failure is not silently swallowed. */
  onActionErrorDismiss?(): void;
  busyId?: string | null;
  /** Temporarily block lifecycle mutations while keeping refresh available. */
  actionsDisabled?: boolean;
  onInstall(plugin: MarketplacePlugin): void;
  onUpdate(plugin: MarketplacePlugin): void;
  onUninstall(plugin: MarketplacePlugin): void;
  onEnable(plugin: MarketplacePlugin): void;
  onCheckUpdate?(plugin: MarketplacePlugin): Promise<{ version?: string; updateAvailable: boolean }>;
  onAddToChat(plugin: MarketplacePlugin): void;
  onConfigureModel(): void;
  onRefresh(): void;
  onSignIn?(): void;
  officialModelReady: boolean | undefined;
  /**
   * Account sign-in state, sourced from the server. Login is applied per plugin
   * (only plugins that declare it), never as a section-wide gate. Whitelist / beta
   * eligibility is applied upstream when the parent builds `plugins`, and will be
   * fed by the server through the same seam.
   */
  signedIn?: boolean;
}

/** The command the plugin actually declares; `/<id>` is never treated as one. */
function declaredPluginCommand(plugin: MarketplacePlugin) {
  if (plugin.installed?.state !== "active") return undefined;
  return plugin.installed.manifest.commands?.[0];
}

/**
 * The draft behind the card's "Use" action.
 *
 * A command without an Agent skill takes its text as arguments, so it is only
 * prepended and never followed by a sentence. A command that hands the request
 * to the Agent starts one when the draft is empty; a plugin without a command
 * only fills the composer when the draft is empty too, so typed text is never
 * overwritten.
 */
export function pluginUseDraft(plugin: MarketplacePlugin, draft: string, t: ReturnType<typeof useTranslation>["t"]): string {
  const command = declaredPluginCommand(plugin);
  if (command && !command.agentSkillId) return addPluginCommandToDraft(command.command, draft);
  if (draft.trim()) return command ? addPluginCommandToDraft(command.command, draft) : draft;
  const starter = pluginStarterPrompt(plugin.id, plugin.name, t);
  return command ? `${command.command}  ${starter}` : starter;
}

/** Prepends a plugin command without duplicating it or wiping the current draft. */
export function addPluginCommandToDraft(command: string, draft: string): string {
  const existing = draft.trim();
  if (!existing) return `${command}  `;
  const leading = existing.split(/\s/, 1)[0];
  if (leading === command) return existing === command ? `${command}  ` : draft;
  return `${command}  ${existing}`;
}

type PrimaryAction = "install" | "update" | "enable" | "configure" | "sign-in" | "unavailable" | null;

/** A plugin needs sign-in when it declares login (or an official model, which is account-owned) and the user is signed out. */
function pluginNeedsSignIn(plugin: MarketplacePlugin, signedIn: boolean): boolean {
  return plugin.eligibility?.reason === "login_required" || (!signedIn && Boolean(plugin.requiresLogin));
}

/** Catalog presentation only: installation state always comes from the parent. */
export function PluginMarketplaceSection(props: PluginMarketplaceSectionProps) {
  const { t } = useTranslation();
  const [localFilter, setLocalFilter] = useState<"all" | "installed">("all");
  const filter = props.filter ?? localFilter;
  const setFilter = props.onFilterChange ?? setLocalFilter;
  const [localQuery, setLocalQuery] = useState("");
  const query = props.search ?? localQuery;
  const setQuery = props.onSearchChange ?? setLocalQuery;
  const [detailId, setDetailId] = useState<string | null>(null);
  const [menuId, setMenuId] = useState<string | null>(null);
  const [uninstallId, setUninstallId] = useState<string | null>(null);
  const [checkingId, setCheckingId] = useState<string | null>(null);
  const [checkToast, setCheckToast] = useState<{
    pluginId: string;
    kind: "current" | "available" | "failed" | "unknown";
    version?: string;
    name?: string;
  } | null>(null);
  const [toastAnchor, setToastAnchor] = useState<{ top: number; left: number; width: number } | null>(null);
  const [checkedUpdate, setCheckedUpdate] = useState<{
    pluginId: string;
    installedVersion: string;
    version?: string;
    updateAvailable: boolean;
  } | null>(null);
  const installedCount = props.plugins.filter((plugin) => plugin.installed?.state === "active").length;
  useEffect(() => props.onInstalledCountChange?.(installedCount), [installedCount, props.onInstalledCountChange]);
  const normalizedQuery = query.trim().toLocaleLowerCase();
  const visiblePlugins = props.plugins.filter((plugin) => (
    (filter === "all" || plugin.installed?.state === "active")
    && `${plugin.name}\n${plugin.description}`.toLocaleLowerCase().includes(normalizedQuery)
  ));
  const detail = props.plugins.find((plugin) => plugin.id === detailId);
  const detailNote = detail ? detailModelNote(detail, t) : null;
  const confirmedPlugin = props.plugins.find((plugin) => plugin.id === uninstallId);
  const busy = Boolean(props.busyId) || Boolean(props.loading);
  const actionsDisabled = busy || Boolean(props.actionsDisabled) || Boolean(checkingId);
  const confirmationValid = Boolean(confirmedPlugin?.installed);
  const signedIn = props.signedIn !== false;
  // Closed banners stay closed for this visit; the owner can still show them again by changing the text.
  const [dismissedBanners, setDismissedBanners] = useState<Set<string>>(() => new Set());
  const dismissBanner = (key: string) => setDismissedBanners((current) => (
    current.has(key) ? current : new Set(current).add(key)
  ));
  const detailActionErrorVisible = Boolean(detail && props.actionErrorPluginId === detail.id
    && props.actionError && !dismissedBanners.has(`action:${props.actionError}`));

  useEffect(() => {
    if (!checkToast) return;
    const timeout = window.setTimeout(() => setCheckToast(null), 3_400);
    return () => window.clearTimeout(timeout);
  }, [checkToast]);

  useLayoutEffect(() => {
    if (!checkToast || !detailId) { setToastAnchor(null); return; }
    const modal = document.querySelector<HTMLElement>(".plugin-marketplace-detail");
    if (!modal) return;
    const measure = () => {
      const rect = modal.getBoundingClientRect();
      setToastAnchor((current) => current?.top === rect.top && current.left === rect.left && current.width === rect.width
        ? current : { top: rect.top, left: rect.left, width: rect.width });
    };
    measure();
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(measure);
    observer?.observe(modal);
    window.addEventListener("resize", measure);
    return () => { observer?.disconnect(); window.removeEventListener("resize", measure); };
  }, [checkToast, detailId]);

  useEffect(() => {
    if (!menuId) return;
    const closeOutside = (event: PointerEvent) => {
      if (!(event.target instanceof Element) || !event.target.closest("[data-plugin-menu]")) setMenuId(null);
    };
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setMenuId(null);
        document.querySelector<HTMLButtonElement>(`[data-menu-trigger="${CSS.escape(menuId)}"]`)?.focus();
      }
    };
    document.querySelector<HTMLElement>("[role=menu] [role=menuitem]")?.focus();
    document.addEventListener("pointerdown", closeOutside);
    document.addEventListener("keydown", closeOnEscape);
    return () => {
      document.removeEventListener("pointerdown", closeOutside);
      document.removeEventListener("keydown", closeOnEscape);
    };
  }, [menuId]);

  function requestUninstall(plugin: MarketplacePlugin) {
    if (actionsDisabled) return;
    setMenuId(null);
    setCheckToast(null);
    setDetailId(null);
    setUninstallId(plugin.id);
  }

  function openDetail(pluginId: string) {
    setCheckToast(null);
    setDetailId(pluginId);
  }

  async function checkUpdate(plugin: MarketplacePlugin) {
    if (!props.onCheckUpdate || actionsDisabled || !plugin.installed) return;
    setCheckedUpdate(null);
    setCheckToast(null);
    setCheckingId(plugin.id);
    try {
      const result = await props.onCheckUpdate(plugin);
      if (!result.version) {
        setMenuId(null);
        setCheckToast({ pluginId: plugin.id, kind: "unknown" });
      } else if (!result.updateAvailable) {
        setMenuId(null);
        setCheckToast({ pluginId: plugin.id, kind: "current" });
      } else {
        setCheckedUpdate({ pluginId: plugin.id, installedVersion: plugin.installed.version, ...result });
        setMenuId(null);
        setCheckToast({ pluginId: plugin.id, kind: "available", version: result.version });
      }
    } catch {
      setMenuId(null);
      setCheckToast({ pluginId: plugin.id, kind: "failed", name: plugin.name });
    } finally {
      setCheckingId(null);
    }
  }

  function installFromCard(plugin: MarketplacePlugin) {
    if (actionsDisabled) return;
    if (pluginNeedsSignIn(plugin, signedIn)) { props.onSignIn?.(); return; }
    if (plugin.installed) props.onEnable(plugin);
    else if (plugin.installable) props.onInstall(plugin);
  }

  function addToChat(plugin: MarketplacePlugin) {
    if (plugin.installed?.state !== "active" || plugin.installed.eligibility?.canUse === false || plugin.eligibility?.canUse === false) return;
    setMenuId(null);
    setCheckToast(null);
    setDetailId(null);
    props.onAddToChat(plugin);
  }

  function updateStatus(plugin: MarketplacePlugin) {
    if (plugin.installed?.update) return plugin.installed.update.status;
    if (props.busyId === plugin.id && primaryAction(plugin, signedIn, props.officialModelReady) === "update") {
      // The Agent can be busy between plugin calls; await the Host status.
      return "waiting";
    }
    return undefined;
  }

  /** Only installation and trying a usable plugin are primary card actions. */
  function renderCardAction(plugin: MarketplacePlugin) {
    if (!pluginNeedsSignIn(plugin, signedIn)
      && (plugin.eligibility?.canUse === false || plugin.installed?.eligibility?.canUse === false || (!plugin.installed && !plugin.installable))) {
      const label = plugin.eligibility?.canUse === false || plugin.installed?.eligibility?.canUse === false
        ? t("plugins.ui.accessUnavailable") : t("plugins.ui.comingSoon");
      return (
        <span className="plugin-marketplace-action plugin-marketplace-action--disabled" role="status" aria-label={label}>
          {label}
        </span>
      );
    }
    if (!plugin.installed || plugin.installed.state !== "active") {
      return (
        <button type="button" className="plugin-marketplace-action plugin-marketplace-action--install"
          aria-label={t("plugins.ui.install", { name: plugin.name })}
          title={pluginNeedsSignIn(plugin, signedIn) ? t("plugins.ui.signInToUse2") : undefined}
          disabled={actionsDisabled} onClick={() => installFromCard(plugin)}>
          {t("settings.computerUse.extensionInstall")}
        </button>
      );
    }
    return <Tooltip content={pluginNeedsSignIn(plugin, signedIn) ? t("plugins.ui.signInToUse2") : t("plugins.ui.tryIt")}>
      <button type="button" className="plugin-marketplace-icon-button plugin-marketplace-card-try"
        aria-label={t("plugins.ui.addToChat", { name: plugin.name })}
        disabled={actionsDisabled}
        onClick={() => pluginNeedsSignIn(plugin, signedIn) ? props.onSignIn?.() : addToChat(plugin)}>
        <MessageSquare size={16} aria-hidden="true" />
      </button>
    </Tooltip>;
  }

  function renderPrimary(plugin: MarketplacePlugin) {
    const needsSignIn = pluginNeedsSignIn(plugin, signedIn);
    const unavailable = !needsSignIn && (plugin.eligibility?.canUse === false
      || plugin.installed?.eligibility?.canUse === false || (!plugin.installed && !plugin.installable));
    const canTry = plugin.installed?.state === "active" && !unavailable && !needsSignIn;
    const working = props.busyId === plugin.id || isTransitioning(plugin);
    const updating = updateStatus(plugin);
    const label = updating === "waiting" ? t("plugins.ui.updateQueued")
      : updating === "installing" ? t("plugins.ui.updating")
      : canTry ? t("plugins.ui.tryIt")
      : unavailable ? plugin.eligibility?.reason ? t("plugins.ui.accessUnavailable") : t("plugins.ui.comingSoon")
      : needsSignIn ? t("plugins.ui.signIn") : t("settings.computerUse.extensionInstall");
    return (
      <button type="button" className="plugin-marketplace-detail-primary w-full rounded-xl bg-action-sky text-white text-sm font-normal py-2.5 hover:bg-action-sky-hover transition-colors disabled:opacity-60 disabled:cursor-not-allowed"
        aria-label={canTry ? t("plugins.ui.addToChat", { name: plugin.name })
          : needsSignIn ? t("plugins.ui.signInToUse", { name: plugin.name })
            : !unavailable ? t("plugins.ui.install", { name: plugin.name }) : undefined}
        disabled={working || unavailable || (needsSignIn ? busy || Boolean(checkingId) : actionsDisabled)}
        onClick={() => {
          if (canTry) addToChat(plugin);
          else if (needsSignIn) { setCheckToast(null); setDetailId(null); props.onSignIn?.(); }
          else { setCheckToast(null); setDetailId(null); installFromCard(plugin); }
        }}>
        {working ? updating === "waiting" ? <Clock3 size={14} aria-hidden="true" /> : <Loader2 size={14} className="animate-spin" aria-hidden="true" /> : null}
        {updating ? label : working ? t("settings.computerUse.extensionPreparing") : label}
      </button>
    );
  }

  function renderWorking(plugin: MarketplacePlugin) {
    const updating = updateStatus(plugin);
    const description = updating === "waiting" ? t("plugins.ui.waitingForTasks")
      : updating === "installing" ? t("plugins.ui.installingUpdate")
      : t("plugins.ui.workingOn", { name: plugin.name });
    const label = updating === "waiting" ? t("plugins.ui.updateQueued")
      : updating === "installing" ? t("plugins.ui.updating")
      : t("plugins.ui.working");
    // The in-progress state keeps the card's button shape so the row does not jump when work starts.
    const indicator = (
      <span className="plugin-marketplace-action plugin-marketplace-action--disabled plugin-marketplace-action--status"
        data-update-state={updating} role="status" aria-label={description} tabIndex={updating ? 0 : undefined}>
        {updating === "waiting"
          ? <Clock3 size={12} aria-hidden="true" />
          : <Loader2 size={12} className="animate-spin" aria-hidden="true" />}
        {label}
      </span>
    );
    return updating ? <Tooltip content={description}>{indicator}</Tooltip> : indicator;
  }

  function renderDetailOverflow(plugin: MarketplacePlugin) {
    const installedPlugin = plugin.installed;
    if (!installedPlugin) return null;
    const versionDescriptionId = `plugin-current-version-${plugin.id}`;
    const checked = checkedUpdate?.pluginId === plugin.id
      && checkedUpdate.installedVersion === installedPlugin.version ? checkedUpdate : null;
    const checkedVersionIsNewer = checked?.version
      ? isNewerPluginVersion(checked.version, installedPlugin.version) : false;
    const updateAvailable = checked
      ? checked.updateAvailable && checkedVersionIsNewer
      : plugin.installable && isNewerPluginVersion(plugin.version, installedPlugin.version);
    const updateVersion = checked?.version ?? plugin.version;
    return <div className="plugin-marketplace-menu-anchor plugin-marketplace-detail-menu-anchor" data-plugin-menu>
      <button type="button" aria-label={`${plugin.name}${t("plugins.ui.options")}`} aria-haspopup="menu" aria-expanded={menuId === plugin.id}
        data-menu-trigger={plugin.id} disabled={busy || Boolean(checkingId)}
        onClick={() => setMenuId(menuId === plugin.id ? null : plugin.id)} className="plugin-marketplace-icon-button">
        <MoreHorizontal size={18} aria-hidden="true" />
      </button>
      {menuId === plugin.id ? <div role="menu" aria-label={`${plugin.name}${t("plugins.ui.actions")}`} className="plugin-marketplace-menu"
        onKeyDown={(event) => {
          const items = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>("[role=menuitem]:not(:disabled)"));
          const index = items.indexOf(document.activeElement as HTMLButtonElement);
          if (event.key === "ArrowDown" || event.key === "ArrowUp") {
            event.preventDefault();
            items[(index + (event.key === "ArrowDown" ? 1 : -1) + items.length) % items.length]?.focus();
          } else if (event.key === "Tab") setMenuId(null);
        }}>
        {props.onCheckUpdate ? <button type="button" role="menuitem" className="plugin-marketplace-menu-check"
          aria-label={t("plugins.ui.checkUpdate")} aria-describedby={versionDescriptionId}
          aria-busy={checkingId === plugin.id} disabled={actionsDisabled}
          onClick={() => void checkUpdate(plugin)}>
          <RefreshCw size={16} className={checkingId === plugin.id ? "animate-spin" : undefined} aria-hidden="true" />
          <span className="plugin-marketplace-menu-check-copy">
            <span>{t("plugins.ui.checkUpdate")}</span>
            <span id={versionDescriptionId} className="plugin-marketplace-menu-version">
              {t("plugins.ui.currentVersion", { version: installedPlugin.version })}
            </span>
          </span>
        </button> : null}
        {updateAvailable && updateVersion
          ? <button type="button" role="menuitem" disabled={actionsDisabled}
            onClick={() => { setMenuId(null); props.onUpdate({ ...plugin, version: updateVersion, installable: true }); }}>
            {t("plugins.ui.updateToVersion", { version: updateVersion })}
          </button> : null}
        <button type="button" role="menuitem" className="plugin-marketplace-menu-danger" disabled={actionsDisabled}
          onClick={() => requestUninstall(plugin)}><Trash2 size={16} aria-hidden="true" />{t("settings.plugins.uninstall")}</button>
      </div> : null}
    </div>;
  }

  return (
    <section className="memory-panel plugin-marketplace-section" aria-label={t("tools.pluginsTab")}>
      {props.showHeader !== false ? <div className="memory-panel__header">
        <div className="memory-panel__header-main extension-catalog-heading">
          <Memmy pose="box" size={56} />
          <div className="extension-catalog-heading-copy">
            <h2 className="memory-panel__title">{t("tools.pluginsTab")}</h2>
            <p className="memory-panel__subtitle">{t("plugins.ui.completeEntireTasksWithCapabilitiesProvidedAndMaintained")}</p>
          </div>
        </div>
        <button type="button" disabled={props.loading || busy} onClick={props.onRefresh}
          aria-label={t("common.refresh")} title={t("common.refresh")}
          className="memory-refresh-button">
          <RefreshCw size={15} className={props.loading ? "animate-spin" : ""} aria-hidden="true" />
        </button>
      </div> : null}
      {props.showToolbar !== false ? <div className="extension-catalog-toolbar">
        {props.showFilter !== false ? <div className="memory-log-filter-group" aria-label={t("plugins.ui.filterPlugins")}>
          {(["all", "installed"] as const).map((value) => (
            <button key={value} type="button" aria-pressed={filter === value} onClick={() => { setFilter(value); setMenuId(null); }}
              className={`memory-log-filter${filter === value ? " memory-log-filter--active" : ""}`}>
              {value === "all" ? t("memory.memories.all") : `${t("memory.cliInstalled")} (${installedCount})`}
            </button>
          ))}
        </div> : null}
        <SearchField className="extension-catalog-search" value={query} label={t("plugins.ui.searchTaskPlugins")}
          onChange={(value) => { setQuery(value); setMenuId(null); }} />
        {props.showHeader === false ? <button type="button" disabled={props.loading || busy} onClick={props.onRefresh}
          aria-label={t("common.refresh")} title={t("common.refresh")}
          className="memory-refresh-button">
          <RefreshCw size={15} className={props.loading ? "animate-spin" : ""} aria-hidden="true" />
        </button> : null}
      </div> : null}

      {props.error && !dismissedBanners.has(`error:${props.error}`)
        ? <Banner tone="danger" dismissLabel={t("common.close")} onDismiss={() => dismissBanner(`error:${props.error}`)}>{props.error}</Banner>
        : null}
      {props.notices?.filter((notice) => !dismissedBanners.has(`notice:${notice}`)).map((notice) => (
        <Banner key={notice} tone="warning" dismissLabel={t("common.close")} onDismiss={() => dismissBanner(`notice:${notice}`)}>{notice}</Banner>
      ))}
      {props.actionError && !dismissedBanners.has(`action:${props.actionError}`)
        ? <Banner tone="danger" dismissLabel={t("common.close")}
          onDismiss={() => props.onActionErrorDismiss ? props.onActionErrorDismiss() : dismissBanner(`action:${props.actionError}`)}>
          {props.actionError}
        </Banner>
        : null}
      {props.loading ? <p role="status" className="mb-4 text-sm text-text-ink/55">{t("plugins.ui.loadingPlugins")}</p> : null}
      {!props.loading && visiblePlugins.length === 0 ? (
        <div className="plugin-marketplace-empty-state" role="status">
          <span className="extension-catalog-empty-state__icon"><Puzzle size={20} aria-hidden="true" /></span>
          {normalizedQuery ? t("plugins.ui.noTaskPluginsMatchYourSearch")
            : filter === "installed" ? t("plugins.ui.noPluginsInstalledExploreTheAllTab") : t("plugins.ui.noPluginsAvailable")}
        </div>
      ) : null}
      <div className="plugin-marketplace-grid">
        {visiblePlugins.map((plugin) => (
          <article key={plugin.id} aria-label={plugin.name}
            onClick={(event) => {
              if (event.target instanceof Element && event.target.closest("button")) return;
              openDetail(plugin.id);
            }}
            className={`plugin-marketplace-row${props.actionErrorPluginId === plugin.id && props.actionError ? " plugin-marketplace-row--error" : ""}`}
            data-installed={plugin.installed?.state === "active" && !pluginNeedsSignIn(plugin, signedIn) ? "true" : undefined}>
            <button type="button" onClick={() => openDetail(plugin.id)} className="plugin-marketplace-summary" aria-label={`${t("plugins.ui.view")}${plugin.name}${t("plugins.ui.details")}`}>
              <PluginIcon category={plugin.category} icon={plugin.icon} />
              <span className="plugin-marketplace-text">
                <span className="plugin-marketplace-name-line">
                  <span className="plugin-marketplace-name">{plugin.name}</span>
                </span>
                <span className="plugin-marketplace-description" title={plugin.description}>{plugin.description}</span>
              </span>
            </button>
            <div className="plugin-marketplace-row-actions">
              {props.busyId === plugin.id || plugin.installed?.update || isTransitioning(plugin) ? renderWorking(plugin) : renderCardAction(plugin)}
            </div>
          </article>
        ))}
      </div>

      {detail ? createPortal(
        <Modal open title={detail.name} subtitle={t("plugins.ui.anOfficialMemmyPlugin")} headerIcon={<PluginIcon category={detail.category} icon={detail.icon} />}
          className="plugin-marketplace-detail"
          backdropClassName="plugin-marketplace-detail-backdrop"
          closeLabel={t("common.close")} closeContent={<X size={16} aria-hidden="true" />}
          onClose={() => { setCheckToast(null); if (menuId) setMenuId(null); else setDetailId(null); }}
          footer={<div className="plugin-marketplace-detail-footer">
            {updateStatus(detail) ? <p className="plugin-marketplace-update-note" role="status">
              {t(updateStatus(detail) === "waiting" ? "plugins.ui.waitingForTasks" : "plugins.ui.installingUpdate")}
            </p> : null}
            <div className="plugin-marketplace-detail-actions">
              {renderDetailOverflow(detail)}
              {renderPrimary(detail)}
            </div>
          </div>}>
          <div className="plugin-marketplace-detail-content">
            {props.actionErrorPluginId === detail.id && props.actionError && !dismissedBanners.has(`action:${props.actionError}`)
              ? <Banner tone="danger" dismissLabel={t("common.close")}
                onDismiss={() => props.onActionErrorDismiss ? props.onActionErrorDismiss() : dismissBanner(`action:${props.actionError}`)}>
                {props.actionError}
              </Banner>
              : null}
            {props.error && !dismissedBanners.has(`error:${props.error}`)
              ? <Banner tone="danger" dismissLabel={t("common.close")} onDismiss={() => dismissBanner(`error:${props.error}`)}>{props.error}</Banner>
              : null}
            <PluginDetailPreview category={detail.category} name={detail.name} pluginId={detail.id} />
            <p className="plugin-marketplace-detail-description">
              {detailDescription(detail, t)}{detail.id !== "literature-review" && detail.requiresOfficialModel ? ` ${t("plugins.ui.memmyOfficialModelsAreRecommendedForThisPlugin")}` : ""}
            </p>
            {detailNote ? <p className="plugin-marketplace-detail-note">{detailNote}</p> : null}
            {!detail.installed && !detail.installable && !detail.requiresLogin ? <p className="plugin-marketplace-detail-note">{t("plugins.ui.anInstallableReleaseIsNotAvailableYet")}</p> : null}
            {detail.installed?.state === "failed" && !detailActionErrorVisible && !dismissedBanners.has(`failed:${detail.id}`)
              ? <Banner tone="danger" dismissLabel={t("common.close")} onDismiss={() => dismissBanner(`failed:${detail.id}`)}>
                {detail.installed.lastError || t("plugins.ui.installationCouldNotCompleteRetryInstallationOrContact")}
              </Banner>
              : null}
          </div>
        </Modal>,
        document.body
      ) : null}

      <ConfirmDialog open={Boolean(uninstallId && confirmationValid)}
        title={t("plugins.ui.uninstall", { name: confirmedPlugin?.name ?? "" })}
        message={t("plugins.ui.newTasksWillNoLongerBeAbleTo")}
        cancelLabel={t("settings.model.cancelConfig")} closeLabel={t("common.close")}
        confirmLabel={t("settings.plugins.uninstall")}
        confirmVariant="danger"
        confirmDisabled={actionsDisabled || !confirmationValid} onCancel={() => setUninstallId(null)}
        onConfirm={() => {
          if (actionsDisabled || !confirmationValid || !confirmedPlugin || !uninstallId) return;
          setUninstallId(null);
          props.onUninstall(confirmedPlugin);
        }} />
      {checkToast && toastAnchor && checkToast.pluginId === detail?.id ? createPortal(
        <div className="plugin-marketplace-floating-toast"
          style={{ top: Math.max(80, toastAnchor.top), left: toastAnchor.left, width: toastAnchor.width }}>
          <div className="invite-result-toast__panel animate-fade-up">
            <Banner tone={checkToast.kind === "current" ? "success" : checkToast.kind === "available" ? "info" : "danger"}>
              {checkToast.kind === "current" ? t("plugins.ui.upToDate")
                : checkToast.kind === "available" ? t("plugins.ui.newVersionFound", { version: checkToast.version ?? "" })
                  : checkToast.kind === "unknown" ? t("plugins.ui.updateStatusUnknown")
                    : t("plugins.ui.checkUpdateFailed", { name: checkToast.name ?? "" })}
            </Banner>
          </div>
        </div>, document.body
      ) : null}
    </section>
  );
}

function detailModelNote(plugin: MarketplacePlugin, t: ReturnType<typeof useTranslation>["t"]): string | null {
  if (!plugin.requiresLogin) return null;
  if (plugin.id === "literature-review") return t("plugins.ui.literatureReviewModelNote");
  return `${t("plugins.ui.signInRequired")}${plugin.requiresOfficialModel ? t("plugins.ui.memmyOfficialModelsRecommended") : ""}`;
}

function isTransitioning(plugin: MarketplacePlugin): boolean {
  return Boolean(plugin.installed?.update) || plugin.installed?.state === "enabling" || plugin.installed?.state === "disabling";
}

function primaryAction(plugin: MarketplacePlugin, signedIn: boolean, officialModelReady: boolean | undefined): PrimaryAction {
  if (pluginNeedsSignIn(plugin, signedIn)) return "sign-in";
  if (plugin.eligibility?.canUse === false) return "unavailable";
  if (!plugin.installed) {
    if (!plugin.installable) return "unavailable";
    return pluginNeedsSignIn(plugin, signedIn) ? "sign-in" : "install";
  }
  if (plugin.installable && isNewerPluginVersion(plugin.version, plugin.installed.version)) return "update";
  if (plugin.installed.state !== "active") return "enable";
  if (pluginNeedsSignIn(plugin, signedIn)) return "sign-in";
  void officialModelReady;
  return null;
}

/** A plugin declares its icon on a command; the first command with one wins. */
export function declaredPluginIcon(manifest: PluginManifest | undefined): string | undefined {
  return manifest?.commands?.find((command) => command.icon)?.icon;
}

function PluginIcon(props: { category: MarketplacePlugin["category"]; icon?: string }) {
  const Fallback = props.category === "legal" ? Scale : props.category === "research" ? BookOpen : props.category === "office" ? FileText : Puzzle;
  // The declared icon replaces the shape only; the category keeps deciding the color.
  const Icon = resolvePluginIcon(props.icon) ?? Fallback;
  return <span className={`plugin-marketplace-icon plugin-marketplace-icon--${props.category}`}><Icon size={20} strokeWidth={1.6} aria-hidden="true" /></span>;
}

/**
 * Detail intro copy. Plugins with dedicated marketplace copy (Teach Mode) show the
 * product explanation declared in their manifest, so the detail and the card agree;
 * every other plugin falls back to the category summary until it ships its own copy.
 */
function detailDescription(plugin: MarketplacePlugin, t: ReturnType<typeof useTranslation>["t"]): string {
  if (plugin.id === TEACH_MODE_PLUGIN_ID) return t("plugins.catalog.recordWhatYouDemonstrateAndTurnItIntoAReusableSkill");
  switch (plugin.category) {
    case "research": return t("plugins.ui.findPapersForYourResearchTopicOrganizeEvidence");
    case "office": return t("plugins.ui.createAndEditDocumentsSpreadsheetsAndPresentationsAnd");
    case "legal": return t("plugins.ui.helpOrganizeEmploymentResearchMaterialsVerifyInformationAnd");
    case "other": return plugin.description || t("plugins.ui.provideThePluginSCapabilitiesAccordingToYour");
  }
}
