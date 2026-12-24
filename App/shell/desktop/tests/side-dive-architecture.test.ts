import { buildSync } from "esbuild";
import { basename, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { displayPlanner } from "../src/main/side-dive/display-planner.js";
import { ModelError, type Request } from "../src/main/side-dive/model-protocol.js";

describe("SideDive production entry points", () => {
  it("keeps the window text router out of the main process, microphone and renderer import trees", () => {
    const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
    // Follow real value imports (including re-exports and dynamic imports).
    // Type-only references shared with the window tests add no executable code.
    const graph = buildSync({
      absWorkingDir: root, write: false, bundle: true, metafile: true,
      platform: "node", format: "esm", packages: "external", outdir: "dist",
      entryPoints: [
        "src/main/main.ts", "src/preload/side-dive-preload.cts",
        "src/preload/side-dive-marks.cts", "src/preload/side-dive-canvas.cts",
      ],
    });
    const modules = Object.keys(graph.metafile.inputs)
      .map(p => p.replaceAll("\\", "/"))
      .filter(p => p.startsWith("src/main/side-dive/"))
      .map(p => basename(p, ".ts"));
    expect(modules).toEqual(expect.arrayContaining([
      "host", "session", "display-planner", "display-command", "display-input", "canvas-windows", "voice-disposition",
    ]));
    const legacy = new Set([
      "window-session", "window-canvas", "canvas-intent", "model", "model-observation", "concurrent-model",
      "quick", "instructions", "review", "delivery", "work-state", "task-result", "transfer-intent",
      "text-settlement", "file-choice", "verbatim", "result-review", "clipboard", "context",
    ]);
    expect(modules.filter(name => legacy.has(name))).toEqual([]);
  });

  it("cannot fall through to a text parser or window planner when the desktop request is incomplete", async () => {
    const connect = vi.fn();
    const request = { instruction: "停止，清空画布，别发" } as Request;
    const stream = displayPlanner(connect)(request, new AbortController().signal);
    await expect(stream[Symbol.asyncIterator]().next()).rejects.toThrow(ModelError);
    expect(connect).not.toHaveBeenCalled();
  });
});
