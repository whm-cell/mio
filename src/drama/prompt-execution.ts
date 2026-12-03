import { HttpError } from '@mio/foundation/errors';
import { HTTP_STATUS } from '@mio/foundation/http-status';
import type { PromptRuntime, StructuredPromptRequest } from '../prompts/runner.ts';

/** Only the runtime's pre-admission rejection can safely leave an unstarted task pending. */
export async function executeDramaPrompt<TInput, TOutput>(
  runtime: PromptRuntime,
  request: StructuredPromptRequest<TInput, TOutput>,
  unstarted: boolean,
) {
  if (!unstarted) return runtime.executeStructuredPrompt(request);
  let observed = false;
  try {
    return await runtime.executeStructuredPrompt({
      ...request,
      observe(observation) {
        observed = true;
        return request.observe(observation);
      },
    });
  } catch (error) {
    if (
      !observed &&
      error instanceof HttpError &&
      error.status === HTTP_STATUS.SERVICE_UNAVAILABLE &&
      error.code === 'PROMPT_RUNTIME_UNAVAILABLE'
    )
      return { status: 'pending' as const };
    throw error;
  }
}
