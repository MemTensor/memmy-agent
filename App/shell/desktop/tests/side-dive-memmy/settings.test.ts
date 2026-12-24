import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  ConnectionStore,
  customFrom,
  digest,
  endpointURL,
  publicCustom,
  reusableSpeech,
  selection,
} from "../../src/main/side-dive-memmy/settings.js";
import { defaults } from "../../src/main/side-dive/contract.js";
import { SideDivePreferencesStore } from "../../src/main/side-dive/preferences.js";
import { developmentVault } from "../../src/main/side-dive-memmy/local-vault.js";

const model = { url: "https://task.invalid/v1/", model: "deepseek", key: "dummy-chat" };
const speech = {
  url: "wss://voice.invalid/api-ws/v1/realtime",
  model: "qwen3-asr-flash-realtime",
  key: "dummy-asr",
};
const route = { source: "openai", model, speech } as const;

describe("SideDive connection selection", () => {
  it("requires separate live ASR for chat, never for native audio", () => {
    expect(selection.safeParse({ source: "openai", model }).success).toBe(false);
    expect(selection.safeParse({ source: "openai", model, speech: "memmy" }).success).toBe(true);
    expect(() => customFrom({ ...route, speech: { ...speech, key: "" } })).toThrow("speech");
    expect(selection.safeParse({ source: "omni", model: speech }).success).toBe(true);
    expect(selection.safeParse({ source: "codex", model }).success).toBe(false);
    expect(selection.safeParse({ source: "cloud", speech }).success).toBe(false);
  });

  it("returns only public fields and never redirects a reused credential", () => {
    const prior = customFrom(route);
    const blank = { ...route, model: { ...model, key: "" }, speech: { ...speech, key: "" } };
    expect(JSON.stringify(publicCustom(prior))).not.toContain("dummy-");
    expect(customFrom(blank, prior)).toEqual(prior);
    expect(() =>
      customFrom({ ...blank, model: { ...blank.model, url: "https://task.invalid/v2" } }, prior),
    ).toThrow("credentials");
    expect(() =>
      customFrom({ ...blank, speech: { ...blank.speech, url: "wss://else.invalid" } }, prior),
    ).toThrow("speech");
    expect(() => customFrom({ source: "omni", model: blank.speech }, prior)).toThrow("credentials");
  });

  it.each([
    "http://host.invalid",
    "https://user@host.invalid",
    "https://host.invalid?key=a",
    "https://host.invalid/a#",
    "https://host.invalid\\foo",
    "ws://127.0.0.1:8080",
    "file:///tmp",
  ])("rejects %s as a chat address", (value) => {
    expect(() => endpointURL(value, false)).toThrow("model");
  });
  it("accepts local servers and secure remote endpoints", () => {
    for (const url of ["http://127.0.0.1:8090", "https://task.invalid"])
      expect(endpointURL(url, false).host).toBeTruthy();
    for (const url of ["ws://[::1]:8888", "wss://voice.invalid"])
      expect(endpointURL(url, true).host).toBeTruthy();
  });
  it("uses a compatible Memmy ASR key only in its own region", async () => {
    const saved = (apiBase: string, name = "qwen3-asr-flash", apiKey = "fixture") =>
      reusableSpeech({
        account: () => null,
        byokSpeech: async () => ({ model: name, apiBase, apiKey }),
      });
    expect(await saved("https://dashscope-intl.aliyuncs.com/compatible-mode/v1")).toEqual({
      model: "qwen3-asr-flash-realtime",
      key: "fixture",
      url: "wss://dashscope-intl.aliyuncs.com/api-ws/v1/realtime",
    });
    expect(await saved("https://dashscope.aliyuncs.com.invalid")).toBeUndefined();
    expect(await saved("https://dashscope.aliyuncs.com:3000")).toBeUndefined();
    expect(await saved("https://dashscope.aliyuncs.com", "whisper")).toBeUndefined();
    expect(await saved("https://dashscope.aliyuncs.com", "qwen3-asr-flash", "  ")).toBeUndefined();
  });
  it("keeps an existing connection, key and per-owner history together without copying them", async () => {
    const profile = mkdtempSync(join(tmpdir(), "memmy-sidedive-upgrade-"));
    const data = join(profile, "userData");
    const open = () => new ConnectionStore(data, developmentVault(profile, data));
    const preferences = (owner: string) => new SideDivePreferencesStore(data, owner);
    try {
      const initial = open();
      const input = customFrom(route);
      const custom = await initial.seal(input);
      initial.write({ source: "openai", profile: digest("test"), ready: true, custom });
      preferences("alice").save({ ...defaults, thinkingEnabled: true });
      const conversation = [{ speaker: "user", message: "sample" }] as const;
      preferences("alice").saveHistory(conversation);

      const current = join(data, "side-dive");
      const legacy = join(data, "sky-dive");
      const keys = join(profile, "local-keys");
      renameSync(current, legacy);
      renameSync(join(keys, "side-dive"), join(keys, "sky-dive"));
      const upgraded = open();
      expect(upgraded.root).toBe(legacy);
      expect(await upgraded.unseal(upgraded.load()?.custom)).toEqual(input);
      expect(preferences("alice").read().thinkingEnabled).toBe(true);
      expect(preferences("alice").readHistory()).toEqual(conversation);
      expect(preferences("bob").readHistory()).toEqual([]);
      preferences("alice").saveHistory([]);
      expect(preferences("alice").readHistory()).toEqual([]);
      expect(existsSync(current)).toBe(false);
      expect(existsSync(join(keys, "side-dive"))).toBe(false);

      // Once both exist, an empty current store must not resurrect old credentials.
      mkdirSync(current);
      expect(open().load()).toBeUndefined();
      expect(preferences("alice").read().thinkingEnabled).toBe(false);
      await expect(open().unseal(custom)).rejects.toThrow("storage");
    } finally {
      rmSync(profile, { recursive: true, force: true });
    }
  });

  it("persists isolated local development credentials and fails closed on unreadable data", async () => {
    const dir = mkdtempSync(join(tmpdir(), "memmy-sidedive-"));
    try {
      const create = () => new ConnectionStore(dir, developmentVault(dir));
      const store = create();
      expect(store.load()).toBeUndefined();
      const input = customFrom(route);
      const sealed = await store.seal(input);
      store.write({ source: "openai", profile: digest("profile"), ready: false, custom: sealed });
      expect(readFileSync(store.path, "utf8")).not.toContain("dummy-");
      if (process.platform !== "win32") expect(statSync(store.path).mode & 0o777).toBe(0o600);
      const next = create();
      expect(await next.unseal(next.load()?.custom)).toEqual(input);
      await expect(next.unseal("broken")).rejects.toThrow("storage");
      writeFileSync(store.path, "{");
      expect(next.load()).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
