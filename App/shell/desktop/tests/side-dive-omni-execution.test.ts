import { describe, expect, it } from "vitest";
import { defaults } from "../src/main/side-dive/contract.js";
import { decodeDisplayCommand, displayMessages, pointSource, type DisplayHistory } from "../src/main/side-dive/display-command.js";
import { textBoxes } from "../src/main/side-dive/display-journal.js";
import { displayPlanner } from "../src/main/side-dive/display-planner.js";
import type { DesktopObservation } from "../src/main/side-dive/desktop-vision.js";
import type { Request } from "../src/main/side-dive/model-protocol.js";

function frame(): DesktopObservation {
  const layout = { activeDisplayID: 1, generation: 1, revision: 1, captureTime: 50, size: [400, 300] as const,
    displays: [{ displayID: 1, role: "main" as const, available: true, captureTime: 50,
      bounds: [0, 0, 400, 300] as const, imageRect: [0, 0, 400, 300] as const }] };
  return { layout, current: () => true, currentLayout: () => layout, image: "current",
    controlHints: [["button", 42, 64, 30, 20]] };
}
function packet(input: Partial<Request>, continuing = false, realtime = true) {
  const request: Request = { preferences: defaults, en: true, guideOnly: false, instruction: "Continue",
    conversation: [], desktop: frame(), displayHistory: [], displayReceipts: {}, ...input };
  const [system, user] = displayMessages(request, "Consent.", false, undefined, realtime, false, continuing);
  if (!Array.isArray(user.content) || !("text" in user.content[0])) throw Error("Missing structured input");
  return { rules: String(system.content), data: JSON.parse(user.content[0].text) };
}
const posted = (receipt: number): DisplayHistory => ({
  command: { op: "click", x: 42, y: 64 }, displayID: 1, imageSize: [400, 300],
  result: "sent", attempt: receipt, receipt,
});

describe("execution evidence across desktop planner exchanges", () => {
  it.each(["realtime", "http"] as const)("keeps %s reviewer hypotheses out of observed facts", async transport => {
    const remaining = ["Source is incomplete", "Destination needs checking"];
    const text = JSON.stringify({ op: "assess", remaining });
    const plan = displayPlanner(async () => transport === "realtime" ? { async *stream() { yield { text }; } } :
      { async completions() { return Response.json({ choices: [{ message: { content: text }, finish_reason: "stop" }] }); } });
    const steps = [];
    for await (const step of plan({ submissionID: "test", instruction: "Continue", displayHistory: [],
        preferences: defaults, en: true, guideOnly: false, conversation: [], desktop: frame(),
        displayReview: { proposal: { op: "verify" } } }, new AbortController().signal)) {
      if (step.displayCommand) steps.push(step.displayCommand);
    }
    expect(steps).toEqual([{ op: "observe", remaining }]);
    expect(() => decodeDisplayCommand(JSON.stringify({ op: "observe", remaining }), frame())).toThrow();
  });

  it.each(["checkpoint", "continuation", "http"])("reports all consecutive posts once on %s", phase => {
    const displayHistory = Array.from({ length: 8 }, (_, index) => posted(index + 11));
    const { data, rules } = packet({ displayHistory, displayReceipts: { click: 18 } },
      phase === "continuation", phase !== "http");
    expect(data.previous).toEqual([{ ...posted(18), consecutivePosts: { firstReceipt: 11, count: 8 } }]);
    expect(data.receipts.click).toBe(18);
    expect(rules).toContain("consecutivePosts");
    expect(displayHistory).toEqual(Array.from({ length: 8 }, (_, index) => posted(index + 11)));
    expect(decodeDisplayCommand(JSON.stringify(posted(18).command), frame())).toEqual(posted(18).command);
  });

  it("preserves separate facts for distinct deliveries, grids, misses and observation effects", () => {
    for (const change of [
      { result: "not_sent", reason: "observation_changed" }, { receipt: 1 }, { attempt: 9 },
      { displayID: 2 }, { imageSize: [800, 600] as const }, { toggle: { before: false, after: true } },
      { targetLabel: "Other" }, { command: { op: "click", x: 43, y: 64 } as const },
      { command: { op: "click", x: 42, y: 64, count: 2 } as const },
    ]) {
      const { data } = packet({ displayHistory: [{ ...posted(3), ...change }, posted(4)] }, true);
      expect(data.previous).toHaveLength(2);
      expect(data.previous[1]).toEqual(posted(4));
    }
  });

  it("decodes the advertised annotation position separately from a pointer command's control handle", () => {
    const desktop = frame();
    const { data } = packet({ desktop });
    const shape = { type: "computer.label", at: [42, 64], text: "Selected" };
    const decode = (value: object) => decodeDisplayCommand(JSON.stringify(value), desktop);
    expect(decode(shape)).toEqual({ op: "mark", shape });
    expect(() => decode({ ...shape, at: data.controlHints[0][5] })).toThrow();
    expect(() => decode({ op: "click", at: [42, 64] })).toThrow();
    expect(() => decode({ op: "click", at: data.controlHints[0][5], x: 42, y: 64 })).toThrow();
  });

  it("distinguishes resolved display handles from literal pixel proposals with the same destination", () => {
    const desktop = frame();
    const visibleText = textBoxes(desktop, [{ text: "Visible", box: [0.09, 0.18, 0.03, 0.05] }]);
    const { data } = packet({ desktop, visibleText });
    const decode = (target: object) => decodeDisplayCommand(JSON.stringify({ op: "click", ...target }), desktop, false, visibleText);
    expect(pointSource(decode({ at: data.controlHints[0][5] }))).toBe("control");
    expect(pointSource(decode({ labelId: data.visibleText[0][5] }))).toBe("label");
    expect(pointSource(decode({ x: 42, y: 64 }))).toBe("pixels");
  });

  it("explains a conflicting selector without guessing a destination or disclosing the refused handle", async () => {
    const pictures: string[] = [];
    const plan = displayPlanner(async () => ({
      async *stream(messages) {
        pictures.push((messages[0] as { content: string }).content);
        const command = pictures.length === 1 ? { op: "click", at: "untrusted-handle", x: 10, y: 20 }
          : { op: "move", x: 100, y: 50 };
        yield { text: JSON.stringify(command) };
      },
    }));
    const steps = [];
    for await (const step of plan({ submissionID: "repair", instruction: "Continue", displayHistory: [],
        preferences: defaults, en: true, guideOnly: false, conversation: [], desktop: frame() },
        new AbortController().signal)) {
      if (step.displayCommand) steps.push(step.displayCommand);
    }
    expect(steps).toEqual([{ op: "move", x: 100, y: 50 }]);
    expect(pictures).toHaveLength(2);
    expect(pictures[1]).toContain("Conflicting target fields");
    expect(pictures[1]).not.toContain("untrusted-handle");
  });
});
