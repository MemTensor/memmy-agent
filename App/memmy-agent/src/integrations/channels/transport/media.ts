// Source: ClawForce-Desktop 13267488c9ec6a6180e180e350c0397c76a8e05d / App/shell/desktop/src/main/desktop-message-tool-transport.ts

import { constants } from "node:fs";
import { open } from "node:fs/promises";
import path from "node:path";
import type { ImAttachment } from "../runtime/messages.js";
import { checkMessageDelivery, publicMediaFetch } from "./network.js";

const LIMIT = 100 * 1024 * 1024;
type Media = {
  data: Buffer;
  name: string;
  mime: string;
  ext: string;
};
const mimes: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
  ".pdf": "application/pdf",
  ".html": "text/html",
  ".txt": "text/plain",
  ".csv": "text/csv",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".mp4": "video/mp4",
  ".mp3": "audio/mpeg",
  ".ogg": "audio/ogg",
  ".opus": "audio/opus",
  ".wav": "audio/wav",
  ".zip": "application/zip",
};
export const isRemoteMedia = (value: string) => /^https?:\/\//i.test(value);
export async function readMessageMedia(item: ImAttachment, fetcher: typeof fetch): Promise<Media> {
  checkMessageDelivery();
  let data: Buffer;
  let mime = item.type;
  let name = item.name;
  if (isRemoteMedia(item.url)) {
    name ??= path.basename(new URL(item.url).pathname) || "attachment";
    const response = await publicMediaFetch(item.url, fetcher);
    checkMessageDelivery();
    if (!response.ok) throw Error(`Media download failed (${response.status})`);
    if (Number(response.headers.get("content-length")) > LIMIT) throw Error("Media exceeds 100 MB");
    const reader = response.body?.getReader();
    if (!reader) throw Error("Media response has no body");
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      while (true) {
        const chunk = await reader.read();
        checkMessageDelivery();
        if (chunk.done) break;
        total += chunk.value.byteLength;
        if (total > LIMIT) throw Error("Media exceeds 100 MB");
        chunks.push(chunk.value);
      }
    } finally {
      await reader.cancel().catch(() => undefined);
    }
    data = Buffer.concat(chunks);
    mime ??= response.headers.get("content-type")?.split(";")[0];
  } else {
    name ??= path.basename(item.url);
    const file = await open(
      item.url,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    try {
      const info = await file.stat();
      checkMessageDelivery();
      if (!info.isFile() || info.size > LIMIT)
        throw Error("Media must be a regular file no larger than 100 MB");
      const chunks: Buffer[] = [];
      let total = 0;
      while (true) {
        const chunk = Buffer.alloc(Math.min(1024 * 1024, LIMIT + 1 - total));
        const { bytesRead } = await file.read(chunk);
        checkMessageDelivery();
        if (!bytesRead) break;
        total += bytesRead;
        if (total > LIMIT) throw Error("Media exceeds 100 MB");
        chunks.push(chunk.subarray(0, bytesRead));
      }
      data = Buffer.concat(chunks);
    } finally {
      await file.close();
    }
  }
  name = path.basename(name || "attachment").replace(/[\r\n\0]/g, "_");
  const ext = path.extname(name).toLowerCase();
  return {
    data,
    name,
    ext,
    mime: mime || mimes[ext] || "application/octet-stream",
  };
}
export function mediaBlob(media: Media) {
  return new Blob([new Uint8Array(media.data)], {
    type: media.mime,
  });
}
