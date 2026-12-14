import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { OutboundMessage } from "../../../src/core/runtime-messages/index.js";
import { FeishuChannel } from "../../../src/integrations/channels/providers/feishu/channel.js";
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true }); });
function fixture() {
  const channel = new FeishuChannel({ appId: "fixture", appSecret: "fixture" });
  const create = vi.fn(async () => ({ code: 0, data: { message_id: "message" } }));
  const image = vi.fn(async () => ({ code: 0, data: { image_key: "image" } }));
  channel.client = { im: { v1: { message: { create }, image: { create: image } } } };
  channel.running = true;
  return { channel, create, image };
}
function imagePath() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "feishu-delivery-")); roots.push(root);
  const file = path.join(root, "image.png"); fs.writeFileSync(file, "image-fixture"); return file;
}
describe("Feishu MemMate delivery", () => {
  it("uses the SDK params/data payload", async () => {
    const { channel, create } = fixture();
    await channel.send(new OutboundMessage({ channel: "feishu", chatId: "ou_user", content: "hi" }));
    expect(create).toHaveBeenCalledWith(expect.objectContaining({ params: { receive_id_type: "open_id" }, data: expect.objectContaining({ receive_id: "ou_user", msg_type: "text", content: JSON.stringify({ text: "hi" }) }) }));
  });
  it("propagates a rejected SDK promise without retrying", async () => {
    const { channel, create } = fixture(); create.mockRejectedValue(Error("HTTP 400"));
    await expect(channel.send(new OutboundMessage({ channel: "feishu", chatId: "ou_user", content: "hi" }))).rejects.toThrow("HTTP 400");
    expect(create).toHaveBeenCalledOnce();
  });
  it("uploads an image before sending its acknowledged image key", async () => {
    const { channel, create, image } = fixture();
    await channel.send(new OutboundMessage({ channel: "feishu", chatId: "ou_user", media: [imagePath()] }));
    expect(image).toHaveBeenCalledWith({ data: { image_type: "message", image: expect.any(Buffer) } });
    expect(create).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ msg_type: "image", content: JSON.stringify({ image_key: "image" }) }) }));
  });
  it("stops before creating a message if upload failed", async () => {
    const { channel, create, image } = fixture(); image.mockRejectedValue(Error("upload failed"));
    await expect(channel.send(new OutboundMessage({ channel: "feishu", chatId: "ou_user", media: [imagePath()] }))).rejects.toThrow("upload failed");
    expect(create).not.toHaveBeenCalled(); expect(image).toHaveBeenCalledOnce();
  });
});
