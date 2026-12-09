/** Collab knowledge search: a named project needs membership, a bare search needs the session's own project. */
import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CollabService } from "../../../../services/collab-service.js";
import { registerCollabRoutes } from "../routes/collab.js";

const ONE = { id: "p-1", name: "MemOS" };
const TWO = { id: "p-2", name: "产品" };

let app: FastifyInstance | undefined;
afterEach(async () => {
  await app?.close();
  app = undefined;
});

/**
 * `linked` holds the projects this session is linked to and `memberOf` every project the person joined: keeping them
 * apart is what lets a project named with --project pass on membership alone, without a prior session add.
 */
function createApp(linked: unknown[], recall: ReturnType<typeof vi.fn>, memberOf: unknown[] = linked) {
  const projectsForAgentSession = vi.fn().mockResolvedValue(linked);
  const listProjects = vi.fn().mockResolvedValue({ projects: memberOf });
  app = Fastify();
  registerCollabRoutes(app, {
    collab: { projectsForAgentSession, listProjects } as unknown as CollabService,
    authenticateRuntimeToken: async () => undefined,
    recallProjectKnowledge: recall as unknown as (query: string, projectId: string) => Promise<{ enabled: boolean; evidence: unknown[] }>
  });
  return { projectsForAgentSession, listProjects };
}

describe("collab knowledge search", () => {
  it("searches the project the session is linked to", async () => {
    const recall = vi.fn().mockResolvedValue({ enabled: true, evidence: [{ title: "需求", content: "模板" }] });
    const { projectsForAgentSession } = createApp([ONE], recall);

    const response = await app!.inject({
      method: "POST",
      url: "/api/collab/knowledge/search",
      payload: { query: "属性记忆模板", sourceId: "codex", conversationId: "thread-1" }
    });

    expect(response.statusCode).toBe(200);
    expect(projectsForAgentSession).toHaveBeenCalledWith("codex", "thread-1");
    expect(recall).toHaveBeenCalledWith("属性记忆模板", "p-1");
    expect(response.json()).toMatchObject({ project: ONE, enabled: true, evidence: [{ title: "需求" }] });
  });

  // This is exactly what the user reported: the task is already shared into the project and --project names it, yet
  // it was blocked as an unlinked project.
  it("lets a named project through even when the session is not linked to it", async () => {
    const recall = vi.fn().mockResolvedValue({ enabled: true, evidence: [{ title: "积分方案", content: "规则" }] });
    const { projectsForAgentSession } = createApp([], recall, [ONE]);

    const response = await app!.inject({
      method: "POST",
      url: "/api/collab/knowledge/search",
      payload: { query: "积分", sourceId: "codex", conversationId: "thread-1", project: "MemOS" }
    });

    expect(response.statusCode).toBe(200);
    expect(recall).toHaveBeenCalledWith("积分", "p-1");
    // Naming the project means the session's ownership need not be resolved, saving one list and local link read.
    expect(projectsForAgentSession).not.toHaveBeenCalled();
  });

  it("refuses to guess when the session is linked to several projects", async () => {
    const recall = vi.fn();
    createApp([ONE, TWO], recall);
    const payload = { query: "属性记忆模板", sourceId: "codex", conversationId: "thread-1" };

    const ambiguous = await app!.inject({ method: "POST", url: "/api/collab/knowledge/search", payload });

    expect(ambiguous.statusCode).toBe(409);
    expect(ambiguous.json()).toMatchObject({ error: { code: "conflict" } });
    // Projects sharing a name can only be told apart by the short code, so the message carries the first 8 characters
    // of both ids.
    expect(ambiguous.json().error.message).toContain("MemOS #p-1、产品 #p-2");
    expect(recall).not.toHaveBeenCalled();

    const selected = await app!.inject({ method: "POST", url: "/api/collab/knowledge/search", payload: { ...payload, project: "MemOS" } });
    expect(selected.statusCode).toBe(200);
    expect(recall).toHaveBeenCalledWith("属性记忆模板", "p-1");

    // A raw id given to --project is accepted too: it is the only reliable way to name a project among duplicates.
    const byId = await app!.inject({ method: "POST", url: "/api/collab/knowledge/search", payload: { ...payload, project: "p-2" } });
    expect(byId.statusCode).toBe(200);
    expect(recall).toHaveBeenCalledWith("属性记忆模板", "p-2");
  });

  it("turns away a project one is not a member of, and an incomplete identity", async () => {
    const recall = vi.fn();
    createApp([ONE], recall);

    const wrong = await app!.inject({
      method: "POST",
      url: "/api/collab/knowledge/search",
      payload: { query: "模板", sourceId: "codex", conversationId: "thread-1", project: "其他" }
    });
    const halfIdentity = await app!.inject({
      method: "POST",
      url: "/api/collab/knowledge/search",
      payload: { query: "模板", sourceId: "codex" }
    });
    const noTarget = await app!.inject({ method: "POST", url: "/api/collab/knowledge/search", payload: { query: "模板" } });

    expect(wrong.statusCode).toBe(404);
    expect(wrong.json()).toMatchObject({ error: { message: "没有名为「其他」的协作项目，或你不是它的成员" } });
    expect(halfIdentity.statusCode).toBe(400);
    expect(noTarget.statusCode).toBe(400);
    expect(recall).not.toHaveBeenCalled();
  });

  it("tells a session with no project how to link one", async () => {
    const recall = vi.fn();
    createApp([], recall);

    const response = await app!.inject({
      method: "POST",
      url: "/api/collab/knowledge/search",
      payload: { query: "模板", sourceId: "codex", conversationId: "thread-1" }
    });

    expect(response.statusCode).toBe(404);
    expect(response.json().error.message).toContain("没有关联任何协作项目");
    expect(response.json().error.message).toContain("memmy-project session add");
    expect(recall).not.toHaveBeenCalled();
  });
});
