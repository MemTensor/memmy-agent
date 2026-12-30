import { useEffect, useLayoutEffect, useState } from "react";
import type { DesktopMemoryStartupState } from "@memmy/desktop-interface";
import { useTranslation } from "../../i18n/use-translation.js";
import { usePanelVisible } from "./panel-visibility.js";

const visiblePages = new Set<symbol>();
const longWaitMs = 300_000;

export function useMemoryStartup(active = true) {
  const { t } = useTranslation();
  const foreground = usePanelVisible();
  const visible = foreground && active;
  const bridge = typeof window !== "undefined" && window.memmy?.watchMemoryStartup ? window.memmy : null;
  const [state, setState] = useState<DesktopMemoryStartupState | null | undefined>(undefined);
  const [, refreshClock] = useState(0);

  useLayoutEffect(() => {
    if (!bridge) return;
    const page = Symbol();
    if (visible) visiblePages.add(page);
    let current = true;
    let receivedEvent = false;
    const unsubscribe = bridge.onMemoryStartup(next => {
      receivedEvent = true;
      setState(next);
    });
    void bridge.watchMemoryStartup(visiblePages.size > 0).then(snapshot => {
      if (current && !receivedEvent) setState(snapshot);
    }).catch(() => { if (current && !receivedEvent) setState(null); });
    return () => {
      current = false;
      unsubscribe();
      visiblePages.delete(page);
      if (!visiblePages.size) void bridge.watchMemoryStartup(false).catch(() => undefined);
    };
  }, [bridge, visible]);

  const deadline = state?.status === "waiting" && !state.confirmed ? state.startedAt + longWaitMs + 1 : null;
  useEffect(() => {
    if (deadline === null || deadline <= Date.now()) return;
    const timer = window.setTimeout(() => refreshClock(n => n + 1), deadline - Date.now());
    return () => window.clearTimeout(timer);
  }, [deadline]);

  const failed = state?.status === "failed";
  const phase = state?.status === "waiting" ? state.phase : "starting";
  let message: string;
  if (failed) {
    message = state.code === "credential_rejected" ? t("memory.startup.credentialRejected") : state.error;
  } else {
    message = t(deadline !== null && deadline <= Date.now() ? "memory.startup.longWait" : `memory.startup.${phase}`);
  }
  return {
    managed: Boolean(bridge && state),
    blocked: Boolean(bridge && state !== null && state?.status !== "ready"),
    failed,
    message
  };
}
