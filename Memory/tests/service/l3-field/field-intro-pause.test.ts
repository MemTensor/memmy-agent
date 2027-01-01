import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { acceptsModelStep, checkModelSend } from "../../../src/model/request-scope.js";
import { enqueueFieldWork, generateFieldWork, planIntro } from "../../../src/service/l3-field/field-generation.js";
import { withJobLeaseGuard } from "../../../src/storage/job-lease-context.js";
import { at, setup } from "./field-reader-fixture.js";

const zh = "你在这里维护项目文档。";
const en = "You maintain project docs here.";
const eightDays = 8 * 86400000;
let x: ReturnType<typeof setup>;
let scope: string;
let enabled: boolean;

beforeEach(async () => {
  x = setup();
  x.item();
  x.scan();
  scope = (await x.catalog())[0]!.id;
  enabled = true;
  planIntro(x.repos, scope, x.unit.userId, Date.now());
});
afterEach(() => x.close());

const read = async () => (await x.catalog())[0]?.intro;
const state = () => x.repos.db.prepare(
  "SELECT state,attempts,sent_ms,due_ms,result,job FROM field_request WHERE op='intro'"
).get() as Record<string, unknown>;

async function run(repair: boolean, shutdown?: AbortSignal) {
  const { runtime } = x.repos;
  const id = enqueueFieldWork(x.repos)!;
  const claim = runtime.claimQueuedJob(id, { owner: "intro-test", leaseSeconds: 60 })!;
  expect(claim.payload.repair).toBe(repair);
  await withJobLeaseGuard(
    claim,
    () => runtime.isJobLeaseHeld(claim),
    () => generateFieldWork(x.repos, claim, x.llm, () => enabled, shutdown)
  );
  expect(runtime.completeJob(id, undefined, claim)?.status).toBe("succeeded");
}

async function prepareRepair() {
  x.complete.mockResolvedValueOnce(JSON.stringify({ zh, en: "" }));
  await run(false);
  expect(await read()).toEqual({ zh });
}

function expectNoRepeat() {
  enabled = true;
  const later = Date.now() + eightDays;
  planIntro(x.repos, scope, x.unit.userId, later);
  expect(enqueueFieldWork(x.repos, later)).toBeUndefined();
}

for (const stage of ["first", "repair"]) {
  const repair = stage === "repair";
  const response = JSON.stringify(repair ? { en } : { zh, en });
  describe(`config pause during the ${stage} introduction request`, () => {
    beforeEach(async () => {
      if (repair) await prepareRepair();
    });
    it.each(["pickup", "dispatch", "quick resume"])(
      "keeps the unissued request at %s without spending an attempt",
      async (when) => {
        const before = state();
        enabled = when !== "pickup";
        let sends = 0;
        x.complete.mockImplementation(async () => {
          enabled = false;
          try {
            checkModelSend(true);
            sends++;
          } finally {
            if (when === "quick resume") enabled = true;
          }
          return response;
        });
        await run(repair);
        expect(sends).toBe(0);
        expect(x.complete).toHaveBeenCalledTimes(Number(repair) + Number(when !== "pickup"));
        expect(state()).toEqual({ ...before, job: null });
        expect(await read()).toEqual(repair ? { zh } : undefined);

        enabled = true;
        x.complete.mockImplementation(async () => {
          checkModelSend(true);
          sends++;
          return response;
        });
        planIntro(x.repos, scope, x.unit.userId, Date.now());
        await run(repair);
        expect(await read()).toEqual({ zh, en });
        expect(sends).toBe(1);
        expect(state()).toMatchObject({ state: "done", attempts: repair ? 2 : 1 });
        expectNoRepeat();
      }
    );

    it("checkpoints and saves the reply even if paused before it arrives", async () => {
      let checkpoint = false;
      x.complete.mockImplementationOnce(async () => {
        checkModelSend(true, "step");
        enabled = false;
        checkpoint = acceptsModelStep("step");
        return response;
      });
      await run(repair);
      expect(checkpoint).toBe(true);
      expect(await read()).toEqual({ zh, en });
      expect(state()).toMatchObject({ state: "done", attempts: repair ? 2 : 1 });
      expectNoRepeat();
      expect(x.complete).toHaveBeenCalledTimes(repair ? 2 : 1);
    });
  });
}

it.each([
  ["changed", "done"],
  ["withdrawn", "expired"],
  ["oversize", "failed"]
])(
  "does not revive a repair if paused before sending (%s)",
  async (reason, expected) => {
    await prepareRepair();
    x.complete.mockImplementationOnce(async () => {
      enabled = false;
      if (reason === "oversize") throw new Error("Field input too long");
      if (reason === "changed") x.repos.db.exec("UPDATE episodes SET title='Updated'");
      if (reason === "withdrawn") x.repos.db.prepare("UPDATE raw_turns SET redacted_at=?").run(at);
      checkModelSend(true);
      return JSON.stringify({ en });
    });
    await run(true);
    expect(state()).toMatchObject({ attempts: 1, state: expected });
    expect(await read()).toEqual(reason === "withdrawn" ? undefined : { zh });
    expect(enqueueFieldWork(x.repos, Date.now() + eightDays)).toBeUndefined();
  }
);

it.each(["shutdown", "withdrawn", "changed", "reassigned", "unknown"])(
  "rejects a late repair during a pause after %s",
  async (reason) => {
    await prepareRepair();
    const stop = new AbortController();
    let checkpoint = false;
    x.complete.mockImplementationOnce(async () => {
      checkModelSend(true, "step");
      enabled = false;
      if (reason === "shutdown") stop.abort();
      if (reason === "withdrawn") x.repos.db.prepare("UPDATE raw_turns SET redacted_at=?").run(at);
      if (reason === "changed") x.repos.db.exec("UPDATE episodes SET title='Updated'");
      if (reason === "reassigned") x.repos.db.exec("UPDATE field_request SET job=NULL WHERE op='intro'");
      if (reason === "unknown") throw new Error("timeout");
      checkpoint = acceptsModelStep("step");
      return JSON.stringify({ en });
    });
    await run(true, stop.signal);
    expect(checkpoint).toBe(false);
    expect(await read()).toEqual(reason === "withdrawn" ? undefined : { zh });
    if (reason === "unknown") {
      expect(state()).toMatchObject({ state: "unknown", attempts: 2 });
      expectNoRepeat();
    }
  }
);
