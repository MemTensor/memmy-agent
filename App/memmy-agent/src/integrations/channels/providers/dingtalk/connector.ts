import { jsonResponse } from "../../transport/network.js";
import type { ImAttachment, ImInboundMessage, ImOutboundMessage } from "../../runtime/messages.js";
import { remoteInboundMedia } from "../../transport/inbound-media.js";
import { sendDingTalkMessage } from "./delivery.js";
const dynamicImport = (specifier: string): Promise<any> => import(specifier);
type Config = { clientId?: string; clientSecret?: string };
type Inbound = (message: ImInboundMessage, download?: () => Promise<ImAttachment[]>) => Promise<void>;
class BaseConnector {
  protected active = false;
  constructor(protected readonly onInbound: Inbound, protected readonly fetchImpl: typeof fetch) {}
  get running() { return this.active; }
}
class DingTalkConnector extends BaseConnector {
  private client: any; private stopped = false;
  constructor(private readonly config: Config, inbound: Inbound, fetcher: typeof fetch) { super(inbound, fetcher); }
  async start() {
    const sdk = await dynamicImport("dingtalk-stream"); const { DWClient, TOPIC_ROBOT } = sdk;
    this.client = new DWClient({ clientId: this.config.clientId, clientSecret: this.config.clientSecret, debug: false });
    this.client.registerCallbackListener(TOPIC_ROBOT ?? "/v1.0/im/bot/messages/get", async (message: any) => {
      try {
        const payload = typeof message?.data === "string" ? JSON.parse(message.data) : (message?.data ?? message);
        const data = payload?.data ?? payload;
        // Desktop messages can arrive as ordered rich-text fragments, without text.content.
        const richText = Array.isArray(data.content?.richText)
          ? data.content.richText.map((part: unknown) =>
            part && typeof part === "object" && "text" in part && typeof part.text === "string" ? part.text : "").join("")
          : "";
        const content = (data.text?.content ?? data.extensions?.content?.recognition ?? data.content?.recognition ?? (typeof data.content === 'string' ? data.content : '')) || richText;
        const sender = String(data.senderStaffId ?? data.senderId ?? '');
        const download = data.content?.downloadCode ? { code: String(data.content.downloadCode), name: String(data.content.fileName ?? 'attachment'), type: data.content.contentType as string | undefined } : undefined;
        const conversationId = String(data.conversationId ?? data.openConversationId ?? "");
        const isGroup = String(data.conversationType ?? "") === "2" && Boolean(conversationId);
        await this.onInbound({ provider: "dingtalk", runtimeChannel: "dingtalk", chatId: isGroup ? `group:${conversationId}` : sender, senderId: sender, senderName: data.senderNick, text: String(content), messageId: String(data.msgId ?? data.messageId ?? message?.headers?.messageId ?? ""), threadKey: conversationId || undefined, timestamp: new Date(Number(data.createAt ?? Date.now())).toISOString(), metadata: { robotCode: data.robotCode, sessionWebhook: data.sessionWebhook, conversationType: data.conversationType }, raw: payload }, download ? async () => {
          const token = await this.accessToken();
          const result = await jsonResponse(await this.fetchImpl('https://api.dingtalk.com/v1.0/robot/messageFiles/download', { method: 'POST', headers: { 'content-type': 'application/json', 'x-acs-dingtalk-access-token': token }, body: JSON.stringify({ downloadCode: download.code, robotCode: data.robotCode ?? this.config.clientId }) }), 'DingTalk attachment');
          return [await remoteInboundMedia({ url: String(result.downloadUrl ?? ''), name: download.name, type: download.type }, this.fetchImpl)];
        } : undefined);
      } catch { /* Preserve MemMate's acknowledgement behavior for malformed callbacks. */ }
      void this.client?.socketCallBackResponse?.(message?.headers?.messageId, {});
    });
    this.stopped = false; await this.client.start?.(); await this.client.connect?.(); this.active = true;
  }
  async stop() { this.stopped = true; this.active = false; await this.client?.disconnect?.(); this.client = undefined; }
  async send(m: ImOutboundMessage) {
    if (!m.text.trim() && !m.media?.length && !m.buttons?.length) return;
    const webhook=String(m.metadata?.sessionWebhook??'');
    if(webhook&&!m.media?.length&&!m.buttons?.length){const r=await this.fetchImpl(webhook,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({msgtype:'text',text:{content:m.text}})});await jsonResponse(r,'DingTalk reply');return;}
    await sendDingTalkMessage(m, this.config.clientId!, () => this.accessToken(), this.fetchImpl);
  }
  private async accessToken() { const r = await this.fetchImpl("https://api.dingtalk.com/v1.0/oauth2/accessToken", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ appKey: this.config.clientId, appSecret: this.config.clientSecret }) }); const b = await jsonResponse(r, "DingTalk authentication"); return String(b.accessToken); }
}


export { DingTalkConnector };
