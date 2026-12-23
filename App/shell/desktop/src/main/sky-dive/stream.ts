/** Text is transported as SSE. Only a complete, validated object is a command.
 * Packet boundaries, quoted braces and multibyte characters are unrelated to
 * command boundaries. A cancelled or truncated suffix is never executed. */
export class CommandDecoder {
  constructor(private readonly maxRecords = 10) {}
  private depth = 0;
  private inside = false;
  private escaped = false;
  private buffer = "";
  private count = 0;

  *push(text: string) {
    for (const c of text) {
      if (!this.depth) {
        if (/\s/u.test(c)) continue;
        if (c !== "{" || ++this.count > this.maxRecords) throw Error("Malformed command sequence");
      }
      this.buffer += c;
      if (this.buffer.length > 40000) throw Error("Excessive command length");
      if (this.inside) {
        if (this.escaped) this.escaped = false;
        else if (c === "\\") this.escaped = true;
        else if (c === '"') this.inside = false;
      } else if (c === '"') this.inside = true;
      else if (c === "{") this.depth++;
      else if (c === "}" && --this.depth === 0) {
        yield this.buffer;
        this.buffer = "";
      }
    }
  }
  get complete() {
    return this.count > 0 && this.depth === 0;
  }
}
