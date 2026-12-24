import { setImmediate } from "node:timers/promises";
import { describe, expect, it } from "vitest";
import { defaults } from "../src/main/side-dive/contract.js";
import { samePointerContact } from "../src/main/side-dive/desktop-picture.js";
import type { DesktopObservation } from "../src/main/side-dive/desktop-vision.js";
import type { Request } from "../src/main/side-dive/model-protocol.js";
import { dialoguePage, dialogueWindow, displayContext, observationIDs, priorDialogue, series, type HistoryPage } from "../src/main/side-dive/display-context.js";
import { DisplayJournal, liveLabels, observedChanges, textBoxes } from "../src/main/side-dive/display-journal.js";
import { readingEvidence } from "../src/main/side-dive/display-evidence.js";
import { decodeDisplayBatch } from "../src/main/side-dive/display-batch.js";
import { decodeDisplayCommand, displayMessages, observedTargetPresent } from "../src/main/side-dive/display-command.js";
import type { VisibleLine } from "../src/main/side-dive/watch.js";

const line = (text: string, y = 0.1, x = 0.1): VisibleLine => ({ text, box: [x, y, 0.12, 0.04] });
function frame(n: number, lines: VisibleLine[], changes: Partial<DesktopObservation> = {}): DesktopObservation {
  const layout = {
    activeDisplayID: 1, cursorDisplayID: 1, generation: 1, revision: n, captureTime: n * 80, size: [600, 400] as const,
    displays: [{ displayID: 1, available: true, role: "main" as const,
      bounds: [0, 0, 600, 400] as const, imageRect: [0, 0, 600, 400] as const }],
  };
  return { current: () => true, currentLayout: () => layout, image: String(n).padStart(16, "0"),
    layout, readVisible: async () => lines, ...changes };
}
function request(extra: Partial<Request> = {}): Request {
  return { desktop: frame(1000, []), instruction: "Continue", en: true, guideOnly: false, preferences: defaults,
    submissionID: "current", taskID: 34, conversation: [], displayHistory: [], ...extra };
}
function data(r: Request, continuing = false) {
  const messages = displayMessages(r, "Read", false, undefined, true, false, continuing);
  const parts = messages[1].content;
  if (!Array.isArray(parts) || !("text" in parts[0])) throw Error("Missing structured context");
  return JSON.parse(parts[0].text);
}
describe("resident desktop context", () => {
  it("compares independent raster positions on the same logical desktop without crossing a control edge", () => {
    const before = frame(1, []), now = frame(2, []);
    before.layout = { ...before.layout, displays: [{ ...before.layout.displays[0], bounds: [-300, -200, 300, 200] }] };
    now.layout = { ...now.layout, displays: before.layout.displays, cursorPosition: [-200, -100] };
    expect(samePointerContact(before, now, [200, 200], [204, 200])).toBe(true);
    expect(samePointerContact(before, now, [200, 200], [205, 200])).toBe(false);
    expect(samePointerContact(before, now, [196, 200], [204, 200])).toBe(false);
    const adjacent: DesktopObservation = { ...now, controlHints: [["button", 202, 200, 4, 10]] };
    expect(samePointerContact(before, adjacent, [200, 200], [204, 200])).toBe(false);
    expect(samePointerContact(adjacent, now, [200, 200], [204, 200])).toBe(false);
    expect(samePointerContact(before, { ...now, layout: { ...now.layout, generation: 9 } }, [200, 200], [201, 200])).toBe(false);
    expect(samePointerContact(before, { ...now, layout: { ...now.layout, cursorDisplayID: 2 } }, [200, 200], [201, 200])).toBe(false);
  });
  it.each(["unique", "overlap", "editor", "other display", "unknown"] as const)(
    "records observed pointer evidence independently of the original move, %s", async mode => {
      const journal = new DisplayJournal();
      const { current } = journal.beginTask("Point there", "current", 34);
      const first = frame(1, []);
      journal.observe(current, first);
      journal.sent(current, { command: { op: "move", x: 492, y: 370 }, receipt: 1, result: "sent", displayID: 1 });
      const view = frame(2, [line("Shown"), line("Elsewhere", 0.5)], {
        layout: { ...first.layout, cursorPosition: mode === "unknown" ? undefined : [96, 48],
          cursorDisplayID: mode === "other display" ? 2 : 1 },
        controlHints: mode === "overlap" ? [["button", 96, 48, 100, 40], ["toggle", 96, 48, 88, 36]]
          : [[mode === "editor" ? "editor" : "button", 96, 48, 100, 40]],
      });
      journal.observe(current, view);
      await setImmediate();
      const pointer = current.delivered[0].pointerAfter;
      if (mode === "unknown" || mode === "other display") expect(pointer).toBeUndefined();
      else {
        expect(pointer).toMatchObject({ display: 1, leftPercent: 16, topPercent: 12 });
        expect(pointer?.visible).toEqual(mode === "unique" ? ["Shown"] : undefined);
        expect(pointer?.withinPercent).toEqual(mode === "overlap" ? undefined : [50, 50]);
      }
      expect(current.delivered[0].after).toBe(2);
      expect(current.delivered[0].targetLabel).toBeUndefined();
    });

  it("preserves the first, latest and pageable middle readings across connection changes", async () => {
    const journal = new DisplayJournal();
    const { current } = journal.beginTask("Copy the selected heading", "current", 34);
    for (let n = 1; n <= 71; ++n) {
      const words = n === 28 ? "Evidence Ω-91" : "Record " + n;
      journal.observe(current, frame(n, Array.from({ length: 18 }, (_, k) =>
        line(words + "/" + k + " information".repeat(8), k / 20))), "observe");
    }
    await setImmediate();
    const r = request({ displayObservations: current, displayReadings: journal.readings() });
    const fresh = displayContext(r, false);
    expect(fresh.readings?.[0].id).toBe(1);
    expect(fresh.readings?.at(-1)?.id).toBe(71);
    expect(fresh.readings?.some(reading => reading.id === 28)).toBe(false);
    expect(displayContext(r, true).readings?.map(item => item.id)).toEqual([71]);
    expect(journal.page({ taskID: 34, text: "ω－９１" })?.readings.map(row => row.id)).toEqual([28]);
    const seen: number[] = [];
    let page = journal.page({ taskID: 34 });
    while (page) {
      seen.push(...page.readings.map(row => row.id));
      if (!page.next) break;
      expect(page.next).toBeGreaterThan(seen.at(-1)!);
      page = journal.page({ taskID: 34, from: page.next });
    }
    expect(seen).toEqual(observationIDs(current));
  });

  it("preserves a long original, middle observations and delivered inputs independently of the wire budget", async () => {
    const journal = new DisplayJournal();
    const words = "A long exact request ".repeat(1800);
    const { current } = journal.beginTask(words, "current", 34);
    const fields = ["A".repeat(16_000), "B".repeat(16_000), "C".repeat(16_000)];
    for (let n = 1; n <= 70; n++) {
      if (n > 1) journal.sent(current, { displayID: 1, command: { op: "click", x: 10, y: 22 },
        targetLabel: "Label " + n + ".".repeat(492), receipt: n - 1, result: "sent" });
      current.observations.push("Note " + n + ".".repeat(500));
      journal.observe(current, frame(n, [line("Row " + n)]));
    }
    const body = data(request({ instruction: words, displayObservations: current,
      writtenThisTask: fields, displayNotes: { current: current.observations } }));
    expect(body.request).toBe(words);
    expect(body.thisTurn.totalDelivered).toBe(69);
    expect(body.thisTurn.delivered.map((r: { receipt: number }) => r.receipt)).toEqual([62,63,64,65,66,67,68,69]);
    expect(body.observations.current).toMatchObject({ count: 70, section: "observations",
      first: current.observations[0], last: current.observations[69] });
    expect(body.typedThisTask).toMatchObject({ count: 3, section: "written" });
    expect(series([words], "request")).toEqual({ count: 1, section: "request" });
    expect(series([words, "final"], "observations")).toEqual({ count: 2, section: "observations", last: "final" });
    for (const section of ["request", "delivered", "observations", "written"] as const) {
      const originals = section === "request" ? [words] : section === "written" ? fields : current[section];
      const items: unknown[] = [];
      let from: number | undefined = 1;
      while (from) {
        const item = journal.page({ taskID: 34, section, from }, fields);
        expect(item?.from).toBe(section === "request" ? Array.from(items.join("")).length + 1 : items.length + 1);
        expect(item?.items?.length).toBeGreaterThan(0);
        items.push(...item!.items!);
        from = item?.next;
      }
      if (section === "request") expect(items.join("")).toEqual(words);
      else expect(items).toEqual(originals);
    }
    journal.finish("completed");
    journal.beginTask("Different request", "new", 35);
    expect(journal.page({ taskID: 34, section: "written" }, ["new"])).toBeUndefined();
    const first = journal.page({ taskID: 34, section: "request" })!;
    expect(first.next).toBeGreaterThan(1);
    const rest = journal.page({ taskID: 34, section: "request", from: first.next })!;
    expect([...first.items!, ...rest.items!].join("")).toEqual(words);
  });

  it("allows a request to join pending text, retire on clear, time out, and abort without rereading the desktop", async () => {
    const journal = new DisplayJournal();
    const { current } = journal.beginTask("Observe", "current", 34);
    const life = new AbortController();
    let settle!: (value: VisibleLine[]) => void;
    journal.observe(current, frame(1, [], { readVisible: () => new Promise(r => { settle = r; }) }));
    const answer = journal.readPage({ text: "Early" }, life.signal);
    settle([line("Early result")]);
    expect((await answer)?.readings.map(r => r.id)).toEqual([1]);
    journal.observe(current, frame(2, [], { readVisible: () => new Promise(r => { settle = r; }) }), "observe");
    expect((await journal.readPage({ text: "Later" }, life.signal))).toMatchObject({ pending: 1, readings: [] });
    const expired = journal.readPage({ taskID: 34 }, new AbortController().signal);
    const aborted = journal.readPage({ text: "Later" }, life.signal);
    life.abort();
    await expect(aborted).rejects.toMatchObject({ name: "AbortError" });
    journal.clear();
    journal.beginTask("Replacement", "replacement", 35);
    settle([line("Later result")]);
    expect(await expired).toBeUndefined();
    expect(journal.page({ text: "Later" })?.readings).toEqual([]);
  });

  it("returns only requested earlier work even on a literal match in the active task", async () => {
    const journal = new DisplayJournal();
    const old = journal.beginTask("Look", "old", 31).current;
    journal.observe(old, frame(1, [line("Item 1")]));
    journal.finish("completed");
    const live = journal.beginTask("Recall", "new", 34).current;
    journal.observe(live, frame(2, [line("Item 2")]));
    const earlier = await journal.readPage({ text: "item" }, new AbortController().signal, undefined, true);
    expect(earlier?.readings.map(row => row.id)).toEqual([1]);
    expect(journal.page({ taskID: 34, section: "request" }, undefined, true)).toBeUndefined();
    expect(journal.page({ taskID: 34, section: "written" }, ["never read"], true)).toBeUndefined();
    expect(journal.page({ text: "item", from: 2 }, undefined, true)).toBeUndefined();
    expect(journal.recall([1, 2], true).map(row => row.id)).toEqual([1]);
    expect(journal.recall([1, 2]).map(row => row.id)).toEqual([1, 2]);
  });

  it("keeps task IDs stable independently of the number of spoken amendments", async () => {
    const journal = new DisplayJournal();
    for (let id = 21; id <= 24; ++id) {
      const { current } = journal.beginTask("Look up " + id, String(id), id, 3);
      if (id === 22) current.request += "\nCorrection".repeat(41);
      journal.observe(current, frame(id, [line("Value " + id)]));
      journal.finish("completed");
    }
    await setImmediate();
    expect(journal.page({ taskID: 21 })).toBeUndefined();
    expect(journal.page({ taskID: 22 })?.readings[0].visible?.[0].text).toBe("Value 22");
    expect(journal.page({ taskID: 22, from: 4 })).toBeUndefined();
    expect(journal.recall([1, 2]).map(row => row.id)).toEqual([2]);
    journal.clear();
    expect(journal.page({ taskID: 22 })).toBeUndefined();
    expect(journal.recall([2])).toHaveLength(0);
  });

  it("evicts pictures before readable facts and never allows late readings to reappear", async () => {
    const journal = new DisplayJournal(32);
    const { current } = journal.beginTask("Inspect", "a", 18);
    for (let n = 1; n <= 6; n++) journal.observe(current, frame(n, [line("Row " + n)]), "observe");
    await setImmediate();
    expect(journal.recall([1, 2, 3, 4, 5, 6]).map(f => f.id)).toEqual([1, 6]);
    expect(journal.page({ taskID: 18 })?.readings).toHaveLength(6);
    let settle!: (lines: VisibleLine[]) => void;
    journal.observe(current, frame(7, [], { readVisible: () => new Promise(resolve => { settle = resolve; }) }), "observe");
    journal.clear();
    journal.observe(journal.beginTask("Next", "b", 19).current, frame(8, [line("New")]));
    settle([line("Retired")]);
    await setImmediate();
    expect(journal.page({ text: "Retired" })?.readings).toEqual([]);
    expect(journal.page({ text: "New" })?.readings[0].id).toBe(8);
  });

  it("keeps user revisions, unverified outcomes and dispatch evidence even in an incremental packet", () => {
    const r = request({
      originalRequest: "Open the entry", instruction: "Open the entry\nOnly point at it\nThen wait",
      taskGuidance: ["Only point at it", "Then wait"], amendmentReadings: [{ revision: 1, alternative: "point" }],
      openRequirements: ["wait"], displayReceipts: { move: 1 },
      displayTurns: [{ taskID: 3, before: 2, delivered: [], observations: [], outcome: "completed",
        request: "Earlier instruction", operations: {} }],
      displayObservations: { before: 8, delivered: [{ op: "move", receipt: 1, after: 9 }] },
      displayReadings: [{ id: 2, visible: [{ x: 1, y: 2, text: "old".repeat(2200) }] },
        { id: 9, visible: [{ x: 4, y: 5, text: "new" }] }],
    });
    const first = data(r), next = data(r, true);
    expect(first.history[0]).toMatchObject({ taskID: 3, request: "Earlier instruction", frames: [2] });
    expect(JSON.stringify(first)).not.toContain("oldold");
    expect(next).not.toHaveProperty("history");
    for (const packet of [first, next]) {
      expect(packet).not.toHaveProperty("request");
      expect(packet).toMatchObject({ userMessages: [{ message: r.originalRequest },
        { message: "Only point at it", alsoHeard: "point" }, { message: "Then wait" }],
        openRequirements: ["wait"], receipts: { move: 1 },
        thisTurn: { delivered: [{ op: "move", receipt: 1, after: 9 }] } });
    }
  });

  it("presents the last amendment together with input focus, including on independent review", () => {
    const desktop = frame(22, [], { keyboardFocus: { kind: "other", rect: [30, 40, 90, 70] },
      controlHints: [["button", 60, 55, 60, 30], ["editor", 300, 180, 160, 44]] });
    const initial = request({ desktop, originalRequest: "Write AB", instruction: "Write AB\nA C",
      taskGuidance: ["A C"], amendmentReadings: [{ revision: 1, alternative: "AC" }] });
    for (const r of [initial, { ...initial, displayReview: { proposal: { op: "verify" as const } } }]) {
      expect(data(r)).toMatchObject({
        userMessages: [{ message: "Write AB" }, { message: "A C", alsoHeard: "AC" }],
        inputDestination: { currentFocus: "other", controlsAtFocus: ["button"], entryFields: [[300, 180, 160, 44]] },
      });
    }
    const past = data({ ...initial, displayReview: { proposal: { op: "history" } } });
    expect(past).not.toHaveProperty("inputDestination");
    expect(past).not.toHaveProperty("keyboardFocus");
  });

  it("resolves a current handle in either reference field without guessing at an old handle", () => {
    const view = frame(1, []);
    const rows = textBoxes(view, [line("First"), line("Second", 0.5)])!;
    const labelRef = liveLabels(view, rows)![0][5];
    const raw = JSON.stringify({ op: "move", labelRef });
    expect(decodeDisplayCommand(raw, view, false, rows)).toEqual({ op: "move", x: 96, y: 48 });
    expect(() => decodeDisplayCommand(raw, frame(2, []), false, rows)).toThrow();
    expect(() => decodeDisplayCommand(raw, view, true, rows)).toThrow();
    expect(() => decodeDisplayCommand(JSON.stringify({ op: "move", labelId: labelRef, labelRef }), view, false, rows)).toThrow();
  });
});

describe("bounded dialogue and selective readings", () => {
  it("keeps the full current request and pages every older message, including restored exchanges", () => {
    const original = "旧话 👩🏾‍💻\\\n".repeat(4000);
    const conversation: Request["conversation"] = [
      ...Array.from({ length: 18 }, (_, n) => ({
        speaker: n % 2 === 0 ? "user" as const : "assistant" as const,
        message: n + original + n,
      })),
      { speaker: "device", message: "private device status" },
      { speaker: "user", message: "current user", submissionID: "current" },
    ];
    const prior = priorDialogue(conversation, "current");
    const body = data(request({ conversation, instruction: "current user", voiceTranscript: "current user" }));
    expect(prior).toHaveLength(18);
    expect(Buffer.byteLength(JSON.stringify(body.dialogue))).toBeLessThanOrEqual(4096);
    expect(body.request).toBe("current user");
    expect(body).not.toHaveProperty("voiceTranscript");
    expect(body.dialogue.map((row: { messageID: number }) => row.messageID)).toEqual(prior.map((_, i) => i + 1));
    expect(dialogueWindow(prior, true)[1]).toEqual({ speaker: "assistant", replyAvailable: true, messageID: 2 });
    expect(dialoguePage(prior, { messageID: 19 })).toBeUndefined();
    expect(dialoguePage(prior, { messageID: 1, taskID: 1 })).toBeUndefined();
    expect(dialoguePage(prior, { messageID: 1, from: 0 })).toBeUndefined();
    for (const messageID of [1, 2, 10, 18]) {
      let from: number | undefined = 1;
      const items = [];
      while (from) {
        const page: HistoryPage = dialoguePage(prior, { messageID, from })!;
        expect(page.speaker).toBe(prior[messageID - 1].speaker);
        expect(page.items).toHaveLength(1);
        expect(Buffer.byteLength(JSON.stringify(page.items![0]))).toBeLessThanOrEqual(24000);
        items.push(page.items![0]);
        from = page.next;
      }
      expect(items.join("")).toBe(prior[messageID - 1].message);
    }
    for (const invalid of [{ taskID: 3 }, { section: "screen" }, { text: "hidden" }, { messageID: 0 }])
      expect(() => decodeDisplayCommand(JSON.stringify({ op: "read_history", messageID: 1, ...invalid }))).toThrow();
    expect(data(request({ voiceTranscript: "Different hearing" })).voiceTranscript).toBe("Different hearing");
  });
  it("bounds the aggregate history and keeps message lookups separate from automatic screen evidence", async () => {
    const j = new DisplayJournal();
    for (let i = 1; i <= 17; i++) {
      const { current } = j.beginTask("Task " + i + "文".repeat(600) + " end " + i, "job-" + i, i);
      current.observations.push("Note " + i + ".".repeat(1800));
      j.observe(current, frame(i, [line("Prior screen " + i + ".".repeat(1000))]));
      j.finish("done");
    }
    const { previous } = j.beginTask("Current", "current", 34);
    await setImmediate();
    const conversation = [{ speaker: "assistant" as const, message: "Quoted answer" }];
    const r = request({ displayReview: { proposal: { op: "history" } }, evidenceSource: "history",
      conversation, displayTurns: previous, readingIndex: j.readingIndex(true), displayReadings: j.readings(undefined, "earlier") });
    const initial = data(r);
    expect(initial.history).toHaveLength(17);
    expect(Buffer.byteLength(JSON.stringify(initial.history))).toBeLessThan(8192);
    expect(initial.history[6]).toMatchObject({ taskID: 7, fullRequest: { section: "request" }, notes: 1 });
    expect(JSON.stringify(initial)).toContain("Prior screen 7");
    const selected = data({ ...r, historyPage: dialoguePage(conversation, { messageID: 1 }) });
    expect(selected.historyPage.items).toEqual(["Quoted answer"]);
    expect(JSON.stringify(selected)).not.toContain("Prior screen");
    expect(selected).not.toHaveProperty("screenIndex");
    expect(selected.history.map((row: { taskID: number }) => row.taskID)).toEqual(previous.map(turn => turn.taskID));
    expect(j.page({ taskID: 7, section: "request" })?.items).toEqual([previous[6].request]);
    expect(j.page({ taskID: 7, section: "observations" })?.items).toEqual(previous[6].observations);
  });
  it("keeps every correction when the remaining wire space is smaller than a literal page", () => {
    const taskGuidance = Array.from({ length: 89 }, (_, i) => i + "界".repeat(1000));
    const message = "🩶页\n\"\\".repeat(3000);
    const rows = [{ speaker: "assistant" as const, message }];
    const parts = [];
    let from: number | undefined = 1;
    while (from) {
      const historyPage: HistoryPage = dialoguePage(rows, { messageID: 1, from })!;
      const body = data(request({ originalRequest: "Start", taskGuidance, historyPage }));
      expect(Buffer.byteLength(JSON.stringify(body))).toBeLessThan(279_000);
      expect(body.userMessages.map((row: { message: string }) => row.message)).toEqual(["Start", ...taskGuidance]);
      expect(body.historyPage.from).toBe(from);
      const segment = body.historyPage.items[0];
      expect(segment.length).toBeGreaterThan(0);
      parts.push(segment);
      if (body.historyPage.next) expect(body.historyPage.next).toBe(from + Array.from(segment).length);
      from = body.historyPage.next;
    }
    expect(parts.length).toBeGreaterThan(2);
    expect(parts.join("")).toBe(message);
  });
  it("describes evidence omitted by the wire separately from unfinished, empty and unavailable reads", async () => {
    const j = new DisplayJournal();
    const { current } = j.beginTask("Observe", "now", 34);
    let resolve!: (lines: VisibleLine[]) => void;
    for (let id = 1; id <= 12; id++) {
      const block = Array.from({ length: 80 }, (_, i) => line(id + "-" + i + "-".repeat(80)));
      const readVisible = id === 2 ? () => new Promise<VisibleLine[]>(done => { resolve = done; }) :
        id === 3 ? async () => [] : id === 4 ? async () => { throw new Error("unavailable"); } : async () => block;
      j.observe(current, frame(id, block, { readVisible }), id > 1 ? "observe" : undefined);
    }
    await setImmediate();
    const make = () => request({ displayObservations: current, readingIndex: j.readingIndex(),
      displayReadings: j.readings(undefined, true), evidenceSource: "live" });
    for (const body of [data(make()), data(make(), true), data({ ...make(), displayReview: { proposal: { op: "verify" } } })]) {
      const [index] = body.screenIndex;
      expect(index).toMatchObject({ taskID: 34, frames: 12, readable: 9, pending: { count: 1, from: 2 },
        empty: { count: 1, from: 3 }, unavailable: { count: 1, from: 4 } });
      expect(index.omitted.count).toBeGreaterThan(0);
      const selected = j.page({ taskID: 34, from: index.omitted.from });
      expect(selected?.readings[0].id).toBe(index.omitted.from);
    }
    const page = j.page({ taskID: 34 });
    expect(page?.pendingFrom).toBe(2);
    expect(page?.next).toBeGreaterThan(4);
    resolve([line("Late")]);
    await setImmediate();
    const reread = j.page({ taskID: 34, from: page?.pendingFrom });
    expect(reread?.readings[0].visible?.[0].text).toBe("Late");
    expect(reread?.pendingFrom).toBeUndefined();
    j.finish("done");
    j.beginTask("A new task", "next", 35);
    expect(j.readingIndex(true).map(row => row.taskID)).toEqual([34]);
    expect(j.readingIndex()).toEqual([]);
  });
  it("invalidates a cached full reading when the prior OCR arrives late", async () => {
    const journal = new DisplayJournal();
    const { current } = journal.beginTask("Read", "current", 8);
    let resolve!: (lines: VisibleLine[]) => void;
    const pending = new Promise<VisibleLine[]>(finish => { resolve = finish; });
    journal.observe(current, frame(1, [], { readVisible: () => pending }));
    journal.sent(current, { displayID: 1, command: { op: "click", x: 10, y: 22 }, receipt: 1, result: "sent" });
    journal.observe(current, frame(2, [line("stable"), line("new")]));
    await setImmediate();
    expect(journal.readings()?.at(-1)?.visible).toHaveLength(2);
    resolve([line("stable")]);
    await setImmediate();
    const check = () => journal.readings()?.at(-1)?.newlyVisible?.map(v => v.text);
    expect(check()).toEqual(["new"]);
    expect(check()).toEqual(["new"]);
    expect(journal.readings(journal.recall([2]))?.find(row => row.id === 2)?.visible).toHaveLength(2);
    expect(check()).toEqual(["new"]);
  });
  it("keeps text for all explicitly recalled pictures independently of the current task budget", async () => {
    const j = new DisplayJournal();
    const a = j.beginTask("Inspect", "previous", 1);
    for (let i = 1; i <= 6; i++) j.observe(a.current, frame(i, [line(String(i).repeat(11000))]), "observe");
    j.finish("done");
    const b = j.beginTask("Read those", "current", 2);
    j.observe(b.current, frame(7, [line("current only")]));
    await setImmediate();
    const displayRecall = j.recall([1, 2, 3, 4, 5, 6]);
    expect(displayRecall).toHaveLength(6);
    const displayReadings = j.readings(displayRecall);
    const out = displayContext(request({ displayRecall, displayReadings, displayTurns: b.previous,
      displayObservations: b.current, evidenceSource: "history" }), false);
    expect(out.readings?.map(row => row.id)).toEqual([1, 2, 3, 4, 5, 6]);
    expect(j.readings(undefined, true)?.some(row => row.id < 7)).toBeFalsy();
  });
});

describe("operator coordinate systems", () => {
  it("lets the operator select either of two identical labels without retyping a coordinate", async () => {
    const journal = new DisplayJournal();
    const { current } = journal.beginTask("Work", "current", 34);
    const view = frame(1, [line("A"), line("A", 0.5), line("B", 0.8)], {
      boundary: { keysDown: false, buttonsDown: false, inputRevision: 1 },
      controlHints: [["button", 96, 48, 132, 40], ["button", 96, 208, 132, 40], ["editor", 96, 328, 130, 42]],
    });
    journal.observe(current, view);
    await setImmediate();
    const r = request({ desktop: view, displayBatch: true, controlWords: journal.controlWords(view) });
    const { controlHints } = data(r);
    expect(controlHints[0].slice(6)).toEqual([["A"]]);
    expect(controlHints[1].slice(6)).toEqual([["A"]]);
    expect(controlHints[2]).toHaveLength(6);
    expect(controlHints[0][5]).not.toBe(controlHints[1][5]);
    expect(data(r, true).controlHints).toEqual(controlHints);
    const steps = [{ op: "move", at: controlHints[1][5] },
      { op: "click", controlId: controlHints[0][5], button: "right", modifiers: ["option"] }];
    const commands = decodeDisplayBatch({ op: "batch", steps }, r);
    expect(commands).toEqual([{ op: "move", x: 96, y: 208 },
      { op: "click", x: 96, y: 48, button: "right", modifiers: ["option"] }]);
    expect(observedTargetPresent(commands[0], frame(2, [], { controlHints: view.controlHints }))).toBe(true);
    expect(observedTargetPresent(commands[0], frame(2, [], { controlHints: [["button", 96, 48, 132, 40]] }))).toBe(false);
    expect(() => decodeDisplayBatch({ op: "batch", steps: [...steps, { op: "move", controlId: "absent" }] }, r)).toThrow();
  });
  it("exposes no words of an ambiguous overlap and no operable reference in read-only review", async () => {
    const j = new DisplayJournal();
    const { current } = j.beginTask("One", "current", 34);
    const view = frame(1, [line("Shared")], { controlHints: [["button", 96, 48, 106, 40], ["toggle", 96, 48, 130, 62]] });
    j.observe(current, view);
    await setImmediate();
    const r = request({ desktop: view, controlWords: j.controlWords(view) });
    expect(data(r).controlHints.map((row: unknown[]) => row.length)).toEqual([6, 6]);
    const review = data({ ...r, displayReview: { proposal: { op: "verify" } } });
    expect(review.controlHints?.every((row: unknown[]) => row.length === 5)).toBe(true);
  });
  it("binds only shown controls of this observation and never replaces caller pixels", () => {
    let live = true;
    const view = frame(1, [], { current: () => live, controlHints: [["editor", 174.5, 209.5, 100, 38]] });
    const controlId = data(request({ desktop: view })).controlHints[0][5];
    const click = { op: "click", controlId };
    const raw = JSON.stringify(click);
    expect(decodeDisplayCommand(raw, view)).toEqual({ op: "click", x: 175, y: 210 });
    expect(decodeDisplayCommand(JSON.stringify({ op: "move", at: controlId }), view)).toEqual({ op: "move", x: 175, y: 210 });
    expect(() => decodeDisplayCommand(JSON.stringify({ op: "click", at: controlId, controlId }), view)).toThrow();
    expect(decodeDisplayCommand(JSON.stringify({ op: "scroll", controlId, direction: "down", pixels: 83 }), view))
      .toMatchObject({ op: "scroll", x: 175, y: 210, dy: -83 });
    const newer = frame(2, [], { controlHints: view.controlHints });
    expect(data(request({ desktop: newer })).controlHints[0][5]).not.toBe(controlId);
    expect(() => decodeDisplayCommand(raw, newer)).toThrow();
    expect(() => decodeDisplayCommand(raw, view, true)).toThrow();
    expect(decodeDisplayCommand('{"op":"move","x":174,"y":201}', view)).toEqual({ op: "move", x: 174, y: 201 });
    for (const extra of [{ x: 9 }, { y: 29 }, { at: "pointer" }, { space: "normalized" }, { labelRef: "X" }, { op: "stop" }])
      expect(() => decodeDisplayCommand(JSON.stringify({ ...click, ...extra }), view)).toThrow();
    live = false;
    expect(() => decodeDisplayCommand(raw, view)).toThrow();
  });
  it("projects only expressly normalized points, keeping deltas and button semantics intact", () => {
    const view = frame(1, []);
    const parse = (v: object) => decodeDisplayCommand(JSON.stringify({ space: "normalized", ...v }), view);
    expect(parse({ op: "click", x: 500, y: 750, count: 2 })).toEqual({ op: "click", x: 300, y: 299, count: 2 });
    expect(parse({ op: "drag", from: [0, 1000], to: [1000, 0] })).toEqual({ op: "drag", from: [0, 399], to: [599, 0] });
    expect(parse({ op: "scroll", x: 200, y: 200, dy: -400 })).toEqual({ op: "scroll", x: 120, y: 80, dy: -400 });
    for (const extra of [{ x: -1 }, { y: 1000.1 }, { space: "mystery" }, { grid: [600, 400] }, { at: "pointer" }])
      expect(() => parse({ op: "click", x: 7, y: 8, ...extra })).toThrow();
  });
});

describe("time and geometry of moving regions", () => {
  const pane = [0, 0, 400, 380] as const;
  const control = (cy: number) => ["button", 190, cy, 360, 80] as const;
  const rows = (names: string[]) => names.flatMap((name, i) => [
    line(name, 0.1 + i * 0.25), line("same", 0.1 + i * 0.25, 0.45),
  ]);
  async function sequence(names: string[][], changed = false, hints = true) {
    const journal = new DisplayJournal();
    const { current } = journal.beginTask("Inspect the visible region", "case", 9);
    for (const [i, values] of names.entries()) {
      const view = frame(i + 1, [...rows(values), line("stationary", 0.2, 0.8)], {
        controlHints: hints ? values.map((_, k) => control(50 + k * 100)) : undefined,
      });
      if (changed) view.layout = { ...view.layout, generation: i + 1 };
      if (i) journal.sent(current, {
        command: { op: "scroll", x: 150, y: 95, dy: -100 }, displayID: 1, result: "sent",
        scrollPosition: { axis: "y", before: (i - 1) / names.length, after: i / names.length },
      });
      journal.observe(current, view, undefined, pane);
    }
    await setImmediate();
    const frames = journal.readings();
    return { frames, result: readingEvidence(observedChanges(frames, undefined, current)) };
  }
  it("measures translation in pane units separately from wheel and scrollbar movement", async () => {
    const { frames } = await sequence([["A", "B", "C"], ["B", "C", "D"], ["A", "B", "C"]]);
    expect(frames?.[1].scroll?.textShift).toEqual({ axis: "y", percentOfPane: -26, matchingLines: 2 });
    expect(frames?.[2].scroll?.textShift).toEqual({ axis: "y", percentOfPane: 26, matchingLines: 2 });
    const isolated = await sequence([["A", "B", "C"], ["C", "D", "E"]]);
    expect(isolated.frames?.[1].scroll?.textShift).toBeUndefined();
    const conflicting = await sequence([["A", "B", "C"], ["C", "B", "A"]]);
    expect(conflicting.frames?.[1].scroll?.textShift).toBeUndefined();
  });
  it("measures horizontal text motion in a partial-width pane, ignoring static and ambiguous labels", async () => {
    const j = new DisplayJournal();
    const { current } = j.beginTask("Look", "x", 7);
    const sample = (x: number) => [line("一", .1, x), line("二", .2, x), line("三", .3, x),
      line("·", .4, .3 - x), line("·", .6, .3 - x), line("fixed", .7, .4), line("outside", .6, .85 - x)];
    j.observe(current, frame(1, sample(.1)));
    j.sent(current, { command: { op: "scroll", x: 100, y: 60, dx: -273, dy: 0 }, displayID: 1, result: "sent" });
    j.observe(current, frame(2, sample(.2)), undefined, [0, 0, 299, 399]);
    await setImmediate();
    expect(j.readings()?.at(-1)?.scroll?.textShift).toEqual({ axis: "x", percentOfPane: 20, matchingLines: 3 });
  });
  it("links displaced sightings to their original frame without dropping repeated text", async () => {
    const { frames, result } = await sequence([["A", "B", "C"], ["B", "C", "D"], ["C", "D", "E"]]);
    expect(frames?.[1].visible?.filter(x => x.text === "same")).toHaveLength(3);
    expect(frames?.[1].scroll?.sharedMovingLines).toBe(2);
    expect(result.observedControls).toEqual([
      [1, [1], "A", "same"], [2, [1, 2], "B", "same"], [3, [1, 2, 3], "C", "same"],
      [4, [2, 3], "D", "same"], [5, [3], "E", "same"],
    ]);
    expect(result.evidence?.[1]).toMatchObject({ visible: [[80, 20, "stationary"]] });
  });
  it("does not equate similar labels, repeated names, a static pane or a changed display", async () => {
    const duplicate = await sequence([["A", "A", "B"], ["A", "B", "C"]]);
    expect(duplicate.result.observedControls?.filter(row => row.includes("A"))).toHaveLength(3);
    const still = await sequence([["A", "B"], ["A", "B"]]);
    expect(still.frames?.[1].scroll?.sharedMovingLines).toBe(0);
    expect(still.result.observedControls).toHaveLength(4);
    const changed = await sequence([["A", "B"], ["B", "A"]], true);
    expect(changed.frames?.[1].scroll).toBeUndefined();
    expect(changed.result.observedControls).toHaveLength(4);
    const without = await sequence([["A", "B"], ["B", "B2"]], false, false);
    expect(without.frames?.[1].visible?.map(row => row.text)).toEqual(["B", "same", "B2", "same", "stationary"]);
  });
  it("separates approximate layout evidence from native controls and requires a moving reference without a scrollbar", async () => {
    const { frames, result } = await sequence([["A", "B", "C"], ["B", "C", "D"]], false, false);
    expect(result.observedControls).toBeUndefined();
    expect(result.nearbyText).toEqual([
      [1, [1], "A", "same"], [2, [1, 2], "B", "same"], [3, [1, 2], "C", "same"], [4, [2], "D", "same"],
    ]);
    const missing = structuredClone(frames!);
    delete missing[1].scroll!.panePercent;
    missing[1].visible!.forEach(row => { if (row.text !== "stationary") row.text += "!"; });
    const uncertain = readingEvidence(observedChanges(missing, undefined, undefined));
    expect(uncertain.nearbyText).toBeUndefined();
    expect(uncertain.evidence?.[0]).toHaveProperty("visible", expect.arrayContaining([[10, 10, "A"]]));
  });

  it("does not turn a proposal or a missing receipt into a past observation", async () => {
    const journal = new DisplayJournal();
    const { current } = journal.beginTask("Write", "case", 1);
    journal.observe(current, frame(1, []));
    for (const result of ["not_sent", "uncertain", "sent"]) {
      journal.sent(current, { command: { op: "type", text: "Never retain this literal here" }, result, displayID: 1 });
      journal.observe(current, frame(2, [line("Observed")]));
    }
    expect(current.delivered).toHaveLength(1);
    expect(observationIDs(current)).toEqual([1, 2]);
    expect(JSON.stringify(current)).not.toContain("Never retain");
  });
});
