// The worklet emits 40 ms packets of 16 kHz mono PCM16. A continuous
// first utterance can outlast a handshake, including the native 25 s
// startup timeout. This is a memory bound, never a delay before sending.
export const bytesPerMs = 32;
export const packetMs = 40;
// Measured quiet PCM between utterances, including across a handoff.
export const shortEndpointMs = 560;
export const unsentVoiceMs = 30_000;
const voiceGapMs = 5_000;

export function pendingVoiceExpired(
  phase: "startup" | "writing" | "reconnect",
  bytes: number, first: number | undefined, latest: number | undefined, now: number,
) {
  // A ready writer may have just received the entire startup backlog.
  // A broken connection must never inherit that allowance.
  const capacity = phase === "reconnect" ? voiceGapMs : unsentVoiceMs;
  const age = phase === "startup" ? unsentVoiceMs : voiceGapMs;
  return bytes > capacity * bytesPerMs ||
    (first != null && now - first > age) || (latest != null && now - latest > voiceGapMs);
}
