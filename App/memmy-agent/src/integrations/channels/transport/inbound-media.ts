// Source: ClawForce-Desktop 13267488c9ec6a6180e180e350c0397c76a8e05d / App/shell/desktop/src/main/im-inbound-media.ts
import { createDecipheriv } from 'node:crypto';
import { checkMessageDelivery, readMessageMedia } from './message.js';

export type InboundMedia = { url: string; type?: string; name?: string };
const MAX_BYTES = 100 * 1024 * 1024;

/** Provider credentials stay in the connector; the Host only receives portable bytes. */
export function mediaDataUrl(data: Buffer, type = 'application/octet-stream', name?: string): InboundMedia {
  if (data.length > MAX_BYTES) throw Error('IM attachment exceeds 100 MB');
  const mime = /^[\w.+-]+\/[\w.+-]+$/.test(type) ? type : 'application/octet-stream';
  return { url: `data:${mime};base64,${data.toString('base64')}`, type: mime, ...(name ? { name: name.replace(/[\\/\0\r\n]/g, '_') } : {}) };
}
export async function responseMedia(response: Response, type?: string, name?: string): Promise<InboundMedia> {
  if (!response.ok) throw Error(`IM attachment download failed (${response.status})`);
  if (Number(response.headers.get('content-length')) > MAX_BYTES) throw Error('IM attachment exceeds 100 MB');
  const reader = response.body?.getReader();
  if (!reader) throw Error('IM attachment download has no body');
  const chunks: Uint8Array[] = []; let size = 0;
  try {
    for (;;) {
      const part = await reader.read(); checkMessageDelivery();
      if (part.done) break;
      size += part.value.byteLength;
      if (size > MAX_BYTES) throw Error('IM attachment exceeds 100 MB');
      chunks.push(part.value);
    }
  } finally { await reader.cancel().catch(() => undefined); }
  const receivedType = response.headers.get('content-type')?.split(';')[0];
  return mediaDataUrl(Buffer.concat(chunks), receivedType && receivedType !== 'application/octet-stream' ? receivedType : type, name);
}
/** Public attachment URLs use the same DNS/redirect/size boundary as outbound files. */
export async function remoteInboundMedia(item: InboundMedia, fetcher: typeof fetch): Promise<InboundMedia> {
  if (!/^https?:\/\//i.test(item.url)) throw Error('Unsupported remote IM attachment URL');
  const file = await readMessageMedia(item, fetcher);
  return mediaDataUrl(file.data, file.mime, file.name);
}

export function telegramMedia(message: any): { fileId: string; type?: string; name?: string }[] {
  const image = message?.photo?.at(-1);
  if (image) return [{ fileId: image.file_id, type: 'image/jpeg', name: 'photo.jpg' }];
  for (const [key, mime, name] of [['document', undefined, undefined], ['voice', 'audio/ogg', 'voice.ogg'], ['audio', 'audio/mpeg', 'audio.mp3'], ['video', 'video/mp4', 'video.mp4'], ['video_note', 'video/mp4', 'video.mp4'], ['animation', 'video/mp4', 'animation.mp4']] as const) {
    const file = message?.[key];
    if (file?.file_id) return [{ fileId: file.file_id, type: file.mime_type ?? mime, name: file.file_name ?? name }];
  }
  return [];
}

export function feishuContent(raw: unknown, messageType: string): { text: string; files: Array<{ key: string; resourceType: 'image' | 'file'; type?: string; name?: string }> } {
  let value: any = raw;
  if (typeof value === 'string') { try { value = JSON.parse(value); } catch { return { text: value, files: [] }; } }
  const files: ReturnType<typeof feishuContent>['files'] = [];
  if (['share_chat', 'share_user', 'interactive', 'share_calendar_event', 'system', 'merge_forward'].includes(messageType)) return { text: extractShareCardContent(value ?? {}, messageType), files };
  if (messageType === 'post' && value?.post) value = value.post;
  if (messageType === 'image' && value?.image_key) files.push({ key: value.image_key, resourceType: 'image', type: 'image/jpeg', name: 'image.jpg' });
  else if (['file', 'audio', 'media'].includes(messageType) && value?.file_key) files.push({ key: value.file_key, resourceType: 'file', type: messageType === 'audio' ? 'audio/ogg' : messageType === 'media' ? 'video/mp4' : undefined, name: value.file_name ?? (messageType === 'audio' ? 'audio.ogg' : messageType === 'media' ? 'video.mp4' : 'attachment') });
  const text: string[] = [];
  const walk = (item: any): void => {
    if (Array.isArray(item)) { for (const child of item) walk(child); return; }
    if (!item || typeof item !== 'object') return;
    if (item.tag === 'at') text.push(`@${item.user_name ?? 'user'}`);
    if (typeof item.text === 'string') text.push(item.tag === 'code_block' ? `\n\`\`\`${item.language ?? ''}\n${item.text}\n\`\`\`\n` : item.text);
    if (typeof item.title === 'string') text.push(item.title);
    if (item.tag === 'a' && item.href) text.push(String(item.href));
    if (item.tag === 'img' && item.image_key) files.push({ key: item.image_key, resourceType: 'image', type: 'image/jpeg', name: 'image.jpg' });
    if (item.content) walk(item.content);
  };
  // Localized rich posts contain one complete post per locale; choose one, never duplicate.
  const post = messageType === 'post' && !value?.content ? value?.zh_cn ?? value?.en_us ?? Object.values(value ?? {})[0] : value;
  walk(post);
  return { text: text.join('\n').trim() || (!files.length && messageType !== 'text' ? `[${messageType}]` : ''), files };
}

export function weixinContent(message: any): { text: string; files: Array<{ item: any; type: string; name: string }> } {
  const parts: string[] = []; const files: ReturnType<typeof weixinContent>['files'] = [];
  const items = Array.isArray(message.item_list) ? message.item_list : [];
  const append = (item: any): void => {
    const kind = Number(item?.type);
    if (kind === 1) {
      const text = String(item.text_item?.text ?? '');
      const ref = item.ref_msg;
      if (ref?.message_item?.type === 1) parts.push(`[Quote: ${[ref.title, ref.message_item.text_item?.text].filter(Boolean).join(' | ')}]`);
      if (text) parts.push(text);
      return;
    }
    const info = kind === 2 ? item.image_item : kind === 3 ? item.voice_item : kind === 4 ? item.file_item : kind === 5 ? item.video_item : null;
    if (!info) return;
    if (kind === 3 && info.text) { parts.push(`[voice] ${info.text}`); return; }
    const type = kind === 2 ? 'image/jpeg' : kind === 3 ? 'audio/silk' : kind === 5 ? 'video/mp4' : 'application/octet-stream';
    const name = info.file_name ?? (kind === 2 ? 'image.jpg' : kind === 3 ? 'voice.silk' : kind === 5 ? 'video.mp4' : 'attachment');
    if (info.media?.encrypt_query_param || info.media?.full_url) files.push({ item: info, type, name });
    else parts.push(`[${name}: attachment unavailable]`);
  };
  for (const item of items) append(item);
  if (!files.length && !items.some((item: any) => [2, 3, 4, 5].includes(Number(item.type)))) {
    const referenced = items.map((item: any) => item.ref_msg?.message_item).find((item: any) => [2, 3, 4, 5].includes(Number(item?.type)));
    if (referenced) append(referenced);
  }
  return { text: parts.join('\n') || String(message.text ?? ''), files };
}
export async function downloadWeixinMedia(file: ReturnType<typeof weixinContent>['files'][number], fetcher: typeof fetch): Promise<InboundMedia> {
  const media = file.item.media;
  const fallback = media.encrypt_query_param ? `https://novac2c.cdn.weixin.qq.com/c2c/download?encrypted_query_param=${encodeURIComponent(media.encrypt_query_param)}` : '';
  const urls = [...new Set([String(media.full_url ?? ''), fallback].filter(Boolean))];
  let content: InboundMedia | undefined;
  for (const [index, url] of urls.entries()) {
    try { content = await remoteInboundMedia({ url, type: file.type, name: file.name }, fetcher); break; }
    catch (error) { if (index === urls.length - 1) throw error; }
  }
  if (!content) throw Error('WeChat attachment has no download location');
  const hex = String(file.item.aeskey ?? '');
  const encoded = String(media.aes_key ?? '');
  let data = Buffer.from(content.url.split(',')[1]!, 'base64');
  if (hex || encoded) {
    let key = hex ? Buffer.from(hex, 'hex') : Buffer.from(encoded, 'base64');
    if ([32, 48, 64].includes(key.length) && /^[\da-f]+$/i.test(key.toString('ascii'))) key = Buffer.from(key.toString('ascii'), 'hex');
    if (![16, 24, 32].includes(key.length)) throw Error('Invalid WeChat attachment encryption key');
    const decipher = createDecipheriv(`aes-${key.length * 8}-ecb`, key, null);
    data = Buffer.concat([decipher.update(data), decipher.final()]);
  } else if (!file.type.startsWith('image/')) throw Error('WeChat attachment encryption key is missing');
  return mediaDataUrl(data, file.type, file.name);
}

// Source-preserved Feishu shared card text extraction (Memmy 31e45f3a).
export function extractShareCardContent(contentJson: Record<string, any>, msgType: string): string {
  if (msgType === "share_chat") return `[shared chat: ${contentJson.chat_id ?? ""}]`;
  if (msgType === "share_user") return `[shared user: ${contentJson.user_id ?? ""}]`;
  if (msgType === "interactive") return extractInteractiveContent(contentJson).join("\n");
  if (msgType === "share_calendar_event")
    return `[shared calendar event: ${contentJson.event_key ?? ""}]`;
  if (msgType === "system") return "[system message]";
  if (msgType === "merge_forward") return "[merged forward messages]";
  return `[${msgType}]`;
}

export function extractInteractiveContent(raw: any): string[] {
  let content = raw;
  if (typeof content === "string") {
    try {
      content = JSON.parse(content);
    } catch {
      return content.trim() ? [content] : [];
    }
  }
  if (!content || typeof content !== "object" || Array.isArray(content)) return [];
  const parts: string[] = [];
  const title = content.title;
  if (typeof title === "string" && title) parts.push(`title: ${title}`);
  else if (title && typeof title === "object") {
    const text = title.content ?? title.text;
    if (text) parts.push(`title: ${text}`);
  }
  const elements = Array.isArray(content.elements) ? content.elements : [];
  for (const row of elements) {
    if (Array.isArray(row))
      for (const element of row) parts.push(...extractElementContent(element));
    else parts.push(...extractElementContent(row));
  }
  if (content.card) parts.push(...extractInteractiveContent(content.card));
  const headerTitle = content.header?.title;
  const headerText = headerTitle?.content ?? headerTitle?.text;
  if (headerText) parts.push(`title: ${headerText}`);
  return parts;
}

export function extractElementContent(element: any): string[] {
  if (!element || typeof element !== "object" || Array.isArray(element)) return [];
  const tag = element.tag ?? "";
  const parts: string[] = [];
  if (tag === "markdown" || tag === "lark_md") {
    if (element.content) parts.push(String(element.content));
  } else if (tag === "div") {
    const text = element.text;
    const content = typeof text === "string" ? text : (text?.content ?? text?.text);
    if (content) parts.push(String(content));
    for (const field of element.fields ?? []) {
      const fieldText = field?.text;
      const fieldContent =
        typeof fieldText === "string" ? fieldText : (fieldText?.content ?? fieldText?.text);
      if (fieldContent) parts.push(String(fieldContent));
    }
  } else if (tag === "a") {
    if (element.href) parts.push(`link: ${element.href}`);
    if (element.text) parts.push(String(element.text));
  } else if (tag === "button") {
    const text = element.text;
    const content = typeof text === "string" ? text : (text?.content ?? text?.text);
    if (content) parts.push(String(content));
    const url = element.url ?? element.multi_url?.url;
    if (url) parts.push(`link: ${url}`);
  } else if (tag === "img") {
    parts.push(element.alt?.content ?? "[image]");
  } else if (tag === "plain_text") {
    if (element.content) parts.push(String(element.content));
  }
  for (const nested of element.elements ?? []) parts.push(...extractElementContent(nested));
  for (const column of element.columns ?? [])
    for (const nested of column.elements ?? []) parts.push(...extractElementContent(nested));
  return parts;
}
