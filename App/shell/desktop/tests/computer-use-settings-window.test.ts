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

it('docks beside Settings when possible and respects displays with negative origins', () => {
  const frame = { x: 614, y: 106, width: 723, height: 721 };
  expect(permissionPanelBounds(frame, { x: 0, y: 0, width: 1512, height: 982 }))
    .toEqual({ x: 42, y: 621, width: 560, height: 200 });
  expect(permissionPanelBounds({ x: -950, y: 20, width: 900, height: 760 },
    { x: -1024, y: 0, width: 1024, height: 768 }))
    .toEqual({ x: -616, y: 468, width: 560, height: 200 });
});

it.each([168, 200, 310, 1200])('keeps the +/- toolbar clear in a 740 x 999 Settings window at height %i', height => {
  const settings = { x: 350, y: 25, width: 740, height: 999 };
  const area = { x: 0, y: 25, width: 1440, height: 999 };
  const panel = permissionPanelBounds(settings, area, height);
  expect(panel.y).toBeGreaterThanOrEqual(area.y + 6);
  expect(panel.y + panel.height).toBeLessThanOrEqual(settings.y + settings.height - 112);
  expect(panel.height).toBeGreaterThan(0);
});

it('uses free space below or above instead of covering the application list', () => {
  const area = { x: 0, y: 0, width: 1200, height: 940 };
  const settings = { x: 100, y: 80, width: 900, height: 600 };
  const below = permissionPanelBounds(settings, area);
  expect(below.y).toBeGreaterThan(settings.y + settings.height);
  const moved = { ...settings, y: 300 };
  const above = permissionPanelBounds(moved, area);
  expect(above.y + above.height).toBeLessThan(moved.y);
});

it('uses the larger free space below when Settings is partly offscreen and the panel must scroll', () => {
  const settings = { x: 30, y: -220, width: 740, height: 500 };
  const area = { x: 0, y: 0, width: 800, height: 600 };
  const panel = permissionPanelBounds(settings, area, 450);
  expect(panel.y).toBeGreaterThan(settings.y + settings.height);
  expect(panel.y + panel.height).toBe(area.height - 6);
  expect(panel.height).toBeGreaterThan(280);
});

it('fits narrow Settings windows and caps tall content to the available display', () => {
  expect(permissionPanelBounds({ x: 100, y: 50, width: 500, height: 500 },
    { x: 0, y: 0, width: 1024, height: 768 }, 270))
    .toEqual({ x: 612, y: 274, width: 406, height: 270 });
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
