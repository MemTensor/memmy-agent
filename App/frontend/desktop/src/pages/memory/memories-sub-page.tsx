import { isUnsupportedPanelRoute, readMemoryPanelDetail } from "../../api/memory-runtime-client.js";
import { usePanelReadGuard, usePanelVisible, usePanelVisibilityLifecycle } from "./panel-visibility.js";
import { canPreservePanelResult } from "./panel-view-status.js";
import { usePanelViewStatus } from "./panel-view-status.js";
import { usePanelLoad } from "./use-panel-load.js";
import { usePanelPoll } from "./use-panel-poll.js";
import { useAppState } from "../../state/app-state.js";
import { useCreditRefresh } from "../../app/use-credit-refresh.js";
import { MemoryCreditsPausedNotice } from "../credits-status-notice.js";
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import type { GetMemoryOutput, MemoryProcessingRecord, PanelItemsInput, PanelItemsOutput } from "@memmy/local-api-contracts";
import type { MemoryRuntimeClient } from "../../api/memory-runtime-client.js";
import { formatUserDateTime } from "../../lib/user-time-zone.js";
import {
  buildMemoryUiDeletedEvent,
  buildMemoryUiDetailOpenedEvent,
  buildMemoryUiFilterLayer,
  buildMemoryUiPanelRefreshedEvent,
  buildMemoryUiSearchSubmittedEvent
} from "../../analytics/memory-ui-analytics.js";
import { useAnalytics } from "../../analytics/use-analytics.js";
import { ApiRequestError } from "../../api/http.js";
import { ERROR_NOTICE_KEYS } from "../../i18n/error-notice-messages.js";
import type { MessageKey } from "../../i18n/messages.js";
import { useTranslation } from "../../i18n/use-translation.js";
import { AlertTriangle, BrainCircuit, CheckCircle2, ChevronRight, Loader2, RefreshCw, Search, Settings2, Sparkles, X } from "./memory-prototype-icons.js";
import {
  MEMORY_SOURCE_AGENT_EXCLUSIONS,
  MemoryAgentFilter,
  OTHER_MEMORY_SOURCE_AGENT
} from "./memory-agent-filter.js";
import { MemoryDrawerDeleteAction } from "./memory-delete-action.js";
import { MemoryAgentSourceTag } from "./memory-agent-source-tag.js";
import { MemoryMarkdown } from "./memory-markdown.js";
import { ObservedMemoryDetail, observationDisplayMetadata } from "./observed-memory-detail.js";
import { toMemoryDetailErrorMessage } from "./memory-detail-error.js";
import { cleanMemoryBody, cleanMemoryText, displayMemoryTitle, drawerEyebrow, independentGeneratedTitle, isMemorySummaryWaiting, memoryDisplaySource, showsGeneratedSummaryRow, waitingPrimaryText } from "./memory-display.js";
import {
  clearMemoryPanelCache,
  memoryPanelCacheKey,
  readMemoryPanelCacheFirst,
  writeMemoryPanelCaches
} from "./memory-panel-cache.js";
import { MemoryPagination, normalizePage } from "./memory-pagination.js";
import type { MemoryReferenceOpenRequest } from "./memory-reference-tags.js";
import { MemoryRefreshButton } from "./memory-refresh-button.js";
import { MemoryStateBox } from "./memory-state-box.js";
import { type RemoteData, toErrorMessage } from "./remote-state.js";

type MemoryDetailOutput = GetMemoryOutput;
type DetailState = RemoteData<MemoryDetailOutput> | null;
const RAW_MEMORY_LAYER = "L1";
const MEMORY_PROCESSING_STATUS_LABELS = {
  summary: "memory.memories.processing.summary",
  index: "memory.memories.processing.index",
  reflection: "memory.memories.processing.reflection",
  failed: "memory.memories.processing.failed"
} as const;
type MemoryProcessingStatus = keyof typeof MEMORY_PROCESSING_STATUS_LABELS;
const MEMORIES_CACHE_SECTION = "memories";
const IMPORT_PROCESSING_SUMMARY_LABELS: Record<string, MemoryProcessingStatus> = {
  "\u6458\u8981\u6392\u961F\u4E2D": "summary",
  "\u6458\u8981\u6574\u7406\u4E2D": "summary",
  "\u5EFA\u7ACB\u7D22\u5F15\u4E2D": "index",
  "\u7D22\u5F15\u5EFA\u7ACB\u4E2D": "index",
  "\u53CD\u601D\u751F\u6210\u4E2D": "reflection"
};
const PROCESSING_REFRESH_INTERVAL_MS = 2_000;

export interface MemoriesSubPageProps {
  client: MemoryRuntimeClient | null;
  openRequest?: MemoryReferenceOpenRequest;
  onOpenSettings?: () => void;
  onOpenHistorySource?: (historyId: string) => Promise<void>;
}

type RetryProcessing = (id: string, hadSettings: boolean) => void | Promise<void>;
type ProcessingRetryFeedback =
  | { memoryId: string; status: "running" }
  | { memoryId: string; status: "succeeded" }
  | { memoryId: string; status: "error"; reason: MessageKey; keepSettings?: boolean }
  | null;

export interface MemorySearchFilters {
  query?: string;
  sourceAgent?: string;
  page?: number;
}

export function buildPanelItemsInput(filters: MemorySearchFilters): PanelItemsInput {
  const input: PanelItemsInput = { layer: RAW_MEMORY_LAYER, page: normalizePage(filters.page) };
  const query = filters.query?.trim();

  if (query) {
    input.q = query;
  }
  if (filters.sourceAgent === OTHER_MEMORY_SOURCE_AGENT) {
    input.excludedSourceAgents = MEMORY_SOURCE_AGENT_EXCLUSIONS;
  } else if (filters.sourceAgent) {
    input.sourceAgent = filters.sourceAgent;
  }

  return input;
}

export function loadMemoriesData(client: MemoryRuntimeClient, input: PanelItemsInput, signal?: AbortSignal): Promise<PanelItemsOutput> {
  return signal ? client.listPanelItems(input, signal) : client.listPanelItems(input);
}

export function loadMemoryDetail(client: MemoryRuntimeClient, item: PanelItemsOutput["items"][number]): Promise<MemoryDetailOutput> {
  return readMemoryPanelDetail(client,item.id);
}

function memoriesCacheKeys(query: string, sourceAgent: string, page: number): string[] {
  return [
    memoryPanelCacheKey(MEMORIES_CACHE_SECTION, query.trim(), sourceAgent, normalizePage(page))
  ];
}

export function MemoriesSubPage(props: MemoriesSubPageProps) {
  const canRead = usePanelReadGuard(props.client);
  const visible = usePanelVisible();
  const { t } = useTranslation();
  const { track } = useAnalytics();
  const { state: appState } = useAppState();
  const readHealth = useCallback((signal: AbortSignal) => props.client!.health(signal), [props.client, appState.account.userId]);
  const health = useCreditRefresh(readHealth, visible && !!props.client, appState.account.userId);
  const memoriesFilterLayer = (sourceAgent = "") => buildMemoryUiFilterLayer("L1", sourceAgent || undefined);
  const [query, setQuery] = useState("");
  const [sourceAgent, setSourceAgent] = useState("");
  const [page, setPage] = useState(1);
  const [state, setState] = useState<RemoteData<PanelItemsOutput>>({ status: "loading" });
  const [detail, setDetail] = useState<DetailState>(null);
  const [selectedMemoryId, setSelectedMemoryId] = useState<string | null>(null);
  const [retryFeedback, setRetryFeedback] = useState<ProcessingRetryFeedback>(null);
  const requestIdRef = useRef(0);
  const requestAbortRef = useRef<AbortController | null>(null);
  const submitSearch = usePanelLoad({ query, identity: [props.client, sourceAgent, page, t], load: () => refresh(),
    invalidate: () => { requestIdRef.current++; requestAbortRef.current?.abort(); } });
  usePanelPoll(Boolean(props.client) && !props.client?.checkPanelView, () => refresh(page, sourceAgent, { useCache: false }));
  const detailRequestIdRef = useRef(0);
  const detailAbortRef = useRef<AbortController | null>(null);
  useEffect(() => () => {
    detailRequestIdRef.current++;
    detailAbortRef.current?.abort();
  }, [props.client]);
  usePanelVisibilityLifecycle(props.client, () => {
    detailRequestIdRef.current++;
    detailAbortRef.current?.abort();
    setDetail(null);
  }, () => { if (selectedMemoryId) openDetailById(selectedMemoryId, false); });
  const retryRequestIdRef = useRef(0);
  const retryResetTimerRef = useRef<number | null>(null);
  useEffect(() => {
    retryRequestIdRef.current++;
    setRetryFeedback(null);
    if (retryResetTimerRef.current !== null) window.clearTimeout(retryResetTimerRef.current);
    retryResetTimerRef.current = null;
  }, [props.client, visible]);

  const viewStatus=usePanelViewStatus(props.client,"L1",()=>{requestIdRef.current++; requestAbortRef.current?.abort(); detailRequestIdRef.current++; detailAbortRef.current?.abort(); setDetail(null); setSelectedMemoryId(null); setState({status:"loading"});},()=>refresh());
  function refresh(nextPage = page, nextSourceAgent = sourceAgent, options: { useCache?: boolean; preserve?:boolean } = {}): Promise<PanelItemsOutput | undefined> {
    if (!canRead()) return Promise.resolve(undefined);
    if (!props.client) {
      const message = t("memory.clientNotReady");
      setState({ status: "error", message });
      return Promise.reject(new Error(message));
    }

    const normalizedPage = normalizePage(nextPage);
    requestAbortRef.current?.abort();
    const controller = new AbortController();
    requestAbortRef.current = controller;
    const requestId = ++requestIdRef.current;
    const cacheKeys = memoriesCacheKeys(query, nextSourceAgent, normalizedPage);
    const useCache = options.useCache ?? true;
    const cached = useCache && !props.client.resetPanelView ? readMemoryPanelCacheFirst<PanelItemsOutput>(cacheKeys) : null;
    if (cached) {
      setState({ status: "ready", data: cached });
    } else {
      setState((current) => current.status === "ready" ? current : { status: "loading" });
    }

    return loadMemoriesData(props.client, buildPanelItemsInput({ query, sourceAgent: nextSourceAgent, page: normalizedPage }), controller.signal)
      .then((data) => {
        if (requestId !== requestIdRef.current) {
          return undefined;
        }
        if (!props.client?.resetPanelView) writeMemoryPanelCaches(cacheKeys, data);
        viewStatus.clear();
        setState({ status: "ready", data });
        if (data.page !== normalizedPage) {
          setPage(data.page);
        }
        return data;
      })
      .catch((error) => {
        if (requestId !== requestIdRef.current) {
          return undefined;
        }
        setState(current => options.preserve && canPreservePanelResult(error) && current.status === "ready" ? current : { status: "error", message: toErrorMessage(error) });
        throw error;
      });
  }

  function changeQuery(value: string) {
    detailRequestIdRef.current += 1;
    detailAbortRef.current?.abort();
    setQuery(value);
    setDetail(null);
    setSelectedMemoryId(null);
    setPage(1);
  }

  function runSearch() {
    detailRequestIdRef.current += 1;
    detailAbortRef.current?.abort();
    setDetail(null);
    setSelectedMemoryId(null);
    setPage(1);
    void submitSearch(() => refresh(1), [props.client, sourceAgent, 1, t])
      .then((data) => {
        if (!data) {
          return;
        }
        track(buildMemoryUiSearchSubmittedEvent({
          subPage: "memories",
          filterLayer: memoriesFilterLayer(sourceAgent),
          resultCount: data.total
        }));
      })
      .catch(() => undefined);
  }

  function changeSourceAgent(value: string) {
    detailRequestIdRef.current += 1;
    detailAbortRef.current?.abort();
    setSourceAgent(value);
    setDetail(null);
    setSelectedMemoryId(null);
    setPage(1);
  }

  function changePage(nextPage: number) {
    const normalizedPage = normalizePage(nextPage);
    if (normalizedPage === page) {
      return;
    }

    detailRequestIdRef.current += 1;
    detailAbortRef.current?.abort();
    setDetail(null);
    setSelectedMemoryId(null);
    setPage(normalizedPage);
  }

  function openDetailById(id: string, trackOpen = true) {
    const requestId = ++detailRequestIdRef.current;
    detailAbortRef.current?.abort();
    const controller = new AbortController();
    detailAbortRef.current = controller;
    setSelectedMemoryId(id);
    if (!canRead()) {
      setDetail(null);
      return;
    }
    if (trackOpen) track(buildMemoryUiDetailOpenedEvent({
      subPage: "memories",
      filterLayer: memoriesFilterLayer(sourceAgent)
    }));

    if (!props.client) {
      setDetail({ status: "error", message: t("memory.clientNotReady") });
      return;
    }

    setDetail({ status: "loading" });
    void readMemoryPanelDetail(props.client,id,controller.signal)
      .then((data) => {
        if (requestId === detailRequestIdRef.current && canRead() && !controller.signal.aborted) {
          setDetail({ status: "ready", data });
        }
      })
      .catch((error) => {
        if (requestId === detailRequestIdRef.current && canRead() && !controller.signal.aborted) {
          setDetail({ status: "error", message: toMemoryDetailErrorMessage(error, t("memory.detailUnavailable")) });
        }
      });
  }

  function openDetail(item: PanelItemsOutput["items"][number]) {
    openDetailById(item.id);
  }

  async function deleteMemoryDetail(id: string) {
    if (!props.client) {
      throw new Error(t("memory.clientNotReady"));
    }

    await props.client.deleteMemory(id);
    track(buildMemoryUiDeletedEvent({
      subPage: "memories",
      filterLayer: memoriesFilterLayer(sourceAgent)
    }));
    detailRequestIdRef.current += 1;
    detailAbortRef.current?.abort();
    clearMemoryPanelCache();
    setDetail(null);
    setSelectedMemoryId(null);
    void viewStatus.reloadCurrent().catch(() => undefined);
  }

  function updateOpenDetailProcessing(memoryId: string, processing: MemoryProcessingRecord) {
    setDetail((current) => current?.status === "ready" && current.data.item.id === memoryId
      ? {
          status: "ready",
          data: {
            ...current.data,
            item: { ...current.data.item, processing }
          }
        }
      : current);
  }

  async function retryMemoryProcessing(memoryId: string, hadSettings: boolean) {
    if (!canRead()) return;
    const client = props.client;
    if (!client) {
      setRetryFeedback({
        memoryId,
        status: "error",
        reason: "memory.memories.processing.unavailable"
      });
      return;
    }
    const requestId = ++retryRequestIdRef.current;
    if (retryResetTimerRef.current !== null) {
      window.clearTimeout(retryResetTimerRef.current);
      retryResetTimerRef.current = null;
    }
    const reportFailure = (reason: MessageKey) => {
      if (requestId !== retryRequestIdRef.current || !canRead()) return;
      // An accepted retry temporarily sets retryAction to "retry". A missing
      // status or a timeout tells us nothing new about the model configuration.
      const keepSettings = hadSettings && (reason === "memory.memories.processing.missing" ||
        reason === "memory.memories.processing.retryTimeout");
      setRetryFeedback({ memoryId, status: "error", reason, keepSettings });
      clearMemoryPanelCache();
      void viewStatus.reloadCurrent().catch(() => undefined);
      void readMemoryPanelDetail(client, memoryId).then((data) => {
        if (requestId !== retryRequestIdRef.current) return;
        setDetail((current) => current?.status === "ready" && current.data.item.id === memoryId
          ? { status: "ready", data }
          : current);
      }).catch(() => undefined);
    };

    setRetryFeedback({ memoryId, status: "running" });
    try {
      const retry = await client.retryMemoryProcessing(memoryId);
      if (requestId !== retryRequestIdRef.current || !canRead()) return;
      updateOpenDetailProcessing(memoryId, retry.processing);
      const deadline = Date.now() + 10 * 60_000;
      while (Date.now() < deadline) {
        if (requestId !== retryRequestIdRef.current || !canRead()) return;
        const status = await client.getMemoryProcessingStatus([memoryId]);
        if (requestId !== retryRequestIdRef.current || !canRead()) return;
        const processing = status.items.find((item) => item.memoryId === memoryId);
        if (!processing) return reportFailure("memory.memories.processing.missing");
        updateOpenDetailProcessing(memoryId, processing);
        if (processing.state === "failed") {
          return reportFailure(processingFailureReason(processing));
        }
        if (processing.state === "ready" || processing.state === "ready_text_only") {
          clearMemoryPanelCache();
          const [detailData] = await Promise.all([
            readMemoryPanelDetail(client, memoryId),
            viewStatus.reloadCurrent()
          ]);
          if (requestId !== retryRequestIdRef.current || !canRead()) return;
          setDetail((current) => current?.status === "ready" && current.data.item.id === memoryId
            ? { status: "ready", data: detailData }
            : current);
          setRetryFeedback({ memoryId, status: "succeeded" });
          retryResetTimerRef.current = window.setTimeout(() => {
            if (requestId === retryRequestIdRef.current) setRetryFeedback(null);
            retryResetTimerRef.current = null;
          }, 5_000);
          return;
        }
        await waitForProcessingPoll();
      }
      reportFailure("memory.memories.processing.retryTimeout");
    } catch (error) {
      reportFailure(processingRetryErrorKey(error));
    }
  }

  useEffect(() => () => {
    retryRequestIdRef.current += 1;
    if (retryResetTimerRef.current !== null) window.clearTimeout(retryResetTimerRef.current);
  }, []);

  useEffect(() => {
    if (props.openRequest) {
      openDetailById(props.openRequest.id);
    }

  }, [props.openRequest?.requestId]);

  const processingIds = state.status === "ready" ? state.data.items.filter((item) => {
    const processing = item.processing;
    return processing && processing.state !== "ready" && processing.state !== "ready_text_only"
      && (processing.state !== "failed" || processing.autoRetryScheduled);
  }).map((item) => item.id) : [];
  usePanelPoll(Boolean(props.client) && processingIds.length > 0, async () => {
    const generation = requestIdRef.current;
    const result = await props.client!.getMemoryProcessingStatus(processingIds);
    if (generation !== requestIdRef.current) return;
    const byId = new Map(result.items.map((item) => [item.memoryId, item]));
    setState((current) => current.status !== "ready" ? current : { status: "ready", data: {
      ...current.data, items: current.data.items.map((item) => byId.has(item.id) ? { ...item, processing: byId.get(item.id)! } : item)
    } });
  }, PROCESSING_REFRESH_INTERVAL_MS);

  const openItem = detail?.status === "ready" ? detail.data.item : undefined;
  const openProcessing = openItem?.processing;
  const openProcessingActive = Boolean(openProcessing && openProcessing.state !== "ready" && openProcessing.state !== "ready_text_only"
    && (openProcessing.state !== "failed" || openProcessing.autoRetryScheduled));
  const pendingObservation = Boolean(openItem?.kind === "observed_activity" && observationDisplayMetadata(openItem).state === "pending"
    && openProcessing?.state !== "failed");
  usePanelPoll(Boolean(props.client) && (openProcessingActive || pendingObservation), async () => {
    const requestId = detailRequestIdRef.current;
    const data = await readMemoryPanelDetail(props.client!,openItem!.id);
    if (requestId === detailRequestIdRef.current) setDetail({ status: "ready", data });
  }, PROCESSING_REFRESH_INTERVAL_MS);

  // A failed drawer can be retried elsewhere. Check its small processing record,
  // then reload the full detail only when that record actually changes.
  usePanelPoll(Boolean(props.client) && openProcessing?.state === "failed", async () => {
    const requestId = detailRequestIdRef.current;
    const result = await props.client!.getMemoryProcessingStatus([openItem!.id]);
    if (requestId !== detailRequestIdRef.current) return;
    const updated = result.items.find((record) => record.memoryId === openItem!.id);
    if (!updated || JSON.stringify(updated) === JSON.stringify(openProcessing)) return;
    const data = await readMemoryPanelDetail(props.client!,openItem!.id);
    if (requestId === detailRequestIdRef.current) setDetail({ status: "ready", data });
  }, 5_000);

  useEffect(() => {
    if (!props.client || state.status !== "ready" || detail?.status !== "ready") return;
    const current = detail.data.item;
    const processing = current.processing;
    // Active processing has its own fast poll. A finished/failed drawer still
    // follows newer revisions seen by the normal list refresh (for example a
    // changed History source or a retry started elsewhere).
    if (processing && processing.state !== "ready" && processing.state !== "ready_text_only" && processing.state !== "failed") return;
    const listed = state.data.items.find((item) => item.id === current.id);
    if (!listed) return;
    const newer = listed.version > current.version || Date.parse(listed.updatedAt) > Date.parse(current.updatedAt)
      || (Date.parse(listed.processing?.updatedAt ?? "") || 0) > (Date.parse(processing?.updatedAt ?? "") || 0);
    if (!newer) return;
    const requestId = detailRequestIdRef.current;
    let active = true;
    void readMemoryPanelDetail(props.client,current.id).then((data) => {
      if (active && requestId === detailRequestIdRef.current) setDetail({ status: "ready", data });
    }).catch(() => undefined);
    return () => { active = false; };
  }, [props.client, state, detail]);

  return (
    <MemoriesSubPageView
      notice={health.data?.creditPaused ? <MemoryCreditsPausedNotice /> : undefined}
      state={state.status === "ready" ? { ...state, detail } : state}
      detail={detail}
      query={query}
      sourceAgent={sourceAgent}
      onQueryChange={changeQuery}
      onSourceAgentChange={changeSourceAgent}
      onSearch={runSearch}
      onPageChange={changePage}
      onRefresh={async () => {
        health.refresh();
        props.client?.refreshPanelView?.("L1");
        const data = await refresh(page, sourceAgent, { useCache: false, preserve: true });
        if (data) {
          track(buildMemoryUiPanelRefreshedEvent({
            subPage: "memories",
            filterLayer: memoriesFilterLayer(sourceAgent),
            resultCount: data.total
          }));
        }
      }}
      onOpenDetail={openDetail}
      onDeleteDetail={deleteMemoryDetail}
      onRetryProcessing={retryMemoryProcessing}
      onOpenSettings={props.onOpenSettings}
      onOpenHistorySource={props.onOpenHistorySource}
      onOpenSourceMemory={openDetailById}
      retryFeedback={retryFeedback}
      onCloseDetail={() => {
        detailRequestIdRef.current += 1;
        detailAbortRef.current?.abort();
        setDetail(null);
        setSelectedMemoryId(null);
      }}
      selectedMemoryId={selectedMemoryId}
    />
  );
}

export interface MemoriesSubPageViewProps {
  notice?: ReactNode;
  state: RemoteData<PanelItemsOutput> | ({ status: "ready"; data: PanelItemsOutput; detail: DetailState });
  detail?: DetailState;
  query: string;
  sourceAgent: string;
  onQueryChange: (value: string) => void;
  onSourceAgentChange: (value: string) => void;
  onSearch: () => void;
  onPageChange: (page: number) => void;
  onRefresh: () => void | Promise<void>;
  onOpenDetail: (item: PanelItemsOutput["items"][number]) => void;
  onDeleteDetail: (id: string) => Promise<void>;
  onRetryProcessing?: RetryProcessing;
  onOpenSettings?: () => void;
  onOpenHistorySource?: (historyId: string) => Promise<void>;
  onOpenSourceMemory?: (memoryId: string) => void;
  retryFeedback?: ProcessingRetryFeedback;
  onCloseDetail: () => void;
  selectedMemoryId?: string | null;
}

export function MemoriesSubPageView(props: MemoriesSubPageViewProps) {
  const { t } = useTranslation();

  return (
    <section className="memory-panel">
      <div className="memory-panel__header">
        <div className="memory-panel__header-main">
          <h3 className="memory-panel__title">
            <BrainCircuit size={18} className="text-text-ink/60" />
            {t("memory.memories.title")}
          </h3>
          <p className="memory-panel__subtitle">{t("memory.memories.description")}</p>
        </div>
        <MemoryRefreshButton onClick={props.onRefresh} />
      </div>
      {props.notice}
      <div className="memory-toolbar">
        <div className="memory-source-search-control">
          <label className="memory-search">
            <Search size={15} className="memory-search__icon" />
            <input
              type="search"
              value={props.query}
              placeholder={t("memory.memories.searchPlaceholder")}
              onChange={(event) => props.onQueryChange(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter") {
                  props.onSearch();
                }
              }}
              className="memory-search__input"
            />
          </label>
          <MemoryAgentFilter
            id="memory-l1-agent-filter"
            label={t("memory.logs.agentFilter.label")}
            value={props.sourceAgent}
            onValueChange={props.onSourceAgentChange}
            allLabel={t("memory.logs.agentFilter.all")}
            otherLabel={t("memory.logs.agentFilter.other")}
          />
        </div>
      </div>
      <MemoryListState props={props} />
      <MemoryDetailPanel
        detail={props.detail ?? ("detail" in props.state ? props.state.detail : null)}
        onClose={props.onCloseDetail}
        onDelete={props.onDeleteDetail}
        onRetryProcessing={props.onRetryProcessing}
        onOpenSettings={props.onOpenSettings}
        onOpenHistorySource={props.onOpenHistorySource}
        onOpenSourceMemory={props.onOpenSourceMemory}
        retryFeedback={props.retryFeedback ?? null}
      />
    </section>
  );
}

function MemoryListState(input: { props: MemoriesSubPageViewProps }) {
  const { t } = useTranslation();
  const props = input.props;

  if (props.state.status === "loading") {
    return <MemoryStateBox message={t("memory.memories.loading")} />;
  }

  if (props.state.status === "error") {
    return <MemoryStateBox message={props.state.message} tone="error" />;
  }

  const visibleItems = props.state.data.items.filter((item) => item.kind !== "span");

  return (
    <>
      <div className="memory-list">
        {visibleItems.length === 0 && <MemoryStateBox message={t("memory.memories.empty")} />}
        {visibleItems.map((item) => {
          const selected = props.selectedMemoryId === item.id || ("detail" in props.state && props.state.detail?.status === "ready" && props.state.detail.data.item.id === item.id);
          const skippedObservation = item.kind === "observed_activity" && item.metadata?.observationStatus === "skipped";
          const processingStatus = memoryProcessingStatus(item);
          const waiting = isMemorySummaryWaiting(item.processing);
          const primaryText = waiting ? waitingPrimaryText(item) : displayMemoryTitle(item);
          const summaryText = skippedObservation
            ? cleanMemoryText(typeof item.metadata?.observationSkipReason === "string" ? item.metadata.observationSkipReason : item.summary)
            : !waiting && showsGeneratedSummaryRow(item, waiting)
              ? cleanMemoryText(item.summary)
              : "";
          return (
            <div
              key={item.id}
              role="button"
              tabIndex={0}
              aria-selected={selected}
              onClick={() => props.onOpenDetail(item)}
              onKeyDown={(event) => {
                if (event.key === "Enter" || event.key === " ") {
                  event.preventDefault();
                  props.onOpenDetail(item);
                }
              }}
              className={`memory-card${selected ? " memory-card--selected" : ""}`}
            >
              <div className="memory-card__body">
                <div className="memory-card__title">{primaryText}</div>
                {summaryText ? <div className="memory-card__summary">{summaryText}</div> : null}
                <div className="memory-card__meta">
                  <MemoryAgentSourceTag sourceAgent={memoryDisplaySource(item)} label={t("memory.memories.source")} />
                  {item.kind === "observed_activity" && <span className="memory-pill">{t("memory.memories.observedActivity")}</span>}
                  {skippedObservation && <span className="memory-pill">{t("memory.memories.observationSkipped")}</span>}
                  <span>{formatDateTime(item.createdAt)}</span>
                  {item.kind !== "observed_activity" && formatMemoryScore(item.metrics) && <span className="memory-card__score">{formatMemoryScore(item.metrics)}</span>}
                  {processingStatus && (
                    <span className={`memory-pill memory-pill--processing${processingStatus === "failed" ? " memory-pill--failed" : ""}`}>
                      {t(item.kind === "observed_activity" && item.processing?.errorCode === "summary_model_unconfigured"
                        && item.metadata?.observationStatus !== "processed" && item.metadata?.observationStatus !== "skipped"
                        ? "memory.memories.observationWaitingForModel" : MEMORY_PROCESSING_STATUS_LABELS[processingStatus])}
                    </span>
                  )}
                  {item.metrics?.reflectionDone && (
                    <span className="memory-pill memory-pill--reflection-done">
                      <Sparkles size={12} />
                      {t("memory.memories.reflection")}
                    </span>
                  )}
                </div>
              </div>
              <div className="memory-card__tail">
                <ChevronRight size={16} />
              </div>
            </div>
          );
        })}
      </div>
      <MemoryPagination data={props.state.data} onPageChange={props.onPageChange} />
    </>
  );
}

/**
 * Renders the detail panel.
 *
 * @param props.detail The detail remote state.
 * @param props.onClose The close callback.
 * @returns The detail panel node.
 */
function MemoryDetailPanel(props: {
  detail: DetailState;
  onClose: () => void;
  onDelete: (id: string) => Promise<void>;
  onRetryProcessing?: RetryProcessing;
  onOpenSettings?: () => void;
  onOpenHistorySource?: (historyId: string) => Promise<void>;
  onOpenSourceMemory?: (memoryId: string) => void;
  retryFeedback: ProcessingRetryFeedback;
}) {
  const { t } = useTranslation();

  if (!props.detail) {
    return null;
  }

  const readyDetail = props.detail.status === "ready" ? props.detail.data : null;
  const eyebrow = readyDetail ? drawerEyebrow(readyDetail.item) : t("memory.memories.detailTitle");
  const waiting = readyDetail ? isMemorySummaryWaiting(readyDetail.item.processing) : false;
  const drawerTitle = readyDetail && (!waiting || readyDetail.item.kind === "observed_activity") && readyDetail.item.kind !== "span"
    ? independentGeneratedTitle(readyDetail.item.kind === "observed_activity"
      ? { ...readyDetail.item, generatedTitle: readyDetail.item.generatedTitle ?? readyDetail.item.title }
      : readyDetail.item)
    : undefined;

  return (
    <div className="memory-drawer-backdrop" onClick={props.onClose}>
      <button type="button" className="memory-drawer-backdrop__close" tabIndex={-1} aria-hidden="true" onClick={(e) => {
        e.stopPropagation();
        props.onClose();
      }} />
      <aside className="memory-drawer memory-drawer--entry" role="dialog" aria-modal="true" aria-labelledby={drawerTitle ? "memory-detail-heading" : "memory-detail-title"} onClick={(e) => e.stopPropagation()}>
        <header className="memory-drawer__header">
          <div>
            <div className="memory-drawer__identity">
              <span id="memory-detail-title" className="memory-drawer__eyebrow">{eyebrow}</span>
            </div>
            {drawerTitle ? <h4 id="memory-detail-heading" className="memory-drawer__title">{drawerTitle}</h4> : null}
          </div>
          <button type="button" className="memory-drawer__close" onClick={props.onClose} aria-label={t("common.close")}>
            <X size={16} />
          </button>
        </header>
        <div className="memory-drawer__body">
          {props.detail.status === "loading" && <MemoryStateBox message={t("memory.memories.detailLoading")} />}
          {props.detail.status === "error" && <MemoryStateBox message={props.detail.message} tone="error" />}
          {props.detail.status === "ready" && (
            <MemoryDetailBody
              detail={props.detail.data}
              onRetryProcessing={props.onRetryProcessing}
              onOpenSettings={props.onOpenSettings}
              onOpenHistorySource={props.onOpenHistorySource}
              onOpenSourceMemory={props.onOpenSourceMemory}
              retryFeedback={props.retryFeedback}
            />
          )}
        </div>
        {readyDetail && <MemoryDrawerDeleteAction onDelete={() => props.onDelete(readyDetail.item.id)} />}
      </aside>
    </div>
  );
}

/**
 * Renders the memory detail body.
 *
 * @param props.detail The detail data.
 * @returns The detail body node.
 */
function MemoryDetailBody(props: {
  detail: MemoryDetailOutput;
  onRetryProcessing?: RetryProcessing;
  onOpenSettings?: () => void;
  onOpenHistorySource?: (historyId: string) => Promise<void>;
  onOpenSourceMemory?: (memoryId: string) => void;
  retryFeedback: ProcessingRetryFeedback;
}) {
  const { t } = useTranslation();
  const detail = props.detail;
  const item = detail.item;
  const traceDetail = readTraceDetail(detail);
  const summaryText = displayMemorySummaryText(item.summary, t, item.processing);

  if (item.kind === "observed_activity") {
    return <ObservedMemoryDetail
      key={item.id}
      item={item}
      onOpenHistorySource={props.onOpenHistorySource}
      onOpenSourceMemory={props.onOpenSourceMemory}
      processingNotice={<MemoryProcessingFailureCard item={item} onRetryProcessing={props.onRetryProcessing} onOpenSettings={props.onOpenSettings} retryFeedback={props.retryFeedback} />}
    />;
  }

  if (item.kind === "span") {
    const span = recordValue(recordValue(recordValue(item.metadata.properties).internal_info).span);
    const relatedSteps = readSpanRelatedSteps(detail);
    return (
      <>
        <section className="memory-detail-card">
          <h5 className="memory-detail-card__label">{t("memory.memories.spanGoal")}</h5>
          <div className="memory-detail-text">{stringValue(span.span_goal)}</div>
        </section>
        <section className="memory-detail-card">
          <h5 className="memory-detail-card__label">{t("memory.memories.summary")}</h5>
          <div className="memory-detail-text">{summaryText}</div>
        </section>
        <section className="memory-detail-card">
          <h5 className="memory-detail-card__label">{t("memory.memories.relatedSteps")}</h5>
          <div className="memory-turn">
            {relatedSteps.toolCalls.map((call, index) => (
              <TraceTurnEventBlock
                key={call.id ?? `${call.name}:${index}`}
                event={{ kind: "tool", key: `tool:${call.id ?? call.name}:${index}`, call, index: relatedSteps.toolCallStart + index + 1 }}
              />
            ))}
          </div>
        </section>
      </>
    );
  }

  if (traceDetail) {
    return (
      <TraceMemoryDetail
        item={item}
        detail={traceDetail}
        onRetryProcessing={props.onRetryProcessing}
        onOpenSettings={props.onOpenSettings}
        retryFeedback={props.retryFeedback}
      />
    );
  }

  return (
    <>
      <MemoryProcessingFailureCard
        item={item}
        onRetryProcessing={props.onRetryProcessing}
        onOpenSettings={props.onOpenSettings}
        retryFeedback={props.retryFeedback}
      />
      <section className="memory-detail-card">
        <h5 className="memory-detail-card__label">{t("memory.memories.meta")}</h5>
        <dl className="memory-detail-grid">
          <dt>{t("memory.memories.source")}</dt>
          <dd><MemoryAgentSourceTag sourceAgent={memoryDisplaySource(item)} label={t("memory.memories.source")} /></dd>
          <dt>{t("memory.memories.createdAt")}</dt>
          <dd>{formatDateTime(item.createdAt)}</dd>
          <dt>{t("memory.memories.updatedAt")}</dt>
          <dd>{formatDateTime(item.updatedAt)}</dd>
        </dl>
      </section>

      {summaryText && (
        <section className="memory-detail-card">
          <h5 className="memory-detail-card__label">{t("memory.memories.summary")}</h5>
          <div className="memory-detail-text">{summaryText}</div>
        </section>
      )}

      <section className="memory-detail-card">
        <h5 className="memory-detail-card__label">{t("memory.memories.body")}</h5>
        <div className="memory-detail-text">{cleanMemoryBody(item.body) || "-"}</div>
      </section>
    </>
  );
}

function MemoryProcessingFailureCard(props: {
  item: MemoryDetailOutput["item"];
  onRetryProcessing?: RetryProcessing;
  onOpenSettings?: () => void;
  retryFeedback: ProcessingRetryFeedback;
}) {
  const { t } = useTranslation();
  const processing = props.item.processing;
  const feedback = props.retryFeedback?.memoryId === props.item.id ? props.retryFeedback : null;
  const retryError = feedback?.status === "error" ? feedback : null;
  const callUncertain = processing?.errorCode === "CREDIT_CALL_UNCERTAIN";
  const settingsRequired = processing?.retryAction === "open_settings" && processing.state !== "ready" && processing.state !== "ready_text_only";
  // Background processing keeps its normal progress indicator, even when a
  // previous attempt failed. Only an explicit manual retry needs this feedback.
  const retryInProgress = feedback?.status === "running";
  const quotaExhausted = processing?.errorCode === "quota_exhausted" ||
    processing?.errorCode === "40308" || processing?.errorCode === "40309";
  if (
    processing?.state !== "failed" &&
    !retryInProgress &&
    !settingsRequired &&
    feedback?.status !== "succeeded" &&
    feedback?.status !== "error"
  ) {
    return null;
  }

  const succeeded = feedback?.status === "succeeded";
  const showActions = !retryInProgress && !succeeded && !callUncertain;
  const showSettings = showActions && (settingsRequired || quotaExhausted || retryError?.keepSettings) && props.onOpenSettings;
  const showRetry = showActions && props.onRetryProcessing && processing?.retryAction !== "none" &&
    (processing?.state === "failed" || retryError);
  const title = succeeded
    ? t("memory.memories.processing.retrySucceeded")
    : retryInProgress
      ? t("memory.memories.processing.retrying")
      : settingsRequired && processing?.state !== "failed" && !retryError
        ? t("memory.memories.processing.needsSettings")
        : t(ERROR_NOTICE_KEYS.memory.failed);
  const reason = retryError?.reason ?? (processing ? processingFailureReason(processing) : null);
  return (
    <section
      className={`memory-processing-notice${succeeded ? " memory-processing-notice--success" : retryInProgress ? " memory-processing-notice--progress" : ""}`}
      role={succeeded || retryInProgress ? "status" : "alert"}
    >
      <div className="memory-processing-notice__copy">
        {succeeded
          ? <CheckCircle2 size={16} aria-hidden="true" />
          : retryInProgress
            ? <Loader2 size={16} className="memory-spin" aria-hidden="true" />
            : <AlertTriangle size={16} aria-hidden="true" />}
        <h5>{title}</h5>
        {!succeeded && !retryInProgress && reason && <p>{t(reason)}</p>}
      </div>
      {(showSettings || showRetry) && (
        <div className="memory-processing-failure__actions">
          {showSettings && (
            <button type="button" className="memory-processing-action" onClick={props.onOpenSettings}>
              <Settings2 size={14} />
              {t("memory.memories.processing.openSettings")}
            </button>
          )}
          {showRetry && (
            <button
              type="button"
              className="memory-processing-action memory-processing-action--primary"
              onClick={() => void props.onRetryProcessing?.(props.item.id, Boolean(showSettings))}
            >
              <RefreshCw size={14} />
              {t("memory.memories.processing.retry")}
            </button>
          )}
        </div>
      )}
    </section>
  );
}

// Provider messages can contain request bodies and error codes. Only render localized copy.
function processingFailureReason(processing: MemoryProcessingRecord): MessageKey {
  switch (processing.errorCode) {
    case "CREDIT_CALL_UNCERTAIN": return "memory.memories.processing.creditsUncertain";
    case "CREDIT_BALANCE_RESERVED": return "agent.error.creditsReserved";
    case "PAUSED_CREDIT":
    case "CREDIT_INSUFFICIENT": return "memory.memories.processing.insufficientCredits";
    case "40308":
    case "40309":
    case "quota_exhausted": return "agent.error.quotaExceeded";
    case "summary_model_unconfigured": return "memory.memories.processing.summaryModelMissing";
    case "model_configuration":
      // Older workers reported a missing summary model under the generic configuration code.
      return /^(?:摘要模型未配置|(?:source )?summary model is not configured)$/i.test(processing.errorMessage?.trim() ?? "")
        ? "memory.memories.processing.summaryModelMissing" : "memory.memories.processing.checkModel";
    case "authentication_required":
    case "permission_denied": return "memory.memories.processing.checkModel";
    case "model_input_too_long": return "memory.memories.processing.tooLong";
    case "embedding_failed": return "memory.memories.processing.indexFailed";
  }
  // Older records sometimes provide only a message.
  const message = processing.errorMessage ?? "";
  if (/积分不足|CREDIT_INSUFFICIENT/i.test(message)) return "memory.memories.processing.insufficientCredits";
  if (/超时|timed? ?out|ETIMEDOUT/i.test(message)) return "memory.memories.processing.timeout";
  if (processing.retryAction === "open_settings") return "memory.memories.processing.checkModel";
  return processing.retryAction === "none" ? "memory.memories.processing.cannotProcess" : "memory.memories.processing.tryLater";
}

export function processingRetryErrorKey(error: unknown): MessageKey {
  if (!(error instanceof ApiRequestError)) return "memory.memories.processing.retryFailed";
  if (error.status === 503 && (error.code === "memory_layer_unavailable" ||
    error.code === "memory_starting" || error.code === "memory_upgrading")) {
    return "memory.memories.processing.unavailable";
  }
  if (error.status === 400 && error.code === "invalid_argument" &&
    error.message.startsWith("memory has no asynchronous processing state:")) {
    return "memory.memories.processing.missing";
  }
  if (error.status === 404) {
    // Older services can return an empty 404, passed through or wrapped by the local API.
    const unrecognized = error.code === "internal" && error.message === "memory layer returned an unrecognized error response";
    return error.code === null || unrecognized || isUnsupportedPanelRoute(error)
      ? "memory.memories.processing.retryEndpointUnavailable"
      : "memory.memories.processing.missing";
  }
  return "memory.memories.processing.retryFailed";
}

interface TraceDetail {
  capturedAt?: string | number;
  value?: number;
  alpha?: number;
  priority?: number;
  rHuman?: number;
  reflection?: string;
  summary?: string;
  agentThinking?: string;
  userQuery?: string;
  finalResponse?: string;
  toolCalls: TraceToolCall[];
  steps: TraceStep[];
}

interface TraceStep {
  id?: string;
  stepIndex?: number;
  role?: string;
  summary?: string;
  capturedAt?: string | number;
  value?: number;
  alpha?: number;
  priority?: number;
  reflection?: string;
  toolCalls: TraceToolCall[];
}

interface SpanRelatedSteps {
  toolCallStart: number;
  toolCalls: TraceToolCall[];
}

interface TraceToolCall {
  id?: string;
  name: string;
  input?: unknown;
  output?: unknown;
  error?: string;
  success?: boolean;
  startedAt?: string | number;
  endedAt?: string | number;
  thinkingBefore?: string;
  assistantTextBefore?: string;
}

type TraceTurnEvent =
  | { kind: "user"; key: string; text: string }
  | { kind: "thinking"; key: string; text: string }
  | { kind: "tool"; key: string; call: TraceToolCall; index: number }
  | { kind: "assistant"; key: string; text: string };

/**
 * Renders the human-readable detail of an L1 memory.
 *
 * @param props.item The detail item.
 * @param props.detail The structured trace detail.
 * @returns The L1 detail node.
 */
function TraceMemoryDetail(props: {
  item: MemoryDetailOutput["item"];
  detail: TraceDetail;
  onRetryProcessing?: RetryProcessing;
  onOpenSettings?: () => void;
  retryFeedback: ProcessingRetryFeedback;
}) {
  const { t } = useTranslation();
  const detail = props.detail;
  const toolCalls = detail.toolCalls.length > 0
    ? detail.toolCalls
    : detail.steps.flatMap((step) => step.toolCalls);
  const turnEvents = buildTraceTurnEvents(detail, toolCalls);
  const hasTurnSteps = turnEvents.length > 0;
  const rawBody = !hasTurnSteps && props.item.body?.trim() ? props.item.body : undefined;
  // The read model owns summary validity and legacy field precedence. Raw trace
  // metadata may still contain a placeholder or an older copy of the summary.
  const summaryText = displayMemorySummaryText(props.item.summary, t, props.item.processing);

  return (
    <>
      <MemoryProcessingFailureCard
        item={props.item}
        onRetryProcessing={props.onRetryProcessing}
        onOpenSettings={props.onOpenSettings}
        retryFeedback={props.retryFeedback}
      />
      <section className="memory-detail-card memory-detail-card--meta">
        <h5 className="memory-detail-card__label">{t("memory.memories.traceMeta")}</h5>
        <div className="memory-detail-metrics">
          <MemoryMetric
            label={t("memory.memories.source")}
            value={<MemoryAgentSourceTag sourceAgent={memoryDisplaySource(props.item)} label={t("memory.memories.source")} />}
          />
          <MemoryMetric label={t("memory.memories.meta.time")} value={formatTraceTime(detail.capturedAt ?? props.item.createdAt)} />
          <MemoryMetric label={t("memory.memories.meta.value")} value={formatDecimal(detail.value)} />
          <MemoryMetric label={t("memory.memories.meta.alpha")} value={formatDecimal(detail.alpha)} />
          <MemoryMetric label={t("memory.memories.meta.priority")} value={formatDecimal(detail.priority)} />
          <MemoryMetric label={t("memory.memories.meta.rHuman")} value={formatDecimal(detail.rHuman)} />
        </div>
      </section>

      <section className="memory-detail-card">
        <h5 className="memory-detail-card__label">{t("memory.memories.summaryForRetrieval")}</h5>
        <div className="memory-detail-text">{summaryText || "-"}</div>
      </section>

      <section className="memory-detail-card">
        <h5 className="memory-detail-card__label">{t(rawBody ? "memory.memories.body" : "memory.memories.turnSteps")}</h5>
        {hasTurnSteps ? (
          <div className="memory-turn">
            {turnEvents.map((event) => <TraceTurnEventBlock key={event.key} event={event} />)}
          </div>
        ) : rawBody ? (
          <div className="memory-detail-text memory-detail-raw-body">{rawBody}</div>
        ) : (
          <MemoryStateBox message={t("memory.memories.noTurnSteps")} />
        )}
      </section>
    </>
  );
}

function TraceTurnEventBlock(props: { event: TraceTurnEvent }) {
  const { t } = useTranslation();
  const event = props.event;

  if (event.kind === "tool") {
    return (
      <MemoryTurnBlock label={t("memory.memories.toolCalls")} tone="tool">
        <div className="memory-tool-list">
          <MemoryToolCallCard call={event.call} index={event.index} />
        </div>
      </MemoryTurnBlock>
    );
  }

  const label = event.kind === "user"
    ? t("memory.memories.userQuery")
    : event.kind === "thinking"
      ? t("memory.memories.agentThinking")
      : t("memory.memories.agentFinal");

  return (
    <MemoryTurnBlock label={label} tone={event.kind}>
      <MemoryMarkdown text={event.text} literalHtml />
    </MemoryTurnBlock>
  );
}

function buildTraceTurnEvents(detail: TraceDetail, toolCalls: TraceToolCall[]): TraceTurnEvent[] {
  const events: TraceTurnEvent[] = [];
  const userText = detail.userQuery?.trim();
  if (userText) {
    events.push({ kind: "user", key: "user", text: userText });
  }

  const hasToolThinking = toolCalls.some((call) => Boolean(call.thinkingBefore?.trim()));
  let remainingThinking = normalizeTurnThinking(detail.agentThinking ?? "");
  if (!hasToolThinking && remainingThinking) {
    events.push({ kind: "thinking", key: "thinking:summary", text: remainingThinking });
    remainingThinking = "";
  }

  let lastThinkingBefore = "";
  let lastAssistantBefore = "";
  for (const [index, call] of toolCalls.entries()) {
    const thinkingBefore = normalizeTurnThinking(call.thinkingBefore ?? "");
    if (thinkingBefore && thinkingBefore !== lastThinkingBefore) {
      events.push({ kind: "thinking", key: `thinking:tool:${call.id ?? index}`, text: thinkingBefore });
      remainingThinking = removeFirstTurnThinking(remainingThinking, thinkingBefore);
      lastThinkingBefore = thinkingBefore;
    } else if (!thinkingBefore) {
      lastThinkingBefore = "";
    }

    const assistantBefore = call.assistantTextBefore?.trim() ?? "";
    if (assistantBefore && assistantBefore !== lastAssistantBefore) {
      events.push({ kind: "assistant", key: `assistant:tool:${call.id ?? index}`, text: assistantBefore });
      lastAssistantBefore = assistantBefore;
    } else if (!assistantBefore) {
      lastAssistantBefore = "";
    }

    events.push({ kind: "tool", key: `tool:${call.id ?? call.name}:${index}`, call, index: index + 1 });
  }

  remainingThinking = normalizeTurnThinking(remainingThinking);
  if (remainingThinking) {
    events.push({ kind: "thinking", key: "thinking:remaining", text: remainingThinking });
  }

  const finalResponse = detail.finalResponse?.trim();
  if (finalResponse) {
    events.push({ kind: "assistant", key: "assistant:final", text: finalResponse });
  }

  return events;
}

function MemoryMetric(props: { label: string; value: ReactNode }) {
  return (
    <div className="memory-detail-metric">
      <div className="memory-detail-metric__label">{props.label}</div>
      <div className="memory-detail-metric__value">{props.value}</div>
    </div>
  );
}

function MemoryTurnBlock(props: { label: string; tone: "user" | "thinking" | "tool" | "assistant"; children: ReactNode }) {
  return (
    <section className={`memory-turn-block memory-turn-block--${props.tone}`}>
      <div className="memory-turn-block__label">{props.label}</div>
      <div className="memory-turn-block__body">{props.children}</div>
    </section>
  );
}

function MemoryToolCallCard(props: { call: TraceToolCall; index: number }) {
  const { t } = useTranslation();
  const input = formatToolPayload(props.call.input);
  const output = formatToolPayload(props.call.output);
  const error = props.call.error?.trim();
  const duration = formatToolDuration(props.call.startedAt, props.call.endedAt);
  const successLabel = error || props.call.success === false ? t("memory.memories.toolFailed") : t("memory.memories.toolOk");

  return (
    <div className={`memory-tool-card${error || props.call.success === false ? " memory-tool-card--error" : ""}`}>
      <div className="memory-tool-card__header">
        <span className="memory-tool-card__index">#{props.index}</span>
        <span className="memory-tool-card__name">{props.call.name}</span>
        <span className="memory-tool-card__status">{successLabel}</span>
        {duration && <span className="memory-tool-card__duration">{duration}</span>}
      </div>
      {input && <MemoryToolPayload label={t("memory.memories.toolInput")} value={input} />}
      {output && <MemoryToolPayload label={t("memory.memories.toolOutput")} value={output} />}
      {error && <MemoryToolPayload label={t("memory.memories.toolError")} value={error} open />}
    </div>
  );
}

function MemoryToolPayload(props: { label: string; value: string; open?: boolean }) {
  return (
    <details className="memory-tool-section" open={props.open}>
      <summary>{props.label}</summary>
      <pre className="memory-tool-pre">{clipPayload(props.value)}</pre>
    </details>
  );
}

/**
 * Formats an ISO timestamp.
 *
 * @param value The ISO timestamp string.
 * @returns Local time text.
 */
function formatDateTime(value: string): string {
  return formatUserDateTime(value);
}

function formatMemoryScore(metrics: MemoryDetailOutput["item"]["metrics"] | undefined): string | null {
  if (!metrics?.reflectionDone || metrics.valuePending || metrics.alphaPending
    || metrics.value === undefined || metrics.alpha === undefined) return null;
  return `V ${metrics.value.toFixed(2)} · α ${metrics.alpha.toFixed(2)}`;
}

function memoryProcessingStatus(item: Pick<PanelItemsOutput["items"][number], "processing">): MemoryProcessingStatus | null {
  const state = item.processing?.state;
  if (state === "summary_pending" || state === "summarizing") return "summary";
  if (state === "embedding_pending" || state === "embedding") return "index";
  if (state === "failed") return "failed";
  return null;
}

function waitForProcessingPoll(): Promise<void> {
  return new Promise((resolve) => window.setTimeout(resolve, 500));
}

function displayMemorySummaryText(
  value: string | undefined | null,
  t: (key: MessageKey) => string,
  processing?: MemoryProcessingRecord
): string {
  if (isMemorySummaryWaiting(processing)) {
    return t(MEMORY_PROCESSING_STATUS_LABELS.summary);
  }
  const cleaned = cleanMemoryText(value);
  const processingStatus = importProcessingSummaryStatus(cleaned);
  return processingStatus ? t(MEMORY_PROCESSING_STATUS_LABELS[processingStatus]) : cleaned;
}

function importProcessingSummaryStatus(value: string | undefined | null): MemoryProcessingStatus | null {
  const first = value
    ?.split(/\r?\n/)
    .map((line) => line.replace(/^\s*#{1,6}\s+/, "").trim())
    .find(Boolean)
    ?.toLowerCase();

  return first ? IMPORT_PROCESSING_SUMMARY_LABELS[first] ?? null : null;
}

/**
 * Reads the trace-specific structure from the detail metadata.
 *
 * @param metadata The backend extension metadata.
 * @returns The trace detail, or null when it is not a trace.
 */
function readTraceDetail(detail: MemoryDetailOutput): TraceDetail | null {
  const metadata = detail.item.metadata;
  const raw = metadata.traceDetail;
  if (isRecord(raw)) {
    return {
      capturedAt: timeValue(raw.capturedAt),
      value: numberValue(raw.value),
      alpha: numberValue(raw.alpha),
      priority: numberValue(raw.priority),
      rHuman: numberValue(raw.rHuman),
      reflection: stringValue(raw.reflection),
      summary: stringValue(raw.summary),
      agentThinking: stringValue(firstDefined(raw.agentThinking, raw.agent_thinking, raw.reasoningSummary)),
      userQuery: stringValue(raw.userQuery),
      finalResponse: stringValue(raw.finalResponse),
      toolCalls: arrayValue(raw.toolCalls).map(readTraceToolCall).filter((call): call is TraceToolCall => Boolean(call)),
      steps: arrayValue(raw.steps).map(readTraceStep).filter((step): step is TraceStep => Boolean(step))
    };
  }

  const rawTurn = recordValue(detail.refs?.rawTurn);
  const properties = recordValue(metadata.properties);
  const internalInfo = recordValue(properties.internal_info);
  const trace = recordValue(internalInfo.trace);
  const itemTrace = recordValue(detail.item.trace);
  const hasTraceShape = detail.item.kind === "trace" || Object.keys(trace).length > 0 || Object.keys(itemTrace).length > 0 || Object.keys(rawTurn).length > 0;

  if (!hasTraceShape) return null;

  const rawTurnToolCalls = arrayValue(rawTurn.toolCalls).map(readTraceToolCall).filter((call): call is TraceToolCall => Boolean(call));
  const traceToolCalls = arrayValue(trace.tool_calls).map(readTraceToolCall).filter((call): call is TraceToolCall => Boolean(call));
  const toolCalls = rawTurnToolCalls.length > 0 ? rawTurnToolCalls : traceToolCalls;

  return {
    capturedAt: timeValue(rawTurn.createdAt) ?? timeValue(trace.ts) ?? detail.item.createdAt,
    value: numberValue(trace.value),
    alpha: numberValue(trace.alpha),
    priority: numberValue(trace.priority),
    rHuman: numberValue(trace.rHuman) ?? numberValue(trace.r_human),
    reflection: stringValue(trace.reflection),
    summary: stringValue(trace.summary) ?? detail.item.summary,
    agentThinking: stringValue(firstDefined(rawTurn.reasoningSummary, trace.agent_thinking, trace.agentThinking)),
    userQuery: stringValue(rawTurn.userText) ?? stringValue(trace.user_text) ?? stringValue(trace.userText),
    finalResponse: stringValue(rawTurn.assistantText) ?? stringValue(trace.agent_text) ?? stringValue(trace.agentText),
    toolCalls,
    steps: arrayValue(trace.steps).map(readTraceStep).filter((step): step is TraceStep => Boolean(step))
  };
}

function readSpanRelatedSteps(detail: MemoryDetailOutput): SpanRelatedSteps {
  const spanDetail = recordValue(detail.item.metadata.spanDetail);
  return {
    toolCallStart: numberValue(spanDetail.toolCallStart) as number,
    toolCalls: arrayValue(spanDetail.toolCalls).map(readTraceToolCall).filter((call): call is TraceToolCall => Boolean(call))
  };
}

function readTraceStep(value: unknown): TraceStep | null {
  if (!isRecord(value)) {
    return null;
  }

  return {
    id: stringValue(value.id),
    stepIndex: numberValue(value.stepIndex),
    role: stringValue(value.role),
    summary: stringValue(value.summary),
    capturedAt: timeValue(value.capturedAt),
    value: numberValue(value.value),
    alpha: numberValue(value.alpha),
    priority: numberValue(value.priority),
    reflection: stringValue(value.reflection),
    toolCalls: arrayValue(value.toolCalls ?? value.tool_calls).map(readTraceToolCall).filter((call): call is TraceToolCall => Boolean(call))
  };
}

function readTraceToolCall(value: unknown): TraceToolCall | null {
  if (!isRecord(value)) {
    return null;
  }

  const fn = recordValue(value.function);
  const input = firstDefined(value.input, value.args, value.arguments, fn.arguments);
  const output = firstDefined(value.output, value.result);

  return {
    id: stringValue(value.id),
    name: stringValue(value.name) || stringValue(fn.name) || "tool",
    input,
    output,
    error: stringValue(value.error),
    success: typeof value.success === "boolean" ? value.success : undefined,
    startedAt: timeValue(value.startedAt),
    endedAt: timeValue(value.endedAt),
    thinkingBefore: stringValue(firstDefined(value.thinkingBefore, value.thinking_before)),
    assistantTextBefore: stringValue(firstDefined(value.assistantTextBefore, value.assistant_text_before))
  };
}

function formatTraceTime(value: string | number | undefined): string {
  if (typeof value === "number") {
    const millis = value > 10_000_000_000 ? value : value * 1000;
    return formatDateTime(new Date(millis).toISOString());
  }

  return value ? formatDateTime(value) : "-";
}

function formatDecimal(value: number | undefined): string {
  return value === undefined ? "-" : value.toFixed(3);
}

function formatToolDuration(startedAt: string | number | undefined, endedAt: string | number | undefined): string {
  const start = timeToMillis(startedAt);
  const end = timeToMillis(endedAt);

  if (start === undefined || end === undefined || end < start) {
    return "";
  }

  return `${Math.round(end - start)} ms`;
}

function formatToolPayload(value: unknown): string {
  if (value === undefined || value === null) {
    return "";
  }

  if (typeof value === "string") {
    return value.trim();
  }

  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

function normalizeTurnThinking(value: string): string {
  return value.replace(/\n{3,}/g, "\n\n").trim();
}

function removeFirstTurnThinking(source: string, segment: string): string {
  const normalizedSource = normalizeTurnThinking(source);
  const normalizedSegment = normalizeTurnThinking(segment);
  if (!normalizedSource || !normalizedSegment) return normalizedSource;
  const index = normalizedSource.indexOf(normalizedSegment);
  if (index < 0) return normalizedSource;
  return normalizeTurnThinking([
    normalizedSource.slice(0, index),
    normalizedSource.slice(index + normalizedSegment.length)
  ].filter(Boolean).join("\n\n"));
}

function clipPayload(value: string, maxLength = 6000): string {
  return value.length > maxLength ? `${value.slice(0, maxLength)}\n...` : value;
}

function timeToMillis(value: string | number | undefined): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) {
    return value > 10_000_000_000 ? value : value * 1000;
  }

  if (typeof value === "string") {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : undefined;
  }

  return undefined;
}

function firstDefined(...values: unknown[]): unknown {
  return values.find((value) => value !== undefined && value !== null);
}

function recordValue(value: unknown): Record<string, unknown> {
  return isRecord(value) ? value : {};
}

function arrayValue(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function numberValue(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function timeValue(value: unknown): string | number | undefined {
  if (typeof value === "string" && value.trim()) {
    return value;
  }

  if (typeof value === "number" && Number.isFinite(value)) {
    return value;
  }

  return undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
