// Source: ClawForce-Desktop 13267488c9ec6a6180e180e350c0397c76a8e05d / App/shell/desktop/src/main/desktop-message-tool-transport.ts
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { Readable } from 'node:stream';
import { FeishuMessageFormat, hasMarkdownFormatting, markdownToTelegramHtml, zipSingleFile } from './message-format.js';
import { AsyncLocalStorage } from 'node:async_hooks';
import { createCipheriv, createHash, randomBytes, randomUUID } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import path from 'node:path';
import type { ImOutboundMessage } from '../runtime/messages.js';
export type DeliveryGuard = {
    assertCurrent(): void;
    signal?: AbortSignal;
    authorizeNetwork?(url: string): Promise<void>;
};
const delivery = new AsyncLocalStorage<DeliveryGuard>();
export function withMessageDelivery<T>(guard: DeliveryGuard, run: () => Promise<T>): Promise<T> {
    return delivery.run(guard, async () => {
        checkMessageDelivery();
        const result = await run();
        checkMessageDelivery();
        return result;
    });
}
export function checkMessageDelivery() {
    const guard = delivery.getStore();
    guard?.assertCurrent();
    if (guard?.signal?.aborted)
        throw Error('Message delivery cancelled');
}
const productionFetches = new WeakSet<typeof fetch>();
export async function authorizeMessageNetwork(url: string): Promise<void> {
    checkMessageDelivery();
    const permissionUrl = new URL(url);
    permissionUrl.username = '';
    permissionUrl.password = '';
    if (permissionUrl.hostname === 'api.telegram.org')
        permissionUrl.pathname = permissionUrl.pathname.replace(/^\/bot[^/]+\//, '/bot[credential]/');
    for (const key of permissionUrl.searchParams.keys())
        if (/token|secret|aeskey|encrypted_query_param|filekey/i.test(key))
            permissionUrl.searchParams.set(key, '[credential]');
    await delivery.getStore()?.authorizeNetwork?.(permissionUrl.href);
    checkMessageDelivery();
}
export function guardedMessageFetch(fetcher: typeof fetch, pinPublicMedia = false): typeof fetch {
    const wrapped: typeof fetch = async (input, init) => {
        checkMessageDelivery();
        await authorizeMessageNetwork(String(input instanceof Request ? input.url : input));
        const signal = delivery.getStore()?.signal;
        const response = await fetcher(input, {
            ...init, ...(signal ? {
                signal: init?.signal ? AbortSignal.any([signal, init.signal]) : signal
            } : {})
        });
        checkMessageDelivery();
        return response;
    };
    if (pinPublicMedia)
        productionFetches.add(wrapped);
    return wrapped;
}
async function publicMediaFetch(url: URL, fetcher: typeof fetch): Promise<Response> {
    if (!productionFetches.has(fetcher))
        return fetcher(url, {
            redirect: 'error'
        });
    await authorizeMessageNetwork(url.href);
    const address = (await publicAddresses(url.hostname))[0]!;
    checkMessageDelivery();
    return new Promise((resolve, reject) => {
        const request = (url.protocol === 'https:' ? httpsRequest : httpRequest)(url, {
            method: 'GET', signal: delivery.getStore()?.signal, lookup: ((_host: any, _options: any, callback: any) => _options?.all ? callback(null, [address]) : callback(null, address.address, address.family)) as any
        }, response => {
            try {
                checkMessageDelivery();
                const status = response.statusCode ?? 500;
                if (status >= 300 && status < 400)
                    throw Error('Remote media redirects require a new authorized URL');
                const headers = new Headers();
                for (const [key, value] of Object.entries(response.headers))
                    if (value)
                        headers.set(key, Array.isArray(value) ? value.join(', ') : value);
                resolve(new Response(Readable.toWeb(response) as ReadableStream<Uint8Array>, {
                    status, headers
                }));
            }
            catch (error) {
                response.destroy();
                reject(error);
            }
        });
        request.on('error', reject);
        request.setTimeout(30000, () => request.destroy(Error('Media download timed out')));
        request.end();
    });
}
function publicAddress(address: string): boolean {
    if (address.includes(':'))
        return /^2[0-9a-f]{3}:/i.test(address) && !/^2001:(db8|0):/i.test(address);
    const a = address.split('.').map(Number);
    if (a.length !== 4 || a.some(v => !Number.isInteger(v) || v < 0 || v > 255))
        return false;
    return !(a[0] === 0 || a[0] === 10 || a[0] === 127 || a[0]! >= 224 || a[0] === 169 && a[1] === 254 || a[0] === 172 && a[1]! >= 16 && a[1]! <= 31 || a[0] === 192 && a[1] === 168 || a[0] === 100 && a[1]! >= 64 && a[1]! <= 127 || a[0] === 192 && a[1] === 0 || a[0] === 198 && (a[1] === 18 || a[1] === 19 || a[1] === 51) || a[0] === 203 && a[1] === 0);
}
async function publicAddresses(host: string) {
    const addresses = await lookup(host.replace(/^\[|\]$/g, ''), {
        all: true
    });
    if (!addresses.length || addresses.some(({ address }) => !publicAddress(address)))
        throw Error('Media URL resolves to a private or reserved address');
    return addresses;
}
const LIMIT = 100 * 1024 * 1024;
type Media = {
    data: Buffer;
    name: string;
    mime: string;
    ext: string;
};
const mimes: Record<string, string> = {
    '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.svg': 'image/svg+xml', '.pdf': 'application/pdf', '.html': 'text/html', '.txt': 'text/plain', '.csv': 'text/csv', '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', '.mp4': 'video/mp4', '.mp3': 'audio/mpeg', '.ogg': 'audio/ogg', '.opus': 'audio/opus', '.wav': 'audio/wav', '.zip': 'application/zip'
};
const remote = (value: string) => /^https?:\/\//i.test(value);
/** Original remote-media SSRF boundary; credentials/redirects are never forwarded. */
export async function validateMediaUrl(value: string): Promise<URL> {
    const url = new URL(value);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password)
        throw Error('Invalid media URL');
    await publicAddresses(url.hostname);
    checkMessageDelivery();
    return url;
}
export async function readMessageMedia(item: NonNullable<ImOutboundMessage['media']>[number], fetcher: typeof fetch): Promise<Media> {
    checkMessageDelivery();
    let data: Buffer;
    let mime = item.type;
    let name = item.name;
    if (remote(item.url)) {
        const url = await validateMediaUrl(item.url);
        name ??= path.basename(url.pathname) || 'attachment';
        const response = await publicMediaFetch(url, fetcher);
        checkMessageDelivery();
        if (!response.ok)
            throw Error(`Media download failed (${response.status})`);
        if (Number(response.headers.get('content-length')) > LIMIT)
            throw Error('Media exceeds 100 MB');
        const reader = response.body?.getReader();
        if (!reader)
            throw Error('Media response has no body');
        const chunks: Uint8Array[] = [];
        let total = 0;
        try {
            while (true) {
                const chunk = await reader.read();
                checkMessageDelivery();
                if (chunk.done)
                    break;
                total += chunk.value.byteLength;
                if (total > LIMIT)
                    throw Error('Media exceeds 100 MB');
                chunks.push(chunk.value);
            }
        }
        finally {
            await reader.cancel().catch(() => undefined);
        }
        data = Buffer.concat(chunks);
        mime ??= response.headers.get('content-type')?.split(';')[0];
    }
    else {
        name ??= path.basename(item.url);
        const file = await open(item.url, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
        try {
            const info = await file.stat();
            checkMessageDelivery();
            if (!info.isFile() || info.size > LIMIT)
                throw Error('Media must be a regular file no larger than 100 MB');
            const chunks: Buffer[] = [];
            let total = 0;
            while (true) {
                const chunk = Buffer.alloc(Math.min(1024 * 1024, LIMIT + 1 - total));
                const { bytesRead } = await file.read(chunk);
                checkMessageDelivery();
                if (!bytesRead)
                    break;
                total += bytesRead;
                if (total > LIMIT)
                    throw Error('Media exceeds 100 MB');
                chunks.push(chunk.subarray(0, bytesRead));
            }
            data = Buffer.concat(chunks);
        }
        finally {
            await file.close();
        }
    }
    name = path.basename(name || 'attachment').replace(/[\r\n\0]/g, '_');
    const ext = path.extname(name).toLowerCase();
    return {
        data, name, ext, mime: mime || mimes[ext] || 'application/octet-stream'
    };
}
function blob(media: Media) {
    return new Blob([new Uint8Array(media.data)], {
        type: media.mime
    });
}
export async function messageResponse(response: Response, label: string): Promise<any> {
    checkMessageDelivery();
    if (!response.ok)
        throw Error(`${label} failed (${response.status})`);
    const body = await response.json() as any;
    checkMessageDelivery();
    if (body.ok === false || [body.code, body.errcode, body.ret].some(v => v !== undefined && v !== null && v !== 0 && v !== '0'))
        throw Error(`${label} failed: ${body.description ?? body.msg ?? body.errmsg ?? body.message ?? 'provider rejected delivery'}`);
    return body;
}
function chunks(text: string, size: number) {
    return Array.from({
        length: Math.ceil(text.length / size)
    }, (_, i) => text.slice(i * size, (i + 1) * size));
}
function buttonText(buttons?: string[][]) {
    return buttons?.map(row => row.map(label => `[${label}]`).join(' ')).join('\n') || '';
}
function extOf(item: NonNullable<ImOutboundMessage['media']>[number]) {
    return path.extname(item.name || (remote(item.url) ? new URL(item.url).pathname : item.url)).toLowerCase();
}
export async function sendTelegramMessage(m: ImOutboundMessage, token: string, fetcher: typeof fetch, inlineKeyboards = false) {
    const endpoint = `https://api.telegram.org/bot${token}/`;
    const base = {
        chat_id: m.chatId, ...(m.threadKey && /^\d+$/.test(m.threadKey) ? {
            message_thread_id: Number(m.threadKey)
        } : {}), ...(m.replyToMessageId ? {
            reply_parameters: {
                message_id: m.replyToMessageId, allow_sending_without_reply: true
            }
        } : {})
    };
    for (const item of m.media ?? []) {
        const ext = extOf(item);
        const kind = /^\.(jpg|jpeg|png|gif|webp)$/.test(ext) ? 'photo' : /^\.(mp4|avi|mov|mkv|webm|3gp)$/.test(ext) ? 'video' : /^\.(ogg)$/.test(ext) ? 'voice' : /^\.(mp3|m4a|wav|aac)$/.test(ext) ? 'audio' : 'document';
        const method = `send${kind[0]!.toUpperCase()}${kind.slice(1)}`;
        const body: Record<string, unknown> = {
            ...base, ...(kind === 'video' ? {
                supports_streaming: true
            } : {})
        };
        let init: RequestInit;
        if (remote(item.url)) {
            await validateMediaUrl(item.url);
            init = {
                method: 'POST', headers: {
                    'content-type': 'application/json'
                }, body: JSON.stringify({
                    ...body, [kind]: item.url
                })
            };
        }
        else {
            const media = await readMessageMedia(item, fetcher);
            const form = new FormData();
            for (const [k, v] of Object.entries(body))
                form.set(k, typeof v === 'object' ? JSON.stringify(v) : String(v));
            form.set(kind, blob(media), media.name);
            init = {
                method: 'POST', body: form
            };
        }
        await messageResponse(await fetcher(endpoint + method, init), 'Telegram attachment');
    }
    const keyboard = inlineKeyboards && m.buttons?.length ? {
        inline_keyboard: m.buttons.map(row => row.map(text => ({
            text, callback_data: Buffer.from(text).subarray(0, 64).toString('utf8').replace(/\uFFFD+$/g, '')
        })))
    } : undefined;
    const text = [m.text, !keyboard ? buttonText(m.buttons) : ''].filter(Boolean).join('\n\n');
    const parts = chunks(text, 4000);
    for (let i = 0; i < parts.length; i++) {
        const send = async (text: string, html = false) => messageResponse(await fetcher(endpoint + 'sendMessage', {
            method: 'POST', headers: {
                'content-type': 'application/json'
            }, body: JSON.stringify({
                ...base, text, ...(html ? {
                    parse_mode: 'HTML'
                } : {}), ...(i === parts.length - 1 && keyboard ? {
                    reply_markup: keyboard
                } : {})
            })
        }), 'Telegram message');
        const html = markdownToTelegramHtml(parts[i]!);
        // Retry plain text only on a definite formatting rejection, never an uncertain network send.
        try {
            await send(html, true);
        }
        catch (error) {
            if (!/parse entities|unsupported start tag|can't find end|message is too long/i.test(String(error)))
                throw error;
            checkMessageDelivery();
            await send(parts[i]!);
        }
    }
}
export async function sendDiscordMessage(m: ImOutboundMessage, token: string, fetcher: typeof fetch) {
    const endpoint = `https://discord.com/api/v10/channels/${encodeURIComponent(m.chatId)}/messages`;
    const headers = {
        Authorization: `Bot ${token}`
    };
    let first = true;
    const reference = () => first && m.replyToMessageId ? {
        message_reference: {
            message_id: m.replyToMessageId
        }, allowed_mentions: {
            replied_user: false
        }
    } : {};
    for (const text of chunks([m.text, buttonText(m.buttons)].filter(Boolean).join('\n\n'), 2000)) {
        await messageResponse(await fetcher(endpoint, {
            method: 'POST', headers: {
                ...headers, 'content-type': 'application/json'
            }, body: JSON.stringify({
                content: text, ...reference()
            })
        }), 'Discord message');
        first = false;
    }
    for (const item of m.media ?? []) {
        const media = await readMessageMedia(item, fetcher);
        const form = new FormData();
        form.set('payload_json', JSON.stringify({
            attachments: [{
                    id: 0, filename: media.name
                }], ...reference()
        }));
        form.set('files[0]', blob(media), media.name);
        await messageResponse(await fetcher(endpoint, {
            method: 'POST', headers, body: form
        }), 'Discord attachment');
        first = false;
    }
}
export async function sendFeishuMessage(m: ImOutboundMessage, client: any, fetcher: typeof fetch, domain = 'https://open.feishu.cn') {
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
            msg_type, content: JSON.stringify(content)
        };
        if (m.replyToMessageId && (first || m.threadKey)) {
            await authorizeMessageNetwork(`${domain}/open-apis/im/v1/messages/${encodeURIComponent(m.replyToMessageId)}/reply`);
            check(await client.im.v1.message.reply({
                path: {
                    message_id: m.replyToMessageId
                }, data: {
                    ...data, ...(m.threadKey ? {
                        reply_in_thread: true
                    } : {})
                }
            }));
        }
        else {
            await authorizeMessageNetwork(`${domain}/open-apis/im/v1/messages`);
            check(await client.im.v1.message.create({
                params: {
                    receive_id_type: m.chatId.startsWith('oc_') ? 'chat_id' : 'open_id'
                }, data: {
                    ...data, receive_id: m.chatId
                }
            }));
        }
        first = false;
    };
    for (const item of m.media ?? []) {
        const media = await readMessageMedia(item, fetcher);
        checkMessageDelivery();
        if (/^\.(jpg|jpeg|png|gif|bmp|webp|tiff|tif|ico)$/.test(media.ext)) {
            await authorizeMessageNetwork(`${domain}/open-apis/im/v1/images`);
            const uploaded = check(await client.im.v1.image.create({
                data: {
                    image_type: 'message', image: media.data
                }
            }));
            if (!uploaded?.image_key)
                throw Error('Feishu upload returned no image key');
            await send('image', {
                image_key: uploaded.image_key
            });
        }
        else {
            const type: Record<string, string> = {
                '.opus': 'opus', '.mp4': 'mp4', '.pdf': 'pdf', '.doc': 'doc', '.docx': 'doc', '.xls': 'xls', '.xlsx': 'xls', '.ppt': 'ppt', '.pptx': 'ppt'
            };
            await authorizeMessageNetwork(`${domain}/open-apis/im/v1/files`);
            const uploaded = check(await client.im.v1.file.create({
                data: {
                    file_type: type[media.ext] ?? 'stream', file_name: media.name, file: media.data
                }
            }));
            if (!uploaded?.file_key)
                throw Error('Feishu upload returned no file key');
            await send(media.ext === '.opus' ? 'audio' : /^\.(mp4|mov|avi)$/.test(media.ext) ? 'media' : 'file', {
                file_key: uploaded.file_key
            });
        }
    }
    const text = [m.text, buttonText(m.buttons)].filter(Boolean).join('\n\n');
    if (text.trim()) {
        const kind = FeishuMessageFormat.detectMessageFormat(text);
        if (kind === 'text')
            await send('text', {
                text: text.trim()
            });
        else if (kind === 'post')
            await send('post', FeishuMessageFormat.buildPostContent(text));
        else
            for (const elements of FeishuMessageFormat.splitElementsByTableLimit(new FeishuMessageFormat().buildCardElements(text)))
                await send('interactive', {
                    config: {
                        wide_screen_mode: true
                    }, elements
                });
    }
}
const dingTalkReplyTitle = 'MemMate Reply';

export async function sendDingTalkSessionReply(webhook: string, text: string, fetcher: typeof fetch): Promise<void> {
    const body = hasMarkdownFormatting(text)
        ? { msgtype: 'markdown', markdown: { title: dingTalkReplyTitle, text } }
        : { msgtype: 'text', text: { content: text } };
    const response = await fetcher(webhook, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body)
    });
    await messageResponse(response, 'DingTalk reply');
}

export async function sendDingTalkMessage(m: ImOutboundMessage, clientId: string, getToken: () => Promise<string>, fetcher: typeof fetch) {
    const token = await getToken();
    checkMessageDelivery();
    const group = m.chatId.startsWith('group:');
    const send = async (msgKey: string, msgParam: object) => {
        const body = {
            robotCode: clientId, ...(group ? {
                openConversationId: m.chatId.slice(6)
            } : {
                userIds: [m.chatId]
            }), msgKey, msgParam: JSON.stringify(msgParam)
        };
        await messageResponse(await fetcher(`https://api.dingtalk.com/v1.0/robot/${group ? 'groupMessages/send' : 'oToMessages/batchSend'}`, {
            method: 'POST', headers: {
                'content-type': 'application/json', 'x-acs-dingtalk-access-token': token
            }, body: JSON.stringify(body)
        }), 'DingTalk message');
    };
    const text = [m.text, buttonText(m.buttons)].filter(Boolean).join('\n\n');
    if (text)
        await send('sampleMarkdown', {
            title: dingTalkReplyTitle, text
        });
    for (const item of m.media ?? []) {
        let media = await readMessageMedia(item, fetcher);
        if (media.ext === '.html' || media.ext === '.htm' || media.mime === 'text/html') {
            media = {
                ...media, data: zipSingleFile(media.name, media.data), name: `${path.basename(media.name, media.ext)}.zip`, mime: 'application/zip', ext: '.zip'
            };
        }
        const image = media.mime.startsWith('image/');
        const form = new FormData();
        form.set('media', blob(media), media.name);
        const uploaded = await messageResponse(await fetcher(`https://oapi.dingtalk.com/media/upload?access_token=${encodeURIComponent(token)}&type=${image ? 'image' : 'file'}`, {
            method: 'POST', body: form
        }), 'DingTalk attachment upload');
        const id = uploaded.media_id ?? uploaded.mediaId ?? uploaded.result?.media_id;
        if (!id)
            throw Error('DingTalk upload returned no media ID');
        await send(image ? 'sampleImageMsg' : 'sampleFile', image ? {
            photoURL: id
        } : {
            mediaId: id, fileName: media.name, fileType: media.ext.slice(1) || 'bin'
        });
    }
}
/** iLink encrypted-CDN upload protocol from Memmy 1.2.4, now owned by Desktop. */
export async function sendWeixinMedia(m: ImOutboundMessage, contextToken: string, post: (route: string, body: object) => Promise<any>, fetcher: typeof fetch) {
    for (const item of m.media ?? []) {
        const media = await readMessageMedia(item, fetcher);
        const image = /^\.(jpg|jpeg|png|gif|bmp|webp|tiff|ico|svg)$/.test(media.ext), video = /^\.(mp4|avi|mov|mkv|webm|flv)$/.test(media.ext), voice = /^\.(mp3|wav|amr|silk|ogg|m4a|aac|flac)$/.test(media.ext);
        const type = image ? 2 : video ? 5 : voice ? 3 : 4, uploadType = image ? 1 : video ? 2 : voice ? 4 : 3, key = image ? 'image_item' : video ? 'video_item' : voice ? 'voice_item' : 'file_item';
        const aes = randomBytes(16), filekey = randomBytes(16).toString('hex'), paddedSize = Math.ceil((media.data.length + 1) / 16) * 16;
        const upload = await post('getuploadurl', {
            filekey, media_type: uploadType, to_user_id: m.chatId, rawsize: media.data.length, rawfilemd5: createHash('md5').update(media.data).digest('hex'), filesize: paddedSize, no_need_thumb: true, aeskey: aes.toString('hex')
        });
        if (!upload.upload_full_url && !upload.upload_param)
            throw Error('WeChat upload returned no URL');
        const url = upload.upload_full_url || `https://novac2c.cdn.weixin.qq.com/c2c/upload?encrypted_query_param=${encodeURIComponent(upload.upload_param)}&filekey=${filekey}`;
        const parsed = new URL(url);
        if (parsed.protocol !== 'https:' || parsed.username || parsed.password)
            throw Error('Invalid WeChat upload endpoint');
        const cipher = createCipheriv('aes-128-ecb', aes, null);
        const encrypted = Buffer.concat([cipher.update(media.data), cipher.final()]);
        const response = await fetcher(url, {
            method: 'POST', headers: {
                'content-type': 'application/octet-stream'
            }, body: new Uint8Array(encrypted), redirect: 'error'
        });
        checkMessageDelivery();
        if (!response.ok)
            throw Error(`WeChat CDN upload failed (${response.status})`);
        const param = response.headers.get('x-encrypted-param');
        if (!param)
            throw Error('WeChat CDN returned no encrypted parameter');
        const payload = {
            media: {
                encrypt_query_param: param, aes_key: Buffer.from(aes.toString('hex')).toString('base64'), encrypt_type: 1
            }, ...(image ? {
                mid_size: paddedSize
            } : video ? {
                video_size: paddedSize
            } : type === 4 ? {
                file_name: media.name, len: String(media.data.length)
            } : {})
        };
        await post('sendmessage', {
            msg: {
                from_user_id: '', to_user_id: m.chatId, client_id: `memmate-${randomUUID().replace(/-/g, '').slice(0, 12)}`, message_type: 2, message_state: 2, item_list: [{
                        type, [key]: payload
                    }], ...(contextToken ? {
                    context_token: contextToken
                } : {})
            }, base_info: {
                channel_version: '2.1.1'
            }
        });
    }
}
