import { useCallback, useEffect, useRef } from "react";
import type { AgentSourceClient } from "../api/agent-source-client.js";
import { useMemoryStartup } from "../pages/memory/use-memory-startup.js";
import { appActions } from "../state/app-actions.js";
import { useAppState } from "../state/app-state.js";

const TIMEOUT_MS = 10_000;
const RETRY_MS = 5_000;

/** One cancellable read per resource. A client ignoring abort cannot publish a late result. */
function backgroundRead(name: string, read: (signal: AbortSignal) => Promise<boolean>, onError?: () => void) {
  let pending: AbortController | undefined;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;

  function run() {
    if (stopped || pending || retry) return;
    const started = Date.now();
    const controller = new AbortController();
    pending = controller;
    const finish = (success: boolean, failedRequest = false) => {
      if (stopped || pending !== controller) return;
      clearTimeout(timeout);
      pending = undefined;
      if (success) return;
      if (failedRequest) onError?.();
      console.warn("[Memory] background read deferred", {
        name, elapsedMs: Date.now() - started, timeout: controller.signal.aborted
      });
      retry = setTimeout(() => {
        retry = undefined;
        run();
      }, RETRY_MS);
    };
    timeout = setTimeout(() => {
      controller.abort();
      finish(false, true);
    }, TIMEOUT_MS);
    void read(controller.signal).then(finish, () => finish(false, true));
  }

  run();
  return {
    run,
    stop() {
      stopped = true;
      clearTimeout(retry);
      clearTimeout(timeout);
      pending?.abort();
    }
  };
}

/** The only ordinary list reader. A local addition or scan invalidates its revision. */
export function useAgentSourceListSync(client: Pick<AgentSourceClient, "listSources"> | null) {
  const { state, dispatch } = useAppState();
  const { scanStateSyncRequired, scanStateSyncGeneration, sourcesStatus, sourcesRevision } = state.agentSources;
  useEffect(() => {
    if (!client || scanStateSyncRequired || sourcesStatus === "ready") return;
    const list = backgroundRead("sources", async signal => {
      const items = await client.listSources({ signal, requireMemory: true });
      if (!signal.aborted) {
        dispatch(appActions.agentSourcesLoaded(items, { generation: scanStateSyncGeneration, revision: sourcesRevision }));
      }
      return true;
    });
    return list.stop;
  }, [client, dispatch, scanStateSyncRequired, scanStateSyncGeneration, sourcesStatus, sourcesRevision]);
}

/** Remains mounted on Home. Restart and clear have their own version-gated reconciler. */
export function useAgentSourceSync(client: AgentSourceClient | null) {
  const { state, dispatch } = useAppState();
  const startup = useMemoryStartup(false);
  const sources = state.agentSources;
  const latest = useRef(sources);
  latest.current = sources;
  const scanRead = useRef<ReturnType<typeof backgroundRead> | null>(null);
  const ready = state.startup.status === "ready" && !startup.blocked;
  useAgentSourceListSync(ready ? client : null);
  const enabled = ready && !sources.scanStateSyncRequired;
  const { scanStateSyncGeneration } = sources;

  useEffect(() => {
    if (!enabled || !client) return;
    let startedWith = latest.current;
    const scan = backgroundRead("scan-status", async signal => {
      const before = latest.current;
      startedWith = before;
      const status = await client.getScanStatus({ signal });
      const current = latest.current;
      if (signal.aborted || current.scanStateSyncGeneration !== scanStateSyncGeneration) return true;
      // A progress event may have won the race, including on older unversioned services.
      if (before.scanStamp !== current.scanStamp && (!status.version || status.unavailable)) return true;
      dispatch(appActions.backgroundScanStatus(status, scanStateSyncGeneration, before.scanRequestGeneration ?? 0));
      return !status.unavailable;
    }, () => {
      // A timeout and a subsequent rejection share the same finish guard.
      if (startedWith.scanStamp !== latest.current.scanStamp) return;
      dispatch(appActions.backgroundScanStatus(null, scanStateSyncGeneration, startedWith.scanRequestGeneration ?? 0));
    });
    scanRead.current = scan;
    return () => {
      scanRead.current = null;
      scan.stop();
    };
  }, [client, dispatch, enabled, scanStateSyncGeneration]);

  return useCallback((event: "connected" | "heartbeat") => {
    const current = latest.current;
    if (event === "connected" || current.isScanning || current.scanUnavailable || current.scanProgress || current.scanControl) {
      scanRead.current?.run();
    }
  }, []);
}
