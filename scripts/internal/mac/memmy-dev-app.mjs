// The source checkout and the local SideDive command run the same macOS
// application. Keep edited JS, the Swift build and user data outside the
// signature so ordinary rebuilds don't invalidate the user's consent.
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

export const developmentId = "cn.memtensor.memmy.dev";
const developmentDirectory = join(homedir(), "Library/Application Support/Memmy Development");
export const sourceHelperDirectory = join(developmentDirectory, "desktop-runtime");
// The launcher and permission checker must resolve the same helper and profile.
export function sideDiveProfile(home = homedir()) {
  const current = join(home, "Library/Application Support/Memmy SideDive Local");
  const previous = join(home, "Library/Application Support/Memmy Sky Dive Local");
  return !existsSync(current) && existsSync(previous) ? previous : current;
}
export const localProfile = sideDiveProfile();
export const localHelperApp = join(localProfile,
  "desktop-runtime", "Memmy Computer Use (Dev).app");
const root = resolve(import.meta.dirname, "../../..");
export const desktop = join(root, "App/shell/desktop");
const require = createRequire(join(desktop, "package.json"));
// An authorized development app must not act as a general Electron launcher.
// Bind it to this checkout, including its fixed opt-in local smoke test.
const entry = [
  'import { app } from "electron";',
  'import { readFileSync } from "node:fs";',
  'const desktop = ' + JSON.stringify(desktop) + ';',
  'if (process.argv[1] !== desktop) app.exit(1);',
  'else {',
  '  Object.defineProperty(process, "defaultApp", { value: true });',
  '  app.setAppPath(desktop);',
  '  app.setVersion(JSON.parse(readFileSync(desktop + "/package.json", "utf8")).version);',
  '  if (process.argv[2] === "--memmy-permission-check")',
  '    await import(' + JSON.stringify(pathToFileURL(join(import.meta.dirname, "check-memmy-permissions.mjs")).href) + ');',
  '  else await import(' + JSON.stringify(pathToFileURL(join(desktop, "dist/main/main.js")).href) + ');',
  '}',
].join("\n");

export function prepareMemmyApp(directory = developmentDirectory) {
  if (process.platform !== "darwin") throw Error("Memmy.app requires macOS");
  const electron = require("electron");
  const source = resolve(electron, "../../..");
  const icon = join(desktop, "build/icon.icns");
  const app = join(directory, "Memmy.app");
  const stamp = join(directory, "desktop-build");
  const metadata = {
    CFBundleIdentifier: developmentId,
    CFBundleName: "Memmy",
    CFBundleDisplayName: "Memmy",
    CFBundleIconFile: "icon.icns",
    NSMicrophoneUsageDescription: "Memmy 使用麦克风接收语音指令和语音输入",
  };
  const fingerprint = createHash("sha256").update(readFileSync(electron))
    .update(readFileSync(join(source, "Contents/Info.plist")))
    .update(readFileSync(icon)).update(JSON.stringify(metadata)).update(entry).digest("hex");
  const verify = path => {
    execFileSync("/usr/bin/codesign",
      ["--verify", "--strict", "-R", '=identifier "' + developmentId + '"', path], { stdio: "pipe" });
    const info = JSON.parse(execFileSync("/usr/bin/plutil",
      ["-convert", "json", "-o", "-", join(path, "Contents/Info.plist")], { encoding: "utf8" }));
    if (Object.keys(metadata).some(key => info[key] !== metadata[key]) ||
        readFileSync(join(path, "Contents/Resources/app/main.mjs"), "utf8") !== entry)
      throw Error("Memmy 开发版与当前源码目录不匹配");
  };
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  if (existsSync(app)) {
    const id = execFileSync("/usr/bin/plutil",
      ["-extract", "CFBundleIdentifier", "raw", "-o", "-", join(app, "Contents/Info.plist")], { encoding: "utf8" }).trim();
    if (id !== developmentId) throw Error("此处已存在其他应用，请先检查 " + app);
    if (existsSync(stamp) && readFileSync(stamp, "utf8") === fingerprint) {
      try { verify(app); return app; } catch { /* Restage a damaged development bundle. */ }
    }
  }
  const work = mkdtempSync(join(directory, ".desktop-"));
  const next = join(work, "Memmy.app");
  const previous = join(work, "previous.app");
  try {
    // cp -c is limited to clone-capable volumes. A checkout may live on
    // an external disk while the development app lives in the user's home.
    execFileSync("/bin/cp", ["-R", source, next]);
    for (const [key, value] of Object.entries(metadata))
      execFileSync("/usr/bin/plutil", ["-replace", key, "-string", value, join(next, "Contents/Info.plist")]);
    copyFileSync(icon, join(next, "Contents/Resources/icon.icns"));
    const resources = join(next, "Contents/Resources/app");
    mkdirSync(resources);
    writeFileSync(join(resources, "package.json"), JSON.stringify({ name: "memmy", productName: "Memmy", main: "main.mjs" }));
    writeFileSync(join(resources, "main.mjs"), entry);
    execFileSync("/usr/bin/codesign", ["--force", "--sign", "-", next]);
    verify(next);
    if (existsSync(app)) renameSync(app, previous);
    try { renameSync(next, app); }
    catch (error) {
      if (existsSync(previous)) renameSync(previous, app);
      throw error;
    }
    writeFileSync(stamp, fingerprint, { mode: 0o600 });
    return app;
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

// LaunchServices must start Memmy itself. An Electron process spawned by
// npm or Terminal can otherwise inherit the caller's privacy identity.
export function launchMemmy({ env, args = [desktop], background = false }) {
  const app = prepareMemmyApp();
  const options = { cwd: root, env: { ...env }, stdio: "inherit" };
  delete options.env.MEMMY_DEV_LAUNCH_SESSION;
  if (background) return execFileSync("/usr/bin/open", ["-n", app, "--args", ...args], options);
  // Keep concurrently and Vite running across a permission restart. The
  // desktop also watches this private directory for Ctrl-C in the terminal.
  const session = mkdtempSync(join(tmpdir(), "memmy-desktop-"));
  options.env.MEMMY_DEV_LAUNCH_SESSION = session;
  const restart = join(session, "restart");
  const clean = () => rmSync(session, { force: true, recursive: true });
  process.once("exit", clean);
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) process.once(signal, () => process.exit(0));
  function start(extra = []) {
    const child = spawn("/usr/bin/open", ["-nW", app, "--args", ...args, ...extra], options);
    child.once("exit", (code, signal) => {
      if (!code && !signal && existsSync(restart)) {
        const permission = readFileSync(restart, "utf8") === "permission";
        rmSync(restart);
        start(permission ? ["--memmy-permission-relaunch"] : []);
      } else process.exitCode = code ?? (signal ? 1 : 0);
    });
  }
  start();
}
