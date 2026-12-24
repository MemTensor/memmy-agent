import { describe, expect, it } from "vitest";
import { landmarkPixels, matchLandmarks, resolveLandmarks } from "../src/main/side-dive/speech-landmarks.js";

describe("Read-only visual landmarks", () => {
  const table = [{ name: "a", x: 125, y: 250 }, { name: "b", x: 750, y: 500 }];
  const size = [1601, 801] as const;
  const main = [0, 0, 1300, 801];
  it("scales across the entire non-square raster before validating the main display", () => {
    const points = landmarkPixels({ points: table }, size, main)!;
    expect(points).toEqual([{ name: "a", x: 200, y: 200 }, { name: "b", x: 1200, y: 400 }]);
    expect(resolveLandmarks(points, { op: "move", target: 1 })).toEqual({ op: "move", x: 200, y: 200 });
    expect(resolveLandmarks(points, { op: "click", target: 2 })).toEqual({ op: "click", x: 1200, y: 400 });
    expect(resolveLandmarks(points, { op: "drag", source: 2, target: 1 }))
      .toEqual({ op: "drag", from: [1200, 400], to: [200, 200] });
  });
  it.each([{ x: 0, y: 0 }, { x: 208, y: 111 }, { x: 1288, y: 733 }])(
    "keeps the exact sampled position independent of object order and button choice (%#)", pointer => {
      const action = { op: "click", button: "right", modifiers: ["option"], count: 2 };
      const ref = { ...action, target: 0 };
      const expected = { ...action, ...pointer, cursor: "observed" };
      expect(resolveLandmarks(table, ref, pointer)).toEqual(expected);
      expect(matchLandmarks([...table].reverse(), "Move on", ref, pointer)?.result.displayCommand).toEqual(expected);
      expect(resolveLandmarks(table, ref)).toBeUndefined();
      expect(resolveLandmarks(table, { ...ref, target: 1 }, pointer)).toEqual({ ...action, x: 125, y: 250 });
      expect(resolveLandmarks(table, { ...ref, modifiers: ["unknown"] }, pointer)).toBeUndefined();
      expect(resolveLandmarks(table, { ...ref, button: "unknown" }, pointer)).toBeUndefined();
      expect(resolveLandmarks(table, { op: "drag", source: 0, target: 2, button: "middle", modifiers: ["shift"] }, pointer))
        .toEqual({ op: "drag", button: "middle", modifiers: ["shift"], from: [pointer.x, pointer.y],
          to: [750, 500], cursor: "observed" });
      expect(resolveLandmarks(table, { op: "drag", source: 2, target: 0 }, pointer))
        .toEqual({ op: "drag", from: [750, 500], to: [pointer.x, pointer.y], cursor: "destination" });
      expect(resolveLandmarks(table, { op: "drag", source: 0, target: 0 }, pointer)).toBeUndefined();
    });
  it.each(["click", "move"] as const)("resolves one position for %s without completing a partial drag", op => {
    const pointer = { x: 81, y: 69 };
    for (const target of [0, 1, 2]) {
      const command = resolveLandmarks(table, { op, target }, pointer);
      expect(command).toBeDefined();
      expect(resolveLandmarks(table, { op, source: target }, pointer)).toEqual(command);
      expect(matchLandmarks(table, "Proceed", { op, source: target }, pointer)?.result.displayCommand).toEqual(command);
      expect(resolveLandmarks(table, { op, source: 1, target }, pointer)).toBeUndefined();
      expect(resolveLandmarks(table, { op: "drag", source: target }, pointer)).toBeUndefined();
      expect(resolveLandmarks(table, { op: "drag", target }, pointer)).toBeUndefined();
    }
    expect(resolveLandmarks(table, { op, source: 0 })).toBeUndefined();
    expect(resolveLandmarks(table, { op, source: -1 }, pointer)).toBeUndefined();
    expect(resolveLandmarks(table, { op, source: 3 }, pointer)).toBeUndefined();
  });
  it("distinguishes an invalid reply from a point outside the main display without logging the labels", () => {
    const rejected: string[] = [];
    const record = (reason: string) => { rejected.push(reason); };
    landmarkPixels({ points: table }, size, main, record);
    landmarkPixels({ points: [] }, size, main, record);
    landmarkPixels({ points: table }, size, [0, 0, 800, 801], record);
    expect(rejected).toEqual(["invalid_points", "outside_main"]);
  });
  it.each([[], [...table, { name: "preview", x: 900, y: 50 }], Array(9).fill(table[0]),
    [{ ...table[0], x: -1 }], [{ ...table[0], y: 1001 }], [{ ...table[0], op: "click" }]].map(points => ({ points })))(
    "drops an invalid observation without shifting the indexes (%#)", ({ points }) => {
      expect(landmarkPixels({ points }, size, main)).toBeUndefined();
    });
  it.each([{ op: "click", target: 0 }, { op: "click", target: 3 }, { op: "move", target: 1, x: 20, y: 90 },
    { op: "click", target: 1, count: 4 }, { op: "drag", source: 1, target: 1 }, { op: "drag", target: 1 },
    { op: "drag", source: 3, target: 1 }, { op: "key", key: "enter" }, { op: "defer" }])(
    "declines incomplete, ambiguous and non-reference proposals (%#)", input => {
      expect(resolveLandmarks(table, input)).toBeUndefined();
    });
});

describe("Live landmark references", () => {
  const table = [{ name: "浅紫色活动日历", x: 88, y: 80 }, { name: "橙色周报", x: 230, y: 190 }];
  const draft = "移到浅紫色。";
  const complete = "移到浅紫色活动日历";
  const ref = { op: "move", target: 1 };
  it("binds a prediction only to the observed revision", () => {
    const match = matchLandmarks(table, draft, ref)!;
    expect(match.words).toBe("移到浅紫色");
    expect(match.result.displayCommand).toEqual({ op: "move", x: 88, y: 80 });
    expect(match.words).not.toEqual(complete);
  });
  it.each(["移到橙色周报", "移到浅紫色日历", complete + "先别动", complete + "？", complete + " 再打开"])(
    "does not reuse an unrelated or extended instruction (%s)", full => {
      const points = [{ ...table[0], name: table[0].name + "？" }, table[1]];
      expect(matchLandmarks(points, draft, ref)?.words).not.toEqual(full);
    });
  it("keeps the model's chosen ID even when another object has the same label", () => {
    const similar = { ...table[1], name: "浅紫色周报" };
    expect(matchLandmarks([table[0], similar], draft, ref)?.words).not.toEqual(complete);
    const both = [table[0], { ...similar, name: table[0].name }];
    expect(matchLandmarks(both, draft, ref)?.result.displayCommand).toEqual({ op: "move", x: 88, y: 80 });
    expect(matchLandmarks(both, "选择下面那个", { op: "click", target: 2 })?.result.displayCommand)
      .toEqual({ op: "click", x: 230, y: 190 });
    expect(matchLandmarks(both, "drag the lower one onto the upper one", { op: "drag", source: 2, target: 1 })?.result.displayCommand)
      .toEqual({ op: "drag", from: [230, 190], to: [88, 80] });
    expect(matchLandmarks(both, draft, { op: "defer" })).toBeUndefined();
  });
  it.each([{ ...ref, x: 10 }, { ...ref, suffix: "活动日历" }, { ...ref, target: 3 }, { op: "delete", target: 1 },
    { op: "drag", target: 2 }, { op: "click", target: 0 }, { op: "defer" }])(
    "rejects a malformed or unsupported proposal (%#)", proposal => {
      expect(matchLandmarks(table, draft, proposal)).toBeUndefined();
    });
});

describe("independent approach to a first contact", () => {
  const points = [{ name: "Inbox", x: 71, y: 64 }, { name: "Today", x: 201, y: 98 }];
  const partial = { op: "origin", source: 1 };
  it("carries a read-only point, never a movement or press grant", () => {
    const seen = matchLandmarks(points, "Move Inbox to the", partial);
    expect(seen?.origin).toEqual([71, 64]);
    expect(seen?.result.displayCommand).toBeUndefined();
    expect(resolveLandmarks(points, partial)).toBeUndefined();
    const duplicate = [points[0], { ...points[1], name: "Inbox" }];
    expect(matchLandmarks(duplicate, "Move the left Inbox", partial)?.origin).toEqual([71, 64]);
    expect(matchLandmarks(duplicate, "Move the right Inbox", { op: "origin", source: 2 })?.origin).toEqual([201, 98]);
  });
  it.each([{ ...partial, source: 3 }, { ...partial, source: 0 }, { ...partial, target: 2 }, { ...partial, x: 15 }])(
    "rejects ambiguous or malformed origin (%#)", value => {
      expect(matchLandmarks(points, "Move Inbox", value)).toBeUndefined();
    });
});
