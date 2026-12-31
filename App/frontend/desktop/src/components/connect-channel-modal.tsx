/** Memmy v1.2.4 channel presentation, driven by the employee channel controller. */
import { useLayoutEffect, useRef, type CSSProperties, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { RefreshCw } from "lucide-react";
import type { ChannelDefinition, ChannelProvider, ConnectChannelResponse } from "@memmy/local-api-contracts";
import { IntegrationLogoBadge, type IntegrationMeta } from "../integrations/integration-meta.js";
import { useTranslation } from "../i18n/use-translation.js";
import { useImOfficeTranslation, type ImOfficeTranslate } from "../pages/channels/i18n/im-office-messages.js";
import { isOfficeProvider } from "../pages/channels/api/im-office-client.js";
import { openExternalUrl } from "../utils/open-url.js";
import "./connect-channel-modal.css";

export type ConnectChannelPhase = "idle" | "starting" | "pendingQr" | "connected" | "disconnecting" | "error" | "unsupported";
type ChannelMessageKey = Parameters<ReturnType<typeof useTranslation>["t"]>[0];

interface ChannelCredentialField {
  key: "appId" | "appSecret" | "clientId" | "clientSecret" | "token";
  labelKey: ChannelMessageKey;
  secret?: boolean;
}

export type ChannelSetupMethod = "scan" | "manual";

const CHANNEL_CREDENTIAL_FIELDS: Partial<Record<ChannelProvider, ChannelCredentialField[]>> = {
  feishu: [
    { key: "appId", labelKey: "tools.channel.appId" },
    { key: "appSecret", labelKey: "tools.channel.appSecret", secret: true }
  ],
  dingtalk: [
    { key: "clientId", labelKey: "tools.channel.clientId" },
    { key: "clientSecret", labelKey: "tools.channel.clientSecret", secret: true }
  ],
  discord: [
    { key: "token", labelKey: "tools.channel.discordToken", secret: true }
  ],
  telegram: [
    { key: "token", labelKey: "tools.channel.telegramToken", secret: true }
  ]
};

const CHANNEL_FORM_BODY_KEY: Partial<Record<ChannelProvider, ChannelMessageKey>> = {
  wechat: "tools.channel.wechatBody",
  feishu: "tools.channel.feishuBody",
  dingtalk: "tools.channel.dingtalkBody",
  discord: "tools.channel.discordBody",
  telegram: "tools.channel.telegramBody",
  imessage: "tools.channel.imessageBody"
};

const CHANNEL_CONNECTED_HINT_KEY: Partial<Record<ChannelProvider, ChannelMessageKey>> = {
  feishu: "tools.channel.feishuConnectedHint",
  dingtalk: "tools.channel.dingtalkConnectedHint",
  wechat: "tools.channel.wechatConnectedHint",
  telegram: "tools.channel.telegramConnectedHint",
  discord: "tools.channel.discordConnectedHint",
  imessage: "tools.channel.imessageConnectedHint"
};

const FEISHU_FORM_PERMISSION_NOTE_ITEMS: ReadonlyArray<{
  scopeKey: ChannelMessageKey;
  descKey: ChannelMessageKey;
}> = [
  { scopeKey: "tools.channel.feishuPermissionNoteScope1", descKey: "tools.channel.feishuPermissionNoteDesc1" },
  { scopeKey: "tools.channel.feishuPermissionNoteScope2", descKey: "tools.channel.feishuPermissionNoteDesc2" },
  { scopeKey: "tools.channel.feishuPermissionNoteScope3", descKey: "tools.channel.feishuPermissionNoteDesc3" }
];

const MACOS_FULL_DISK_ACCESS_URL = "x-apple.systempreferences:com.apple.preference.security?Privacy_AllFiles";
const MACOS_AUTOMATION_URL = "x-apple.systempreferences:com.apple.preference.security?Privacy_Automation";

const CHANNEL_TUTORIAL: Partial<Record<ChannelProvider, { url: string; labelKey: ChannelMessageKey }>> = {
  dingtalk: {
    url: "https://open.dingtalk.com/document/orgapp/the-creation-and-installation-of-the-application-robot-in-the",
    labelKey: "tools.channel.dingtalkTutorial"
  },
  feishu: {
    url: "https://open.feishu.cn/document/develop-process/self-built-application-development-process",
    labelKey: "tools.channel.feishuTutorial"
  },
  discord: {
    url: "https://docs.discord.com/developers/quick-start/getting-started",
    labelKey: "tools.channel.discordTutorial"
  },
  telegram: {
    url: "https://core.telegram.org/bots/tutorial",
    labelKey: "tools.channel.telegramTutorial"
  }
};


export interface ConnectChannelModalProps {
  open: boolean;
  channel: IntegrationMeta | null;
  definition: ChannelDefinition | null;
  phase: ConnectChannelPhase;
  connectResponse?: ConnectChannelResponse;
  credentials: Record<string, string>;
  errorMessage: string;
  lastError?: string | null;
  qrExpired?: boolean;
  setupMethod: ChannelSetupMethod;
  onSetupMethodChange(method: ChannelSetupMethod): void;
  onCredentialChange(key: string, value: string): void;
  onConnect(): void;
  onPoll(): void;
  onDisconnect(): void;
  onClose(): void;
  onDismiss(): void;
  onRefreshQr(): void;
  officePanel?: ReactNode;
}

export function ConnectChannelModal(props: ConnectChannelModalProps) {
  const { t } = useTranslation();
  const { t: officeT } = useImOfficeTranslation();
  const dialogRef = useRef<HTMLDivElement>(null);
  const dismissRef = useRef(props.onClose);
  dismissRef.current = props.onClose;
  useLayoutEffect(() => {
    if (!props.open) return;
    const focused = document.activeElement as HTMLElement | null;
    const overflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    dialogRef.current?.focus();
    const keydown = (event: KeyboardEvent) => {
      if (event.key === "Escape") { event.preventDefault(); dismissRef.current(); }
      if (event.key !== "Tab") return;
      const focusable = [...(dialogRef.current?.querySelectorAll<HTMLElement>('button:not(:disabled), input:not(:disabled), a[href], [tabindex="0"]') ?? [])];
      const first = focusable[0]; const last = focusable.at(-1);
      if (!first || !last) event.preventDefault();
      else if (event.shiftKey && (document.activeElement === first || document.activeElement === dialogRef.current)) { event.preventDefault(); last.focus(); }
      else if (!event.shiftKey && (document.activeElement === last || document.activeElement === dialogRef.current)) { event.preventDefault(); first.focus(); }
    };
    document.addEventListener("keydown", keydown);
    return () => {
      document.body.style.overflow = overflow;
      document.removeEventListener("keydown", keydown);
      if (focused?.isConnected) focused.focus();
    };
  }, [props.open]);
  if (!props.open || !props.channel || !props.definition) return null;
  const channel = props.channel;
  const body = <div
    className="fixed inset-0 z-[9999] bg-black/30 backdrop-blur-sm flex items-center justify-center p-4"
    onMouseDown={(event) => { if (event.target === event.currentTarget) props.onClose(); }}
  >
    <div ref={dialogRef} role="dialog" aria-modal="true" aria-labelledby="channel-connect-title" tabIndex={-1}
      className="channel-connect-dialog bg-white border border-stone-200 rounded-3xl shadow-large w-full max-w-[460px] max-h-[calc(100dvh-32px)] overflow-y-auto animate-fade-up focus:outline-none focus:ring-0"
      style={{ animationDuration: "200ms", animationTimingFunction: "cubic-bezier(0.25, 0.46, 0.45, 0.94)", animationFillMode: "both", WebkitAppRegion: "no-drag" } as CSSProperties}
      onMouseDown={(event) => event.stopPropagation()}
    >
      <div className="p-4 border-b border-stone-200">
        <div className="flex items-start justify-between">
          <div className="flex-1 min-w-0 pr-2">
            <div className="flex items-center gap-2">
              <IntegrationLogoBadge slug={channel.slug} name={channel.name} surface={channel.surface} />
              <h2 id="channel-connect-title" className="text-base font-semibold text-stone-900">
                {props.phase === "connected" ? `${t("tools.modal.manage")} ${channel.name}` : `${t("tools.modal.connect")} ${channel.name}`}
              </h2>
            </div>
            <p className="text-xs text-stone-400 mt-1.5 line-clamp-2">{channel.description}</p>
          </div>
          <button type="button" className="p-1 text-stone-400 hover:text-stone-900 transition-colors rounded-lg hover:bg-stone-100 flex-shrink-0" onClick={props.onClose} aria-label={t("common.close")}>
            <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" /></svg>
          </button>
        </div>
      </div>
      <div className="channel-connect-body p-4">
        {renderChannelPhaseBody({ ...props, channel, definition: props.definition, provider: props.definition.id, t, officeT })}
      </div>
    </div>
  </div>;
  return typeof document === "undefined" ? body : createPortal(body, document.body);
}
/**
 * Renders the official tutorial external link for the current channel.
 *
 * Credential channels use their official setup tutorial; channels without one return null.
 *
 * @param provider the current channel id.
 * @param t the translation function.
 * @returns the tutorial link node; null when not configured.
 */
function renderChannelTutorialLink(
  provider: ChannelProvider | null,
  t: ReturnType<typeof useTranslation>["t"],
): ReactNode {
  const tutorial = provider ? CHANNEL_TUTORIAL[provider] : undefined;
  if (!tutorial) {
    return null;
  }

  return (
    <a
      href={tutorial.url}
      target="_blank"
      rel="noreferrer"
      className="inline-flex items-center gap-1 text-xs font-medium text-action-sky hover:underline no-underline"
    >
      {t(tutorial.labelKey)}
      <svg className="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
        <path
          strokeLinecap="round"
          strokeLinejoin="round"
          strokeWidth={2}
          d="M10 6H6a2 2 0 00-2 2v10a2 2 0 002 2h10a2 2 0 002-2v-4M14 4h6m0 0v6m0-6L10 14"
        />
      </svg>
    </a>
  );
}

/**
 * Renders the permission note for the Feishu connection form (amber notice bar).
 *
 * @param t the translation function.
 * @returns the notice bar node.
 */
function renderFeishuFormPermissionNote(t: ReturnType<typeof useTranslation>["t"]): ReactNode {
  return (
    <div className="channel-permission-note rounded-xl border border-amber-200 bg-amber-50">
      <p className="channel-permission-note__intro">{t("tools.channel.feishuPermissionNoteIntro")}</p>
      <ul className="channel-permission-note__list">
        {FEISHU_FORM_PERMISSION_NOTE_ITEMS.map(({ scopeKey, descKey }) => (
          <li key={scopeKey} className="channel-permission-note__item">
            <span className="channel-permission-note__scope">{t(scopeKey)}</span>
            {t(descKey)}
          </li>
        ))}
      </ul>
      <p className="channel-permission-note__footer">{t("tools.channel.feishuPermissionNoteFooter")}</p>
    </div>
  );
}

/**
 * Parses the required scope list and application link out of the Feishu permission error hint string.
 *
 * lastError is generated by the backend feishuPermissionHint, in the form "...required permissions: [im:message:send, im:message]...
 * click the link to apply for and enable any one of the permissions: https://open.feishu.cn/app/.../auth?...".
 *
 * @param text the permission error hint string.
 * @returns the deduplicated scopes list and the application URL (null if none).
 */
function parseFeishuPermissionError(text: string): { scopes: string[]; applyUrl: string | null } {
  const bracket = text.match(/\[([^\]]+)\]/);
  const scopes = bracket?.[1]
    ? Array.from(new Set(bracket[1].split(",").map((item) => item.trim()).filter(Boolean)))
    : [];
  const url = text.match(/https?:\/\/[^\s)）]+/);
  return { scopes, applyUrl: url ? url[0] : null };
}

/**
 * Renders the Feishu insufficient-permission banner (white background + light pink #ffd9df structured hint).
 *
 * @param lastError the permission error hint string.
 * @param t the translation function.
 * @returns the banner node.
 */
function renderFeishuPermissionBanner(
  lastError: string,
  t: ReturnType<typeof useTranslation>["t"],
): ReactNode {
  const { scopes, applyUrl } = parseFeishuPermissionError(lastError);
  return (
    <div className="rounded-xl border border-coral-200 bg-coral-50 p-3">
      <div className="flex items-start gap-2">
        <svg
          viewBox="0 0 24 24"
          width="18"
          height="18"
          fill="none"
          stroke="currentColor"
          strokeWidth={2}
          strokeLinecap="round"
          strokeLinejoin="round"
          className="text-coral-700"
          style={{ marginTop: 1, flexShrink: 0 }}
          aria-hidden="true"
        >
          <path d="M10.29 3.86 1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0Z" />
          <line x1="12" y1="9" x2="12" y2="13" />
          <line x1="12" y1="17" x2="12.01" y2="17" />
        </svg>
        <div className="min-w-0 flex-1">
          <p className="text-sm font-medium text-coral-700">{t("tools.channel.feishuPermTitle")}</p>
          <p className="text-xs mt-1 leading-relaxed text-coral-700">{t("tools.channel.feishuPermBody")}</p>
          {scopes.length ? (
            <div className="flex flex-wrap gap-1.5 mt-2">
              {scopes.map((scope) => (
                <span
                  key={scope}
                  className="font-mono text-xs rounded-md px-2 py-0.5 border border-coral-200 bg-white text-coral-700"
                >
                  {scope}
                </span>
              ))}
            </div>
          ) : null}
          {applyUrl ? (
            <a
              href={applyUrl}
              target="_blank"
              rel="noreferrer"
              className="inline-flex items-center gap-1.5 text-xs font-medium text-white rounded-lg px-3 py-1.5 mt-3 no-underline"
              style={{ backgroundColor: "#b91c1c" }}
            >
              {t("tools.channel.feishuPermCta")}
            </a>
          ) : null}
        </div>
      </div>
    </div>
  );
}

/**
 * Renders the channel dialog phase body.
 *
 * @param input the phase render input.
 * @returns the phase body node.
 */
function renderChannelError(provider: ChannelProvider | null, message: string, t: ReturnType<typeof useTranslation>["t"]): ReactNode {
  return provider === "feishu" && /permission|scope|权限|99991672/iu.test(message)
    ? renderFeishuPermissionBanner(message, t)
    : <div className="agent-model-error-notice" role="alert"><p className="agent-model-error-notice__title">{message}</p></div>;
}

function renderChannelPhaseBody(input: {
  officePanel?: ReactNode;
  officeT: ImOfficeTranslate;
  phase: ConnectChannelPhase;
  definition: ChannelDefinition;
  qrExpired?: boolean;
  onRefreshQr?: () => void;
  provider: ChannelProvider | null;
  channel: IntegrationMeta;
  connectResponse?: ConnectChannelResponse;
  credentials: Record<string, string>;
  setupMethod: ChannelSetupMethod;
  onSetupMethodChange(method: ChannelSetupMethod): void;
  errorMessage: string;
  lastError?: string | null;
  onCredentialChange: (key: string, value: string) => void;
  onConnect: () => void;
  onPoll: () => void;
  onDisconnect: () => void;
  onClose: () => void;
  onDismiss: () => void;
  t: ReturnType<typeof useTranslation>["t"];
}): ReactNode {
  const manualSetup = isOfficeProvider(input.provider) && input.definition.authKind === "qrCode" && input.setupMethod === "scan" ? (
    <button type="button" className="w-full text-xs font-medium text-stone-500 py-1 hover:text-action-sky transition-colors"
      onClick={() => input.onSetupMethodChange("manual")}>
      {input.provider === "feishu" ? input.t("tools.channel.feishuUseManual") : input.officeT("useManual", { name: input.channel.name })}
    </button>
  ) : null;
  if (input.phase === "starting") {
    return <>
      <p role="status" className="text-sm text-stone-500">{input.definition.authKind === "qrCode" && input.setupMethod === "scan"
        ? input.t("tools.modal.qrPending") : input.t("tools.channel.connectingBody", { name: input.channel.name })}</p>
      {manualSetup}
      {input.officePanel}
    </>;
  }

  if (input.phase === "connected") {
    return (
      <>
        {input.provider === "feishu" ? <h3 className="im-connection-step">{input.officeT("messageStepTitle", { name: input.channel.name })}</h3> : null}
        <p role="status" className="channel-connect-status text-sm text-sage-700">{input.t("tools.channel.connected", { name: input.channel.name })}</p>
        {input.provider ? <p className="channel-connect-description text-sm text-stone-600">{input.provider === "wecom" ? input.officeT("wecomHint") : input.t(CHANNEL_CONNECTED_HINT_KEY[input.provider]!)}</p> : null}
        {input.provider && !isOfficeProvider(input.provider) ? <p className="text-xs text-stone-500">{input.officeT(({ wechat: "wechatOperations", telegram: "telegramOperations", discord: "discordOperations", imessage: "imessageOperations" } as const)[input.provider])}</p> : null}
        {input.lastError ? renderChannelError(input.provider, input.lastError, input.t) : null}
        {input.officePanel}
        <div className="grid grid-cols-2 gap-3">
          <button
            type="button"
            className="w-full rounded-xl border border-coral-200 bg-coral-50 text-coral-700 text-sm font-normal py-2.5 hover:bg-coral-100 transition-colors"
            onClick={input.onDisconnect}
          >
            {input.t("tools.modal.disconnect")}
          </button>
          <button
            type="button"
            className="w-full rounded-xl bg-action-sky text-white text-sm font-normal py-2.5 hover:bg-action-sky-hover transition-colors"
            onClick={input.onClose}
          >
            {input.t("common.close")}
          </button>
        </div>
      </>
    );
  }

  if (input.phase === "disconnecting") {
    return <p className="text-sm text-stone-500">{input.t("tools.modal.disconnecting")}</p>;
  }

  if (input.phase === "pendingQr") {
    return (
      <>
        {input.provider === "feishu" ? <h3 className="im-connection-step">{input.officeT("messageStepTitle", { name: input.channel.name })}</h3> : null}
        <p className="channel-connect-description text-sm text-stone-600">
          {input.provider === "feishu"
            ? input.t("tools.channel.feishuQrHint")
            : input.t("tools.channel.pendingQr", { name: input.channel.name })}
        </p>
        <QrCodePreview channel={input.channel} qrCodeDataUrl={input.connectResponse?.qrCodeDataUrl} expired={input.qrExpired} onRefresh={input.onRefreshQr} />
        <button
          type="button"
          className="w-full rounded-xl border border-stone-200 bg-white text-stone-700 text-sm font-semibold py-2.5 hover:bg-stone-50 transition-colors"
          onClick={input.onPoll}
        >
          {input.t("tools.channel.scanned")}
        </button>
        {manualSetup}
        {input.officePanel}
      </>
    );
  }

  if (input.phase === "error") {
    // For "connected but not functional" errors like insufficient permissions: show the structured permission banner and keep disconnect/close,
    // rather than a generic "connection failed + ignore", otherwise the user can neither see the reason nor disconnect.
    if (input.lastError) {
      return (
        <>
          {renderChannelError(input.provider, input.lastError, input.t)}
          {input.officePanel}
          <div className="grid grid-cols-2 gap-3">
            <button
              type="button"
              className="w-full rounded-xl border border-coral-200 bg-coral-50 text-coral-700 text-sm font-medium py-2.5 hover:bg-coral-100 transition-colors"
              onClick={input.onDisconnect}
            >
              {input.t("tools.modal.disconnect")}
            </button>
            <button
              type="button"
              className="w-full rounded-xl bg-action-sky text-white text-sm font-medium py-2.5 hover:bg-action-sky-hover transition-colors"
              onClick={input.onClose}
            >
              {input.t("common.close")}
            </button>
          </div>
        </>
      );
    }
    return (
      <>
        <div className="agent-model-error-notice" role="alert">
          <div className="agent-model-error-notice__header">
            <p className="agent-model-error-notice__title">{input.errorMessage || input.t("tools.modal.connectionFailed")}</p>
          </div>
        </div>
        {input.officePanel}
        <button
          type="button"
          className="w-full rounded-xl border border-stone-200 bg-white text-stone-700 text-sm font-normal py-2 hover:bg-stone-50 transition-colors"
          onClick={input.onDismiss}
        >
          {input.t("tools.channel.continueSetup")}
        </button>
      </>
    );
  }

  if (!input.provider || !input.definition.enabled || input.phase === "unsupported") {
    return (
      <>
        <p className="text-sm font-normal text-stone-600">{input.t("tools.channel.unsupported")}</p>
        <button
          type="button"
          className="w-full rounded-xl bg-action-sky text-white text-sm font-normal py-2.5 disabled:opacity-60 disabled:cursor-not-allowed"
          disabled
        >
          {input.t("tools.modal.connect")} {input.channel.name}
        </button>
      </>
    );
  }

  // By this point the provider has passed canConnectChannel: it's either a form credential channel (has credentialFields),
  // or a QR-code channel (no input, just shows a description + connect button, and transitions to pendingQr on connect).
  const credentialFields = input.definition.fields;
  const bodyKey = CHANNEL_FORM_BODY_KEY[input.provider];
  if (isOfficeProvider(input.provider) && input.definition.authKind === "qrCode" && input.setupMethod === "scan") {
    return (
      <>
        {input.provider === "feishu" ? <h3 className="im-connection-step">{input.officeT("messageStepTitle", { name: input.channel.name })}</h3> : null}
        <p className="channel-connect-description text-sm font-normal text-stone-600">{input.provider === "feishu" ? input.t("tools.channel.feishuScanBody") : input.officeT("scanBody", { name: input.channel.name })}</p>
        <button
          type="button"
          className="w-full rounded-xl bg-action-sky text-white text-sm font-normal py-2.5 hover:bg-action-sky-hover transition-colors"
          onClick={input.onConnect}
        >
          {input.provider === "feishu" ? input.t("tools.channel.feishuScanConnect") : input.officeT("scanConnect", { name: input.channel.name })}
        </button>
        {manualSetup}
        {input.officePanel}
      </>
    );
  }
  return (
    <>
      {input.provider === "feishu" ? <h3 className="im-connection-step">{input.officeT("messageStepTitle", { name: input.channel.name })}</h3> : null}
      {input.provider === "wecom" ? <p className="channel-connect-description text-sm font-normal text-stone-600">{input.officeT("wecomBody")}</p> : bodyKey ? <p className="channel-connect-description text-sm font-normal text-stone-600">{input.t(bodyKey)}</p> : null}
      {renderChannelTutorialLink(input.provider, input.t)}
      {input.provider === "wecom" ? <a href="https://open.work.weixin.qq.com/help2/pc/21657" target="_blank" rel="noreferrer" className="inline-flex text-xs text-action-sky hover:underline">{input.officeT("wecomTutorial")}</a> : null}
      {input.provider === "feishu" ? renderFeishuFormPermissionNote(input.t) : null}
      {input.provider === "imessage" ? (
        <div className="channel-permission-note rounded-xl border border-amber-200 bg-amber-50">
          <p className="channel-permission-note__intro">{input.t("tools.channel.imessagePermissionNote")}</p>
          <div className="mt-2 flex flex-wrap gap-3">
            <button
              type="button"
              className="text-xs font-medium text-action-sky hover:underline"
              onClick={() => void openExternalUrl(MACOS_FULL_DISK_ACCESS_URL)}
            >
              {input.t("tools.channel.imessageOpenFullDisk")}
            </button>
            <button
              type="button"
              className="text-xs font-medium text-action-sky hover:underline"
              onClick={() => void openExternalUrl(MACOS_AUTOMATION_URL)}
            >
              {input.t("tools.channel.imessageOpenAutomation")}
            </button>
          </div>
        </div>
      ) : null}
      {credentialFields ? (
        <div className="space-y-2">
          {credentialFields.map((field) => (
            <ChannelInput
              key={field.key}
              label={CHANNEL_CREDENTIAL_FIELDS[input.definition.id]?.find((known) => known.key === field.key)?.labelKey
                ? input.t(CHANNEL_CREDENTIAL_FIELDS[input.definition.id]!.find((known) => known.key === field.key)!.labelKey)
                : field.label}
              value={input.credentials[field.key] ?? ""}
              onChange={(value) => input.onCredentialChange(field.key, value)}
              type={field.kind === "secret" ? "password" : "text"}
              autoComplete="off"
            />
          ))}
        </div>
      ) : null}
      <button
        type="button"
        className="w-full rounded-xl bg-action-sky text-white text-sm font-normal py-2.5 hover:bg-action-sky-hover transition-colors"
        onClick={input.onConnect}
      >
        {input.t("tools.modal.connect")} {input.channel.name}
      </button>
      {isOfficeProvider(input.provider) && input.definition.authKind === "qrCode" ? (
        <button type="button" className="w-full text-xs font-medium text-stone-500 py-1 hover:text-action-sky transition-colors"
          onClick={() => input.onSetupMethodChange("scan")}>{input.provider === "feishu" ? input.t("tools.channel.feishuUseScan") : input.officeT("useScan")}</button>
      ) : null}
      {input.officePanel}
    </>
  );
}

/**
 * Renders a channel form input.
 *
 * @param props.label the field label.
 * @param props.value the current value.
 * @param props.onChange the value-change callback.
 * @param props.type the input type.
 * @param props.autoComplete the browser autofill policy.
 * @returns a labeled input node.
 */
function ChannelInput(props: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  type?: "text" | "password";
  autoComplete?: string;
}) {
  return (
    <label className="block">
      <span className="mb-1 block text-xs font-normal text-stone-600">{props.label}</span>
      <input
        type={props.type ?? "text"}
        value={props.value}
        autoComplete={props.autoComplete}
        onChange={(event) => props.onChange(event.target.value)}
        className="w-full rounded-xl border border-stone-200 bg-white px-3 py-2 text-sm text-stone-800 outline-none placeholder:text-stone-300 focus:outline-none"
      />
    </label>
  );
}

/**
 * Renders the QR code preview.
 *
 * @param props.channel the channel metadata.
 * @param props.qrCodeDataUrl the QR code image data URL.
 * @returns the QR code image or a waiting placeholder.
 */
function QrCodePreview(props: { channel: IntegrationMeta; qrCodeDataUrl?: string; expired?: boolean; onRefresh?: () => void }) {
  const { t } = useTranslation();
  const { t: officeT } = useImOfficeTranslation();

  if (!props.qrCodeDataUrl) {
    return (
      <div className="flex h-40 items-center justify-center rounded-xl border border-stone-200 bg-stone-50 text-sm text-stone-400">
        {t("tools.modal.qrPending")}
      </div>
    );
  }

  return (
    <div className="flex justify-center rounded-xl border border-stone-200 bg-stone-50 p-3">
      <div className={`connect-modal-qr-frame${props.expired ? " is-expired" : ""}`}>
      <img
        src={props.qrCodeDataUrl}
        alt={props.channel.slug === "feishu" ? officeT("messageQrAlt", { name: props.channel.name }) : t("tools.channel.qrAlt", { name: props.channel.name })}
        className="h-40 w-40 rounded-lg bg-white object-contain connect-modal-qr-image"
      />
      {props.expired ? <div className="connect-modal-qr-mask" role="status">
        <span>{t("tools.channel.qrExpired")}</span>
        <button type="button" className="connect-modal-qr-refresh" onClick={props.onRefresh} aria-label={t("tools.channel.qrRefresh")}><RefreshCw size={16} /></button>
      </div> : null}
      </div>
    </div>
  );
}
