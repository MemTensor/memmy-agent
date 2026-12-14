// Source: ClawForce-Desktop 13267488c9ec6a6180e180e350c0397c76a8e05d / App/shell/desktop/src/main/desktop-message-tool-transport.ts

import type { ImOutboundMessage } from "../../runtime/messages.js";
import path from "node:path";
import { checkMessageDelivery, messageResponse } from "../../transport/network.js";
import { readMessageMedia, mediaBlob } from "../../transport/media.js";
import { buttonText, hasMarkdownFormatting } from "../../transport/text.js";
import { zipSingleFile } from "./file-archive.js";

const dingTalkReplyTitle = "MemMate Reply";

export async function sendDingTalkSessionReply(
  webhook: string,
  text: string,
  fetcher: typeof fetch,
): Promise<void> {
  const body = hasMarkdownFormatting(text)
    ? { msgtype: "markdown", markdown: { title: dingTalkReplyTitle, text } }
    : { msgtype: "text", text: { content: text } };
  const response = await fetcher(webhook, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  await messageResponse(response, "DingTalk reply");
}

export async function sendDingTalkMessage(
  m: ImOutboundMessage,
  clientId: string,
  getToken: () => Promise<string>,
  fetcher: typeof fetch,
) {
  const token = await getToken();
  checkMessageDelivery();
  const group = m.chatId.startsWith("group:");
  const send = async (msgKey: string, msgParam: object) => {
    const body = {
      robotCode: clientId,
      ...(group
        ? {
            openConversationId: m.chatId.slice(6),
          }
        : {
            userIds: [m.chatId],
          }),
      msgKey,
      msgParam: JSON.stringify(msgParam),
    };
    await messageResponse(
      await fetcher(
        `https://api.dingtalk.com/v1.0/robot/${group ? "groupMessages/send" : "oToMessages/batchSend"}`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-acs-dingtalk-access-token": token,
          },
          body: JSON.stringify(body),
        },
      ),
      "DingTalk message",
    );
  };
  const text = [m.text, buttonText(m.buttons)].filter(Boolean).join("\n\n");
  if (text)
    await send("sampleMarkdown", {
      title: dingTalkReplyTitle,
      text,
    });
  for (const item of m.media ?? []) {
    let media = await readMessageMedia(item, fetcher);
    if (media.ext === ".html" || media.ext === ".htm" || media.mime === "text/html") {
      media = {
        ...media,
        data: zipSingleFile(media.name, media.data),
        name: `${path.basename(media.name, media.ext)}.zip`,
        mime: "application/zip",
        ext: ".zip",
      };
    }
    const image = media.mime.startsWith("image/");
    const form = new FormData();
    form.set("media", mediaBlob(media), media.name);
    const uploaded = await messageResponse(
      await fetcher(
        `https://oapi.dingtalk.com/media/upload?access_token=${encodeURIComponent(token)}&type=${image ? "image" : "file"}`,
        {
          method: "POST",
          body: form,
        },
      ),
      "DingTalk attachment upload",
    );
    const id = uploaded.media_id ?? uploaded.mediaId ?? uploaded.result?.media_id;
    if (!id) throw Error("DingTalk upload returned no media ID");
    await send(
      image ? "sampleImageMsg" : "sampleFile",
      image
        ? {
            photoURL: id,
          }
        : {
            mediaId: id,
            fileName: media.name,
            fileType: media.ext.slice(1) || "bin",
          },
    );
  }
}
