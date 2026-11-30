import { createLogger } from '@mio/foundation/logging';
import { epochMs } from '@mio/foundation/time';
import type { AccountCredentialSnapshot } from '../providers/contracts.ts';
import type { ProviderService } from '../providers/service.ts';
import type { VideoExecutionStore } from './video-execution-store.ts';
import type {
  VideoExecution,
  VideoMaterializer,
  VideoProtocolFactory,
  VideoResultSource,
} from './video-execution.ts';

const log = createLogger('app', 'video-runner');

export type VideoExecutorProvider = Pick<
  ProviderService,
  'resolveImageTaskCredential' | 'recordVerification' | 'snapshotVideo'
> & {
  openImageSnapshot(ownerId: string, snapshot: AccountCredentialSnapshot): string;
};

export interface VideoTransports {
  protocol: VideoProtocolFactory;
  transport?: typeof fetch;
  cleanup?: (row: VideoExecution, signal: AbortSignal) => Promise<void>;
  references?: (row: VideoExecution, signal: AbortSignal) => Promise<Record<string, string>>;
  materials?: (row: VideoExecution, signal: AbortSignal) => Promise<Record<string, string>>;
}

export function createVideoRunner(
  store: VideoExecutionStore,
  provider: () => VideoExecutorProvider | undefined,
  materialize: VideoMaterializer,
  stop: AbortSignal,
  transports: VideoTransports,
) {
  const verify = async (row: VideoExecution) => {
    const admitted = row.admitted;
    if (
      typeof admitted.providerConfigId !== 'string' ||
      typeof admitted.modelKey !== 'string' ||
      typeof admitted.credentialVersion !== 'number' ||
      typeof admitted.catalogVersion !== 'number' ||
      typeof admitted.adaptationVersion !== 'number' ||
      typeof admitted.driver !== 'string'
    )
      return;
    await provider()
      ?.recordVerification(
        { userId: row.owner_id },
        {
          providerConfigId: admitted.providerConfigId,
          modelKey: admitted.modelKey,
          credentialVersion: admitted.credentialVersion,
          catalogVersion: admitted.catalogVersion,
          adaptationVersion: admitted.adaptationVersion,
          operation: 'video.generate',
          profile: admitted.driver,
        },
        'video:' + row.id,
      )
      .catch(() => log.error('VIDEO_VERIFICATION_UNAVAILABLE'));
  };

  const materializeResult = async (row: VideoExecution) => {
    if (!row.checkpoint?.videos.length || !(await store.beginMaterialization(row))) {
      await store.terminal(row, 'materialization_failed', 'VIDEO_MATERIALIZATION_FAILED');
      return;
    }
    const bounded = AbortSignal.any([stop, AbortSignal.timeout(180_000)]);
    try {
      const outputs = await materialize(row, row.checkpoint.videos, bounded, async (output) => {
        if (!(await store.registerOutput(row, output))) throw new Error('VIDEO_CLAIM_LOST');
      });
      if (await store.complete(row, outputs)) await verify(row);
    } catch {
      // The persisted URL checkpoint survives restarts; the store limits attempts to three.
      await store.release(row);
      if (!stop.aborted) log.error('VIDEO_MATERIALIZATION_PENDING');
    }
  };

  const returned = async (row: VideoExecution, videos: VideoResultSource[]) => {
    if (
      !videos.length ||
      videos.length > 16 ||
      videos.some((video) => typeof video.url !== 'string')
    ) {
      await store.terminal(row, 'failed', 'VIDEO_RESULT_INVALID');
      return;
    }
    if (!(await store.returned(row, videos))) return;
    await materializeResult({
      ...row,
      phase: 'materializing',
      checkpoint: { videos, materializationAttempts: 0 },
    });
  };

  const submit = async (row: VideoExecution) => {
    const providers = provider();
    if (!providers || !row.snapshot.credential) {
      await store.terminal(row, 'rejected', 'VIDEO_CREDENTIAL_UNAVAILABLE');
      return;
    }
    const bounded = AbortSignal.any([stop, AbortSignal.timeout(180_000)]);
    let refs: Record<string, string>;
    let key: string;
    try {
      refs = transports.references ? await transports.references(row, bounded) : {};
      if (row.command.inputSnapshot.some((input) => !refs[input.assetId]))
        throw new Error('VIDEO_INPUT_UNAVAILABLE');
      if (row.command.materialInputs?.length) {
        if (!transports.materials) throw new Error('VIDEO_INPUT_UNAVAILABLE');
        const certified = await transports.materials(row, bounded);
        if (
          row.command.materialInputs.some(
            (input) =>
              !/^asset:\/\/asset-[0-9]{14}-[A-Za-z0-9]{5}$/.test(
                certified['material:' + input.materialId] ?? '',
              ),
          )
        )
          throw new Error('VIDEO_INPUT_UNAVAILABLE');
        refs = { ...refs, ...certified };
      }
      const current = await providers.snapshotVideo(
        { userId: row.owner_id },
        row.command.request.modelRef,
      );
      if (
        current.capabilitiesVersion !== row.command.request.expectedCapabilitiesVersion ||
        current.credentialVersion !== row.snapshot.credentialVersion
      )
        throw new Error('VIDEO_ADMISSION_CHANGED');
      key = providers.openImageSnapshot(row.owner_id, row.snapshot);
    } catch {
      if (stop.aborted) await store.release(row);
      else await store.terminal(row, 'rejected', 'VIDEO_INPUT_OR_CREDENTIAL_UNAVAILABLE');
      return;
    }
    if (stop.aborted) {
      await store.release(row);
      return;
    }
    const route = row.route_snapshot;
    const protocol = transports.protocol(route.route, route.modelId, async (url, options) => {
      bounded.throwIfAborted();
      return (transports.transport ?? fetch)(url, options);
    });
    // This transition commits before protocol.submit; every resumed submitting row is unknown.
    if (!(await store.submitting(row))) return;
    let result;
    try {
      result = await protocol.submit(row.command.request.parameters, refs, key, bounded);
    } catch {
      await store.terminal(row, 'unknown', 'VIDEO_SUBMISSION_UNKNOWN');
      return;
    }
    if (result.state === 'submitted') {
      if (!result.upstreamTaskId || result.upstreamTaskId.length > 1024)
        await store.terminal(row, 'unknown', 'VIDEO_SUBMISSION_UNKNOWN');
      else await store.submitted(row, result.upstreamTaskId);
    } else await store.terminal(row, result.state, result.code);
  };

  const query = async (claimed: VideoExecution) => {
    const row = await store.beginQuery(claimed);
    if (!row) {
      await store.terminal(claimed, 'failed', 'VIDEO_QUERY_LIMIT');
      return;
    }
    const providers = provider();
    let key: string;
    try {
      if (!providers) throw new Error('VIDEO_CREDENTIAL_UNAVAILABLE');
      key = await providers.resolveImageTaskCredential(row.owner_id);
    } catch {
      await store.processing(row);
      return;
    }
    if (stop.aborted) {
      await store.release(row);
      return;
    }
    const deadline = row.async_deadline!.getTime();
    const bounded = AbortSignal.any([
      stop,
      AbortSignal.timeout(Math.max(1, Math.min(60_000, deadline - epochMs()))),
    ]);
    const route = row.route_snapshot;
    const protocol = transports.protocol(route.route, route.modelId, transports.transport);
    let result;
    try {
      result = await protocol.query(row.upstream_task_id!, key, bounded);
    } catch {
      if (stop.aborted) await store.release(row);
      else await store.processing(row);
      return;
    }
    if (result.state === 'returned') await returned(row, result.videos);
    else if (stop.aborted) await store.release(row);
    else if (result.state === 'processing') await store.processing(row);
    else await store.terminal(row, 'failed', result.code);
  };

  return async (row: VideoExecution): Promise<void> => {
    if (stop.aborted) {
      await store.release(row);
      return;
    }
    if (row.phase === 'ready') await submit(row);
    else if (row.phase === 'waiting') await query(row);
    else if (row.phase === 'materializing') await materializeResult(row);
    else if (row.phase === 'submitting')
      await store.terminal(row, 'unknown', 'VIDEO_SUBMISSION_UNKNOWN');
  };
}
