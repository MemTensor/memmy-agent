import type { EmbeddingConfig, LlmConfig } from "../config/index.js";

export interface LlmMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

export interface LlmCompletionOptions {
  operation: string;
  /** Stable business conversation identity, also used by background workers. */
  sessionId?: string;
  thinkingMode?: "inherit" | "enabled" | "disabled";
  temperature?: number;
  maxTokens?: number;
  /** Keep a length retry within this output cap when input has a fixed budget. */
  retryTokenCeiling?: number;
  timeoutMs?: number;
  /** Stops waiting for model capacity before the provider request starts. */
  admissionSignal?: AbortSignal;
  maxRetries?: number;
  jsonMode?: boolean;
  jsonSchema?: Record<string,unknown>;
  // Replaces the summary role's default input budget for this call only. The
  // caller is expected to have fitted its messages to this budget already.
  inputTokenBudget?: number;
  /** Receives the messages for an attempt after the client applies its input budget. */
  onInputPrepared?(messages: readonly LlmMessage[]): void;
  /** Reject even parseable JSON when the provider reports truncated output. */
  requireCompleteJson?: boolean;
}

export interface LlmClient {
  readonly config: LlmConfig;
  isConfigured(): boolean;
  complete(messages: LlmMessage[], options: LlmCompletionOptions): Promise<string>;
  completeJson<T extends Record<string, unknown>>(
    messages: LlmMessage[],
    options: LlmCompletionOptions
  ): Promise<T>;
  status(): ModelStatus;
}

export interface Embedder {
  readonly config: EmbeddingConfig;
  isRemote(): boolean;
  embed(texts: string[], role?: "query" | "document"): Promise<number[][]>;
  embedOne(text: string, role?: "query" | "document", options?: { admissionSignal?: AbortSignal }): Promise<number[]>;
  status(): ModelStatus;
}

export interface ModelStatus {
  provider: string;
  model?: string;
  configured: boolean;
  remote: boolean;
  lastOkAt?: string;
  lastError?: string;
}
