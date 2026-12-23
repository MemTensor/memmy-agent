// Signed little-endian PCM16. Test the same floor on the worklet queue
// and in the recognizer. Each input stream has its own adaptive floor.
export function speechEnergy(bytes: Uint8Array, background = 0) {
  const pcm = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let sum = 0;
  for (let i = 0; i < pcm.byteLength; i += 2) sum += pcm.getInt16(i, true) ** 2;
  const rms = Math.sqrt(sum / (pcm.byteLength / 2));
  return { rms, voiced: rms > Math.max(360, background * 3.2) };
}

// Rising energy can pause a pending input. Silence alone never commits speech:
// the recognizer must supply a final transcript. This detector stores no audio.
const speechThreshold = 75;
export class VoiceActivity {
  // One stream can span several uninterrupted bursts before server VAD
  // reports an endpoint. Advance only on a confirmed restart. This does
  // not interpret the words or identify the person speaking.
  revision = 0;
  private background = 96;
  private voiced = 0;
  // Speech can go quiet before the first hypothesis arrives. Keep
  // that boundary even after disarming the level detector.
  private retainedGap = false;
  active = false;
  quiet = 0;
  // The worklet publishes 40 ms packets. A first voiced packet is
  // inconclusive until another packet corroborates or breaks the rise.
  get voicedPacket() { return this.voiced > 0; }
  get rising() {
    return !this.active && this.voiced >= 40;
  }
  sample(chunk: Buffer, pending: boolean) {
    const { rms, voiced } = speechEnergy(chunk, this.background);
    const ms = chunk.length / 32; // Signed little-endian 16 kHz mono.
    // A provider may still be finalizing the previous hypothesis. Arm
    // the existing onset check again after a full quiet interval, without
    // treating quiet as an endpoint or opening a second connection.
    const restart = pending && voiced && !this.voiced && (this.retainedGap || (this.active && this.quiet >= speechThreshold));
    if (restart) {
      this.active = false;
      // Only a confirmed onset consumes the gap. One loud packet
      // followed by noise cannot invalidate the earlier quiet interval.
      this.retainedGap = true;
    }
    if (voiced) {
      this.voiced += ms;
      this.quiet = 0;
      if (this.voiced >= speechThreshold) {
        if (this.retainedGap) this.revision++;
        this.active = true;
        this.retainedGap = false;
      }
    } else {
      this.background = Math.min(850, this.background * 0.94 + rms * 0.06);
      this.voiced = 0;
      this.quiet += ms;
    }
    return restart;
  }
  reset(retainedGap = false) {
    this.retainedGap = retainedGap;
    this.quiet = 0;
    this.active = false;
    this.voiced = 0;
  }
}
