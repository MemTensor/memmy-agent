import { randomUUID } from "node:crypto";
import QRCode from "qrcode";

export type WecomCredentials = { botId: string; botSecret: string };
type Session = { token: string; code: string; expiresAt: number; nextPollAt: number; controller: AbortController; qrCodeDataUrl: string; credentials?: WecomCredentials };

/** Official QR protocol, pinned to WecomTeam/wecom-cli 1d48b6c9 (auth/qrcode.rs).
 * The application owns the returned credentials; they never pass through the renderer.
 */
export class WecomRegistration {
  private session?: Session;
  private controller?: AbortController;
  private pendingPoll?: Promise<ReturnType<WecomRegistration["snapshot"]> | { status: "expired" }>;
  constructor(private readonly fetcher: typeof fetch) {}

  cancel(): void {
    this.controller?.abort(); this.controller = undefined; this.session = undefined; this.pendingPoll = undefined;
  }

  async start() {
    this.cancel();
    const controller = this.controller = new AbortController();
    const plat = process.platform === "darwin" ? 1 : process.platform === "win32" ? 2 : 3;
    const response = await this.fetcher(`https://work.weixin.qq.com/ai/qc/generate?source=wecom_cli_external&plat=${plat}`, { signal: AbortSignal.any([controller.signal, AbortSignal.timeout(20_000)]) });
    if (!response.ok) throw Error(`Could not fetch the WeCom QR code (${response.status})`);
    const data = (await response.json() as { data?: { scode?: string; auth_url?: string } }).data;
    controller.signal.throwIfAborted();
    if (!data?.scode || !data.auth_url) throw Error("WeCom did not return a valid QR code. Try again or use existing bot credentials.");
    const qrCodeDataUrl = await QRCode.toDataURL(data.auth_url, { margin: 2, width: 320 });
    controller.signal.throwIfAborted();
    const session = this.session = { token: randomUUID(), code: data.scode, expiresAt: Date.now() + 300_000, nextPollAt: 0, controller, qrCodeDataUrl };
    return this.snapshot(session);
  }

  async poll(token: string) {
    const session = this.session;
    if (!session || session.token !== token || session.controller.signal.aborted || session.expiresAt <= Date.now()) return { status: "expired" as const };
    if (session.credentials || session.nextPollAt > Date.now()) return this.snapshot(session);
    if (this.pendingPoll) return this.pendingPoll;
    const polling = this.pollSession(session).finally(() => { if (this.pendingPoll === polling) this.pendingPoll = undefined; });
    this.pendingPoll = polling; return polling;
  }

  private async pollSession(session: Session) {
    session.nextPollAt = Date.now() + 3000;
    const response = await this.fetcher(`https://work.weixin.qq.com/ai/qc/query_result?scode=${encodeURIComponent(session.code)}`, { signal: AbortSignal.any([session.controller.signal, AbortSignal.timeout(20_000)]) });
    if (!response.ok) throw Error(`Could not fetch WeCom QR scan status (${response.status})`);
    const body = await response.json() as { data?: { status?: string; bot_info?: { botid?: string; secret?: string } } };
    if (this.session !== session || session.controller.signal.aborted) return { status: "expired" as const };
    if (body.data?.status === "success") {
      const bot = body.data.bot_info;
      if (!bot?.botid || !bot.secret) throw Error("WeCom authorization did not include bot credentials. Try again.");
      session.credentials = { botId: bot.botid, botSecret: bot.secret };
    } else if (["expired", "cancelled", "canceled", "denied"].includes(body.data?.status ?? "")) {
      this.cancel(); return { status: "expired" as const };
    }
    return this.snapshot(session);
  }

  private snapshot(session: Session) {
    return { status: session.credentials ? "connected" as const : "pendingQr" as const, pollToken: session.token,
      qrCodeDataUrl: session.qrCodeDataUrl, expiresAt: new Date(session.expiresAt).toISOString(), credentials: session.credentials };
  }
}
