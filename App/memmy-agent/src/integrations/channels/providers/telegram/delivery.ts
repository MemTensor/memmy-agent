// Source: ClawForce-Desktop 13267488c9ec6a6180e180e350c0397c76a8e05d / App/shell/desktop/src/main/desktop-message-tool-transport.ts

import type { ImOutboundMessage } from "../../runtime/messages.js";
import path from "node:path";
import { StreamingDelivery } from "../../runtime/text-stream.js";
import {
  checkMessageDelivery,
  messageResponse,
  jsonResponse,
  validateMediaUrl,
} from "../../transport/network.js";
import { isRemoteMedia, mediaBlob, readMessageMedia } from "../../transport/media.js";
import { buttonText, textChunks } from "../../transport/text.js";
import { markdownToTelegramHtml } from "./format.js";

function extOf(item: NonNullable<ImOutboundMessage["media"]>[number]) {
  return path
    .extname(item.name || (isRemoteMedia(item.url) ? new URL(item.url).pathname : item.url))
    .toLowerCase();
}
export async function sendTelegramMessage(
  m: ImOutboundMessage,
  token: string,
  fetcher: typeof fetch,
  inlineKeyboards = false,
) {
  const endpoint = `https://api.telegram.org/bot${token}/`;
  const base = {
    chat_id: m.chatId,
    ...(m.threadKey && /^\d+$/.test(m.threadKey)
      ? {
          message_thread_id: Number(m.threadKey),
        }
      : {}),
    ...(m.replyToMessageId
      ? {
          reply_parameters: {
            message_id: m.replyToMessageId,
            allow_sending_without_reply: true,
          },
        }
      : {}),
  };
  for (const item of m.media ?? []) {
    const ext = extOf(item);
    const kind = /^\.(jpg|jpeg|png|gif|webp)$/.test(ext)
      ? "photo"
      : /^\.(mp4|avi|mov|mkv|webm|3gp)$/.test(ext)
        ? "video"
        : /^\.(ogg)$/.test(ext)
          ? "voice"
          : /^\.(mp3|m4a|wav|aac)$/.test(ext)
            ? "audio"
            : "document";
    const method = `send${kind[0]!.toUpperCase()}${kind.slice(1)}`;
    const body: Record<string, unknown> = {
      ...base,
      ...(kind === "video"
        ? {
            supports_streaming: true,
          }
        : {}),
    };
    let init: RequestInit;
    if (isRemoteMedia(item.url)) {
      await validateMediaUrl(item.url);
      init = {
        method: "POST",
        headers: {
          "content-type": "application/json",
        },
        body: JSON.stringify({
          ...body,
          [kind]: item.url,
        }),
      };
    } else {
      const media = await readMessageMedia(item, fetcher);
      const form = new FormData();
      for (const [k, v] of Object.entries(body))
        form.set(k, typeof v === "object" ? JSON.stringify(v) : String(v));
      form.set(kind, mediaBlob(media), media.name);
      init = {
        method: "POST",
        body: form,
      };
    }
    await messageResponse(await fetcher(endpoint + method, init), "Telegram attachment");
  }
  const keyboard =
    inlineKeyboards && m.buttons?.length
      ? {
          inline_keyboard: m.buttons.map((row) =>
            row.map((text) => ({
              text,
              callback_data: Buffer.from(text)
                .subarray(0, 64)
                .toString("utf8")
                .replace(/\uFFFD+$/g, ""),
            })),
          ),
        }
      : undefined;
  const text = [m.text, !keyboard ? buttonText(m.buttons) : ""].filter(Boolean).join("\n\n");
  const parts = textChunks(text, 4000);
  for (let i = 0; i < parts.length; i++) {
    const send = async (text: string, html = false) =>
      messageResponse(
        await fetcher(endpoint + "sendMessage", {
          method: "POST",
          headers: {
            "content-type": "application/json",
          },
          body: JSON.stringify({
            ...base,
            text,
            ...(html
              ? {
                  parse_mode: "HTML",
                }
              : {}),
            ...(i === parts.length - 1 && keyboard
              ? {
                  reply_markup: keyboard,
                }
              : {}),
          }),
        }),
        "Telegram message",
      );
    const html = markdownToTelegramHtml(parts[i]!);
    // Retry plain text only on a definite formatting rejection, never an uncertain network send.
    try {
      await send(html, true);
    } catch (error) {
      if (
        !/parse entities|unsupported start tag|can't find end|message is too long/i.test(
          String(error),
        )
      )
        throw error;
      checkMessageDelivery();
      await send(parts[i]!);
    }
  }
}

export class TelegramDelivery extends StreamingDelivery {
  constructor(
    private readonly config: { token?: string; inlineKeyboards?: boolean },
    fetcher: typeof fetch,
    running: () => boolean,
    onError: (error: unknown) => void,
  ) {
    super(fetcher, running, onError);
  }
  async send(m: ImOutboundMessage) {
    await sendTelegramMessage(
      m,
      this.config.token!,
      this.fetchImpl,
      this.config.inlineKeyboards === true,
    );
  }
  async stream(message: ImOutboundMessage, key: string, finished: boolean) {
    const base = {
      chat_id: message.chatId,
      ...(message.threadKey && /^\d+$/.test(message.threadKey)
        ? { message_thread_id: Number(message.threadKey) }
        : {}),
    };
    await this.streams.update(key, message.text, finished, {
      limit: 4000,
      assertCurrent: () => {
        checkMessageDelivery();
        if (!this.active) throw Error("Telegram stopped");
      },
      create: async (text) => {
        const result = await this.call("sendMessage", {
          ...base,
          text: finished ? markdownToTelegramHtml(text) : text,
          ...(finished ? { parse_mode: "HTML" } : {}),
          ...(message.replyToMessageId
            ? {
                reply_parameters: {
                  message_id: message.replyToMessageId,
                  allow_sending_without_reply: true,
                },
              }
            : {}),
        });
        return String(result.result?.message_id ?? "");
      },
      edit: async (id, text) => {
        try {
          await this.call("editMessageText", {
            chat_id: message.chatId,
            message_id: id,
            text: finished ? markdownToTelegramHtml(text) : text,
            ...(finished ? { parse_mode: "HTML" } : {}),
          });
        } catch (error) {
          if (
            /message is not modified/i.test(error instanceof Error ? error.message : String(error))
          )
            return;
          if (!finished) throw error;
          await this.call("editMessageText", { chat_id: message.chatId, message_id: id, text });
        }
      },
    });
  }
  private async call(method: string, body: Record<string, unknown>) {
    const r = await this.fetchImpl(`https://api.telegram.org/bot${this.config.token}/${method}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: this.lifecycle.signal,
    });
    const data = await jsonResponse(r, `Telegram ${method}`);
    if (data.ok === false) throw new Error(data.description ?? `Telegram ${method} failed`);
    return data;
  }
}
