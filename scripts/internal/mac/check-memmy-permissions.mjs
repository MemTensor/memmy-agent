// Opt-in macOS smoke test. Run with node after building the desktop and
// native helper. --frames checks real local pixels, never opens the mic,
// sends input, contacts a model, saves pixels or changes system grants.
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { desktop, localHelperApp, prepareMemmyApp, sourceHelperDirectory } from "./memmy-dev-app.mjs";

if (!process.versions.electron) {
  const helper = process.argv.includes("--local") ? localHelperApp :
    join(sourceHelperDirectory, "Memmy Computer Use.app");
  const binary = process.env.MEMMY_DEV_COMPUTER_USE_BINARY ||
    join(helper, "Contents/MacOS/MemmyComputerUse");
  if (!existsSync(binary) || !existsSync(join(desktop, "dist/main/side-dive/watch.js")))
    throw Error("请先启动一次对应的 Memmy 源码版以构建桌面端和电脑操作组件");
  const profile = mkdtempSync(join(tmpdir(), "memmy-permission-"));
  try {
    const args = [desktop, "--memmy-permission-check", "--user-data-dir=" + profile];
    for (const flag of ["--frames", "--agent"]) if (process.argv.includes(flag)) args.push(flag);
    const { liveHelperEnvironment } = await import(join(desktop, "dist/main/side-dive/helper-environment.js"));
    const env = { ...liveHelperEnvironment(), MEMMY_DEV_COMPUTER_USE_BINARY: binary };
    const result = join(profile, "result.json");
    execFileSync("/usr/bin/open", ["-ngW", prepareMemmyApp(), "--args", ...args], { env, timeout: 60_000 });
    const report = JSON.parse(readFileSync(result, "utf8"));
    console.log(JSON.stringify(report));
    if (!report.ok) process.exitCode = 1;
  } finally {
    rmSync(profile, { recursive: true, force: true });
  }
} else {
  const { app } = await import("electron");
  app.setActivationPolicy("accessory");
  app.commandLine.appendSwitch("disable-background-networking");
  app.on("window-all-closed", () => {});
  app.whenReady().then(async () => {
    const { writeFileSync } = await import("node:fs");
    const report = { app: app.getName(), packaged: app.isPackaged, status: "unavailable" };
    try {
      await inspect(report);
      report.status = !report.screen || !report.control ? "permissions-required" :
        report.samples ? "verified" : "permissions-only";
    } catch (error) {
      report.error = error.message;
    }
    report.ok = report.status === "verified" || report.status === "permissions-only";
    writeFileSync(join(app.getPath("userData"), "result.json"), JSON.stringify(report), { mode: 0o600, flag: "wx" });
    app.exit(report.ok ? 0 : 1);
  });
}

async function inspect(report) {
  const { BrowserWindow, screen, systemPreferences, nativeImage } = await import("electron");
  const { WindowWatch } = await import(join(desktop, "dist/main/side-dive/watch.js"));
  const { liveHelperEnvironment } = await import(join(desktop, "dist/main/side-dive/helper-environment.js"));
  const { desktopVision } = await import(join(desktop, "dist/main/side-dive/desktop-vision.js"));
  const binary = process.env.MEMMY_DEV_COMPUTER_USE_BINARY;
  const request = JSON.parse(execFileSync(binary, ["side-dive-permissions"], {
    env: liveHelperEnvironment(), encoding: "utf8", timeout: 5500,
  }));
  report.screen = request.screenRecording;
  report.control = request.accessibility;
  report.microphone = systemPreferences.getMediaAccessStatus("microphone");
  let window;
  const feed = new WindowWatch(binary, () => {}, () => window?.isVisible() ? window.getMediaSourceId() : undefined, true);
  try {
    feed.start();
    const actual = await feed.permissions();
    const probe = await feed.probe("cn.memtensor.memmy.dev");
    report.watchScreen = actual?.screenRecording;
    report.watchControl = actual?.accessibility;
    if (!actual || !probe || request.screenRecording !== actual.screenRecording ||
        request.accessibility !== actual.accessibility || actual.screenRecording !== probe.capture ||
        actual.accessibility !== probe.accessibility || actual.allApplications !== request.allApplications)
      throw Error("权限检查与实际取画进程不一致");
    if (process.argv.includes("--agent")) {
      // A fresh private socket must not attach to or stop a user's existing
      // History session. This request reads flags only, never starts observation.
      const options = { encoding: "utf8", timeout: 12000, env: {
        ...liveHelperEnvironment(), OPEN_COMPUTER_USE_AGENT_SOCKET_NAMESPACE: "memmy-check:" + randomUUID(),
      } };
      try {
        const state = JSON.parse(execFileSync(binary, ["__memmy-history", "--permissions"], options));
        report.agentScreen = state.screenRecording;
        report.agentControl = state.accessibility;
        if (report.agentScreen !== report.watchScreen || report.agentControl !== report.watchControl)
          throw Error("电脑操作组件与取画进程的权限不一致");
      } finally {
        execFileSync(binary, ["__memmy-history", "--stop-agent"], options);
      }
    }
    report.consistent = true;
    if (!actual.screenRecording) return;
    if (!process.argv.includes("--frames")) return;
    window = new BrowserWindow({ width: 108, height: 86, show: false, frame: false, skipTaskbar: true,
      focusable: false, hasShadow: false, webPreferences: { nodeIntegration: false, contextIsolation: true, sandbox: true } });
    window.setIgnoreMouseEvents(true);
    window.setAlwaysOnTop(true, "floating");
    await window.loadURL("data:text/html,<body>");
    const vision = desktopVision(feed, () => true, () => {
      const { x, y } = screen.getCursorScreenPoint();
      return [x, y];
    });
    const signal = AbortSignal.timeout(30_000);
    report.samples = 0;
    const displays = screen.getAllDisplays();
    if (!displays.length) throw Error("当前没有可用的显示器");
    report.displays = displays.length;
    for (const display of displays) {
      const { x, y, width } = display.workArea;
      window.setBounds({ x: x + width - 160, y: y + 94, width: 108, height: 86 });
      window.showInactive();
      let previous;
      for (const expected of [[25, 104, 224], [228, 65, 38], [22, 190, 111]]) {
        await window.webContents.executeJavaScript("document.body.style.backgroundColor='rgb(" + expected.join(",") + ")'");
        let match = false;
        for (let attempt = 0; attempt < 7 && !signal.aborted; attempt++) {
          await delay(95);
          const image = await vision.next(signal, "local-test", display.id, false, undefined, previous);
          if (!image?.current() || !image.hostWindowIncluded) continue;
          const tile = image.layout.displays.find(d => d.displayID === display.id && d.role === "main");
          if (!tile?.available || (previous != null && tile.captureTime <= previous)) continue;
          const [left, top, w, h] = tile.bounds;
          const [dx, dy, dw, dh] = tile.imageRect;
          const b = window.getContentBounds();
          const px = Math.round(dx + (b.x + b.width / 2 - left) * dw / w);
          const py = Math.round(dy + (b.y + b.height / 2 - top) * dh / h);
          const picture = nativeImage.createFromDataURL(image.image);
          const bytes = picture.toBitmap();
          const offset = (py * picture.getSize().width + px) * 4;
          if (expected.every((v, i) => Math.abs(bytes[offset + 2 - i] - v) < 45)) {
            previous = tile.captureTime;
            report.samples++;
            match = true;
            break;
          }
        }
        if (!match) throw Error("未读取到最新测试颜色");
      }
      window.hide();
    }
    vision.reset();
  } finally {
    feed.dispose();
    window?.destroy();
  }
}
