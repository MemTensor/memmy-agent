import { randomUUID } from "node:crypto";

// One recognizer segment can queue bounded PCM while its authorized
// channel opens. Only the matching final utterance can claim that input.
export class LiveInput {
  private readonly id = randomUUID();
  private state: "open" | "sealed" | "claimed" | "discarded" = "open";
  private bytes = 0;
  private pending: Buffer[] = [];
  private ready = false;
  private deadline: NodeJS.Timeout;
  constructor(ready: Promise<void>, private send: (bytes: Buffer) => void, private cancel: () => void) {
    this.deadline = setTimeout(() => this.discard(), 45_000);
    this.deadline.unref();
    void ready.then(() => {
      if (this.state === "discarded") return;
      this.ready = true;
      try {
        for (const chunk of this.pending) this.send(chunk);
      } finally { this.wipe(); }
    }).catch(() => this.discard());
  }
  private wipe() {
    for (const b of this.pending) b.fill(0);
    this.pending = [];
  }
  push(chunk: Buffer) {
    if (this.state !== "open") return;
    if (!chunk.length || chunk.length % 2 || chunk.length > 8192 || (this.bytes += chunk.length) > 32_000 * 30)
      return this.discard();
    try {
      if (this.ready) this.send(chunk);
      else this.pending.push(Buffer.from(chunk));
    } catch { this.discard(); }
  }
  seal() {
    if (this.state !== "open") return;
    if (!this.bytes) { this.discard(); return; }
    this.state = "sealed";
    return this.id;
  }
  claim(id?: string) {
    if (this.state !== "sealed" || id !== this.id || !this.ready) return false;
    this.state = "claimed";
    clearTimeout(this.deadline);
    return true;
  }
  matches(id?: string) { return this.state === "sealed" && id === this.id; }
  discard() {
    if (this.state === "discarded" || this.state === "claimed") return;
    this.state = "discarded";
    clearTimeout(this.deadline);
    this.wipe();
    this.cancel();
  }
}
