// @vitest-environment happy-dom
import { act, StrictMode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { EventCaptureSession, InstalledPlugin } from '@memmy/local-api-contracts';
import { ApiRequestError } from '../../api/http.js';
import { I18nProvider } from '../../i18n/i18n-provider.js';
import { pendingTeachRecordingFinish, resetTeachRecordingFinishQueueForTests, TEACH_RECORDING_FINISHED_EVENT } from '../../lib/teach-recording-finished.js';
import { SETTINGS_BROWSER_EXTENSION_EVENT } from '../../pages/settings-nav.js';

const context = vi.hoisted(() => ({ clients: null as any, state: null as any }));
vi.mock('../providers.js', () => ({ useApiClients: () => ({ clients: context.clients }) }));
vi.mock('../../state/app-state.js', () => ({ useAppState: () => ({ state: context.state }) }));
import { TeachModeRecordingController } from '../teach-mode-recording-controller.js';

let node: HTMLDivElement, root: Root;
const id = 'ba1142db-f861-4dca-8bff-f602d492d8db';
const plugin = { id: 'teach-mode', version: '0.5.0', state: 'active', manifest: {
  name: 'Teach Mode', conversation: { recordingCapabilityId: 'recording', recordingSkillId: 'teach-mode-recording', creatorSkillId: 'teach-skill-creator' }
} } as InstalledPlugin;

beforeEach(() => {
  resetTeachRecordingFinishQueueForTests();
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  node = document.createElement('div'); document.body.appendChild(node); root = createRoot(node);
  context.state = { bootstrap: { app: { userMode: 'byok' } }, account: { userId: null },
    agent: { currentChatId: 'chat-a', currentSessionKey: null, newChatRequestId: 1 } };
  vi.stubGlobal('EventSource', undefined);
  vi.useFakeTimers();
});
afterEach(async () => { await act(async () => root.unmount()); node.remove(); delete (window as any).memmy; vi.unstubAllGlobals(); vi.useRealTimers(); });

function fixture() {
  let session: EventCaptureSession = { schemaVersion: 1, id, pluginId: 'teach-mode', conversationId: 'chat-a',
    goal: '演示操作', state: 'recording', startedAt: new Date(Date.now() - 12_000).toISOString(), endedAt: null,
    eventCount: 0, eventTypes: {}, applications: [], eventsSha256: null, availability: 'pending', limitations: [], error: null, ranges: [] };
  const invoke = vi.fn(async (_pluginId: string, _capability: string, input: any) => {
    if (input.input.action === 'stop' || input.input.action === 'cancel') session = { ...session,
      state: input.input.action === 'stop' ? 'ready' : 'cancelled', endedAt: new Date().toISOString() };
    return { callId: 'call', event: { type: 'result', output: input.input.action === 'status' ? { sessions: [session] } : session } };
  });
  context.clients = { plugins: { list: vi.fn(async () => [plugin]), invoke }, runtimeConfig: {} };
  return { invoke, session: () => session, render: () => act(async () => root.render(<I18nProvider language="zh-CN"><TeachModeRecordingController /></I18nProvider>)),
    // The in-window bar waits out the native panel hand-off before it appears.
    showFallback: () => act(async () => { vi.advanceTimersByTime(1_300); }) };
}

describe('Teach Mode floating recording control', () => {
  it('shows the extension notice when an already running recording mounts under StrictMode', async () => {
    (window as any).memmy = { getBrowserExtensionInstallation: vi.fn(async () => ({
      chrome: { installed: false, enabled: false }, edge: { installed: false, enabled: false },
    })) };
    fixture();
    context.clients.memmyAgent = { getExternalBrowserStatus: vi.fn(async () => ({ connected: [], claims: [] })) };
    await act(async () => root.render(<StrictMode><I18nProvider language="zh-CN"><TeachModeRecordingController /></I18nProvider></StrictMode>));
    expect(node.querySelector('.teach-recording-extension-notice')).not.toBeNull();
  });

  it('offers a one-time extension reminder only after recording starts, with a working Computer Control action', async () => {
    const getInstallation = vi.fn(async () => ({ chrome: { installed: false, enabled: false }, edge: { installed: false, enabled: false } }));
    (window as any).memmy = { getBrowserExtensionInstallation: getInstallation };
    const f = fixture();
    context.clients.memmyAgent = { getExternalBrowserStatus: vi.fn(async () => ({ connected: [], claims: [] })) };
    const opened = vi.fn();
    const previousUrl = window.location.href;
    window.addEventListener(SETTINGS_BROWSER_EXTENSION_EVENT, opened);
    try {
      await f.render();
      expect(getInstallation).toHaveBeenCalledOnce();
      expect(node.querySelector('.teach-recording-extension-notice')).not.toBeNull();
      expect(node.querySelector('.teach-recording-control')).toBeNull();
      const action = node.querySelector('.teach-recording-extension-notice__action') as HTMLButtonElement;
      await act(async () => action.click());
      expect(opened).toHaveBeenCalledOnce();
      expect(window.location.hash).toBe('#computer-use-browser-extension');
      expect(node.querySelector('.teach-recording-extension-notice')).toBeNull();
      await act(async () => { window.dispatchEvent(new Event('focus')); await Promise.resolve(); });
      expect(node.querySelector('.teach-recording-extension-notice')).toBeNull();
    } finally {
      window.removeEventListener(SETTINGS_BROWSER_EXTENSION_EVENT, opened);
      window.history.replaceState(null, '', previousUrl);
    }
  });

  it('allows dismissal of a disabled extension reminder without showing it again', async () => {
    const installation = vi.fn(async () => ({ chrome: { installed: true, enabled: false }, edge: { installed: false, enabled: false } }));
    (window as any).memmy = { getBrowserExtensionInstallation: installation };
    const f = fixture();
    context.clients.memmyAgent = { getExternalBrowserStatus: vi.fn(async () => ({ connected: [], claims: [] })) };
    await f.render();
    expect(node.querySelector('.teach-recording-extension-notice')).not.toBeNull();
    await act(async () => (node.querySelector('[aria-label="关闭提示"]') as HTMLButtonElement).click());
    expect(node.querySelector('.teach-recording-extension-notice')).toBeNull();
    await act(async () => { window.dispatchEvent(new Event('focus')); await Promise.resolve(); });
    expect(node.querySelector('.teach-recording-extension-notice')).toBeNull();
  });

  it.each([
    [{ chrome: { installed: null, enabled: null }, edge: { installed: false, enabled: false } }, []],
    [{ chrome: { installed: true, enabled: true }, edge: { installed: false, enabled: false } }, []],
    [{ chrome: { installed: false, enabled: false }, edge: { installed: false, enabled: false } }, ['chrome']],
  ])('does not warn when extension state is unknown, enabled, or connected to the Host', async (installation, connected) => {
    (window as any).memmy = { getBrowserExtensionInstallation: vi.fn(async () => installation) };
    const f = fixture();
    context.clients.memmyAgent = { getExternalBrowserStatus: vi.fn(async () => ({ connected, claims: [] })) };
    await f.render();
    expect(node.querySelector('.teach-recording-extension-notice')).toBeNull();
  });

  it('shows the compact control outside the conversation in browser previews', async () => {
    const f = fixture(); await f.render();
    await f.showFallback();
    expect(node.querySelector('.teach-recording-control')).not.toBeNull();
    expect(node.textContent).toMatch(/0:1[2-4]/);
    expect(node.querySelector('[aria-label="录制完成"]')).not.toBeNull();
    expect(node.querySelector('[aria-label="丢弃录制"]')).not.toBeNull();
    await act(async () => (node.querySelector('[aria-label="录制完成"]') as HTMLButtonElement).click());
    expect(f.invoke).toHaveBeenCalledWith('teach-mode', 'recording', expect.objectContaining({
      conversationId: 'chat-a', input: expect.objectContaining({ action: 'stop', session_id: id }) }));
    expect(node.querySelector('.teach-recording-control')).toBeNull();
  });

  it('continues the conversation once the Host stops capturing, before it finishes saving', async () => {
    const f = fixture(); await f.render(); await f.showFallback();
    let finishStop: (value: unknown) => void = () => undefined;
    let hostState: EventCaptureSession['state'] = 'recording';
    const current = f.session();
    f.invoke.mockImplementation(async (_pluginId: string, _capability: string, input: any) => {
      if (input.input.action === 'stop') { hostState = 'finalizing'; return new Promise(resolve => { finishStop = resolve; }); }
      return { callId: 'call', event: { type: 'result', output: { sessions: [{ ...current, state: hostState }] } } };
    });
    const finished: unknown[] = [];
    const listener = (event: Event) => finished.push((event as CustomEvent).detail);
    window.addEventListener(TEACH_RECORDING_FINISHED_EVENT, listener);
    try {
      await act(async () => (node.querySelector('[aria-label="录制完成"]') as HTMLButtonElement).click());
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      // Saving is still under way, but the bar has left and the conversation continues.
      expect(finished).toEqual([expect.objectContaining({ id, conversationId: 'chat-a', state: 'finalizing' })]);
      expect(node.querySelector('.teach-recording-control')).toBeNull();
      hostState = 'failed';
      await act(async () => { finishStop({ callId: 'call', event: { type: 'result', output: { ...current, state: 'failed', endReason: 'capture_failed' } } }); });
      await act(async () => { await vi.advanceTimersByTimeAsync(1_500); });
      expect(finished).toHaveLength(1);
      expect(node.querySelector('.teach-recording-control')).toBeNull();
    } finally { window.removeEventListener(TEACH_RECORDING_FINISHED_EVENT, listener); }
  });

  it('does not announce a recorder that never reached recording', async () => {
    const f = fixture();
    f.invoke.mockImplementation(async () => ({ callId: 'call', event: { type: 'result', output: {
      sessions: [{ ...f.session(), state: 'failed', endReason: 'start_failed', availability: 'unavailable' }] } } }));
    const finished: unknown[] = [];
    const listener = (event: Event) => finished.push((event as CustomEvent).detail);
    window.addEventListener(TEACH_RECORDING_FINISHED_EVENT, listener);
    try {
      await f.render();
      await act(async () => { await vi.advanceTimersByTimeAsync(1_500); });
      expect(finished).toEqual([]);
    } finally { window.removeEventListener(TEACH_RECORDING_FINISHED_EVENT, listener); }
  });

  it('announces an unexpected failure after capture was running', async () => {
    const f = fixture();
    const finished: unknown[] = [];
    const listener = (event: Event) => finished.push((event as CustomEvent).detail);
    window.addEventListener(TEACH_RECORDING_FINISHED_EVENT, listener);
    try {
      await f.render();
      f.invoke.mockImplementation(async () => ({ callId: 'call', event: { type: 'result', output: {
        sessions: [{ ...f.session(), state: 'failed', endReason: 'capture_failed', availability: 'partial' }] } } }));
      await act(async () => { await vi.advanceTimersByTimeAsync(1_500); });
      expect(finished).toEqual([expect.objectContaining({ id, conversationId: 'chat-a', state: 'failed', endReason: 'capture_failed' })]);
      await act(async () => { await vi.advanceTimersByTimeAsync(1_500); });
      expect(finished).toHaveLength(1);
    } finally { window.removeEventListener(TEACH_RECORDING_FINISHED_EVENT, listener); }
  });

  it('keeps a recording pending for the original chat when the signed-in account changes', async () => {
    context.state.bootstrap.app.userMode = 'account';
    context.state.account.userId = 'user-a';
    const f = fixture();
    await f.render();

    // Teach capture belongs to the device. Changing login must not gate or
    // reassign the finish; delivery still waits for its original conversation.
    context.state.account.userId = 'user-b';
    await f.render();
    f.invoke.mockImplementation(async () => ({ callId: 'call', event: { type: 'result', output: {
      sessions: [{ ...f.session(), state: 'finalizing', endReason: 'max_duration' }] } } }));
    await act(async () => { await vi.advanceTimersByTimeAsync(1_500); });

    expect(pendingTeachRecordingFinish('chat-a'))
      .toMatchObject({ id, conversationId: 'chat-a', source: 'limit' });
    expect(pendingTeachRecordingFinish('another-chat')).toBeNull();
  });

  it('sends native panel state and handles discard from the independent panel', async () => {
    const update = vi.fn(async () => undefined);
    let action: ((value: { id: string; action: 'stop' | 'cancel' }) => void) | undefined;
    let visibility: ((visible: boolean) => void) | undefined;
    (window as any).memmy = { updateTeachingRecordingControls: update,
      onTeachingRecordingControlAction: vi.fn((callback: typeof action) => { action = callback; return () => undefined; }),
      onTeachingRecordingControlsVisibility: vi.fn((callback: typeof visibility) => { visibility = callback; return () => undefined; }) };
    const f = fixture(); await f.render();
    expect(update).toHaveBeenCalledWith(expect.objectContaining({ id, state: 'recording' }));
    // Nothing inside the window while the native bar is on its way.
    expect(node.querySelector('.teach-recording-control')).toBeNull();
    await f.showFallback();
    expect(node.querySelector('.teach-recording-control')).not.toBeNull();
    await act(async () => visibility?.(true));
    expect(node.querySelector('.teach-recording-control')).toBeNull();
    await act(async () => action?.({ id, action: 'cancel' }));
    expect(f.invoke).toHaveBeenCalledWith('teach-mode', 'recording', expect.objectContaining({
      input: expect.objectContaining({ action: 'cancel', session_id: id }) }));
    expect(update).toHaveBeenLastCalledWith(null);
  });

  it('shows no bar while the Host is still starting, and shows it once capture runs', async () => {
    const update = vi.fn(async () => undefined);
    (window as any).memmy = { updateTeachingRecordingControls: update };
    const f = fixture();
    let hostState: EventCaptureSession['state'] = 'starting';
    const startedAt = new Date().toISOString();
    f.invoke.mockImplementation(async () => ({ callId: 'call', event: { type: 'result', output: {
      sessions: [{ ...f.session(), state: hostState, startedAt }] } } }));
    await f.render();
    await f.showFallback();
    expect(update).not.toHaveBeenCalledWith(expect.objectContaining({ id }));
    expect(node.querySelector('.teach-recording-control')).toBeNull();
    // Checked more often while starting, so the bar follows the start closely.
    const requests = f.invoke.mock.calls.length;
    await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
    expect(f.invoke.mock.calls.length - requests).toBe(2);

    hostState = 'recording';
    await act(async () => { await vi.advanceTimersByTimeAsync(500); });
    expect(update).toHaveBeenLastCalledWith(expect.objectContaining({ id, state: 'recording', startedAt }));
    await f.showFallback();
    expect(node.querySelector('.teach-recording-control')).not.toBeNull();
    // Back to the normal pace once capture runs.
    const running = f.invoke.mock.calls.length;
    await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
    expect(f.invoke.mock.calls.length - running).toBeLessThanOrEqual(1);
  });

  it('keeps the same recording visible after switching conversations', async () => {
    const f = fixture(); await f.render();
    context.state = { agent: { currentChatId: 'chat-b', currentSessionKey: null, newChatRequestId: 1 } };
    await f.render();
    await f.showFallback();
    expect(node.querySelector('.teach-recording-control')).not.toBeNull();
    expect(f.invoke).toHaveBeenLastCalledWith('teach-mode', 'recording', expect.objectContaining({ conversationId: 'chat-a' }));
  });
});

it.each(['plugin_unavailable', 'plugin_permission_denied'] as const)('withdraws the floating control and stops polling after %s', async code => {
  const f = fixture(); await f.render(); await f.showFallback();
  expect(node.querySelector('.teach-recording-control')).not.toBeNull();
  context.clients.plugins.list.mockResolvedValue([]);
  f.invoke.mockRejectedValue(new ApiRequestError('Plugin is not active', 409, code));
  await act(async () => { await vi.advanceTimersByTimeAsync(1500); });
  expect(node.querySelector('.teach-recording-control')).toBeNull();
  expect(node.textContent).not.toContain('Plugin is not active');
  const requests = f.invoke.mock.calls.length;
  await act(async () => { await vi.advanceTimersByTimeAsync(4500); });
  expect(f.invoke).toHaveBeenCalledTimes(requests);
});
