export interface MapLimitOptions<T> {
  /** At most this many calls run at once. */
  concurrency: number;
  /** Groups items by host, so one site is not hit faster than `minHostGapMs`. Without it there is no spacing. */
  hostOf?: (item: T) => string;
  /** Least time between the start of two calls for the same host. */
  minHostGapMs?: number;
}

/**
 * Like Promise.all over `items.map(fn)`, but with at most `concurrency` calls in flight and, when `hostOf`
 * is given, at least `minHostGapMs` between two call starts for one host. Results keep input order.
 * Items are started in input order, except that an item whose host is still cooling down is passed over
 * for a later item on another host, so one busy site does not stall the rest. The first error rejects the
 * whole call and nothing more is started.
 */
export function mapLimit<T, R>(items: T[], fn: (item: T) => Promise<R>, opts: MapLimitOptions<T>): Promise<R[]> {
  const { concurrency, hostOf, minHostGapMs = 0 } = opts;
  if (!Number.isInteger(concurrency) || concurrency < 1) {
    return Promise.reject(new Error(`mapLimit: concurrency must be a whole number of at least 1 (got ${concurrency})`));
  }
  const spaced = hostOf !== undefined && minHostGapMs > 0;
  const results: R[] = new Array<R>(items.length);
  const pending = items.map((_, index) => index);
  const nextStart = new Map<string, number>();

  return new Promise<R[]>((resolve, reject) => {
    let inFlight = 0;
    let finished = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const fail = (err: unknown): void => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      reject(err instanceof Error ? err : new Error(String(err)));
    };

    const pump = (): void => {
      if (finished) return;
      clearTimeout(timer);
      while (inFlight < concurrency && pending.length > 0) {
        const now = Date.now();
        let pick = -1;
        let wakeAt = Infinity;
        for (let p = 0; p < pending.length; p++) {
          const host = spaced ? hostOf(items[pending[p] as number] as T) : undefined;
          const readyAt = host === undefined ? 0 : (nextStart.get(host) ?? 0);
          if (readyAt <= now) {
            pick = p;
            break;
          }
          wakeAt = Math.min(wakeAt, readyAt);
        }
        if (pick < 0) {
          timer = setTimeout(pump, Math.max(0, wakeAt - now));
          return;
        }
        const index = pending.splice(pick, 1)[0] as number;
        const item = items[index] as T;
        if (spaced) nextStart.set(hostOf(item), now + minHostGapMs);
        inFlight += 1;
        (async () => fn(item))().then(
          (value) => {
            results[index] = value;
            inFlight -= 1;
            pump();
          },
          (err: unknown) => fail(err),
        );
      }
      if (pending.length === 0 && inFlight === 0) {
        finished = true;
        resolve(results);
      }
    };

    pump();
  });
}
