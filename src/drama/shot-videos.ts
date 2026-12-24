import type { PoolClient } from 'pg';
import { HTTP_STATUS } from '@mio/foundation/http-status';
import { createId } from '@mio/foundation/identifiers';
import { aggregateMedia } from './media-dispatch.ts';
import type { ExpectedReferenceMedia } from '../asset-library/references.ts';
import { loadProjectMedia } from '../asset-library/project-files.ts';
import type {
  VideoBusinessCreateRequest,
  VideoBusinessPreflight,
} from '../generations/video/business.ts';
import { DramaError } from './contracts.ts';
import { syncDramaReferences } from './references.ts';
import type { DramaReference } from './references.ts';
import type { ShotMediaScope, VoiceReferenceAssetLookup } from './shot-media-contracts.ts';
import { loadShotGenerationScope } from './shot-media-plan.ts';
import type {
  DramaVideos,
  ShotVideoEditInput,
  ShotVideoGenerationInput,
  ShotVideoPlan,
  ShotVideoResult,
  ShotVideoTarget,
  ShotVideoTaskRow,
} from './shot-video-contracts.ts';
import { planShotVideoEdit } from './shot-video-edit.ts';
import { planShotVideos } from './shot-video-plan.ts';
import { currentMediaShot } from './storyboard-references.ts';
import type { StoryboardStore } from './storyboard-store.ts';
import { taskColumns, taskView } from './tasks.ts';

type TaskReceipt = ReturnType<typeof taskView>;
type TaskPositions = Pick<ShotVideoTaskRow, 'id' | 'ownerId' | 'projectId' | 'input'>;

function videoAssetInputs(request: VideoBusinessCreateRequest): ExpectedReferenceMedia[] {
  const { firstFrame, lastFrame, references, subjects } = request.parameters;
  const frames = [firstFrame, lastFrame].flatMap((item) =>
    item === undefined ? [] : [{ assetId: item.assetId, mediaType: 'image' as const }],
  );
  const assets = (references ?? []).flatMap((item) =>
    'assetId' in item ? [{ assetId: item.assetId, mediaType: item.mediaType ?? 'image' }] : [],
  );
  const roles = (subjects ?? []).flatMap(({ images }) =>
    images.map(({ assetId }) => ({ assetId, mediaType: 'image' as const })),
  );
  return [...frames, ...assets, ...roles];
}

function position(task: TaskPositions, shotId: string): DramaReference['position'] {
  return {
    kind: 'shot-candidate',
    id: `${shotId}/task/${task.id}`,
    episodeId: task.input.episodeId,
  };
}

async function holdVideoInputs(client: PoolClient, task: TaskPositions): Promise<void> {
  const expected: ExpectedReferenceMedia[] = [];
  const holders: DramaReference[] = [];
  for (const target of task.input.targets) {
    if (target.request === null) continue;
    const assets = videoAssetInputs(target.request);
    if (assets.length === 0) continue;
    expected.push(...assets);
    holders.push({
      position: position(task, target.shotId),
      assetIds: assets.map(({ assetId }) => assetId),
    });
  }
  if (holders.length)
    await syncDramaReferences(client, task.ownerId, task.projectId, holders, expected);
}

export async function releaseShotVideoInputs(
  client: PoolClient,
  task: TaskPositions,
  target: ShotVideoTarget,
): Promise<void> {
  if (target.request === null || videoAssetInputs(target.request).length === 0) return;
  await syncDramaReferences(
    client,
    task.ownerId,
    task.projectId,
    [{ position: position(task, target.shotId), assetIds: [] }],
    undefined,
    { ownerLocked: true },
  );
}

/** Acceptance uses a short local snapshot, remote material observation, and a guarded short commit. */
export class ShotVideoStore {
  readonly storyboard: StoryboardStore;

  constructor(storyboard: StoryboardStore) {
    this.storyboard = storyboard;
  }

  async create(
    ownerId: string,
    scope: ShotMediaScope,
    input: ShotVideoGenerationInput | ShotVideoEditInput,
    videos: DramaVideos,
    resolveVoiceAssets?: VoiceReferenceAssetLookup,
  ) {
    const { db } = this.storyboard;
    const actor = { userId: ownerId };
    const batch = 'episodeId' in scope;
    const id = batch ? scope.episodeId : scope.shotId;
    const replayScope = `shot_video:${batch ? 'episode' : 'shot'}:${id}`;
    const local = await db.write(ownerId, async (client) => {
      const previous = await db.replayed<TaskReceipt>(
        client,
        ownerId,
        replayScope,
        input.requestId,
        input,
      );
      if (previous !== undefined) return { previous };
      const scene = await loadShotGenerationScope(
        this.storyboard,
        client,
        ownerId,
        scope,
        input.baseRevision,
      );
      if ('mode' in input) {
        const shot = scene.shots[0]!;
        const assetId = await this.storyboard.videoCandidateAsset(
          client,
          ownerId,
          shot.id,
          input.candidateId,
        );
        const [asset] = await loadProjectMedia(
          client,
          ownerId,
          { type: 'drama_project', id: scene.project.id },
          [assetId],
        );
        const { edit, request } = await planShotVideoEdit(ownerId, shot, input, asset!, videos);
        return {
          scene,
          edit,
          planned: {
            targets: [
              { shotId: shot.id, revision: shot.revision, request },
            ] satisfies ShotVideoTarget[],
            results: [
              {
                shotId: shot.id,
                jobId: null,
                candidateIds: [],
                status: 'pending',
                errorCode: null,
                errorMessage: null,
              },
            ] satisfies ShotVideoResult[],
          },
        };
      }
      const route = await videos.admissionForBusiness(
        actor,
        input.modelRef,
        input.expectedCapabilitiesVersion,
        input.parameters.mode,
      );
      const selected = scene.shots.filter(
        (shot) => !input.onlyWithoutFinalVideo || shot.finalVideoCandidateId === null,
      );
      const style = await db.style(client, ownerId, scene.project.visualStyle);
      const finishPlan = await planShotVideos(
        client,
        scene.project,
        selected,
        input,
        style,
        route,
        batch,
        resolveVoiceAssets,
      );
      return { scene, finishPlan };
    });
    if ('previous' in local) return local.previous;
    const { scene, edit } = local;
    const planned = local.finishPlan ? await local.finishPlan(db.pool) : local.planned;
    const requests = planned.targets.flatMap(({ request }) => (request === null ? [] : [request]));
    let preflight: VideoBusinessPreflight | null = null;
    try {
      if (requests.length > 0) {
        preflight = await videos.preflightForBusiness(actor, requests);
        if (preflight.materials.some(({ assetType }) => assetType !== 'image'))
          throw new DramaError(HTTP_STATUS.CONFLICT, 'MATERIAL_NOT_ACTIVE');
      }
    } catch (error) {
      const previous = await db.replayed<TaskReceipt>(
        db.pool,
        ownerId,
        replayScope,
        input.requestId,
        input,
      );
      if (previous !== undefined) return previous;
      throw error;
    }
    return db.write(ownerId, (client) =>
      db.replay(client, ownerId, replayScope, input.requestId, input, async () => {
        const plan: ShotVideoPlan = {
          episodeId: scene.episodeId,
          setId: scene.setId,
          targets: planned.targets,
          preflight,
          ...(edit === undefined ? {} : { edit }),
        };
        await this.checkCurrent(client, ownerId, scene.project.id, plan, scope, input.baseRevision);
        // Only samples used by this plan need to survive the external preflight.
        if ('verifySamples' in planned) await planned.verifySamples?.(client);
        const taskId = createId();
        await holdVideoInputs(client, {
          id: taskId,
          ownerId,
          projectId: scene.project.id,
          input: plan,
        });
        if (preflight !== null) await videos.reserveForBusiness(client, actor, requests, preflight);
        return this.insert(
          client,
          taskId,
          ownerId,
          scene.project.id,
          id,
          input,
          plan,
          planned.results,
        );
      }),
    );
  }

  private async checkCurrent(
    client: PoolClient,
    ownerId: string,
    projectId: string,
    plan: ShotVideoPlan,
    scope: ShotMediaScope,
    revision: number,
  ): Promise<void> {
    if ('shotId' in scope) {
      const current = await currentMediaShot(client, {
        ownerId,
        projectId,
        setId: plan.setId,
        shotId: scope.shotId,
        expectedRevision: revision,
      });
      if (current === null) throw new DramaError(HTTP_STATUS.CONFLICT, 'REVISION_CONFLICT');
      return;
    }
    const current = (
      await client.query<{ id: string; revision: number; active: boolean }>(
        `SELECT v.id,v.revision,(p.status='active') AS active FROM mio_drama_storyboard_sets v
       JOIN mio_drama_projects p ON p.id=v.project_id WHERE v.owner_id=$1 AND v.episode_id=$2 AND v.is_current`,
        [ownerId, plan.episodeId],
      )
    ).rows[0];
    if (current?.active === false) throw new DramaError(HTTP_STATUS.CONFLICT, 'PROJECT_ARCHIVED');
    if (current?.id !== plan.setId || current.revision !== revision)
      throw new DramaError(HTTP_STATUS.CONFLICT, 'REVISION_CONFLICT');
  }

  private async insert(
    client: PoolClient,
    id: string,
    ownerId: string,
    projectId: string,
    itemId: string,
    input: ShotVideoGenerationInput | ShotVideoEditInput,
    plan: ShotVideoPlan,
    results: readonly ShotVideoResult[],
  ) {
    const outcome = aggregateMedia(results);
    const { rows } = await client.query<ShotVideoTaskRow>(
      `INSERT INTO mio_drama_tasks(id,owner_id,project_id,request_id,base_revision,action,item_id,model_ref,scene_key,
        template_version,snapshot,credential_snapshot,input,state,output,error_code,error_message)
       VALUES($1,$2,$3,$4,$5,'shot_video',$6,$7,$8,'drama.shot_video@v1','{}','{}',$9,$10,$11,$12,$13) RETURNING ${taskColumns}`,
      [
        id,
        ownerId,
        projectId,
        input.requestId,
        input.baseRevision,
        itemId,
        'modelRef' in input ? input.modelRef : null,
        'modelRef' in input ? null : plan.targets[0]!.request!.sceneKey,
        JSON.stringify(plan),
        outcome.status,
        JSON.stringify(results),
        outcome.errorCode,
        outcome.errorMessage,
      ],
    );
    return taskView(rows[0]!);
  }
}
