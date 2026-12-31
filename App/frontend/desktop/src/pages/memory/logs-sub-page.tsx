import { usePanelVisible } from "./panel-visibility.js";
import { usePanelReadGuard } from "./panel-visibility.js";
import {usePanelLoad} from "./use-panel-load.js";
import {isUnsupportedPanelRoute} from "../../api/memory-runtime-client.js";
import { useEffect, useMemo, useRef, useState } from "react";
import type {
  MemoryApiLog, MemoryApiLogsOutput, MemoryApiLogToolName, PanelLogDetailOutput,
  JointRecallRanking, ProjectRecallCandidate, ProjectRecallReference, ProjectRecallScope
} from "@memmy/local-api-contracts";
import { JointRecallRankingSchema, ProjectRecallCandidateSchema, ProjectRecallReferenceSchema } from "@memmy/local-api-contracts";
import ReactMarkdown, { type Components } from "react-markdown";
import remarkBreaks from "remark-breaks";
import remarkGfm from "remark-gfm";
import { ApiRequestError } from "../../api/http.js";
import { PRODUCT_TOUR_MEMORY_LOGS_LIST_ANCHOR } from "../../app/product-tour-layout.js";
import {
  buildLogsFilterLayer,
  buildMemoryUiDetailOpenedEvent,
  buildMemoryUiPanelRefreshedEvent
} from "../../analytics/memory-ui-analytics.js";
import { useAnalytics } from "../../analytics/use-analytics.js";
import { MEMORY_ADD_STATUS_SUMMARIES, type MessageKey, type MessageValues } from "../../i18n/messages.js";
import type { MemoryRuntimeClient } from "../../api/memory-runtime-client.js";
import { projectRecallKinds, type ProjectRecallDetail } from "../../api/project-memory-reader.js";
import { formatUserDateTime } from "../../lib/user-time-zone.js";
import { useTranslation } from "../../i18n/use-translation.js";
import {
  MEMORY_SOURCE_AGENT_EXCLUSIONS,
  MemoryAgentFilter,
  OTHER_MEMORY_SOURCE_AGENT
} from "./memory-agent-filter.js";
import { MemoryAgentSourceTag } from "./memory-agent-source-tag.js";
import { ScrollText, Search } from "./memory-prototype-icons.js";
import {
  memoryPanelCacheKey,
  memoryPanelLatestCacheKey,
  readMemoryPanelCacheFirst,
  writeMemoryPanelCaches
} from "./memory-panel-cache.js";
import { MemoryPagination, type MemoryPageInfo, normalizePage } from "./memory-pagination.js";
import { MemoryRefreshButton } from "./memory-refresh-button.js";
import { projectRecallKey, useProjectRecallDetails } from "./project-recall-list.js";
import { type RemoteData, toErrorMessage } from "./remote-state.js";

const VISIBLE_TOOLS: MemoryApiLogToolName[] = ["memory_add", "memory_search"];
const LOGS_PAGE_SIZE = 20;
const CANDIDATE_PAGE_SIZE = 20;
const LOGS_CACHE_SECTION = "logs";
const ADD_STATUS_SUMMARIES = new Set<string>(MEMORY_ADD_STATUS_SUMMARIES);
const LOG_MARKDOWN_COMPONENTS: Components = {
  a: ({ children }) => <>{children}</>,
  img: ({ alt }) => <>{alt ?? ""}</>
};
export const OTHER_LOG_SOURCE_AGENT = OTHER_MEMORY_SOURCE_AGENT;

type Translate = (key: MessageKey, values?: MessageValues) => string;

export interface LogsSubPageProps {
  client: MemoryRuntimeClient | null;
}

export async function loadLogsData(
  client: MemoryRuntimeClient,
  page = 1,
  tool: "" | MemoryApiLogToolName = "",
  sourceAgent = "",
  query = "",
  signal?: AbortSignal
): Promise<MemoryApiLogsOutput> {
  const normalizedPage = normalizePage(page);
  const sourceAgentFilter = sourceAgent === OTHER_LOG_SOURCE_AGENT
    ? { excludedSourceAgents: MEMORY_SOURCE_AGENT_EXCLUSIONS }
    : sourceAgent
      ? { sourceAgent }
      : {};
  try {
    if(client.listPanelLogs) {
      try {return await client.listPanelLogs({tools:tool?[tool]:VISIBLE_TOOLS,...sourceAgentFilter,limit:LOGS_PAGE_SIZE,offset:(normalizedPage-1)*LOGS_PAGE_SIZE,q:query||undefined},signal);}
      catch(error) {if(!isUnsupportedPanelRoute(error))throw error;}
    }
    return await client.listMemoryLogs({
      tools: tool ? [tool] : VISIBLE_TOOLS,
      ...sourceAgentFilter,
      limit: LOGS_PAGE_SIZE,
      offset: (normalizedPage - 1) * LOGS_PAGE_SIZE
    }, signal);
  } catch (error) {
    if (isMissingLogsRoute(error)) {
      return emptyLogsOutput((normalizedPage - 1) * LOGS_PAGE_SIZE);
    }
    throw error;
  }
}

function logsCacheKeys(page: number, tool: "" | MemoryApiLogToolName, sourceAgent: string): string[] {
  const exactKey = memoryPanelCacheKey(LOGS_CACHE_SECTION, tool, sourceAgent, normalizePage(page));
  return sourceAgent ? [exactKey] : [exactKey, memoryPanelLatestCacheKey(LOGS_CACHE_SECTION)];
}

export function LogsSubPage(props: LogsSubPageProps) {
  const canRead = usePanelReadGuard(props.client);
  const { t } = useTranslation();
  const { track } = useAnalytics();
  const [tool, setTool] = useState<"" | MemoryApiLogToolName>("");
  const [sourceAgent, setSourceAgent] = useState("");
  const [page, setPage] = useState(1);
  const [state, setState] = useState<RemoteData<MemoryApiLogsOutput>>({ status: "loading" });
  const generation=useRef(0);
  const requestAbort = useRef<AbortController | null>(null);
  const [query,setQuery]=useState("");
  const logsFilterLayer = () => buildLogsFilterLayer(tool, sourceAgent);

  function refresh(nextPage = page, nextTool = tool, nextSourceAgent = sourceAgent, options: { useCache?: boolean } = {}): Promise<MemoryApiLogsOutput | undefined> {
    if (!canRead()) return Promise.resolve(undefined);
    if (!props.client) {
      const message = t("memory.clientNotReady");
      setState({ status: "error", message });
      return Promise.reject(new Error(message));
    }

    requestAbort.current?.abort();
    const controller = new AbortController(); requestAbort.current = controller;
    const requestId=++generation.current;
    const cacheKeys = logsCacheKeys(nextPage, nextTool, nextSourceAgent);
    const cached = (options.useCache ?? true) && !props.client.resetPanelView ? readMemoryPanelCacheFirst<MemoryApiLogsOutput>(cacheKeys) : null;
    setState((current) => cached ? { status: "ready", data: cached } : current.status === "ready" ? current : { status: "loading" });
    return loadLogsData(props.client, nextPage, nextTool, nextSourceAgent,query,controller.signal)
      .then((data) => {
        if(requestId!==generation.current)return undefined;
        if(!props.client?.resetPanelView)writeMemoryPanelCaches(cacheKeys, data);
        setState({ status: "ready", data });
        return data;
      })
      .catch((error) => {
        if(requestId!==generation.current)return undefined;
        setState({ status: "error", message: toErrorMessage(error) });
        throw error;
      });
  }

  usePanelLoad({query,identity:[props.client,page,sourceAgent,tool,t],load:()=>refresh(),invalidate:()=>{generation.current++;requestAbort.current?.abort();}});
  useEffect(()=>{
    const invalidate=()=>{generation.current++;requestAbort.current?.abort();setState({status:"loading"});void refresh().catch(()=>undefined);};
    window.addEventListener("memmy-panel-invalidated",invalidate);
    return()=>window.removeEventListener("memmy-panel-invalidated",invalidate);
  },[props.client]);

  return (
    <LogsSubPageView
      state={state}
      client={props.client}
      onQueryChange={value=>{setQuery(value);setPage(1);}}
      tool={tool}
      sourceAgent={sourceAgent}
      onToolChange={(nextTool) => {
        setTool(nextTool);
        setPage(1);
      }}
      onSourceAgentChange={(nextSourceAgent) => {
        setSourceAgent(nextSourceAgent);
        setPage(1);
      }}
      onPageChange={(nextPage) => setPage(normalizePage(nextPage))}
      onRefresh={async () => {
        const data = await refresh(page, tool, sourceAgent, { useCache: false });
        if (data) {
          track(buildMemoryUiPanelRefreshedEvent({
            subPage: "logs",
            filterLayer: logsFilterLayer(),
            resultCount: data.total
          }));
        }
      }}
      onOpenDetail={() => {
        track(buildMemoryUiDetailOpenedEvent({
          subPage: "logs",
          filterLayer: logsFilterLayer()
        }));
      }}
    />
  );
}

export interface LogsSubPageViewProps {
  client?:MemoryRuntimeClient|null;
  onQueryChange?:(value:string)=>void;
  state: RemoteData<MemoryApiLogsOutput>;
  tool: "" | MemoryApiLogToolName;
  sourceAgent: string;
  onToolChange: (tool: "" | MemoryApiLogToolName) => void;
  onSourceAgentChange: (sourceAgent: string) => void;
  onPageChange: (page: number) => void;
  onRefresh: () => void | Promise<void>;
  onOpenDetail: () => void;
}

export function LogsSubPageView(props: LogsSubPageViewProps) {
  const { t } = useTranslation();
  const [query, setQuery] = useState("");
  const [expanded, setExpanded] = useState<Set<number>>(new Set());
  const logs = props.state.status === "ready" ? props.state.data.logs : [];
  const filteredLogs = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return logs.filter((log) => {
      if (!needle || log.detailAvailable) {
        return true;
      }
      return `${log.toolName} ${log.inputJson} ${log.outputJson}`.toLowerCase().includes(needle);
    });
  }, [logs, query]);
  const pagination = props.state.status === "ready"
    ? logsPageInfo(props.state.data, query.trim() && !logs.some(log => log.detailAvailable) ? filteredLogs.length : undefined)
    : null;

  const toggleExpanded = (id: number) => {
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(id)) {
        next.delete(id);
      } else {
        next.add(id);
        props.onOpenDetail();
      }
      return next;
    });
  };

  const renderLogCard = (log: (typeof filteredLogs)[number]) => {
    const input = parseJson(log.inputJson);
    const output = parseJson(log.outputJson);
    const isExpanded = expanded.has(log.id);
    const summary = buildSummary(log, input, output, t);
    const historical = asRecord(output).projectCall === true && asRecord(output).historical === true;
    return (
      <article key={log.id} className={`memory-log-card${isExpanded ? " memory-log-card--expanded" : ""}`}>
        <button
          type="button"
          onClick={() => toggleExpanded(log.id)}
          className="memory-log-card__button"
        >
          <span className={`memory-log-tool ${logToolClass(log.toolName)}`}>
            {log.toolName}
          </span>
          <span className={`memory-log-card__summary${summary.tail ? " memory-log-card__summary--with-tail" : ""}`}>{summary.text}</span>
          {summary.tail && <span className="memory-log-card__summary-tail">{summary.tail}</span>}
          <span className="memory-log-card__meta">{historical ? "—" : formatDuration(log.durationMs)}</span>
          <span className="memory-log-card__meta">{historical ? t("memory.logs.project.history") : formatDate(log.calledAt)}</span>
          <span className="memory-log-card__action">{isExpanded ? t("memory.logs.collapse") : t("memory.logs.expand")}</span>
        </button>
        {isExpanded && (
          <div className="memory-log-card__details">
            <ExpandedLog key={log.id} client={props.client} log={log} />
          </div>
        )}
      </article>
    );
  };

  return (
    <section className="memory-panel">
      <div className="memory-panel__header memory-panel__header--single-line">
        <h3 className="memory-panel__title">
          <ScrollText size={18} className="text-text-ink/60" />
          {t("memory.logs.title")}
        </h3>
        <div className="memory-panel__header-actions">
          <MemoryRefreshButton onClick={props.onRefresh} />
        </div>
      </div>

      <div className="memory-toolbar">
        <div className="memory-source-search-control">
          <label className="memory-search">
            <Search size={15} className="memory-search__icon" />
            <input
              className="memory-search__input"
              value={query}
              onChange={(event) => {setQuery(event.target.value);props.onQueryChange?.(event.target.value);}}
              placeholder={t("memory.logs.searchPlaceholder")}
              type="search"
            />
          </label>
          <MemoryAgentFilter
            id="memory-log-agent-filter"
            label={t("memory.logs.agentFilter.label")}
            value={props.sourceAgent}
            onValueChange={props.onSourceAgentChange}
            allLabel={t("memory.logs.agentFilter.all")}
            otherLabel={t("memory.logs.agentFilter.other")}
          />
        </div>
        <div className="memory-log-filter-group">
          {[
            { value: "", label: "all" },
            { value: "memory_add", label: "memory_add" },
            { value: "memory_search", label: "memory_search" }
          ].map((item) => (
            <button
              key={item.value}
              type="button"
              aria-pressed={props.tool === item.value}
              onClick={() => props.onToolChange(item.value as "" | MemoryApiLogToolName)}
              className={`memory-log-filter${props.tool === item.value ? " memory-log-filter--active" : ""}`}
            >
              {item.label}
            </button>
          ))}
        </div>
      </div>

      {/* Keep the tour list anchor mounted even when empty/loading so step 1/5 can resolve layout. */}
      {props.state.status === "loading" && (
        <div data-tour-anchor={PRODUCT_TOUR_MEMORY_LOGS_LIST_ANCHOR}>
          <StateBox message={t("memory.logs.loading")} />
        </div>
      )}
      {props.state.status === "error" && (
        <div data-tour-anchor={PRODUCT_TOUR_MEMORY_LOGS_LIST_ANCHOR}>
          <StateBox message={props.state.message} tone="error" />
        </div>
      )}
      {props.state.status === "ready" && filteredLogs.length === 0 && (
        <div data-tour-anchor={PRODUCT_TOUR_MEMORY_LOGS_LIST_ANCHOR}>
          <StateBox message={t("memory.logs.empty")} />
        </div>
      )}
      {props.state.status === "ready" && filteredLogs.length > 0 && (
        <div className="memory-list">
          <div className="memory-log-tour-group" data-tour-anchor={PRODUCT_TOUR_MEMORY_LOGS_LIST_ANCHOR}>
            {filteredLogs.slice(0, 2).map(renderLogCard)}
          </div>
          {filteredLogs.slice(2).map(renderLogCard)}
        </div>
      )}
      {pagination && (
        <MemoryPagination data={pagination} onPageChange={props.onPageChange} />
      )}
    </section>
  );
}

interface SearchInput {
  query?: string;
  sessionId?: string;
  episodeId?: string;
}

interface SearchOutput {
  candidates?: SearchCandidate[];
  filtered?: SearchCandidate[];
  droppedByLlm?: SearchCandidate[];
  injectedProjectMemories?: ProjectRecallReference[];
  injectedLocalIds?: string[];
  projectRecall?: ProjectRecallCandidate[];
  jointRanking?: JointRecallRanking;
  stats?: SearchStats;
  error?: string;
}

interface SearchStats {
  raw?: number;
  ranked?: number;
  finalReturned?: number;
  injectedProjectCount?: number;
  projectRankedCount?: number;
  incompleteRanking?: number;
  llmFilter?: {
    kept?: number;
    dropped?: number;
    outcome?: string;
  };
}

export interface SearchCandidate {
  refKind?: string;
  refId?: string;
  score?: number;
  tier?: string;
  memoryLayer?: string;
  snippet?: string;
  summary?: string;
  content?: string;
  origin?: string;
  role?: string;
  owner?: string;
  project?: ProjectRecallReference;
}

interface AddInput {
  sessionId?: string;
  episodeId?: string;
  turnCount?: number;
  layer?: string;
  source?: string;
  sourceAgent?: string;
  query?: string;
}

interface AddOutput {
  stored?: number;
  warnings?: Array<{ stage?: string; message?: string }>;
  details?: AddDetail[];
}

interface AddDetail {
  role?: string;
  action?: string;
  summary?: string | null;
  spanGoal?: string | null;
  span_goal?: string | null;
  content?: string;
  traceId?: string;
  episodeId?: string;
  sourceAgent?: string;
  query?: string;
  agent?: string;
  reason?: string;
}

function ExpandedLog(props:{client?:MemoryRuntimeClient|null;log:MemoryApiLog}) {
  const visible = usePanelVisible();
  const [data,setData]=useState<Pick<PanelLogDetailOutput, "log" | "projectRecallScope"> | undefined>(
    props.log.detailAvailable ? undefined : { log: props.log });
  const [error,setError]=useState<string>();const {t}=useTranslation();
  useEffect(()=>{let active=true;const controller=new AbortController();
    setError(undefined);setData(props.log.detailAvailable ? undefined : { log: props.log });
    if(visible&&props.log.detailAvailable&&props.client?.getPanelLogDetail) void props.client.getPanelLogDetail(props.log.id,controller.signal).then(result=>{if(active)setData(result);}).catch(error=>{if(active)setError(toErrorMessage(error));});
    return()=>{active=false;controller.abort();};
  },[props.client,props.log.id,visible]);
  if(error)return <div role="alert">{error}</div>;
  return data ? <LogDetail log={data.log} input={parseJson(data.log.inputJson)} output={parseJson(data.log.outputJson)}
    projectRecallScope={data.projectRecallScope} readProjectMemory={props.client?.readProjectRecallItem} />
    : <StateBox message={t("common.loading")} />;
}

interface ProjectRecallDisplay {
  projectRecallScope?: ProjectRecallScope;
  readProjectMemory?: MemoryRuntimeClient["readProjectRecallItem"];
}

function LogDetail(props: { log: MemoryApiLog; input: unknown; output: unknown } & ProjectRecallDisplay) {
  const { t } = useTranslation();
  const output = asRecord(props.output);
  if (output.projectCall === true) {
    const spaces = projectCallSpaces(props.input);
    return <div className="memory-log-detail"><LogMetaList items={[
      { label: t("memory.logs.sourceAgent"), value: props.log.sourceAgent ?? "", tone: "agent" },
      { label: t("memory.logs.project.session"), value: String(asRecord(props.input).sessionId ?? "") },
      spaces ? { label: t("memory.logs.project.spaces"), value: spaces } : null,
      { label: t("memory.logs.project.title"), value: projectCallStatus(output, t) }
    ]} /></div>;
  }
  if (props.log.toolName === "memory_search") {
    return <MemorySearchDetail sourceAgent={props.log.sourceAgent} input={props.input} output={props.output}
      projectRecallScope={props.projectRecallScope} readProjectMemory={props.readProjectMemory} />;
  }
  return <MemoryAddDetail sourceAgent={props.log.sourceAgent} input={props.input} output={props.output} />;
}

function memorySearchGroups(output: SearchOutput) {
  const candidates = memorySearchCandidates(output);
  const joint = JointRecallRankingSchema.safeParse(output.jointRanking).data;
  if (joint) {
    const byId = new Map(candidates.map(row => [row.refId, row]));
    const resolve = (row: JointRecallRanking["kept"][number]): SearchCandidate => {
      if ("project" in row) return row;
      const members = row.localIds.flatMap(id => byId.get(id) ?? []);
      if (!members.length) return { content: row.localIds.join(", ") };
      if (members.length === 1) return members[0]!;
      return {
        ...members[0],
        content: members.map(member => member.content ?? member.snippet ?? member.summary).filter(Boolean).join("\n\n")
      };
    };
    return { kept: joint.kept.map(resolve), filtered: joint.llmFiltered.map(resolve), joint };
  }

  // Older logs may only identify project items that made it into the prompt.
  const recalled = ProjectRecallCandidateSchema.array().safeParse(output.projectRecall).data ?? [];
  const injected = ProjectRecallReferenceSchema.array().safeParse(output.injectedProjectMemories).data ?? [];
  const legacy = injected.length > 0 || recalled.length > 0;
  const keptKeys = new Set(output.filtered?.map(memorySearchCandidateKey));
  const kept = legacy && output.injectedLocalIds
    ? output.injectedLocalIds.flatMap(id => candidates.find(row => row.refId === id) ?? [])
    : candidates.filter(row => keptKeys.has(memorySearchCandidateKey(row)));
  const filtered = legacy ? [] : candidates.filter(row => !keptKeys.has(memorySearchCandidateKey(row)));
  for (const project of recalled) {
    const row = { project, score: project.score };
    if (project.ranking === "kept") kept.push(row);
    if (project.ranking === "llm_filtered") filtered.push(row);
  }
  if (!recalled.length) kept.push(...injected.map(project => ({ project })));
  return { kept, filtered, legacy };
}

export function MemorySearchDetail(props: { sourceAgent?: string; input: unknown; output: unknown } & ProjectRecallDisplay) {
  const { t } = useTranslation();
  const input = asRecord(props.input) as SearchInput;
  const output = asRecord(props.output) as SearchOutput;
  const sourceAgent = firstLogText(props.sourceAgent);
  const groups = useMemo(() => memorySearchGroups(output), [output]);
  const [keptLimit, setKeptLimit] = useState(CANDIDATE_PAGE_SIZE);
  const [filteredLimit, setFilteredLimit] = useState(CANDIDATE_PAGE_SIZE);
  const visibleProjects = useMemo(() => [
    ...groups.kept.slice(0, keptLimit), ...groups.filtered.slice(0, filteredLimit)
  ].flatMap(row => row.project ?? []), [groups, keptLimit, filteredLimit]);
  const details = useProjectRecallDetails(props.readProjectMemory, props.projectRecallScope, visibleProjects);
  const loading = Boolean(props.projectRecallScope && props.readProjectMemory);
  const projectCount = [...groups.kept, ...groups.filtered].filter(row => row.project).length;
  const projectSummary = groups.joint ? t(groups.joint.llmApplied
    ? "memory.logs.search.projectRanked" : "memory.logs.search.projectFallback",
    { total: groups.joint.projectRecalled, count: projectCount })
    : groups.legacy ? t("memory.logs.search.legacyRanking") : undefined;

  return (
    <div className="memory-log-detail">
      <LogMetaList
        items={[
          sourceAgent ? { label: t("memory.logs.sourceAgent"), value: sourceAgent, tone: "agent" as const } : null,
          projectSummary ? { label: t("memory.logs.search.projectRecalled"), value: projectSummary } : null
        ]}
      />
      {input.query && <LogTextBlock label={t("memory.logs.search.query")} value={input.query} tone="query" />}
      {output.error ? (
        <LogTextBlock label="Error" value={output.error} tone="error" />
      ) : (
        <section className="memory-log-section">
          <div className="memory-log-candidate-groups">
            <CandidateGroup
              title={t("memory.logs.search.keptColumn")}
              rows={groups.kept} limit={keptLimit} onShowMore={() => setKeptLimit(limit => limit + CANDIDATE_PAGE_SIZE)}
              emptyLabel={t("memory.logs.search.emptyKept")} details={details} loading={loading}
            />
            <CandidateGroup
              title={t("memory.logs.search.filteredColumn")}
              rows={groups.filtered} limit={filteredLimit} onShowMore={() => setFilteredLimit(limit => limit + CANDIDATE_PAGE_SIZE)}
              emptyLabel={t(groups.legacy ? "memory.logs.search.missingFilter" : "memory.logs.search.emptyFiltered")}
              incomplete={groups.legacy} details={details} loading={loading} tone="muted"
            />
          </div>
        </section>
      )}
    </div>
  );
}

function CandidateGroup(props: {
  title: string; rows: SearchCandidate[]; emptyLabel: string; tone?: "muted";
  limit: number; onShowMore: () => void;
  details?: Map<string, ProjectRecallDetail | null>; loading: boolean; incomplete?: boolean;
}) {
  const { t } = useTranslation();
  const more = Math.min(CANDIDATE_PAGE_SIZE, props.rows.length - props.limit);
  return (
    <div className={`memory-log-candidate-group${props.tone === "muted" ? " memory-log-candidate-group--muted" : ""}`}>
      <div className="memory-log-section__header memory-log-section__header--group">
        <span className="memory-log-section__title">{props.title}</span>
        <span className="memory-log-count">{props.incomplete && !props.rows.length ? "—" : props.rows.length}</span>
      </div>
      {props.rows.length === 0 ? (
        <div className="memory-log-empty">{props.emptyLabel}</div>
      ) : (
        <div className="memory-log-candidate-list">
          {props.rows.slice(0, props.limit).map((candidate, index) => {
            const projectKey = candidate.project && projectRecallKey(candidate.project);
            return (
              <CandidateRow
                key={`${projectKey ?? candidate.refId ?? "candidate"}-${index}`}
                candidate={candidate}
                detail={projectKey ? props.details?.get(projectKey) : undefined}
                loading={props.loading}
                isMuted={props.tone === "muted"}
              />
            );
          })}
          {more > 0 && (
            <button type="button" className="memory-log-empty text-left hover:underline" onClick={props.onShowMore}>
              {t("memory.logs.search.showMore", { count: more })}
            </button>
          )}
        </div>
      )}
    </div>
  );
}

function CandidateRow(props: {
  candidate: SearchCandidate; isMuted?: boolean; detail?: ProjectRecallDetail | null; loading: boolean
}) {
  const [isExpanded, setIsExpanded] = useState(false);
  const { t } = useTranslation();
  const candidate = props.candidate;
  const score = typeof candidate.score === "number" ? candidate.score : 0;
  const { project } = candidate;
  const text = project ? [props.detail?.title, props.detail?.content].filter(Boolean).join("\n\n")
    : candidate.content ?? candidate.snippet ?? candidate.summary;
  const pending = props.detail === undefined && props.loading;
  const displayText = text || (project
    ? `${project.id} · ${t(pending ? "common.loading" : "home.memoryEvidence.projectUnavailable")}`
    : "(empty)");
  const layer = project ? projectRecallKinds[project.kind] : memorySearchCandidateLayerLabel(candidate);
  return (
    <details
      className={`memory-log-candidate${props.isMuted ? " memory-log-candidate--dropped" : ""}${project ? " memory-log-candidate--project" : ""}`}
      onToggle={(event) => setIsExpanded(event.currentTarget.open)}
    >
      <summary className="memory-log-candidate__summary">
        <span className="memory-log-score">{candidate.project && candidate.score === undefined ? "—" : score.toFixed(3)}</span>
        <span className="memory-log-candidate__tags">
          <span className="memory-log-layer">{layer}</span>
        </span>
        <span className="memory-log-candidate__text">{displayText}</span>
      </summary>
      {isExpanded && project && text && <code className="px-2 text-xs text-text-ink/50">{project.id}</code>}
      {isExpanded && <MemoryLogMarkdown className="memory-log-candidate__markdown" text={displayText} />}
    </details>
  );
}

function MemoryLogMarkdown(props: { text: string; className?: string }) {
  return (
    <div className={`memory-markdown memory-log-markdown${props.className ? ` ${props.className}` : ""}`}>
      <ReactMarkdown remarkPlugins={[remarkGfm, remarkBreaks]} components={LOG_MARKDOWN_COMPONENTS} skipHtml>
        {props.text}
      </ReactMarkdown>
    </div>
  );
}

function memorySearchCandidateKey(candidate: SearchCandidate): string {
  if (candidate.refId) {
    return `${candidate.refKind ?? "memory"}:${candidate.refId}`;
  }
  return [
    candidate.refKind ?? "",
    candidate.tier ?? "",
    candidate.memoryLayer ?? "",
    candidate.content ?? candidate.snippet ?? candidate.summary ?? ""
  ].join("|");
}

export function memorySearchCandidateLayerLabel(candidate: SearchCandidate): string {
  switch (candidate.tier ?? candidate.memoryLayer ?? candidate.refKind) {
    case "L1":
    case "trace":
    case "episode":
      return "L1";
    case "L2":
    case "policy":
    case "experience":
      return "L2";
    case "L3":
    case "world_model":
    case "world-model":
      return "L3";
    case "Skill":
    case "skill":
      return "Skill";
    case "UserMemory":
    case "user_memory":
      return "User";
    default:
      return "Memory";
  }
}

export function MemoryAddDetail(props: { sourceAgent?: string; input: unknown; output: unknown }) {
  const { t } = useTranslation();
  const output = asRecord(props.output) as AddOutput;
  const warnings = output.warnings ?? [];
  const details = output.details ?? [];
  const detail = details[0] ?? {};
  const sourceAgent = firstLogText(props.sourceAgent, memoryAddSourceAgent(output));
  const traceId = firstLogText(detail.traceId);
  const episodeId = firstLogText(detail.episodeId);
  const query = firstLogText(detail.query);
  const agent = firstLogText(detail.agent);

  return (
    <div className="memory-log-detail">
      <LogMetaList
        items={[
          sourceAgent ? { label: t("memory.logs.sourceAgent"), value: sourceAgent, tone: "agent" as const } : null,
          traceId ? { label: "Trace ID", value: traceId } : null,
          episodeId ? { label: "Episode ID", value: episodeId } : null
        ]}
      />

      {query && <LogTextBlock label="User" value={query} tone="query" />}
      {agent && <LogTextBlock label="Assistant" value={agent} tone="agent" />}

      {warnings.length > 0 && (
        <section className="rounded-card border border-action-sky/25 bg-action-sky/8 p-3 text-sm text-text-ink/70">
          <div className="mb-1 text-xs text-action-sky">{t("memory.logs.add.warnings")}</div>
          <ul className="m-0 list-disc pl-5">
            {warnings.map((warning, index) => (
              <li key={`${warning.stage ?? "warning"}-${index}`}>
                {warning.stage && <span className="font-mono text-xs">{warning.stage} </span>}
                {warning.message}
              </li>
            ))}
          </ul>
        </section>
      )}

      {!query && !agent && !traceId && details.length > 0 && (
        <LogTextBlock label={t("memory.logs.add.details")} value={detail.summary || detail.content || detail.reason || detail.traceId || "(empty)"} />
      )}
    </div>
  );
}

function LogMetaList(props: { items: Array<{ label: string; value: string; tone?: "agent" } | null> }) {
  const items = props.items.filter((item): item is { label: string; value: string; tone?: "agent" } => Boolean(item));
  if (items.length === 0) {
    return null;
  }

  return (
    <section className="memory-log-section memory-log-section--meta">
      <div className="memory-log-meta-list">
        {items.map((item) => (
          <div className={`memory-log-meta${item.tone === "agent" ? " memory-log-meta--agent" : ""}`} key={item.label}>
            <span className="memory-log-meta__label">{item.label}</span>
            {item.tone === "agent" ? (
              <MemoryAgentSourceTag sourceAgent={item.value} label={item.label} />
            ) : (
              <span className="memory-log-meta__value">{item.value}</span>
            )}
          </div>
        ))}
      </div>
    </section>
  );
}

function LogTextBlock(props: { label: string; value: string; tone?: "query" | "agent" | "error" }) {
  return (
    <div className={`memory-log-text${props.tone ? ` memory-log-text--${props.tone}` : ""}`}>
      <div className="memory-log-text__label">{props.label}</div>
      <MemoryLogMarkdown className="memory-log-text__value" text={props.value} />
    </div>
  );
}

function logToolClass(toolName: MemoryApiLogToolName): string {
  return toolName === "memory_add" ? "memory-log-tool--add" : "memory-log-tool--search";
}

interface LogSummary {
  text: string;
  tail?: string;
}

function projectCallSpaces(input: unknown) {
  const ids = asRecord(input).projectIds;
  return Array.isArray(ids) ? ids.filter(id => typeof id === "string").join(", ") : "";
}

function projectCallStatus(output: Record<string, unknown>, t: Translate) {
  const count = Number(output.count ?? 0);
  switch (output.status) {
    case "accepted": return t("memory.logs.project.accepted");
    case "success": return t("memory.logs.project.search", { count });
    case "partial": return t("memory.logs.project.partial", { count });
    case "unknown": return t("memory.logs.project.unknown");
    default: return t("memory.logs.project.failed");
  }
}

function buildSummary(log: MemoryApiLog, input: unknown, output: unknown, t: Translate): LogSummary {
  const metadata = asRecord(output);
  if (metadata.projectCall === true) {
    return { text: [t("memory.logs.project.title"), projectCallStatus(metadata, t), projectCallSpaces(input),
      asRecord(input).sessionId].filter(Boolean).join(" · ") };
  }
  if (log.toolName === "memory_search") {
    const searchInput = asRecord(input) as SearchInput;
    const searchOutput = asRecord(output) as SearchOutput;
    const query = searchInput.query?.trim();
    const counts = memorySearchSummaryCounts(searchOutput);
    const tail = counts ? t("memory.logs.search.summary", counts) : t("memory.logs.search.legacyRanking");
    return query ? { text: query, tail: `· ${tail}` } : { text: tail };
  }
  const addInput = asRecord(input) as AddInput;
  const addOutput = asRecord(output) as AddOutput;
  const firstDetail = addOutput.details?.[0];
  const summary = usableAddSummary(firstDetail?.summary);
  if (firstDetail?.role === "trace" || firstDetail?.role === "span") {
    const displayText = firstDetail.role === "span"
      ? usableAddSummary(firstDetail.spanGoal ?? firstDetail.span_goal)
      : usableTraceSummary(summary);
    return {
      text: firstLogText(
        firstDetail.role === "trace" && displayText ? truncateTraceLogSummary(displayText) : displayText,
        firstDetail.query,
        addInput.query
      ) ?? "memory item"
    };
  }
  return {
    text: firstLogText(
      summary,
      firstDetail?.query,
      addInput.query,
      firstDetail?.content,
      firstDetail?.traceId
    ) ?? "memory item"
  };
}

function usableTraceSummary(value: string | undefined): string | undefined {
  return value && !/^RawTurn:\s*/i.test(value) ? value : undefined;
}

function truncateTraceLogSummary(value: string): string {
  const characters = Array.from(value);
  const chineseCharacterCount = characters.filter((character) => /[\u3400-\u9fff]/u.test(character)).length;
  if (chineseCharacterCount > 0) {
    if (chineseCharacterCount <= 20) return value;
    let count = 0;
    const end = characters.findIndex((character) => {
      if (/[\u3400-\u9fff]/u.test(character)) count += 1;
      return count === 20;
    });
    return `${characters.slice(0, end + 1).join("")}...`;
  }

  const words = value.match(/\S+/g) ?? [];
  return words.length > 20 ? `${words.slice(0, 20).join(" ")}...` : value;
}

function usableAddSummary(value: string | null | undefined): string | undefined {
  const text = value?.trim();
  if (!text || ADD_STATUS_SUMMARIES.has(text)) {
    return undefined;
  }
  return text;
}

function memorySearchSummaryCounts(output: SearchOutput): { beforeLlm: number; afterLlm: number } | undefined {
  const joint = JointRecallRankingSchema.safeParse(output.jointRanking).data;
  if (joint) return { beforeLlm: joint.kept.length + joint.llmFiltered.length, afterLlm: joint.kept.length };
  // Cached cards from older builds only have the project counts.
  if (output.stats?.incompleteRanking || output.stats?.injectedProjectCount || output.stats?.projectRankedCount
    || output.injectedProjectMemories?.length || output.projectRecall?.length) return undefined;
  const afterLlm = firstNonNegativeInt(output.stats?.llmFilter?.kept, output.stats?.finalReturned)
    ?? output.filtered?.length
    ?? 0;
  return {
    beforeLlm: Math.max(
      firstNonNegativeInt(output.stats?.ranked) ?? 0,
      memorySearchCandidates(output).length,
      afterLlm
    ),
    afterLlm
  };
}

function memorySearchCandidates(output: SearchOutput): SearchCandidate[] {
  const candidates = new Map<string, SearchCandidate>();
  for (const candidate of [...(output.candidates ?? []), ...(output.filtered ?? [])]) {
    const key = memorySearchCandidateKey(candidate);
    if (!candidates.has(key)) candidates.set(key, candidate);
  }
  return [...candidates.values()];
}

function firstNonNegativeInt(...values: unknown[]): number | undefined {
  for (const value of values) {
    if (typeof value === "number" && Number.isFinite(value) && value >= 0) {
      return Math.trunc(value);
    }
  }
  return undefined;
}

function memoryAddSourceAgent(output: unknown): string | undefined {
  const addOutput = asRecord(output) as AddOutput;
  return firstLogText(...(addOutput.details ?? []).map((detail) => detail.sourceAgent));
}

function firstLogText(...values: Array<string | null | undefined>): string | undefined {
  return values.map((value) => value?.trim()).find((value): value is string => Boolean(value));
}

function parseJson(value: string): unknown {
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return {};
  }
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" ? value as Record<string, unknown> : {};
}

function formatDuration(value: number): string {
  return value >= 1000 ? `${(value / 1000).toFixed(1)}s` : `${value}ms`;
}

function formatDate(value: string): string {
  return formatUserDateTime(value);
}

function isMissingLogsRoute(error: unknown): boolean {
  const candidate = error as { status?: unknown; code?: unknown; message?: unknown };
  const message = typeof candidate.message === "string" ? candidate.message : "";
  return (
    (error instanceof ApiRequestError || message.length > 0) &&
    candidate.status === 404 &&
    candidate.code === "not_found" &&
    message.toLowerCase().includes("logs")
  );
}

function emptyLogsOutput(offset: number): MemoryApiLogsOutput {
  return {
    logs: [],
    total: 0,
    limit: LOGS_PAGE_SIZE,
    offset,
    serverTime: new Date().toISOString()
  };
}

export function logsPageInfo(data: MemoryApiLogsOutput, visibleTotal?: number): MemoryPageInfo {
  const pageSize = Math.max(1, data.limit);
  if (visibleTotal !== undefined) {
    return {
      page: 1,
      pageSize,
      total: visibleTotal,
      totalPages: 1,
      hasPrev: false,
      hasNext: false
    };
  }
  const page = Math.floor(data.offset / pageSize) + 1;
  const totalPages = Math.max(1, Math.ceil(data.total / pageSize));
  return {
    page,
    pageSize,
    total: data.total,
    totalPages,
    hasPrev: page > 1,
    hasNext: data.nextOffset !== undefined || data.offset + data.logs.length < data.total
  };
}

function StateBox(props: { message: string; tone?: "error" }) {
  return <div className={`bg-background-paper rounded-card p-5 text-sm ${props.tone === "error" ? "border border-status-error/25 text-status-error" : "border-content-panel text-text-ink/60"}`}>{props.message}</div>;
}
