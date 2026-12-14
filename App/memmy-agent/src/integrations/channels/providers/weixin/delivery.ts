// Source: ClawForce-Desktop 13267488c9ec6a6180e180e350c0397c76a8e05d / App/shell/desktop/src/main/desktop-message-tool-transport.ts

import type { ImOutboundMessage } from "../../runtime/messages.js";
import { createCipheriv, createHash, randomBytes, randomUUID } from "node:crypto";
import { checkMessageDelivery, jsonResponse } from "../../transport/network.js";
import { readMessageMedia } from "../../transport/media.js";
import { textChunks } from "../../transport/text.js";

/** iLink encrypted-CDN upload protocol from Memmy 1.2.4, now owned by Desktop. */
export async function sendWeixinMedia(
  m: ImOutboundMessage,
  contextToken: string,
  post: (route: string, body: object) => Promise<any>,
  fetcher: typeof fetch,
) {
  for (const item of m.media ?? []) {
    const media = await readMessageMedia(item, fetcher);
    const image = /^\.(jpg|jpeg|png|gif|bmp|webp|tiff|ico|svg)$/.test(media.ext),
      video = /^\.(mp4|avi|mov|mkv|webm|flv)$/.test(media.ext),
      voice = /^\.(mp3|wav|amr|silk|ogg|m4a|aac|flac)$/.test(media.ext);
    const type = image ? 2 : video ? 5 : voice ? 3 : 4,
      uploadType = image ? 1 : video ? 2 : voice ? 4 : 3,
      key = image ? "image_item" : video ? "video_item" : voice ? "voice_item" : "file_item";
    const aes = randomBytes(16),
      filekey = randomBytes(16).toString("hex"),
      paddedSize = Math.ceil((media.data.length + 1) / 16) * 16;
    const upload = await post("getuploadurl", {
      filekey,
      media_type: uploadType,
      to_user_id: m.chatId,
      rawsize: media.data.length,
      rawfilemd5: createHash("md5").update(media.data).digest("hex"),
      filesize: paddedSize,
      no_need_thumb: true,
      aeskey: aes.toString("hex"),
    });
    if (!upload.upload_full_url && !upload.upload_param)
      throw Error("WeChat upload returned no URL");
    const url =
      upload.upload_full_url ||
      `https://novac2c.cdn.weixin.qq.com/c2c/upload?encrypted_query_param=${encodeURIComponent(upload.upload_param)}&filekey=${filekey}`;
    const parsed = new URL(url);
    if (parsed.protocol !== "https:" || parsed.username || parsed.password)
      throw Error("Invalid WeChat upload endpoint");
    const cipher = createCipheriv("aes-128-ecb", aes, null);
    const encrypted = Buffer.concat([cipher.update(media.data), cipher.final()]);
    const response = await fetcher(url, {
      method: "POST",
      headers: {
        "content-type": "application/octet-stream",
      },
      body: new Uint8Array(encrypted),
      redirect: "error",
    });
    checkMessageDelivery();
    if (!response.ok) throw Error(`WeChat CDN upload failed (${response.status})`);
    const param = response.headers.get("x-encrypted-param");
    if (!param) throw Error("WeChat CDN returned no encrypted parameter");
    const payload = {
      media: {
        encrypt_query_param: param,
        aes_key: Buffer.from(aes.toString("hex")).toString("base64"),
        encrypt_type: 1,
      },
      ...(image
        ? {
            mid_size: paddedSize,
          }
        : video
          ? {
              video_size: paddedSize,
            }
          : type === 4
            ? {
                file_name: media.name,
                len: String(media.data.length),
              }
            : {}),
    };
    await post("sendmessage", {
      msg: {
        from_user_id: "",
        to_user_id: m.chatId,
        client_id: `memmate-${randomUUID().replace(/-/g, "").slice(0, 12)}`,
        message_type: 2,
        message_state: 2,
        item_list: [
          {
            type,
            [key]: payload,
          },
        ],
        ...(contextToken
          ? {
              context_token: contextToken,
            }
          : {}),
      },
      base_info: {
        channel_version: "2.1.1",
      },
    });
  }
}

export class WeixinDelivery {
  constructor(
    private readonly baseUrl: string,
    private readonly headers: () => Record<string, string>,
    private readonly contextTokens: Map<string, string>,
    private readonly freshContextToken: (recipient: string, token: string) => Promise<string>,
    private readonly fetchImpl: typeof fetch,
  ) {}
  async send(m: ImOutboundMessage) {
    const recipient = m.chatId || m.conversationId || "";
    // Prefer the connector's own token: it tracks the latest inbound message and any refresh.
    const contextToken = await this.freshContextToken(
      recipient,
      String(this.contextTokens.get(recipient) ?? m.metadata?.contextToken ?? ""),
    );
    const text = [
      m.text,
      m.buttons?.map((row) => row.map((label) => `[${label}]`).join(" ")).join("\n"),
    ]
      .filter(Boolean)
      .join("\n\n");
    const chunks = text ? textChunks(text, 4000) : [];
    for (const chunk of chunks) {
      const itemList = chunk ? [{ type: 1, text_item: { text: chunk } }] : [];
      const payload = {
        msg: {
          from_user_id: "",
          to_user_id: recipient,
          client_id: `memmate-${randomUUID().replace(/-/g, "").slice(0, 12)}`,
          message_type: 2,
          message_state: 2,
          ...(itemList.length ? { item_list: itemList } : {}),
          ...(contextToken ? { context_token: contextToken } : {}),
        },
        base_info: { channel_version: "2.1.1" },
      };
      await jsonResponse(
        await this.fetchImpl(`${this.baseUrl}/ilink/bot/sendmessage`, {
          method: "POST",
          headers: this.headers(),
          body: JSON.stringify(payload),
        }),
        "WeChat send",
      );
    }
    await sendWeixinMedia(
      m,
      contextToken,
      async (route, body) =>
        jsonResponse(
          await this.fetchImpl(`${this.baseUrl}/ilink/bot/${route}`, {
            method: "POST",
            headers: this.headers(),
            body: JSON.stringify(body),
          }),
          "WeChat media",
        ),
      this.fetchImpl,
    );
  }
}
