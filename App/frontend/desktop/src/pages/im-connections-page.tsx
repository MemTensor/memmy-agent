/** Local IM configuration: enable a channel, fill its fields, and keep the result on this device. */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ArrowUpRight, ChevronRight } from "lucide-react";
import type { ChannelConnection, ChannelDefinition, ChannelProvider, ConnectChannelInput } from "@memmy/local-api-contracts";
import { useOptionalApiClients } from "../app/providers.js";
import { Button } from "../components/button.js";
import { ConnectChannelModal, type ConnectChannelPhase } from "../components/connect-channel-modal.js";
import type { IntegrationMeta } from "../integrations/integration-meta.js";
import { ImOfficePanel } from "./channels/components/im-office-panel.js";
import { useImOffice } from "./channels/use-im-office.js";
import { imConnectionErrorMessage } from "./channels/api/im-connection-errors.js";
import { channelOfficeClient, isOfficeProvider } from "./channels/api/im-office-client.js";
import { useImOfficeTranslation, type ImOfficeMessageKey } from "./channels/i18n/im-office-messages.js";
import { IntegrationLogoBadge } from "../integrations/integration-meta.js";
import "./im-connections-page.css";
import {
  useImConnectionsTranslation,
  type ImConnectionsMessageKey,
  type ImConnectionsTranslate
} from "./channels/i18n/im-connections-messages.js";

type ChannelCardStatus = "connected" | "connecting" | "expired" | "error" | "disconnected" | "unsupported";
type PendingScan = { pollToken: string; qrCodeDataUrl: string; expiresAt: number; expired?: boolean };

const CHANNEL_ORDER: readonly ChannelProvider[] = ["feishu", "dingtalk", "wecom", "wechat", "telegram", "discord", "imessage"];

/** How many replacement codes to issue after the first one expires while the dialog is still open. */
export const QR_REFRESH_LIMIT = 3;
const QR_TTL_FALLBACK_MS = 5 * 60 * 1000;

export function shouldRefreshQr(completedRefreshes: number, limit = QR_REFRESH_LIMIT): boolean {
  return completedRefreshes < limit;
}

export function sortImChannels(
  definitions: readonly ChannelDefinition[],
  connections: ReadonlyMap<ChannelProvider, ChannelConnection | undefined>
): ChannelDefinition[] {
  const rank = (definition: ChannelDefinition) => {
    const index = CHANNEL_ORDER.indexOf(definition.id);
    const order = index === -1 ? CHANNEL_ORDER.length : index;
    return (isConnected(connections.get(definition.id)) ? 0 : 1) * 100 + order;
  };
  return [...definitions].sort((left, right) => rank(left) - rank(right));
}

function qrExpiryMs(expiresAt: string | undefined): number {
  const parsed = expiresAt ? Date.parse(expiresAt) : Number.NaN;
  return Number.isFinite(parsed) ? parsed : Date.now() + QR_TTL_FALLBACK_MS;
}

export function ImConnectionsPage() {
  const { t, channel } = useImConnectionsTranslation();
  const { clients } = useOptionalApiClients();
  const channelClient = clients?.channels ?? null;
  const { t: officeT } = useImOfficeTranslation();

  const [definitions, setDefinitions] = useState<readonly ChannelDefinition[]>([]);
  const [connections, setConnections] = useState<readonly ChannelConnection[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [selectedProvider, setSelectedProvider] = useState<ChannelProvider | null>(null);
  const officeClient = useMemo(() => channelOfficeClient(channelClient), [channelClient]);
  const office = useImOffice(selectedProvider, officeClient);
  const [officeSelected, setOfficeSelected] = useState(true);
  const autoStartOffice = useRef(false);
  const [credentials, setCredentials] = useState<Record<string, string>>({});
  const [setupMethod, setSetupMethod] = useState<"scan" | "manual">("scan");
  const [busy, setBusy] = useState<"connect" | "disconnect" | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [pendingScan, setPendingScan] = useState<PendingScan | null>(null);
  const pollInFlight = useRef(false);
  const requestSequence = useRef(0);
  const qrRefreshCount = useRef(0);
  const modalToken = useRef(0);
  const replacingQr = useRef(false);
  const qrCancellation = useRef<Promise<void> | null>(null);

  const load = useCallback(async () => {
    const sequence = ++requestSequence.current;
    setLoading(true);
    setError(null);
    if (!channelClient) {
      setLoading(false);
      setError(t("clientUnavailable"));
      return;
    }
    try {
      const [definitionsResponse, connectionsResponse] = await Promise.all([
        channelClient.listDefinitions(),
        channelClient.listConnections()
      ]);
      if (sequence !== requestSequence.current) return;
      setDefinitions(definitionsResponse.channels);
      setConnections(connectionsResponse.connections);
    } catch {
      if (sequence === requestSequence.current) setError(t("loadFailed"));
    } finally {
      if (sequence === requestSequence.current) setLoading(false);
    }
  }, [channelClient, t]);

  useEffect(() => {
    void load();
  }, [load]);

  const refreshConnections = useCallback(async () => {
    if (!channelClient) return;
    const sequence = requestSequence.current;
    const response = await channelClient.listConnections();
    if (sequence === requestSequence.current) setConnections(response.connections);
  }, [channelClient]);

  const connectionByProvider = useMemo(() => {
    const map = new Map<ChannelProvider, ChannelConnection>();
    for (const connection of connections) map.set(connection.provider, connection);
    return map;
  }, [connections]);

  const orderedDefinitions = useMemo(
    () => sortImChannels(definitions, connectionByProvider),
    [definitions, connectionByProvider]
  );
  const selected = definitions.find((definition) => definition.id === selectedProvider) ?? null;
  const selectedConnection = selectedProvider ? connectionByProvider.get(selectedProvider) : undefined;
  const selectedConnected = isConnected(selectedConnection);
  const selectedName = selectedProvider ? channelName(channel, selectedProvider, selected?.name ?? "") : "";
  const selectedStatus = selected ? channelCardStatus(selected, selectedConnection) : "disconnected";

  useEffect(() => {
    if (!selectedConnected || !isOfficeProvider(selectedProvider) || !autoStartOffice.current) return;
    autoStartOffice.current = false;
    if (officeSelected) void office.run(selectedProvider, "start");
  }, [selectedConnected, selectedProvider, officeSelected, office.run]);

  function connectError(error: unknown): string {
    return imConnectionErrorMessage(error) || t("connectFailed");
  }

  async function beginQrConnect(definition: ChannelDefinition, token: number): Promise<void> {
    if (!channelClient || definition.authKind !== "qrCode" || !definition.enabled) return;
    setBusy("connect");
    setActionError(null);
    try {
      if (qrCancellation.current) await qrCancellation.current;
      if (token !== modalToken.current) return;
      const response = await channelClient.connect(definition.id, {});
      // Closing or changing methods already cancels the old request. A late
      // response must not cancel a newer scan for the same provider.
      if (token !== modalToken.current) return;
      if (response.status === "pendingQr" && response.pollToken && response.qrCodeDataUrl) {
        setPendingScan({
          pollToken: response.pollToken,
          qrCodeDataUrl: response.qrCodeDataUrl,
          expiresAt: qrExpiryMs(response.expiresAt)
        });
        await refreshConnections();
        return;
      }
      if (response.status === "connected") {
        await refreshConnections();
        if (token !== modalToken.current) return;
        setPendingScan(null);
        setBusy(null);
        return;
      }
      if (response.status === "expired") {
        setActionError(t("qrExpired"));
        return;
      }
      setActionError(t("connectFailed"));
    } catch (error) {
      if (token === modalToken.current) setActionError(connectError(error));
    } finally {
      if (token === modalToken.current) setBusy(null);
    }
  }

  async function replaceExpiredQr(provider: ChannelProvider, token: number): Promise<void> {
    if (token !== modalToken.current || replacingQr.current || !channelClient) return;
    const definition = definitions.find((item) => item.id === provider);
    if (!definition) return;
    replacingQr.current = true;
    try {
      if (!shouldRefreshQr(qrRefreshCount.current)) {
        setPendingScan((current) => current ? { ...current, expired: true } : current);
        setActionError(null);
        await channelClient.cancelPendingConnect?.(provider);
        await refreshConnections();
        return;
      }
      qrRefreshCount.current += 1;
      setPendingScan(null);
      await beginQrConnect(definition, token);
    } finally {
      replacingQr.current = false;
    }
  }

  function openChannel(definition: ChannelDefinition) {
    const token = ++modalToken.current;
    qrRefreshCount.current = 0;
    autoStartOffice.current = false;
    setOfficeSelected(true);
    setSelectedProvider(definition.id);
    setSetupMethod(definition.authKind === "qrCode" ? "scan" : "manual");
    setCredentials({});
    setActionError(null);
    setPendingScan(null);
    setBusy(null);
    // Opening a connected channel only manages it; new connections show a QR
    // immediately and keep the CLI choice editable until the scan completes.
    if (definition.authKind === "qrCode" && definition.enabled && !isConnected(connectionByProvider.get(definition.id))) {
      autoStartOffice.current = isOfficeProvider(definition.id);
      void beginQrConnect(definition, token);
    }
  }

  function cancelQrConnect(provider: ChannelProvider) {
    if (!channelClient) return;
    const cancellation = (qrCancellation.current ?? Promise.resolve())
      .then(() => channelClient.cancelPendingConnect?.(provider))
      .catch(() => undefined);
    qrCancellation.current = cancellation;
    void cancellation.finally(() => {
      if (qrCancellation.current === cancellation) qrCancellation.current = null;
    });
    void cancellation.then(() => refreshConnections()).catch(() => undefined);
  }

  function changeSetupMethod(method: "scan" | "manual") {
    if (!selected || method === setupMethod) return;
    const token = ++modalToken.current;
    qrRefreshCount.current = 0;
    autoStartOffice.current = false;
    setSetupMethod(method);
    setActionError(null);
    setPendingScan(null);
    setBusy(null);
    if (method === "manual") cancelQrConnect(selected.id);
    else {
      autoStartOffice.current = isOfficeProvider(selected.id);
      void beginQrConnect(selected, token);
    }
  }

  async function refreshQrManually() {
    if (!selected || !channelClient || replacingQr.current) return;
    const token = modalToken.current;
    replacingQr.current = true;
    qrRefreshCount.current = 0;
    setPendingScan(null);
    setActionError(null);
    try {
      await beginQrConnect(selected, token);
    } finally {
      replacingQr.current = false;
    }
  }

  function closeModal(abandonScan = true) {
    const provider = selectedProvider;
    const abandon = abandonScan && Boolean(selected?.authKind === "qrCode" && selected.enabled && !selectedConnected);
    modalToken.current += 1;
    autoStartOffice.current = false;
    setSelectedProvider(null);
    setBusy(null);
    setActionError(null);
    setCredentials({});
    setPendingScan(null);
    if (abandon && provider && channelClient) {
      cancelQrConnect(provider);
    }
  }

  // The QR screen keeps polling after the scan. The footer action remains as
  // an immediate retry, but a successful scan no longer depends on another
  // desktop click.
  useEffect(() => {
    if (!pendingScan || pendingScan.expired || !selectedProvider) return undefined;
    const token = modalToken.current;
    const provider = selectedProvider;
    const delay = Math.max(0, pendingScan.expiresAt - Date.now());
    const timer = window.setTimeout(() => { void replaceExpiredQr(provider, token); }, delay);
    return () => window.clearTimeout(timer);
  }, [pendingScan, selectedProvider]);

  useEffect(() => {
    if (!pendingScan || pendingScan.expired || !selectedProvider || !channelClient) return;
    const token = modalToken.current;
    const provider = selectedProvider;
    const pollToken = pendingScan.pollToken;
    let disposed = false;
    const poll = async () => {
      if (disposed || pollInFlight.current) return;
      pollInFlight.current = true;
      try {
        const response = await channelClient.pollConnect(provider, pollToken);
        if (disposed || token !== modalToken.current) return;
        if (response.status === "connected") {
          await refreshConnections();
          if (!disposed && token === modalToken.current) { setPendingScan(null); setBusy(null); }
        } else if (response.status === "expired") {
          await replaceExpiredQr(provider, token);
        }
      } catch (error) {
        if (!disposed && token === modalToken.current) setActionError(connectError(error));
      } finally {
        pollInFlight.current = false;
      }
    };
    const timer = window.setInterval(() => void poll(), 2_500);
    return () => {
      disposed = true;
      window.clearInterval(timer);
    };
  }, [channelClient, pendingScan, refreshConnections, selectedProvider, t]);

  async function connectSelected() {
    if (!channelClient || !selectedProvider || !selected) return;
    const token = modalToken.current;
    const scanningProvider = isOfficeProvider(selectedProvider) && setupMethod === "scan" && selected.authKind === "qrCode";
    const missing = scanningProvider || pendingScan ? [] : selected.fields.filter((field) => field.required && !(credentials[field.key] ?? "").trim());
    if (missing.length > 0) {
      setActionError(t("formRequired"));
      return;
    }
    if (!selectedConnected) autoStartOffice.current = isOfficeProvider(selectedProvider);
    const polling = Boolean(pendingScan);
    if (polling && pollInFlight.current) return;
    if (polling) pollInFlight.current = true;
    setBusy("connect");
    setActionError(null);
    try {
      if (qrCancellation.current) await qrCancellation.current;
      if (token !== modalToken.current) return;
      const response = pendingScan
        ? await channelClient.pollConnect(selectedProvider, pendingScan.pollToken)
        : await channelClient.connect(selectedProvider, scanningProvider ? {} : collectConnectInput(selected, credentials));
      if (token !== modalToken.current) return;
      if (response.status === "pendingQr" && response.pollToken && response.qrCodeDataUrl) {
        setPendingScan({
          pollToken: response.pollToken,
          qrCodeDataUrl: response.qrCodeDataUrl,
          expiresAt: qrExpiryMs(response.expiresAt)
        });
        await refreshConnections();
        setBusy(null);
        return;
      }
      await refreshConnections();
      if (token !== modalToken.current) return;
      if (response.status === "connected") {
        setPendingScan(null);
        setBusy(null);
        return;
      }
      if (response.status === "expired") {
        setBusy(null);
        await replaceExpiredQr(selectedProvider, modalToken.current);
        return;
      }
      setPendingScan(null);
      setBusy(null);
      setActionError(t("connectFailed"));
    } catch (error) {
      if (token !== modalToken.current) return;
      setBusy(null);
      setActionError(connectError(error));
    } finally {
      if (polling) pollInFlight.current = false;
    }
  }

  async function disconnectSelected() {
    if (!channelClient || !selectedProvider) return;
    setBusy("disconnect");
    setActionError(null);
    try {
      await channelClient.disconnect(selectedProvider);
      await refreshConnections();
      setPendingScan(null);
      setBusy(null);
      setCredentials({});
    } catch {
      setBusy(null);
      setActionError(t("disconnectFailed"));
    }
  }

  return (
    <div className="im-connections-page" role="region" aria-labelledby="im-connections-heading">
      <header className="im-connections-heading" data-content-page-header>
        <h1 id="im-connections-heading">{t("title")}</h1>
      </header>

      <section aria-labelledby="im-connections-heading">
        {loading && <p className="text-sm text-text-ink/55">{t("loading")}</p>}
        {error && !loading && (
          <div className="rounded-card border-content-panel bg-background-paper p-4">
            <p className="text-sm text-status-error">{error}</p>
            <Button variant="ghost" size="sm" onClick={() => void load()}>{t("retry")}</Button>
          </div>
        )}
        {!loading && !error && definitions.length === 0 && (
          <p className="rounded-card border-content-panel bg-background-paper p-4 text-sm text-text-ink/55">{t("empty")}</p>
        )}

        {!loading && !error && definitions.length > 0 && (
          <div className="im-connections-grid">
            {orderedDefinitions.map((definition) => {
              const status = channelCardStatus(definition, connectionByProvider.get(definition.id));
              const name = channelName(channel, definition.id, definition.name);
              const description = channelDescription(channel, definition.id);
              const statusLabel = t(CARD_STATE_LABEL_KEY[status]);
              const officeState = isOfficeProvider(definition.id) ? office.states[definition.id]?.status : undefined;
              const officeLabel = isOfficeProvider(definition.id) ? officeT(officeStatusKey(officeState)) : undefined;
              const actionKey = CARD_ACTION_KEY[status];
              return (
                <button
                  key={definition.id}
                  type="button"
                  className={`im-connection-card im-connection-card--${status}`}
                  title={[description, statusLabel, officeLabel].filter(Boolean).join("\n")}
                  aria-label={`${name}, ${[statusLabel, officeLabel].filter(Boolean).join(", ")}. ${t(CARD_STATE_DESCRIPTION_KEY[status])}.`}
                  onClick={() => openChannel(definition)}
                >
                  <span className="im-connection-card-main">
                    <span className="im-connection-card-logo" data-channel={definition.id} aria-hidden="true"><IntegrationLogoBadge slug={definition.id} name={name} surface="channel" /></span>
                    <span className="im-connection-card-info">
                      <span className="im-connection-card-name">{name}</span>
                      <span className="im-connection-card-description">{description}</span>
                    </span>
                  </span>
                  <span className="im-connection-card-footer">
                    <span className="im-connection-card-statuses">
                      <span className="im-connection-card-status"><span className="im-connection-card-dot" />{statusLabel}</span>
                      {officeLabel && <span className={`im-connection-card-office${officeState === "ready" ? " is-ready" : ""}`}>{officeLabel}</span>}
                    </span>
                    <span className="im-connection-card-action">{t(actionKey)}{status === "connected" ? <ChevronRight size={14} /> : <ArrowUpRight size={14} />}</span>
                  </span>
                </button>
              );
            })}
          </div>
        )}
      </section>

      <ConnectChannelModal
        open={Boolean(selected)}
        channel={selected ? channelMeta(selected, selectedName, channelDescription(channel, selected.id)) : null}
        definition={selected}
        phase={resolveConnectDialogPhase({ enabled: selected?.enabled ?? false, busy, status: selectedStatus, pendingScan: Boolean(pendingScan), actionError })}
        connectResponse={pendingScan ? { status: "pendingQr", connectionId: selectedConnection?.id ?? `channel:${selectedProvider}`, pollToken: pendingScan.pollToken, qrCodeDataUrl: pendingScan.qrCodeDataUrl } : undefined}
        credentials={credentials}
        errorMessage={actionError ?? ""}
        lastError={selectedConnection?.lastError}
        qrExpired={pendingScan?.expired}
        setupMethod={setupMethod}
        onSetupMethodChange={changeSetupMethod}
        onCredentialChange={(key, value) => setCredentials((current) => ({ ...current, [key]: value }))}
        onConnect={() => void connectSelected()}
        onPoll={() => void connectSelected()}
        onDisconnect={() => void disconnectSelected()}
        onClose={() => closeModal()}
        onDismiss={() => setActionError(null)}
        onRefreshQr={() => void refreshQrManually()}
        officePanel={isOfficeProvider(selectedProvider) ? <ImOfficePanel
          provider={selectedProvider} name={selectedName} connected={selectedConnected} checked={officeSelected}
          state={office.states[selectedProvider]} busy={office.busyProvider === selectedProvider} error={office.errors[selectedProvider]}
          onCheckedChange={setOfficeSelected} onStart={(options) => void office.run(selectedProvider, "start", options)}
          onCancel={() => void office.run(selectedProvider, "cancel")} onDisable={() => void office.run(selectedProvider, "disable")}
          onLater={() => closeModal(false)}
        /> : null}
      />
    </div>
  );
}

const CARD_STATE_LABEL_KEY: Record<ChannelCardStatus, ImConnectionsMessageKey> = {
  connected: "cardConnected",
  connecting: "cardConnecting",
  expired: "cardExpired",
  error: "cardError",
  disconnected: "cardNotConnected",
  unsupported: "cardUnsupported"
};

const CARD_STATE_DESCRIPTION_KEY: Record<ChannelCardStatus, ImConnectionsMessageKey> = {
  connected: "cardStateManage",
  connecting: "cardStateConnecting",
  expired: "cardStateExpired",
  error: "cardStateError",
  disconnected: "cardStateConnect",
  unsupported: "cardStateUnsupported"
};

const CARD_ACTION_KEY: Record<ChannelCardStatus, ImConnectionsMessageKey> = {
  connected: "manageConnection",
  connecting: "viewProgress",
  expired: "reconnect",
  error: "retry",
  disconnected: "startConnection",
  unsupported: "viewDetails"
};

export function channelCardStatus(
  definition: Pick<ChannelDefinition, "enabled">,
  connection: ChannelConnection | undefined
): ChannelCardStatus {
  if (!definition.enabled) return "unsupported";
  if (!connection || connection.status === "pendingQr" || connection.status === "disabled") return "disconnected";
  if (connection.status === "connected") return "connected";
  if (connection.status === "starting" || connection.status === "restarting") return "connecting";
  if (connection.status === "expired") return "expired";
  if (connection.status === "unsupported") return "unsupported";
  return "error";
}


function collectConnectInput(
  definition: ChannelDefinition,
  credentials: Record<string, string>
): ConnectChannelInput {
  const input: ConnectChannelInput = {};
  for (const field of definition.fields) {
    const value = credentials[field.key]?.trim();
    if (!value) continue;
    if (field.key === "appId") input.appId = value;
    if (field.key === "appSecret") input.appSecret = value;
    if (field.key === "clientId") input.clientId = value;
    if (field.key === "clientSecret") input.clientSecret = value;
    if (field.key === "token") input.token = value;
    if (field.key === "botId") input.botId = value;
    if (field.key === "secret") input.secret = value;
  }
  return input;
}

function isConnected(connection: ChannelConnection | undefined): boolean {
  return connection?.status === "connected";
}

type ChannelCatalog = ReturnType<typeof useImConnectionsTranslation>["channel"];

function channelName(catalog: ChannelCatalog, provider: ChannelProvider, fallback: string): string {
  return catalog[provider]?.name ?? fallback;
}

function channelDescription(catalog: ChannelCatalog, provider: ChannelProvider): string {
  return catalog[provider]?.description ?? "";
}

export type { ImConnectionsTranslate };

/** The shared presentation reads the existing enterprise controller state. */
export function resolveConnectDialogPhase(input: { enabled: boolean; busy: "connect" | "disconnect" | null; status: ChannelCardStatus; pendingScan: boolean; actionError: string | null }): ConnectChannelPhase {
  if (!input.enabled || input.status === "unsupported") return "unsupported";
  if (input.busy === "disconnect") return "disconnecting";
  if (input.busy === "connect") return "starting";
  if (input.status === "connected") return "connected";
  if (input.actionError) return "error";
  if (input.pendingScan) return "pendingQr";
  if (input.status === "connecting") return "starting";
  if (input.status === "error" || input.status === "expired") return "error";
  return "idle";
}

function channelMeta(definition: ChannelDefinition, name: string, description: string): IntegrationMeta {
  return {
    slug: definition.id, surface: "channel", identity: `channel:${definition.id}`,
    name, description, category: "Chat", logoUrl: "", permissionLabel: "",
    authKind: definition.authKind === "qrCode" ? "qrCode" : "none", isChannel: true
  };
}

function officeStatusKey(status?: string): ImOfficeMessageKey {
  const keys: Record<string, ImOfficeMessageKey> = {
    installing: "statusInstalling", needsAuthorization: "statusNeedsAuthorization", authorizing: "statusAuthorizing",
    checking: "statusChecking", ready: "statusReady", partial: "statusPartial", adminRequired: "statusAdminRequired",
    error: "statusError", disabled: "statusDisabled"
  };
  return keys[status ?? ""] ?? "statusNotInstalled";
}
