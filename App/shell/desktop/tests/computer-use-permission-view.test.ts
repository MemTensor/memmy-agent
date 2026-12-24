// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { PermissionPanelState } from '../src/main/computer-use-onboarding.js';
import { computerUsePermissionHtml } from '../src/main/computer-use-permission-view.js';

let render: (state: PermissionPanelState & {
  appPicker?: boolean; canDragHelper?: boolean; deviceControlPane?: string;
}) => void;
const act = vi.fn();
const initial = (): PermissionPanelState => ({
  helperApp: '/Applications/Memmy.app', busy: false, canContinue: true,
  requiredPermission: 'accessibility', message: '',
  permissions: { accessibility: 'required', screenRecording: 'unknown' },
});
const button = (id: string) => document.getElementById(id) as HTMLButtonElement;
const message = () => document.getElementById('message')!.textContent;
const expectActionsVisible = () => {
  for (const id of ['aftercare', 'reopen', 'copyPath', 'primary']) {
    const element = document.getElementById(id)!;
    expect(element.hidden).toBe(false);
    expect(getComputedStyle(element).display).not.toBe('none');
  }
};

beforeEach(() => {
  act.mockClear();
  vi.stubGlobal('ResizeObserver', class { observe() {} });
  Reflect.set(window, 'computerUsePermissions', {
    act, close: vi.fn(), dragHelper: vi.fn(), resize: vi.fn(),
    subscribe: (callback: typeof render) => { render = callback; },
  });
  document.documentElement.innerHTML = computerUsePermissionHtml('test');
  // Run the actual view script after installing the preload bridge.
  new Function(document.querySelector('script')!.textContent!)();
});
afterEach(() => {
  document.documentElement.innerHTML = '';
  Reflect.deleteProperty(window, 'computerUsePermissions');
  vi.unstubAllGlobals();
});

it('shows instructions and actions before the first host update, then enables them immediately', () => {
  expectActionsVisible();
  expect(message()).toBe('开启权限后，点击「重新检测」');
  for (const id of ['settings', 'reopen', 'copyPath', 'primary']) {
    expect(button(id).disabled).toBe(true);
    button(id).click();
  }
  expect(act).not.toHaveBeenCalled();
  render(initial());
  expectActionsVisible();
  for (const id of ['reopen', 'copyPath', 'primary']) expect(button(id).disabled).toBe(false);
  button('reopen').click(); button('copyPath').click(); button('primary').click();
  expect(act.mock.calls.map(([action]) => action)).toEqual(['accessibility', 'copyPath', 'recheck']);
});

it('keeps actions visible during checking, disables duplicate actions, and restores retry on failure', () => {
  render({ ...initial(), busy: true });
  expectActionsVisible();
  expect(message()).toBe('正在检测权限…');
  expect(button('primary').textContent).toBe('检测中…');
  for (const id of ['reopen', 'copyPath', 'primary']) {
    expect(button(id).disabled).toBe(true);
    button(id).click();
  }
  expect(act).not.toHaveBeenCalled();
  expect(button('close').disabled).toBe(false);
  expect(button('back').disabled).toBe(false);
  render({ ...initial(), message: '暂时无法检测，请重试。',
    permissions: { accessibility: 'unknown', screenRecording: 'unknown', failure: 'unavailable' } });
  expectActionsVisible();
  expect(message()).toBe('暂时无法检测，请重试。');
  expect(button('primary').textContent).toBe('重新检测');
  for (const id of ['reopen', 'copyPath', 'primary']) expect(button(id).disabled).toBe(false);
});

it('uses the recent requester and explains both control scopes without offering a drag', () => {
  const next = { ...initial(), sideDiveControl: true, canContinue: false, appPicker: true, canDragHelper: true,
    appName: 'Memmy Computer Use (Dev)', deviceControlPane: '系统与 App 保护覆盖' };
  render(next);
  expect(button('settings').textContent).toBe('系统与 App 保护覆盖');
  const tile = document.getElementById('helper-drag')!;
  expect(tile.hidden).toBe(true);
  expect(tile.getAttribute('draggable')).toBe('false');
  expect(tile.getAttribute('aria-label')).not.toContain('拖');
  tile.dispatchEvent(new Event('dragstart'));
  expect(Reflect.get(window, 'computerUsePermissions').dragHelper).not.toHaveBeenCalled();
  expect(button('select').textContent).toContain('「最近请求」中选择 Memmy Computer Use (Dev)');
  expect(button('scope').textContent).toContain('「选取 App」');
  expect(button('scope').textContent).toContain('只允许部分 App 也可以使用 SideDive');
  expect(button('confirm').textContent).toContain('如需控制整台 Mac');
  button('copyPath').click();
  expect(act).toHaveBeenCalledExactlyOnceWith('copyPath');
  render({ ...next, permissions: { ...next.permissions, accessibility: 'granted', controlStatus: 'limited' } });
  expect(button('steps').hidden).toBe(true);
  expect(button('primary').textContent).toBe('完成');
  render({ ...next, permissions: { ...next.permissions, accessibility: 'granted' } });
  expect(button('steps').hidden).toBe(true);
});

it('uses only relevant picker instructions for other permissions and retains legacy drag', () => {
  render({ ...initial(), appPicker: true, requiredPermission: 'screenRecording' });
  expect(button('steps').textContent).toContain('录屏与系统录音');
  expect(button('steps').textContent).not.toContain('覆盖系统保护');
  render({ ...initial(), appPicker: true, requiredPermission: 'inputMonitoring' });
  expect(button('steps').textContent).toContain('监控输入');
  expect(button('steps').textContent).not.toContain('录屏');
  render({ ...initial(), appPicker: false, canDragHelper: true });
  expect(button('steps').hidden).toBe(true);
  expect(button('helper-drag').hidden).toBe(false);
  expect(button('helper-drag').getAttribute('draggable')).toBe('true');
  expect(button('settings').textContent).toContain('拖入「辅助功能」');
});

it.each([true, false])('keeps the action row in place when permissions are ready (canContinue=%s)', canContinue => {
  render({ ...initial(), canContinue, message: '权限已就绪。',
    permissions: { accessibility: 'granted', screenRecording: 'unknown' } });
  expectActionsVisible();
  expect(button('reopen').disabled).toBe(true);
  expect(button('copyPath').disabled).toBe(false);
  expect(button('primary').disabled).toBe(false);
  expect(button('primary').textContent).toBe(canContinue ? '继续任务' : '完成');
  button('primary').click();
  expect(act).toHaveBeenCalledExactlyOnceWith('continue');
});

it('limits SideDive artwork to the SideDive permission flow', () => {
  render({ ...initial(), sideDiveControl: true });
  const guide = document.querySelector('.arrow.side-dive-guide')!;
  const shared = document.querySelector('.arrow.shared-guide')!;
  expect(getComputedStyle(guide).display).not.toBe('none');
  expect(getComputedStyle(shared).display).toBe('none');
  render(initial());
  expect(getComputedStyle(guide).display).toBe('none');
  expect(getComputedStyle(shared).display).not.toBe('none');
});
