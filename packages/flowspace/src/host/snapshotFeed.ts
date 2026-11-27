/** A pull-based stream of full snapshots. Brief bursts wake all readers once. */
export class SnapshotFeed<T> {
  private listeners = new Set<() => void>();
  private timer?: ReturnType<typeof setTimeout>;
  private revision = 0;
  private announced = 0;
  private closed = false;

  constructor(private read: () => T) {}

  publish() {
    this.revision++;
    if (!this.listeners.size || this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.announced = this.revision;
      for (const notify of this.listeners) notify();
    }, 16);
  }

  async *follow(signal: AbortSignal): AsyncGenerator<T> {
    let seen = -1;
    let wake: (() => void) | undefined;
    const notify = () => wake?.();
    this.listeners.add(notify);
    signal.addEventListener("abort", notify);
    try {
      while (!this.closed && !signal.aborted) {
        if (seen < this.announced) {
          seen = this.revision;
          yield this.read();
        } else {
          await new Promise<void>(resolve => { wake = resolve; });
          wake = undefined;
        }
      }
    } finally {
      this.listeners.delete(notify);
      signal.removeEventListener("abort", notify);
    }
  }

  close() {
    this.closed = true;
    clearTimeout(this.timer);
    for (const notify of this.listeners) notify();
    this.listeners.clear();
  }
}
