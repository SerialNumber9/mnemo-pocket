/**
 * Input lookahead prefetcher — spec §5.1 / §7.
 * After the user pauses typing for `delayMs`, runs memory recall so the context
 * is ready by the time they hit send. Stale results are discarded.
 */
export class Prefetcher<T> {
  private timer: ReturnType<typeof setTimeout> | null = null;
  private seq = 0;
  private cache: { query: string; result: Promise<T> } | null = null;

  constructor(private fetcher: (query: string) => Promise<T>, private delayMs = 300) {}

  onInput(text: string): void {
    if (this.timer) clearTimeout(this.timer);
    const q = text.trim();
    if (!q) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      const id = ++this.seq;
      const result = this.fetcher(q);
      // An unsent or replaced prefetch may never be awaited. Observe failures
      // now, but keep the original promise so resolve() still rejects on send.
      result.catch(() => undefined);
      if (id === this.seq) this.cache = { query: q, result };
    }, this.delayMs);
  }

  /** On send: reuse the prefetched result if the text is unchanged, else fetch now. */
  resolve(text: string): Promise<T> {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    const q = text.trim();
    if (this.cache && this.cache.query === q) return this.cache.result;
    return this.fetcher(q);
  }

  dispose(): void {
    if (this.timer) clearTimeout(this.timer);
    this.cache = null;
  }
}
