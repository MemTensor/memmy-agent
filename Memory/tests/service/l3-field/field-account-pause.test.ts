import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { MemoryDb } from "../../../src/index.js";
import { modelExecutionContinuity } from "../../../src/model/execution-continuity.js";
import { enqueueFieldWork, planCards, planIntro } from "../../../src/service/l3-field/field-generation.js";
import { metadata } from "../../../src/service/l3-field/field-index.js";
import { accountRuntimeConfig, byokRuntimeConfig, createMemoryServiceFixture } from "../../fixtures/memory-service-fixture.js";
import { at, machine, setup } from "./field-reader-fixture.js";

const zh = ["上线前先做什么？", "必须先确认，再发布。"];
const en = ["What happens before release?", "Confirm first, then release."];
const brief = { zh: "你在这里维护项目文档。", en: "You maintain project docs here." };
const fixture = createMemoryServiceFixture();
let x: ReturnType<typeof setup>;

afterEach(async () => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  await fixture.cleanup();
  vi.unstubAllGlobals();
  x.close();
});

async function prepare(op: "intro" | "card", repair = false, byok = false) {
  vi.useFakeTimers({ toFake: ["Date"] });
  x = setup(true);
  const { repos } = x;
  const config = structuredClone(byok ? byokRuntimeConfig() : accountRuntimeConfig());
  config.algorithm.l3FieldCognition.enabled = true;
  const item = x.item(["side"], "上线前必须先确认，再发布。");
  x.scan();
  const scope = (await x.catalog())[0]!.id;
  if (op === "intro") planIntro(repos, scope, x.unit.userId, Date.now());
  else planCards(repos, Date.now(), true);
  expect(enqueueFieldWork(repos)).toBeDefined();
  const calls = vi.fn((): Response => {
    const partial = repair && calls.mock.calls.length === 1;
    const intro = partial ? { zh: brief.zh, en: "" } : repair ? { en: brief.en } : brief;
    const card = partial ? [...zh, "", ""] : repair ? ["Release order", en[1]] : [...zh, ...en];
    const content = JSON.stringify(op === "intro" ? intro : { A: card });
    return Response.json({ choices: [{ message: { content }, finish_reason: "stop" }] });
  });
  const balance = vi.fn(() => Response.json({ code: 0, data: { account: { spendable: "20.00" } } }));
  vi.stubGlobal("fetch", async (url: string) => String(url).endsWith("/credits/v1/summary") ? balance() : calls());
  const service = fixture.createTestMemoryService({
    config, mode: "dev", db: new MemoryDb({ path: join(x.homeDir, "field.sqlite") }),
    l3FieldEnvironment: () => ({ homeDir: x.homeDir, machineId: machine, tempRoots: [] })
  });
  const run = () => service.runWorkerOnce(1);
  if (repair) await run();
  const request = () => repos.db.prepare(
    "SELECT job,state,attempts,sent_ms,due_ms,result FROM field_request WHERE op=?"
  ).get(op) as { job: string; state: string; attempts: number; result: string | null };
  const job = () => repos.runtime.getJob(request().job)!;
  const gate = service["accountGate"];
  // Simulate another request finishing while this job waits for HTTP admission.
  const pause = (reason: "balance" | "login" | "risk", model = config.embedding) =>
    vi.spyOn(modelExecutionContinuity, "waitForBackgroundAdmission").mockImplementationOnce(async () => {
      gate.begin(model)(false, reason);
    });
  return { run, request, job, gate, config, service, pause, calls, balance, item };
}

for (const op of ["intro", "card"] as const) {
  for (const repair of [false, true]) {
    it.each(["balance", "login", "risk"] as const)(
      `defers an unissued ${op} ${repair ? "repair" : "first pass"} on a late %s hold`,
      async reason => {
        const { run, request, job, gate, config, service, pause, calls, balance } = await prepare(op, repair);
        const before = request();
        expect(before).toMatchObject({ state: "queued", attempts: Number(repair) });
        if (repair) expect(before.result).toContain(op === "intro" ? brief.zh : zh[0]);
        pause(reason);
        await run();
        expect(calls).toHaveBeenCalledTimes(Number(repair));
        expect(request()).toEqual(before);
        expect(job()).toMatchObject({ status: "queued", attempts: 0 });
        expect(job().payload.fieldDispatch).toBeUndefined();
        expect(metadata(x.repos, "display-pause-until")).toBeUndefined();
        expect((await run()).leased).toBe(0);
        expect(balance).not.toHaveBeenCalled();

        if (reason === "login") service["config"].summary.apiKey = "renewed";
        else vi.setSystemTime(Date.now() + (reason === "risk" ? 600_000 : 30_000));
        await run();
        expect(calls).toHaveBeenCalledTimes(Number(repair) + 1);
        expect(balance).toHaveBeenCalledTimes(Number(reason === "balance"));
        expect(gate.admission(config).held.size).toBe(0);
        expect(request()).toMatchObject({ job: before.job, state: "done", attempts: Number(repair) + 1 });
        expect(request().result).toContain(op === "intro" ? brief.zh : zh[0]);
        expect(request().result).toContain(op === "intro" ? brief.en : en[1]);
      }
    );
  }
}

it.each(["other account", "BYOK"])("ignores a hold from an unrelated account (%s)", async mode => {
  const { run, request, pause, calls, balance } = await prepare("card", false, mode === "BYOK");
  const other = accountRuntimeConfig().embedding;
  other.actualModelContext = { ...other.actualModelContext!, ownerAccountId: "other" };
  pause("balance", other);
  await run();
  expect(calls).toHaveBeenCalledOnce();
  expect(request()).toMatchObject({ state: "done", attempts: 1 });
  expect(balance).not.toHaveBeenCalled();
});

it.each(["deleted", "moved"])("rechecks a card %s during a hold before using the recovery probe", async change => {
  const { run, pause, calls, item, gate, config } = await prepare("card", true);
  pause("risk");
  await run();
  if (change === "deleted") x.repos.l3Field.inactivateItem(item.id, { removedEvidenceAt: at });
  else x.put("thread-project-assignments", { parent: { projectId: "b" } });
  x.scan();
  vi.setSystemTime(Date.now() + 600_000);
  await run();
  if (change === "deleted") {
    expect(calls).toHaveBeenCalledOnce();
    expect(gate.admission(config).probing).toBe(true);
    expect(await x.catalog()).toEqual([]);
  } else {
    expect(calls).toHaveBeenCalledTimes(2);
    const [project] = await x.catalog();
    expect(project!.name).toBe("Plugin");
    const scope = project!.id;
    const refs = (await x.panel.run({ op: "open", scope })).refs!;
    const page = await x.panel.run({ op: "page", scope, refs });
    expect(page.cards![0]!.values).toEqual([...zh, "Release order", en[1]]);
  }
});
