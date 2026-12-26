import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { NativeObserver, startEventWriter } from "../../../src/tools/desktop-capture/native-observer.js";

// Run actual writer IPC connections against a native stand-in. Each writer
// requests a marker on stdin and returns everything delivered by the observer.
it.each(["observer_ready", "observer_notifications_unavailable"])("replays %s after a heartbeat gap and shares the live producer", async status => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "native-observer-test-"));
  const script = path.join(dir, "writer.cjs");
  fs.writeFileSync(script, `
    process.on("message", message => {
      if (message.type === "event") process.stdout.write(message.data + "\\n");
      if (message.type === "end") process.exit(message.code);
    });
    process.stdin.on("data", chunk => process.send(chunk.toString()));
    process.send("observe");
  `);
  const launch = vi.fn(async () => spawn(process.execPath, ["-e", "process.stdin.pipe(process.stdout)"], { stdio: "pipe" }));
  const observer = new NativeObserver(launch);
  const children: ChildProcessWithoutNullStreams[] = [];
  async function attach() {
    const writer = startEventWriter(script, [], { observer });
    children.push(writer);
    expect((await once(writer, "message"))[0]).toBe("observe");
    return writer;
  }
  async function stop(writer: ChildProcessWithoutNullStreams) {
    const exited = once(writer, "close");
    writer.kill();
    await exited;
  }
  try {
    const history = await attach();
    const teach = await attach();
    const event = JSON.stringify({ kind: "checkpoint", id: "sample" }) + "\n";
    const first = Promise.all([once(history.stdout, "data"), once(teach.stdout, "data")]);
    teach.stdin.write(event);
    expect((await first).map(([line]) => String(line))).toEqual([event, event]);
    expect(launch).toHaveBeenCalledTimes(1);

    const native = await launch.mock.results[0]!.value;
    const now = Date.now();
    const diagnostic = (code: string, age: number) => ({
      type: "recorder.diagnostic", code, timestamp: new Date(now - age).toISOString(),
    });
    async function publish(signal: ReturnType<typeof diagnostic>) {
      const delivered = once(history.stdout, "data");
      native.stdin.write(JSON.stringify(signal) + "\n");
      expect(JSON.parse(String((await delivered)[0]))).toEqual(signal);
    }
    const ready = diagnostic("observer_ready", 90_000);
    const heartbeat = diagnostic("heartbeat", 2_000);
    await publish(ready);
    const cached = status === "observer_ready" ? ready : diagnostic(status, 80_000);
    if (cached !== ready) await publish(cached);
    const late = await attach();
    const replayed: unknown[] = [];
    let buffer = "";
    late.stdout.on("data", chunk => {
      buffer += chunk.toString();
      const lines = buffer.split("\n");
      buffer = lines.pop()!;
      replayed.push(...lines.map(line => JSON.parse(line)));
    });
    await vi.waitFor(() => expect(replayed).toHaveLength(1));
    expect(replayed[0]).toEqual(diagnostic("heartbeat", 90_000));
    await publish(heartbeat);
    await vi.waitFor(() => expect(replayed.slice(1)).toEqual([cached, heartbeat]));
    const fresh = await attach();
    const freshSignals = await once(fresh.stdout, "data");
    expect(String(freshSignals[0])).toContain(status);
    await stop(fresh);
    await stop(late);

    await stop(history);
    const after = once(teach.stdout, "data");
    teach.stdin.write(event);
    expect(String((await after)[0])).toBe(event);
    expect(launch).toHaveBeenCalledTimes(1);
    const stopped = once(native, "close");
    await stop(teach);
    await stopped;
  } finally {
    for (const child of children) if (child.exitCode === null && child.signalCode === null) child.kill();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

it.each(["subscribe", "close"])("retains the observer until the first pending Teach writer can %s", async action => {
  const native = spawn(process.execPath, ["-e", "process.stdin.pipe(process.stdout)"], { stdio: "pipe" });
  const launch = vi.fn(async () => native);
  const observer = new NativeObserver(launch);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "teach-attach-race-"));
  const script = path.join(root, "writer.cjs");
  fs.writeFileSync(script, `
    process.on("message", message => {
      if (message.type === "event") process.stdout.write(message.data + "\\n");
    });
    process.stdin.once("data", () => process.send("observe"));
  `);
  const history = startEventWriter(script, [], { observer });
  const teach = startEventWriter(script, [], { observer, recipient: {
    kind: "teach", directory: root, session: "test", since: Date.now(), until: () => Infinity,
  } });
  const stopped = once(native, "close");
  try {
    history.stdin.write("subscribe");
    await once(history, "message");
    await vi.waitFor(() => expect(launch).toHaveBeenCalledOnce());
    const detached = once(history, "close");
    history.kill();
    await detached;
    expect(native.stdin.writableEnded).toBe(false);
    if (action === "subscribe") {
      teach.stdin.write("subscribe");
      await once(teach, "message");
      const received = once(teach.stdout, "data");
      native.stdin.write('{"kind":"checkpoint","id":"after-stop"}\n');
      expect(String((await received)[0])).toContain("after-stop");
      expect(launch).toHaveBeenCalledOnce();
    }
    teach.kill();
    await stopped;
  } finally {
    history.kill();
    teach.kill();
    native.kill();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

it("routes foreground WeChat before writer IPC and binds Teach to its live session", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "teach-wechat-routing-"));
  const home = vi.spyOn(os, "homedir").mockReturnValue(root);
  const session = "c361db28-20d0-423c-8d96-d80224d45360";
  const nonce = "d73925943f997a56bc887a340d753f99";
  const binding = path.join(root, ".memmy/computer-history/foreground-streams", nonce);
  const directory = path.join(root, session);
  const file = path.join(root, "writer.cjs");
  fs.writeFileSync(file, `
    const received = [];
    process.on('message', m => {
      if (m.type !== 'event') return;
      const event = JSON.parse(m.data);
      if (event.kind === 'session.checkpoint') process.send(received.splice(0));
      else received.push(event.ax?.text);
    });
    process.send('observe');
  `);
  const native = spawn(process.execPath, ["-e", "process.stdin.pipe(process.stdout)"], { stdio: "pipe" });
  const observer = new NativeObserver(async () => native);
  let consent: string | null = null, allowApp = true, end = Infinity;
  const since = Date.now() - 1000, at = since + 100;
  const history = startEventWriter(file, [], { observer, recipient: { kind: "history", since,
    permits: (_subject, grant) => allowApp && consent === grant } });
  const teach = startEventWriter(file, [], { observer, recipient: { kind: "teach", directory, session, since, until: () => end } });
  const emit = (value: unknown) => native.stdin.write(JSON.stringify(value) + "\n");
  async function check(ch: string[], demo: string[]) {
    const messages = Promise.all([once(history, "message"), once(teach, "message")]);
    emit({ kind: "session.checkpoint", id: "marker" });
    expect((await messages).map(([received]) => received)).toEqual([ch, demo]);
  }
  function event(text: string, bundleIdentifier: string, teachId = session, grant?: string, occurredAtMs = at) {
    emit({ kind: "window.changed", occurredAtMs, timestamp: new Date(occurredAtMs).toISOString(), app: { bundleIdentifier },
      ax: { text }, weChatTeachSession: teachId, weChatHistoryConsent: grant });
  }
  try {
    await Promise.all([once(history, "message"), once(teach, "message")]);
    emit({ kind: "foreground.challenge", nonce });
    await vi.waitFor(() => expect(fs.readFileSync(binding, "utf8")).toBe(directory));
    event("ONLY_TEACH", "com.tencent.xinWeChat");
    event("WINDOWS_CHILD", "win32.wechatappex");
    event("UNKNOWN_SOURCE", "unknown");
    event("OTHER_SESSION", "win32.weixin", "previous");
    event("BEFORE_START", "win32.weixin", session, undefined, since);
    await check([], ["ONLY_TEACH", "WINDOWS_CHILD"]);
    consent = "current";
    event("CAPTURED_BEFORE_GRANT", "win32.wechat");
    event("BOTH", "win32.wechat", session, "current");
    await check(["BOTH"], ["CAPTURED_BEFORE_GRANT", "BOTH"]);
    allowApp = false;
    event("APP_EXCLUDED", "win32.weixin", session, "current");
    await check([], ["APP_EXCLUDED"]);
    consent = null; allowApp = true;
    event("REVOKED_IN_FLIGHT", "com.tencent.wechat", session, "current");
    await check([], ["REVOKED_IN_FLIGHT"]);
    end = at;
    event("AFTER_STOP", "win32.weixin", session, "current", at + 1);
    event("ORDINARY", "com.apple.Notes");
    await check(["ORDINARY"], ["ORDINARY"]);
    const closed = once(teach, "close");
    teach.kill();
    await closed;
    await vi.waitFor(() => expect(fs.existsSync(binding)).toBe(false));
  } finally {
    history.kill(); teach.kill(); native.kill();
    home.mockRestore();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
