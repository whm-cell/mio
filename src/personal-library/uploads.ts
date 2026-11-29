import { HTTP_STATUS } from '@mio/foundation/http-status';
import { AssetError } from '../assets/contracts.ts';
import type { AssetObjectStore } from '../assets/contracts.ts';
import { createOwnerWork } from '../account-deletion/owner-work.ts';
import type { PersonalUploadInput } from './contracts.ts';
import type { PersonalUploadStore } from './upload-store.ts';

export function createPersonalUploads(store: PersonalUploadStore, objects: AssetObjectStore) {
  const stop = new AbortController();
  const ownerWork = createOwnerWork((owner) => store.accountClosed(owner));
  const active = new Set<Promise<unknown>>();
  let closing: Promise<void> | undefined;
  function run<T>(ownerId: string, work: (signal: AbortSignal) => Promise<T>): Promise<T> {
    if (closing) throw new AssetError(HTTP_STATUS.SERVICE_UNAVAILABLE, 'ASSET_UNAVAILABLE');
    const result = ownerWork.run(ownerId, (ownerSignal) =>
      work(AbortSignal.any([ownerSignal, stop.signal, AbortSignal.timeout(60_000)])),
    );
    active.add(result);
    void result.then(
      () => active.delete(result),
      () => active.delete(result),
    );
    return result;
  }
  return {
    create(ownerId: string, input: PersonalUploadInput) {
      return run(ownerId, async () => ({
        items: (await store.create(ownerId, input)).map((file) => ({
          assetId: file.assetId,
          uploadUrl: objects.uploadUrl(
            `mio/staging/${file.assetId}`,
            file.size,
            file.contentType === 'audio/mpeg' ? 'private' : undefined,
          ),
          expiresIn: 300 as const,
          ...(file.contentType === 'audio/mpeg'
            ? { uploadHeaders: { 'x-cos-acl': 'private' as const } }
            : {}),
        })),
      }));
    },
    complete(ownerId: string, id: string) {
      return run(ownerId, (signal) => store.complete(ownerId, id, objects, signal));
    },
    cancel(ownerId: string, id: string) {
      return run(ownerId, () => store.cancel(ownerId, id));
    },
    drainAccount: (ownerId: string) => ownerWork.drain(ownerId),
    close(): Promise<void> {
      if (closing) return closing;
      stop.abort();
      closing = Promise.allSettled([...active]).then(() => {});
      return closing;
    },
  };
}
export type PersonalUploads = ReturnType<typeof createPersonalUploads>;
