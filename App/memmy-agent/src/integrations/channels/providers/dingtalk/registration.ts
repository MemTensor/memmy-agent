import { randomUUID } from "node:crypto";
import QRCode from "qrcode";

type Credentials = { clientId: string; clientSecret: string };
type Session = { token: string; code: string; expiresAt: number; interval: number; nextPollAt: number; controller: AbortController; qrCodeDataUrl: string; credentials?: Credentials };

const MEMMATE_SOURCE = "MEMMATE";
const COMPATIBLE_SOURCE = "DING_DWS_CLAW";
// Discovery should not hold up a usable scan when the new source is unavailable.
const SOURCE_DISCOVERY_TIMEOUT_MS = 3_000;

function recognizesSource(verificationUrl: string, source: string): boolean {
  try {
    const url = new URL(verificationUrl);
    return url.protocol === "https:" && (url.hostname === "dingtalk.com" || url.hostname.endsWith(".dingtalk.com"))
      && url.searchParams.get("source") === source;
  } catch { return false; }
}

/** Bot creation/binding, distinct from DWS user OAuth. Official implementation:
 * DingTalk-Real-AI/dingtalk-openclaw-connector 88df00ee/src/device-auth{,-config}.ts.
 */
export class DingtalkRegistration {
  private session?: Session;
  private controller?: AbortController;
  private pendingPoll?: Promise<ReturnType<DingtalkRegistration["snapshot"]> | { status: "expired" }>;
  constructor(private readonly fetcher: typeof fetch, private readonly registrationSource?: string) {}
  cancel(): void { this.controller?.abort(); this.controller = undefined; this.session = undefined; this.pendingPoll = undefined; }

  async start() {
    this.cancel();
    const controller = this.controller = new AbortController();
    const explicitSource = this.registrationSource?.trim();
    let registration: Awaited<ReturnType<DingtalkRegistration["begin"]>> | undefined;
    if (explicitSource) {
      // Preserve the override for a source explicitly provisioned by DingTalk.
      registration = await this.begin(explicitSource, controller.signal);
    } else {
      try {
        const discoverySignal = AbortSignal.any([controller.signal, AbortSignal.timeout(SOURCE_DISCOVERY_TIMEOUT_MS)]);
        const candidate = await this.begin(MEMMATE_SOURCE, discoverySignal);
        // Unknown sources currently return errcode=0 but lose the source in the
        // URL. Do not display that unbranded candidate or rewrite its URL.
        if (recognizesSource(candidate.verificationUrl, MEMMATE_SOURCE)) registration = candidate;
      } catch {
        controller.signal.throwIfAborted();
      }
      controller.signal.throwIfAborted();
      // Recheck on every new scan: a platform rollout can enable MemMate without
      // a client update, restart, cached flag, or GitHub issue polling.
      registration ??= await this.begin(COMPATIBLE_SOURCE, controller.signal);
    }
    controller.signal.throwIfAborted();
    const { body: begin, deviceCode, verificationUrl } = registration;
    const qrCodeDataUrl = await QRCode.toDataURL(verificationUrl, { margin: 2, width: 320 });
    controller.signal.throwIfAborted();
    const expiry = Number(begin.expires_in), interval = Number(begin.interval);
    const session = this.session = { token: randomUUID(), code: deviceCode, controller, qrCodeDataUrl, nextPollAt: 0,
      expiresAt: Date.now() + (Number.isFinite(expiry) && expiry > 0 ? Math.min(expiry, 7200) : 7200) * 1000,
      interval: (Number.isFinite(interval) && interval > 0 ? Math.max(interval, 1) : 3) * 1000 };
    return this.snapshot(session);
  }

  private async begin(source: string, signal: AbortSignal) {
    const init = await this.request("init", { source }, signal);
    if (typeof init.nonce !== "string" || !init.nonce) throw Error("DingTalk did not return bot credentials. Use manual connection instead.");
    const begin = await this.request("begin", { nonce: init.nonce }, signal);
    if (typeof begin.device_code !== "string" || !begin.device_code || typeof begin.verification_uri_complete !== "string" || !begin.verification_uri_complete) throw Error("DingTalk did not return a valid bot QR code. Use manual connection instead.");
    return { body: begin, deviceCode: begin.device_code, verificationUrl: begin.verification_uri_complete };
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
    session.nextPollAt = Date.now() + session.interval;
    const body = await this.request("poll", { device_code: session.code }, session.controller.signal);
    if (this.session !== session || session.controller.signal.aborted) return { status: "expired" as const };
    const status = String(body.status ?? "").toUpperCase();
    if (status === "SUCCESS") {
      if (typeof body.client_id !== "string" || !body.client_id || typeof body.client_secret !== "string" || !body.client_secret) throw Error("DingTalk authorization did not include bot credentials. Please try again.");
      session.credentials = { clientId: body.client_id, clientSecret: body.client_secret };
    } else if (status === "EXPIRED") { this.cancel(); return { status: "expired" as const }; }
    else if (status === "FAIL") throw Error("DingTalk bot authorization is incomplete. Scan again or use existing app credentials.");
    // Registration/approval can expose intermediate statuses beyond WAITING.
    // The official client also polls UNKNOWN rather than treating it as denial.
    // Keep the server's interval and absolute expiry; only explicit failure ends this scan.
    return this.snapshot(session);
  }
  private async request(action: "init" | "begin" | "poll", body: Record<string, string>, signal: AbortSignal) {
    const response = await this.fetcher(`https://oapi.dingtalk.com/app/registration/${action}`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.any([signal, AbortSignal.timeout(20_000)])
    });
    if (!response.ok) throw Error(`DingTalk bot authorization request failed (${response.status})`);
    const value = await response.json() as Record<string, unknown>;
    signal.throwIfAborted();
    if (value.errcode !== 0) throw Error(`DingTalk bot authorization failed (${String(value.errcode ?? "unknown")}). You can use manual connection instead.`);
    return value;
  }
  private snapshot(session: Session) {
    return { status: session.credentials ? "connected" as const : "pendingQr" as const, pollToken: session.token,
      qrCodeDataUrl: session.qrCodeDataUrl, expiresAt: new Date(session.expiresAt).toISOString(), credentials: session.credentials };
  }
}
