import { describe, expect, it, vi } from "vitest";
import { DingtalkRegistration } from "../../../src/integrations/channels/providers/dingtalk/registration.js";

describe("DingTalk official bot QR registration", () => {
  it("preserves an explicitly provisioned product source override", async () => {
    const bodies: unknown[] = [];
    const values = [{ errcode: 0, nonce: "nonce" }, { errcode: 0, device_code: "device", verification_uri_complete: "https://open-dev.dingtalk.com/openapp/registration/openClaw" }];
    const flow = new DingtalkRegistration(async (_url, init) => { bodies.push(JSON.parse(String(init?.body))); return Response.json(values.shift()); }, " MEMMATE_REGISTERED_SOURCE ");
    try { await flow.start(); expect(bodies[0]).toEqual({ source: "MEMMATE_REGISTERED_SOURCE" }); } finally { flow.cancel(); }
  });
  it("continues the same scan through creation and approval statuses until it succeeds", async () => {
    let now = 1_800_000_000_000;
    const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
    const statuses = ["", "CREATING", "PENDING_APPROVAL", "SUCCESS"];
    const values = [{ errcode: 0, nonce: "nonce" }, { errcode: 0, device_code: "device", verification_uri_complete: "https://login.dingtalk.com/bot?source=MEMMATE", interval: 3, expires_in: 600 }];
    const flow = new DingtalkRegistration(async () => Response.json(values.length ? values.shift() : {
      errcode: 0, status: statuses.shift(), client_id: "client", client_secret: "secret"
    }));
    try {
      const pending = await flow.start();
      for (let index = 0; index < 3; index++) {
        await expect(flow.poll(pending.pollToken!)).resolves.toMatchObject({ status: "pendingQr", pollToken: pending.pollToken }); now += 3001;
      }
      await expect(flow.poll(pending.pollToken!)).resolves.toMatchObject({ status: "connected", credentials: { clientId: "client", clientSecret: "secret" } });
    } finally { flow.cancel(); clock.mockRestore(); }
  });

  it("uses init/begin/poll and obtains bot credentials rather than a user OAuth token", async () => {
    const requests: Array<{ url: string; body: unknown }> = [];
    const values = [ { errcode: 0, nonce: "nonce" }, { errcode: 0, device_code: "device", verification_uri_complete: "https://login.dingtalk.com/bot?source=MEMMATE", expires_in: 300, interval: 3 },
      { errcode: 0, status: "SUCCESS", client_id: "client", client_secret: "secret" } ];
    const flow = new DingtalkRegistration(async (url, init) => { requests.push({ url: String(url), body: JSON.parse(String(init?.body)) }); return Response.json(values.shift()); });
    const pending = await flow.start();
    expect(pending).toMatchObject({ status: "pendingQr", credentials: undefined, qrCodeDataUrl: expect.stringMatching(/^data:image/) });
    const result = await flow.poll(pending.pollToken!);
    expect(result).toMatchObject({ status: "connected", credentials: { clientId: "client", clientSecret: "secret" } });
    expect(requests).toEqual([
      { url: "https://oapi.dingtalk.com/app/registration/init", body: { source: "MEMMATE" } },
      { url: "https://oapi.dingtalk.com/app/registration/begin", body: { nonce: "nonce" } },
      { url: "https://oapi.dingtalk.com/app/registration/poll", body: { device_code: "device" } }
    ]);
    flow.cancel();
  });
  it("honors the server polling interval and expires a cancelled scan", async () => {
    const fetcher = vi.fn(async (url: any) => Response.json(String(url).endsWith("init") ? { errcode: 0, nonce: "nonce" }
      : String(url).endsWith("begin") ? { errcode: 0, device_code: "device", verification_uri_complete: "https://login.dingtalk.com/bot?source=MEMMATE", interval: 3 }
      : { errcode: 0, status: "WAITING" }));
    const flow = new DingtalkRegistration(fetcher);
    const pending = await flow.start(); await flow.poll(pending.pollToken!); await flow.poll(pending.pollToken!);
    expect(fetcher).toHaveBeenCalledTimes(3);
    flow.cancel(); await expect(flow.poll(pending.pollToken!)).resolves.toEqual({ status: "expired" });
  });
  it("does not treat an upstream denial as successful authorization", async () => {
    const values = [{ errcode: 0, nonce: "nonce" }, { errcode: 0, device_code: "device", verification_uri_complete: "https://login.dingtalk.com/bot?source=MEMMATE" }, { errcode: 0, status: "FAIL", fail_reason: "denied" }];
    const flow = new DingtalkRegistration(async () => Response.json(values.shift()));
    const pending = await flow.start(); await expect(flow.poll(pending.pollToken!)).rejects.toThrow("DingTalk bot authorization is incomplete. Scan again or use existing app credentials."); flow.cancel();
  });

  it.each([
    "https://open-dev.dingtalk.com/openapp/registration/openClaw?user_code=public-code",
    "https://open-dev.dingtalk.com/openapp/registration/openClaw?source=OTHER",
    "https://example.com/?source=MEMMATE",
    "http://open-dev.dingtalk.com/?source=MEMMATE"
  ])("falls back when the returned URL does not confirm the MemMate source: %s", async (verificationUrl) => {
    const bodies: Record<string, string>[] = [];
    const values = [
      { errcode: 0, nonce: "unrecognized-nonce" }, { errcode: 0, device_code: "unused-device", verification_uri_complete: verificationUrl },
      { errcode: 0, nonce: "compatible-nonce" }, { errcode: 0, device_code: "compatible-device", verification_uri_complete: "https://open-dev.dingtalk.com/?source=DING_DWS_CLAW", interval: 10 },
      { errcode: 0, status: "SUCCESS", client_id: "compatible-client", client_secret: "compatible-secret" }
    ];
    const flow = new DingtalkRegistration(async (_url, init) => { bodies.push(JSON.parse(String(init?.body))); return Response.json(values.shift()); });
    try {
      const pending = await flow.start();
      await expect(flow.poll(pending.pollToken)).resolves.toMatchObject({ status: "connected", credentials: { clientId: "compatible-client" } });
      expect(bodies).toEqual([{ source: "MEMMATE" }, { nonce: "unrecognized-nonce" }, { source: "DING_DWS_CLAW" }, { nonce: "compatible-nonce" }, { device_code: "compatible-device" }]);
    } finally { flow.cancel(); }
  });

  it.each(["rejected", "network", "malformed", "timeout"] as const)("keeps registration usable when MemMate discovery is %s", async (failure) => {
    const calls: string[] = [];
    const expiredDiscovery = new AbortController();
    const originalTimeout = AbortSignal.timeout.bind(AbortSignal);
    const timeoutSpy = vi.spyOn(AbortSignal, "timeout").mockImplementation(ms => ms === 3_000 ? expiredDiscovery.signal : originalTimeout(ms));
    const flow = new DingtalkRegistration(async (url, init) => {
      const body = JSON.parse(String(init?.body));
      calls.push(body.source ?? body.nonce);
      if (body.source === "MEMMATE") {
        if (failure === "rejected") return Response.json({ errcode: 400, errmsg: "unsupported source" });
        if (failure === "malformed") return Response.json({ errcode: 0 });
        if (failure === "network") throw new TypeError("Network unavailable");
        const signal = init!.signal!;
        expiredDiscovery.abort(new DOMException("Discovery timed out", "TimeoutError"));
        signal.throwIfAborted();
      }
      return Response.json(String(url).endsWith("init") ? { errcode: 0, nonce: "compatible-nonce" }
        : { errcode: 0, device_code: "compatible-device", verification_uri_complete: "https://open-dev.dingtalk.com/?source=DING_DWS_CLAW" });
    });
    try {
      await expect(flow.start()).resolves.toMatchObject({ status: "pendingQr", qrCodeDataUrl: expect.stringMatching(/^data:image/) });
      expect(calls).toEqual(["MEMMATE", "DING_DWS_CLAW", "compatible-nonce"]);
    } finally { flow.cancel(); timeoutSpy.mockRestore(); }
  });

  it("automatically adopts a newly registered MemMate source on the next scan without recreating the service", async () => {
    let provisioned = false;
    const sources: string[] = [], polls: string[] = [];
    const flow = new DingtalkRegistration(async (url, init) => {
      const body = JSON.parse(String(init?.body));
      if (String(url).endsWith("init")) { sources.push(body.source); return Response.json({ errcode: 0, nonce: body.source }); }
      if (String(url).endsWith("begin")) return Response.json({ errcode: 0, device_code: `${body.nonce}-device`, verification_uri_complete: `https://open-dev.dingtalk.com/openapp/registration/openClaw?user_code=public-code${provisioned || body.nonce === "DING_DWS_CLAW" ? `&source=${body.nonce}` : ""}` });
      polls.push(body.device_code);
      return Response.json({ errcode: 0, status: "SUCCESS", client_id: "memmate-client", client_secret: "memmate-secret" });
    });
    try {
      const first = await flow.start();
      provisioned = true;
      const second = await flow.start();
      await expect(flow.poll(first.pollToken)).resolves.toEqual({ status: "expired" });
      await expect(flow.poll(second.pollToken)).resolves.toMatchObject({ status: "connected", credentials: { clientId: "memmate-client" } });
      expect(sources).toEqual(["MEMMATE", "DING_DWS_CLAW", "MEMMATE"]);
      expect(polls).toEqual(["MEMMATE-device"]);
    } finally { flow.cancel(); }
  });

  it("does not start fallback registration after the user cancels discovery", async () => {
    const bodies: unknown[] = [];
    const flow = new DingtalkRegistration(async (_url, init) => {
      bodies.push(JSON.parse(String(init?.body)));
      return new Promise((_resolve, reject) => init?.signal?.addEventListener("abort", () => reject(init.signal!.reason), { once: true }));
    });
    const pending = flow.start();
    flow.cancel();
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    expect(bodies).toEqual([{ source: "MEMMATE" }]);
  });

  it("does not mask a failure of the compatible registration flow", async () => {
    const flow = new DingtalkRegistration(async () => Response.json({ errcode: 500, errmsg: "unavailable" }));
    try { await expect(flow.start()).rejects.toThrow("DingTalk bot authorization failed (500). You can use manual connection instead."); } finally { flow.cancel(); }
  });
});
