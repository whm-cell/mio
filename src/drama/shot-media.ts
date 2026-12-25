import type { PoolClient } from 'pg';
import { HTTP_STATUS } from '@mio/foundation/http-status';
import { createId } from '@mio/foundation/identifiers';
import { utcISOString } from '@mio/foundation/time';
import { registerAssetHistory } from '../asset-library/history.ts';
import { handoffAssetBootstrap } from '../asset-library/references.ts';
import { DramaError } from './contracts.ts';
import { checkRevision } from './database.ts';
import { syncDramaReferences } from './references.ts';
import {
  loadShotGenerationScope,
  planShotAudio,
  planShotImages,
  syncShotImageInputs,
} from './shot-media-plan.ts';
import type {
  DramaAudio,
  ShotAudioGenerationInput,
  ShotImageEditInput,
  ShotImageGenerationInput,
  ShotMediaPlan,
  ShotMediaScope,
  ShotMediaTaskRow,
} from './shot-media-contracts.ts';
import type { ShotRow } from './storyboard-contracts.ts';
import { shotHistoryContext } from './storyboard-references.ts';
import type { StoryboardStore } from './storyboard-store.ts';
import { taskColumns, taskView } from './tasks.ts';
import { preflightBusinessImageRoute } from '../generations/image/admission.ts';
import { assertSceneRouteAvailable } from '../providers/service.ts';
import type { ProviderService, SceneRouteProvider } from '../providers/service.ts';
import { dramaImageTaskRoute } from './script-contracts.ts';
import { candidateEditReplayInput } from './subject-contracts.ts';

export async function syncShotAudio(
  client: PoolClient,
  ownerId: string,
  shot: Pick<ShotRow, 'id' | 'episodeId' | 'projectId'>,
): Promise<void> {
  const assets = await client.query<{ id: string }>(
    'SELECT DISTINCT asset_id AS id FROM mio_drama_shot_audio_clips WHERE shot_id=$1',
    [shot.id],
  );
  await syncDramaReferences(
    client,
    ownerId,
    shot.projectId,
    [
      {
        position: { kind: 'shot-audio', episodeId: shot.episodeId, id: shot.id },
        assetIds: assets.rows.map(({ id }) => id),
      },
    ],
    'audio',
    { ownerLocked: true },
  );
}

/** Domain acceptance only snapshots inputs. The original producers own every external call. */
export class ShotMediaStore {
  readonly storyboard: StoryboardStore;

  constructor(storyboard: StoryboardStore) {
    this.storyboard = storyboard;
  }

  createImages(
    ownerId: string,
    scope: ShotMediaScope,
    input: ShotImageGenerationInput,
    providers?: Pick<ProviderService, 'snapshotImage'>,
  ) {
    return this.createGeneration(ownerId, scope, input, 'shot_image', async (client, scene) => {
      const style = await this.storyboard.db.style(client, ownerId, scene.project.visualStyle);
      const targets = await planShotImages(client, scene.project, scene.shots, input, style);
      if (providers && targets.length > 0) {
        const snapshot = await providers.snapshotImage({ userId: ownerId }, input.modelRef);
        const count = 'shotId' in scope ? (targets[0]!.parameters.imageAssetIds?.length ?? 0) : 0;
        preflightBusinessImageRoute(snapshot, input.parameters, count);
      }
      return targets;
    });
  }

  createAudios(
    ownerId: string,
    scope: ShotMediaScope,
    input: ShotAudioGenerationInput,
    audio: DramaAudio | undefined,
  ) {
    return this.createGeneration(ownerId, scope, input, 'shot_audio', (client, scene) => {
      if (!audio) throw new DramaError(HTTP_STATUS.SERVICE_UNAVAILABLE, 'AUDIO_UNAVAILABLE');
      return planShotAudio(client, scene.project, scene.shots, input, audio);
    });
  }

  private createGeneration(
    ownerId: string,
    scope: ShotMediaScope,
    input: ShotImageGenerationInput | ShotAudioGenerationInput,
    action: 'shot_image' | 'shot_audio',
    plan: (
      client: PoolClient,
      scene: Awaited<ReturnType<typeof loadShotGenerationScope>>,
    ) => Promise<ShotMediaPlan['targets']>,
  ) {
    const { db } = this.storyboard;
    const resource = 'shotId' in scope ? `shot:${scope.shotId}` : `episode:${scope.episodeId}`;
    return db.write(ownerId, (client) =>
      db.replay(client, ownerId, `${action}:${resource}`, input.requestId, input, async () => {
        const scene = await loadShotGenerationScope(
          this.storyboard,
          client,
          ownerId,
          scope,
          input.baseRevision,
        );
        return this.insert(
          client,
          ownerId,
          scene.project.id,
          'shotId' in scope ? scope.shotId : scope.episodeId,
          input,
          action,
          {
            episodeId: scene.episodeId,
            setId: scene.setId,
            targets: await plan(client, scene),
          },
        );
      }),
    );
  }

  editImage(
    ownerId: string,
    shotId: string,
    input: ShotImageEditInput,
    providers?: Partial<SceneRouteProvider>,
  ) {
    const { db } = this.storyboard;
    return db.write(ownerId, (client) =>
      db.replay(
        client,
        ownerId,
        `shot_image_edit:shot:${shotId}`,
        input.requestId,
        candidateEditReplayInput(input),
        async () => {
          const { shot, project } = await this.storyboard.loadShot(client, ownerId, shotId);
          checkRevision(shot.revision, input.baseRevision);
          const source = (
            await client.query<{ assetId: string }>(
              `SELECT asset_id AS "assetId" FROM mio_drama_shot_candidates
           WHERE shot_id=$1 AND id=$2 AND media_type='image'`,
              [shot.id, input.candidateId],
            )
          ).rows[0];
          if (source === undefined)
            throw new DramaError(HTTP_STATUS.NOT_FOUND, 'CANDIDATE_NOT_FOUND');
          const history = {
            displayPrompt: null,
            context: shotHistoryContext(project.id, shot.id),
            sourceLabel: '镜头图片编辑',
            sourceSnapshot: { episodeId: shot.episodeId, shotNumber: shot.shotNumber },
          };
          if (input.mode === 'model') {
            if (input.routeTarget.kind === 'scene')
              await assertSceneRouteAvailable(providers, ownerId, input.routeTarget.sceneKey);
            return this.insert(client, ownerId, project.id, shotId, input, 'shot_image_edit', {
              episodeId: shot.episodeId,
              setId: shot.setId,
              targets: [
                {
                  kind: 'image',
                  shotId,
                  revision: shot.revision,
                  requestId: createId(),
                  parameters: {
                    ...input.parameters,
                    ...(input.operation === 'smart_upscale' || input.operation === 'outpaint'
                      ? {}
                      : { operation: 'edit' }),
                    prompt: input.instruction,
                    imageAssetId: source.assetId,
                  },
                  history,
                },
              ],
            });
          }
          const candidate = await this.storyboard.appendCandidate(client, ownerId, shot, {
            assetId: input.assetId,
            mediaType: 'image',
            source: 'edited',
            displayPrompt: null,
            taskId: null,
            outputIndex: null,
          });
          await registerAssetHistory(client, {
            ...history,
            ownerId,
            producerKind: 'drama_shot_edit',
            businessTaskId: candidate.id,
            outputIndex: 0,
            assetId: candidate.assetId,
            mediaType: 'image',
            completedAt: utcISOString(),
            outputKind: 'edit',
            transcript: null,
            width: null,
            height: null,
            durationSeconds: null,
          });
          await handoffAssetBootstrap(client, ownerId, [candidate.assetId]);
          await db.recordContentEdit(client, ownerId, shot.projectId);
          return { ...candidate, revision: await this.storyboard.touchShot(client, shot) };
        },
      ),
    );
  }

  removeAudio(ownerId: string, shotId: string, clipId: string, baseRevision: number) {
    return this.storyboard.db.write(ownerId, async (client) => {
      const { shot } = await this.storyboard.loadShot(client, ownerId, shotId);
      checkRevision(shot.revision, baseRevision);
      const deleted = await client.query(
        'DELETE FROM mio_drama_shot_audio_clips WHERE shot_id=$1 AND id=$2 RETURNING id',
        [shot.id, clipId],
      );
      if (!deleted.rowCount) throw new DramaError(HTTP_STATUS.NOT_FOUND, 'SHOT_AUDIO_NOT_FOUND');
      await syncShotAudio(client, ownerId, shot);
      await this.storyboard.db.recordContentEdit(client, ownerId, shot.projectId);
      return { id: clipId, deleted: true, revision: await this.storyboard.touchShot(client, shot) };
    });
  }

  private async insert(
    client: PoolClient,
    ownerId: string,
    projectId: string,
    itemId: string,
    input:
      | Pick<ShotImageGenerationInput, 'requestId' | 'baseRevision' | 'modelRef'>
      | Extract<ShotImageEditInput, { mode: 'model' }>,
    action: ShotMediaTaskRow['action'],
    plan: ShotMediaPlan,
  ) {
    const id = createId();
    const { modelRef, sceneKey } = dramaImageTaskRoute(input);
    await syncShotImageInputs(client, { id, ownerId, projectId, input: plan });
    const empty = plan.targets.length === 0;
    const { rows } = await client.query<ShotMediaTaskRow>(
      `INSERT INTO mio_drama_tasks(id,owner_id,project_id,request_id,base_revision,action,item_id,model_ref,scene_key,
        template_version,snapshot,credential_snapshot,input,state,output)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'{}','{}',$11,$12,$13) RETURNING ${taskColumns}`,
      [
        id,
        ownerId,
        projectId,
        input.requestId,
        input.baseRevision,
        action,
        itemId,
        modelRef,
        sceneKey,
        `drama.${action}@v1`,
        JSON.stringify(plan),
        empty ? 'succeeded' : 'pending',
        empty ? '[]' : null,
      ],
    );
    return taskView(rows[0]!);
  }
}
