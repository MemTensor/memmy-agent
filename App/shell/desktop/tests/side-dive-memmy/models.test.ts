import { once } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocketServer } from "ws";
import {
  chatConnection,
  cloudProfile,
  currentAccount,
  omniConnection,
} from "../../src/main/side-dive-memmy/models.js";
import { SpeechStream } from "../../src/main/side-dive-memmy/speech.js";
import { DesktopSpeechService } from "../../src/main/speech-session.js";
import { RealtimeAdmission } from "../../src/main/model-platform/realtime-admission.js";
import { RealtimeChannel } from "../../src/main/model-platform/realtime-channel.js";
import type { ModelError } from "../../src/main/model-platform/error.js";
import { digest } from "../../src/main/side-dive-memmy/settings.js";

const cloud = {
  accountId: "fixture",
  credential: "cloud-test",
  apiBase: "https://example.invalid/api/agentExternal/v1",
  asrUrl: "wss://example.invalid/api/agentAsr/stream",
  region: "cn",
};
const byok = { url: "https://chat.invalid/v1", model: "deepseek-chat", key: "byok-test" };
const active = () => true;
const signal = () => new AbortController().signal;
const stream = 'data: {"choices":[{"delta":{"content":"ok"}}]}\n\ndata: [DONE]\n\n';
const reply = () => new Response(stream, { headers: { "Content-Type": "text/event-stream" } });

describe("SideDive task requests", () => {
  it.each([false, true])("sends explicit thinking settings on supported routes (enabled=%s)", async enabled => {
    const request = vi.fn(async (_url: RequestInfo | URL, _options?: RequestInit) => reply());
    const send = async (target: Parameters<typeof chatConnection>[1]) => {
      await chatConnection(active, target, request).completions([], !enabled, signal());
      const { enable_thinking, thinking } = JSON.parse(String(request.mock.lastCall![1]?.body));
      return { enable_thinking, thinking };
    };
    expect(await send(() => cloud)).toEqual({ enable_thinking: enabled });
    expect(await send(byok)).toEqual({ thinking: { type: enabled ? "enabled" : "disabled" } });
    expect(await send({ ...byok, model: "qwen3-plus" })).toEqual({ enable_thinking: enabled });
    expect(await send({ ...byok, url: "https://dashscope.aliyuncs.com/compatible-mode/v1" }))
      .toEqual({ enable_thinking: enabled });
    expect(await send({ ...byok, model: "custom" })).toEqual({});
    expect(await send(() => ({ ...cloud, region: "intl" }))).toEqual({
      thinking: { type: enabled ? "enabled" : "disabled" },
    });
    expect(await send(() => ({ ...cloud, region: "unknown" }))).toEqual({});
  });
  it("isolates a tentative request without publishing it as the latest submission", async () => {
    const request = vi.fn(async (_url: RequestInfo | URL, _options?: RequestInit) => reply());
    const chat = chatConnection(active, () => cloud, request);
    chat.submitted!("one", "previous");
    const send = (id?: string) => chat.forSubmission!(id).completions([], true, signal(), "json_object");
    await chat.forSpeech!("two", "tentative").completions([], true, signal(), "json_object");
    await send();
    chat.submitted!("two", "corrected");
    await send("two");
    await send("one");
    expect(request.mock.calls.map(([, options]) => JSON.parse(String(options?.body)).billingTurn)).toEqual([
      { id: digest("sky-dive", "two"), query: "tentative" },
      { id: digest("sky-dive", "one"), query: "previous" },
      { id: digest("sky-dive", "two"), query: "corrected" },
      { id: digest("sky-dive", "one"), query: "previous" },
    ]);
  });
  it("pins Memmy account, assignment and billing to the actual submission", async () => {
    const request = vi.fn(async (_url: RequestInfo | URL, _options?: RequestInit) => reply());
    const chat = chatConnection(active, () => cloud, request);
    chat.submitted!("one", "第一个任务");
    chat.submitted!("two", "第二个任务");
    const response = await chat.forSubmission!("one").completions(
      [{ role: "user", content: "derived context" }],
      false,
      signal(),
    );
    expect(await response.text()).toEqual(stream);
    const [url, options] = request.mock.calls[0]!;
    expect(String(url)).toBe(cloud.apiBase + "/chat/completions");
    expect(options?.redirect).toBe("error");
    expect(new Headers(options?.headers).get("x-agent-region")).toBe("cn");
    expect(new Headers(options?.headers).get("authorization")).toBe("Bearer " + cloud.credential);
    expect(JSON.parse(String(options?.body))).toMatchObject({
      model: "agent_chat",
      stream: true,
      billingTurn: { id: digest("sky-dive", "one"), query: "第一个任务" },
    });
    const backend = { account: () => ({ ...cloud, accountId: "other" }), byokSpeech: async () => null };
    expect(() => currentAccount(backend, cloudProfile(cloud))).toThrow("authorization");
  });

  it("sends a tentative BYOK read over the original structured chat transport", async () => {
    const request = vi.fn(async (_url: RequestInfo | URL, _options?: RequestInit) => reply());
    const chat = chatConnection(active, byok, request);
    const draft = chat.forSpeech?.("voice", "unconfirmed") ?? chat;
    const response = await draft.completions([{ role: "user", content: "message" }], true, signal(), "json_object");
    expect(response.ok).toBe(true);
    const [url, options] = request.mock.calls[0]!;
    expect(new URL(url.toString()).origin).toBe(new URL(byok.url).origin);
    const body = JSON.parse(String(options?.body));
    expect(body).not.toHaveProperty("billingTurn");
    expect(body).toMatchObject({ model: byok.model, stream: true, response_format: { type: "json_object" },
      thinking: { type: "disabled" } });
  });
  it("keeps BYOK separate with both base URL and full endpoint inputs", async () => {
    for (const suffix of ["/", "/chat/completions", "/chat/completions/"]) {
      const request = vi.fn(async (url: RequestInfo | URL, options?: RequestInit) => {
        expect(String(url)).toBe(byok.url + "/chat/completions");
        expect(new Headers(options?.headers).get("authorization")).toBe("Bearer " + byok.key);
        expect(new Headers(options?.headers).has("x-agent-region")).toBe(false);
        const body = JSON.parse(String(options?.body));
        expect(body).not.toHaveProperty("billingTurn");
        expect(body.model).toBe(byok.model);
        expect(body.thinking).toEqual({ type: "disabled" });
        return reply();
      });
      const chat = chatConnection(active, { ...byok, url: byok.url + suffix }, request);
      await chat.completions([], true, signal());
      expect(request).toHaveBeenCalledOnce();
    }
  });
  it("only retries an explicit response_format rejection at the same endpoint", async () => {
    const request = vi
      .fn()
      .mockResolvedValueOnce(
        Response.json({ error: { code: "unsupported_response_format" } }, { status: 400 }),
      )
      .mockResolvedValueOnce(reply());
    await chatConnection(active, byok, request).completions([], false, signal(), "json_object");
    expect(request).toHaveBeenCalledTimes(2);
    const [[url, a], [next, b]] = request.mock.calls;
    expect(String(next)).toBe(String(url));
    expect(JSON.parse(a.body)).toHaveProperty("response_format");
    expect(JSON.parse(b.body)).not.toHaveProperty("response_format");
  });
  it.each([
    [401, "authorization"],
    [429, "limit"],
    [413, "size"],
    [500, "connection"],
  ] as const)("does not replay a %s task or silently change provider", async (status, reason) => {
    const request = vi.fn(async () => new Response(null, { status }));
    await expect(
      chatConnection(active, byok, request).completions([], false, signal(), "json_object"),
    ).rejects.toThrow(reason);
    expect(request).toHaveBeenCalledOnce();
  });
  it("does not dispatch a superseded request", async () => {
    const request = vi.fn(async () => reply());
    await expect(chatConnection(() => false, byok, request).completions([], false, signal())).rejects.toThrow(
      "connection",
    );
    expect(request).not.toHaveBeenCalled();
  });
});

describe("SideDive speech and Omni transports", () => {
  let server: WebSocketServer;
  async function listen() {
    server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw Error("no local endpoint");
    return "ws://127.0.0.1:" + address.port;
  }
  afterEach(async () => {
    for (const client of server.clients) client.terminate();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it.each(["memmy", "qwen"])(
    "sends PCM and receives partial, final and finished through %s",
    async (provider) => {
      const url = await listen();
      const qwen = provider === "qwen";
      const model = "qwen3-asr-flash-realtime";
      const target = qwen
        ? { url: url + "/api-ws/v1/realtime", model, key: byok.key }
        : { ...cloud, asrUrl: url + "/api/agentAsr/stream" };
      const records: unknown[] = [];
      let header, path;
      server.on("connection", (socket, request) => {
        header = request.headers.authorization;
        path = request.url;
        socket.on("message", (data, binary) => {
          const frame = binary ? data : JSON.parse(data.toString());
          if (binary || frame.type === "input_audio_buffer.append") {
            records.push(binary ? data : Buffer.from(frame.audio, "base64"));
            const partial = qwen
              ? {
                  type: "conversation.item.input_audio_transcription.text",
                  text: "查",
                  stash: "找",
                  item_id: "a",
                }
              : { type: "partial", text: "查找", sentenceId: 1 };
            const final = qwen
              ? {
                  type: "conversation.item.input_audio_transcription.completed",
                  transcript: "查找文件",
                  item_id: "a",
                }
              : { type: "sentence", sentenceId: 1, text: "查找文件" };
            for (const item of [partial, final, final]) socket.send(JSON.stringify(item));
            return;
          }
          records.push(frame);
          if (["start", "session.update"].includes(frame.type))
            socket.send(JSON.stringify({ type: qwen ? "session.updated" : "ready" }));
          else socket.send(JSON.stringify({ type: qwen ? "session.finished" : "finished" }));
        });
      });
      const speech = new DesktopSpeechService({
        getTicket: () => "scope",
        refreshTicket: async () => true,
        openLive: () => new SpeechStream(target, active),
      });
      speech.setIdentity("scope");
      speech.updateConfig({
        agents: [{ id: "side-dive" }],
        modelProxy: { baseUrl: "memmy:side-dive", chatPathTemplate: "" },
        systemModels: { asr_model_id: { id: "asr", name: "asr", speechMode: "live", formats: ["pcm"] } },
      });
      const events: unknown[] = [];
      speech.onEvent((event) => events.push(event));
      try {
        expect(await speech.start({ agentId: "side-dive" })).toEqual({ ok: true, ready: true });
        const pcm = Buffer.alloc(640);
        speech.pushAudio(pcm);
        expect(await speech.stop()).toEqual({ ok: true, text: "查找文件" });
        expect(events).toMatchObject([
          { type: "partial", text: "查找" },
          { type: "final", text: "查找文件" },
          { type: "finished" },
        ]);
        expect(path).toBe(qwen ? "/api-ws/v1/realtime?model=" + model : "/api/agentAsr/stream");
        expect(header).toBe("Bearer " + (qwen ? byok.key : cloud.credential));
        expect(records).toHaveLength(3);
        expect(records[0]).toMatchObject(
          qwen
            ? { type: "session.update", session: { sample_rate: 16000 } }
            : { type: "start", sampleRate: 16000 },
        );
        expect(records[1]).toEqual(pcm);
        expect(records[2]).toMatchObject({ type: qwen ? "session.finish" : "finish" });
      } finally {
        speech.cancel();
      }
    },
  );

  it.each([
    [1007, "Requests rate limit exceeded, please try again later.", "throttled"],
    [4429, "", "throttled"],
    [1007, "", "connection"],
    [1007, "Invalid payload", "connection"],
    [1007, "Too many concurrent requests", "connection"],
    [1007, "Requests rate limit exceeded: insufficient quota", "connection"],
    [1007, "Requests rate limit exceeded: permission denied", "connection"],
    [1007, "Requests rate limit exceeded: invalid API key", "connection"],
    [1000, "Requests rate limit exceeded", "connection"],
    [4400, "", "invalid_request"],
    [4401, "Requests rate limit exceeded", "authorization"],
    [4402, "Requests rate limit exceeded", "limit"],
  ] as const)("classifies Omni close %i (%s) for both the turn and the gate", async (code, reason, expected) => {
    const url = await listen();
    const gate = new RealtimeAdmission();
    const throttle = vi.spyOn(gate, "throttle");
    const model = "qwen3.8-omni-flash-realtime";
    const updates: string[] = [];
    server.on("connection", (socket) => {
      socket.send(JSON.stringify({ type: "session.created", session: { model } }));
      socket.on("message", (raw) => {
        updates.push(JSON.parse(raw.toString()).type);
        socket.close(code, reason);
      });
    });
    const channel = new RealtimeChannel(omniConnection({ url, model, key: byok.key }, active, gate));
    const error = await new Promise<ModelError>((closed) => {
      channel.start({
        event(event) {
          if (event.type === "session.created") channel.send({ type: "session.update", session: {} });
        },
        closed,
      });
    });
    expect(updates).toEqual(["session.update"]);
    expect(error.reason).toBe(expected);
    expect(error.message).toBe(expected);
    expect(throttle).toHaveBeenCalledTimes(expected === "throttled" ? 1 : 0);
  });

  it("delivers the initial Omni session event after attaching the controller", async () => {
    const url = await listen();
    const event = JSON.stringify({ type: "session.created" });
    const model = "qwen3.8-omni-flash-realtime";
    let path;
    server.on("connection", (socket, request) => {
      path = request.url;
      socket.send(event);
    });
    const connection = omniConnection({ url, model, key: byok.key }, active, new RealtimeAdmission());
    const socket = await connection.open(signal());
    const first = once(socket, "message");
    socket.resume();
    expect((await first)[0].toString()).toBe(event);
    expect(path).toBe("/?model=" + model);
    socket.close();
  });
});
