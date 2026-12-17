// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ConnectChannelModal } from "../components/connect-channel-modal.js";
import { I18nProvider } from "../../../i18n/i18n-provider.js";
import type { ChannelsClient } from "../api/channels-client.js";
import type { OfficeIntegrationState } from "@memmy/local-api-contracts";
import type { IntegrationMeta } from "../../../integrations/integration-meta.js";
import type { IntegrationConnection } from "../../../integrations/connection-state.js";

const channel: IntegrationMeta = {
  slug: "wecom", name: "WeCom", description: "WeCom", category: "Chat", permissionLabel: "Messages",
  authKind: "qrCode", surface: "channel", identity: "channel:wecom", isChannel: true,
};
let root: Root;
let client: ChannelsClient;
const onChanged = vi.fn();
const onClose = vi.fn();
const pending = { status: "pendingQr" as const, connectionId: "channel-wecom-local", pollToken: "scan-1", qrCodeDataUrl: "data:image/png;base64,qr" };
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers();
  root = createRoot(document.createElement("div"));
  onChanged.mockClear(); onClose.mockClear();
  let officeStatus: OfficeIntegrationState["status"] = "notInstalled";
  client = {
    wecomOffice: vi.fn(async (action) => {
      if (action === "start") officeStatus = "ready";
      if (action === "disable") officeStatus = "disabled";
      return { provider: "wecom", cliName: "wecom-cli", version: "1.3.4", status: officeStatus,
        ...(officeStatus === "ready" ? { identity: "bot", accountLabel: "Connected AI bot", capabilities: ["messages", "calendar", "documents"].map(id => ({ id, status: "unknown" as const })) } : {}) };
    }),
    listDefinitions: vi.fn(async () => ({ channels: [] })), listConnections: vi.fn(async () => ({ connections: [] })),
    connect: vi.fn(async () => pending),
    pollConnect: vi.fn(async () => ({ status: "connected", connectionId: "channel-wecom-local" })),
    cancelPendingConnect: vi.fn(async () => undefined),
    disconnect: vi.fn(async () => undefined), reportConnectionEvent: vi.fn(async () => undefined),
  };
});
afterEach(async () => { await act(async () => root.unmount()); document.body.innerHTML = ""; vi.useRealTimers(); vi.unstubAllGlobals(); });
async function render(connection?: IntegrationConnection) {
  await act(async () => root.render(<I18nProvider language="en-US"><ConnectChannelModal open channel={channel} client={client} connection={connection} onClose={onClose} onChanged={onChanged} /></I18nProvider>));
}
async function click(label: string) {
  const button = [...document.querySelectorAll("button")].find(button => button.textContent?.includes(label));
  expect(button).toBeDefined();
  await act(async () => button!.click());
}
it("connects the bot then enables selected office tools, and disables only office tools", async () => {
  await render();
  expect(client.connect).toHaveBeenCalledExactlyOnceWith("wecom", undefined);
  expect(document.querySelector('img[src="data:image/png;base64,qr"]')).not.toBeNull();
  await act(async () => vi.advanceTimersByTimeAsync(3000));
  expect(client.pollConnect).toHaveBeenCalledExactlyOnceWith("wecom", "scan-1");
  expect(document.body.textContent).toContain("Manage WeCom");
  expect(client.wecomOffice).toHaveBeenCalledWith("start", undefined);
  expect(document.body.textContent).toContain("wecom-cli · 1.3.4");
  expect(document.body.textContent).toContain("Connected AI bot");
  expect(document.body.textContent).toContain("Calendar");
  expect(document.body.textContent).toContain("Documents");
  await act(async () => vi.advanceTimersByTimeAsync(6000));
  expect(client.pollConnect).toHaveBeenCalledOnce();
  expect(vi.mocked(client.wecomOffice!).mock.calls.filter(([action]) => action === "start")).toHaveLength(1);
  await click("Disable office tools");
  expect(client.wecomOffice).toHaveBeenCalledWith("disable", undefined);
  expect(client.disconnect).not.toHaveBeenCalled();
});
it("cancels a delayed QR, submits manual credentials and follows authentication refresh", async () => {
  let finish!: (value: typeof pending) => void;
  vi.mocked(client.connect).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  await render();
  await click("Already have a WeCom bot?");
  expect(client.cancelPendingConnect).toHaveBeenCalledExactlyOnceWith("wecom");
  await act(async () => finish(pending));
  expect(document.querySelector('img[src="data:image/png;base64,qr"]')).toBeNull();
  const inputs = document.querySelectorAll('input:not([type="checkbox"])');
  expect(inputs).toHaveLength(2);
  expect(inputs[1]!.type).toBe("password");
  await act(async () => {
    for (const [index, input] of [...inputs].entries()) {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, index === 0 ? " bot " : " secret ");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    }
  });
  vi.mocked(client.connect).mockResolvedValueOnce({ status: "starting", connectionId: pending.connectionId });
  await click("Connect WeCom");
  expect(client.connect).toHaveBeenLastCalledWith("wecom", { botId: "bot", secret: "secret" });
  expect(client.pollConnect).not.toHaveBeenCalled();
  await render({ id: pending.connectionId, toolkit: "wecom", status: "connected" });
  expect(document.body.textContent).toContain("Manage WeCom");
  expect(client.wecomOffice).toHaveBeenCalledWith("start", undefined);
  await click("Disconnect");
  expect(client.disconnect).toHaveBeenCalledOnce();
  expect(client.connect).toHaveBeenCalledTimes(2);
});
it("requires complete manual credentials and offers fallback when QR generation fails", async () => {
  vi.mocked(client.connect).mockRejectedValueOnce(new Error("QR unavailable"));
  await render();
  expect(document.body.textContent).toContain("QR unavailable");
  await click("Already have a WeCom bot?");
  await click("Connect WeCom");
  expect(client.connect).toHaveBeenCalledOnce();
});
it("cancels when closed and ignores a late poll result", async () => {
  let finish!: (value: { status: "connected" }) => void;
  vi.mocked(client.pollConnect).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  await render();
  await act(async () => vi.advanceTimersByTimeAsync(3000));
  await act(async () => (document.querySelector('[aria-label="Close"]') as HTMLButtonElement).click());
  expect(onClose).toHaveBeenCalledOnce();
  expect(client.cancelPendingConnect).toHaveBeenCalledExactlyOnceWith("wecom");
  await act(async () => finish({ status: "connected" }));
  expect(onChanged).toHaveBeenCalledOnce();
});
it("automatically replaces expired QR codes three times, then requires manual renewal", async () => {
  vi.mocked(client.pollConnect).mockResolvedValue({ status: "expired" });
  await render();
  for (let i = 0; i < 4; i++) await act(async () => vi.advanceTimersByTimeAsync(2500));
  expect(client.connect).toHaveBeenCalledTimes(4);
  expect(document.body.textContent).toMatch(/expired/i);
  expect(client.cancelPendingConnect).toHaveBeenCalledExactlyOnceWith("wecom");
  await act(async () => vi.advanceTimersByTimeAsync(5000));
  expect(client.connect).toHaveBeenCalledTimes(4);
  await click("Refresh QR code");
  expect(client.connect).toHaveBeenCalledTimes(5);
});
it("does not register or reconnect when managing an existing bot", async () => {
  await render({ id: pending.connectionId, toolkit: "wecom", status: "connected" });
  expect(client.connect).not.toHaveBeenCalled();
  expect(vi.mocked(client.wecomOffice!).mock.calls.some(([action]) => action === "start")).toBe(false);
  await click("Install and authorize");
  expect(client.wecomOffice).toHaveBeenCalledWith("start", undefined);
  await click("Disconnect");
  expect(client.connect).not.toHaveBeenCalled();
});

it("keeps office setup optional and permits enabling it after connecting", async () => {
  await render();
  await act(async () => (document.querySelector('input[type="checkbox"]') as HTMLInputElement).click());
  await act(async () => vi.advanceTimersByTimeAsync(3000));
  expect(vi.mocked(client.wecomOffice!).mock.calls.some(([action]) => action === "start")).toBe(false);
  await click("Install and authorize");
  expect(client.wecomOffice).toHaveBeenCalledWith("start", undefined);
});

it("keeps the bot connected when office setup fails and allows retry", async () => {
  vi.mocked(client.wecomOffice!).mockImplementation(async action => ({ provider: "wecom", cliName: "wecom-cli", status: action === "start" ? "adminRequired" : "notInstalled", lastError: action === "start" ? "Administrator must enable the CLI" : undefined }));
  await render();
  await act(async () => vi.advanceTimersByTimeAsync(3000));
  expect(document.body.textContent).toContain("Administrator must enable the CLI");
  expect(document.body.textContent).toContain("Manage WeCom");
  await click("Check again");
  expect(vi.mocked(client.wecomOffice!).mock.calls.filter(([action]) => action === "start")).toHaveLength(2);
  expect(client.disconnect).not.toHaveBeenCalled();
});
