import { describe, expect, it } from "vitest";
import { AppEventQueue, pointerPixels } from "../src/main/side-dive/app-events.js";
import { nativeArgs, planSchema, type View } from "../src/main/side-dive/contract.js";
import { commandResults, commandSummary, confirmed } from "../src/main/side-dive/feedback.js";

const view: View = {
  app: "test.wheel",
  pid: 700,
  window: 92,
  observation: "first",
  rect: [-800, 10, 640, 480],
  pictureSize: [640, 480],
  imageSize: [1280, 960],
  image: "pixels",
  elements: {},
  text: "",
};
const hold = (key: string) => ({ type: "computer.hold", key });
const wheel = { type: "computer.scroll", dy: -183, dx: 31 };
const release = { type: "computer.release" };
const queue = () => new AppEventQueue(view, 120, pointerPixels(view, [-480, 130]));
const ready = (id: string, command: unknown) => ({
  op: "ready", command_id: id, command, input_video_capture_ntp_ms: 120,
});
const packet = (batch_seq: number, ...updates: unknown[]) => ({ type: "computer.commands", batch_seq, updates });

describe("held modifiers on live pixel scrolls", () => {
  it("binds one flagged event to the current point and acknowledges its IDs only on release", () => {
    const q = queue();
    const edges = [ready("a", hold("shift")), ready("b", hold("alt")), ready("c", wheel)];
    expect(q.accept(packet(1, ...edges))).toEqual([]);
    expect(q.complete).toBe(false);
    const end = ready("d", release);
    const [result] = q.accept(packet(2, edges[2], end));
    expect(q.complete).toBe(true);
    expect(result.groupIDs).toEqual(["a", "b", "c", "d"]);
    expect(result.plan.steps).toHaveLength(1);
    const [step] = result.plan.steps;
    expect(commandSummary(step)).toEqual({
      op: "scroll", x: 500, y: 250, direction: "pixels", dy: -183, dx: 31, modifiers: ["shift", "option"],
    });
    expect(nativeArgs(step, view)).toEqual({
      name: "scroll",
      args: {
        app: view.app, window_id: 92, observation_id: "first",
        x: 640, y: 240, direction: "pixels", dx: 31, dy: -183, modifiers: ["shift", "option"],
      },
    });
    const receipt = confirmed(1, step, view, 2, { dispatch: "sent" }, result.id, result.groupIDs);
    expect(commandResults([receipt])).toMatchObject({
      held_modifiers: [],
      results: ["a", "b", "c", "d"].map((command_id) => ({ command_id, status: "succeeded" })),
    });
    expect(q.accept(packet(3, ...edges, end))).toEqual([]);
    const [next] = q.accept(packet(4, ready("e", wheel)));
    expect(nativeArgs(next.plan.steps[0], view).args).not.toHaveProperty("modifiers");
  });

  it.each(["shift", "command", "control", "option"])("handles %s in an unnumbered stream", (key) => {
    const q = queue();
    expect(q.submit(hold(key))).toBeUndefined();
    expect(q.submit({ ...wheel, dy: 0 })).toBeUndefined();
    const [step] = q.submit(release)!.plan.steps;
    expect(step).toMatchObject({ op: "scroll", direction: "pixels", modifiers: [key], dy: 0, dx: 31 });
    expect(() => nativeArgs(step, { ...view, image: undefined })).toThrow("no-pixels");
  });

  it("discards an interrupted group and refuses a stale picture or missing pointer", () => {
    const edges = [ready("a", hold("control")), ready("b", wheel)];
    const q = queue();
    expect(q.accept(packet(1, ...edges, { op: "cancelled", command_id: "c" }))).toEqual([]);
    expect(q.sawCancellation).toBe(true);
    expect(() => q.submit(release)).toThrow();
    const stale = { ...ready("c", release), input_video_capture_ntp_ms: 119 };
    expect(() => queue().accept(packet(1, ...edges, stale))).toThrow("Stale");
    expect(() => new AppEventQueue(view, 120).accept(packet(1, ...edges))).toThrow();
  });

  it("rejects incomplete, mixed and malformed gestures without emitting an action", () => {
    for (const commands of [
      [hold("b"), wheel],
      [hold("ctrl"), hold("control")],
      [hold("shift"), { ...wheel, dx: false }],
      [hold("shift"), { ...wheel, modifiers: ["control"] }],
      [hold("shift"), wheel, wheel],
      [hold("shift"), { type: "computer.drag", button: "left" }, wheel],
    ]) {
      const q = queue();
      let emitted = 0;
      expect(() => {
        for (const command of commands) {
          const result = q.submit(command);
          if (result) emitted++;
        }
      }).toThrow();
      expect(emitted).toBe(0);
    }
    const pixels = { op: "scroll", direction: "pixels", x: 5, y: 8, dx: 1, dy: 2 };
    for (const step of [
      ...[["shift", "shift"], ["fn"], []].map((modifiers) => ({ ...pixels, modifiers })),
      { op: "scroll", direction: "right", pages: 2, modifiers: ["shift"] },
    ]) expect(planSchema.safeParse({ steps: [step] }).success).toBe(false);
  });
});
