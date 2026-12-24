// @vitest-environment happy-dom
import html from '../src/main/permission-guide/index.html?raw';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import type { PermissionPanelState } from '../src/main/computer-use-onboarding.js';
import type { SettingsHint } from '../src/main/computer-use-settings-window.js';

const act = vi.fn().mockResolvedValue(true);
const close = vi.fn();
let render: (value: PermissionPanelState & { appName: string; hint?: SettingsHint }) => void;
const state = {
  appName: 'Memmy', helperApp: '/Applications/Memmy.app',
  permissions: { accessibility: 'required', screenRecording: 'required' },
  requiredPermission: 'accessibility', sideDiveControl: true, followSettings: true,
  busy: false, message: '', canContinue: false,
} as const;
const text = () => document.body.textContent!;
const click = (action: string) => {
  const button = document.querySelector<HTMLButtonElement>('[data-action="' + action + '"]');
  expect(button, action).not.toBeNull();
  button!.click();
};

beforeAll(async () => {
  document.body.innerHTML = html.slice(html.indexOf("<body>") + 6, html.indexOf("</body>"));
  vi.stubGlobal('ResizeObserver', class { observe() {} });
  Reflect.set(window, 'computerUsePermissions', {
    act, close, resize: vi.fn(), subscribe(cb: typeof render) { render = cb; },
  });
  await import('../src/main/permission-guide/card.js');
});
afterAll(() => {
  Reflect.deleteProperty(window, 'computerUsePermissions');
  vi.unstubAllGlobals();
  document.documentElement.innerHTML = '';
});

it('tracks consent in order, reverses a tick and clears stale state without granting access', () => {
  render(state);
  expect(text()).toContain('控制整台 Mac 和所有 App');
  expect(text()).not.toMatch(/选中后如何授权|查看 5 项操作|返回上一步/);
  const title = document.querySelector('h2');
  const details = document.querySelector<HTMLDetailsElement>('#permissions')!;
  expect(details.open).toBe(false);
  for (const step of ['add', 'recent', 'scope'] as const) {
    render({ ...state, hint: { step } });
    expect(document.querySelector('h2')).toBe(title);
  }
  expect(document.querySelector('.item.current')?.textContent).toContain('覆盖系统保护');
  expect(text()).toContain('仅在信任 Memmy');
  render({ ...state, hint: { step: 'review' } });
  expect(details.open).toBe(true);
  expect(document.querySelectorAll('.review li')).toHaveLength(5);
  expect(document.querySelector('.ack')?.hasAttribute('hidden')).toBe(true);
  const update = (checked: boolean[]) => render({ ...state, hint: { step: 'review', checked } });
  update([true, true, false, true, true]);
  expect(text()).toContain('4 / 5');
  expect(document.querySelector('li.next')?.textContent).toContain('历史记录');
  update([true, true, true, true, true]);
  expect(text()).toContain('5 / 5');
  expect(document.querySelectorAll('li.done')).toHaveLength(5);
  expect(document.querySelector('.item.current')?.textContent).toContain('允许系统');
  expect(document.querySelector('h2')).toBe(title);
  details.open = false;
  update([false, true, true, true, true]);
  expect(document.querySelector('li.next')?.textContent).toContain('导出');
  expect(details.open).toBe(false);
  expect(document.querySelector('.item.current')?.textContent).toContain('5 项操作');
  render(state);
  expect(document.querySelector('.ack')?.hasAttribute('hidden')).toBe(true);
  expect(document.querySelectorAll('li.done')).toHaveLength(0);
  expect(document.querySelector('.item.current')).toBeNull();
  expect(act).not.toHaveBeenCalled();
  expect(close).not.toHaveBeenCalled();
});

it('keeps help and disclosure choices stable, including when Settings cannot read a row', () => {
  render({ ...state, hint: { step: 'browse' } });
  const help = document.querySelector<HTMLDetailsElement>('#help')!;
  expect(help.open).toBe(true);
  expect(document.querySelector<HTMLDetailsElement>('#missing')?.open).toBe(true);
  help.open = false;
  render({ ...state, hint: { step: 'browse' }, busy: true });
  expect(help.open).toBe(false);
  expect(document.querySelector<HTMLButtonElement>('[data-action=recheck]')!.disabled).toBe(true);
  render({ ...state, hint: { step: 'review', checked: [true,false,false,false,false] } });
  expect(document.querySelectorAll('.review li.done')).toHaveLength(1);
  render({ ...state, hint: { step: 'review' } });
  expect(document.querySelectorAll('.review li.done,.review li.next')).toHaveLength(0);
  expect(text()).toContain('暂时无法读取确认进度');
  expect(document.querySelector('.ack')?.hasAttribute('hidden')).toBe(true);
});

it('keeps the picker in one card and copies the app name or path only on entry', async () => {
  act.mockClear();
  render({ ...state, hint: { step: 'add' } });
  click('search');
  await vi.waitFor(() => expect(text()).toContain('已复制名称'));
  render({ ...state, hint: { step: 'search' } });
  render({ ...state, hint: { step: 'search' } });
  expect(act).toHaveBeenCalledExactlyOnceWith('copyName');
  expect(text()).not.toContain('已打开选择窗口');
  act.mockResolvedValueOnce(false);
  click('path');
  await vi.waitFor(() => expect(text()).toContain('请手动复制 /Applications/Memmy.app'));
  expect(text()).not.toContain('已复制程序路径');
  expect(text()).toContain('⇧⌘G');
  click('copy');
  await vi.waitFor(() => expect(text()).toContain('已复制程序路径'));
  expect(act.mock.calls.map(c => c[0])).toEqual(['copyName','copyPath','copyPath']);
  click('back');
  expect(text()).toContain('最近请求');
});

it('shows repair, blocked input, manual settings retry and separate screen recording', async () => {
  render({ ...state, permissions: { ...state.permissions, controlStatus: 'reset' } });
  expect(text()).toContain('移除会清空');
  render({ ...state, permissions: { ...state.permissions, controlStatus: 'inputBlocked' } });
  expect(text()).toContain('鼠标和键盘输入尚未生效');
  render({ ...state, openFailed: true });
  click('settings');
  expect(act).toHaveBeenLastCalledWith('accessibility');
  const screen = { ...state, requiredPermission: 'screenRecording', sideDiveControl: false } as const;
  render({ ...screen, hint: { step: 'screen' } });
  expect(text()).not.toMatch(/设备控制|覆盖系统保护/);
  act.mockClear();
  let finishCopy!: (ok: boolean) => void;
  act.mockReturnValueOnce(new Promise<boolean>(resolve => { finishCopy = resolve; }));
  click('search');
  render(screen);
  render({ ...screen, hint: { step: 'screen' } });
  expect(text()).toContain('打开 Memmy 的屏幕录制');
  finishCopy(true);
  await vi.waitFor(() => expect(text()).toContain('已复制名称'));
  render(screen);
  render({ ...screen, hint: { step: 'screen' } });
  expect(text()).toContain('添加 Memmy');
  expect(text()).not.toContain('打开 Memmy 的屏幕录制');
  expect(text()).toContain('回到列表');
  expect(act).toHaveBeenCalledExactlyOnceWith('copyName');
  click('path');
  await vi.waitFor(() => expect(text()).toContain('已复制程序路径'));
  expect(text()).not.toContain('覆盖系统保护');
  render({ ...screen, hint: { step: 'search' } });
  render(screen);
  expect(text()).toContain('按路径添加 Memmy');
  render({ ...screen, hint: { step: 'screen' } });
  expect(text()).toContain('打开 Memmy 的屏幕录制');
  click('search');
  await vi.waitFor(() => expect(text()).toContain('已复制名称'));
  click('back');
  expect(text()).toContain('打开 Memmy 的屏幕录制');
  click('recheck');
  expect(act).toHaveBeenLastCalledWith('recheck');
  document.getElementById('close')!.click();
  expect(close).toHaveBeenCalledOnce();
});
