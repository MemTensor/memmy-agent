// electron-builder beforePack. Only the distribution output is affected.
// A normal workspace build keeps the original opt-in diagnostics for developers.
const { existsSync, readFileSync, writeFileSync, rmSync } = require("node:fs");
const { join } = require("node:path");
const required = [
  "native/sky-dive-focus-guard",
  "desktop-tools/sky-dive-worker.mjs",
  "main/sky-dive/host.js",
  "main/sky-dive/desktop-check.js",
  "main/sky-dive/permission-policy.js",
  "main/permission-guide/index.html",
  "main/permission-guide/card.js",
  "main/permission-guide/card.css",
  "main/permission-guide/marker.js",
  "main/permission-guide/memmy.png",
  "main/sky-dive/native-session.js",
  "main/sky-dive-memmy/codex.js",
  "main/sky-dive-memmy/models.js",
  "main/sky-dive-memmy/speech.js",
  "main/sky-dive-memmy/service.js",
  "main/sky-dive.html",
  "main/sky-dive-canvas.html",
  "main/sky-dive-pcm.js",
  "preload/sky-dive-preload.cjs",
  "preload/sky-dive-canvas.cjs",
  "native/sky-dive-glass.node",
];
// Voice metadata is part of the interaction itself. Keep its original
// per-signal weak maps even though no diagnostics are written in a release.
const replacements = {
  "sky-dive/diagnostics": [
    "export const voiceRequestTrace = new WeakMap();",
    "export const voiceEvidence = new WeakMap();",
    "export function skyDiveInputMeter() {}",
    "export function skyDiveDiagnostic() {}",
    "export function skyDiveErrorFields() { return {}; }",
  ],
  "sky-dive/dev-recording": [
    "export function devSkyDiveRecordingRoot() {}",
    "export function createDevSkyDiveRecording() {}",
  ],
  "sky-dive-memmy/local-vault": [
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
    "dist/main/sky-dive/dev-microphone.js",
    "dist/main/sky-dive/rotating-log-file.js",
    "dist/.skydive.tsbuildinfo",
  ]) {
    if (entries(path)) throw Error("Unexpected SideDive development file " + path);
  }
}
async function stripSkyDive({ packager }) {
  const appDir = packager.projectDir;
  const dist = join(appDir, "dist");
  for (const file of required) {
    if (!existsSync(join(dist, file))) throw Error("Missing SideDive runtime file " + file);
  }
  for (const [key, lines] of Object.entries(replacements)) {
    writeFileSync(join(dist, "main", key + ".js"), lines.join("\n") + "\n");
  }
  for (const key of ["dev-microphone", "rotating-log-file"]) {
    rmSync(join(dist, "main/sky-dive/" + key + ".js"), { force: true });
  }
  rmSync(join(dist, ".skydive.tsbuildinfo"), { force: true });
  verify(
    (file) => existsSync(join(appDir, file)),
    (file) => readFileSync(join(appDir, file), "utf8"),
  );
}
module.exports = stripSkyDive;
module.exports.verify = verify;
// Check both the staged and shipped helper. A cached ordinary Memmy binary
// or a Swift development build is not the release runtime for this branch.
module.exports.verifyNative = function verifyNative(binary) {
  const bytes = readFileSync(binary);
  if (!bytes.includes("sky-dive-watch") || !bytes.includes("sky-dive-permissions") || !bytes.includes("MEMMATE_SKY_DIVE_VIDEO"))
    throw Error("SideDive is missing from the Computer Use helper");
  if (bytes.includes("MEMMATE_DEV_SKY_DIVE_RECORDINGS"))
    throw Error("SideDive development recording is enabled in the Computer Use helper");
  if (bytes.includes("/Users/")) throw Error("Local build path found in the Computer Use helper");
};
