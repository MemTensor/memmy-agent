import { afterEach, describe, expect, it, vi } from "vitest";
import { WecomRegistration } from "../../../src/integrations/channels/providers/wecom/registration.js";

const generated = () => Response.json({ data: { scode: "scan-code", auth_url: "https://work.weixin.qq.com/scan/test" } });
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

describe("WeCom QR registration from MemMate", () => {
  it("generates a QR and retrieves bot credentials from successful authorization", async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(generated()).mockResolvedValueOnce(Response.json({ data: {
      status: "success", bot_info: { botid: "bot", secret: "private-secret" },
    } }));
    const registration = new WecomRegistration(fetcher);
    const pending = await registration.start();
    expect(pending.status).toBe("pendingQr");
    expect(pending.qrCodeDataUrl).toMatch(/^data:image\/png;base64,/);
    expect(fetcher.mock.calls[0]![0]).toContain("/ai/qc/generate?source=wecom_cli_external&plat=");
    const result = await registration.poll(pending.pollToken);
    expect(result).toMatchObject({ status: "connected", credentials: { botId: "bot", botSecret: "private-secret" } });
    expect(fetcher.mock.calls[1]![0]).toBe("https://work.weixin.qq.com/ai/qc/query_result?scode=scan-code");
    expect(await registration.poll(pending.pollToken)).toEqual(result);
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it("throttles pending polls and expires the QR after five minutes", async () => {
    vi.useFakeTimers();
    const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(generated()).mockImplementation(async () => Response.json({ data: { status: "waiting" } }));
    const registration = new WecomRegistration(fetcher);
    const pending = await registration.start();
    await registration.poll(pending.pollToken);
    await registration.poll(pending.pollToken);
    expect(fetcher).toHaveBeenCalledTimes(2);
    vi.advanceTimersByTime(300_000);
    expect(await registration.poll(pending.pollToken)).toEqual({ status: "expired" });
  });

  it("ignores a late authorization after cancellation", async () => {
    let finish!: (response: Response) => void;
    const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(generated()).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const registration = new WecomRegistration(fetcher);
    const pending = await registration.start();
    const polling = registration.poll(pending.pollToken);
    registration.cancel();
    finish(Response.json({ data: { status: "success", bot_info: { botid: "stale", secret: "stale" } } }));
    expect(await polling).toEqual({ status: "expired" });
    expect(await registration.poll(pending.pollToken)).toEqual({ status: "expired" });
  });

  it("invalidates previous scans when a new QR is requested", async () => {
    const registration = new WecomRegistration(vi.fn<typeof fetch>().mockImplementation(async () => generated()));
    const first = await registration.start();
    const second = await registration.start();
    expect(first.pollToken).not.toBe(second.pollToken);
    expect(await registration.poll(first.pollToken)).toEqual({ status: "expired" });
    registration.cancel();
  });

  it("rejects incomplete credentials and invalid QR responses", async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(generated()).mockResolvedValueOnce(Response.json({ data: { status: "success", bot_info: { botid: "bot" } } }));
    const registration = new WecomRegistration(fetcher);
    const pending = await registration.start();
    await expect(registration.poll(pending.pollToken)).rejects.toThrow("credentials");
    await expect(new WecomRegistration(async () => Response.json({ data: {} })).start()).rejects.toThrow("valid QR code");
  });
});
