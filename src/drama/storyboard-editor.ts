import { isDeepStrictEqual } from 'node:util';
import type { PoolClient } from 'pg';
import { HTTP_STATUS } from '@mio/foundation/http-status';
import { createId } from '@mio/foundation/identifiers';
import { handoffAssetBootstrap } from '../asset-library/references.ts';
import { verifyDramaImportFile } from '../asset-library/project-files.ts';
import type { AssetLibraryService } from '../asset-library/service.ts';
import { DramaError } from './contracts.ts';
import { checkRevision } from './database.ts';
import { IMPORT_MAX_BYTES, parseStoryboardWorkbook, workbookShotFields } from './imports/index.ts';
import { saveScriptSource } from './script-sources.ts';
import type { StoryboardStore } from './storyboard-store.ts';
import { shotCandidateColumns } from './storyboard-store.ts';
import {
  checkSetRevision,
  insertShotRows,
  rewriteShotOrder,
  storyboardSetColumns,
  touchStoryboardSet,
  writeShotFields,
} from './storyboard-persistence.ts';
import {
  releaseShotReferences,
  resolveShotSubjects,
  syncCreationForm,
} from './storyboard-references.ts';
import { copiedShotMedia, insertCopiedShotMedia, syncCopiedShotMedia } from './storyboard-copy.ts';
import { publicDialogues, retainDialogueAudio, shotDirectorMeta } from './storyboard-contracts.ts';
import type {
  ShotCandidateInput,
  ShotCandidate,
  ShotCreateInput,
  ShotFields,
  ShotFinalInput,
  ShotPatchInput,
  ShotRevisionInput,
  ShotRow,
  StoryboardImportInput,
  StoryboardOrderInput,
  StoryboardRestoreInput,
  StoryboardSetRow,
} from './storyboard-contracts.ts';

type ReadImport = AssetLibraryService['readDramaImport'];

export class StoryboardEditor {
  private readonly store: StoryboardStore;

  constructor(store: StoryboardStore) {
    this.store = store;
  }

  private async checkDialogueVoices(
    ownerId: string,
    dialogues: ShotFields['dialogues'],
    previous: ShotFields['dialogues'] = [],
  ) {
    // Lines have no persistent ID. Match prior bindings once per speaker so a
    // deletion or a text edit retains them, but a copy or reassignment is new.
    const key = (line: ShotFields['dialogues'][number]) =>
      JSON.stringify([line.subjectId ?? null, line.speaker, line.voiceRef]);
    const retained = new Map<string, number>();
    for (const line of previous)
      if (line.voiceRef) retained.set(key(line), (retained.get(key(line)) ?? 0) + 1);
    const voices = new Map<string, boolean>();
    for (const line of dialogues) {
      if (!line.voiceRef) continue;
      const binding = key(line);
      const remaining = retained.get(binding) ?? 0;
      if (remaining) retained.set(binding, remaining - 1);
      voices.set(line.voiceRef, remaining > 0 && voices.get(line.voiceRef) !== false);
    }
    for (const [voice, unchanged] of voices)
      await this.store.db.checkVoice(ownerId, voice, unchanged ? 'retain-official' : undefined);
  }

  create(ownerId: string, episodeId: string, input: ShotCreateInput) {
    const { db } = this.store;
    return db.write(ownerId, (client) =>
      db.replay(client, ownerId, `shots:${episodeId}`, input.requestId, input, async () => {
        const episode = await db.episode(client, ownerId, episodeId);
        const current = await this.store.current(client, episode.id);
        checkSetRevision(current, input.baseRevision);
        const fields = await resolveShotSubjects(client, ownerId, episode.projectId, input.fields);
        await this.checkDialogueVoices(ownerId, fields.dialogues);
        await db.recordContentEdit(client, ownerId, episode.projectId);
        if (current === null) {
          const set = await this.store.createVersion(client, ownerId, episode, current, [fields]);
          return { ...(await this.store.listShots(client, set.id))[0]!, setRevision: set.revision };
        }
        const next = (
          await client.query<{ position: number }>(
            'SELECT COALESCE(max(sort_order)+1,0) AS position FROM mio_drama_shots WHERE set_id=$1',
            [current.id],
          )
        ).rows[0]!.position;
        const id = createId();
        await insertShotRows(client, ownerId, episode.projectId, [
          {
            ...fields,
            id,
            setId: current.id,
            sortOrder: next,
          },
        ]);
        const shot = await this.store.findShot(client, ownerId, id);
        await syncCreationForm(client, ownerId, shot, fields.creationForm);
        const set = await touchStoryboardSet(client, current.id);
        return { ...shot, setRevision: set.revision };
      }),
    );
  }

  patch(ownerId: string, shotId: string, input: ShotPatchInput) {
    const { db } = this.store;
    return db.write(ownerId, (client) =>
      db.replay(client, ownerId, `shot-patch:${shotId}`, input.requestId, input, async () => {
        const { set, shot } = await this.store.loadShot(client, ownerId, shotId);
        checkRevision(shot.revision, input.baseRevision);
        const fields = await resolveShotSubjects(client, ownerId, shot.projectId, {
          ...shot,
          ...input.fields,
          ...(input.fields.creationForm === undefined
            ? {}
            : {
                creationForm: { ...shot.creationForm, ...input.fields.creationForm },
              }),
        });
        if (input.fields.dialogues !== undefined)
          await this.checkDialogueVoices(ownerId, input.fields.dialogues, shot.dialogues);
        const updated = {
          ...shot,
          ...fields,
          dialogues:
            input.fields.dialogues === undefined
              ? fields.dialogues
              : retainDialogueAudio(shot.dialogues, fields.dialogues),
        };
        const dialogues = publicDialogues(updated.dialogues);
        if (isDeepStrictEqual(updated, shot))
          return { ...shot, dialogues, setRevision: set.revision };
        const saved = await writeShotFields(client, ownerId, shot.projectId, [updated]);
        const revision = saved[0]!.revision;
        if (input.fields.creationForm !== undefined)
          await syncCreationForm(client, ownerId, shot, fields.creationForm);
        const updatedSet = await touchStoryboardSet(client, shot.setId);
        await db.recordContentEdit(client, ownerId, shot.projectId);
        return { ...updated, dialogues, revision, setRevision: updatedSet.revision };
      }),
    );
  }

  remove(ownerId: string, shotId: string, baseRevision: number) {
    return this.store.db.write(ownerId, async (client) => {
      const { shot } = await this.store.loadShot(client, ownerId, shotId);
      checkRevision(shot.revision, baseRevision);
      await releaseShotReferences(client, ownerId, shot);
      await client.query('DELETE FROM mio_drama_shots WHERE id=$1 AND owner_id=$2', [
        shot.id,
        ownerId,
      ]);
      const ids = await orderedShotIds(client, shot.setId);
      await rewriteShotOrder(client, shot.setId, ids);
      const set = await touchStoryboardSet(client, shot.setId);
      await this.store.db.recordContentEdit(client, ownerId, shot.projectId);
      return { id: shot.id, deleted: true, setRevision: set.revision };
    });
  }

  copy(ownerId: string, shotId: string, input: ShotRevisionInput) {
    const { db } = this.store;
    return db.write(ownerId, (client) =>
      db.replay(client, ownerId, `shot-copy:${shotId}`, input.requestId, input, async () => {
        const { shot } = await this.store.loadShot(client, ownerId, shotId);
        checkRevision(shot.revision, input.baseRevision);
        await this.checkDialogueVoices(ownerId, shot.dialogues);
        const positions = (
          await client.query<{ id: string; number: number }>(
            'SELECT id,shot_number AS number FROM mio_drama_shots WHERE set_id=$1 ORDER BY sort_order',
            [shot.setId],
          )
        ).rows;
        const used = new Set(positions.map(({ number }) => number));
        let shotNumber = shot.shotNumber;
        do {
          shotNumber = shotNumber === 2_147_483_647 ? 1 : shotNumber + 1;
        } while (used.has(shotNumber));
        const id = createId();
        const media = await copiedShotMedia(client, [shot], new Map([[shot.id, id]]));
        await insertShotRows(client, ownerId, shot.projectId, [
          {
            ...shot,
            id,
            sourceRow: null,
            shotNumber,
            sortOrder: positions.length,
            finalImageCandidateId: media.candidateIds.get(shot.finalImageCandidateId ?? '') ?? null,
            finalVideoCandidateId: media.candidateIds.get(shot.finalVideoCandidateId ?? '') ?? null,
          },
        ]);
        const result = await this.store.findShot(client, ownerId, id);
        await insertCopiedShotMedia(client, ownerId, shot.projectId, media);
        await syncCreationForm(client, ownerId, result, result.creationForm);
        await syncCopiedShotMedia(client, ownerId, result, media);
        const ids = positions.map((position) => position.id);
        ids.splice(shot.sortOrder + 1, 0, id);
        await rewriteShotOrder(client, shot.setId, ids);
        const set = await touchStoryboardSet(client, shot.setId);
        await db.recordContentEdit(client, ownerId, shot.projectId);
        return {
          ...result,
          dialogues: publicDialogues(result.dialogues),
          sortOrder: shot.sortOrder + 1,
          setRevision: set.revision,
        };
      }),
    );
  }

  order(ownerId: string, episodeId: string, input: StoryboardOrderInput) {
    const { db } = this.store;
    return db.write(ownerId, (client) =>
      db.replay(
        client,
        ownerId,
        `storyboard-order:${episodeId}`,
        input.requestId,
        input,
        async () => {
          await db.episode(client, ownerId, episodeId);
          const current = await this.store.current(client, episodeId);
          checkSetRevision(current, input.baseRevision);
          const ids = new Set(await orderedShotIds(client, current!.id));
          if (input.shotIds.length !== ids.size || input.shotIds.some((id) => !ids.has(id)))
            throw new DramaError(HTTP_STATUS.CONFLICT, 'STORYBOARD_ORDER_CONFLICT');
          await rewriteShotOrder(client, current!.id, input.shotIds);
          await db.recordContentEdit(client, ownerId, current!.projectId);
          return {
            set: await touchStoryboardSet(client, current!.id),
            shots: await this.store.shotViews(
              client,
              await this.store.listShots(client, current!.id),
            ),
          };
        },
      ),
    );
  }

  restore(ownerId: string, episodeId: string, setId: string, input: StoryboardRestoreInput) {
    const { db } = this.store;
    return db.write(ownerId, (client) =>
      db.replay(
        client,
        ownerId,
        `storyboard-restore:${episodeId}:${setId}`,
        input.requestId,
        input,
        async () => {
          await db.episode(client, ownerId, episodeId);
          const current = await this.store.current(client, episodeId);
          checkSetRevision(current, input.baseSetRevision);
          const target = await this.store.findVersion(client, ownerId, episodeId, setId);
          if (target.isCurrent) return target;
          await db.recordContentEdit(client, ownerId, target.projectId);
          await client.query('UPDATE mio_drama_storyboard_sets SET is_current=false WHERE id=$1', [
            current!.id,
          ]);
          const set = (
            await client.query<StoryboardSetRow>(
              `UPDATE mio_drama_storyboard_sets SET is_current=true,revision=$2 WHERE id=$1
            RETURNING ${storyboardSetColumns}`,
              [setId, current!.revision + 1],
            )
          ).rows[0]!;
          await client.query('UPDATE mio_drama_shots SET revision=revision+1 WHERE set_id=$1', [
            setId,
          ]);
          return set;
        },
      ),
    );
  }

  async import(ownerId: string, episodeId: string, input: StoryboardImportInput, read: ReadImport) {
    const { db } = this.store;
    const scope = `storyboard-import:${episodeId}`;
    const preflight = await db.write(ownerId, async (client) => {
      const prior = await db.replayed<{
        set: StoryboardSetRow;
        source: Awaited<ReturnType<typeof saveScriptSource>>;
      }>(client, ownerId, scope, input.requestId, input);
      if (prior !== undefined) return { prior };
      const episode = await db.episode(client, ownerId, episodeId);
      checkSetRevision(await this.store.current(client, episode.id), input.baseSetRevision);
      return { projectId: episode.projectId };
    });
    if (preflight.prior !== undefined) return preflight.prior;
    const file = await read(
      ownerId,
      preflight.projectId,
      input.assetId,
      'xlsx_import',
      IMPORT_MAX_BYTES,
    );
    const [parsed] = parseStoryboardWorkbook(file.bytes, 'episode');
    const shots = parsed!.shots.map((shot) => ({
      ...workbookShotFields(shot),
      ...shotDirectorMeta({}),
      imagePrompt: '',
      videoPrompt: '',
      subjectIds: [],
    }));
    return db.write(ownerId, (client) =>
      db.replay(client, ownerId, scope, input.requestId, input, async () => {
        const episode = await db.episode(client, ownerId, episodeId);
        const current = await this.store.current(client, episode.id);
        checkSetRevision(current, input.baseSetRevision);
        await verifyDramaImportFile(client, ownerId, episode.projectId, input.assetId, file);
        const source = await saveScriptSource(
          client,
          ownerId,
          episode.projectId,
          input.assetId,
          'xlsx_import',
          { episodeCount: 1, shotCount: shots.length },
          episode.id,
        );
        const set = await this.store.createVersion(
          client,
          ownerId,
          episode,
          current,
          shots,
          source.id,
        );
        await db.recordContentEdit(client, ownerId, episode.projectId);
        return { set, source };
      }),
    );
  }

  candidates(ownerId: string, shotId: string) {
    return this.store.db.read(async (client) => {
      const shot = await this.store.findShot(client, ownerId, shotId);
      return {
        revision: shot.revision,
        finalImageCandidateId: shot.finalImageCandidateId,
        finalVideoCandidateId: shot.finalVideoCandidateId,
        items: (
          await client.query<ShotCandidate>(
            `SELECT ${shotCandidateColumns} FROM mio_drama_shot_candidates
            WHERE shot_id=$1 ORDER BY created_at,id`,
            [shot.id],
          )
        ).rows,
      };
    });
  }

  batchCandidates(ownerId: string, shotIds: readonly string[]) {
    return this.store.db.read(async (client) => {
      type Summary = Pick<ShotRow, 'revision' | 'finalImageCandidateId' | 'finalVideoCandidateId'>;
      const { rows } = await client.query<Summary & { id: string }>(
        `SELECT id,revision,final_image_candidate_id AS "finalImageCandidateId",
           final_video_candidate_id AS "finalVideoCandidateId"
         FROM mio_drama_shots WHERE owner_id=$1 AND id=ANY($2::uuid[])`,
        [ownerId, shotIds],
      );
      const shots: Record<string, Summary & { items: ShotCandidate[] }> = {};
      for (const { id, ...summary } of rows) shots[id] = { ...summary, items: [] };
      const candidates = await client.query<ShotCandidate>(
        `SELECT ${shotCandidateColumns} FROM mio_drama_shot_candidates
         WHERE owner_id=$1 AND shot_id=ANY($2::uuid[]) ORDER BY shot_id,created_at,id`,
        [ownerId, Object.keys(shots)],
      );
      for (const item of candidates.rows) shots[item.shotId]!.items.push(item);
      return { shots };
    });
  }

  addCandidate(ownerId: string, shotId: string, input: ShotCandidateInput) {
    const { db } = this.store;
    return db.write(ownerId, (client) =>
      db.replay(client, ownerId, `shot-candidate:${shotId}`, input.requestId, input, async () => {
        const { shot } = await this.store.loadShot(client, ownerId, shotId);
        checkRevision(shot.revision, input.baseRevision);
        const candidate = await this.store.appendCandidate(client, ownerId, shot, {
          assetId: input.assetId,
          mediaType: input.mediaType,
          source: input.source,
          displayPrompt: null,
          taskId: null,
          outputIndex: null,
        });
        if (input.source === 'project_upload')
          await handoffAssetBootstrap(client, ownerId, [candidate.assetId]);
        const revision = await this.store.touchShot(client, shot);
        await db.recordContentEdit(client, ownerId, shot.projectId);
        return { ...candidate, revision };
      }),
    );
  }

  removeCandidate(ownerId: string, shotId: string, candidateId: string, baseRevision: number) {
    return this.store.db.write(ownerId, async (client) => {
      const { shot } = await this.store.loadShot(client, ownerId, shotId);
      checkRevision(shot.revision, baseRevision);
      const removed = await client.query(
        'DELETE FROM mio_drama_shot_candidates WHERE shot_id=$1 AND id=$2',
        [shotId, candidateId],
      );
      if (!removed.rowCount) throw new DramaError(HTTP_STATUS.NOT_FOUND, 'CANDIDATE_NOT_FOUND');
      await this.store.syncCandidates(client, ownerId, shot);
      await this.store.db.recordContentEdit(client, ownerId, shot.projectId);
      return { id: candidateId, deleted: true, revision: await this.store.touchShot(client, shot) };
    });
  }

  final(ownerId: string, shotId: string, input: ShotFinalInput) {
    const { db } = this.store;
    return db.write(ownerId, (client) =>
      db.replay(client, ownerId, `shot-final:${shotId}`, input.requestId, input, async () => {
        const { shot } = await this.store.loadShot(client, ownerId, shotId);
        checkRevision(shot.revision, input.baseRevision);
        const isImage = input.mediaType === 'image';
        if (input.candidateId === null) {
          const column = isImage ? 'final_image_candidate_id' : 'final_video_candidate_id';
          await client.query(`UPDATE mio_drama_shots SET ${column}=NULL WHERE id=$1`, [shot.id]);
        } else {
          const candidate = await client.query(
            'SELECT id FROM mio_drama_shot_candidates WHERE shot_id=$1 AND id=$2 AND media_type=$3',
            [shot.id, input.candidateId, input.mediaType],
          );
          if (!candidate.rowCount)
            throw new DramaError(HTTP_STATUS.NOT_FOUND, 'CANDIDATE_NOT_FOUND');
          await client.query(
            'UPDATE mio_drama_shots SET final_image_candidate_id=$2,final_video_candidate_id=$3 WHERE id=$1',
            [shot.id, isImage ? input.candidateId : null, isImage ? null : input.candidateId],
          );
        }
        const revision = await this.store.touchShot(client, shot);
        await db.recordContentEdit(client, ownerId, shot.projectId);
        return { shotId, mediaType: input.mediaType, candidateId: input.candidateId, revision };
      }),
    );
  }
}

async function orderedShotIds(client: PoolClient, setId: string): Promise<string[]> {
  return (
    await client.query<{ id: string }>(
      'SELECT id FROM mio_drama_shots WHERE set_id=$1 ORDER BY sort_order',
      [setId],
    )
  ).rows.map(({ id }) => id);
}
