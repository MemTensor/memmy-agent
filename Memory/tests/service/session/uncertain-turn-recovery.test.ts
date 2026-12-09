import { afterEach, expect, it, vi } from "vitest";
import { MemoryDb } from "../../../src/index.js";
import { ModelHttpError, postJsonWithRetry } from "../../../src/model/http.js";
import { Repositories } from "../../../src/storage/repositories.js";
import { createMemoryServiceFixture } from "../../fixtures/memory-service-fixture.js";
import { createTurnJudgeLlm, rawTurnPayload, turnJudgeConfig } from "./turn-judge-llm.js";

const fixture = createMemoryServiceFixture();
afterEach(async () => { vi.unstubAllGlobals(); await fixture.cleanup(); });
const uncertain = () => new ModelHttpError("平台调用结果待核实，已停止自动重试", "memmy_account", 502,
  "CREDIT_CALL_UNCERTAIN", "平台调用结果待核实；请先核对消费明细，再手动重试未完成步骤。");

it.each(["episode.select.v1", "capture.summarize"])("isolates one uncertain %s call and processes the next turn", async operation => {
  const { llm } = createTurnJudgeLlm();
  const complete = llm.completeJson;
  let calls = 0;
  const requests = vi.fn<typeof fetch>().mockResolvedValueOnce(new Response("Unavailable", { status: 503 }))
    .mockImplementation(async () => Response.json({ ok: true }));
  vi.stubGlobal("fetch", requests);
  llm.completeJson = async (messages, options) => {
    if (options.operation === operation) {
      calls++;
      await postJsonWithRetry({ provider: "memmy_account", operation, url: "https://qa.invalid/model",
        body: { messages }, timeoutMs: 1_000, maxRetries: 2, actualModelContext: {
          presetId: "summary", provider: "memmy_account", endpointId: "qa", protocol: "openai-chat-completions",
          model: "summary", source: "account", ownerAccountId: "qa", capability: "memory_summary", capabilities: ["memory_summary"]
        } });
    }
    return complete(messages, options);
  };
  const config = turnJudgeConfig();
  const { service, db } = fixture.createTestService({ config, llm });
  const repos = new Repositories(db.db);
  const { sessionId } = service.openSession({});
  const first = await service.completeTurn("one", { sessionId, query: "Prepare a thorough release checklist for the project.", answer: "The checklist includes packaging, upgrade tests and rollback." });
  const next = await service.completeTurn("two", { sessionId, query: "Add a rollback verification step to the checklist.", answer: "The checklist now covers verifying the old version after rollback." });
  for (let i = 0; i < 8; i++) await service.runWorkerOnce(10);
  const a = rawTurnPayload(db, first.rawTurnId).episode_assignment;
  expect(a.status).toBe(operation === "episode.select.v1" ? "credit_uncertain" : "assigned");
  expect(rawTurnPayload(db, next.rawTurnId).episode_assignment.status).toBe("assigned");
  expect(repos.runtime.hasUnassignedTurns(sessionId)).toBe(false);
  expect(repos.runtime.getRawTurn(first.rawTurnId)?.userText).toContain("release checklist");
  expect(repos.runtime.getRawTurn(first.rawTurnId)?.episodeId !== undefined).toBe(operation !== "episode.select.v1");
  expect(calls).toBe(2);

  const jobs = () => db.db.prepare<[string], { job_type: string; status: string; attempts: number }>("SELECT job_type,status,attempts FROM evolution_jobs WHERE job_type IN ('episode_assignment','episode_finalize','trace_summary') AND session_id=? ORDER BY rowid").all(sessionId);
  const before = jobs();
  expect(before).toHaveLength(6);
  expect(before.filter(j => j.status === "dead_letter")).toEqual([{job_type: operation === "episode.select.v1" ? "episode_assignment" : "trace_summary", status: "dead_letter", attempts: 1}]);
  expect(before.filter(j => j.status === "succeeded")).toHaveLength(5);
  const restarted = fixture.createTestMemoryService({db: new MemoryDb({path: db.path}), config, llm});
  restarted.reconcileWorkerStartup();
  await restarted.runWorkerOnce(10);
  expect(jobs()).toEqual(before);
  expect(calls).toBe(2);
  expect(requests.mock.calls.filter(([url]) => url === "https://qa.invalid/model")).toHaveLength(2);
});

it.each(["episode_assignment", "trace_summary"])("repairs persisted 1.2.801 %s rows when opening the database", async kind => {
  const { llm } = createTurnJudgeLlm();
  const config = turnJudgeConfig();
  const { service, db } = fixture.createTestService({ llm, config });
  const { sessionId } = service.openSession({});
  const first = await service.completeTurn("one", {sessionId, query: "Prepare a release checklist covering installer recovery.", answer: "The checklist covers automatic upgrades and rollback."});
  const next = await service.completeTurn("two", {sessionId, query: "Verify the second step in the release checklist.", answer: "I verified that the upgrade preserves the original data."});
  const fail = db.db.prepare(`UPDATE evolution_jobs SET status='dead_letter', attempts=1, failure_count=1, last_error=?
    WHERE job_type=? AND json_extract(payload_json,'$.rawTurnId')=?`);
  fail.run(kind === "trace_summary" ? uncertain().detail : uncertain().message, kind, first.rawTurnId);
  if (kind === "trace_summary") {
    db.db.prepare(`UPDATE memory_processing_state SET state='failed', error_code='CREDIT_CALL_UNCERTAIN', retry_action='none'
      WHERE memory_id=?`).run(first.l1MemoryId);
  }
  // Simulate opening a pre-fix database. Only the two documented legacy
  // signatures qualify. Leave an unrelated terminal job alone.
  const other = service.openSession({}).sessionId;
  const unrelated = await service.completeTurn("other", {sessionId: other, query: "Check the control group's unrelated task.", answer: "Its processing result should stay unchanged."});
  fail.run("different model failure", kind, unrelated.rawTurnId);
  const reopened = new MemoryDb({path: db.path});
  const restarted = fixture.createTestMemoryService({db: reopened, llm, config});
  expect(rawTurnPayload(db, unrelated.rawTurnId).episode_assignment).toMatchObject({status:"pending"});
  expect(db.db.prepare("SELECT blocked_reason FROM evolution_jobs WHERE last_error='different model failure'").get()).toEqual({blocked_reason:null});
  for (let i=0; i<8; i++) await restarted.runWorkerOnce(10);
  expect(rawTurnPayload(db, next.rawTurnId).episode_assignment.status).toBe("assigned");
  expect(db.db.prepare("SELECT status, attempts FROM evolution_jobs WHERE job_type=? AND json_extract(payload_json,'$.rawTurnId')=?")
    .get(kind,first.rawTurnId)).toEqual({status:"dead_letter",attempts:1});
});
