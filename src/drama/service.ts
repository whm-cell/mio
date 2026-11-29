import { createLogger } from '@mio/foundation/logging';
import { HTTP_STATUS } from '@mio/foundation/http-status';
import { DramaError } from './contracts.ts';
import type { DramaStore } from './store.ts';
import type { PromptRuntime } from '../prompts/runner.ts';
import type { ProviderPrincipal } from '../providers/contracts.ts';
import type { DramaProviders } from './tasks.ts';
import type { AdoptionInput, TaskAction, TaskInput } from './script-contracts.ts';
import type { DramaConversations } from './dialogue.ts';
import type { ConversationProjectContextResolver } from '../conversations/project-context.ts';
import { DramaTaskRunner } from './task-runner.ts';

/** Tracks admitted local work so plugin retirement never closes its pool under a request. */
export interface DramaPorts {
  readonly runtime?: PromptRuntime;
  readonly providers?: DramaProviders;
  readonly conversations?: () => DramaConversations | undefined;
}

export function createDramaService(store: DramaStore, ports: DramaPorts = {}) {
  const runner =
    ports.runtime && ports.providers
      ? new DramaTaskRunner(store.tasks, ports.runtime, ports.providers)
      : undefined;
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
    polling = run(async (current) => {
      await current.copies.round();
      await runner?.round();
    })
      .catch(() => {
        log.error('DRAMA_COPY_ROUND_FAILED');
      })
      .finally(() => {
        polling = undefined;
      });
  }
  const resolveContext: ConversationProjectContextResolver = (lookup) =>
    run((current) => current.dialogue.resolveContext(lookup));
  const timer = setInterval(wake, 250);
  timer.unref();
  wake();
  return {
    run,
    wake,
    resolveContext,
    dialogue(actor: ProviderPrincipal, projectId: string, modelRef?: string) {
      const conversations = ports.conversations?.();
      if (conversations === undefined)
        throw new DramaError(HTTP_STATUS.SERVICE_UNAVAILABLE, 'CONVERSATION_UNAVAILABLE');
      return run((current) => current.dialogue.bind(actor, projectId, conversations, modelRef));
    },
    adopt(actor: ProviderPrincipal, projectId: string, input: AdoptionInput) {
      const conversations = ports.conversations?.();
      if (conversations === undefined)
        throw new DramaError(HTTP_STATUS.SERVICE_UNAVAILABLE, 'CONVERSATION_UNAVAILABLE');
      return run((current) => current.dialogue.adopt(actor, projectId, input, conversations));
    },
    createTask(
      actor: ProviderPrincipal,
      projectId: string,
      action: TaskAction,
      itemId: string | null,
      input: TaskInput,
    ) {
      const providers = ports.providers;
      if (providers === undefined || runner === undefined)
        throw new DramaError(HTTP_STATUS.SERVICE_UNAVAILABLE, 'DRAMA_TASK_UNAVAILABLE');
      return run((current) =>
        current.tasks.create(actor, projectId, action, itemId, input, providers),
      );
    },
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
