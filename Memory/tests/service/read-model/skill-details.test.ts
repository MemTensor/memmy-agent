import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { createMemoryHttpServer, closeMemoryHttpServer } from "../../../src/server/http.js";
import { GetMemoryOutputSchema, PanelTaskItemSchema } from "../../../src/contracts/memory-runtime.js";
import { Repositories, RuntimeRepository } from "../../../src/storage/repositories.js";
import { createMemoryServiceFixture } from "../../fixtures/memory-service-fixture.js";
import { insertActiveSkillMemoryForTest } from "../../fixtures/evolution-fixture.js";

const { cleanup, createTestService, createTestRoot } = createMemoryServiceFixture();
afterEach(() => {
  vi.restoreAllMocks();
  return cleanup();
});

async function fixture(count: number) {
  const { db, service } = createTestService();
  const namespace = { userId: "task-owner", source: "codex", profileId: "default" };
  const { sessionId } = service.openSession({ namespace });
  const first = await service.completeTurn("first", {
    sessionId,
    query: "Original user text",
    answer: "Original answer"
  });
  const repos = new Repositories(db.db);
  const firstTask = repos.runtime.getEpisode(first.episodeId)!;
  const ids = Array.from({ length: count }, (_, index) => "task::" + String(index).padStart(2, "0"));
  for (const id of [...ids, "unrelated", "another-owner"]) {
    repos.runtime.createEpisode({
      ...firstTask,
      id,
      userId: id === "another-owner" ? "another-owner" : firstTask.userId,
      title: "Same title",
      summary: "Original summary " + id
    });
  }
  const procedure = {
    retrievalBlurb: "Search keywords.",
    summary: "Purpose.",
    triggerContext: "Before release."
  };
  const sections =
    "**When to use**\nBefore release.\n\n**Procedure**\n1. Keep the quoted text `# Setting up skill`.";
  const guide = "# Setting up skill\n\nSearch keywords.\n\nPurpose.\n\n" + sections;
  const insert = (id: string, anchors: string[], body = guide) =>
    insertActiveSkillMemoryForTest(db, {
      id,
      sessionId,
      userId: firstTask.userId,
      agentId: "memmy-agent",
      profileId: "default",
      name: id,
      evidenceAnchorIds: anchors,
      sourcePolicyIds: ["unrelated"],
      invocationGuide: body,
      procedureJson: procedure
    });
  insert("demo", [...ids, ...ids, "another-owner", "missing"]);
  const get = (id: string, part: string, userId = firstTask.userId) =>
    GetMemoryOutputSchema.parse(
      service.getPanelMemory("skill-view:" + id + ":" + part, { namespace: { ...namespace, userId } })
    ).item;
  const instance = String(get("demo", "detail").metadata.instance);
  return { db, service, repos, instance, firstTask, get, insert, ids, guide, sections };
}

it.each([0, 1, 5, 6, 13])(
  "counts and pages %i live tasks without reading their summaries or dialogue",
  async (count) => {
    const { get, instance, ids, repos } = await fixture(count);
    const turns = vi.spyOn(RuntimeRepository.prototype, "visibleTaskTurns");
    const detail = get(instance, "detail");
    expect(detail.metadata.relatedCount).toBe(count);
    expect(detail.metadata).not.toHaveProperty("related");
    expect(detail.metadata).not.toHaveProperty("trigger");
    const list = [];
    for (let start = 0; start < count; start += 5) {
      const result = get(instance, "tasks:" + start);
      expect(result.metadata.relatedCount).toBe(count);
      const page = result.metadata.tasks as { id: string; title: string; time: string }[];
      expect(page).toHaveLength(Math.min(5, count - start));
      for (const row of page) expect(Object.keys(row).sort()).toEqual(["id", "time", "title"]);
      list.push(...page.map((row) => row.id));
    }
    expect(list).toEqual([...ids].reverse());
    expect(turns).not.toHaveBeenCalled();
    if (count)
      expect(get(instance, "task:task%3A%3A00").metadata.taskSummary).toBe("Original summary task::00");
    for (const id of ["another-owner", "missing", "unrelated"]) {
      expect(() => get(instance, "task:" + id)).toThrow();
      expect(() => get(instance, "conversation:" + id)).toThrow();
    }
    expect(() => get(instance, "tasks:0", "other")).toThrow();
    if (count) {
      repos.runtime.deleteEpisode(ids[0]!);
      expect(get(instance, "detail").metadata.relatedCount).toBe(count - 1);
      expect(() => get(instance, "conversation:task%3A%3A00")).toThrow();
    }
  }
);

it("opens only the linked conversation, rechecks access, and filters redacted turns", async () => {
  const { get, insert, firstTask, repos, db } = await fixture(0);
  insert("other", [firstTask.id]);
  const instance = String(get("other", "detail").metadata.instance);
  const part = "conversation:" + encodeURIComponent(firstTask.id);
  const conversation = () =>
    PanelTaskItemSchema.parse((get(instance, part).metadata.conversation as { task: unknown }).task);
  expect(conversation().turns[0]?.userText).toBe("Original user text");
  const raw = repos.runtime.listRawTurnsByEpisode(firstTask.id)[0]!;
  db.db.prepare("UPDATE raw_turns SET redacted_at=created_at WHERE id=?").run(raw.id);
  expect(conversation().turns).toEqual([]);
  db.db.prepare("UPDATE memories SET status='deleted' WHERE id='other'").run();
  expect(conversation).toThrow();
  expect(() => get(instance, "task:" + encodeURIComponent(firstTask.id))).toThrow();
});

it("omits only a matching generated prefix in the reader, retaining the stored guide and literal examples", async () => {
  const { get, insert, instance, guide, sections, repos } = await fixture(0);
  const before = repos.memories.get("demo")!;
  expect(get(instance, "detail").body).toBe(sections);
  expect(repos.memories.get("demo")).toEqual(before);
  const chinese = guide.replaceAll("Setting up skill", "技能接入中").replace("When to use", "适用场景");
  insert("chinese", [], chinese);
  expect(get("chinese", "detail").body).toBe(chinese.slice(chinese.indexOf("**适用场景**")));
  expect(repos.memories.get("chinese")?.memoryValue).toBe(chinese);
  const mismatch = guide.replace("Purpose.", "Different paragraph.");
  insert("custom", [], mismatch);
  expect(get("custom", "detail").body).toBe(mismatch);
  const example = "---\nname: example\n---\n" + guide;
  insert("literal", [], example);
  expect(get("literal", "detail").body).toBe(example);
});

it("resolves live L1 anchors and never treats a policy title as a task", async () => {
  const { db, repos, firstTask, get, insert } = await fixture(0);
  const raw = repos.runtime.listRawTurnsByEpisode(firstTask.id)[0]!;
  insert("trace", []);
  insert("policy", []);
  db.db
    .prepare(
      "UPDATE memories SET memory_layer=?, properties_json=json_set(properties_json,'$.internal_info.source_raw_turn_id',?) WHERE id=?"
    )
    .run("L1", raw.id, "trace");
  db.db.prepare("UPDATE memories SET memory_layer='L2' WHERE id='policy'").run();
  insert("from-policy", ["policy"]);
  insert("from-trace", ["trace", "trace", "policy"]);
  expect(get("from-policy", "detail").metadata.relatedCount).toBe(0);
  const instance = String(get("from-trace", "detail").metadata.instance);
  expect(get(instance, "tasks:0").metadata.tasks).toMatchObject([{ id: firstTask.id }]);
  db.db.prepare("UPDATE raw_turns SET redacted_at=created_at WHERE id=?").run(raw.id);
  expect(get(instance, "detail").metadata.relatedCount).toBe(0);
  expect(() => get(instance, "task:" + encodeURIComponent(firstTask.id))).toThrow();
});

it("pages only the selected task's visible turns and rejects invalid offsets", async () => {
  const { repos, firstTask, get, insert } = await fixture(0);
  insert("linked", [firstTask.id]);
  const instance = String(get("linked", "detail").metadata.instance);
  const raw = repos.runtime.listRawTurnsByEpisode(firstTask.id)[0]!;
  for (let index = 0; index < 21; index++) {
    repos.runtime.insertRawTurn({
      ...raw,
      id: "raw-" + index,
      turnId: "turn-" + index,
      createdAt: new Date(Date.parse(raw.createdAt) + 1000 + index).toISOString()
    });
  }
  const part = "conversation:" + encodeURIComponent(firstTask.id) + ":";
  const read = (offset: number) =>
    get(instance, part + offset).metadata.conversation as {
      task: { turns: { rawTurnId: string }[] };
      nextOffset?: number;
    };
  const page = read(0);
  expect(page.task.turns).toHaveLength(20);
  expect(page.nextOffset).toBe(20);
  expect(read(20).task.turns.map((turn) => turn.rawTurnId)).toEqual(["raw-19", "raw-20"]);
  expect(read(20).nextOffset).toBeUndefined();
  expect(() => read(-1)).toThrow();
  expect(() => get(instance, "tasks:0.5")).toThrow();
});

it("keeps an exact-looking prefix in a user-edited original", async () => {
  const { db, guide, get } = await fixture(0);
  db.db
    .prepare(
      "UPDATE memories SET properties_json=json_set(properties_json, '$.internal_info.human_modified',1) WHERE id='demo'"
    )
    .run();
  expect(get("demo", "detail").body).toBe(guide);
});

it("round-trips a namespaced task ID through the local panel without widening remote access", async () => {
  const { service, instance, ids } = await fixture(1);
  const server = createMemoryHttpServer({
    service,
    configPath: join(createTestRoot("skill-read-"), "config.json"),
    auth: {
      localServiceToken: "local-test",
      cloudAccessTokens: { "other-account": { userId: "other", source: "codex", profileId: "default" } }
    },
    workerStartupFallbackMs: 3600000,
    workerPostHealthDelayMs: 3600000,
    workerIdlePollMs: 3600000,
    startAgentSourceAutomation: false
  });
  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Missing test listener");
    const read = async (token: string, taskId: string) => {
      const key = "skill-view:" + instance + ":task:" + encodeURIComponent(taskId);
      return fetch("http://127.0.0.1:" + address.port + "/api/v1/panel/memory/" + encodeURIComponent(key), {
        headers: { authorization: "Bearer " + token, "x-memmy-user-id": "other" }
      });
    };
    const local = await read("local-test", ids[0]!);
    expect(local.status).toBe(200);
    expect(GetMemoryOutputSchema.parse(await local.json()).item.metadata).toMatchObject({
      taskId: ids[0],
      taskSummary: "Original summary " + ids[0]
    });
    expect((await read("local-test", "another-owner")).status).toBe(404);
    expect((await read("other-account", ids[0]!)).status).toBe(404);
    expect((await read("invalid", ids[0]!)).status).toBe(401);
  } finally {
    await closeMemoryHttpServer(server);
  }
});
