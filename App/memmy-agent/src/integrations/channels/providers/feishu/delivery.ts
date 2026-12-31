// Source: ClawForce-Desktop 13267488c9ec6a6180e180e350c0397c76a8e05d / App/shell/desktop/src/main/desktop-message-tool-transport.ts

import type { ImOutboundMessage } from "../../runtime/messages.js";
import { StreamingDelivery } from "../../runtime/text-stream.js";
import { authorizeMessageNetwork, checkMessageDelivery } from "../../transport/network.js";
import { readMessageMedia } from "../../transport/media.js";
import { buttonText } from "../../transport/text.js";
import { FeishuMessageFormat } from "./format.js";

export async function sendFeishuMessage(
  m: ImOutboundMessage,
  client: any,
  fetcher: typeof fetch,
  domain = "https://open.feishu.cn",
) {
  await authorizeMessageNetwork(`${domain}/open-apis/auth/v3/tenant_access_token/internal`);
  const check = (result: any) => {
    checkMessageDelivery();
    if (result?.code && result.code !== 0)
      throw Error(`Feishu send failed: ${result.msg ?? result.code}`);
    return result?.data ?? result;
  };
  let first = true;
  const send = async (msg_type: string, content: object) => {
    checkMessageDelivery();
    const data = {
      msg_type,
      content: JSON.stringify(content),
    };
    if (m.replyToMessageId && (first || m.threadKey)) {
      await authorizeMessageNetwork(
        `${domain}/open-apis/im/v1/messages/${encodeURIComponent(m.replyToMessageId)}/reply`,
      );
      check(
        await client.im.v1.message.reply({
          path: {
            message_id: m.replyToMessageId,
          },
          data: {
            ...data,
            ...(m.threadKey
              ? {
                  reply_in_thread: true,
                }
              : {}),
          },
        }),
      );
    } else {
      await authorizeMessageNetwork(`${domain}/open-apis/im/v1/messages`);
      check(
        await client.im.v1.message.create({
          params: {
            receive_id_type: m.chatId.startsWith("oc_") ? "chat_id" : "open_id",
          },
          data: {
            ...data,
            receive_id: m.chatId,
          },
        }),
      );
    }
    first = false;
  };
  for (const item of m.media ?? []) {
    const media = await readMessageMedia(item, fetcher);
    checkMessageDelivery();
    if (/^\.(jpg|jpeg|png|gif|bmp|webp|tiff|tif|ico)$/.test(media.ext)) {
      await authorizeMessageNetwork(`${domain}/open-apis/im/v1/images`);
      const uploaded = check(
        await client.im.v1.image.create({
          data: {
            image_type: "message",
            image: media.data,
          },
        }),
      );
      if (!uploaded?.image_key) throw Error("Feishu upload returned no image key");
      await send("image", {
        image_key: uploaded.image_key,
      });
    } else {
      const type: Record<string, string> = {
        ".opus": "opus",
        ".mp4": "mp4",
        ".pdf": "pdf",
        ".doc": "doc",
        ".docx": "doc",
        ".xls": "xls",
        ".xlsx": "xls",
        ".ppt": "ppt",
        ".pptx": "ppt",
      };
      await authorizeMessageNetwork(`${domain}/open-apis/im/v1/files`);
      const uploaded = check(
        await client.im.v1.file.create({
          data: {
            file_type: type[media.ext] ?? "stream",
            file_name: media.name,
            file: media.data,
          },
        }),
      );
      if (!uploaded?.file_key) throw Error("Feishu upload returned no file key");
      await send(
        media.ext === ".opus" ? "audio" : /^\.(mp4|mov|avi)$/.test(media.ext) ? "media" : "file",
        {
          file_key: uploaded.file_key,
        },
      );
    }
  }
  const text = [m.text, buttonText(m.buttons)].filter(Boolean).join("\n\n");
  if (text.trim()) {
    const kind = FeishuMessageFormat.detectMessageFormat(text);
    if (kind === "text")
      await send("text", {
        text: text.trim(),
      });
    else if (kind === "post") await send("post", FeishuMessageFormat.buildPostContent(text));
    else
      for (const elements of FeishuMessageFormat.splitElementsByTableLimit(
        new FeishuMessageFormat().buildCardElements(text),
      ))
        await send("interactive", {
          config: {
            wide_screen_mode: true,
          },
          elements,
        });
  }
}

export class FeishuDelivery extends StreamingDelivery {
  constructor(
    private readonly config: { domain?: string },
    fetcher: typeof fetch,
    running: () => boolean,
    onError: (error: unknown) => void,
    private readonly client: any,
  ) {
    super(fetcher, running, onError);
  }
  async send(m: ImOutboundMessage) {
    await sendFeishuMessage(
      m,
      this.client,
      this.fetchImpl,
      this.config.domain === "lark" ? "https://open.larksuite.com" : "https://open.feishu.cn",
    );
  }
  async stream(message: ImOutboundMessage, key: string, finished: boolean) {
    const domain =
      this.config.domain === "lark" ? "https://open.larksuite.com" : "https://open.feishu.cn";
    const content = (text: string) =>
      JSON.stringify({
        config: { wide_screen_mode: true },
        elements: finished
          ? new FeishuMessageFormat().buildCardElements(text)
          : [{ tag: "markdown", content: text }],
      });
    const check = (result: any) => {
      checkMessageDelivery();
      if (result?.code && result.code !== 0)
        throw Error(`Feishu stream failed: ${result.msg ?? result.code}`);
      return result?.data ?? result;
    };
    await this.streams.update(key, message.text, finished, {
      limit: 20000,
      assertCurrent: () => {
        checkMessageDelivery();
        if (!this.active) throw Error("Feishu stopped");
      },
      create: async (text) => {
        const data = { msg_type: "interactive", content: content(text) };
        if (message.replyToMessageId) {
          await authorizeMessageNetwork(
            `${domain}/open-apis/im/v1/messages/${encodeURIComponent(message.replyToMessageId)}/reply`,
          );
          return String(
            check(
              await this.client.im.v1.message.reply({
                path: { message_id: message.replyToMessageId },
                data: { ...data, ...(message.threadKey ? { reply_in_thread: true } : {}) },
              }),
            )?.message_id ?? "",
          );
        }
        await authorizeMessageNetwork(`${domain}/open-apis/im/v1/messages`);
        return String(
          check(
            await this.client.im.v1.message.create({
              params: { receive_id_type: message.chatId.startsWith("oc_") ? "chat_id" : "open_id" },
              data: { ...data, receive_id: message.chatId },
            }),
          )?.message_id ?? "",
        );
      },
      edit: async (id, text) => {
        await authorizeMessageNetwork(
          `${domain}/open-apis/im/v1/messages/${encodeURIComponent(id)}`,
        );
        check(
          await this.client.im.v1.message.patch({
            path: { message_id: id },
            data: { content: content(text) },
          }),
        );
      },
    });
  }
}
