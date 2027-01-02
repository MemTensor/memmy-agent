export interface OpenAiResponsesResponse {
  status?: string;
  output?: Array<{
    type?: string;
    content?: Array<{ type?: string; text?: string }>;
  }>;
  usage?: Record<string, unknown>;
}

export interface OpenAiChatResponse {
  choices?: Array<{
    message?: {
      content?: unknown;
      reasoning_content?: unknown;
    };
    finish_reason?: string;
  }>;
  usage?: Record<string, unknown>;
}

export interface GeminiGenerateResponse {
  candidates?: Array<{
    content?: { parts?: Array<{ text?: string }> };
    finishReason?: string;
  }>;
  usageMetadata?: Record<string, unknown>;
}

export interface AnthropicResponse {
  content?: Array<{ type?: string; text?: string }>;
  stop_reason?: string;
  usage?: Record<string, unknown>;
}

export interface BedrockResponse {
  output?: { message?: { content?: Array<{ text?: string }> } };
  stopReason?: string;
  usage?: Record<string, unknown>;
}

export interface HostResponse {
  text?: string;
  content?: string;
  output?: string;
  finishReason?: string;
  finish_reason?: string;
  stopReason?: string;
  usage?: Record<string, unknown>;
}

// Decode saved HTTP steps with the same provider-specific readers as live
// completions, without entering model routing or charging for usage again.
export const completionText = {
  openai_compatible: (response: OpenAiChatResponse) => response.choices?.[0]?.message?.content,
  openai_responses: (response: OpenAiResponsesResponse) =>
    (response.output ?? [])
      .filter((item) => item.type === "message")
      .flatMap((item) => item.content ?? [])
      .filter((part) => part.type === "output_text" || typeof part.text === "string")
      .map((part) => part.text ?? "")
      .join(""),
  gemini: (response: GeminiGenerateResponse) =>
    response.candidates?.[0]?.content?.parts?.map((part) => part.text ?? "").join(""),
  anthropic: (response: AnthropicResponse) =>
    (response.content ?? [])
      .filter((block) => block.type === "text" && typeof block.text === "string")
      .map((block) => block.text ?? "")
      .join(""),
  bedrock: (response: BedrockResponse) => response.output?.message?.content?.map((part) => part.text ?? "").join(""),
  host: (response: HostResponse) => response.text ?? response.content ?? response.output
};

export function checkpointCompletionText(provider: string, response: unknown): string | undefined {
  if (!Object.hasOwn(completionText, provider) || !response || typeof response !== "object") return;
  const read = completionText[provider as keyof typeof completionText];
  try {
    const text = read(response);
    if (typeof text === "string" && text.trim()) return text;
  } catch {
    // A malformed checkpoint cannot authorise a retry.
    return;
  }
}
