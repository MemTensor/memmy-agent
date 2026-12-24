import { employeeChat } from "./managed-model-fixture.js";
import { describe, expect, it, vi } from "vitest";
import { defaults, nativeArgs, type Point, type Step, type View } from "../src/main/side-dive/contract.js";
import { confirmed } from "../src/main/side-dive/feedback.js";
import { beforeInput } from "../src/main/side-dive/context.js";
import { type Request } from "../src/main/side-dive/model.js";
import { commandFixture as planner } from "./side-dive-command-fixture.js";

const view: View = {
  app: "Designer",
  window: 42,
  pid: 71,
  observation: "v1",
  text: "current window",
  image: "data:image/jpeg;base64,YWI=",
  elements: {},
  rect: [10, 20, 640, 360],
  imageSize: [1280, 720],
  pictureSize: [960, 540],
};
const move = (x: number, y: number) => ({ type: "computer.move", x: { absolute: x }, y: { absolute: y } });
const down = { type: "computer.drag", button: "left" };
const up = { type: "computer.release" };
async function run(steps: object[], params: Partial<Request> = {}) {
  const send = vi.fn<typeof fetch>(async () =>
    Response.json({
      choices: [{ message: { content: steps.map((s) => JSON.stringify(s)).join("\n") } }],
    }),
  );
  const plan = planner(employeeChat(send));
  const seen: Step[] = [];
  let fault: unknown;
  try {
    for await (const part of plan(
      {
        instruction: "Copy a portion of the design to my document",
        view,
        conversation: [],
        preferences: defaults,
        guideOnly: false,
        pixels: true,
        en: true,
        ...params,
      },
      new AbortController().signal,
    ))
      if (part.plan) seen.push(...part.plan.steps);
  } catch (error) {
    fault = error;
  }
  return { seen, fault, calls: send.mock.calls.length };
}

describe("picture-space selection transfer", () => {
  it.each([
    [960, 540],
    [1280, 720],
    [640, 360],
  ])("maps a complete gesture from the actual %d x %d image to the native screenshot once", async (w, h) => {
    const pictureSize: Point = [w, h];
    const { seen, fault } = await run(
      [move(w / 8, h / 4), down, move(w * 0.75, h * 0.8), up],
      { view: { ...view, pictureSize } },
    );
    expect(fault).toBeUndefined();
    expect(seen.map((s) => s.op)).toEqual(["point", "drag"]);
    expect(nativeArgs(seen[1], view)).toMatchObject({
      name: "drag",
      args: {
        from_x: 160,
        from_y: 180,
        to_x: 960,
        to_y: 576,
        window_id: 42,
        observation_id: "v1",
      },
    });
  });
  it.each([
    { name: "partial", steps: [move(10, 12), down, move(30, 40)] },
    { name: "missing start", steps: [down, move(30, 40), up] },
    { name: "past picture", steps: [move(10, 12), down, move(960, 540), up] },
    { name: "crossed button", steps: [move(10, 12), down, down, up] },
  ])("does not dispatch a $name gesture", async ({ steps }) => {
    const { seen, fault } = await run(steps);
    expect(fault).toBeTruthy();
    expect(seen.some((s) => s.op === "drag" || s.op === "click")).toBe(false);
  });
  it.each([
    [240, 120, 240, 90],
    [240, 390, 240, 425],
    [130, 270, 112, 270],
    [600, 270, 622, 270],
    [130, 120, 128, 105],
    [600, 390, 595, 380],
  ])("keeps a model's adjustment from (%i, %i) to (%i, %i) in one current-frame request", async (x, y, X, Y) => {
    const preceding = beforeInput(view, "same");
    const drag = confirmed(1, { op: "drag", from: [200, 156], to: [630, 741] }, view, 10,
      { dispatch: "sent" }, "d", undefined, preceding);
    const result = await run([move(x, y), down, move(X, Y), up], {
      instruction: "Copy just the requested portion of the illustration into the draft",
      recentCommands: [drag], preceding, submissionID: "same",
    });
    expect(result.fault).toBeUndefined();
    expect(result.calls).toBe(1);
    expect(result.seen.map(s => s.op)).toEqual(["point", "drag"]);
    const px = (n: number, axis: 0 | 1) => Math.round(n * view.imageSize[axis] / view.pictureSize![axis]);
    expect(nativeArgs(result.seen[1], view).args).toMatchObject({
      from_x: px(x, 0), from_y: px(y, 1), to_x: px(X, 0), to_y: px(Y, 1),
    });
  });
  it("keeps the pointer read-only until a complete gesture arrives", async () => {
    const result = await run([move(200, 45)]);
    expect(result.seen.map(s => s.op)).toEqual(["point"]);
    expect(result.calls).toBe(1);
    expect(result.fault).toBeUndefined();
  });

});
