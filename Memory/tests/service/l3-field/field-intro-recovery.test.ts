import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { MemoryDb } from "../../../src/index.js";
import { enqueueFieldWork, planIntro } from "../../../src/service/l3-field/field-generation.js";
import { byokRuntimeConfig, createMemoryServiceFixture } from "../../fixtures/memory-service-fixture.js";
import { at, machine, setup } from "./field-reader-fixture.js";

const direct = "https://api.deepseek.com/v1";
const proxy = "https://proxy.test.invalid/v1";
const brief = { zh: "你在这里维护项目文档。", en: "You maintain project docs here." };
const fixture = createMemoryServiceFixture();
let x: ReturnType<typeof setup>;
let scope: string;

beforeEach(async () => {
  x = setup(true);
  x.item();
  x.scan();
  scope = (await x.catalog())[0]!.id;
  planIntro(x.repos, scope, x.unit.userId, Date.now());
  expect(enqueueFieldWork(x.repos)).toBeDefined();
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  await fixture.cleanup();
  x.close();
});

function boot(endpoint: string, format?: "json_object" | "text") {
  const config = structuredClone(byokRuntimeConfig());
  config.algorithm.l3FieldCognition.enabled = true;
  config.summary.endpoint = endpoint;
  config.summary.model = "deepseek-v4-flash";
  if (format) config.summary.extraBody = { response_format: { type: format } };
  return fixture.createTestMemoryService({
    config, mode: "dev", db: new MemoryDb({ path: join(x.homeDir, "field.sqlite") }),
    l3FieldEnvironment: () => ({ homeDir: x.homeDir, machineId: machine, tempRoots: [] })
  });
}

const read = async () => (await x.catalog())[0]?.intro;
const request = () => x.repos.db.prepare("SELECT job,state,attempts FROM field_request WHERE op='intro'")
  .get() as { job: string; state: string; attempts: number };

async function interrupt(endpoint: string, missing?: "zh" | "en") {
  const kept = missing === "en" ? { zh: brief.zh } : { en: brief.en };
  const replies = missing ? [kept, { [missing]: brief[missing] }] : [brief];
  const formats: string[] = [];
  vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
    formats.push(JSON.parse(String(init.body)).response_format?.type);
    return Response.json({ choices: [{ message: { content: JSON.stringify(replies.shift()) } }] });
  });
  const service = boot(endpoint);
  if (missing) await service.runWorkerOnce(1);
  // Lose the lease after the HTTP reply commits, before publishing the introduction.
  const runtime = service["repos"].runtime;
  const save = runtime.saveModelStep.bind(runtime);
  vi.spyOn(runtime, "saveModelStep").mockImplementationOnce((id, ...args) => {
    save(id, ...args);
    x.repos.db.prepare("UPDATE evolution_jobs SET leased_until=? WHERE id=?").run(
      new Date(Date.now() - 1000).toISOString(), id
    );
  });
  await service.runWorkerOnce(1);
  await fixture.cleanup();
  const { job, attempts } = request();
  expect(request().state).toBe("sent");
  expect(attempts).toBe(missing ? 2 : 1);
  const repairFormat = endpoint === proxy ? "json_schema" : "json_object";
  expect(formats).toEqual(missing ? ["json_object", repairFormat] : ["json_object"]);
  expect(await read()).toEqual(missing ? kept : undefined);

  const resume = async (next: string, format?: "json_object" | "text") => {
    const restored = boot(next, format);
    await restored.reconcileWorkerStartupInBackground(new AbortController().signal);
    await restored.runWorkerOnce(1);
    expect(formats).toHaveLength(attempts);
    expect(request().attempts).toBe(attempts);
    return read();
  };
  return { job, resume };
}

function expectNoRepeat() {
  const later = Date.now() + 8 * 86400000;
  planIntro(x.repos, scope, x.unit.userId, later);
  expect(enqueueFieldWork(x.repos, later)).toBeUndefined();
}

for (const missing of ["zh", "en"] as const) {
  it.each([[direct, proxy], [proxy, direct], [proxy, proxy]])(
    `recovers the saved ${missing} repair after changing formats from %s to %s`,
    async (from, to) => {
      const { job, resume } = await interrupt(from, missing);
      expect(await resume(to, from === to ? "json_object" : undefined)).toEqual(brief);
      expect(request().state).toBe("done");
      const payload = x.repos.runtime.getJob(job)!.payload;
      expect(payload.modelSteps).toBeUndefined();
      expect(payload.fieldDispatch).toBeUndefined();
      expectNoRepeat();
    }
  );
}

it("recovers the first pass even if the new configuration requests plain text", async () => {
  const { resume } = await interrupt(proxy);
  expect(await resume(direct, "text")).toEqual(brief);
  expectNoRepeat();
});

it.each(["withdrawn", "changed"])("does not publish a saved repair after the source is %s", async reason => {
  const { resume } = await interrupt(proxy, "en");
  if (reason === "withdrawn") x.repos.db.prepare("UPDATE raw_turns SET redacted_at=?").run(at);
  else x.repos.db.exec("UPDATE episodes SET title='New sample'");
  expect(await resume(direct)).toEqual(reason === "withdrawn" ? undefined : { zh: brief.zh });
});

it("does not attach a translation to a different accepted introduction", async () => {
  const { resume } = await interrupt(proxy, "en");
  const changed = { zh: "你在这里维护构建脚本。" };
  x.repos.db.prepare("UPDATE field_request SET result=? WHERE op='intro'").run(JSON.stringify(changed));
  expect(await resume(direct)).toEqual(changed);
  expect(request().state).toBe("unknown");
  expectNoRepeat();
});

it.each(["missing step", "wrong slot", "legacy exact", "legacy changed"])(
  "requires a matching dispatch or an exact legacy checkpoint (%s)",
  async mode => {
    const { job, resume } = await interrupt(proxy, "en");
    const payload = x.repos.runtime.getJob(job)!.payload;
    if (mode === "missing step") delete payload.modelSteps;
    if (mode === "wrong slot") payload.fieldDispatch = { ...payload.fieldDispatch as object, slots: ["other"] };
    if (mode.startsWith("legacy")) delete payload.fieldDispatch;
    x.repos.db.prepare("UPDATE evolution_jobs SET payload_json=? WHERE id=?").run(JSON.stringify(payload), job);
    const result = await resume(mode === "legacy changed" ? direct : proxy);
    expect(result).toEqual(mode === "legacy exact" ? brief : { zh: brief.zh });
    expect(request().state).toBe(mode === "legacy exact" ? "done" : "unknown");
    expectNoRepeat();
  }
);
