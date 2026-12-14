// Source: ClawForce-Desktop 13267488c9ec6a6180e180e350c0397c76a8e05d / App/shell/desktop/src/main/im-inbound-media.ts
import type { ImAttachment } from '../runtime/messages.js';
import { readMessageMedia } from './message.js';

const MAX_BYTES = 100 * 1024 * 1024;

/** Provider credentials stay in the connector; the Host only receives portable bytes. */
export function mediaDataUrl(data: Buffer, type = 'application/octet-stream', name?: string): ImAttachment {
  if (data.length > MAX_BYTES) throw Error('IM attachment exceeds 100 MB');
  const mime = /^[\w.+-]+\/[\w.+-]+$/.test(type) ? type : 'application/octet-stream';
  return { url: `data:${mime};base64,${data.toString('base64')}`, type: mime, ...(name ? { name: name.replace(/[\\/\0\r\n]/g, '_') } : {}) };
}
/** Public attachment URLs use the same DNS/redirect/size boundary as outbound files. */
export async function remoteInboundMedia(item: ImAttachment, fetcher: typeof fetch): Promise<ImAttachment> {
  if (!/^https?:\/\//i.test(item.url)) throw Error('Unsupported remote IM attachment URL');
  const file = await readMessageMedia(item, fetcher);
  return mediaDataUrl(file.data, file.mime, file.name);
}
