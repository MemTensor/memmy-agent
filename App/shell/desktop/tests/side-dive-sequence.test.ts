import { describe, expect, it } from "vitest";
import { type Frame, type Receipt, type Step, type View } from "../src/main/side-dive/contract.js";
import { liveButtonTarget, liveToggle, ordinaryPress, queuedTarget, reassessKey } from "../src/main/side-dive/sequence.js";
const sample: Frame = {
  pid: 21,
  window: 91,
  time: 30,
  capturedAt: 29,
  rect: [0, 0, 700, 400],
  revision: 3,
  generation: 1,
};
const orderValue = "TX73592";
const set = { op: "set", index: "1", value: orderValue } as const;
function windowView(source = false): View {
  return {
    pid: source ? 20 : 21,
    window: source ? 90 : 91,
    app: source ? "Records" : "Desk",
    observation: "obs",
    rect: sample.rect,
    imageSize: [700, 400],
    text: source ? "1 text 订单号\n2 text " + orderValue : "1 text field 订单号\n2 button 预览\n3 button 放大",
    elements: { "1": [30, 100, 146, 36], "2": [30, 165, 146, 36], "3": [200, 165, 146, 36] },
    controls: source
      ? {}
      : {
          "1": { title: "订单号", role: "AXTextField", disabled: false, press: false },
          "2": { title: "预览", role: "AXButton", disabled: false, press: true },
          "3": { title: "放大", role: "AXButton", disabled: false, press: true },
        },
  };
}
describe("streaming commands bound to the observation and steering revision", () => {
  it.each([undefined, 0, 1, 2])("only reacquires a switch with the same explicitly observed state (%s)", (state) => {
    const first = { ...windowView(), frame: sample };
    const next = { ...windowView(), frame: {...sample,capturedAt:32,time:34,revision:4}, observation:"next" };
    const step = { op:"click", index:"2" } as const;
    const toggle = { role:"AXCheckBox", title:"Playback", press:true, disabled:false };
    first.controls!["2"]={...toggle,toggleState:1};
    next.controls!["2"]={...toggle,toggleState:state};
    expect(liveToggle(first,step)).toBe(true);
    expect(liveToggle(next,step)).toBe(state!=null);
    expect(ordinaryPress(first,step)).toBe(false);
    expect(liveButtonTarget(first,next.frame,step,"next")).toBeUndefined();
    expect(queuedTarget(first,next,step)).toEqual(state===1 ? step : undefined);
    expect(liveToggle(first,{...step,hold:10})).toBe(false);
    expect(liveToggle(first,{...step,count:2})).toBe(false);
    expect(liveToggle(first,{...step,button:"right"})).toBe(false);
    expect(liveToggle(first,{...step,modifiers:["command"]})).toBe(false);
  });
  it("requires an exact native button, a current frame and a stable window for each queued press", () => {
    const first = { ...windowView(), frame: sample };
    const next = { ...sample, revision: 4, time: 60, capturedAt: 57 };
    const click = { op: "click", index: "2" } as const;
    const bound = liveButtonTarget(first, next, click, "new");
    expect(liveButtonTarget(first, next, click, first.observation)).toBeUndefined();
    expect(bound?.observation).toBe("new");
    expect(bound?.text).toBe("");
    expect(Object.keys(bound!.controls!)).toEqual(["2"]);
    for (const frame of [
      undefined,
      { ...next, generation: 4 },
      { ...next, pid: 24 },
      { ...next, revision: 2 },
      { ...next, window: 64 },
      { ...next, capturedAt: 10 },
      { ...next, rect: [3, 2, 700, 400] } as Frame,
    ]) {
      expect(liveButtonTarget(first, frame, click, "new")).toBeUndefined();
    }
    for (const s of [
      set,
      { op: "key", key: "return" },
      { op: "click", x: 12, y: 23 },
      { ...click, button: "right" },
      { ...click, count: 2 },
      { ...click, modifiers: ["shift"] },
      { ...click, index: "1" },
    ] as Step[]) {
      expect(liveButtonTarget(first, next, s, "new")).toBeUndefined();
    }
    first.controls!["3"]!.title = first.controls!["2"]!.title;
    expect(liveButtonTarget(first, next, click, "new")).toBeUndefined();
  });
  it("does not authorize a continuation from the same observation, raw pixels or a key", () => {
    const v = windowView();
    expect(queuedTarget(v, v, set)).toBeUndefined();
    const first = { ...v, frame: sample };
    const next = { ...first, observation: "next" };
    expect(queuedTarget(first, first, set)).toBeUndefined();
    expect(queuedTarget(first, next, { op: "key", key: "return" })).toBeUndefined();
    expect(queuedTarget(first, next, { op: "click", x: 77, y: 200 })).toBeUndefined();
    expect(queuedTarget(first, next, set)).toEqual(set);
  });
  it("requires a different observation of the same target and a sent receipt for keyboard replanning", () => {
    const first = { ...windowView(), frame: sample };
    const next = { ...first, observation: "new", receipt: { dispatch: "sent" } as Receipt };
    const key = { op: "key", key: "cmd+shift+g" } as const;
    expect(reassessKey(first, next, key)).toBe(true);
    for (const change of [
      { observation: first.observation }, { observation: "" }, { text: "" }, { window: 12 }, { pid: 7 }, { app: "Other" },
      { frame: undefined }, { frame: { ...sample, window: 18 } }, { frame: { ...sample, time: 23 } },
      { receipt: undefined }, { receipt: { dispatch: "not_sent" } }, { receipt: { dispatch: "unreported" } },
      { receipt: { dispatch: "sent", no_replay: true } }, { receipt: { dispatch: "uncertain" } },
    ] as Partial<View>[]) expect(reassessKey(first, { ...next, ...change }, key)).toBe(false);
    expect(reassessKey(first, next, set)).toBe(false);
    expect(reassessKey(first, next, { ...key, hold: 300 })).toBe(false);
  });
});
