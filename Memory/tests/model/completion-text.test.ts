import { describe, expect, it } from "vitest";
import { checkpointCompletionText } from "../../src/model/completion-text.js";

describe("offline HTTP checkpoint decoding", () => {
  const content = '{"A":["标题","正文","Title","Body"]}';
  it.each([
    ["openai_compatible", { choices: [{ message: { content } }] }],
    ["openai_responses", { output: [{ type: "message", content: [{ type: "output_text", text: content }] }] }],
    ["gemini", { candidates: [{ content: { parts: [{ text: content }] } }] }],
    [
      "anthropic",
      {
        content: [
          { type: "thinking", text: "ignore" },
          { type: "text", text: content }
        ]
      }
    ],
    ["bedrock", { output: { message: { content: [{ text: content }] } } }],
    ["host", { text: content }]
  ] as const)("reads %s without a model call", (provider, response) => {
    expect(checkpointCompletionText(provider, response)).toBe(content);
  });

  it("rejects missing, mismatched, blank or malformed completions", () => {
    expect(checkpointCompletionText("anthropic", undefined)).toBeUndefined();
    expect(checkpointCompletionText("unknown", { text: content })).toBeUndefined();
    expect(checkpointCompletionText("host", { text: " " })).toBeUndefined();
    expect(checkpointCompletionText("openai_responses", { output: "broken" })).toBeUndefined();
    expect(checkpointCompletionText("openai_compatible", { text: content })).toBeUndefined();
  });
});
