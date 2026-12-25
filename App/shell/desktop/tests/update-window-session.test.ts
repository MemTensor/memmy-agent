import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { beginWindowsUpdateSession } from "../src/main/update-window-session.js";

describe("Windows update window handoff", () => {
  let root: string;
  let active: string;
  let result: string;
  let token: string;
  const version = "1.3.2";
  const window = {
    isDestroyed: () => false, isVisible: () => true, isMinimized: () => false,
    webContents: { id: 7, isDestroyed: () => false }
  };
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "memmy-window-"));
    const dir = join(root, "Memmy", "update-window");
    mkdirSync(dir, { recursive: true });
    token = randomUUID().replaceAll("-", "");
    active = join(dir, "active.json");
    result = join(dir, token + ".result");
    writeFileSync(active, JSON.stringify({ token, targetVersion: version }));
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it("ignores ordinary launches, incorrect versions and invalid attempt IDs", async () => {
    expect(await beginWindowsUpdateSession(undefined, version)).toBeNull();
    expect(await beginWindowsUpdateSession(root, "1.3.1")).toBeNull();
    for (const bad of ["../other", "", "x".repeat(32)]) {
      writeFileSync(active, JSON.stringify({ token: bad, targetVersion: version }));
      expect(await beginWindowsUpdateSession(root, version)).toBeNull();
    }
    rmSync(active);
    expect(await beginWindowsUpdateSession(root, version)).toBeNull();
  });

  it.each([true, false])("waits for the visible window and its renderer (visible first = %s)", async first => {
    const session = await beginWindowsUpdateSession(root, version);
    expect(session?.handoffToSplash).toBeDefined();
    const ready = new Set(first ? [9] : [7]);
    expect(await session!.confirm({ ...window, isVisible: () => first }, ready)).toBe(false);
    ready.add(7);
    expect(await session!.confirm({ ...window, isMinimized: () => true }, ready)).toBe(false);
    expect(await session!.confirm({ ...window, webContents: { id: 7, isDestroyed: () => true } }, ready)).toBe(false);
    expect(existsSync(result)).toBe(false);
    expect(await Promise.all([session!.confirm(window, ready), session!.confirm(window, ready)])).toEqual([true, false]);
    expect(readFileSync(result, "utf8")).toBe("ready");
  });

  it("never confirms a replaced attempt", async () => {
    const session = await beginWindowsUpdateSession(root, version);
    writeFileSync(active, JSON.stringify({ token: "b".repeat(32), targetVersion: version }));
    await expect(session!.handoffToSplash!()).rejects.toThrow("request changed");
    await expect(session!.confirm(window, new Set([7]))).rejects.toThrow("request changed");
    expect(existsSync(result)).toBe(false);
  });

  it("does not mark startup complete when the progress window yields to the splash", async () => {
    const session = await beginWindowsUpdateSession(root, version);
    const request = join(root, "Memmy", "update-window", token + ".splash");
    const handoff = session!.handoffToSplash!();
    await expect.poll(() => existsSync(request)).toBe(true);
    expect(existsSync(result)).toBe(false);
    rmSync(request);
    await expect(handoff).resolves.toBe(true);
    expect(existsSync(result)).toBe(false);
    await session!.fail!();
    expect(readFileSync(result, "utf8")).toBe("failed");
  });

  it("reports a failed startup without sending a success receipt", async () => {
    const session = await beginWindowsUpdateSession(root, version);
    await session!.fail!();
    expect(readFileSync(result, "utf8")).toBe("failed");
  });
});
