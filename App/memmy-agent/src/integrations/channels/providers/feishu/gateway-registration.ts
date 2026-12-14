import { randomUUID } from "node:crypto";
import QRCode from "qrcode";
import type { registerApp } from "@larksuiteoapi/node-sdk";

type Credentials = { appId: string; appSecret: string; domain: "feishu" | "lark"; boundUserId?: string };
type Session = {
  token: string; controller: AbortController; expiresAt: number; timer: NodeJS.Timeout;
  status: "pendingQr" | "connected" | "expired" | "error"; qrCodeDataUrl?: string;
  credentials?: Credentials; error?: Error;
};

/** Memmy 1.2.4's SDK registration flow, owned by one employee gateway; secrets stay in main. */
export class FeishuRegistration {
  private session?: Session;
  constructor(private readonly register?: typeof registerApp) {}
  cancel() {
    const session = this.session;
    this.session = undefined;
    if (session) { clearTimeout(session.timer); session.controller.abort(); }
  }
  async start(appName = "MemMate Bot", onRegistered?: (appId: string) => void) {
    this.cancel();
    const controller = new AbortController();
    const session: Session = { token: randomUUID(), controller, status: "pendingQr", expiresAt: Date.now() + 15 * 60_000,
      timer: setTimeout(() => { session.status = "expired"; controller.abort(); }, 15 * 60_000) };
    session.timer.unref(); this.session = session;
    let resolveReady!: () => void, rejectReady!: (error: Error) => void;
    const ready = new Promise<void>((resolve, reject) => { resolveReady = resolve; rejectReady = reject; });
    controller.signal.addEventListener("abort", () => rejectReady(new Error("Feishu registration expired or cancelled")), { once: true });
    void (async () => {
      try {
        const register = this.register ?? (await import("@larksuiteoapi/node-sdk")).registerApp;
        controller.signal.throwIfAborted();
        let qrReady: Promise<void> | undefined;
        const result = await register({ source: "memmate-desktop", signal: controller.signal, appPreset: { name: appName },
          onQRCodeReady(info) {
            qrReady = QRCode.toDataURL(info.url, { errorCorrectionLevel: "M", margin: 2, width: 320 }).then(url => {
              if (controller.signal.aborted) return;
              session.qrCodeDataUrl = url; resolveReady();
            });
            void qrReady.catch(error => { rejectReady(error); controller.abort(); });
          }
        });
        await qrReady; controller.signal.throwIfAborted();
        if (!result.client_id || !result.client_secret) throw new Error("Feishu registration returned incomplete credentials");
        if (this.session !== session || session.expiresAt <= Date.now()) throw new Error("Feishu registration expired or cancelled");
        // Count only a current, complete official registration, even if the subsequent transport cannot start.
        onRegistered?.(result.client_id);
        session.credentials = { appId: result.client_id, appSecret: result.client_secret, domain: result.user_info?.tenant_brand === "lark" ? "lark" : "feishu",
          ...(result.user_info?.open_id ? { boundUserId: result.user_info.open_id } : {}) };
        clearTimeout(session.timer); session.status = "connected"; resolveReady();
      } catch (cause) {
        const value = cause as { code?: string; description?: string };
        session.error = cause instanceof Error ? cause : new Error(value?.description || value?.code || "Feishu authorization failed");
        session.status = controller.signal.aborted || value?.code === "expired_token" ? "expired" : "error";
        rejectReady(session.error);
      }
    })();
    await ready;
    if (controller.signal.aborted || this.session !== session) throw new Error("Feishu registration expired or cancelled");
    return this.poll(session.token);
  }
  poll(token: string) {
    const session = this.session;
    if (!session || session.token !== token || session.expiresAt <= Date.now()) return { status: "expired" as const };
    if (session.status === "error") throw session.error;
    return { status: session.status, pollToken: session.token, qrCodeDataUrl: session.qrCodeDataUrl,
      expiresAt: new Date(session.expiresAt).toISOString(), credentials: session.credentials };
  }
}
