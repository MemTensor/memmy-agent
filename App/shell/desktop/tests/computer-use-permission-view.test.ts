// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { PermissionPanelState } from '../src/main/computer-use-onboarding.js';
import { computerUsePermissionHtml } from '../src/main/computer-use-permission-view.js';

let render: (state: PermissionPanelState) => void;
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
  expect(message()).toBe('开启权限后，点击“重新检测”。');
  for (const id of ['settings', 'reopen', 'copyPath', 'primary']) {
    expect(button(id).disabled).toBe(true);
    button(id).click();
  }
  expect(act).not.toHaveBeenCalled();
  render(initial());
  expect(button('settings').textContent).toMatch(/Memmy.*选中该行.*「−」移除。\n将下方图标拖入.*打开右侧开关/);
  expectActionsVisible();
  for (const id of ['reopen', 'copyPath', 'primary']) expect(button(id).disabled).toBe(false);
  button('reopen').click(); button('copyPath').click(); button('primary').click();
  expect(act.mock.calls.map(([action]) => action)).toEqual(['accessibility', 'copyPath', 'recheck']);
});

it.each(['inputMonitoring', 'screenRecording'] as const)('explains how to replace a stale %s grant', requiredPermission => {
  render({ ...initial(), requiredPermission });
  expect(button('settings').textContent).toContain(requiredPermission === 'inputMonitoring' ? '输入监控' : '屏幕录制');
  expect(button('settings').textContent).toMatch(/旧授权.*「−」移除。\n再拖入.*没有「−」时请按系统提示/);
  button('settings').click();
  expect(act).toHaveBeenCalledWith(requiredPermission);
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
  expect(button('settings').textContent).not.toContain('移除');
  expect(button('primary').textContent).toBe('重新检测');
  for (const id of ['reopen', 'copyPath', 'primary']) expect(button(id).disabled).toBe(false);
});

it.each([true, false])('keeps the action row in place when permissions are ready (canContinue=%s)', canContinue => {
  render({ ...initial(), canContinue, message: '权限已就绪。',
    permissions: { accessibility: 'granted', screenRecording: 'unknown' } });
  expectActionsVisible();
  expect(button('reopen').disabled).toBe(true);
  expect(button('settings').textContent).not.toContain('移除');
  expect(button('copyPath').disabled).toBe(false);
  expect(button('primary').disabled).toBe(false);
  expect(button('primary').textContent).toBe(canContinue ? '继续任务' : '完成');
  button('primary').click();
  expect(act).toHaveBeenCalledExactlyOnceWith('continue');
});
