import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import { externalBrowserExtensionManagerCommand, launchExternalBrowserExtensionManager } from '../src/main/external-browser-extension-install.js';

vi.mock('node:child_process', () => ({ spawn: vi.fn() }));

describe('browser extension installation preparation', () => {
  it('opens only the selected browser extension page on macOS', () => {
    expect(externalBrowserExtensionManagerCommand('chrome', 'darwin')).toEqual({
      executable: '/usr/bin/open', args: ['-a', 'Google Chrome', 'chrome://extensions'], waitForExit: true,
    });
    expect(externalBrowserExtensionManagerCommand('edge', 'darwin')).toEqual({
      executable: '/usr/bin/open', args: ['-a', 'Microsoft Edge', 'edge://extensions'], waitForExit: true,
    });
  });

  it('uses a fixed Windows command with no external script or interpolated path', () => {
    const env = { PROGRAMFILES: 'C:\\Program Files', 'PROGRAMFILES(X86)': 'C:\\Program Files (x86)' };
    const chrome = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
    const edge = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
    for (const [browser, executable] of [['chrome', chrome], ['edge', edge]] as const) {
      const command = externalBrowserExtensionManagerCommand(browser, 'win32', env, candidate => candidate === executable);
      expect(command).toEqual({ executable: 'powershell.exe', waitForExit: true, browserPath: executable,
        args: ['-NoProfile', '-NonInteractive', '-STA', '-Command', expect.any(String)] });
      const script = command!.args.at(-1)!;
      expect(script).not.toContain(executable);
      expect(script).not.toMatch(/\.ps1|app\.asar/);
      expect(script).toContain('$env:MEMMY_EXTENSION_BROWSER');
    }
  });

  it.each([['chrome', 0, 'opened'], ['edge', 1, 'failed']] as const)(
    'waits for %s navigation to be confirmed before reporting the result', async (browser, code, expected) => {
      const child = new EventEmitter();
      vi.mocked(spawn).mockReturnValueOnce(child as ReturnType<typeof spawn>);
      const env = { LOCALAPPDATA: "C:\\Users\\O'Brien & Co" };
      const binary = browser === 'chrome' ? 'Google\\Chrome\\Application\\chrome.exe' : 'Microsoft\\Edge\\Application\\msedge.exe';
      const result = launchExternalBrowserExtensionManager(browser, 'win32', env, () => true);
      expect(spawn).toHaveBeenLastCalledWith('powershell.exe', expect.any(Array), expect.objectContaining({
        env: { ...env, MEMMY_EXTENSION_BROWSER: env.LOCALAPPDATA + '\\' + binary },
      }));
      child.emit('spawn');
      child.emit('close', code);
      await expect(result).resolves.toBe(expected);
    });

  it('stops a stalled Windows helper so it cannot act after a retry', async () => {
    vi.useFakeTimers();
    try {
      const child = Object.assign(new EventEmitter(), { kill: vi.fn() });
      vi.mocked(spawn).mockReturnValueOnce(child as unknown as ReturnType<typeof spawn>);
      const result = launchExternalBrowserExtensionManager('edge', 'win32', { PROGRAMFILES: 'C:\\Apps' }, () => true);
      await vi.runAllTimersAsync();
      await expect(result).resolves.toBe('failed');
      expect(child.kill).toHaveBeenCalledOnce();
    } finally { vi.useRealTimers(); }
  });

  it('falls back when the browser is not installed or the platform is unsupported', () => {
    expect(externalBrowserExtensionManagerCommand('chrome', 'win32', { PROGRAMFILES: 'C:\\Program Files' }, () => false)).toBeNull();
    expect(externalBrowserExtensionManagerCommand('edge', 'linux')).toBeNull();
  });
});
