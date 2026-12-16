import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { nativePrivacyFixture } from "./native-privacy-fixture.js";

const helper = vi.hoisted(() => ({
  events: [] as Record<string, any>[],
  afterEvent: undefined as ((index: number) => void) | undefined,
  onCommand: undefined as ((command: string, args: string[]) => void) | undefined,
}));
vi.mock("../../../../src/tools/computer-history/mac/native-helper.js", () => ({
  historyNativeCommand: async () => ({ binary: "/fixture/human-recorder", args: [], managed: false }),
}));
vi.mock("node:child_process", async () => {
  const actual = await vi.importActual<typeof import("node:child_process")>("node:child_process");
  const { promisify } = await import("node:util");
  const execFile = vi.fn();
  Object.defineProperty(execFile, promisify.custom, {
    value: async (command: string, args: string[]) => {
      helper.onCommand?.(command, args);
      return { stdout: JSON.stringify({ inputMonitoring: true, screenRecording: true,
        accessibility: true, mainDisplayWidth: 100, mainDisplayHeight: 100 }), stderr: "" };
    },
  });
  return {
    ...actual,
    execFile,
    spawn: () => {
      const child = Object.assign(new EventEmitter(), {
        stdout: new PassThrough(), stderr: new PassThrough(), killed: false,
        kill() { this.killed = true; return true; },
      });
      setImmediate(async () => {
        for (const [index, event] of helper.events.entries()) {
          child.stdout.write(`${JSON.stringify(event)}\n`);
          await new Promise<void>((resolve) => setImmediate(resolve));
          helper.afterEvent?.(index);
        }
        child.stdout.end();
        child.emit("exit", 0, null);
        child.emit("close", 0, null);
      });
      return child;
    },
  };
});

// Reuse the synthetic native stream for both standalone and subscribed writers.
vi.mock("../../../../src/tools/desktop-capture/native-observer-input.js", async () => {
  const { spawn } = await import("node:child_process");
  return { subscribeNativeObserver: () => spawn("fixture") };
});

import { runDemonstration } from "../../../../src/tools/plugin-host/record-demonstration.js";
import { run } from "../../../../src/tools/computer-history/mac/record-human-history.js";

const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
let directory: string;
let existingSignals: Map<string, ((...args: unknown[]) => unknown)[]>;
beforeEach(() => {
  helper.afterEvent = undefined;
  helper.onCommand = undefined;
  directory = fs.mkdtempSync(path.join(os.tmpdir(), "recorder-ingest-"));
  Object.defineProperty(process, "platform", { ...platform, value: "darwin" });
  vi.spyOn(console, "log").mockImplementation(() => {});
  existingSignals = new Map(["SIGINT", "SIGTERM"].map((signal) => [signal, process.listeners(signal)]));
});
afterEach(() => {
  for (const [signal, original] of existingSignals) {
    for (const listener of process.listeners(signal)) {
      if (!original.includes(listener)) process.removeListener(signal, listener);
    }
  }
  vi.unstubAllEnvs();
  Object.defineProperty(process, "platform", platform);
  fs.rmSync(directory, { recursive: true, force: true });
});

const app = { name: "Notes", bundleIdentifier: "com.apple.Notes", secureInput: false };
const stableLines = Array.from({ length: 10 }, (_, index) => `AXStaticText||Stable ${index}|||`);
const full = { mode: "fullTree", windowKey: "fixture-window", text: [...stableLines, "AXStaticText||Original document|||"].join("\n") };
const first = { mode: "diffFromPrevious", windowKey: full.windowKey, text: "+ AXStaticText||First change|||" };
const second = { mode: "diffFromPrevious", windowKey: full.windowKey, text: "+ AXStaticText||Second change|||" };
const third = { mode: "diffFromPrevious", windowKey: full.windowKey, text: "+ AXStaticText||Shortcut result|||" };
const firstTree = { ...full, text: `${full.text}\n${first.text.slice(2)}` };
const secondTree = { ...full, text: `${firstTree.text}\n${second.text.slice(2)}` };
const thirdTree = { ...full, text: `${secondTree.text}\n${third.text.slice(2)}` };
async function record(policy?: unknown, { screenshots = false, flags = [] as string[], recorder = run } = {}) {
  const output = path.join(directory, "events.jsonl");
  const args = ["node", "test", "--out", output, ...flags];
  if (!screenshots) args.push("--no-screenshots");
  if (policy) {
    const settingsFile = path.join(directory, "settings.json");
    fs.writeFileSync(settingsFile, JSON.stringify(policy));
    args.push("--observation-settings", settingsFile);
  }
  await recorder(args);
  return fs.readFileSync(output, "utf8").trim().split("\n").map((line) => JSON.parse(line));
}

test("persists startup fullTree and every diff across input bursts and shortcuts", async () => {
  helper.events = [
    { kind: "session.started", app, ax: full },
    { kind: "keyboard.text_input", app, keyboard: { text: "a" }, ax: firstTree },
    { kind: "keyboard.text_input", app, keyboard: { text: "b" }, ax: secondTree },
    { kind: "keyboard.text_input", app, keyboard: { text: "c" } },
    { kind: "keyboard.shortcut", app, keyboard: { keyEquivalent: "c", modifiers: ["cmd"] }, ax: thirdTree },
  ];
  const events = await record();
  assert.deepEqual(events.filter((event) => event.ax).map((event) => event.ax), [full, first, second, third]);
  assert.equal(events.find((event) => event.eventType === "text_input").details.characterCount, 3);
  assert.equal(events.find((event) => event.eventType === "recording_started").ax.mode, "fullTree");
});

test("keeps the authorized tree baseline across focus-only action envelopes", async () => {
  helper.events = [
    { kind: "session.started", app, ax: full },
    { kind: "mouse.click", app, ax: { windowKey: full.windowKey, focused: { role: "AXButton", title: "Allowed control" } } },
    { kind: "sampling.changed", app, ax: firstTree },
  ];
  const events = await record();
  assert.deepEqual(events.filter((event) => event.ax).map((event) => event.ax), [full, first]);
});

test("excludes a blocked CLI context URL from raw metadata", async () => {
  helper.events = [];
  const events = await record({ observation: {
    defaultApplicationBehavior: "observe", defaultURLBehavior: "observe",
    rules: [{ scope: "url", urlDomain: "bank.com", behavior: "do_not_observe" }],
  } }, { flags: ["--context-url", "https://bank.com/SECRET_CONTEXT"] });
  assert.equal(events[0].contextUrl, undefined);
  assert.equal(JSON.stringify(events).includes("SECRET_CONTEXT"), false);
});

test("drops an excluded website and unverifiable address, then rebases on an allowed website", async () => {
  const browser = { ...app, bundleIdentifier: "com.google.Chrome" };
  helper.events = [
    { kind: "session.started", app: browser, window: { url: "https://bank.com" }, ax: full },
    { kind: "keyboard.text_input", app: browser, window: { url: "https://bank.com" }, keyboard: { text: "x" }, ax: firstTree },
    { kind: "keyboard.shortcut", app: browser, window: { browser: true }, keyboard: { keyEquivalent: "c", modifiers: ["cmd"] }, ax: secondTree },
    { kind: "mouse.click", app: browser, window: { browser: true, url: "https://example.com" }, ax: thirdTree },
  ];
  const events = await record({ observation: {
    defaultApplicationBehavior: "observe", defaultURLBehavior: "observe",
    rules: [{ scope: "url", urlDomain: "bank.com", behavior: "do_not_observe" }],
  } }, { flags: ["--capture-text"] });
  assert.deepEqual(events.filter((event) => event.ax).map((event) => event.ax), [thirdTree]);
  assert.equal(events.filter((event) => event.eventType === "key_press").length, 0);
  assert.deepEqual(events.filter((event) => event.eventType === "page_context").map((event) => event.details.url), ["https://example.com"]);
});

test("records browser windows whatever their private state, but never secure text input", async () => {
  const chrome = { ...app, bundleIdentifier: "com.google.Chrome" };
  const page = { browser: true, title: "Private browsing page", url: "https://private-page.example/" };
  helper.events = [
    { kind: "keyboard.text_input", app: { ...app, secureInput: true }, keyboard: { text: "SECURE_INPUT_PROBE" } },
    { kind: "mouse.click", app: chrome, window: page,
      mouse: { target: { role: "AXButton", title: "Page target" } }, ax: full },
    { kind: "keyboard.text_input", app: chrome, window: page,
      keyboard: { text: "typed in the page", target: { role: "AXTextField" } }, ax: firstTree },
  ];
  const events = await record(undefined, { flags: ["--capture-text"] });
  assert.equal(JSON.stringify(events).includes("SECURE_INPUT_PROBE"), false);
  assert.equal(events.some((event) => event.eventType === "mouse_click"
    && event.details?.accessibility?.title === "Page target"), true);
  assert.deepEqual(events.filter((event) => event.eventType === "page_context").map((event) => event.details.url),
    ["https://private-page.example/"]);
  assert.deepEqual(events.filter((event) => event.eventType === "text_input").map((event) => event.details.text),
    ["typed in the page"]);
});

test("does not record content when the app identity cannot be checked against exclusions", async () => {
  helper.events = [
    { kind: "mouse.click", app: { ...app, bundleIdentifier: "unknown" }, ax: full,
      mouse: { target: { role: "AXButton", title: "UNIDENTIFIED_APP_CONTENT" } } },
    { kind: "keyboard.text_input", app: { name: "Unknown" }, keyboard: {
      text: "UNIDENTIFIED_TYPED_CONTENT", target: { role: "AXTextField" },
    } },
    { kind: "mouse.click", app, ax: full,
      mouse: { target: { role: "AXButton", title: "Allowed button" } } },
  ];
  const events = await record(undefined, { flags: ["--capture-text"] });
  assert.doesNotMatch(JSON.stringify(events), /UNIDENTIFIED_APP_CONTENT|UNIDENTIFIED_TYPED_CONTENT/);
  assert.equal(events.some((event) => event.eventType === "mouse_click"
    && event.details?.accessibility?.title === "Allowed button"), true);
});

test("retains ordinary typing and selection in an observed app but never password input", async () => {
  const textTarget = { role: "AXTextArea", description: "Chat composer" };
  const passwordTarget = { role: "AXTextField", subrole: "AXSecureTextField" };
  helper.events = [
    { kind: "keyboard.text_input", app, keyboard: { text: "hello", target: textTarget } },
    { kind: "keyboard.text_input", app, keyboard: { text: "PASSWORD_PROBE", target: passwordTarget } },
    { kind: "selection.changed", app, selection: { selectedText: "selected note", target: textTarget } },
    { kind: "selection.changed", app, selection: { selectedText: "SELECTED_PASSWORD_PROBE", target: passwordTarget } },
  ];
  const events = await record(allow, { flags: ["--capture-text"] });
  assert.deepEqual(events.filter((event) => event.eventType === "text_input")
    .map((event) => event.details.text), ["hello"]);
  assert.deepEqual(events.filter((event) => event.eventType === "selection_changed")
    .map((event) => event.details.text), ["selected note"]);
  assert.equal(JSON.stringify(events).includes("PASSWORD_PROBE"), false);
});

test("an explicit allow-app restricts retained text in a manual capture", async () => {
  const target = { role: "AXTextField", description: "Composer" };
  const otherApp = { ...app, name: "DingTalk", bundleIdentifier: "com.alibaba.DingTalkMac" };
  helper.events = [
    { kind: "keyboard.text_input", app: otherApp, keyboard: { text: "other text", target } },
    { kind: "keyboard.text_input", app, keyboard: { text: "allowed text", target } },
  ];
  const events = await record(allow, { flags: ["--capture-text", "--allow-app", app.bundleIdentifier] });
  assert.deepEqual(events.filter((event) => event.eventType === "text_input")
    .map((event) => [event.details.text, event.details.redacted]), [
      ["[REDACTED]", true], ["allowed text", false],
    ]);
});

test("a legacy helper cannot persist a private minimized window title through a foreground Dock click or drag", async () => {
  const privateWindow = {
    role: "AXDockItem", subrole: "AXMinimizedWindowDockItem",
    title: "微博 – 随时随地发现新鲜事", value: "https://weibo.com/",
    ancestors: [{ role: "AXApplication", title: "Dock" }],
  };
  helper.events = [
    { kind: "mouse.click", app, mouse: { target: privateWindow, button: "left" } },
    { kind: "mouse.context_menu", app, mouse: { target: privateWindow } },
    { kind: "mouse.drag", app, mouse: { origin: { element: privateWindow },
      destination: { element: { role: "AXButton", title: "Allowed drop target" } } } },
    { kind: "mouse.click", app, mouse: { target: { role: "AXButton", title: "Allowed button" } } },
  ];
  const events = await record();
  assert.equal(/微博|weibo\.com|MinimizedWindowDockItem/u.test(JSON.stringify(events)), false);
  assert.deepEqual(events.find((event) => event.eventType === "mouse_click").details.accessibility, { role: "AXUnknown" });
  assert.deepEqual(events.find((event) => event.eventType === "mouse_drag").details.origin, { role: "AXUnknown" });
  assert.equal(JSON.stringify(events).includes("Allowed drop target"), true);
  assert.equal(JSON.stringify(events).includes("Allowed button"), true);
});

const allow = { observation: {
  defaultApplicationBehavior: "observe", defaultURLBehavior: "observe", rules: [],
} };
const chrome = { ...app, bundleIdentifier: "com.google.Chrome" };
const window = { browser: true, url: "https://example.com" };
const searchTarget = { role: "AXSearchField", description: "Search" };
const ordinaryTarget = { role: "AXTextField", description: "Customer ID" };

test.each([
  { scope: "app", bundleID: "com.google.Chrome", behavior: "do_not_observe" },
  { scope: "url", urlDomain: "example.com", behavior: "do_not_observe" },
])("applies a live $scope exclusion to buffered keys and later AX events without restarting", async (rule) => {
  helper.events = [
    { kind: "keyboard.text_input", app: chrome, window, keyboard: { text: "buffered", target: ordinaryTarget } },
    { kind: "mouse.click", app: chrome, window, ax: firstTree },
    { kind: "mouse.click", app: chrome, window, ax: full },
  ];
  helper.afterEvent = (index) => {
    if (index < 2) fs.writeFileSync(path.join(directory, "settings.json"), JSON.stringify(index === 0
      ? { observation: { ...allow.observation, rules: [rule] } } : allow));
  };
  const events = await record(allow, { flags: ["--capture-text"] });
  assert.equal(events.some((event) => event.eventType === "text_input"), false);
  assert.deepEqual(events.filter((event) => event.ax).map((event) => event.ax), [full]);
  assert.equal(events.filter((event) => event.eventType === "mouse_click").length, 1);
});

test("drops buffered keys when settings become unreadable before the final flush", async () => {
  helper.events = [{ kind: "keyboard.text_input", app, keyboard: { text: "buffered", target: searchTarget } }];
  helper.afterEvent = () => fs.writeFileSync(path.join(directory, "settings.json"), "{");
  const events = await record(allow, { flags: ["--capture-search-text"] });
  assert.equal(events.some((event) => event.eventType === "text_input"), false);
});

test("removes an in-flight screenshot and its event when a new rule excludes the app", async () => {
  helper.events = [{ kind: "mouse.click", app }];
  const captured: string[] = [];
  helper.onCommand = (command, args) => {
    if (command !== "screencapture") return;
    const image = args.at(-1)!;
    captured.push(image);
    fs.writeFileSync(image, "synthetic screenshot bytes");
    fs.writeFileSync(path.join(directory, "settings.json"), JSON.stringify({ observation: {
      ...allow.observation, rules: [{ scope: "app", bundleID: app.bundleIdentifier, behavior: "do_not_observe" }],
    } }));
  };
  const events = await record(allow, { screenshots: true });
  assert.equal(captured.length, 1);
  assert.equal(captured.some((image) => fs.existsSync(image)), false);
  assert.equal(events.some((event) => event.eventType === "mouse_click" || event.screenshot), false);
});

test("uses each key's current target after Tab/window changes and keeps keyboard-focused searches", async () => {
  helper.events = [
    { kind: "mouse.click", app: chrome, mouse: { target: searchTarget } },
    { kind: "keyboard.shortcut", app: chrome, keyboard: { keyEquivalent: "tab" } },
    { kind: "keyboard.text_input", app: chrome, keyboard: { text: "private", target: ordinaryTarget } },
    { kind: "window.changed", app: chrome },
    { kind: "keyboard.text_input", app: chrome, keyboard: { text: "unknown", target: { role: "AXUnknown" } } },
    { kind: "keyboard.text_input", app: chrome, keyboard: { text: "real query", target: searchTarget } },
    { kind: "keyboard.text_input", app: chrome, keyboard: { text: "another private value", target: ordinaryTarget } },
  ];
  const events = await record(undefined, { flags: ["--capture-search-text"] });
  assert.deepEqual(events.filter((event) => event.eventType === "text_input").map((event) => ({
    text: event.details.text, redacted: event.details.redacted,
  })), [
    { text: "[REDACTED]", redacted: true },
    { text: "[REDACTED]", redacted: true },
    { text: "real query", redacted: false },
    { text: "[REDACTED]", redacted: true },
  ]);
});

test.runIf(platform.value === "darwin")("native snapshots cannot carry excluded baselines into permitted disk deltas, and queued focus cannot grant search access", async () => {
  const native = nativePrivacyFixture(directory);
  assert.equal(native.throttled, true);
  assert.equal(native.tapDidNoAXRead, true);
  assert.equal(native.blocked.mode, "fullTree");
  assert.equal(native.restored.mode, "fullTree");
  assert.equal(native.unchanged.mode, "fullTree");
  assert.deepEqual(native.keyboard.map((event: any) => event.keyboard.target.role), [
    "AXUnknown", "AXSearchField", "AXUnknown", "AXUnknown", "AXUnknown",
  ]);
  assert.deepEqual(native.keyboard[4].keyboard.target, { role: "AXUnknown" });
  const sameWindow = { browser: true, url: "https://example.com/", title: "Same document" };
  const blocked = { observation: { ...allow.observation,
    rules: [{ scope: "app", bundleID: chrome.bundleIdentifier, behavior: "do_not_observe" }],
  } };
  helper.events = [
    { kind: "session.started", app: chrome, window: sameWindow, ax: native.blocked },
    // A throttled native event after reallow has no AX; it cannot establish a baseline.
    { kind: "mouse.click", app: chrome, window: sameWindow },
    { kind: "mouse.click", app: chrome, window: sameWindow, ax: native.restored },
    { kind: "mouse.click", app: chrome, window: sameWindow, ax: native.unchanged },
    { kind: "mouse.click", app: chrome, window: sameWindow, ax: native.changed },
    { kind: "mouse.click", app: chrome, window: sameWindow, ax: native.otherWindow },
    ...native.keyboard.map((event: any) => ({ ...event, app: chrome, window: sameWindow })),
  ];
  helper.afterEvent = (index) => {
    if (index === 0) fs.writeFileSync(path.join(directory, "settings.json"), JSON.stringify(allow));
  };
  const events = await record(blocked, { flags: ["--capture-search-text"] });
  const snapshots = events.filter((event) => event.ax).map((event) => event.ax);
  assert.deepEqual(snapshots.map((ax) => ax.mode), ["fullTree", "diffFromPrevious", "fullTree"]);
  assert.equal(JSON.stringify(events).includes("SYNTHETIC_EXCLUDED_CUSTOMER_ID"), false);
  assert.deepEqual(snapshots[0], native.restored);
  // The permitted delta exactly reconstructs the second permitted tree.
  const reconstructed = new Set<string>(snapshots[0].text.split("\n"));
  for (const line of snapshots[1].text.split("\n")) {
    if (line.startsWith("- ")) reconstructed.delete(line.slice(2));
    else if (line.startsWith("+ ")) reconstructed.add(line.slice(2));
  }
  assert.deepEqual([...reconstructed], native.changed.text.split("\n"));
  const typed = events.filter((event) => event.eventType === "text_input");
  assert.deepEqual(typed.map((event) => [event.details.text, event.details.redacted]), [
    ["[REDACTED]", true], ["allowed query", false], ["[REDACTED]", true],
  ]);
  assert.equal(JSON.stringify(events).includes("SYNTHETIC_ORDINARY_FIELD_TEXT"), false);
}, 65_000);

test("rejects native diffs, even following a valid tree, and requires a fresh full baseline", async () => {
  helper.events = [
    { kind: "session.started", app, ax: full },
    { kind: "mouse.click", app, ax: { ...first, text: "- AXStaticText||EXCLUDED_LEGACY_VALUE|||" } },
    { kind: "mouse.click", app, ax: firstTree },
  ];
  const events = await record();
  assert.deepEqual(events.filter((event) => event.ax).map((event) => event.ax), [full, firstTree]);
  assert.equal(JSON.stringify(events).includes("EXCLUDED_LEGACY_VALUE"), false);
});

test("a policy change without an intervening excluded event requires a fresh full tree", async () => {
  helper.events = [
    { kind: "session.started", app, ax: full },
    { kind: "mouse.click", app },
    { kind: "mouse.click", app, ax: firstTree },
  ];
  helper.afterEvent = (index) => {
    if (index === 0) fs.writeFileSync(path.join(directory, "settings.json"), JSON.stringify({ observation: {
      ...allow.observation, rules: [{ scope: "app", bundleID: "other.app", behavior: "do_not_observe" }],
    } }));
  };
  const events = await record(allow);
  assert.deepEqual(events.filter((event) => event.ax).map((event) => event.ax), [full, firstTree]);
});

test("a failed final authorization invalidates an already committed baseline", async () => {
  helper.events = [{ kind: "mouse.click", app, ax: full }, { kind: "mouse.click", app, ax: firstTree }];
  let screenshots = 0;
  helper.onCommand = (command, args) => {
    if (command !== "screencapture") return;
    fs.writeFileSync(args.at(-1)!, "synthetic screenshot bytes");
    if (++screenshots === 1) fs.writeFileSync(path.join(directory, "settings.json"), JSON.stringify({ observation: {
      ...allow.observation, rules: [{ scope: "app", bundleID: app.bundleIdentifier, behavior: "do_not_observe" }],
    } }));
  };
  helper.afterEvent = (index) => {
    if (index === 0) fs.writeFileSync(path.join(directory, "settings.json"), JSON.stringify(allow));
  };
  const events = await record(allow, { screenshots: true });
  assert.deepEqual(events.filter((event) => event.ax).map((event) => event.ax), [full, firstTree]);
  assert.equal(events.filter((event) => event.eventType === "mouse_click").length, 1);
});

test("assigns buffered events to exactly one file across consecutive writer checkpoints", async () => {
  const ids = ["2026-11-25T01-00-00Z", "2026-11-25T01-10-00Z", "2026-11-25T01-20-00Z"];
  const outputs = ids.map(id => {
    const dir = path.join(directory, id);
    fs.mkdirSync(dir);
    return path.join(dir, "events.jsonl");
  });
  const control = new PassThrough();
  const previous = Object.getOwnPropertyDescriptor(process, "stdin")!;
  vi.stubEnv("MEMMY_HISTORY_CONTINUOUS_OUTPUT", "1");
  Object.defineProperty(process, "stdin", { configurable: true, value: control });
  helper.events = ["alpha", "bravo", "charlie"].map(text => ({ kind: "keyboard.text_input", app,
    keyboard: { text }, timestamp: new Date().toISOString() }));
  helper.afterEvent = index => {
    if (index < 2) control.write(JSON.stringify({ kind: "rotate", id: `00000000-0000-0000-0000-00000000000${index}`,
      title: ids[index + 1], eventsFile: outputs[index + 1] }) + "\n");
  };
  try {
    await run(["node", "test", "--out", outputs[0], "--no-screenshots", "--capture-text"]);
    for (const [index, output] of outputs.entries()) {
      const rows = fs.readFileSync(output, "utf8").trim().split("\n").map(line => JSON.parse(line));
      assert.equal(rows.filter(row => row.recordType === "human_history_metadata").length, 1);
      assert.deepEqual(rows.filter(row => row.eventType === "text_input").map(row => row.details.text),
        [["alpha", "bravo", "charlie"][index]]);
      if (index > 0) assert.equal(rows[1].details.checkpointId, `00000000-0000-0000-0000-00000000000${index - 1}`);
    }
  } finally {
    Object.defineProperty(process, "stdin", previous);
    control.destroy();
    vi.unstubAllEnvs();
  }
});

test.each([
  { stage: "candidate sync", failedSyncs: [1], failRollback: false, switched: false },
  { stage: "candidate sync and first rollback", failedSyncs: [1], failRollback: true, switched: false },
  { stage: "old file sync", failedSyncs: [2], failRollback: false, switched: true },
  { stage: "old file sync twice", failedSyncs: [2, 3], failRollback: false, switched: true },
])("retries $stage without duplicating checkpoint records or losing events", async ({ failedSyncs, failRollback, switched }) => {
  const outputs = ["2026-11-25T01-00-00Z", "2026-11-25T01-10-00Z"].map(id => {
    const dir = path.join(directory, id);
    fs.mkdirSync(dir);
    return path.join(dir, "events.jsonl");
  });
  const existing = JSON.stringify({ recordType: "existing_evidence" }) + "\n";
  fs.writeFileSync(outputs[1], existing);
  const control = new PassThrough();
  const previous = Object.getOwnPropertyDescriptor(process, "stdin")!;
  vi.stubEnv("MEMMY_HISTORY_CONTINUOUS_OUTPUT", "1");
  Object.defineProperty(process, "stdin", { configurable: true, value: control });
  const fsync = fs.fsyncSync;
  let syncCount = 0;
  vi.spyOn(fs, "fsyncSync").mockImplementation(fd => {
    if (failedSyncs.includes(++syncCount)) {
      fs.appendFileSync(outputs[0], JSON.stringify({ recordType: "concurrent_browser_event" }) + "\n");
      throw Object.assign(new Error("injected sync failure"), { code: "EIO" });
    }
    fsync(fd);
  });
  if (failRollback) vi.spyOn(fs, "truncateSync").mockImplementationOnce(() => { throw new Error("injected rollback failure"); });
  const ids = [0, 1, 2].map(index => `00000000-0000-0000-0000-00000000000${index}`);
  helper.events = ["alpha", "bravo", "charlie", "delta"].map(text => ({ kind: "keyboard.text_input", app,
    keyboard: { text }, timestamp: new Date().toISOString() }));
  helper.afterEvent = index => {
    if (index < ids.length) control.write(JSON.stringify({ kind: "rotate", id: ids[index],
      title: "next", eventsFile: outputs[1] }) + "\n");
  };
  try {
    await run(["node", "test", "--out", outputs[0], "--no-screenshots", "--capture-text"]);
    const results = vi.mocked(console.log).mock.calls.map(([line]) => String(line))
      .filter(line => line.startsWith("[recorder-rotation] ")).map(line => JSON.parse(line.slice("[recorder-rotation] ".length)));
    assert.deepEqual(results, ids.map((id, index) => index < failedSyncs.length
      ? { id, complete: false, ...(switched ? { retrySync: true } : {}) } : { id, complete: true }));
    const [old, next] = outputs.map(file => fs.readFileSync(file, "utf8").trim().split("\n").map(line => JSON.parse(line)));
    assert.equal(old.filter(row => row.recordType === "concurrent_browser_event").length, failedSyncs.length);
    assert.deepEqual(old.filter(row => row.eventType === "text_input").map(row => row.details.text), switched ? ["alpha"] : ["alpha", "bravo"]);
    assert.equal(next.filter(row => row.eventType === "text_input").map(row => row.details.text).join(""), switched ? "bravocharliedelta" : "charliedelta");
    assert.equal(next[0].recordType, "existing_evidence");
    assert.equal(next.filter(row => row.recordType === "human_history_metadata").length, 1);
    const committedId = switched ? ids[0] : ids[1];
    assert.deepEqual(old.filter(row => row.eventType === "recording_stopped").map(row => row.details.checkpointId), [committedId]);
    assert.equal(old.filter(row => row.eventType).at(-1).eventType, "recording_stopped");
    assert.deepEqual(next.filter(row => row.eventType === "recording_started").map(row => row.details.checkpointId), [committedId]);
  } finally {
    Object.defineProperty(process, "stdin", previous);
    control.destroy();
    vi.unstubAllEnvs();
  }
});

test.each([
  ["local", "reservation"], ["native", "reservation"], ["local", "marker"], ["native", "marker"],
  ["native", "repair failure"],
])("preserves neighboring events across a %s rotation with a short %s write", async (mode, fault) => {
  const { createRecorderWriter } = await import("../../../../src/tools/computer-history/core/recorder-writer.js");
  const [old, next] = ["2026-11-25T01-00-00Z", "2026-11-25T01-10-00Z"].map(id => {
    const dir = path.join(directory, id);
    fs.mkdirSync(dir);
    return path.join(dir, "events.jsonl");
  });
  const stop = vi.fn((): never => { throw new Error("recorder stopped"); });
  const writer = createRecorderWriter(old, { metadata: () => ({ title: "next" }), flushPending: async () => {},
    onSegmentChanged() {}, onUnrecoverableWrite: stop });
  writer.append({ click: "before" });
  const command = { kind: "rotate" as const, id: "00000000-0000-0000-0000-000000000001", title: "next", eventsFile: next };
  const rotate = async () => {
    if (mode === "native") return writer.nativeRotation(command, new Date().toISOString(), () => "a".repeat(32))
      .then(() => true, () => false);
    return new Promise<boolean>(resolve => writer.checkpoint(command, ack => resolve(ack.complete)));
  };
  const write = fs.writeSync;
  const browser = (name: string) => fs.appendFileSync(old, JSON.stringify({ browser: name }) + "\n");
  const spy = vi.spyOn(fs, "writeSync").mockImplementation((...args: any[]) => {
    const [fd, data, , length, position] = args;
    if (Buffer.isBuffer(data) && data[0] === 0x09) {
      browser("before reservation");
      if (fault === "reservation") {
        const partial = write(fd, data, 0, Math.floor(data.length / 2));
        browser("during repair");
        return partial;
      }
    }
    if (fault === "repair failure" && Buffer.isBuffer(data) && data[0] === 0x20) throw new Error("repair failed");
    if (Buffer.isBuffer(data) && data.includes("recording_stopped") && typeof position === "number") {
      const partial = write(fd, data, 0, Math.floor(length / 2), position);
      browser("during repair");
      return partial;
    }
    return Reflect.apply(write, fs, args);
  });
  expect(await rotate()).toBe(false);
  spy.mockRestore();
  if (fault === "repair failure") {
    expect(stop).toHaveBeenCalledOnce();
    expect(fs.statSync(next).size).toBe(0);
    const lines = fs.readFileSync(old, "utf8").trimEnd().split("\n");
    expect(JSON.parse(lines[0]!)).toEqual({ click: "before" });
    expect(JSON.parse(lines[1]!)).toEqual({ browser: "before reservation" });
    expect(JSON.parse(lines.at(-1)!)).toEqual({ browser: "during repair" });
    return;
  }
  expect(stop).not.toHaveBeenCalled();
  writer.append({ click: "after failure" });
  expect(await rotate()).toBe(true);
  writer.append({ click: "after retry" });
  const rows = (file: string) => fs.readFileSync(file, "utf8").trimEnd().split("\n").map(line => JSON.parse(line));
  expect(rows(old)).toEqual([{ click: "before" }, { browser: "before reservation" }, { browser: "during repair" },
    { click: "after failure" }, expect.objectContaining({ eventType: "recording_stopped" })]);
  expect(rows(next)).toEqual([{ title: "next" }, expect.objectContaining({ eventType: "recording_started" }), { click: "after retry" }]);
});

test.each([false, true])("filters the two consumers before their first event write (demonstration=%s)", async demonstration => {
  vi.stubEnv("MEMMY_HOME", directory);
  helper.events = [
    ["com.alibaba.DingTalkMac", "dingfixture"],
    ["com.microsoft.VSCode", "editorfixture"],
    ["test.explicitly-excluded", "excludedfixture"],
    ["com.tencent.xinWeChat", "unconsentedfixture"],
  ].map(([bundleIdentifier, marker]) => ({ kind: "mouse.click", app: { ...app, bundleIdentifier },
    mouse: { target: { role: "AXButton", title: marker } } }));
  helper.events.push({ kind: "mouse.click", app: { ...app, bundleIdentifier: "com.google.Chrome" },
    window: { browser: true, url: "https://excluded.example/" }, mouse: { target: { role: "AXButton", title: "websitefixture" } } });
  const policy = { observation: { defaultApplicationBehavior: "do_not_observe", defaultURLBehavior: "observe", rules: [
    { scope: "app", bundleID: "com.alibaba.DingTalkMac", behavior: "observe" },
    { scope: "app", bundleID: "test.explicitly-excluded", behavior: "do_not_observe" },
    { scope: "app", bundleID: "com.google.Chrome", behavior: "observe" },
    { scope: "url", urlDomain: "excluded.example", behavior: "do_not_observe" },
  ] } };
  const now = Date.now();
  helper.events.forEach(event => { event.occurredAtMs = now; });
  const records = await record(policy, { recorder: demonstration ? runDemonstration : run,
    flags: demonstration ? ["--consented-at", new Date(now - 1).toISOString()] : [] });
  const apps = records.filter(e => e.eventType === "mouse_click").map(e => e.application.bundleId);
  expect(apps).toEqual(demonstration ? ["com.alibaba.DingTalkMac", "com.microsoft.VSCode", "test.explicitly-excluded", "com.google.Chrome"] : ["com.alibaba.DingTalkMac"]);
  expect(JSON.stringify(records).includes("websitefixture")).toBe(demonstration);
  expect(JSON.stringify(records)).not.toContain("unconsentedfixture");
});

test("excludes late, unproven and same-millisecond inputs before the first Teach write", async () => {
  const consent = Date.now() - 100;
  const cases = [["old", consent - 1], ["equal", consent], ["unknown", undefined],
    ["bad", "invalid"], ["after", consent + 1]] as const;
  helper.events = cases.map(([marker, occurredAtMs]) => ({ kind: "mouse.click", app,
    timestamp: new Date().toISOString(), occurredAtMs, mouse: { target: { role: "AXButton", title: marker } } }));
  const output = path.join(directory, "events.jsonl");
  const observed: string[] = [];
  helper.afterEvent = () => { observed.push(fs.readFileSync(output, "utf8")); };
  await expect(record(undefined, { recorder: runDemonstration })).rejects.toThrow("consent time");
  await record(undefined, { recorder: runDemonstration, flags: ["--consented-at", new Date(consent).toISOString()] });
  expect(observed).toHaveLength(cases.length);
  for (const content of observed) {
    for (const [marker] of cases.slice(0, -1)) expect(content).not.toContain(JSON.stringify(marker));
  }
  expect(observed.at(-1)).toContain('"after"');
});

test("keeps delayed pre-consent keys out of a post-consent text burst", async () => {
  const consent = Date.now() - 100;
  const target = { role: "AXTextArea", description: "Editor" };
  helper.events = [["BEFORE_CONSENT", consent - 1], ["after", consent + 1]].map(([text, occurredAtMs]) =>
    ({ kind: "keyboard.text_input", app, timestamp: new Date().toISOString(), occurredAtMs, keyboard: { text, target } }));
  const records = await record(undefined, { recorder: runDemonstration,
    flags: ["--capture-text", "--consented-at", new Date(consent).toISOString()] });
  expect(records.filter(event => event.eventType === "text_input").map(event => event.details.text)).toEqual(["after"]);
  expect(JSON.stringify(records)).not.toContain("BEFORE_CONSENT");
});

test("assigns late Teach actions to their native operation time, using release time for a drag", async () => {
  const began = Date.now() - 500;
  const timestamp = new Date().toISOString();
  helper.events = [
    { kind: "mouse.click", mouse: { target: { role: "AXButton" } } },
    { kind: "mouse.drag", completedAtMs: began + 50, mouse: { origin: {}, destination: {} } },
    { kind: "keyboard.shortcut", keyboard: { keyEquivalent: "s", modifiers: ["cmd"] } },
    { kind: "keyboard.text_input", keyboard: { text: "sample" } },
  ].map(event => ({ ...event, app, occurredAtMs: began, timestamp }));
  const records = await record(undefined, { recorder: runDemonstration,
    flags: ["--capture-text", "--consented-at", new Date(began - 1).toISOString()] });
  for (const [type, at] of [["mouse_click", began], ["mouse_drag", began + 50], ["key_press", began], ["text_input", began]] as const) {
    expect(records.find(row => row.eventType === type)?.timestamp).toBe(new Date(at).toISOString());
  }
});

test("writes only this Teach session's authorized foreground WeChat content without CH consent", async () => {
  vi.stubEnv("MEMMY_HOME", directory);
  const at = Date.now() - 10;
  helper.events = [path.basename(directory), "previous-session", undefined].map((id, i) => ({
    kind: "window.changed", app: { bundleIdentifier: "com.tencent.xinWeChat" },
    weChatTeachSession: id, occurredAtMs: at, timestamp: new Date(at).toISOString(),
    ax: { ...full, text: "CHAT_WINDOW_" + i },
  }));
  const flags = ["--shared-observer", "--consented-at", new Date(at - 1).toISOString()];
  const output = JSON.stringify(await record(undefined, { recorder: runDemonstration, flags }));
  expect(output).toContain("CHAT_WINDOW_0");
  expect(output).not.toMatch(/CHAT_WINDOW_[12]/);
  expect(fs.existsSync(path.join(directory, "computer-history/wechat/consent.json"))).toBe(false);
});

test("counts authorized AX attempts once across native and writer deduplication, drops and recovery", async () => {
  const complete = { ...full, truncated: false, readFailures: 0, sampledNodeCount: 3, truncationReasons: [] };
  const partial = { ...complete, truncated: true, truncationReasons: ["time_budget"] };
  const sample = { kind: "sampling.changed", app, axSnapshotAttempted: true };
  helper.events = [
    { ...sample, id: "a", ax: partial },
    { ...sample, axSnapshotOutcome: "unchanged_partial", axSnapshotBaselineId: "a" },
    { ...sample, id: "b", ax: { ...partial, truncationReasons: ["node_limit"] } },
    { ...sample, id: "c", ax: complete },
    { ...sample, id: "d", ax: { ...complete, sampledNodeCount: 4 } },
    { ...sample, axSnapshotOutcome: "unchanged_complete", axSnapshotBaselineId: "d" },
    { ...sample, axSnapshotOutcome: "unchanged_complete", axSnapshotBaselineId: "other-writer" },
    { ...sample, id: "e", ax: { ...complete, text: "", readFailures: 1 } },
    { ...sample, axSnapshotOutcome: "unchanged_empty", axSnapshotBaselineId: "e" },
    { ...sample, kind: "mouse.click" },
    { kind: "sampling.changed", app }, // Throttled before the native traversal.
    { ...sample, id: "f", ax: complete, kind: "keyboard.text_input", keyboard: { text: "x" } },
  ];
  const rows = await record();
  const attempts = rows.filter(row => row.recordType === "capture_ax_attempt");
  expect(attempts.map(row => row.outcome)).toEqual(["partial", "partial", "partial", "full", "unchanged",
    "unchanged", "unknown", "dropped", "dropped", "dropped", "full"]);
  expect(rows.filter(row => row.ax).map(row => row.ax)).toEqual([
    partial, { ...partial, truncationReasons: ["node_limit"] }, complete, { ...complete, text: "", readFailures: 1 }, complete,
  ]);
  expect(rows.filter(row => row.code === "ax_snapshot_ready").reduce((sum, row) => sum + (row.count ?? 1), 0)).toBe(2);
  expect(JSON.stringify(attempts)).not.toContain("fixture-window");
});

test.runIf(platform.value === "darwin")("carries a Swift sample through authorized recording, Memory sync and L1 writeback", async () => {
  const { ComputerHistoryDemoService } = await import("../../../../src/tools/computer-history/mac/computer-history-api.js");
  const { sourceMarkdown } = await import("../../../../src/tools/computer-history/mac/l1-markdown.js");
  const { instantId } = await import("../../../../src/tools/computer-history/mac/rollup.js");
  const start = new Date(Math.floor(Date.now() / 600_000) * 600_000 - 3_600_000);
  const id = instantId(start);
  const sample = nativePrivacyFixture(directory).restored;
  const at = start.toISOString();
  helper.events = [
    { kind: "sampling.changed", app, id: "first", timestamp: at, axSnapshotAttempted: true, ax: { ...sample, readFailures: 1 } },
    { kind: "sampling.changed", app, id: "second", timestamp: at, axSnapshotAttempted: true, ax: sample },
  ];
  await record();
  const recordingDirectory = path.join(directory, "recordings");
  const stream = path.join(recordingDirectory, "segments", id);
  const historyDirectory = path.join(directory, "histories");
  const historyId = id + "-10min-summary";
  const segment = { id, directory: stream, eventsFile: path.join(stream, "events.jsonl"),
    metadataFile: path.join(stream, "metadata.json"), historyFile: path.join(historyDirectory, historyId + ".md"),
    startedAt: at, child: null, output: "", stoppedByUser: false };
  fs.mkdirSync(stream, { recursive: true });
  fs.renameSync(path.join(directory, "events.jsonl"), segment.eventsFile);
  const raw = fs.readFileSync(segment.eventsFile, "utf8");
  const posts: any[] = [];
  let summary: { revision: string; title: string; text: string } | undefined;
  vi.stubEnv("MEMMY_MEMORY_URL", "http://127.0.0.1:1");
  vi.stubGlobal("fetch", async (url: URL, request: RequestInit) => {
    const body = JSON.parse(String(request.body));
    if (url.pathname.endsWith("/sync")) {
      posts.push(body);
      return Response.json({ id: "memory-" + body.sourceRecordId, revision: body.revision, status: "activated" });
    }
    return Response.json({ evidence: body.sourceRecordIds.map((key: string) => ({
      sourceRecordId: key, id: "memory-" + key, status: "activated", l1Summary: key === historyId ? summary : undefined,
    })), skills: [] });
  });
  const service = new ComputerHistoryDemoService({ historyDirectory, recordingDirectory,
    workflowDirectory: path.join(directory, "workflows"), observationSettingsFile: path.join(directory, "settings.json"),
    weChatConsentFile: path.join(directory, "consent.json") });
  const recorder = service as unknown as { finalizeSegment(value: typeof segment): void;
    memoryAdapter: { flushNow(): Promise<void> } };
  try {
    recorder.finalizeSegment(segment);
    await recorder.memoryAdapter.flushNow();
    const post = posts.find(row => row.sourceRecordId === historyId);
    expect(post.provenance).toMatchObject({ coverage_quality: "limited", capture_complete_scope: "segment_finalized",
      coverage_scope: "supplied_records_only", ax_snapshot_records: 2, ax_partial_records: 1,
      ax_attempt_coverage: { attempted: 2, partial: 1, full: 1 }, capture_diagnostic_count: 1, capture_gap_count: 0 });
    expect(post.content).toContain("Public document");
    expect(post.content).toContain("AX records: 2");
    const original = fs.readFileSync(segment.historyFile, "utf8");
    summary = { revision: post.revision, title: "Reviewed notes", text: "Memory L1 replacement" };
    fs.writeFileSync(segment.eventsFile, raw.replace("Public document", "Edited document"));
    await recorder.memoryAdapter.flushNow();
    expect(fs.readFileSync(segment.historyFile, "utf8")).toBe(original);
    fs.writeFileSync(segment.eventsFile, raw);
    await recorder.memoryAdapter.flushNow();
    const written = fs.readFileSync(segment.historyFile, "utf8");
    expect(written).toContain('title: "Reviewed notes"');
    expect(written).toContain("Memory L1 replacement");
    expect(written).toContain("coverage_quality: limited");
    expect(written).toContain("Public document");
    expect(sourceMarkdown(written)).toBe(original);
    expect(posts.filter(row => row.sourceRecordId === historyId)).toHaveLength(1);
  } finally {
    await service.shutdown();
    vi.unstubAllGlobals();
  }
}, 65_000);
