// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { InstalledPlugin, EventCaptureSession } from "@memmy/local-api-contracts";
import type { PluginsClient } from "../../api/plugins-client.js";
import type { MemmyAgentClient } from "../../api/memmy-agent-client.js";
import { ApiRequestError } from "../../api/http.js";
import { I18nProvider } from "../../i18n/i18n-provider.js";
import { dispatchTeachRecordingFinished, pendingTeachRecordingFinish,
  resetTeachRecordingFinishQueueForTests, type TeachRecordingFinishSource } from "../../lib/teach-recording-finished.js";
import { PluginConversationRecording } from "../plugin-conversation-recording.js";

let node: HTMLDivElement, root: Root;
beforeEach(() => { resetTeachRecordingFinishQueueForTests(); (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  node = document.createElement("div"); document.body.appendChild(node); root = createRoot(node); });
afterEach(async () => { await act(async () => root.unmount()); node.remove(); vi.useRealTimers(); });
function fixture(pluginId = "fixture.capture") {
  const plugin = { id: pluginId, version: "0.2.0", state: "active", manifest: { name: "Capture Plugin",
    conversation: { recordingCapabilityId: "capture", recordingSkillId: "capture-start", creatorSkillId: "next-step" },
    skills: [{ id: "capture-start" }], commands: [{ command: "/capture", agentSkillId: "capture-start", capabilityId: "capture" }] } } as InstalledPlugin;
  let session: EventCaptureSession = { schemaVersion: 1, id: "ba1142db-f861-4dca-8bff-f602d492d8db", pluginId, conversationId: "chat-a",
    goal: "记录实际操作", state: "recording", startedAt: new Date(Date.now() - 65_000).toISOString(), endedAt: null, eventCount: 0,
    eventTypes: {}, applications: [], eventsSha256: null, availability: "pending", limitations: [], error: null, ranges: [] };
  let permissionAlert: { required: string[]; restartRequired?: boolean; browserExtension?: boolean } | null = null;
  const onPrompt = vi.fn(async () => true), invoke = vi.fn(async (_pluginId: string, _capability: string, input: any) => {
    const action = input.input.action;
    if (action === "stop" || action === "cancel") session = { ...session, state: action === "stop" ? "ready" : "cancelled", endedAt: new Date().toISOString(),
      eventCount: 3, availability: "available", eventsSha256: "a".repeat(64) };
    const result = { ...session, ...(session.state === "ready" ? { presentation: { message: "插件提供的下一步说明", actions: [{ id: "continue", label: "继续处理", prompt: "$next-step " + session.id }] } } : {}) };
    return { callId: "call", event: { type: "result", output: action === "status" ? { sessions: [result], permissionAlert } : result } };
  });
  const client = { invoke, disable: vi.fn(async () => ({ ...plugin, state: "disabled" })) } as unknown as PluginsClient;
  const render = (conversationId = "chat-a", list: InstalledPlugin[] = [plugin], agentClient?: MemmyAgentClient) => act(async () => root.render(<I18nProvider language="zh-CN"><PluginConversationRecording
    client={client} agentClient={agentClient} plugins={list} conversationId={conversationId} onPrompt={onPrompt} /></I18nProvider>));
  const click = async (label: string) => act(async () => [...node.querySelectorAll("button")].find(button => button.textContent === label)!.click());
  const refresh = (patch: Partial<EventCaptureSession>) => act(async () => { session = { ...session, ...patch }; window.dispatchEvent(new Event("memmy:plugins-changed")); });
  return { plugin, client, invoke, onPrompt, render, click, refresh,
    setPermissionAlert: (next: typeof permissionAlert) => { permissionAlert = next; } };
}
describe("continuing after a Teach Mode recording ends", () => {
  const finish = (id: string, conversationId = "chat-a", state: "finalizing" | "ready" | "failed" = "ready",
    endReason = "recording_controls_stopped", source: TeachRecordingFinishSource = "control") => act(async () => {
    dispatchTeachRecordingFinished({ id, conversationId, state, endReason, eventCount: 3, source },
      state === 'failed' && source === 'interruption' ? '录制中断，检查原因和已录内容' : '录制结束，生成技能');
  });
  it("sends the next message once, and only in the conversation that recorded", async () => {
    const f = fixture("teach-mode"); await f.render();
    await finish("5d4c3b2a-1f0e-4d9c-8b7a-6f5e4d3c2b1a", "chat-b");
    expect(f.onPrompt).not.toHaveBeenCalled();
    const id = "6d4c3b2a-1f0e-4d9c-8b7a-6f5e4d3c2b1a";
    await finish(id);
    await finish(id);
    expect(f.onPrompt.mock.calls).toEqual([["录制结束，生成技能", id]]);
  });
  it("does not continue a recording that never started", async () => {
    const f = fixture("teach-mode"); await f.render();
    await finish("55c5c931-e21d-4125-9bc4-aa9cef14b603", "chat-a", "failed", "start_failed");
    expect(f.onPrompt).not.toHaveBeenCalled();
  });
  it("asks the Agent to inspect a recording interrupted after capture began", async () => {
    const f = fixture("teach-mode"); await f.render();
    const id = "c5d80646-9a6c-4f46-97ed-8f2438f3d8fe";
    await finish(id, "chat-a", "failed", "capture_failed", "interruption");
    expect(f.onPrompt.mock.calls).toEqual([["录制中断，检查原因和已录内容", id]]);
  });
  it("continues while saving and does not send a second prompt if saving then fails", async () => {
    const f = fixture("teach-mode"); await f.render();
    const id = "48de47de-3669-477b-9de5-290a322224fb";
    await finish(id, "chat-a", "finalizing");
    await finish(id, "chat-a", "failed", "capture_failed");
    expect(f.onPrompt.mock.calls).toEqual([["录制结束，生成技能", id]]);
  });
  it("does not add a second message when the Agent stopped the recording in conversation", async () => {
    const f = fixture("teach-mode");
    await act(async () => root.render(<I18nProvider language="zh-CN"><PluginConversationRecording
      client={f.client} plugins={[f.plugin]} conversationId="chat-a" agentBusy onPrompt={f.onPrompt} /></I18nProvider>));
    await finish("9a8b7c6d-5e4f-4a3b-9c2d-1e0f9a8b7c6d", "chat-a", "finalizing", "recording_controls_stopped", "conversation");
    expect(f.onPrompt).not.toHaveBeenCalled();
  });
  it("holds a control-bar ending while another Agent turn is busy, then sends it once", async () => {
    const f = fixture("teach-mode"), id = "8a8b7c6d-5e4f-4a3b-9c2d-1e0f9a8b7c6d";
    await act(async () => root.render(<I18nProvider language="zh-CN"><PluginConversationRecording
      client={f.client} plugins={[f.plugin]} conversationId="chat-a" agentBusy onPrompt={f.onPrompt} /></I18nProvider>));
    await finish(id);
    expect(f.onPrompt).not.toHaveBeenCalled();
    expect(pendingTeachRecordingFinish('chat-a')?.id).toBe(id);
    await f.render();
    expect(f.onPrompt).toHaveBeenCalledExactlyOnceWith('录制结束，生成技能', id);
  });
  it("replays an ending after returning to its original conversation", async () => {
    const f = fixture("teach-mode"), id = "7a8b7c6d-5e4f-4a3b-9c2d-1e0f9a8b7c6d";
    await f.render('chat-b');
    await finish(id);
    expect(f.onPrompt).not.toHaveBeenCalled();
    await f.render('chat-a');
    expect(f.onPrompt).toHaveBeenCalledExactlyOnceWith('录制结束，生成技能', id);
  });
  it("keeps an ending while the original chat is hidden on another page", async () => {
    const f = fixture("teach-mode"), id = "6a8b7c6d-5e4f-4a3b-9c2d-1e0f9a8b7c6d";
    await act(async () => root.render(<I18nProvider language="zh-CN"><PluginConversationRecording
      client={f.client} plugins={[f.plugin]} conversationId="chat-a" autoDeliveryReady={false} onPrompt={f.onPrompt} /></I18nProvider>));
    await finish(id);
    expect(f.onPrompt).not.toHaveBeenCalled();
    await f.render();
    expect(f.onPrompt).toHaveBeenCalledExactlyOnceWith('录制结束，生成技能', id);
  });
});
describe("conversation-owned recording", () => {
  it("renders the Windows extension choice from the Host alert", async () => {
    const f = fixture("teach-mode");
    f.setPermissionAlert({ required: [], browserExtension: true });
    (window as any).memmy = { getBrowserExtensionInstallation: vi.fn(async () => ({
      chrome: { installed: false, enabled: false }, edge: { installed: false, enabled: false },
    })) };
    const agentClient = { getExternalBrowserStatus: vi.fn(async () => ({ connected: [], claims: [] })) } as unknown as MemmyAgentClient;
    await f.render("chat-a", [f.plugin], agentClient);
    await vi.waitFor(() => expect(document.body.textContent).toContain("开启录制教学权限"));
    expect(document.body.textContent).not.toContain("输入监控");
  });
  it("closes a Teach permission card by signaling the pending tool, without forging a user message", async () => {
    const f = fixture("teach-mode");
    f.setPermissionAlert({ required: ["accessibility"] });
    const agentClient = { checkComputerHistoryPermissions: vi.fn(async () =>
      ({ supported: true, accessibility: false, inputMonitoring: true })) } as unknown as MemmyAgentClient;
    await f.render("chat-a", [f.plugin], agentClient);
    await vi.waitFor(() => expect(document.body.textContent).toContain("辅助功能"));
    await act(async () => [...document.querySelectorAll("button")].find(button => button.textContent === "关闭")!.click());
    await vi.waitFor(() => expect(f.invoke).toHaveBeenCalledWith("teach-mode", "capture",
      expect.objectContaining({ conversationId: "chat-a", input: { action: "dismiss-permission" } })));
    expect(f.onPrompt).not.toHaveBeenCalled();
  });
  it("does not render Teach Mode's old conversation recording box", async () => {
    const f = fixture('teach-mode'); await f.render();
    expect(node.querySelector('[data-recording-session]')).toBeNull();
    expect(node.textContent).not.toContain('录制中');
  });
  it("keeps the timer at zero while the desktop recorder is starting", async () => {
    vi.useFakeTimers(); const f = fixture(); await f.render();
    await f.refresh({ state: "starting" });
    expect(node.textContent).not.toContain("教学窗口");
    await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
    expect(node.querySelector('[role="timer"]')?.textContent).toBe("00:00");
    expect(node.querySelector('.recording-bar--live')).toBeNull();
    await f.refresh({ state: "recording", startedAt: new Date().toISOString() });
    expect(node.querySelector('.recording-bar--live')).not.toBeNull();
  });
  it("shows an advancing video-style recording bar only for an actual active session and freezes its end time", async () => {
    vi.useFakeTimers(); const f = fixture(); await f.render();
    expect(node.querySelector('.recording-bar--activity.recording-bar--live')).not.toBeNull();
    expect(node.querySelector('[role="timer"]')?.textContent).toBe("01:05");
    await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
    expect(node.querySelector('[role="timer"]')?.textContent).toBe("01:07");
    await f.click("录制完成");
    expect(node.querySelector('[role="timer"]')).toBeNull();
    await act(async () => { await vi.advanceTimersByTimeAsync(3000); });
    expect(node.querySelector('time')?.textContent).toBe("01:07");
    expect(f.onPrompt).not.toHaveBeenCalled();
  });
  it("shows partial coverage without treating a live recording as stopped", async () => {
    const f = fixture(); await f.render(); await f.refresh({ availability: "partial" });
    expect(node.querySelector('[role="timer"]')).not.toBeNull();
    expect(node.textContent).toContain("采集部分可用");
    expect(node.textContent).not.toContain("录制失败");
    await f.refresh({ state: "failed", endedAt: new Date().toISOString(), error: "capture_source_stopped" });
    expect(node.querySelector('.recording-bar--live')).toBeNull();
    expect(node.querySelector('[role="timer"]')).toBeNull();
    expect(node.textContent).toContain("录制失败");
  });
  it("does not start a timer before a recording exists, and supports recordings longer than an hour", async () => {
    const f = fixture(); f.invoke.mockResolvedValueOnce({ callId: "call", event: { type: "result", output: { sessions: [] } } });
    await f.render(); expect(node.querySelector('[role="timer"]')).toBeNull();
    await f.refresh({ startedAt: new Date(Date.now() - 3665_000).toISOString() });
    expect(node.querySelector('[role="timer"]')?.textContent).toBe("01:01:05");
  });
  it("queries state without contributing polling calls to the conversation", async () => {
    const f = fixture(); await f.render();
    expect(f.invoke).toHaveBeenLastCalledWith("fixture.capture", "capture", expect.objectContaining({ background: true, origin: "user", input: { action: "status" } }));
  });
  it("restores actual recording status, ends capture and waits for a separate generation request", async () => {
    const f = fixture(); await f.render(); expect(node.textContent).toContain("录制中"); expect(node.textContent).toContain("01:05");
    expect(f.invoke.mock.calls.every(([, , input]) => input.input.action === "status")).toBe(true);
    expect(node.querySelector("iframe")).toBeNull();
    await f.click("录制完成"); expect(node.textContent).toContain("插件提供的下一步说明"); expect(node.textContent).toContain("3 条事件");
    expect(f.onPrompt).not.toHaveBeenCalled(); expect(f.invoke.mock.calls.some(([, capability]) => capability === "next_capability")).toBe(false);
    await f.click("继续处理"); expect(f.onPrompt).toHaveBeenCalledWith(expect.stringContaining("$next-step"));
    await f.render(); expect(node.textContent).toContain("录制完成");
  });
  it("keeps conversations isolated and exposes cancellation without generating a skill", async () => {
    const f = fixture(); await f.render(); await f.click("丢弃");
    // Discarding deletes the recording, so it needs a second confirmation first.
    expect(document.body.textContent).toContain("确定要丢弃这段录制吗？");
    expect(f.invoke).not.toHaveBeenCalledWith(expect.anything(), expect.anything(), expect.objectContaining({ input: expect.objectContaining({ action: "cancel" }) }));
    await act(async () => [...document.querySelectorAll("button")].find(button => button.textContent === "丢弃录制")!.click());
    expect(node.textContent).toContain("录制已取消");
    expect(node.textContent).not.toContain("继续处理"); expect(f.onPrompt).not.toHaveBeenCalled();
    await f.render("chat-b"); expect(node.textContent).not.toContain("记录实际操作");
    expect(f.invoke).toHaveBeenLastCalledWith("fixture.capture", "capture", expect.objectContaining({ conversationId: "chat-b" }));
  });
  it("reports an unavailable service without showing a fictitious recording", async () => {
    const f = fixture(); f.invoke.mockRejectedValueOnce(new Error("capture_permission_required")); await f.render();
    expect(node.querySelector('[role="alert"]')?.textContent).toContain("capture_permission_required"); expect(node.textContent).not.toContain("录制中");
  });
  it("stops polling a plugin that became unavailable instead of repeating its transport error", async () => {
    vi.useFakeTimers();
    const f = fixture(); await f.render();
    expect(node.textContent).toContain("录制中");
    const changed = vi.fn();
    window.addEventListener("memmy:plugin-change", changed);
    f.invoke.mockRejectedValue(new ApiRequestError("Plugin is not active: fixture.capture", 409, "plugin_unavailable"));
    await act(async () => { await vi.advanceTimersByTimeAsync(1_600); });
    // A lifecycle rejection refreshes the Host list and never reaches the user as an error.
    expect(changed).toHaveBeenCalledTimes(1);
    expect(node.querySelector('[role="alert"]')).toBeNull();
    await act(async () => { await vi.advanceTimersByTimeAsync(1_600); });
    expect(changed).toHaveBeenCalledTimes(1);
    const polling = f.invoke.mock.calls.length;
    // The parent applies the refreshed list, which removes the disabled plugin from polling.
    await f.render("chat-a", [{ ...f.plugin, state: "disabled" }]);
    await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
    expect(f.invoke.mock.calls.length).toBe(polling);
    expect(node.querySelector('[role="alert"]')).toBeNull();
    window.removeEventListener("memmy:plugin-change", changed);
  });
});
