import { HTTP_STATUS } from '@mio/foundation/http-status';
import type { AssetPrincipal } from '../assets/contracts.ts';
import type { GenerationService } from '../generations/service.ts';
import { CanvasError } from './contracts.ts';
import type { createCanvasProjects } from './store.ts';
import type { CanvasImageExecutionRecord } from './executions.ts';

type Store = Pick<
  Awaited<ReturnType<typeof createCanvasProjects>>,
  'prepareImageExecution' | 'imageExecutionRecord' | 'imageExecutionPage' | 'imageAdmissionFailed'
>;
function view(row: CanvasImageExecutionRecord, available: boolean, detail: boolean) {
  const job = row.job;
  return {
    executionId: row.id,
    projectId: row.project_id,
    canvasId: row.canvas_id,
    nodeId: row.node_id,
    nodeInstanceId: row.node_instance_id,
    status: job?.status ?? (row.admission_error_code ? 'admission_failed' : 'pending'),
    canCancel: false,
    canRecover: available && (job?.canRecover ?? true),
    jobId: job?.jobId ?? null,
    requestedCount: job?.requestedCount ?? row.parameters.n ?? 1,
    errorCode: row.result_error_code ?? job?.errorCode ?? row.admission_error_code,
    outputs: job?.outputs ?? [],
    createdOutputVersion: row.created_result_version,
    createdAt: row.created_at.toISOString(),
    ...(detail
      ? {
          modelRef: row.model_ref,
          baseRevision: row.base_revision,
          expectedOutputVersion: row.expected_output_version,
          input: row.input_snapshot,
          parameters: row.parameters,
        }
      : {}),
  };
}
/** A committed intent precedes application-service admission; no DB lock spans external work. */
export function createCanvasImageExecutionService(
  store: Store,
  generations: () => GenerationService | undefined,
) {
  let closing = false;
  const pending = new Set<Promise<unknown>>();
  const run = <T>(action: () => Promise<T>) => {
    if (closing) throw new CanvasError(HTTP_STATUS.SERVICE_UNAVAILABLE, 'CANVAS_UNAVAILABLE');
    const promise = action();
    pending.add(promise);
    void promise.then(
      () => pending.delete(promise),
      () => pending.delete(promise),
    );
    return promise;
  };
  const requireService = () => {
    const service = generations();
    if (!service) throw new CanvasError(HTTP_STATUS.SERVICE_UNAVAILABLE, 'IMAGE_UNAVAILABLE');
    return service;
  };
  const admit = async (
    actor: AssetPrincipal,
    row: CanvasImageExecutionRecord,
    service: GenerationService,
  ) => {
    if (row.job) return;
    try {
      await service.createImage(actor, row.generation_request_id, row.model_ref, row.parameters);
    } catch (error) {
      await store.imageAdmissionFailed(
        actor.userId,
        row.id,
        error && typeof error === 'object' && 'code' in error && typeof error.code === 'string'
          ? error.code
          : 'COMPUTE_UNAVAILABLE',
      );
    }
  };
  return {
    create(actor: AssetPrincipal, canvas: string, body: unknown) {
      return run(async () => {
        const service = requireService(),
          intent = await store.prepareImageExecution(actor.userId, canvas, body);
        const row = await store.imageExecutionRecord(actor.userId, canvas, intent.executionId);
        await admit(actor, row, service);
        return view(await store.imageExecutionRecord(actor.userId, canvas, row.id), true, true);
      });
    },
    get(actor: AssetPrincipal, canvas: string, id: string) {
      return run(async () =>
        view(
          await store.imageExecutionRecord(actor.userId, canvas, id),
          Boolean(generations()),
          true,
        ),
      );
    },
    list(actor: AssetPrincipal, canvas: string, query: URLSearchParams) {
      return run(async () => {
        const page = await store.imageExecutionPage(actor.userId, canvas, query);
        return {
          items: page.records.map((row) => view(row, Boolean(generations()), false)),
          nextCursor: page.nextCursor,
        };
      });
    },
    recover(actor: AssetPrincipal, canvas: string, id: string) {
      return run(async () => {
        const service = requireService(),
          row = await store.imageExecutionRecord(actor.userId, canvas, id);
        if (row.job) {
          if (!row.job.canRecover)
            throw new CanvasError(HTTP_STATUS.CONFLICT, 'EXECUTION_RECOVERY_UNAVAILABLE');
          await service.recoverImage(actor, row.job.jobId);
        } else await admit(actor, row, service);
        return view(await store.imageExecutionRecord(actor.userId, canvas, id), true, true);
      });
    },
    async close() {
      closing = true;
      await Promise.allSettled([...pending]);
    },
  };
}
