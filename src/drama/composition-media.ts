import { HTTP_STATUS } from '@mio/foundation/http-status';
import { createId } from '@mio/foundation/identifiers';
import { loadDramaProjectMedia } from '../asset-library/project-files.ts';
import type { CompositionRenderInput, MediaWaveformInput } from './composition-contracts.ts';
import {
  buildRenderSnapshot,
  holdRenderInputs,
  renderColumns,
  renderView,
} from './composition-media-plan.ts';
import type { CompositionRenderRow } from './composition-media-plan.ts';
import { roundCompositionRenders } from './composition-media-runner.ts';
import type { CompositionStore } from './composition-store.ts';
import { DramaError } from './contracts.ts';
import { checkRevision } from './database.ts';
import type { DramaMedia } from './shot-media-contracts.ts';

type MediaJob = NonNullable<Awaited<ReturnType<DramaMedia['findForBusiness']>>>;

function waveformView(assetId: string, job: MediaJob) {
  const succeeded = job.status === 'succeeded';
  return {
    jobId: job.jobId,
    assetId,
    state: job.status,
    errorCode: job.errorCode,
    peaks: succeeded ? job.data.waveform! : null,
    durationSeconds: succeeded ? job.data.probe!.durationSeconds : null,
  };
}

export class CompositionMediaStore {
  private readonly compositions: CompositionStore;

  constructor(compositions: CompositionStore) {
    this.compositions = compositions;
  }

  createRender(ownerId: string, compositionId: string, input: CompositionRenderInput) {
    const { db } = this.compositions;
    return db.write(ownerId, (client) =>
      db.replay(
        client,
        ownerId,
        `composition-render:${compositionId}`,
        input.requestId,
        input,
        async () => {
          const composition = await this.compositions.load(client, ownerId, compositionId, true);
          checkRevision(composition.revision, input.baseRevision);
          const version = (
            await client.query<{ version: number }>(
              `SELECT COALESCE(max(version),0)+1 AS version FROM mio_drama_composition_renders
           WHERE owner_id=$1 AND composition_id=$2`,
              [ownerId, compositionId],
            )
          ).rows[0]!.version;
          const id = createId();
          const snapshot = buildRenderSnapshot(composition, id, version);
          const row = (
            await client.query<CompositionRenderRow>(
              `INSERT INTO mio_drama_composition_renders(
            id,owner_id,project_id,episode_id,composition_id,base_revision,version,request_id,native_request_id,snapshot)
           VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING ${renderColumns}`,
              [
                id,
                ownerId,
                composition.projectId,
                composition.episodeId,
                composition.id,
                input.baseRevision,
                version,
                input.requestId,
                snapshot.request.requestId,
                JSON.stringify(snapshot),
              ],
            )
          ).rows[0]!;
          await holdRenderInputs(client, row);
          return renderView(row);
        },
      ),
    );
  }

  async render(ownerId: string, compositionId: string, renderId: string) {
    const row = (
      await this.compositions.db.pool.query<CompositionRenderRow>(
        `SELECT ${renderColumns} FROM mio_drama_composition_renders r
       WHERE r.owner_id=$1 AND r.composition_id=$2 AND r.id=$3
       AND EXISTS(SELECT 1 FROM mio_drama_episodes e WHERE e.id=r.episode_id
         AND e.owner_id=r.owner_id AND e.project_id=r.project_id)`,
        [ownerId, compositionId, renderId],
      )
    ).rows[0];
    if (row === undefined)
      throw new DramaError(HTTP_STATUS.NOT_FOUND, 'COMPOSITION_RENDER_NOT_FOUND');
    return renderView(row);
  }

  async waveform(ownerId: string, projectId: string, input: MediaWaveformInput, media: DramaMedia) {
    const { db } = this.compositions;
    const { nativeRequestId, active, key } = await db.write(ownerId, async (client) => {
      const project = await db.project(client, ownerId, projectId);
      const saved = await db.replay(
        client,
        ownerId,
        `media-waveform:${projectId}`,
        input.requestId,
        input,
        async () => {
          if (project.status === 'archived')
            throw new DramaError(HTTP_STATUS.CONFLICT, 'PROJECT_ARCHIVED');
          return { nativeRequestId: createId() };
        },
      );
      const [asset] = await loadDramaProjectMedia(client, ownerId, projectId, [input.assetId]);
      if (!/^(audio|video)\//i.test(asset!.contentType))
        throw new DramaError(HTTP_STATUS.BAD_REQUEST, 'MEDIA_INPUT_INVALID');
      return { ...saved, active: project.status === 'active', key: asset!.key };
    });
    const actor = { userId: ownerId };
    const previous = await media.findForBusiness(actor, nativeRequestId);
    if (previous !== null) return waveformView(input.assetId, previous);
    const reused = await media.findSucceededWaveform(ownerId, input.assetId, key);
    if (reused !== null) return waveformView(input.assetId, reused);
    if (!active) throw new DramaError(HTTP_STATUS.CONFLICT, 'PROJECT_ARCHIVED');
    const { job } = await media.createForBusiness(
      actor,
      {
        requestId: nativeRequestId,
        operation: 'audio.waveform',
        inputs: [{ assetId: input.assetId }],
        parameters: {},
      },
      {
        context: { projectId, contextType: 'drama_waveform', contextId: input.assetId },
        output: null,
      },
    );
    return waveformView(input.assetId, job);
  }

  round(media: DramaMedia): Promise<void> {
    return roundCompositionRenders(this.compositions.db, media);
  }
}
