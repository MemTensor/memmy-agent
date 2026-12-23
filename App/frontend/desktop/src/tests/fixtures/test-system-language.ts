// Renderer fixtures that assert Chinese copy use a deterministic system language.
Object.defineProperties(navigator, {
  language: { configurable: true, value: "zh-CN" },
  languages: { configurable: true, value: ["zh-CN"] },
});
