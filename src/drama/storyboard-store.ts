import type { PoolClient } from 'pg';
import { createId } from '@mio/foundation/identifiers';
import { HTTP_STATUS } from '@mio/foundation/http-status';
import type { MediaType } from '../asset-library/contracts.ts';
import { DramaError } from './contracts.ts';
import type { EpisodeRow } from './contracts.ts';
import { publicDialogues, retainDialogueAudio } from './storyboard-contracts.ts';
import type { DramaDatabase } from './database.ts';
import type {
  ShotAudioClipRow,
  ShotCandidate,
  ShotContext,
  ShotFields,
  ShotRow,
  StoryboardSetRow,
} from './storyboard-contracts.ts';
import {
  insertShotRows,
  insertStoryboardSets,
  shotSelect,
  storyboardSetColumns,
  touchStoryboardSet,
  writeShotFields,
} from './storyboard-persistence.ts';
import type { ShotIdentity } from './storyboard-references.ts';
import type { ExistingShotParameters, StoryboardTaskChange } from './storyboard-task-contracts.ts';
import { syncCreationForm } from './storyboard-references.ts';
import { syncDramaReferences } from './references.ts';

type ShotCandidateDraft = Omit<ShotCandidate, 'id' | 'shotId' | 'createdAt' | 'generation'> & {
  readonly generation?: ShotCandidate['generation'];
};

export const shotCandidateColumns = `id,shot_id AS "shotId",asset_id AS "assetId",
  media_type AS "mediaType",source,display_prompt AS "displayPrompt",task_id AS "taskId",output_index AS "outputIndex",
  to_char(created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "createdAt",
  generation_snapshot AS generation`;
export const shotAudioColumns = `clip.id,clip.shot_id AS "shotId",clip.asset_id AS "assetId",
  clip.task_id AS "taskId",clip.output_index AS "outputIndex",clip.dialogue_index AS "dialogueIndex",
  clip.voice_ref AS "voiceRef",clip.transcript,clip.duration_ms AS "durationMs",clip.speed,
  clip.dialogue_speed AS "dialogueSpeed"`;

type Query = Pick<PoolClient, 'query'>;

export class StoryboardStore {
  readonly db: DramaDatabase;

  constructor(db: DramaDatabase) {
    this.db = db;
  }

  async current(client: Query, episodeId: string): Promise<StoryboardSetRow | null> {
    return (
      (
        await client.query<StoryboardSetRow>(
          `SELECT ${storyboardSetColumns} FROM mio_drama_storyboard_sets WHERE episode_id=$1 AND is_current`,
          [episodeId],
        )
      ).rows[0] ?? null
    );
  }

  async listShots(client: Query, setId: string): Promise<ShotRow[]> {
    return (
      await client.query<ShotRow>(`${shotSelect} WHERE s.set_id=$1 ORDER BY s.sort_order`, [setId])
    ).rows;
  }

  async taskSnapshot(
    client: PoolClient,
    ownerId: string,
    episodeId: string,
    options?: { readonly readOnly?: boolean; readonly includeShots?: boolean },
  ) {
    const episode = await this.db.findEpisode(client, ownerId, episodeId, !options?.readOnly);
    if (episode === undefined) return null;
    const project = await this.db.project(client, ownerId, episode.projectId);
    const current = await this.current(client, episode.id);
    return {
      episode,
      project,
      current:
        current === null
          ? null
          : {
              ...current,
              shots:
                options?.includeShots === false ? [] : await this.listShots(client, current.id),
            },
    };
  }

  async generationParameters(client: PoolClient, setId: string) {
    const { rows } = await client.query<ExistingShotParameters>(
      `SELECT shot_number AS "shotNumber",description,framing,camera_motion AS "cameraMotion",
        angle,composition,duration_seconds AS "durationSeconds"
        FROM mio_drama_shots WHERE set_id=$1 ORDER BY sort_order`,
      [setId],
    );
    return rows;
  }

  async findShot(client: Query, ownerId: string, id: string): Promise<ShotRow> {
    const shot = (
      await client.query<ShotRow>(`${shotSelect} WHERE s.owner_id=$1 AND s.id=$2`, [ownerId, id])
    ).rows[0];
    if (shot === undefined) throw new DramaError(HTTP_STATUS.NOT_FOUND, 'SHOT_NOT_FOUND');
    return shot;
  }

  async videoCandidateAsset(client: Query, ownerId: string, shotId: string, candidateId: string) {
    const source = (
      await client.query<{ assetId: string }>(
        `SELECT asset_id AS "assetId" FROM mio_drama_shot_candidates
         WHERE owner_id=$1 AND shot_id=$2 AND id=$3 AND media_type='video'`,
        [ownerId, shotId, candidateId],
      )
    ).rows[0];
    if (source === undefined) throw new DramaError(HTTP_STATUS.NOT_FOUND, 'CANDIDATE_NOT_FOUND');
    return source.assetId;
  }

  async loadShot(client: PoolClient, ownerId: string, id: string): Promise<ShotContext> {
    const shot = await this.findShot(client, ownerId, id);
    const episode = (await this.db.findEpisode(client, ownerId, shot.episodeId, true))!;
    const project = await this.db.project(client, ownerId, shot.projectId, true);
    const set = await this.current(client, episode.id);
    if (set?.id !== shot.setId)
      throw new DramaError(HTTP_STATUS.CONFLICT, 'STORYBOARD_NOT_CURRENT');
    return { project, episode, set, shot };
  }

  async get(ownerId: string, episodeId: string) {
    return this.db.read(async (client) => {
      const episode = await this.db.findEpisode(client, ownerId, episodeId);
      if (episode === undefined) throw new DramaError(HTTP_STATUS.NOT_FOUND, 'EPISODE_NOT_FOUND');
      const set = await this.current(client, episode.id);
      return {
        set,
        shots:
          set === null ? [] : await this.shotViews(client, await this.listShots(client, set.id)),
      };
    });
  }

  versions(ownerId: string, episodeId: string) {
    return this.db.read(async (client) => {
      if ((await this.db.findEpisode(client, ownerId, episodeId)) === undefined)
        throw new DramaError(HTTP_STATUS.NOT_FOUND, 'EPISODE_NOT_FOUND');
      return {
        items: (
          await client.query<StoryboardSetRow>(
            `SELECT ${storyboardSetColumns} FROM mio_drama_storyboard_sets
            WHERE owner_id=$1 AND episode_id=$2 ORDER BY version DESC`,
            [ownerId, episodeId],
          )
        ).rows,
      };
    });
  }

  async findVersion(client: Query, ownerId: string, episodeId: string, setId: string) {
    const set = (
      await client.query<StoryboardSetRow>(
        `SELECT ${storyboardSetColumns} FROM mio_drama_storyboard_sets
        WHERE owner_id=$1 AND episode_id=$2 AND id=$3`,
        [ownerId, episodeId, setId],
      )
    ).rows[0];
    if (set === undefined)
      throw new DramaError(HTTP_STATUS.NOT_FOUND, 'STORYBOARD_VERSION_NOT_FOUND');
    return set;
  }

  version(ownerId: string, episodeId: string, setId: string) {
    return this.db.read(async (client) => {
      const set = await this.findVersion(client, ownerId, episodeId, setId);
      return { set, shots: await this.shotViews(client, await this.listShots(client, set.id)) };
    });
  }

  async shotsWithFinalAssets(client: Query, shots: readonly ShotRow[]) {
    if (shots.length === 0) return [];
    const finals = shots.flatMap(({ finalImageCandidateId, finalVideoCandidateId }) =>
      [finalImageCandidateId, finalVideoCandidateId].filter((id) => id !== null),
    );
    const candidates = (
      await client.query<Pick<ShotCandidate, 'id' | 'assetId'>>(
        `SELECT id,asset_id AS "assetId" FROM mio_drama_shot_candidates WHERE id=ANY($1::uuid[])`,
        [finals],
      )
    ).rows;
    const assets = new Map(candidates.map(({ id, assetId }) => [id, assetId]));
    return shots.map((shot) => ({
      ...shot,
      finalImageAssetId: assets.get(shot.finalImageCandidateId ?? '') ?? null,
      finalVideoAssetId: assets.get(shot.finalVideoCandidateId ?? '') ?? null,
    }));
  }

  async shotViews(client: Query, shots: readonly ShotRow[]) {
    if (shots.length === 0) return [];
    const finals = await this.shotsWithFinalAssets(client, shots);
    const clips = (
      await client.query<ShotAudioClipRow>(
        `SELECT ${shotAudioColumns} FROM mio_drama_shot_audio_clips clip
        LEFT JOIN mio_drama_tasks t ON t.id=clip.task_id AND t.owner_id=clip.owner_id
        WHERE clip.shot_id=ANY($1::uuid[])
        ORDER BY clip.shot_id,clip.dialogue_index,t.created_at DESC NULLS LAST,clip.id DESC`,
        [shots.map(({ id }) => id)],
      )
    ).rows;
    const audio = Map.groupBy(clips, (clip) => clip.shotId);
    return finals.map((shot) => ({
      ...shot,
      dialogues: publicDialogues(shot.dialogues),
      audioClips: audio.get(shot.id) ?? [],
    }));
  }

  async createVersion(
    client: PoolClient,
    ownerId: string,
    episode: EpisodeRow,
    current: Pick<StoryboardSetRow, 'id' | 'revision'> | null,
    shots: readonly (Omit<ShotFields, 'creationForm'> &
      Partial<Pick<ShotFields, 'creationForm'> & Pick<ShotRow, 'sourceRow'>>)[],
    sourceId: string | null = null,
  ): Promise<StoryboardSetRow> {
    const last = (
      await client.query<{ version: number }>(
        'SELECT version FROM mio_drama_storyboard_sets WHERE episode_id=$1 ORDER BY version DESC LIMIT 1',
        [episode.id],
      )
    ).rows[0];
    if (current !== null)
      await client.query('UPDATE mio_drama_storyboard_sets SET is_current=false WHERE id=$1', [
        current.id,
      ]);
    const set = (
      await insertStoryboardSets(client, ownerId, episode.projectId, [
        {
          id: createId(),
          episodeId: episode.id,
          sourceId,
          version: (last?.version ?? 0) + 1,
          revision: (current?.revision ?? 0) + 1,
        },
      ])
    )[0]!;
    const rows = shots.map((fields, sortOrder) => ({
      ...fields,
      id: createId(),
      setId: set.id,
      sortOrder,
    }));
    await insertShotRows(client, ownerId, episode.projectId, rows);
    for (const row of rows)
      if (row.creationForm !== undefined)
        await syncCreationForm(
          client,
          ownerId,
          {
            id: row.id,
            projectId: episode.projectId,
            episodeId: episode.id,
            setId: set.id,
            revision: 1,
          },
          row.creationForm,
        );
    await client.query(
      `UPDATE mio_drama_episodes
      SET status=CASE WHEN status IN ('editing','edited') THEN status ELSE 'storyboarded' END,
        revision=revision+1 WHERE id=$1`,
      [episode.id],
    );
    return set;
  }

  async applyTaskChanges(
    client: PoolClient,
    ownerId: string,
    episode: EpisodeRow,
    current: Pick<StoryboardSetRow, 'id' | 'revision'> & { readonly shots: readonly ShotRow[] },
    changes: readonly StoryboardTaskChange[],
  ): Promise<StoryboardSetRow> {
    const byId = new Map(current.shots.map((shot) => [shot.id, shot]));
    const edits = changes.map(({ shotId, changes, sourceRow }) => {
      const shot = byId.get(shotId);
      if (shot === undefined || shot.episodeId !== episode.id)
        throw new DramaError(HTTP_STATUS.NOT_FOUND, 'SHOT_NOT_FOUND');
      return {
        ...shot,
        ...changes,
        dialogues:
          changes.dialogues === undefined
            ? shot.dialogues
            : retainDialogueAudio(shot.dialogues, changes.dialogues),
        sourceRow: shot.sourceRow ?? sourceRow ?? null,
      };
    });
    await writeShotFields(client, ownerId, episode.projectId, edits);
    return touchStoryboardSet(client, current.id);
  }

  async touchShot(client: PoolClient, shot: ShotIdentity): Promise<number> {
    const row = (
      await client.query<{ revision: number }>(
        'UPDATE mio_drama_shots SET revision=revision+1 WHERE id=$1 RETURNING revision',
        [shot.id],
      )
    ).rows[0]!;
    await touchStoryboardSet(client, shot.setId);
    return row.revision;
  }

  async appendCandidate(
    client: PoolClient,
    ownerId: string,
    shot: ShotIdentity,
    input: ShotCandidateDraft,
  ): Promise<ShotCandidate> {
    return (await this.appendCandidates(client, ownerId, shot, [input]))[0]!;
  }

  async appendCandidates(
    client: PoolClient,
    ownerId: string,
    shot: ShotIdentity,
    inputs: readonly ShotCandidateDraft[],
  ): Promise<ShotCandidate[]> {
    if (inputs.length === 0) return [];
    const drafts = inputs.map((input) => ({ ...input, id: createId() }));
    const saved = (
      await client.query<ShotCandidate>(
        `INSERT INTO mio_drama_shot_candidates(id,owner_id,project_id,shot_id,asset_id,media_type,
          source,display_prompt,task_id,output_index,generation_snapshot)
        SELECT id,$1,$2,$3,"assetId","mediaType",source,"displayPrompt","taskId","outputIndex",generation
        FROM jsonb_to_recordset($4::jsonb) AS c(id uuid,"assetId" uuid,"mediaType" text,source text,
          "displayPrompt" text,"taskId" uuid,"outputIndex" integer,generation jsonb)
        RETURNING ${shotCandidateColumns}`,
        [ownerId, shot.projectId, shot.id, JSON.stringify(drafts)],
      )
    ).rows;
    await this.syncCandidates(client, ownerId, shot);
    const byId = new Map(saved.map((row) => [row.id, row]));
    return drafts.map(({ id }) => byId.get(id)!);
  }

  async syncCandidates(client: PoolClient, ownerId: string, shot: ShotIdentity): Promise<void> {
    // Distinct pairs preserve media checks even if an upload claims a different type for a held ID.
    const { rows: assets } = await client.query<{ assetId: string; mediaType: MediaType }>(
      `SELECT asset_id AS "assetId",media_type AS "mediaType" FROM mio_drama_shot_candidates WHERE shot_id=$1
       UNION SELECT (ref->>'assetId')::uuid,COALESCE(ref->>'mediaType','image')
         FROM mio_drama_shot_candidates c
         CROSS JOIN LATERAL jsonb_array_elements(c.generation_snapshot->'references') ref
         WHERE c.shot_id=$1 AND ref ? 'assetId'`,
      [shot.id],
    );
    await syncDramaReferences(
      client,
      ownerId,
      shot.projectId,
      [
        {
          position: { kind: 'shot-candidate', id: shot.id, episodeId: shot.episodeId },
          assetIds: [...new Set(assets.map(({ assetId }) => assetId))],
        },
      ],
      assets,
      { ownerLocked: true },
    );
  }
}
