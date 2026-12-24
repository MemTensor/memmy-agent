import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ComputerHistoryDemoService, clientSnapshot } from "../../../../src/tools/computer-history/mac/computer-history-api.js";
import { ApplicationIconReader } from "../../../../src/tools/computer-history/mac/application-icon.js";
import { WindowsApplicationIconReader } from "../../../../src/tools/computer-history/win/application-icon.js";

const temporaryDirectories: string[] = [];

afterEach(() => {
  vi.restoreAllMocks();
  for (const directory of temporaryDirectories.splice(0)) {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

describe("ComputerHistoryDemoService", () => {
  it("follows the saved sync setting when collecting evidence for Memory", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "history-sync-settings-"));
    temporaryDirectories.push(root);
    const service = new ComputerHistoryDemoService({
      historyDirectory: path.join(root, "histories"),
      recordingDirectory: path.join(root, "recordings"),
      workflowDirectory: path.join(root, "workflows"),
      observationSettingsFile: path.join(root, "settings.json"),
    });
    const history = service as unknown as { memoryEvidence(): unknown[]; memoryAdapter: { flushNow(): Promise<void> } };
    const list = vi.spyOn(history, "memoryEvidence").mockReturnValue([]);
    try {
      service.updateObservationSettings({ ...service.getObservationSettings(), memory: { syncEnabled: false } });
      await history.memoryAdapter.flushNow();
      expect(list).not.toHaveBeenCalled();
      service.updateObservationSettings({ ...service.getObservationSettings(), memory: { syncEnabled: true } });
      await history.memoryAdapter.flushNow();
      expect(list).toHaveBeenCalled();
    } finally {
      await service.shutdown();
    }
  });

  it("uses the Windows icon reader for Windows History application IDs", async () => {
    vi.spyOn(process, "platform", "get").mockReturnValue("win32");
    vi.spyOn(os, "release").mockReturnValue("10.0.26100");
    const windowsIcon = vi.spyOn(WindowsApplicationIconReader.prototype, "iconFor")
      .mockResolvedValue("data:image/png;base64,AAA");
    const macIcon = vi.spyOn(ApplicationIconReader.prototype, "iconFor")
      .mockResolvedValue(null);
    const { service } = createService();

    await expect(service.applicationIcon("win32.explorer"))
      .resolves.toBe("data:image/png;base64,AAA");
    expect(windowsIcon).toHaveBeenCalledWith("win32.explorer");
    expect(macIcon).not.toHaveBeenCalled();
    await service.shutdown();
  });

  it("keeps saved History readable on macOS 13 while rejecting recording before permissions or native launch", async () => {
    vi.spyOn(process, "platform", "get").mockReturnValue("darwin");
    vi.spyOn(os, "release").mockReturnValue("22.6.0");
    const permissionReader = vi.fn(async () => ({ supported: true, accessibility: true, inputMonitoring: true }));
    const { root } = createService();
    const service = new ComputerHistoryDemoService({ historyDirectory: path.join(root, "histories"),
      recordingDirectory: path.join(root, "recordings"), workflowDirectory: path.join(root, "workflows"), permissionReader });
    const imported = service.importMarkdown({ title: "Existing History", markdown: "# Saved work\n\nThis must remain readable." });
    await expect(service.startObservationWithPermissions()).rejects.toMatchObject({ status: 400,
      message: "Computer History recording requires macOS 14 or later. Existing History remains available." });
    expect(() => service.startObservation()).toThrow("requires macOS 14 or later");
    expect(permissionReader).not.toHaveBeenCalled();
    expect(service.snapshot().histories.map(entry => entry.id)).toEqual(imported.histories.map(entry => entry.id));
    expect(service.snapshot().observation.state).toBe("stopped");
    await service.shutdown();
  });
  it("keeps explicit Skill links across snapshots and removes them with their History", () => {
    const { service, root } = createService();
    const history = service.importMarkdown({ title: "Skill source", markdown: "# Work\n\nSteps." }).histories[0]!;
    const secondHistory = service.importMarkdown({ title: "Second source", markdown: "# Work\n\nMore steps." })
      .histories.find((entry) => entry.title === "Second source")!;

    const linked = service.setHistorySkillLinks(history.id, ["skill-memory-1", "skill-memory-1"]);
    expect(linked.histories.find((entry) => entry.id === history.id)?.skillMemoryIds).toEqual(["skill-memory-1"]);
    service.setHistorySkillLinks(secondHistory.id, ["skill-memory-1"]);
    expect(service.snapshot().histories.filter((entry) => entry.skillMemoryIds?.includes("skill-memory-1"))).toHaveLength(2);
    expect(fs.existsSync(path.join(root, "histories", "skill-links.json"))).toBe(true);

    service.deleteHistory(history.id);
    expect(service.snapshot().histories.find((entry) => entry.id === secondHistory.id)?.skillMemoryIds).toEqual(["skill-memory-1"]);
    expect(JSON.parse(fs.readFileSync(path.join(root, "histories", "skill-links.json"), "utf8"))).toEqual({
      [secondHistory.id]: ["skill-memory-1"],
    });
    expect(() => service.setHistorySkillLinks(history.id, ["skill-memory-1"])).toThrow("history not found");
  });

  it("keeps imported context distinguishable from captured history", () => {
    const { service } = createService();
    const snapshot = service.importMarkdown({
      title: "My context",
      markdown: "# Timeline\n\nI compared two configurations.",
    });

    expect(snapshot.histories).toHaveLength(1);
    expect(snapshot.histories[0].sourceType).toBe("imported");
    expect(snapshot.histories[0].markdown).toContain("source_type: imported");
    expect(snapshot.privacy.screenshots).toBe(false);
    expect(snapshot.privacy.rawRetentionHours).toBe(48);
  });

  it("deletes a History together with its derived workflows and raw recording", () => {
    const { service, root } = createService();
    const created = service.importMarkdown({
      title: "Disposable history",
      markdown: "# Timeline\n\nA temporary recording.",
    });
    const history = created.histories[0];
    const workflowDirectory = path.join(root, "workflows");
    const recordingDirectory = path.join(root, "recordings", history.id);
    fs.mkdirSync(workflowDirectory, { recursive: true });
    fs.mkdirSync(recordingDirectory, { recursive: true });
    fs.writeFileSync(path.join(workflowDirectory, "derived.md"), [
      "---",
      'title: "Derived workflow"',
      `source_history_id: ${history.id}`,
      "---",
      "",
      "# Workflow",
      "",
    ].join("\n"), "utf8");
    fs.writeFileSync(path.join(recordingDirectory, "events.jsonl"), "{}\n", "utf8");

    const afterDelete = service.deleteHistory(history.id);

    expect(afterDelete.histories).toHaveLength(0);
    expect(afterDelete.workflows).toHaveLength(0);
    expect(fs.existsSync(history.filePath)).toBe(false);
    expect(fs.existsSync(recordingDirectory)).toBe(false);
  });

  // Steps are derived from a segment's own event stream now, so a replayable
  // entry needs the events on disk — a summary alone is no longer enough.
  function captureSegment(root: string, segmentId: string): void {
    const directory = path.join(root, "recordings", "segments", segmentId);
    fs.mkdirSync(directory, { recursive: true });
    fs.writeFileSync(
      path.join(directory, "metadata.json"),
      JSON.stringify({ id: segmentId, startedAt: new Date().toISOString() }),
      "utf8",
    );
    fs.writeFileSync(path.join(directory, "events.jsonl"), [
      JSON.stringify({
        recordType: "human_event", sequence: 1, timestamp: "2026-09-08T03:30:01.000Z",
        eventType: "application_changed",
        application: { name: "Google Chrome", bundleId: "com.google.Chrome" }, details: {},
      }),
      JSON.stringify({
        recordType: "human_event", sequence: 2, timestamp: "2026-09-08T03:30:02.000Z",
        eventType: "mouse_click",
        application: { name: "Google Chrome", bundleId: "com.google.Chrome" },
        details: { button: "left", clickCount: 1, accessibility: { role: "AXButton", title: "银色" } },
      }),
      "",
    ].join("\n"), "utf8");

    const histories = path.join(root, "histories");
    fs.mkdirSync(histories, { recursive: true });
    fs.writeFileSync(path.join(histories, `${segmentId}-10min-summary.md`), [
      "---",
      'title: "人工示范配置 iPhone"',
      "source_type: captured",
      "summary_state: ready",
      "experience_version: 1",
      "status: completed",
      "---",
      "",
      "## Recording summary",
      "",
      "你在 Chrome 里配置了一台 iPhone。",
      "",
    ].join("\n"), "utf8");
  }

  it("derives a gated semantic workflow from the segment's event stream", () => {
    const { service, root } = createService();
    captureSegment(root, "2026-09-08T03-30-00Z");

    const history = service.snapshot().histories[0];
    expect(history.replayPlan?.status).toBe("ready");

    const generated = service.createWorkflow(history.id, "按我刚才示范的步骤配置，完成后停止。");
    const workflow = generated.workflows[0];

    expect(workflow.sourceHistoryId).toBe(history.id);
    expect(workflow.markdown).toContain("generated_from: recorded_operation_experience");
    expect(workflow.markdown).toContain("Use only the Memmy Computer Use MCP tools");
    expect(workflow.markdown).toContain("mcp_memmy_computer_use_get_app_state");
    expect(workflow.markdown).not.toContain("mcp_cua_");
    expect(workflow.markdown).not.toContain("built-in `computer_*`");
    expect(workflow.markdown).toContain("银色");
  });

  it("says the evidence expired rather than that nothing was repeatable", () => {
    const { service, root } = createService();
    captureSegment(root, "2026-09-08T03-30-00Z");
    const history = service.snapshot().histories[0];
    fs.rmSync(path.join(root, "recordings", "segments", "2026-09-08T03-30-00Z"), {
      recursive: true, force: true,
    });

    expect(() => service.createWorkflow(history.id, "再来一次"))
      .toThrow(/passed the retention window/);
  });

  it("keeps a written summary through the live pass instead of overwriting it", () => {
    const { service, root } = createService();
    const segmentId = "2026-09-09T06-10-00Z";
    const directory = path.join(root, "recordings", "segments", segmentId);
    const historyDirectory = path.join(root, "histories");
    fs.mkdirSync(directory, { recursive: true });
    fs.mkdirSync(historyDirectory, { recursive: true });
    const eventsFile = path.join(directory, "events.jsonl");
    const historyFile = path.join(historyDirectory, `${segmentId}-10min-summary.md`);
    fs.writeFileSync(eventsFile, [
      JSON.stringify({
        recordType: "human_history_metadata", schemaVersion: 1, recordingId: segmentId,
        title: "配置 iPhone", createdAt: "2026-09-09T06:10:00.000Z", platform: "macOS",
        display: { width: 1920, height: 1080 },
        captureText: false, captureSearchText: true,
        allowedApplications: [], captureScopeApplications: [],
      }),
      JSON.stringify({
        recordType: "human_event", sequence: 1, timestamp: "2026-09-09T06:10:01.000Z",
        eventType: "application_changed",
        application: { name: "Google Chrome", bundleId: "com.google.Chrome" }, details: {},
      }),
      "",
    ].join("\n"), "utf8");
    const written = [
      "---",
      'title: "配置 iPhone"',
      "source_type: captured",
      "summary_state: ready",
      "experience_version: 1",
      "status: completed",
      "---",
      "",
      "## Memory summary",
      "",
      "你在 Chrome 里配置了一台 iPhone。",
      "",
    ].join("\n");
    fs.writeFileSync(historyFile, written, "utf8");

    // The segment is still open and its events keep growing, which is exactly
    // when the live pass used to rewrite the account back into a placeholder.
    fs.appendFileSync(eventsFile, `${JSON.stringify({
      recordType: "human_event", sequence: 2, timestamp: "2026-09-09T06:10:02.000Z",
      eventType: "mouse_click",
      application: { name: "Google Chrome", bundleId: "com.google.Chrome" },
      details: { button: "left", clickCount: 1 },
    })}\n`, "utf8");
    liveSummaryPass(service, {
      id: segmentId,
      directory,
      eventsFile,
      historyFile,
      metadataFile: path.join(directory, "metadata.json"),
      startedAt: "2026-09-09T06:10:00.000Z",
      child: null,
      output: "",
    });

    expect(fs.readFileSync(historyFile, "utf8")).toBe(written);
    expect(service.snapshot().histories.map((entry) => entry.id)).toContain(`${segmentId}-10min-summary`);
  });

  it("keeps a mechanical rollup off the timeline until it is written", () => {
    const { service, root } = createService();
    const historyDirectory = path.join(root, "histories");
    fs.mkdirSync(historyDirectory, { recursive: true });
    // A rollup reads as "imported" unless source_type knows the word, and an
    // imported entry is exempt from the written gate — which is how a templated
    // body reached the timeline.
    fs.writeFileSync(path.join(historyDirectory, "2026-09-08T06-00-00Z-6h-summary.md"), [
      "---",
      'title: "ClawForce Architecture and Requirements Review"',
      "source_type: rollup",
      "summary_window: 6h",
      "---",
      "",
      "## Memory summary",
      "",
      "本窗口由 9 份 10 分钟摘要汇总而来，覆盖 5 个应用。",
      "",
    ].join("\n"), "utf8");

    expect(service.snapshot().histories).toHaveLength(0);
  });

  it("restores pre-status captured Markdown to the timeline when its L1 is ready", async () => {
    const { service, root } = createService();
    const id = "2026-09-08T11-30-00Z-10min-summary";
    const file = path.join(root, "histories", id + ".md");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const markdown = "---\ntitle: Procurement\nsource_type: captured\n---\n\n## Memory summary\n\nReviewed the procurement request.\n";
    fs.writeFileSync(file, markdown);
    const legacy = service as unknown as {
      memoryEvidence(): Array<{ id: string; content: string; revision: string }>;
      memoryAdapter: import("../../../../src/tools/computer-history/memory-adapter.js").HistoryMemoryAdapter;
    };
    expect(service.snapshot().histories).toHaveLength(0);
    const [source] = legacy.memoryEvidence();
    expect(source).toMatchObject({ id, content: "Reviewed the procurement request." });
    (service as unknown as { applyL1Summaries(items: Map<string, object>): void }).applyL1Summaries(new Map([
      [id, { revision: source.revision, memoryId: "memory-procurement", title: "Procurement decision", text: "Request reviewed." }],
    ]));
    expect((await service.timelineSnapshot()).histories).toMatchObject([{ id, title: "Procurement decision", description: "Request reviewed." }]);
    expect(fs.readFileSync(file, "utf8")).toContain("Reviewed the procurement request.");
    expect(legacy.memoryEvidence()[0]).toEqual(source);
    const edited = fs.readFileSync(file, "utf8").replace("Reviewed the procurement request.", "Modified the procurement request.");
    const stamp = new Date(Date.now() + 1000);
    fs.writeFileSync(file, edited);
    fs.utimesSync(file, stamp, stamp);
    const second = legacy.memoryEvidence()[0];
    expect(second.revision).not.toBe(source.revision);
    fs.writeFileSync(file, edited.replace("Modified", "Recorded"));
    fs.utimesSync(file, stamp, stamp);
    expect(legacy.memoryEvidence()[0].revision > second.revision).toBe(true);
    (service as unknown as { applyL1Summaries(items: Map<string, object>): void }).applyL1Summaries(new Map([
      [id, { revision: second.revision, memoryId: "memory-procurement", title: "Stale title", text: "Stale result" }],
    ]));
    expect(fs.readFileSync(file, "utf8")).not.toContain("Stale result");
    expect((await service.timelineSnapshot()).histories[0]).toMatchObject({ summaryStatus: "pending" });
    await service.shutdown();
  });

  it("publishes an openable first activity preview without clearing the missing-model hint", async () => {
    const { service } = createService();
    type Segment = { id: string; eventsFile: string; historyFile: string };
    const capture = service as unknown as { openSegment(): Segment; segment: Segment | null };
    service.setSummaryModelSource(null);
    const segment = capture.openSegment();
    capture.segment = segment;
    try {
      fs.writeFileSync(segment.eventsFile, JSON.stringify({ recordType: "human_event", eventType: "mouse_click",
        application: { bundleId: "com.apple.Notes", name: "Notes" } }) + "\n");
      const view = await service.timelineSnapshot();
      expect(view.histories[0]?.filePath).toBe(segment.historyFile);
      expect(fs.existsSync(segment.historyFile)).toBe(true);
      expect(view.observation.narrationError).toMatch(/Configure a Memory summary model/u);
    } finally {
      capture.segment = null;
      await service.shutdown();
    }
  });

  it("never replaces a written summary with a placeholder while finalizing", async () => {
    const { service, root } = createService();
    const segmentId = "2026-09-10T02-10-00Z";
    const directory = path.join(root, "recordings", "segments", segmentId);
    const historyDirectory = path.join(root, "histories");
    fs.mkdirSync(directory, { recursive: true });
    fs.mkdirSync(historyDirectory, { recursive: true });
    const eventsFile = path.join(directory, "events.jsonl");
    const historyFile = path.join(historyDirectory, `${segmentId}-10min-summary.md`);
    fs.writeFileSync(eventsFile, [
      JSON.stringify({
        recordType: "human_history_metadata", schemaVersion: 1, recordingId: segmentId,
        title: "A window", createdAt: "2026-09-10T02:10:00.000Z", platform: "macOS",
        display: { width: 1920, height: 1080 },
        captureText: false, captureSearchText: true,
        allowedApplications: [], captureScopeApplications: [],
      }),
      JSON.stringify({
        recordType: "human_event", sequence: 1, timestamp: "2026-09-10T02:10:01.000Z",
        eventType: "application_changed",
        application: { name: "Google Chrome", bundleId: "com.google.Chrome" }, details: {},
      }),
      "",
    ].join("\n"), "utf8");
    const standing = [
      "---",
      'title: "What the model wrote"',
      "source_type: captured",
      "summary_state: ready",
      "---",
      "",
      "你在 Chrome 里做了一件事。",
      "",
    ].join("\n");
    fs.writeFileSync(historyFile, standing, "utf8");

    // The model is unreachable, which is the case that used to lose the entry
    // for good rather than for a few seconds.
    await finalize(service, {
      id: segmentId,
      directory,
      eventsFile,
      historyFile,
      metadataFile: path.join(directory, "metadata.json"),
      startedAt: "2026-09-10T02:10:00.000Z",
      child: null,
      output: "",
    });

    expect(fs.readFileSync(historyFile, "utf8")).toBe(standing);
    expect(service.snapshot().histories.map((entry) => entry.title)).toContain("What the model wrote");
    // Keep the replacement evidence for retry while the standing account stays visible.
    expect(fs.existsSync(`${historyFile}.staging`)).toBe(true);
  });

  it("dates a summary by the window it covers, not by when it was last written", () => {
    const { service, root } = createService();
    const historyDirectory = path.join(root, "histories");
    fs.mkdirSync(historyDirectory, { recursive: true });
    const write = (name: string, title: string) => {
      fs.writeFileSync(path.join(historyDirectory, name), [
        "---",
        `title: ${JSON.stringify(title)}`,
        "source_type: captured",
        "summary_state: ready",
        "---",
        "",
        "body",
        "",
      ].join("\n"), "utf8");
    };
    // Written newest-first on disk, so mtime order is the reverse of the truth.
    write("2026-09-10T02-20-00Z-10min-summary.md", "The later window");
    write("2026-09-10T02-10-00Z-10min-summary.md", "The earlier window");

    const histories = service.snapshot().histories;

    // A summary is rewritten every time the model catches up with it, so its
    // file says when that happened, never when the activity did.
    expect(histories.map((entry) => entry.createdAt)).toEqual([
      "2026-09-10T02:20:00.000Z",
      "2026-09-10T02:10:00.000Z",
    ]);
    expect(histories.map((entry) => entry.title)).toEqual(["The later window", "The earlier window"]);
  });

  it("prepares local replacements without discarding an old account whose source coverage is unknown", () => {
    const { service, root } = createService();
    const historyDirectory = path.join(root, "histories");
    fs.mkdirSync(historyDirectory, { recursive: true });
    const idOf = (at: Date) => `${at.toISOString().slice(0, 19).replace(/:/g, "-")}Z`;
    // A morning segment, and a rollup starting two hours off the local grid —
    // the shape the epoch-aligned windows had in UTC+8.
    const segment = new Date(2026, 8, 11, 9, 10);
    const misaligned = new Date(2026, 8, 11, 2);
    fs.writeFileSync(path.join(historyDirectory, `${idOf(segment)}-10min-summary.md`), [
      "---",
      'title: "A morning window"',
      "source_type: captured",
      "summary_state: ready",
      "status: completed",
      "---",
      "",
      "body",
      "",
    ].join("\n"), "utf8");
    fs.writeFileSync(path.join(historyDirectory, `${idOf(misaligned)}-6h-summary.md`), [
      "---",
      'title: "Two mornings"',
      "source_type: rollup",
      "summary_state: ready",
      "---",
      "",
      "body",
      "",
    ].join("\n"), "utf8");

    expect(service.realignRollups()).toBe(0);

    const rollups = fs.readdirSync(historyDirectory).filter((name) => name.endsWith("-6h-summary.md"));
    expect(rollups).toEqual([
      `${idOf(misaligned)}-6h-summary.md`,
      `${idOf(new Date(2026, 8, 11, 6))}-6h-summary.md`,
    ].sort());
    // The old account is retained, but preparing again does not churn.
    expect(service.realignRollups()).toBe(0);
  });

  it("deletes a six-hour summary without touching the segment that shares its start", () => {
    const { service, root } = createService();
    // A rollup is named for its window start, which is also the id of the
    // first segment in that window.
    const id = "2026-09-09T16-00-00Z";
    const segment = path.join(root, "recordings", "segments", id);
    fs.mkdirSync(segment, { recursive: true });
    fs.writeFileSync(path.join(segment, "events.jsonl"), "{}\n", "utf8");
    const historyDirectory = path.join(root, "histories");
    fs.mkdirSync(historyDirectory, { recursive: true });
    const ready = (title: string, type: string) => ["---", `title: "${title}"`, `source_type: ${type}`, "summary_state: ready", "---", "", "body", ""].join("\n");
    fs.writeFileSync(path.join(historyDirectory, `${id}-10min-summary.md`), ready("First window", "captured"));
    fs.writeFileSync(path.join(historyDirectory, `${id}-6h-summary.md`), ready("Whole window", "rollup"));

    expect(() => service.pinSegment(`${id}-6h-summary`, true)).toThrow(/only a ten-minute entry/);
    expect(fs.existsSync(path.join(segment, ".pinned"))).toBe(false);

    service.deleteHistory(`${id}-6h-summary`);

    expect(fs.existsSync(segment)).toBe(true);
    expect(service.snapshot().histories.map((entry) => entry.title)).toEqual(["First window"]);
  });

  it("writes no summary for a window in which nothing was observed", async () => {
    const { service, root } = createService();
    const segmentId = "2026-09-11T17-00-00Z";
    const directory = path.join(root, "recordings", "segments", segmentId);
    fs.mkdirSync(directory, { recursive: true });
    const historyFile = path.join(root, "histories", `${segmentId}-10min-summary.md`);
    const eventsFile = path.join(directory, "events.jsonl");
    // What a locked Mac leaves behind: a segment that opened, and nothing else.
    fs.writeFileSync(eventsFile, [
      JSON.stringify({ recordType: "human_history_metadata", schemaVersion: 1, recordingId: segmentId, title: "t",
        createdAt: "2026-09-11T17:00:00.000Z", platform: "macOS", display: { width: 1, height: 1 },
        captureText: false, captureSearchText: true, allowedApplications: [], captureScopeApplications: [] }),
      JSON.stringify({ recordType: "human_event", sequence: 1, timestamp: "2026-09-11T17:00:01.000Z",
        eventType: "recording_started", application: {}, details: {} }),
      "",
    ].join("\n"), "utf8");

    await finalize(service, {
      id: segmentId, directory, eventsFile, historyFile,
      metadataFile: path.join(directory, "metadata.json"),
      startedAt: "2026-09-11T17:00:00.000Z", child: null, output: "",
    });

    expect(fs.existsSync(historyFile)).toBe(false);
  });

  it("sends the client every summary without its body, and notices a changed file", () => {
    const { service, root } = createService();
    const historyDirectory = path.join(root, "histories");
    fs.mkdirSync(historyDirectory, { recursive: true });
    const file = path.join(historyDirectory, "2026-09-11T02-10-00Z-10min-summary.md");
    const write = (title: string) => fs.writeFileSync(file, ["---", `title: "${title}"`, "source_type: captured",
      "summary_state: ready", "---", "", "a long body the timeline never renders", ""].join("\n"), "utf8");
    write("Before");
    expect(service.snapshot().histories[0].title).toBe("Before");

    const client = clientSnapshot(service.snapshot());
    expect(client.histories[0]).not.toHaveProperty("markdown");
    expect(client.histories[0].title).toBe("Before");

    // Parses are reused between polls, but a rewritten summary must show.
    write("After, rewritten by the model");
    expect(service.snapshot().histories[0].title).toBe("After, rewritten by the model");
  });

  it("finds relevant History whether or not its raw events still exist", () => {
    const { service, root } = createService();
    const historyDirectory = path.join(root, "histories");
    fs.mkdirSync(historyDirectory, { recursive: true });
    fs.writeFileSync(path.join(historyDirectory, "recorded-notes.md"), [
      "---",
      'title: "在备忘录里记录会议纪要"',
      "source_type: captured",
      "summary_state: ready",
      "experience_version: 1",
      "status: completed",
      "---",
      "",
      "## Recording summary",
      "",
      "你在备忘录里记录了会议纪要。",
      "",
    ].join("\n"), "utf8");
    service.importMarkdown({
      title: "配置一台 iPhone",
      markdown: "# Timeline\n\n在 Apple 官网选好了 iPhone 的颜色和容量。",
    });

    const matches = service.searchHistories("接着帮我把那台 iPhone 配好", 2);

    expect(matches[0].history.title).toBe("配置一台 iPhone");
    expect(matches[0].matchedTerms).toContain("iphone");
    // This entry has no segment on disk, so it cannot be replayed — but asking
    // what happened must still find it.
    const notes = matches.find((match) => match.history.title === "在备忘录里记录会议纪要");
    expect(notes).toBeDefined();
    expect(notes!.history.replayPlan?.status).toBe("not_replayable");
  });
});

/** Closes a segment the way rotation and stopping both do. */
function finalize(service: ComputerHistoryDemoService, segment: unknown): Promise<void> {
  return (service as unknown as { finalizeSegment(state: unknown): Promise<void> }).finalizeSegment(segment);
}

/**
 * Runs one tick of the live summary pass. It is private because nothing outside
 * the timer drives it, but the invariant it now upholds — that a written
 * summary survives the tick — is worth holding onto.
 */
function liveSummaryPass(service: ComputerHistoryDemoService, segment: unknown): void {
  (service as unknown as { writeLiveSummary(state: unknown): void }).writeLiveSummary(segment);
}

function createService(): { service: ComputerHistoryDemoService; root: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "memmy-computer-history-test-"));
  temporaryDirectories.push(root);
  return {
    root,
    service: new ComputerHistoryDemoService({
      historyDirectory: path.join(root, "histories"),
      recordingDirectory: path.join(root, "recordings"),
      workflowDirectory: path.join(root, "workflows"),
    }),
  };
}
