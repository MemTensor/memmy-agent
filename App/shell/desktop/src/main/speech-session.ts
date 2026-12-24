import WebSocket, { type RawData } from "ws";
import {
  desktopSpeechAvailability,
  reduceSpeechTranscript,
  renderSpeechTranscript,
  speechProxyUrl,
  type EmployeeWorkstationConfig,
  type SpeechTranscriptState
} from "./model-platform/profile.js";

const FRAME_LIMIT = 1024 * 1024;
const STARTED_TIMEOUT_MS = 15_000;
const STOP_TIMEOUT_MS = 10_000;

export interface SpeechClientEvent {
  type: "partial" | "final" | "finished" | "error";
  text?: string;
  code?: string;
  message?: string;
}

export type SpeechIpcResult<T extends object> = ({ ok: true } & T) | { ok: false; code: string; message: string };

export class SpeechFailure extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "SpeechFailure";
    this.code = code;
  }
}

export interface SpeechSocket {
  send(data: string | Buffer): void;
  close(): void;
  on(event: string, listener: (...args: any[]) => void): void;
}

interface SpeechSocketFactory {
  connect(url: string, headers: Record<string, string>): SpeechSocket;
}

export interface DesktopSpeechServiceOptions {
  getTicket: () => string | null;
  refreshTicket: (rejected: boolean) => Promise<boolean>;
  fetchFn?: typeof fetch;
  sockets?: SpeechSocketFactory;
  openLive?: () => SpeechSocket;
}

/** One employee speech session. The workstation ticket never leaves this process. */
export class DesktopSpeechService {
  #config: EmployeeWorkstationConfig | null = null;
  #identity: string | null = null;
  #generation = 0;
  #starting: object | null = null;
  #requests = new Set<AbortController>();
  #invalidatedListeners = new Set<() => void>();
  #live: LiveSpeech | null = null;
  #listeners = new Set<(event: SpeechClientEvent) => void>();
  readonly #options: DesktopSpeechServiceOptions;
  readonly #fetch: typeof fetch;
  readonly #sockets: SpeechSocketFactory;

  constructor(options: DesktopSpeechServiceOptions) {
    this.#options = options;
    this.#fetch = options.fetchFn ?? fetch;
    this.#sockets = options.sockets ?? nodeSpeechSockets();
  }

  /** The owner key includes the server, enterprise and employee; tickets alone are not an identity. */
  setIdentity(ownerKey: string | null): void {
    if (ownerKey === this.#identity) return;
    this.cancel();
    this.#identity = ownerKey;
    this.#config = null;
  }

  updateConfig(config: EmployeeWorkstationConfig | null): void {
    const scope = (value: EmployeeWorkstationConfig | null) => JSON.stringify(value && {
      proxy: value.modelProxy.baseUrl,
      agents: value.agents.map((agent) => agent.id).sort(),
      asr: value.systemModels?.asr_model_id ?? null
    });
    // Heartbeats repeat the same config; do not interrupt the current utterance.
    if (scope(config) !== scope(this.#config)) this.cancel();
    this.#config = config;
  }

  onSessionInvalidated(listener: () => void): () => void {
    this.#invalidatedListeners.add(listener);
    return () => this.#invalidatedListeners.delete(listener);
  }

  onEvent(listener: (event: SpeechClientEvent) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  async transcribe(input: { agentId: string; audioBase64: string; mimeType: string }): Promise<SpeechIpcResult<{ text: string }>> {
    const gate = this.#gate(input.agentId, "file");
    if (!gate.ok) return gate;
    const controller = new AbortController();
    this.#requests.add(controller);
    try {
      return await this.#withTicket(async (ticket) => {
        const response = await this.#fetch(gate.url, {
          method: "POST",
          headers: { authorization: `Bearer ${ticket}`, "content-type": "application/json" },
          body: JSON.stringify({ file: input.audioBase64, mimeType: input.mimeType }),
          signal: controller.signal
        });
        const body = await response.text();
        if (!response.ok) throw failureFromHttp(response.status, body);
        let parsed: { text?: unknown };
        try {
          parsed = JSON.parse(body) as { text?: unknown };
        } catch {
          throw new SpeechFailure("upstream_error", "Speech recognition failed");
        }
        if (typeof parsed.text !== "string") throw new SpeechFailure("upstream_error", "Speech recognition failed");
        return { text: parsed.text };
      });
    } finally {
      this.#requests.delete(controller);
    }
  }

  async start(input: { agentId: string }, onUnexpectedClose?: () => void): Promise<SpeechIpcResult<{ ready: true }>> {
    if (this.#live || this.#starting) return fail("session_limit", "Voice input is already in progress");
    const gate = this.#gate(input.agentId, "live");
    if (!gate.ok) return gate;
    const generation = this.#generation;
    const starting = {};
    this.#starting = starting;
    try {
      return await this.#withTicket(async (ticket) => {
        const live = new LiveSpeech(this.#options.openLive?.() ?? this.#sockets.connect(gate.url, { authorization: `Bearer ${ticket}` }), (event) => {
          if (generation === this.#generation && this.#live === live) this.#emit(event);
        }, () => {
          if (generation === this.#generation && this.#live === live) onUnexpectedClose?.();
        });
        this.#live = live;
        try {
          await live.open(!!onUnexpectedClose);
          // A terminal frame can arrive alongside "started", before the
          // continuous listener has had a chance to switch to listening.
          if (onUnexpectedClose && !live.streaming) {
            throw new SpeechFailure("upstream_error", "The voice connection is closed");
          }
          return { ready: true as const };
        } catch (error) {
          if (this.#live === live) this.#live = null;
          live.close();
          throw error;
        }
      });
    } finally {
      if (this.#starting === starting) this.#starting = null;
    }
  }

  pushAudio(chunk: Buffer): void {
    if (chunk.length > FRAME_LIMIT) {
      this.#emit({ type: "error", code: "payload_too_large", message: "This voice segment is too large" });
      this.cancel();
      return;
    }
    this.#live?.pushAudio(chunk);
  }

  async stop(): Promise<SpeechIpcResult<{ text: string }>> {
    const live = this.#live;
    if (!live) return fail("asr_unavailable", "There is no voice input in progress");
    const generation = this.#generation;
    try {
      const text = await live.stop();
      this.#assertCurrent(generation);
      return { ok: true, text };
    } catch (error) {
      return asResult(error);
    } finally {
      if (this.#live === live) this.#live = null;
    }
  }

  cancel(): void {
    this.#generation += 1;
    this.#starting = null;
    for (const request of this.#requests) request.abort();
    this.#requests.clear();
    const live = this.#live;
    this.#live = null;
    live?.close();
    for (const listener of this.#invalidatedListeners) listener();
  }

  #assertCurrent(generation: number): void {
    if (!this.#identity || generation !== this.#generation) {
      throw new SpeechFailure("session_changed", "The account or voice configuration changed. Start voice input again");
    }
  }

  #emit(event: SpeechClientEvent): void {
    for (const listener of this.#listeners) listener(event);
  }

  #gate(agentId: string, mode: "file" | "live"): { ok: true; url: string } | { ok: false; code: string; message: string } {
    const config = this.#identity ? this.#config : null;
    const availability = desktopSpeechAvailability(config?.systemModels?.asr_model_id);
    if (!config || availability.state !== mode) return fail("asr_unavailable", "The administrator has not configured an available speech recognition service");
    if (!config.agents.some((agent) => agent.id === agentId)) return fail("asr_unavailable", "No Agents are currently available");
    if (mode === "live" && this.#options.openLive) return { ok: true, url: "" };
    const baseUrl = config.modelProxy.baseUrl;
    const url = baseUrl ? speechProxyUrl(baseUrl, agentId, mode) : null;
    if (!url) return fail("asr_unavailable", "The voice service address is unavailable");
    return { ok: true, url };
  }

  async #withTicket<T extends object>(run: (ticket: string) => Promise<T>): Promise<SpeechIpcResult<T>> {
    const generation = this.#generation;
    const invoke = async (ticket: string) => {
      this.#assertCurrent(generation);
      const result = await run(ticket);
      this.#assertCurrent(generation);
      return { ok: true as const, ...result };
    };
    try {
      const first = await this.#ticket(false, generation);
      if (!first) return fail("invalid_ticket", "Sign in again");
      try {
        return await invoke(first);
      } catch (error) {
        this.#assertCurrent(generation);
        if (!isTicketFailure(error)) throw error;
        const next = await this.#ticket(true, generation);
        if (!next) return fail("invalid_ticket", "Sign in again");
        return await invoke(next);
      }
    } catch (error) {
      if (generation !== this.#generation) return fail("session_changed", "The account or voice configuration changed. Start voice input again");
      return asResult(error);
    }
  }

  async #ticket(rejected: boolean, generation: number): Promise<string | null> {
    this.#assertCurrent(generation);
    if (rejected || !this.#options.getTicket()) {
      const refreshed = await this.#options.refreshTicket(rejected);
      this.#assertCurrent(generation);
      if (!refreshed) return null;
    }
    this.#assertCurrent(generation);
    return this.#options.getTicket();
  }

}

export function nodeSpeechSockets(): SpeechSocketFactory {
  return {
    connect(url, headers) {
      const socket = new WebSocket(url, { headers });
      return {
        send: (data) => socket.send(data),
        close: () => { try { socket.close(); } catch { /* already closed */ } },
        on(event, listener) {
          if (event === "message") {
            socket.on("message", (data, isBinary) => listener(data, isBinary));
            return;
          }
          if (event === "upgrade-failed") {
            socket.on("unexpected-response", (_request, response) => {
              const chunks: Buffer[] = [];
              response.on("data", (chunk: Buffer) => chunks.push(chunk));
              response.on("end", () => listener(response.statusCode ?? 500, Buffer.concat(chunks).toString("utf8")));
            });
            return;
          }
          socket.on(event, () => listener());
        }
      };
    }
  };
}

class LiveSpeech {
  #phase: "opening" | "streaming" | "closed" = "opening";
  #terminal = false;
  #transcript: SpeechTranscriptState = { committed: "", partial: "" };
  #stopWait: (() => void) | null = null;
  #openFinish: ((error?: SpeechFailure) => void) | null = null;

  constructor(
    private readonly socket: SpeechSocket,
    private readonly emit: (event: SpeechClientEvent) => void,
    private readonly onUnexpectedClose: () => void
  ) {}

  get streaming(): boolean {
    return this.#phase === "streaming" && !this.#terminal;
  }

  open(continuous: boolean): Promise<void> {
    return new Promise((resolve, reject) => {
      let settled = false;
      const finish = (error?: SpeechFailure) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.#openFinish = null;
        if (error) reject(error);
        else resolve();
      };
      const timer = setTimeout(() => finish(new SpeechFailure(continuous ? "session_timeout" : "asr_unavailable",
        "Speech recognition did not start")), STARTED_TIMEOUT_MS);
      this.#openFinish = finish;
      this.socket.on("open", () => {
        if (this.#phase === "closed") return;
        this.socket.send(JSON.stringify({ type: "start", format: "pcm", sampleRate: 16000 }));
      });
      this.socket.on("message", (data, isBinary) => {
        // A terminal frame ends this recognizer immediately, before the
        // stop() continuation or the socket's close callback can run.
        if (isBinary || this.#phase === "closed" || this.#terminal) return;
        const event = parseServerEvent(rawText(data));
        if (!event) return;
        if (event.type === "started") {
          this.#phase = "streaming";
          clearTimeout(timer);
          finish();
          return;
        }
        this.#apply(event);
        if (event.type === "error") {
          clearTimeout(timer);
          finish(new SpeechFailure(event.code ?? "upstream_error", event.message ?? "Speech recognition failed"));
        } else if (event.type === "finished" && this.#phase === "opening") {
          finish(new SpeechFailure("upstream_error", "Speech recognition ended before it started"));
        }
      });
      this.socket.on("upgrade-failed", (status, body) => {
        clearTimeout(timer);
        const failure = failureFromHttp(status, body);
        // Retry a temporary live-session cap only when explicitly identified.
        // A plain rejection, including budget exhaustion, is not a network gap.
        if (continuous && status >= 400 && status < 500 && status !== 408 &&
            !(status === 429 && failure.code === "session_limit") &&
            ["upstream_error", "session_timeout", "session_limit"].includes(failure.code)) {
          finish(new SpeechFailure("asr_unavailable", "Speech recognition rejected"));
        } else finish(failure);
      });
      this.socket.on("error", () => {
        clearTimeout(timer);
        finish(new SpeechFailure("upstream_error", "Voice connection failed"));
      });
      this.socket.on("close", () => {
        clearTimeout(timer);
        // A continuous listener must learn about a lost stream. A caller
        // stopping dictation still receives its normal aggregate through stop().
        const interrupted = this.streaming && !this.#stopWait;
        if (this.#phase !== "streaming") finish(new SpeechFailure("upstream_error", "The voice connection is closed"));
        this.#phase = "closed";
        this.#stopWait?.();
        if (interrupted) this.onUnexpectedClose();
      });
    });
  }

  pushAudio(chunk: Buffer): void {
    if (!this.streaming || chunk.length === 0) return;
    this.socket.send(chunk);
  }

  async stop(): Promise<string> {
    if (this.#terminal) this.close();
    if (this.#phase === "closed") return renderSpeechTranscript(this.#transcript);
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, STOP_TIMEOUT_MS);
      this.#stopWait = () => { clearTimeout(timer); this.#stopWait = null; resolve(); };
      this.socket.send(JSON.stringify({ type: "stop" }));
    });
    this.close();
    return renderSpeechTranscript(this.#transcript);
  }

  close(): void {
    if (this.#phase === "closed") return;
    this.#phase = "closed";
    this.#openFinish?.(new SpeechFailure("asr_unavailable", "Voice input canceled"));
    this.#stopWait?.();
    this.socket.close();
  }

  #apply(event: SpeechClientEvent): void {
    if (event.type === "finished" || event.type === "error") this.#terminal = true;
    if (event.type === "partial" || event.type === "final") {
      this.#transcript = reduceSpeechTranscript(this.#transcript, event);
    }
    this.emit(event);
    if (event.type === "finished" || event.type === "error") this.#stopWait?.();
  }
}

function parseServerEvent(raw: string): (SpeechClientEvent | { type: "started" }) | null {
  try {
    const parsed = JSON.parse(raw) as { type?: unknown; text?: unknown; code?: unknown; message?: unknown };
    if (parsed.type === "started") return { type: "started" };
    if ((parsed.type === "partial" || parsed.type === "final") && typeof parsed.text !== "string") return null;
    if (parsed.type === "partial" || parsed.type === "final" || parsed.type === "finished" || parsed.type === "error") {
      return {
        type: parsed.type,
        ...(typeof parsed.text === "string" ? { text: parsed.text } : {}),
        ...(typeof parsed.code === "string" ? { code: parsed.code } : {}),
        ...(typeof parsed.message === "string" ? { message: parsed.message } : {})
      };
    }
  } catch {
    return null;
  }
  return null;
}

function rawText(data: RawData): string {
  if (typeof data === "string") return data;
  if (Buffer.isBuffer(data)) return data.toString("utf8");
  if (Array.isArray(data)) return Buffer.concat(data).toString("utf8");
  return Buffer.from(data).toString("utf8");
}

function failureFromHttp(status: number, body: string): SpeechFailure {
  try {
    const parsed = JSON.parse(body) as { message?: unknown; error?: unknown };
    const error = parsed.error;
    const code = typeof error === "string" ? error : typeof error === "object" && error && "code" in error ? String((error as { code?: unknown }).code ?? "") : "";
    const message = typeof error === "object" && error && "message" in error && typeof (error as { message?: unknown }).message === "string"
      ? (error as { message: string }).message
      : typeof parsed.message === "string" ? parsed.message : "";
    if (code) return new SpeechFailure(code, message || "Speech recognition failed");
  } catch {
    // Fall through to the status mapping.
  }
  if (status === 401) return new SpeechFailure("invalid_ticket", "Sign in again");
  return new SpeechFailure(status === 501 ? "asr_unavailable" : "upstream_error", "Speech recognition failed");
}

function isTicketFailure(error: unknown): boolean {
  return error instanceof SpeechFailure && (error.code === "invalid_ticket" || error.code === "missing_ticket");
}

function fail(code: string, message: string): { ok: false; code: string; message: string } {
  return { ok: false, code, message };
}

function asResult(error: unknown): { ok: false; code: string; message: string } {
  if (error instanceof SpeechFailure) return fail(error.code, error.message);
  return fail("upstream_error", "Speech recognition failed");
}
