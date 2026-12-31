import { describe, expect, it, vi } from "vitest";
import { createHttpCloudClient } from "./http-cloud-client.js";

describe("phone verification diagnostics", () => {
  it("logs only the HTTP status and cloud code when sending fails", async () => {
    const phoneNumber = "13800138000";
    const cloudMessage = `phone=${phoneNumber} token=private-cloud-message`;
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const fetchImpl = vi.fn(async () => new Response(
        JSON.stringify({ code: 40114, message: cloudMessage, data: false }),
        { status: 429, headers: { "content-type": "application/json" } },
      ));
      const client = createHttpCloudClient({
        baseUrl: "https://cloud.test",
        fetchImpl: fetchImpl as unknown as typeof fetch,
        deviceId: "private-device-id",
      });

      await expect(client.sendPhoneCode({ phoneNumber, zhEnv: true })).rejects.toThrow();
      expect(warn).toHaveBeenCalledExactlyOnceWith(
        "[account] phone verification send failed",
        { stage: "response", httpStatus: 429, cloudCode: 40114 },
      );
      const logged = JSON.stringify(warn.mock.calls);
      expect(logged).not.toContain(phoneNumber);
      expect(logged).not.toContain("private-cloud-message");
      expect(logged).not.toContain("private-device-id");
      expect(logged).not.toContain("https://cloud.test");
    } finally {
      warn.mockRestore();
    }
  });

  it("records transport failures without logging the thrown error", async () => {
    const phoneNumber = "13800138000";
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const client = createHttpCloudClient({
        baseUrl: "https://cloud.test",
        fetchImpl: vi.fn(async () => { throw new Error(`network failure for ${phoneNumber}`); }) as unknown as typeof fetch,
      });
      await expect(client.sendPhoneCode({ phoneNumber, zhEnv: true })).rejects.toThrow();
      expect(warn).toHaveBeenCalledExactlyOnceWith(
        "[account] phone verification send failed",
        { stage: "transport", httpStatus: null, cloudCode: null },
      );
      expect(JSON.stringify(warn.mock.calls)).not.toContain(phoneNumber);
    } finally {
      warn.mockRestore();
    }
  });
});

describe("verification request resilience", () => {
  it.each(["phone", "email"] as const)("preserves %s gateway timeout status", async channel => {
    const client = createHttpCloudClient({ baseUrl: "https://cloud.test", fetchImpl: async () => new Response("Gateway Timeout", { status: 504 }) });
    await expect(channel === "phone"
      ? client.sendPhoneCode({ phoneNumber: "13800138000", zhEnv: true })
      : client.sendEmailCode({ email: "test@example.com", zhEnv: false }))
      .rejects.toMatchObject({ status: 504, code: "internal" });
  });

  it("preserves a timeout while reading the response body", async () => {
    vi.useFakeTimers();
    try {
      const client = createHttpCloudClient({ baseUrl: "https://cloud.test", fetchImpl: async (_url, init) => {
        return new Response(new ReadableStream({ start(controller) {
          init!.signal!.addEventListener("abort", () => controller.error(new DOMException("aborted body", "AbortError")), { once: true });
        } }));
      } });
      // AbortSignal uses a native timer; trigger its signal through a controlled replacement.
      const controller = new AbortController();
      const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(controller.signal);
      try {
        const pending = client.sendPhoneCode({ phoneNumber: "13800138000", zhEnv: true });
        const assertion = expect(pending).rejects.toMatchObject({ name: "TimeoutError" });
        controller.abort(new DOMException("timed out", "TimeoutError"));
        await assertion;
      } finally {
        timeout.mockRestore();
      }
    } finally {
      vi.useRealTimers();
    }
  });
  it("gives code delivery and login 10 seconds without changing ordinary cloud requests", async () => {
    const timeout = vi.spyOn(AbortSignal, "timeout");
    const fetchImpl = vi.fn(async (url: string | URL | Request) => new Response(JSON.stringify({
      code: 0,
      data: String(url).endsWith("/login")
        ? { id: "test-user", uuid: "test-credential", phoneNumber: "13800138000" }
        : true
    })));
    try {
      const client = createHttpCloudClient({ baseUrl: "https://cloud.test", fetchImpl });
      await client.sendPhoneCode({ phoneNumber: "13800138000", zhEnv: true });
      await client.sendEmailCode({ email: "test@example.com", zhEnv: false });
      await client.login({ phoneNumber: "13800138000", verificationCode: "123456", loginSource: "Memmy" });
      await client.logout({ uuid: "test-credential" });

      expect(timeout.mock.calls.map(([milliseconds]) => milliseconds)).toEqual([10_000, 10_000, 10_000, 5_000]);
      expect(fetchImpl).toHaveBeenCalledTimes(4);
    } finally {
      timeout.mockRestore();
    }
  });

  it("keeps a longer configured authentication timeout", async () => {
    const timeout = vi.spyOn(AbortSignal, "timeout");
    try {
      const client = createHttpCloudClient({
        baseUrl: "https://cloud.test", timeoutMs: 30_000,
        fetchImpl: async () => new Response(JSON.stringify({ code: 0, data: true }))
      });
      await client.sendPhoneCode({ phoneNumber: "13800138000", zhEnv: true });
      expect(timeout).toHaveBeenCalledWith(30_000);
    } finally {
      timeout.mockRestore();
    }
  });

  it.each([429, 200])("preserves phone verification throttling for HTTP %s", async (status) => {
    const client = createHttpCloudClient({
      baseUrl: "https://cloud.test",
      fetchImpl: async () => new Response(JSON.stringify({ code: 40301, message: "请求过于频繁，请稍后重试", data: null }), { status })
    });
    await expect(client.sendPhoneCode({ phoneNumber: "13800138000", zhEnv: true })).rejects.toMatchObject({ code: "rate_limited" });
  });

  it("does not automatically resend after the connection is lost", async () => {
    const fetchImpl = vi.fn(async () => { throw new TypeError("fetch failed"); });
    const client = createHttpCloudClient({ baseUrl: "https://cloud.test", fetchImpl });
    await expect(client.sendPhoneCode({ phoneNumber: "13800138000", zhEnv: true })).rejects.toThrow("fetch failed");
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });
});

describe("invitation cloud APIs", () => {
  it("login 透传邀请码并解析一次性邀请结果", async () => {
    const fetchImpl = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      expect(JSON.parse(String(init?.body))).toEqual({
        email: "invitee@example.com",
        verificationCode: "123456",
        loginSource: "memmy",
        invitationCode: "MEMMY-A1B2C3"
      });
      return new Response(
        JSON.stringify({
          data: {
            id: 202,
            email: "invitee@example.com",
            userName: "invitee",
            uuid: "uuid-202",
            userType: "NEW_USER",
            invitationResult: {
              status: "success",
              inviteeRewardTokens: 500_000
            }
          }
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    });
    const client = createHttpCloudClient({
      baseUrl: "https://cloud.test",
      fetchImpl: fetchImpl as unknown as typeof fetch,
      deviceId: "device-1"
    });

    await expect(
      client.login({
        email: "invitee@example.com",
        verificationCode: "123456",
        loginSource: "Memmy",
        invitationCode: "MEMMY-A1B2C3"
      })
    ).resolves.toMatchObject({
      isNewUser: true,
      invitationResult: {
        status: "success",
        inviteeRewardTokens: 500_000
      }
    });
  });

  it("PUT 本人邀请码接口使用 cloud uuid", async () => {
    const fetchImpl = vi.fn(async () =>
      new Response(
        JSON.stringify({
          data: {
            enabled: true,
            invitationCode: "MEMMY-A1B2C3",
            usedInviteSlotsToday: 3,
            dailySuccessLimit: 5,
            remainingInvitesToday: 2,
            dailyLimitReached: false
          }
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      )
    );
    const client = createHttpCloudClient({
      baseUrl: "https://cloud.test",
      fetchImpl: fetchImpl as unknown as typeof fetch
    });

    await expect(client.ensureInvitationCode({ uuid: "uuid-1" })).resolves.toMatchObject({
      invitationCode: "MEMMY-A1B2C3",
      remainingInvitesToday: 2
    });
    const [url, init] = fetchImpl.mock.calls[0]!;
    expect(String(url)).toBe("https://cloud.test/api/agentUser/invitation/me/code");
    expect((init as RequestInit).method).toBe("PUT");
    expect((init as RequestInit).headers).toMatchObject({
      authorization: "Bearer uuid-1"
    });
  });
});

describe("requestTokenQuota", () => {
  it("POST /api/agentUser/quota/apply 带 Bearer uuid 与 reason", async () => {
    const fetchImpl = vi.fn(async () =>
      new Response(JSON.stringify({ data: { requestId: "r1", status: "pending" } }), {
        status: 200,
        headers: { "content-type": "application/json" }
      })
    );
    const client = createHttpCloudClient({
      baseUrl: "https://cloud.test",
      fetchImpl: fetchImpl as unknown as typeof fetch
    });
    const result = await client.requestTokenQuota({ uuid: "uuid-1", reason: "x".repeat(20) });
    expect(result.status).toBe("pending");
    expect(result.requestId).toBe("r1");
    const [url, init] = fetchImpl.mock.calls[0]!;
    expect(String(url)).toBe("https://cloud.test/api/agentUser/quota/apply");
    expect((init as RequestInit).headers).toMatchObject({ authorization: "Bearer uuid-1" });
  });
});

describe("getTokenQuotaEligibility", () => {
  it("GET /api/agentUser/quota/apply/eligibility 带 Bearer uuid", async () => {
    const eligibility = {
      state: "cooldown",
      requestCount: 1,
      maxRequestCount: 5,
      nextAllowedAtEpochMs: 1_785_312_000_000,
      latestRequestStatus: "rejected",
      latestReviewNote: "额度用途不明确"
    } as const;
    const fetchImpl = vi.fn(async () =>
      new Response(JSON.stringify({ data: eligibility }), {
        status: 200,
        headers: { "content-type": "application/json" }
      })
    );
    const client = createHttpCloudClient({
      baseUrl: "https://cloud.test",
      fetchImpl: fetchImpl as unknown as typeof fetch
    });

    await expect(client.getTokenQuotaEligibility({ uuid: "uuid-1" })).resolves.toEqual(eligibility);
    const [url, init] = fetchImpl.mock.calls[0]!;
    expect(String(url)).toBe("https://cloud.test/api/agentUser/quota/apply/eligibility");
    expect((init as RequestInit).method).toBe("GET");
    expect((init as RequestInit).headers).toMatchObject({ authorization: "Bearer uuid-1" });
  });
});

describe("credits cloud APIs", () => {
  it("uses authenticated GET and preserves cursor encoding", async () => {
    const fetchImpl = vi.fn(async (_url: unknown, _init?: RequestInit) => new Response(JSON.stringify({ code: 0, data: { items: [], nextCursor: null, hasMore: false } })));
    const client = createHttpCloudClient({ baseUrl: "http://127.0.0.1:18101", fetchImpl: fetchImpl as typeof fetch });
    await expect(client.getCredits({ uuid: "cloud-token", resource: "grants", query: { cursor: "a+b/=", limit: 20 } })).resolves.toMatchObject({ items: [] });
    const [url, init] = fetchImpl.mock.calls[0]!;
    expect(String(url)).toBe("http://127.0.0.1:18101/api/credits/v1/grants?cursor=a%2Bb%2F%3D&limit=20");
    expect(init?.method).toBe("GET");
    expect(init?.headers).toMatchObject({ authorization: "Bearer cloud-token" });
  });
  it("maps expired cloud sessions to unauthorized", async () => {
    const client = createHttpCloudClient({ baseUrl: "http://127.0.0.1:18101", fetchImpl: vi.fn(async () => new Response(JSON.stringify({ code: "AUTH_REQUIRED", message: "Please log in" }), { status: 401 })) as typeof fetch });
    await expect(client.getCredits({ uuid: "expired", resource: "summary" })).rejects.toMatchObject({ code: "unauthorized" });
  });
});

it("downloads signed CSV only from the authenticated cloud route", async () => {
  const fetchImpl = vi.fn(async () => new Response("RequestID,积分消耗\r\nlocal-test,1.01", { headers: { "content-type": "text/csv;charset=UTF-8" } }));
  const client = createHttpCloudClient({ baseUrl: "https://cloud.test", fetchImpl: fetchImpl as typeof fetch });
  expect(await client.getCredits({ uuid: "test-credential", resource: "usage/download", query: { token: "signed+token" } })).toEqual({ csv: "RequestID,积分消耗\r\nlocal-test,1.01" });
  expect(fetchImpl).toHaveBeenCalledWith("https://cloud.test/api/credits/v1/usage/download?token=signed%2Btoken", expect.objectContaining({ headers: { authorization: "Bearer test-credential" }, redirect: "error" }));
});
it("requests the streaming export limit and passes through file-size errors", async () => {
  const fetchImpl = vi.fn(async () => Response.json({ code: "EXPORT_TOO_LARGE", message: "File too large" }, { status: 413 }));
  const client = createHttpCloudClient({ baseUrl: "https://cloud.test", fetchImpl: fetchImpl as typeof fetch });
  await expect(client.streamCreditsDownload({ uuid: "test-credential", query: { token: "signed" }, signal: new AbortController().signal }))
    .rejects.toMatchObject({ code: "EXPORT_TOO_LARGE" });
  expect(fetchImpl).toHaveBeenCalledWith("https://cloud.test/api/credits/v1/usage/download?token=signed", expect.objectContaining({
    headers: { authorization: "Bearer test-credential", "X-Memmy-Credits-Export-Mode": "stream" }, redirect: "error"
  }));
});
it.each([5_000, 300_000])("allows bounded CSV preflight/streaming without changing ordinary request timeouts (%i ms)", async timeoutMs => {
  const timeout = vi.spyOn(AbortSignal, "timeout");
  try {
    const fetchImpl = vi.fn(async (url: string | URL | Request) => String(url).includes("usage/download")
      ? new Response("RequestID,积分消耗\r\nlocal-test,1.01", { headers: { "content-type": "text/csv;charset=UTF-8" } })
      : new Response(JSON.stringify({ code: 0, data: {} })));
    const client = createHttpCloudClient({ baseUrl: "https://cloud.test", timeoutMs, fetchImpl: fetchImpl as typeof fetch });
    await client.getCredits({ uuid: "test-credential", resource: "usage/download", query: { token: "signed" } });
    expect(timeout).toHaveBeenLastCalledWith(Math.max(timeoutMs, 120_000));
    await client.getCredits({ uuid: "test-credential", resource: "summary" });
    expect(timeout).toHaveBeenLastCalledWith(timeoutMs);
  } finally { timeout.mockRestore(); }
});
it("posts reward idempotency keys and exposes the business rejection reason", async () => {
  const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ code: "VOUCHER_EXPIRED", message: "兑换码已过期", retryable: false }), { status: 422 }));
  const client = createHttpCloudClient({ baseUrl: "https://example.invalid", fetchImpl: fetchImpl as typeof fetch });
  await expect(client.postCredits({ uuid: "test-account", resource: "redemptions", body: { requestId: "retry-1", code: "TEST-123" } })).rejects.toMatchObject({ code: "VOUCHER_EXPIRED", message: "兑换码已过期" });
  expect(fetchImpl.mock.calls[0]?.[0]).toBe("https://example.invalid/api/credits/v1/redemptions");
  const init = (fetchImpl.mock.calls[0] as unknown as [string, RequestInit])[1];
  expect(init.method).toBe("POST"); expect(JSON.parse(init.body as string)).toEqual({ requestId: "retry-1", code: "TEST-123" });
  expect(init.headers).toMatchObject({ authorization: "Bearer test-account" });
});

describe("ASR credit admission errors", () => {
  it.each([["CREDIT_BALANCE_RESERVED",409],["CREDIT_INSUFFICIENT",422]] as const)("preserves %s for the local API", async (code,status) => {
    const fetchImpl=vi.fn(async () => Response.json({code,message:"admission denied"},{status}));
    const client=createHttpCloudClient({baseUrl:"https://cloud.test",fetchImpl:fetchImpl as typeof fetch});
    await expect(client.transcribeAudio({uuid:"uuid-1",audioBase64:"AA==",mimeType:"audio/wav"})).rejects.toMatchObject({code});
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });
});


describe("legacy quota upgrade compatibility", () => {
  it("preserves questionnaire redirects and forwards idempotency and locale fields", async () => {
    const redirect = { accepted: true, deprecated: true, formType: "INTL_EN",
      formUrl: "https://alidocs.dingtalk.com/notable/share/form/official",
      latestApplicationApi: "/api/credits/v1/plan-applications/latest" };
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ data: redirect })));
    const client = createHttpCloudClient({ baseUrl: "https://cloud.test", fetchImpl: fetchImpl as typeof fetch });
    const body = { requestId: "upgrade:1", region: "INTL" as const, language: "en-US" as const };
    await expect(client.requestTokenQuota({ uuid: "uuid-1", ...body })).resolves.toEqual(redirect);
    expect(JSON.parse((fetchImpl.mock.calls[0] as unknown as [string, RequestInit])[1].body as string)).toEqual(body);
  });

  it("does not turn malformed approval responses into pending", async () => {
    const client = createHttpCloudClient({ baseUrl: "https://cloud.test", fetchImpl: (async () =>
      new Response(JSON.stringify({ data: { requestId: "missing-status" } }))) as typeof fetch });
    await expect(client.requestTokenQuota({ uuid: "uuid-1", reason: "x".repeat(20) })).rejects.toThrow();
  });

  it("reads new credits eligibility without requiring obsolete quota counters", async () => {
    const eligibility = { eligible: true, deprecated: true, plansApi: "/api/credits/v1/plans",
      latestApplicationApi: "/api/credits/v1/plan-applications/latest", compatibilityEndAt: null };
    const client = createHttpCloudClient({ baseUrl: "https://cloud.test", fetchImpl: (async () =>
      new Response(JSON.stringify({ data: eligibility }))) as typeof fetch });
    await expect(client.getTokenQuotaEligibility({ uuid: "uuid-1" })).resolves.toEqual(eligibility);
  });
});

it("exposes the cloud credit account version without requiring retired token fields", async () => {
  const creditState = { currentPlan: "PRO", creditAccountInitialized: true, creditAccountVersion: 20 };
  const client = createHttpCloudClient({ baseUrl: "https://cloud.test", fetchImpl: (async () =>
    new Response(JSON.stringify({ data: { id: "7", userName: "Member", planType: "pro", ...creditState } }))) as typeof fetch });
  await expect(client.getAccountInfo({ uuid: "uuid-1" })).resolves.toMatchObject(creditState);
  await expect(client.getTokenUsage({ uuid: "uuid-1" })).resolves.toMatchObject({ totalTokens: 0, remainingTokens: 0 });
});

it("reports the installed desktop version with the authenticated profile refresh", async () => {
  const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ data: { id: "7", userName: "Member" } })));
  const client = createHttpCloudClient({ baseUrl: "https://cloud.test", fetchImpl, desktopVersion: "1.2.9" });
  await client.getAccountInfo({ uuid: "session-token" });
  expect(fetchImpl).toHaveBeenCalledWith("https://cloud.test/api/agentUser/info", expect.objectContaining({
    headers: expect.objectContaining({ authorization: "Bearer session-token", "x-memmy-desktop-version": "1.2.9" })
  }));
});

it("reports unconfigured improvement rewards without fetching account info or reporting success", async () => {
  const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ code: "REWARD_NOT_CONFIGURED", message: "configure first" }), { status: 503 }));
  const client = createHttpCloudClient({ baseUrl: "https://cloud.test", fetchImpl: fetchImpl as typeof fetch });
  await expect(client.grantImprovementProgramTokens({ uuid: "uuid-1" })).rejects.toMatchObject({ code: "REWARD_NOT_CONFIGURED" });
  expect(fetchImpl).toHaveBeenCalledTimes(1);
});

it.each([[40305, "input_token_limit_exceeded"], [413, "invalid_argument"]] as const)(
  "distinguishes project memory token overflow from upload size on HTTP 413 (code %i)", async (code, error) => {
    const client = createHttpCloudClient({
      baseUrl: "https://cloud.test",
      fetchImpl: async () => Response.json({ code, message: "Too large" }, { status: 413 })
    });
    await expect(client.projectMemory!("member", "POST", "add", {})).rejects.toMatchObject({ code: error });
  }
);

it("allows the normal cloud timeout for topic reads without delaying recall or status checks", async () => {
  const timeout = vi.spyOn(AbortSignal, "timeout");
  const client = createHttpCloudClient({
    baseUrl: "https://cloud.test",
    fetchImpl: async () => Response.json({ code: 0, data: {} })
  });
  try {
    await client.projectMemory!("member", "POST", "add", {});
    await client.projectMemory!("member", "GET", "submissions/s?project_id=A");
    await client.projectMemory!("member", "POST", "search", {});
    await client.projectMemory!("member", "POST", "topics", { project_id: "A" });
    await client.projectMemory!("member", "GET", "topics/topic_1?project_id=A");
    expect(timeout.mock.calls.map(([ms]) => ms)).toEqual([20_000, 2_000, 2_000, 15_000, 15_000]);
  } finally {
    timeout.mockRestore();
  }
});
