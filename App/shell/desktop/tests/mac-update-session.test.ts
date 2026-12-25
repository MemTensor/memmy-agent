import type { ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  beginMacUpdateSession, consumeMacUpdateWarning, macUpdateFailed, requestMacUpdateReopen, waitForMacUpdateHelper
} from "../src/main/mac-update-session.js";

const argument = "--memmy-update-ready-token";
const version = "1.3.2";
let root: string;
let marker: string;
let lock: string;
let token: string;
let session: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "memmy-session-"));
  marker = join(root, "prepared.json");
  lock = `${marker}.lock`;
  token = randomUUID();
  session = join(lock, `session-${token}`);
  mkdirSync(session, { recursive: true });
  writeFileSync(join(session, "helper-started"), token);
  writeFileSync(join(session, "target-version"), version);
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe("macOS update handoff", () => {
  it("requires the helper for this attempt before quitting", async () => {
    const child = Object.assign(new EventEmitter(), { exitCode: null, signalCode: null }) as ChildProcess;
    await waitForMacUpdateHelper(child, lock, token);
    expect(readFileSync(join(session, "handoff"), "utf8")).toBe(token);
    const exited = Object.assign(new EventEmitter(), { exitCode: 1, signalCode: null }) as ChildProcess;
    await expect(waitForMacUpdateHelper(exited, lock, token)).rejects.toThrow("before handoff");
    const failed = waitForMacUpdateHelper(child, lock, randomUUID());
    child.emit("error", new Error("spawn failed"));
    await expect(failed).rejects.toThrow("spawn failed");
  });

  it("does not treat a normal start, stale token or mismatched version as the replacement", async () => {
    expect(await beginMacUpdateSession(["Memmy"], lock, version)).toBeNull();
    for (const bad of ["../elsewhere", randomUUID()]) {
      await expect(beginMacUpdateSession([argument, bad], lock, version)).rejects.toThrow();
    }
    await expect(beginMacUpdateSession([argument, token], lock, "1.3.1")).rejects.toThrow("mismatch");
    expect(existsSync(join(session, "data-started"))).toBe(false);
  });

  it.each([true, false])("requires both main window visibility and its own renderer (visible first = %s)", async visibleFirst => {
    const args = ["Memmy", argument, token, "--other"];
    if (visibleFirst) writeFileSync(join(session, "progress-visible"), "");
    const handoff = await beginMacUpdateSession(args, lock, version);
    expect(Boolean(handoff?.handoffToSplash)).toBe(visibleFirst);
    const acknowledge = handoff!.confirm;
    expect(args).toEqual(["Memmy", "--other"]);
    expect(existsSync(join(session, "data-started"))).toBe(true);
    await expect(beginMacUpdateSession([argument, token], lock, version)).rejects.toThrow();
    const receipt = join(session, "app-ready");
    const window = {
      isDestroyed: () => false, isVisible: () => visibleFirst, isMinimized: () => false,
      webContents: { id: 7, isDestroyed: () => false }
    };
    const ready = new Set([3]);
    if (!visibleFirst) ready.add(7);
    await acknowledge(window, ready);
    expect(existsSync(receipt)).toBe(false);
    window.isVisible = () => true;
    ready.add(7);
    await acknowledge({ ...window, isDestroyed: () => true }, ready);
    await acknowledge({ ...window, isMinimized: () => true }, ready);
    expect(existsSync(receipt)).toBe(false);
    await Promise.all([acknowledge(window, ready), acknowledge(window, ready)]);
    expect(readFileSync(receipt, "utf8")).toBe(token);
  });

  it("defers the silent failure warning once and only blocks the failed package", async () => {
    writeFileSync(`${marker}.notify`, "failed");
    writeFileSync(`${marker}.failed`, "failed.dmg\n");
    expect(await consumeMacUpdateWarning(marker)).toBe(true);
    expect(await consumeMacUpdateWarning(marker)).toBe(false);
    expect(await macUpdateFailed(marker, "failed.dmg")).toBe(true);
    expect(await macUpdateFailed(marker, "next.dmg")).toBe(false);
  });

  it("hands off the reopened panel before acknowledging the replacement window", async () => {
    writeFileSync(join(session, "progress-visible"), "");
    const active = await beginMacUpdateSession([argument, token], lock, version);
    const transition = active!.handoffToSplash!();
    const request = join(session, "splash-ready");
    await expect.poll(() => existsSync(request)).toBe(true);
    rmSync(request);
    await expect(transition).resolves.toBe(true);
    expect(existsSync(join(session, "app-ready"))).toBe(false);
  });

  it("hands repeated clicks to the same active helper", async () => {
    expect(await requestMacUpdateReopen(lock)).toBeNull();
    writeFileSync(join(lock, "accept-reopen"), token);
    writeFileSync(join(lock, "owner"), "99999999");
    expect(await requestMacUpdateReopen(lock)).toBeNull();
    writeFileSync(join(lock, "owner"), String(process.pid));
    expect(await requestMacUpdateReopen(lock)).toBe(process.pid);
    expect(await requestMacUpdateReopen(lock)).toBe(process.pid);
    expect(readFileSync(join(lock, "reopen-requested"), "utf8")).toBe(token);
  });

  it.each(["electron-builder.yml", "electron-builder.unsigned.yml"])("declares support in %s", file => {
    const config = readFileSync(new URL(`../${file}`, import.meta.url), "utf8");
    expect(config).toMatch(/  extendInfo:\n    MemmyUpdateReadyProtocol: "1"/u);
  });
});
