import { EventEmitter } from 'node:events';
import { expect, it, vi } from 'vitest';
import { parseSystemSettingsWindowFrame, permissionPanelBounds, trustedComputerUseWindowWatcher,
  watchSystemSettingsWindow } from '../src/main/computer-use-settings-window.js';

const helper = '/Applications/Memmy.app/Contents/Resources/Memmy Computer Use.app';
const binary = `${helper}/Contents/MacOS/MemmyComputerUse`;

it('only executes the helper at the host-owned packaged or development location', () => {
  expect(trustedComputerUseWindowWatcher(helper, false, '/unused', binary)).toBe(binary);
  expect(trustedComputerUseWindowWatcher(helper, false, '/unused')).toBe(binary);
  expect(trustedComputerUseWindowWatcher(helper, false, '/unused', '/Applications/Other.app/Contents/MacOS/MemmyComputerUse')).toBeNull();
  expect(trustedComputerUseWindowWatcher(helper, true, '/Applications/Memmy.app/Contents/Resources')).toBeNull();
  const packaged = '/Applications/Memmy.app/Contents/Resources/app.asar.unpacked/dist/runtime/memmy-agent/dist/native-computer-use/Memmy Computer Use.app';
  expect(trustedComputerUseWindowWatcher(packaged, true, '/Applications/Memmy.app/Contents/Resources'))
    .toBe(`${packaged}/Contents/MacOS/MemmyComputerUse`);
});

it('positions a responsive accessory inside the actual System Settings window and display', () => {
  const frame = { x: 614, y: 106, width: 723, height: 721 };
  expect(permissionPanelBounds(frame, { x: 0, y: 0, width: 1512, height: 982 }))
    .toEqual({ x: 771, y: 620, width: 560, height: 200 });
  expect(permissionPanelBounds({ x: -950, y: 20, width: 900, height: 760 },
    { x: -1024, y: 0, width: 1024, height: 768 }))
    .toEqual({ x: -616, y: 562, width: 560, height: 200 });
});

it('fits narrow Settings windows and caps tall content to the available display', () => {
  expect(permissionPanelBounds({ x: 100, y: 50, width: 500, height: 500 },
    { x: 0, y: 0, width: 1024, height: 768 }, 270))
    .toEqual({ x: 106, y: 273, width: 488, height: 270 });
  expect(permissionPanelBounds({ x: -200, y: -100, width: 700, height: 900 },
    { x: 0, y: 0, width: 400, height: 300 }, 600))
    .toEqual({ x: 6, y: 6, width: 388, height: 288 });
});

it('validates native frames and stops the window watcher on guide disposal', () => {
  const frame = { x: 614, y: 106, width: 723, height: 721 };
  expect(parseSystemSettingsWindowFrame(JSON.stringify(frame))).toEqual(frame);
  expect(parseSystemSettingsWindowFrame('{"x":0,"y":0,"width":100,"height":100}')).toBeNull();
  expect(parseSystemSettingsWindowFrame('{"x":0,"y":0,"width":1000,"height":800,"shell":"sh"}')).toBeNull();
  const process = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), kill: vi.fn() });
  const start = vi.fn().mockReturnValue(process);
  const received: Array<typeof frame | null> = [];
  const stop = watchSystemSettingsWindow(binary, next => received.push(next), start);
  expect(start).toHaveBeenCalledWith(binary, ['settings-window', '--watch'], { stdio: ['ignore', 'pipe', 'ignore'] });
  process.stdout.emit('data', Buffer.from('{"x":614,"y":106,"width":723,'));
  process.stdout.emit('data', Buffer.from('"height":721}\nnull\n'));
  expect(received).toEqual([frame, null]);
  stop(); stop();
  expect(process.kill).toHaveBeenCalledExactlyOnceWith('SIGTERM');
  process.stdout.emit('data', Buffer.from(`${JSON.stringify(frame)}\n`));
  expect(received).toHaveLength(2);
});

it('keeps the add button and the full-height system confirmation sheet clear', () => {
  const frame = { x: 379, y: 32, width: 740, height: 886 };
  const area = { x: 0, y: 32, width: 1512, height: 920 };
  const guide = permissionPanelBounds(frame, area, 365, true);
  expect(guide.x).toBeGreaterThanOrEqual(frame.x + frame.width);
  expect(guide.x + guide.width).toBeLessThanOrEqual(area.width);
  const toLeft = permissionPanelBounds({ ...frame, x: 746 }, area, 365, true);
  expect(toLeft.x + toLeft.width).toBeLessThan(746);
  const narrow = permissionPanelBounds({ ...frame, x: 142 }, { ...area, width: 1024 }, 365, true);
  expect(narrow.x).toBeGreaterThan(512 + 270);
});

it('keeps the interactive card away from a review button that would sit under its edge', () => {
  const frame = { x: 142, y: 32, width: 740, height: 886 };
  const area = { x: 0, y: 32, width: 1024, height: 920 };
  const target = { x: 790, y: 230, width: 46, height: 22 };
  const preferred = permissionPanelBounds(frame, area, 410, true);
  expect(preferred.x).toBeLessThan(target.x + target.width + 10);
  expect(preferred.x + preferred.width).toBeGreaterThan(target.x);
  const placed = permissionPanelBounds(frame, area, 410, true, target);
  expect(placed.x + placed.width).toBeLessThanOrEqual(target.x - 10);
  const clear = { ...target, x: 590 };
  expect(permissionPanelBounds(frame, area, 410, true, clear)).toEqual(preferred);
});
