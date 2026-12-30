// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ConnectChannelModal } from "../components/connect-channel-modal.js";
import { I18nProvider } from "../../../i18n/i18n-provider.js";
import type { ChannelsClient } from "../api/channels-client.js";
import type { IntegrationMeta } from "../../../integrations/integration-meta.js";

const channel: IntegrationMeta = { slug: "dingtalk", name: "DingTalk", description: "DingTalk", category: "Chat", permissionLabel: "Messages", authKind: "qrCode", surface: "channel", identity: "channel:dingtalk", isChannel: true };
let root: Root;
let client: ChannelsClient;
const pending = { status: "pendingQr" as const, connectionId: "channel-dingtalk-local", pollToken: "scan-1", qrCodeDataUrl: "data:image/png;base64,qr" };
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers();
  root = createRoot(document.createElement("div"));
  let officeStatus: "notInstalled" | "authorizing" = "notInstalled";
  client = {
    listDefinitions: vi.fn(async () => ({ channels: [] })), listConnections: vi.fn(async () => ({ connections: [] })),
    connect: vi.fn(async () => pending), pollConnect: vi.fn(async () => ({ status: "connected", connectionId: pending.connectionId })),
    disconnect: vi.fn(async () => undefined), reportConnectionEvent: vi.fn(async () => undefined),
    dingtalkOffice: vi.fn(async action => { if (action === "start") officeStatus = "authorizing"; return { provider: "dingtalk", cliName: "dws", status: officeStatus }; }),
  };
});
afterEach(async () => { await act(async () => root.unmount()); document.body.innerHTML = ""; vi.useRealTimers(); vi.unstubAllGlobals(); });
async function render(connection?: any) { await act(async () => root.render(<I18nProvider language="en-US"><ConnectChannelModal open channel={channel} client={client} connection={connection} onClose={vi.fn()} onChanged={vi.fn()} /></I18nProvider>)); }
async function click(text: string) {
  const button = [...document.querySelectorAll("button")].find(button => button.textContent?.includes(text));
  expect(button).toBeDefined(); await act(async () => button!.click());
}
it("automatically shows a QR, polls it and starts selected office authorization once connected", async () => {
  await render();
  expect(client.connect).toHaveBeenCalledExactlyOnceWith("dingtalk", undefined);
  expect(document.querySelector('img[src="data:image/png;base64,qr"]')).not.toBeNull();
  await act(async () => vi.advanceTimersByTimeAsync(3000));
  expect(client.pollConnect).toHaveBeenCalledWith("dingtalk", "scan-1");
  expect(client.dingtalkOffice).toHaveBeenCalledWith("start", undefined);
  expect(document.body.textContent).toContain("Waiting for authorization");
});
it("switches to manual credentials before a delayed QR arrives and ignores the old response", async () => {
  let finish!: (value: any) => void;
  vi.mocked(client.connect).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  await render(); await click("Already have a DingTalk bot?");
  expect(client.disconnect).toHaveBeenCalledWith("dingtalk");
  expect(document.querySelector('input[type="password"]')).not.toBeNull();
  await act(async () => finish(pending));
  expect(document.querySelector('img[src="data:image/png;base64,qr"]')).toBeNull();
  const inputs = document.querySelectorAll('input:not([type="checkbox"])');
  await act(async () => {
    for (const [index, input] of [...inputs].entries()) {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, index === 0 ? "app" : "secret");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    }
  });
  await click("Connect DingTalk");
  expect(client.connect).toHaveBeenLastCalledWith("dingtalk", { clientId: "app", clientSecret: "secret" });
});
it("manages an existing connection without a QR or automatically starting office setup", async () => {
  await render({ id: pending.connectionId, toolkit: "dingtalk", status: "connected", label: "DingTalk" });
  expect(client.connect).not.toHaveBeenCalled();
  expect(vi.mocked(client.dingtalkOffice!).mock.calls.some(([action]) => action === "start")).toBe(false);
  await click("Disconnect");
  expect(client.connect).not.toHaveBeenCalled();
});
it("keeps office setup optional", async () => {
  await render();
  const checkbox = document.querySelector('input[type="checkbox"]') as HTMLInputElement;
  await act(async () => checkbox.click());
  await act(async () => vi.advanceTimersByTimeAsync(3000));
  expect(vi.mocked(client.dingtalkOffice!).mock.calls.some(([action]) => action === "start")).toBe(false);
});
