import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { NativeObserver, startEventWriter } from "../../../src/tools/desktop-capture/native-observer.js";

// Run actual writer IPC connections against a native stand-in. Each writer
// requests a marker on stdin and returns everything delivered by the observer.
it("shares one upstream producer while either independent writer is alive", async () => {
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
    await publish(heartbeat);
    await publish(diagnostic("observer_notifications_unavailable", 95_000));
    const late = await attach();
    const replayed: unknown[] = [];
    let buffer = "";
    late.stdout.on("data", chunk => {
      buffer += chunk.toString();
      const lines = buffer.split("\n");
      buffer = lines.pop()!;
      replayed.push(...lines.map(line => JSON.parse(line)));
    });
    await vi.waitFor(() => expect(replayed).toEqual(expect.arrayContaining([ready, heartbeat])));
    expect(replayed).toHaveLength(2);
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
