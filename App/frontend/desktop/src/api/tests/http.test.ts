import { z } from "zod";
import { afterEach, describe, expect, it, vi } from "vitest";
import { detectedUserTimeZone } from "../../lib/user-time-zone.js";
import { ApiRequestError, requestJson } from "../http.js";

const runtimeConfig = {
  baseUrl: "http://127.0.0.1:18100",
  localToken: "local-token",
  timeZone: "+00:00"
};

describe("requestJson", () => {
  it("preserves retry timing when recognizing an unsupported backend route", async () => {
    const message = "Route GET:/api/v1/panel/browse not found";
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ message }), {
      status: 404, headers: { "retry-after": "8" }
    })));

    await expect(requestJson({ config: runtimeConfig, path: "/api/v1/panel/browse", schema: z.object({ ok: z.literal(true) }) }))
      .rejects.toMatchObject({ status: 404, code: "not_found", message, retryAfterSec: 8 });
  });

  it.each([["17", 17], ["0", 0], ["-1", null], ["NaN", null], ["1.5", null], ["", null]] as const)("reads retry-after %s safely", async (header, expected) => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({
      error: { code: "rate_limited", message: "retry later", requestId: "req-1" }
    }), { status: 429, headers: { "retry-after": header } })));
    await expect(requestJson({ config: runtimeConfig, path: "/api/account/send-code", schema: z.object({ ok: z.literal(true) }) }))
      .rejects.toMatchObject({ status: 429, retryAfterSec: expected });
  });

  it("preserves a plugin entitlement denial instead of turning it into an unknown error", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({
      error: { code: "plugin_entitlement_required", message: "Plugin grant missing", requestId: "plugin-test" }
    }), { status: 403, headers: { "content-type": "application/json" } })));
    await expect(requestJson({ config: runtimeConfig, path: "/api/v1/plugins/legal-labor/capabilities/session-start/invoke",
      schema: z.object({ ok: z.literal(true) }), body: {} })).rejects.toMatchObject({
        status: 403, code: "plugin_entitlement_required", requestId: "plugin-test"
      });
  });

  it.each(["req-1", undefined])("preserves retry timing and upstream tracing together with local request id %s", async (requestId) => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({
      error: { code: "rate_limited", message: "retry later", requestId, upstreamRequestId: "upstream-req-1" }
    }), { status: 429, headers: { "retry-after": "17" } })));

    await expect(requestJson({ config: runtimeConfig, path: "/api/account/send-code", schema: z.object({ ok: z.literal(true) }) }))
      .rejects.toMatchObject({
        status: 429,
        code: "rate_limited",
        requestId: requestId ?? null,
        upstreamRequestId: "upstream-req-1",
        retryAfterSec: 17
      });
  });

  it("preserves retry timing when an error response has no JSON envelope", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("Gateway timeout", {
      status: 504, headers: { "retry-after": "17" }
    })));

    await expect(requestJson({ config: runtimeConfig, path: "/api/account/send-code", schema: z.object({ ok: z.literal(true) }) }))
      .rejects.toMatchObject({ status: 504, code: null, requestId: null, upstreamRequestId: null, retryAfterSec: 17 });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("parses backend error envelopes into ApiRequestError metadata", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        return new Response(
          JSON.stringify({
            error: {
              code: "memory_layer_unavailable",
              message: "Memory layer unavailable",
              requestId: "req-1",
              upstreamRequestId: "memory-req-1"
            }
          }),
          { status: 503, headers: { "content-type": "application/json" } }
        );
      })
    );

    await expect(
      requestJson({
        config: runtimeConfig,
        path: "/api/v1/health",
        schema: z.object({ ok: z.literal(true) })
      })
    ).rejects.toMatchObject({
      name: "ApiRequestError",
      status: 503,
      code: "memory_layer_unavailable",
      requestId: "req-1",
      upstreamRequestId: "memory-req-1",
      message: "Memory layer unavailable"
    } satisfies Partial<ApiRequestError>);
  });

  it("does not send JSON content-type for bodyless POST requests", async () => {
    const fetchMock = vi.fn(async () => {
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "content-type": "application/json" }
      });
    });
    vi.stubGlobal("fetch", fetchMock);

    await expect(
      requestJson({
        config: runtimeConfig,
        path: "/api/v1/integrations/airtable/authorize",
        schema: z.object({ ok: z.literal(true) }),
        init: { method: "POST" }
      })
    ).resolves.toEqual({ ok: true });

    expect(fetchMock).toHaveBeenCalledWith(
      new URL("/api/v1/integrations/airtable/authorize", runtimeConfig.baseUrl),
      expect.objectContaining({
        method: "POST",
        body: undefined,
        headers: expect.not.objectContaining({
          "content-type": "application/json"
        })
      })
    );
  });

  it("sends the configured timezone with every request", async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: { "content-type": "application/json" }
    }));
    vi.stubGlobal("fetch", fetchMock);

    await requestJson({
      config: runtimeConfig,
      path: "/api/health",
      schema: z.object({ ok: z.literal(true) })
    });

    expect(fetchMock).toHaveBeenCalledWith(
      new URL("/api/health", runtimeConfig.baseUrl),
      expect.objectContaining({
        headers: expect.objectContaining({
          "x-memmy-time-zone": "+00:00"
        })
      })
    );
  });

  it("detects the system timezone only when config is absent", async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: { "content-type": "application/json" }
    }));
    vi.stubGlobal("fetch", fetchMock);

    await requestJson({
      config: { baseUrl: runtimeConfig.baseUrl, localToken: runtimeConfig.localToken },
      path: "/api/health",
      schema: z.object({ ok: z.literal(true) })
    });

    expect(fetchMock).toHaveBeenCalledWith(
      new URL("/api/health", runtimeConfig.baseUrl),
      expect.objectContaining({
        headers: expect.objectContaining({
          "x-memmy-time-zone": detectedUserTimeZone()
        })
      })
    );
  });

});

it("broadcasts a structured credit failure but preserves the original API error", async () => {
  const dispatchEvent = vi.fn();
  vi.stubGlobal("window", {dispatchEvent});
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({error:{code:"CREDIT_INSUFFICIENT",message:"积分不足",requestId:"credit-test"}}, {status:422})));
  try {
    await expect(requestJson({config:runtimeConfig,path:"/api/asr",schema:z.unknown()})).rejects.toMatchObject({code:"CREDIT_INSUFFICIENT"});
    expect(dispatchEvent).toHaveBeenCalledTimes(1);
    expect(dispatchEvent.mock.calls[0]![0].type).toBe("memmy:credits-exhausted-prompt");
  } finally { vi.unstubAllGlobals(); }
});

it("does not broadcast exhaustion when another call reserves the balance", async () => {
  const dispatchEvent = vi.fn();
  vi.stubGlobal("window", {dispatchEvent});
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({error:{code:"CREDIT_BALANCE_RESERVED",message:"积分暂被其他调用占用",requestId:"reserved-test"}}, {status:409})));
  try {
    await expect(requestJson({config:runtimeConfig,path:"/api/asr",schema:z.unknown()})).rejects.toMatchObject({code:"CREDIT_BALANCE_RESERVED"});
    expect(dispatchEvent).not.toHaveBeenCalled();
  } finally { vi.unstubAllGlobals(); }
});
