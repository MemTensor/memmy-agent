import { SkillPageTiming } from "./skill-page-timing.js";
import {PanelLogsOutputSchema,PanelLogDetailOutputSchema,type PanelLogsInput,type PanelLogsOutput,type PanelLogDetailOutput} from "@memmy/local-api-contracts";
import {PanelStatsOutputSchema,PanelOverviewStatsOutputSchema,type PanelStatsOutput,type PanelOverviewStatsOutput} from "@memmy/local-api-contracts";
import { PanelBrowseClient, type SkillBrowseEvents } from "./panel-browse-client.js";
import { readProjectRecallItem, type ProjectRecallDetail } from "./project-memory-reader.js";
import { FieldPanelOutputSchema, type FieldPanelInput, type FieldPanelOutput, PanelBrowseOutputSchema } from "@memmy/local-api-contracts";
import { PanelTaskSummariesOutputSchema, type PanelTaskSummariesOutput } from "@memmy/local-api-contracts";
import {
  CloseSessionInputSchema,
  CloseSessionOutputSchema,
  CompleteTurnInputSchema,
  CompleteTurnOutputSchema,
  AddMemoryInputSchema,
  AddMemoryOutputSchema,
  DeleteMemoryOutputSchema,
  SkillLearningOutputSchema, type SkillLearningInput, type SkillLearningOutput,
  SkillArchiveStateOutputSchema,
  DeletePanelTaskOutputSchema,
  GetMemoryOutputSchema,
  MemoryApiLogsInputSchema,
  MemoryApiLogsOutputSchema,
  MemoryHealthSnapshotSchema,
  MemoryProcessingStatusInputSchema,
  MemoryProcessingStatusOutputSchema,
  MemoryReloadConfigInputSchema,
  MemoryReloadConfigOutputSchema,
  RecallEvidenceOutputSchema,
  OpenSessionInputSchema,
  OpenSessionOutputSchema,
  PanelAnalysisOutputSchema,
  PanelItemsInputSchema,
  PanelItemsOutputSchema,
  PanelOverviewOutputSchema,
  PanelTasksInputSchema,
  PanelTasksOutputSchema,
  SearchInputSchema,
  SearchOutputSchema,
  StartTurnInputSchema,
  StartTurnOutputSchema,
  RetryMemoryProcessingOutputSchema,
  type CloseSessionInput,
  type CloseSessionOutput,
  type CompleteTurnInput,
  type CompleteTurnOutput,
  type AddMemoryInput,
  type AddMemoryOutput,
  type DeleteMemoryOutput,
  type DeletePanelTaskOutput,
  type GetMemoryOutput,
  type MemoryApiLogsInput,
  type MemoryApiLogsOutput,
  type MemoryHealthSnapshot,
  type MemoryProcessingStatusOutput,
  type MemoryReloadConfigInput,
  type MemoryReloadConfigOutput,
  type RecallEvidenceOutput,
  type ProjectRecallReference,
  type ProjectRecallScope,
  type OpenSessionInput,
  type OpenSessionOutput,
  type PanelAnalysisOutput,
  type PanelItemsInput,
  type PanelItemsOutput,
  type PanelOverviewOutput,
  type PanelTasksInput,
  type PanelTasksOutput,
  type SearchInput,
  type SearchOutput,
  type StartTurnInput,
  type StartTurnOutput,
  type RetryMemoryProcessingOutput,
  type RuntimeConfig
} from "@memmy/local-api-contracts";
import { ApiRequestError, requestJson } from "./http.js";
import { z } from "zod";
import { PanelRequestQueue } from "./panel-request-queue.js";

const ApproveObservedSkillOutputSchema = z.object({ id: z.string(), status: z.literal("activated"), serverTime: z.string() });
const UpdateObservedSkillOutputSchema = ApproveObservedSkillOutputSchema.extend({ version: z.number().int().positive() });

export const MEMORY_RUNTIME_ENDPOINTS = [
  "GET /api/v1/health",
  "POST /api/v1/admin/reload-config",
  "POST /api/v1/sessions/open",
  "POST /api/v1/sessions/:sessionId/close",
  "POST /api/v1/turns/start",
  "POST /api/v1/turns/:turnId/complete",
  "POST /api/v1/memory/search",
  "POST /api/v1/memory/add",
  "POST /api/v1/evidence/skills/:id/approve",
  "PATCH /api/v1/evidence/skills/:id",
  "POST /api/v1/memory/processing/status",
  "POST /api/v1/memory/:id/processing/retry",
  "POST /api/v1/skills/learning/retry",
  "GET /api/v1/memory/:id",
  "DELETE /api/v1/memory/:id",
  "GET /api/v1/memory/recalls/:queryId",
  "GET /api/v1/memory/logs",
  "POST /api/v1/panel/fields",
  "POST /api/v1/panel/browse",
  "GET /api/v1/panel/stats",
  "GET /api/v1/panel/overview-stats",
  "POST /api/v1/panel/logs",
  "GET /api/v1/panel/logs/:id",
  "GET /api/v1/panel/memory/:id",
  "GET /api/v1/panel/overview",
  "GET /api/v1/panel/analysis",
  "GET /api/v1/panel/items",
  "GET /api/v1/panel/tasks",
  "GET /api/v1/panel/task-summaries",
  "DELETE /api/v1/panel/tasks/:id"
] as const;

/** Skill status after an archive or reactivate from the panel. */
export interface SkillArchiveState {
  ok: true;
  id: string;
  status: "activated" | "resolving" | "archived" | "deleted";
  serverTime: string;
}

export interface MemoryRuntimeClient {
  panelFields?(input: FieldPanelInput, signal?: AbortSignal): Promise<FieldPanelOutput>;
  prefetchPanel?(section:string,signal:AbortSignal):Promise<boolean | void>;
  listPanelLogs?(input:PanelLogsInput,signal?:AbortSignal):Promise<PanelLogsOutput>;
  getPanelLogDetail?(id:number,signal?:AbortSignal):Promise<PanelLogDetailOutput>;
  getPanelStats?(signal?:AbortSignal):Promise<PanelStatsOutput>;
  getPanelOverviewStats?(signal?:AbortSignal):Promise<PanelOverviewStatsOutput>;
  resetPanelView?(section?:string):void;
  refreshPanelView?(section:string):void;
  checkPanelView?(section:string,signal?:AbortSignal):Promise<{updated:boolean}>;
  health(signal?: AbortSignal): Promise<MemoryHealthSnapshot>;
  reloadConfig(input?: MemoryReloadConfigInput): Promise<MemoryReloadConfigOutput>;
  openSession(input: OpenSessionInput): Promise<OpenSessionOutput>;
  closeSession(sessionId: string, input: CloseSessionInput): Promise<CloseSessionOutput>;
  startTurn(input: StartTurnInput): Promise<StartTurnOutput>;
  completeTurn(turnId: string, input: CompleteTurnInput): Promise<CompleteTurnOutput>;
  search(input: SearchInput): Promise<SearchOutput>;
  addMemory(input: AddMemoryInput): Promise<AddMemoryOutput>;
  getMemory(id: string, signal?:AbortSignal): Promise<GetMemoryOutput>;
  getPanelMemory?(id:string, signal?:AbortSignal):Promise<GetMemoryOutput>;
  deleteMemory(id: string): Promise<DeleteMemoryOutput>;
  approveObservedSkill?(id: string): Promise<{ id: string; status: "activated"; serverTime: string }>;
  manageRecordedSkill?(id: string, action: "archive" | "reactivate" | "delete"): Promise<void>;
  retrySkillLearning?(input: SkillLearningInput): Promise<SkillLearningOutput>;
  archiveSkill?(id: string): Promise<SkillArchiveState>;
  reactivateSkill?(id: string): Promise<SkillArchiveState>;
  updateObservedSkill?(id: string, input: { body: string; expectedVersion: number }): Promise<{ id: string; status: "activated"; version: number; serverTime: string }>;
  recallEvidence(queryId: string): Promise<RecallEvidenceOutput>;
  readProjectRecallItem?(scope: ProjectRecallScope, memory: ProjectRecallReference, signal?: AbortSignal): Promise<ProjectRecallDetail>;
  getMemoryProcessingStatus(memoryIds: string[]): Promise<MemoryProcessingStatusOutput>;
  retryMemoryProcessing(id: string): Promise<RetryMemoryProcessingOutput>;
  listMemoryLogs(input: MemoryApiLogsInput, signal?: AbortSignal): Promise<MemoryApiLogsOutput>;
  getPanelOverview(): Promise<PanelOverviewOutput>;
  getPanelAnalysis(): Promise<PanelAnalysisOutput>;
  countSkills?(input: PanelItemsInput, signal: AbortSignal): Promise<number>;
  listPanelItems(input: PanelItemsInput, signal?: AbortSignal, events?: SkillBrowseEvents): Promise<PanelItemsOutput>;
  listPanelTaskSummaries?(input: PanelTasksInput, signal?: AbortSignal): Promise<PanelTaskSummariesOutput | PanelTasksOutput>;
  listPanelTasks(input: PanelTasksInput, signal?: AbortSignal): Promise<PanelTasksOutput>;
  deletePanelTask(id: string): Promise<DeletePanelTaskOutput>;
}

export function createHttpMemoryRuntimeClient(config: RuntimeConfig): MemoryRuntimeClient {
  const panelQueue = new PanelRequestQueue(2, true);
  const browse = new PanelBrowseClient((input, signal, trace) => panelQueue.request(
    `browse:${JSON.stringify(input)}`,
    (sharedSignal, span) => {
      const send = (header?: string, received?: (response: Response) => void) => requestJson({
        config, path: "/api/v1/panel/browse", schema: PanelBrowseOutputSchema, body: input, received,
        init: { signal: sharedSignal, ...(header && { headers: { "x-memmy-skill-trace": header } }) }
      });
      return span ? span.send(input.op, sharedSignal, send) : send();
    },
    signal, trace
  ), isUnsupportedPanelRoute);
  const invalidatePanel = () => {
    // Retire old statistics/details before new-generation listeners subscribe.
    panelQueue.clear();
    browse.reset();
    if (typeof window !== "undefined") window.dispatchEvent(new Event("memmy-panel-invalidated"));
  };
  return {
    async panelFields(input, signal) {
      return requestJson({ config, path: "/api/v1/panel/fields", schema: FieldPanelOutputSchema, body: input, init: { signal } });
    },
    async prefetchPanel(section,signal) {
      if (browse.hasView(section)) return true;
      if (!panelQueue.idle || !browse.idle) return false;
      const input = section === "tasks" ? {page:1} : {
        layer:section as PanelItemsInput["layer"],page:1,
        ...(section === "UserMemory" ? {userSummary:true} : {})
      };
      const timing = section === "Skill" ? new SkillPageTiming("prefetch", 0, 1) : undefined;
      timing?.submit();
      try {
        const result = await browse.list(section,input,signal,timing ? { timing, recovering() {}, invalidate() {} } : undefined);
        timing?.end("completed", result?.page);
        return true;
      } catch (error) {
        timing?.end(signal?.aborted ? "cancelled" : "failed");
        throw error;
      }
    },
    listPanelLogs:(input,callerSignal)=>panelQueue.request(`panel:logs:${JSON.stringify(input)}`,signal=>requestJson({config,path:"/api/v1/panel/logs",schema:PanelLogsOutputSchema,body:input,init:{signal}}),callerSignal),
    getPanelLogDetail:(id,callerSignal)=>panelQueue.request(`panel:log:${id}`,signal=>requestJson({config,path:`/api/v1/panel/logs/${id}`,schema:PanelLogDetailOutputSchema,init:{signal}}),callerSignal),
    getPanelStats:callerSignal=>panelQueue.request("panel:stats",signal=>requestJson({config,path:"/api/v1/panel/stats",schema:PanelStatsOutputSchema,init:{signal}}),callerSignal),
    getPanelOverviewStats:callerSignal=>panelQueue.request("panel:overview-stats",signal=>requestJson({config,path:"/api/v1/panel/overview-stats",schema:PanelOverviewStatsOutputSchema,init:{signal}}),callerSignal),
    resetPanelView: section => { if (!section) panelQueue.clear(); browse.reset(section); },
    refreshPanelView: section => browse.refresh(section),
    checkPanelView: (section, signal) => browse.check(section, signal),
    async health(signal) {
      return requestJson({ config, path: "/api/v1/health", schema: MemoryHealthSnapshotSchema, init: { signal } });
    },

    async reloadConfig(input = {}) {
      return requestJson({
        config,
        path: "/api/v1/admin/reload-config",
        schema: MemoryReloadConfigOutputSchema,
        body: MemoryReloadConfigInputSchema.parse(input)
      });
    },

    async openSession(input) {
      return requestJson({ config, path: "/api/v1/sessions/open", schema: OpenSessionOutputSchema, body: OpenSessionInputSchema.parse(input) });
    },

    async closeSession(sessionId, input) {
      return requestJson({
        config,
        path: `/api/v1/sessions/${encodeURIComponent(sessionId)}/close`,
        schema: CloseSessionOutputSchema,
        body: CloseSessionInputSchema.parse(input)
      });
    },

    async startTurn(input) {
      return requestJson({
        config,
        path: "/api/v1/turns/start",
        schema: StartTurnOutputSchema,
        body: StartTurnInputSchema.parse(input)
      });
    },

    async completeTurn(turnId, input) {
      return requestJson({
        config,
        path: `/api/v1/turns/${encodeURIComponent(turnId)}/complete`,
        schema: CompleteTurnOutputSchema,
        body: CompleteTurnInputSchema.parse(input)
      });
    },

    async search(input) {
      return requestJson({ config, path: "/api/v1/memory/search", schema: SearchOutputSchema, body: SearchInputSchema.parse(input) });
    },

    async addMemory(input) {
      return requestJson({ config, path: "/api/v1/memory/add", schema: AddMemoryOutputSchema, body: AddMemoryInputSchema.parse(input) });
    },

    async getPanelMemory(id, signal) {
      const path = `/api/v1/panel/memory/${encodeURIComponent(id)}`;
      try{return await panelQueue.request(`panel:memory:${id}`, sharedSignal => requestJson({config,path,schema:GetMemoryOutputSchema,init:{signal:sharedSignal}}), signal);}
      // Older backends own getMemory retries; do not wrap this fallback in frontend retries.
      catch(error){if(!isUnsupportedPanelRoute(error))throw error;signal?.throwIfAborted();return this.getMemory(id,signal);}
    },

    async getMemory(id,signal) {
      return requestJson({ config, path: `/api/v1/memory/${encodeURIComponent(id)}`, schema: GetMemoryOutputSchema, init:{signal} });
    },

    async deleteMemory(id) {
      const result = await requestJson({
        config,
        path: `/api/v1/memory/${encodeURIComponent(id)}`,
        schema: DeleteMemoryOutputSchema,
        init: { method: "DELETE" }
      });
      invalidatePanel();
      return result;
    },

    async manageRecordedSkill(id, action) {
      await requestJson({config,path: "/api/v1/panel/recorded-skills/" + encodeURIComponent(id),
        schema: z.object({ok:z.literal(true)}), body:{action}});
      if (action === "delete") invalidatePanel();
    },

    async retrySkillLearning(input) {
      return requestJson({
        config,
        path: "/api/v1/skills/learning/retry",
        schema: SkillLearningOutputSchema,
        body: input,
        init: { signal: AbortSignal.timeout(8000) }
      });
    },

    async archiveSkill(id) {
      return requestJson({ config, path: `/api/v1/skills/${encodeURIComponent(id)}/archive`,
        schema: SkillArchiveStateOutputSchema, body: {} });
    },

    async reactivateSkill(id) {
      return requestJson({ config, path: `/api/v1/skills/${encodeURIComponent(id)}/reactivate`,
        schema: SkillArchiveStateOutputSchema, body: {} });
    },

    async approveObservedSkill(id) {
      const result = await requestJson({ config, path: `/api/v1/evidence/skills/${encodeURIComponent(id)}/approve`,
        schema: ApproveObservedSkillOutputSchema, body: {} });
      invalidatePanel();
      return result;
    },

    async updateObservedSkill(id, input) {
      const result = await requestJson({ config, path: `/api/v1/evidence/skills/${encodeURIComponent(id)}`,
        schema: UpdateObservedSkillOutputSchema, body: input, init: { method: "PATCH" } });
      invalidatePanel();
      return result;
    },

    async recallEvidence(queryId) {
      return requestJson({
        config,
        path: `/api/v1/memory/recalls/${encodeURIComponent(queryId)}`,
        schema: RecallEvidenceOutputSchema
      });
    },

    readProjectRecallItem(scope, memory, signal) {
      return readProjectRecallItem(config, scope, memory, signal);
    },

    async getMemoryProcessingStatus(memoryIds) {
      return requestJson({
        config,
        path: "/api/v1/memory/processing/status",
        schema: MemoryProcessingStatusOutputSchema,
        body: MemoryProcessingStatusInputSchema.parse({ memoryIds })
      });
    },

    async retryMemoryProcessing(id) {
      return requestJson({
        config,
        path: `/api/v1/memory/${encodeURIComponent(id)}/processing/retry`,
        schema: RetryMemoryProcessingOutputSchema,
        body: {}
      });
    },

    async listMemoryLogs(input, signal) {
      return requestJson({
        config,
        path: withQuery("/api/v1/memory/logs", MemoryApiLogsInputSchema.parse(input)),
        init: {signal},
        schema: MemoryApiLogsOutputSchema
      });
    },

    async getPanelOverview() {
      return requestJson({ config, path: "/api/v1/panel/overview", schema: PanelOverviewOutputSchema });
    },

    async getPanelAnalysis() {
      return requestJson({ config, path: "/api/v1/panel/analysis", schema: PanelAnalysisOutputSchema });
    },

    // Totals must not replace the active Skill browse view or cancel a page read.
    async countSkills(input, signal) {
      const path = withQuery("/api/v1/panel/items", PanelItemsInputSchema.parse({ ...input, layer: "Skill", page: 1 }));
      const result = await panelQueue.request(path, shared => requestJson({
        config, path, schema: PanelItemsOutputSchema, init: { signal: shared }
      }), signal);
      return result.total;
    },

    async listPanelItems(input, signal, events) {
      const page=await browse.list(input.layer ?? "L1",input,signal,events);
      if(page) return {items:page.items??[],page:page.page,pageSize:page.pageSize,total:page.total,totalPages:page.totalPages,hasNext:page.hasNext,hasPrev:page.hasPrev,serverTime:page.serverTime};
      const path = withQuery("/api/v1/panel/items", PanelItemsInputSchema.parse(input));
      return panelQueue.request(path, (sharedSignal) => requestJson({ config, path, schema: PanelItemsOutputSchema, init: { signal: sharedSignal } }), signal);
    },

    async listPanelTaskSummaries(input, signal) {
      const page=await browse.list("tasks",input,signal);
      if(page) return {tasks:page.tasks??[],page:page.page,pageSize:page.pageSize,total:page.total,totalPages:page.totalPages,hasNext:page.hasNext,hasPrev:page.hasPrev,serverTime:page.serverTime};
      const path = withQuery("/api/v1/panel/task-summaries", PanelTasksInputSchema.parse(input));
      try {
        return await panelQueue.request(path, (sharedSignal) => requestJson({ config, path, schema: PanelTaskSummariesOutputSchema, init: {signal: sharedSignal} }), signal);
      } catch (error) {
        if (!isUnsupportedPanelRoute(error)) throw error;
        const legacyPath = withQuery("/api/v1/panel/tasks", PanelTasksInputSchema.parse(input));
        return panelQueue.request(legacyPath, (sharedSignal) => requestJson({config, path: legacyPath, schema: PanelTasksOutputSchema, init: {signal: sharedSignal}}), signal);
      }
    },
    async listPanelTasks(input, signal) {
      const path = withQuery("/api/v1/panel/tasks", PanelTasksInputSchema.parse(input));
      return panelQueue.request(path, (sharedSignal) => requestJson({ config, path, schema: PanelTasksOutputSchema, init: { signal: sharedSignal } }), signal);
    },

    async deletePanelTask(id) {
      const result = await requestJson({
        config,
        path: `/api/v1/panel/tasks/${encodeURIComponent(id)}`,
        schema: DeletePanelTaskOutputSchema,
        init: { method: "DELETE" }
      });
      invalidatePanel();
      return result;
    }
  };
}

export function createUnavailableMemoryRuntimeClient(): MemoryRuntimeClient {
  const unavailable = () => new ApiRequestError("Memory service is not connected", 503, "memory_layer_unavailable", "frontend-unavailable");

  return {
    async health() {
      return {
        ok: false,
        version: "unavailable",
        uptimeMs: 0,
        mode: "dev",
        storage: {
          backend: "sqlite",
          schemaVersion: "unavailable",
          ready: false
        },
        capabilities: {
          routes: [...MEMORY_RUNTIME_ENDPOINTS],
          tools: [],
          memoryLayers: ["L1", "L2", "L3", "Skill"],
          supportsCli: false
        },
        models: {
          summary: { provider: "", configured: false, remote: false, routing: null },
          evolution: { provider: "", configured: false, remote: false, routing: null },
          embedding: { provider: "local", configured: true, remote: false, mode: null }
        },
        serverTime: new Date().toISOString()
      };

    },
    async reloadConfig() {
      throw unavailable();
    },
    async openSession() {
      throw unavailable();
    },
    async closeSession() {
      throw unavailable();
    },
    async startTurn() {
      throw unavailable();
    },
    async completeTurn() {
      throw unavailable();
    },
    async search() {
      throw unavailable();
    },
    async addMemory() {
      throw unavailable();
    },
    async getMemory() {
      throw unavailable();
    },
    async deleteMemory() {
      throw unavailable();
    },
    async recallEvidence() {
      throw unavailable();
    },
    async getMemoryProcessingStatus() {
      throw unavailable();
    },
    async retryMemoryProcessing() {
      throw unavailable();
    },
    async listMemoryLogs() {
      throw unavailable();
    },
    async getPanelOverview() {
      throw unavailable();
    },
    async getPanelAnalysis() {
      throw unavailable();
    },
    async listPanelItems() {
      throw unavailable();
    },
    async listPanelTasks() {
      throw unavailable();
    },
    async deletePanelTask() {
      throw unavailable();
    }
  };
}

function withQuery(path: string, values: object): string {
  const query = new URLSearchParams();

  for (const [key, value] of Object.entries(values)) {
    appendQueryValue(query, key, value);
  }

  const queryString = query.toString();
  return queryString ? `${path}?${queryString}` : path;
}

function appendQueryValue(query: URLSearchParams, key: string, value: unknown): void {
  if (value === undefined || value === null) {
    return;
  }

  if (Array.isArray(value)) {
    for (const item of value) {
      appendQueryValue(query, key, item);
    }
    return;
  }

  query.append(key, String(value));
}

/** A missing object, authorization error or timeout never means an old service. */
export function isUnsupportedPanelRoute(error: unknown): boolean {
  return error instanceof ApiRequestError && error.status === 404 && error.code === "not_found"
    && (/is not registered/i.test(error.message) || /route .*not found/i.test(error.message));
}

/** Management-only detail reads; older runtimes retain their existing authorization. */
export function readMemoryPanelDetail(client:MemoryRuntimeClient,id:string,signal?:AbortSignal):Promise<GetMemoryOutput> {
  return client.getPanelMemory ? client.getPanelMemory(id,signal) : signal ? client.getMemory(id,signal) : client.getMemory(id);
}
