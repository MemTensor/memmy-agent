import { afterEach, expect, it, vi } from "vitest";
import { createChannelAdmin } from "../../../src/entrypoints/frontend-bridge/channels-api.js";
const state = vi.hoisted(() => ({ owner: "alice", poll: vi.fn(), cancel: vi.fn() }));
vi.mock("../../../src/config/loader.js", async importOriginal => ({
  ...await importOriginal<object>(), loadConfig: () => ({ app: { userId: state.owner } })
}));
vi.mock("../../../src/integrations/channels/providers/dingtalk/registration.js", () => ({
  DingtalkRegistration: class {
    start = async () => ({ status: "pendingQr", pollToken: "scan" });
    poll = state.poll;
    cancel = state.cancel;
  }
}));
afterEach(() => { state.owner = "alice"; state.poll.mockReset(); state.cancel.mockReset(); });
it("does not let a different signed-in user complete a previous user's scan", async () => {
  const admin = createChannelAdmin({} as any);
  await admin.dingtalkLogin("start");
  state.owner = "bob";
  expect(await admin.dingtalkLogin("poll", "scan")).toEqual({ status: "expired" });
  expect(state.poll).not.toHaveBeenCalled(); expect(state.cancel).toHaveBeenCalledOnce();
});
it("discards credentials when the account changes during a pending poll", async () => {
  const admin = createChannelAdmin({} as any);
  await admin.dingtalkLogin("start");
  let finish!: (value: any) => void;
  state.poll.mockImplementation(() => new Promise(resolve => { finish = resolve; }));
  const result = admin.dingtalkLogin("poll", "scan");
  state.owner = "bob";
  finish({ status: "connected", credentials: { clientId: "alice-bot", clientSecret: "private-secret" } });
  expect(await result).toEqual({ status: "expired" });
});
