import { createLogger } from '@mio/foundation/logging';
import { HTTP_STATUS } from '@mio/foundation/http-status';
import { DramaError } from './contracts.ts';
import type { DramaStore } from './store.ts';

/** Tracks admitted local work so plugin retirement never closes its pool under a request. */
export function createDramaService(store: DramaStore) {
  const active = new Set<Promise<unknown>>();
  const log = createLogger('app', 'drama');
  let closing: Promise<void> | undefined;
  let retired = false;
  let polling: Promise<void> | undefined;
  function run<T>(action: (store: DramaStore) => Promise<T>): Promise<T> {
    if (retired)
      return Promise.reject(new DramaError(HTTP_STATUS.SERVICE_UNAVAILABLE, 'DRAMA_UNAVAILABLE'));
    const pending = action(store);
    active.add(pending);
    void pending.then(
      () => active.delete(pending),
      () => active.delete(pending),
    );
    return pending;
  }
  function wake(): void {
    if (retired || polling !== undefined) return;
    polling = run((current) => current.copies.round())
      .catch(() => {
        log.error('DRAMA_COPY_ROUND_FAILED');
      })
      .finally(() => {
        polling = undefined;
      });
  }
  const timer = setInterval(wake, 250);
  timer.unref();
  wake();
  return {
    run,
    wake,
    close(): Promise<void> {
      return (closing ??= (async () => {
        retired = true;
        clearInterval(timer);
        await Promise.allSettled([...active]);
        await store.close();
      })());
    },
  };
}
export type DramaService = ReturnType<typeof createDramaService>;
