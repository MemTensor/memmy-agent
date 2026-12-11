/** Types module. Shared with the backend scanner. */
import type {
  ConversationMessage as CoreConversationMessage,
  SourceDescriptor as CoreSourceDescriptor,
  ScanOptions as CoreScanOptions,
  ScanProgress as CoreScanProgress,
  SourceAdapter as CoreSourceAdapter
} from "@memmy/agent-source-core";

/** Contract for source descriptor. */
export type SourceDescriptor = CoreSourceDescriptor;

/** Contract for conversation message. */
export type ConversationMessage = CoreConversationMessage;

/** Contract for scan progress. */
export type ScanProgress = CoreScanProgress;

/** Contract for scan result. */
export interface ScanResult {
  sourceId: string;
  discoveredConversations: number;
  emittedMessages: number;
  skipped: number;
  errors: ReadonlyArray<{ conversationId: string; reason: string }>;
}

/** Contract for source adapter. */
export interface SourceAdapter extends CoreSourceAdapter {
  scan(options: ScanOptions): AsyncIterable<ConversationMessage>;
}

/** Contract for scan options. */
export interface ScanOptions extends CoreScanOptions {
  sessionFiles?: {
    begin(path: string, relatedPaths?: readonly string[]): void;
    finish(complete: boolean): void;
    failed(path: string, error: Error): void;
    shouldReplay(path: string): boolean;
  };
}
