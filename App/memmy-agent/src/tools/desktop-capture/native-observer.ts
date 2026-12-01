import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import readline from "node:readline";
import { nativeRecorderDiagnostic, type RecorderHealthSignal } from "../computer-history/mac/recorder-health.js";
import { fileURLToPath } from "node:url";
import { historyNativeCommand } from "../computer-history/mac/native-helper.js";
import { defaultWeChatConsentFile } from "../computer-history/mac/wechat-consent.js";
import { windowsObserverCommand } from "../computer-history/win/win11.js";

async function launchObserver() {
  const command = process.platform === "win32"
    ? windowsObserverCommand({ wechatConsentPath: defaultWeChatConsentFile() })
    : await historyNativeCommand(fileURLToPath(new URL("../computer-history/mac/human-recorder.swift", import.meta.url)));
  return spawn(command.binary, command.args, {
    stdio: ["pipe", "pipe", "pipe"], windowsHide: true,
    env: "env" in command ? command.env as NodeJS.ProcessEnv : process.env,
  });
}

/** Fan out complete native envelopes in memory. Each writer owns its policy, buffers and files. */
export class NativeObserver {
  private readonly writers = new Map<ChildProcessWithoutNullStreams, number>();
  // A late subscriber needs the current observer state, never earlier user events.
  private readonly readiness = new Map<string, RecorderHealthSignal>();
  private lastHeartbeat = 0;
  private readonly waitingForHeartbeat = new Set<ChildProcessWithoutNullStreams>();
  private observer?: ChildProcessWithoutNullStreams;
  private transition: Promise<void> = Promise.resolve();

  constructor(private readonly launch = launchObserver) {}

  attach(writer: ChildProcessWithoutNullStreams) {
    const detach = () => {
      this.waitingForHeartbeat.delete(writer);
      if (!this.writers.delete(writer)) return;
      this.reconcile();
    };
    writer.once("disconnect", detach);
    writer.once("close", detach);
    writer.on("message", message => {
      if (message === "observe" && writer.connected && !this.writers.has(writer)) {
        this.writers.set(writer, 0);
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
        if (!child) return;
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
        this.broadcast("event", line);
      });
      child.stderr.on("data", data => this.broadcast("diagnostic", data.toString()));
      child.on("error", () => { /* Failed spawns also emit close. */ });
      child.once("close", (code) => {
        if (this.observer !== child) return;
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
    this.waitingForHeartbeat.clear();
  }

  private broadcast(type: "event" | "diagnostic", data: string) {
    const bytes = Buffer.byteLength(data);
    for (const [writer, pending] of this.writers) {
      if (!writer.connected) continue;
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

export function startEventWriter(script: string, args: string[], options: { continuousOutput?: boolean; observer?: NativeObserver } = {}) {
  const writer = spawn(process.execPath, [script, ...args, "--shared-observer"], {
    stdio: ["pipe", "pipe", "pipe", "ipc"], env: { ...process.env, ELECTRON_RUN_AS_NODE: "1", ...(options.continuousOutput ? { MEMMY_HISTORY_CONTINUOUS_OUTPUT: "1" } : {}) },
  });
  // Node types omit the three-pipe overload when a fourth IPC descriptor is supplied.
  const pipedWriter = writer as ChildProcessWithoutNullStreams;
  (options.observer ?? desktopNativeObserver).attach(pipedWriter);
  return pipedWriter;
}
