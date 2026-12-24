import { describe, expect, it, vi } from 'vitest';
import { hasRequiredSideDivePermissions } from '@memmy/desktop-interface';
import { memmyPermissionSnapshot } from '../src/main/memmy-screen-permission.js';
import { parseSettingsGuide, watchSystemSettingsWindow } from '../src/main/computer-use-settings-window.js';
import { usesSideDiveFullControl } from '../src/main/side-dive/permission-policy.js';
import { EventEmitter } from 'node:events';

describe('SideDive on macOS 27.3.x', () => {
  it.each(['27.3', '27.3.0', '27.3.1', '27.3.12'])('uses full control for %s', v => {
    expect(usesSideDiveFullControl(v)).toBe(true);
  });
  it.each(['', '26.3', '27.2.9', '27.30', '27.4.1', '28.0'])('preserves existing flows for %s', v => {
    expect(usesSideDiveFullControl(v)).toBe(false);
  });
  it.each([
    [true, true, true, 'granted', undefined],
    [true, true, false, 'required', 'inputBlocked'],
    [true, false, true, 'required', 'reset'],
    [true, false, false, 'required', 'reset'],
    [true, true, undefined, 'unknown', undefined],
    [true, undefined, true, 'unknown', undefined],
    [false, true, true, 'required', undefined],
  ] as const)('checks AX %s, all apps %s, post event %s independently', (accessibility, allApplications, postEventAccess, expected, status) => {
    const raw = JSON.stringify({ accessibility, allApplications, postEventAccess, screenRecording: true });
    const result = memmyPermissionSnapshot(raw, true, true);
    expect(result.accessibility).toBe(expected);
    expect(result.controlStatus).toBe(status);
    expect(result.screenRecording).toBe('granted');
    expect(memmyPermissionSnapshot(raw).accessibility).toBe(accessibility ? 'granted' : 'required');
    expect(memmyPermissionSnapshot(raw, true, false).accessibility).toBe(accessibility ? 'granted' : 'required');
  });
  it('rejects stale partial grants on the full-control path', () => {
    const stale = { helperAvailable: true, accessibility: 'granted', controlStatus: 'limited',
      screenRecording: 'granted', microphone: 'granted' } as const;
    expect(hasRequiredSideDivePermissions({ ...stale, fullControlRequired: true })).toBe(false);
    expect(hasRequiredSideDivePermissions(stale)).toBe(true);
  });
});

describe('Settings focus hints', () => {
  const frame = { x: -1200, y: 80, width: 800, height: 780 };
  const target = { x: -671, y: 130, width: 45, height: 21 };
  const checked = [true, true, true, false, true];
  const encode = (hint: unknown) => JSON.stringify({ window: frame, hint });
  it('admits only known controls, same-window geometry and complete boolean vectors', () => {
    const hint = { step: 'review', checked, target };
    expect(parseSettingsGuide(encode(hint), 'control')).toEqual({ frame, hint });
    expect(parseSettingsGuide(encode(hint), 'screen')).toEqual({ frame });
    expect(parseSettingsGuide(encode({ ...hint, checked: [true,2,false,true,true] }), 'control')).toEqual({ frame });
    expect(parseSettingsGuide(encode({ ...hint, target: { ...target, x: 20 } }), 'control').hint?.target).toBeUndefined();
    expect(parseSettingsGuide(encode({ step: 'review', target }), 'control').hint).toEqual({ step: 'review' });
    expect(parseSettingsGuide(encode({ step: 'allow-everything' }), 'control')).toEqual({ frame });
    expect(parseSettingsGuide(JSON.stringify(frame), 'control')).toEqual({ frame });
    expect(parseSettingsGuide('null', 'control')).toEqual({ frame: null });
  });
  it('drops the pointer on a lost helper and never exports UI strings from it', () => {
    const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), kill: vi.fn() });
    const start = vi.fn().mockReturnValue(child);
    const update = vi.fn();
    const stop = watchSystemSettingsWindow('/approved/helper', update, start, 'screen');
    expect(start.mock.calls[0]?.[2].env.MEMMY_SIDE_DIVE_GUIDE).toBe('screen');
    const raw = encode({ step: 'screen', target, label: 'unused' }) + '\n';
    child.stdout.emit('data', Buffer.from(raw.slice(0,35)));
    child.stdout.emit('data', Buffer.from(raw.slice(35)));
    expect(update).toHaveBeenCalledWith(frame, { step: 'screen', target });
    child.emit('close');
    expect(update).toHaveBeenLastCalledWith(null);
    stop();
    expect(child.kill).toHaveBeenCalledOnce();
  });
});
