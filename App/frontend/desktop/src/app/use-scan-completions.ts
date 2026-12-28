import { useEffect, useRef } from "react";
import { agentSourceScanExecutionKey } from "@memmy/local-api-contracts";
import { trackAgentSourceScanOutcome } from "../analytics/memory-ui-analytics.js";
import { clearMemoryPanelCache } from "../pages/memory/memory-panel-cache.js";
import { formatScanCompletedError } from "../pages/agent-source-scan-error.js";
import type { useTranslation } from "../i18n/use-translation.js";
import { failedConversationSources } from "../state/skill-sync-issues.js";
import type { AgentSourcesState } from "../state/app-reducer.js";
import { appActions, AGENT_SOURCE_SCAN_COMPLETION_FEEDBACK_MS, type AppAction } from "../state/app-actions.js";

/** Side effects are driven only by completions already accepted by the reducer. */
export function useScanCompletions(enabled: boolean, state: AgentSourcesState,
  dispatch: (action: AppAction) => void, translate: ReturnType<typeof useTranslation>["t"]) {
  const handled = useRef(new Set<string>());
  const timers = useRef(new Map<string, ReturnType<typeof setTimeout>>());
  useEffect(() => {
    return () => { for (const timer of timers.current.values()) clearTimeout(timer); timers.current.clear(); };
  }, []);
  useEffect(() => {
    if (!enabled) return;
    for (const completion of state.recentScanCompletions) {
      const key = agentSourceScanExecutionKey(completion);
      // Re-arm expiry after an effect replay without repeating completion effects.
      if (!timers.current.has(key)) timers.current.set(key, setTimeout(() => {
        timers.current.delete(key);
        dispatch(appActions.agentSourceScanCompletionExpired(completion.jobId, completion.attemptId));
        if (handled.current.size > 100) handled.current.delete(handled.current.values().next().value!);
      }, AGENT_SOURCE_SCAN_COMPLETION_FEEDBACK_MS));
      if (handled.current.has(key)) continue;
      handled.current.add(key);
      trackAgentSourceScanOutcome({ ...completion, succeeded: completion.succeeded ?? true });
      clearMemoryPanelCache();
      const stamp = state.scanStamp;
      const current = !stamp?.jobId || agentSourceScanExecutionKey({ ...stamp, jobId: stamp.jobId }) === key;
      if (current && failedConversationSources(completion).size) {
        const error = completion.results ? formatScanCompletedError(completion.results, state.items, translate) : null;
        dispatch(appActions.agentSourcesFailed(error ?? translate("memory.scanFailed")));
      }
      // A list already in flight may predate this scan. The app owns its
      // replacement, timeout and retry even after the user leaves this page.
      dispatch(appActions.agentSourcesRefreshRequested());
    }
  }, [enabled, state.recentScanCompletions, state.items, state.scanStamp, dispatch, translate]);
}
