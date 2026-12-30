import { useCallback, useEffect, useRef, useState } from "react";
import type { OfficeIntegrationState, OfficeProvider, OfficeIntegrationStartOptions } from "@memmy/local-api-contracts";
import type { ImOfficeClient } from "./api/im-office-client.js";
import { imConnectionErrorMessage } from "./api/im-connection-errors.js";

const isOfficeProvider = (value: string | null): value is "dingtalk" | "wecom" => value === "dingtalk" || value === "wecom";
const PROVIDERS: OfficeProvider[] = ["dingtalk", "wecom"];

/** Office setup has its own lifecycle; changing the message connection does not clear it. */
export function useImOffice(selectedProvider: string | null, client: ImOfficeClient | null) {
  const [states, setStates] = useState<Partial<Record<OfficeProvider, OfficeIntegrationState>>>({});
  const [errors, setErrors] = useState<Partial<Record<OfficeProvider, string>>>({});
  const [busyProvider, setBusyProvider] = useState<OfficeProvider | null>(null);
  const sequences = useRef<Record<OfficeProvider, number>>({ feishu: 0, dingtalk: 0, wecom: 0 });
  const reading = useRef(new Set<OfficeProvider>());
  const mutating = useRef(new Set<OfficeProvider>());
  const accept = useCallback((state: OfficeIntegrationState) => setStates((current) => ({ ...current, [state.provider]: state })), []);
  const selectedState = isOfficeProvider(selectedProvider) ? states[selectedProvider] : undefined;
  const pollWhileOpen = selectedState?.status === "installing" || selectedState?.status === "authorizing" || selectedState?.status === "checking"
    || Boolean(selectedState?.status === "needsAuthorization" && (selectedState.authorizationUrl || selectedState.qrCodeDataUrl));
  const pollInterval = pollWhileOpen ? 2_000 : selectedState?.status === "ready" || selectedState?.status === "partial" ? 5_000 : 0;

  useEffect(() => {
    if (!client) return;
    let disposed = false;
    for (const provider of PROVIDERS) {
      const sequence = sequences.current[provider];
      reading.current.add(provider);
      void client.getState(provider).then((state) => { if (!disposed && sequence === sequences.current[provider]) accept(state); }).catch(() => undefined).finally(() => reading.current.delete(provider));
    }
    return () => { disposed = true; };
  }, [accept, client]);

  useEffect(() => {
    if (!isOfficeProvider(selectedProvider)) return;
    if (!client) return;
    let disposed = false;
    const provider = selectedProvider;
    const poll = async () => {
      if (disposed || reading.current.has(provider) || mutating.current.has(provider)) return;
      reading.current.add(provider);
      const sequence = sequences.current[provider];
      try {
        const state = await client.getState(provider);
        if (!disposed && sequence === sequences.current[provider]) accept(state);
      } catch {
        // A temporary status read failure keeps the last known stage available.
      } finally { reading.current.delete(provider); }
    };
    void poll();
    const timer = pollInterval ? window.setInterval(() => void poll(), pollInterval) : undefined;
    return () => { disposed = true; if (timer) window.clearInterval(timer); };
  }, [selectedProvider, accept, pollInterval, client]);

  const run = useCallback(async (provider: OfficeProvider, action: "start" | "cancel" | "disable", options?: OfficeIntegrationStartOptions) => {
    if (mutating.current.has(provider)) return;
    mutating.current.add(provider);
    const sequence = ++sequences.current[provider];
    setBusyProvider(provider);
    setErrors((current) => ({ ...current, [provider]: "" }));
    try {
      if (!client) throw new Error("officeUnavailable");
      const state = await (action === "start" && options ? client.start(provider, options) : client[action](provider));
      if (sequence === sequences.current[provider]) accept(state);
    } catch (error) {
      const detail = imConnectionErrorMessage(error) || "officeFailed";
      if (sequence === sequences.current[provider]) setErrors((current) => ({ ...current, [provider]: detail }));
    } finally {
      mutating.current.delete(provider);
      if (sequence === sequences.current[provider]) setBusyProvider((current) => current === provider ? null : current);
    }
  }, [accept, client]);

  return { states, errors, busyProvider, run };
}
