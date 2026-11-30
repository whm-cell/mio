import { createLogger } from '@mio/foundation/logging';
import type { RecycleStore } from './history-store.ts';

const log = createLogger('app', 'recycle-bin');

export function startRecycleExpiry(store: Pick<RecycleStore, 'expire'>) {
  const stop = new AbortController();
  let pending: Promise<void> | undefined;
  const tick = () => {
    pending ??= store
      .expire(stop.signal)
      .then((purgedBatchCount) => {
        if (purgedBatchCount > 0) log.info('RECYCLE_EXPIRY_PURGED');
      })
      .catch(() => log.warn('RECYCLE_EXPIRY_UNAVAILABLE'))
      .finally(() => {
        pending = undefined;
      });
  };
  const timer = setInterval(tick, 60 * 60 * 1000);
  timer.unref();
  tick();
  return {
    async close() {
      clearInterval(timer);
      stop.abort();
      await pending;
    },
  };
}
