import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import os from 'node:os';
import { DesktopScreenCaptureTool, DesktopScreenClient } from '../../../memmy-agent/src/tools/computer-use/desktop-screen-capture.js';
import { bindScreenCaptureIpc, createDesktopScreenCapture, memmyPermissionMessage, type HelperScreenShot } from '../src/main/desktop-screen-capture.js';
import { captureMemmyScreen, computerUseAgentEnvironment, computerUseApp, memmyPermissionSnapshot, parseHelperScreenCapture, permissionsFromDoctor, resolveComputerUseBinary } from '../src/main/memmy-screen-permission.js';

// The desktop suite does not install the gateway's model adapters. A denial
// must never reach its successful-image conversion path.
vi.mock('../../../memmy-agent/src/core/agent-runtime/tools/mcp.js', () => ({
  convertMcpToolContent: () => { throw new Error('Unexpected image conversion'); },
}));
afterEach(() => vi.restoreAllMocks());

const displays = () => [{ id: 7, bounds: { x: 0, y: 0, width: 100, height: 80 } }];
function fixture(shot: HelperScreenShot = { ok: true, png: Buffer.from('png'), width: 100, height: 80, displayId: '7' }) {
  const capture = vi.fn(async () => shot);
  const guide = vi.fn(async () => undefined);
  return { capture, guide, screen: createDesktopScreenCapture({ capture, guide, getDisplays: displays, getPrimaryDisplay: () => displays()[0] }) };
}

describe('one Memmy screen permission', () => {
  it('reports macOS 13 as unsupported without executing the helper or requesting permissions', async () => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('darwin');
    vi.spyOn(os, 'release').mockReturnValue('22.6.0');
    const run = vi.fn();
    const guide = vi.fn();
    const screen = createDesktopScreenCapture({
      capture: (id, signal) => captureMemmyScreen('/unused/native-helper', id, signal, { run }),
      guide, getDisplays: displays, getPrimaryDisplay: () => displays()[0],
    });
    await expect(resolveComputerUseBinary(true, '/unused/resources')).resolves.toBeNull();
    await expect(screen()).resolves.toMatchObject({ ok: false, code: 'unavailable', message: expect.stringContaining('macOS 14') });
    expect(run).not.toHaveBeenCalled();
    expect(guide).not.toHaveBeenCalled();
  });

  it('does not send an unavailable component through the permission guide', async () => {
    const { screen, guide } = fixture({ ok: false, code: 'unavailable' });
    await expect(screen()).resolves.toMatchObject({ ok: false, code: 'unavailable' });
    expect(guide).not.toHaveBeenCalled();
  });
  it('returns the helper image without opening a second permission', async () => {
    const { screen, guide } = fixture();
    await expect(screen()).resolves.toMatchObject({ ok: true, displayId: '7', width: 100, height: 80, pngBase64: Buffer.from('png').toString('base64') });
    expect(guide).not.toHaveBeenCalled();
  });

  it.each(['27.3', '27.3.1', '27.4', '28.0'])('matches the Settings picker on macOS %s', version => {
    const message = memmyPermissionMessage(version);
    expect(message).toContain('Memmy 需要屏幕录制权限才能查看屏幕。');
    expect(message).toContain('录屏与系统录音');
    expect(message).toContain('「＋」');
    expect(message).not.toMatch(/拖|辅助功能/);
  });

  it.each([['26.4', '辅助功能'], ['27.0', '设备控制与数据访问'], ['27.2.9', '设备控制与数据访问']])(
    'retains the pre-picker guidance on macOS %s', (version, pane) => {
      expect(memmyPermissionMessage(version)).toContain('同一套权限');
      expect(memmyPermissionMessage(version)).toContain('拖进系统设置');
      expect(memmyPermissionMessage(version)).toContain(pane);
    });

  it('opens the same Memmy guide once when that permission is missing', async () => {
    const { screen, guide, capture } = fixture({ ok: false, code: 'permission_required' });
    const first = await screen();
    const second = await screen();
    expect(first).toMatchObject({ ok: false, code: 'permission_required', message: memmyPermissionMessage() });
    expect(second).toMatchObject({ ok: false, code: 'permission_required' });
    expect(guide).toHaveBeenCalledOnce();
    expect(capture).toHaveBeenCalledTimes(2);
    expect(memmyPermissionMessage()).toContain('不需要再单独授权另一个程序');
    expect(memmyPermissionMessage()).not.toContain('Electron');
  });

  it('asks again after a successful capture if permission is removed', async () => {
    const capture = vi.fn<(...args: unknown[]) => Promise<HelperScreenShot>>()
      .mockResolvedValueOnce({ ok: true, png: Buffer.from('png'), width: 20, height: 20, displayId: '7' })
      .mockResolvedValue({ ok: false, code: 'permission_required' });
    const guide = vi.fn(async () => undefined);
    const screen = createDesktopScreenCapture({ capture, guide, getDisplays: displays, getPrimaryDisplay: () => displays()[0] });
    await screen();
    await screen();
    await screen();
    expect(guide).toHaveBeenCalledOnce();
  });

  it('does not substitute another display or accept an oversized image', async () => {
    const missing = fixture({ ok: true, png: Buffer.from('png'), width: 10, height: 10, displayId: '999' });
    await expect(missing.screen('999')).resolves.toMatchObject({ ok: false, code: 'capture_failed' });
    const huge = fixture({ ok: true, png: Buffer.alloc(901 * 1024), width: 100, height: 80, displayId: '7' });
    await expect(huge.screen()).resolves.toMatchObject({ ok: false, code: 'capture_failed' });
  });
});

describe('helper screen capture', () => {
  it('returns missing permission without restarting the agent used by History', async () => {
    const run = vi.fn()
      .mockResolvedValueOnce({ stdout: '{"ok":false,"code":"permission_required"}\n', stderr: '' })
      .mockResolvedValueOnce({ stdout: JSON.stringify({ ok: true, pngBase64: Buffer.from('png').toString('base64'), width: 8, height: 4, displayId: '7' }), stderr: '' });
    const binary = '/Apps/Memmy Computer Use.app/Contents/MacOS/MemmyComputerUse';
    await expect(captureMemmyScreen(binary, undefined, undefined, { run }))
      .resolves.toEqual({ ok: false, code: 'permission_required' });
    expect(run).toHaveBeenCalledOnce();
    // A later request can succeed after the user's permission/restart flow.
    await expect(captureMemmyScreen(binary, undefined, undefined, { run }))
      .resolves.toMatchObject({ ok: true, width: 8, height: 4, displayId: '7' });
    expect(run).toHaveBeenCalledTimes(2);
    expect(run).toHaveBeenLastCalledWith('/Apps/Memmy Computer Use.app/Contents/MacOS/MemmyComputerUse', ['capture-screen'], undefined);
  });

  it('parses doctor output into the one permission record', () => {
    expect(permissionsFromDoctor('Permissions: accessibility=granted, screenRecording=missing\n')).toEqual({
      accessibility: 'granted', screenRecording: 'required',
    });
    expect(memmyPermissionSnapshot('{"accessibility":true,"inputMonitoring":false,"screenRecording":true}\n')).toEqual({
      accessibility: 'granted', inputMonitoring: 'required', screenRecording: 'granted',
    });
    expect(parseHelperScreenCapture('not json')).toBeNull();
    expect(computerUseApp('/Apps/Memmy Computer Use.app/Contents/MacOS/MemmyComputerUse')).toBe('/Apps/Memmy Computer Use.app');
    expect(computerUseAgentEnvironment('/Apps/Memmy Computer Use.app/Contents/MacOS/MemmyComputerUse')
      .OPEN_COMPUTER_USE_AGENT_SOCKET_NAMESPACE).toBe('memmy:/Apps/Memmy Computer Use.app');
  });
});

function child() { return Object.assign(new EventEmitter(), { connected: true, send: vi.fn((_message: any, cb: any) => cb?.(null)) }); }
it.each(['27.2.9', '27.3.1'])('returns version-specific recording guidance to get_screen_state and stopTurn on macOS %s', async version => {
  const desktop = child(), gateway = child();
  desktop.send.mockImplementation((message, done) => { gateway.emit('message', message); done?.(null); });
  gateway.send.mockImplementation((message, done) => { desktop.emit('message', message); done?.(null); });
  const { screen, guide } = fixture({ ok: false, code: 'permission_required' });
  const dispose = bindScreenCaptureIpc(desktop as any, () => true, screen);
  const descriptor = Object.getOwnPropertyDescriptor(process, 'getSystemVersion');
  try {
    Object.defineProperty(process, 'getSystemVersion', { configurable: true, value: () => version });
    const client = new DesktopScreenClient(gateway as any);
    await client.initialize();
    const tool = new DesktopScreenCaptureTool(() => true, client);
    const stopTurn = vi.fn();
    const reply = await tool.execute({ display_id: 7 }, { stopTurn });
    expect(stopTurn).toHaveBeenCalledExactlyOnceWith(reply);
    expect(reply).toContain('此次没有向模型返回屏幕图片');
    expect(reply).toContain('完成后请重新发送消息');
    expect(guide).toHaveBeenCalledOnce();
    if (version === '27.3.1') {
      expect(reply).toContain('录屏与系统录音');
      expect(reply).toContain('打开 **Memmy** 的开关');
      expect(reply).toContain('「＋」');
      expect(reply).not.toMatch(/拖|辅助功能|设备控制|同一套权限/);
    } else {
      expect(reply).toContain('拖进系统设置');
      expect(reply).toContain('设备控制与数据访问');
    }
  } finally {
    gateway.emit('disconnect');
    dispose();
    if (descriptor) Object.defineProperty(process, 'getSystemVersion', descriptor);
    else Reflect.deleteProperty(process, 'getSystemVersion');
  }
});
it('private IPC only handles its protocol and discards responses from an old generation', async () => {
  const process = child(); let live = true; let finish!: (value: any) => void;
  const handler = vi.fn(() => new Promise<any>(resolve => { finish = resolve; }));
  const dispose = bindScreenCaptureIpc(process as any, () => live, handler);
  process.emit('message', { type: 'memmy-agent:restart' }); expect(handler).not.toHaveBeenCalled();
  process.emit('message', { type: 'memmy:screen-capture:capabilities', requestId: 'hello', version: 1 });
  expect(process.send).toHaveBeenLastCalledWith(expect.objectContaining({ available: true }), expect.any(Function));
  process.emit('message', { type: 'memmy:screen-capture:request', requestId: 'one', displayId: '7' });
  await vi.waitFor(() => expect(handler).toHaveBeenCalledOnce());
  live = false; finish({ ok: false, code: 'cancelled', message: 'stale' });
  await Promise.resolve(); await Promise.resolve(); expect(process.send).toHaveBeenCalledTimes(1);
  dispose(); expect(process.listenerCount('message')).toBe(0);
});
it('cancellation and child disconnect release pending jobs without sending images', async () => {
  const process = child(); const signals: AbortSignal[] = [];
  const handler = vi.fn((_id, signal) => { signals.push(signal); return new Promise<any>(() => {}); });
  const dispose = bindScreenCaptureIpc(process as any, () => true, handler);
  process.emit('message', { type: 'memmy:screen-capture:request', requestId: 'one' });
  await vi.waitFor(() => expect(handler).toHaveBeenCalledOnce());
  process.emit('message', { type: 'memmy:screen-capture:cancel', requestId: 'one' }); expect(signals[0].aborted).toBe(true);
  process.emit('message', { type: 'memmy:screen-capture:request', requestId: 'two' });
  await vi.waitFor(() => expect(handler).toHaveBeenCalledTimes(2));
  process.emit('disconnect'); expect(signals[1].aborted).toBe(true); expect(process.send).not.toHaveBeenCalled(); dispose();
});
