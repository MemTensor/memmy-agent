import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { ExplicitSessionLink } from "../../../../services/collab-service.js";
import { PROJECT_MEMORY_MAX_REQUEST_BYTES } from "@memmy/agent-source-core/project-image";
import { withErrorEnvelope } from "../../../../services/error-envelope.js";
import * as contract from "../../../../services/project-memory/contracts.js";
import type { LinkedProjectMemory } from "../../../../services/project-memory/linked-sessions.js";
import type { AgentRuntimeRouteDeps } from "./agent-runtime/index.js";

export function registerProjectMemoryRoutes(app: FastifyInstance, deps: AgentRuntimeRouteDeps,
  linked?: LinkedProjectMemory) {
  const service = deps.services.projectMemory;
  const stop = new AbortController();
  const deliveries = new Set<Promise<void>>();
  function deliver() {
    if (stop.signal.aborted || !service) return;
    const delivery = service.retryPending(stop.signal).catch(e => app.log.warn(e))
      .finally(() => deliveries.delete(delivery));
    deliveries.add(delivery);
  }
  let timer: ReturnType<typeof setInterval>;
  let linkedSync: Promise<void> | undefined;
  let linkedTimer: ReturnType<typeof setInterval> | undefined;
  let syncRequested = false;
  function syncLinkedSessions() {
    if (!linked) return;
    syncRequested = true;
    linkedSync ??= (async () => {
      while (syncRequested) {
        syncRequested = false;
        await linked.sync().catch(e => app.log.warn(e));
        deliver();
      }
    })().finally(() => { linkedSync = undefined; });
  }
  app.addHook("onReady", async () => {
    timer = setInterval(deliver, 10_000);
    timer.unref();
    if (linked) {
      await linked.restoreSelections().catch(e => app.log.warn(e));
      syncLinkedSessions();
      linkedTimer = setInterval(syncLinkedSessions, 60_000);
      linkedTimer.unref();
    }
  });
  app.addHook("onClose", async () => {
    stop.abort();
    clearInterval(timer);
    clearInterval(linkedTimer);
    syncRequested = false;
    await Promise.all([...deliveries, linkedSync]);
  });
  const auth = { preHandler: deps.authenticateRuntimeToken };
  const base = "/api/project-memory/";
  if (linked) {
    app.post(base + "codex/prompt", auth, withErrorEnvelope(async req => ({
      evidence: await linked.codexPrompt(contract.codexHookPrompt.parse(req.body))
    })));
    app.post(base + "codex/stop", auth, withErrorEnvelope(async req => {
      const queued = await linked.codexStop(contract.codexHookSession.parse(req.body));
      if (queued) deliver();
      return { queued };
    }));
    app.put(base + "linked-sessions", auth, withErrorEnvelope(async req => {
      const input = contract.project.strict().parse(req.body);
      await linked.save(input.project_id);
      syncLinkedSessions();
      return { ok: true };
    }));
  }
  app.get(base + "bindings", auth, withErrorEnvelope(async req =>
    service.scope.bindings(service.account().id, contract.project.parse(req.query).project_id)));
  app.put(base + "bindings", auth, withErrorEnvelope(async req => {
    const b = contract.bindings.parse(req.body);
    return service.scope.replace(service.account().id, b.project_id, b.workspace_ids, b.folder_paths);
  }));
  app.post(base + "sessions/open", auth, withErrorEnvelope(async req => {
    service.scope.open(service.account().id, contract.session.parse(req.body));
    return { ok: true };
  }));
  app.post(base + "sessions/compacted", auth, withErrorEnvelope(async req => {
    service.scope.markIndex(service.account().id, contract.session.parse(req.body), true);
    return { ok: true };
  }));
  app.post(base + "index", auth, withErrorEnvelope(async req => {
    const s = contract.index.parse(req.body);
    return service.index(service.account(), s, s.size);
  }));
  app.post(base + "validate", auth, withErrorEnvelope(async req =>
    service.validateRecall(service.account(), contract.validateRecall.parse(req.body))));
  app.post(base + "search", auth, withErrorEnvelope(async req =>
    service.search(service.account(), contract.search.parse(req.body))));
  app.post(base + "search/workspace", auth, withErrorEnvelope(async req =>
    service.searchWorkspace(service.account(), contract.workspaceSearch.parse(req.body))));
  app.post(base + "add", { ...auth, bodyLimit: PROJECT_MEMORY_MAX_REQUEST_BYTES }, withErrorEnvelope(async (req, reply) => {
    const input = z.union([contract.add, contract.manualAdd]).parse(req.body);
    const account = service.account();
    const result = "memory_id" in input ? await service.addManual(account, input) : await service.add(account, input);
    if (result.submissions.some(s => s.status === "acceptance_unknown")) reply.code(202);
    return result;
  }));
  app.post(base + "import", auth, withErrorEnvelope(async (req, reply) => {
    const result = await service.importHistory(service.account(), contract.historyImport.parse(req.body));
    if (result.submissions.some(s => s.status === "acceptance_unknown")) reply.code(202);
    return result;
  }));
  const topicPage = contract.page.extend({ view: z.literal("versions").optional() });
  const versions = z.object({
    total: z.number().int().nonnegative(),
    space_bound: z.boolean().optional(),
    topics: z.array(z.object({ id: z.string(), project_id: z.string(), update_time: z.string().nullish() }))
  });
  app.get(base + "topics", auth, withErrorEnvelope(async req => {
    const { view, ...query } = topicPage.parse(req.query);
    const result = await service.topics(service.account(), query);
    // The overview compares versions only. Keep entry previews and sources out of the renderer.
    return view === "versions" ? versions.parse(result) : result;
  }));
  const params = z.object({ id: contract.id });
  app.get(base + "topics/:id", auth, withErrorEnvelope(async req =>
    service.detail(service.account(), "topics", params.parse(req.params).id, contract.project.parse(req.query).project_id)));
  app.delete(base + "topics/:id", auth, withErrorEnvelope(async req => {
    const scope = contract.project.parse(req.query);
    const id = params.parse(req.params).id;
    return service.deleteTopic(service.account(), contract.topicDelete.parse({ project_id: scope.project_id, topic_id: id }));
  }));
  app.post(base + "get/message", auth, withErrorEnvelope(async req =>
    service.conversation(service.account(), contract.conversationRead.parse(req.body))));
  app.get(base + "status/:id", auth, withErrorEnvelope(async req =>
    service.detail(service.account(), "status", params.parse(req.params).id)));
  app.post(base + "read", auth, withErrorEnvelope(async req => {
    return service.readTurnItem(service.account(), contract.turnRead.parse(req.body));
  }));
  app.post(base + "read/workspace", auth, withErrorEnvelope(async req =>
    service.readWorkspaceItem(service.account(), contract.workspaceRead.parse(req.body))));
  app.get(base + "items/:id", auth, withErrorEnvelope(async req => {
    const scope = contract.project.extend({ source_conversation_id: contract.id.optional(),
      kind: z.literal("window").optional() }).strict().parse(req.query);
    return service.item(service.account(), scope.project_id, params.parse(req.params).id, scope.source_conversation_id, scope.kind);
  }));

  return linked && (async ({ projectId, ...session }: ExplicitSessionLink) => {
    await linked.save(projectId, session);
    syncLinkedSessions();
  });
}
