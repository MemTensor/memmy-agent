// Source: ClawForce-Desktop 13267488c9ec6a6180e180e350c0397c76a8e05d / App/shell/desktop/src/main/im-text-stream.ts
/** Replace cumulative engine snapshots in place; keep different turns/threads isolated. */
export type ImStreamIo = {
  create(text: string, index: number): Promise<string>;
  edit(id: string, text: string, index: number): Promise<void>;
  limit: number;
  assertCurrent(): void;
};
type Pending = { text: string; final: boolean; io: ImStreamIo };
type State = { latest?: Pending; running?: Promise<void>; timer?: NodeJS.Timeout; ids: string[]; rendered: string[]; lastEdit: number };
export class ImTextStreams {
  readonly #states = new Map<string, State>();
  constructor(private readonly onError: (error: unknown) => void = () => undefined, private readonly intervalMs = 700) {}
  async update(key: string, text: string, final: boolean, io: ImStreamIo): Promise<void> {
    let state = this.#states.get(key);
    if (!state) { state = { ids: [], rendered: [], lastEdit: 0 }; this.#states.set(key, state); }
    state.latest = { text, final, io };
    if (final) {
      if (state.timer) clearTimeout(state.timer); state.timer = undefined;
      while (state.running) await state.running;
      await this.#flush(key, state);
      return;
    }
    if (!state.running && Date.now() - state.lastEdit >= this.intervalMs) await this.#flush(key, state);
    else this.#schedule(key, state);
  }
  stop(): void {
    for (const state of this.#states.values()) if (state.timer) clearTimeout(state.timer);
    this.#states.clear();
  }
  discard(key: string): void {
    const state = this.#states.get(key);
    if (state?.timer) clearTimeout(state.timer);
    this.#states.delete(key);
  }
  #schedule(key: string, state: State): void {
    if (state.timer || this.#states.get(key) !== state) return;
    state.timer = setTimeout(() => {
      state.timer = undefined;
      void this.#flush(key, state).catch(this.onError);
    }, Math.max(0, this.intervalMs - (Date.now() - state.lastEdit)));
    state.timer.unref?.();
  }
  async #flush(key: string, state: State): Promise<void> {
    if (this.#states.get(key) !== state || state.running || !state.latest) return;
    const pending = state.latest; state.latest = undefined;
    const { text, final, io } = pending;
    const assertCurrent = () => { io.assertCurrent(); if (this.#states.get(key) !== state) throw Error('IM stream stopped'); };
    const run = async () => {
      const characters = Array.from(text);
      const chunks: string[] = [];
      for (let offset = 0; offset < characters.length; offset += io.limit) chunks.push(characters.slice(offset, offset + io.limit).join(''));
      for (const [index, chunk] of (final ? chunks : chunks.slice(0, 1)).entries()) {
        assertCurrent();
        if (state.rendered[index] === chunk && !final) continue;
        if (state.ids[index]) await io.edit(state.ids[index]!, chunk, index);
        else {
          const id = await io.create(chunk, index); assertCurrent();
          if (!id) throw Error('IM stream returned no message identifier');
          state.ids[index] = id;
        }
        assertCurrent(); state.rendered[index] = chunk;
      }
      state.lastEdit = Date.now();
      if (final) this.#states.delete(key);
    };
    const running = run(); state.running = running;
    try { await running; }
    finally {
      state.running = undefined;
      if (state.latest && this.#states.get(key) === state) this.#schedule(key, state);
    }
  }
}

export class StreamingDelivery {
  protected readonly lifecycle = new AbortController();
  protected readonly streams: ImTextStreams;
  constructor(protected readonly fetchImpl: typeof fetch, private readonly isRunning: () => boolean, onError: (error: unknown) => void) {
    this.streams = new ImTextStreams(onError);
  }
  get active(): boolean { return !this.lifecycle.signal.aborted && this.isRunning(); }
  stop(): void { this.lifecycle.abort(); this.streams.stop(); }
}
