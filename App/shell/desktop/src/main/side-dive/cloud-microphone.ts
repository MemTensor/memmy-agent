import type { SideDivePreferences } from "@memmy/desktop-interface";
import { speechEnergy } from "../model-platform/voice-energy.js";
import { bytesPerMs, packetMs, shortEndpointMs } from "./voice-buffer.js";

type Sensitivity = NonNullable<SideDivePreferences["cloudMicSensitivity"]>;
const confirmMs = 2 * packetMs;
const prefixLimit = (shortEndpointMs + confirmMs) * bytesPerMs;

// Only Memmy Cloud uses this gate. The server otherwise receives even the
// audio below the local onset threshold. Keep the PCM clock, including gaps,
// and never trim quiet syllables out of an ongoing utterance.
export class CloudMicrophone {
  private readonly sensitivity: () => Sensitivity;
  private background = 96;
  private foreground = 0;
  private tailMs = 0;
  private prefix: Buffer[] = [];
  private prefixBytes = 0;
  private riseMs = 0;
  get pending() { return this.riseMs > 0; }

  constructor(sensitivity: () => Sensitivity) {
    this.sensitivity = sensitivity;
  }

  process(chunk: Buffer): Buffer[] {
    const mode = this.sensitivity();
    if (mode === "sensitive") return [...this.flush(), chunk];

    const { rms } = speechEnergy(chunk);
    const ms = chunk.length / bytesPerMs;
    const strict = mode === "noise_resistant";
    // Cap the reference near -18 dBFS. A very loud phrase should not
    // set an unreachable threshold for a softer correction.
    const onset = Math.max(strict ? 400 : 360, this.background * (strict ? 4.5 : 3.2),
      Math.min(4096, this.foreground) * (strict ? 0.46 : 0.32));

    if (!this.tailMs) {
      // Confirm two worklet frames before opening. Restore the lead-in
      // immediately on confirmation so soft initial consonants survive.
      // A short transient can dominate the average of the second
      // packet even though it has already faded back into the room.
      const sustained = !this.pending || speechEnergy(chunk.subarray(Math.floor(chunk.length / 4) * 2)).rms >= onset;
      this.riseMs = rms >= onset && sustained ? this.riseMs + ms : 0;
      if (this.riseMs < confirmMs) {
        if (!this.pending) this.background += 0.04 * (Math.min(850, rms, onset / 2) - this.background);
        this.foreground *= Math.exp(-ms / 30_000);
        this.prefix.push(chunk);
        this.prefixBytes += chunk.length;
        const out: Buffer[] = [];
        while (this.prefixBytes > prefixLimit && this.prefix.length > 1) {
          const oldest = this.prefix.shift()!;
          this.prefixBytes -= oldest.length;
          out.push(Buffer.alloc(oldest.length));
        }
        return out;
      }
      this.riseMs = 0;
    }

    // Follow the stronger parts of recent speech. A quieter continuation
    // needs less energy than a new onset, even after a short hesitation.
    if (rms >= onset * 0.5) {
      this.foreground += (rms > this.foreground ? 0.18 : 0.02) * (rms - this.foreground);
      this.tailMs = shortEndpointMs;
    } else this.tailMs = Math.max(0, this.tailMs - ms);
    const out = this.prefix;
    this.prefix = [];
    this.prefixBytes = 0;
    out.push(chunk);
    return out;
  }

  flush(): Buffer[] {
    const out = this.prefix.map(frame => Buffer.alloc(frame.length));
    this.reset();
    return out;
  }

  reset(recalibrate = false) {
    if (recalibrate) {
      this.foreground = 0;
      this.background = 96;
    }
    this.prefix = [];
    this.prefixBytes = this.tailMs = this.riseMs = 0;
  }
}
