// electron-builder beforePack. Only the distribution output is affected.
// A normal workspace build keeps the original opt-in diagnostics for developers.
const { existsSync, readFileSync, writeFileSync, rmSync } = require("node:fs");
const { join } = require("node:path");
const required = [
  "native/side-dive-focus-guard",
  "desktop-tools/side-dive-worker.mjs",
  "main/side-dive/host.js",
  "main/side-dive/update-channel.js",
  "main/side-dive/desktop-check.js",
  "main/side-dive/permission-policy.js",
  "main/permission-guide/index.html",
  "main/permission-guide/card.js",
  "main/permission-guide/card.css",
  "main/permission-guide/marker.js",
  "main/permission-guide/memmy.png",
  "main/side-dive/native-session.js",
  "main/side-dive/memory-debug.js",
  "main/side-dive/memory-evidence.js",
  "main/side-dive/memory-presentation.js",
  "main/side-dive/memory-trace.js",
  "main/side-dive/rotating-log-file.js",
  "main/side-dive/realtime-memory.js",
  "main/side-dive-memory.html",
  "preload/side-dive-memory.bundle.cjs",
  "main/side-dive-memmy/codex.js",
  "main/side-dive-memmy/models.js",
  "main/side-dive-memmy/speech.js",
  "main/side-dive-memmy/service.js",
  "main/side-dive.html",
  "main/side-dive-canvas.html",
  "main/side-dive-pcm.js",
  "preload/side-dive-preload.bundle.cjs",
  "preload/side-dive-canvas.bundle.cjs",
  "native/side-dive-glass.node",
];
// Voice metadata is part of the interaction itself. Keep its original
// per-signal weak maps even though no diagnostics are written in a release.
const replacements = {
  // Keep the formal update manifest and cached installers out of this build.
  "side-dive/update-channel": [
    "export const sideDiveManualUpdates = true;",
  ],
  "side-dive/diagnostics": [
    "export const voiceRequestTrace = new WeakMap();",
    "export const voiceEvidence = new WeakMap();",
    "export function sideDiveInputMeter() {}",
    "export function sideDiveDiagnostic() {}",
    "export function sideDiveErrorFields() { return {}; }",
  ],
  "side-dive/dev-recording": [
    "export function devSideDiveRecordingRoot() {}",
    "export function createDevSideDiveRecording() {}",
  ],
  "side-dive-memmy/local-vault": [
    "export function developmentVault() { throw Error('Development storage unavailable'); }",
  ],
};
function verify(entries, read) {
  for (const file of required) {
    if (!entries("dist/" + file)) throw Error("Missing SideDive runtime file " + file);
  }
  for (const key of Object.keys(replacements)) {
    const path = "dist/main/" + key + ".js";
    if (!entries(path) || read(path).trim() !== replacements[key].join("\n"))
      throw Error("Unstripped SideDive development module " + key);
  }
  for (const path of [
    "dist/main/side-dive/dev-microphone.js",
    "dist/.sidedive.tsbuildinfo",
  ]) {
    if (entries(path)) throw Error("Unexpected SideDive development file " + path);
  }
}
async function stripSideDive({ packager }) {
  const appDir = packager.projectDir;
  const dist = join(appDir, "dist");
  for (const file of required) {
    if (!existsSync(join(dist, file))) throw Error("Missing SideDive runtime file " + file);
  }
  for (const [key, lines] of Object.entries(replacements)) {
    writeFileSync(join(dist, "main", key + ".js"), lines.join("\n") + "\n");
  }
  // Memory diagnostics use the bounded writer. Voice diagnostics and developer recording stay stripped.
  rmSync(join(dist, "main/side-dive/dev-microphone.js"), { force: true });
  rmSync(join(dist, ".sidedive.tsbuildinfo"), { force: true });
  verify(
    (file) => existsSync(join(appDir, file)),
    (file) => readFileSync(join(appDir, file), "utf8"),
  );
}
module.exports = stripSideDive;
module.exports.verify = verify;
// Check both the staged and shipped helper. A cached ordinary Memmy binary
// or a Swift development build is not the release runtime for this branch.
module.exports.verifyNative = function verifyNative(binary) {
  const bytes = readFileSync(binary);
  if (!bytes.includes("side-dive-watch") || !bytes.includes("side-dive-permissions") || !bytes.includes("MEMMATE_SIDE_DIVE_VIDEO"))
    throw Error("SideDive is missing from the Computer Use helper");
  if (bytes.includes("MEMMATE_DEV_SIDE_DIVE_RECORDINGS") || bytes.includes("MEMMATE_DEV_SKY_DIVE_RECORDINGS"))
    throw Error("SideDive development recording is enabled in the Computer Use helper");
  if (bytes.includes("/Users/")) throw Error("Local build path found in the Computer Use helper");
};
