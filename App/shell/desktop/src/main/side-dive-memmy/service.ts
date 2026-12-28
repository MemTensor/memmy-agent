import { app, ipcMain, safeStorage, type IpcMainInvokeEvent } from "electron";
import { setTimeout as delay } from "node:timers/promises";
import type { SideDiveBackend } from "@memmy/backend";
import {
  SIDE_DIVE_SETUP_IPC,
  hasRequiredSideDivePermissions,
  type SideDivePermissions,
  type SideDiveSetup,
  type SideDiveSetupError,
  type SideDiveSetupResult,
} from "@memmy/desktop-interface";
import { SideDiveHost } from "../side-dive/host.js";
import { SideDiveMemory } from "../side-dive/memory.js";
import { NativePeer } from "../side-dive/native-peer.js";
import { nativeFailure } from "../side-dive/native-session.js";
import { NativeControlsService } from "../native-controls-service.js";
import { usesSideDiveFullControl } from "../side-dive/permission-policy.js";
import { memmyPermissionSnapshot, runHelperCommand } from "../memmy-screen-permission.js";
import { RealtimeAdmission } from "../model-platform/realtime-admission.js";
import { ModelError } from "../model-platform/error.js";
import { NATIVE_REALTIME_PROTOCOL, SIDE_DIVE_MODEL_ROLE, type EmployeeWorkstationConfig } from "../model-platform/profile.js";
import { codexConnection, negotiate, readCodex } from "./codex.js";
import { chatConnection, cloudProfile, currentAccount, omniConnection, thinkingControl } from "./models.js";
import {
  ConnectionStore,
  customFrom,
  digest,
  publicCustom,
  reusableSpeech,
  selection,
  SetupFailure,
  type Custom,
  type Endpoint,
  type Stored,
} from "./settings.js";
import { developmentVault } from "./local-vault.js";
import { SpeechStream } from "./speech.js";

interface Options {
  userData: string;
  binary: string | null;
  backend: SideDiveBackend;
  trusted(event: IpcMainInvokeEvent): boolean;
  microphone(): string;
  manageControlPermissions?(): Promise<unknown>;
  language(): string;
  hostWindow(): string | undefined;
  captureChanged?(status: SideDivePermissions["captureStatus"]): void;
}
interface Active {
  config: EmployeeWorkstationConfig;
  profile: string;
  source: Stored["source"];
  speech?: Endpoint;
}

/** An SDP answer only describes the transport. Wait for sd-fast to actually
 * create the session: account and quota failures can arrive on the data channel. */
export async function waitForSession(peer: Pick<NativePeer, "poll">, signal: AbortSignal) {
  for (;;) {
    signal.throwIfAborted();
    const { failed, messages } = await peer.poll();
    signal.throwIfAborted();
    const packets = messages.map((message) => JSON.parse(message));
    const rejected = packets.find((event) => event?.type === "error");
    if (rejected) {
      const failure = nativeFailure(rejected.error);
      if (failure.reason === "limit") throw new SetupFailure("limit");
      if (failure.reason === "authorization") throw new SetupFailure("codexPlan");
      throw new SetupFailure("connection");
    }
    if (failed) throw new SetupFailure("connection");
    if (packets.some((event) => event?.type === "session.created" && event.session?.id)) return;
    await delay(25, undefined, { signal });
  }
}

export async function verifyCodex(signal: AbortSignal) {
  const grant = await readCodex(signal);
  signal.throwIfAborted();
  // Use the same media negotiation as an actual turn with an empty canvas.
  // No microphone access, screen capture or command is needed for this check.
  const peer = new NativePeer();
  const close = () => peer.close();
  signal.addEventListener("abort", close, { once: true });
  try {
    const offer = await peer.offer();
    signal.throwIfAborted();
    const { answer, profile } = await negotiate(offer, signal, grant.profile, (s, refresh) =>
      refresh ? readCodex(s, true) : Promise.resolve(grant),
    );
    await peer.answer(answer);
    await waitForSession(peer, signal);
    return profile;
  } finally {
    signal.removeEventListener("abort", close);
    close();
  }
}

function issue(error: unknown): SideDiveSetupError {
  if (error instanceof SetupFailure) return error.code;
  if (error instanceof ModelError && error.reason === "authorization") return "login";
  return "connection";
}

export class MemmySideDive {
  private readonly store: ConnectionStore;
  private readonly host: SideDiveHost;
  private readonly controls: NativeControlsService;
  private stored?: Stored;
  private active?: Active;
  private memory?: SideDiveMemory;
  private problem?: SideDiveSetupError;
  private operation?: AbortController;
  private revision = 0;
  private disposed = false;
  private accountTimer?: NodeJS.Timeout;
  private checking?: Promise<SideDivePermissions>;

  constructor(private readonly options: Options) {
    const devProfile =
      !app.isPackaged && process.env.MEMMY_SIDE_DIVE_LOCAL === "1" && process.env.MEMMY_DEV_PROFILE_DIR;
    this.store = new ConnectionStore(
      options.userData,
      devProfile ? developmentVault(devProfile, options.userData) : safeStorage,
    );
    this.stored = this.store.load();
    const owner = () => (this.active ? { profile: this.active.profile } : null);
    this.controls = new NativeControlsService({
      owner,
      computerUseBinary: () => options.binary,
      readPermissions: () => this.permissions(),
      // The original live receiver owns the target, lease and task checks.
      // No second policy layer or ordinary agent permission prompt is involved.
      validateRequest: async () => {},
    });
    this.host = new SideDiveHost({
      memory: () => this.memory?.mode === "read-write" ? this.memory : undefined,
      nativeWriteback: () => this.memory?.mode === "write-only" ? this.memory : undefined,
      realtimeMemory: () => this.active?.source === "codex" ? this.options.backend.memory?.realtime : undefined,
      userData: options.userData,
      binary: options.binary ?? "",
      hostWindow: options.hostWindow,
      captureChanged: options.captureChanged,
      readControlPermissions: () => this.permissions(),
      manageControlPermissions: options.manageControlPermissions,
      controls: this.controls,
      owner,
      config: () => this.active?.config ?? null,
      usesCloudSpeech: () => this.active?.source === "cloud",
      trusted: options.trusted,
      language: options.language,
      revision: () => this.revision,
      speech: {
        getTicket: () => this.active?.profile ?? null,
        refreshTicket: async (rejected) => !rejected && !!this.active,
        openLive: () => this.openSpeech(),
      },
    });
    const register = (name: keyof typeof SIDE_DIVE_SETUP_IPC, run: (value: unknown) => unknown) => {
      ipcMain.handle(SIDE_DIVE_SETUP_IPC[name], (event, value: unknown) => {
        if (this.disposed || !options.trusted(event)) throw Error("SideDive is unavailable");
        return run(value);
      });
    };
    register("setup", () => this.setup());
    register("indexStatus", () => this.stored?.source === "codex" ? options.backend.memory?.indexStatus?.() : undefined);
    register("select", (input) => this.select(input));
    register("cancelSelection", () => this.operation?.abort());
    register("permissions", () => this.permissions());
    register("activate", () => this.activate());
  }

  private permissions() {
    if (!this.checking)
      this.checking = this.readPermissions().finally(() => {
        this.checking = undefined;
      });
    return this.checking;
  }
  private async readPermissions(): Promise<SideDivePermissions> {
    const { binary, microphone } = this.options;
    const full = usesSideDiveFullControl();
    const state: SideDivePermissions = {
      ...(full && { fullControlRequired: true }),
      screenRecording: "unknown",
      accessibility: "unknown",
      microphone: microphone() === "granted" ? "granted" : "required",
      helperAvailable: !!binary,
    };
    if (!binary) return state;
    try {
      // No History proxy. While a panel is live, its own reader is
      // authoritative, including a timeout or a revoked permission.
      const live = this.host.runtimePermissions();
      const stdout = live ? JSON.stringify(await live) ?? "" :
        (await runHelperCommand(binary, ["side-dive-permissions"])).stdout;
      const result = memmyPermissionSnapshot(stdout, true, full);
      if (result.failure || result.screenRecording === "unknown" || (!full && result.accessibility === "unknown"))
        return { ...state, helperAvailable: false };
      state.screenRecording = result.screenRecording;
      state.accessibility = result.accessibility;
      const capture = this.host.captureStatus;
      if (capture && result.screenRecording === "granted") state.captureStatus = capture;
      if (result.controlStatus) state.controlStatus = result.controlStatus;
    } catch {
      state.helperAvailable = false;
    }
    return state;
  }
  private openSpeech() {
    const active = this.active;
    if (!active) throw new ModelError("connection", true);
    const current = () => this.active === active && !this.disposed;
    if (active.source === "cloud") {
      const account = currentAccount(this.options.backend, active.profile);
      return new SpeechStream(
        account,
        () => current() && this.options.backend.account()?.credential === account.credential,
      );
    }
    if (active.speech) return new SpeechStream(active.speech, current);
    throw new ModelError("connection", true);
  }
  private reset() {
    this.revision++;
    this.memory?.dispose();
    this.memory = undefined;
    clearInterval(this.accountTimer);
    this.accountTimer = undefined;
    this.active = undefined;
    this.host.sync();
    this.controls.dispose();
  }
  private checkAccount() {
    if (this.active?.source !== "cloud") return;
    const account = this.options.backend.account();
    if (!account || cloudProfile(account) !== this.active.profile) {
      this.problem = "login";
      this.reset();
    }
  }
  private async setup(): Promise<SideDiveSetup> {
    this.checkAccount();
    this.memory?.preload();
    const stored = this.stored;
    let saved: Custom | undefined;
    try {
      saved = await this.store.unseal(stored?.custom);
    } catch {
      /* The form can accept a fresh key. */
    }
    const reuse = await reusableSpeech(this.options.backend);
    const account = this.options.backend.account();
    const chat = stored?.source === "cloud" ? account :
      stored?.source === "openai" && saved?.source === "openai" ? saved.model : undefined;
    return {
      source: stored?.source,
      supportsThinking: !!chat && !!thinkingControl(chat),
      ready: !!this.active,
      signedIn: !!account,
      issue: this.problem,
      saved: publicCustom(saved),
      ...(reuse && { reuse: { model: reuse.model, url: reuse.url } }),
    };
  }

  private async prepare(value: Stored, custom?: Custom): Promise<Active> {
    const { source, profile } = value;
    const { backend } = this.options;
    if (source === "cloud") currentAccount(backend, profile);
    let speech: Endpoint | undefined;
    if (source === "openai" || source === "omni") {
      custom ??= await this.store.unseal(value.custom);
      if (!custom || custom.source !== source) throw new SetupFailure("credentials");
      if (custom.source === "openai") {
        speech = custom.speech === "memmy" ? await reusableSpeech(backend) : custom.speech;
        if (!speech) throw new SetupFailure("speech");
      }
    }
    const route = custom;
    const apiModelId =
      source === "codex" ? "sd-fast" : source === "cloud" ? "agent_chat" : route!.model.model;
    const name =
      source === "codex" ? "Codex" : source === "cloud" ? "Memmy Cloud" : apiModelId;
    const protocol =
      source === "codex" ? NATIVE_REALTIME_PROTOCOL : source === "omni" ? "qwen-omni-realtime" : undefined;
    const gate = new RealtimeAdmission();
    return {
      source,
      profile,
      speech,
      config: {
        // This is a non-routable scope identifier. Only the transports below can open connections.
        modelProxy: { baseUrl: "memmy:side-dive/" + source, chatPathTemplate: "" },
        agents: [{ id: "side-dive", isDefault: true }],
        systemModels: {
          [SIDE_DIVE_MODEL_ROLE]: { id: source, name, apiModelId, realtimeProtocol: protocol },
          ...(!protocol && {
            asr_model_id: {
              id: source + ".asr",
              name: speech?.model ?? "Memmy ASR",
              speechMode: "live",
              formats: ["pcm"],
            },
          }),
        },
        transport: {
          chat(current) {
            if (source === "cloud") return chatConnection(current, () => currentAccount(backend, profile));
            if (route?.source === "openai") return chatConnection(current, route.model);
            throw new ModelError("connection", true);
          },
          realtime(current) {
            if (source === "codex") return codexConnection(profile, current);
            if (route?.source === "omni") return omniConnection(route.model, current, gate);
            throw new ModelError("connection", true);
          },
        },
      },
    };
  }
  private apply(stored: Stored, active?: Active) {
    this.reset();
    this.stored = stored;
    this.active = active;
    if (active && this.options.backend.memory)
      this.memory = new SideDiveMemory(this.options.backend.memory, active.source === "codex" ? "write-only" : "read-write");
    this.problem = undefined;
    if (active?.source === "cloud") {
      this.accountTimer = setInterval(() => this.checkAccount(), 1000);
      this.accountTimer.unref();
    }
    // Only non-Codex routes preload preferences, and only on page or panel open.
    this.host.sync();
  }

  /** Restore only an already activated setup. A fresh install does no model
   * or permission probing until the person enters SideDive. */
  async restore() {
    const stored = this.stored;
    if (!stored?.ready) return;
    const revision = this.revision;
    try {
      const active = await this.prepare(stored);
      if (!hasRequiredSideDivePermissions(await this.permissions())) throw new SetupFailure("permissions");
      if (this.revision === revision && !this.disposed && !this.operation) this.apply(stored, active);
    } catch (error) {
      if (this.revision === revision && !this.disposed) this.problem = issue(error);
    }
  }
  private async select(raw: unknown): Promise<SideDiveSetupResult> {
    this.operation?.abort();
    const op = (this.operation = new AbortController());
    try {
      const input = selection.safeParse(raw);
      if (!input.success)
        throw new SetupFailure(input.error.issues.some((i) => i.path[0] === "speech") ? "speech" : "model");
      const { source } = input.data;
      let profile: string;
      let custom: Custom | undefined;
      let sealed = this.stored?.custom;
      if (source === "codex") {
        profile = await verifyCodex(AbortSignal.any([op.signal, AbortSignal.timeout(35000)]));
      } else if (source === "cloud") {
        const account = this.options.backend.account();
        if (!account) throw new SetupFailure("login");
        profile = cloudProfile(account);
      } else {
        let prior: Custom | undefined;
        try {
          prior = await this.store.unseal(sealed);
        } catch {
          /* Allow replacement with fresh credentials. */
        }
        custom = customFrom(input.data, prior);
        sealed = await this.store.seal(custom);
        profile = digest(source, custom.model.url, custom.model.model, custom.model.key);
      }
      // Keep the first setup explicit. On a switch, check the current reader before replacing it.
      const ready = !!this.stored && hasRequiredSideDivePermissions(await this.permissions());
      const next: Stored = { source, profile, custom: sealed, ready };
      const active = await this.prepare(next, custom);
      op.signal.throwIfAborted();
      this.store.write(next);
      this.apply(next, ready ? active : undefined);
      return { ok: true };
    } catch (error) {
      return { ok: false, error: op.signal.aborted ? "cancelled" : issue(error) };
    } finally {
      if (this.operation === op) this.operation = undefined;
    }
  }
  private async activate(): Promise<SideDiveSetupResult> {
    const stored = this.stored;
    try {
      if (!stored) throw new SetupFailure("model");
      if (!hasRequiredSideDivePermissions(await this.permissions())) throw new SetupFailure("permissions");
      const active = await this.prepare(stored);
      if (this.disposed || stored !== this.stored || this.operation) throw new SetupFailure("cancelled");
      if (!this.active) {
        const next = { ...stored, ready: true };
        this.store.write(next);
        this.apply(next, active);
      }
      return { ok: true };
    } catch (error) {
      return { ok: false, error: issue(error) };
    }
  }
  dispose() {
    this.disposed = true;
    this.operation?.abort();
    this.reset();
    for (const channel of Object.values(SIDE_DIVE_SETUP_IPC)) ipcMain.removeHandler(channel);
    return this.host.dispose();
  }
}
