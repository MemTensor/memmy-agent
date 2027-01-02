import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resolveCursorDataPaths } from "../../../src/agent-source/agent-paths.js";
import { DEFAULT_MEMMY_CONFIG, MemoryDb } from "../../../src/index.js";
import { withCreditCheckpoints } from "../../../src/model/credit-checkpoint.js";
import { createLlmClient } from "../../../src/model/llm.js";
import { acceptsModelStep, checkModelSend } from "../../../src/model/request-scope.js";
import { withJobLeaseGuard } from "../../../src/storage/job-lease-context.js";
import { Repositories, type EvolutionJobRecord } from "../../../src/storage/repositories.js";
import { setMetadata } from "../../../src/service/l3-field/field-index.js";
import {
  enqueueFieldWork,
  generateFieldWork,
  planCards,
  planFieldWork
} from "../../../src/service/l3-field/field-generation.js";
import { at, setup } from "./field-reader-fixture.js";

const day = 86400000;
const zh = ["上线前先做什么？", "必须先确认，再发布。"];
const en = ["What happens before release?", "Confirm first, then release."];
const zhRepair = ["发布顺序", zh[1]];
const enRepair = ["Release order", en[1]];
const facts = ["文档有两种格式", "标题为绿色", "文档已整理", "项目提供插图", "主题为白色"];
const titles = ["Formats", "Titles", "Documents", "Illustrations", "Theme"];

let x: ReturnType<typeof setup>;
let now: number;
beforeEach(() => {
  x = setup(true);
  now = Date.now();
});
afterEach(() => {
  vi.unstubAllGlobals();
  x.close();
});

function next(time = now) {
  const id = enqueueFieldWork(x.repos, time);
  return id ? x.repos.runtime.getJob(id) : undefined;
}

async function run(job = next()!, enabled = () => true, shutdown?: AbortSignal) {
  const { runtime } = x.repos;
  const claim = runtime.claimQueuedJob(job.id, { owner: "field-test", leaseSeconds: 60 })!;
  await withJobLeaseGuard(
    claim,
    () => runtime.isJobLeaseHeld(claim),
    () => generateFieldWork(x.repos, claim, x.llm, enabled, shutdown)
  );
  expect(runtime.completeJob(job.id, undefined, claim)?.status).toBe("succeeded");
}

function scan(flush = false) {
  x.scan();
  planCards(x.repos, now, flush);
}
function assign(project: "a" | "b" | "none", all = false) {
  x.put("projectless-thread-ids", project === "none" ? ["parent", "side"] : []);
  x.put("thread-project-assignments", {
    parent: { projectId: project === "b" ? "b" : "a" },
    other: { projectId: all ? project : "a" }
  });
  scan();
}

async function cards() {
  const result = [];
  for (const p of await x.catalog()) {
    const refs = (await x.panel.run({ op: "open", scope: p.id })).refs!;
    result.push(...(await x.panel.run({ op: "page", scope: p.id, refs })).cards!);
  }
  return result;
}

function cursorWorkspace() {
  vi.stubEnv("APPDATA", undefined);
  vi.stubEnv("XDG_CONFIG_HOME", undefined);
  const paths = resolveCursorDataPaths({ homeDirectory: x.homeDir });
  expect(paths.userDirectory.startsWith(x.homeDir)).toBe(true);
  const file = join(x.homeDir, "demo.code-workspace");
  const storage = join(paths.workspaceStorageDirectory, "multi");
  mkdirSync(storage, { recursive: true });
  mkdirSync(join(x.homeDir, "docs"));
  mkdirSync(dirname(paths.globalStateDbPath), { recursive: true });
  const db = new Database(paths.globalStateDbPath);
  try {
    db.exec("CREATE TABLE composerHeaders(composerId,workspaceId); INSERT INTO composerHeaders VALUES('side','multi')");
  } finally {
    db.close();
  }
  writeFileSync(join(storage, "workspace.json"), JSON.stringify({ workspace: pathToFileURL(file).href }));
  x.repos.db.prepare("UPDATE sessions SET source='cursor', workspace_path=? WHERE id='side'").run(x.root);
  x.repos.db.exec("UPDATE episodes SET title=''");
  return (...roots: string[]) => {
    writeFileSync(file, JSON.stringify({ folders: roots.map((path) => ({ path })) }));
    scan(true);
  };
}

describe("field card ownership and repair", () => {
  it.each(["zh", "en"])("keeps %s and repairs only the missing language on a JSON-only endpoint", async (kept) => {
    x.item(["side"], "上线前必须先确认，再发布。");
    scan(true);
    x.llm = createLlmClient({
      ...DEFAULT_MEMMY_CONFIG.summary,
      provider: "openai_compatible",
      model: "deepseek-chat",
      apiKey: "test",
      endpoint: "https://api.deepseek.com/v1"
    });
    const initial = kept === "zh" ? [...zh, "", ""] : ["", "", ...en];
    const responses = [initial, kept === "zh" ? enRepair : zhRepair];
    const formats: unknown[] = [];
    vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
      const { response_format } = JSON.parse(String(init.body));
      formats.push(response_format);
      if (response_format?.type !== "json_object") return Response.json({ error: "Unsupported format" }, { status: 400 });
      const content = JSON.stringify({ A: responses.shift() });
      return Response.json({ choices: [{ message: { content } }] });
    });

    await run();
    expect((await cards())[0]!.values).toEqual(initial.map(value => value || null));
    await run();
    expect((await cards())[0]!.values).toEqual(kept === "zh" ? [...zh, ...enRepair] : [...zhRepair, ...en]);
    expect(formats).toEqual([{ type: "json_object" }, { type: "json_object" }]);
    expect(next(now + 8 * day)).toBeUndefined();
  });

  it.each(["queued", "sent", "repair-queued", "repair-sent"])(
    "retains a %s card while its folder is outside the Cursor workspace",
    async (stage) => {
      const roots = cursorWorkspace();
      x.item(["side"], "上线前必须先确认，再发布。");
      roots("repo", "docs");
      const repair = stage.startsWith("repair");
      const sent = stage.endsWith("sent");
      if (repair) {
        x.complete.mockResolvedValueOnce(JSON.stringify({ A: [...zh, "", ""] }));
        await run();
      }
      const job = next()!;
      if (!sent) roots("docs");
      x.complete.mockImplementationOnce(async () => {
        checkModelSend(true);
        if (sent) roots("docs");
        return JSON.stringify({ A: repair ? enRepair : [...zh, ...en] });
      });
      await run(job);
      expect(x.repos.db.prepare("SELECT scope,reason FROM field_entry").get()).toEqual({
        scope: null,
        reason: "outside_workspace"
      });
      expect(await cards()).toEqual([]);
      expect(next(now + day)).toBeUndefined();
      expect(x.complete).toHaveBeenCalledTimes(Number(repair) + Number(sent));

      roots("repo", "docs");
      if (!sent) {
        if (repair) expect((await cards())[0]!.values).toEqual([...zh, null, null]);
        expect(x.repos.db.prepare("SELECT state FROM field_request").pluck().get()).toBe(repair ? "repair" : "pending");
        await run();
      }
      expect((await cards())[0]!.values).toEqual([...zh, ...(repair ? enRepair : en)]);
      expect(next(now + 8 * day)).toBeUndefined();
      expect(x.complete).toHaveBeenCalledTimes(repair ? 2 : 1);
    }
  );

  it.each(["zh", "en"])("keeps accepted %s through repeated pauses and a move during repair", async (kept) => {
    x.item(["side"], "上线前必须先确认，再发布。");
    scan(true);
    const initial = kept === "zh" ? [...zh, "", ""] : ["", "", ...en];
    x.complete.mockResolvedValueOnce(JSON.stringify({ A: initial }));
    await run();
    const partial = initial.map((value) => value || null);
    expect((await cards())[0]!.values).toEqual(partial);
    for (let i = 0; i < 3; i++) {
      const job = next()!;
      expect(job.payload.repair).toBe(true);
      if (i === 0) assign("none");
      else
        x.complete.mockImplementationOnce(async () => {
          assign("none");
          checkModelSend(true);
          throw Error("unassigned prompt reached dispatch");
        });
      await run(job);
      expect(await cards()).toEqual([]);
      expect(next(now + day)).toBeUndefined();
      assign("a");
      expect((await cards())[0]!.values).toEqual(partial);
    }
    x.complete.mockImplementationOnce(async (_, options) => {
      expect(options.jsonSchema).toMatchObject({ properties: { A: { maxItems: 2 } } });
      checkModelSend(true);
      assign("b");
      return JSON.stringify({ A: kept === "zh" ? enRepair : zhRepair });
    });
    await run();
    expect((await x.catalog())[0]!.name).toBe("Plugin");
    expect((await cards())[0]!.values).toEqual(kept === "zh" ? [...zh, ...enRepair] : [...zhRepair, ...en]);
    expect(x.repos.db.prepare("SELECT attempts,state FROM field_request").get()).toEqual({
      attempts: 2,
      state: "done"
    });
    expect(next(now + 8 * day)).toBeUndefined();
  });

  it.each(["first", "repair"])("caches a valid %s reply with no project, without sending again", async (stage) => {
    x.item(["side"], "上线前必须先确认，再发布。");
    scan(true);
    if (stage === "repair") {
      x.complete.mockResolvedValueOnce(JSON.stringify({ A: [...zh, "", ""] }));
      await run();
    }
    x.complete.mockImplementationOnce(async () => {
      checkModelSend(true);
      assign("none");
      return JSON.stringify({ A: stage === "first" ? [...zh, ...en] : enRepair });
    });
    await run();
    expect(await cards()).toEqual([]);
    expect(next(now + day)).toBeUndefined();
    assign("b");
    expect((await cards())[0]!.values).toEqual([...zh, ...(stage === "first" ? en : enRepair)]);
    expect(next(now + 8 * day)).toBeUndefined();
    expect(x.complete).toHaveBeenCalledTimes(stage === "first" ? 1 : 2);
  });

  it("does not revive a request when revoked access returns before its reply", async () => {
    x.item(["side"], "上线前必须先确认，再发布。");
    scan(true);
    x.complete.mockImplementationOnce(async () => {
      checkModelSend(true);
      x.put("local-projects", { a: { ...x.projects.a, access: "revoked" } });
      scan();
      expect(await cards()).toEqual([]);
      x.put("local-projects", x.projects);
      scan();
      return JSON.stringify({ A: [...zh, ...en] });
    });
    await run();
    expect(await cards()).toHaveLength(1);
    expect(x.repos.db.prepare("SELECT state,attempts,result FROM field_request").get()).toEqual({
      state: "unknown",
      attempts: 1,
      result: null
    });
    expect(next(now + day)).toBeUndefined();
    expect(x.complete).toHaveBeenCalledTimes(1);
  });

  it.each(["revoked", "owner", "device", "changed", "deleted", "unknown", "replaced"])(
    "rejects late replies after %s",
    async (mode) => {
      const item = x.item(["side"], "上线前必须先确认，再发布。");
      const db = x.repos.db;
      scan(true);
      x.complete.mockImplementationOnce(async () => {
        checkModelSend(true);
        assign("none");
        if (mode === "revoked") db.exec("UPDATE field_entry SET reason='revoked'");
        if (mode === "owner") db.exec("UPDATE field_scope SET owner='different'");
        if (mode === "device") db.exec("UPDATE field_scope SET machine='different'");
        if (mode === "changed") db.exec("UPDATE l3_items SET content='新正文'");
        if (mode === "deleted") x.repos.l3Field.inactivateItem(item.id, { removedEvidenceAt: at });
        if (mode === "unknown") db.exec("UPDATE field_request SET state='unknown'");
        if (mode === "replaced") db.exec("UPDATE field_request SET job='different'");
        return JSON.stringify({ A: [...zh, ...en] });
      });
      await run();
      expect(db.prepare("SELECT count(*) FROM field_request WHERE result IS NOT NULL").pluck().get()).toBe(0);
      if (mode === "unknown") expect(db.prepare("SELECT state FROM field_request").pluck().get()).toBe("unknown");
      if (mode === "replaced") expect(db.prepare("SELECT job FROM field_request").pluck().get()).toBe("different");
    }
  );
});

function prepareGroup(moved = 1) {
  for (const [i, fact] of facts.slice(0, 4).entries()) x.item([i < moved ? "side" : "other"], fact);
  scan();
  return x.repos.db.prepare("SELECT item FROM field_entry ORDER BY item").pluck().all() as string[];
}

function reply(input: Record<string, { fact: string }>) {
  return JSON.stringify(
    Object.fromEntries(
      Object.entries(input).map(([key, { fact }]) => [
        key,
        ["项目说明", fact, titles[facts.indexOf(fact)], "Project information."]
      ])
    )
  );
}

async function assertMapped(count: number) {
  const all = await cards();
  expect(all).toHaveLength(count);
  for (const c of all) {
    expect(c.values?.[1]).toBe(c.raw);
    expect(c.values?.[2]).toBe(titles[facts.indexOf(c.raw)]);
  }
}

describe("dispatch-time changes", () => {
  it("keeps a repair unissued if paused before HTTP admission", async () => {
    x.item(["side"], "上线前必须先确认，再发布。");
    scan(true);
    x.complete.mockResolvedValueOnce(JSON.stringify({ A: [...zh, "", ""] }));
    await run();
    let enabled = true;
    let sent = 0;
    x.complete.mockImplementationOnce(async () => {
      enabled = false;
      checkModelSend(true);
      sent++;
      return "{}";
    });
    await run(next(), () => enabled);
    expect(sent).toBe(0);
    expect(x.repos.db.prepare("SELECT state,attempts FROM field_request").get()).toEqual({
      state: "repair",
      attempts: 1
    });
    expect((await cards())[0]!.values).toEqual([...zh, null, null]);
    x.complete.mockResolvedValueOnce(JSON.stringify({ A: enRepair }));
    await run();
    expect((await cards())[0]!.values).toEqual([...zh, ...enRepair]);
    expect(next(now + day)).toBeUndefined();
  });

  it.each(["shutdown", "revoked", "deleted", "changed"])(
    "rejects both checkpoint and final write after %s even during a config pause",
    async (reason) => {
      const item = x.item(["side"], facts[0]);
      scan(true);
      let enabled = true;
      let checkpoint: boolean | undefined;
      const stop = new AbortController();
      x.complete.mockImplementationOnce(async (messages) => {
        checkModelSend(true, "step");
        enabled = false;
        if (reason === "shutdown") stop.abort();
        if (reason === "revoked") {
          x.put("local-projects", { a: { ...x.projects.a, access: "revoked" } });
          scan();
        }
        if (reason === "deleted") x.repos.l3Field.inactivateItem(item.id, { removedEvidenceAt: at });
        if (reason === "changed") x.repos.db.exec("UPDATE l3_items SET content='正文已变化'");
        checkpoint = acceptsModelStep("step");
        return reply(JSON.parse(messages[1]!.content));
      });
      await run(next(), () => enabled, stop.signal);
      expect(checkpoint).toBe(false);
      expect(x.repos.db.prepare("SELECT COUNT(*) FROM field_request WHERE result IS NOT NULL").pluck().get()).toBe(0);
    }
  );

  it.each([0, 1, 2, 3])(
    "removes slot %i, rebuilding the schema and mapping without waiting for a scan",
    async (removed) => {
      const ids = prepareGroup();
      let wire = 0;
      x.complete.mockImplementation(async (messages, options) => {
        if (x.complete.mock.calls.length === 1) {
          x.repos.l3Field.inactivateItem(ids[removed]!, { removedEvidenceAt: at });
        }
        checkModelSend(true);
        wire++;
        const input = JSON.parse(messages[1]!.content);
        expect(Object.keys(input)).toEqual(["A", "B", "C"]);
        expect(options.jsonSchema?.required).toEqual(["A", "B", "C"]);
        return reply(input);
      });
      await run();
      expect(wire).toBe(0);
      const queued = next(now + 30_000);
      expect(queued).toBeTruthy();
      await run(queued);
      expect(wire).toBe(1);
      await assertMapped(3);
      scan();
      expect(next(now + 8 * day)).toBeUndefined();
    }
  );

  it.each([1, 2, 4])(
    "sends only same-project groups after moving %i items, without resetting eligibility",
    async (moved) => {
      prepareGroup(moved);
      const sent: number[][] = [];
      x.complete.mockImplementation(async (messages) => {
        if (x.complete.mock.calls.length === 1) assign("b");
        checkModelSend(true);
        const input: Record<string, { fact: string }> = JSON.parse(messages[1]!.content);
        sent.push(Object.values(input).map((v) => facts.indexOf(v.fact)));
        return reply(input);
      });
      await run();
      if (moved !== 4) {
        await run();
        await run();
      }
      expect(sent.map((a) => a.length).sort()).toEqual(moved === 4 ? [4] : [moved, 4 - moved]);
      expect(sent.every((a) => a.every((n) => n < moved) || a.every((n) => n >= moved))).toBe(true);
      await assertMapped(4);
      expect(next(now + day)).toBeUndefined();
    }
  );

  it("keeps new items out of an interrupted batch, even after the projects reunite", async () => {
    prepareGroup();
    const sizes: number[] = [];
    x.complete.mockImplementation(async (messages) => {
      if (x.complete.mock.calls.length === 1) assign("b");
      checkModelSend(true);
      const input = JSON.parse(messages[1]!.content);
      sizes.push(Object.keys(input).length);
      return reply(input);
    });
    await run();
    x.item(["side"], facts[4]);
    assign("a");
    await run();
    await run();
    expect(sizes.sort()).toEqual([1, 3]);
    expect(next(now + 599999)).toBeUndefined();
    await run(next(now + 600000));
    await assertMapped(5);
  });
});

// Stop just after the normal HTTP checkpoint commits. Simulate lease recovery
// on another connection, leaving the surviving entries in their original slots.
async function interrupt(job: EvolutionJobRecord, pauseAfterSend = false) {
  const { runtime, db } = x.repos;
  const claim = runtime.claimQueuedJob(job.id, { owner: "before", leaseSeconds: 60 })!;
  const llm = createLlmClient({
    ...DEFAULT_MEMMY_CONFIG.summary,
    provider: "openai_compatible",
    model: "fixture",
    apiKey: "test",
    endpoint: "https://example.invalid/v1"
  });
  let enabled = true;
  const wire = vi.fn<typeof fetch>(async (_, init) => {
    if (pauseAfterSend) enabled = false;
    const body = JSON.parse(String(init?.body));
    const content = reply(JSON.parse(body.messages[1].content));
    return Response.json({ choices: [{ message: { content } }] });
  });
  vi.stubGlobal("fetch", wire);
  await expect(
    withJobLeaseGuard(
      claim,
      () => runtime.isJobLeaseHeld(claim),
      () =>
        withCreditCheckpoints(
          () => undefined,
          (key, value) => {
            runtime.saveModelStep(claim.id, key, value, undefined, claim);
            db.prepare("UPDATE evolution_jobs SET lease_token='interrupted',leased_until=? WHERE id=?").run(
              new Date(now - 1000).toISOString(),
              claim.id
            );
          },
          () => generateFieldWork(x.repos, claim, llm, () => enabled)
        )
    )
  ).rejects.toThrow(/lease/);
  expect(wire).toHaveBeenCalledTimes(1);
  return async () => {
    const disk = new MemoryDb({ path: join(x.homeDir, "field.sqlite"), skipMigrations: true });
    try {
      const repos = new Repositories(disk.db);
      const recovered = repos.runtime.claimQueuedJob(job.id, { owner: "after" })!;
      await withJobLeaseGuard(
        recovered,
        () => repos.runtime.isJobLeaseHeld(recovered),
        () => generateFieldWork(repos, recovered, x.llm, () => true)
      );
      expect(repos.runtime.completeJob(job.id, undefined, recovered)?.status).toBe("succeeded");
      expect(wire).toHaveBeenCalledTimes(1);
      expect(x.complete).not.toHaveBeenCalled();
    } finally {
      disk.close();
    }
  };
}

describe("field card crash recovery", () => {
  it("recovers a checkpoint saved during a config pause without resending the batch", async () => {
    prepareGroup();
    const restore = await interrupt(next()!, true);
    await restore();
    await assertMapped(4);
    expect(next(now + day)).toBeUndefined();
  });

  it.each([0, 1, 2, 3])("matches receipt slots after deleting slot %i and moving the other items", async (index) => {
    const ids = prepareGroup();
    const restore = await interrupt(next()!);
    x.repos.l3Field.inactivateItem(ids[index]!, { removedEvidenceAt: at });
    assign("b", true);
    await restore();
    await assertMapped(3);
    expect((await x.catalog())[0]!.name).toBe("Plugin");
    expect(next(now + day)).toBeUndefined();
  });

  it.each(["missing", "mismatched", "reordered"])("does not guess or reissue a %s checkpoint", async (mode) => {
    prepareGroup();
    const job = next()!;
    const restore = await interrupt(job);
    const payload = x.repos.runtime.getJob(job.id)!.payload;
    const dispatch = payload.fieldDispatch as { step: string; slots: string[] };
    if (mode === "missing") delete payload.modelSteps;
    if (mode === "mismatched") dispatch.step = "unrelated";
    if (mode === "reordered") dispatch.slots.reverse();
    x.repos.db.prepare("UPDATE evolution_jobs SET payload_json=? WHERE id=?").run(JSON.stringify(payload), job.id);
    await restore();
    expect(
      x.repos.db.prepare("SELECT count(*) FROM field_request WHERE state='unknown' AND attempts=1").pluck().get()
    ).toBe(4);
    scan();
    expect(next(now + 8 * day)).toBeUndefined();
  });
});

describe("legacy unissued card recovery", () => {
  it("revisits an unsent card once after v1, waiting for the folder to return", async () => {
    const roots = cursorWorkspace();
    x.item(["side"], facts[0]);
    roots("repo", "docs");
    const { db, runtime } = x.repos;
    const job = next()!;
    const claim = runtime.claimQueuedJob(job.id, { owner: "old", leaseSeconds: 60 })!;
    runtime.completeJob(job.id, undefined, claim);
    db.exec("UPDATE field_request SET state='expired'");
    setMetadata(x.repos, "recovered-unsent-cards-v1", "1");
    roots("docs");
    const plan = () => Array.from(planFieldWork(x.repos, () => true, now));
    plan();
    expect(next(now + day)).toBeUndefined();
    roots("docs", "repo");
    const resumed = next();
    expect(resumed).toBeDefined();
    x.complete.mockImplementationOnce(async (messages) => reply(JSON.parse(messages[1]!.content)));
    await run(resumed);
    await assertMapped(1);
    plan();
    expect(next(now + 8 * day)).toBeUndefined();
    expect(x.complete).toHaveBeenCalledTimes(1);
  });

  it.each([
    "unsent", "active", "sent", "attempt", "partial", "repair", "unknown", "failed", "revoked", "edited",
    "fieldDispatch", "modelSteps", "already-checked"
  ])(
    "recovers only verifiably unsent rows on the first pass (%s)",
    async (mode) => {
      const { db, runtime } = x.repos;
      db.exec("UPDATE episodes SET title=''");
      const plan = () => Array.from(planFieldWork(x.repos, () => true, now));
      if (mode === "already-checked") plan();
      x.item(["side"], facts[0]);
      scan(true);
      const job = next()!;
      if (mode !== "active") {
        const claim = runtime.claimQueuedJob(job.id, { owner: "old", leaseSeconds: 60 })!;
        runtime.completeJob(job.id, undefined, claim);
      }
      db.exec("UPDATE field_request SET state='expired'");
      if (mode === "sent") db.exec("UPDATE field_request SET sent_ms=100");
      if (mode === "attempt") db.exec("UPDATE field_request SET attempts=1");
      if (mode === "partial") db.exec("UPDATE field_request SET result='{}'");
      if (mode === "repair") db.exec("UPDATE evolution_jobs SET payload_json=json_set(payload_json,'$.repair',1)");
      if (mode === "fieldDispatch" || mode === "modelSteps")
        db.prepare("UPDATE evolution_jobs SET payload_json=json_set(payload_json,?,json('{}'))").run("$." + mode);
      if (mode === "unknown" || mode === "failed") db.prepare("UPDATE field_request SET state=?").run(mode);
      if (mode === "revoked") db.exec("UPDATE field_scope SET revoked=1");
      if (mode === "edited") db.exec("UPDATE l3_items SET content='已修改'");
      plan();
      plan();
      const queued = next(now + day);
      if (mode !== "unsent") {
        expect(queued).toBeUndefined();
        expect(db.prepare("SELECT count(*) FROM field_request WHERE state='pending'").pluck().get()).toBe(0);
        return;
      }
      expect(queued).toBeDefined();
      x.complete.mockImplementationOnce(async (messages) => reply(JSON.parse(messages[1]!.content)));
      await run(queued);
      await assertMapped(1);
      plan();
      expect(next(now + 8 * day)).toBeUndefined();
      expect(x.complete).toHaveBeenCalledTimes(1);
    }
  );
});

it("resumes on live ownership alone after an index change between scheduling passes", async () => {
  x.item(["side"], facts[0]);
  scan(true);
  const queued = next()!;
  assign("none");
  await run(queued);
  expect(x.complete).not.toHaveBeenCalled();
  expect(next(now + day)).toBeUndefined();
  x.put("projectless-thread-ids", []);
  x.put("thread-project-assignments", { parent: { projectId: "b" } });
  x.scan();
  const restored = next()!;
  expect(restored.scopeKey).toBe((await x.catalog())[0]!.id);
  x.complete.mockImplementationOnce(async (messages) => reply(JSON.parse(messages[1]!.content)));
  await run(restored);
  await assertMapped(1);
  expect(next(now + day)).toBeUndefined();
});

it("adds the continuation column once on an existing library without disturbing a completed card", async () => {
  x.item(["side"], facts[0]);
  scan(true);
  x.complete.mockImplementationOnce(async (messages) => reply(JSON.parse(messages[1]!.content)));
  await run();
  const result = x.repos.db.prepare("SELECT result FROM field_request").pluck().get();
  expect(result).toBeTruthy();
  x.repos.db.exec("ALTER TABLE field_request DROP COLUMN resume_group");
  for (let i = 0; i < 2; i++) {
    const upgraded = new MemoryDb({ path: join(x.homeDir, "field.sqlite") });
    try {
      expect(upgraded.db.prepare("SELECT result,resume_group FROM field_request").get()).toEqual({
        result,
        resume_group: null
      });
    } finally {
      upgraded.close();
    }
  }
});
