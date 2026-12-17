import { createNativeSurfaceActionHandler } from '../../../src/tools/computer-use/native-surface-control.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { RequestContext } from '../../../src/core/agent-runtime/tools/context.js';
import { ManagedOcuSession, OCU_TOOLS } from '../../../src/tools/computer-use/managed-ocu-session.js';
import { MCPToolWrapper } from '../../../src/core/agent-runtime/tools/mcp.js';
import { InstalledAppIdentityLookupError, NativeAppApprovalDenied, NativeAppApprovalGate, NativeAppApprovalStore }
  from '../../../src/tools/computer-use/native-app-approvals.js';

const APP_ID = 'Microsoft.WindowsCalculator_8wekyb3d8bbwe!App';
const identity = { platform: 'win32' as const, appId: APP_ID, displayName: '计算器' };
const runningApp = { appId: APP_ID, displayName: '计算器', processName: 'CalculatorApp',
  pid: 2049, aliases: ['Calculator'] };
const listing = { content: [{ type: 'text', text: '计算器 -- CalculatorApp [running, pid=2049]' }],
  _meta: { memmyComputerUse: { runningApps: { version: 1, apps: [runningApp] } } } };
const state = { content: [{ type: 'text', text: 'Calculator buttons 3, +, 2, =' }],
  _meta: { memmyComputerUse: { targetWindowID: 1001, pid: 2049, observationID: 'calculator-observation' } } };
const roots: string[] = [];
const owners: ManagedOcuSession[] = [];
const context = new RequestContext({ messageId: 'user-message', sessionKey: 'calculator-chat',
  channel: 'websocket', chatId: 'calculator-chat' });
function fixture(ask = vi.fn().mockResolvedValue('allow-once'), approvals = true,
  resolver = vi.fn().mockRejectedValue(new InstalledAppIdentityLookupError('not-found'))) {
  const root = mkdtempSync(join(tmpdir(), 'memmy-win-app-identity-')); roots.push(root);
  const callTool = vi.fn(async (name: string, _args: Record<string, unknown>): Promise<any> => name === 'list_apps' ? listing : state);
  const gate = new NativeAppApprovalGate(new NativeAppApprovalStore(join(root, 'approvals.json')), ask);
  const wait = vi.fn().mockResolvedValue(true);
  const owner = new ManagedOcuSession(async () => ({ close: async () => undefined, session: {
    ping: async () => ({}), callTool,
    listTools: async () => ({ tools: [...OCU_TOOLS].map(name => ({ name, inputSchema: {} })) }),
  } }), async () => ({ state: 'granted' }), undefined, undefined,
  { platform: 'win32', appApprovals: approvals ? gate : null, windowsWaitForTargetIdle: wait, appIdentityResolver: resolver });
  owners.push(owner);
  return { owner, callTool, ask, wait, resolver };
}
afterEach(async () => {
  for (const owner of owners.splice(0)) await owner.close();
  roots.splice(0).forEach(root => rmSync(root, { recursive: true, force: true }));
  vi.restoreAllMocks();
});

describe('Windows localized application identity and approval dispatch', () => {
  it('keeps an ambiguous Windows name recoverable, without approval or input, then resolves an exact PID', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const f = fixture(undefined, true, vi.fn().mockRejectedValue(new InstalledAppIdentityLookupError('ambiguous')));
    const candidates = { ...listing, _meta: { memmyComputerUse: { runningApps: { version: 1,
      apps: [runningApp, { ...runningApp, pid: 2050 }] } } } };
    f.callTool.mockImplementation(async name => name === 'list_apps' ? candidates : state);
    const tool = new MCPToolWrapper({}, 'memmy-computer-use', { name: 'get_app_state' }, 30, undefined, f.owner);
    tool.setContext(context);
    const stopTurn = vi.fn();
    const unresolved = await tool.execute({ app: 'Installed alias' }, { stopTurn });
    expect(unresolved).toContain('list_apps');
    expect(unresolved).toContain('尚未请求应用授权');
    expect(stopTurn).not.toHaveBeenCalled();
    expect(f.ask).not.toHaveBeenCalled();
    expect(f.callTool.mock.calls.map(call => call[0])).toEqual(['list_apps']);

    await f.owner.invoke('list_apps', {}, 30, context);
    const resolved = await f.owner.invoke('get_app_state', { app: '2049' }, 30, context);
    expect(resolved._meta.memmyComputerUse).toMatchObject({ targetWindowID: 1001, pid: 2049 });
    expect(f.ask).toHaveBeenCalledExactlyOnceWith(identity);
    expect(f.callTool.mock.calls.map(call => call[0])).toEqual(['list_apps', 'list_apps', 'list_apps', 'get_app_state']);
    expect(f.callTool.mock.calls.at(-1)![1]).toMatchObject({ app: '2049', _memmy_expected_app_id: APP_ID });
  });

  it('requires a PID for same-name portable editors and sends input only to the observed target', async () => {
    const f = fixture(); // The installed-app lookup has no entry for either process.
    const editors = [901, 902].map(pid => ({
      appId: 'acmeedit', processName: 'acmeedit', displayName: 'Acme Editor', pid, aliases: [],
    }));
    const documents = new Map([[901, 'Control document'], [902, 'Target document']]);
    f.callTool.mockImplementation(async (name, args) => {
      if (name === 'list_apps') return { content: [], _meta: { memmyComputerUse: {
        runningApps: { version: 1, apps: editors },
      } } };
      const pid = Number(args.app);
      if (!documents.has(pid)) throw new Error('Expected an exact editor PID');
      if (name === 'type_text') documents.set(pid, documents.get(pid) + String(args.text));
      return { content: [{ type: 'text', text: documents.get(pid)! }], _meta: { memmyComputerUse: {
        targetWindowID: pid + 1000, pid, observationID: `observation-${pid}`,
      } } };
    });
    const observe = new MCPToolWrapper({}, 'memmy-computer-use', { name: 'get_app_state' }, 30, undefined, f.owner);
    const input = new MCPToolWrapper({}, 'memmy-computer-use', { name: 'type_text' }, 30, undefined, f.owner);
    observe.setContext(context);
    input.setContext(context);
    const stopTurn = vi.fn();
    const result = await observe.execute({ app: 'Acme Editor' }, { stopTurn });
    expect(result).toContain('list_apps');
    expect(stopTurn).not.toHaveBeenCalled();
    expect(f.ask).not.toHaveBeenCalled();
    expect(f.callTool.mock.calls.map(call => call[0])).toEqual(['list_apps']);

    expect(await observe.execute({ app: '901' })).toContain('Control document');
    expect(await observe.execute({ app: '902' })).toContain('Target document');
    expect(f.ask).toHaveBeenCalledWith({ platform: 'win32', appId: 'acmeedit', displayName: 'Acme Editor' });
    await input.execute({ app: '902', text: ' edited' });
    expect(f.callTool.mock.calls.at(-1)?.[1]).toMatchObject({
      app: '902', window_id: 1902, observation_id: 'observation-902', _memmy_expected_app_id: 'acmeedit',
    });
    expect(documents.get(901)).toBe('Control document');
    expect(documents.get(902)).toBe('Target document edited');
  });

  it('selects only the exact PID and requests a fresh list if that PID exits', async () => {
    const f = fixture();
    const editor = { appId: 'acmeedit', displayName: 'Acme Editor', processName: 'acmeedit', pid: 2048, aliases: [] };
    const other = { appId: '2048', displayName: '2048', processName: '2048', pid: 6080, aliases: ['2048'] };
    let apps = [editor, { ...editor, pid: 8140 }, other];
    f.callTool.mockImplementation(async name => name === 'list_apps'
      ? { content: [], _meta: { memmyComputerUse: { runningApps: { version: 1, apps } } } }
      : { ...state, _meta: { memmyComputerUse: { targetWindowID: 1001, pid: 2048 } } });
    await f.owner.invoke('get_app_state', { app: '2048' }, 30, context);
    expect(f.callTool.mock.calls.at(-1)).toMatchObject(['get_app_state',
      expect.objectContaining({ app: '2048', _memmy_expected_app_id: 'acmeedit' }), 30, expect.any(AbortSignal)]);
    apps = apps.filter(app => app.pid !== 2048);
    const missing = await f.owner.invoke('type_text', { app: '2048', text: 'test' }, 30, context);
    expect(missing.content[0].text).toContain('list_apps');
    expect(missing._meta.memmyComputerUse.noActionDispatched).toBe(true);
    expect(f.callTool.mock.calls.map(call => call[0])).toEqual(['list_apps', 'get_app_state', 'list_apps']);
    expect(f.ask).toHaveBeenCalledExactlyOnceWith({ platform: 'win32', appId: 'acmeedit', displayName: 'Acme Editor' });
    expect(f.resolver).not.toHaveBeenCalled();
  });

  it('requires an explicit PID even if installed discovery recognizes a single running app', async () => {
    const f = fixture(undefined, true, vi.fn().mockResolvedValue({ ...identity, runtimeSelector: '2049' }));
    const result = await f.owner.invoke('get_app_state', { app: '计算器' }, 30, context);
    expect(result.content[0].text).toContain('list_apps');
    expect(f.ask).not.toHaveBeenCalled();
    expect(f.callTool.mock.calls.map(call => call[0])).toEqual(['list_apps']);
  });

  it('still ends the turn after an actual Windows app approval refusal', async () => {
    const f = fixture(vi.fn().mockResolvedValue('deny'));
    const tool = new MCPToolWrapper({}, 'memmy-computer-use', { name: 'get_app_state' }, 30, undefined, f.owner);
    tool.setContext(context);
    const stopTurn = vi.fn();
    const result = await tool.execute({ app: '2049' }, { stopTurn });
    expect(result).toContain('was not allowed');
    expect(stopTurn).toHaveBeenCalledExactlyOnceWith(result);
    expect(f.ask).toHaveBeenCalledExactlyOnceWith(identity);
    expect(f.callTool.mock.calls.map(call => call[0])).toEqual(['list_apps']);
  });

  it('waits for approval of the native package identity and binds the selected PID to that identity', async () => {
    let approve!: (value: string) => void;
    const ask = vi.fn(() => new Promise<string>(resolve => { approve = resolve; }));
    const f = fixture(ask);
    const pending = f.owner.invoke('get_app_state', { app: '2049', require_screenshot: true,
      _memmy_expected_app_id: 'forged.identity' }, 30, context);
    await vi.waitFor(() => expect(ask).toHaveBeenCalledOnce());
    expect(ask).toHaveBeenCalledWith(identity);
    expect(f.callTool.mock.calls.map(call => call[0])).toEqual(['list_apps']);
    approve('allow-once'); await pending;
    expect(f.callTool).toHaveBeenLastCalledWith('get_app_state', expect.objectContaining({ app: '2049',
      require_screenshot: true, _memmy_expected_app_id: APP_ID, _host_deadline_epoch_ms: expect.any(Number) }),
    30, expect.any(AbortSignal));
  });

  it('withholds every target tool when approval is denied', async () => {
    const f = fixture(vi.fn().mockResolvedValue('deny'));
    await expect(f.owner.invoke('click', { app: '2049', element_index: 3 }, 30, context))
      .rejects.toBeInstanceOf(NativeAppApprovalDenied);
    expect(f.ask).toHaveBeenCalledWith(identity);
    expect(f.callTool.mock.calls.map(call => call[0])).toEqual(['list_apps']);
  });

  it('carries the approved identity when a model action is replaced by a fresh observation', async () => {
    const f = fixture();
    const result = await f.owner.invoke('click', { app: '2049', element_index: 3,
      _memmy_expected_app_id: 'forged.identity' }, 30, context, undefined, { modelVisible: true });
    expect(result._meta.memmyComputerUse).toMatchObject({ noActionDispatched: true });
    expect(f.callTool.mock.calls.map(call => call[0])).toEqual(['list_apps', 'get_app_state']);
    expect(f.callTool.mock.calls[1][1]).toMatchObject({ app: '2049', _memmy_expected_app_id: APP_ID });
    expect(f.callTool.mock.calls[1][1]).not.toHaveProperty('element_index');
  });

  it('retains identity and window binding during a user-input yield without replaying the action', async () => {
    const f = fixture();
    await f.owner.invoke('get_app_state', { app: '2049' }, 30, context);
    f.callTool.mockImplementation(async (name: string) => name === 'list_apps' ? listing : name === 'click'
      ? { isError: true, content: [{ type: 'text', text: 'Physical input detected' }],
        _meta: { memmyComputerUse: { targetWindowID: 1001, pid: 2049, userYield: { dispatched: false } } } }
      : state);
    const result = await f.owner.invoke('click', { app: '2049', element_index: 3 }, 30, context);
    expect(result.content[0].text).toContain('was NOT dispatched');
    expect(f.callTool.mock.calls.map(call => call[0])).toEqual(['list_apps', 'get_app_state',
      'list_apps', 'click', 'get_app_state']);
    expect(f.callTool.mock.calls[4][1]).toMatchObject({ app: '2049', window_id: 1001, _memmy_expected_app_id: APP_ID });
    expect(f.wait).toHaveBeenCalledOnce();
  });

  it('does not borrow a stale discovery result when the selected app has exited', async () => {
    const f = fixture();
    await f.owner.invoke('get_app_state', { app: '2049' }, 30, context);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    f.callTool.mockResolvedValueOnce({ ...listing,
      _meta: { memmyComputerUse: { runningApps: { version: 1, apps: [] } } } });
    const missing = await f.owner.invoke('click', { app: '2049', element_index: 3 }, 30, context);
    expect(missing.content[0].text).toContain('list_apps');
    expect(f.ask).toHaveBeenCalledOnce();
    expect(f.callTool.mock.calls.map(call => call[0])).toEqual(['list_apps', 'get_app_state', 'list_apps']);
  });

  it('approves an app missing from the running list, opens it by identity, then acts on its new window by PID', async () => {
    const weixin = { platform: 'win32' as const, appId: 'Weixin', displayName: '微信' };
    const f = fixture(undefined, true, vi.fn().mockResolvedValue(weixin));
    const opened = { content: [{ type: 'text', text: 'Weixin chat list' }],
      _meta: { memmyComputerUse: { targetWindowID: 3002, pid: 3001, observationID: 'weixin-observation' } } };
    const running = { ...listing, _meta: { memmyComputerUse: { runningApps: { version: 1, apps: [runningApp,
      { appId: 'Weixin', displayName: '微信', processName: 'Weixin', pid: 3001, aliases: [] }] } } } };
    let launched = false;
    f.callTool.mockImplementation(async (name: string) => {
      if (name === 'list_apps') return launched ? running : listing;
      launched = true;
      return opened;
    });
    const result = await f.owner.invoke('get_app_state', { app: '微信' }, 30, context, undefined, { modelVisible: true });
    expect(f.resolver).toHaveBeenCalledWith('微信', 'win32', expect.any(AbortSignal));
    expect(f.ask).toHaveBeenCalledWith(weixin);
    expect(f.callTool.mock.calls[1][1]).toMatchObject({ app: 'Weixin', _memmy_expected_app_id: 'Weixin' });
    f.owner.presentModelResult('get_app_state', { app: '微信' }, result, 'Weixin chat list', context);
    await f.owner.invoke('click', { app: '3001', element_index: 3 }, 30, context, undefined, { modelVisible: true });
    expect(f.ask).toHaveBeenCalledOnce();
    expect(f.callTool.mock.calls.map(call => call[0])).toEqual(['list_apps', 'get_app_state', 'list_apps', 'click']);
    expect(f.callTool.mock.calls[3][1]).toMatchObject({ app: '3001', window_id: 3002,
      observation_id: 'weixin-observation', _memmy_expected_app_id: 'Weixin' });
  });

  it('scrolls the window returned by a named launch when another Notepad process is running', async () => {
    const app = { platform: 'win32', appId: 'notepad', displayName: 'Notepad' };
    const f = fixture(undefined, true, vi.fn().mockResolvedValue(app));
    const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYIIA=';
    const opened = { content: [{ type: 'image', mimeType: 'image/png', data: png }],
      _meta: { memmyComputerUse: { targetWindowID: 52, pid: 20, observationID: 'notepad-document' } } };
    let launched = false;
    f.callTool.mockImplementation(async name => {
      if (name === 'list_apps') return { content: [], _meta: { memmyComputerUse: { runningApps: { version: 1,
        apps: launched ? [20, 21].map(pid => ({ ...app, processName: 'notepad', pid })) : [] } } } };
      launched = true;
      return opened;
    });
    const result = await f.owner.invoke('get_app_state', { app: 'Notepad' }, 30, context);
    const { pid, targetWindowID } = result._meta.memmyComputerUse;
    const identity = { sessionKey: 'test', channel: 'gui', chatId: 'test', targetId: 'notepad-document' };
    const handle = createNativeSurfaceActionHandler({ managed: f.owner, context, timeout: 30, platform: 'win32',
      appName: 'Notepad', identity, initialFrame: { url: `data:image/png;base64,${png}`, width: 1, height: 1,
        targetPid: pid, targetWindowId: targetWindowID } });
    f.callTool.mockClear();
    await handle({ ...identity, type: 'memmy:computer-use-surface:action', surface: 'computer', action: 'scroll',
      deltaY: 120, x: 0.5, y: 0.5, frameMode: 'live', frameWidth: 1, frameHeight: 1 });
    const calls = f.callTool.mock.calls.filter(([name]) => name !== 'list_apps');
    expect(calls.map(([name]) => name)).toEqual(['get_app_state', 'scroll', 'get_app_state']);
    for (const [, args] of calls) expect(args).toMatchObject({ app: '20', window_id: 52, _memmy_expected_app_id: 'notepad' });
    expect(f.resolver).toHaveBeenCalledTimes(1);
  });

  it('keeps a numeric installed identity separate from the selector when opening a closed app', async () => {
    const installed = { platform: 'win32', appId: '2048', displayName: 'Number Game' };
    const f = fixture(undefined, true, vi.fn().mockResolvedValue(installed));
    await f.owner.invoke('get_app_state', { app: 'Number Game' }, 30, context);
    expect(f.ask).toHaveBeenCalledExactlyOnceWith(installed);
    expect(f.callTool.mock.calls.at(-1)?.[1]).toMatchObject({ app: 'Number Game', _memmy_expected_app_id: '2048' });
  });

  it('strips forged private identity fields even when the host approval gate is disabled', async () => {
    const f = fixture(undefined, false);
    await f.owner.invoke('get_app_state', { app: 'CalculatorApp', _memmy_expected_app_id: APP_ID }, 30, context);
    expect(f.callTool.mock.calls[0][1]).not.toHaveProperty('_memmy_expected_app_id');
  });
});
