import { describe, expect, it } from "vitest";
import type { Control, View } from "../src/main/side-dive/contract.js";
import { beforeInput, switchEffects } from "../src/main/side-dive/context.js";
import { compactTree, dragLandmarks } from "../src/main/side-dive/quick.js";

const toggle: Control = { title: "Preview", role: "AXCheckBox", disabled: false, press: true };
const button = { ...toggle, role: "AXButton", title: "Close" };
function view(controls?: View["controls"], text = "Window contents"): View {
  return {
    app: "Editor",
    window: 9,
    pid: 17,
    observation: "observation-token",
    rect: [0, 0, 480, 320],
    imageSize: [480, 320],
    elements: {},
    controls,
    text,
  };
}

describe("compact AX checkbox observations", () => {
  it("keeps existing control tuples and includes all three native states, including zero", () => {
    const initial = view({
      1: { ...toggle, toggleState: 0 },
      2: { ...toggle, toggleState: 1 },
      3: { ...toggle, disabled: true, toggleState: 2 },
      4: button,
    });
    expect(compactTree(initial)).toEqual({
      controls: [
        ["1", "AXCheckBox", "Preview"],
        ["2", "AXCheckBox", "Preview"],
        ["3", "AXCheckBox", "Preview", "disabled"],
        ["4", "AXButton", "Close"],
      ],
      tree: initial.text,
      toggleStates: { 1: 0, 2: 1, 3: 2 },
    });
  });

  it("omits unknown states, other roles and controls outside the compact list", () => {
    expect(compactTree(view())).toStrictEqual({ controls: [], tree: "Window contents" });
    const v = view(
      {
        1: toggle,
        2: { ...toggle, toggleState: -1 },
        3: { ...toggle, toggleState: 3 },
        4: { ...toggle, toggleState: 0.5 },
        5: { ...button, toggleState: 1 },
      },
      "1 checkbox Preview, Value: on",
    );
    expect(compactTree(v)).not.toHaveProperty("toggleStates");
    const full = Object.fromEntries(Array.from({ length: 170 }, (_, i) => [i, button]));
    const result = compactTree(view({ ...full, 170: { ...toggle, toggleState: 1 } }));
    expect(result.controls).toHaveLength(170);
    expect(result).not.toHaveProperty("toggleStates");
  });

  it("reports only the observed native switch state when indices change", () => {
    const initial = view({ 3: { ...toggle, toggleState: 1 } });
    const observed = view({ 5: { ...toggle, toggleState: 0 } });
    expect(compactTree(initial).toggleStates).toEqual({ 3: 1 });
    expect(compactTree(observed).toggleStates).toEqual({ 5: 0 });
    expect(compactTree(view({ 5: { ...toggle, toggleState: 2 } })).toggleStates).toEqual({ 5: 2 });
    expect(compactTree(view({ 5: { ...toggle, toggleState: undefined } }))).not.toHaveProperty("toggleStates");
  });
});

describe("switch state across a dispatch", () => {
  function sample(index: string, toggleState?: number): View {
    const v = view({ [index]: { ...toggle, toggleState } });
    v.elements[index] = [30, 40, 20, 12];
    return v;
  }

  it("distinguishes unchanged, off and unknown states even if the index is reassigned", () => {
    const before = beforeInput(sample("3", 1));
    expect(switchEffects(before, sample("5", 1))).toEqual({ "5": { before: 1, after: 1 } });
    expect(switchEffects(before, sample("7", 0))).toEqual({ "7": { before: 1, after: 0 } });
    expect(switchEffects(before, sample("5"))).toBeUndefined();
    expect(switchEffects(beforeInput(sample("3", 0)), sample("7", 2))).toEqual({ "7": { before: 0, after: 2 } });
  });

  it("does not attribute a switch in another app, window or location to the action", () => {
    const before = beforeInput(sample("3", 1));
    const next = sample("3", 0);
    for (const patch of [{ pid: 18 }, { app: "Other" }, { window: 92 }])
      expect(switchEffects(before, { ...next, ...patch })).toBeUndefined();
    next.elements["3"] = [31, 40, 20, 12];
    expect(switchEffects(before, next)).toBeUndefined();
  });

  it("omits ambiguous switches on either side of the input", () => {
    const one = sample("3", 1);
    const two = sample("4", 0);
    two.elements["5"] = two.elements["4"];
    two.controls!["5"] = { ...toggle, toggleState: 2 };
    expect(switchEffects(beforeInput(one), two)).toBeUndefined();
    expect(switchEffects(beforeInput(two), one)).toBeUndefined();
  });
});

describe("observed control geometry", () => {
  it("reports normalized rectangles independently of the control names", () => {
    const current = view({ 1: button, 2: { ...button, disabled: true } });
    current.elements = { 1: [0, 0, 240, 160], 2: [240, 160, 240, 160] };
    expect(dragLandmarks(current)).toBeUndefined();
    current.image = "data:image/png;base64,AAAA";
    expect(dragLandmarks(current)?.rows).toEqual([[1, 250, 250, 500, 500]]);
    current.controls!["1"] = { ...button, title: "Drag to archive" };
    expect(dragLandmarks(current)?.rows).toEqual([[1, 250, 250, 500, 500]]);
    expect(dragLandmarks(current)).not.toHaveProperty("timeAxes");
  });
});

describe("open menu commands", () => {
  it("keeps transient menu actions without inventing client coordinates or dropping them from a delta", () => {
    const many = Object.fromEntries(Array.from({ length: 190 }, (_, i) => [String(i + 1), button]));
    const entry = { ...button, role: "AXMenuItem", menu: "Edit", title: "Find…", shortcut: "cmd+f", marked: false };
    const current = view({
      ...many,
      203: entry,
      205: { ...entry, disabled: true, press: false, marked: true, title: "Reopen" },
    }, "updated");
    const result = compactTree(current);
    expect(result.controls).toHaveLength(170);
    expect(result.controls.slice(0, 3)).toEqual([
      ["203", "AXMenuItem", "Find…", { menu: "Edit", shortcut: "cmd+f", checked: false }],
      ["205", "AXMenuItem", "Reopen", "disabled", { menu: "Edit", shortcut: "cmd+f", checked: true }],
      ["1", "AXButton", "Close"],
    ]);
    expect(current.elements).toEqual({});
    expect(compactTree(view(many)).controls[0]).toEqual(["1", "AXButton", "Close"]);
  });

  it("distinguishes native foreground controls without exposing the private window chain", () => {
    const current = view({ 1: { ...button, role: "AXTextField" } }, "AXMenuItem Active sheet");
    expect(compactTree(current)).not.toHaveProperty("openMenu");
    expect(compactTree(current)).not.toHaveProperty("activeSheet");
    current.liveSheet = [9, 931675];
    const sheet = compactTree(current);
    expect(sheet).toMatchObject({ activeSheet: true });
    expect(JSON.stringify(sheet)).not.toMatch(/liveSheet|931675/);
    current.controls!["2"] = { ...button, role: "AXMenuItem", menu: "Edit" };
    expect(compactTree(current)).toMatchObject({ openMenu: true });
    expect(compactTree(current)).not.toHaveProperty("activeSheet");
    delete current.controls!["2"]!.menu;
    expect(compactTree(current)).not.toHaveProperty("openMenu");
  });

  it("reports the native filename field without a shortcut or workflow", () => {
    const field = { ...button, title: "Name", role: "AXTextField", press: false };
    const v = view({ 4: field }, "Save As • cmd+shift+g");
    v.elements["4"] = [5, 6, 200, 21];
    const focus = { app: v.app, pid: v.pid, targetWindowID: v.window, observationID: v.observation,
      index: "4", role: field.role };
    expect(compactTree(v)).not.toHaveProperty("savePanel");
    const current = { ...v, liveFocus: focus, liveSheet: [v.window, 91037], saveNameIndex: "4" };
    const tree = compactTree(current);
    expect(tree.savePanel).toEqual({ filenameIndex: "4" });
    expect(JSON.stringify(tree)).not.toMatch(/91037|saveNameIndex|saveAsNameTextField/);
    for (const change of [
      { liveFocus: { ...focus, observationID: "old" } }, { liveFocus: undefined },
      { liveSheet: [9, 41, 58] }, { liveSheet: [21, 33] }, { liveSheet: undefined },
      { saveNameIndex: undefined }, { saveNameIndex: "3" }, { elements: {} },
      { controls: { 4: { ...field, disabled: true } } },
      { controls: { 4: field, 5: { ...button, role: "AXMenuItem", menu: "Edit" } } },
    ] as Partial<View>[]) expect(compactTree({ ...current, ...change })).not.toHaveProperty("savePanel");
  });

  it("does not infer open menus from ordinary menu items or shortcut-like text", () => {
    const current = view({
      1: { ...button, menu: "File", shortcut: "cmd+w" },
      2: { ...button, role: "AXMenuItem", shortcut: "cmd+f" },
    });
    expect(compactTree(current).controls).toEqual([["1", "AXButton", "Close"], ["2", "AXMenuItem", "Close"]]);
  });
});

describe("current AX keyboard focus", () => {
  function sample(index = "4", observation = "current", role = "AXCheckBox") {
    const v = view({ [index]: { ...toggle, role } }, "x".repeat(17000) + "\nThe focused UI element is 4");
    v.observation = observation;
    v.liveFocus = { app: v.app, pid: v.pid, targetWindowID: v.window, observationID: observation, index, role };
    v.elements[index] = [30, 40, 20, 12];
    return v;
  }

  it("preserves only current index and role when the text tree is truncated", () => {
    const result = compactTree(sample());
    expect(result.tree).toHaveLength(16000);
    expect(result.tree).not.toContain("focused UI");
    expect(result.keyboardFocus).toStrictEqual({ index: "4", role: "AXCheckBox" });
    expect(compactTree(sample("0", "next", "AXWindow")).keyboardFocus).toStrictEqual({ index: "0", role: "AXWindow" });
  });

  it("rejects copied metadata across observations, apps, windows, menus, roles and hidden controls", () => {
    const v = sample();
    const many = Object.fromEntries(Array.from({ length: 170 }, (_, i) => [String(i), button]));
    const beyond = sample("170");
    beyond.controls = { ...many, ...beyond.controls };
    const menu = { ...button, role: "AXMenuItem", title: "Copy", menu: "Edit" };
    for (const next of [
      beyond, { ...v, observation: "new" }, { ...v, app: "Other" }, { ...v, pid: 1 }, { ...v, window: 4 },
      { ...v, controls: { 4: button } }, { ...v, controls: {} }, { ...v, elements: {} },
      { ...v, controls: { ...v.controls, 7: menu } },
      { ...v, elements: { 4: [-1, 25, 40, 50] as [number, number, number, number] } },
    ]) expect(compactTree(next)).not.toHaveProperty("keyboardFocus");
  });

  it("reports the current focus without reusing prior metadata", () => {
    const before = sample("4", "private-first");
    const after = sample("6", "private-second", "AXButton");
    after.text = "button changed";
    after.controls!["4"] = toggle;
    const seen = [before, after, { ...after, observation: "another" }].map(next => {
      const tree = compactTree(next);
      expect(JSON.stringify(tree)).not.toMatch(/liveFocus|private-first|private-second/);
      return tree.keyboardFocus;
    });
    expect(seen).toStrictEqual([{ index: "4", role: "AXCheckBox" }, { index: "6", role: "AXButton" }, undefined]);
  });
});
