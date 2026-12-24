import { randomUUID } from "node:crypto";
import type WebSocket from "ws";
import type { RealtimeConnection } from "./managed-model.js";
import { ModelError, omniRejection } from "./error.js";
import { sideDiveDiagnostic, sideDiveErrorFields } from "../side-dive/diagnostics.js";

export type RealtimeEvent = Record<string, unknown> & { type: string };
export type CancelResponse = { type: "response.cancel"; response_id?: string };
type Listener = {
  opened?(): void;
  event(event: RealtimeEvent): void;
  closed(error: ModelError): void;
};

const providerCodes = new Set([
  "Throttling.Concurrency", "Throttling", "RateLimitExceeded", "invalid_request_error",
  "rate_limit_exceeded", "insufficient_quota", "server_error", "session_limit", "model_budget_exceeded",
]);
const diagnosticEventTypes = new Set([
  "session.created", "session.updated", "session.finished", "error",
  "input_audio_buffer.speech_started", "input_audio_buffer.speech_stopped",
  "response.created", "response.done", "response.text.done", "response.output_item.added",
  "response.function_call_arguments.done",
]);

// Only the response nonce shapes used by these realtime protocols are
// eligible for logging. Never include opaque client/provider strings.
export function wireResponseID(value: unknown): string | undefined {
  if (typeof value === "string" && /^(?:resp|response)[_-][A-Za-z0-9_-]{8,100}$/.test(value)) return value;
}

function record(value: unknown): Record<string, unknown> | undefined {
  if (value && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
}

function counter(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value) && value >= 0) return value;
}

// Both OpenAI Realtime and Qwen Omni use ordered JSON events. The protocol
// consumer owns the native event names, session shape, tools and turn policy.
// The channel owns the employee session lifetime, framing and backpressure.
export class RealtimeChannel {
  private socket?: WebSocket;
  private listener?: Listener;
  private failure?: ModelError;
  private readonly controller = new AbortController();
  private readonly diagnosticID = randomUUID();
  private sent = 0;
  private received = 0;
  private audioPackets = 0;
  private imagePackets = 0;

  constructor(private readonly connection: RealtimeConnection) {}

  get protocol() { return this.connection.protocol; }
  get signal() { return this.controller.signal; }
  get peerClosing() { return !this.failure && this.socket?.readyState === 2; }
  get diagnosticTrace() { return this.diagnosticID; }
  active() {
    if (this.failure) throw this.failure;
    if (!this.connection.current()) throw new ModelError("connection");
  }

  start(listener: Listener) {
    this.active();
    if (this.listener) throw new ModelError("connection");
    this.listener = listener;
    try {
      const opened = this.connection.open(this.signal);
      if ("then" in opened) void opened.then(socket => this.attach(socket)).catch(error => this.close(error));
      else this.attach(opened);
    } catch (error) { this.close(error); }
  }

  private attach(socket: WebSocket) {
    socket.on("error", error => {
      sideDiveDiagnostic("transport.socket.error", { protocol: this.protocol, ...sideDiveErrorFields(error) }, this.diagnosticID);
      this.close();
    });
    // A ticket refresh may outlive the employee session or the request.
    try { this.active(); }
    catch (error) {
      this.close(error);
      socket.terminate();
      return;
    }
    this.socket = socket;
    sideDiveDiagnostic("transport.socket.open", { protocol: this.protocol }, this.diagnosticID);
    socket.once("close", (closeCode, reason) => {
      sideDiveDiagnostic("transport.socket.close", {
        protocol: this.protocol, closeCode, endedLocally: !!this.failure,
        sent: this.sent, received: this.received, audioPackets: this.audioPackets, imagePackets: this.imagePackets,
      }, this.diagnosticID);
      this.close(this.protocol === "qwen-omni-realtime" ? omniRejection(closeCode, reason) : undefined);
    });
    socket.on("message", (raw, binary) => {
      if (this.failure) return;
      let boundary = "frame";
      let eventType: string | undefined;
      try {
        this.active();
        if (binary || !Buffer.isBuffer(raw) || raw.byteLength > 2_097_152) throw new ModelError("format");
        boundary = "json";
        const event: unknown = JSON.parse(raw.toString("utf8"));
        boundary = "envelope";
        if (!event || typeof event !== "object" || !("type" in event) || typeof event.type !== "string")
          throw new ModelError("format");
        this.received++;
        const packet = event as RealtimeEvent;
        boundary = "listener";
        eventType = packet.type;
        this.diagnoseProvider(packet);
        this.listener?.event(packet);
      } catch (error) {
        const failure = error instanceof ModelError ? error : new ModelError("format");
        if (failure.reason === "format") {
          sideDiveDiagnostic("transport.socket.format", { protocol: this.protocol, boundary,
            eventType: eventType && diagnosticEventTypes.has(eventType) ? eventType : undefined,
            bytes: Buffer.isBuffer(raw) ? raw.byteLength : undefined, binary }, this.diagnosticID);
        }
        this.close(failure);
      }
    });
    try { this.listener?.opened?.(); }
    catch (error) { this.close(error); }
    if (!this.failure && socket.isPaused) socket.resume();
  }

  private diagnoseProvider(event: RealtimeEvent) {
    if (event.type === "rate_limits.updated" && Array.isArray(event.rate_limits)) {
      for (const item of event.rate_limits.slice(0, 12)) {
        const row = record(item);
        if (!row || (row.name !== "requests" && row.name !== "tokens")) continue;
        sideDiveDiagnostic("transport.socket.rate", {
          protocol: this.protocol, dimension: row.name, limit: counter(row.limit),
          remaining: counter(row.remaining), resetSeconds: counter(row.reset_seconds),
        }, this.diagnosticID);
      }
    }
    if (event.type === "response.function_call_arguments.done") {
      // Time the envelope separately from the provider's terminal event.
      // Never record tool arguments, user words, or a partial action.
      sideDiveDiagnostic("transport.socket.arguments", {
        protocol: this.protocol, responseID: wireResponseID(event.response_id),
      }, this.diagnosticID);
    }
    if (event.type === "error" || event.type === "response.done") {
      const response = record(event.response);
      const details = record(response?.status_details);
      const error = record(event.error) ?? record(details?.error);
      const code = error?.code ?? error?.type;
      const status = response?.status;
      const responseID = wireResponseID(response?.id);
      if (event.type === "error" || status !== "completed") {
        const responseStatus = status === "failed" || status === "incomplete" || status === "cancelled" || status === "canceled"
          ? status : status == null ? "missing" : typeof status === "string" ? "unrecognized" : "invalid_type";
        sideDiveDiagnostic("transport.socket.provider", {
          protocol: this.protocol, eventType: event.type, responseID,
          providerCode: typeof code === "string" && providerCodes.has(code) ? code : undefined,
          responseStatus: event.type === "response.done" ? responseStatus : undefined,
        }, this.diagnosticID);
      } else if (status === "completed" && responseID) {
        sideDiveDiagnostic("transport.socket.response", { protocol: this.protocol, responseID }, this.diagnosticID);
      }
    }
  }

  // A consumer expecting an asynchronous rejection can register its
  // correlation ID before sending, even if the peer responds immediately.
  send(event: RealtimeEvent, eventID = randomUUID()) {
    this.active();
    const socket = this.socket;
    if (socket?.readyState !== 1) throw new ModelError("connection");
    const data = JSON.stringify({ event_id: eventID, ...event });
    const size = Buffer.byteLength(data);
    if (size > 1_048_576) throw new ModelError("size");
    if (socket.bufferedAmount + size > 2_097_152) throw new ModelError("connection");
    try {
      socket.send(data, error => { if (error) this.close(); });
      this.sent++;
      if (event.type === "response.create")
        sideDiveDiagnostic("transport.socket.generate", { protocol: this.protocol }, this.diagnosticID);
      if (event.type === "input_audio_buffer.append") this.audioPackets++;
      if (event.type === "input_image_buffer.append" || event.type === "input_video_buffer.append"
          || Array.isArray(event.video_frames)) this.imagePackets++;
    } catch {
      this.close();
      throw new ModelError("connection");
    }
  }

  close(error?: unknown, cancel?: CancelResponse | { type: "input_audio_buffer.clear" }) {
    if (this.failure) return;
    const failure = this.failure = error instanceof ModelError ? error : new ModelError("connection");
    if (error != null) sideDiveDiagnostic("transport.session.failure", {
      protocol: this.protocol, ...sideDiveErrorFields(failure), sent: this.sent, received: this.received,
    }, this.diagnosticID);
    this.controller.abort(failure);
    const socket = this.socket;
    this.socket = undefined;
    // Only discard controls may be sent after ownership has been revoked.
    try {
      if (socket?.readyState === 1 && cancel)
        socket.send(JSON.stringify({ ...cancel, event_id: randomUUID() }));
    } catch { /* Local retirement is final. */ }
    try { socket?.close(); } catch { socket?.terminate(); }
    const listener = this.listener;
    this.listener = undefined;
    listener?.closed(failure);
  }
}
