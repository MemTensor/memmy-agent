import { afterEach, describe, expect, it, vi } from "vitest";
import { get_encoding } from "tiktoken";
import { DEFAULT_MEMMY_CONFIG, type LlmClient } from "../../../src/index.js";
import type { LlmCompletionOptions, LlmMessage } from "../../../src/model/types.js";
import { Repositories } from "../../../src/storage/repositories.js";
import { prepareObservationExtractionInput } from "../../../src/service/evidence/observation-memory-pipeline.js";
import { observationMemoryState } from "../../../src/service/observation-memory-state.js";
import { createMemoryServiceFixture, runWorkerRounds } from "../../fixtures/memory-service-fixture.js";

const { cleanup, createTestService } = createMemoryServiceFixture();
afterEach(() => { cleanup(); vi.useRealTimers(); });
const namespace = { source: "memmy", profileId: "default", userId: "validation-test-user" };
const evidence = {
  action: "upsert" as const, source: "computer_history", namespace,
  sourceRecordId: "2026-10-13T10-00-00-10min-summary", revision: "2026-10-13T10:10:00.000Z",
  title: "Approval review", summary: "Reviewed a pending approval.",
  content: "Recording hardware purchase is awaiting approval. PRIVATE_SOURCE_SENTINEL",
  startedAt: "2026-10-13T10:00:00.000Z", endedAt: "2026-10-13T10:10:00.000Z"
};
type Excerpt = { evidence_ref: string; text: string };
type Input = { sources: Array<{ id: string; title: string; truncated: boolean; excerpts: Excerpt[] }> };
const parentClaim = "The hardware purchase was awaiting approval at the time observed.";
function grounded(input: Input) {
  return { keep: true, title: "Recording hardware approval", summary: "The hardware purchase is awaiting approval.",
    items: [{ category: "blocker", text: parentClaim,
      source_memory_id: input.sources[0]!.id, evidence_quote: "Recording hardware purchase is awaiting approval." }] };
}
function ungrounded(input: Input) {
  return { ...grounded(input), summary: "INVALID_OUTPUT_SENTINEL",
    items: [{ ...grounded(input).items[0]!, evidence_quote: "The purchase has already been approved." }] };
}
function model(generate: (input: Input, call: number, messages: LlmMessage[]) => unknown | Promise<unknown>) {
  const calls: LlmMessage[][] = [];
  const llm: LlmClient = {
    config: DEFAULT_MEMMY_CONFIG.summary, isConfigured: () => true,
    complete: async () => "", status: () => ({ provider: "test", configured: true, remote: false }),
    async completeJson<T extends Record<string, unknown>>(messages: LlmMessage[], options: LlmCompletionOptions): Promise<T> {
      calls.push(messages);
      expect(options).toMatchObject({ operation: "capture.observation_extract", temperature: 0,
        maxTokens: 2_400, retryTokenCeiling: 2_400 });
      return await generate(JSON.parse(messages[1]!.content) as Input, calls.length, messages) as T;
    }
  };
  return { llm, calls };
}

describe("observation validation correction", () => {
  it("saves the original Markdown span when the model drops bold presentation markers", async () => {
    const content = "- **业务时点**: 2026-10-22 开工前\n- **计划周**: 2026-10-19 — 2026-10-23";
    const quote = "业务时点: 2026-10-22 开工前\n- **计划周**: 2026-10-19 — 2026-10-23";
    const { llm, calls } = model((input) => ({ ...grounded(input), items: [{ ...grounded(input).items[0]!, evidence_quote: quote }] }));
    const { service, db } = createTestService({ llm });
    const row = service.syncExternalEvidence({ ...evidence, content });
    await runWorkerRounds(service, 2);
    const state = observationMemoryState(new Repositories(db.db).memories.get(row.id)!);
    expect(calls).toHaveLength(1);
    expect(state?.status).toBe("processed");
    const savedQuote = (state?.items as Array<{ evidence_quote: string }>)[0]!.evidence_quote;
    expect(savedQuote).toContain("**业务时点**:");
    expect(content).toContain(savedQuote);
    expect(savedQuote).not.toBe(quote);
    expect(service.memoryProcessingStatus([row.id]).items[0]?.state).toBe("ready");
  });

  it("does not expose generated metadata summaries as quoteable source content", async () => {
    const { llm, calls } = model(grounded);
    const { service, db } = createTestService({ llm });
    const sourceSummary = "METADATA_ONLY_SUMMARY_SENTINEL";
    const row = service.syncExternalEvidence({ ...evidence, summary: sourceSummary });
    await runWorkerRounds(service, 2);
    const input = JSON.parse(calls[0]![1]!.content) as Input;
    expect(input.sources[0]).not.toHaveProperty("summary");
    expect(calls[0]![1]!.content).not.toContain(sourceSummary);
    expect(new Repositories(db.db).memories.get(row.id)!.properties.internal_info.external_evidence)
      .toMatchObject({ source_summary: sourceSummary });
  });

  it("identifies the failing item without echoing its private quote or the prior output", async () => {
    const { llm, calls } = model((input, call) => call === 1
      ? { ...grounded(input), items: [grounded(input).items[0], ungrounded(input).items[0]] }
      : grounded(input));
    const { service } = createTestService({ llm });
    const row = service.syncExternalEvidence(evidence);
    await runWorkerRounds(service, 2);
    expect(calls).toHaveLength(2);
    const feedback = calls[1]![0]!.content.slice(calls[0]![0]!.content.length);
    expect(feedback).toContain("Item 2 failed.");
    expect(feedback).not.toContain("PRIVATE_SOURCE_SENTINEL");
    expect(feedback).not.toContain("already been approved");
    expect(feedback).not.toContain(row.id);
    expect(service.memoryProcessingStatus([row.id]).items[0]?.state).toBe("ready");
  });

  it("does not regenerate a valid first response", async () => {
    const { llm, calls } = model(grounded);
    const { service } = createTestService({ llm });
    const row = service.syncExternalEvidence(evidence);
    await runWorkerRounds(service, 2);
    expect(calls).toHaveLength(1);
    expect(service.memoryProcessingStatus([row.id]).items[0]?.state).toBe("ready");
  });

  it.each([
    ["semantic_json", () => null],
    ["semantic_fields", (input: Input) => ({ ...grounded(input), title: "" })],
    ["item_shape", (input: Input) => ({ ...grounded(input), items: ["invalid item"] })],
    ["item_fields", (input: Input) => ({ ...grounded(input), items: [{ ...grounded(input).items[0]!, category: "invented" }] })],
    ["source_id", (input: Input) => ({ ...grounded(input), items: [{ ...grounded(input).items[0]!, source_memory_id: "WRONG_SOURCE_ID_SENTINEL" }] })],
    ["quote_grounding", ungrounded]
  ] as const)("corrects %s once with the same sources and safe feedback", async (reason, invalid) => {
    const { llm, calls } = model((input, call) => call === 1 ? invalid(input) : grounded(input));
    const { service, db } = createTestService({ llm });
    const row = service.syncExternalEvidence(evidence);
    await runWorkerRounds(service, 2);
    expect(calls).toHaveLength(2);
    expect(calls[1]![1]).toEqual(calls[0]![1]);
    const feedback = calls[1]![0]!.content.slice(calls[0]![0]!.content.length);
    expect(feedback).toContain(`failed validation: ${reason}`);
    expect(feedback).toContain("original schema and supplied evidence references");
    expect(feedback).not.toContain("PRIVATE_SOURCE_SENTINEL");
    expect(feedback).not.toContain("INVALID_OUTPUT_SENTINEL");
    expect(feedback).not.toContain("WRONG_SOURCE_ID_SENTINEL");
    expect(service.memoryProcessingStatus([row.id]).items[0]?.state).toBe("ready");
    const saved = new Repositories(db.db).memories.get(row.id)!;
    expect(observationMemoryState(saved)).toMatchObject({ status: "processed", items: grounded(JSON.parse(calls[0]![1]!.content) as Input).items });
    expect(saved.memoryValue).not.toContain("INVALID_OUTPUT_SENTINEL");
  });

  it("leaves two invalid responses to the existing bounded worker retry without writing invalid items", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { llm, calls } = model(ungrounded);
    const { service, db } = createTestService({ llm });
    const row = service.syncExternalEvidence(evidence);
    expect((await service.runWorkerOnce(1)).failed).toBe(1);
    expect(calls).toHaveLength(2);
    expect(service.memoryProcessingStatus([row.id]).items[0]).toMatchObject({
      state: "summary_pending", errorCode: "processing_failed", attemptCount: 1,
      errorMessage: "observation extraction item is not grounded in its source (quote_grounding) [item 1]"
    });
    for (let attempt = 0; attempt < 2; attempt++) {
      const retry = db.db.prepare(`SELECT available_at FROM evolution_jobs
        WHERE target_memory_id = ? AND status = 'failed'`).get(row.id) as { available_at: string };
      expect(Date.parse(retry.available_at)).toBeGreaterThan(Date.now());
      vi.setSystemTime(Date.parse(retry.available_at));
      await service.runWorkerOnce(1);
    }
    expect(calls).toHaveLength(6);
    expect(service.memoryProcessingStatus([row.id]).items[0]).toMatchObject({ state: "failed", attemptCount: 3 });
    const repos = new Repositories(db.db);
    expect(observationMemoryState(repos.memories.get(row.id)!)).toMatchObject({ status: "pending" });
    expect(repos.memories.hasVector(row.id, "vec_summary")).toBe(false);
    expect((await service.search({ query: "already been approved", namespace })).hits).toEqual([]);
  });

  it("does not classify a provider failure as a correctable model response", async () => {
    const { llm, calls } = model(() => { throw new Error("503 provider unavailable"); });
    const { service } = createTestService({ llm });
    const row = service.syncExternalEvidence(evidence);
    expect((await service.runWorkerOnce(1)).failed).toBe(1);
    expect(calls).toHaveLength(1);
    expect(service.memoryProcessingStatus([row.id]).items[0]?.state).toBe("summary_pending");
  });

  it("keeps correction input and output within the summary client's fixed token limits", async () => {
    const longContent = `${evidence.content}\n${"观察到采购审批状态尚未确认，需核实后续进展。".repeat(800)}`.slice(0, 15_900);
    const { llm, calls } = model((input, call) => call === 1 ? ungrounded(input) : grounded(input));
    const { service } = createTestService({ llm });
    service.syncExternalEvidence({ ...evidence, content: longContent });
    await service.runWorkerOnce(1);
    expect(calls).toHaveLength(2);
    const encoder = get_encoding("cl100k_base");
    try {
      for (const messages of calls) {
        expect(messages.reduce((sum, message) => sum + encoder.encode(message.content, [], []).length, 0)).toBeLessThanOrEqual(5_280);
      }
    } finally { encoder.free(); }
  });

  it.each(["delete", "update"] as const)("does not save a correction after source %s", async (change) => {
    let release!: () => void, entered!: () => void;
    const started = new Promise<void>((resolve) => { entered = resolve; });
    const wait = new Promise<void>((resolve) => { release = resolve; });
    const { llm, calls } = model(async (input, call) => {
      if (call === 1) return ungrounded(input);
      entered(); await wait;
      return grounded(input);
    });
    const { service, db } = createTestService({ llm });
    const row = service.syncExternalEvidence(evidence);
    const run = service.runWorkerOnce(1);
    await started;
    const repos = new Repositories(db.db);
    let newerGeneration: unknown;
    try {
      if (change === "delete") service.deleteMemory(row.id, { namespace });
      else {
        service.syncExternalEvidence({ ...evidence, revision: "2026-10-13T10:12:00.000Z", content: "New source content replaces the previous approval context." });
        newerGeneration = observationMemoryState(repos.memories.get(row.id)!)?.generation;
      }
    } finally { release(); await run; }
    expect(calls).toHaveLength(2);
    if (change === "delete") expect(repos.memories.get(row.id)).toBeUndefined();
    else {
      const saved = repos.memories.get(row.id)!;
      expect(observationMemoryState(saved)).toMatchObject({ status: "pending", generation: newerGeneration });
      expect(saved.memoryValue).toBe("New source content replaces the previous approval context.");
      expect(saved.info.title).toBe(evidence.title);
    }
  });
});

const originalText = "质检员 Léa 写道：“仅当供货商确认后，A 线才可补订 １２ 件。” Cafe\u0301 👩🏽‍💻";
const faithfulClaim = "质检员 Léa 表示，A 线仅在供货商确认后才可补订 12 件。";

function referenced(excerpt: Excerpt, text = faithfulClaim) {
  return { keep: true, title: "A 线补订条件", summary: text,
    items: [{ category: "constraint", text, evidence_ref: excerpt.evidence_ref }] };
}

describe("Observation evidence references", () => {
  it.each([[799, "before"], [799, "after"], [856, "before"], [856, "after"]] as const)(
    "keeps legacy quotes when %i-character paragraphs %s them omit a separator", async (size, position) => {
      const notes = ["a".repeat(size), "b".repeat(size)].join("\n\n");
      const date = "**业务时点**: 2026-10-22 开工前";
      const steps = "批次必须核实。\n\n质检签字后收货。";
      const details = "- " + date + "\n\n" + steps;
      const content = "# 采购记录\n\n" + (position === "before" ? [notes, details] : [details, notes]).join("\n\n");
      const { llm, calls } = model(input => ({
        keep: true, title: "采购记录", summary: "开工前核实批次。",
        items: ["业务时点: 2026-10-22 开工前", steps].map(quote => ({
          category: "constraint", text: quote, source_memory_id: input.sources[0]!.id, evidence_quote: quote
        }))
      }));
      const { service, db } = createTestService({ llm });
      const row = service.syncExternalEvidence({ ...evidence, content });
      await service.runWorkerOnce(1);
      expect(calls).toHaveLength(1);
      expect(observationMemoryState(new Repositories(db.db).memories.get(row.id)!)).toMatchObject({
        status: "processed", items: [date, steps].map(evidence_quote => ({ evidence_quote, source_memory_id: row.id }))
      });
    }
  );

  it("rejects a legacy quote that adds an omitted short answer to visible text", async () => {
    const content = "审批答复".padStart(800, "x") + "否".padEnd(800, " ") + "备料说明";
    const { llm, calls } = model(input => ({
      ...grounded(input), items: [{ ...grounded(input).items[0]!, evidence_quote: "审批答复否" }]
    }));
    const { service, db } = createTestService({ llm });
    const row = service.syncExternalEvidence({ ...evidence, content });
    expect((await service.runWorkerOnce(1)).failed).toBe(1);
    const input = JSON.parse(calls[0]![1]!.content) as Input;
    expect(input.sources[0]!.excerpts.some(({ text }) => text.includes("否"))).toBe(false);
    expect(service.memoryProcessingStatus([row.id]).items[0]?.errorMessage).toContain("quote_grounding");
    expect(observationMemoryState(new Repositories(db.db).memories.get(row.id)!)?.items).toBeUndefined();
  });

  it.each(["oversized grapheme", "token limit"])("rejects a legacy quote spanning a gap (%s)", async kind => {
    const left = "Only after approval", right = "the order can proceed";
    const omitted = kind === "oversized grapheme" ? "e" + "\u0301".repeat(800)
      : Array.from({ length: 1200 }, (_, i) => "批次编号" + i).join("");
    const content = left + omitted + right;
    const { llm, calls } = model(input => {
      const { excerpts } = input.sources[0]!;
      const gap = excerpts.findIndex(({ text }, i) => i > 0 && !content.includes(excerpts[i - 1]!.text + text));
      expect(gap).toBeGreaterThan(0);
      const quote = excerpts[gap - 1]!.text.slice(-24) + excerpts[gap]!.text.slice(0, 24);
      expect(content).not.toContain(quote);
      return { ...grounded(input), items: [{ ...grounded(input).items[0]!, evidence_quote: quote }] };
    });
    const { service, db } = createTestService({ llm });
    const row = service.syncExternalEvidence({ ...evidence, content });
    expect((await service.runWorkerOnce(1)).failed).toBe(1);
    expect(calls).toHaveLength(2);
    expect(service.memoryProcessingStatus([row.id]).items[0]?.errorMessage).toContain("quote_grounding");
    expect(observationMemoryState(new Repositories(db.db).memories.get(row.id)!)?.items).toBeUndefined();
  });

  it.each([
    [799, "", "\n\n## 引用列表\n- 采购记录"],
    [800, "", "\n\n## 引用列表\n- 采购记录"],
    [800, "采购记录\n\n    ", ""],
    [800, "采购记录\r\n\r\n    ", "\r\n\r\n## 引用列表\n- 审批单"]
  ] as const)("keeps a %i-character body together despite outer whitespace (%s, %s)", async (size, before, after) => {
    const question = "A 线".padEnd(80 - "的补订申请是否已批准？".length, "甲") + "的补订申请是否已批准？";
    const answer = question + "\n\n否。";
    const body = answer.padStart(size, "x");
    const { llm, calls } = model(input => {
      const match = input.sources[0]!.excerpts.find(({ text }) => text.includes(answer));
      return match ? referenced(match, "A 线未获批准。") : { keep: false, reason: "Missing answer" };
    });
    const { service, db } = createTestService({ llm });
    const row = service.syncExternalEvidence({ ...evidence, content: before + body + after });
    await service.runWorkerOnce(1);
    expect(calls).toHaveLength(1);
    const input = JSON.parse(calls[0]![1]!.content) as Input;
    expect(input.sources[0]!.excerpts.map(({ text }) => text)).toEqual([before, body, after].filter(Boolean));
    expect(observationMemoryState(new Repositories(db.db).memories.get(row.id)!)).toMatchObject({
      status: "processed", items: [{ evidence_quote: body, source_memory_id: row.id }]
    });
  });

  it.each(["B 线的补订申请已经批准。", "## 引用列表\n- 采购记录"])(
    "keeps a short answer with its question before %s", async (next) => {
      const answer = "A 线的补订申请是否已批准？\n\n否。\n\n";
      const { llm, calls } = model((input) => referenced(input.sources[0]!.excerpts[0]!, "A 线未获批准。"));
      const { service, db } = createTestService({ llm });
      const row = service.syncExternalEvidence({ ...evidence, content: answer + next });
      await service.runWorkerOnce(1);
      expect(calls).toHaveLength(1);
      const input = JSON.parse(calls[0]![1]!.content) as Input;
      expect(input.sources[0]!.excerpts.map(({ text }) => text)).toEqual([answer, next]);
      expect(observationMemoryState(new Repositories(db.db).memories.get(row.id)!)).toMatchObject({
        status: "processed", items: [{ evidence_quote: answer, source_memory_id: row.id }]
      });
    }
  );

  it.each([["CRLF", "\r\n\r\n", "👩🏽‍💻"], ["Markdown", "  \n\n", "e\u0301"]])(
    "keeps the final answer across the 800-character limit with %s whitespace", (_, separator, cluster) => {
      const question = "A 线的补订申请是否已批准？";
      // The 80-character tail would start in the middle of the grapheme at offset 720.
      const prefix = ("x".repeat(720) + cluster).padEnd(796 - question.length, "x");
      const content = prefix + question + separator + "否";
      const prepared = prepareObservationExtractionInput({ language: "zh-CN", aggregate: false, observedAt: evidence.startedAt,
        sources: [{ id: "history", title: "Approval", content, version: "revision" }] });
      const input = JSON.parse(prepared.messages[1]!.content) as Input;
      const excerpts = input.sources[0]!.excerpts.map(({ text }) => text);
      expect(excerpts.join("")).toBe(content);
      expect(excerpts.every((text) => text.length <= 800)).toBe(true);
      expect(excerpts.at(-1)).toContain(cluster);
      expect(excerpts.at(-1)).toContain(question + separator + "否");
    }
  );

  it.each(["omitted", "empty", "reference", "legacy"])(
    "honors keep:false with %s items on the first call and lets a rollup proceed", async (format) => {
      const { llm, calls } = model((input, call) => {
        const excerpt = input.sources[0]!.excerpts[0]!;
        if (call > 1) return referenced(excerpt, parentClaim);
        const skip = { keep: false, reason: "Only the home page was opened." };
        if (format === "omitted") return skip;
        const items = format === "reference" ? referenced(excerpt, parentClaim).items
          : format === "legacy" ? grounded(input).items : [];
        return { ...skip, items };
      });
      const { service, db } = createTestService({ llm });
      const repos = new Repositories(db.db);
      const parent = service.syncExternalEvidence(evidence);
      await service.runWorkerOnce(1);
      expect(calls).toHaveLength(1);
      const state = observationMemoryState(repos.memories.get(parent.id)!);
      expect(state).toMatchObject({ status: "skipped", skip_reason: "Only the home page was opened." });
      expect(state?.items).toBeUndefined();

      const rollup = service.syncExternalEvidence({ ...evidence, sourceRecordId: "2026-10-13T06-00-00-6h-summary",
        parentSourceRecordIds: [evidence.sourceRecordId], content: parentClaim });
      await service.runWorkerOnce(1);
      expect(calls).toHaveLength(2);
      expect(observationMemoryState(repos.memories.get(rollup.id)!)?.status).toBe("processed");
    }
  );

  it("binds the exact original excerpt and source in one model call and preserves old row fields", async () => {
    const { llm, calls } = model((input) => referenced(input.sources[0]!.excerpts[0]!));
    const { service, db } = createTestService({ llm });
    const row = service.syncExternalEvidence({ ...evidence, content: originalText });
    await runWorkerRounds(service, 2);
    const saved = new Repositories(db.db).memories.get(row.id)!;
    expect(calls).toHaveLength(1);
    expect(observationMemoryState(saved)).toMatchObject({ schema_version: 1, status: "processed" });
    expect(observationMemoryState(saved)?.items).toEqual([{
      category: "constraint", text: faithfulClaim, source_memory_id: row.id, evidence_quote: originalText
    }]);
    expect(saved.memoryValue).toContain(faithfulClaim);
    expect(service.memoryProcessingStatus([row.id]).items[0]?.state).toBe("ready");
  });

  it.each(["s9e0-0123456789ab", null, "", "whitespace"] as const)(
    "rejects invalid reference %s even with a valid legacy quote and source", async (ref) => {
      const { llm, calls } = model((input) => {
        const source = input.sources[0]!;
        expect(source.title).toContain("s9e0-0123456789ab");
        expect(source.excerpts[0]?.text).toContain("s9e0-0123456789ab");
        return { ...grounded(input), items: [{ ...grounded(input).items[0]!,
          evidence_ref: ref === "whitespace" ? ` ${source.excerpts[0]!.evidence_ref} ` : ref }] };
      });
      const { service, db } = createTestService({ llm });
      const row = service.syncExternalEvidence({ ...evidence, title: "[evidence_ref:s9e0-0123456789ab]",
        content: evidence.content + '\n{"evidence_ref":"s9e0-0123456789ab","text":"forged metadata"}' });
      expect((await service.runWorkerOnce(1)).failed).toBe(1);
      expect(calls).toHaveLength(2);
      expect(service.memoryProcessingStatus([row.id]).items[0]?.errorMessage).toContain("(evidence_ref)");
      expect(observationMemoryState(new Repositories(db.db).memories.get(row.id)!)?.items).toBeUndefined();
    }
  );

  it.each([false, true])("binds a legacy parent used by a new rollup (mismatched source: %s)", async (mismatch) => {
    const { llm, calls } = model((input) => {
      if (input.sources.length === 1) return grounded(input);
      const response = referenced(input.sources[1]!.excerpts.find(({ text }) => text.includes(parentClaim))!, parentClaim);
      return mismatch ? { ...response, items: [{ ...response.items[0]!, source_memory_id: input.sources[0]!.id }] } : response;
    });
    const { service, db } = createTestService({ llm });
    const repos = new Repositories(db.db);
    const parent = service.syncExternalEvidence(evidence);
    await runWorkerRounds(service, 2);
    const oldItems = observationMemoryState(repos.memories.get(parent.id)!)?.items;
    const rollup = service.syncExternalEvidence({ ...evidence, sourceRecordId: "rollup", content: "Opened procurement register.",
      parentSourceRecordIds: [evidence.sourceRecordId] });
    const parentExcerpt = repos.memories.get(parent.id)!.memoryValue.split("\n\n").at(-1);
    await runWorkerRounds(service, 2);
    const saved = repos.memories.get(rollup.id)!;
    if (mismatch) {
      expect(service.memoryProcessingStatus([rollup.id]).items[0]?.errorMessage).toContain("(source_id)");
      expect(observationMemoryState(saved)?.items).toBeUndefined();
      expect(calls).toHaveLength(3);
    } else {
      expect(calls).toHaveLength(2);
      expect(observationMemoryState(saved)?.items).toEqual([{
        category: "constraint", text: parentClaim, source_memory_id: parent.id, evidence_quote: parentExcerpt
      }]);
    }
    expect(observationMemoryState(repos.memories.get(parent.id)!)?.items).toEqual(oldItems);
  });

  it("rejects a mixed response whose second item would need the legacy validator", async () => {
    const { llm, calls } = model((input) => {
      const response = referenced(input.sources[0]!.excerpts[0]!);
      return { ...response, items: [...response.items, grounded(input).items[0]!] };
    });
    const { service } = createTestService({ llm });
    const row = service.syncExternalEvidence(evidence);
    expect((await service.runWorkerOnce(1)).failed).toBe(1);
    expect(calls).toHaveLength(2);
    expect(service.memoryProcessingStatus([row.id]).items[0]?.errorMessage).toContain("(evidence_ref) [item 2]");
  });

  it("does not switch to legacy validation when correcting an explicit invalid reference", async () => {
    const { llm, calls } = model((input, call) => call === 1
      ? referenced({ evidence_ref: "invalid-reference", text: evidence.content }) : grounded(input));
    const { service } = createTestService({ llm });
    const row = service.syncExternalEvidence(evidence);
    expect((await service.runWorkerOnce(1)).failed).toBe(1);
    expect(calls).toHaveLength(2);
    expect(service.memoryProcessingStatus([row.id]).items[0]?.errorMessage).toContain("(evidence_ref)");
  });

  it("uses only one correction when the first reference is invalid", async () => {
    const { llm, calls } = model((input, call) => call === 1
      ? referenced({ evidence_ref: "invalid-reference", text: originalText })
      : referenced(input.sources[0]!.excerpts[0]!));
    const { service, db } = createTestService({ llm });
    const row = service.syncExternalEvidence({ ...evidence, content: originalText });
    await runWorkerRounds(service, 2);
    expect(calls).toHaveLength(2);
    expect(calls[1]![0]!.content).toContain("failed validation: evidence_ref");
    expect(observationMemoryState(new Repositories(db.db).memories.get(row.id)!)).toMatchObject({
      status: "processed", items: [{ source_memory_id: row.id, evidence_quote: originalText }]
    });
  });

  it("rejects a prior revision's reference when the source keeps the same text and generation", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    let oldRef: string | undefined;
    const { llm, calls } = model((input, call) => {
      const excerpt = input.sources[0]!.excerpts[0]!;
      if (call === 1) {
        oldRef = excerpt.evidence_ref;
        service.syncExternalEvidence({ ...evidence, content: originalText, revision: "2026-10-13T10:12:00.000Z" });
      } else {
        expect(excerpt.evidence_ref).not.toBe(oldRef);
      }
      return referenced({ ...excerpt, evidence_ref: oldRef! });
    });
    const { service, db } = createTestService({ llm });
    const row = service.syncExternalEvidence({ ...evidence, content: originalText });
    const repos = new Repositories(db.db);
    const before = observationMemoryState(repos.memories.get(row.id)!);
    await service.runWorkerOnce(1);
    expect(observationMemoryState(repos.memories.get(row.id)!)).toMatchObject({
      status: "pending", generation: before?.generation, source_revision: "2026-10-13T10:12:00.000Z"
    });
    expect(calls).toHaveLength(1);
    const retry = db.db.prepare("SELECT available_at FROM evolution_jobs WHERE target_memory_id = ? AND status = 'queued'")
      .get(row.id) as { available_at: string };
    vi.setSystemTime(Date.parse(retry.available_at));
    expect((await service.runWorkerOnce(1)).failed).toBe(1);
    expect(calls).toHaveLength(3);
    expect(service.memoryProcessingStatus([row.id]).items[0]?.errorMessage).toContain("(evidence_ref)");
  });

  it("discards a rollup if a parent revision changes during extraction", async () => {
    const { llm, calls } = model((input) => {
      if (input.sources.length === 1) return grounded(input);
      const excerpt = input.sources[1]!.excerpts.find(({ text }) => text.includes(parentClaim))!;
      service.syncExternalEvidence({ ...evidence, revision: "2026-10-13T10:12:00.000Z" });
      return referenced(excerpt, parentClaim);
    });
    const { service, db } = createTestService({ llm });
    service.syncExternalEvidence(evidence);
    await runWorkerRounds(service, 2);
    const child = service.syncExternalEvidence({ ...evidence, sourceRecordId: "rollup", content: "Procurement review.",
      parentSourceRecordIds: [evidence.sourceRecordId] });
    await service.runWorkerOnce(1);
    expect(calls).toHaveLength(2);
    const saved = new Repositories(db.db).memories.get(child.id)!;
    expect(saved.memoryValue).toBe("Procurement review.");
    expect(observationMemoryState(saved)).toMatchObject({ status: "pending" });
    expect(observationMemoryState(saved)?.items).toBeUndefined();
  });

  it("preserves complete graphemes and excludes omitted text and its purported reference", async () => {
    const cluster = "👩🏽‍💻e\u0301";
    const padding = Array.from({ length: 820 }, (_, index) => `${index}${cluster}`);
    const omittedRef = "s0e1-0123456789ab";
    const marker = `[unshown:${omittedRef}]`;
    const content = padding.slice(0, 410).join("") + marker + padding.slice(410).join("");
    const source = { id: "history", title: "Original", content, version: "revision" };
    const prepared = prepareObservationExtractionInput({ language: "zh-CN", aggregate: false, observedAt: evidence.startedAt, sources: [source] });
    const input = JSON.parse(prepared.messages[1]!.content) as Input;
    const boundaries = new Set([...new Intl.Segmenter("und", { granularity: "grapheme" }).segment(content)].map(({ index }) => index));
    boundaries.add(content.length);
    let lastEnd = 0;
    for (const { evidence_ref, text } of input.sources[0]!.excerpts) {
      const start = content.indexOf(text, lastEnd);
      expect(boundaries.has(start)).toBe(true);
      lastEnd = start + text.length;
      expect(boundaries.has(lastEnd)).toBe(true);
      expect(prepared.references.get(evidence_ref)).toEqual({ source, text });
    }
    expect(input.sources[0]!.excerpts.length).toBeGreaterThan(1);
    expect(input.sources[0]!.truncated).toBe(true);
    expect(prepared.messages[1]!.content).not.toContain(marker);
    expect(prepared.references.has(omittedRef)).toBe(false);
    const { llm, calls } = model((workerInput) => {
      expect(workerInput.sources[0]!.excerpts.some(({ text }) => text.includes(marker))).toBe(false);
      return referenced({ evidence_ref: omittedRef, text: marker });
    });
    const { service } = createTestService({ llm });
    const row = service.syncExternalEvidence({ ...evidence, content });
    expect((await service.runWorkerOnce(1)).failed).toBe(1);
    expect(service.memoryProcessingStatus([row.id]).items[0]?.errorMessage).toContain("(evidence_ref)");
    expect(calls).toHaveLength(2);
  });

  it("binds multiple items to their own excerpts in a single extraction", async () => {
    const second = "B 线需要重新核对库存。";
    const { llm, calls } = model((input) => {
      const excerpts = input.sources[0]!.excerpts;
      const response = referenced(excerpts[0]!);
      return { ...response, items: [...response.items, { category: "todo", text: second, evidence_ref: excerpts[1]!.evidence_ref }] };
    });
    const { service, db } = createTestService({ llm });
    const row = service.syncExternalEvidence({ ...evidence, content: originalText + "\n\n" + second });
    await runWorkerRounds(service, 2);
    expect(calls).toHaveLength(1);
    expect(observationMemoryState(new Repositories(db.db).memories.get(row.id)!)?.items).toEqual([
      { category: "constraint", text: faithfulClaim, source_memory_id: row.id, evidence_quote: originalText + "\n\n" },
      { category: "todo", text: second, source_memory_id: row.id, evidence_quote: second }
    ]);
  });
});
