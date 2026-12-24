import { monotonicMs } from '@mio/foundation/time';

export interface ReadCache<T> {
  get(): Promise<T>;
  invalidate(): void;
  close(): void;
}

/** Coalesces concurrent cold reads and discards stale fills across invalidations. */
export function createReadCache<T>(
  loader: () => Promise<T>,
  ttlMs: number,
  now: () => number = monotonicMs,
): ReadCache<T> {
  let generation = 0;
  let closed = false;
  let cached: { value: T; expiresAt: number } | undefined;
  let fill: { generation: number; promise: Promise<T> } | undefined;

  const load = (): Promise<T> => {
    if (cached && cached.expiresAt > now()) return Promise.resolve(cached.value);
    if (!closed && fill?.generation === generation) return fill.promise;
    const version = generation;
    const promise = Promise.resolve()
      .then(loader)
      .then((value) => {
        if (closed) return value;
        if (generation !== version) return load();
        cached = { value, expiresAt: now() + ttlMs };
        return value;
      })
      .finally(() => {
        if (fill?.promise === promise) fill = undefined;
      });
    if (!closed) fill = { generation, promise };
    return promise;
  };

  return {
    get: load,
    invalidate() {
      generation++;
      cached = undefined;
      fill = undefined;
    },
    close() {
      closed = true;
      generation++;
      cached = undefined;
      fill = undefined;
    },
  };
}
