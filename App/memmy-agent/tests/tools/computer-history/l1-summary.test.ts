import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { WebSocketChannel } from "../../../src/integrations/channels/providers/websocket/channel.js";
import { ComputerHistoryDemoService } from "../../../src/tools/computer-history/mac/computer-history-api.js";
import { instantId, sixHourWindowStart } from "../../../src/tools/computer-history/mac/rollup.js";
import type { HistoryMemoryAdapter } from "../../../src/tools/computer-history/memory-adapter.js";

afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); vi.restoreAllMocks(); });

it("reuses each current L1 through finalization, repeated sync, reopening and restart", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "history-l1-"));
  const dir = path.join(root, "histories");
  const start = sixHourWindowStart(new Date(Date.now() - 86_400_000));
  const id = instantId(new Date(start.getTime() + 600_000));
  const segmentId = id + "-10min-summary", rollupId = instantId(start) + "-6h-summary";
  const directory = path.join(root, "recordings", "segments", id);
  fs.mkdirSync(directory, { recursive: true });
  fs.mkdirSync(dir);
  const segment = { id, directory, eventsFile: path.join(directory, "events.jsonl"), metadataFile: path.join(directory, "metadata.json"),
    startedAt: start.toISOString(), historyFile: path.join(dir, segmentId + ".md"), child: null, output: "", stoppedByUser: false };
  const event = (text: string) => JSON.stringify({ recordType: "human_event", eventType: "accessibility_snapshot",
    timestamp: start.toISOString(), application: { name: "Notes", bundleId: "com.apple.Notes" },
    ax: { mode: "fullTree", text: "AXStaticText||" + text + "|||" }, details: {} }) + "\n";
  fs.writeFileSync(segment.eventsFile, event("Reviewed the release checklist. ".repeat(160)));
  const provider = { chatWithRetry: vi.fn(async () => ({ content: JSON.stringify({ title: "CH model title",
    description: "CH model description", body: "## Memory summary\n\nCH model description." }) })) };
  const revisions = new Map<string, string>();
  const ready = new Map<string, { revision: string; title: string; text: string }>();
  const skipped = new Map<string, string>();
  const posts: string[] = [];
  let offline = false;
  let staleParent = false;
  vi.spyOn(process, "platform", "get").mockReturnValue("darwin");
  vi.stubEnv("MEMMY_MEMORY_URL", "http://127.0.0.1:1");
  vi.stubGlobal("fetch", async (url: URL, request: RequestInit) => {
    const body = JSON.parse(String(request.body));
    if (url.pathname.endsWith("/sync")) {
      if (body.sourceRecordId === segmentId && !revisions.has(segmentId)) expect(body.provenance).toMatchObject({
        coverage_quality: "unknown", ax_quality_unknown_records: 1,
      });
      posts.push(body.sourceRecordId);
      revisions.set(body.sourceRecordId, body.revision);
      return Response.json({ id: "memory-" + body.sourceRecordId });
    }
    if (offline) throw new Error("status temporarily unavailable");
    expect(url.pathname).toBe("/api/v1/evidence/status");
    return Response.json({ evidence: body.sourceRecordIds.map((key: string) => ({
      sourceRecordId: key, id: "memory-" + key, status: "activated",
      ...(staleParent && key === rollupId ? { parentRevisions: [[segmentId, "2000-01-01T00:00:00.000Z"]] } : {}),
      l1Summary: ready.get(key), skippedSummaryRevision: skipped.get(key),
    })).reverse(), skills: [] });
  });
  const create = () => {
    const service = new ComputerHistoryDemoService({ historyDirectory: dir, recordingDirectory: path.join(root, "recordings"),
      workflowDirectory: path.join(root, "workflows"), observationSettingsFile: path.join(root, "settings.json"),
      weChatConsentFile: path.join(root, "consent.json") });
    return { service, recorder: service as unknown as { segment: typeof segment | null; memoryAdapter: HistoryMemoryAdapter;
      finalizeSegment(value: typeof segment): void; writeLiveSummary(value: typeof segment): void } };
  };
  let { service, recorder } = create();
  const configure = () => WebSocketChannel.prototype.refreshComputerHistorySummaryModel.call({
    computerHistory: service, modelSelectionResolver: () => ({ presetId: "fixture", source: "account", provider: "fixture",
      capability: "memory_summary", snapshot: { provider, model: "fixture", signature: ["fixture"] }, providerConfig: { apiBase: "" } }),
  } as unknown as WebSocketChannel);
  const entries = async () => (await service.timelineSnapshot()).histories;
  const visible = async (key: string) => (await entries()).find(row => row.id === key);
  const sync = () => recorder.memoryAdapter.flushNow();
  const files = () => fs.readdirSync(dir).filter(name => /\.md(?:\.staging)?$/u.test(name)).map(name => {
    const file = path.join(dir, name);
    return [name, fs.readFileSync(file, "utf8"), fs.statSync(file, { bigint: true }).mtimeNs];
  });
  try {
    recorder.segment = segment;
    expect(configure()).toBe(true);
    recorder.writeLiveSummary(segment);
    expect(await visible(segmentId)).toMatchObject({ summaryStatus: "pending", applications: ["com.apple.Notes"] });
    expect(await visible(rollupId)).toBeUndefined();
    await sync();
    expect(posts).toEqual([]);
    recorder.segment = null;
    await recorder.finalizeSegment(segment);
    await sync();
    expect(posts).toEqual([segmentId, rollupId]);
    expect(await visible(rollupId)).toBeUndefined();
    const segmentL1 = { title: '分段 "原题" ' + "长".repeat(90), text: '分段的 L1 正文。\n\n### 明细\n带 "引号" 和路径 C:\\example',  revision: revisions.get(segmentId)! };
    ready.set(segmentId, segmentL1);
    await sync();
    expect(fs.readFileSync(segment.historyFile, "utf8")).toContain("## Memory summary\n\n" + segmentL1.text);
    expect(await visible(segmentId)).toMatchObject({ title: segmentL1.title, description: segmentL1.text,
      memoryId: "memory-" + segmentId, summaryStatus: "ready" });
    expect(await visible(rollupId)).toBeUndefined();
    const rollupL1 = { title: "Six-hour review", text: "A distinct consolidated decision.", revision: revisions.get(rollupId)! };
    ready.set(rollupId, rollupL1);
    staleParent = true;
    await sync();
    expect(await visible(rollupId)).toBeUndefined();
    staleParent = false;
    await sync();
    expect(await visible(rollupId)).toMatchObject({ title: rollupL1.title, description: rollupL1.text,
      memoryId: "memory-" + rollupId, coveredHistoryIds: [segmentId], summaryStatus: "ready" });

    expect(fs.readFileSync(path.join(dir, rollupId + ".md"), "utf8")).toContain("## Memory summary\n\n" + rollupL1.text);
    expect(service.searchHistories("分段", 1, { historyId: segmentId })[0].history.title).toBe(segmentL1.title);
    service.realignRollups();
    expect(fs.existsSync(path.join(dir, rollupId + ".md.staging"))).toBe(false);
    // Existing maintenance owns staging. A read or status reconciliation cannot even touch its mtime.
    fs.writeFileSync(path.join(dir, segmentId + ".md.staging"), "interrupted incomplete staging");
    const before = files();
    await entries(); await sync(); await entries();
    expect(files()).toEqual(before);
    expect(posts).toEqual([segmentId, rollupId]);
    await service.shutdown();
    ({ service, recorder } = create());
    expect(configure()).toBe(true);
    await sync();
    expect(await visible(segmentId)).toMatchObject({ title: segmentL1.title, description: segmentL1.text });
    expect(await visible(rollupId)).toMatchObject({ title: rollupL1.title, description: rollupL1.text });
    expect(posts).toEqual([segmentId, rollupId]);
    recorder.segment = segment;
    fs.appendFileSync(segment.eventsFile, event("A newly observed decision."));
    expect(await visible(segmentId)).toMatchObject({ summaryStatus: "pending" });
    expect((await visible(segmentId))?.title).not.toBe(segmentL1.title);
    recorder.segment = null;
    offline = true;
    await recorder.finalizeSegment(segment);
    await sync();
    expect(revisions.get(segmentId)).not.toBe(segmentL1.revision);
    expect((await visible(segmentId))?.title).not.toBe(segmentL1.title);
    offline = false;
    await sync(); // Late replies still carry the old revision.
    expect((await visible(segmentId))?.summaryStatus).toBe("pending");
    skipped.set(segmentId, revisions.get(segmentId)!);
    await sync();
    expect((await visible(segmentId))?.summaryStatus).toBe("skipped");
    skipped.clear();
    ready.set(segmentId, { revision: revisions.get(segmentId)!, title: "Updated title", text: "Updated body" });
    await sync();
    expect(await visible(segmentId)).toMatchObject({ title: "Updated title", description: "Updated body" });
    expect(provider.chatWithRetry).toHaveBeenCalledTimes(0);
  } finally {
    recorder.segment = null;
    await service.shutdown();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

it.each(["ready", "skipped"])("keeps a checkpoint-only receipt %s across sync and restart", async terminal => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "checkpoint-l1-"));
  const start = sixHourWindowStart(new Date(Date.now() - 7 * 86_400_000));
  const key = instantId(start);
  const id = key + "-10min-summary";
  const options = { historyDirectory: path.join(root, "history"), recordingDirectory: path.join(root, "rec"),
    workflowDirectory: path.join(root, "workflows"), observationSettingsFile: path.join(root, "settings.json") };
  const directory = path.join(options.recordingDirectory, "segments", key);
  const file = path.join(options.historyDirectory, id + ".md");
  const segment = { id: key, directory, eventsFile: path.join(directory, "events.jsonl"),
    metadataFile: path.join(directory, "metadata.json"), historyFile: file, startedAt: start.toISOString() };
  const posts: Array<{ content: string; revision: string }> = [];
  vi.stubEnv("MEMMY_MEMORY_URL", "http://127.0.0.1:1");
  vi.stubGlobal("fetch", async (url: URL, request: RequestInit) => {
    if (url.pathname.endsWith("/sync")) {
      posts.push(JSON.parse(String(request.body)));
      return Response.json({ id: "current-l1" });
    }
    const revision = posts[0].revision;
    return Response.json({ skills: [], evidence: [{ sourceRecordId: id, id: "current-l1", status: "activated",
      ...(terminal === "ready" ? { l1Summary: { title: "L1 title", text: "L1 body", revision } } : { skippedSummaryRevision: revision }) }] });
  });
  let service = new ComputerHistoryDemoService(options);
  const recorder = () => service as unknown as { memoryAdapter: HistoryMemoryAdapter; canExpireRaw(dir: string): boolean;
    writeSegmentSummary(input: typeof segment, destination: string, closed: boolean): string | null };
  try {
    fs.mkdirSync(directory, { recursive: true });
    fs.writeFileSync(segment.eventsFile, JSON.stringify({ recordType: "human_event", eventType: "accessibility_snapshot",
      timestamp: segment.startedAt, application: { name: "Notes", bundleId: "com.apple.Notes" },
      ax: { mode: "fullTree", text: "AXStaticText||Retained release notes|||" }, details: {} }) + "\n");
    expect(recorder().writeSegmentSummary(segment, file, true)).toBeNull();
    expect(recorder().canExpireRaw(directory)).toBe(true);
    fs.rmSync(directory, { recursive: true });
    fs.writeFileSync(file, fs.readFileSync(file, "utf8").replace(/(## Memory summary\s*\n)[\s\S]*?(\n## Citations)/u, "$1（尚未生成）\n$2"));
    expect(fs.readFileSync(file, "utf8")).not.toContain("Retained release notes");
    for (let boot = 0; boot < 2; boot++) {
      await service.shutdown();
      service = new ComputerHistoryDemoService(options);
      await recorder().memoryAdapter.flushNow();
      await recorder().memoryAdapter.flushNow();
      expect(posts).toHaveLength(1);
      expect(posts[0].content).toContain("Retained release notes");
      const row = (await service.timelineSnapshot()).histories.find(entry => entry.id === id);
      expect(row?.summaryStatus).toBe(terminal);
      if (terminal === "ready") expect(row).toMatchObject({ title: "L1 title", description: "L1 body" });
    }
  } finally {
    await service.shutdown();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

it("keeps cleared recordings deleted and links a new recording and its rollup across restart", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "history-clear-l1-"));
  const start = sixHourWindowStart(new Date());
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(start.getTime() + 5 * 3_600_000 + 51 * 60_000));
  vi.stubEnv("MEMMY_MEMORY_URL", "http://127.0.0.1:1");
  const posted = new Map<string, { revision: string; content: string; parentSourceRecordIds: string[] }>();
  const deleted = new Set<string>();
  vi.stubGlobal("fetch", async (url: URL, request: RequestInit) => {
    const body = JSON.parse(String(request.body));
    const key = body.sourceRecordId;
    if (url.pathname.endsWith("/sync")) {
      if (body.action === "delete") deleted.add(key);
      else if (!deleted.has(key)) posted.set(key, body);
      return Response.json({ id: "memory-" + key, status: deleted.has(key) ? "deleted" : "activated" });
    }
    return Response.json({ evidence: body.sourceRecordIds.map((id: string) => ({
      sourceRecordId: id, id: "memory-" + id, status: deleted.has(id) ? "deleted" : "activated",
      l1Summary: { revision: posted.get(id)!.revision, title: "Title " + id, text: "Body " + id },
    })), skills: [] });
  });
  const create = () => new ComputerHistoryDemoService({ historyDirectory: path.join(root, "histories"),
    recordingDirectory: path.join(root, "rec"), workflowDirectory: path.join(root, "workflows"),
    observationSettingsFile: path.join(root, "settings"), weChatConsentFile: path.join(root, "consent") });
  let service = create();
  const recorder = () => service as unknown as { memoryAdapter: HistoryMemoryAdapter;
    openSegment(): { id: string; eventsFile: string; historyFile: string }; finalizeSegment(segment: unknown): void };
  const record = async (text: string) => {
    const segment = recorder().openSegment();
    fs.appendFileSync(segment.eventsFile, JSON.stringify({ recordType: "human_event", eventType: "accessibility_snapshot",
      timestamp: new Date().toISOString(), application: { name: "Notes", bundleId: "com.apple.Notes" },
      ax: { mode: "fullTree", text: "AXStaticText||" + text + "|||" }, details: {} }) + "\n");
    await recorder().finalizeSegment(segment);
    await recorder().memoryAdapter.flushNow();
    return segment;
  };
  try {
    const first = await record("Discard the first draft.");
    const canonical = first.id + "-10min-summary";
    const generations = [canonical];
    for (const scope of ["today", "all"] as const) {
      await service.clearHistories(scope);
      await recorder().memoryAdapter.flushNow();
      const segment = await record("Record the fresh decision after clearing " + scope);
      expect(segment.historyFile).toBe(first.historyFile);
      expect(fs.readFileSync(segment.eventsFile, "utf8")).not.toContain("Discard the first draft.");
      const id = [...posted.keys()].at(-1)!;
      expect(generations).not.toContain(id);
      expect(id).toMatch(/~[\da-f-]+-10min-summary$/u);
      expect(deleted.has(generations.at(-1)!)).toBe(true);
      expect(posted.get(id)?.content).toContain("fresh decision after clearing " + scope);
      generations.push(id);
    }
    const current = generations.at(-1)!;
    await service.shutdown();
    service = create();
    vi.setSystemTime(new Date(start.getTime() + 6 * 3_600_000 + 60_000));
    service.startHistoryMaintenance();
    await recorder().memoryAdapter.flushNow();
    await recorder().memoryAdapter.flushNow();
    const aggregate = [...posted.keys()].find(key => key.endsWith("-6h-summary"))!;
    expect(posted.get(aggregate)?.parentSourceRecordIds).toEqual([current]);
    const rows = (await service.timelineSnapshot()).histories;
    for (const [id, source] of [[canonical, current], [instantId(start) + "-6h-summary", aggregate]]) {
      expect(rows.find(row => row.id === id)).toMatchObject({ memoryId: "memory-" + source,
        title: "Title " + source, description: "Body " + source, summaryStatus: "ready" });
    }
    expect(deleted).toEqual(new Set(generations.slice(0, -1)));
    expect(posted.size).toBe(4);
  } finally {
    await service.shutdown();
    vi.useRealTimers();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
