import { HttpError } from '@mio/foundation/errors';
import { HTTP_STATUS } from '@mio/foundation/http-status';
import { AssetLibraryError } from '../asset-library/contracts.ts';
import type { MediaDispatch } from './shot-media-contracts.ts';

type MediaOutcome = Pick<MediaDispatch, 'status' | 'errorCode' | 'errorMessage'>;

/** Keep the message paired with the first item responsible for the aggregate state. */
export function aggregateMedia(items: readonly MediaOutcome[]) {
  const precedence = ['processing', 'pending', 'unknown', 'conflicted', 'failed'] as const;
  for (const status of precedence) {
    const item = items.find((value) => value.status === status);
    if (item)
      return {
        status,
        errorCode: item.errorCode,
        errorMessage: status === 'failed' ? (item.errorMessage ?? null) : null,
      };
  }
  return { status: 'succeeded' as const, errorCode: null, errorMessage: null };
}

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
  | { job: T }
  | {
      job: null;
      status: 'pending' | 'failed' | 'unknown';
      errorCode: string;
      errorMessage: string | null;
    }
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
    return { job: null, status: 'unknown', errorCode: unknownCode, errorMessage: null };
  const pending = retryableAdmission(failure);
  return {
    job: null,
    status: pending ? 'pending' : 'failed',
    errorCode: failure.code,
    errorMessage: pending ? null : (failure.publicMessage ?? null),
  };
}

export function outputUnavailable(error: unknown): error is AssetLibraryError {
  return error instanceof AssetLibraryError && error.code === 'ASSET_NOT_FOUND';
}
