import type { PanelTaskCheckOutput } from "@memmy/local-api-contracts";
import type {PanelLogsInput,PanelLogsOutput,PanelLogDetailOutput} from "@memmy/local-api-contracts";
import type {PanelStatsOutput} from "@memmy/local-api-contracts";
import type {PanelOverviewStatsOutput} from "@memmy/local-api-contracts";
import type { FieldPanelInput, FieldPanelOutput, PanelBrowseInput, PanelBrowseOutput } from "@memmy/local-api-contracts";
import type { PanelTaskSummariesOutput, PanelTaskDetailOutput, PanelTaskFieldInput, PanelTaskFieldOutput } from "@memmy/local-api-contracts";
/** Panel service module. */
import type {
  GetMemoryOutput,
  PanelAnalysisOutput,
  PanelItemsInput,
  PanelItemsOutput,
  PanelTasksInput,
  PanelTasksOutput,
  DeletePanelTaskOutput,
  MemoryApiLogsInput,
  MemoryApiLogsOutput,
  PanelOverviewOutput
} from "@memmy/local-api-contracts";
import { MemoryLayerError } from "../adapters/outbound/memory-client/index.js";
import type { MemoryClient } from "../adapters/outbound/memory-client/index.js";
import type { RuntimeContext } from "./runtime-context.js";
import type { ProjectActivity } from "./project-memory/activity.js";

/** Contract for panel service. */
export interface PanelService {
  memory(id:string,ctx:RuntimeContext):Promise<GetMemoryOutput>;
  overview(ctx: RuntimeContext): Promise<PanelOverviewOutput>;
  analysis(ctx: RuntimeContext): Promise<PanelAnalysisOutput>;
  items(input: PanelItemsInput, ctx: RuntimeContext): Promise<PanelItemsOutput>;
  logs(input:PanelLogsInput,ctx:RuntimeContext):Promise<PanelLogsOutput>;
  logDetail(id:number,ctx:RuntimeContext):Promise<PanelLogDetailOutput>;
  stats(ctx:RuntimeContext):Promise<PanelStatsOutput>;
  overviewStats(ctx:RuntimeContext):Promise<PanelOverviewStatsOutput>;
  fields(input: FieldPanelInput, ctx: RuntimeContext): Promise<FieldPanelOutput>;
  browse(input:PanelBrowseInput,ctx:RuntimeContext):Promise<PanelBrowseOutput>;
  taskSummaries(input: PanelTasksInput, ctx: RuntimeContext): Promise<PanelTaskSummariesOutput>;
  taskCheck(id: string, ctx: RuntimeContext): Promise<PanelTaskCheckOutput>;
  taskDetail(id: string, cursor: string | undefined, ctx: RuntimeContext): Promise<PanelTaskDetailOutput>;
  taskField(id: string, turnId: string, input: PanelTaskFieldInput, ctx: RuntimeContext): Promise<PanelTaskFieldOutput>;
  tasks(input: PanelTasksInput, ctx: RuntimeContext): Promise<PanelTasksOutput>;
  deleteTask(id: string, ctx: RuntimeContext): Promise<DeletePanelTaskOutput>;
  memoryApiLogs(input: MemoryApiLogsInput, ctx: RuntimeContext): Promise<MemoryApiLogsOutput>;
}

/** Creates create panel service. */
export function createPanelService(deps: { memoryClient: MemoryClient; getUserId: () => string; projectActivity?: ProjectActivity }): PanelService {
  const context = (ctx: RuntimeContext): RuntimeContext => ({ ...ctx, userId: undefined });
  const writeContext=(ctx:RuntimeContext):RuntimeContext=>({...ctx,userId:deps.getUserId()});
  return {
    async memory(id,ctx){
      return deps.memoryClient.panelMemory ? deps.memoryClient.panelMemory(id,context(ctx)) : deps.memoryClient.getMemory({memoryId:id},context(ctx));
    },
    async overview(ctx) {
      return deps.memoryClient.panelOverview(context(ctx));
    },

    async analysis(ctx) {
      return deps.memoryClient.panelAnalysis(context(ctx));
    },

    async items(input, ctx) {
      return deps.memoryClient.panelItems(input, context(ctx));
    },

    async logs(input, ctx) {
      const read = (page: PanelLogsInput) => deps.memoryClient.panelLogs(page, context(ctx));
      return deps.projectActivity?.list(input, read) ?? read(input);
    },
    async logDetail(id, ctx) {
      return deps.projectActivity?.detail(id) ?? deps.memoryClient.panelLogDetail(id, context(ctx));
    },
    async stats(ctx) {return deps.memoryClient.panelStats(context(ctx));},
    async overviewStats(ctx) {return deps.memoryClient.panelOverviewStats(context(ctx));},
    async fields(input, ctx) {
      const access = ["clear", "refresh", "delete"].includes(input.op) ? writeContext(ctx) : context(ctx);
      return deps.memoryClient.panelFields(input, access);
    },
    async browse(input,ctx) {
      // Every management read uses the device library; write identity stays account-scoped.
      return deps.memoryClient.panelBrowse(input,context(ctx));
    },
    async taskSummaries(input, ctx) {
      return deps.memoryClient.panelTaskSummaries(input, {...ctx, userId: undefined});
    },
    async taskCheck(id, ctx) { return deps.memoryClient.panelTaskCheck(id, {...ctx, userId: undefined}); },
    async taskDetail(id, cursor, ctx) {
      return deps.memoryClient.panelTaskDetail(id, cursor, {...ctx, userId: undefined});
    },
    async taskField(id, turnId, input, ctx) {
      return deps.memoryClient.panelTaskField(id, turnId, input, {...ctx, userId: undefined});
    },
    async tasks(input, ctx) {
      // The desktop task list shows the local library, like the Web viewer.
      // Login must not hide tasks captured by hooks under a different userId.
      // Keep service-token authentication, but omit the UI account filter.
      return deps.memoryClient.panelTasks(input, { ...ctx, userId: undefined });
    },

    async deleteTask(id, ctx) {
      return deps.memoryClient.deletePanelTask(id, writeContext(ctx));
    },

    async memoryApiLogs(input, ctx) {
      const read = async (page: MemoryApiLogsInput) => {
        try {
          return await deps.memoryClient.memoryApiLogs(page, context(ctx));
        } catch (error) {
          if (!isMissingMemoryLogsRoute(error)) throw error;
          return {
            logs: [],
            total: 0,
            limit: page.limit ?? 50,
            offset: page.offset ?? 0,
            serverTime: new Date().toISOString()
          };
        }
      };
      return deps.projectActivity?.list(input, read, false) ?? read(input);
    }
  };
}

/** Checks is missing memory logs route. */
function isMissingMemoryLogsRoute(error: unknown): boolean {
  return (
    error instanceof MemoryLayerError &&
    error.status === 404 &&
    error.code === "not_found" &&
    error.message.toLowerCase().includes("logs")
  );
}
