import { describe, expect, it } from "vitest";
import type { View } from "../src/main/side-dive/contract.js";
import { compactTree, scrollGeometry } from "../src/main/side-dive/quick.js";
import { scrollReceipt } from "../src/main/side-dive/scroll.js";

function fixture(value: number): View {
  return {
    app: "app", pid: 7, window: 9, observation: "A", rect: [-400, 50, 500, 400],
    elements: {"1":[480, 30, 20, 350]}, text: "", imageSize: [1000,800],
    scrollBars: {"1":{vertical:true,value,thumb:[484, 40+value*220, 12, 100]}},
  };
}
const down={op:"scroll", direction:"down",pages:1} as const;

describe("observed scrolling", () => {
  it("reports the actual thumb center and track in the current picture, independent of backing scale",()=>{
    expect(scrollGeometry(fixture(0))).toEqual([{index:"1",axis:"vertical",value:0,thumbCenter:[980,225],trackStart:[980,78],trackEnd:[980,948]}]);
    expect(scrollGeometry(fixture(1))?.[0].thumbCenter).toEqual([980,775]);
    const v=fixture(0.5);
    v.scrollBars!["1"].thumb = [1,2,12,100];
    expect(compactTree(v)).not.toHaveProperty("scrollBars");
    delete v.scrollBars;
    expect(compactTree(v)).not.toHaveProperty("scrollBars");
  });
  it("describes the visible text separately from the editor contents",()=>{
    const v=fixture(0);
    v.text="Title";
    v.visibleText={index:"7",start:22,end:38,excerpt:"middle"};
    expect(compactTree(v)).toMatchObject({tree:"Title",visibleText:{start:22,end:38,excerpt:"middle"}});
  });
  it("requires the same bar and signed movement before claiming a scroll",()=>{
    expect(scrollReceipt(down,fixture(0),fixture(0.4),true)).toBe("Scrolled");
    expect(scrollReceipt(down,fixture(1),fixture(1),true)).toBe("Already at the bottom");
    expect(scrollReceipt({...down,direction:"up"},fixture(0),fixture(0),false)).toBe("已经到顶部了");
    for(const next of [undefined,fixture(0.3),fixture(0),{...fixture(1),window:10},{...fixture(1),pid:9},
      {...fixture(1),elements:{}},{...fixture(1),scrollBars:undefined}]){
      expect(scrollReceipt(down,fixture(0.3),next,true)).toBe("Scroll sent");
    }
  });
});
