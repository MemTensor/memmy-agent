import { randomUUID } from "node:crypto";
import { sendWeixinMedia } from "./message.js";
// Sending methods copied from ClawForce-Desktop 13267488c9ec6a6180e180e350c0397c76a8e05d im-gateway.ts.
import { ImTextStreams } from "../runtime/text-stream.js";
import { FeishuMessageFormat, markdownToTelegramHtml } from "./message-format.js";
import { authorizeMessageNetwork, checkMessageDelivery, sendTelegramMessage, sendDiscordMessage, sendFeishuMessage } from "./message.js";
import type { ImOutboundMessage } from "../runtime/messages.js";

type Config = { token?: string; inlineKeyboards?: boolean; domain?: string };
const errorText = (error: unknown) => error instanceof Error ? error.message : String(error);
async function jsonResponse(response: Response, label: string): Promise<Record<string, any>> {
  if (!response.ok) throw new Error(`${label} failed (${response.status})`);
  const body = await response.json() as Record<string, any>;
  if ((body.code !== undefined && body.code !== 0 && body.code !== "0")
    || (body.ret !== undefined && body.ret !== 0 && body.ret !== "0")
    || (body.errcode !== undefined && body.errcode !== 0 && body.errcode !== "0")) {
    throw new Error(`${label} failed: ${body.msg ?? body.message ?? body.errmsg ?? body.code ?? body.ret ?? body.errcode}`);
  }
  return body;
}
class BaseDelivery {
  protected readonly lifecycle = new AbortController();
  protected readonly streams: ImTextStreams;
  constructor(protected readonly fetchImpl: typeof fetch, private readonly isRunning: () => boolean, onError: (error: unknown) => void) {
    this.streams = new ImTextStreams(onError);
  }
  get active(): boolean { return !this.lifecycle.signal.aborted && this.isRunning(); }
  stop(): void { this.lifecycle.abort(); this.streams.stop(); }
}
export class TelegramDelivery extends BaseDelivery {
  constructor(private readonly config: Config, fetcher: typeof fetch, running: () => boolean, onError: (error: unknown) => void) { super(fetcher, running, onError); }
  async send(m: ImOutboundMessage) { await sendTelegramMessage(m, this.config.token!, this.fetchImpl, this.config.inlineKeyboards === true); }
  async stream(message: ImOutboundMessage, key: string, finished: boolean) {
    const base = { chat_id: message.chatId, ...(message.threadKey && /^\d+$/.test(message.threadKey) ? { message_thread_id: Number(message.threadKey) } : {}) };
    await this.streams.update(key, message.text, finished, {
      limit: 4000, assertCurrent: () => { checkMessageDelivery(); if (!this.active) throw Error('Telegram stopped'); },
      create: async text => { const result = await this.call('sendMessage', { ...base, text: finished ? markdownToTelegramHtml(text) : text, ...(finished ? { parse_mode: 'HTML' } : {}), ...(message.replyToMessageId ? { reply_parameters: { message_id: message.replyToMessageId, allow_sending_without_reply: true } } : {}) }); return String(result.result?.message_id ?? ''); },
      edit: async (id, text) => {
        try { await this.call('editMessageText', { chat_id: message.chatId, message_id: id, text: finished ? markdownToTelegramHtml(text) : text, ...(finished ? { parse_mode: 'HTML' } : {}) }); }
        catch (error) {
          if (/message is not modified/i.test(errorText(error))) return;
          if (!finished) throw error;
          await this.call('editMessageText', { chat_id: message.chatId, message_id: id, text });
        }
      }
    });
  }
  private async call(method: string, body: Record<string, unknown>) { const r = await this.fetchImpl(`https://api.telegram.org/bot${this.config.token}/${method}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal: this.lifecycle.signal }); const data = await jsonResponse(r, `Telegram ${method}`); if (data.ok === false) throw new Error(data.description ?? `Telegram ${method} failed`); return data; }

}
export class DiscordDelivery extends BaseDelivery {
  constructor(private readonly config: Config, fetcher: typeof fetch, running: () => boolean, onError: (error: unknown) => void) { super(fetcher, running, onError); }
  async send(m: ImOutboundMessage) { await sendDiscordMessage(m, this.config.token!, this.fetchImpl); }
  async stream(message: ImOutboundMessage, key: string, finished: boolean) {
    const route = `/channels/${encodeURIComponent(message.chatId)}/messages`;
    await this.streams.update(key, message.text, finished, {
      limit: 1900, assertCurrent: () => { checkMessageDelivery(); if (!this.active) throw Error('Discord stopped'); },
      create: async text => { const result = await this.rest(route, 'POST', { content: text, allowed_mentions: { parse: [] }, ...(message.replyToMessageId ? { message_reference: { message_id: message.replyToMessageId, fail_if_not_exists: false } } : {}) }); return String(result.id ?? ''); },
      edit: async (id, text) => { await this.rest(`${route}/${encodeURIComponent(id)}`, 'PATCH', { content: text, allowed_mentions: { parse: [] } }); }
    });
  }
  private async rest(path: string, method: string, body?: unknown) { const r = await this.fetchImpl(`https://discord.com/api/v10${path}`, { method, signal: this.lifecycle.signal, headers: { Authorization: `Bot ${this.config.token}`, "content-type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}) }); return jsonResponse(r, `Discord ${path}`); }
}
export class FeishuDelivery extends BaseDelivery {
  constructor(private readonly config: Config, fetcher: typeof fetch, running: () => boolean, onError: (error: unknown) => void, private readonly client: any) { super(fetcher, running, onError); }
  async send(m: ImOutboundMessage) { await sendFeishuMessage(m, this.client, this.fetchImpl, this.config.domain === 'lark' ? 'https://open.larksuite.com' : 'https://open.feishu.cn'); }
  async stream(message: ImOutboundMessage, key: string, finished: boolean) {
    const domain = this.config.domain === 'lark' ? 'https://open.larksuite.com' : 'https://open.feishu.cn';
    const content = (text: string) => JSON.stringify({ config: { wide_screen_mode: true }, elements: finished ? new FeishuMessageFormat().buildCardElements(text) : [{ tag: 'markdown', content: text }] });
    const check = (result: any) => { checkMessageDelivery(); if (result?.code && result.code !== 0) throw Error(`Feishu stream failed: ${result.msg ?? result.code}`); return result?.data ?? result; };
    await this.streams.update(key, message.text, finished, {
      limit: 20000, assertCurrent: () => { checkMessageDelivery(); if (!this.active) throw Error('Feishu stopped'); },
      create: async text => {
        const data = { msg_type: 'interactive', content: content(text) };
        if (message.replyToMessageId) {
          await authorizeMessageNetwork(`${domain}/open-apis/im/v1/messages/${encodeURIComponent(message.replyToMessageId)}/reply`);
          return String(check(await this.client.im.v1.message.reply({ path: { message_id: message.replyToMessageId }, data: { ...data, ...(message.threadKey ? { reply_in_thread: true } : {}) } }))?.message_id ?? '');
        }
        await authorizeMessageNetwork(`${domain}/open-apis/im/v1/messages`);
        return String(check(await this.client.im.v1.message.create({ params: { receive_id_type: message.chatId.startsWith('oc_') ? 'chat_id' : 'open_id' }, data: { ...data, receive_id: message.chatId } }))?.message_id ?? '');
      },
      edit: async (id, text) => {
        await authorizeMessageNetwork(`${domain}/open-apis/im/v1/messages/${encodeURIComponent(id)}`);
        check(await this.client.im.v1.message.patch({ path: { message_id: id }, data: { content: content(text) } }));
      }
    });
  }

}

function splitText(text: string, maxLength: number): string[] {
  const chunks: string[] = [];
  for (let offset = 0; offset < text.length; offset += maxLength) chunks.push(text.slice(offset, offset + maxLength));
  return chunks;
}
function chatId(message: ImOutboundMessage): string { return message.chatId || message.conversationId || ""; }
export class WeixinDelivery {
  constructor(private readonly baseUrl: string, private readonly headers: () => Record<string, string>,
    private readonly contextTokens: Map<string, string>,
    private readonly freshContextToken: (recipient: string, token: string) => Promise<string>,
    private readonly fetchImpl: typeof fetch) {}
  async send(m: ImOutboundMessage) {
    const recipient = chatId(m);
    // Prefer the connector's own token: it tracks the latest inbound message and any refresh.
    const contextToken = await this.freshContextToken(recipient, String(this.contextTokens.get(recipient) ?? m.metadata?.contextToken ?? ""));
    const text=[m.text,m.buttons?.map(row=>row.map(label=>`[${label}]`).join(" ")).join("\n")].filter(Boolean).join("\n\n");
    const chunks = text ? splitText(text, 4000) : [];
    for (const chunk of chunks) {
      const itemList = chunk ? [{ type: 1, text_item: { text: chunk } }] : [];
      const payload = { msg: { from_user_id: "", to_user_id: recipient, client_id: `memmate-${randomUUID().replace(/-/g, "").slice(0, 12)}`, message_type: 2, message_state: 2, ...(itemList.length ? { item_list: itemList } : {}), ...(contextToken ? { context_token: contextToken } : {}) }, base_info: { channel_version: "2.1.1" } };
      await jsonResponse(await this.fetchImpl(`${this.baseUrl}/ilink/bot/sendmessage`, { method: "POST", headers: this.headers(), body: JSON.stringify(payload) }), "WeChat send");
    }
    await sendWeixinMedia(m,contextToken,async(route,body)=>jsonResponse(await this.fetchImpl(`${this.baseUrl}/ilink/bot/${route}`,{method:'POST',headers:this.headers(),body:JSON.stringify(body)}),'WeChat media'),this.fetchImpl);
  }
}
