/**
 * The model call behind the executor-side review.
 *
 * <p>It uses the "Agent task model" of this computer's current account (the same resolution as collaboration and the
 * guide report), so whoever's Memmy is running pays with their quota. An unavailable model, a timeout (30 seconds by
 * default), or a reply that cannot be parsed all count as "could not check" — the request switches to requiring her
 * to review it.
 *
 * <p>The account's default model is a reasoning model: with thinking left on, the quota may all be spent on reasoning
 * and the body comes back empty, so the review counts as unfinished. All three API styles therefore turn thinking off
 * the same way the onboarding report does.</p>
 */
import {
  anthropicMessagesUrl,
  chatCompletionsUrl,
  openAiCompatibleTemperatureFields,
  openAiCompatibleThinkingControlFields
} from "../onboarding-insight-service.js";
import type { AssistReviewContent, ExecutorReviewRaw } from "./safety.js";
import { EXECUTOR_REVIEW_SYSTEM_PROMPT, executorReviewPrompt, parseExecutorReview } from "./safety.js";

/**
 * Configuration handed to the model for one review: provider, model, address and key, all resolved from the account's
 * Agent task model.
 */
export interface AssistReviewModel {
  providerName: string;
  model: string;
  apiBase: string;
  apiKey: string;
  apiType?: "auto" | "chatCompletions" | "responses";
  extraHeaders?: Readonly<Record<string, string>>;
  extraBody?: Readonly<Record<string, unknown>>;
}

export interface AssistReviewer {
  /** The executor-side review: judges risk on the executor's behalf. Returning null means it could not check. */
  reviewExecutor(content: AssistReviewContent): Promise<ExecutorReviewRaw | null>;
}

export interface AssistReviewerOptions {
  /** Resolve the current Agent task model; when unavailable it counts as a failed check. */
  resolveModel: () => Promise<AssistReviewModel | null | undefined>;
  /** Upper bound for a single review; defaults to 30 seconds. */
  timeoutMs?: number;
  /** Reply length cap: the conclusion is a short JSON document. */
  maxTokens?: number;
  fetch?: typeof globalThis.fetch;
}

/** The review timeout: 30 seconds. The request is still waiting on her, so making her wait longer is not worth it. */
export const ASSIST_REVIEW_TIMEOUT_MS = 30_000;
/**
 * Reply length cap of 4096: this is a ceiling, not a reservation, and the model only spends what it answers.
 * Not every model accepts the field that turns thinking off, so those that cannot need room left for the body as
 * well, or the body comes back empty and the review has run for nothing.
 */
const REVIEW_MAX_TOKENS = 4_096;

export function createAssistReviewer(options: AssistReviewerOptions): AssistReviewer {
  const fetchImpl = options.fetch ?? globalThis.fetch.bind(globalThis);
  const timeoutMs = options.timeoutMs ?? ASSIST_REVIEW_TIMEOUT_MS;
  const maxTokens = options.maxTokens ?? REVIEW_MAX_TOKENS;

  async function ask(system: string, user: string): Promise<string | null> {
    let model: AssistReviewModel | null | undefined;
    try {
      model = await options.resolveModel();
    } catch {
      return null;
    }
    if (!model?.apiBase || !model.model) return null;
    try {
      return await callModel(fetchImpl, model, system, user, { timeoutMs, maxTokens });
    } catch {
      return null;
    }
  }

  return {
    async reviewExecutor(content) {
      const answer = await ask(EXECUTOR_REVIEW_SYSTEM_PROMPT, executorReviewPrompt(content));
      return answer ? parseExecutorReview(answer) : null;
    }
  };
}

/**
 * Dispatch on three API styles by provider and return the body of the model's reply; throws on failure, which the
 * caller treats as a failed check.
 */
async function callModel(
  fetchImpl: typeof globalThis.fetch,
  model: AssistReviewModel,
  system: string,
  user: string,
  options: { timeoutMs: number; maxTokens: number }
): Promise<string | null> {
  const provider = model.providerName.toLowerCase();
  const signal = AbortSignal.timeout(options.timeoutMs);
  if (provider === "anthropic") {
    const response = await fetchImpl(anthropicMessagesUrl(model.apiBase), {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-api-key": model.apiKey,
        "anthropic-version": "2023-06-01",
        ...(model.extraHeaders ?? {})
      },
      body: JSON.stringify({
        model: model.model,
        system,
        max_tokens: options.maxTokens,
        messages: [{ role: "user", content: user }],
        ...(model.extraBody ?? {})
      }),
      signal
    });
    if (!response.ok) return null;
    const data = await response.json() as { content?: Array<{ type?: string; text?: string }> };
    return (data.content ?? []).map((item) => item.text ?? "").join("").trim() || null;
  }
  if (provider === "gemini" || provider === "google") {
    const base = model.apiBase.replace(/\/+$/u, "");
    const url = `${base}${base.endsWith("/v1beta") ? "" : "/v1beta"}`
      + `/models/${encodeURIComponent(model.model)}:generateContent`;
    const response = await fetchImpl(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-goog-api-key": model.apiKey,
        ...(model.extraHeaders ?? {})
      },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: system }] },
        contents: [{ role: "user", parts: [{ text: user }] }],
        generationConfig: {
          maxOutputTokens: options.maxTokens,
          temperature: 0.1,
          thinkingConfig: { thinkingBudget: 0 }
        },
        ...(model.extraBody ?? {})
      }),
      signal
    });
    if (!response.ok) return null;
    const data = await response.json() as {
      candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
    };
    const text = (data.candidates?.[0]?.content?.parts ?? []).map((part) => part.text ?? "").join("");
    return text.trim() || null;
  }
  // The rest is handled as OpenAI-compatible chat completions (both the account's direct connection and every
  // compatible provider follow this shape).
  const response = await fetchImpl(chatCompletionsUrl(model.apiBase), {
    method: "POST",
    headers: {
      "authorization": `Bearer ${model.apiKey}`,
      "content-type": "application/json",
      ...(model.extraHeaders ?? {})
    },
    body: JSON.stringify({
      model: model.model,
      messages: [
        { role: "system", content: system },
        { role: "user", content: user }
      ],
      max_tokens: options.maxTokens,
      ...openAiCompatibleTemperatureFields({ providerName: model.providerName, baseUrl: model.apiBase, model: model.model }, 0.1),
      stream: false,
      ...openAiCompatibleThinkingControlFields({ providerName: model.providerName, baseUrl: model.apiBase, model: model.model }),
      ...(model.extraBody ?? {})
    }),
    signal
  });
  if (!response.ok) return null;
  const data = await response.json() as { choices?: Array<{ message?: { content?: unknown } }> };
  const content = data.choices?.[0]?.message?.content;
  if (typeof content === "string") return content.trim() || null;
  if (Array.isArray(content)) {
    const text = content
      .map((part) => (part && typeof part === "object" && typeof (part as { text?: unknown }).text === "string"
        ? (part as { text: string }).text
        : ""))
      .join("");
    return text.trim() || null;
  }
  return null;
}
