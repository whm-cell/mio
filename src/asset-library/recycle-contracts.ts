import { HttpError } from '@mio/foundation/errors';
import { HTTP_STATUS } from '@mio/foundation/http-status';

export class RecycleError extends HttpError<string> {}
export const recycleConflict = () => {
  throw new RecycleError(HTTP_STATUS.CONFLICT, 'RECYCLE_CONFLICT');
};
