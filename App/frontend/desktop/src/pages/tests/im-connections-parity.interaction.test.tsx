// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ChannelConnection, ChannelDefinition, ChannelProvider, OfficeIntegrationState, OfficeProvider } from "@memmy/local-api-contracts";
import { I18nProvider } from "../../i18n/i18n-provider.js";
import { ImConnectionsPage } from "../im-connections-page.js";

const mocks = vi.hoisted(() => ({ client: null as unknown }));
vi.mock("../../app/providers.js", () => ({ useOptionalApiClients: () => ({ clients: { channels: mocks.client } }) }));

let root: Root;
let container: HTMLDivElement;
let connections: ChannelConnection[];
let qrGeneration: number;
let client: {
  listDefinitions: ReturnType<typeof vi.fn>;
  listConnections: ReturnType<typeof vi.fn>;
  connect: ReturnType<typeof vi.fn>;
  pollConnect: ReturnType<typeof vi.fn>;
  cancelPendingConnect: ReturnType<typeof vi.fn>;
  disconnect: ReturnType<typeof vi.fn>;
};
const definitions: ChannelDefinition[] = [
  { id: "feishu", runtimeChannel: "feishu", name: "Feishu", authKind: "form", enabled: true, capabilities: ["receiveText", "sendText"], fields: [
    { key: "appId", label: "App ID", kind: "text", required: true },
    { key: "appSecret", label: "App Secret", kind: "secret", required: true }
  ] },
  { id: "wechat", runtimeChannel: "weixin", name: "WeChat", authKind: "qrCode", enabled: true, capabilities: ["receiveText", "sendText"], fields: [] }
];
function connected(provider: ChannelProvider): ChannelConnection {
  return { id: provider, provider, runtimeChannel: provider === "wechat" ? "weixin" : provider, status: "connected", running: true, displayName: provider, lastError: null };
}
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  connections = [];
  qrGeneration = 0;
  client = {
    listDefinitions: vi.fn(async () => ({ channels: definitions })),
    listConnections: vi.fn(async () => ({ connections: [...connections] })),
    connect: vi.fn(async (provider: ChannelProvider) => {
      if (provider === "wechat") return { status: "pendingQr", connectionId: provider, pollToken: `qr-${++qrGeneration}`, qrCodeDataUrl: "data:image/png;base64,AAAA", expiresAt: new Date(Date.now() + 1000).toISOString() };
      connections = [connected(provider)];
      return { status: "connected", connectionId: provider };
    }),
    pollConnect: vi.fn(async (provider: ChannelProvider) => {
      connections = [connected(provider)];
      return { status: "connected", connectionId: provider };
    }),
    cancelPendingConnect: vi.fn(async () => undefined),
    disconnect: vi.fn(async () => { connections = []; })
  };
  mocks.client = client;
  container = document.createElement("div"); document.body.append(container); root = createRoot(container);
});
afterEach(() => { act(() => root.unmount()); document.body.replaceChildren(); vi.useRealTimers(); vi.unstubAllGlobals(); });
async function render(language: "en-US" | "zh-CN" = "en-US") { await act(async () => root.render(<I18nProvider language={language}><ImConnectionsPage /></I18nProvider>)); }
async function clickText(text: string) {
  const button = [...document.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent?.trim() === text);
  expect(button, text).toBeTruthy(); await act(async () => button!.click());
}
async function open(provider: string) { await act(async () => container.querySelector<HTMLButtonElement>(`button[aria-label^="${provider}"]`)!.click()); }
async function setInput(index: number, value: string) {
  const input = document.querySelectorAll<HTMLInputElement>('[role="dialog"] input:not([type="checkbox"])')[index]!;
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
  await act(async () => input.dispatchEvent(new Event("input", { bubbles: true })));
}

const guidedChannels: Array<{ definition: ChannelDefinition; name: [string, string]; before: [string, string]; after: [string, string] }> = [
  { definition: definitions[0]!, name: ["Feishu", "飞书"], before: ["Feishu developer console", "飞书开放平台"], after: ["Open the connected bot", "打开刚连接的机器人对话"] },
  { definition: { id: "dingtalk", runtimeChannel: "dingtalk", name: "DingTalk", authKind: "form", enabled: true, capabilities: ["receiveText", "sendText"], fields: [
    { key: "clientId", label: "Client ID", kind: "text", required: true },
    { key: "clientSecret", label: "Client Secret", kind: "secret", required: true }
  ] }, name: ["DingTalk", "钉钉"], before: ["select Stream mode", "选择 Stream 接收模式"], after: ["Open a direct chat", "打开机器人的单聊"] },
  { definition: definitions[1]!, name: ["WeChat", "微信"], before: ["checked automatically", "自动检测连接结果"], after: ["Return to WeChat", "返回手机微信"] },
  { definition: { id: "telegram", runtimeChannel: "telegram", name: "Telegram", authKind: "form", enabled: true, capabilities: ["receiveText", "sendText"], fields: [
    { key: "token", label: "Bot Token", kind: "secret", required: true }
  ] }, name: ["Telegram", "Telegram"], before: ["send /newbot", "发送 /newbot"], after: ["press Start", "点击「开始」"] },
  { definition: { id: "discord", runtimeChannel: "discord", name: "Discord", authKind: "form", enabled: true, capabilities: ["receiveText", "sendText"], fields: [
    { key: "token", label: "Bot Token", kind: "secret", required: true }
  ] }, name: ["Discord", "Discord"], before: ["Message Content Intent", "Message Content Intent"], after: ["Send the bot a direct message", "向机器人发私信"] },
  { definition: { id: "imessage", runtimeChannel: "imessage", name: "iMessage", authKind: "local", enabled: true, capabilities: ["receiveText", "sendText"], fields: [] },
    name: ["iMessage", "iMessage"], before: ["Sign in to iMessage", "「信息」App 登录 iMessage"], after: ["macOS prompts for permission", "macOS 授权提示"] }
];

it.each(guidedChannels.flatMap(item => (["en-US", "zh-CN"] as const).map((language, locale) => ({ ...item, language, locale }))))(
  "guides $definition.id setup and the next message in $language without an extra approval",
  async ({ definition, name, before, after, language, locale }) => {
    client.listDefinitions.mockResolvedValue({ channels: [definition] });
    await render(language);
    await open(name[locale]!);
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain(before[locale]);
    expect(document.body.textContent).not.toMatch(/配对|Pairing|批准发送者|approved sender/iu);
    if (definition.id === "imessage") {
      expect(document.querySelectorAll('[role="dialog"] input:not([type="checkbox"])')).toHaveLength(0);
      expect(document.querySelector('[role="dialog"]')?.textContent).toContain(locale === 0 ? "Full Disk Access" : "完全磁盘访问");
    }
    if (definition.authKind === "qrCode") {
      await clickText(locale === 0 ? "Check connection now" : "立即检查连接结果");
      expect(client.pollConnect).toHaveBeenCalledWith(definition.id, "qr-1");
    } else {
      for (let index = 0; index < definition.fields.length; index++) await setInput(index, "channel-value");
      await clickText(locale === 0 ? "Connect " + name[locale] : "连接 " + name[locale]);
      expect(client.connect).toHaveBeenCalledWith(definition.id, Object.fromEntries(definition.fields.map(field => [field.key, "channel-value"])));
    }
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain(after[locale]);
    expect(document.body.textContent).not.toMatch(/配对|Pairing|批准发送者|approved sender/iu);
  }
);

it("detects phone confirmation automatically without requiring the QR action button", async () => {
  vi.useFakeTimers();
  client.connect.mockResolvedValue({ status: "pendingQr", connectionId: "wechat", pollToken: "phone-scan", qrCodeDataUrl: "data:image/png;base64,AAAA", expiresAt: new Date(Date.now() + 60_000).toISOString() });
  await render();
  await open("WeChat");
  await act(async () => { await vi.advanceTimersByTimeAsync(2_500); });
  expect(client.pollConnect).toHaveBeenCalledExactlyOnceWith("wechat", "phone-scan");
  expect(document.querySelector('[role="dialog"]')?.textContent).toContain("Return to WeChat");
  expect(document.querySelector('[role="dialog"] img.connect-modal-qr-image')).toBeNull();
});

it("keeps the platform error and entered credentials when returning to setup", async () => {
  client.listDefinitions.mockResolvedValue({ channels: [guidedChannels[3]!.definition] });
  client.connect.mockRejectedValue(new Error("Telegram getMe failed (401)"));
  await render();
  await open("Telegram");
  await setInput(0, "invalid-token");
  await clickText("Connect Telegram");
  expect(document.querySelector('[role="alert"]')?.textContent).toContain("Telegram getMe failed (401)");
  expect(document.querySelector('[role="alert"]')?.textContent).toBe("Telegram getMe failed (401)");
  await clickText("Continue setup");
  expect(document.querySelector<HTMLInputElement>('[role="dialog"] input:not([type="checkbox"])')?.value).toBe("invalid-token");
  expect(document.querySelector('[role="dialog"]')?.textContent).toContain("send /newbot");
});

it("does not mislabel a Feishu credential failure as a permission-scope failure", async () => {
  connections = [{ ...connected("feishu"), status: "error", running: false, lastError: "Feishu App ID is invalid" }];
  await render();
  await open("Feishu");
  expect(document.querySelector('[role="alert"]')?.textContent).toContain("Feishu App ID is invalid");
  expect(document.querySelector('[role="dialog"]')?.textContent).not.toContain("Insufficient bot permissions");
});

it("uses the upstream dialog while retaining required employee credentials and the real connect/disconnect client", async () => {
  await render(); await open("Feishu");
  expect(document.querySelector('[role="dialog"]')?.className).toContain("max-w-[460px]");
  expect(document.querySelectorAll('[role="dialog"] input:not([type="checkbox"])')).toHaveLength(2);
  await clickText("Connect Feishu");
  expect(client.connect).not.toHaveBeenCalled();
  expect(document.querySelector('[role="alert"]')?.textContent).toContain("required channel field");
  await clickText("Continue setup");
  await setInput(0, " app-1 "); await setInput(1, " secret-1 ");
  await clickText("Connect Feishu");
  expect(client.connect).toHaveBeenCalledWith("feishu", { appId: "app-1", appSecret: "secret-1" });
  expect(document.querySelector('[role="dialog"]')?.textContent).toContain("Manage Feishu");
  await clickText("Disconnect");
  expect(client.disconnect).toHaveBeenCalledWith("feishu");
  expect(document.querySelectorAll('[role="dialog"] input:not([type="checkbox"])')).toHaveLength(2);
});
it("keeps QR auto-start, scan confirmation, and cancellation through the employee controller", async () => {
  await render(); await open("WeChat");
  expect(client.connect).toHaveBeenCalledWith("wechat", {});
  expect(document.querySelector('[role="dialog"] img.connect-modal-qr-image')).not.toBeNull();
  await clickText("Check connection now");
  expect(client.pollConnect).toHaveBeenCalledWith("wechat", "qr-1");
  expect(document.querySelector('[role="dialog"]')?.textContent).toContain("Manage WeChat");
  await act(async () => document.querySelector<HTMLButtonElement>('[aria-label="Close"]')!.click());
  expect(client.cancelPendingConnect).not.toHaveBeenCalled();
  connections = [];
  await render();
  // A fresh pending connection has an explicit cancellation path.
  await act(async () => root.unmount()); root = createRoot(container);
  await render(); await open("WeChat");
  await act(async () => document.querySelector<HTMLButtonElement>('[aria-label="Close"]')!.click());
  expect(client.cancelPendingConnect).toHaveBeenCalledWith("wechat");
});
it("keeps the existing three automatic QR replacements and manual refresh after expiry", async () => {
  vi.useFakeTimers();
  await render(); await open("WeChat");
  for (let count = 0; count < 4; count++) await act(async () => { await vi.advanceTimersByTimeAsync(1001); });
  expect(client.connect).toHaveBeenCalledTimes(4);
  expect(document.querySelector(".connect-modal-qr-frame")?.className).toContain("is-expired");
  await act(async () => document.querySelector<HTMLButtonElement>('[aria-label="Refresh QR code"]')!.click());
  expect(client.connect).toHaveBeenCalledTimes(5);
  expect(document.querySelector(".connect-modal-qr-frame")?.className).not.toContain("is-expired");
});

it("offers Feishu's source QR flow and retains real manual credentials", async () => {
  client.listDefinitions.mockResolvedValue({ channels: definitions.map(item => item.id === "feishu" ? { ...item, authKind: "qrCode" } : item) });
  client.connect.mockImplementation(async (provider, input) => {
    if (provider === "feishu" && !input.appId) return { status: "pendingQr", connectionId: "feishu", pollToken: "feishu-code", qrCodeDataUrl: "data:image/png;base64,AAAA", expiresAt: new Date(Date.now() + 60_000).toISOString() };
    connections = [connected(provider)]; return { status: "connected", connectionId: provider };
  });
  await render(); await open("Feishu");
  expect(client.connect).toHaveBeenCalledExactlyOnceWith("feishu", {});
  expect(document.querySelector('[role="dialog"] img.connect-modal-qr-image')).not.toBeNull();
  expect(document.querySelectorAll('[role="dialog"] input:not([type="checkbox"])')).toHaveLength(0);
  await clickText("Already have a Feishu app? Enter App ID / Secret");
  expect(client.cancelPendingConnect).toHaveBeenCalledExactlyOnceWith("feishu");
  expect(document.querySelectorAll('[role="dialog"] input:not([type="checkbox"])')).toHaveLength(2);
  await clickText("Connect Feishu");
  expect(client.connect).toHaveBeenCalledTimes(1);
  await clickText("Continue setup");
  await clickText("Create and connect via QR");
  expect(client.connect).toHaveBeenCalledTimes(2);
  expect(client.connect).toHaveBeenLastCalledWith("feishu", {});
  expect(document.querySelector('[role="dialog"] img.connect-modal-qr-image')).not.toBeNull();
  await clickText("Check connection now");
  expect(client.pollConnect).toHaveBeenCalledWith("feishu", "feishu-code");
  expect(document.querySelector('[role="dialog"]')?.textContent).toContain("Manage Feishu");
});

it("omits the connection-scope note from every channel dialog", async () => {
  const channels: ChannelDefinition[] = [
    { id: "feishu", runtimeChannel: "feishu", name: "Feishu", authKind: "qrCode", enabled: true, capabilities: ["receiveText", "sendText"], fields: [] },
    { id: "dingtalk", runtimeChannel: "dingtalk", name: "DingTalk", authKind: "form", enabled: true, capabilities: ["receiveText", "sendText"], fields: [
      { key: "clientId", label: "Client ID", kind: "text", required: true },
      { key: "clientSecret", label: "Client Secret", kind: "secret", required: true }
    ] },
    { id: "wechat", runtimeChannel: "weixin", name: "WeChat", authKind: "qrCode", enabled: true, capabilities: ["receiveText", "sendText"], fields: [] },
    { id: "telegram", runtimeChannel: "telegram", name: "Telegram", authKind: "form", enabled: true, capabilities: ["receiveText", "sendText"], fields: [
      { key: "token", label: "Bot Token", kind: "secret", required: true }
    ] },
    { id: "discord", runtimeChannel: "discord", name: "Discord", authKind: "form", enabled: true, capabilities: ["receiveText", "sendText"], fields: [
      { key: "token", label: "Bot Token", kind: "secret", required: true }
    ] },
    { id: "imessage", runtimeChannel: "imessage", name: "iMessage", authKind: "local", enabled: true, capabilities: ["receiveText", "sendText"], fields: [] }
  ];
  client.listDefinitions.mockResolvedValue({ channels });
  await render();
  for (const name of ["Feishu", "DingTalk", "WeChat", "Telegram", "Discord", "iMessage"]) {
    await open(name);
    const dialog = document.querySelector('[role="dialog"]');
    expect(dialog, name).toBeTruthy();
    expect(dialog?.querySelector(".connect-modal-scope"), name).toBeNull();
    expect(dialog?.textContent, name).not.toMatch(/Connection scope|连接范围/);
    await act(async () => document.querySelector<HTMLButtonElement>('[aria-label="Close"]')!.click());
  }
});

function withOfficeBridge(initialStatus: OfficeIntegrationState["status"] = "notInstalled") {
  let state: OfficeIntegrationState = { provider: "feishu", status: initialStatus, cliName: "lark-cli" };
  const bridge = {
    getState: vi.fn(async (provider: OfficeProvider) => ({ ...state, provider })),
    start: vi.fn(async () => (state = { ...state, status: "authorizing", authorizationUrl: "https://open.feishu.cn/authorize" })),
    cancel: vi.fn(async () => (state = { ...state, status: "needsAuthorization", authorizationUrl: undefined })),
    disable: vi.fn(async () => (state = { ...state, status: "disabled" }))
  };
  for (const provider of ["feishu", "dingtalk", "wecom"] as const) {
    Object.assign(client, { [provider + "Office"]: (action: "state" | "start" | "cancel" | "disable", options?: unknown) => {
      const call = action === "state" ? bridge.getState : bridge[action];
      return Reflect.apply(call, bridge, options ? [provider, options] : [provider]);
    } });
  }
  return { bridge, setState: (next: Partial<OfficeIntegrationState>) => { state = { ...state, ...next }; } };
}

it("selects CLI setup by default and honors opting out before connecting", async () => {
  const { bridge } = withOfficeBridge();
  await render(); await open("Feishu");
  const checkbox = document.querySelector<HTMLInputElement>('[role="dialog"] input[type="checkbox"]')!;
  expect(checkbox.checked).toBe(true);
  expect(checkbox.className).toContain("memmy-checkbox");
  await act(async () => checkbox.click());
  await setInput(0, "app-1"); await setInput(1, "secret-1");
  await clickText("Connect Feishu");
  expect(bridge.start).not.toHaveBeenCalled();
  expect(client.disconnect).not.toHaveBeenCalled();
});

it.each((["feishu", "dingtalk", "wecom"] as const).flatMap((provider) => [false, true].map((selected) => ({ provider, selected }))))(
  "automatically shows the $provider QR and honors the CLI choice ($selected) while waiting",
  async ({ provider, selected }) => {
    vi.useFakeTimers();
    const { bridge, setState } = withOfficeBridge();
    const name = { feishu: "Feishu", dingtalk: "DingTalk", wecom: "WeCom" }[provider];
    setState({ provider });
    client.listDefinitions.mockResolvedValue({ channels: [{ ...definitions[0]!, id: provider, runtimeChannel: provider, name, authKind: "qrCode" }] });
    client.connect.mockResolvedValue({ status: "pendingQr", connectionId: provider, pollToken: `${provider}-code`, qrCodeDataUrl: "data:image/png;base64,AAAA", expiresAt: new Date(Date.now() + 60_000).toISOString() });
    await render(); await open(name);
    expect(client.connect).toHaveBeenCalledExactlyOnceWith(provider, {});
    expect(document.querySelector('[role="dialog"] img.connect-modal-qr-image')).not.toBeNull();
    const panel = document.querySelector('[role="dialog"] .im-office-panel')!;
    expect(panel.parentElement?.lastElementChild).toBe(panel);
    const checkbox = panel.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
    expect(checkbox.checked).toBe(true);
    if (!selected) await act(async () => checkbox.click());
    expect(checkbox.checked).toBe(selected);
    expect(document.querySelectorAll('[role="dialog"] .im-office-panel')).toHaveLength(1);
    expect(bridge.start).not.toHaveBeenCalled();
    await act(async () => { await vi.advanceTimersByTimeAsync(2_500); });
    expect(client.pollConnect).toHaveBeenCalledExactlyOnceWith(provider, `${provider}-code`);
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain(`Manage ${name}`);
    if (selected) expect(bridge.start).toHaveBeenCalledExactlyOnceWith(provider);
    else expect(bridge.start).not.toHaveBeenCalled();
    expect(client.disconnect).not.toHaveBeenCalled();
  }
);

it("continues CLI authorization after IM connects and restores it after closing", async () => {
  vi.useFakeTimers();
  const { bridge, setState } = withOfficeBridge();
  await render(); await open("Feishu");
  await setInput(0, "app-1"); await setInput(1, "secret-1");
  await clickText("Connect Feishu");
  expect(bridge.start).toHaveBeenCalledExactlyOnceWith("feishu");
  expect(document.querySelector('[role="dialog"]')?.textContent).toContain("Waiting for authorization");
  await clickText("Continue later");
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  expect(bridge.cancel).not.toHaveBeenCalled();
  await open("Feishu");
  expect(document.querySelector('[role="dialog"]')?.textContent).toContain("Waiting for authorization");
  setState({ status: "partial", identity: "user", accountLabel: "Test user", capabilities: [{ id: "calendar", status: "available" }, { id: "documents", status: "needsAuthorization" }] });
  await act(async () => { await vi.advanceTimersByTimeAsync(2_000); });
  expect(document.querySelector('[role="dialog"]')?.textContent).toContain("Some office tools available");
  expect(document.querySelector('[role="dialog"]')?.textContent).toContain("Using your account");
  await clickText("Disable office tools");
  expect(bridge.disable).toHaveBeenCalledExactlyOnceWith("feishu");
  expect(client.disconnect).not.toHaveBeenCalled();
  expect(document.querySelector('[role="dialog"]')?.textContent).toContain("Open the connected bot");
});

it("cancels only the active office setup and lets the user resume authorization", async () => {
  const { bridge } = withOfficeBridge("authorizing");
  connections = [connected("feishu")];
  await render(); await open("Feishu");
  await clickText("Cancel setup");
  expect(bridge.cancel).toHaveBeenCalledExactlyOnceWith("feishu");
  expect(client.cancelPendingConnect).not.toHaveBeenCalled();
  expect(client.disconnect).not.toHaveBeenCalled();
  await clickText("Continue authorization");
  expect(bridge.start).toHaveBeenCalledExactlyOnceWith("feishu");
});

it.each(["ready", "partial"] as const)("lets a connected Feishu account adjust authorization from %s", async (status) => {
  const { bridge, setState } = withOfficeBridge(status);
  setState({ identity: "user", accountLabel: "Connected user" });
  connections = [connected("feishu")];
  await render(); await open("Feishu");
  expect(document.querySelector('[role="dialog"]')?.textContent).toContain("Step 2 · Personal office tools");
  expect([...document.querySelectorAll("button")].some(button => button.textContent === "Continue authorization")).toBe(false);
  await clickText("Adjust authorization");
  expect(bridge.start).toHaveBeenCalledExactlyOnceWith("feishu", { reauthorize: true });
  expect(client.disconnect).not.toHaveBeenCalled();
});

it.each(["ready", "partial"] as const)("refreshes an open %s office panel and stops polling when closed", async (status) => {
  vi.useFakeTimers();
  const { bridge, setState } = withOfficeBridge(status);
  connections = [connected("feishu")];
  await render(); await open("Feishu");
  bridge.getState.mockClear();
  setState({ status: "ready", capabilities: [{ id: "messages", status: "available" }] });
  await act(async () => { await vi.advanceTimersByTimeAsync(4_999); });
  expect(bridge.getState).not.toHaveBeenCalled();
  await act(async () => { await vi.advanceTimersByTimeAsync(1); });
  expect(bridge.getState).toHaveBeenCalledExactlyOnceWith("feishu");
  expect(document.querySelector('[role="dialog"]')?.textContent).toContain("Office connected");
  const card = container.querySelector<HTMLButtonElement>('button[aria-label^="Feishu"]')!;
  expect(card.getAttribute("aria-label")).toContain("Office connected");
  expect(card.title).toContain("Office connected");
  await act(async () => document.querySelector<HTMLButtonElement>('[aria-label="Close"]')!.click());
  bridge.getState.mockClear();
  await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
  expect(bridge.getState).not.toHaveBeenCalled();
});

it("does not overlap office status reads while a previous read is still pending", async () => {
  vi.useFakeTimers();
  const { bridge } = withOfficeBridge("authorizing");
  connections = [connected("feishu")];
  await render(); await open("Feishu");
  let resolve!: (state: OfficeIntegrationState) => void;
  bridge.getState.mockImplementation(() => new Promise(done => { resolve = done; }));
  bridge.getState.mockClear();
  await act(async () => { await vi.advanceTimersByTimeAsync(2_000); });
  await act(async () => { await vi.advanceTimersByTimeAsync(6_000); });
  expect(bridge.getState).toHaveBeenCalledExactlyOnceWith("feishu");
  await act(async () => resolve({ provider: "feishu", status: "ready", cliName: "lark-cli" }));
});

it("does not poll or restart a provider while its adjustment request is pending", async () => {
  vi.useFakeTimers();
  const { bridge, setState } = withOfficeBridge("ready");
  connections = [connected("feishu")];
  await render(); await open("Feishu");
  let resolve!: (state: OfficeIntegrationState) => void;
  bridge.start.mockImplementation(() => new Promise(done => { resolve = done; }));
  bridge.getState.mockClear();
  await clickText("Adjust authorization");
  await clickText("Adjust authorization");
  await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
  expect(bridge.start).toHaveBeenCalledExactlyOnceWith("feishu", { reauthorize: true });
  expect(bridge.getState).not.toHaveBeenCalled();
  setState({ status: "authorizing" });
  await act(async () => resolve({ provider: "feishu", status: "authorizing", cliName: "lark-cli" }));
});

it("labels the Feishu bot QR and personal office QR as separate steps", async () => {
  const { bridge, setState } = withOfficeBridge();
  client.listDefinitions.mockResolvedValue({ channels: [{ ...definitions[0]!, authKind: "qrCode" }] });
  client.connect.mockResolvedValue({ status: "pendingQr", connectionId: "feishu", pollToken: "bot-registration", qrCodeDataUrl: "data:image/png;base64,AAAA", expiresAt: new Date(Date.now() + 60_000).toISOString() });
  bridge.start.mockImplementation(async () => {
    setState({ status: "authorizing", authorizationUrl: "https://open.feishu.cn/authorize", qrCodeDataUrl: "data:image/png;base64,BBBB" });
    return bridge.getState("feishu");
  });
  await render(); await open("Feishu");
  expect(client.connect).toHaveBeenCalledExactlyOnceWith("feishu", {});
  expect(document.querySelector('[role="dialog"]')?.textContent).toContain("Step 1 · Connect the Feishu bot");
  expect(document.querySelector('img[alt="Feishu bot connection QR code"]')).not.toBeNull();
  await clickText("Check connection now");
  expect(document.querySelector('[role="dialog"]')?.textContent).toContain("Step 2 · Personal office tools");
  expect(document.querySelector('img[alt="Feishu personal office authorization QR code"]')).not.toBeNull();
  expect(document.querySelector('img[alt="Feishu bot connection QR code"]')).toBeNull();
});

it("displays and copies DingTalk's device user code without changing the connected bot", async () => {
  const { setState } = withOfficeBridge("authorizing");
  setState({ provider: "dingtalk", cliName: "dws", authorizationUserCode: "AB12CD34", qrCodeDataUrl: "data:image/png;base64,AAAA" });
  client.listDefinitions.mockResolvedValue({ channels: [guidedChannels[1]!.definition] });
  connections = [connected("dingtalk")];
  const writeText = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue(undefined);
  try {
    await render(); await open("DingTalk");
    expect(document.querySelector('.im-office-device-code code')?.textContent).toBe("AB12CD34");
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain("enter this 8-character code");
    await clickText("Copy authorization code");
    expect(writeText).toHaveBeenCalledExactlyOnceWith("AB12CD34");
    expect(document.querySelector('.im-office-device-code button')?.textContent).toBe("Copied");
    expect(client.disconnect).not.toHaveBeenCalled();
  } finally { writeText.mockRestore(); }
});

it("offers DingTalk office permission authorization before a business task and distinguishes its consent QR", async () => {
  const { bridge, setState } = withOfficeBridge("ready");
  setState({ provider: "dingtalk", cliName: "dws", capabilities: [{ id: "messages", status: "unknown" }, { id: "calendar", status: "unknown" }, { id: "documents", status: "unknown" }] });
  client.listDefinitions.mockResolvedValue({ channels: [guidedChannels[1]!.definition] });
  connections = [connected("dingtalk")];
  bridge.start.mockImplementation(async () => {
    setState({ status: "authorizing", authorizationStage: "permissions", authorizationUserCode: "EFGH5678", qrCodeDataUrl: "data:image/png;base64,AAAA", authorizationUrl: "https://mcp.dingtalk.com/fe/old#/personalAuthorization?flowId=public-flow" });
    return bridge.getState("dingtalk");
  });
  await render(); await open("DingTalk");
  expect(document.querySelector('.im-office-panel')?.textContent).toContain("Managed by DingTalk");
  expect(document.querySelector('.im-office-panel')?.textContent).not.toContain("Authorize when used");
  await clickText("Authorize office tools");
  expect(bridge.start).toHaveBeenCalledExactlyOnceWith("dingtalk", { reauthorize: true });
  expect(document.querySelector('.im-office-qr figcaption')?.textContent).toContain("confirm the office permissions");
  expect(document.querySelector('.im-office-device-code')).toBeNull();
  expect(client.connect).not.toHaveBeenCalled(); expect(client.disconnect).not.toHaveBeenCalled();
});

it("keeps a successful IM connection when office setup fails", async () => {
  const { bridge } = withOfficeBridge();
  bridge.start.mockRejectedValue(new Error("Error invoking remote method 'memmy:engine-host:im-office:start': Error: Download interrupted"));
  await render(); await open("Feishu");
  await setInput(0, "app-1"); await setInput(1, "secret-1");
  await clickText("Connect Feishu");
  expect(document.querySelector('[role="dialog"]')?.textContent).toContain("Open the connected bot");
  expect(document.querySelector('[role="alert"]')?.textContent).toBe("Download interrupted");
  expect(client.disconnect).not.toHaveBeenCalled();
});

it("shows the platform connection error without Electron's transport wrapper", async () => {
  client.listDefinitions.mockResolvedValue({ channels: [guidedChannels[1]!.definition] });
  client.connect.mockRejectedValue(new Error("Error invoking remote method 'memmy:engine-host:im:connect': Error: DingTalk authorization expired. Scan again."));
  await render(); await open("DingTalk");
  await setInput(0, "bot-id"); await setInput(1, "bot-secret");
  await clickText("Connect DingTalk");
  expect(document.querySelector('[role="alert"]')?.textContent).toBe("DingTalk authorization expired. Scan again.");
  expect(client.disconnect).not.toHaveBeenCalled();
});

it.each(["zh-CN", "en-US"] as const)("explains WeCom preauthorization without claiming unknown permissions in %s", async (language) => {
  const { bridge, setState } = withOfficeBridge("ready");
  setState({ provider: "wecom", cliName: "wecom-cli", identity: "bot", capabilities: [{ id: "messages", status: "unknown" }, { id: "calendar", status: "unknown" }] });
  client.listDefinitions.mockResolvedValue({ channels: [{ id: "wecom", name: "WeCom", runtimeChannel: "wecom", authKind: "qrCode", enabled: true, fields: [], capabilities: ["receiveText", "sendText"] }] });
  connections = [connected("wecom")];
  await render(language); await open(language === "zh-CN" ? "企业微信" : "WeCom");
  const panel = document.querySelector('.im-office-panel')!;
  expect(panel.textContent).toContain(language === "zh-CN" ? "在企微中管理" : "Manage in WeCom");
  expect(panel.textContent).toContain(language === "zh-CN" ? "可在企业微信的机器人设置中提前授权。" : "You can grant permissions in the bot’s WeCom settings beforehand.");
  expect(panel.textContent).not.toContain(language === "zh-CN" ? "调整授权" : "Adjust authorization");
  const details = panel.querySelector('details')!;
  await act(async () => details.querySelector('summary')!.click());
  expect(details.open).toBe(true);
  expect(details.textContent).toContain(language === "zh-CN" ? "可使用权限 → 去授权" : "Available permissions → Authorize");
  expect(details.querySelector('a')?.href).toBe("https://open.work.weixin.qq.com/help2/pc/21676");
  expect(bridge.start).not.toHaveBeenCalled();
});

it.each(["wecom", "dingtalk"] as const)("switches %s from QR setup to a working existing-bot form", async (provider) => {
  const name = provider === "wecom" ? "WeCom" : "DingTalk";
  const fields = provider === "wecom" ? ["botId", "secret"] : ["clientId", "clientSecret"];
  client.listDefinitions.mockResolvedValue({ channels: [{ id: provider, runtimeChannel: provider, name, authKind: "qrCode", enabled: true, capabilities: ["receiveText", "sendText"], fields: fields.map((key, index) => ({ key, label: key, kind: index === 0 ? "text" : "secret", required: true })) }] });
  client.connect.mockImplementation(async (provider, input) => {
    if (!input[fields[0]!]) return { status: "pendingQr", connectionId: provider, pollToken: "bot-code", qrCodeDataUrl: "data:image/png;base64,AAAA" };
    connections = [connected(provider)]; return { status: "connected", connectionId: provider };
  });
  await render(); await open(name);
  expect(document.querySelectorAll('[role="dialog"] input:not([type="checkbox"])')).toHaveLength(0);
  expect(client.connect).toHaveBeenCalledExactlyOnceWith(provider, {});
  await clickText(`Already have a ${name} bot? Enter its credentials`);
  expect(client.cancelPendingConnect).toHaveBeenCalledExactlyOnceWith(provider);
  expect(document.querySelectorAll('[role="dialog"] input:not([type="checkbox"])')).toHaveLength(2);
  await setInput(0, "existing-bot"); await setInput(1, "existing-secret");
  await clickText(`Connect ${name}`);
  expect(client.connect).toHaveBeenCalledTimes(2);
  expect(client.connect).toHaveBeenLastCalledWith(provider, { [fields[0]!]: "existing-bot", [fields[1]!]: "existing-secret" });
});

it.each(["feishu", "dingtalk", "wecom"] as const)("lets %s switch to manual setup before its QR arrives", async (provider) => {
  withOfficeBridge();
  const name = { feishu: "Feishu", dingtalk: "DingTalk", wecom: "WeCom" }[provider];
  client.listDefinitions.mockResolvedValue({ channels: [{ ...definitions[0]!, id: provider, runtimeChannel: provider, name, authKind: "qrCode" }] });
  let finish!: (response: unknown) => void;
  client.connect.mockImplementation(() => new Promise(resolve => { finish = resolve; }));
  await render(); await open(name);
  expect(client.connect).toHaveBeenCalledExactlyOnceWith(provider, {});
  expect(document.querySelector('[role="status"]')?.textContent).toContain("Loading QR code");
  const checkbox = document.querySelector<HTMLInputElement>('[role="dialog"] input[type="checkbox"]')!;
  expect(checkbox.checked).toBe(true);
  await act(async () => checkbox.click());
  await clickText(provider === "feishu" ? "Already have a Feishu app? Enter App ID / Secret" : `Already have a ${name} bot? Enter its credentials`);
  expect(client.cancelPendingConnect).toHaveBeenCalledExactlyOnceWith(provider);
  await act(async () => finish({ status: "pendingQr", connectionId: provider, pollToken: "stale", qrCodeDataUrl: "data:image/png;base64,AAAA" }));
  expect(document.querySelector('[role="dialog"] img.connect-modal-qr-image')).toBeNull();
  expect(document.querySelectorAll('[role="dialog"] input:not([type="checkbox"])')).toHaveLength(2);
  expect(document.querySelector<HTMLInputElement>('[role="dialog"] input[type="checkbox"]')?.checked).toBe(false);
  expect(client.cancelPendingConnect).toHaveBeenCalledTimes(1);
});

it("waits for cancellation on reopen and ignores the earlier QR response", async () => {
  client.listDefinitions.mockResolvedValue({ channels: [{ ...definitions[0]!, authKind: "qrCode" }] });
  let finishOld!: (response: unknown) => void;
  let finishCancel!: () => void;
  client.connect.mockImplementationOnce(() => new Promise(resolve => { finishOld = resolve; }))
    .mockResolvedValue({ status: "pendingQr", connectionId: "feishu", pollToken: "fresh", qrCodeDataUrl: "data:image/png;base64,BBBB" });
  client.cancelPendingConnect.mockImplementationOnce(() => new Promise<void>(resolve => { finishCancel = resolve; }));
  await render(); await open("Feishu");
  await act(async () => document.querySelector<HTMLButtonElement>('[aria-label="Close"]')!.click());
  await open("Feishu");
  expect(client.connect).toHaveBeenCalledTimes(1);
  await act(async () => finishCancel());
  expect(client.connect).toHaveBeenCalledTimes(2);
  await act(async () => finishOld({ status: "pendingQr", connectionId: "feishu", pollToken: "stale", qrCodeDataUrl: "data:image/png;base64,AAAA" }));
  expect(document.querySelector<HTMLImageElement>('[role="dialog"] img.connect-modal-qr-image')?.getAttribute("src")).toBe("data:image/png;base64,BBBB");
  expect(client.cancelPendingConnect).toHaveBeenCalledTimes(1);
  await clickText("Check connection now");
  expect(client.pollConnect).toHaveBeenCalledExactlyOnceWith("feishu", "fresh");
});

it.each(["feishu", "dingtalk", "wecom"] as const)("manages connected %s without creating a QR and auto-starts only after reopening a disconnected channel", async (provider) => {
  const name = { feishu: "Feishu", dingtalk: "DingTalk", wecom: "WeCom" }[provider];
  client.listDefinitions.mockResolvedValue({ channels: [{ ...definitions[0]!, id: provider, runtimeChannel: provider, name, authKind: "qrCode" }] });
  connections = [connected(provider)];
  client.connect.mockResolvedValue({ status: "pendingQr", connectionId: provider, pollToken: "reconnect", qrCodeDataUrl: "data:image/png;base64,AAAA" });
  await render(); await open(name);
  expect(document.querySelector('[role="dialog"]')?.textContent).toContain(`Manage ${name}`);
  expect(client.connect).not.toHaveBeenCalled();
  await clickText("Disconnect");
  expect(client.connect).not.toHaveBeenCalled();
  await act(async () => document.querySelector<HTMLButtonElement>('[aria-label="Close"]')!.click());
  await open(name);
  expect(client.connect).toHaveBeenCalledExactlyOnceWith(provider, {});
  expect(document.querySelector('[role="dialog"] img.connect-modal-qr-image')).not.toBeNull();
});
