import { EventEmitter } from "node:events";
import { Readable } from "node:stream";
import { setImmediate as tick } from "node:timers/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import { managedChat, managedRealtime } from "../src/main/model-platform/managed-model.js";
import { managedModel, sideDiveDuplexVoice, sideDiveModel } from "../src/main/side-dive/managed-model.js";
import { employeeAccess } from "./managed-model-fixture.js";

const sockets: Upgrade[] = [];
class Upgrade extends EventEmitter {
  pause = vi.fn();
  terminate = vi.fn(() => this.emit("close"));
  constructor(readonly url: URL, readonly options: { headers: Record<string, string> }) {
    super();
    sockets.push(this);
  }
  refuse(statusCode: number) {
    const destroy = vi.fn();
    this.emit("unexpected-response", {}, { statusCode, destroy });
    expect(destroy).toHaveBeenCalledOnce();
  }
}
vi.mock("ws", () => ({ default: class {
  constructor(url: URL, options: ConstructorParameters<typeof Upgrade>[1]) { return new Upgrade(url, options); }
} }));
const role = "support_model_id";
const entry = { id: "vision/1", name: "Vision", apiModelId: "my-deployment", realtimeProtocol: "qwen-omni-realtime" as const };
function setup() {
  const access = employeeAccess("https://proxy.invalid/tenant/root/");
  access.config.systemModels = { [role]: entry };
  const current = vi.fn(() => true);
  const refreshTicket = vi.fn(async (_rejected: boolean) => true);
  const getTicket = vi.fn((): string | null => "employee-ticket");
  return { ...access, current, tickets: { getTicket, refreshTicket } };
}
afterEach(() => { sockets.length = 0; vi.unstubAllEnvs(); });

describe("managed realtime grants", () => {
  it("advertises the desktop capability only on the managed native connection", async () => {
    const access = setup();
    access.config.systemModels = { sky_dive_model_id: { ...entry, realtimeProtocol: "skydive-native" } };
    const opening = sideDiveModel(access).native!.open();
    await tick();
    expect(sockets[0].options.headers["x-clawforce-skydive-tools"]).toBe("open_app");
    sockets[0].emit("open");
    await opening;
  });

  it.each([false, true])("streams on the primary Qwen grant unless a separate native voice model is assigned (%s)", async dedicated => {
    const access = setup();
    access.config.systemModels = {
      sky_dive_model_id: entry,
      ...(dedicated ? { sky_dive_voice_model_id: {
        id: "voice", name: "Voice", apiModelId: "native", realtimeProtocol: "vllm-venus-duplex" as const,
      } } : {}),
    };
    const opening = sideDiveDuplexVoice(access)!.open();
    await tick();
    const wire = sockets[0];
    expect(wire.options.headers).not.toHaveProperty("x-clawforce-skydive-tools");
    expect(wire.options.headers).toMatchObject({
      "x-clawforce-model-role": dedicated ? "sky_dive_voice_model_id" : "sky_dive_model_id",
      "x-clawforce-model-id": dedicated ? "voice" : "vision%2F1",
      "x-clawforce-realtime-protocol": dedicated ? "vllm-venus-duplex" : "qwen-omni-realtime",
    });
    wire.emit("open");
    expect(await opening).toBe(wire);
    expect(sideDiveModel(access).realtime?.model).toBe(entry.apiModelId);
  });

  it.each(["openai-realtime", "qwen-omni-realtime"] as const)("binds %s to the signed-in employee and explicit purpose", async realtimeProtocol => {
    const access = setup();
    access.config.systemModels = { [role]: { ...entry, realtimeProtocol } };
    const target = managedRealtime(access, { role });
    expect(target).toMatchObject({ model: entry.apiModelId, protocol: realtimeProtocol });
    const opened = target.open();
    await tick();
    const wire = sockets[0];
    expect(wire.url.href).toBe("wss://proxy.invalid/tenant/root/v1/realtime/a/main/multimodal");
    expect(wire.options).toMatchObject({
      followRedirects: false, rejectUnauthorized: true, perMessageDeflate: false,
      headers: {
        authorization: "Bearer employee-ticket", "x-clawforce-model-id": "vision%2F1",
        "x-clawforce-model-role": role, "x-clawforce-realtime-protocol": realtimeProtocol,
      },
    });
    wire.emit("open");
    expect(await opened).toBe(wire);
    expect(wire.pause).toHaveBeenCalledOnce();
    expect(access.tickets.refreshTicket.mock.calls).toEqual([[false]]);
  });

  it("does not turn old Agent lists, names or launch-time personal keys into grants", () => {
    vi.stubEnv("MEMMATE_SIDE_DIVE_QWEN_KEY", "private-credential");
    vi.stubEnv("MEMMATE_SIDE_DIVE_QWEN_WORKSPACE", "ws-user");
    vi.stubEnv("MEMMATE_SIDE_DIVE_QWEN_OWNER", "local-user");
    const access = setup();
    access.config.agents[0].models = [entry];
    access.config.systemModels = {};
    expect(() => managedRealtime(access, { role })).toThrow();
    expect(() => managedRealtime(access, { modelId: entry.id } as never)).toThrow();
    expect(() => managedRealtime(access, { role: undefined } as never)).toThrow();
    expect(() => managedRealtime(access, undefined as never)).toThrow();
    expect(sideDiveModel(access)).not.toHaveProperty("realtime");
    expect(access.tickets.refreshTicket).not.toHaveBeenCalled();
    expect(sockets).toHaveLength(0);
  });

  it.each(["", ".", "..", "missing"])("rejects an unassigned or invalid agent %j", agentId => {
    expect(() => managedRealtime({ ...setup(), agentId }, { role })).toThrow();
  });
  it.each(["", "../role", "no-such-role", "constructor", "__proto__"])("rejects a missing or invalid role %j", role => {
    expect(() => managedRealtime(setup(), { role })).toThrow();
  });

  it.each(["http://remote.invalid", "https://name:pwd@proxy.invalid", "file:///tmp", "https://proxy.invalid/?key=x", "https://proxy.invalid/#fragment"])(
    "refuses unsafe employee proxy URLs before authorizing %s", baseUrl => {
      const access = setup();
      access.config.modelProxy.baseUrl = baseUrl;
      expect(() => managedRealtime(access, { role })).toThrow();
      expect(() => managedChat(access)).toThrow();
      expect(access.tickets.getTicket).not.toHaveBeenCalled();
      expect(sockets).toHaveLength(0);
    });

  it("renews only a rejected upgrade once and never repeats an accepted session", async () => {
    const access = setup();
    access.tickets.getTicket.mockReturnValueOnce("stale").mockReturnValue("renewed");
    const opened = managedRealtime(access, { role }).open();
    await tick();
    sockets[0].refuse(401);
    await tick();
    expect(access.tickets.refreshTicket.mock.calls).toEqual([[false], [true]]);
    expect(sockets.map(w => w.options.headers.authorization)).toEqual(["Bearer stale", "Bearer renewed"]);
    sockets[1].emit("open");
    expect(await opened).toBe(sockets[1]);
    sockets[1].terminate();
    await tick();
    expect(sockets).toHaveLength(2);
  });

  it.each([
    [429, "session_limit", "throttled"],
    [429, "model_budget_exceeded", "limit"],
    [429, "unknown", "limit"],
    [429, "session_limit" + " ".repeat(4100), "limit"],
    [409, "model_binding_changed", "authorization"],
  ] as const)("classifies proxy rejection %i as %s only from a bounded response", async (statusCode, code, reason) => {
    const opened = managedRealtime(setup(), { role }).open();
    await tick();
    const body = Buffer.from(JSON.stringify({ error: { code } }));
    const response = Object.assign(Readable.from([body.subarray(0, 5), body.subarray(5)]),
      { statusCode, headers: { "content-type": "application/json" } });
    sockets[0].emit("unexpected-response", {}, response);
    sockets[0].emit("close");
    await expect(opened).rejects.toMatchObject({ reason });
    expect(sockets).toHaveLength(1);
  });

  it.each([401, 403, 409, 429, 500])("does not fall back on upgrade failure %i", async status => {
    const opened = managedRealtime(setup(), { role }).open();
    await tick();
    sockets[0].refuse(status);
    if (status === 401) { await tick(); sockets[1].refuse(status); }
    await expect(opened).rejects.toMatchObject({ reason: status === 401 || status === 403 ? "authorization" : status === 429 ? "limit" : "connection" });
    expect(sockets).toHaveLength(status === 401 ? 2 : 1);
  });

  it.each(["before", "refresh", "logout", "stop", "handshake", "error"])("withdraws an unclaimed connection on %s", async mode => {
    const access = setup();
    const controller = new AbortController();
    if (mode === "before") controller.abort();
    if (mode === "logout") access.tickets.getTicket.mockReturnValue(null);
    if (mode === "refresh") access.tickets.refreshTicket.mockImplementation(async () => {
      access.current.mockReturnValue(false);
      return true;
    });
    const opened = managedRealtime(access, { role }).open(controller.signal);
    const failure = expect(opened).rejects.toMatchObject({ reason: mode === "logout" ? "authorization" : "connection" });
    await tick();
    if (mode === "stop") controller.abort();
    if (mode === "handshake") { access.current.mockReturnValue(false); sockets[0].emit("open"); }
    if (mode === "error") sockets[0].emit("error", Error("vendor details"));
    await failure;
    if (mode === "handshake" || mode === "stop") expect(sockets[0].terminate).toHaveBeenCalledOnce();
    if (["before", "refresh", "logout"].includes(mode)) expect(sockets).toHaveLength(0);
  });

  it("negotiates JSON only when requested and remembers an explicit pre-stream rejection on this connection", async () => {
    const access = setup();
    const rejected = Response.json({error: { code: "unsupported_parameter", param: "response_format" }}, {status: 400});
    const send = vi.fn(async (_url: URL, _init: RequestInit) => Response.json({})).mockResolvedValueOnce(rejected);
    vi.stubGlobal("fetch", send);
    const chat = managedChat(access);
    const signal = new AbortController().signal;
    await chat.completions([], true, signal, "json_object");
    await chat.completions([], true, signal, "json_object");
    await managedChat(access).completions([], true, signal);
    await managedChat(access).completions([], true, signal, "json_object");
    const bodies = send.mock.calls.map(([, options]) => JSON.parse(String(options.body)));
    expect(bodies.map(body => body.response_format)).toEqual([
      { type: "json_object" }, undefined, undefined, undefined, { type: "json_object" },
    ]);
    expect(bodies[0]).toMatchObject({enable_thinking:false, stream:true});
    expect(send.mock.calls[0][1].headers).toEqual(send.mock.calls[1][1].headers);
    expect(access.tickets.refreshTicket.mock.calls).toEqual([[false], [false], [false], [false]]);
  });
  it.each([400, 403, 422, 429, 502])("does not renegotiate a generic %i rejection", async status => {
    const send = vi.fn(async () => Response.json({error: {code: "invalid_request", message: "response_format"}}, {status}));
    vi.stubGlobal("fetch", send);
    await expect(managedChat(setup()).completions([], true, new AbortController().signal, "json_object")).rejects.toThrow();
    expect(send).toHaveBeenCalledOnce();
  });

  it("keeps unassigned chat, invalid assignments and realtime mutually exclusive", async () => {
    const access = setup();
    const send = vi.fn(async (_url: URL, _init: RequestInit) => Response.json({}));
    vi.stubGlobal("fetch", send);
    await sideDiveModel(access).chat!.completions([], false, new AbortController().signal);
    expect(send.mock.calls[0][1].headers).not.toHaveProperty("x-clawforce-model-id");
    expect(send.mock.calls[0][1].headers).not.toHaveProperty("x-clawforce-realtime-protocol");
    access.config.systemModels = { sky_dive_model_id: null };
    expect(() => sideDiveModel(access)).toThrow();
    access.config.systemModels.sky_dive_model_id = { ...entry, realtimeProtocol: undefined, type: ["CHAT", "REALTIME_MULTIMODAL"] };
    expect(() => managedChat(access, "sky_dive_model_id")).toThrow();
    expect(managedModel(access.config)).toBeNull();
    expect(() => sideDiveModel(access)).toThrow();
    access.config.systemModels.sky_dive_model_id = { ...entry, apiModelId: "   " };
    expect(managedModel(access.config)).toBeNull();
    expect(() => sideDiveModel(access)).toThrow();
    access.config.systemModels.sky_dive_model_id = { ...entry, realtimeProtocol: undefined };
    await sideDiveModel(access).chat!.completions([], false, new AbortController().signal);
    expect(send.mock.calls[1][1].headers).toMatchObject({
      "x-clawforce-model-role": "sky_dive_model_id", "x-clawforce-model-id": "vision%2F1",
    });
    expect(send.mock.calls[1][1].headers).not.toHaveProperty("x-clawforce-realtime-protocol");
    access.config.systemModels.sky_dive_model_id = entry;
    expect(() => managedChat(access, "sky_dive_model_id")).toThrow();
    expect(sideDiveModel(access).realtime?.protocol).toBe("qwen-omni-realtime");
    expect(send).toHaveBeenCalledTimes(2);
    expect(sockets).toHaveLength(0);
  });
});
