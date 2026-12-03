import { describe, expect, it } from "vitest";
import { isKimiK3ImmutableTemperatureModel, isKimiProviderContext } from "../kimi-model.js";

describe("Kimi K3 immutable temperature", () => {
  it.each(["kimi-k3", "kimi-k3.1", "kimi-k30", "moonshotai/kimi-k3.1", "KIMI-K3"])(
    "matches %s regardless of provider",
    (model) => {
      expect(isKimiK3ImmutableTemperatureModel(model)).toBe(true);
      expect(isKimiK3ImmutableTemperatureModel(model, { provider: "openrouter" })).toBe(true);
    }
  );

  it.each([
    ["k3.1-pro-highspeed", { provider: "moonshot" }],
    ["k3-256k", { provider: "kimi" }],
    ["k3", { provider: "custom", apiBase: "https://api.kimi.ai/coding/v1" }],
    ["k3.1-pro-highspeed", { apiBase: "https://api.moonshot.cn/v1" }]
  ])("matches bare id %s on a Kimi provider or endpoint", (model, context) => {
    expect(isKimiK3ImmutableTemperatureModel(model, context)).toBe(true);
  });

  it.each([
    ["k3.1-pro-highspeed", {}],
    ["k3-chat", { provider: "openai", apiBase: "https://api.example.com/v1" }],
    ["k3.1", { apiBase: "https://notkimi.ai.example.com/v1" }],
    ["k30", { provider: "moonshot" }],
    ["kimi-k2.5", { provider: "moonshot" }],
    ["gpt-4o", { provider: "moonshot" }]
  ])("does not match %s outside the Kimi K3 family or provider", (model, context) => {
    expect(isKimiK3ImmutableTemperatureModel(model, context)).toBe(false);
  });

  it("detects Kimi providers by name or API host", () => {
    expect(isKimiProviderContext({ provider: "Moonshot" })).toBe(true);
    expect(isKimiProviderContext({ apiBase: "https://api.moonshot.ai/v1" })).toBe(true);
    expect(isKimiProviderContext({ apiBase: "https://api.kimi.com/coding/v1" })).toBe(true);
    expect(isKimiProviderContext({ apiBase: "not a url" })).toBe(false);
    expect(isKimiProviderContext({ apiBase: "https://evil-kimi.ai/v1" })).toBe(false);
    expect(isKimiProviderContext({})).toBe(false);
  });
});
