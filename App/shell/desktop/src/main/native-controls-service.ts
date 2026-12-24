// SideDive uses the helper's live receiver/observation path only. Other Memmy
// computer-use requests continue through their existing agent and approvals.
import { existsSync } from "node:fs";
import { sideDiveToolPath } from "./desktop-tools-service.js";
import { employeeLocalOwnerKey, type EmployeeLocalOwner } from "./employee-local-owner.js";
import { nativeExecutableTarget, resolveNativeApp, assertSameNativeApp, type NativeAuthorizationTarget, type ResolvedNativeApp, type NativeAppIdentity } from "./native-controls/native-app-resolution.js";
import { NativeComputerUseClient } from "./native-controls/native-computer-use-client.js";
import { NativeAppLeases } from "./native-controls/native-app-leases.js";
import { LiveAccessDeniedError, LiveAppBinding } from "./side-dive/binding.js";
export type NativeControlsOwner = EmployeeLocalOwner & { unattended?: boolean };
export interface NativeControlsServiceOptions {
  owner(): NativeControlsOwner | null;
  computerUseBinary(): string | null;
  readPermissions?(): Promise<{ screenRecording: string; accessibility: string }>;
  protectedSurfaceRevision?(): number;
  validateRequest(owner: NativeControlsOwner, capability: "computer-use", operation: "connect" | "invoke", target: NativeAuthorizationTarget | NativeAppIdentity): Promise<void>;
  platform?: NodeJS.Platform;
}
export class NativeControlsService {
  private readonly clients = new Map<string, { client: NativeComputerUseClient; owner: NativeControlsOwner & { sessionId: string; turnId: string }; connectionId: string; current(): boolean; live?: LiveAppBinding }>();
  private clientMonitor: ReturnType<typeof setInterval> | null = null;
  private readonly appLeases = new NativeAppLeases();
  constructor(private readonly options: NativeControlsServiceOptions) {}

  async getComputerUseSetting() {
    // This adapter has no authority to handle ordinary agent requests.
    return { available: false, enabled: false };
  }
  private assertOwner(owner: NativeControlsOwner): void {
    const current = this.options.owner();
    if (!current || employeeLocalOwnerKey(current) !== employeeLocalOwnerKey(owner)) throw new Error("Native control user changed");
  }
  private nativeBinary(): string {
    const binary = this.options.computerUseBinary();
    if (!binary) throw Error("Native Computer Use helper is not installed");
    return nativeExecutableTarget(binary).executablePath;
  }
  private async validateHelper(owner: NativeControlsOwner, operation: "connect" | "invoke", isCurrent = () => true): Promise<void> {
    const target = nativeExecutableTarget(this.nativeBinary());
    await this.options.validateRequest(owner, "computer-use", operation, target);
    this.assertOwner(owner);
    if (!isCurrent() || nativeExecutableTarget(this.nativeBinary()).fingerprint !== target.fingerprint) throw Error("Native helper changed or turn ended during authorization");
  }
  private async resolveApplication(query: string): Promise<ResolvedNativeApp> {
    return resolveNativeApp(this.nativeBinary(), query, this.options.platform ?? process.platform);
  }
  /** Resolve installation metadata during worker startup. This grants no
   * access and never launches the target, reads its windows or dispatches. */
  async prepareLiveResolution(owner: NativeControlsOwner, isCurrent: () => boolean, live: LiveAppBinding) {
    const revision = this.options.protectedSurfaceRevision?.() ?? 0;
    if (!isCurrent() || revision % 2 !== 0 || owner.unattended ||
        (this.options.platform ?? process.platform) !== "darwin") return;
    this.assertOwner(owner);
    await this.validateHelper(owner, "invoke", isCurrent);
    if ((this.options.protectedSurfaceRevision?.() ?? 0) === revision)
      live.prefetch(query => this.resolveApplication(query));
  }
  private computerClient(owner: NativeControlsOwner & { sessionId: string; turnId: string }, connectionId: string, isCurrent: () => boolean, live?: LiveAppBinding): NativeComputerUseClient {
    const binary = this.options.computerUseBinary();
    if (!binary || !existsSync(binary)) throw new Error("Native Computer Use helper is not installed");
    const key = JSON.stringify([employeeLocalOwnerKey(owner), owner.sessionId, owner.turnId, connectionId,
      ...(live ? ["side-dive"] : [])]);
    let entry = this.clients.get(key);
    if (entry && entry.live !== live) throw Error("Native control owner changed");
    if (!entry) {
      entry = { client: new NativeComputerUseClient(binary, key, !!live, live?.panelID), owner: { ...owner }, connectionId, current: isCurrent, live };
      this.clients.set(key, entry);
    }
    this.clientMonitor ??= setInterval(() => {
      for (const [id, value] of this.clients) {
        const activeOwner = this.options.owner();
        if (!value.current() || !activeOwner || employeeLocalOwnerKey(value.owner) !== employeeLocalOwnerKey(activeOwner)) {
          this.closeClient(id);
        }
      }
      if (!this.clients.size && this.clientMonitor) { clearInterval(this.clientMonitor); this.clientMonitor = null; }
    }, 100);
    this.clientMonitor.unref?.();
    return entry.client;
  }
  private taskKey(owner: NativeControlsOwner & { sessionId: string; turnId: string }): string {
    return JSON.stringify([employeeLocalOwnerKey(owner), owner.sessionId, owner.turnId]);
  }
  private closeClient(key: string): void {
    const entry = this.clients.get(key); if (!entry) return;
    entry.client.dispose(); this.clients.delete(key);
    const task = this.taskKey(entry.owner);
    if (![...this.clients.values()].some(value => this.taskKey(value.owner) === task)) this.appLeases.release(task);
  }
  private async claimApp(owner: NativeControlsOwner & { sessionId: string; turnId: string }, app: NativeAppIdentity,
    isCurrent: () => boolean, signal?: AbortSignal): Promise<string | null> {
    const key = JSON.stringify([app.platform, app.appId.toLowerCase()]), task = this.taskKey(owner), deadline = Date.now() + 20_000;
    while (this.appLeases.heldByOther(key, task)) {
      this.assertOwner(owner); if (!isCurrent() || signal?.aborted) throw Error("Native control turn ended while waiting for the app");
      if (Date.now() >= deadline) return null;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    this.appLeases.claim(key, task); return key;
  }
  // Main-process only. The receiver comes from the signed helper's hit
  // test, never the planner. Dock items, menus and system overlays may
  // have no application catalog entry or conventional document window.
  async withSideDiveReceiver<T>(
    owner: NativeControlsOwner & { sessionId: string; turnId: string },
    receiver: import("./side-dive/display-input.js").Receiver,
    current: () => boolean, signal: AbortSignal, invoke: () => Promise<T>,
  ): Promise<T> {
    // A separate workflow's dialog is not an employee session change.
    // SideDive is interactive and binds each dispatch to its live receiver.
    const active = () => !signal.aborted && current();
    this.assertOwner(owner);
    if (owner.unattended || !active() || (this.options.platform ?? process.platform) !== "darwin")
      throw new LiveAccessDeniedError("SideDive is not active");
    await this.validateHelper(owner, "invoke", active);
    const file = nativeExecutableTarget(receiver.executable);
    const app = { platform: "darwin" as const, appId: receiver.app, displayName: receiver.name };
    await this.options.validateRequest(owner, "computer-use", "invoke", { ...file, app, pid: receiver.pid } as ResolvedNativeApp);
    this.assertOwner(owner);
    if (!active()) throw new LiveAccessDeniedError("Session changed");
    const lease = await this.claimApp(owner, app, active, signal);
    if (!lease) throw new LiveAccessDeniedError("Another task is using this app");
    try {
      this.assertOwner(owner);
      if (!active() || nativeExecutableTarget(receiver.executable).fingerprint !== file.fingerprint)
        throw new LiveAccessDeniedError("Receiver changed");
      // The helper consumes the single-use target only after checking
      // PID, launch time, bundle, executable, input and display again.
      return await invoke();
    } finally {
      this.appLeases.release(this.taskKey(owner));
    }
  }
  async handleRuntimeRequest(owner: NativeControlsOwner & { sessionId: string; turnId: string }, raw: unknown, isTurnCurrent: () => boolean, signal?: AbortSignal, fromPreview = false,
    beforeInput?: () => Promise<boolean>, live?: LiveAppBinding): Promise<unknown> {
    const protectedRevision = this.options.protectedSurfaceRevision?.() ?? 0;
    if (protectedRevision % 2 === 1) throw Error("Finish the workplace confirmation before using native controls");
    const isCurrent = () => isTurnCurrent() && (this.options.protectedSurfaceRevision?.() ?? 0) === protectedRevision;
    this.assertOwner(owner); if (!isCurrent()) throw new Error("Native control turn has ended");
    if (!raw || typeof raw !== "object" || Array.isArray(raw) || JSON.stringify(raw).length > 600_000) throw new Error("Invalid native control request");
    const request = raw as Record<string, unknown>;
    // Only SideDive's private in-process call can carry a binding. Neither
    // the preview flag, nor a request field, nor an existing connection can
    // change how an ordinary Computer Use operation is authorized.
    if (live && (!LiveAppBinding.consumeCall(request, owner, live) || !fromPreview || owner.unattended ||
        (this.options.platform ?? process.platform) !== "darwin")) throw Error("Invalid live control owner");
    if (request.type !== "memmate:native-control:request" || typeof request.requestId !== "string" || request.requestId.length > 64) throw new Error("Invalid native control request");
    const finish = (result: unknown) => {
      this.assertOwner(owner); if (!isCurrent()) throw new Error("Native control turn has ended; result was not replayed");
      return { type: "memmate:native-control:result", requestId: request.requestId, result };
    };
    const connectionId = typeof request.connectionId === "string" && /^[a-f0-9]{32}$/u.test(request.connectionId) ? request.connectionId : "default";
    if (request.connectionId !== undefined && connectionId === "default") throw Error("Invalid native connection identity");
    if (request.operation === "computer-use-close" || request.operation === "turn-ended") {
      for (const [key, entry] of this.clients) {
        if (entry.live === live && employeeLocalOwnerKey(entry.owner) === employeeLocalOwnerKey(owner) && entry.owner.sessionId === owner.sessionId
          && (request.operation === "turn-ended" ? entry.owner.turnId === owner.turnId : entry.connectionId === connectionId)) {
          this.closeClient(key);
        }
      }
      return finish({ ok: true });
    }
    if (request.operation === "computer-use-context") {
      await this.validateHelper(owner, "invoke", isCurrent);
      live?.prefetch(query => this.resolveApplication(query));
      const binary = this.nativeBinary();
      const focusGuard = sideDiveToolPath("native/side-dive-focus-guard");
      if (!existsSync(focusGuard)) throw Error("SideDive focus helper unavailable");
      return finish({ binary, focusGuard });
    }
    if (request.operation === "computer-use-permissions") {
      await this.validateHelper(owner, "invoke", isCurrent);
      const permissions = await this.options.readPermissions?.();
      if (!permissions) return finish({ state: "unknown" });
      for (const permission of ["accessibility", "screenRecording"] as const) {
        if (permissions[permission] !== "granted") return finish({ state: "missing", permission });
      }
      return finish({ state: "granted" });
    }
    if (request.operation === "computer-use-ping") {
      await this.validateHelper(owner, "invoke", isCurrent);
      await this.computerClient(owner, connectionId, isCurrent, live).ping(signal);
      return finish({ ok: true });
    }
    if (request.operation === "catalog" || request.operation === "computer-use-catalog") {
      const setting = live ? undefined : await this.getComputerUseSetting();
      const available = !!live || (setting?.enabled && setting.available);
      if (available) await this.validateHelper(owner, "invoke", isCurrent);
      const tools = available ? await this.computerClient(owner, connectionId, isCurrent, live).tools() : [];
      return finish({ tools: request.operation === "computer-use-catalog" ? tools : tools.map(tool => ({ ...tool, name: `mcp_memmate_computer_use_${tool.name}` })) });
    }
    if (request.operation !== "computer-use-call" || typeof request.name !== "string" || !request.name.startsWith("mcp_memmate_computer_use_")
      || !request.args || typeof request.args !== "object" || Array.isArray(request.args)) throw new Error("Invalid native operation");
    if (!live) {
      const setting = await this.getComputerUseSetting();
      if (!setting.enabled || !setting.available) throw new Error("Enable Computer Use in Memmy settings first");
    }

    if (!live) throw new LiveAccessDeniedError("Live session required");
    const resolve = (query:string) => live
      ? live.resolve(query, q => this.resolveApplication(q)) : this.resolveApplication(query);
    const client = this.computerClient(owner, connectionId, isCurrent, live), name = request.name.slice("mcp_memmate_computer_use_".length);
    const catalog = await client.tools(); if (!catalog.some(tool => tool.name === name)) throw new Error("Unknown native helper tool");
    const args = structuredClone(request.args) as Record<string, unknown>;
    let appIdentity: NativeAppIdentity | undefined;
    let resolvedApp: ResolvedNativeApp | undefined;
    if (name !== "list_apps") {
      if (typeof args.app !== "string" || !args.app.trim() || args.app.length > 256) throw new Error("Native app identity is required");
      try {
        resolvedApp = await resolve(args.app);
      } catch (error) {
        // Resolution happens before tools/call. Preserve this known failure as
        // an MCP tool error, rather than making the managed session infer a
        // lost response and block the rest of the turn as uncertain.
        return finish({ isError: true, _meta: { memmyComputerUse: { noActionDispatched: true } },
          content: [{ type: "text", text: error instanceof Error ? error.message : String(error) }] });
      }
      appIdentity = resolvedApp.app;
      args.app = resolvedApp.app.platform === "win32" && resolvedApp.pid ? String(resolvedApp.pid) : appIdentity.appId;
      if (resolvedApp.app.platform === "win32") args._memmy_expected_app_id = appIdentity.appId;
    }
    if (resolvedApp) await this.options.validateRequest(owner, "computer-use", "invoke", resolvedApp);
    else await this.validateHelper(owner, "invoke", isCurrent);
    this.assertOwner(owner); if (!isCurrent()) throw new Error("Native control turn ended before dispatch");

    if (name !== "list_apps" && !(appIdentity && await live.granted(appIdentity.appId)))
      throw new LiveAccessDeniedError("System permission required");
    this.assertOwner(owner); if (!isCurrent()) throw Error("Native turn ended before helper dispatch");
    const lease = appIdentity && name !== "get_app_state" ? await this.claimApp(owner, appIdentity, isCurrent, signal) : undefined;
    if (lease === null) return finish({ isError: true, _meta: { memmyComputerUse: { noActionDispatched: true } }, content: [{ type: "text", text: "This app is being used by another Memmy task. The action was not sent. Observe it again shortly or continue other steps." }] });
    this.assertOwner(owner); if (!isCurrent() || signal?.aborted) throw Error("Native control turn ended before dispatch");
    if (resolvedApp) {
      try {
        // Verify once after authorization, permission setup and any lease wait.
        // On Windows each lookup starts PowerShell and scans the Start menu;
        // another lookup before the wait adds cost without covering this boundary.
        assertSameNativeApp(resolvedApp, await resolve(resolvedApp.app.appId));
      } catch (error) {
        // No tools/call was sent. Keep this a known failure so a transient
        // lookup cannot be mistaken for a lost action and block the whole turn.
        return finish({ isError: true, _meta: { memmyComputerUse: { noActionDispatched: true } },
          content: [{ type: "text", text: error instanceof Error ? error.message : String(error) }] });
      }
    }
    // A live panel can be interrupted while awaiting an app lease or OS
    // approval. Validate its frame once more at the last dispatch boundary.
    if (beforeInput && lease && !(await beforeInput())) {
      return finish({ isError: true, _meta: { memmyComputerUse: { noActionDispatched: true } },
        content: [{ type: "text", text: "The screen or user input changed. Nothing was sent." }] });
    }
    this.assertOwner(owner); if (!isCurrent() || signal?.aborted) throw Error("Native control turn ended during final executable verification");
    if (live && appIdentity && name === "get_app_state") live.observing(appIdentity.appId);
    if (live && name === "drag") {
      // Keep live timing out of the public schema and worker payload. Only
      // the panel's per-call preference can reach the bound native gesture.
      delete args._memmate_sidedive_drag_speed;
      delete args._memmate_sidedive_drag_pauses;
      if (beforeInput && lease && live.dragSpeed) {
        args._memmate_sidedive_drag_speed = live.dragSpeed;
        if (live.dragPauses) args._memmate_sidedive_drag_pauses = live.dragPauses;
      }
    }
    const result = await client.invoke(name, args, signal).finally(() => { if (lease) this.appLeases.touch(lease, this.taskKey(owner)); });

    return finish(result);
  }
  dispose(): void {
    for (const key of this.clients.keys()) this.closeClient(key);
    if (this.clientMonitor) clearInterval(this.clientMonitor);
    this.clientMonitor = null;
  }
}
