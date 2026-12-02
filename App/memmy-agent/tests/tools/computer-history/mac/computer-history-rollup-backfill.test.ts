import fs from "node:fs";
import { createHash } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ComputerHistoryDemoService } from "../../../../src/tools/computer-history/mac/computer-history-api.js";
import { WeChatHistoryConsentStore } from "../../../../src/tools/computer-history/mac/wechat-consent.js";
import { instantId } from "../../../../src/tools/computer-history/mac/rollup.js";

let root: string;
const services: ComputerHistoryDemoService[] = [];
const start = new Date(2026, 8, 11, 6);
const rollupId = `${instantId(start)}-6h-summary`;
const historyFile = (id: string) => path.join(root, "histories", `${id}.md`);
function evidence(service: ComputerHistoryDemoService) {
  return (service as unknown as { memoryEvidence(): Array<{ id: string; revision: string; content: string; parentSourceRecordIds: string[] }> }).memoryEvidence();
}
function serviceAt() {
  const service = new ComputerHistoryDemoService({
    historyDirectory: path.join(root, "histories"), recordingDirectory: path.join(root, "recordings"),
    workflowDirectory: path.join(root, "workflows"), observationSettingsFile: path.join(root, "settings.json"),
    weChatConsentFile: path.join(root, "wechat", "consent.json"),
  });
  services.push(service);
  return service;
}

function seed(minute: number, extra = "", at = start, applications: string[] = ["com.apple.Notes"]): string {
  const id = `${instantId(new Date(at.getTime() + minute * 60_000))}-10min-summary`;
  const apps = `applications: ${JSON.stringify(applications)}\n`;
  const markdown = `---\ntitle: Review ${minute}\nsource_type: captured\nsummary_state: ready\nstatus: completed\n${apps}---\n\n## Memory summary\n\nReview ${minute}. ${extra}\n`;
  fs.writeFileSync(historyFile(id), markdown);
  return id;
}

function seedParentReceipts(ids: string[]): Array<[string, string]> {
  const versions: Array<[string, string]> = ids.map(id => [id, fs.statSync(historyFile(id)).mtime.toISOString()]);
  fs.writeFileSync(path.join(root, "histories", "memory-sync-state.json"), JSON.stringify({
    synced: Object.fromEntries(versions), deleted: {},
    sourceDigests: Object.fromEntries(ids.map(id => [id, createHash("sha256").update(fs.readFileSync(historyFile(id))).digest("hex")])),
    parentReceipts: Object.fromEntries(versions.map(([id, revision]) => [id, { revision, source: "unknown" }])),
  }));
  return versions;
}

function legacy(id: string, cited: string[]) {
  const markdown = `---\ntitle: Standing account\nsource_type: rollup\nsummary_state: ready\n---\n\n## Memory summary\n\nThe original written account must survive.\n\n## Citations\n\n${cited.map((source) => `- ${source}.md`).join("\n")}\n`;
  fs.writeFileSync(historyFile(id), markdown);
  return markdown;
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "history-rollup-backfill-"));
  fs.mkdirSync(path.join(root, "histories"));
  vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(async () => {
  for (const service of services.splice(0)) await service.shutdown();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  fs.rmSync(root, { recursive: true, force: true });
});

describe("preparing evidence for six-hour L1 aggregation", () => {
  it("submits a closed local window with exact parent IDs and leaves its inputs stable on restart", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(start.getTime() + 6 * 60 * 60_000 - 1));
    const first = seed(10), second = seed(20);
    fs.writeFileSync(historyFile(second), fs.readFileSync(historyFile(second), "utf8").replace("summary_state: ready", "summary_state: pending"));
    const service = serviceAt();
    expect(evidence(service).map((entry) => entry.id)).toEqual([first, second]);
    expect(fs.existsSync(historyFile(rollupId))).toBe(false);
    vi.setSystemTime(new Date(start.getTime() + 6 * 60 * 60_000));
    service.realignRollups();
    expect(evidence(service).at(-1)).toMatchObject({ id: rollupId, parentSourceRecordIds: [first, second] });
    const modified = fs.statSync(historyFile(rollupId)).mtimeMs;
    await service.shutdown();
    const next = serviceAt();
    expect(evidence(next)).toHaveLength(3);
    expect(fs.statSync(historyFile(rollupId)).mtimeMs).toBe(modified);
    next.deleteHistory(rollupId);
    next.realignRollups();
    expect(evidence(next).map((entry) => entry.id)).toEqual([first, second]);
  });

  it("repairs empty membership despite a matching input hash and discards a partial stage", () => {
    const a = seed(10), b = seed(20);
    const service = serviceAt();
    service.realignRollups();
    const file = historyFile(rollupId);
    const complete = fs.readFileSync(file, "utf8");
    fs.writeFileSync(file, complete.replace(/^covered_history_ids:.*$/mu, "covered_history_ids: []"));
    expect(evidence(service).map(row => row.id)).not.toContain(rollupId);
    service.realignRollups();
    expect(evidence(service).at(-1)?.parentSourceRecordIds).toEqual([a, b]);
    fs.writeFileSync(file + ".staging", complete.replace(/^covered_history_ids:.*$/mu, "covered_history_ids: " + JSON.stringify([a])));
    service.startHistoryMaintenance();
    expect(fs.existsSync(file + ".staging")).toBe(false);
    expect(fs.readFileSync(file, "utf8")).toBe(complete);
  });

  it("preserves the only rollup covering missing sources and repairs its membership when they return", () => {
    const a = seed(10), b = seed(20);
    const original = legacy(rollupId, [a, b]);
    const partial = legacy(rollupId, [a]);
    fs.writeFileSync(historyFile(rollupId), original);
    fs.writeFileSync(historyFile(rollupId) + ".staging", partial);
    fs.rmSync(historyFile(b));
    const service = serviceAt();
    service.startHistoryMaintenance();
    expect(fs.readFileSync(historyFile(rollupId), "utf8")).toBe(original);
    expect(fs.existsSync(historyFile(rollupId) + ".staging")).toBe(false);
    seed(20, "Restored source");
    const c = seed(30);
    service.realignRollups();
    expect(evidence(service).at(-1)?.parentSourceRecordIds).toEqual([a, b, c]);
    expect(fs.readFileSync(historyFile(rollupId) + ".staging", "utf8")).toContain("Restored source");
    fs.rmSync(historyFile(c));
    service.realignRollups();
    expect(evidence(service).map(entry => entry.id)).not.toContain(rollupId);
    new WeChatHistoryConsentStore(path.join(root, "wechat", "consent.json")).grant();
    // Consent cannot replace a missing parent's revision. Its membership stays on disk for recovery.
    expect(evidence(service).map(entry => entry.id)).not.toContain(rollupId);
    expect(fs.readFileSync(historyFile(rollupId) + ".staging", "utf8")).toContain(c);
    seed(30);
    seed(20, "Updated source");
    service.realignRollups();
    expect(fs.readFileSync(historyFile(rollupId) + ".staging", "utf8")).toContain("Updated source");
    service.deleteHistory(b);
    service.realignRollups();
    expect(evidence(service).at(-1)?.parentSourceRecordIds).toEqual([a, c]);
    expect(fs.readFileSync(historyFile(rollupId), "utf8")).not.toContain("Updated source");
  });

  it("keeps a misaligned legacy account until L1 can display its aligned replacement", () => {
    const early = new Date(2026, 8, 11, 3);
    const id = seed(0, "Original source", early);
    const old = instantId(new Date(2026, 8, 11, 2)) + "-6h-summary";
    const aligned = instantId(new Date(2026, 8, 11, 0)) + "-6h-summary";
    const original = legacy(old, [id]);
    const service = serviceAt();
    service.startHistoryMaintenance();
    expect(fs.readFileSync(historyFile(old), "utf8")).toBe(original);
    const revision = fs.statSync(historyFile(aligned)).mtime.toISOString();
    (service as unknown as { applyL1Summaries(items: Map<string, object>): void }).applyL1Summaries(new Map([
      [aligned, { revision, parentRevisions: [[id, fs.statSync(historyFile(id)).mtime.toISOString()]], memoryId: "memory-replacement", title: "Replacement", text: "Source accounted for" }],
    ]));
    service.realignRollups();
    expect(fs.existsSync(historyFile(old))).toBe(false);
    expect(service.snapshot().histories.find((entry) => entry.id === aligned)?.coveredHistoryIds).toEqual([id]);
  });

  it("keeps a partial legacy rollup off the timeline until its local window closes", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(start.getTime() + 3_600_000));
    const id = seed(10);
    legacy(rollupId, [id]);
    const service = serviceAt();
    expect(service.snapshot().histories.map(row => row.id)).toEqual([id]);
    vi.setSystemTime(new Date(start.getTime() + 6 * 3_600_000));
    expect(service.snapshot().histories.map(row => row.id)).toContain(rollupId);
  });

  it("retains legacy prose and excludes placeholder-only recordings from both evidence layers", async () => {
    const id = seed(10, "", start, ["com.apple.Notes"]);
    const original = legacy(rollupId, [id]);
    const placeholder = seed(20);
    fs.writeFileSync(historyFile(placeholder), "---\nsource_type: captured\nstatus: completed\nsummary_state: pending\n---\n\n## Memory summary\n\n（尚未生成）\n<!-- skipped malformed JSONL lines: 1 -->\n## Citations\n- events.jsonl\n");
    const service = serviceAt();
    service.startHistoryMaintenance();
    expect(evidence(service).map(entry => entry.id)).toEqual([id, rollupId]);
    expect(evidence(service).at(-1)?.content).toContain("The original written account must survive.");
    expect(fs.readFileSync(historyFile(rollupId), "utf8")).toBe(original);
    service.deleteHistory(rollupId);
    await service.shutdown();
    const resumed = serviceAt();
    resumed.startHistoryMaintenance();
    expect(fs.existsSync(historyFile(rollupId))).toBe(false);
    expect(evidence(resumed).map(entry => entry.id)).toEqual([id]);
  });

  it("uses the same eligible parents for upload and grouping, including pre-status captures", () => {
    const current = seed(10, "Reference to com.tencent.xinWeChat in Notes.", start, ["com.apple.Notes"]);
    const expired = seed(20);
    fs.writeFileSync(historyFile(expired), fs.readFileSync(historyFile(expired), "utf8").replace("status: completed\n", ""));
    const empty = seed(30);
    fs.writeFileSync(historyFile(empty), fs.readFileSync(historyFile(empty), "utf8")
      .replace("Review 30. ", "（尚未生成）"));
    const service = serviceAt();
    service.realignRollups();
    expect(evidence(service).map(e => e.id)).toEqual([current, expired, rollupId]);
    expect(evidence(service).at(-1)?.parentSourceRecordIds).toEqual([current, expired]);
  });

  it("removes a deleted parent's text even if only the staged rollup contained it", () => {
    const a = seed(10);
    legacy(rollupId, [a]);
    fs.utimesSync(historyFile(rollupId), start, start);
    const b = seed(20, "Private deleted activity");
    const service = serviceAt();
    service.realignRollups();
    expect(fs.readFileSync(historyFile(rollupId) + ".staging", "utf8")).toContain("Private deleted activity");
    service.deleteHistory(b);
    service.realignRollups();
    expect(evidence(service).at(-1)?.parentSourceRecordIds).toEqual([a]);
    for (const file of [historyFile(rollupId), historyFile(rollupId) + ".staging"]) {
      if (fs.existsSync(file)) expect(fs.readFileSync(file, "utf8")).not.toContain("Private deleted activity");
    }
  });

  it("revokes an orphan staged rollup with its deleted parent before recovery", async () => {
    const parent = seed(10, "Removed source");
    const service = serviceAt();
    service.realignRollups();
    const file = historyFile(rollupId);
    fs.renameSync(file, file + ".staging");
    service.deleteHistory(parent);
    expect(fs.existsSync(file + ".staging")).toBe(false);
    await service.shutdown();
    serviceAt().startHistoryMaintenance();
    expect(fs.existsSync(file)).toBe(false);
  });

  it("protects legacy chat in a rollup with an empty application list and expired parent", () => {
    const parent = seed(10, "com.tencent.xinWeChat legacy activity", start, []);
    const service = serviceAt();
    service.realignRollups();
    const file = historyFile(rollupId);
    const existing = fs.readFileSync(file, "utf8").replace("summary_state: pending", "summary_state: ready");
    fs.writeFileSync(file, existing);
    fs.unlinkSync(historyFile(parent));
    expect(evidence(service)).toEqual([]);
  });

  it.each(["pending", "ready"])("checks current consent before uploading or writing L1 for an unattributable %s rollup", state => {
    const notes = seed(10, "", start, ["com.apple.Notes"]);
    const expired = seed(20);
    const original = legacy(rollupId, [notes, expired])
      .replace("summary_state: ready", `summary_state: ${state}\napplications: ["com.apple.Notes"]`);
    fs.writeFileSync(historyFile(rollupId), original);
    const parentRevisions = seedParentReceipts([notes, expired]);
    fs.unlinkSync(historyFile(expired));
    const service = serviceAt();
    const store = new WeChatHistoryConsentStore(path.join(root, "wechat", "consent.json"));
    const summary = new Map([[rollupId, { revision: fs.statSync(historyFile(rollupId)).mtime.toISOString(),
      parentRevisions, memoryId: "legacy-memory", title: "L1 title", text: "Authorized L1 text" }]]);
    const apply = (token: string | null) => (service as unknown as {
      applyL1Summaries(items: Map<string, object>, token: string | null): void
    }).applyL1Summaries(summary, token);

    expect(evidence(service).map(item => item.id)).toEqual([notes]);
    apply(null);
    expect(fs.readFileSync(historyFile(rollupId), "utf8")).toBe(original);
    const first = store.grant().consentId;
    expect(evidence(service).at(-1)).toMatchObject({ id: rollupId, requiresWeChatConsent: first });
    store.revoke();
    const next = store.grant().consentId;
    apply(first);
    expect(fs.readFileSync(historyFile(rollupId), "utf8")).toBe(original);
    apply(next);
    expect(fs.readFileSync(historyFile(rollupId), "utf8")).toContain("Authorized L1 text");
  });

  it.each(["pending", "ready"])("requires consent for a %s legacy rollup with only an aggregate Notes label", state => {
    const notes = seed(10);
    const markdown = legacy(rollupId, [notes])
      .replace("summary_state: ready", `summary_state: ${state}\napplications: ["com.apple.Notes"]`);
    fs.writeFileSync(historyFile(rollupId), markdown);
    const parentRevisions = seedParentReceipts([notes]);
    fs.unlinkSync(historyFile(notes));
    const service = serviceAt();
    expect(evidence(service)).toEqual([]);
    const file = historyFile(rollupId);
    const summary = new Map([[rollupId, { revision: fs.statSync(file).mtime.toISOString(),
      parentRevisions, memoryId: "notes-l1", title: "Notes", text: "Notes L1 body" }]]);
    const apply = (token: string | null) => (service as unknown as {
      applyL1Summaries(items: Map<string, object>, consent: string | null): void
    }).applyL1Summaries(summary, token);
    apply(null);
    expect(fs.readFileSync(file, "utf8")).toBe(markdown);
    const token = new WeChatHistoryConsentStore(path.join(root, "wechat", "consent.json")).grant().consentId;
    expect(evidence(service).map(item => item.id)).toEqual([rollupId]);
    apply(token);
    expect(fs.readFileSync(file, "utf8")).toContain("Notes L1 body");
  });

  it.each(["Notes", "unknown", "multiple parents", "mixed WeChat"])("uses the confirmed revision of the exact expired %s source after restart", async scenario => {
    vi.stubEnv("MEMMY_MEMORY_URL", "http://127.0.0.1:1");
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, options) => {
      const body = JSON.parse(String(options?.body));
      return Response.json(body.sourceRecordIds ? { skills: [], evidence: body.sourceRecordIds.map((id: string) =>
        ({ sourceRecordId: id, id: "memory-" + id, status: "activated" })) } : { status: "activated", revision: body.revision, id: "memory-" + body.sourceRecordId });
    });
    const apps = scenario === "unknown" ? [] : ["com.apple.Notes"];
    if (scenario === "mixed WeChat") apps.push("");
    const parent = seed(20, scenario === "mixed WeChat" ? "com.tencent.xinWeChat activity" : "", start, apps);
    const source = parent.replace("-10min-summary", "~01234567-89ab-4cde-8901-23456789abcd-10min-summary");
    const file = historyFile(parent);
    fs.writeFileSync(file, fs.readFileSync(file, "utf8").replace("source_type:", `memory_source_record_id: ${source}\nsource_type:`));
    if (scenario === "multiple parents") seed(10);
    const rawDirectory = path.join(root, "recordings", "segments", parent.replace("-10min-summary", ""));
    fs.mkdirSync(rawDirectory, { recursive: true });
    const events = path.join(rawDirectory, "events.jsonl");
    const bytes = '{"eventType":"click"}\n';
    fs.writeFileSync(events, bytes);
    const metadata = path.join(rawDirectory, "metadata.json");
    fs.writeFileSync(metadata, JSON.stringify({ state: "closed", memorySourceRecordId: source }));
    const digest = createHash("sha256").update(bytes).digest("hex");
    fs.writeFileSync(file, fs.readFileSync(file, "utf8").replace("source_type:", `summary_input_sha256: ${digest}\nsource_type:`));
    const store = new WeChatHistoryConsentStore(path.join(root, "wechat", "consent.json"));
    const consent = scenario === "unknown" || scenario === "mixed WeChat" ? store.grant().consentId : null;
    const original = serviceAt();
    original.realignRollups();
    const sources = evidence(original);
    const aggregate = sources.find(item => item.id === rollupId)!;
    const revision = sources.find(item => item.id === source)!.revision;
    expect(aggregate.parentSourceRecordIds).toContain(source);
    await (original as unknown as { memoryAdapter: { flushNow(): Promise<void> } }).memoryAdapter.flushNow();
    await original.shutdown();
    fs.unlinkSync(file);
    const standing = fs.readFileSync(historyFile(rollupId), "utf8");
    expect(standing).toMatch(/^parent_revision_hash: [0-9a-f]{64}$/mu);
    const summary = new Map([[rollupId, { revision: aggregate.revision, memoryId: "rollup-memory",
      parentRevisions: aggregate.parentSourceRecordIds.map(id => [id, sources.find(row => row.id === id)!.revision]),
      title: "Review", text: "Verified rollup L1" }]]);
    const stateFile = path.join(root, "histories", "memory-sync-state.json");
    const receipts = JSON.parse(fs.readFileSync(stateFile, "utf8"));
    const { synced } = receipts;
    expect(synced[source]).toBe(revision);
    const apply = (service: ComputerHistoryDemoService, token: string | null) =>
      (service as unknown as { applyL1Summaries(items: Map<string, object>, consent: string | null): void }).applyL1Summaries(summary, token);
    // Restart from persisted acknowledgements, including ambiguous and superseded versions.
    for (const state of [
      { synced: { ...synced, [source]: undefined, [parent]: revision }, deleted: {} },
      { synced: { ...synced, [source]: new Date(Date.parse(revision) + 1).toISOString() }, deleted: {} },
      { synced, parentReceipts: undefined, deleted: {} },
      { synced, deleted: { [source]: revision } },
      { synced, deleted: {}, pendingUpserts: { [source]: new Date(Date.parse(revision) + 1).toISOString() } },
    ]) {
      fs.writeFileSync(stateFile, JSON.stringify({ ...receipts, ...state }));
      const restarted = serviceAt();
      apply(restarted, consent);
      expect(fs.readFileSync(historyFile(rollupId), "utf8")).toBe(standing);
      await restarted.shutdown();
    }
    fs.writeFileSync(stateFile, JSON.stringify(receipts));
    const restarted = serviceAt();
    fs.writeFileSync(file + ".staging", "unfinished parent");
    apply(restarted, consent);
    expect(fs.readFileSync(historyFile(rollupId), "utf8")).toBe(standing);
    fs.unlinkSync(file + ".staging");
    fs.appendFileSync(events, "changed bytes");
    apply(restarted, consent);
    expect(fs.readFileSync(historyFile(rollupId), "utf8")).toBe(standing);
    fs.writeFileSync(events, bytes);
    for (const [state, id] of [["open", source], ["closed", parent]]) {
      fs.writeFileSync(metadata, JSON.stringify({ state, memorySourceRecordId: id }));
      apply(restarted, consent);
      expect(fs.readFileSync(historyFile(rollupId), "utf8")).toBe(standing);
    }
    fs.writeFileSync(metadata, JSON.stringify({ state: "closed", memorySourceRecordId: source }));
    let token = consent;
    if (consent) {
      store.revoke();
      expect(evidence(restarted).some(row => row.id === rollupId)).toBe(false);
      apply(restarted, consent);
      apply(restarted, null);
      expect(fs.readFileSync(historyFile(rollupId), "utf8")).toBe(standing);
      token = store.grant().consentId;
      apply(restarted, consent);
      expect(fs.readFileSync(historyFile(rollupId), "utf8")).toBe(standing);
    }
    expect(evidence(restarted).map(row => row.id)).toContain(rollupId);
    apply(restarted, token);
    expect(fs.readFileSync(historyFile(rollupId), "utf8")).toContain("Verified rollup L1");
  });

  it.each(["legacy", "hashed"])("requires the same server snapshot before writing a %s rollup", async kind => {
    const parent = seed(10);
    const service = serviceAt();
    if (kind === "legacy") legacy(rollupId, [parent]);
    else service.realignRollups();
    const rows = evidence(service);
    const revision = rows.find(row => row.id === parent)!.revision;
    const aggregate = rows.find(row => row.id === rollupId)!;
    const file = historyFile(rollupId);
    const original = fs.readFileSync(file, "utf8");
    const apply = (pairs?: string[][], page = new Map<string, string>()) => (service as unknown as {
      applyL1Summaries(items: Map<string, object>, token: null, page: Map<string, string>): void
    }).applyL1Summaries(new Map([[rollupId, { revision: aggregate.revision, memoryId: "rollup-l1",
      title: "Current result", text: "Matched all parent revisions", parentRevisions: pairs }]]), null, page);
    apply(); // The legacy status page contains the rollup but omits its parent.
    const originalMtime = fs.statSync(file, { bigint: true }).mtimeNs;
    apply([], new Map([[parent, revision]])); // Same-page evidence cannot add a parent to an explicit empty set.
    expect(fs.statSync(file, { bigint: true }).mtimeNs).toBe(originalMtime);
    expect(fs.readFileSync(file, "utf8")).toBe(original);
    apply([[parent, new Date(Date.parse(revision) + 1).toISOString()]], new Map([[parent, revision]]));
    apply([[parent + "-wrong-id", revision]]);
    expect(fs.readFileSync(file, "utf8")).toBe(original);
    apply([[parent, revision]]); // An authoritative dependency list works even with no parent on this page.
    expect(fs.readFileSync(file, "utf8")).toContain("Matched all parent revisions");
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)("rechecks a rollup after access to its parent recording is restored", () => {
    const parent = seed(10);
    const other = seed(10, "", new Date(start.getTime() + 86_400_000));
    const dir = path.join(root, "recordings", "segments", parent.replace("-10min-summary", ""));
    const raw = path.join(dir, "events.jsonl");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(raw, "original activity");
    const digest = createHash("sha256").update("original activity").digest("hex");
    const md = fs.readFileSync(historyFile(parent), "utf8").replace("source_type:", `summary_input_sha256: ${digest}\nsource_type:`);
    fs.writeFileSync(historyFile(parent), md);
    const service = serviceAt();
    service.realignRollups();
    const revisions = new Map(evidence(service).map(row => [row.id, row.revision]));
    const results = new Map([
      [rollupId, { memoryId: "rollup", revision: revisions.get(rollupId)!, title: "Rollup L1", text: "Original account",
        parentRevisions: [[parent, revisions.get(parent)!]] }],
      [other, { memoryId: "other", revision: revisions.get(other)!, title: "Independent L1", text: "Separate account" }],
    ]);
    const apply = () => (service as unknown as { applyL1Summaries(items: Map<string, object>): void }).applyL1Summaries(results);
    const original = fs.readFileSync(historyFile(rollupId), "utf8");
    fs.appendFileSync(raw, "\nnew activity");
    fs.chmodSync(dir, 0o600);
    try {
      expect(apply).toThrow(/EACCES/);
      expect(fs.readFileSync(historyFile(rollupId), "utf8")).toBe(original);
      expect(fs.readFileSync(historyFile(other), "utf8")).toContain("Independent L1");
    } finally {
      fs.chmodSync(dir, 0o700);
    }
    apply();
    expect(fs.readFileSync(historyFile(rollupId), "utf8")).toBe(original);
    fs.writeFileSync(raw, "original activity"); // The pending result again matches the readable evidence.
    apply();
    expect(fs.readFileSync(historyFile(rollupId), "utf8")).toContain("Original account");
  });

  it("continues listing independent evidence when a parent's raw stream cannot be read", () => {
    const parent = seed(10);
    const other = seed(10, "", new Date(start.getTime() + 86_400_000));
    const dir = path.join(root, "recordings", "segments", parent.replace("-10min-summary", ""));
    fs.mkdirSync(dir, { recursive: true });
    const raw = path.join(dir, "events.jsonl");
    fs.writeFileSync(raw, "captured");
    const digest = createHash("sha256").update("captured").digest("hex");
    const parentFile = historyFile(parent);
    fs.writeFileSync(parentFile, fs.readFileSync(parentFile, "utf8").replace("source_type:", `summary_input_sha256: ${digest}\nsource_type:`));
    const service = serviceAt();
    service.realignRollups();
    fs.unlinkSync(raw);
    fs.mkdirSync(raw); // EISDIR on read, independent of effective UID.
    const report = vi.fn();
    const rows = (service as unknown as { memoryEvidence(onError: typeof report): Array<{ id: string }> }).memoryEvidence(report);
    expect(report).toHaveBeenCalled();
    expect(rows.map(row => row.id)).toContain(other);
    expect(rows.map(row => row.id)).not.toContain(rollupId);
  });

  it.each(["newer", "omitted"])("keeps local prose when the parent acknowledgement revision is %s", async result => {
    vi.stubEnv("MEMMY_MEMORY_URL", "http://127.0.0.1:1");
    const parent = seed(10);
    const uploads: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, options) => {
      const body = JSON.parse(String(options?.body));
      if (body.sourceRecordIds) return Response.json({ skills: [], evidence: body.sourceRecordIds.map((id: string) =>
        ({ sourceRecordId: id, id, status: "activated" })) });
      uploads.push(body.sourceRecordId);
      const revision = body.sourceRecordId !== parent ? body.revision
        : result === "newer" ? new Date(Date.parse(body.revision) + 1).toISOString() : undefined;
      return Response.json({ id: body.sourceRecordId, status: "activated", revision });
    });
    const first = serviceAt();
    first.realignRollups();
    const aggregate = evidence(first).find(row => row.id === rollupId)!;
    const original = fs.readFileSync(historyFile(rollupId), "utf8");
    const flush = (service: ComputerHistoryDemoService) =>
      (service as unknown as { memoryAdapter: { flushNow(): Promise<void> } }).memoryAdapter.flushNow();
    await flush(first);
    await first.shutdown();
    fs.unlinkSync(historyFile(parent));
    const restarted = serviceAt();
    const consent = new WeChatHistoryConsentStore(path.join(root, "wechat", "consent.json")).grant().consentId;
    (restarted as unknown as { applyL1Summaries(items: Map<string, object>, consent: string | null): void })
      .applyL1Summaries(new Map([[rollupId, { revision: aggregate.revision, memoryId: "rollup-l1",
        title: "Obsolete", text: "Must not overwrite the original" }]]), consent);
    await flush(restarted);
    expect(fs.readFileSync(historyFile(rollupId), "utf8")).toBe(original);
    expect(uploads.filter(id => id === parent)).toHaveLength(1);
    if (result === "newer") expect(uploads).not.toContain(rollupId);
  });

  it("does not infer an expired source from an application list quoted in the narrative", () => {
    const parent = seed(10);
    const prose = legacy(rollupId, [parent]).replace("The original written account must survive.",
      'The document contained this example:\napplications: ["com.apple.Notes"]');
    fs.writeFileSync(historyFile(rollupId), prose);
    fs.unlinkSync(historyFile(parent));
    expect(evidence(serviceAt())).toEqual([]);
    expect(fs.readFileSync(historyFile(rollupId), "utf8")).toBe(prose);
  });

  it("does not submit WeChat evidence or its aggregate without consent", () => {
    const id = seed(10, "", start, ["com.tencent.xinWeChat"]);
    const service = serviceAt();
    service.startHistoryMaintenance();
    expect(evidence(service)).toEqual([]);
    vi.spyOn(process, "platform", "get").mockReturnValue("darwin");
    vi.spyOn(process, "arch", "get").mockReturnValue("arm64");
    service.setWeChatChatAccess(true);
    expect(evidence(service).map(entry => entry.id)).toEqual([id, rollupId]);
    service.setWeChatChatAccess(false);
    expect(evidence(service)).toEqual([]);
  });
});
