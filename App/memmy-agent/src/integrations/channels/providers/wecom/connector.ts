// Source: ClawForce-Desktop 13267488c9ec6a6180e180e350c0397c76a8e05d / App/shell/desktop/src/main/wecom-connector.ts
import { createDecipheriv, createHash, randomUUID } from "node:crypto";
import WebSocket, { type RawData } from "ws";
import type { ChannelStatus } from "@memmy/local-api-contracts";
import type { ImAttachment, ImInboundMessage, ImOutboundMessage } from "../../runtime/messages.js";
import type { WecomReplyStore, StoredWecomReply } from "./reply-store.js";
import { mediaDataUrl, remoteInboundMedia } from "../../transport/inbound-media.js";
import { authorizeMessageNetwork, checkMessageDelivery } from "../../transport/network.js";
import { readMessageMedia } from "../../transport/media.js";
import { ImTextStreams } from "../../runtime/text-stream.js";

export const WECOM_WEBSOCKET_URL = "wss://openws.work.weixin.qq.com";
type Frame = { cmd?: string; headers?: { req_id?: string }; body?: Record<string, any>; errcode?: number; errmsg?: string };
type Pending = { socket: WebSocket; resolve(frame: Frame): void; reject(error: Error): void; timer: NodeJS.Timeout };
export type WecomReplyReady = { requestId: string } | { turnKey: string };
type ReplyReceipt = { acknowledged?: () => void; lateRejection?: (code: number) => void; resume?: WecomReplyReady };
type TimedOutReply = ReplyReceipt & { at: number };
class WecomApiError extends Error {
  constructor(readonly code: number | undefined) {
    super(`WeCom request failed (${code ?? "unknown"}).`);
  }
}
class WecomFinalReplyRejectedError extends WecomApiError {}
class WecomReplyBlockedError extends Error {}
/** A missing ACK does not establish whether the server accepted the message. */
class WecomDeliveryUnknownError extends Error { readonly deliveryUnknown = true; }
/** The receipt could not be saved, so the frame has not been written to the socket. */
export class WecomReplyWriteError extends Error {
  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
  }
}
export type WecomInboundHandoff = { isCurrent(): boolean; commit(): void };
type Inbound = (message: ImInboundMessage, resolveMedia: (() => Promise<ImAttachment[]>) | undefined, handoff: WecomInboundHandoff) => Promise<void>;
type InboundBatch = {
  message: ImInboundMessage;
  files: WecomFile[];
  messageKeys: string[];
  at: number;
  timer: NodeJS.Timeout;
  flush(): void;
};
type ReplyContext = { reqId: string; at: number };
type FinalDelivery = "delivered" | "unknown";
type StreamChunk = { id: string; at: number; closed: boolean; text?: string; final?: FinalDelivery | "expired" };
type Reply = {
  callback?: ReplyContext;
  lastUsedAt?: number;
  chunks: StreamChunk[];
  textRejection?: WecomFinalReplyRejectedError;
  parts: Map<string, FinalDelivery | WecomFinalReplyRejectedError>;
  partsInFlight: Map<string, Promise<void>>;
};
type Attachment = NonNullable<ImOutboundMessage["media"]>[number];
type SendOptions = ReplyReceipt & { attachmentSocket?: WebSocket; beforeWrite?: () => void };
export type WecomSendHooks = { beforeWrite(usesCallback: boolean): void; lateInvalidCallback(): void };
export type WecomStreamReplies = Map<string, Reply>;
const REPLY_CONTEXT_TTL_MS = 24 * 3600_000;
const INBOUND_DEDUPE_TTL_MS = 5 * 60_000;
const INBOUND_DEDUPE_LIMIT = 1000;
// shortcut: Separate callbacks have no verified send-group ID. Coalesce nearby
// media/caption callbacks for one sender, with a fixed deadline and at most one caption.
const INBOUND_BATCH_WINDOW_MS = 300;
const WECOM_DUPLICATE_REPLY = 846606;
const WECOM_STREAM_EXPIRED = 846608;
export function isWecomInvalidCallback(error: unknown): boolean {
  return error instanceof WecomApiError && isInvalidCallbackCode(error.code);
}
const isInvalidCallbackCode = (code: number | undefined) => code === 846604 || code === 846605;
export type WecomConnectorOptions = {
  /** Test/embedding transport injection; production always uses the official endpoint. */
  createWebSocket?: () => WebSocket;
  onStatus?: (status: ChannelStatus, error?: string) => void;
  onStreamError?: (error: unknown) => void;
  onReplyReady?: (target: WecomReplyReady) => void;
  replyStore?: Pick<WecomReplyStore, "loadWecomReply" | "saveWecomReply">;
};

/** Official aibot WS protocol (developer.work.weixin.qq.com/document/path/101463,
 * reviewed 2026-11-05). No vendor update or global OpenClaw installer is needed.
 */
export class WecomConnector {
  private socket?: WebSocket;
  private readonly timedOutReplies = new Map<string, TimedOutReply>();
  private active = false;
  private stopped = false;
  private displaced = false;
  private reconnect?: NodeJS.Timeout;
  private heartbeat?: NodeJS.Timeout;
  private attempts = 0;
  private readonly pending = new Map<string, Pending>();
  private readonly replyCommands = new Map<string, Promise<Frame>>();
  private readonly callbacks = new Map<string, { reqId: string; at: number; chatType: number }>();
  private readonly lifecycle = new AbortController();
  private readonly streams: ImTextStreams;

  constructor(private readonly config: { botId: string; botSecret: string }, private readonly inbound: Inbound,
    private readonly fetcher: typeof fetch, private readonly options: WecomConnectorOptions = {},
    private readonly streamReplies: WecomStreamReplies = new Map(),
    private readonly inboundReceipts = new Map<string, number>()) {
    this.streams = new ImTextStreams(error => {
      if (this.active && !(error instanceof WecomDeliveryUnknownError) &&
          !(error instanceof WecomReplyBlockedError) && !(error instanceof WecomFinalReplyRejectedError)) {
        // A failed stream update does not change the health of the shared socket.
        this.options.onStreamError?.(error);
      }
    });
  }
  get running(): boolean { return this.active; }
  async start(): Promise<void> {
    if (this.stopped) throw Error("The WeCom connection was canceled.");
    await this.open();
  }
  async stop(): Promise<void> {
    this.stopped = true; this.active = false; this.lifecycle.abort();
    if (this.reconnect) clearTimeout(this.reconnect); this.reconnect = undefined;
    this.clearHeartbeat(); this.streams.stop(); this.callbacks.clear();
    const socket = this.socket; this.socket = undefined; this.timedOutReplies.clear();
    this.rejectPending(socket, new WecomDeliveryUnknownError("The WeCom connection has stopped. Message delivery may be unconfirmed."));
    socket?.terminate();
  }
  async send(message: ImOutboundMessage, hooks?: WecomSendHooks): Promise<void> {
    const callback = message.wecomProactive ? null : hooks ? this.replyContext(message) ?? null : undefined;
    const beforeWrite = hooks ? () => hooks.beforeWrite(Boolean(callback)) : undefined;
    const lateRejection = hooks && callback ? (code: number) => {
      if (isInvalidCallbackCode(code)) hooks.lateInvalidCallback();
    } : undefined;
    const send = async (attachmentSocket?: WebSocket) => {
      for (const chunk of splitBytes(message.text, 20_000)) {
        await this.sendBody(message, { msgtype: "markdown", markdown: { content: chunk } }, { callback, attachmentSocket, beforeWrite, lateRejection });
      }
      if (!attachmentSocket) return;
      for (const item of message.media ?? []) {
        const body = await this.uploadAttachment(item, attachmentSocket);
        await this.sendBody(message, body, { callback, attachmentSocket });
      }
    };
    if (message.media?.length) await this.withAttachmentTransfer(send);
    else await send();
  }
  private async withAttachmentTransfer(send: (socket: WebSocket) => Promise<void>): Promise<void> {
    const socket = this.socket;
    if (!this.active || !socket) throw Error("WeCom is not connected.");
    await send(socket);
  }
  private async uploadAttachment(item: Attachment, attachmentSocket: WebSocket): Promise<Record<string, unknown>> {
    checkMessageDelivery();
    const file = await readMessageMedia(item, this.fetcher);
    const type = /\.(png|jpe?g|gif)$/i.test(file.name) && file.data.length <= 10 * 1024 * 1024 ? "image"
      : /\.amr$/i.test(file.name) && file.data.length <= 2 * 1024 * 1024 ? "voice"
      : /\.mp4$/i.test(file.name) && file.data.length <= 10 * 1024 * 1024 ? "video" : "file";
    if (file.data.length < 5 || file.data.length > 20 * 1024 * 1024) throw Error("WeCom attachments must be between 5 bytes and 20 MB.");
    const size = 512 * 1024;
    const init = await this.command("aibot_upload_media_init", { type, filename: truncateBytes(file.name, 250), total_size: file.data.length,
      total_chunks: Math.ceil(file.data.length / size), md5: createHash("md5").update(file.data).digest("hex") }, { attachmentSocket });
    const id = init.body?.upload_id;
    if (!id) throw Error("WeCom did not return an attachment upload ID.");
    for (let offset = 0, index = 0; offset < file.data.length; offset += size, index++) {
      await this.command("aibot_upload_media_chunk", { upload_id: id, chunk_index: index, base64_data: file.data.subarray(offset, offset + size).toString("base64") }, { attachmentSocket });
    }
    const result = await this.command("aibot_upload_media_finish", { upload_id: id }, { attachmentSocket });
    const mediaId = result.body?.media_id;
    if (!mediaId) throw Error("WeCom did not return an attachment media ID.");
    return { msgtype: type, [type]: { media_id: mediaId } };
  }
  async stream(message: ImOutboundMessage, key: string, finished: boolean): Promise<void> {
    const replyKey = JSON.stringify([message.chatId, key]);
    let reply = this.streamReplies.get(replyKey);
    if (!reply) {
      const saved = this.options.replyStore?.loadWecomReply(key);
      if (saved) {
        if (saved.botId !== this.config.botId || saved.chatId !== message.chatId) throw Error("WeCom reply belongs to a different recipient.");
        reply = { ...saved, textRejection: saved.textRejection === undefined ? undefined : new WecomFinalReplyRejectedError(saved.textRejection),
          parts: new Map(Object.entries(saved.parts).map(([part, status]) => [part, typeof status === "number" ? new WecomFinalReplyRejectedError(status) : status])),
          partsInFlight: new Map() };
        this.streamReplies.set(replyKey, reply);
      }
    }
    const callback = reply ? reply.callback : this.replyContext(message);
    if (!callback && !finished) return;
    const now = Date.now();
    if (!reply) {
      for (const [previousKey, previous] of this.streamReplies) {
        if (previous.lastUsedAt === undefined || now - previous.lastUsedAt <= REPLY_CONTEXT_TTL_MS) continue;
        this.streams.discard(previousKey);
        const hasFinalState = previous.textRejection || previous.parts.size || previous.partsInFlight.size ||
          previous.chunks.some(chunk => chunk.final !== undefined);
        if (!hasFinalState) {
          this.streamReplies.delete(previousKey);
          continue;
        }
        // Later snapshots can still retry this turn. Keep receipts, but drop cached partial text.
        for (const chunk of previous.chunks) chunk.text = undefined;
        previous.lastUsedAt = undefined;
      }
      reply = { callback, lastUsedAt: now, chunks: [], parts: new Map(), partsInFlight: new Map() };
      this.streamReplies.set(replyKey, reply);
    }
    // A fresh proactive send can outlive its original callback.
    reply.lastUsedAt = now;
    const currentReply = reply;
    const { chunks } = currentReply;
    if (callback) {
      await this.streams.update(replyKey, message.text, finished, {
        limit: 5000,
        assertCurrent: () => { checkMessageDelivery(); if (!this.active) throw Error("The WeCom connection has stopped."); },
        create: async (text, index) => {
          const chunk = chunks[index] ??= { id: randomUUID(), at: Date.now(), closed: false };
          await this.updateStream(message, currentReply, callback, chunk, text, finished, key);
          return chunk.id;
        },
        edit: async (_id, text, index) => this.updateStream(message, currentReply, callback, chunks[index]!, text, finished, key)
      });
    } else {
      for (const [index, text] of splitBytes(message.text, 20_000).entries()) {
        await this.sendReplyText(message, reply, "text:" + index, text, key);
      }
    }
    if (!finished) return;
    if (reply.textRejection) throw reply.textRejection;
    const pendingAttachments = (message.media ?? []).map((item, index) => ({
      item, key: createHash("sha256").update(JSON.stringify([index, item.url, item.name, item.type])).digest("hex")
    })).filter(part => !currentReply.parts.has(part.key));
    if (pendingAttachments.length) {
      await this.withAttachmentTransfer(async attachmentSocket => {
        for (const { item, key: part } of pendingAttachments) {
          await this.sendReplyAttachment(message, currentReply, part, item, attachmentSocket, key);
        }
      });
    }
    if (reply.textRejection) throw reply.textRejection;
    const parts = [...reply.parts.values()];
    if (chunks.some(chunk => chunk.final === "unknown") || parts.includes("unknown")) {
      throw new WecomDeliveryUnknownError("WeCom final reply delivery is unconfirmed.");
    }
    const rejectedPart = parts.find(part => part instanceof WecomFinalReplyRejectedError);
    if (rejectedPart) throw rejectedPart;
  }

  private saveReply(turnKey: string, chatId: string, reply: Reply, beforeWrite = false): void {
    if (!this.options.replyStore) return;
    try {
      const saved: StoredWecomReply = {
        botId: this.config.botId, chatId, callback: reply.callback,
        chunks: reply.chunks.map(({ id, at, closed, final }) => ({ id, at, closed, final })),
        textRejection: reply.textRejection?.code,
        parts: Object.fromEntries([...reply.parts].map(([key, value]) => [key, typeof value === "string" ? value : value.code!]))
      };
      this.options.replyStore.saveWecomReply(turnKey, saved);
    } catch (error) {
      this.options.onStreamError?.(error);
      if (beforeWrite) throw new WecomReplyWriteError(error);
    }
  }

  private recordPartWrite(message: ImOutboundMessage, reply: Reply, part: string, turnKey: string): void {
    if (reply.textRejection) throw reply.textRejection;
    reply.parts.set(part, "unknown");
    try { this.saveReply(turnKey, message.chatId, reply, true); }
    catch (error) { reply.parts.delete(part); throw error; }
  }
  private async sendReplyText(message: ImOutboundMessage, reply: Reply, key: string, text: string, turnKey: string) {
    if (reply.textRejection) throw reply.textRejection;
    const inFlight = reply.partsInFlight.get(key);
    if (inFlight) return inFlight;
    if (reply.parts.has(key)) return;

    const rejectText = (code: number | undefined) => {
      if (code !== undefined && code !== WECOM_DUPLICATE_REPLY) {
        reply.parts.delete(key);
        const rejection = reply.textRejection ??= new WecomFinalReplyRejectedError(code);
        this.saveReply(turnKey, message.chatId, reply);
        return rejection;
      }
    };
    const send = this.sendBody(message, { msgtype: "markdown", markdown: { content: text } }, {
      callback: null,
      beforeWrite: () => this.recordPartWrite(message, reply, key, turnKey),
      acknowledged: () => {
        reply.parts.set(key, "delivered");
        this.saveReply(turnKey, message.chatId, reply);
      },
      lateRejection: rejectText,
      resume: { turnKey }
    }).catch(error => {
      if (error instanceof WecomFinalReplyRejectedError) throw error;
      if (error instanceof WecomApiError) {
        const rejection = rejectText(error.code);
        if (rejection) throw rejection;
      } else if (!(error instanceof WecomDeliveryUnknownError) || !this.active) throw error;
    });
    reply.partsInFlight.set(key, send);
    try {
      await send;
    } finally {
      reply.partsInFlight.delete(key);
    }
  }
  private async sendReplyAttachment(message: ImOutboundMessage, reply: Reply, key: string, item: Attachment, socket: WebSocket, turnKey: string) {
    const inFlight = reply.partsInFlight.get(key);
    if (inFlight) return inFlight;
    if (reply.parts.has(key)) return;

    const send = this.uploadAttachment(item, socket).then(async body => {
      const callback = reply.callback && Date.now() - reply.callback.at <= REPLY_CONTEXT_TTL_MS ? reply.callback : null;
      const originalRequestId = reply.callback?.reqId ?? message.metadata?.wecomReqId;
      const rejectAttachment = (code: number | undefined) => {
        // A duplicate-reply error does not identify which attachment was accepted.
        if (code !== undefined && code !== WECOM_DUPLICATE_REPLY) {
          reply.parts.set(key, new WecomFinalReplyRejectedError(code));
          this.saveReply(turnKey, message.chatId, reply);
        }
      };
      try {
        await this.sendBody(message, body, {
          callback,
          attachmentSocket: socket,
          beforeWrite: () => this.recordPartWrite(message, reply, key, turnKey),
          acknowledged: () => {
            reply.parts.set(key, "delivered");
            this.saveReply(turnKey, message.chatId, reply);
          },
          lateRejection: rejectAttachment,
          resume: !callback && typeof originalRequestId === "string" ? { requestId: originalRequestId } : undefined
        });
      } catch (error) {
        if (error instanceof WecomFinalReplyRejectedError) throw error;
        if (error instanceof WecomApiError) rejectAttachment(error.code);
        else if (!(error instanceof WecomDeliveryUnknownError) || !this.active || callback) throw error;
      }
    });
    reply.partsInFlight.set(key, send);
    try {
      await send;
    } finally {
      reply.partsInFlight.delete(key);
    }
  }
  private async updateStream(message: ImOutboundMessage, reply: Reply, callback: ReplyContext, chunk: StreamChunk, text: string, finished: boolean, turnKey: string) {
    if (reply.textRejection) throw reply.textRejection;
    if (chunk.final && chunk.final !== "expired") return;
    if (!finished && chunk.text === text) return;
    const closeStream = finished || Date.now() - chunk.at >= 9 * 60_000;
    const beforeWrite = () => {
      if (reply.textRejection) throw reply.textRejection;
      if (!finished && !closeStream && chunk.text !== undefined) return;
      const previous = chunk.final;
      if (finished) chunk.final = "unknown";
      try { this.saveReply(turnKey, message.chatId, reply, true); }
      catch (error) { chunk.final = previous; throw error; }
    };
    const acknowledged = () => {
      chunk.closed = closeStream;
      chunk.text = closeStream ? undefined : text;
      if (finished) chunk.final = "delivered";
      if (closeStream) this.saveReply(turnKey, message.chatId, reply);
    };
    const rejectFinal = (code: number | undefined) => {
      if (code === undefined || code === WECOM_DUPLICATE_REPLY) {
        chunk.final = "unknown";
        this.saveReply(turnKey, message.chatId, reply);
        return new WecomDeliveryUnknownError("WeCom final reply delivery is unconfirmed.");
      }
      chunk.final = undefined;
      const rejection = reply.textRejection ??= new WecomFinalReplyRejectedError(code);
      this.saveReply(turnKey, message.chatId, reply);
      return rejection;
    };
    const rejectStream = (code: number | undefined) => {
      if (!finished) return;
      if (code === WECOM_STREAM_EXPIRED) {
        chunk.final = "expired";
        this.saveReply(turnKey, message.chatId, reply);
      }
      else return rejectFinal(code);
    };
    try {
      const callbackExpired = Date.now() - callback.at > REPLY_CONTEXT_TTL_MS;
      if (!chunk.closed && !callbackExpired && chunk.final !== "expired") {
        try {
          await this.command("aibot_respond_msg", { msgtype: "stream", stream: { id: chunk.id, content: text, finish: closeStream } }, { reqId: callback.reqId, acknowledged, lateRejection: rejectStream, beforeWrite });
          return;
        } catch (error) {
          if (error instanceof WecomFinalReplyRejectedError) throw error;
          if (!finished || !(error instanceof WecomApiError)) throw error;
          const rejection = rejectStream(error.code);
          if (rejection) throw rejection;
        }
      }
      if (!finished) return;
      const proactive = chunk.final === "expired" || callbackExpired;
      try {
        await this.sendBody(message, { msgtype: "markdown", markdown: { content: text } }, {
          callback: proactive ? null : callback,
          acknowledged,
          lateRejection: rejectFinal,
          beforeWrite,
          resume: proactive ? { turnKey } : undefined
        });
      } catch (error) {
        if (error instanceof WecomFinalReplyRejectedError) throw error;
        if (error instanceof WecomApiError) throw rejectFinal(error.code);
        throw error;
      }
    } catch (error) {
      if (!finished || !(error instanceof WecomDeliveryUnknownError)) throw error;
      chunk.final ??= "unknown";
      if (!this.active || this.timedOutReplies.has(callback.reqId)) throw error;
    }
  }
  private replyContext(message: ImOutboundMessage) {
    const context = this.callbacks.get(message.chatId);
    const requestedId = typeof message.metadata?.wecomReqId === "string" ? message.metadata.wecomReqId : undefined;
    const at = Number(message.metadata?.wecomCallbackAt ?? context?.at);
    const reqId = requestedId ?? context?.reqId;
    if (!reqId || !Number.isFinite(at) || Date.now() - at > REPLY_CONTEXT_TTL_MS) return undefined;
    return { reqId, at };
  }
  private async sendBody(message: ImOutboundMessage, body: Record<string, unknown>,
    { callback = this.replyContext(message), ...options }: SendOptions & { callback?: ReplyContext | null } = {}) {
    if (callback) await this.command("aibot_respond_msg", body, { ...options, reqId: callback.reqId });
    else await this.command("aibot_send_msg", { ...body, chatid: message.chatId,
      chat_type: message.metadata?.chatType === "group" || this.callbacks.get(message.chatId)?.chatType === 2 ? 2 : 1 }, options);
  }
  private async open(): Promise<void> {
    if (this.stopped || this.displaced) throw Error("The WeCom connection has stopped.");
    const socket = this.socket = this.options.createWebSocket?.() ?? new WebSocket(WECOM_WEBSOCKET_URL, { maxPayload: 1024 * 1024 });
    // Unfinished downloads belong to this socket. Replays can be admitted by its replacement.
    const inboundInFlight = new Set<string>();
    const inboundBatches = new Map<string, InboundBatch>();
    await new Promise<void>((resolve, reject) => {
      let authenticated = false;
      const timer = setTimeout(() => { reject(Error("WeCom connection timed out. Check the network or bot credentials.")); socket.terminate(); }, 20_000);
      timer.unref?.();
      socket.on("error", () => { if (!authenticated) reject(Error("The WeCom persistent connection failed. Check the network.")); });
      socket.on("open", () => {
        if (this.socket !== socket || this.stopped) { socket.terminate(); return; }
        void this.request(socket, "aibot_subscribe", { bot_id: this.config.botId, secret: this.config.botSecret }).then(() => {
          if (this.socket !== socket || this.stopped) return;
          clearTimeout(timer); authenticated = true; this.active = true; this.attempts = 0;
          this.options.onStatus?.("connected"); this.beginHeartbeat(socket); resolve();
        }).catch(error => {
          clearTimeout(timer);
          if (error instanceof WecomApiError) {
            this.displaced = true;
            const message = "WeCom bot authentication failed. Check Bot ID and Secret.";
            this.options.onStatus?.("error", message);
          }
          reject(Error(error instanceof WecomApiError ? "WeCom bot authentication failed. Check Bot ID and Secret." : "The WeCom connection did not complete. Check the network.")); socket.terminate();
        });
      });
      socket.on("message", (raw: RawData) => this.receive(socket, raw, inboundInFlight, inboundBatches));
      socket.on("close", () => {
        for (const batch of inboundBatches.values()) clearTimeout(batch.timer);
        inboundBatches.clear();
        clearTimeout(timer); this.rejectPending(socket, new WecomDeliveryUnknownError("The WeCom connection was interrupted. Message delivery may be unconfirmed."));
        if (this.socket !== socket) return;
        this.timedOutReplies.clear();
        this.active = false; this.clearHeartbeat();
        if (!authenticated) reject(Error("WeCom disconnected before authentication completed."));
        else this.scheduleReconnect();
      });
    });
  }
  private receive(socket: WebSocket, raw: RawData, inboundInFlight: Set<string>, inboundBatches: Map<string, InboundBatch>): void {
    if (this.socket !== socket || this.stopped) return;
    let frame: Frame;
    try { frame = JSON.parse(raw.toString()); } catch { return; }
    if (!frame || typeof frame !== "object") return;
    const reqId = frame.headers?.req_id;
    if (!frame.cmd && reqId) {
      const code = typeof frame.errcode === "number" ? frame.errcode : undefined;
      const pending = this.pending.get(reqId);
      if (pending?.socket === socket) {
        clearTimeout(pending.timer); this.pending.delete(reqId);
        if (code !== 0) pending.reject(new WecomApiError(code));
        else pending.resolve(frame);
      } else {
        const timedOut = this.timedOutReplies.get(reqId);
        if (timedOut && code !== undefined) {
          this.timedOutReplies.delete(reqId);
          if (code === 0) timedOut.acknowledged?.();
          else timedOut.lateRejection?.(code);
          this.options.onReplyReady?.(timedOut.resume ?? { requestId: reqId });
        }
      }
      return;
    }
    const body = frame.body;
    if (!body) return;
    if (frame.cmd === "aibot_event_callback" && body.event?.eventtype === "disconnected_event") {
      this.displaced = true; this.active = false; this.clearHeartbeat();
      if (this.reconnect) clearTimeout(this.reconnect); this.reconnect = undefined;
      const message = "This WeCom bot is connected from another device. Verify where it should be used, then reconnect manually.";
      this.options.onStatus?.("error", message);
      socket.close(); return;
    }
    if (frame.cmd !== "aibot_msg_callback" || !reqId || !body.from?.userid || !body.msgid) return;
    const chatType = body.chattype === "group" ? 2 : 1;
    const chatId = String(chatType === 2 ? body.chatid ?? "" : body.from.userid);
    if (!chatId) return;
    const isCurrent = () => socket === this.socket && socket.readyState === WebSocket.OPEN && !this.stopped && !this.displaced;
    if (!isCurrent()) return;
    const messageId = String(body.msgid);
    const messageKey = JSON.stringify([this.config.botId, chatId, messageId]);
    const at = Date.now();
    const acceptedAt = this.inboundReceipts.get(messageKey);
    if (inboundInFlight.has(messageKey) || (acceptedAt !== undefined && at - acceptedAt < INBOUND_DEDUPE_TTL_MS)) return;

    this.callbacks.delete(chatId); this.callbacks.set(chatId, { reqId, at, chatType });
    while (this.callbacks.size > 1000) this.callbacks.delete(this.callbacks.keys().next().value!);
    const { text, files } = inboundContent(body);
    if (!text && !files.length) return;
    inboundInFlight.add(messageKey);
    const message: ImInboundMessage = { provider: "wecom", runtimeChannel: "wecom", chatId, senderId: String(body.from.userid),
      text, messageId, timestamp: new Date(at).toISOString(),
      metadata: { chatType: chatType === 2 ? "group" : "single", botId: this.config.botId, wecomReqId: reqId, wecomCallbackAt: at } };
    const batchKey = JSON.stringify([chatType, chatId, message.senderId]);
    const previous = inboundBatches.get(batchKey);
    if (previous) {
      if (at - previous.at < INBOUND_BATCH_WINDOW_MS && !(text && previous.message.text)
        && (files.length || previous.files.length)) {
        previous.message.text ||= text;
        previous.files.push(...files);
        previous.messageKeys.push(messageKey);
        return;
      }
      previous.flush();
    }
    const flush = () => {
      clearTimeout(batch.timer);
      inboundBatches.delete(batchKey);
      if (!isCurrent()) {
        for (const key of batch.messageKeys) inboundInFlight.delete(key);
        return;
      }
      this.deliverInbound(batch, isCurrent, inboundInFlight);
    };
    const batch: InboundBatch = { message, files, messageKeys: [messageKey], at,
      timer: setTimeout(flush, INBOUND_BATCH_WINDOW_MS), flush };
    batch.timer.unref?.();
    inboundBatches.set(batchKey, batch);
  }
  private deliverInbound(batch: InboundBatch, isCurrent: () => boolean, inboundInFlight: Set<string>): void {
    void this.inbound(batch.message,
    batch.files.length ? () => Promise.all(batch.files.map(file => this.download(file))) : undefined, {
      isCurrent,
      commit: () => {
        for (const key of batch.messageKeys) {
          this.inboundReceipts.delete(key);
          this.inboundReceipts.set(key, Date.now());
        }
        while (this.inboundReceipts.size > INBOUND_DEDUPE_LIMIT) this.inboundReceipts.delete(this.inboundReceipts.keys().next().value!);
      }
    }).catch(() => {
      if (isCurrent()) this.options.onStatus?.("error", "WeCom message processing failed. Send the message again.");
    }).finally(() => { for (const key of batch.messageKeys) inboundInFlight.delete(key); });
  }
  private async download(file: WecomFile): Promise<ImAttachment> {
    const encrypted = await remoteInboundMedia({ url: file.url, name: file.name, type: "application/octet-stream" }, this.fetcher);
    const data = Buffer.from(encrypted.url.slice(encrypted.url.indexOf(",") + 1), "base64");
    const key = Buffer.from(file.aeskey, "base64");
    if (key.length !== 32 || !data.length || data.length % 16) throw Error("Invalid WeCom attachment encryption information.");
    const decipher = createDecipheriv("aes-256-cbc", key, key.subarray(0, 16)); decipher.setAutoPadding(false);
    const padded = Buffer.concat([decipher.update(data), decipher.final()]);
    const pad = padded[padded.length - 1]!;
    if (pad < 1 || pad > 32 || pad > padded.length || !padded.subarray(-pad).every(byte => byte === pad)) throw Error("WeCom attachment verification failed.");
    return mediaDataUrl(padded.subarray(0, padded.length - pad), file.type, file.name);
  }
  private async command(cmd: string, body: Record<string, unknown>,
    { reqId, attachmentSocket, ...options }: SendOptions & { reqId?: string } = {}) {
    checkMessageDelivery();
    await authorizeMessageNetwork(WECOM_WEBSOCKET_URL);
    const send = async () => {
      checkMessageDelivery();
      const socket = this.socket;
      if (!this.active || !socket) throw Error("WeCom is not connected.");
      if (attachmentSocket && attachmentSocket !== socket) throw Error("The WeCom attachment connection changed.");
      const result = await this.request(socket, cmd, body, reqId, options);
      options.acknowledged?.();
      checkMessageDelivery();
      return result;
    };
    return reqId ? this.serializeReply(reqId, send) : send();
  }
  private async serializeReply(reqId: string, send: () => Promise<Frame>): Promise<Frame> {
    // The protocol correlates all replies to one callback with the same req_id.
    // Keep concurrent tool/stream replies ordered rather than racing their ACKs.
    const previous = this.replyCommands.get(reqId);
    const current = (previous ? previous.catch(() => undefined) : Promise.resolve()).then(send);
    this.replyCommands.set(reqId, current);
    try { return await current; }
    finally { if (this.replyCommands.get(reqId) === current) this.replyCommands.delete(reqId); }
  }
  private request(socket: WebSocket, cmd: string, body: Record<string, unknown>, requestId: string = randomUUID(),
    { beforeWrite, ...receipt }: Omit<SendOptions, "attachmentSocket"> = {}): Promise<Frame> {
    if (this.stopped || this.socket !== socket || socket.readyState !== WebSocket.OPEN) return Promise.reject(Error("The WeCom connection is unavailable."));
    if (this.timedOutReplies.has(requestId)) {
      return Promise.reject(new WecomReplyBlockedError("A previous WeCom reply is still awaiting its receipt."));
    }
    // Callback req_id is intentionally reused for successive replies; serialize callers upstream.
    if (this.pending.has(requestId)) return Promise.reject(Error("WeCom is still sending the previous reply. Try again shortly."));
    return new Promise<Frame>((resolve, reject) => {
      beforeWrite?.();
      const failUnconfirmed = (message: string) => {
        if (this.pending.get(requestId)?.timer !== timer) return;
        clearTimeout(timer);
        this.pending.delete(requestId);
        reject(new WecomDeliveryUnknownError(message));
        // Keep callback IDs reserved and retain receipts for proactive sends recorded before writing.
        if ((cmd === "aibot_respond_msg" || beforeWrite) && this.socket === socket) {
          const at = Date.now();
          for (const [id, reply] of this.timedOutReplies) {
            if (at - reply.at > REPLY_CONTEXT_TTL_MS) this.timedOutReplies.delete(id);
          }
          this.timedOutReplies.set(requestId, { at, ...receipt });
        }
      };
      const timer = setTimeout(() => failUnconfirmed("WeCom did not acknowledge the message. Delivery is unconfirmed."), 15_000);
      timer.unref?.();
      this.pending.set(requestId, { socket, resolve, reject, timer });
      socket.send(JSON.stringify({ cmd, headers: { req_id: requestId }, body }), error => {
        if (error) failUnconfirmed("WeCom sending failed. Delivery is unconfirmed.");
      });
    });
  }
  private beginHeartbeat(socket: WebSocket): void {
    this.clearHeartbeat();
    this.heartbeat = setInterval(() => {
      void this.request(socket, "ping", {}).catch(() => {
        if (this.socket === socket && !this.stopped) socket.terminate();
      });
    }, 30_000); this.heartbeat.unref?.();
  }
  private clearHeartbeat(): void { if (this.heartbeat) clearInterval(this.heartbeat); this.heartbeat = undefined; }
  private rejectPending(socket: WebSocket | undefined, error: Error): void {
    for (const [id, pending] of this.pending) if (!socket || pending.socket === socket) { clearTimeout(pending.timer); this.pending.delete(id); pending.reject(error); }
  }
  private scheduleReconnect(): void {
    if (this.stopped || this.displaced || this.reconnect) return;
    this.options.onStatus?.("restarting", "The WeCom connection was interrupted. Reconnecting.");
    this.reconnect = setTimeout(() => {
      this.reconnect = undefined;
      void this.open().catch(() => { if (!this.displaced) this.scheduleReconnect(); });
    }, Math.min(30_000, 1000 * 2 ** Math.min(this.attempts++, 5))); this.reconnect.unref?.();
  }
}

type WecomFile = { url: string; aeskey: string; type: string; name: string };
function inboundContent(body: Record<string, any>): { text: string; files: WecomFile[] } {
  const parts: string[] = []; const files: WecomFile[] = [];
  const append = (item: Record<string, any>) => {
    if (item.msgtype === "text") { if (item.text?.content) parts.push(String(item.text.content)); return; }
    if (item.msgtype === "voice" && item.voice?.content) { parts.push(String(item.voice.content)); return; }
    for (const [kind, type, name] of [["image", "image/jpeg", "image.jpg"], ["file", "application/octet-stream", "attachment"], ["video", "video/mp4", "video.mp4"]] as const) {
      const media = item[kind];
      if (media?.url && media?.aeskey) files.push({ url: String(media.url), aeskey: String(media.aeskey), type, name: String(media.name ?? media.file_name ?? name) });
    }
  };
  if (body.msgtype === "mixed") for (const item of body.mixed?.msg_item ?? []) append(item);
  else append(body);
  return { text: parts.join("\n"), files };
}
function splitBytes(text: string, max: number): string[] {
  const chunks: string[] = []; let chunk = "", bytes = 0;
  for (const char of text) { const size = Buffer.byteLength(char); if (bytes + size > max) { chunks.push(chunk); chunk = ""; bytes = 0; } chunk += char; bytes += size; }
  if (chunk) chunks.push(chunk); return chunks;
}
function truncateBytes(text: string, max: number): string { return splitBytes(text, max)[0] ?? "attachment"; }
