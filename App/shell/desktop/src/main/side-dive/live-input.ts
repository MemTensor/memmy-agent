import { randomUUID } from "node:crypto";

// Host evidence only. It can veto an implicit input, never grant access.
export type SpokenWindow = Readonly<{
  // An active capture can name a window while the top-window probe is
  // pending. It never supplies a process launch or a dispatch grant.
  app: string; pid: number; window: number; launch?: number; lost: AbortSignal;
  frame?: Readonly<{ generation: number; revision: number }>;
}>;

// The provider owns the listening and command stream on a duplex session.
export interface DuplexAudioInput {
  push(chunk: Buffer): void;
  discard(): void;
  // An idle duplex session may keep its control channel while both media
  // tracks are suspended. Only the same live lease can resume it.
  pauseForDraft?(): (() => boolean) | undefined;
}

export interface SpeechInput {
  windowAtOnset?(): SpokenWindow | undefined;
  readonly transcriptOnly?: true;
  // A live microphone revision is distinct from an endpoint prediction.
  // The callback vetoes input as soon as newer audio or a withdrawal arrives.
  liveTranscript?(text: string, current: () => boolean): void;
  // A delivered or pending native input must never become a new task
  // without its receipt, even if a later transcript replaces the draft.
  readonly ownsDelivery?: boolean;
  // Only a read, never authorization. The recognizer still owns the final.
  readonly preparingSequence?: boolean;
  // May replace a pending read. Only seal() can bind it to a submission.
  prepareTranscript?(text: string, phase: "quiet" | "final" | "update"): void;
  // The authorization is narrower than a panel lifetime, but can outlive
  // a particular JPEG. It can never make an old picture actionable.
  bindSurface?(authorized: () => boolean): void;
  ended?(): boolean;
  resume?(newRecognizer?: boolean): void;
  awaitingTranscript?(pending: boolean): void;
  frame?(image: string, isCurrent: () => boolean): void;
  push(chunk: Buffer): void;
  seal(final?: string): string | undefined;
  discard(): void;
}

// "While speaking, send the model: transcript only" also excludes the
// provisional screen feed. A confirmed task has its own view authorization.
export function transcriptOnlyDraft(p: Pick<import("@memmy/desktop-interface").SideDivePreferences, "connection" | "realtimeAudio">) {
  return p.connection === "realtime" && !p.realtimeAudio;
}

const transcriptPrefix = "transcript:";
export function isTranscriptID(id?: string): boolean {
  return id?.startsWith(transcriptPrefix) === true;
}

// A local binding between a recognizer and a speculative plan. There is no
// second audio consumer and this handle is never a provider speech ID.
export function transcriptInput(): SpeechInput {
  let open = true;
  return {
    transcriptOnly: true,
    push() {},
    seal(final) {
      if (!open) return;
      open = false;
      if (final?.trim()) return transcriptPrefix + randomUUID();
    },
    discard() { open = false; },
  };
}

// Only these categories may cross the microphone lease into the panel.
// Never forward server error bodies, credentials or protocol text.
export type DuplexFailure = "recoveryStopped" | "desktopUnavailable" | "limit" | "authorization" | "history";
export type ListeningFailure = "microphone" | "speech" | DuplexFailure;
