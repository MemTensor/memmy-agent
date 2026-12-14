// Source: ClawForce-Desktop 13267488c9ec6a6180e180e350c0397c76a8e05d.
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createDecipheriv } from 'node:crypto';
import { afterEach, expect, it, vi } from 'vitest';
import { sendTelegramMessage } from "../../../src/integrations/channels/providers/telegram/delivery.js";
import { sendDiscordMessage } from "../../../src/integrations/channels/providers/discord/delivery.js";
import { sendFeishuMessage } from "../../../src/integrations/channels/providers/feishu/delivery.js";
import { sendDingTalkMessage } from "../../../src/integrations/channels/providers/dingtalk/delivery.js";
import { sendWeixinMedia } from "../../../src/integrations/channels/providers/weixin/delivery.js";
import { guardedMessageFetch, withMessageDelivery, validateMediaUrl } from "../../../src/integrations/channels/transport/network.js";
import { FeishuMessageFormat } from "../../../src/integrations/channels/providers/feishu/format.js";
import { markdownToTelegramHtml } from "../../../src/integrations/channels/providers/telegram/format.js";
const roots: string[] = [];
afterEach(async () => {
    await Promise.all(roots.splice(0).map(root => rm(root, {
        recursive: true, force: true
    })));
});
async function files(...names: string[]) {
    const root = await mkdtemp(path.join(os.tmpdir(), 'media-transport-test-'));
    roots.push(root);
    await Promise.all(names.map(name => writeFile(path.join(root, name), `bytes:${name}`)));
    return names.map(name => ({
        url: path.join(root, name), name
    }));
}
const ok = (body: unknown = {
    ok: true
}) => new Response(JSON.stringify(body));
it('uploads all Discord files as multipart attachments and preserves reply only on the first message', async () => {
    const media = await files('report.pdf', 'image.png');
    const calls: any[] = [];
    const fetcher: typeof fetch = async (url, init) => {
        calls.push({
            url, init
        });
        return ok();
    };
    await sendDiscordMessage({
        provider: 'discord', chatId: '123', text: 'hello', replyToMessageId: '456', media
    }, 'secret', fetcher);
    expect(calls).toHaveLength(3);
    expect(JSON.parse(calls[0].init.body)).toMatchObject({
        content: 'hello', message_reference: {
            message_id: '456'
        }, allowed_mentions: {
            replied_user: false
        }
    });
    for (let i = 1; i < 3; i++) {
        const form = calls[i].init.body as FormData;
        expect(await (form.get('files[0]') as Blob).text()).toBe(`bytes:${media[i - 1]!.name}`);
        expect(JSON.parse(String(form.get('payload_json'))).attachments[0].filename).toBe(media[i - 1]!.name);
    }
});
it('keeps Telegram type dispatch, inline callbacks, reply and thread for every attachment', async () => {
    const media = await files('photo.gif', 'clip.3gp', 'voice.ogg', 'song.aac', 'file.pdf');
    const calls: any[] = [];
    const fetcher: typeof fetch = async (url, init) => {
        calls.push({
            url, body: init?.body
        });
        return ok();
    };
    await sendTelegramMessage({
        provider: 'telegram', chatId: '1', threadKey: '2', replyToMessageId: '3', text: 'choose', media, buttons: [['选择'.repeat(30)]]
    }, 'token', fetcher, true);
    expect(calls.map(call => String(call.url).split('/').at(-1))).toEqual(['sendPhoto', 'sendVideo', 'sendVoice', 'sendAudio', 'sendDocument', 'sendMessage']);
    const text = JSON.parse(calls.at(-1).body);
    expect(Buffer.byteLength(text.reply_markup.inline_keyboard[0][0].callback_data)).toBeLessThanOrEqual(64);
    expect(text.reply_parameters.message_id).toBe('3');
    expect(text.message_thread_id).toBe(2);
});
it('uploads Feishu images/files and uses first-message quote plus rich table cards', async () => {
    const media = await files('photo.png', 'report.pdf');
    const sent: any[] = [];
    const client = {
        im: {
            v1: {
                image: {
                    create: vi.fn(async (_input: any) => ({
                        code: 0, data: {
                            image_key: 'image-key'
                        }
                    }))
                }, file: {
                    create: vi.fn(async (_input: any) => ({
                        code: 0, data: {
                            file_key: 'file-key'
                        }
                    }))
                }, message: {
                    reply: vi.fn(async (args) => {
                        sent.push({
                            reply: args
                        });
                        return {
                            code: 0
                        };
                    }), create: vi.fn(async (args) => {
                        sent.push({
                            create: args
                        });
                        return {
                            code: 0
                        };
                    })
                }
            }
        }
    };
    const network: string[] = [];
    await withMessageDelivery({
        assertCurrent: () => {
        }, authorizeNetwork: async (url) => {
            network.push(url);
        }
    }, () => sendFeishuMessage({
        provider: 'feishu', chatId: 'oc_chat', text: '# Heading\n\n| A | B |\n| --- | --- |\n| 1 | 2 |\n', replyToMessageId: 'om_original', media
    }, client, fetch));
    expect(client.im.v1.image.create.mock.calls[0]?.[0].data.image).toEqual(Buffer.from('bytes:photo.png'));
    expect(client.im.v1.file.create.mock.calls[0]?.[0].data.file_type).toBe('pdf');
    expect(sent[0].reply.path.message_id).toBe('om_original');
    expect(sent[1].create.data.msg_type).toBe('file');
    expect(JSON.parse(sent[2].create.data.content).elements.some((element: any) => element.tag === 'table')).toBe(true);
    expect(network.some(url => url.endsWith('/images'))).toBe(true);
    expect(network.some(url => url.endsWith('/files'))).toBe(true);
    expect(network.some(url => url.endsWith('/reply'))).toBe(true);
});
it('sends a Feishu Markdown link as a native rich-text reply', async () => {
    const reply = vi.fn(async (_request: { data: { msg_type: string; content: string } }) => ({ code: 0 }));
    const text = '[打开报告](https://example.com/report)';
    await sendFeishuMessage({
        provider: 'feishu', chatId: 'oc_chat', text, replyToMessageId: 'om_original'
    }, { im: { v1: { message: { reply } } } }, fetch);
    const request = reply.mock.calls[0]?.[0];
    expect(request).toMatchObject({ path: { message_id: 'om_original' }, data: { msg_type: 'post' } });
    expect(JSON.parse(request!.data.content)).toEqual({
        zh_cn: { content: [[{ tag: 'md', text }]] }
    });
});
it('reports a Feishu attachment rejection instead of falsely reporting success', async () => {
    const media = await files('report.pdf');
    const client = {
        im: {
            v1: {
                file: {
                    create: async () => ({
                        code: 999, msg: 'scope missing'
                    })
                }
            }
        }
    };
    await expect(sendFeishuMessage({
        provider: 'feishu', chatId: 'oc_chat', text: '', media
    }, client, fetch)).rejects.toThrow('scope missing');
});
it('preserves DingTalk HTML zip normalization and group attachment routing', async () => {
    const media = await files('page.html', 'photo.png');
    const calls: any[] = [];
    const fetcher: typeof fetch = async (url, init) => {
        calls.push({
            url: String(url), body: init?.body
        });
        return ok(String(url).includes('/media/upload') ? {
            errcode: 0, media_id: 'uploaded'
        } : {
            code: 0
        });
    };
    await sendDingTalkMessage({
        provider: 'dingtalk', chatId: 'group:chat-id', text: '**report**', media
    }, 'robot', async () => 'token', fetcher);
    const html = calls.find(call => call.url.includes('/media/upload')).body as FormData;
    const archive = html.get('media') as File;
    expect(archive.name).toBe('page.zip');
    const bytes = Buffer.from(await archive.arrayBuffer());
    expect(bytes.readUInt32LE(0)).toBe(0x04034b50);
    expect(bytes.includes(Buffer.from('bytes:page.html'))).toBe(true);
    const outgoing = calls.filter(call => call.url.includes('groupMessages')).map(call => JSON.parse(call.body));
    expect(outgoing.map(body => body.msgKey)).toEqual(['sampleMarkdown', 'sampleFile', 'sampleImageMsg']);
    expect(JSON.parse(outgoing[1].msgParam)).toMatchObject({
        fileName: 'page.zip', fileType: 'zip', mediaId: 'uploaded'
    });
    expect(outgoing.every(body => body.openConversationId === 'chat-id')).toBe(true);
});
it('uses the actual WeChat encrypted CDN protocol for image, video, voice and file', async () => {
    const media = await files('image.png', 'video.mp4', 'voice.mp3', 'report.pdf');
    const posts: any[] = [], uploads: any[] = [];
    const post = async (route: string, body: any) => {
        posts.push({
            route, body
        });
        return route === 'getuploadurl' ? {
            upload_full_url: 'https://novac2c.cdn.weixin.qq.com/c2c/upload'
        } : {
            ret: 0
        };
    };
    const fetcher: typeof fetch = async (url, init) => {
        uploads.push({
            url, bytes: Buffer.from(init!.body as Uint8Array)
        });
        return new Response('', {
            headers: {
                'x-encrypted-param': 'encrypted-download-token'
            }
        });
    };
    await sendWeixinMedia({
        provider: 'wechat', chatId: 'user', text: '', media
    }, 'trusted-context', post, fetcher);
    const prepares = posts.filter(p => p.route === 'getuploadurl'), messages = posts.filter(p => p.route === 'sendmessage');
    expect(prepares.map(p => p.body.media_type)).toEqual([1, 2, 4, 3]);
    expect(messages.map(p => p.body.msg.item_list[0].type)).toEqual([2, 5, 3, 4]);
    for (const message of messages) expect(message.body.msg.client_id).toMatch(/^memmy-[a-f0-9]{12}$/);
    for (let i = 0; i < media.length; i++) {
        const aes = Buffer.from(prepares[i].body.aeskey, 'hex');
        const decipher = createDecipheriv('aes-128-ecb', aes, null);
        const plain = Buffer.concat([decipher.update(uploads[i].bytes), decipher.final()]);
        expect(plain.toString()).toBe(`bytes:${media[i]!.name}`);
        expect(messages[i].body.msg.context_token).toBe('trusted-context');
    }
    expect(messages[3].body.msg.item_list[0].file_item.file_name).toBe('report.pdf');
});
it('stops after WeChat upload authorization expires, without a sendmessage write', async () => {
    const media = await files('report.pdf');
    let current = true;
    const posts: string[] = [];
    const post = async (route: string) => {
        posts.push(route);
        return {
            upload_full_url: 'https://novac2c.cdn.weixin.qq.com/upload'
        };
    };
    const fetcher = guardedMessageFetch(async () => {
        current = false;
        return new Response('', {
            headers: {
                'x-encrypted-param': 'key'
            }
        });
    });
    await expect(withMessageDelivery({
        assertCurrent: () => {
            if (!current)
                throw Error('ended');
        }
    }, () => sendWeixinMedia({
        provider: 'wechat', chatId: 'user', text: '', media
    }, 'context', post, fetcher))).rejects.toThrow('ended');
    expect(posts).toEqual(['getuploadurl']);
});
it('blocks local/private media URLs and keeps original rich formatting behavior', async () => {
    await expect(validateMediaUrl('http://127.0.0.1/secret')).rejects.toThrow('private');
    await expect(validateMediaUrl('http://[::1]/secret')).rejects.toThrow('private');
    await expect(validateMediaUrl('https://user:pass@example.com/secret')).rejects.toThrow('Invalid');
    expect(markdownToTelegramHtml('**bold**\n`code`')).toBe('<b>bold</b>\n<code>code</code>');
    expect(FeishuMessageFormat.detectMessageFormat('plain')).toBe('text');
    expect(FeishuMessageFormat.detectMessageFormat('[link](https://example.com)')).toBe('post');
    const formatter = new FeishuMessageFormat();
    expect(FeishuMessageFormat.splitElementsByTableLimit(formatter.buildCardElements('| A |\n| --- |\n| 1 |\n\nBetween\n\n| B |\n| --- |\n| 2 |\n'))).toHaveLength(2);
});
