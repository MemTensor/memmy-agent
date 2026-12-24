// AudioContext supplies 16 kHz mono. Publish 40 ms PCM packets.
class SideDivePCM extends AudioWorkletProcessor {
  constructor() {
    super();
    this.pcm = new Int16Array(640);
    this.index = 0;
    this.peak = 0;
    this.cut = 0;
    this.port.onmessage = ({ data }) => {
      if (!Number.isSafeInteger(data) || data <= this.cut) return;
      this.cut = data;
      // Discard samples that straddle a keyboard or resume boundary.
      this.pcm.fill(0);
      this.index = this.peak = 0;
    };
  }
  process(inputs) {
    const mono = inputs[0]?.[0];
    let endFrame = typeof currentFrame === "number" ? currentFrame : 0;
    if (mono)
      for (const value of mono) {
        endFrame++;
        const sample = Math.min(1, Math.max(-1, value));
        this.peak = Math.max(Math.abs(sample), this.peak);
        this.pcm[this.index++] = sample * (sample < 0 ? 32768 : 32767);
        if (this.index === this.pcm.length) {
          const packet = this.pcm.buffer;
          this.port.postMessage({ packet, endFrame, level: this.peak, cut: this.cut }, [packet]);
          this.pcm = new Int16Array(640);
          this.index = 0;
          this.peak = 0;
        }
      }
    return true;
  }
}
registerProcessor("side-dive-pcm", SideDivePCM);
