// Source: ClawForce-Desktop 13267488c9ec6a6180e180e350c0397c76a8e05d / App/shell/desktop/src/main/desktop-message-tool-transport.ts

import type { ImOutboundMessage } from "../../runtime/messages.js";
import { StreamingDelivery } from "../../runtime/text-stream.js";
import { checkMessageDelivery, messageResponse, jsonResponse } from "../../transport/network.js";
import { mediaBlob, readMessageMedia } from "../../transport/media.js";
import { buttonText, textChunks } from "../../transport/text.js";

export async function sendDiscordMessage(
  m: ImOutboundMessage,
  token: string,
  fetcher: typeof fetch,
) {
  const endpoint = `https://discord.com/api/v10/channels/${encodeURIComponent(m.chatId)}/messages`;
  const headers = {
    Authorization: `Bot ${token}`,
  };
  let first = true;
  const reference = () =>
    first && m.replyToMessageId
      ? {
          message_reference: {
            message_id: m.replyToMessageId,
          },
          allowed_mentions: {
            replied_user: false,
          },
        }
      : {};
  for (const text of textChunks(
    [m.text, buttonText(m.buttons)].filter(Boolean).join("\n\n"),
    2000,
  )) {
    await messageResponse(
      await fetcher(endpoint, {
        method: "POST",
        headers: {
          ...headers,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          content: text,
          ...reference(),
        }),
      }),
      "Discord message",
    );
    first = false;
  }
  for (const item of m.media ?? []) {
    const media = await readMessageMedia(item, fetcher);
    const form = new FormData();
    form.set(
      "payload_json",
      JSON.stringify({
        attachments: [
          {
            id: 0,
            filename: media.name,
          },
        ],
        ...reference(),
      }),
    );
    form.set("files[0]", mediaBlob(media), media.name);
    await messageResponse(
      await fetcher(endpoint, {
        method: "POST",
        headers,
        body: form,
      }),
      "Discord attachment",
    );
    first = false;
  }
}

export class DiscordDelivery extends StreamingDelivery {
  constructor(
    private readonly config: { token?: string },
    fetcher: typeof fetch,
    running: () => boolean,
    onError: (error: unknown) => void,
  ) {
    super(fetcher, running, onError);
  }
  async send(m: ImOutboundMessage) {
    await sendDiscordMessage(m, this.config.token!, this.fetchImpl);
  }
  async stream(message: ImOutboundMessage, key: string, finished: boolean) {
    const route = `/channels/${encodeURIComponent(message.chatId)}/messages`;
    await this.streams.update(key, message.text, finished, {
      limit: 1900,
      assertCurrent: () => {
        checkMessageDelivery();
        if (!this.active) throw Error("Discord stopped");
      },
      create: async (text) => {
        const result = await this.rest(route, "POST", {
          content: text,
          allowed_mentions: { parse: [] },
          ...(message.replyToMessageId
            ? {
                message_reference: {
                  message_id: message.replyToMessageId,
                  fail_if_not_exists: false,
                },
              }
            : {}),
        });
        return String(result.id ?? "");
      },
      edit: async (id, text) => {
        await this.rest(`${route}/${encodeURIComponent(id)}`, "PATCH", {
          content: text,
          allowed_mentions: { parse: [] },
        });
      },
    });
  }
  private async rest(path: string, method: string, body?: unknown) {
    const r = await this.fetchImpl(`https://discord.com/api/v10${path}`, {
      method,
      signal: this.lifecycle.signal,
      headers: { Authorization: `Bot ${this.config.token}`, "content-type": "application/json" },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    return jsonResponse(r, `Discord ${path}`);
  }
}
