import { mkdtempSync, rmSync, writeFileSync, appendFileSync, symlinkSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createMemoryHttpServer } from "../src/server/http.js";
import { DesktopProjectMemory } from "../src/server/project-memory.js";
import { createMemoryServiceFixture } from "./fixtures/memory-service-fixture.js";
import { MemoryDb } from "../src/storage/db.js";
import { CodexStopQueue, type CodexRequest } from "../src/agent-source/codex-stop-queue.js";
import { readCodexSourceTurn } from "@memmy/agent-source-core";

const event = (type: string, payload: object) =>
  JSON.stringify({ type, timestamp: "2099-01-01T08:30:00Z", payload }) + "\n";
const header = event("session_meta", { id: "conversation", cwd: "/work" });
const body = (turn_id: string) =>
  event("event_msg", { type: "task_started", turn_id }) +
  event("response_item", { type: "message", role: "user", content: [{ text: "问题 " + turn_id }] }) +
  event("response_item", { type: "custom_tool_call", call_id: "a", name: "read", input: { path: "parser.ts" } }) +
  event("response_item", { type: "custom_tool_call_output", call_id: "a", output: "source" }) +
  event("response_item", { type: "message", role: "assistant", content: [{ text: "Antwort " + turn_id }] });
const end = (turn_id: string) => event("event_msg", { type: "task_complete", turn_id });
const png = "data:image/png;base64,iVBORw0KGgo" + "a".repeat(1025);
const jpeg = "data:image/jpeg;base64,/9j/AAAA";
const imageTurn = (turn_id: string, content: object[], kinds: string[]) =>
  event("event_msg", { type: "task_started", turn_id }) +
  event("response_item", {
    type: "message", role: "user", content,
    internal_chat_message_metadata_passthrough: { content_item_kinds: kinds },
  }) +
  event("response_item", { type: "message", role: "assistant", content: [{ text: "Done" }] }) +
  end(turn_id);
describe("Codex async writeback", () => {
  let root: string, path: string, db: MemoryDb, queue: CodexStopQueue;
  const local = vi.fn(async (_request: CodexRequest) => ({ rawTurnId: "stored" }));
  const project = vi.fn(async (_job: { request: CodexRequest }) => true);
  const make = () => new CodexStopQueue(db.db, { sessionsRoot: join(root, "sessions"), local, project });
  const enqueue = (turnId: string, transcriptPath = path, status = "succeeded") =>
    queue.enqueue({
      turnId,
      transcriptPath,
      status,
      conversationId: "conversation",
      sessionId: "session",
      recallTurnId: turnId,
    });
  const state = () => db.db.prepare("SELECT state FROM codex_stop_jobs ORDER BY rowid DESC").pluck().get();
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "codex-writes-"));
    mkdirSync(join(root, "sessions"));
    path = join(root, "sessions", "sample.jsonl");
    db = new MemoryDb({ path: join(root, "memory.sqlite") });
    queue = make();
    local.mockClear();
    project.mockClear();
  });
  afterEach(async () => {
    await queue.dispose();
    db.close();
    rmSync(root, { recursive: true, force: true });
  });
  it("waits for a complete line, restarts and reads the next turn with scanner-equivalent line numbers", async () => {
    const partial = header + body("one") + end("one").slice(0, -8);
    writeFileSync(path, partial);
    await enqueue("one");
    await vi.waitFor(() =>
      expect(db.db.prepare("SELECT attempts FROM codex_stop_jobs").pluck().get()).toBeGreaterThan(0),
    );
    expect(local).not.toHaveBeenCalled();
    await queue.dispose();
    db.close();
    db = new MemoryDb({ path: join(root, "memory.sqlite") });
    appendFileSync(path, end("one").slice(-8));
    queue = make();
    queue.start();
    await vi.waitFor(() => expect(state()).toBe("done"));
    expect((await enqueue("one")).status).toBe("existing");
    appendFileSync(path, body("two") + end("two"));
    await enqueue("two");
    await vi.waitFor(() => expect(state()).toBe("done"));
    expect(local).toHaveBeenCalledTimes(2);
    expect(project).toHaveBeenCalledTimes(2);
    const scanned = (await readCodexSourceTurn(path, { turnId: "two" })).turn!;
    const req = local.mock.calls[1]![0];
    expect(req.sourceTurn.sequence).toBe(scanned.sequence);
    expect(req.query).toBe("问题 two");
    expect(req.toolCalls).toEqual(scanned.toolCalls);
    expect(req.toolResults).toEqual(scanned.toolResults);
    expect(req.workspacePath).toBe("/work");
    expect(
      JSON.parse(db.db.prepare("SELECT position FROM codex_rollout_cursors").pluck().get() as string).offset,
    ).toBe(Buffer.byteLength(header + body("one") + end("one") + body("two") + end("two")));
    writeFileSync(path, header + body("new") + end("new"));
    await enqueue("new");
    await vi.waitFor(() => expect(state()).toBe("done"));
    expect(local.mock.calls.at(-1)?.[0].query).toBe("问题 new");
  });
  it("captures an out-of-order notification without rewinding the next scan", async () => {
    const transcript = header + body("one") + end("one") + body("two") + end("two");
    writeFileSync(path, transcript);
    for (const turnId of ["two", "one"]) {
      await enqueue(turnId);
      await vi.waitFor(() => expect(state()).toBe("done"));
    }
    expect(local.mock.calls.map(([request]) => request.sourceTurn.turnId)).toEqual(["two", "one"]);
    const checkpoint = db.db.prepare("SELECT position FROM codex_rollout_cursors").pluck().get() as string;
    expect(JSON.parse(checkpoint).offset).toBe(Buffer.byteLength(transcript));
  });
  it("only retries the outstanding project delivery after local storage", async () => {
    writeFileSync(path, header + body("a") + end("a"));
    project.mockResolvedValueOnce(false);
    await enqueue("a");
    await vi.waitFor(() => expect(state()).toBe("done"));
    expect(local).toHaveBeenCalledTimes(1);
    expect(project).toHaveBeenCalledTimes(2);
    expect(db.db.prepare("SELECT project FROM codex_stop_jobs").pluck().get()).toBeNull();
  });
  it.each([
    { name: "attachment", content: [{ text: "Compare" }, { type: "input_image", image_url: png }],
      kinds: ["user.text", "user.image"], query: "Compare\n[image 1]" },
    { name: "inline", content: [{ text: "See " + png }], kinds: ["user.text"], query: "See [image 1]" },
    { name: "only", content: [{ type: "input_image", image_url: png }], kinds: ["user.image"], query: "[image 1]" },
  ])("delivers the $name image only to project memory and keeps the scan's text identity", async ({ content, kinds, query }) => {
    writeFileSync(path, header + imageTurn("one", content, kinds));
    await queue.enqueue({ conversationId: "conversation", turnId: "one", sessionId: "session",
      transcriptPath: path, status: "succeeded", projectImagesEnabled: true });
    await vi.waitFor(() => expect(state()).toBe("done"));
    const scan = (await readCodexSourceTurn(path, { turnId: "one" })).turn!;
    expect(scan.query).toBe(query);
    expect(scan.projectImages).toBeUndefined();
    expect(local.mock.calls[0]![0].query).toBe(query);
    expect(JSON.stringify(local.mock.calls)).not.toContain("base64");
    expect(project.mock.calls[0]![0].request).toMatchObject({ query, projectImages: [png] });
  });
  it("keeps image order through project retries and excludes injected images and subsequent unbound turns", async () => {
    const content = [
      { type: "input_image", image_url: "data:image/gif;base64,R0lGODlhAQABAAAA" },
      { type: "input_text", text: "Check " + png.slice(png.indexOf(",") + 1) },
      { type: "input_image", image_url: jpeg },
      { type: "input_image", image_url: png },
    ];
    const kinds = ["plugins.recommendations", "user.text", "user.image", "user.image"];
    writeFileSync(path, header + imageTurn("one", content, kinds) + imageTurn("two", content, kinds));
    project.mockResolvedValueOnce(false);
    await queue.enqueue({ conversationId: "conversation", turnId: "one", sessionId: "session",
      transcriptPath: path, status: "succeeded", projectImagesEnabled: true });
    await vi.waitFor(() => expect(state()).toBe("done"));
    expect(local).toHaveBeenCalledTimes(1);
    expect(project).toHaveBeenCalledTimes(2);
    for (const [job] of project.mock.calls) {
      expect(job.request.projectImages).toEqual([png, jpeg]);
      expect(job.request.query).toBe("Check [image 1]\n[image 2]\n[image 1]");
    }
    await enqueue("two");
    await vi.waitFor(() => expect(state()).toBe("done"));
    expect(project.mock.calls[2]![0].request.projectImages).toBeUndefined();
    expect(JSON.stringify(local.mock.calls)).not.toContain("base64");
    expect(db.db.prepare("SELECT count(*) FROM codex_stop_jobs WHERE project IS NOT NULL").pluck().get()).toBe(0);
  });
  it("rejects a symlink escape and does not write cancelled or mismatched turns", async () => {
    const outside = join(root, "outside.jsonl");
    writeFileSync(outside, header + body("a") + end("a"));
    symlinkSync(outside, path);
    await expect(enqueue("a")).rejects.toMatchObject({ code: "forbidden" });
    rmSync(path);
    writeFileSync(path, header + body("a") + event("event_msg", { type: "turn_aborted", turn_id: "a" }));
    await enqueue("a");
    await vi.waitFor(() => expect(state()).toBe("turn_cancelled"));
    writeFileSync(path, header.replace("conversation", "other") + body("b") + end("b"));
    await enqueue("b");
    await vi.waitFor(() => expect(state()).toBe("identity_conflict"));
    expect(local).not.toHaveBeenCalled();
  });
});

describe("Codex Stop HTTP handoff", () => {
  const { createTestService, cleanup } = createMemoryServiceFixture();
  afterEach(cleanup);

  it("accepts one local notification before task_complete, then persists once and clears the queue with memory", async () => {
    const { service, db, root } = createTestService();
    const { sessionId } = service.openSession({
      namespace: { source: "codex", profileId: "default", sessionKey: "conversation" },
      meta: { conversationId: "conversation" },
    });
    const projectMemory = new DesktopProjectMemory();
    const capture = vi.spyOn(projectMemory, "call").mockResolvedValue({ submissions: [{}] });
    const server = createMemoryHttpServer({
      service,
      projectMemory,
      codexSessionsDirectory: root,
      startAgentSourceAutomation: false,
      apiKey: "local-unit-test",
      auth: { mode: "local", allowAnonymous: true },
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw Error("no test port");
    const transcriptPath = join(root, "delayed.jsonl");
    const turn = imageTurn("later", [{ text: "问题 " + png }, { type: "input_image", image_url: png }],
      ["user.text", "user.image"]);
    writeFileSync(transcriptPath, header + turn.slice(0, -end("later").length));
    const submit = (token: boolean) =>
      fetch(`http://127.0.0.1:${address.port}/api/v1/source-turns/codex-stop`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...(token ? { Authorization: "Bearer local-unit-test" } : {}),
        },
        body: JSON.stringify({
          transcriptPath,
          sessionId,
          conversationId: "conversation",
          turnId: "later",
          status: "succeeded",
          recallTurnId: "recall",
          projectImagesEnabled: true,
        }),
      });
    const count = (name: string) =>
      db.db
        .prepare("SELECT COUNT(*) FROM " + name)
        .pluck()
        .get();
    try {
      expect((await submit(false)).status).toBe(401);
      expect(await (await submit(true)).json()).toEqual({ status: "queued" });
      expect(count("raw_turns")).toBe(0);
      expect(capture).not.toHaveBeenCalled();
      appendFileSync(transcriptPath, end("later"));
      await vi.waitFor(() => expect(capture).toHaveBeenCalledTimes(1), { timeout: 4000 });
      expect(capture).toHaveBeenCalledWith(
        "add",
        expect.objectContaining({
          conversation_id: sessionId,
          turn_id: "recall",
          submission_id: "later",
          messages: [
            expect.objectContaining({ role: "user", content: [
              { type: "text", text: "问题 [image 1]\n[image 1]" },
              { type: "image_url", image_url: { url: png } },
            ] }),
            expect.objectContaining({ role: "assistant", content: "Done" }),
          ],
        }),
      );
      expect(db.db.prepare("SELECT user_text FROM raw_turns").pluck().get()).toBe("问题 [image 1]\n[image 1]");
      expect(JSON.stringify(db.db.prepare("SELECT * FROM raw_turns").all())).not.toContain("base64");
      expect(await (await submit(true)).json()).toEqual({ status: "existing" });
      expect(count("raw_turns")).toBe(1);
      expect(count("codex_rollout_cursors")).toBe(1);
      expect(count("codex_stop_jobs")).toBe(1);
      service.clearAllData();
      expect(count("codex_rollout_cursors")).toBe(0);
      expect(count("codex_stop_jobs")).toBe(0);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
