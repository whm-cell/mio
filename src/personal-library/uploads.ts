import { HTTP_STATUS } from '@mio/foundation/http-status';
import { AssetError, DIRECT_UPLOAD_HEADERS } from '../assets/contracts.ts';
import type { AssetObjectStore } from '../assets/contracts.ts';
import { createOwnerWork } from '../account-deletion/owner-work.ts';
import { BASE_UPLOAD_TYPES, MEDIA_FORMATS } from '../assets/media-formats.ts';
import { PERSONAL_UPLOAD_MAX_BYTES } from './contracts.ts';
import type { PersonalUploadInput } from './contracts.ts';
import type { PersonalUploadStore } from './upload-store.ts';

export function createPersonalUploads(
  store: PersonalUploadStore,
  objects: AssetObjectStore,
  onVideoReady?: () => void,
  readInputTypes?: () => Promise<readonly string[]>,
) {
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
    async policy() {
      const enabled = new Set(await readInputTypes?.());
      const items = MEDIA_FORMATS.filter(
        ({ canonicalMime }) => BASE_UPLOAD_TYPES.has(canonicalMime) || enabled.has(canonicalMime),
      ).map(({ canonicalMime, extensions, mediaType, previewMode }) => ({
        contentType: canonicalMime,
        extensions,
        mediaType,
        previewMode,
      }));
      return { maxBytes: PERSONAL_UPLOAD_MAX_BYTES, items };
    },
    create(ownerId: string, input: PersonalUploadInput) {
      return run(ownerId, async () => ({
        items: (await store.create(ownerId, input)).map((file) => ({
          assetId: file.assetId,
          uploadUrl: objects.uploadUrl(file.objectKey, file.size),
          expiresIn: 300 as const,
          uploadHeaders: { ...DIRECT_UPLOAD_HEADERS },
        })),
      }));
    },
    complete(ownerId: string, id: string) {
      return run(ownerId, (signal) => store.complete(ownerId, id, objects, signal, onVideoReady));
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
