export const COMPUTER_USE_HOST_SOCKET = 'OPEN_COMPUTER_USE_APP_AGENT_HOST_SOCKET';
export const COMPUTER_USE_HOST_TOKEN = 'OPEN_COMPUTER_USE_APP_AGENT_HOST_TOKEN';
export const COMPUTER_USE_HOST_PID = 'OPEN_COMPUTER_USE_APP_AGENT_HOST_PID';

// A parent shell cannot opt the standard helper or shared agent into a
// SideDive invocation. The native listener alone assigns the live socket FD.
export function ordinaryComputerUseEnvironment(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  delete env.OPEN_COMPUTER_USE_SIDE_DIVE;
  delete env.OPEN_COMPUTER_USE_SIDE_DIVE_PANEL_ID;
  delete env.OPEN_COMPUTER_USE_LIVE_FD;
  return env;
}
import { liveHelperEnvironment } from "../side-dive/helper-environment.js";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";

// Only the main-owned MCP child leases an app agent. Screen capture, focus
// and generic desktop workers must never receive the local host token.
export function computerUseMcpEnvironment(live: boolean, panelID?: number): NodeJS.ProcessEnv {
  if (!live) return ordinaryComputerUseEnvironment();
  const env = liveHelperEnvironment();
  for (const key of [COMPUTER_USE_HOST_SOCKET, COMPUTER_USE_HOST_TOKEN, COMPUTER_USE_HOST_PID]) {
    const value = process.env[key];
    if (value !== undefined) env[key] = value;
  }
  env.OPEN_COMPUTER_USE_VISUAL_CURSOR = "0";
  env.OPEN_COMPUTER_USE_SIDE_DIVE = "1";
  env.OPEN_COMPUTER_USE_SIDE_DIVE_PANEL_ID = String(panelID ?? "");
  return env;
}

export type NativeComputerTool = { name: string; description: string; inputSchema: Record<string, unknown> };
/** A desktop-owned MCP process. It accepts only the fixed bundled helper path
 * supplied by main; model arguments never become process names or argv. */
export class NativeComputerUseClient {
  private child: ChildProcessWithoutNullStreams | null = null;
  private sequence = 0;
  private pending = new Map<number, { resolve(value: unknown): void; reject(error: Error): void; timer: ReturnType<typeof setTimeout> }>();
  private initialized: Promise<void> | null = null;
  private closed = false;
  constructor(private readonly binary: string, private readonly namespace?: string, private readonly live = false, private readonly panelID?: number) {}
  private open(): Promise<void> {
    if (this.closed) return Promise.reject(new Error("Native helper connection has ended"));
    if (this.initialized) return this.initialized;
    this.initialized = (async () => {
      const child = spawn(this.binary, ["mcp"], { stdio: "pipe", windowsHide: true,
        env: { ...computerUseMcpEnvironment(this.live, this.panelID),
          ...(this.namespace ? { OPEN_COMPUTER_USE_AGENT_SOCKET_NAMESPACE: this.namespace } : {}) } });
      this.child = child;
      let buffer = "";
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (chunk: string) => {
        buffer += chunk;
        if (Buffer.byteLength(buffer) > 16 * 1024 * 1024) { child.kill(); this.fail(new Error("Native helper response exceeds the limit")); return; }
        for (let end = buffer.indexOf("\n"); end >= 0; end = buffer.indexOf("\n")) {
          const line = buffer.slice(0, end); buffer = buffer.slice(end + 1);
          try {
            const response = JSON.parse(line);
            const pending = this.pending.get(response.id);
            if (!pending) continue;
            clearTimeout(pending.timer); this.pending.delete(response.id);
            if (response.error) pending.reject(new Error(String(response.error.message ?? "Native helper failed")));
            else pending.resolve(response.result);
          } catch { /* Non-protocol diagnostic lines are never evaluated. */ }
        }
      });
      child.stderr.resume();
      child.once("error", error => { if (this.child === child) this.fail(error); });
      child.once("exit", () => { if (this.child === child) this.fail(new Error("Native helper stopped; action results may be unknown and are not replayed")); });
      await this.request("initialize", { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "Memmy", version: "1" } });
      this.notify("notifications/initialized", {});
    })().catch(error => { this.initialized = null; throw error; });
    return this.initialized;
  }
  private fail(error: Error): void {
    for (const item of this.pending.values()) { clearTimeout(item.timer); item.reject(error); }
    this.pending.clear(); this.child = null; this.initialized = null;
  }
  private request(method: string, params: unknown, signal?: AbortSignal): Promise<unknown> {
    if (!this.child || signal?.aborted) return Promise.reject(new Error("Native helper is unavailable or the turn has ended"));
    const child = this.child, id = ++this.sequence;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.fail(new Error("Native helper timed out; action result is unknown and was not replayed"));
        child.kill();
      }, 120_000);
      const abort = () => {
        const pending = this.pending.get(id); if (!pending) return;
        this.fail(new Error("Native helper cancelled after dispatch; action result may be unknown and was not replayed"));
        child.kill();
      };
      this.pending.set(id, {
        timer,
        resolve: value => { signal?.removeEventListener("abort", abort); resolve(value); },
        reject: error => { signal?.removeEventListener("abort", abort); reject(error); },
      });
      signal?.addEventListener("abort", abort, { once: true });
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n", error => {
        if (error) { const item = this.pending.get(id); this.pending.delete(id); clearTimeout(timer); item?.reject(error); }
      });
    });
  }
  private notify(method: string, params: unknown): void { this.child?.stdin.write(JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n"); }
  async tools(): Promise<NativeComputerTool[]> {
    await this.open(); const result = await this.request("tools/list", {}) as { tools?: unknown };
    if (!Array.isArray(result?.tools) || result.tools.length > 64) throw new Error("Native helper returned an invalid tool catalog");
    return result.tools.filter((item): item is NativeComputerTool => !!item && typeof item === "object"
      && /^[a-z][a-z0-9_]{0,63}$/u.test(item.name) && typeof item.description === "string" && !!item.inputSchema && typeof item.inputSchema === "object");
  }
  async invoke(name: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> {
    await this.open(); signal?.throwIfAborted();
    const writer = this.live && name !== "get_app_state" && name !== "list_apps" ? this.child : null;
    const result = this.request("tools/call", { name, arguments: args }, signal);
    if (!writer) return result;
    try {
      return await result;
    } catch (error) {
      // A cancelled live gesture may still be releasing keys or buttons.
      // fail() detaches the helper before kill() takes effect. Only the
      // exit of this exact process ends the outstanding SideDive write.
      if (writer !== this.child && writer.pid != null && writer.exitCode === null && writer.signalCode === null)
        await new Promise<void>(resolve => writer.once("exit", () => resolve()));
      throw error;
    }
  }
  async ping(signal?: AbortSignal): Promise<void> { await this.open(); await this.request("ping", {}, signal); }
  turnEnded(): void { this.notify("notifications/turn-ended", {}); }
  dispose(): void { if (this.closed) return; this.closed = true; this.turnEnded(); const child = this.child; this.fail(new Error("Native helper disposed")); child?.kill(); }
}
