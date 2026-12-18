import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type RefObject
} from "react";
import { createPortal } from "react-dom";
import "./schedules-page.css";
import { AGENT_IMAGE_TARGET_MAX_BYTES } from "../lib/agent-image-encode.js";
import { formatScheduleExpression, parseScheduleExpression } from "@memmy/local-api-contracts";
import type {
  ScheduledTaskSnapshot, ScheduledTaskMutation,
  EnterpriseScheduleCapabilities,
  EnterpriseScheduleDelivery,
  EnterpriseScheduleJob,
  EnterpriseScheduleRun,
} from "@memmy/local-api-contracts";
import {
  AlarmClock,
  CalendarClock,
  CheckCheck,
  CircleHelp,
  FileText,
  Filter,
  LayoutGrid,
  ListFilter,
  Loader2,
  Play,
  Plus,
  RefreshCw,
  Search,
  Trash2,
  X
} from "lucide-react";
import { normalizeAgentError } from "../api/schedule-error.js";
import { errorDiagnostics, redactErrorDiagnostics } from "../lib/error-diagnostics.js";
import { ScheduleErrorDetail } from "./schedule-error-detail.js";
import { Button } from "../components/button.js";
import { LoadingPlaceholder } from "../components/loading-placeholder.js";
import { OperationToast } from "../components/operation-toast.js";
import { useTransientFeedback } from "../lib/use-transient-feedback.js";
import { AgentFileIconTile } from "./agent-file-attachment-chip.js";
import { ConfirmDialog } from "../components/confirm-dialog.js";
import { Modal } from "../components/modal.js";
import { AgentModelSelector, defaultEngineAgentPresetId, engineAgentCandidates, scheduleDraftModelAvailable } from "../components/schedule-model-selector.js";
import { Select } from "../components/schedule-select.js";
import { Tooltip } from "../components/tooltip.js";
import { resizeComposerTextarea } from "../lib/composer-textarea.js";
import { localizedImChannelName, useScheduleTranslation, type ScheduleTranslate } from "../i18n/schedule-messages.js";
import { MemmyAgentRequestError } from "../api/memmy-agent-client.js";
import { useOptionalApiClients } from "../app/providers.js";
import { appActions, agentActions, createAgentOperationError } from "../state/app-actions.js";
import { useAppState } from "../state/app-state.js";
import { createModelWorkspace } from "../state/model-workspace.js";
import {
  agentAttachmentAccept, agentAttachmentMaxBytes,
  classifyAgentAttachmentFile, exceedsAttachmentCount,
} from "../lib/schedule-attachment.js";
import { AppFrame, shouldCreateNewAgentDraft } from "./app-frame.js";
import { clearFocusedAgentTarget } from "../app/routes.js";
import { agentChatScopeKey } from "../state/agent-composer-state.js";
import { clearScheduleFormReturn, readScheduleFormReturn, rememberScheduleFormReturn } from "./schedule-form-return.js";
import {
  ENTERPRISE_SCHEDULE_TEMPLATES,
  SCHEDULE_WEEKDAYS,
  emptyEnterpriseScheduleDraft,
  patchScheduleFrequencyMode,
  patchSchedulePeriod,
  resolveScheduleImTarget,
  scheduleDefinitionFromDraft,
  scheduleDraftFromJob,
  scheduleDraftFromTemplate,
  scheduleRuleKind,
  scheduleExpressionFromDraft,
  scheduleExpressionTextFromDraft,
  scheduleIsManuallyEnded,
  scheduleRunTotals,
  scheduleJobIsOverdue,
  scheduleRuleLabel,
  scheduleDeliveryStatusLabel,
  scheduleRunStatusLabel,
  toggleScheduleWeekday,
  type EnterpriseScheduleDraft,
  type EnterpriseScheduleTemplate,
  type SchedulePeriod
} from "./enterprise-schedule-model.js";
type MainTab = "jobs" | "runs";
type PageView = "list" | "form";
type BatchAction = "pause" | "resume" | "end" | "delete";

export const SCHEDULE_LIST_PAGE_SIZE = 10;

function errorMessage(error: unknown, fallback: string): string {
  if (error instanceof MemmyAgentRequestError && error.code) return fallback;
  return error instanceof Error && error.message ? redactErrorDiagnostics(error.message) : fallback;
}

function mutationErrorMessage(error: unknown, fallback: string, t: ScheduleTranslate): string {
  if (!(error instanceof MemmyAgentRequestError)) return errorMessage(error, fallback);
  switch (error.code) {
    case "model_selection_unavailable":
    case "engine_unavailable": return t("validationModel");
    case "version_conflict": return t("versionConflict");
    case "running": return t("taskRunning");
    case "task_changed":
    case "not_found":
    case "idempotency_conflict": return t("jobsChanged");
    case "invalid_schedule":
    case "invalid": return t("invalidSchedule");
    case "invalid_media": return t("attachmentUnsupported");
    default: return errorMessage(error, fallback);
  }
}

// The page submits user intent; every persisted schedule state comes back from the service.
export function SchedulesPage() {
  const { t, language } = useScheduleTranslation();
  const { state, dispatch } = useAppState();
  const { clients } = useOptionalApiClients();
  const [restoredForm] = useState(() => readScheduleFormReturn(undefined, state.account.userId));
  const [tab, setTab] = useState<MainTab>("jobs");
  const [view, setView] = useState<PageView>(restoredForm ? "form" : "list");
  const [query, setQuery] = useState("");
  const [runFilters, setRunFilters] = useState<ScheduleRunFilters>(EMPTY_SCHEDULE_RUN_FILTERS);
  const [jobsPage, setJobsPage] = useState(1);
  const [runsPage, setRunsPage] = useState(1);
  const [jobs, setJobs] = useState<EnterpriseScheduleJob[]>([]);
  const [runs, setRuns] = useState<EnterpriseScheduleRun[]>([]);
  const [capabilities, setCapabilities] = useState<EnterpriseScheduleCapabilities | null>(null);
  const scheduleClient = clients?.memmyAgent ?? null;
  const [loadedClient, setLoadedClient] = useState<typeof scheduleClient>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useTransientFeedback<string>();
  const [editingId, setEditingId] = useState<string | null>(restoredForm?.editingId ?? null);
  const [draft, setDraft] = useState<EnterpriseScheduleDraft>(() => restoredForm?.draft ?? emptyEnterpriseScheduleDraft());
  const [batchMode, setBatchMode] = useState(false);
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [pendingBatch, setPendingBatch] = useState<{ action: BatchAction; ids: string[] } | null>(null);
  const [templateOpen, setTemplateOpen] = useState(false);
  const [selectedRunId, setSelectedRunId] = useState<string | null>(null);
  const selectedRun = selectedRunId ? runs.find(run => run.id === selectedRunId) ?? null : null;
  const openRun = (run: EnterpriseScheduleRun) => setSelectedRunId(run.id);
  const [uploading, setUploading] = useState(false);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const listScrollRef = useRef<HTMLDivElement | null>(null);
  const loadGeneration = useRef(0);
  const scheduleRevision = useRef(0);
  const saveIntent = useRef<{ fingerprint: string; key: string } | null>(null);
  const previousOwner = useRef(state.account.userId);
  const previousScheduleClient = useRef<typeof scheduleClient>(null);
  const scheduleClientGeneration = useRef(0);
  const hasLoadedSnapshot = scheduleClient !== null && loadedClient === scheduleClient;
  const projects = state.agent.projects;

  const showSnapshot = useCallback((snapshot: ScheduledTaskSnapshot) => {
    if (snapshot.revision != null && snapshot.revision < scheduleRevision.current) return;
    scheduleRevision.current = snapshot.revision ?? 0;
    setJobs(snapshot.jobs);
    setCapabilities(snapshot.capabilities);
    setRuns(snapshot.runs);
    setLoadedClient(scheduleClient);
  }, [scheduleClient]);

  const load = useCallback(async () => {
    if (!scheduleClient) {
      setLoading(false);
      setError(t("clientUnavailable"));
      return;
    }
    const generation = ++loadGeneration.current;
    setLoading(true);
    setError(null);
    try {
      const snapshot = await scheduleClient.listScheduledTasks();
      if (generation === loadGeneration.current) showSnapshot(snapshot);
    } catch (error) {
      if (generation === loadGeneration.current) setError(errorMessage(error, t("loadFailed")));
    } finally {
      if (generation === loadGeneration.current) setLoading(false);
    }
  }, [scheduleClient, showSnapshot, t]);

  useEffect(() => {
    if (restoredForm) clearScheduleFormReturn();
  }, [restoredForm]);

  // A background refresh keeps this client's last snapshot, including an empty
  // list. A different client must load its own data before any list is shown.
  useLayoutEffect(() => {
    const replacingClient = previousScheduleClient.current !== null
      && (previousScheduleClient.current !== scheduleClient || previousOwner.current !== state.account.userId);
    previousOwner.current = state.account.userId;
    previousScheduleClient.current = scheduleClient;
    scheduleClientGeneration.current += 1;
    setBusy(false);
    setUploading(false);
    loadGeneration.current += 1;
    scheduleRevision.current = 0;
    setLoadedClient(null);
    setJobs([]);
    setRuns([]);
    setCapabilities(null);
    setJobsPage(1);
    setRunsPage(1);
    setSelectedIds([]);
    setPendingBatch(null);
    setSelectedRunId(null);
    setNotice(null);
    setError(null);
    setLoading(Boolean(scheduleClient));
    if (replacingClient) {
      setView("list");
      setEditingId(null);
      setDraft(emptyEnterpriseScheduleDraft());
    }
  }, [scheduleClient, state.account.userId]);

  useEffect(() => {
    const refresh = () => { void load(); };
    refresh();
    window.addEventListener("memmy:schedules-changed", refresh);
    return () => {
      loadGeneration.current++;
      window.removeEventListener("memmy:schedules-changed", refresh);
    };
  }, [load, state.account.userId]);

  const editingJob = editingId ? jobs.find((job) => job.id === editingId) ?? null : null;
  const editingRuns = editingId ? runs.filter((run) => run.scheduleId === editingId) : [];
  const visibleJobs = useMemo(() => jobs.filter((job) => scheduleSearchMatch(query, [
    job.name,
    job.prompt,
    projects.find((project) => project.id === job.projectId)?.name ?? ""
  ])), [jobs, projects, query]);
  const visibleRuns = useMemo(
    () => filterScheduleRuns(runs, query, runFilters),
    [query, runFilters, runs]
  );
  const sections = useMemo(() => ({
    running: visibleJobs.filter((job) => job.status === "running"),
    active: visibleJobs.filter((job) => job.status === "active"),
    paused: visibleJobs.filter((job) => job.status === "paused"),
    ended: visibleJobs.filter((job) => job.status === "ended")
  }), [visibleJobs]);
  const orderedVisibleJobs = useMemo(
    () => [...sections.running, ...sections.active, ...sections.paused, ...sections.ended],
    [sections]
  );
  const jobPage = paginateScheduleList(orderedVisibleJobs, jobsPage);
  const runPage = paginateScheduleList(visibleRuns, runsPage);
  if (jobPage.page !== jobsPage) setJobsPage(jobPage.page);
  if (runPage.page !== runsPage) setRunsPage(runPage.page);
  const pagedJobs = {
    running: jobPage.items.filter((job) => job.status === "running"),
    active: jobPage.items.filter((job) => job.status === "active"),
    paused: jobPage.items.filter((job) => job.status === "paused"),
    ended: jobPage.items.filter((job) => job.status === "ended")
  };

  function changeListPage(next: number, setPage: (page: number) => void) {
    setPage(next);
    listScrollRef.current?.scrollTo?.({ top: 0 });
  }

  function updateQuery(value: string) {
    setQuery(value);
    setJobsPage(1);
    setRunsPage(1);
  }

  function updateRunFilters(filters: ScheduleRunFilters) {
    setRunFilters(filters);
    setRunsPage(1);
  }

  function patchDraft(partial: Partial<EnterpriseScheduleDraft>) {
    setDraft((current) => ({ ...current, ...partial }));
  }

  async function createScheduleProject() {
    const agent = clients?.memmyAgent;
    const selectDirectory = typeof window === "undefined" ? undefined : window.memmy?.selectProjectDirectory;
    if (!agent || !selectDirectory) {
      setError(t("projectDesktopRequired"));
      return;
    }
    const requestId = `schedule-project-${crypto.randomUUID()}`;
    try {
      const picked = await selectDirectory();
      if (!picked || picked.canceled) return;
      dispatch(agentActions.taskStateLoading({
        requestId, sidebarStateVersionAtStart: state.agent.sidebarStateVersion,
        runStatusVersionAtStartByChatId: { ...state.agent.runStatusVersionByChatId }, recoveryGeneration: null
      }));
      const result = await agent.createProject({ mode: "existing", path: picked.path }, { timeoutMs: 15000 });
      dispatch(agentActions.taskStateSettled({ requestId, recoveryGeneration: null, snapshot: result.snapshot }));
      patchDraft({ projectId: result.project.id });
    } catch {
      dispatch(agentActions.taskStateSettled({
        requestId, recoveryGeneration: null,
        error: createAgentOperationError({ source: "sidebar", message: "project_operation_failed" })
      }));
      setError(t("projectCreateFailed"));
    }
  }

  function defaultsFor() {
    return { instanceId: "memmy", engineId: "memmy" };
  }

  function selectTab(next: MainTab) {
    if (next === tab) return;
    setTab(next);
    setNotice(null);
  }

  function openCreate(template?: EnterpriseScheduleTemplate) {
    saveIntent.current = null;
    setEditingId(null);
    setDraft(template
      ? scheduleDraftFromTemplate(template, defaultsFor(), t)
      : emptyEnterpriseScheduleDraft(defaultsFor()));
    setNotice(null);
    setError(null);
    setView("form");
    setTemplateOpen(false);
    setBatchMode(false);
  }

  function openEdit(job: EnterpriseScheduleJob) {
    saveIntent.current = null;
    setEditingId(job.id);
    setDraft(scheduleDraftFromJob(job));
    setNotice(null);
    setError(null);
    setView("form");
  }

  function rememberDraft() {
    rememberScheduleFormReturn({ owner: state.account.userId, editingId, draft });
  }

  function openScheduleHome() {
    rememberDraft();
    const createDraft = shouldCreateNewAgentDraft(state.agent);
    const requestId = state.agent.newChatRequestId + (createDraft ? 1 : 0);
    clearFocusedAgentTarget(window.sessionStorage, window.location, window.history);
    if (createDraft) dispatch(agentActions.newChatRequested());
    else if (!state.agent.blankDraftActive) dispatch(agentActions.blankDraftReopened());
    dispatch(agentActions.draftTargetUpdated(agentChatScopeKey(null, requestId), { kind: "standalone" }));
    dispatch(appActions.navigate("/main"));
  }

  function openImConnections() {
    rememberDraft();
    dispatch(appActions.navigate("/im-assistant"));
  }

  function closeForm() {
    clearScheduleFormReturn();
    setView("list");
    setEditingId(null);
    setDraft(emptyEnterpriseScheduleDraft(defaultsFor()));
    setUploading(false);
  }

  async function mutate(
    input: ScheduledTaskMutation,
    fallback: string,
    onSuccess: (result: ScheduledTaskSnapshot) => void,
  ) {
    if (!scheduleClient || busy) return null;
    const generation = scheduleClientGeneration.current;
    loadGeneration.current++;
    setLoading(false);
    setBusy(true);
    setError(null);
    try {
      const result = await scheduleClient.mutateScheduledTask(input);
      if (generation !== scheduleClientGeneration.current) return null;
      showSnapshot(result);
      onSuccess(result);
      await load();
      return generation === scheduleClientGeneration.current ? result : null;
    } catch (error) {
      if (generation === scheduleClientGeneration.current) {
        setError(mutationErrorMessage(error, fallback, t));
      }
      return null;
    } finally {
      if (generation === scheduleClientGeneration.current) setBusy(false);
    }
  }

  async function saveDraft() {
    if (busy || uploading || editingJob?.system || scheduleIsManuallyEnded(editingJob)) return;
    if (editingId && !editingJob) {
      if (!loading) setError(t("saveRejected"));
      return;
    }

    const validation = validateScheduleDraft(draft, projects.map(project => project.id), t, capabilities);
    if (validation) return setError(validation);
    const mode = state.bootstrap?.app.userMode === "byok" ? "byok" : "account";
    if (!scheduleDraftModelAvailable(draft, createModelWorkspace(state.modelConfig).catalog, mode)) {
      setError(t("validationModel"));
      return;
    }
    const definition = scheduleDefinitionFromDraft(draft, capabilities);
    const target = editingJob ? { id: editingJob.id, expectedVersion: editingJob.version } : null;
    const fingerprint = JSON.stringify({ scheduleId: editingJob?.id ?? null, version: editingJob?.version ?? null, definition });
    const idempotencyKey = intentKey(saveIntent, fingerprint);
    await mutate({ action: "save", definition, target, idempotencyKey, language }, t("saveRejected"), () => {
      setNotice(t(editingJob ? "updateConfirmed" : "createConfirmed"));
      saveIntent.current = null;
      closeForm();
    });
  }

  async function runNow(job: EnterpriseScheduleJob) {
    if (!clients || busy || job.runningCount > 0 || job.status === "ended") return;
    const target = { id: job.id, expectedVersion: job.version };
    await mutate({ action: "run", idempotencyKey: newIdempotencyKey(), target }, t("runRejected"), result => {
      const run = result.runs.find(item => item.id === result.runId);
      if (!run) return;
      openRun(run);
      setNotice(t("runAccepted", { status: scheduleRunStatusLabel(run.status, t) }));
    });
  }

  async function applyBatch(action: BatchAction, ids: string[]) {
    if (!clients || busy || ids.length === 0) return;
    const clientGeneration = scheduleClientGeneration.current;
    const selectedJobs = ids.map((id) => jobs.find((job) => job.id === id)).filter((job): job is EnterpriseScheduleJob => Boolean(job));
    if (selectedJobs.length !== ids.length) {
      setError(t("jobsChanged"));
      return;
    }
    const input = {
      action,
      jobs: selectedJobs.map((job) => ({ id: job.id, expectedVersion: job.version })),
      idempotencyKey: newIdempotencyKey()
    };
    const result = await mutate({ action: "batch", input }, t("batchRejected"), snapshot => {
      const affectedIds = snapshot.affectedIds ?? ids;
      const retainedRunIds = snapshot.retainedRunIds ?? [];
      const verb = t(action);
      setNotice(action === "delete" && retainedRunIds.length > 0
        ? t("batchConfirmedRetained", { action: verb, count: affectedIds.length, retained: retainedRunIds.length })
        : t("batchConfirmed", { action: verb, count: affectedIds.length }));
      setSelectedIds([]);
      setBatchMode(false);
      setPendingBatch(null);
      if (action === "delete" && editingId && ids.includes(editingId)) closeForm();
    });
    if (clientGeneration !== scheduleClientGeneration.current) return;
    if (!result) setPendingBatch(null);
    if (result?.cancellationFailures?.length) {
      setError(t("endCancellationFailed", { message: result.cancellationFailures.map((failure) => failure.message).join("; ") }));
    }
  }

  async function uploadAttachments(event: ChangeEvent<HTMLInputElement>) {
    const input = event.currentTarget;
    const generation = scheduleClientGeneration.current;
    const stillEditing = () => fileInputRef.current === input && generation === scheduleClientGeneration.current;
    const files = [...(input.files ?? [])];
    input.value = "";
    if (!clients || files.length === 0) return;
    if (exceedsAttachmentCount(draft.attachments.length, files.length)) {
      setError(t("attachmentsTooMany", { count: draft.attachments.length + files.length }));
      return;
    }
    const classified = files.map((file) => ({ file, classification: classifyAgentAttachmentFile(file) }));
    if (classified.some((item) => !item.classification)) {
      setError(t("attachmentUnsupported"));
      return;
    }
    if (classified.some((item) => item.file.size > agentAttachmentMaxBytes(item.classification!))) {
      setError(t("attachmentTooLarge"));
      return;
    }
    for (const { file, classification } of classified) {
      if (!file.size) return setError(t(classification?.kind === "image" ? "attachmentInvalidImage" : "attachmentEmpty"));
      if (classification?.kind === "image" && file.size > AGENT_IMAGE_TARGET_MAX_BYTES) return setError(t("attachmentImageTooLarge"));
    }
    setUploading(true);
    setError(null);
    try {
      const uploaded = await clients.memmyAgent.uploadScheduleAttachments(classified.map(({ file, classification }) => ({
        file, mime: classification!.mime
      })));
      if (!stillEditing()) return;
      setDraft(current => ({
        ...current,
        attachments: [...current.attachments, ...uploaded.filter(file => !current.attachments.some(item => item.reference === file.reference))]
      }));
    } catch (error) {
      if (stillEditing()) setError(errorMessage(error, t("attachmentUploadFailed")));
    } finally {
      if (stillEditing()) setUploading(false);
    }
  }

  async function openRunSession(run: EnterpriseScheduleRun) {
    if (!clients || !run.sessionKey) return;
    const chatId = clients.memmyAgent.sessionKeyToChatId(run.sessionKey);
    const requestId = `schedule-${newIdempotencyKey()}`;
    dispatch(agentActions.historyLoading(run.sessionKey, chatId, requestId));
    dispatch(appActions.navigate("/main"));
    try {
      dispatch(agentActions.historyLoaded(await clients.memmyAgent.readWebuiThread(run.sessionKey), requestId));
    } catch {
      dispatch(agentActions.historyOpenMissing(run.sessionKey, chatId, requestId));
    }
  }

  // The content pane is a stacking context below the sidebar. Dialogs cover the whole window.
  const dialogs = (templateOpen || selectedRun || pendingBatch) && typeof document !== "undefined"
    ? createPortal(
        <>
          <TemplateDialog open={templateOpen} onClose={() => setTemplateOpen(false)} onPick={openCreate} />
          <RunDetail run={selectedRun} timeZone={jobs.find(job => job.id === selectedRun?.scheduleId)?.timeZone}
            onClose={() => setSelectedRunId(null)} onOpenSession={(run) => void openRunSession(run)} />
          <ScheduleActionConfirmation pending={pendingBatch} busy={busy} onCancel={() => setPendingBatch(null)}
            onConfirm={() => pendingBatch && void applyBatch(pendingBatch.action, pendingBatch.ids)} />
        </>,
        document.body
      )
    : null;

  if (view === "form") {
    return (
      <AppFrame title={editingJob ? t("editTitle") : t("addTitle")} reserveTopBar={false} onActiveRouteClick={() => { if (!busy) closeForm(); }}>
        <div className="operation-feedback-shell">
        <ScheduleForm
          draft={draft}
          editingJob={editingJob}
          runs={editingRuns}
          capabilities={capabilities}
          projects={state.agent.projects.map((project) => ({ id: project.id, name: project.name }))}
          busy={busy}
          uploading={uploading}
          error={error}
          fileInputRef={fileInputRef}
          onPatch={patchDraft}
          onCreateProject={typeof window !== "undefined" && window.memmy?.selectProjectDirectory && clients?.memmyAgent ? () => void createScheduleProject() : undefined}
          onUpload={uploadAttachments}
          onRemoveAttachment={(reference) => patchDraft({ attachments: draft.attachments.filter((item) => item.reference !== reference) })}
          onCancel={closeForm}
          onConnectIm={openImConnections}
          onGoHome={openScheduleHome}
          onSave={() => void saveDraft()}
          onRun={() => editingJob && void runNow(editingJob)}
          onDelete={() => editingJob && setPendingBatch({ action: "delete", ids: [editingJob.id] })}
          onLifecycle={(action) => editingJob && (action === "end"
            ? setPendingBatch({ action, ids: [editingJob.id] })
            : void applyBatch(action, [editingJob.id]))}
          onOpenRun={openRun}
        />
        {notice ? <OperationToast message={notice} onDismiss={() => setNotice(null)} /> : null}
        </div>
        {dialogs}
      </AppFrame>
    );
  }

  return (
    <AppFrame title={t("title")} reserveTopBar={false}>
      <div className="operation-feedback-shell">
      <div className="schedule-page" lang={language} ref={listScrollRef}>
        <header className="schedule-toolbar">
          <div className="schedule-tabs" role="tablist" aria-label={t("viewLabel")}>
            <button type="button" role="tab" aria-selected={tab === "jobs"} className={`schedule-tab${tab === "jobs" ? " schedule-tab--active" : ""}`} onClick={() => selectTab("jobs")}>{t("jobsTab")}</button>
            <button type="button" role="tab" aria-selected={tab === "runs"} className={`schedule-tab${tab === "runs" ? " schedule-tab--active" : ""}`} onClick={() => selectTab("runs")}>{t("runsTab")}</button>
          </div>
          <div className="schedule-toolbar__trailing">
            {tab === "runs" ? <ScheduleRunFilter filters={runFilters} onChange={updateRunFilters} /> : null}
            <label className="schedule-search">
              <Search size={14} aria-hidden="true" />
              <input value={query} aria-label={t("searchPlaceholder")} placeholder={t("searchPlaceholder")} onChange={(event) => updateQuery(event.target.value)} />
            </label>
            <Button variant="ghost" size="sm" aria-label={t("refresh")} aria-busy={loading || undefined} disabled={loading || busy} onClick={() => void load()}><RefreshCw size={14} className={loading ? "animate-spin" : undefined} /></Button>
            {tab === "jobs" ? (
              <>
                {jobs.length > 0 ? <Button size="sm" onClick={() => { setBatchMode((value) => !value); setSelectedIds([]); }}><ListFilter size={13} />{batchMode ? t("done") : t("batchManage")}</Button> : null}
                <Button size="sm" className="schedule-add-action" onClick={() => setTemplateOpen(true)}><LayoutGrid size={13} />{t("addFromTemplate")}</Button>
                <Button variant="primary" size="sm" className="schedule-add-action" onClick={() => openCreate()}><Plus size={13} />{t("addSchedule")}</Button>
              </>
            ) : null}
          </div>
        </header>

        {error ? <div className="schedule-alert schedule-alert--error" role="alert">{error}<Button size="sm" onClick={() => void load()}>{t("retry")}</Button></div> : null}
        {!hasLoadedSnapshot ? (
          loading ? <LoadingPlaceholder label={t("loading")} rows={3} /> : null
        ) : tab === "jobs" ? (
          jobs.length === 0 && !query.trim() ? (
            <ScheduleEmpty onCreate={() => openCreate()} onTemplate={openCreate} />
          ) : (
            <div className="schedule-list-wrap">
              {batchMode && selectedIds.length > 0 ? (
                <div className="schedule-batch-bar">
                  <span>{t("selected", { count: selectedIds.length })}</span>
                  <Button size="sm" disabled={busy || !selectedIds.every((id) => jobs.some((job) => job.id === id && (job.status === "active" || job.status === "running")))} onClick={() => void applyBatch("pause", selectedIds)}>{t("pause")}</Button>
                  <Button size="sm" disabled={busy || !selectedIds.every((id) => jobs.some((job) => job.id === id && job.status === "paused"))} onClick={() => void applyBatch("resume", selectedIds)}>{t("resume")}</Button>
                  <Button size="sm" disabled={busy || selectedIds.some((id) => jobs.some((job) => job.id === id && job.status === "ended"))} onClick={() => setPendingBatch({ action: "end", ids: selectedIds })}>{t("end")}</Button>
                  <Button variant="danger" size="sm" disabled={busy || selectedIds.some((id) => jobs.some((job) => job.id === id && job.runningCount > 0))} onClick={() => setPendingBatch({ action: "delete", ids: selectedIds })}>{t("delete")}</Button>
                </div>
              ) : null}
              <ScheduleJobSection title={t("runningSection")} jobs={pagedJobs.running} projects={state.agent.projects} capabilities={capabilities} batchMode={batchMode} selectedIds={selectedIds} onToggle={(id) => setSelectedIds(toggleId(selectedIds, id))} onOpen={openEdit} busy={busy} onLifecycle={(job, action) => action === "end" ? setPendingBatch({ action, ids: [job.id] }) : void applyBatch(action, [job.id])} />
              <ScheduleJobSection title={t("currentSection")} jobs={pagedJobs.active} projects={state.agent.projects} capabilities={capabilities} batchMode={batchMode} selectedIds={selectedIds} onToggle={(id) => setSelectedIds(toggleId(selectedIds, id))} onOpen={openEdit} busy={busy} onLifecycle={(job, action) => action === "end" ? setPendingBatch({ action, ids: [job.id] }) : void applyBatch(action, [job.id])} />
              <ScheduleJobSection title={t("pausedSection")} jobs={pagedJobs.paused} projects={state.agent.projects} capabilities={capabilities} batchMode={batchMode} selectedIds={selectedIds} onToggle={(id) => setSelectedIds(toggleId(selectedIds, id))} onOpen={openEdit} busy={busy} onLifecycle={(job, action) => action === "end" ? setPendingBatch({ action, ids: [job.id] }) : void applyBatch(action, [job.id])} />
              <ScheduleJobSection title={t("endedSection")} jobs={pagedJobs.ended} projects={state.agent.projects} capabilities={capabilities} batchMode={batchMode} selectedIds={selectedIds} onToggle={(id) => setSelectedIds(toggleId(selectedIds, id))} onOpen={openEdit} busy={busy} onLifecycle={(job, action) => action === "end" ? setPendingBatch({ action, ids: [job.id] }) : void applyBatch(action, [job.id])} />
              {visibleJobs.length === 0 ? <p className="schedule-empty-copy">{t("noMatchingJobs")}</p> : null}
            </div>
          )
        ) : (
          <ScheduleRunList runs={runPage.items} onOpen={openRun} />
        )}
        {!hasLoadedSnapshot || (tab === "jobs" && jobs.length === 0 && !query.trim()) ? null : (
          <ScheduleListPagination
            page={tab === "jobs" ? jobPage : runPage}
            onPageChange={(page) => changeListPage(page, tab === "jobs" ? setJobsPage : setRunsPage)}
          />
        )}
      </div>
      {notice ? <OperationToast message={notice} onDismiss={() => setNotice(null)} /> : null}
      </div>

      {dialogs}
    </AppFrame>
  );
}

interface ScheduleFormProps {
  draft: EnterpriseScheduleDraft;
  editingJob: EnterpriseScheduleJob | null;
  runs: EnterpriseScheduleRun[];
  capabilities: EnterpriseScheduleCapabilities | null;
  projects: Array<{ id: string; name: string }>;
  busy: boolean;
  uploading: boolean;
  error: string | null;
  fileInputRef: RefObject<HTMLInputElement | null>;
  onPatch: (partial: Partial<EnterpriseScheduleDraft>) => void;
  onCreateProject?: () => void;
  onUpload: (event: ChangeEvent<HTMLInputElement>) => void;
  onRemoveAttachment: (reference: string) => void;
  onCancel: () => void;
  onConnectIm: () => void;
  onGoHome?: () => void;
  onSave: () => void;
  onRun: () => void;
  onDelete: () => void;
  onLifecycle: (action: "pause" | "resume" | "end") => void;
  onOpenRun: (run: EnterpriseScheduleRun) => void;
}

/** Native date controls follow the OS region, so the visible text is drawn here. */
export function scheduleDateFace(value: string, language: "zh-CN" | "en-US"): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/u.exec(value);
  if (!match) return language === "en-US" ? "mm/dd/yyyy" : "yyyy/mm/dd";
  const [, year, month, day] = match;
  return language === "en-US" ? `${month}/${day}/${year}` : `${year}/${month}/${day}`;
}

function ScheduleDateInput(props: {
  language: "zh-CN" | "en-US";
  value: string;
  ariaLabel: string;
  className?: string;
  inputClassName?: string;
  onChange: (value: string) => void;
}) {
  const inputRef = useRef<HTMLInputElement | null>(null);
  const empty = !/^\d{4}-\d{2}-\d{2}$/u.test(props.value);
  return (
    <span className={["schedule-date", props.className].filter(Boolean).join(" ")} onClick={(event) => {
      // Keep keyboard activation and unsupported browsers on the native path.
      if (event.button !== 0 || event.detail === 0) return;
      const input = inputRef.current;
      if (!input) return;
      input.focus({ preventScroll: true });
      if (typeof input.showPicker !== "function") return;
      try {
        input.showPicker();
        // The calendar indicator otherwise also performs its default action.
        event.preventDefault();
      } catch { /* User activation can be rejected; retain native focus/default behavior. */ }
    }}>
      <input
        ref={inputRef}
        className={props.inputClassName}
        type="date"
        lang={props.language}
        value={props.value}
        aria-label={props.ariaLabel}
        onChange={(event) => props.onChange(event.target.value)}
      />
      <span className={`schedule-date__face${empty ? " schedule-date__face--empty" : ""}`} aria-hidden="true">{scheduleDateFace(props.value, props.language)}</span>
    </span>
  );
}

export function ScheduleForm(props: ScheduleFormProps) {
  const { language, t } = useScheduleTranslation();
  const promptInputRef = useRef<HTMLTextAreaElement | null>(null);
  useLayoutEffect(() => {
    if (promptInputRef.current) resizeComposerTextarea(promptInputRef.current);
  }, [props.draft.prompt]);
  const customRuleInvalid = scheduleDraftRuleError(props.draft) !== null;
  const { state } = useAppState();
  const mode = state.bootstrap?.app.userMode === "byok" ? "byok" : "account";
  const modelCatalog = createModelWorkspace(state.modelConfig).catalog;
  const defaultPresetId = defaultEngineAgentPresetId(modelCatalog, mode, props.draft.engineId);
  const selectedPresetId = props.draft.modelPresetId ?? defaultPresetId;
  const modelUnavailable = !scheduleDraftModelAvailable(props.draft, modelCatalog, mode);
  const FormMain = props.editingJob?.system ? "fieldset" : "main";
  const pushChannelId = useId();
  const pushAllowed = Boolean(props.capabilities?.imBound);
  const pushTarget = resolveScheduleImTarget(props.capabilities, props.draft.pushChannel);
  const pushChannelStale = Boolean(props.draft.pushChannel) && !pushTarget;
  return (
    <div className="schedule-page schedule-page--form" lang={language}>
      <div className="schedule-form-shell">
        <header className="schedule-form-header">
          <h1 className="schedule-form-title">{props.editingJob ? t("formTitle", { name: props.editingJob.name }) : t("addTitle")}</h1>
          <div className="schedule-form-actions">
            {props.editingJob && !props.editingJob.system ? (
              <>
                <Button size="sm" aria-label={t("runNow")} disabled={props.busy || props.editingJob.runningCount > 0 || props.editingJob.status === "ended"} onClick={props.onRun}><Play size={14} />{t("runNow")}</Button>
                <ScheduleLifecycleActions job={props.editingJob} busy={props.busy} onAction={props.onLifecycle} />
                <Button variant="danger" size="sm" aria-label={t("delete")} disabled={props.busy || props.editingJob.runningCount > 0} onClick={props.onDelete}><Trash2 size={14} /></Button>
              </>
            ) : null}
            <Button size="sm" disabled={props.busy} onClick={props.onCancel}>{t("cancel")}</Button>
            <Button variant="primary" size="sm" disabled={props.busy || props.editingJob?.system || props.uploading || modelUnavailable || scheduleIsManuallyEnded(props.editingJob) || customRuleInvalid} onClick={props.onSave}>{props.busy ? t("submitting") : t("save")}</Button>
          </div>
        </header>
        <div className={`schedule-form-body${props.editingJob ? " schedule-form-body--split" : ""}`}>
          <FormMain className="schedule-form-main" {...(props.editingJob?.system ? { disabled: true } : {})}>
            {props.editingJob ? <ScheduleSavedSummary job={props.editingJob} runs={props.runs} /> : null}
            <div className="schedule-banner" role="note">{t(props.editingJob?.system ? "protectedTask" : "policyBanner")}</div>
            {props.editingJob?.status === "paused" || props.editingJob?.status === "ended" ? (
              <div className="schedule-banner" role="status">{t(props.editingJob.status === "ended" ? scheduleIsManuallyEnded(props.editingJob) ? "endedHelp" : "automaticEndedHelp" : "pausedHelp")}</div>
            ) : null}
            {props.error ? <div className="schedule-alert schedule-alert--error" role="alert">{props.error}</div> : null}
            <label className="schedule-field"><span className="schedule-field__label">{t("name")}</span><input className="schedule-input" value={props.draft.name} maxLength={120} placeholder={t("namePlaceholder")} onChange={(event) => props.onPatch({ name: event.target.value })} /></label>
            <div className="schedule-field">
              <span className="schedule-field__label">{t("projectOptional")}</span>
              <Select
                className="schedule-form-select"
                ariaLabel={t("projectOptional")}
                value={props.draft.projectId ?? ""}
                placeholder={t("noProject")}
                disabled={props.busy}
                onValueChange={(value) => props.onPatch({ projectId: value || null })}
                options={[{ value: "", label: t("noProject") }, ...props.projects.map((project) => ({ value: project.id, label: project.name }))]}
                menuFooter={props.onCreateProject ? ({ close }) => (
                  <button type="button" className="select-control__option" onClick={() => { close(); props.onCreateProject?.(); }}>
                    <span className="select-control__option-label">{t("newProject")}</span>
                  </button>
                ) : undefined}
              />
            </div>
            <div className="schedule-field">
              <span className="schedule-field__label">{t("promptAndAttachments")}</span>
              <div className="home-empty-composer-stack schedule-prompt-stack">
                <div className="relative home-empty-composer agent-composer-shell rounded-card-lg">
                  <textarea ref={promptInputRef} className="schedule-prompt-input" aria-label={t("promptAndAttachments")} value={props.draft.prompt} rows={3} maxLength={20_000} placeholder={t("promptPlaceholder")} onChange={(event) => {
                    props.onPatch({ prompt: event.target.value });
                    resizeComposerTextarea(event.target);
                  }} />
                  <div className="composer-home-controls">
                    <div className="composer-agent-chip-slot composer-agent-chip-slot--home">
                      <Tooltip content={props.uploading ? t("uploading") : t("addAttachment")}>
                        <button type="button" className="composer-action-btn" aria-label={t("addAttachment")} disabled={props.busy || props.uploading} onClick={() => props.fileInputRef.current?.click()}>
                          {props.uploading ? <Loader2 size={15} className="animate-spin" /> : <Plus size={15} />}
                        </button>
                      </Tooltip>
                    </div>
                    <div className="composer-actions">
                      <AgentModelSelector mode={mode} scopeKey="schedule" engineId={props.draft.engineId || null} catalog={modelCatalog} selectedPresetId={selectedPresetId} disabled={props.busy} onSelect={(presetId) => {
                        const preset = engineAgentCandidates(modelCatalog, mode, props.draft.engineId).find((item) => item.presetId === presetId);
                        const manual = Boolean(preset && presetId !== defaultPresetId);
                        props.onPatch({ modelPresetId: manual ? presetId : null, model: manual ? preset?.model ?? null : null });
                      }} />
                    </div>
                  </div>
                  <input ref={props.fileInputRef} hidden type="file" multiple accept={agentAttachmentAccept()} onChange={props.onUpload} />
                </div>
              </div>
              {modelUnavailable ? <small className="schedule-field__error">{t("validationModel")}</small> : null}
              {props.draft.attachments.length ? <div className="schedule-attachments">{props.draft.attachments.map((attachment) => <span key={attachment.reference}><FileText size={12} />{attachment.name}<button type="button" aria-label={t("removeAttachment", { name: attachment.name })} onClick={() => props.onRemoveAttachment(attachment.reference)}><X size={11} /></button></span>)}</div> : null}
            </div>
            <ScheduleFrequencyEditor draft={props.draft} editingJob={props.editingJob} onPatch={props.onPatch} onGoHome={props.onGoHome} />
            {props.draft.frequencyMode !== "custom" && !["once", "at"].includes(scheduleRuleKind(props.draft)) ? <div className="schedule-field"><span className="schedule-field__label">{t("activeRange")}</span><div className="schedule-range"><ScheduleDateInput language={language} value={props.draft.activeFrom} ariaLabel={t("activeFrom")} onChange={(activeFrom) => props.onPatch({ activeFrom })} /><span>—</span><ScheduleDateInput language={language} value={props.draft.activeUntil} ariaLabel={t("activeUntil")} onChange={(activeUntil) => props.onPatch({ activeUntil })} />{props.draft.activeFrom || props.draft.activeUntil ? <button type="button" className="schedule-range-clear" aria-label={t("clearActiveRange")} disabled={props.busy} onClick={() => props.onPatch({ activeFrom: "", activeUntil: "" })}><X size={12} /></button> : null}</div></div> : null}
            <div className="schedule-field">
              <span className="schedule-field__label">{t("imDelivery")}</span>
              <div className="schedule-push-row">
                <span><strong>{t("pushResults")}</strong><small>{t("pushHint")}</small></span>
                <div className="schedule-push-controls">
                  {pushAllowed ? null : (
                    <>
                      <Tooltip content={t("imUnavailable")}>
                        <span className="schedule-im-help" role="note" tabIndex={0} aria-label={t("imUnavailable")}><CircleHelp size={15} /></span>
                      </Tooltip>
                      <button type="button" className="schedule-link-btn" disabled={props.busy} onClick={props.onConnectIm}>{t("connectIm")}</button>
                    </>
                  )}
                  <label className={`enterprise-permission-picker__switch${pushAllowed ? "" : " schedule-switch--disabled"}`}>
                    <input type="checkbox" className="settings-switch-input" role="switch" aria-label={t("pushResults")} checked={props.draft.pushIm && pushAllowed} disabled={!pushAllowed} onChange={(event) => props.onPatch({ pushIm: event.target.checked, pushChannel: event.target.checked ? pushTarget?.channel ?? props.draft.pushChannel : null })} />
                    <span className="settings-switch-track" aria-hidden="true"><span className="settings-switch-thumb" /></span>
                  </label>
                </div>
              </div>
              {props.draft.pushIm && pushAllowed ? (
                <div className="schedule-push-target">
                  <Select
                    id={pushChannelId}
                    className="schedule-form-select schedule-form-select--compact"
                    ariaLabel={t("pushChannel")}
                    placeholder={t("pushChannelPlaceholder")}
                    value={pushTarget?.channel ?? ""}
                    disabled={props.busy}
                    onValueChange={(value) => props.onPatch({ pushChannel: value || null })}
                    options={(props.capabilities?.imTargets ?? []).map((target) => ({ value: target.channel, label: localizedImChannelName(language, target.channel, target.recipientLabel) }))}
                  />
                  <span>{pushChannelStale ? t("pushChannelStale") : t("pushChannelHint")}</span>
                </div>
              ) : null}
            </div>
            {props.editingJob ? <p className="schedule-created">{t("createdMeta", { date: formatDateTime(props.editingJob.createdAt, language), source: props.editingJob.source.kind === "im" ? t("sourceIm", { channel: localizedImChannelName(language, props.editingJob.source.channel ?? "", "IM") }) : t("sourceDesktop") })}</p> : null}
          </FormMain>
          {props.editingJob ? <aside className="schedule-history"><h2>{t("history", { count: props.runs.length })}</h2><p className="schedule-field__hint">{props.editingJob.timeZone}</p>{props.runs.length ? <ul>{props.runs.map((run) => <li key={run.id}><button type="button" onClick={() => props.onOpenRun(run)}><span>{formatDateTime(run.triggeredAt, language, props.editingJob!.timeZone)}<small className="schedule-history__meta">{run.trigger === "scheduled" ? run.ordinal ? t("automaticOrdinal", { count: run.ordinal }) : t("scheduledTrigger") : t("manualRunNote")}</small></span><strong className={`schedule-run-status schedule-run-status--${run.status}`}>{scheduleRunStatusLabel(run.status, t)}</strong></button></li>)}</ul> : <p className="schedule-empty-copy">{t("noHistory")}</p>}</aside> : null}
        </div>
      </div>
    </div>
  );
}

export function ScheduleFrequencyEditor(props: { draft: EnterpriseScheduleDraft; editingJob?: EnterpriseScheduleJob | null; onPatch: (partial: Partial<EnterpriseScheduleDraft>) => void; onGoHome?: () => void }) {
  const { language, t } = useScheduleTranslation();
  const mode = props.draft.frequencyMode;
  const options: Array<{ value: EnterpriseScheduleDraft["frequencyMode"]; label: string }> = [
    { value: "period", label: t("modePeriod") },
    { value: "interval", label: t("modeInterval") },
    { value: "once", label: t("modeOnce") },
    { value: "custom", label: t("modeCustom") }
  ];
  const showWeekdays = mode === "interval" || (mode === "period" && props.draft.period === "weekly");
  return (
    <div className="schedule-field">
      <span className="schedule-field__label">{t("frequency")}</span>
      <div className="schedule-freq-controls">
        <div className="schedule-freq-tabs" role="tablist" aria-label={t("frequency")}>{options.map((option) => <button key={option.value} type="button" role="tab" aria-selected={mode === option.value} className={`schedule-freq-tab${mode === option.value ? " schedule-freq-tab--active" : ""}`} onClick={() => props.onPatch(patchScheduleFrequencyMode(option.value, props.draft))}>{option.label}</button>)}</div>
        <ScheduleRuleHelp onGoHome={props.onGoHome} />
      </div>
      <div className="schedule-freq-stack">
        {mode !== "custom" ? <div className="schedule-freq-row">
          {mode === "period" ? (
            <Select
              className="schedule-form-select schedule-form-select--compact"
              ariaLabel={t("period")}
              value={props.draft.period}
              onValueChange={(value) => props.onPatch(patchSchedulePeriod(value as SchedulePeriod, props.draft.weekdays))}
              options={[
                { value: "daily", label: t("daily") },
                { value: "weekly", label: t("weekly") },
                { value: "monthly", label: t("monthly") }
              ]}
            />
          ) : null}
          {mode === "period" && props.draft.period === "monthly" ? <label className="schedule-inline-field"><input className="schedule-input schedule-input--number" type="number" min={1} max={31} aria-label={t("monthDay")} value={props.draft.monthDay} onChange={(event) => props.onPatch({ monthDay: clamp(Number(event.target.value), 1, 31) })} /> {t("dayUnit")}</label> : null}
          {mode === "interval" ? <label className="schedule-inline-field">{t("every")} <input className="schedule-input schedule-input--number" type="number" min={1} max={720} aria-label={t("intervalHours")} value={props.draft.intervalHours} onChange={(event) => props.onPatch({ intervalHours: clamp(Number(event.target.value), 1, 720) })} /> {t("hourUnit")}</label> : null}
          {mode === "once" ? <ScheduleDateInput className="schedule-date--field" inputClassName="schedule-input schedule-input--compact" language={language} value={props.draft.onceDate} ariaLabel={t("onceDate")} onChange={(onceDate) => props.onPatch({ onceDate })} /> : null}
          {(mode === "period" || mode === "once") ? <input className="schedule-input schedule-input--compact" aria-label={t("runTime")} type="time" lang={language} value={props.draft.time} onChange={(event) => props.onPatch({ time: event.target.value })} /> : null}
          <span className="schedule-field__hint">{props.draft.timeZone}</span>
        </div> : null}
        {mode === "custom" ? <ScheduleExpressionEditor draft={props.draft} editingJob={props.editingJob ?? null} onPatch={props.onPatch} /> : null}
        {showWeekdays ? <div className="schedule-weekday-row" role="group" aria-label={t("weekdayConstraint")}>{SCHEDULE_WEEKDAYS.map((day) => <button key={day.value} type="button" aria-pressed={props.draft.weekdays.includes(day.value)} className={`schedule-weekday-chip${props.draft.weekdays.includes(day.value) ? " schedule-weekday-chip--active" : ""}`} onClick={() => props.onPatch({ weekdays: toggleScheduleWeekday(props.draft.weekdays, day.value) })}>{t(day.labelKey)}</button>)}</div> : null}
      </div>
    </div>
  );
}

function ScheduleRuleHelp(props: { onGoHome?: () => void }) {
  const { t } = useScheduleTranslation();
  const id = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const popover = useRef<HTMLDivElement>(null);
  const home = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const [position, setPosition] = useState({ left: 12, top: 12 });
  useLayoutEffect(() => {
    if (!open || !trigger.current || !popover.current) return;
    const rect = trigger.current.getBoundingClientRect(), bounds = popover.current.getBoundingClientRect();
    const below = window.innerHeight - rect.bottom - 12;
    setPosition({ left: Math.max(12, Math.min(rect.left, window.innerWidth - bounds.width - 12)),
      top: Math.max(12, below >= bounds.height + 8 ? rect.bottom + 8 : Math.min(rect.top - bounds.height - 8, window.innerHeight - bounds.height - 12)) });
    (home.current?.disabled ? popover.current : home.current)?.focus();
  }, [open, t]);
  useEffect(() => {
    if (!open) return;
    const outside = (event: PointerEvent) => {
      if (event.target instanceof Node && !trigger.current?.contains(event.target) && !popover.current?.contains(event.target)) setOpen(false);
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key === "Escape") { event.preventDefault(); setOpen(false); trigger.current?.focus(); }
    };
    const hide = () => setOpen(false);
    const scroll = (event: Event) => { if (!(event.target instanceof Node) || !popover.current?.contains(event.target)) hide(); };
    window.addEventListener("pointerdown", outside);
    window.addEventListener("keydown", escape);
    window.addEventListener("resize", hide);
    window.addEventListener("scroll", scroll, true);
    return () => {
      window.removeEventListener("pointerdown", outside); window.removeEventListener("keydown", escape);
      window.removeEventListener("resize", hide); window.removeEventListener("scroll", scroll, true);
    };
  }, [open]);
  return <>
    <button ref={trigger} type="button" className="schedule-rule-help-button" aria-label={t("ruleHelpLabel")}
      aria-haspopup="dialog" aria-expanded={open} aria-controls={open ? id : undefined} onClick={() => setOpen(value => !value)}>
      <CircleHelp size={15} aria-hidden="true" />
    </button>
    {open ? createPortal(<div ref={popover} id={id} role="dialog" aria-label={t("ruleHelpLabel")} tabIndex={-1}
      className="schedule-rule-help-popover" style={position} onBlur={event => {
        if (event.relatedTarget instanceof Node && !popover.current?.contains(event.relatedTarget) && !trigger.current?.contains(event.relatedTarget)) setOpen(false);
      }}>
      <p>{t("ruleHelpText")}</p>
      <button ref={home} type="button" className="schedule-rule-help-home" disabled={!props.onGoHome}
        onClick={() => { setOpen(false); props.onGoHome?.(); }}>{t("ruleHelpGoHome")}</button>
    </div>, document.body) : null}
  </>;
}

function useScheduleClock(): Date {
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    const timer = window.setInterval(() => setNow(new Date()), 30_000);
    return () => window.clearInterval(timer);
  }, []);
  return now;
}

function scheduleDuration(milliseconds: number, t: ScheduleTranslate): string {
  const seconds = Math.max(0, Math.floor(milliseconds / 1000));
  return seconds < 60 ? t("durationSeconds", { count: seconds })
    : t("durationMinutes", { minutes: Math.floor(seconds / 60), seconds: seconds % 60 });
}

export function scheduleDraftRuleError(draft: EnterpriseScheduleDraft): string | null {
  try {
    // Formatting + parsing also validates the simple editors against the same contract.
    const expression = scheduleExpressionFromDraft(draft);
    parseScheduleExpression(formatScheduleExpression(expression));
    return null;
  } catch (error) {
    const issue = (error as { issues?: Array<{ path?: unknown[]; message?: string }> })?.issues?.[0];
    if (issue?.message) return `${issue.path?.length ? issue.path.join(".") + ": " : ""}${issue.message}`;
    return error instanceof Error ? error.message.slice(0, 500) : String(error);
  }
}

export function ScheduleExpressionEditor(props: {
  draft: EnterpriseScheduleDraft; editingJob: EnterpriseScheduleJob | null;
  onPatch: (partial: Partial<EnterpriseScheduleDraft>) => void;
}) {
  const { language, t } = useScheduleTranslation();
  const validation = useMemo(() => {
    const error = scheduleDraftRuleError(props.draft);
    return error ? { error, expression: null } : { error: null, expression: scheduleExpressionFromDraft(props.draft) };
  }, [props.draft]);
  const value = scheduleExpressionTextFromDraft(props.draft);
  return <div className="schedule-expression">
    <label className="schedule-field"><span className="schedule-field__label">{t("ruleInput")}</span>
      <textarea className="schedule-input schedule-expression__input" aria-label={t("ruleInput")}
        aria-invalid={Boolean(validation.error)} value={value}
        rows={8} spellCheck={false} maxLength={20_000}
        onChange={event => props.onPatch({ customExpression: event.target.value })} />
    </label>
    <div className="schedule-expression__validation" aria-live="polite">
      {validation.error ? <p className="schedule-field__error" role="status">{t("ruleInputInvalid", { message: validation.error })}</p>
        : <p className="schedule-field__hint">{t("ruleInputValid", { timeZone: validation.expression!.timeZone })}</p>}

    </div>
  </div>;
}

export function ScheduleJobTiming(props: { job: EnterpriseScheduleJob; now?: Date }) {
  const { language, t } = useScheduleTranslation();
  const clock = useScheduleClock();
  const now = props.now ?? clock, job = props.job;
  const overdue = scheduleJobIsOverdue(job, now);
  return <span className={`schedule-job-row__next${overdue ? " schedule-job-row__next--overdue" : ""}`}>
    {job.status === "ended" ? t(job.runningCount > 0 ? "endingCurrentRun" : job.endReason === "limit" ? "endedByLimit" : job.endReason === "schedule" ? "endedBySchedule" : "endedSection")
      : job.status === "paused" ? t(job.runningCount > 0 ? "pausedRunning" : "pausedSection")
      : job.runningCount > 0 ? t("currentConcurrency", { count: job.runningCount })
      : overdue ? <><strong>{t("overdue")}</strong><small>{t("overdueDetail", { date: formatDateTime(job.nextRunAt!, language, job.timeZone), duration: scheduleDuration(now.getTime() - Date.parse(job.nextRunAt!), t) })}</small></>
      : job.nextRunAt ? t("nextRun", { date: formatDateTime(job.nextRunAt, language, job.timeZone) }) : t("waitingForServer")}
  </span>;
}

export function ScheduleSavedSummary(props: { job: EnterpriseScheduleJob; runs: EnterpriseScheduleRun[] }) {
  const { t } = useScheduleTranslation();
  const job = props.job, totals = scheduleRunTotals(job, props.runs);
  return <div className="schedule-saved-summary" aria-label={t("savedSchedule")}>
    <strong>{t("savedSchedule")} · {scheduleRuleLabel(job.rule, t)}</strong>
    <span>{job.maxRuns != null ? t("maxAutomaticRuns", { count: job.maxRuns }) : t("unlimitedRuns")} · {job.timeZone}</span>
    <span>{job.maxRuns != null ? t("automaticProgress", { count: totals.started, limit: job.maxRuns }) : t("automaticStarted", { count: totals.started })} · {t("automaticResults", totals)}</span>
    <ScheduleJobTiming job={job} />
    <small>{t("localResults")}{job.delivery.enabled ? ` · ${t("pushedTo", { channel: job.delivery.recipientLabel ?? job.delivery.channel ?? "IM" })}` : ""}</small>
    <small>{t("manualCountHint")}</small>
  </div>;
}

function ScheduleLifecycleActions(props: { job: EnterpriseScheduleJob; busy: boolean; onAction: (action: "pause" | "resume" | "end") => void }) {
  const { t } = useScheduleTranslation();
  if (props.job.status === "ended") return null;
  const paused = props.job.status === "paused";
  return (
    <div className="schedule-job-actions">
      <Button size="sm" disabled={props.busy} title={t(paused ? "resumeHelp" : "pauseHelp")} onClick={(event) => { event.stopPropagation(); props.onAction(paused ? "resume" : "pause"); }}>
        {t(paused ? "resume" : "pause")}
      </Button>
      <Button size="sm" disabled={props.busy} title={t("endHelp")} onClick={(event) => { event.stopPropagation(); props.onAction("end"); }}>{t("end")}</Button>
    </div>
  );
}

function ScheduleJobSection(props: { title: string; jobs: EnterpriseScheduleJob[]; projects: Array<{ id: string; name: string }>; capabilities: EnterpriseScheduleCapabilities | null; batchMode: boolean; selectedIds: string[]; onToggle: (id: string) => void; onOpen: (job: EnterpriseScheduleJob) => void; busy: boolean; onLifecycle: (job: EnterpriseScheduleJob, action: "pause" | "resume" | "end") => void }) {
  const { language, t } = useScheduleTranslation();
  if (!props.jobs.length) return null;
  return (
    <section className="schedule-section">
      <h2>{props.title}</h2>
      <ul>
        {props.jobs.map((job) => {
          const project = props.projects.find((item) => item.id === job.projectId)?.name;
          const selectable = props.batchMode && !job.system;
          return (
            <li key={job.id}>
              <div
                className={`schedule-job-row schedule-job-row--${job.status}${props.batchMode ? " schedule-job-row--batch" : ""}${selectable ? " schedule-job-row--selectable" : ""}`}
                onClick={selectable ? () => props.onToggle(job.id) : undefined}
              >
                {props.batchMode ? (
                  <input
                    type="checkbox"
                    aria-label={t("selectJob", { name: job.name })}
                    checked={props.selectedIds.includes(job.id)}
                    disabled={props.busy || job.system}
                    onClick={(event) => event.stopPropagation()}
                    onChange={() => props.onToggle(job.id)}
                  />
                ) : null}
                <button
                  type="button"
                  className="schedule-job-row__main"
                  onClick={(event) => {
                    if (props.batchMode) return;
                    event.stopPropagation();
                    props.onOpen(job);
                  }}
                >
                  <strong>{job.name}{job.system ? " · " + t("protectedTask") : ""}</strong>
                  <span>
                    {[project, scheduleRuleLabel(job.rule, t), job.maxRuns != null ? t("maxAutomaticRuns", { count: job.maxRuns }) : null, job.source.kind === "im" ? t("sourceChannel", { channel: localizedImChannelName(language, job.source.channel ?? "", "IM") }) : null].filter(Boolean).join(" · ")}
                    <ScheduleJobDelivery delivery={job.delivery} capabilities={props.capabilities} />
                  </span>
                </button>
                <ScheduleJobTiming job={job} />
                {!props.batchMode && !job.system ? <ScheduleLifecycleActions job={job} busy={props.busy} onAction={(action) => props.onLifecycle(job, action)} /> : null}
              </div>
            </li>
          );
        })}
      </ul>
    </section>
  );
}

export function ScheduleJobDelivery(props: { delivery: EnterpriseScheduleDelivery; capabilities: EnterpriseScheduleCapabilities | null }) {
  const { language, t } = useScheduleTranslation();
  if (!props.delivery.enabled || !props.delivery.channel) return null;
  const channel = localizedImChannelName(language, props.delivery.channel, props.delivery.recipientLabel ?? props.delivery.channel);
  // The task keeps running after its channel drops, so the card only marks the delivery as lost.
  const connected = props.capabilities?.imTargets.some((target) => target.channel === props.delivery.channel) ?? false;
  return <span className={connected ? undefined : "schedule-job-row__push--disconnected"}>{` · ${connected ? t("pushedTo", { channel }) : t("pushedToDisconnected", { channel })}`}</span>;
}

function ScheduleRunFilter(props: { filters: ScheduleRunFilters; onChange: (filters: ScheduleRunFilters) => void }) {
  const { t } = useScheduleTranslation();
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const panelId = useId();
  const active = scheduleRunFiltersActive(props.filters);

  useEffect(() => {
    if (!open) return;
    function onPointerDown(event: PointerEvent) {
      if (!rootRef.current?.contains(event.target as Node)) setOpen(false);
    }
    function onKeyDown(event: KeyboardEvent) {
      if (event.key === "Escape") setOpen(false);
    }
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open]);

  function toggleStatus(status: EnterpriseScheduleRun["status"]) {
    const statuses = props.filters.statuses.includes(status)
      ? props.filters.statuses.filter((item) => item !== status)
      : [...props.filters.statuses, status];
    props.onChange({ ...props.filters, statuses });
  }

  return (
    <div className="schedule-run-filter" ref={rootRef}>
      <button
        type="button"
        className={`schedule-run-filter__button${active ? " schedule-run-filter__button--active" : ""}`}
        aria-label={t("filterRuns")}
        aria-expanded={open}
        aria-pressed={active}
        aria-controls={panelId}
        onClick={() => setOpen((value) => !value)}
      >
        <Filter size={15} aria-hidden="true" />
      </button>
      {open ? (
        <div className="schedule-run-filter__panel" id={panelId} role="dialog" aria-label={t("filterRuns")}>
          <div className="schedule-run-filter__group">
            <span>{t("status")}</span>
            <div className="schedule-run-filter__options" role="group" aria-label={t("status")}>
              <button type="button" aria-pressed={props.filters.statuses.length === 0} onClick={() => props.onChange({ ...props.filters, statuses: [] })}>{t("filterAll")}</button>
              {SCHEDULE_RUN_STATUSES.map((status) => (
                <button key={status} type="button" aria-pressed={props.filters.statuses.includes(status)} onClick={() => toggleStatus(status)}>{scheduleRunStatusLabel(status, t)}</button>
              ))}
            </div>
          </div>
          <div className="schedule-run-filter__group">
            <span>{t("triggerSource")}</span>
            <div className="schedule-run-filter__options" role="radiogroup" aria-label={t("triggerSource")}>
              <button type="button" role="radio" aria-checked={props.filters.trigger === "all"} onClick={() => props.onChange({ ...props.filters, trigger: "all" })}>{t("filterAll")}</button>
              {SCHEDULE_RUN_TRIGGERS.map((trigger) => (
                <button key={trigger} type="button" role="radio" aria-checked={props.filters.trigger === trigger} onClick={() => props.onChange({ ...props.filters, trigger })}>{scheduleRunTriggerLabel(trigger, t)}</button>
              ))}
            </div>
          </div>
          {active ? <button type="button" className="schedule-run-filter__clear" onClick={() => props.onChange(EMPTY_SCHEDULE_RUN_FILTERS)}>{t("filterClear")}</button> : null}
        </div>
      ) : null}
    </div>
  );
}

export function ScheduleRunList(props: { runs: EnterpriseScheduleRun[]; onOpen: (run: EnterpriseScheduleRun) => void }) {
  const { language, t } = useScheduleTranslation();
  if (!props.runs.length) return <p className="schedule-empty-copy schedule-empty-copy--pad">{t("noMatchingRuns")}</p>;
  const today = new Date();
  const groups = new Map<string, { date: Date; runs: EnterpriseScheduleRun[] }>();
  for (const run of props.runs) {
    const date = new Date(run.triggeredAt);
    const key = date.toDateString();
    const group = groups.get(key) ?? { date, runs: [] };
    group.runs.push(run);
    groups.set(key, group);
  }
  return <div className="schedule-list-wrap">{[...groups].map(([key, group]) => (
    <section key={key} className="schedule-section">
      <h2>{key === today.toDateString() ? t("today") : group.date.toLocaleDateString(language, { month: "numeric", day: "numeric", ...(group.date.getFullYear() !== today.getFullYear() ? { year: "numeric" } as const : {}) })}</h2>
      <ul>{group.runs.map((run) => <li key={run.id}><button type="button" className="schedule-run-row" onClick={() => props.onOpen(run)}>
        <span className="schedule-run-row__name">{run.scheduleName}<span className={`schedule-run-status schedule-run-status--${run.status}`}>{scheduleRunStatusLabel(run.status, t)}</span></span>
        <span className="schedule-run-row__time">{new Date(run.triggeredAt).toLocaleTimeString(language, { hour: "2-digit", minute: "2-digit", hour12: false })}{run.status === "completed" ? <CheckCheck size={14} aria-hidden="true" /> : null}</span>
      </button></li>)}</ul>
    </section>
  ))}</div>;
}

function ScheduleEmpty(props: { onCreate: () => void; onTemplate: (template: EnterpriseScheduleTemplate) => void }) {
  const { t } = useScheduleTranslation();
  return <div className="schedule-empty"><div className="schedule-empty__hero"><span><AlarmClock size={42} /></span><h2>{t("emptyTitle")}</h2><Button variant="primary" className="schedule-add-action" onClick={props.onCreate}><Plus size={14} />{t("addSchedule")}</Button></div><section className="schedule-templates"><h2>{t("templateTitle")}</h2><TemplateGrid onPick={props.onTemplate} /></section></div>;
}

function TemplateGrid(props: { onPick: (template: EnterpriseScheduleTemplate) => void }) {
  const { t } = useScheduleTranslation();
  return <div className="schedule-template-grid">{ENTERPRISE_SCHEDULE_TEMPLATES.map((template) => <button key={template.id} type="button" className="schedule-template-card" onClick={() => props.onPick(template)}><span><CalendarClock size={18} /></span><strong>{t(template.nameKey)}</strong><small>{t(template.summaryKey)}</small></button>)}</div>;
}

function TemplateDialog(props: { open: boolean; onClose: () => void; onPick: (template: EnterpriseScheduleTemplate) => void }) {
  const { t } = useScheduleTranslation();
  return <Modal open={props.open} title={t("addFromTemplate")} closeLabel={t("close")} onClose={props.onClose} className="schedule-template-modal"><TemplateGrid onPick={props.onPick} /></Modal>;
}

export function ScheduleRunErrorNotice(props: { code: string | null; message: string; fallbackLabel: string }) {
  const { t } = useScheduleTranslation();
  const error = normalizeAgentError(props.message, props.code ?? undefined);
  return <div className="schedule-run-detail__error">
    <span>{props.fallbackLabel}</span>
    <strong className="schedule-run-detail__error-text">{props.message.trim().startsWith("{") ? t("supportHint") : redactErrorDiagnostics(error.message)}</strong>
    <ScheduleErrorDetail diagnostic={errorDiagnostics(error)} />
  </div>;
}

export function ScheduleRunArtifactList(props: { artifacts: EnterpriseScheduleRun["artifacts"] }) {
  const { t } = useScheduleTranslation();
  return <section className="schedule-run-artifacts"><h3>{t("artifacts")}</h3>{props.artifacts.length ? <ul>{props.artifacts.map((artifact) => <li key={artifact.id} className="schedule-run-artifact"><AgentFileIconTile name={artifact.name} size="sm" /><span className="schedule-run-artifact__text"><span className="schedule-run-artifact__name">{artifact.name}</span><code>{artifact.url}</code></span></li>)}</ul> : <p>{t("noArtifacts")}</p>}</section>;
}

export function RunDetail(props: { run: EnterpriseScheduleRun | null; timeZone?: string; onClose: () => void; onOpenSession: (run: EnterpriseScheduleRun) => void }) {
  const { language, t } = useScheduleTranslation();
  const run = props.run;
  return <Modal open={Boolean(run)} title={run?.scheduleName ?? t("runRecord")} closeLabel={t("close")} onClose={props.onClose} className="schedule-run-modal" footer={run?.sessionKey ? <Button variant="primary" size="sm" onClick={() => props.onOpenSession(run)}>{t("openSession")}</Button> : undefined}>
    {run ? <div className="schedule-run-detail">
      <div className="schedule-run-overview">
        <div><span>{t("status")}</span><strong className={`schedule-run-status schedule-run-status--${run.status}`}>{scheduleRunStatusLabel(run.status, t)}</strong></div>
        <div>
          <span>{t("triggerSource")}</span>
          <div className="schedule-run-trigger">
            <strong>{run.trigger === "manual" ? t("manualTrigger") : run.trigger === "im" ? t("imTrigger") : t("scheduledTrigger")}</strong>
            {run.trigger !== "scheduled"
              ? <span>{t("manualRunNote")}</span>
              : run.ordinal ? <span>{t("automaticOrdinal", { count: run.ordinal })}</span> : null}
          </div>
        </div>
        <div><span>{t("timeZone")}</span><strong>{props.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone}</strong></div>
        <div><span>{t("plannedAt")}</span><strong>{run.trigger === "scheduled" ? run.scheduledAt ? formatDateTime(run.scheduledAt, language, props.timeZone) : "—" : t("noPlannedManual")}</strong></div>
        <div><span>{t("triggeredAt")}</span><strong>{formatDateTime(run.triggeredAt, language, props.timeZone)}</strong></div>
        <div><span>{t("startedAt")}</span><strong>{run.startedAt ? formatDateTime(run.startedAt, language, props.timeZone) : t("noStart")}</strong></div>
        <div><span>{t("finishedAt")}</span><strong>{run.finishedAt ? formatDateTime(run.finishedAt, language, props.timeZone) : "—"}</strong></div>
        <div><span>{t("duration")}</span><strong>{run.startedAt && run.finishedAt ? scheduleDuration(Date.parse(run.finishedAt) - Date.parse(run.startedAt), t) : "—"}</strong></div>
      </div>
      {run.deliveryStatus !== "not_requested" ? <div className="schedule-run-delivery">
        <div className="schedule-run-delivery__status">
          <span>{t("imDelivery")}</span><strong>{scheduleDeliveryStatusLabel(run.deliveryStatus, t)}</strong>
        </div>
        {run.deliveryError ? <ScheduleErrorDetail diagnostic={errorDiagnostics({ message: run.deliveryError })} /> : null}
      </div> : null}
      {run.errorMessage ? <ScheduleRunErrorNotice code={run.errorCode} message={run.errorMessage} fallbackLabel={t(run.status === "failed" ? "runFailed" : "runReason")} /> : null}
      {run.summary ? <section className="schedule-run-summary"><h3>{t("runSummary")}</h3><p>{run.summary}</p></section> : null}
      <ScheduleRunArtifactList artifacts={run.artifacts} />
      <p className="schedule-field__hint">{t("localResults")}</p>
      <details className="schedule-run-diagnostics">
        <summary>{t("diagnosticDetails")}</summary>
        <p>Session: <code>{run.sessionKey ?? t("serviceNotGenerated")}</code></p>
        <p>EngineRun: <code>{run.engineRunId ?? t("serviceNotGenerated")}</code></p>
      </details>
    </div> : null}
  </Modal>;
}

function ScheduleActionConfirmation(props: { pending: { action: BatchAction; ids: string[] } | null; busy: boolean; onCancel: () => void; onConfirm: () => void }) {
  const { t } = useScheduleTranslation();
  if (props.pending?.action !== "delete" && props.pending?.action !== "end") return null;
  const count = props.pending.ids.length;
  const ending = props.pending.action === "end";
  const message = ending ? t("endMessage", { count }) : count > 1 ? t("deleteMessageMany", { count }) : t("deleteMessage");
  return <ConfirmDialog open title={t(ending ? "endTitle" : "deleteTitle")} message={message} cancelLabel={t("cancel")} confirmLabel={t(ending ? "end" : "delete")} confirmVariant="danger" confirmDisabled={props.busy} onCancel={props.onCancel} onConfirm={props.onConfirm} />;
}

export function validateScheduleDraft(
  draft: EnterpriseScheduleDraft,
  projectIds: string[],
  t: ReturnType<typeof useScheduleTranslation>["t"],
  capabilities: EnterpriseScheduleCapabilities | null = null,
): string | null {
  if (!draft.name.trim() || !draft.prompt.trim()) return t("validationRequired");
  if (draft.projectId && !projectIds.includes(draft.projectId)) return t("validationProject");
  if (draft.activeFrom && draft.activeUntil && draft.activeUntil < draft.activeFrom) return t("validationRange");
  if (scheduleRuleKind(draft) === "once" && (!isValidLocalDate(draft.onceDate) || !/^(?:[01]\d|2[0-3]):[0-5]\d$/u.test(draft.time))) return t("validationOnce");
  const ruleError = scheduleDraftRuleError(draft);
  if (ruleError) return t("ruleInputInvalid", { message: ruleError });
  if (draft.pushIm && !resolveScheduleImTarget(capabilities, draft.pushChannel)) return t("validationPushChannel");
  return null;
}

function isValidLocalDate(value: string): boolean {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/u.exec(value);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const candidate = new Date(Date.UTC(year, month - 1, day));
  return candidate.getUTCFullYear() === year
    && candidate.getUTCMonth() === month - 1
    && candidate.getUTCDate() === day;
}

export interface ScheduleListPage<T> {
  items: T[];
  page: number;
  pageSize: number;
  total: number;
  totalPages: number;
  hasNext: boolean;
  hasPrev: boolean;
}

/** Slice an already filtered schedule list. Page size stays fixed at 10. */
export function paginateScheduleList<T>(
  items: readonly T[],
  page: number,
  pageSize = SCHEDULE_LIST_PAGE_SIZE
): ScheduleListPage<T> {
  const size = Math.max(1, Math.floor(pageSize));
  const total = items.length;
  const totalPages = Math.max(1, Math.ceil(total / size));
  const current = clamp(Math.floor(Number.isFinite(page) ? page : 1), 1, totalPages);
  const start = (current - 1) * size;
  return {
    items: items.slice(start, start + size),
    page: current,
    pageSize: size,
    total,
    totalPages,
    hasNext: current < totalPages,
    hasPrev: current > 1
  };
}

function ScheduleListPagination(props: { page: ScheduleListPage<unknown>; onPageChange: (page: number) => void }) {
  const { t } = useScheduleTranslation();
  if (props.page.totalPages <= 1) return null;
  return (
    <nav className="schedule-pagination" aria-label={t("paginationLabel")}>
      <Button size="sm" aria-label={t("previousPage")} disabled={!props.page.hasPrev} onClick={() => props.onPageChange(props.page.page - 1)}>{t("previousPage")}</Button>
      <span>{t("pageStatus", { page: props.page.page, totalPages: props.page.totalPages })}</span>
      <Button size="sm" aria-label={t("nextPage")} disabled={!props.page.hasNext} onClick={() => props.onPageChange(props.page.page + 1)}>{t("nextPage")}</Button>
    </nav>
  );
}

function toggleId(ids: string[], id: string): string[] {
  return ids.includes(id) ? ids.filter((value) => value !== id) : [...ids, id];
}

function newIdempotencyKey(): string {
  return globalThis.crypto.randomUUID();
}

function clamp(value: number, minimum: number, maximum: number): number {
  return Math.min(maximum, Math.max(minimum, Number.isFinite(value) ? value : minimum));
}

function formatDateTime(value: string, language: "zh-CN" | "en-US", timeZone?: string): string {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? "—" : date.toLocaleString(language, { hour12: false, ...(timeZone ? { timeZone } : {}) });
}

function scheduleSearchMatch(query: string, values: string[]): boolean {
  const needle = query.trim().toLowerCase();
  if (!needle) return true;
  return values.some((value) => value.toLowerCase().includes(needle));
}


export const SCHEDULE_RUN_STATUSES: Array<EnterpriseScheduleRun["status"]> = [
  "triggered",
  "running",
  "completed",
  "failed",
  "cancelled",
  "skipped"
];

export const SCHEDULE_RUN_TRIGGERS: Array<EnterpriseScheduleRun["trigger"]> = ["scheduled", "manual", "im"];

export interface ScheduleRunFilters {
  statuses: Array<EnterpriseScheduleRun["status"]>;
  trigger: "all" | EnterpriseScheduleRun["trigger"];
}

export const EMPTY_SCHEDULE_RUN_FILTERS: ScheduleRunFilters = { statuses: [], trigger: "all" };

export function scheduleRunFiltersActive(filters: ScheduleRunFilters): boolean {
  return filters.statuses.length > 0 || filters.trigger !== "all";
}

export function scheduleRunTriggerLabel(trigger: EnterpriseScheduleRun["trigger"], t: ScheduleTranslate): string {
  if (trigger === "manual") return t("manualTrigger");
  if (trigger === "im") return t("imTrigger");
  return t("scheduledTrigger");
}

export function filterScheduleRuns(
  runs: readonly EnterpriseScheduleRun[],
  query: string,
  filters: ScheduleRunFilters
): EnterpriseScheduleRun[] {
  return runs.filter((run) => {
    if (filters.statuses.length > 0 && !filters.statuses.includes(run.status)) return false;
    if (filters.trigger !== "all" && run.trigger !== filters.trigger) return false;
    return scheduleSearchMatch(query, [run.scheduleName, run.summary ?? "", run.errorMessage ?? ""]);
  });
}


function intentKey(
  intent: { current: { fingerprint: string; key: string } | null },
  fingerprint: string
): string {
  if (intent.current?.fingerprint === fingerprint) return intent.current.key;
  const key = newIdempotencyKey();
  intent.current = { fingerprint, key };
  return key;
}
