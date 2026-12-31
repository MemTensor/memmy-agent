import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Check, X } from "lucide-react";
import type { MemmyAgentClient } from "../api/memmy-agent-client.js";
import type { ComputerHistoryPermission, ComputerHistoryPermissions } from "../api/computer-history-contract.js";
import { useTranslation } from "../i18n/use-translation.js";
import { Button } from "../components/button.js";
import { Modal } from "../components/modal.js";
import { BrowserInstallDemo } from "./external-browser-settings.js";
import chromeIcon from "../assets/google-chrome.svg";
import edgeIcon from "../assets/microsoft-edge.svg";
import memmyIcon from "../assets/memmy-app-icon.png";
import "./teach-mode-permission-prompt.css";

const permissions: ComputerHistoryPermission[] = ["accessibility", "inputMonitoring"];
type Browser = "chrome" | "edge";
type ExtensionState = "checking" | "enabled" | "disabled" | "missing" | "unknown";
const browsers: Browser[] = ["chrome", "edge"];
const browserName = (browser: Browser) => browser === "chrome" ? "Chrome" : "Edge";

async function readExtensions(): Promise<Record<Browser, ExtensionState>> {
  try {
    const installation = await window.memmy?.getBrowserExtensionInstallation?.();
    return Object.fromEntries(browsers.map(browser => {
      const result = installation?.[browser];
      const state: ExtensionState = result?.installed === true && result.enabled === true ? "enabled"
        : result?.installed === true && result.enabled === false ? "disabled"
          : result?.installed === false ? "missing" : "unknown";
      return [browser, state];
    })) as Record<Browser, ExtensionState>;
  } catch { return { chrome: "unknown", edge: "unknown" }; }
}

/**
 * The recording prompt shown before Teach Mode starts desktop capture.
 *
 * Grants are opened from the process that installs the History tap. The browser
 * extension is optional: it only makes web interactions more precise, so it can
 * be installed for Chrome or Edge, or skipped by closing the prompt. Closing the
 * prompt (header close, Skip or Close) hands control back to the recording flow.
 */
export function TeachModePermissionPrompt(props: {
  client: MemmyAgentClient;
  onDismiss: () => void;
  restartRequired?: boolean;
  browserExtensionOnly?: boolean;
}) {
  const { t } = useTranslation();
  const [status, setStatus] = useState<ComputerHistoryPermissions | null>(null);
  const [extensions, setExtensions] = useState<Record<Browser, ExtensionState>>({ chrome: "checking", edge: "checking" });
  const [busy, setBusy] = useState(false);
  const [guiding, setGuiding] = useState(false);
  const [inputMonitoringGuided, setInputMonitoringGuided] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [extensionOpen, setExtensionOpen] = useState(false);
  const [extensionPromptReady, setExtensionPromptReady] = useState(!props.browserExtensionOnly);
  const mounted = useRef(true);
  const active = useRef(false);
  const guideActive = useRef(false);
  const checkGeneration = useRef(0);
  const autoDismissed = useRef(false);
  const extensionPromptShown = useRef(false);
  const onDismissRef = useRef(props.onDismiss);
  onDismissRef.current = props.onDismiss;

  const check = useCallback(async () => {
    if (active.current) return;
    active.current = true;
    const generation = ++checkGeneration.current;
    // The connection is reported by this Host. It remains authoritative when
    // macOS cannot read Chrome's installation metadata.
    const liveConnection = typeof props.client.getExternalBrowserStatus === "function"
      ? Promise.resolve().then(() => props.client.getExternalBrowserStatus()).catch(() => null)
      : Promise.resolve(null);
    try {
      if (props.browserExtensionOnly) {
        const [installed, connection] = await Promise.all([
          window.memmy?.getBrowserExtensionInstallation ? readExtensions() : Promise.resolve(null),
          liveConnection,
        ]);
        if (!mounted.current) return;
        if (installed || connection?.connected.length) setExtensions(current => {
          const next = installed ? { ...installed } : { ...current };
          for (const browser of connection?.connected ?? []) next[browser] = "enabled";
          return next;
        });
        // Only a confirmed missing or disabled installation asks for a choice.
        // Once shown, keep the card open and update its status as installation completes.
        const missing = installed && !connection?.connected.length
          && browsers.every(browser => installed[browser] === "missing" || installed[browser] === "disabled");
        if (!missing && !extensionPromptShown.current) {
          if (!autoDismissed.current) { autoDismissed.current = true; onDismissRef.current(); }
          return;
        }
        if (missing) {
          extensionPromptShown.current = true;
          setStatus({ supported: true, accessibility: true, inputMonitoring: true });
          setExtensionPromptReady(true);
        }
        setError(null);
        return;
      }
      const [next, installed] = await Promise.all([
        props.client.checkComputerHistoryPermissions(),
        // Only the desktop shell exposes the installation probe.
        window.memmy?.getBrowserExtensionInstallation ? readExtensions() : Promise.resolve(null),
      ]);
      if (!mounted.current) return;
      setStatus(next);
      if (installed) setExtensions(installed);
      setError(null);
      void liveConnection.then(connection => {
        if (!mounted.current || checkGeneration.current !== generation || !connection?.connected.length) return;
        setExtensions(current => {
          const nextExtensions = { ...current };
          for (const browser of connection.connected) nextExtensions[browser] = "enabled";
          return nextExtensions;
        });
      });
    } catch (cause) {
      if (mounted.current) setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      active.current = false;
    }
  }, [props.client, props.browserExtensionOnly]);

  useEffect(() => {
    mounted.current = true;
    void check();
    // Each check launches the native helper, so refresh on return instead of polling.
    const focus = () => { if (document.visibilityState !== "hidden") void check(); };
    window.addEventListener("focus", focus);
    document.addEventListener("visibilitychange", focus);
    return () => {
      mounted.current = false;
      window.removeEventListener("focus", focus);
      document.removeEventListener("visibilitychange", focus);
    };
  }, [check]);

  // Windows has no native permission helper to poll here. Refresh the browser
  // profile metadata while the card is open, even if the extension connects to
  // another Memmy instance and this Host never receives its handshake.
  useEffect(() => {
    if (!props.browserExtensionOnly) return;
    const timer = setInterval(() => { void check(); }, 3_000);
    return () => clearInterval(timer);
  }, [props.browserExtensionOnly, check]);

  useEffect(() => {
    if (props.browserExtensionOnly || typeof props.client.getExternalBrowserStatus !== "function") return;
    let live = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const refreshConnection = () => {
      void props.client.getExternalBrowserStatus().then(connection => {
        if (!live || !connection.connected.length) return;
        setExtensions(current => {
          const next = { ...current };
          let changed = false;
          for (const browser of connection.connected) {
            if (next[browser] !== "enabled") { next[browser] = "enabled"; changed = true; }
          }
          return changed ? next : current;
        });
      }).catch(() => undefined).finally(() => {
        if (live) timer = setTimeout(refreshConnection, 3_000);
      });
    };
    // The first permission check also reads the connection. Keep this poll
    // separate so a later extension handshake updates the badge without
    // repeatedly launching the native permission helper.
    timer = setTimeout(refreshConnection, 3_000);
    return () => { live = false; if (timer) clearTimeout(timer); };
  }, [props.client, props.browserExtensionOnly]);

  useLayoutEffect(() => {
    const previous = document.activeElement as HTMLElement | null;
    const overflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      document.body.style.overflow = overflow;
      if (previous?.isConnected) previous.focus();
    };
  }, []);

  const openPermission = async (permission: ComputerHistoryPermission) => {
    if (guideActive.current) return;
    guideActive.current = true;
    setGuiding(true);
    setError(null);
    let failed = false;
    try {
      // The request must come from the process that installs the History tap.
      try { await props.client.openComputerHistoryPermission(permission, "request"); } catch { /* Settings remains available. */ }
      if (!mounted.current) return;
      const granted = await window.memmy?.guideMemmyPermission?.(permission);
      if (permission === "inputMonitoring" && granted && mounted.current) setInputMonitoringGuided(true);
    } catch (cause) {
      failed = true;
      if (mounted.current) setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      guideActive.current = false;
      if (mounted.current) { setGuiding(false); if (!failed) void check(); }
    }
  };

  const restart = async () => {
    if (busy || guideActive.current) return;
    setBusy(true);
    setError(null);
    try {
      // Check again: a permission may have been revoked since the dialog refreshed.
      const next = await props.client.checkComputerHistoryPermissions();
      if (!mounted.current) return;
      setStatus(next);
      // The running process may not report input listening until the app restarts.
      if (next.supported && next.accessibility && (next.inputMonitoring || inputMonitoringGuided)) {
        await window.memmy?.restartForComputerHistoryPermissions?.();
      }
    } catch (cause) {
      if (mounted.current) setError(cause instanceof Error ? cause.message : String(cause));
    } finally { if (mounted.current) setBusy(false); }
  };

  const ready = Boolean(status?.supported && status.accessibility && status.inputMonitoring);
  // Restart is only offered while Input Monitoring waits for a new process.
  const restartPending = (inputMonitoringGuided && !status?.inputMonitoring) || (props.restartRequired === true && ready);
  const extensionEnabled = extensions.chrome === "enabled" || extensions.edge === "enabled";
  const blocked = busy || guiding;
  const dismiss = () => { if (!guideActive.current && !autoDismissed.current) {
    autoDismissed.current = true; onDismissRef.current();
  } };
  if (props.browserExtensionOnly && !extensionPromptReady) return null;
  // Reuses the Computer History permission dialog: same modal, width, rows and buttons.
  return createPortal(<div className="ch-recording-confirmation"><Modal
    open
    title={t("plugins.teachPermission.title")}
    className="confirm-dialog confirm-dialog--titled ch__permission-dialog teach-permission-dialog"
    bodyClassName="confirm-dialog__body"
    footerClassName="confirm-dialog__footer"
    style={{ width: extensionOpen ? 600 : 440, maxWidth: "calc(100vw - 32px)" }}
    closeLabel={t("common.close")}
    closeContent={<X size={16} aria-hidden="true" />}
    closeDisabled={blocked}
    onClose={dismiss}
    footer={<>
      <Button type="button" variant="ghost" size="sm" disabled={blocked} onClick={dismiss}>
        {t(ready && !extensionEnabled ? "plugins.teachPermission.skip" : "common.close")}</Button>
      {restartPending ? <Button type="button" variant="primary" size="sm"
        disabled={blocked || !window.memmy?.restartForComputerHistoryPermissions} onClick={() => void restart()}>
        {t("computerHistory.permissions.restart")}</Button> : null}
    </>}
  >
    <div className="confirm-dialog__message confirm-dialog__message--no-icon">
      <p className="ch__permission-description">{t(restartPending
        ? "plugins.teachPermission.restartDescription" : "plugins.teachPermission.description")}</p>
      {status?.supported === false ? <p role="status">{t("computerHistory.permissions.macOnly")}</p> : <div className="ch__permission-list">
        {!props.browserExtensionOnly && permissions.map(permission =>
          <div className="ch__permission-row" key={permission}>
            <span>{t(permission === "accessibility" ? "plugins.teachPermission.accessibility" : "plugins.teachPermission.inputMonitoring")}</span>
            {!status ? <span role="status">{t("plugins.teachPermission.checking")}</span>
              : status[permission] ? <span className="ch__permission-granted" role="status"><Check size={16} aria-hidden="true" />{t("plugins.teachPermission.granted")}</span>
                : permission === "inputMonitoring" && inputMonitoringGuided
                  ? <span className="ch__permission-pending" role="status">{t("plugins.teachPermission.pendingRestart")}</span>
                  : <Button type="button" variant="primary" className="ch__permission-open" size="sm" disabled={blocked}
                    onClick={() => void openPermission(permission)}>{t("plugins.teachPermission.open")}</Button>}
          </div>)}
        <ExtensionRow extensions={extensions} extensionEnabled={extensionEnabled}
          t={t} blocked={blocked} onCheck={() => void check()} onOpenChange={setExtensionOpen} />
      </div>}
      {error ? <div role="alert" className="ch__error"><p>{t("computerHistory.permissions.checkFailed", { error })}</p>
        <Button type="button" variant="ghost" size="sm" disabled={blocked} onClick={() => void check()}>{t("computerHistory.permissions.retry")}</Button>
      </div> : null}
    </div>
  </Modal></div>, document.body);
}

function ExtensionRow(props: {
  extensions: Record<Browser, ExtensionState>;
  extensionEnabled: boolean;
  t: ReturnType<typeof useTranslation>["t"];
  blocked: boolean;
  onCheck: () => void;
  onOpenChange?: (open: boolean) => void;
}) {
  const { t, extensions, extensionEnabled, blocked, onCheck } = props;
  const extensionInstalled = extensionEnabled || extensions.chrome === "disabled" || extensions.edge === "disabled";
  const [open, setOpen] = useState(false);
  const onOpenChange = props.onOpenChange;
  useEffect(() => { onOpenChange?.(open); }, [open, onOpenChange]);

  return <div className="ch__extension-item">
    <div className="ch__permission-row ch__extension-summary">
      <div className="ch__extension-label-group"><span>{t("plugins.teachPermission.extension")}</span>
        {extensionInstalled ? <button type="button" className="ch__browser-manage" disabled={blocked}
          aria-expanded={open} aria-controls="teach-permission-extension"
          onClick={() => { setOpen(value => !value); onCheck(); }}>
          {t(open ? "plugins.teachPermission.extensionCollapse" : "plugins.teachPermission.extensionManage")}
        </button> : null}
      </div>
      <div className="ch__extension-row-actions">
        {!extensionInstalled ? <Button type="button" variant="primary" size="sm" disabled={blocked}
          className="ch__permission-open"
          aria-expanded={open} aria-controls="teach-permission-extension"
          onClick={() => { setOpen(value => !value); onCheck(); }}>
          {t(open ? "plugins.teachPermission.extensionCollapse" : "plugins.teachPermission.extensionInstall")}
        </Button> : null}
        {extensionEnabled ? <span className="ch__permission-granted" role="status" aria-label={t("plugins.teachPermission.extensionInstalledAndEnabled")}>
          <Check size={16} aria-hidden="true" />{t("plugins.teachPermission.extensionInstalled")}</span> : null}
        {extensionInstalled && !extensionEnabled ? <span className="ch__permission-pending" role="status">{t("plugins.teachPermission.extensionDisabled")}</span> : null}
      </div>
    </div>
    {open ? <div id="teach-permission-extension"><ExtensionSetup t={t} extensions={extensions} /></div> : null}
  </div>;
}

function ExtensionSetup({ t, extensions }: {
  t: ReturnType<typeof useTranslation>["t"];
  extensions: Record<Browser, ExtensionState>;
}) {
  const [selected, setSelected] = useState<Browser | null>(null);
  const [prepared, setPrepared] = useState<Browser | null>(null);
  const [manual, setManual] = useState(false);
  const [preparing, setPreparing] = useState<Browser | null>(null);
  const [showDemo, setShowDemo] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const demoButton = useRef<HTMLButtonElement>(null);
  const preparingRef = useRef(false);
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const closeDemo = () => { setShowDemo(false); requestAnimationFrame(() => demoButton.current?.focus()); };

  const prepare = async (browser: Browser) => {
    if (preparingRef.current) return;
    preparingRef.current = true;
    setSelected(browser); setPreparing(browser); setPrepared(null); setManual(false); setShowDemo(false); setError(null);
    try {
      const result = await window.memmy?.prepareBrowserExtension?.(browser, false);
      if (!result?.directory || result.status === "extension-missing") throw new Error();
      if (mounted.current) {
        setPrepared(browser);
        setManual(result.status !== "browser-opened");
      }
    } catch {
      if (mounted.current) setError(t("plugins.teachPermission.extensionPrepareFailed", { browser: browserName(browser) }));
    } finally {
      preparingRef.current = false;
      if (mounted.current) setPreparing(null);
    }
  };

  const stateLabel = (state: ExtensionState) => t(state === "disabled" ? "plugins.teachPermission.extensionDisabled"
      : state === "checking" ? "plugins.teachPermission.checking"
        : state === "unknown" ? "plugins.teachPermission.extensionUnknown" : "plugins.teachPermission.extensionMissing");
  const extension = selected ? extensions[selected] : null;
  const values = { browser: selected ? browserName(selected) : "" };

  return <section className="ch__browser-install" aria-label={t("plugins.teachPermission.extension")}>
    <p className="ch__browser-intro">{t("plugins.teachPermission.extensionHint")}</p>
    <div className="ch__browser-options">{browsers.map(browser => {
      const state = extensions[browser];
      const active = selected === browser;
      return <button type="button" key={browser} disabled={preparing !== null}
        className={`ch__browser-option${active ? " is-selected" : ""}`}
        aria-expanded={active} aria-controls="teach-permission-extension-steps"
        onClick={() => {
          if (state === "enabled") { setSelected(browser); setManual(false); setError(null); setShowDemo(false); }
          else void prepare(browser);
        }}>
        <img src={browser === "chrome" ? chromeIcon : edgeIcon} alt="" />
        <span className="ch__browser-copy"><strong>{browser === "chrome" ? "Google Chrome" : "Microsoft Edge"}</strong>
          {state !== "enabled" ? <small>{stateLabel(state)}</small> : null}</span>
        {state === "enabled"
          ? <span className="ch__browser-check" aria-label={t("plugins.teachPermission.extensionInstalledAndEnabled")}><Check size={16} aria-hidden="true" />{t("plugins.teachPermission.extensionInstalled")}</span>
          : <span className="ch__browser-action">{t(preparing === browser ? "plugins.teachPermission.extensionOpening"
            : state === "disabled" ? "plugins.teachPermission.extensionEnable" : "plugins.teachPermission.extensionInstall")}</span>}
      </button>;
    })}</div>
    {selected ? <div id="teach-permission-extension-steps" className="ch__browser-steps">
      {showDemo ? <div className="ch__animation-guide">
        <BrowserInstallDemo key={selected} browser={selected} onClose={closeDemo} labels={{
          chrome: "Google Chrome", edge: "Microsoft Edge",
          demoTitle: t("plugins.teachPermission.extensionDemoTitle"),
          demoBack: t("settings.computerUse.extensionDemoBack"),
          demoInstruction: t("plugins.teachPermission.extensionDemoInstruction", values),
          demoDescription: t("plugins.teachPermission.extensionDemoInstruction", values),
          dragCardTitle: t("settings.computerUse.extensionDragCardTitle"),
          demoExtensionsHeading: t("plugins.teachPermission.extension"),
          demoDeveloperMode: t("plugins.teachPermission.extensionDeveloperMode"),
          installTarget: t("plugins.teachPermission.extensionDropTarget"),
          demoDragging: t("plugins.teachPermission.extensionDemoDragging"),
          demoRelease: t("plugins.teachPermission.extensionDemoRelease"),
          demoReplay: t("settings.computerUse.extensionDemoReplay"),
        }} />
      </div> : <>
        {manual && extension !== "enabled" ? <p className="ch__browser-instruction" role="status">
          {t("plugins.teachPermission.extensionOpenManually", values)} <code>{selected}://extensions</code>
        </p> : null}
        {error ? <div role="alert" className="ch__error"><p>{error}</p>
          <Button type="button" variant="ghost" size="sm" disabled={preparing !== null} onClick={() => void prepare(selected)}>{t("computerHistory.permissions.retry")}</Button>
        </div>
          : extension === "enabled" ? <p className="ch__browser-success" role="status"><Check size={16} aria-hidden="true" />{t("plugins.teachPermission.extensionInstalledHint", values)}</p>
            : extension === "disabled" ? <p className="ch__browser-instruction">{t("plugins.teachPermission.extensionDisabledHint", values)}</p>
              : <>
                <ol className="ch__browser-instructions">
                  <li>{t("plugins.teachPermission.extensionStepPrefix")}{" "}
                    <button type="button" className="ch__browser-page-link" disabled={preparing !== null}
                      onClick={() => void prepare(selected)}>{t("plugins.teachPermission.extensionPage", values)}</button>{" "}
                    {t("plugins.teachPermission.extensionStepSuffix")}</li>
                  <li>{t("plugins.teachPermission.extensionStepTwo")}</li>
                </ol>
                <div className="ch__memmy-drag" draggable={prepared === selected} aria-disabled={prepared !== selected}
                  role="img" aria-label={t("settings.computerUse.extensionDragCardHint")}
                  onDragStart={event => {
                    if (prepared !== selected) { event.preventDefault(); return; }
                    // The native directory drag must start synchronously inside dragstart.
                    event.preventDefault();
                    try {
                      if (!window.memmy?.dragBrowserExtension || !window.memmy.dragBrowserExtension()) setError(t("plugins.teachPermission.extensionDragFailed"));
                    } catch { setError(t("plugins.teachPermission.extensionDragFailed")); }
                  }}>
                  <img src={memmyIcon} alt="" draggable={false} />
                  <div><strong>{t("settings.computerUse.extensionDragCardTitle")}</strong>
                    <small>{t("settings.computerUse.extensionDragCardHint")}</small></div>
                  <span aria-hidden="true">⠿</span>
                </div>
              </>}
        {!error && extension !== "enabled" && extension !== "disabled" ? <div className="ch__browser-tools">
          <button ref={demoButton} type="button" aria-expanded={showDemo} onClick={() => setShowDemo(true)}>{t("settings.computerUse.extensionDemo")}</button>
        </div> : null}
        {!error && extension !== "enabled" ? <details className="ch__browser-help">
          <summary>{t("settings.computerUse.extensionManualGuide")}</summary>
          <ol>
            <li>{t("plugins.teachPermission.extensionHelpOpen", values)} <code>{selected}://extensions</code></li>
            <li>{t("plugins.teachPermission.extensionHelpLoad")}</li>
            <li>{t("plugins.teachPermission.extensionHelpFolder")}</li>
          </ol>
        </details> : null}
      </>}
    </div> : null}
  </section>;
}
