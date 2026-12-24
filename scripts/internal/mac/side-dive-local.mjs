// Local development only. Pass --build on the first run and after source changes.
// The distribution build uses its own signed helper and bundled JS runtime.
import { execFileSync } from "node:child_process";
import { localSideDiveEdition, publicOrigins, sourceBuildDefaults } from "./side-dive-edition.mjs";
import { launchMemmy, localHelperApp, localProfile as profile } from "./memmy-dev-app.mjs";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
  copyFileSync,
  chmodSync,
  renameSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { homedir } from "node:os";

process.umask(0o077);
const root = resolve(import.meta.dirname, "../../..");
const envFile = join(root, ".env");
const edition = localSideDiveEdition(envFile);
if (process.argv.includes("--build")) {
  const defaults = sourceBuildDefaults(envFile);
  const options = { cwd: root, env: { ...defaults, ...process.env, ...edition }, stdio: "inherit" };
  execFileSync("npm", ["run", "build"], options);
  execFileSync("npm", ["run", "build", "--prefix", "App/memmy-agent"], options);
}
const shell = join(root, "App/shell/desktop");
const helper = join(root, "App/native-computer-use");
const home = join(profile, "home");
const runtime = join(home, ".memmy");
const userData = join(profile, "userData");
// Leave the previous standalone app and its existing grants untouched.
const helperApp = localHelperApp;
const contents = join(helperApp, "Contents");
const binary = join(contents, "MacOS/MemmyComputerUse");
const require = createRequire(import.meta.url);
const electron = require("electron");
const version = require(join(shell, "package.json")).version;
// Keep existing QA isolation and explicit recording opt-outs across upgrades.
const qa = (process.env.MEMMY_SIDE_DIVE_QA ?? process.env.MEMMY_SKY_DIVE_QA) === "1";
const recording = process.env.MEMMY_SIDE_DIVE_RECORDING_TOOLS ?? process.env.MEMMY_SKY_DIVE_RECORDING_TOOLS;
// Opt in once on this Mac. Opening a SideDive panel then starts the original
// recorder. Never inherit the preference in an automated QA session.
const preference = join(profile, "developer-recording.enabled");
const hasPreference = existsSync(preference);
const record = recording !== undefined
  ? recording === "1"
  : !qa && hasPreference && readFileSync(preference, "utf8").trim() === "1";
// Keep the same shared helper even when recording is temporarily switched off.
const scratch = join(helper, ".build/side-dive-development");
const helperSource = record || hasPreference
  ? join(scratch, "release/MemmyComputerUse")
  : join(helper, ".build/release/MemmyComputerUse");
// Swift's incremental build catches changes to the permission protocol as well
// as updates to the actual desktop reader. A stale executable must not be reused.
execFileSync("/usr/bin/swift", [
  "build", "--package-path", helper, "-c", "release",
  ...(record || hasPreference ? ["--scratch-path", scratch, "-Xswiftc", "-DMEMMY_SIDE_DIVE_DEVELOPMENT"] : []),
  "--product", "MemmyComputerUse",
], { cwd: root, stdio: "inherit" });
if ((record || hasPreference) && !readFileSync(helperSource).includes("MEMMATE_DEV_SIDE_DIVE_RECORDINGS"))
  throw Error("本地电脑操作组件缺少 SideDive 开发录制功能");
for (const file of [
  electron,
  join(shell, "dist/main/main.js"),
  join(shell, "dist/native/side-dive-glass.node"),
  join(shell, "dist/desktop-tools/side-dive-worker.mjs"),
  join(shell, "dist/native/side-dive-focus-guard"),
  join(shell, "dist/main/side-dive.html"),
  join(shell, "dist/preload/side-dive-preload.bundle.cjs"),
  join(shell, "dist/preload/side-dive-canvas.bundle.cjs"),
  join(root, "App/frontend/desktop/dist/index.html"),
  join(root, "Memory/dist/src/server/index.js"),
  join(root, "App/memmy-agent/dist/main.js"),
  helperSource,
]) {
  if (!existsSync(file)) throw Error("本地开发文件缺失，请用 --build 重新构建项目  " + file);
}
for (const path of [
  home,
  runtime,
  userData,
  join(contents, "MacOS"),
  join(contents, "Resources"),
  ...["logs", "temp", "sessionData", "crashDumps"].map((name) => join(profile, name)),
])
  mkdirSync(path, { recursive: true });

// Do not install into /Applications or modify the helper used by a regular Memmy build.
// Keep the helper separate from the Memmy.app that owns development consent.
function stage(src, dest, mode) {
  if (existsSync(dest) && readFileSync(dest).equals(readFileSync(src))) return;
  const next = dest + "." + process.pid;
  copyFileSync(src, next);
  chmodSync(next, mode);
  renameSync(next, dest);
}
const template = readFileSync(join(import.meta.dirname, "build-memmy-computer-use.sh"), "utf8")
  .split("<<PLIST\n")[1]
  ?.split("\nPLIST")[0];
if (!template?.includes("<key>CFBundleExecutable</key>")) throw Error("找不到本机控制组件的属性模板");
const plist = template
  .replaceAll("$VERSION", version)
  .replaceAll("$BUNDLE_ID", "cn.memtensor.memmy.computeruse.dev")
  .replaceAll("$BUNDLE_NAME", "Memmy Computer Use (Dev)")
  .replaceAll("$BUNDLE_VARIANT", "dev");
const info = join(contents, "Info.plist");
const helperFiles = [
  [helperSource, binary, 0o755],
  [join(shell, "build/icon.icns"), join(contents, "Resources/MemmyComputerUse.icns"), 0o644],
  [
    join(helper, "assets/official-software-cursor-window-252.png"),
    join(contents, "Resources/official-software-cursor-window-252.png"),
    0o644,
  ],
];
const helperFingerprint = createHash("sha256")
  .update(plist)
  .update(JSON.stringify(helperFiles.map(([source]) => createHash("sha256").update(readFileSync(source)).digest("hex"))))
  .digest("hex");
const helperStamp = join(profile, "desktop-runtime", "computer-use-build");
const verifyHelper = () => execFileSync("/usr/bin/codesign", ["--verify", "--strict", helperApp], { stdio: "pipe" });
let reuseHelper = false;
if (existsSync(helperStamp) && readFileSync(helperStamp, "utf8") === helperFingerprint) {
  try {
    verifyHelper();
    reuseHelper = true;
  } catch {
    // Restage a modified or incomplete app bundle.
  }
}
if (!reuseHelper) {
  for (const [source, destination, mode] of helperFiles) stage(source, destination, mode);
  if (!existsSync(info) || readFileSync(info, "utf8") !== plist) writeFileSync(info, plist);
  // Seal the native code and resources before Memmy starts the helper.
  execFileSync("/usr/bin/codesign", ["--force", "--sign", "-", helperApp], { stdio: "inherit" });
  verifyHelper();
  writeFileSync(helperStamp, helperFingerprint);
}

const env = {};
for (const name of ["PATH", "USER", "LOGNAME", "TMPDIR", "LANG", "LC_ALL", "TZ", "__CF_USER_TEXT_ENCODING"]) {
  if (process.env[name]) env[name] = process.env[name];
}
Object.assign(env, {
  HOME: home,
  MEMMY_HOME: runtime,
  MEMMY_CONFIG: join(runtime, "config.yaml"),
  MEMMY_APP_DATABASE: join(userData, "app.sqlite"),
  MEMMY_DEV_PROFILE_DIR: profile,
  MEMMY_SIDE_DIVE_LOCAL: "1",
  MEMMY_SIDE_DIVE_ACCOUNT_HOME: qa ? home : homedir(),
  MEMMY_DEV_COMPUTER_USE_BINARY: binary,
  MEMMY_RUNTIME_NODE_PATH: process.execPath,
  MEMMY_AGENT_WORKSPACE: join(runtime, "workspace"),
  MEMMY_AGENT_DATA_DIR: runtime,
  MEMMY_AGENT_SESSION_DAG_DIR: join(runtime, "session-dag"),
  MEMMY_BUNDLED_PLUGINS_DIR: join(shell, "dist/bundled-plugins"),
  MEMMY_PACKAGED_RENDERER_PORT: qa ? "39584" : "39574",
  MEMMY_TEST_PORT_BASE: qa ? "39580" : "39570",
  ...edition,
  ...publicOrigins,
});
if ((process.env.MEMMY_SIDE_DIVE_DIAGNOSTICS ?? process.env.MEMMY_SKY_DIVE_DIAGNOSTICS) === "1") {
  env.MEMMATE_TEST_PROFILE_ROOT = profile;
  env.MEMMATE_SIDE_DIVE_DIAGNOSTICS = "1";
}
if (record) {
  const clips = join(profile, "developer-recordings");
  mkdirSync(clips, { recursive: true, mode: 0o700 });
  const directory = lstatSync(clips);
  if (!directory.isDirectory() || realpathSync(clips) !== clips ||
      directory.uid !== process.getuid() || (directory.mode & 0o777) !== 0o700)
    throw Error("开发录制目录必须是当前用户独享的本地目录  " + clips);
  env.MEMMATE_TEST_PROFILE_ROOT = profile;
  env.MEMMATE_DEV_SIDE_DIVE_RECORDINGS = clips;
}
console.log("Memmy " + version + " · SideDive 实验版");
const args = [shell];
if (qa) args.push("--remote-debugging-address=127.0.0.1", "--remote-debugging-port=39585");
const background = !qa && process.argv.includes("--background");
launchMemmy({ env, args, background });
if (background) console.log("已启动，进入 Memmy 主界面后可从侧边栏打开 SideDive。可以关闭此终端窗口");
