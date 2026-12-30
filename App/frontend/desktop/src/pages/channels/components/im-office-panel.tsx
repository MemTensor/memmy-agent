import { useState } from "react";
import type { OfficeIntegrationState, OfficeProvider, OfficeIntegrationStartOptions } from "@memmy/local-api-contracts";
import { Checkbox } from "../../../components/checkbox.js";
import { useImOfficeTranslation, type ImOfficeMessageKey } from "../i18n/im-office-messages.js";
import { openExternalUrl } from "../../../utils/open-url.js";
import "./im-office-panel.css";

const STATUS_KEYS: Record<OfficeIntegrationState["status"], ImOfficeMessageKey> = {
  notInstalled: "statusNotInstalled", installing: "statusInstalling", needsAuthorization: "statusNeedsAuthorization",
  authorizing: "statusAuthorizing", checking: "statusChecking", ready: "statusReady", partial: "statusPartial",
  adminRequired: "statusAdminRequired", error: "statusError", disabled: "statusDisabled"
};
const CAPABILITY_KEYS: Record<string, ImOfficeMessageKey> = {
  message: "capabilityMessages", messages: "capabilityMessages", im: "capabilityMessages", calendar: "capabilityCalendar", document: "capabilityDocuments", documents: "capabilityDocuments", docs: "capabilityDocuments"
};
const ERROR_KEYS = new Map<string, ImOfficeMessageKey>([
  ["officeUnavailable", "unavailable"],
  ["officeFailed", "failed"],
  // Persisted Office states also contain this backend message.
  ["Connect a WeCom AI bot before enabling Office capabilities", "wecomBotRequired"]
]);

export interface ImOfficePanelProps {
  provider: OfficeProvider;
  name: string;
  connected: boolean;
  checked: boolean;
  state?: OfficeIntegrationState;
  busy: boolean;
  error?: string | null;
  onCheckedChange(value: boolean): void;
  onStart(options?: OfficeIntegrationStartOptions): void;
  onCancel(): void;
  onDisable(): void;
  onLater(): void;
}

export function ImOfficePanel(props: ImOfficePanelProps) {
  const { t } = useImOfficeTranslation();
  const [copiedCode, setCopiedCode] = useState<string | null>(null);
  const [copyError, setCopyError] = useState(false);
  const state = props.state;
  const error = props.error || state?.lastError;
  const errorKey = error ? ERROR_KEYS.get(error) : undefined;
  const status = state?.status ?? "notInstalled";
  const ongoing = status === "installing" || status === "authorizing" || status === "checking";
  const enabled = status === "ready" || status === "partial";
  const needsMore = !enabled || status === "partial";
  const canAdjust = props.provider !== "wecom" && (enabled || Boolean(state?.identity && state.accountLabel));
  const showSetup = !props.connected && (status === "notInstalled" || status === "disabled");
  const expired = Boolean(state?.expiresAt && Date.parse(state.expiresAt) <= Date.now());
  const cli = state?.cliName ?? ({ feishu: "lark-cli", dingtalk: "DingTalk Workspace CLI", wecom: "wecom-cli" }[props.provider]);
  const userCode = props.provider === "dingtalk" && state?.authorizationStage !== "permissions" && status === "authorizing" && !expired ? state?.authorizationUserCode : undefined;
  const qrCaption = props.provider === "feishu" ? "personalAuthorizationHint" : props.provider === "dingtalk" ? state?.authorizationStage === "permissions" ? "dingtalkPermissionQr" : "dingtalkAccountQr" : "scanAuthorization";
  const copyUserCode = async () => {
    if (!userCode) return;
    try {
      if (!navigator.clipboard?.writeText) throw new Error("Clipboard unavailable");
      await navigator.clipboard.writeText(userCode);
      setCopiedCode(userCode); setCopyError(false);
    } catch { setCopiedCode(null); setCopyError(true); }
  };
  return <section className="im-office-panel" aria-label={t("title")}>
    {showSetup ? <>
      <label className="im-office-choice">
        <Checkbox checked={props.checked} onChange={(event) => props.onCheckedChange(event.target.checked)} />
        <span>{t("installChoice", { name: props.name })}</span>
      </label>
      <p className="im-office-description">{t(props.provider === "wecom" ? "wecomDescription" : "description")}</p>
    </> : <>
      <div className="im-office-heading"><h3>{t(props.provider === "feishu" ? "personalOfficeTitle" : "title")}</h3><span role="status" className={enabled ? "im-office-ready" : ""}>{t(STATUS_KEYS[status])}</span></div>
      {(state?.accountLabel || state?.organizationLabel || state?.identity) && <p className="im-office-account">{[state.organizationLabel, state.accountLabel, state.identity ? t(state.identity) : null].filter(Boolean).join(" · ")}</p>}
      {state?.capabilities?.length ? <ul className="im-office-capabilities">{state.capabilities.map((capability) => <li key={capability.id}><span>{CAPABILITY_KEYS[capability.id] ? t(CAPABILITY_KEYS[capability.id]!) : capability.label ?? capability.id}</span><span>{t(capability.status === "unknown" && props.provider === "wecom" ? "wecomPermissionManaged" : capability.status === "unknown" && props.provider === "dingtalk" ? "dingtalkPermissionManaged" : capability.status === "unavailable" ? "unavailableCapability" : capability.status)}</span></li>)}</ul> : null}
      {props.provider === "dingtalk" && !ongoing ? <p className="im-office-description">{t(state?.recommendedAuthorizationCompletedAt ? "dingtalkPermissionCompleted" : "dingtalkPermissionHint")}</p> : null}
      {state?.qrCodeDataUrl && !expired && needsMore ? <figure className="im-office-qr"><img src={state.qrCodeDataUrl} alt={t(props.provider === "feishu" ? "personalAuthorizationQr" : "scanAuthorization", { name: props.name })} /><figcaption>{t(qrCaption, { name: props.name })}</figcaption></figure> : null}
      {userCode ? <div className="im-office-device-code">
        <div className="im-office-code-row">
          <code className="im-office-code-value" aria-label={t("deviceCode")}>{userCode}</code>
          <button type="button" onClick={() => void copyUserCode()}>{t(copiedCode === userCode ? "copiedCode" : "copyCode")}</button>
        </div>
        <p>{t("deviceCodeHint")}</p>
        {copyError ? <p role="status">{t("copyCodeFailed")}</p> : null}
      </div> : null}
      {expired && needsMore ? <p className="im-office-description">{t("expired")}</p> : null}
      {state?.authorizationUrl && !expired && needsMore ? <button type="button" className="im-office-link" onClick={() => void openExternalUrl(state.authorizationUrl!)}>{t("authorization", { name: props.name })}</button> : null}
      <div className="im-office-actions">
        {(needsMore || canAdjust) && (!ongoing || expired) ? <button type="button" className="im-office-primary" disabled={props.busy} onClick={() => props.onStart(canAdjust ? { reauthorize: true } : undefined)}>{t(expired ? "renew" : props.provider === "dingtalk" && canAdjust && !state?.recommendedAuthorizationCompletedAt ? "dingtalkAuthorizeRecommended" : canAdjust ? "adjustAuthorization" : status === "notInstalled" || status === "disabled" ? "install" : status === "adminRequired" ? "refresh" : status === "error" ? "retry" : "authorize")}</button> : null}
        {ongoing ? <button type="button" disabled={props.busy} onClick={props.onCancel}>{t("cancel")}</button> : null}
        {ongoing || status === "needsAuthorization" || status === "adminRequired" ? <button type="button" onClick={props.onLater}>{t("later")}</button> : null}
        {enabled ? <button type="button" disabled={props.busy} onClick={props.onDisable}>{t("disable")}</button> : null}
      </div>
    </>}
    {props.provider === "wecom" ? <div className="im-office-permission-help">
      <p>{t("wecomPreauthorizeHint")}</p>
      <details><summary>{t("wecomAuthorizationSteps")}</summary><p>{t("wecomAuthorizationPath")}</p><a href="https://open.work.weixin.qq.com/help2/pc/21676" target="_blank" rel="noreferrer">{t("officialGuide")}</a></details>
    </div> : null}
    <p className="im-office-tool">{t("tool", { name: cli })}{state?.version ? ` · ${state.version}` : ""}</p>
    {error ? <p className="im-office-error" role="alert">{errorKey ? t(errorKey) : error}</p> : null}
  </section>;
}
