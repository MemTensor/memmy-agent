import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify from "fastify";
import { expect, it, vi } from "vitest";
import { runMemmyProject } from "../../../../cli/memmy-project.js";
import { createCollabService } from "../../../../services/collab-service.js";
import { registerCollabRoutes } from "../routes/collab.js";

it("searches each linked Codex space by id, shows partial failures and respects explicit project filters", async () => {
  const root = mkdtempSync(join(tmpdir(), "memmy-cli-search-"));
  const app = Fastify();
  try {
    const projects = [{ id: "one", name: "开发" }, { id: "two", name: "发布" }, { id: "excluded", name: "其他" }];
    for (const { id } of projects) {
      mkdirSync(join(root, id));
      writeFileSync(join(root, id, "links.json"), JSON.stringify({
        projectId: id, accountId: "member",
        groups: [{ sourceId: "codex", groupId: "workspace", excluded: id === "excluded" ? ["thread", "private"] : ["private"] }],
        sessions: id === "one" ? [{ sourceId: "codex", conversationId: "thread" }] : []
      }));
    }
    const requests: URLSearchParams[] = [];
    let fail = false;
    const groupForSession = vi.fn(async () => "workspace");
    const collab = createCollabService({
      cloudBaseUrl: "https://cloud.test.invalid", projectsDir: root,
      getAccount: () => ({ accountId: "member", credential: "test" }),
      localSessions: { groupForSession, available: vi.fn(), read: vi.fn(), readMany: vi.fn() },
      fetcher: async input => {
        const url = new URL(String(input));
        if (url.pathname === "/api/collab/projects") return Response.json({ code: 0, data: { projects } });
        const params = url.searchParams;
        requests.push(params);
        const projectId = params.get("projectId") ?? "one";
        if (fail && projectId === "two") return Response.json({ code: 500 }, { status: 500 });
        const sessions = [1, 2, 3].map(n => ({ id: projectId + n, title: "任务" + projectId + n, projectId,
          projectName: projects.find(p => p.id === projectId)?.name, memberName: "小李" }));
        if (params.has("projectId")) sessions.unshift({ ...sessions[0]!, projectId: "excluded", title: "不在范围内" });
        return Response.json({ code: 0, data: { sessions } });
      }
    });
    registerCollabRoutes(app, { collab, authenticateRuntimeToken: async () => undefined });
    const baseUrl = await app.listen({ host: "127.0.0.1", port: 0 });
    const runtimeConfigPath = join(root, "runtime.json");
    writeFileSync(runtimeConfigPath, JSON.stringify({ baseUrl, localToken: "test" }));
    const search = (...args: string[]) => runMemmyProject(
      ["session", "search", "进度", "--member", "小李", "--limit", "2", ...args],
      { runtimeConfigPath, env: { CODEX_THREAD_ID: "thread" } }
    );
    const output = await search();
    expect(groupForSession).toHaveBeenCalledWith("codex", "thread", undefined);
    expect(requests.map(params => params.get("projectId"))).toEqual(["one", "two"]);
    expect(requests.every(params => params.get("member") === "小李" && !params.has("conversationId"))).toBe(true);
    expect(output).toContain("开发 #one、发布 #two");
    expect(output).toContain("任务one1");
    expect(output).toContain("任务two1");
    expect(output).not.toMatch(/不在范围内|任务one2/u);

    fail = true;
    const partial = await search();
    expect(partial).toContain("任务one1");
    expect(partial).toContain("发布 #two（检索失败）");
    requests.length = 0;
    await search("--project", "开发");
    expect(requests).toHaveLength(1);
    expect(requests[0]!.get("project")).toBe("开发");
    expect(groupForSession).toHaveBeenCalledTimes(2);
    const excluded = await collab.searchSessions({ session: { sourceId: "codex", conversationId: "private" } });
    expect(excluded.sessions).toEqual([]);
    expect(requests).toHaveLength(1);
  } finally {
    await app.close();
    rmSync(root, { recursive: true, force: true });
  }
});
