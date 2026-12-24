import { describe, expect, it, vi } from "vitest";
import type { RawData } from "ws";
import type { EmployeeWorkstationConfig } from "../src/main/model-platform/profile.js";
import { DesktopSpeechService } from "../src/main/speech-session.js";

class FakeSocket {
  sent: Array<string | Buffer> = [];
  private listeners = new Map<string, Array<(...args: never[]) => void>>();

  send(data: string | Buffer): void {
    this.sent.push(data);
  }

  close(): void {
    this.emit("close");
  }

  on(event: string, listener: (...args: never[]) => void): void {
    const current = this.listeners.get(event) ?? [];
    current.push(listener);
    this.listeners.set(event, current);
  }

  emit(event: string, ...args: unknown[]): void {
    for (const listener of this.listeners.get(event) ?? []) {
      (listener as (...values: unknown[]) => void)(...args);
    }
  }

  message(payload: string): void {
    this.emit("message", payload as unknown as RawData, false);
  }
}

function config(speechMode: "file" | "live" | "other"): EmployeeWorkstationConfig {
  return {
    configVersion: 9,
    workstationMode: "MODE_2",
    runtimeEngine: "openclaw",
    modelProxy: { baseUrl: "http://entry.example:30000/model-proxy", chatPathTemplate: "/v1/a/{agentId}/" },
    agents: [{ id: "agt", name: "助手" }],
    systemModels: {
      asr_model_id: {
        id: "mdl",
        name: "asr",
        speechMode,
        ...(speechMode === "live" ? { formats: ["pcm", "wav"] } : {})
      }
    }
  } as EmployeeWorkstationConfig;
}

function service(options?: {
  ticket?: string | null;
  refresh?: (rejected: boolean) => Promise<boolean>;
  fetchFn?: typeof fetch;
}) {
  let socket = new FakeSocket();
  const tickets = { current: options?.ticket === undefined ? "ticket-1" : options.ticket };
  const connect = vi.fn(() => socket);
  const speech = new DesktopSpeechService({
    getTicket: () => tickets.current,
    refreshTicket: options?.refresh ?? (async () => {
      tickets.current = "ticket-2";
      return true;
    }),
    fetchFn: options?.fetchFn,
    sockets: { connect }
  });
  speech.setIdentity(JSON.stringify(["http://entry.example:30000", "enterprise", "employee"]));
  return {
    speech,
    tickets,
    connect,
    replaceSocket: () => {
      socket = new FakeSocket();
      return socket;
    },
    socket: () => socket
  };
}

describe("desktop speech session", () => {
  async function liveStream() {
    const h = service();
    h.speech.updateConfig(config("live"));
    const receive = vi.fn();
    h.speech.onEvent(receive);
    const pending = h.speech.start({ agentId: "agt" });
    await Promise.resolve();
    const socket = h.socket();
    socket.emit("open");
    socket.message('{"type":"started"}');
    await expect(pending).resolves.toEqual({ ok: true, ready: true });
    return { h, socket, receive };
  }

  it("sends pcm only after started and returns the committed sentence", async () => {
    const harness = service();
    harness.speech.updateConfig(config("live"));
    const pending = harness.speech.start({ agentId: "agt" });
    await Promise.resolve();
    const socket = harness.socket();
    socket.emit("open");
    harness.speech.pushAudio(Buffer.from([1, 2]));
    expect(socket.sent.filter((frame) => Buffer.isBuffer(frame))).toEqual([]);
    expect(JSON.parse(String(socket.sent[0]))).toEqual({ type: "start", format: "pcm", sampleRate: 16000 });
    socket.message(JSON.stringify({ type: "started" }));
    await expect(pending).resolves.toEqual({ ok: true, ready: true });

    harness.speech.pushAudio(Buffer.from([9, 8]));
    socket.message(JSON.stringify({ type: "partial", text: "你" }));
    socket.message(JSON.stringify({ type: "partial", text: "你好" }));
    socket.message(JSON.stringify({ type: "final", text: "你好" }));
    const stopped = harness.speech.stop();
    socket.message(JSON.stringify({ type: "finished" }));
    await expect(stopped).resolves.toEqual({ ok: true, text: "你好" });
    expect(socket.sent.some((frame) => Buffer.isBuffer(frame) && frame.equals(Buffer.from([9, 8])))).toBe(true);
    expect(socket.sent.some((frame) => frame === JSON.stringify({ type: "stop" }))).toBe(true);
  });

  it("only accepts explicit transcript text, including an explicit empty withdrawal", async () => {
    const { h, socket, receive } = await liveStream();
    socket.message('{"type":"partial","text":"first"}');
    socket.message('{"type":"partial","text":null}');
    socket.message('{"type":"final"}');
    socket.message('{"type":"partial","text":""}');
    socket.message('{"type":"final","text":"complete"}');
    expect(receive.mock.calls).toEqual([
      [{ type: "partial", text: "first" }], [{ type: "partial", text: "" }], [{ type: "final", text: "complete" }],
    ]);
    h.speech.cancel();
  });

  it.each(["finished", "error"])("ignores trailing frames in the same receive turn after %s", async terminal => {
    const { h, socket, receive } = await liveStream();
    socket.message('{"type":"final","text":"confirmed"}');
    const stopped = h.speech.stop();
    socket.message(JSON.stringify({ type: terminal }));
    // A socket may deliver several frames before stop() resumes.
    socket.message('{"type":"partial","text":"stale"}');
    socket.message('{"type":"final","text":"stale"}');
    socket.message('{"type":"error","code":"upstream_error"}');
    socket.message('{"type":"finished"}');
    expect(receive.mock.calls).toEqual([[{ type: "final", text: "confirmed" }], [{ type: terminal }]]);
    await expect(stopped).resolves.toEqual({ ok: true, text: "confirmed" });
  });

  it("rejects a recognizer that ends before starting, even if a stale started frame follows", async () => {
    const h = service();
    h.speech.updateConfig(config("live"));
    const pending = h.speech.start({ agentId: "agt" });
    await Promise.resolve();
    h.socket().emit("open");
    h.socket().message('{"type":"finished"}');
    h.socket().message('{"type":"started"}');
    await expect(pending).resolves.toMatchObject({ ok: false, code: "upstream_error" });
  });

  it("does not send audio or wait for another endpoint after finished arrived first", async () => {
    const { h, socket: old, receive } = await liveStream();
    old.message('{"type":"final","text":"confirmed"}');
    old.message('{"type":"finished"}');
    h.speech.pushAudio(Buffer.from([1, 2]));
    expect(old.sent).toHaveLength(1);
    await expect(h.speech.stop()).resolves.toEqual({ ok: true, text: "confirmed" });
    expect(old.sent).toHaveLength(1);
    const next = h.replaceSocket();
    const fresh = h.speech.start({ agentId: "agt" });
    await Promise.resolve();
    next.emit("open");
    next.message('{"type":"started"}');
    await expect(fresh).resolves.toEqual({ ok: true, ready: true });
    receive.mockClear();
    old.message('{"type":"final","text":"old"}');
    next.message('{"type":"final","text":"new"}');
    expect(receive.mock.calls).toEqual([[{ type: "final", text: "new" }]]);
    h.speech.cancel();
  });

  it("does not open a socket when speech is not configured", async () => {
    const harness = service();
    harness.speech.updateConfig(config("other"));
    await expect(harness.speech.start({ agentId: "agt" })).resolves.toMatchObject({ ok: false, code: "asr_unavailable" });
    expect(harness.connect).not.toHaveBeenCalled();
    expect(harness.socket().sent).toEqual([]);
  });

  it("posts a file with the workstation ticket and reads only text", async () => {
    const calls: Array<{ url: string; authorization: string; body: string }> = [];
    const harness = service({
      fetchFn: (async (url: string | URL | Request, init?: RequestInit) => {
        const headers = new Headers(init?.headers);
        calls.push({ url: String(url), authorization: headers.get("authorization") ?? "", body: String(init?.body ?? "") });
        return new Response(JSON.stringify({ text: "周报" }), { status: 200 });
      }) as typeof fetch
    });
    harness.speech.updateConfig(config("file"));
    await expect(harness.speech.transcribe({ agentId: "agt", audioBase64: "YQ==", mimeType: "audio/wav" })).resolves.toEqual({ ok: true, text: "周报" });
    expect(calls[0]?.url).toBe("http://entry.example:30000/model-proxy/v1/a/agt/audio/transcriptions");
    expect(calls[0]?.authorization).toBe("Bearer ticket-1");
    expect(JSON.parse(calls[0]?.body ?? "{}")).toEqual({ file: "YQ==", mimeType: "audio/wav" });
  });

  it("refreshes the ticket once after the proxy rejects it", async () => {
    let attempt = 0;
    const harness = service({
      fetchFn: (async () => {
        attempt += 1;
        if (attempt === 1) return new Response(JSON.stringify({ error: { code: "invalid_ticket", message: "Unauthorized" } }), { status: 401 });
        return new Response(JSON.stringify({ text: "好" }), { status: 200 });
      }) as typeof fetch
    });
    harness.speech.updateConfig(config("file"));
    await expect(harness.speech.transcribe({ agentId: "agt", audioBase64: "YQ==", mimeType: "audio/wav" })).resolves.toEqual({ ok: true, text: "好" });
    expect(harness.tickets.current).toBe("ticket-2");
    expect(attempt).toBe(2);
  });

  it("rejects a second live session", async () => {
    const harness = service();
    harness.speech.updateConfig(config("live"));
    const pending = harness.speech.start({ agentId: "agt" });
    await Promise.resolve();
    harness.socket().emit("open");
    harness.socket().message(JSON.stringify({ type: "started" }));
    await pending;
    await expect(harness.speech.start({ agentId: "agt" })).resolves.toMatchObject({ ok: false, code: "session_limit" });
  });
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}
const audio = { agentId: "agt", audioBase64: "YQ==", mimeType: "audio/wav" };
const owner = (server = "http://entry.example:30000", enterprise = "enterprise", employee = "employee") => JSON.stringify([server, enterprise, employee]);

describe("speech ownership across asynchronous boundaries", () => {
  it.each([
    owner("http://other.example:30000"), owner(undefined, "other-enterprise"), owner(undefined, undefined, "other-employee")
  ])("never sends an old request with a new identity's refreshed ticket: %s", async nextOwner => {
    const refreshed = deferred<boolean>();
    const fetchFn = vi.fn(async () => new Response('{"text":"old result"}'));
    const h = service({ ticket: null, refresh: () => refreshed.promise, fetchFn });
    h.speech.updateConfig(config("file"));
    const pending = h.speech.transcribe(audio);
    h.speech.setIdentity(nextOwner);
    h.speech.updateConfig(config("file"));
    h.tickets.current = "new-owner-ticket";
    refreshed.resolve(true);
    await expect(pending).resolves.toMatchObject({ ok: false, code: "session_changed" });
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it("does not retry an old rejected request after identity changes during ticket refresh", async () => {
    const refreshing = deferred<void>(), refreshed = deferred<boolean>();
    const fetchFn = vi.fn(async () => new Response('{"error":"invalid_ticket"}', { status: 401 }));
    const h = service({ refresh: () => { refreshing.resolve(); return refreshed.promise; }, fetchFn });
    h.speech.updateConfig(config("file"));
    const pending = h.speech.transcribe(audio);
    await refreshing.promise;
    h.speech.setIdentity(owner(undefined, undefined, "next"));
    h.speech.updateConfig(config("file"));
    h.tickets.current = "new-owner-ticket";
    refreshed.resolve(true);
    await expect(pending).resolves.toMatchObject({ ok: false, code: "session_changed" });
    expect(fetchFn).toHaveBeenCalledOnce();
  });

  it("aborts the old file request and discards its result even when fetch ignores cancellation", async () => {
    const response = deferred<Response>(), sent = deferred<void>();
    let signal!: AbortSignal;
    const h = service({ fetchFn: (async (_url, init) => { signal = init!.signal!; sent.resolve(); return response.promise; }) as typeof fetch });
    h.speech.updateConfig(config("file"));
    const pending = h.speech.transcribe(audio);
    await sent.promise;
    h.speech.setIdentity(owner(undefined, undefined, "next"));
    expect(signal.aborted).toBe(true);
    response.resolve(new Response('{"text":"private old transcript"}'));
    await expect(pending).resolves.toMatchObject({ ok: false, code: "session_changed" });
  });

  it("invalidates pending starts and permits only one start while ticket refresh is pending", async () => {
    const refreshed = deferred<boolean>();
    const h = service({ ticket: null, refresh: () => refreshed.promise });
    h.speech.updateConfig(config("live"));
    const first = h.speech.start({ agentId: "agt" });
    await expect(h.speech.start({ agentId: "agt" })).resolves.toMatchObject({ ok: false, code: "session_limit" });
    h.speech.cancel(); h.tickets.current = "ticket"; refreshed.resolve(true);
    await expect(first).resolves.toMatchObject({ ok: false, code: "session_changed" });
    expect(h.connect).not.toHaveBeenCalled();
  });

  it("rejects an opening stream promptly and ignores late old stream messages", async () => {
    const h = service(); const received = vi.fn(), invalidated = vi.fn();
    h.speech.updateConfig(config("live"));
    h.speech.onEvent(received); h.speech.onSessionInvalidated(invalidated);
    const pending = h.speech.start({ agentId: "agt" });
    await Promise.resolve(); const old = h.socket();
    h.speech.setIdentity(owner(undefined, undefined, "next"));
    await expect(pending).resolves.toMatchObject({ ok: false, code: "session_changed" });
    old.emit("open"); old.message('{"type":"started"}'); old.message('{"type":"partial","text":"old private"}');
    expect(old.sent).toEqual([]); expect(received).not.toHaveBeenCalled(); expect(invalidated).toHaveBeenCalledOnce();
    await expect(h.speech.start({ agentId: "agt" })).resolves.toMatchObject({ ok: false, code: "asr_unavailable" });
    h.speech.updateConfig(config("live")); const next = h.replaceSocket();
    const fresh = h.speech.start({ agentId: "agt" }); await Promise.resolve(); next.emit("open"); next.message('{"type":"started"}');
    await expect(fresh).resolves.toEqual({ ok: true, ready: true });
    old.message('{"type":"final","text":"late old"}'); next.message('{"type":"partial","text":"new text"}');
    expect(received.mock.calls).toEqual([[{ type: "partial", text: "new text" }]]); h.speech.cancel();
  });

  it("keeps an utterance across identical heartbeats but invalidates revoked config and pending stop", async () => {
    const h = service(); h.speech.updateConfig(config("live"));
    const pending = h.speech.start({ agentId: "agt" }); await Promise.resolve();
    h.socket().emit("open"); h.socket().message('{"type":"started"}'); await pending;
    h.socket().message('{"type":"final","text":"old transcript"}');
    h.speech.setIdentity(owner()); h.speech.updateConfig({ ...config("live"), configVersion: 10 });
    h.speech.pushAudio(Buffer.from([1])); expect(h.socket().sent.some(Buffer.isBuffer)).toBe(true);
    const stopped = h.speech.stop(); h.speech.updateConfig(null);
    await expect(stopped).resolves.toMatchObject({ ok: false, code: "session_changed" });
    await expect(h.speech.start({ agentId: "agt" })).resolves.toMatchObject({ ok: false, code: "asr_unavailable" });
  });
});
