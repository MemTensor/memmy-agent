import { describe, expect, it } from "vitest";
import { type View } from "../src/main/side-dive/contract.js";
import { dragLandmarks } from "../src/main/side-dive/quick.js";

const view: View = {
  app: "Grid",
  window: 51,
  pid: 17,
  observation: "frame",
  rect: [125, 90, 800, 500],
  imageSize: [1600, 1000],
  image: "data:image/jpeg;base64,YWI=",
  text: "3 item Red\\n4 item Blue",
  elements: {
    "1": [0, 0, 800, 500],
    "3": [40, 50, 160, 40],
    "4": [40, 130, 160, 40],
    "5": [10, -4, 200, 90],
    "6": [10, 100, 12, 40],
    "7": [Infinity, 2, 20, 10],
  },
  controls: {
    "3": { role: "AXStaticText", title: "Red", disabled: false, press: false },
    "6": { role: "AXButton", title: "Close", disabled: true, press: true },
  },
};

describe("current-window drag evidence", () => {
  it("keeps the grid normalized to the window on a scaled display", () => {
    expect(dragLandmarks(view)?.rows).toEqual([
      [3, 150, 140, 200, 80],
      [4, 150, 300, 200, 80],
    ]);
    expect(dragLandmarks({ ...view, text: "" })?.rows).toEqual(dragLandmarks(view)?.rows);
    expect(dragLandmarks({ ...view, image: undefined })).toBeUndefined();
  });
});
