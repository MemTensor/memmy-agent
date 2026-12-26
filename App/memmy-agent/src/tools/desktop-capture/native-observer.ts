import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { isWeChatApplication, type ObservationSubject } from "../computer-history/mac/observation-settings.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { nativeRecorderDiagnostic, type RecorderHealthSignal } from "../computer-history/mac/recorder-health.js";
import { fileURLToPath } from "node:url";
import { historyNativeCommand } from "../computer-history/mac/native-helper.js";
import { defaultWeChatConsentFile } from "../computer-history/mac/wechat-consent.js";
import { windowsObserverCommand } from "../computer-history/win/win11.js";

type Recipient =
  | { kind: "teach"; session: string; directory: string; since: number; until(): number }
  | { kind: "history"; since: number; permits(subject: ObservationSubject, consent: string, occurredAt: number): boolean };

async function launchObserver() {
  const command = process.platform === "win32"
    ? windowsObserverCommand({ wechatConsentPath: defaultWeChatConsentFile() })
    : await historyNativeCommand(fileURLToPath(new URL("../computer-history/mac/human-recorder.swift", import.meta.url)));
  return spawn(command.binary, [...command.args, "--shared-observer"], {
    stdio: ["pipe", "pipe", "pipe"], windowsHide: true,
    env: "env" in command ? command.env as NodeJS.ProcessEnv : process.env,
  });
}

/** Fan out complete native envelopes in memory. Each writer owns its policy, buffers and files. */
export class NativeObserver {
  private readonly recipients = new Map<ChildProcessWithoutNullStreams, Recipient>();
  private readonly writers = new Map<ChildProcessWithoutNullStreams, number>();
  // A late subscriber needs the current observer state, never earlier user events.
  private readonly readiness = new Map<string, RecorderHealthSignal>();
  private lastHeartbeat = 0;
  private readonly waitingForHeartbeat = new Set<ChildProcessWithoutNullStreams>();
  private readonly startingTeachWriters = new Set<ChildProcessWithoutNullStreams>();
  private observer?: ChildProcessWithoutNullStreams;
  // A native stream chooses a fresh challenge. A session ID copied from an
  // old manifest cannot open another stream. This file contains only a path.
  private streamNonce?: string;
  private bindingFile?: string;
  private boundDirectory?: string;
  private transition: Promise<void> = Promise.resolve();

  constructor(private readonly launch = launchObserver) {}

  attach(writer: ChildProcessWithoutNullStreams, recipient?: Recipient) {
    // A consented Teach writer can still be opening its file when History
    // disconnects. Keep the producer, but deliver nothing until "observe".
    if (recipient?.kind === "teach") this.startingTeachWriters.add(writer);
    const detach = () => {
      this.waitingForHeartbeat.delete(writer);
      const starting = this.startingTeachWriters.delete(writer);
      if (!this.writers.delete(writer) && !starting) return;
      this.recipients.delete(writer);
      this.updateNativeScope();
      this.reconcile();
    };
    writer.once("disconnect", detach);
    writer.once("close", detach);
    writer.on("message", message => {
      if (message === "observe" && writer.connected && !this.writers.has(writer)) {
        this.startingTeachWriters.delete(writer);
        this.writers.set(writer, 0);
        if (recipient) this.recipients.set(writer, recipient);
        this.updateNativeScope();
        if (this.observer) {
          if (Date.now() - this.lastHeartbeat < 60_000) this.sendReadiness(writer);
          else if (this.readiness.size) this.waitingForHeartbeat.add(writer);
          if (this.lastHeartbeat) {
            const timestamp = new Date(this.lastHeartbeat).toISOString();
            writer.send({ type: "event", data: JSON.stringify({ type: "recorder.diagnostic", code: "heartbeat", timestamp }) }, () => {});
          }
        }
        this.reconcile();
      } else if (typeof message === "string" && message.startsWith("{") && message.length <= 512 && this.writers.has(writer)) {
        try {
          if (JSON.parse(message).kind === "checkpoint") {
            void this.transition.then(() => {
              if (this.writers.has(writer) && this.observer?.stdin.writable) this.observer.stdin.write(message);
            });
          }
        } catch { /* Only recorder checkpoint requests travel upstream. */ }
      }
    });
  }

  private reconcile() {
    this.transition = this.transition.then(async () => {
      if (!this.writers.size) {
        const child = this.observer;
        if (!child || this.startingTeachWriters.size) return;
        this.clearBinding();
        this.observer = undefined;
        await new Promise<void>(resolve => {
          const timer = setTimeout(() => child.kill("SIGKILL"), 1500);
          child.once("close", () => { clearTimeout(timer); resolve(); });
          child.stdin.end(process.platform === "win32" ? '{"kind":"stop"}\n' : undefined);
        });
        return;
      }
      if (this.observer) return;
      const child = await this.launch();
      this.observer = child;
      this.streamNonce = undefined;
      this.updateNativeScope();
      this.readiness.clear();
      this.lastHeartbeat = 0;
      child.stdin.on("error", () => { /* Close revokes the subscriptions. */ });
      const lines = readline.createInterface({ input: child.stdout });
      lines.on("line", line => {
        if (this.observer !== child) return;
        if (line.includes('"recorder.diagnostic"')) {
          try {
            const signal = nativeRecorderDiagnostic(JSON.parse(line));
            if (signal) {
              if (signal.code === "heartbeat" || signal.code === "observer_ready") {
                this.lastHeartbeat = Math.max(this.lastHeartbeat, Date.parse(signal.timestamp));
              }
              if (["observer_ready", "observer_unavailable", "observer_notifications_unavailable"].includes(signal.code)) {
                this.rememberReadiness("observer", signal, "observer_ready");
              }
              if (signal.code === "input_monitoring_ready" || signal.code === "input_monitoring_unavailable") {
                this.rememberReadiness("input", signal, "input_monitoring_ready");
              }
              if ((signal.code === "heartbeat" || signal.code === "observer_ready") && Date.now() - this.lastHeartbeat < 60_000) {
                for (const writer of this.waitingForHeartbeat) if (writer.connected) this.sendReadiness(writer);
                this.waitingForHeartbeat.clear();
              }
            }
          } catch { /* The consumer handles malformed envelopes. */ }
        }
        this.routeEvent(line);
      });
      child.stderr.on("data", data => this.broadcast("diagnostic", data.toString()));
      child.on("error", () => { /* Failed spawns also emit close. */ });
      child.once("close", (code) => {
        if (this.observer !== child) return;
        this.clearBinding();
        this.observer = undefined;
        this.endWriters(code ?? 1);
      });
    }).catch(() => this.endWriters(1));
  }

  private sendReadiness(writer: ChildProcessWithoutNullStreams) {
    for (const { code, timestamp } of this.readiness.values()) {
      writer.send({ type: "event", data: JSON.stringify({ type: "recorder.diagnostic", code, timestamp }) }, () => {});
    }
  }

  private rememberReadiness(group: string, signal: RecorderHealthSignal, readyCode: RecorderHealthSignal["code"]) {
    const previous = this.readiness.get(group);
    // nativeRecorderDiagnostic returns canonical ISO timestamps. Recovery wins a tie.
    if (!previous || signal.timestamp > previous.timestamp
      || (signal.timestamp === previous.timestamp && signal.code === readyCode)) {
      this.readiness.set(group, signal);
    }
  }

  private endWriters(code: number) {
    for (const writer of this.writers.keys()) {
      if (writer.connected) writer.send({ type: "end", code }, () => {});
    }
    this.writers.clear();
    this.recipients.clear();
    this.waitingForHeartbeat.clear();
  }

  private updateNativeScope() {
    if (!this.observer?.stdin.writable) return;
    const recipients = [...this.recipients.values()];
    const teach = recipients.find(recipient => recipient.kind === "teach");
    if (this.streamNonce && teach?.directory !== this.boundDirectory) {
      this.clearBinding();
      if (teach) {
        try {
          const dir = path.join(os.homedir(), ".memmy", "computer-history", "foreground-streams");
          fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
          const stat = fs.lstatSync(dir);
          if (!stat.isDirectory() || (process.getuid && (stat.uid !== process.getuid() || (stat.mode & 0o077) !== 0))) {
            throw new Error("Invalid foreground stream directory");
          }
          const file = path.join(dir, this.streamNonce);
          fs.writeFileSync(file, teach.directory, { flag: "wx", mode: 0o600 });
          this.bindingFile = file;
          this.boundDirectory = teach.directory;
        } catch {
          // Terminate only the subscription whose authorization could not be established.
          for (const [writer, recipient] of this.recipients) if (recipient === teach) writer.kill("SIGTERM");
        }
      }
    }
    this.observer.stdin.write(JSON.stringify({ kind: "foreground.scope",
      history: recipients.some(recipient => recipient.kind === "history"), teach: this.boundDirectory ? teach?.session ?? "" : "",
    }) + "\n");
  }

  private clearBinding() {
    try { if (this.bindingFile) fs.rmSync(this.bindingFile, { force: true }); }
    catch { /* Closed manifests and fresh native nonces independently disable stale bindings. */ }
    this.bindingFile = undefined;
    this.boundDirectory = undefined;
  }

  private routeEvent(line: string) {
    let event;
    try { event = JSON.parse(line); } catch { return; }
    if (!event || typeof event !== "object") return;
    if (event.kind === "foreground.challenge") {
      if (this.streamNonce || typeof event.nonce !== "string" || !/^[a-f0-9]{32}$/u.test(event.nonce)) return;
      this.streamNonce = event.nonce;
      this.updateNativeScope();
      return;
    }
    const id = event.app?.bundleIdentifier;
    if (typeof id !== "string" || !id || id.toLowerCase() === "unknown") {
      // Only native control records may lack a foreground application.
      if (!event.app && !event.window && !event.ax && (
        event.type === "recorder.diagnostic" || event.type === "recorder.capture_gap"
        || ["session.started", "session.ended", "session.checkpoint", "checkpoint"].includes(event.kind))) {
        this.broadcast("event", line);
      }
      return;
    }
    if (!isWeChatApplication(id)) { this.broadcast("event", line); return; }
    const at = event.occurredAtMs;
    const through = Math.max(at, event.completedAtMs ?? at, Date.parse(event.timestamp));
    if (!Number.isSafeInteger(at) || !Number.isFinite(through) || through > Date.now()) return;
    const subject = { bundleId: id, url: event.window?.url, browser: event.window?.browser === true };
    this.broadcast("event", line, writer => {
      const recipient = this.recipients.get(writer);
      if (!recipient || at <= recipient.since) return false;
      if (recipient.kind === "teach") return event.weChatTeachSession === recipient.session && through <= recipient.until();
      return typeof event.weChatHistoryConsent === "string" && recipient.permits(subject, event.weChatHistoryConsent, at);
    });
  }

  private broadcast(type: "event" | "diagnostic", data: string, accepts?: (writer: ChildProcessWithoutNullStreams) => boolean) {
    const bytes = Buffer.byteLength(data);
    for (const [writer, pending] of this.writers) {
      if (!writer.connected || (accepts && !accepts(writer))) continue;
      if (pending + bytes > 16 * 1024 * 1024) {
        // Fail the stalled writer instead of silently losing observations or blocking its peer.
        writer.kill("SIGKILL");
        continue;
      }
      this.writers.set(writer, pending + bytes);
      writer.send({ type, data }, error => {
        const remaining = this.writers.get(writer);
        if (remaining === undefined) return;
        this.writers.set(writer, remaining - bytes);
        if (error && writer.connected) writer.kill("SIGKILL");
      });
    }
  }
}

export const desktopNativeObserver = new NativeObserver();

export function startEventWriter(script: string, args: string[], options: { continuousOutput?: boolean; observer?: NativeObserver; recipient?: Recipient } = {}) {
  const writer = spawn(process.execPath, [script, ...args, "--shared-observer"], {
    stdio: ["pipe", "pipe", "pipe", "ipc"], env: { ...process.env, ELECTRON_RUN_AS_NODE: "1", ...(options.continuousOutput ? { MEMMY_HISTORY_CONTINUOUS_OUTPUT: "1" } : {}) },
  });
  // Node types omit the three-pipe overload when a fourth IPC descriptor is supplied.
  const pipedWriter = writer as ChildProcessWithoutNullStreams;
  (options.observer ?? desktopNativeObserver).attach(pipedWriter, options.recipient);
  return pipedWriter;
}
