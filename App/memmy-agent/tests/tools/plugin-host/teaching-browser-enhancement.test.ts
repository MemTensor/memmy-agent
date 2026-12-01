import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { DEFAULT_OBSERVATION_SETTINGS } from "../../../src/tools/computer-history/mac/observation-settings.js";
import { createTeachingBrowserEnhancement, type TeachingBrowserBridge } from "../../../src/tools/plugin-host/teaching-browser-enhancement.js";

describe("optional Teach browser enrichment", () => {
  it("keeps the desktop session usable without a connected extension", async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "memmy-teach-no-extension-"));
    let released = false;
    const bridge = {
      checkpointTeachingBrowserHistory: async () => true,
      hasBrowserHistoryConnection: () => false,
      teachingBrowserCaptureIntent: () => ({ enabled: false, generation: null, settings: null, captureText: false }),
      subscribeTeachingBrowserHistory: () => () => { released = true; },
    };
    try {
      const source = await createTeachingBrowserEnhancement(bridge).acquire("session", directory, Date.now() - 1000);
      const checkpoint = await source.checkpoint();
      expect(checkpoint).toMatchObject({ running: true, complete: true,
        limitations: [expect.stringContaining("not connected")] });
      expect(checkpoint.streams[0]?.size).toBe(0);
      await source.release();
      expect(released).toBe(true);
    } finally { fs.rmSync(directory, { recursive: true, force: true }); }
  });

  it("keeps an input captured at stop and discards page content first observed after stop", async () => {
    const cutoff = Date.now() - 10, directory = fs.mkdtempSync(path.join(os.tmpdir(), "teach-stop-snapshot-"));
    let deliver!: Parameters<TeachingBrowserBridge["subscribeTeachingBrowserHistory"]>[0];
    const source = await createTeachingBrowserEnhancement({
      hasBrowserHistoryConnection: () => true,
      checkpointTeachingBrowserHistory: async () => true,
      teachingBrowserCaptureIntent: () => ({ enabled: true, generation: "session", captureText: true, settings: DEFAULT_OBSERVATION_SETTINGS }),
      subscribeTeachingBrowserHistory(listener) { deliver = listener; return () => {}; },
    }).acquire("session", directory, cutoff - 10, () => cutoff);
    try {
      deliver({ version: 1, eventId: "edit", generation: "session", documentId: "doc", action: "input",
        observedAt: cutoff, firstObservedAt: cutoff, targetObservedAt: cutoff, capturedAt: cutoff + 5,
        target: { value: "notebook" }, after: { text: ["late-page"] } }, {
        connectionId: "fixture", browser: "chrome", documentId: "doc", tabId: 1, windowId: 1,
        teachingLeaseStartedAt: cutoff - 20, url: "https://example.test/late-page", privateBrowsing: false, protected: false,
      });
      const result = await source.checkpoint({ from: new Date(cutoff - 10).toISOString(), through: new Date(cutoff).toISOString() });
      const row = fs.readFileSync(result.streams[0]!.file, "utf8");
      expect(JSON.parse(row).details).toMatchObject({ url: "https://example.test", target: { value: "notebook" } });
      expect(row).not.toContain("late-page");
    } finally {
      await source.release();
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });
});
