// Run after the desktop build. No signing, packaging, accounts, screen or input access.
// All release transformations are exercised on an isolated copy of the build output.
import assert from "node:assert/strict";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parse } from "yaml";
const require = createRequire(import.meta.url);
const { resolveFunction } = require("app-builder-lib/out/util/resolve.js");
const desktop = resolve(import.meta.dirname, "../../../App/shell/desktop");
const temporary = mkdtempSync(join(tmpdir(), "memmy-sidedive-check-"));
try {
  process.chdir(desktop);
  const config = (name) => parse(readFileSync(join(desktop, name), "utf8"));
  const mac = config("electron-builder.yml");
  assert.equal(mac.beforePack, "./side-dive-distribution.cjs");
  assert.equal(config("electron-builder.unsigned.yml").beforePack, mac.beforePack);
  const beforePack = await resolveFunction("module", mac.beforePack, "beforePack", desktop);
  const dist = join(temporary, "dist");
  mkdirSync(dist);
  for (const name of ["main", "native", "preload", "desktop-tools"]) {
    cpSync(join(desktop, "dist", name), join(dist, name), {
      recursive: true,
      filter: (path) => !path.includes("/native/sqlcipher"),
    });
  }
  const entries = (name) => existsSync(join(temporary, name));
  const read = (name) => readFileSync(join(temporary, name), "utf8");
  assert.throws(() => beforePack.verify(entries, read), /Unstripped/);
  await beforePack({ packager: { projectDir: temporary } });
  beforePack.verify(entries, read);
  const channel = await import(pathToFileURL(join(dist, "main/side-dive/update-channel.js")).href);
  assert.equal(channel.sideDiveManualUpdates, true);
  const diagnostics = await import(pathToFileURL(join(dist, "main/side-dive/diagnostics.js")).href);
  assert.ok(diagnostics.voiceEvidence instanceof WeakMap && diagnostics.voiceRequestTrace instanceof WeakMap);
  assert.equal(diagnostics.sideDiveInputMeter(), undefined);
  const recording = await import(pathToFileURL(join(dist, "main/side-dive/dev-recording.js")).href);
  assert.equal(recording.createDevSideDiveRecording(), undefined);
  assert.throws(
    () => beforePack.verify((name) => name !== "dist/native/side-dive-glass.node" && entries(name), read),
    /Missing/,
  );

  // The compatibility worker receives only synthetic tools and returns an IPC receipt.
  const { DesktopToolsService } = await import(
    pathToFileURL(join(desktop, "dist/main/desktop-tools-service.js")).href
  );
  const root = join(temporary, "workspace");
  mkdirSync(root);
  const received = [];
  const worker = new DesktopToolsService({
    dataRoot: root,
    liveWindowControl: true,
    request: async (m) => {
      received.push(m.operation);
      let result;
      switch (m.operation) {
        case "computer-use-context":
          result = { binary: "/usr/bin/true" };
          break;
        case "computer-use-catalog":
          result = {
            tools:
              "list_apps get_app_state click drag perform_secondary_action press_key scroll set_value type_text"
                .split(" ")
                .map((name) => ({
                  name,
                  description: "Test double",
                  inputSchema: { type: "object", properties: {} },
                })),
          };
          break;
        case "computer-use-ping":
          result = { ok: true };
          break;
        case "computer-use-permissions":
          result = { state: "granted" };
          break;
        case "computer-use-call":
          result = { content: [{ type: "text", text: "Fixture" }] };
          break;
        case "computer-use-close":
          result = {};
          break;
        default:
          throw Error("Unexpected operation");
      }
      return { type: "memmate:native-control:result", requestId: m.requestId, result };
    },
  });
  try {
    const ctx = {
      owner: { turnId: "qa", sessionId: "qa", scopeKey: "qa", workspaceRoot: root },
      signal: AbortSignal.timeout(8000),
      isCurrent: () => true,
      emit() {},
    };
    const result = await worker.handleRequest(
      {
        type: "memmate:desktop-tools:request",
        requestId: "qa",
        operation: "call",
        name: "mcp_memmate_computer_use_list_apps",
        args: {},
      },
      ctx,
    );

    assert.equal(result.ok, true);
    assert.match(JSON.stringify(result), /Fixture/);
    assert.equal(received.filter((op) => op === "computer-use-call").length, 1);
  } finally {
    worker.dispose();
  }

  console.log("Verified SideDive dependencies, release exclusions and worker IPC");
} finally {
  rmSync(temporary, { recursive: true, force: true });
}
