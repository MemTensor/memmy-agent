import { EventEmitter } from "node:events";
import { PassThrough, Writable, type Readable } from "node:stream";

export interface ObserverInput {
  stdin: Writable;
  stdout: Readable;
  stderr: Readable;
  readonly killed: boolean;
  kill(signal?: NodeJS.Signals): unknown;
  once(event: "exit", listener: (code: number | null, signal: NodeJS.Signals | null) => void): unknown;
  once(event: "error", listener: (error: Error) => void): unknown;
  once(event: "close", listener: () => void): unknown;
}

/** Recorder-side endpoint of the host-owned native observer. */
export function subscribeNativeObserver(): ObserverInput {
  const events = new EventEmitter();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  let closed = false;
  function close(code: number) {
    if (closed) return;
    closed = true;
    stdout.end();
    stderr.end();
    if (process.connected) process.disconnect?.();
    events.emit("exit", code, null);
    events.emit("close");
  }
  const stdin = new Writable({
    write(chunk, _encoding, done) {
      if (!process.connected) return done(new Error("Native observer disconnected"));
      process.send!(chunk.toString(), done);
    },
    final(done) { close(0); done(); },
  });
  process.on("message", (message: { type?: string; data?: string; code?: number }) => {
    if (closed) return;
    if (message.type === "end") close(message.code ?? 1);
    else if (message.type === "event" && typeof message.data === "string") stdout.write(message.data + "\n");
    else if (message.type === "diagnostic" && typeof message.data === "string") stderr.write(message.data);
  });
  process.once("disconnect", () => close(1));
  process.send!("observe");
  return { stdout, stderr, stdin, once: events.once.bind(events), get killed() { return closed; }, kill: () => close(0) };
}
