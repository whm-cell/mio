import { HttpError } from '@mio/foundation/errors';
import { HTTP_STATUS } from '@mio/foundation/http-status';
import { AssetLibraryError } from '../asset-library/contracts.ts';

export function retryableAdmission(error: HttpError): boolean {
  return (
    error.status === HTTP_STATUS.TOO_MANY_REQUESTS ||
    error.status === HTTP_STATUS.SERVICE_UNAVAILABLE
  );
}

/** A lost receipt is observed through the frozen request ID before any later admission. */
export async function observeMediaDispatch<T>(
  start: (() => Promise<T>) | undefined,
  lookup: () => Promise<T | null>,
  unknownCode: string,
): Promise<
  { job: T } | { job: null; status: 'pending' | 'failed' | 'unknown'; errorCode: string }
> {
  let failure: unknown;
  if (start !== undefined) {
    try {
      return { job: await start() };
    } catch (error) {
      failure = error;
    }
  }
  const job = await lookup();
  if (job !== null) return { job };
  if (!(failure instanceof HttpError))
    return { job: null, status: 'unknown', errorCode: unknownCode };
  return {
    job: null,
    status: retryableAdmission(failure) ? 'pending' : 'failed',
    errorCode: failure.code,
  };
}

export function outputUnavailable(error: unknown): error is AssetLibraryError {
  return error instanceof AssetLibraryError && error.code === 'ASSET_NOT_FOUND';
}
