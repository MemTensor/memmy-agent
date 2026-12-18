import { describe, expect, it } from "vitest";
import type { ChannelConnection } from "@memmy/local-api-contracts";
import { channelCardStatus, shouldRefreshQr, sortImChannels } from "../im-connections-page.js";

const enabled = { enabled: true };

function connection(status: ChannelConnection["status"]): ChannelConnection {
  return {
    id: "channel-wechat-local",
    provider: "wechat",
    runtimeChannel: "weixin",
    status,
    running: status === "connected",
    displayName: "WeChat",
    lastError: null,
    updatedAt: "2026-10-12T00:00:00.000Z"
  };
}

describe("IM channel card status", () => {
  it("shows a WeChat scan as not enabled until the phone confirmation is saved", () => {
    expect(channelCardStatus(enabled, undefined)).toBe("disconnected");
    expect(channelCardStatus(enabled, connection("pendingQr"))).toBe("disconnected");
    expect(channelCardStatus(enabled, connection("disabled"))).toBe("disconnected");
    expect(channelCardStatus(enabled, connection("connected"))).toBe("connected");
  });

  it("refreshes an open QR code a limited number of times", () => {
    expect(shouldRefreshQr(0)).toBe(true);
    expect(shouldRefreshQr(2)).toBe(true);
    expect(shouldRefreshQr(3)).toBe(false);
  });

  it("puts connected channels first and keeps WeChat after DingTalk", () => {
    const definitions = ["wechat", "feishu", "discord", "dingtalk", "telegram", "imessage"].map((id) => ({
      id,
      enabled: true
    })) as Parameters<typeof sortImChannels>[0];
    const connections = new Map([
      ["discord", connection("connected")],
      ["feishu", connection("connected")]
    ]);

    expect(sortImChannels(definitions, connections).map((item) => item.id)).toEqual([
      "feishu",
      "discord",
      "dingtalk",
      "wechat",
      "telegram",
      "imessage"
    ]);
  });
});
