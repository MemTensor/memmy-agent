import { describe, expect, it, vi } from "vitest";
import { defaults } from "../src/main/side-dive/contract.js";
import type { Request } from "../src/main/side-dive/model-protocol.js";
import type { DesktopObservation } from "../src/main/side-dive/desktop-vision.js";
import { decodeDisplayCommand, displayMessages, mapDisplayInput } from "../src/main/side-dive/display-command.js";
import { textBoxes } from "../src/main/side-dive/display-journal.js";

function picture(): DesktopObservation {
  const layout = { activeDisplayID: 1, cursorDisplayID: 1, cursorPosition: [80, 60] as const,
    generation: 3, revision: 4, captureTime: 400, size: [400, 300] as const,
    displays: [{ displayID: 1, role: "main" as const, available: true, captureTime: 400,
      bounds: [0, 0, 400, 300] as const, imageRect: [0, 0, 400, 300] as const }] };
  return { layout, current: () => true, currentLayout: () => layout, image: "current-frame",
    boundary: { keysDown: false, buttonsDown: false, inputRevision: 3 },
    keyboardFocus: { kind: "other", rect: [30, 40, 180, 260] },
    controlHints: [["button", 80, 60, 40, 20]], colorAreas: [["#000080", 80, 60, 40, 20]] };
}

function packet(input: Partial<Request> = {}) {
  const request: Request = { preferences: defaults, en: true, guideOnly: false, instruction: "Continue",
    conversation: [], desktop: picture(), displayHistory: [], displayReceipts: {}, ...input };
  const [system, wire] = displayMessages(request, "Consent boundary.", false);
  if (!Array.isArray(wire.content)) throw Error("Expected structured observations");
  const [text, ...images] = wire.content;
  if (!("text" in text)) throw Error("Expected the request first");
  return { rules: String(system.content), data: JSON.parse(text.text), images: images.map(item => {
    if (!("image_url" in item)) throw Error("Expected a picture");
    return item.image_url.url;
  }) };
}

describe("display protocol exposes capabilities and evidence independently of the task", () => {
  it("does not label a preview, navigation hint or alternative reading as a final microphone transcript", () => {
    const spoken = { fromVoice: true, voiceTranscript: "Continue" };
    for (const input of [
      { ...spoken, partialSpeech: true as const },
      { ...spoken, speaking: { target: "next section" } },
      { ...spoken, voiceTranscript: "Continue reading" },
      { ...spoken, fromVoice: false },
    ]) {
      const { data, rules } = packet(input);
      expect(data).not.toHaveProperty("inputSource");
      expect(rules).not.toContain("microphone_transcript");
    }
    expect(packet({ ...spoken, voiceTranscript: "Continue reading" }).data.voiceTranscript).toBe("Continue reading");
  });

  it("uses the same protocol across tasks and carries observations without proposing an input", () => {
    const desktop = picture();
    const palette = vi.fn(() => { throw Error("An unsolicited palette read"); });
    Object.defineProperty(desktop, "swatches", { get: palette });
    const visibleText = textBoxes(desktop, [{ text: "Example", box: [0.15, 0.15, 0.1, 0.1] }]);
    const prompts = ["Open the group", "Compose a document", "Make the background blue", "Move that card"];
    const rules = prompts.map(instruction => {
      const { rules, data, images } = packet({ instruction, desktop, visibleText,
        shortcuts: [["Example", "cmd+o"]], writtenThisTask: ["delivered"], openRequirements: ["unverified"] });
      expect(images).toEqual([desktop.image]);
      expect(data).toMatchObject({ request: instruction, shortcuts: [["Example", "cmd+o"]],
        typedThisTask: ["delivered"], openRequirements: ["unverified"],
        pointerPixels: { x: 80, y: 60, inside: desktop.controlHints }, colorAreas: desktop.colorAreas });
      expect(data.visibleText[0][5]).toEqual(expect.any(String));
      expect(JSON.stringify(data)).not.toMatch(/"command"|"objective"|"suggestedInsertion"|"propertyCandidate"|"colourChoice"/u);
      expect(rules).toContain("Consent boundary.");
      for (const op of ["move", "drag", "click", "key", "type", "inspect", "peek", "recall", "observe", "confirm"])
        expect(rules).toContain(op);
      return rules;
    });
    expect(new Set(rules).size).toBe(1);
    expect(palette).not.toHaveBeenCalled();
  });

  it("reports a refused attempt without selecting the next action or retaining its rejected text", () => {
    const { data } = packet({ displayHistory: [
      { command: { op: "click", x: 71, y: 64 }, displayID: 1, imageSize: [400,300], result: "not_sent", reason: "changed" },
      { command: { op: "type", text: "refused payload" }, displayID: 1, result: "not_sent", reason: "insertion_point" },
      { command: { op: "click", x: 71, y: 64 }, displayID: 1, imageSize: [400,300], result: "not_sent", reason: "stale_coordinates" },
    ] });
    expect(data.previous[0]).toMatchObject({ result: "not_sent", reason: "changed", command: { op: "click", x: 71, y: 64 } });
    expect(data.previous[1].command).toEqual({ op: "type" });
    expect(data.previous[2].command).toEqual({ op: "click" });
    expect(JSON.stringify(data)).not.toContain("refused payload");
    expect(data).not.toHaveProperty("recovery");
  });

  it("includes verified native facts without deriving visual progress for an operator or a reviewer", () => {
    const desktop = picture();
    const surfaces = vi.fn(() => { throw Error("No comparison of earlier and current surfaces"); });
    Object.defineProperty(desktop, "surfaces", { get: surfaces });
    const displayHistory: NonNullable<Request["displayHistory"]> = [
      { command: { op: "click", x: 80, y: 60 }, displayID: 1, imageSize: [400, 300], result: "sent",
        receipt: 1, toggle: { before: false, after: true } },
      { command: { op: "type", text: "ok" }, displayID: 1, result: "sent", receipt: 2, textEffect: "matched" },
    ];
    for (const displayReview of [undefined, { proposal: { op: "verify" as const } }]) {
      const { data, images } = packet({ desktop, displayHistory, displayReview });
      expect(images).toContain(desktop.image);
      const last = { receipt: 2, result: "sent", textEffect: "matched" };
      if (displayReview) expect(data.delivered).toMatchObject(last);
      else expect(data.previous).toMatchObject([
        { receipt: 1, result: "sent", toggle: { before: false, after: true } }, last,
      ]);
      expect(JSON.stringify(data)).not.toMatch(/"effect"|"surfaceChanges"|"repeatedControl"|"recovery"/u);
    }
    expect(surfaces).not.toHaveBeenCalled();
  });

  it("keeps the proposed answer out of review and the live desktop out of historical observations", () => {
    const review = packet({ displayReview: { proposal: { op: "done", text: "Unsupported answer" },
      initial: { id: 7, image: "before" } } });
    expect(review.images).toEqual(["before", "current-frame"]);
    expect(JSON.stringify(review)).not.toContain("Unsupported answer");
    expect(review.rules).not.toContain("drag(");
    const history = packet({ displayReview: { proposal: { op: "history" } } });
    expect(history.images).toEqual([]);
    const recall = packet({ displayRecall: [{ id: 7, image: "past" }] });
    expect(recall.images).toEqual(["past"]);
    for (const packet of [history, recall]) {
      expect(packet.data).not.toHaveProperty("pointerPixels");
      expect(packet.data).not.toHaveProperty("desktop");
      expect(packet.data).not.toHaveProperty("keyboardFocus");
      expect(packet.rules).not.toContain("click(");
    }
  });

  it("only exposes the provisional navigation capability during speech", () => {
    const move = packet({ speaking: { target: "here" } });
    const scroll = packet({ speaking: { target: "there", direction: "up" } });
    expect(move.rules).toContain('"op":"move"');
    expect(scroll.rules).toContain('"op":"scroll"');
    expect(scroll.data.pointerPercent).toEqual([20, 20]);
    for (const packet of [move, scroll]) {
      expect(packet.rules).toContain('"op":"observe"');
      expect(packet.rules).not.toMatch(/click\(|type\(|drag\(/u);
    }
  });

  it("does not interpolate a draft or infer a submission key from multiline content", () => {
    const view = picture();
    const decode = (action: object) => decodeDisplayCommand(JSON.stringify(action), view);
    expect(() => decode({ op: "insert", id: "1b" })).toThrow();
    expect(() => decode({ op: "type", passage: "1b" })).toThrow();
    const text = "line one\nline two";
    for (const explicit of [false, true]) {
      const action = decode({ op: "type", text, ...(explicit && { lineBreak: "shift+enter" }) });
      if (action.op !== "type") throw Error("Expected literal typing");
      const mapped = mapDisplayInput(action, view);
      if (!mapped || !("input" in mapped)) throw Error("Expected mapped keyboard input");
      expect(mapped.input.text).toBe(text);
      expect(mapped.input.lineBreak).toBe(explicit ? "shift+enter" : undefined);
    }
    expect(decode({ op: "type", receiver: "keyboard", text })).toEqual({ op: "type", receiver: "keyboard", text });
    expect(() => decode({ op: "type", text: "single", lineBreak: "shift+enter" })).toThrow();
    expect(() => decode({ op: "type", text, lineBreak: "enter" })).toThrow();
  });
});
