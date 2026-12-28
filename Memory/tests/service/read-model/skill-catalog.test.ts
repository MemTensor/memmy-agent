import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";
import { createMemoryServiceFixture } from "../../fixtures/memory-service-fixture.js";
import { DEVICE_MEMORY_OWNER } from "../../../src/service/namespace/memory-owner.js";
import { Repositories } from "../../../src/storage/repositories.js";
import { SkillCatalog, displayFromRow } from "../../../src/storage/skill-catalog.js";
import { skillCount, skillMembers, skillPage, skillPanelResource } from "../../../src/service/read-model/skill-panel.js";
import { insertActiveSkillMemoryForTest } from "../../fixtures/evolution-fixture.js";
import { DEFAULT_MEMMY_CONFIG, type LlmClient } from "../../../src/index.js";
import { runSkillJob } from "../../../src/service/worker/skill-display.js";
import { GetMemoryOutputSchema, PanelBrowsePageSchema } from "../../../src/contracts/memory-runtime.js";

const { cleanup, createTestService } = createMemoryServiceFixture();
afterEach(cleanup);
const namespace = { source: "claude_code", profileId: "default", userId: "skill-tests" };
const bilingual = {
  displayTitle: { "zh-CN": "创建测试报告", "en-US": "Create Test Reports" },
  displayDescription: { "zh-CN": "整理测试结果并保存报告。", "en-US": "Write a report containing test results." }
};
function skill(directory: string, name: string, body: string) {
  const content = (name ? "---\nname: " + name + "\n---\n" : "") + body;
  return {
    sourceSkillId: directory,
    sourceSkillPath: "/fixture/" + directory + "/SKILL.md",
    title: name || directory,
    content,
    contentHash: createHash("sha256").update(content).digest("hex"),
    modifiedAt: "2026-12-10T00:00:00.000Z"
  };
}
function setup() {
  const completeJson = vi.fn(async () => bilingual);
  const llm: LlmClient = {
    config: DEFAULT_MEMMY_CONFIG.summary,
    isConfigured: () => true,
    complete: async () => "",
    status: () => ({ provider: "test", configured: true, remote: false }),
    async completeJson<T extends Record<string, unknown>>() {
      return (await completeJson()) as unknown as T;
    }
  };
  const { db, service } = createTestService({ llm }),
    catalog = new SkillCatalog(new Repositories(db.db));
  const scan = (skills: ReturnType<typeof skill>[], sourceAgentId = "codex", complete = true) =>
    service.reconcileAgentSkills({ namespace, sourceAgentId, complete, skills });
  const list = () => service.panelItems({ layer: "Skill" });
  const selected = () => String(list().items[0]?.metadata?.instance);
  const read = (id: string, what = "detail") =>
    GetMemoryOutputSchema.parse(service.getPanelMemory("skill-view:" + id + ":" + what)).item;
  // Invoke specific scheduled inputs directly to simulate old results arriving
  // after another request. Production admission serializes these operations.
  const run = (target?: string) => {
    const id = db.db
      .prepare(
        "SELECT id FROM evolution_jobs WHERE job_type='skill_display' AND status='queued' AND (? IS NULL OR target_memory_id=?) ORDER BY rowid DESC LIMIT 1"
      )
      .pluck()
      .get(target ?? null, target ?? null);
    if (typeof id !== "string") return;
    return runSkillJob(catalog, catalog.repos.runtime.getJob(id)!, llm, { language: "zh", save: vi.fn() });
  };
  return { db, service, catalog, scan, list, selected, read, run, completeJson };
}

it("groups before paging, isolates history and mutations, preserves the default through archive and switches only on loss", () => {
  const { scan, service, list, selected, read, catalog } = setup();
  const main = skill("alpha", "report-writer", "Make a report.");
  const codex = scan([main]).skills[0]!.memoryId!;
  const first = selected();
  const cursor = scan([skill("copy", "report-writer", "Cursor-only steps")], "cursor").skills[0]!.memoryId!;
  expect(list().total).toBe(1);
  expect(read(first).metadata.choices).toHaveLength(2);
  expect(read(codex).body).toContain("Make a report");
  expect(read(cursor).body).toContain("Cursor-only");
  expect(service.panelItems({ layer: "Skill", sourceAgent: "cursor" }).items[0]?.id).toBe(cursor);
  const original = list().items[0]!;
  service.archiveMemory(codex, { namespace });
  expect(list().items[0]).toMatchObject({
    status: "archived",
    title: original.title,
    updatedAt: original.updatedAt
  });
  service.archiveMemory(cursor, { namespace });
  expect(selected()).toBe(first);
  expect(list().total).toBe(1);
  service.reactivateSkill(cursor, { namespace });
  expect(selected()).toBe(first);
  service.deleteMemory(codex, { namespace });
  expect(list().items[0]?.id).toBe(cursor);
  expect(catalog.display(first)).toBeUndefined();
  expect(() => read(first)).toThrow();
  const records = Array.from({ length: 20 }, (_, n) =>
    skill("d" + n, "skill-" + n, "# Same Title\n\nSame purpose.")
  );
  scan(records);
  expect(list().total).toBe(21);
  expect(list().items).toHaveLength(20);
  const page = service.panelItems({ layer: "Skill", page: 2 });
  expect(page.items).toHaveLength(1);
  expect(new Set([...list().items, ...page.items].map((x) => x.id)).size).toBe(21);
  expect(service.panelOverviewSummary().counts.skills).toBe(21);
});
it("classifies the whole PDF group once and keeps its page slot through per-source changes", async () => {
  const { db, scan, service, completeJson } = setup();
  const pdf = skill("pdf", "pdf", "Fill in a PDF");
  const neighbors = Array.from({ length: 22 }, (_, i) => ({
    ...skill("other-" + i, "other-" + i, "Other " + i),
    modifiedAt: i < 19 ? "2026-12-12T00:00:00.000Z" : "2026-12-08T00:00:00.000Z"
  }));
  const codex = scan([pdf, ...neighbors]).skills[0]!.memoryId!;
  const older = { ...pdf, modifiedAt: "2026-12-01T00:00:00.000Z" };
  const claude = scan([older], "claude_code").skills[0]!.memoryId!;
  const cursor = scan([older], "cursor").skills[0]!.memoryId!;
  const view = async (status: "activated" | "archived") => {
    const first = PanelBrowsePageSchema.parse(
      await service.browsePanel({ op: "create", filter: { layer: "Skill", status } }, {})
    );
    return async (page = 1) =>
      PanelBrowsePageSchema.parse(await service.browsePanel({ op: "page", viewId: first.viewId, page }, {}));
  };
  const enabled = await view("activated");
  const disabled = await view("archived");
  const order = async () => (await enabled()).items!.map((item) => item.id);
  const all = skillMembers(db.db, {});
  const initial = await order();
  expect(initial[19]).toBe(codex);
  const rest = (await enabled(2)).items!;
  expect(rest).toHaveLength(3);
  const filter = { layer: "Skill", sourceAgent: "codex", q: "PDF" } as const;
  for (const [id, remaining] of [[codex, 2], [claude, 1]] as const) {
    service.archiveMemory(id, { namespace });
    expect(await order()).toEqual(initial);
    expect((await enabled(2)).items).toEqual(rest);
    expect((await disabled()).total).toBe(0);
    expect(skillMembers(db.db, {})).toEqual(all);
    const row = (await enabled()).items![19]!;
    const copies = row.metadata?.choices as { instance: string; status: string }[];
    expect(copies).toHaveLength(3);
    expect(copies.filter((c) => c.status === "activated")).toHaveLength(remaining);
    expect(copies.find((c) => c.instance === row.metadata?.openInstance)?.status).toBe("activated");
    const scoped = service.panelItems({ ...filter, status: "activated" });
    expect(scoped.total).toBe(1);
    expect(scoped.items[0]?.id).toBe(codex);
    expect(scoped.items[0]?.metadata?.choices).toHaveLength(3);
    expect(scoped.items[0]?.metadata?.openInstance).toBe(scoped.items[0]?.metadata?.instance);
    expect(service.panelItems({ ...filter, status: "archived" }).total).toBe(0);
    expect(skillCount(db.db, { ...filter, status: "archived" })).toBe(0);
  }
  service.archiveMemory(cursor, { namespace });
  expect((await enabled()).total).toBe(22);
  expect(await disabled()).toMatchObject({ total: 1, items: [{ id: codex }] });
  expect(skillCount(db.db, { ...filter, status: "archived" })).toBe(1);
  expect(skillMembers(db.db, {})).toEqual(all);
  service.reactivateSkill(cursor, { namespace });
  expect((await disabled()).total).toBe(0);
  expect(await order()).toEqual(initial);
  const reopened = await view("activated");
  expect((await reopened()).total).toBe(23);
  expect((await reopened()).items![19]!.metadata?.choices).toHaveLength(3);
  expect(completeJson).not.toHaveBeenCalled();
});

it("derives tab membership only from readable copies and keeps pending distinct from disabled", () => {
  const { db, scan } = setup();
  const pdf = skill("pdf", "pdf", "Fill in a PDF");
  const first = scan([pdf]).skills[0]!.memoryId!;
  const second = scan([pdf], "cursor").skills[0]!.memoryId!;
  const totals = () => (["activated", "resolving", "archived"] as const).map((status) =>
    skillCount(db.db, { status, namespace: { ...namespace, userId: DEVICE_MEMORY_OWNER }, sourceAgent: "codex" }));
  const set = db.db.prepare("UPDATE skill_instances SET status=? WHERE current_id=?");
  set.run("archived", first);
  set.run("resolving", second);
  expect(totals()).toEqual([0, 1, 0]);
  set.run("activated", second);
  expect(totals()).toEqual([1, 0, 0]);
  db.db.prepare("INSERT INTO skill_dirty VALUES (?)").run(second);
  expect(totals()).toEqual([0, 0, 1]);
  const ids = skillMembers(db.db, { status: "archived" });
  expect(skillPage(db.db, ids, { status: "archived" })[0]?.metadata?.choices).toHaveLength(1);
  expect(skillPage(db.db, ids, { status: "activated" })).toEqual([]);
  expect(skillCount(db.db, { namespace: { ...namespace, userId: "unrelated" } })).toBe(0);
});

it.each(["report", ""])(
  "recognizes complete moves, never publishes ambiguous partial duplicates, and preserves copies separately (%s)",
  async (name) => {
    const { scan, service, list, selected, read, run, completeJson } = setup();
    const previous = skill("old", name, "# Create Reports\n\nCollect evidence."),
      next = skill("new", name, "# Create Reports\n\nCollect evidence.");
    const id = scan([previous]).skills[0]!.memoryId!,
      instance = selected();
    await run();
    service.archiveMemory(id, { namespace });
    const at = list().items[0]!.updatedAt;
    scan([next], "codex", false);
    expect(selected()).toBe(instance);
    scan([next]);
    expect(list().items[0]).toMatchObject({ id, updatedAt: at, status: "archived", metadata: { instance } });
    expect(read(instance).metadata.historyCount).toBe(0);
    await run();
    expect(completeJson).toHaveBeenCalledTimes(1);
    scan([next, previous]);
    expect(list().total).toBe(1);
    expect(read(instance).metadata.choices).toHaveLength(2);
  }
);
it("does not overwrite new display data when V1 finishes after V2, and reads only requested versions", async () => {
  const { scan, selected, read, run, completeJson, catalog, service } = setup();
  const v1 = skill("one", "report", "Original article."),
    v2 = skill("one", "report", "Rewritten version.");
  const old = scan([v1]).skills[0]!.memoryId!,
    instance = selected();
  let finish!: (value: typeof bilingual) => void;
  completeJson.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      })
  );
  const pending = run();
  scan([v2]);
  expect(selected()).toBe(instance);
  expect(await run()).toBe("generated");
  finish({ ...bilingual, displayTitle: { ...bilingual.displayTitle, "zh-CN": "过期的旧标题" } });
  expect(await pending).toBe("stale");
  expect(displayFromRow(catalog.display(instance)!)).toEqual(bilingual);
  const detail = read(instance);
  expect(detail.body).toBe(v2.content);
  expect(detail.metadata.historyCount).toBe(1);
  expect(detail.metadata).not.toHaveProperty("history");
  expect(() => read(instance, "version:" + detail.id)).toThrow();
  const history = read(instance, "history");
  expect(history.body).toBe("");
  expect(history.metadata.history).toMatchObject([{ id: old }]);
  const original = read(instance, "version:" + old);
  expect(original.metadata.versionId).toBe(old);
  expect(original.body).toBe(v1.content);
  expect(service.panelItems({ layer: "Skill", q: "测试结果" }).total).toBe(1);
  expect(service.panelItems({ layer: "Skill", q: "rewritten version" }).total).toBe(0);
  scan([v2]);
  await run();
  expect(completeJson).toHaveBeenCalledTimes(2);
});
it("drops an outstanding request across disconnect and reconnect; recovery reuses completed text", async () => {
  const { scan, selected, list, run, service, completeJson, read, catalog } = setup();
  const source = skill("demo", "report", "Original article.");
  scan([source]);
  const id = selected();
  const disconnect = () =>
    service.reconcileAgentSkills({
      namespace,
      sourceAgentId: "codex",
      complete: false,
      disconnected: true,
      skills: []
    });
  const resume = () =>
    service.reconcileAgentSkills({
      namespace,
      sourceAgentId: "codex",
      complete: true,
      connectionState: "connected",
      skills: [source]
    });
  const pending = run();
  disconnect();
  expect(list().total).toBe(0);
  expect(() => read(id)).toThrow();
  resume();
  expect(await pending).toBe("stale");
  expect(await run()).toBe("generated");
  disconnect();
  expect(catalog.display(id)?.display_source).toBe("model");
  resume();
  expect(selected()).toBe(id);
  await run();
  expect(completeJson).toHaveBeenCalledTimes(2);
});

it("refreshes affected pages only, including new bilingual search hits, without expiring either panel", async () => {
  const { db, service, scan, catalog, completeJson, run } = setup();
  scan(Array.from({ length: 45 }, (_, i) => skill("d" + i, "report-" + i, "Run example " + i)));
  const read = vi.spyOn(service, "readPanel");
  const open = async (q?: string) =>
    PanelBrowsePageSchema.parse(
      await service.browsePanel(
        {
          op: "create",
          filter: { layer: "Skill", sourceAgent: "codex", q }
        },
        {}
      )
    );
  const first = await open();
  const empty = await open("测试结果");
  const other = PanelBrowsePageSchema.parse(
    await service.browsePanel({ op: "create", filter: { layer: "L1" } }, {})
  );
  const page = async (n: number, viewId = first.viewId) =>
    PanelBrowsePageSchema.parse(await service.browsePanel({ op: "page", page: n, viewId }, {}));
  const check = (n: number) => service.browsePanel({ op: "check", page: n, viewId: first.viewId }, {});
  const second = await page(2);
  expect(first.total).toBe(45);
  const target = first.items![0]!.id;
  read.mockClear();
  db.db.prepare("UPDATE memories SET info_json=json_set(info_json,'$.support',42) WHERE id=?").run(target);
  expect(await check(1)).toMatchObject({ updated: false, pageRevision: first.pageRevision });
  expect((await page(1)).items).toEqual(first.items);
  expect(read).not.toHaveBeenCalled();
  expect(await run(target)).toBe("generated");
  expect(completeJson).toHaveBeenCalledOnce();
  expect(await check(1)).toMatchObject({ updated: true, safety: first.safety });
  expect(await check(2)).toMatchObject({ updated: false, pageRevision: second.pageRevision });
  expect((await page(3)).items).toHaveLength(5);
  const updated = await page(1);
  expect(updated.items![0]!.title).toBe(bilingual.displayTitle["zh-CN"]);
  expect(updated.pageRevision).not.toBe(first.pageRevision);
  expect((await page(2)).items).toEqual(second.items);
  expect(read.mock.calls.map((c) => c[0])).toEqual(["page", "page"]);
  expect(await service.browsePanel({ op: "check", viewId: other.viewId }, {})).toMatchObject({
    safety: other.safety
  });
  expect(empty.total).toBe(0);
  expect(await page(1, empty.viewId)).toMatchObject({ total: 1, items: [{ id: target }] });
  service.archiveMemory(target, { namespace });
  expect(await page(1)).toMatchObject({ total: 45, safety: first.safety });
  expect((await page(1)).items![0]).toMatchObject({ id: target, status: "archived" });
  expect(completeJson).toHaveBeenCalledOnce();
  expect(catalog.display(String(first.items![0]!.metadata?.instance))?.display_status).toBe("ready");
});

it("never publishes an outdated in-flight read and updates membership when a card arrives", async () => {
  const { db, service, scan } = setup();
  const records = Array.from({ length: 21 }, (_, i) => skill("d" + i, "report-" + i, "Run example " + i));
  scan(records);
  const target = skillMembers(db.db, {})[20]!;
  const read = service.readPanel.bind(service);
  let changed = false;
  vi.spyOn(service, "readPanel").mockImplementation(async (method, args, signal) => {
    const result = await read(method, args, signal);
    if (method === "page" && (args[0] as string[]).includes(target) && !changed) {
      changed = true;
      db.db
        .prepare("UPDATE skill_display SET title=? WHERE instance_id=?")
        .run(JSON.stringify(bilingual.displayTitle), target);
    }
    return result;
  });
  const first = PanelBrowsePageSchema.parse(
    await service.browsePanel({ op: "create", filter: { layer: "Skill" } }, {})
  );
  const second = () => service.browsePanel({ op: "page", viewId: first.viewId, page: 2 }, {});
  expect(await second()).toMatchObject({ items: [{ title: bilingual.displayTitle["zh-CN"] }] });
  scan([...records, skill("extra", "new-item", "More data")]);
  expect(await second()).toMatchObject({ total: 22, viewId: first.viewId });
});

it("rechecks withdrawal after selecting page members and expires the open snapshot", async () => {
  const { db, service, scan, list } = setup();
  scan([skill("abc", "private-skill", "Do not disclose this draft.")]);
  const view = await service.browsePanel({ op: "create", filter: { layer: "Skill" } }, {});
  expect(view).toMatchObject({ total: 1, items: [{ id: list().items[0]!.id }] });
  const ids = skillMembers(db.db, {});
  db.db.prepare("UPDATE memories SET deleted_at='2026-12-18T00:00:00.000Z' WHERE id=?").run(list().items[0]!.id);
  expect(skillPage(db.db, ids, {})).toEqual([]);
  await expect(
    (async () => {
      await service.browsePanel({ op: "page", page: 1, viewId: (view as { viewId: string }).viewId }, {});
    })()
  ).rejects.toThrow(/expired|refresh/);
  expect(list().total).toBe(0);
});
it("keeps same-name installations grouped even when one name was inferred from the folder", () => {
  const { scan, list, selected, read } = setup();
  scan([skill("writer", "", "# Write reports\n\nSource A.")]);
  scan([skill("writer", "writer", "# Write reports\n\nSource B.")], "cursor");
  expect(list().total).toBe(1);
  expect(read(selected()).metadata.choices).toHaveLength(2);
});
it("stops invalid responses after three attempts and ignores third-party display metadata", async () => {
  const { scan, run, completeJson, db, catalog, selected, service } = setup();
  const input = skill("manual", "notes", "Notes.");
  scan([input]);
  completeJson.mockResolvedValue({
    ...bilingual,
    displayTitle: { ...bilingual.displayTitle, "zh-CN": "使用说明" }
  });
  for (let i = 0; i < 3; i++) {
    db.db.prepare("UPDATE evolution_jobs SET available_at=NULL WHERE job_type='skill_display'").run();
    expect((await service.runWorkerOnce(10)).failed).toBe(1);
    expect(
      db.db.prepare("SELECT status,failure_count FROM evolution_jobs WHERE job_type='skill_display'").get()
    ).toEqual({ status: i === 2 ? "dead_letter" : "failed", failure_count: i + 1 });
    scan([input]);
  }
  expect(catalog.display(selected())?.due).toBeNull();
  await run();
  expect(completeJson).toHaveBeenCalledTimes(3);
  const rich = skill(
    "manual",
    "",
    "---\nname: notes\ndisplayTitle:\n  zh-CN: 创建测试报告\n  en-US: Create Test Reports\ndisplayDescription:\n  zh-CN: 整理测试结果并保存报告。\n  en-US: Write a report containing test results.\n---\nNotes."
  );
  scan([rich]);
  expect(catalog.display(selected())?.display_source).not.toBe("native");
  await run();
  expect(completeJson).toHaveBeenCalledTimes(3);
});
it("upgrades only an ambiguous old generated guide once and retains its prior text", async () => {
  const { db, catalog, selected, read } = setup();
  const procedure = {
    summary: "核对软件发布之前的验证结果。",
    triggerContext: "交付应用程序的新版本之前",
    steps: [
      { title: "Review", body: "Review all issues in this build" },
      { title: "Export", body: "Export the results as a report" }
    ]
  };
  const guide =
    "# Review\n\n" +
    procedure.summary +
    "\n\n**When to use**\n" +
    procedure.triggerContext +
    "\n\n**Procedure**\n" +
    procedure.steps.map((s, n) => n + 1 + ". **" + s.title + "** - " + s.body).join("\n");
  insertActiveSkillMemoryForTest(db, {
    id: "old-report",
    userId: "local-user",
    sessionId: "report",
    agentId: "memmy",
    profileId: "default",
    name: "report",
    invocationGuide: guide,
    procedureJson: procedure
  });
  const instance = selected();
  const save = vi.fn(
    (
      row: NonNullable<ReturnType<typeof catalog.repos.memories.get>>,
      result: { body: string },
      language: string
    ) => {
      catalog.repos.memories.update({
        ...row,
        memoryValue: result.body,
        properties: {
          ...row.properties,
          internal_info: { ...row.properties.internal_info, contentLanguage: language }
        }
      });
    }
  );
  const llm = {
    isConfigured: () => true,
    async completeJson<T extends Record<string, unknown>>(messages: { role: string; content: string }[]) {
      const data = JSON.parse(messages[1]!.content);
      return (data.fields
        ? {
            fields: data.fields.map((s: string) =>
              s.startsWith("Review all")
                ? "核对本次构建的所有问题"
                : s.startsWith("Export the")
                  ? "将结果导出为报告"
                  : s
            ),
            title: "复核发布改动"
          }
        : bilingual) as unknown as T;
    }
  };
  const id = String(
    db.db.prepare("SELECT id FROM evolution_jobs WHERE job_type='skill_guide_upgrade'").pluck().get()
  );
  for (let i = 0; i < 2; i++)
    await runSkillJob(catalog, catalog.repos.runtime.getJob(id)!, llm, { language: "zh", save });
  expect(save).toHaveBeenCalledTimes(1);
  expect(read(instance).body).toContain("核对本次构建的所有问题");
  const history = read(instance, "history").metadata.history as { id: string }[];
  expect(history).toHaveLength(1);
  expect(read(instance, "version:" + history[0]!.id).body).toBe(guide);
});

it("lists verified recorded skills independently of the activation index; withdrawal retains display until explicit removal", async () => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "skill-catalog-")));
  try {
    const { db } = setup();
    const catalog = new SkillCatalog(new Repositories(db.db), join(root, "memmy.db"));
    const pluginId = "teach-mode",
      sessionId = randomUUID(),
      instanceId = randomUUID(),
      name = "export-report";
    const folder = join(root, "plugin-data", pluginId),
      directory = join(folder, "generated-skills", name);
    mkdirSync(join(directory, "references"), { recursive: true });
    const recording = join(folder, "event-sessions", sessionId);
    mkdirSync(recording, { recursive: true });
    const hash = (s: string) => createHash("sha256").update(s).digest("hex");
    const source = {
      pluginId,
      sessionId,
      schema: "memmy.recorded-skill/v1",
      eventsSha256: hash("private recording"),
      draftSha256: hash("draft")
    };
    writeFileSync(join(recording, "session.json"), JSON.stringify({ ...source, id: sessionId }));
    const events = join(recording, "events.jsonl");
    writeFileSync(events, "private recording");
    const files: Record<string, string> = {};
    for (const [key, body] of Object.entries({
      "SKILL.md": "---\nname: " + name + "\n---\n# Export a report\n\nPublish results.",
      "references/source.json": JSON.stringify(source),
      "references/teaching-gaps.json": "{}",
      "references/events.jsonl": "private evidence"
    })) {
      writeFileSync(join(directory, key), body);
      files[key] = hash(body);
    }
    const registry = join(folder, ".generated-skills.json"),
      entry = {
        instanceId,
        name,
        directory,
        files,
        checks: { ["event-sessions/" + sessionId + "/events.jsonl"]: source.eventsSha256 }
      };
    writeFileSync(registry, JSON.stringify([entry]));
    catalog.sync();
    expect(skillMembers(db.db, {})).toEqual([instanceId]);
    const detail = () => skillPanelResource(catalog, "skill-view:" + instanceId + ":detail").item;
    expect(detail().body).toContain("Publish results");
    const seen = vi.fn();
    const jobId = String(
      db.db.prepare("SELECT id FROM evolution_jobs WHERE job_type='skill_display'").pluck().get()
    );
    const job = catalog.repos.runtime.getJob(jobId)!;
    expect(job.targetMemoryId).toBeUndefined();
    await runSkillJob(
      catalog,
      job,
      {
        isConfigured: () => true,
        async completeJson<T extends Record<string, unknown>>(messages: unknown) {
          seen(JSON.stringify(messages));
          return bilingual as unknown as T;
        }
      },
      { language: "zh", save: vi.fn() }
    );
    expect(seen).toHaveBeenCalledOnce();
    expect(seen.mock.calls[0]![0]).not.toMatch(/private|sessionId|draftSha256/);
    writeFileSync(registry, JSON.stringify([{ ...entry, archived: true }]));
    catalog.sync();
    expect(detail().status).toBe("archived");
    writeFileSync(events, "invalid");
    catalog.sync();
    expect(skillMembers(db.db, {})).toEqual([]);
    expect(detail).toThrow();
    expect(catalog.display(instanceId)?.display_source).toBe("model");
    writeFileSync(events, "private recording");
    catalog.sync();
    expect(detail().status).toBe("archived");
    expect(catalog.display(instanceId)?.due).toBeNull();
    mkdirSync(join(folder, ".removed-skills"));
    writeFileSync(join(folder, ".removed-skills", instanceId), "true");
    writeFileSync(registry, "[]");
    catalog.sync();
    expect(catalog.display(instanceId)).toBeUndefined();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it("keeps history scoped to the selected installation and removes unavailable versions from both projections", () => {
  const { scan, list, db, read, completeJson } = setup();
  const codex = skill("one", "report", "Original Codex report.");
  const other = skill("two", "report", "Original Hermes report.");
  const first = scan([codex]).skills[0]!.memoryId!;
  const second = scan([other], "hermes").skills[0]!.memoryId!;
  scan([skill("one", "report", "Updated Codex report.")]);
  scan([skill("two", "report", "Updated Hermes report.")], "hermes");
  const choices = list().items[0]!.metadata?.choices as { instance: string; source: string }[];
  const id = choices.find((item) => item.source === "codex")!.instance;
  const peer = choices.find((item) => item.source === "hermes")!.instance;
  expect(read(id).metadata.historyCount).toBe(1);
  expect(read(id, "version:" + first).body).toBe(codex.content);
  expect(() => read(id, "version:" + second)).toThrow();
  expect(() => read(peer, "version:" + first)).toThrow();
  db.db.prepare("UPDATE memories SET deleted_at=updated_at WHERE id=?").run(first);
  expect(read(id).metadata.historyCount).toBe(0);
  expect(read(id, "history").metadata.history).toEqual([]);
  expect(() => read(id, "version:" + first)).toThrow();
  expect(read(peer, "version:" + second).body).toBe(other.content);
  expect(completeJson).not.toHaveBeenCalled();
});
