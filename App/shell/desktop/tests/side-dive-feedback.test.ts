import { employeeChat } from "./managed-model-fixture.js";
import { describe, expect, it } from "vitest";
import { type View } from "../src/main/side-dive/contract.js";
import { beforeInput } from "../src/main/side-dive/context.js";
import { commandResults, confirmed, feedbackHistory } from "../src/main/side-dive/feedback.js";
import { commandStream, parsePlan, type Connect } from "../src/main/side-dive/model-protocol.js";

function picture(app: string, window: number, title: string, displayTime: number): View {
  return {
    app,
    window,
    pid: 412367,
    observation: "internal-observation-token",
    rect: [0, 0, 500, 250],
    imageSize: [500, 250],
    text: "Observation ID=internal-observation-token\n1 button " + title,
    elements: { "1": [0, 0, 90, 30] },
    controls: { "1": { title, role: "AXButton", press: true, disabled: false } },
    frame: {
      pid: 412367,
      window,
      rect: [0, 0, 500, 250],
      time: 17,
      capturedAt: 16,
      displayTime,
      captureTime: 1927000000428,
    },
  };
}
const submissionID = "one-request";
const first = picture("Gallery", 42, "Increase", 11);
const second = picture("Details", 73, "Edit", 12);
const preceding = beforeInput(first, submissionID);
const another = beforeInput(second, submissionID);
const click = { op: "click", index: "1" } as const;
const sent = { dispatch: "sent" } as const;
describe("private dispatch provenance", () => {
  it("reports seconds at the first OS request, separately from the picture and preflight", () => {
    const stamp = { startUs: 17_005_000, issuedUs: 17_023_046, source: "ax_request" as const };
    const entry = confirmed(0, click, first, 17, sent, "one", ["one", "two"], preceding, click, stamp);
    expect(entry).toMatchObject({ nativeStartedUs: 17_005_000, timestamp: 17_023_046, timestampSource: "ax_request" });
    expect(commandResults([entry])?.results).toEqual(["one", "two"].map(command_id =>
      ({ command_id, timestamp: 17.023046, status: "succeeded" })));
    const wire = JSON.stringify(feedbackHistory([entry], submissionID, preceding, false));
    expect(wire).not.toMatch(/timestampSource|nativeStartedUs|ax_request/);
  });
  it("distinguishes missing, stale and native-start fallback times", () => {
    const stamp = { startUs: 17_005_000, issuedUs: 17_005_000, source: "native_start" as const };
    expect(confirmed(0, click, first, 17, sent, "one", undefined, preceding, click, stamp))
      .toMatchObject({ timestamp: 17_005_000, timestampSource: "native_start" });
    for (const sample of [undefined, stamp]) {
      const entry = confirmed(0, click, first, 18.5, sent, "one", undefined, preceding, click, sample);
      expect(entry).toMatchObject({ timestamp: 18_500_000, timestampSource: "preflight_sample" });
      expect(entry.nativeStartedUs).toBeUndefined();
    }
    expect(() => confirmed(0, click, first, 17, { dispatch: "uncertain" }, "one", undefined, preceding, click, stamp)).toThrow();
  });
});
const a = confirmed(0, click, first, 11.1, sent, "one", undefined, preceding);
const b = confirmed(1, click, first, 11.2, sent, "two", undefined, preceding);
const c = confirmed(
  2,
  { op: "set", index: "1", value: "private-value" },
  second,
  12.3,
  sent,
  "three",
  undefined,
  another,
);

const done = JSON.stringify({ op: "done", text: "Complete" });
function records(connect: Connect) {
  return commandStream({ connect, signal: new AbortController().signal, fast: true,
    messages: () => [{ role: "user", content: "Test" }],
    parse: record => ({ plan: parsePlan(record), end: false }) });
}

describe("command feedback by submission and source window", () => {
  it.each([false, true])("uses the completion ID outside the model text for compact records (stream = %s)", async (stream) => {
    const plan = records(employeeChat(async () => {
        if (!stream) return Response.json({ id: "turn-1", choices: [{ message: { content: done } }] });
        const data = [done.slice(0, 4), done.slice(4)]
          .map((content) => "data: " + JSON.stringify({ id: "turn-1", choices: [{ delta: { content } }] }) + "\n\n")
          .join("") + "data: [DONE]\n\n";
        return new Response(data, { headers: { "Content-Type": "text/event-stream" } });
    }));
    const results = [];
    for await (const value of plan) results.push(value);
    expect(results).toHaveLength(1);
    expect(results[0]).toMatchObject({ responseID: "turn-1", plan: { steps: [{ op: "done" }] } });
    expect(results[0]).not.toHaveProperty("commandID");
  });
  it("will not accept a switch of completion ID midway through input or retry after dispatch", async () => {
    let opened = 0;
    const plan = records(employeeChat(async () => {
        opened++;
        const data = ["one", "two"]
          .map((id) => "data: " + JSON.stringify({ id, choices: [{ delta: { content: JSON.stringify(click) } }] }) + "\n\n")
          .join("");
        return new Response(data, { headers: { "Content-Type": "text/event-stream" } });
    }));
    const stream = plan;
    expect(await stream.next()).toMatchObject({ value: { responseID: "one", plan: { steps: [click] } } });
    await expect(stream.next()).rejects.toMatchObject({ reason: "format" });
    expect(opened).toBe(1);
  });
  it("keeps ordered batches and successive presses apart while retaining only the latest source tree", () => {
    const history = feedbackHistory([a,b,c], submissionID, another, false);
    const body = JSON.stringify(history);
    for (const value of ["private-value", "internal-observation-token", "412367", "1 button Increase"])
      expect(body).not.toContain(value);
    expect(history.map(e => (e as { kind: string }).kind)).toEqual([
      "observation",
      "command",
      "command",
      "command_result",
      "observation",
      "command",
      "command_result",
    ]);
    expect(history[0]).toMatchObject({ app: first.app, window: 42, displayTime: 11 });
    expect(history[0]).toHaveProperty("tree", undefined);
    expect(history[3]).toMatchObject({
      submission_id: submissionID,
      app: first.app,
      window: 42,
      displayTime: 11,
      results: [
        { command_id: "one", timestamp: 11.1 },
        { command_id: "two", timestamp: 11.2 },
      ],
      actions: [
        { command: click, control: "Increase" },
        { command: click, control: "Increase" },
      ],
      recentCommands: { lastID: 1 },
    });
    expect(history[4]).toMatchObject({ app: second.app, window: 73, tree: "1 button Edit", displayTime: 12 });
    expect(history[6]).toMatchObject({
      submission_id: submissionID,
      app: second.app,
      window: 73,
      displayTime: 12,
      results: [{ command_id: "three", timestamp: 12.3 }],
      recentCommands: { lastID: 2 },
    });
  });

  it.each([false, true])("keeps verified edits in order across a later click, retained=%s", async retained => {
    const edit = { ...c, receipt: { ...sent, text_effect: "matched" }, editReadback: "matched" as const };
    const apply = confirmed(3, click, second, 12.6, sent, "four", undefined, another);
    const history = feedbackHistory([edit, apply], submissionID, another, retained);
    const receipt = history.at(-1) as { actions: Record<string, unknown>[] };
    expect(receipt.actions).toHaveLength(2);
    expect(receipt.actions[0]).toMatchObject({ command_id: "three", editor_readback: "matched_after_write" });
    expect(receipt.actions[1]).not.toHaveProperty("editor_readback");
    expect(JSON.stringify(history)).not.toMatch(/internal-observation-token|private-value|text_effect|editReadback/);
    expect(commandResults([edit, apply])?.results.map(x => x.command_id)).toEqual(["three", "four"]);
  });

  it("never promotes a receipt alone, a stale source, or a transfer into evidence of an edit", () => {
    const edit = { ...c, receipt: { ...sent, text_effect: "matched" }, editReadback: "matched" as const };
    const list = [
      { ...edit, editReadback: undefined }, { ...edit, receipt: sent },
      { ...edit, receipt: { ...edit.receipt, no_replay: true } },
      { ...edit, source: undefined }, { ...edit, window: 501 }, { ...edit, app: "another.app" },
      { ...edit, source: { ...edit.source!, submissionID: "earlier" } }, { ...edit, command: click },
    ];
    for (const input of list)
      expect(JSON.stringify(feedbackHistory([input], submissionID, another, false))).not.toContain("editor_readback");
    expect(JSON.stringify(feedbackHistory([edit], submissionID, another, false, true))).not.toContain("editor_readback");
  });

  it("separates observations on a stationary window and skips stale evidence after a window switch", () => {
    const next = beforeInput(first, submissionID);
    const d = confirmed(3, click, first, 11.8, sent, "up", ["down", "up"], next);
    const history = feedbackHistory([a, d], submissionID, next, false);
    expect(history).toHaveLength(6);
    expect(history[0]).toMatchObject({ app: first.app, window: first.window, tree: undefined });
    expect(history[3]).toMatchObject({ app: first.app, window: first.window, tree: "1 button Increase" });
    expect(history[5]).toMatchObject({
      results: [{ command_id: "down" }, { command_id: "up" }],
      actions: [{ command_id: "up", command_ids: ["down", "up"] }],
    });
    const switched = confirmed(4, click, { ...first, window: 300 }, 14, sent, "other", undefined, next);
    const stale = feedbackHistory([switched], submissionID, next, false);
    expect(stale[0]).toMatchObject({ app: first.app, window: 300, tree: undefined, displayTime: undefined });
  });

  it("retains the requested index and the actual control label after native rebinding", () => {
    const rebound = { ...first, controls: { "8": first.controls!["1"] } };
    const e = confirmed(
      3,
      { op: "click", index: "8" },
      rebound,
      11.5,
      sent,
      undefined,
      undefined,
      preceding,
      click,
    );
    expect(e.command).toEqual(click);
    expect(e.control).toBe("Increase");
    expect(e.wireID).toBeUndefined();
    expect(e.source).toBe(a.source);
    expect(e.source).not.toHaveProperty("tree");
    expect(a.wireID).toBe("one");
    expect(beforeInput({ ...first, frame: { ...first.frame!, displayTime: undefined } }).displayTime).toBe(
      16,
    );
  });

  it("exposes only receipts of the current submission and keeps full and compact history consistent", () => {
    for (const compact of [false, true]) {
      const first = feedbackHistory([a,b], submissionID, preceding, compact);
      expect(first.at(-1)).toMatchObject({ submission_id: submissionID, results: [
        { command_id: "one", status: "succeeded", timestamp: 11.1 },
        { command_id: "two", status: "succeeded", timestamp: 11.2 },
      ] });
      expect(feedbackHistory([a,b], "other-request", preceding, compact)).toEqual([]);
    }
  });
});
