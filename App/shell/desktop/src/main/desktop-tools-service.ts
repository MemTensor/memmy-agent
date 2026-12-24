import { fork, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { liveHelperEnvironment } from "./side-dive/helper-environment.js";

type LiveContext = {
  isCurrent(): boolean;
  signal?: AbortSignal;
  emit(event: unknown): void;
  owner: { turnId: string; scopeKey: string; sessionId: string; workspaceRoot: string };
};
type LiveOptions = {
  request(raw: unknown, context: LiveContext): Promise<unknown>;
  liveWindowControl: true;
  dataRoot: string;
  workerPath?: string;
  livePanelId?: number;
};
type Pending = { id: string; finish(result: object): void };

export function sideDiveToolPath(name: string) {
  return join(import.meta.dirname, "..", name).replace(/([\\/])app\.asar([\\/])/g, "$1app.asar.unpacked$2");
}

// Compatibility with the window-targeted path. One NativeTask owns one worker
// and one turn. The current display path uses WindowWatch directly.
export class DesktopToolsService {
  private disposed = false;
  private child?: ChildProcess;
  private context?: LiveContext;
  private pending?: Pending;
  constructor(private readonly options: LiveOptions) {}

  private active(ctx: LiveContext) {
    return !this.disposed && ctx.isCurrent() && !ctx.signal?.aborted;
  }

  prepareLiveWorker(ctx: LiveContext) {
    if (this.child || !this.active(ctx)) return;
    const panel = this.options.livePanelId;
    const panelId =
      panel && Number.isSafeInteger(panel) && panel > 0 && panel <= 0xffffffff ? String(panel) : "";
    const file = this.options.workerPath ?? sideDiveToolPath("desktop-tools/side-dive-worker.mjs");
    const child = (this.child = fork(file, [], {
      execPath: process.execPath,
      execArgv: [],
      cwd: ctx.owner.workspaceRoot,
      stdio: ["ignore", "ignore", "ignore", "ipc"],
      env: {
        ...liveHelperEnvironment(),
        MEMMATE_SIDE_DIVE_WORKER: "1",
        MEMMATE_DESKTOP_IPC: "1",
        ELECTRON_RUN_AS_NODE: "1",
        MEMMY_DESKTOP_MANAGED_GATEWAY: "1",
        MEMMY_AGENT_DATA_DIR: this.options.dataRoot,
        MEMMY_AGENT_WORKSPACE: ctx.owner.workspaceRoot,
        MEMMATE_SIDE_DIVE_PANEL_PID: panelId ? String(process.pid) : "",
        MEMMATE_SIDE_DIVE_PANEL_ID: panelId,
      },
    }));
    this.context = ctx;
    child.on("message", (packet) => void this.receive(packet));
    child.once("error", () => this.dispose());
    child.once("exit", () => this.dispose());
  }

  private send(value: object) {
    try {
      if (!this.child?.connected) return this.dispose();
      this.child.send(value, (error) => {
        if (error) this.dispose();
      });
    } catch {
      this.dispose();
    }
  }

  private async receive(packet: unknown) {
    const ctx = this.context;
    if (
      !ctx ||
      !packet ||
      typeof packet !== "object" ||
      !this.active(ctx) ||
      Buffer.byteLength(JSON.stringify(packet)) > 16 * 1024 * 1024
    )
      return this.dispose();
    const raw = packet as Record<string, unknown>;
    if (raw.type === "memmate:desktop-tools:worker:result") {
      if (this.pending && raw.id === this.pending.id)
        this.pending.finish(raw.ok ? { ok: true, result: raw.result } : { ok: false, error: raw.error });
      return;
    }
    if (raw.type !== "memmate:desktop-tools:worker:channel" || raw.turnId !== ctx.owner.turnId) return;
    const message = raw.message as Record<string, unknown> | undefined;
    if (message?.type === "memmate:desktop-tools:stop-turn") {
      ctx.emit(message);
      return;
    }
    if (message?.type !== "memmate:native-control:request" || typeof message.requestId !== "string") return;
    const id = this.pending?.id;
    try {
      const result = await this.options.request(message, ctx);
      if (this.active(ctx) && this.pending?.id === id && result && typeof result === "object")
        this.send(result);
    } catch (error) {
      if (this.active(ctx) && this.pending?.id === id)
        this.send({
          type: "memmate:native-control:result",
          requestId: message.requestId,
          error: error instanceof Error ? error.message : "Native tool unavailable",
        });
    }
  }

  async handleRequest(
    call: { type: string; name: string; args: unknown; operation: string; requestId?: string },
    ctx: LiveContext,
  ) {
    if (
      !this.active(ctx) ||
      this.pending ||
      call.operation !== "call" ||
      (this.context && this.context.owner.turnId !== ctx.owner.turnId)
    )
      throw Error("inactive");
    this.prepareLiveWorker(ctx);
    this.context = ctx;
    return new Promise<object>((resolve) => {
      const id = randomUUID();
      const stop = () => this.dispose();
      const timer = setTimeout(stop, 6 * 60_000);
      timer.unref();
      this.pending = {
        id,
        finish: (value) => {
          clearTimeout(timer);
          ctx.signal?.removeEventListener("abort", stop);
          this.pending = undefined;
          resolve(value);
        },
      };
      ctx.signal?.addEventListener("abort", stop, { once: true });
      const { turnId, scopeKey, sessionId, workspaceRoot } = ctx.owner;
      this.send({
        type: "memmate:desktop-tools:worker:request",
        id,
        operation: "call",
        name: call.name,
        args: call.args,
        context: { turnId, scopeKey, sessionId, workspaceRoot },
      });
    });
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    this.context = undefined;
    this.pending?.finish({
      ok: false,
      error: "Desktop tool turn ended. Dispatched writes are not replayed.",
    });
    const child = this.child;
    this.child = undefined;
    if (!child) return;
    if (child.connected)
      try {
        child.disconnect();
      } catch {
        /* already disconnected */
      }
    if (child.exitCode === null && child.signalCode === null) {
      const timer = setTimeout(() => child.kill("SIGTERM"), 3000);
      timer.unref();
      child.once("exit", () => clearTimeout(timer));
    }
  }
}
