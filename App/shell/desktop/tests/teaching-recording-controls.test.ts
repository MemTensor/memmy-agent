import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ windows: [] as any[], handles: new Map<string, (...args: any[]) => unknown>(), main: null as any,
  loadBar: vi.fn(() => Promise.resolve()),
  cursor: { x: 200, y: 200 },
  displays: [{ id: 1, bounds: { x: 0, y: 0, width: 1200, height: 950 }, workArea: { x: 0, y: 0, width: 1200, height: 900 } }] as Array<{ id: number;
    bounds: { x: number; y: number; width: number; height: number }; workArea: { x: number; y: number; width: number; height: number } }>,
  displayEvents: null as any }));
vi.mock('electron', async () => {
  const { EventEmitter } = await import('node:events');
  class Window extends EventEmitter {
    static fromWebContents(contents: unknown) {
      return mocks.main?.webContents === contents ? mocks.main : mocks.windows.find(window => window.webContents === contents) ?? null;
    }
    destroyed = false;
    visible = false;
    minimized = false;
    bounds: { x: number; y: number; width: number; height: number };
    options: any;
    webContents = Object.assign(new EventEmitter(), { mainFrame: {}, send: vi.fn(), setWindowOpenHandler: vi.fn(),
      isLoading: () => false, on: vi.fn() });
    constructor(options: any) { super(); this.bounds = options; this.options = options; mocks.windows.push(this); }
    setMenu() {}
    setAlwaysOnTop = vi.fn();
    setIgnoreMouseEvents = vi.fn();
    setVisibleOnAllWorkspaces = vi.fn();
    getBounds() { return this.bounds; }
    setBounds = vi.fn((bounds: any) => { this.bounds = bounds; });
    isDestroyed() { return this.destroyed; }
    isMinimized() { return this.minimized; }
    restore = vi.fn(() => { this.minimized = false; this.visible = true; });
    isVisible() { return this.visible; }
    showInactive() { this.visible = true; }
    loadURL() { return this.options.title === recordingControlsTitle ? mocks.loadBar() : Promise.resolve(); }
    destroy() { this.destroyed = true; this.emit('closed'); }
  }
  const ipcMain = Object.assign(new EventEmitter(), { removeHandler: (name: string) => mocks.handles.delete(name), handle: (name: string, handler: (...args: any[]) => unknown) => mocks.handles.set(name, handler) });
  const displayEvents = new EventEmitter();
  mocks.displayEvents = displayEvents;
  const inside = (display: { workArea: { x: number; y: number; width: number; height: number } }, point: { x: number; y: number }) =>
    point.x >= display.workArea.x && point.x < display.workArea.x + display.workArea.width
    && point.y >= display.workArea.y && point.y < display.workArea.y + display.workArea.height;
  return { BrowserWindow: Window, ipcMain, screen: {
    getCursorScreenPoint: () => mocks.cursor,
    getAllDisplays: () => mocks.displays,
    getDisplayNearestPoint: (point: { x: number; y: number }) => mocks.displays.find(display => inside(display, point)) ?? mocks.displays[0],
    getDisplayMatching: (rect: { x: number; y: number; width: number; height: number }) =>
      mocks.displays.find(display => inside(display, rect)) ?? mocks.displays[0],
    on: (name: string, listener: (...args: any[]) => void) => displayEvents.on(name, listener),
    removeListener: (name: string, listener: (...args: any[]) => void) => displayEvents.removeListener(name, listener) } };
});
import { ipcMain } from 'electron';
import { recordingBarFocusable, recordingControlsTitle, registerTeachingRecordingControls, resolveFollowDecision, unregisterTeachingRecordingControls } from '../src/main/teaching-recording-controls.js';
import { recordingFrameTitle } from '../src/main/teaching-recording-frame.js';

const channel = 'memmy:teaching-recording-controls';
const session = { id: 'ba1142db-f861-4dca-8bff-f602d492d8db', conversationId: 'chat-a',
  startedAt: '2026-11-24T06:00:00.000Z', state: 'recording' as const,
  labels: { stop: '完成录制', discard: '丢弃录制', drag: '拖动控制条' } };

beforeEach(() => {
  mocks.windows.length = 0; mocks.handles.clear();
  mocks.cursor = { x: 200, y: 200 };
  mocks.displays = [{ id: 1, bounds: { x: 0, y: 0, width: 1200, height: 950 }, workArea: { x: 0, y: 0, width: 1200, height: 900 } }];
  const webContents = Object.assign(new EventEmitter(), { mainFrame: {}, send: vi.fn((name: string, value: any) => {
    if (name === `${channel}:finished`) queueMicrotask(() => ipcMain.emit(`${channel}:finished-ack`,
      { sender: webContents, senderFrame: webContents.mainFrame }, value.id));
  }) });
  mocks.main = { webContents, isDestroyed: () => false,
    minimized: true, visible: false, isMinimized() { return this.minimized; }, isVisible() { return this.visible; },
    restore: vi.fn(function (this: any) { this.minimized = false; this.visible = true; }),
    showInactive: vi.fn(function (this: any) { this.visible = true; }) };
});

afterEach(() => unregisterTeachingRecordingControls());

describe('independent Teach Mode panel', () => {
  it('lets the clicked bar take key status only on macOS', () => {
    expect(recordingBarFocusable('darwin')).toBe(true);
    expect(recordingBarFocusable('win32')).toBe(false);
    expect(recordingBarFocusable('linux')).toBe(false);
  });
  it('stays open after the main window closes and finishes through the Host', async () => {
    const fetcher = vi.fn(async (_url: unknown, init: RequestInit) => {
      const action = (JSON.parse(String(init.body)) as { input: { action: string } }).input.action;
      return { ok: true, json: async () => ({ event: { type: 'result', output: action === 'status'
        ? { sessions: [session] } : { ...session, state: 'ready' } } }) };
    });
    vi.stubGlobal('fetch', fetcher);
    registerTeachingRecordingControls(() => mocks.main, () => ({ baseUrl: 'http://127.0.0.1:19000', localToken: 'test' }));
    const update = mocks.handles.get(`${channel}:update`)!;
    update({ sender: mocks.main.webContents, senderFrame: mocks.main.webContents.mainFrame }, session);
    expect(mocks.main.restore).toHaveBeenCalledOnce();
    expect(mocks.main.visible).toBe(true);
    const panel = mocks.windows.at(-1)!;
    panel.emit('ready-to-show');
    expect(panel.visible).toBe(true);

    // A renderer teardown may report null while the Host still records.
    update({ sender: mocks.main.webContents, senderFrame: mocks.main.webContents.mainFrame }, null);
    await vi.waitFor(() => expect(fetcher).toHaveBeenCalled());
    expect(panel.destroyed).toBe(false);

    mocks.main = null;
    ipcMain.emit(`${channel}:action`, { sender: panel.webContents, senderFrame: panel.webContents.mainFrame },
      { id: session.id, action: 'stop' });
    await vi.waitFor(() => expect(panel.destroyed).toBe(true));
    expect(fetcher.mock.calls.some(([, init]) => JSON.parse(String(init.body)).input.action === 'stop')).toBe(true);
    vi.unstubAllGlobals();
  });
  it('brings the bar back with the error when the stop never reaches the Host', async () => {
    let stopFails = true;
    vi.stubGlobal('fetch', vi.fn(async (_url: unknown, init: RequestInit) => {
      const action = (JSON.parse(String(init.body)) as { input: { action: string } }).input.action;
      if (action === 'stop' && stopFails) { stopFails = false; throw new Error('offline'); }
      return { ok: true, json: async () => ({ event: { type: 'result', output: action === 'status'
        ? { sessions: [session] } : { ...session, state: 'ready' } } }) };
    }));
    registerTeachingRecordingControls(() => mocks.main, () => ({ baseUrl: 'http://127.0.0.1:19000', localToken: 'test' }));
    mocks.handles.get(`${channel}:update`)!({ sender: mocks.main.webContents, senderFrame: mocks.main.webContents.mainFrame }, session);
    const first = mocks.windows.at(-1)!;
    ipcMain.emit(`${channel}:action`, { sender: first.webContents, senderFrame: first.webContents.mainFrame },
      { id: session.id, action: 'stop' });
    expect(first.destroyed).toBe(true);
    // The Host still records this session, so the stop did not take effect.
    await vi.waitFor(() => expect(mocks.windows.at(-1)).not.toBe(first));
    const second = mocks.windows.at(-1)!, from = { sender: second.webContents, senderFrame: second.webContents.mainFrame };
    await mocks.handles.get(`${channel}:ready`)!(from);
    expect(second.webContents.send).toHaveBeenCalledWith(`${channel}:feedback`,
      { busy: false, error: expect.stringContaining('try again') });
    ipcMain.emit(`${channel}:action`, from, { id: session.id, action: 'stop' });
    await vi.waitFor(() => expect(second.destroyed).toBe(true));
    vi.unstubAllGlobals();
  });
  it('tells the conversation as soon as the Host has stopped capturing, while it still saves', async () => {
    let finishStop: (value: unknown) => void = () => undefined;
    vi.stubGlobal('fetch', vi.fn(async (_url: unknown, init: RequestInit) => {
      const action = (JSON.parse(String(init.body)) as { input: { action: string } }).input.action;
      if (action === 'stop') return new Promise(resolve => { finishStop = resolve; });
      return { ok: true, json: async () => ({ event: { type: 'result',
        output: { sessions: [{ ...session, state: 'finalizing' }] } } }) };
    }));
    registerTeachingRecordingControls(() => mocks.main, () => ({ baseUrl: 'http://127.0.0.1:19000', localToken: 'test' }));
    const update = mocks.handles.get(`${channel}:update`)!;
    const fromMain = { sender: mocks.main.webContents, senderFrame: mocks.main.webContents.mainFrame };
    update(fromMain, session);
    const panel = mocks.windows.at(-1)!;
    ipcMain.emit(`${channel}:action`, { sender: panel.webContents, senderFrame: panel.webContents.mainFrame },
      { id: session.id, action: 'stop' });
    expect(panel.destroyed).toBe(true);
    expect(mocks.windows.filter(window => window.options?.title === recordingFrameTitle && !window.destroyed)).toHaveLength(0);
    // While the Host saves, the conversation window still reports the recording; the bar stays closed.
    const created = mocks.windows.length;
    update(fromMain, session);
    update(fromMain, { ...session, state: 'finalizing' });
    expect(mocks.windows).toHaveLength(created);
    // The conversation continues while the Host is still saving; the agent waits for the result itself.
    const finished = () => mocks.main.webContents.send.mock.calls.filter(([name]: [string]) => name === `${channel}:finished`);
    await vi.waitFor(() => expect(finished()).toEqual([[`${channel}:finished`,
      { id: session.id, conversationId: 'chat-a', state: 'finalizing', endReason: null, eventCount: null, source: 'control' }]]));
    finishStop({ ok: true, json: async () => ({ event: { type: 'result',
      output: { ...session, state: 'failed', endReason: 'capture_failed', eventCount: 5 } } }) });
    // Saving failed after capture stopped; the already-sent continuation remains valid.
    await vi.waitFor(() => expect(finished()).toHaveLength(1));
    vi.unstubAllGlobals();
  });
  it('stays closed when the stop request gives up while the Host is still saving', async () => {
    vi.useFakeTimers();
    try {
      let hostState = 'finalizing';
      vi.stubGlobal('fetch', vi.fn(async (_url: unknown, init: RequestInit) => {
        const action = (JSON.parse(String(init.body)) as { input: { action: string } }).input.action;
        // As on 12-02: the request timed out although the Host had already ended capture.
        if (action === 'stop') return { ok: false, status: 500, json: async () => ({}) };
        return { ok: true, json: async () => ({ event: { type: 'result', output: { sessions: [{ ...session, state: hostState,
          ...(hostState === 'ready' ? { endReason: 'recording_controls_stopped', eventCount: 4 } : {}) }] } } }) };
      }));
      registerTeachingRecordingControls(() => mocks.main, () => ({ baseUrl: 'http://127.0.0.1:19000', localToken: 'test' }));
      mocks.handles.get(`${channel}:update`)!({ sender: mocks.main.webContents, senderFrame: mocks.main.webContents.mainFrame }, session);
      const panel = mocks.windows.at(-1)!;
      ipcMain.emit(`${channel}:action`, { sender: panel.webContents, senderFrame: panel.webContents.mainFrame },
        { id: session.id, action: 'stop' });
      expect(panel.destroyed).toBe(true);
      const bars = () => mocks.windows.filter(window => window.options?.title === recordingControlsTitle);
      const finished = () => mocks.main.webContents.send.mock.calls.filter(([name]: [string]) => name === `${channel}:finished`);
      await vi.advanceTimersByTimeAsync(0);
      // No bar comes back with an error: the Host had already ended capture, so the conversation continues.
      expect(bars()).toEqual([panel]);
      expect(finished()).toEqual([[`${channel}:finished`,
        { id: session.id, conversationId: 'chat-a', state: 'finalizing', endReason: null, eventCount: null, source: 'control' }]]);
      hostState = 'ready';
      await vi.advanceTimersByTimeAsync(1_500);
      expect(bars()).toEqual([panel]);
      expect(finished()).toHaveLength(1);
    } finally {
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });
  it('asks before discarding and restores the bar when the user keeps recording', async () => {
    const fetcher = vi.fn(async (_url: unknown, init: RequestInit) => {
      const action = (JSON.parse(String(init.body)) as { input: { action: string } }).input.action;
      return { ok: true, json: async () => ({ event: { type: 'result', output: action === 'status'
        ? { sessions: [session] } : { ...session, state: 'cancelled' } } }) };
    });
    vi.stubGlobal('fetch', fetcher);
    registerTeachingRecordingControls(() => mocks.main, () => ({ baseUrl: 'http://127.0.0.1:19000', localToken: 'test' }), 'darwin');
    mocks.handles.get(`${channel}:update`)!({ sender: mocks.main.webContents, senderFrame: mocks.main.webContents.mainFrame }, session);
    const panel = mocks.windows.at(-1)!, from = { sender: panel.webContents, senderFrame: panel.webContents.mainFrame };
    const bar = { ...panel.getBounds() };
    ipcMain.emit(`${channel}:confirm`, from, true);
    expect(panel.getBounds().height).toBeGreaterThan(bar.height);
    expect(panel.getBounds().y + panel.getBounds().height).toBe(bar.y + bar.height);
    ipcMain.emit(`${channel}:confirm`, from, false);
    expect(panel.getBounds()).toEqual(bar);
    expect(fetcher.mock.calls.some(([, init]) => JSON.parse(String(init.body)).input.action === 'cancel')).toBe(false);
    ipcMain.emit(`${channel}:confirm`, from, true);
    ipcMain.emit(`${channel}:action`, from, { id: session.id, action: 'cancel' });
    expect(panel.getBounds().height).toBeGreaterThan(bar.height);
    await vi.waitFor(() => expect(panel.destroyed).toBe(true));
    vi.unstubAllGlobals();
  });
  it('keeps the Windows bar fixed while discard confirmation opens, closes, and discards', async () => {
    vi.stubGlobal('fetch', vi.fn(async (_url: unknown, init: RequestInit) => {
      const action = (JSON.parse(String(init.body)) as { input: { action: string } }).input.action;
      return { ok: true, json: async () => ({ event: { type: 'result', output: action === 'status'
        ? { sessions: [session] } : { ...session, state: 'cancelled' } } }) };
    }));
    registerTeachingRecordingControls(() => mocks.main,
      () => ({ baseUrl: 'http://127.0.0.1:19000', localToken: 'test' }), 'win32');
    mocks.handles.get(`${channel}:update`)!({ sender: mocks.main.webContents, senderFrame: mocks.main.webContents.mainFrame }, session);
    const bar = mocks.windows.at(-1)!, anchor = { ...bar.getBounds() };
    const fromBar = { sender: bar.webContents, senderFrame: bar.webContents.mainFrame };
    ipcMain.emit(`${channel}:confirm`, fromBar, true);
    const firstConfirmation = mocks.windows.at(-1)!;
    expect(firstConfirmation).not.toBe(bar);
    expect(firstConfirmation.getBounds().y + firstConfirmation.getBounds().height).toBeLessThan(anchor.y);
    expect(bar.getBounds()).toEqual(anchor);
    expect(bar.setBounds).not.toHaveBeenCalled();
    ipcMain.emit(`${channel}:confirm`, { sender: firstConfirmation.webContents,
      senderFrame: firstConfirmation.webContents.mainFrame }, false);
    expect(firstConfirmation.destroyed).toBe(true);
    expect(bar.getBounds()).toEqual(anchor);

    ipcMain.emit(`${channel}:confirm`, fromBar, true);
    const finalConfirmation = mocks.windows.at(-1)!;
    ipcMain.emit(`${channel}:action`, { sender: finalConfirmation.webContents,
      senderFrame: finalConfirmation.webContents.mainFrame }, { id: session.id, action: 'cancel' });
    expect(bar.getBounds()).toEqual(anchor);
    expect(bar.setBounds).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(bar.destroyed && finalConfirmation.destroyed).toBe(true));
    vi.unstubAllGlobals();
  });
  it('tells the conversation once when the bar finishes a recording', async () => {
    vi.stubGlobal('fetch', vi.fn(async (_url: unknown, init: RequestInit) => {
      const action = (JSON.parse(String(init.body)) as { input: { action: string } }).input.action;
      return { ok: true, json: async () => ({ event: { type: 'result', output: action === 'status'
        ? { sessions: [{ ...session, state: 'ready', endReason: 'recording_controls_stopped', eventCount: 3 }] }
        : { ...session, state: 'ready', endReason: 'recording_controls_stopped', eventCount: 3 } } }) };
    }));
    registerTeachingRecordingControls(() => mocks.main, () => ({ baseUrl: 'http://127.0.0.1:19000', localToken: 'test' }));
    mocks.handles.get(`${channel}:update`)!({ sender: mocks.main.webContents, senderFrame: mocks.main.webContents.mainFrame }, session);
    const panel = mocks.windows.at(-1)!;
    ipcMain.emit(`${channel}:action`, { sender: panel.webContents, senderFrame: panel.webContents.mainFrame },
      { id: session.id, action: 'stop' });
    await vi.waitFor(() => expect(panel.destroyed).toBe(true));
    const finished = () => mocks.main.webContents.send.mock.calls.filter(([name]: [string]) => name === `${channel}:finished`);
    // The bar leaves at once and the conversation hears about it as soon as the Host reports the ending.
    await vi.waitFor(() => expect(finished()).toEqual([[`${channel}:finished`,
      { id: session.id, conversationId: 'chat-a', state: 'ready', endReason: 'recording_controls_stopped', eventCount: 3, source: 'control' }]]));
    vi.unstubAllGlobals();
  });
  it('tells the conversation when the Host ends a recording at its limit, but not after a discard', async () => {
    vi.useFakeTimers();
    try {
      const limited = { ...session, id: '6f2b8a0e-61f4-4c55-9a43-0f1a3e2b7c11' };
      const discarded = { ...session, id: '0c9e7d52-2f1a-4b8e-8d3c-5a6b7c8d9e01' };
      let output: Record<string, unknown> = { sessions: [limited] };
      vi.stubGlobal('fetch', vi.fn(async (_url: unknown, init: RequestInit) => {
        const action = (JSON.parse(String(init.body)) as { input: { action: string } }).input.action;
        return { ok: true, json: async () => ({ event: { type: 'result', output: action === 'status'
          ? output : { ...discarded, state: 'cancelled', endReason: 'recording_controls_cancelled' } } }) };
      }));
      registerTeachingRecordingControls(() => mocks.main, () => ({ baseUrl: 'http://127.0.0.1:19000', localToken: 'test' }));
      const update = mocks.handles.get(`${channel}:update`)!;
      const fromMain = { sender: mocks.main.webContents, senderFrame: mocks.main.webContents.mainFrame };
      update(fromMain, limited);
      output = { sessions: [{ ...limited, state: 'ready', endReason: 'max_duration', eventCount: 12 }] };
      await vi.advanceTimersByTimeAsync(1_500);
      const finished = () => mocks.main.webContents.send.mock.calls.filter(([name]: [string]) => name === `${channel}:finished`);
      expect(finished()).toEqual([[`${channel}:finished`,
        { id: limited.id, conversationId: 'chat-a', state: 'ready', endReason: 'max_duration', eventCount: 12, source: 'limit' }]]);

      update(fromMain, discarded);
      output = { sessions: [discarded] };
      const panel = mocks.windows.at(-1)!;
      ipcMain.emit(`${channel}:action`, { sender: panel.webContents, senderFrame: panel.webContents.mainFrame },
        { id: discarded.id, action: 'cancel' });
      await vi.advanceTimersByTimeAsync(0);
      expect(panel.destroyed).toBe(true);
      expect(finished()).toHaveLength(1);
    } finally {
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });
  it('does not send a second message when the Agent stops a recording in conversation', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => ({ event: { type: 'result',
      output: { sessions: [{ ...session, state: 'finalizing', endReason: 'recording_controls_stopped' }] } } }) })));
    registerTeachingRecordingControls(() => mocks.main, () => ({ baseUrl: 'http://127.0.0.1:19000', localToken: 'test' }));
    const update = mocks.handles.get(`${channel}:update`)!;
    const fromMain = { sender: mocks.main.webContents, senderFrame: mocks.main.webContents.mainFrame };
    update(fromMain, session);
    update(fromMain, { ...session, state: 'finalizing', endReason: 'recording_controls_stopped' });
    expect(mocks.main.webContents.send.mock.calls.filter(([name]: [string]) => name === `${channel}:finished`)).toEqual([]);
    vi.unstubAllGlobals();
  });
  it('uses a renderer finalizing end reason to continue a size-limited recording', () => {
    registerTeachingRecordingControls(() => mocks.main, () => null);
    const update = mocks.handles.get(`${channel}:update`)!;
    const fromMain = { sender: mocks.main.webContents, senderFrame: mocks.main.webContents.mainFrame };
    update(fromMain, session);
    update(fromMain, { ...session, state: 'finalizing', endReason: 'max_size' });
    expect(mocks.main.webContents.send.mock.calls.filter(([name]: [string]) => name === `${channel}:finished`)).toEqual([
      [`${channel}:finished`, { id: session.id, conversationId: 'chat-a', state: 'finalizing',
        endReason: 'max_size', eventCount: null, source: 'limit' }]]);
  });
  it('retains an ended recording until a recreated main window acknowledges it', async () => {
    vi.useFakeTimers();
    try {
      let hostState = 'recording';
      const scopedSession = { ...session };
      vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => ({ event: { type: 'result',
        output: { sessions: [{ ...scopedSession, state: hostState, endReason: 'max_duration', eventCount: 4 }] } } }) })));
      registerTeachingRecordingControls(() => mocks.main, () => ({ baseUrl: 'http://127.0.0.1:19000', localToken: 'test' }));
      const originalMain = mocks.main;
      mocks.handles.get(`${channel}:update`)!({ sender: originalMain.webContents,
        senderFrame: originalMain.webContents.mainFrame }, scopedSession);
      mocks.main = null;
      hostState = 'ready';
      await vi.advanceTimersByTimeAsync(1_500);
      const sent = () => originalMain.webContents.send.mock.calls.filter(([name]: [string]) => name === `${channel}:finished`);
      expect(sent()).toEqual([]);
      mocks.main = originalMain;
      await vi.advanceTimersByTimeAsync(1_500);
      expect(sent()).toEqual([[`${channel}:finished`, { id: session.id, conversationId: 'chat-a',
        state: 'ready', endReason: 'max_duration', eventCount: 4, source: 'limit' }]]);
      await vi.advanceTimersByTimeAsync(1_500);
      expect(sent()).toHaveLength(1); // renderer ACK removed it from native pending
    } finally { vi.useRealTimers(); vi.unstubAllGlobals(); }
  });
  it('waits for an unknown finalizing reason before deciding whether to auto continue', async () => {
    vi.useFakeTimers();
    try {
      let endReason: string | null = null;
      vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => ({ event: { type: 'result',
        output: { sessions: [{ ...session, state: 'finalizing', endReason }] } } }) })));
      registerTeachingRecordingControls(() => mocks.main, () => ({ baseUrl: 'http://127.0.0.1:19000', localToken: 'test' }));
      const update = mocks.handles.get(`${channel}:update`)!;
      const fromMain = { sender: mocks.main.webContents, senderFrame: mocks.main.webContents.mainFrame };
      update(fromMain, session);
      update(fromMain, { ...session, state: 'finalizing', endReason: null });
      const finished = () => mocks.main.webContents.send.mock.calls.filter(([name]: [string]) => name === `${channel}:finished`);
      await vi.advanceTimersByTimeAsync(0);
      expect(finished()).toEqual([]);
      endReason = 'max_duration';
      await vi.advanceTimersByTimeAsync(500);
      expect(finished()).toEqual([[`${channel}:finished`, { id: session.id, conversationId: 'chat-a',
        state: 'finalizing', endReason: 'max_duration', eventCount: null, source: 'limit' }]]);
    } finally { vi.useRealTimers(); vi.unstubAllGlobals(); }
  });
  it('never reports a failed start as an ended recording', () => {
    registerTeachingRecordingControls(() => mocks.main, () => null);
    const update = mocks.handles.get(`${channel}:update`)!;
    const fromMain = { sender: mocks.main.webContents, senderFrame: mocks.main.webContents.mainFrame };
    update(fromMain, { ...session, state: 'starting' });
    // A failed start is not a valid floating-control state and cannot trigger
    // the completion path without a recorded capture.
    update(fromMain, { ...session, state: 'failed', endReason: 'start_failed' });
    expect(mocks.main.webContents.send.mock.calls.filter(([name]: [string]) => name === `${channel}:finished`)).toEqual([]);
  });
  it('reports a recorder that fails after capture began', async () => {
    vi.useFakeTimers();
    try {
      vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => ({ event: { type: 'result',
        output: { sessions: [{ ...session, state: 'failed', endReason: 'capture_failed', eventCount: 2 }] } } }) })));
      registerTeachingRecordingControls(() => mocks.main, () => ({ baseUrl: 'http://127.0.0.1:19000', localToken: 'test' }));
      mocks.handles.get(`${channel}:update`)!({ sender: mocks.main.webContents, senderFrame: mocks.main.webContents.mainFrame }, session);
      const panel = mocks.windows.at(-1)!;
      await vi.advanceTimersByTimeAsync(1_500);
      expect(panel.destroyed).toBe(true);
      expect(mocks.main.webContents.send.mock.calls.filter(([name]: [string]) => name === `${channel}:finished`)).toEqual([
        [`${channel}:finished`, { id: session.id, conversationId: 'chat-a', state: 'failed',
          endReason: 'capture_failed', eventCount: 2, source: 'interruption' }]]);
    } finally {
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });
  it('starts at the same screen anchor after dragging and closes without moving back', async () => {
    const fetcher = vi.fn(async () => ({ ok: true, json: async () => ({ event: { type: 'result', output: { state: 'ready' } } }) }));
    vi.stubGlobal('fetch', fetcher);
    registerTeachingRecordingControls(() => mocks.main, () => ({ baseUrl: 'http://127.0.0.1:19000', localToken: 'test' }));
    const update = mocks.handles.get(`${channel}:update`)!;
    const fromMain = { sender: mocks.main.webContents, senderFrame: mocks.main.webContents.mainFrame };
    update(fromMain, session);
    const first = mocks.windows.at(-1)!, anchor = { ...first.getBounds() };
    first.setBounds({ ...anchor, x: 85, y: 120 });
    ipcMain.emit(`${channel}:action`, { sender: first.webContents, senderFrame: first.webContents.mainFrame },
      { id: session.id, action: 'stop' });
    expect(first.getBounds()).toMatchObject({ x: 85, y: 120 });
    expect(first.setBounds).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => expect(first.destroyed).toBe(true));

    update(fromMain, { ...session, id: 'bfb1a112-5b96-4916-a6f8-2b3a3833f7a1' });
    const second = mocks.windows.at(-1)!;
    expect(second.getBounds()).toMatchObject(anchor);
    ipcMain.emit(`${channel}:action`, { sender: second.webContents, senderFrame: second.webContents.mainFrame },
      { id: 'bfb1a112-5b96-4916-a6f8-2b3a3833f7a1', action: 'stop' });
    await vi.waitFor(() => expect(second.destroyed).toBe(true));
    vi.unstubAllGlobals();
  });
});

describe('Teach Mode uninstall during recording', () => {
  const config = { baseUrl: 'http://127.0.0.1:19000', localToken: 'test' };
  const unavailable = (code = 'plugin_unavailable') => Response.json({ error: { code, message: 'Unavailable' } }, { status: 409 });
  const installed = (id: string) => ({
    id, version: '1.0.0', state: 'disabled', config: {}, approvedPermissions: [], lastError: null,
    createdAt: session.startedAt, updatedAt: session.startedAt,
    manifest: { apiVersion: 'memmy/v1', id, name: id, version: '1.0.0', runtime: { adapter: 'mcp' }, permissions: [],
      capabilities: [{ id: 'recording', name: 'Record', description: 'Record', inputSchema: {}, outputSchema: {}, execution: 'request' }] },
  });
  const update = (value: unknown) => mocks.handles.get(`${channel}:update`)!({
    sender: mocks.main.webContents, senderFrame: mocks.main.webContents.mainFrame,
  }, value);
  const from = (panel: typeof mocks.main) => ({ sender: panel.webContents, senderFrame: panel.webContents.mainFrame });
  const list = vi.fn<() => Promise<Response>>();
  const request = vi.fn(async (url: URL) => {
    if (url.pathname === '/api/v1/plugins') return list();
    return unavailable();
  });
  beforeEach(() => {
    vi.useFakeTimers();
    list.mockReset().mockImplementation(async () => Response.json([]));
    vi.stubGlobal('fetch', request.mockClear());
    registerTeachingRecordingControls(() => mocks.main, () => config, 'win32');
    update(session);
  });
  afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

  it('silently dismisses the bar, frame and discard confirmation only after the owner disappears', async () => {
    const panel = mocks.windows.at(-1);
    panel.emit('ready-to-show');
    ipcMain.emit(`${channel}:confirm`, from(panel), true);
    list.mockResolvedValueOnce(Response.json([installed('teach-mode')]))
      .mockResolvedValueOnce(Response.json([installed('another-plugin')]));
    update(null);
    await vi.advanceTimersByTimeAsync(0);
    expect(panel.destroyed).toBe(false);
    expect(request).toHaveBeenCalledWith(new URL('/api/v1/plugins', config.baseUrl),
      expect.objectContaining({ cache: 'no-store', headers: { 'x-memmy-local-token': config.localToken } }));
    await vi.advanceTimersByTimeAsync(1_500);
    expect(mocks.windows.every(w => w.destroyed)).toBe(true);
    update(session); // A stale renderer update must not restore the old recording.
    await vi.advanceTimersByTimeAsync(3_000);
    expect(mocks.windows.every(w => w.destroyed)).toBe(true);
    expect(list).toHaveBeenCalledTimes(2);
    // Reporting a hidden bar would resurrect the in-window fallback while its plugin list is stale.
    expect(mocks.main.webContents.send).toHaveBeenLastCalledWith(`${channel}:visible`, true);
    expect(mocks.main.webContents.send).not.toHaveBeenCalledWith(`${channel}:finished`, expect.anything());
  });

  it.each(['stop', 'cancel'])('keeps the panel closed when %s races an uninstall', async action => {
    const count = mocks.windows.length;
    ipcMain.emit(`${channel}:action`, from(mocks.windows.at(-1)), { id: session.id, action });
    await vi.advanceTimersByTimeAsync(0);
    expect(list).toHaveBeenCalled();
    const calls = request.mock.calls.length;
    await vi.advanceTimersByTimeAsync(3_000);
    expect(request).toHaveBeenCalledTimes(calls);
    expect(mocks.windows).toHaveLength(count);
    expect(mocks.windows.every(w => w.destroyed)).toBe(true);
    expect(mocks.main.webContents.send).not.toHaveBeenCalledWith(`${channel}:finished`, expect.anything());
  });

  it.each(['stop', 'cancel'])('honours a pending removal lookup when %s goes offline', async action => {
    let respond!: (response: Response) => void;
    list.mockImplementationOnce(() => new Promise<Response>(resolve => { respond = resolve; }));
    update(null);
    await vi.advanceTimersByTimeAsync(0);
    const count = mocks.windows.length;
    const offline = vi.fn().mockRejectedValue(new Error('offline'));
    vi.stubGlobal('fetch', offline);
    ipcMain.emit(`${channel}:action`, from(mocks.windows.at(-1)), { id: session.id, action });
    respond(Response.json([]));
    await vi.advanceTimersByTimeAsync(0);
    const calls = offline.mock.calls.length;
    await vi.advanceTimersByTimeAsync(3_000);
    expect(offline).toHaveBeenCalledTimes(calls);
    expect(mocks.windows).toHaveLength(count);
    expect(mocks.windows.every(w => w.destroyed)).toBe(true);
    expect(mocks.main.webContents.send).not.toHaveBeenCalledWith(`${channel}:finished`, expect.anything());
  });

  it('keeps discard retry available when a pending removal check times out', async () => {
    let timeout!: () => void;
    list.mockImplementationOnce(() => new Promise<Response>((_, reject) => {
      timeout = () => reject(new Error('timeout'));
    }));
    update(null);
    await vi.advanceTimersByTimeAsync(0);
    request.mockRejectedValueOnce(new Error('offline')).mockRejectedValueOnce(new Error('offline'));
    ipcMain.emit(`${channel}:action`, from(mocks.windows.at(-1)), { id: session.id, action: 'cancel' });
    await vi.advanceTimersByTimeAsync(0);
    expect(mocks.windows.every(w => w.destroyed)).toBe(true);
    timeout();
    await vi.advanceTimersByTimeAsync(0);
    const retry = mocks.windows.at(-1);
    expect(retry.destroyed).toBe(false);
    mocks.handles.get(`${channel}:ready`)!(from(retry));
    expect(retry.webContents.send).toHaveBeenCalledWith(`${channel}:feedback`, { busy: false, error: expect.any(String) });
    request.mockResolvedValueOnce(Response.json({ event: { type: 'result', output: { state: 'cancelled' } } }));
    ipcMain.emit(`${channel}:action`, from(retry), { id: session.id, action: 'cancel' });
    await vi.advanceTimersByTimeAsync(0);
    expect(mocks.windows.every(w => w.destroyed)).toBe(true);
    expect(mocks.main.webContents.send).not.toHaveBeenCalledWith(`${channel}:finished`, expect.anything());
  });

  it('ignores a failed load from a retry window replaced by a new recording', async () => {
    let rejectLoad!: (error: Error) => void;
    mocks.loadBar.mockImplementationOnce(() => new Promise<void>((_, reject) => { rejectLoad = reject; }));
    list.mockImplementation(async () => Response.json([installed('teach-mode')]));
    ipcMain.emit(`${channel}:action`, from(mocks.windows.at(-1)), { id: session.id, action: 'cancel' });
    await vi.advanceTimersByTimeAsync(0);
    const retry = mocks.windows.at(-1);
    expect(retry.destroyed).toBe(false);
    update({ ...session, id: '6f2b8a0e-61f4-4c55-9a43-0f1a3e2b7c11' });
    expect(retry.destroyed).toBe(true);
    rejectLoad(new Error('old window destroyed'));
    await vi.advanceTimersByTimeAsync(0);
    expect(mocks.windows.filter(w => !w.destroyed).map(w => w.options.title))
      .toEqual([recordingFrameTitle, recordingControlsTitle]);
  });

  it('checks for removal before reopening after an interrupted discard', async () => {
    request.mockRejectedValueOnce(new Error('offline'));
    ipcMain.emit(`${channel}:action`, from(mocks.windows.at(-1)), { id: session.id, action: 'cancel' });
    await vi.advanceTimersByTimeAsync(0);
    expect(list).toHaveBeenCalledOnce();
    expect(mocks.windows.every(w => w.destroyed)).toBe(true);
  });

  it('ignores a late stop failure after status confirmed removal', async () => {
    let rejectStop!: (error: Error) => void;
    request.mockResolvedValueOnce(unavailable())
      .mockImplementationOnce(() => new Promise<Response>((_, reject) => { rejectStop = reject; }));
    ipcMain.emit(`${channel}:action`, from(mocks.windows.at(-1)), { id: session.id, action: 'stop' });
    await vi.advanceTimersByTimeAsync(0);
    expect(list).toHaveBeenCalledOnce();
    rejectStop(new Error('offline'));
    await vi.advanceTimersByTimeAsync(1_500);
    expect(request).toHaveBeenCalledTimes(3);
    expect(mocks.windows.every(w => w.destroyed)).toBe(true);
  });

  it('keeps controls through conflicts, list outages and invalid list responses', async () => {
    const panel = mocks.windows.at(-1);
    request.mockResolvedValueOnce(unavailable('conflict'));
    list.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce(Response.json([{}]))
      .mockResolvedValueOnce(Response.json([], { status: 503 }));
    await vi.advanceTimersByTimeAsync(6_000);
    expect(list).toHaveBeenCalledTimes(3);
    expect(panel.destroyed).toBe(false);
  });

  it('does not close a new session when an earlier lookup returns late', async () => {
    let respond!: (response: Response) => void;
    list.mockImplementationOnce(() => new Promise<Response>(resolve => { respond = resolve; }));
    update(null);
    await vi.advanceTimersByTimeAsync(0);
    expect(list).toHaveBeenCalledOnce();
    update({ ...session, id: '6f2b8a0e-61f4-4c55-9a43-0f1a3e2b7c11' });
    const next = mocks.windows.at(-1);
    respond(Response.json([]));
    await vi.advanceTimersByTimeAsync(0);
    expect(next.destroyed).toBe(false);
  });
});

describe('recording bar display following', () => {
  const fromMain = () => ({ sender: mocks.main.webContents, senderFrame: mocks.main.webContents.mainFrame });
  const secondDisplay = { id: 2, bounds: { x: 1200, y: 0, width: 1600, height: 950 }, workArea: { x: 1200, y: 0, width: 1600, height: 900 } };

  /** Registers the controls with a live session and returns the created panel plus a cleanup. */
  function startRecording() {
    let live = true;
    const fetcher = vi.fn(async () => ({ ok: true, json: async () => ({ event: { type: 'result',
      output: live ? { sessions: [session] } : { sessions: [] } } }) }));
    vi.stubGlobal('fetch', fetcher);
    registerTeachingRecordingControls(() => mocks.main, () => ({ baseUrl: 'http://127.0.0.1:19000', localToken: 'test' }));
    const update = mocks.handles.get(`${channel}:update`)!;
    update(fromMain(), session);
    const panel = mocks.windows.at(-1)!;
    return { panel, update, stopServing: () => { live = false; } };
  }

  it('starts on the display under the pointer', async () => {
    vi.useFakeTimers();
    try {
      mocks.displays.push(secondDisplay);
      mocks.cursor = { x: 1800, y: 400 };
      const { panel, update, stopServing } = startRecording();
      expect(panel.getBounds()).toMatchObject({ x: 1200 + 723, y: 838, width: 154, height: 46 });
      // The panel joins every Space without switching Memmy itself to an accessory app.
      expect(panel.setVisibleOnAllWorkspaces).toHaveBeenCalledWith(true,
        { visibleOnFullScreen: true, skipTransformProcessType: true });
      stopServing();
      update(fromMain(), null);
      await vi.advanceTimersByTimeAsync(0);
      expect(panel.destroyed).toBe(true);
    } finally {
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });

  it('moves to the other display only after the pointer settles there', async () => {
    vi.useFakeTimers();
    try {
      const { panel, update, stopServing } = startRecording();
      expect(panel.getBounds()).toMatchObject({ x: 523, y: 838 });
      mocks.displays.push(secondDisplay);
      mocks.cursor = { x: 1800, y: 400 };
      // One tick on the second display is not enough: passing over a monitor must not drag the bar.
      await vi.advanceTimersByTimeAsync(1_500);
      expect(panel.getBounds()).toMatchObject({ x: 523 });
      await vi.advanceTimersByTimeAsync(1_500);
      expect(panel.getBounds()).toMatchObject({ x: 1200 + 723, y: 838, width: 154, height: 46 });
      // And it stays put while the pointer does not move away.
      await vi.advanceTimersByTimeAsync(3_000);
      expect(panel.getBounds()).toMatchObject({ x: 1200 + 723 });
      stopServing();
      update(fromMain(), null);
      await vi.advanceTimersByTimeAsync(0);
      expect(panel.destroyed).toBe(true);
    } finally {
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });

  it('keeps a bar the person dragged where they left it', async () => {
    vi.useFakeTimers();
    try {
      const { panel, update, stopServing } = startRecording();
      panel.setBounds({ x: 85, y: 120, width: 154, height: 46 });
      panel.emit('moved');
      mocks.displays.push(secondDisplay);
      mocks.cursor = { x: 1800, y: 400 };
      await vi.advanceTimersByTimeAsync(4_500);
      expect(panel.getBounds()).toMatchObject({ x: 85, y: 120 });
      stopServing();
      update(fromMain(), null);
      await vi.advanceTimersByTimeAsync(0);
      expect(panel.destroyed).toBe(true);
    } finally {
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });

  it('comes back to an existing display when the one it sat on disappears', async () => {
    vi.useFakeTimers();
    try {
      const { panel, update, stopServing } = startRecording();
      mocks.displays.push(secondDisplay);
      mocks.cursor = { x: 1800, y: 400 };
      await vi.advanceTimersByTimeAsync(3_000);
      expect(panel.getBounds()).toMatchObject({ x: 1200 + 723 });
      mocks.displays = [mocks.displays[0]!];
      mocks.cursor = { x: 200, y: 200 };
      mocks.displayEvents.emit('display-removed', {}, secondDisplay);
      expect(panel.getBounds()).toMatchObject({ x: 523, y: 838 });
      stopServing();
      update(fromMain(), null);
      await vi.advanceTimersByTimeAsync(0);
      expect(panel.destroyed).toBe(true);
    } finally {
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });
});

describe('recording frame', () => {
  const fromMain = () => ({ sender: mocks.main.webContents, senderFrame: mocks.main.webContents.mainFrame });
  const secondDisplay = { id: 2, bounds: { x: 1200, y: -100, width: 1600, height: 1000 }, workArea: { x: 1200, y: -75, width: 1600, height: 950 } };
  const frames = () => mocks.windows.filter(window => window.options?.title === recordingFrameTitle && !window.destroyed);

  it('shows the bar and frames every display only once capture runs, without taking clicks or covering the bar', async () => {
    vi.useFakeTimers();
    try {
      mocks.displays.push(secondDisplay);
      let hostState = 'recording';
      vi.stubGlobal('fetch', vi.fn(async (_url: unknown, init: RequestInit) => {
        const action = (JSON.parse(String(init.body)) as { input: { action: string } }).input.action;
        return { ok: true, json: async () => ({ event: { type: 'result', output: action === 'status'
          ? { sessions: [{ ...session, state: hostState }] } : { ...session, state: 'ready' } } }) };
      }));
      registerTeachingRecordingControls(() => mocks.main, () => ({ baseUrl: 'http://127.0.0.1:19000', localToken: 'test' }));
      // While the Host is still starting nothing is recorded: no bar, no frame.
      const before = mocks.windows.length;
      mocks.handles.get(`${channel}:update`)!(fromMain(), { ...session, state: 'starting' });
      expect(mocks.windows).toHaveLength(before);
      expect(frames()).toHaveLength(0);

      mocks.handles.get(`${channel}:update`)!(fromMain(), { ...session, state: 'recording' });
      const panel = mocks.windows.find(window => window.options?.title === recordingControlsTitle)!;
      expect(panel).toBeDefined();
      expect(panel.setAlwaysOnTop).toHaveBeenCalledWith(true, 'screen-saver', 1);
      // Both Teach windows carry their own title, unlike the main window ("Memmy"), and share one prefix.
      expect(recordingFrameTitle.startsWith('Memmy Teach recording ')).toBe(true);
      expect(recordingControlsTitle.startsWith('Memmy Teach recording ')).toBe(true);

      await vi.advanceTimersByTimeAsync(1_500);
      expect(frames().map(frame => frame.getBounds())).toEqual([
        expect.objectContaining(mocks.displays[0]!.bounds), expect.objectContaining(secondDisplay.bounds)]);
      for (const frame of frames()) {
        expect(frame.options).toMatchObject({ focusable: false, transparent: true, show: false });
        expect(frame.setIgnoreMouseEvents).toHaveBeenCalledWith(true);
        expect(frame.setAlwaysOnTop).toHaveBeenCalledWith(true, 'screen-saver');
        frame.emit('ready-to-show');
        expect(frame.visible).toBe(true);
      }

      // Ended from the conversation: the bar and frame leave while the Host is still saving.
      hostState = 'finalizing';
      await vi.advanceTimersByTimeAsync(1_500);
      expect(frames()).toHaveLength(0);
      expect(panel.destroyed).toBe(true);
      hostState = 'ready';
      await vi.advanceTimersByTimeAsync(1_500);
      expect(mocks.main.webContents.send.mock.calls.filter(([name]: [string]) => name === `${channel}:finished`)).toEqual([]);
      expect(frames()).toHaveLength(0);
    } finally {
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });

  it('redraws the frames when a display is connected during a recording', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => ({ event: { type: 'result',
      output: { ...session, state: 'ready' } } }) })));
    registerTeachingRecordingControls(() => mocks.main, () => ({ baseUrl: 'http://127.0.0.1:19000', localToken: 'test' }));
    mocks.handles.get(`${channel}:update`)!(fromMain(), session);
    const panel = mocks.windows.at(-1)!, first = frames();
    expect(first).toHaveLength(1);
    mocks.displays.push(secondDisplay);
    mocks.displayEvents.emit('display-added', {}, secondDisplay);
    expect(first[0]!.destroyed).toBe(true);
    expect(frames().map(frame => frame.getBounds())).toEqual([
      expect.objectContaining(mocks.displays[0]!.bounds), expect.objectContaining(secondDisplay.bounds)]);
    ipcMain.emit(`${channel}:action`, { sender: panel.webContents, senderFrame: panel.webContents.mainFrame },
      { id: session.id, action: 'stop' });
    await vi.waitFor(() => expect(panel.destroyed).toBe(true));
    expect(frames()).toHaveLength(0);
    // The frame stops following displays once the recording is over.
    mocks.displayEvents.emit('display-added', {}, secondDisplay);
    expect(frames()).toHaveLength(0);
    vi.unstubAllGlobals();
  });
});

describe('resolveFollowDecision', () => {
  it('requires the pointer to stay on the new display before moving', () => {
    expect(resolveFollowDecision(1, 1, null, 0)).toEqual({ move: false, pendingDisplayId: null, pendingSamples: 0 });
    expect(resolveFollowDecision(1, 2, null, 0)).toEqual({ move: false, pendingDisplayId: 2, pendingSamples: 1 });
    expect(resolveFollowDecision(1, 2, 2, 1)).toEqual({ move: true, pendingDisplayId: null, pendingSamples: 0 });
    // Coming back to the anchored display forgets the pending one.
    expect(resolveFollowDecision(1, 1, 2, 1)).toEqual({ move: false, pendingDisplayId: null, pendingSamples: 0 });
  });
});
