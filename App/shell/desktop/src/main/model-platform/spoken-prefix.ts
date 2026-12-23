// A bounded copy of audio already accepted by THIS live socket. The provider's
// offsets refer to the input stream, not to the wall clock at VAD delivery.
// Never substitute a trailing fragment for a missing utterance beginning.
export class SpokenPrefix {
  private bytes = 0;
  private chunks: Buffer[] = [];
  private retained = 0;
  private floor = 0;
  private readonly limit = 32_000 * 6; // same lifetime as a speculative desktop frame
  append(pcm: Buffer) {
    this.chunks.push(Buffer.from(pcm));
    this.bytes += pcm.length;
    this.retained += pcm.length;
    while (this.retained > this.limit) {
      const old = this.chunks.shift()!;
      this.retained -= old.length;
      old.fill(0);
    }
  }
  // Never reuse audio belonging to a preceding turn or a closed socket.
  clear() {
    for (const block of this.chunks) block.fill(0);
    this.chunks = [];
    this.retained = 0;
    this.floor = this.bytes;
  }
  read(ms: number) {
    const start = ms * 32;
    if (!Number.isSafeInteger(start) || start % 2 || start < this.floor ||
        start < this.bytes - this.retained || start >= this.bytes) return;
    const clip = Buffer.alloc(this.bytes - start);
    let offset = this.bytes - this.retained - start;
    for (const chunk of this.chunks) {
      if (offset + chunk.length > 0) chunk.copy(clip, Math.max(0, offset), Math.max(0, -offset));
      offset += chunk.length;
    }
    return clip;
  }
}
