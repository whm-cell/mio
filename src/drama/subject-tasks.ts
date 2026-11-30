import { HTTP_STATUS } from '@mio/foundation/http-status';
import { createId } from '@mio/foundation/identifiers';
import type { AccountCredentialSnapshot, ProviderPrincipal } from '../providers/contracts.ts';
import type { PoolClient } from 'pg';
import { estimateTokens } from '../prompts/budget.ts';
import { DramaError } from './contracts.ts';
import { checkRevision, episodeColumns } from './database.ts';
import type { EpisodeRow } from './contracts.ts';
import type { FrozenChat } from './script-contracts.ts';
import type { DramaProviders } from './tasks.ts';
import { taskColumns, taskView } from './tasks.ts';
import type { SubjectStore } from './subjects.ts';
import { insertSubject, subjectColumns } from './subjects.ts';
import { subjectSpec } from './subject-spec.ts';
import { splitPromptText } from './prompt-plan.ts';
import type {
  ExtractedSubject,
  SubjectExtractionInput,
  SubjectFieldsInput,
  SubjectPromptInput,
  SubjectRow,
  SubjectTaskRow,
} from './subject-contracts.ts';

export class SubjectTaskStore {
  readonly subjects: SubjectStore;
  constructor(subjects: SubjectStore) {
    this.subjects = subjects;
  }

  create(
    actor: ProviderPrincipal,
    id: string,
    action: 'subject_extract' | 'subject_fields',
    input: SubjectExtractionInput | SubjectFieldsInput,
    providers: DramaProviders,
  ) {
    const { db } = this.subjects;
    return db.write(actor.userId, (client) =>
      db.replay(client, actor.userId, `${action}:${id}`, input.requestId, input, async () => {
        const loaded =
          action === 'subject_fields'
            ? await this.subjects.snapshot(client, actor.userId, id, true)
            : null;
        const subject = loaded?.subject ?? null;
        const projectId = subject?.projectId ?? id;
        const project =
          loaded?.project ?? (await db.project(client, actor.userId, projectId, true));
        const workspace = await db.workspace(client, projectId);
        const extract = 'episodeIds' in input;
        const baseRevision = extract ? input.sourceRevision : input.baseRevision;
        checkRevision(subject?.revision ?? workspace.revision, baseRevision);
        const episodes = (
          await client.query<EpisodeRow>(
            `SELECT ${episodeColumns} FROM mio_drama_episodes
        WHERE project_id=$1 AND ${extract ? 'id=ANY($2::uuid[])' : 'id IN (SELECT episode_id FROM mio_drama_episode_subjects WHERE subject_id=$2)'} ORDER BY episode_number,id`,
            [projectId, extract ? input.episodeIds : id],
          )
        ).rows;
        if (extract && episodes.length !== input.episodeIds.length)
          throw new DramaError(HTTP_STATUS.NOT_FOUND, 'EPISODE_NOT_FOUND');
        if (
          extract &&
          episodes.some((episode) => episode.status === 'draft' || episode.text.trim().length === 0)
        )
          throw new DramaError(HTTP_STATUS.CONFLICT, 'SCRIPT_REQUIRED');
        const existing = (
          await client.query<Pick<SubjectRow, 'id' | 'revision'>>(
            'SELECT id,revision FROM mio_drama_subjects WHERE project_id=$1 ORDER BY id',
            [projectId],
          )
        ).rows;
        const selection = await providers.selectChat(actor, input.modelRef);
        const runtime = await providers.resolveChat(actor, selection);
        const credential = await providers.snapshotAccount(actor.userId);
        if (
          credential.providerConfigId !== runtime.providerConfigId ||
          credential.credentialVersion !== runtime.credentialVersion
        )
          throw new DramaError(HTTP_STATUS.CONFLICT, 'PROVIDER_SNAPSHOT_CONFLICT');
        const { apiKey, ...snapshot } = runtime;
        void apiKey;
        const styleProfile = await db.style(client, actor.userId, project.visualStyle);
        const context = JSON.stringify({
          visualStyle: project.visualStyle,
          aspectRatio: project.aspectRatio,
          language: project.language,
        });
        const base: SubjectPromptInput = {
          text: '',
          context,
          styleProfile,
          episodes: episodes.map((episode) => ({
            id: episode.id,
            label: `${episode.episodeNumber}: ${episode.title}`,
          })),
          subject:
            subject === null
              ? null
              : {
                  id: subject.id,
                  kind: subject.kind,
                  name: subject.name,
                  description: subject.description,
                  attributes: subject.attributes,
                  displayPrompt: subject.displayPrompt,
                },
        };
        const sources = extract
          ? episodes.map((episode) => ({
              ...base,
              episodes: base.episodes.filter((ref) => ref.id === episode.id),
              text: episode.text,
            }))
          : [
              {
                ...base,
                text: episodes
                  .map((episode) => `${episode.episodeNumber}: ${episode.title}\n${episode.text}`)
                  .join('\n\n'),
              },
            ];
        const chunks = sources.flatMap((source) => planSubject(source, action, snapshot));
        const plan = {
          projectRevision: project.revision,
          sourceRevision: workspace.revision,
          subjects: existing,
          episodes: episodes.map(({ id, revision }) => ({ id, revision })),
          chunks,
        };
        return taskView(
          (
            await client.query<SubjectTaskRow>(
              `INSERT INTO mio_drama_tasks(owner_id,project_id,request_id,base_revision,action,item_id,model_ref,template_version,snapshot,credential_snapshot,input)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING ${taskColumns}`,
              [
                actor.userId,
                projectId,
                input.requestId,
                baseRevision,
                action,
                subject?.id ?? null,
                selection.modelRef,
                subjectSpec(action).templateVersion,
                JSON.stringify(snapshot),
                JSON.stringify(credential),
                JSON.stringify(plan),
              ],
            )
          ).rows[0]!,
        );
      }),
    );
  }

  settle(
    task: SubjectTaskRow,
    state: 'succeeded' | 'failed' | 'unknown',
    output: readonly ExtractedSubject[] | null,
    error: string | null,
  ) {
    const { db } = this.subjects;
    return db.write(task.ownerId, async (client) => {
      const project = await db.project(client, task.ownerId, task.projectId);
      let finalState: SubjectTaskRow['state'] = state;
      let revision: number | null = null;
      if (state === 'succeeded' && output !== null) {
        const workspace = await db.workspace(client, task.projectId);
        const episodes = await client.query<{ id: string; revision: number }>(
          `SELECT id,revision FROM mio_drama_episodes WHERE project_id=$1 AND ${
            task.action === 'subject_fields'
              ? 'id IN (SELECT episode_id FROM mio_drama_episode_subjects WHERE subject_id=$2)'
              : 'id=ANY($2::uuid[])'
          } ORDER BY id`,
          [
            task.projectId,
            task.action === 'subject_fields'
              ? task.itemId
              : task.input.episodes.map((episode) => episode.id),
          ],
        );
        const subjects = await client.query<SubjectRow>(
          `SELECT ${subjectColumns} FROM mio_drama_subjects WHERE project_id=$1 ORDER BY id`,
          [task.projectId],
        );
        const sameEpisodes =
          episodes.rows.length === task.input.episodes.length &&
          task.input.episodes.every((old) =>
            episodes.rows.some((row) => row.id === old.id && row.revision === old.revision),
          );
        const sameSubjects =
          task.action === 'subject_fields'
            ? subjects.rows.some(
                (row) => row.id === task.itemId && row.revision === task.baseRevision,
              )
            : subjects.rows.length === task.input.subjects.length &&
              task.input.subjects.every(
                (old, index) =>
                  subjects.rows[index]?.id === old.id &&
                  subjects.rows[index]?.revision === old.revision,
              );
        if (
          project.status === 'archived' ||
          project.revision !== task.input.projectRevision ||
          workspace.revision !== task.input.sourceRevision ||
          !sameEpisodes ||
          !sameSubjects
        )
          finalState = 'conflicted';
        else if (task.action === 'subject_fields') {
          const fields = output[0]!;
          const saved = await client.query<{ revision: number }>(
            `UPDATE mio_drama_subjects SET description=$2,attributes=$3,display_prompt=$4,art_style=$5,constraint_text=$6,revision=revision+1 WHERE id=$1 RETURNING revision`,
            [
              task.itemId,
              fields.description,
              JSON.stringify(fields.attributes),
              fields.displayPrompt,
              fields.artStyle,
              fields.constraint,
            ],
          );
          revision = saved.rows[0]!.revision;
        } else {
          await saveExtraction(client, task, output, subjects.rows);
          revision = workspace.revision;
        }
      }
      await client.query(
        `UPDATE mio_drama_tasks SET state=$2,output=$3,error_code=$4,settled_revision=$5 WHERE id=$1`,
        [task.id, finalState, output === null ? null : JSON.stringify(output), error, revision],
      );
    });
  }
}

function planSubject(
  input: SubjectPromptInput,
  action: 'subject_extract' | 'subject_fields',
  snapshot: FrozenChat,
): readonly SubjectPromptInput[] {
  if (snapshot.contextWindow === undefined)
    throw new DramaError(HTTP_STATUS.CONFLICT, 'MODEL_CONTEXT_WINDOW_REQUIRED');
  const spec = subjectSpec(action);
  const built = spec.buildInput({ ...input, text: '' });
  const fixed =
    estimateTokens(built.system) +
    estimateTokens(built.sharedContext ?? '') +
    (snapshot.maxOutputTokens ?? 1024) * 2 +
    1024;
  return splitPromptText(
    input.text,
    (text) =>
      fixed + estimateTokens(spec.buildInput({ ...input, text }).prompt) <= snapshot.contextWindow!,
  ).map((text) => ({ ...input, text }));
}

async function saveExtraction(
  client: PoolClient,
  task: SubjectTaskRow,
  output: readonly ExtractedSubject[],
  existing: readonly SubjectRow[],
) {
  const byName = new Map(existing.map((row) => [JSON.stringify([row.kind, row.name]), row]));
  const links: { subjectId: string; episodeId: string }[] = [];
  for (const item of output) {
    const prior = byName.get(JSON.stringify([item.kind, item.name]));
    const id = prior?.id ?? createId();
    if (prior === undefined)
      await insertSubject(client, task.ownerId, task.projectId, id, {
        ...item,
        generationMode: 'single',
        voiceRef: null,
        materialId: null,
      });
    else
      await client.query(
        `UPDATE mio_drama_subjects SET description=$2,attributes=$3,display_prompt=$4,art_style=$5,constraint_text=$6,revision=revision+1 WHERE id=$1`,
        [
          id,
          item.description,
          JSON.stringify(item.attributes),
          item.displayPrompt,
          item.artStyle,
          item.constraint,
        ],
      );
    for (const episodeId of item.episodeIds) links.push({ subjectId: id, episodeId });
  }
  await client.query('DELETE FROM mio_drama_episode_subjects WHERE episode_id=ANY($1::uuid[])', [
    task.input.episodes.map((episode) => episode.id),
  ]);
  await client.query(
    `INSERT INTO mio_drama_episode_subjects(owner_id,project_id,episode_id,subject_id)
    SELECT $1,$2,x."episodeId",x."subjectId" FROM jsonb_to_recordset($3::jsonb) x("episodeId" uuid,"subjectId" uuid)`,
    [task.ownerId, task.projectId, JSON.stringify(links)],
  );
  await client.query(
    `UPDATE mio_drama_episodes SET status=CASE WHEN status IN ('draft','scripted') THEN 'extracted' ELSE status END,revision=revision+1 WHERE id=ANY($1::uuid[])`,
    [task.input.episodes.map((episode) => episode.id)],
  );
}

/** Stable first contribution owns facts; all chunks contribute appearance relations, with no second LLM merge. */
export function combineSubjects(
  parts: readonly (readonly ExtractedSubject[])[],
): readonly ExtractedSubject[] {
  const byName = new Map<string, ExtractedSubject>();
  for (const part of parts)
    for (const item of part) {
      const key = JSON.stringify([item.kind, item.name]);
      const previous = byName.get(key);
      byName.set(
        key,
        previous === undefined
          ? item
          : { ...previous, episodeIds: [...new Set([...previous.episodeIds, ...item.episodeIds])] },
      );
    }
  return [...byName.values()];
}

export type ClaimedSubjectTask = SubjectTaskRow & {
  readonly credential: AccountCredentialSnapshot;
};
