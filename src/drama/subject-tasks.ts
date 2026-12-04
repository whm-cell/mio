import { createId } from '@mio/foundation/identifiers';
import { HTTP_STATUS } from '@mio/foundation/http-status';
import type { AccountCredentialSnapshot, ProviderPrincipal } from '../providers/contracts.ts';
import type { PoolClient } from 'pg';
import { estimateTokens } from '../prompts/budget.ts';
import { DramaError } from './contracts.ts';
import { checkRevision } from './database.ts';
import type { EpisodeRow } from './contracts.ts';
import type { FrozenChat, StructureItem, StructureSubject } from './script-contracts.ts';
import type { DramaProviders } from './tasks.ts';
import { freezeDramaChat, taskColumns, taskView } from './tasks.ts';
import type { SubjectStore } from './subjects.ts';
import { insertSubject, subjectColumns } from './subjects.ts';
import { subjectSpec } from './subject-spec.ts';
import { splitPromptText } from './prompt-plan.ts';
import {
  acceptSubjectFacts,
  editedSubjectMetadata,
  preferredSubjectFacts,
} from './subject-facts.ts';
import { subjectIdentityKey, subjectTaskOutput } from './subject-extraction.ts';
import type {
  ExtractedSubject,
  SubjectAppearance,
  SubjectKind,
  SubjectRoster,
  SubjectExtractionInput,
  SubjectFieldsInput,
  SubjectPromptInput,
  SubjectRow,
  SubjectTaskRow,
} from './subject-contracts.ts';

type RevisionRow = { id: string; revision: number };
type SubjectEpisode = Pick<
  EpisodeRow,
  'id' | 'revision' | 'episodeNumber' | 'title' | 'text' | 'status' | 'itemId'
>;

function episodeSelection(extract: boolean) {
  return extract
    ? 'id=ANY($2::uuid[])'
    : `id IN (SELECT episode_id FROM mio_drama_episode_subjects WHERE subject_id=$2)
       AND ($3::uuid IS NULL OR id=$3)`;
}

function subjectRevisions(client: PoolClient, projectId: string) {
  return client.query<RevisionRow>(
    'SELECT id,revision FROM mio_drama_subjects WHERE project_id=$1 ORDER BY id',
    [projectId],
  );
}

function sameRevisions(current: readonly RevisionRow[], frozen: readonly RevisionRow[]) {
  return (
    current.length === frozen.length &&
    frozen.every(
      ({ id, revision }, index) =>
        current[index]?.id === id && current[index]?.revision === revision,
    )
  );
}

export class SubjectTaskStore {
  readonly subjects: SubjectStore;
  constructor(subjects: SubjectStore) {
    this.subjects = subjects;
  }

  async create(
    actor: ProviderPrincipal,
    id: string,
    action: 'subject_extract' | 'subject_fields',
    input: SubjectExtractionInput | SubjectFieldsInput,
    providers: DramaProviders,
  ) {
    const { db } = this.subjects;
    const ownerId = actor.userId;
    const scope = `${action}:${id}`;
    const extract = 'episodeIds' in input;
    const baseRevision = extract ? input.sourceRevision : input.baseRevision;
    const episodeIds = extract ? input.episodeIds : id;
    const field = extract ? undefined : input.field;
    const sceneEpisodeId = extract ? undefined : input.episodeId;
    const source = await db.read(async (client) => {
      const response = await db.replayed<ReturnType<typeof taskView>>(
        client,
        ownerId,
        scope,
        input.requestId,
        input,
        true,
      );
      if (response !== undefined) return { response };
      const loaded =
        action === 'subject_fields'
          ? await this.subjects.snapshot(client, ownerId, id, 'active')
          : null;
      const subject = loaded?.subject ?? null;
      const project = loaded?.project ?? (await db.project(client, ownerId, id, 'active'));
      const workspace = await db.workspaceState(client, project.id);
      checkRevision(subject?.revision ?? workspace.revision, baseRevision);
      if (field === 'description' && subject?.kind !== 'scene')
        throw new DramaError(HTTP_STATUS.CONFLICT, 'SCENE_SUBJECT_REQUIRED');
      const { rows } = await client.query<SubjectEpisode>(
        `SELECT id,revision,episode_number AS "episodeNumber",title,text,status,item_id AS "itemId" FROM mio_drama_episodes
        WHERE project_id=$1 AND ${episodeSelection(extract)} ORDER BY episode_number,id`,
        extract ? [project.id, episodeIds] : [project.id, id, sceneEpisodeId ?? null],
      );
      if ((extract && rows.length !== input.episodeIds.length) || (sceneEpisodeId && !rows.length))
        throw new DramaError(HTTP_STATUS.NOT_FOUND, 'EPISODE_NOT_FOUND');
      const episodes =
        field === 'description'
          ? rows.filter((episode) => episode.status !== 'draft' && episode.text.trim()).slice(0, 1)
          : rows;
      if (
        (field === 'description' && episodes.length === 0) ||
        (extract && episodes.some((episode) => episode.status === 'draft' || !episode.text.trim()))
      )
        throw new DramaError(HTTP_STATUS.CONFLICT, 'SCRIPT_REQUIRED');
      const known = extract
        ? (
            await client.query<
              Pick<SubjectRow, 'id' | 'revision' | 'kind' | 'name' | 'extraction'>
            >(
              'SELECT id,revision,kind,name,extraction FROM mio_drama_subjects WHERE project_id=$1 ORDER BY id',
              [project.id],
            )
          ).rows
        : [];
      const roster = extract
        ? await publishedSubjectRoster(
            client,
            project.id,
            episodes.flatMap(({ itemId }) => (itemId === null ? [] : [itemId])),
          )
        : undefined;
      const style = await db.styleSnapshot(client, ownerId, project.visualStyle);
      return { project, workspace, subject, episodes, known, roster, style };
    });
    if (source.response !== undefined) return source.response;

    const { project, workspace, subject, episodes, known, roster, style } = source;
    const { snapshot, credential } = await freezeDramaChat(providers, actor, input.modelRef);
    if (style === undefined) throw new DramaError(HTTP_STATUS.NOT_FOUND, 'STYLE_NOT_FOUND');
    const knownIdentities = known.map(({ kind, name, extraction }) => ({
      kind,
      name,
      aliases: extraction.aliases ?? [],
    }));
    const base: SubjectPromptInput = {
      text: '',
      context: JSON.stringify({
        visualStyle: project.visualStyle,
        aspectRatio: project.aspectRatio,
        language: project.language,
      }),
      styleProfile: style.spec ?? style.profile,
      episodes: episodes.map(({ id, episodeNumber, title }) => ({
        id,
        label: `${episodeNumber}: ${title}`,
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
      ? episodes.map((episode, index) => ({
          ...base,
          episodes: [base.episodes[index]!],
          text: episode.text,
          roster: {
            reviewed: roster!.reviewed,
            known: knownIdentities,
            listed: roster!.appearances.get(episode.itemId ?? '') ?? [],
          },
        }))
      : [
          {
            ...base,
            text:
              field === 'description'
                ? episodes[0]!.text
                : episodes
                    .map((episode) => `${episode.episodeNumber}: ${episode.title}\n${episode.text}`)
                    .join('\n\n'),
          },
        ];
    const plan = {
      projectRevision: project.revision,
      sourceRevision: workspace.revision,
      subjects: known.map(({ id, revision }) => ({ id, revision })),
      episodes: episodes.map(({ id, revision, episodeNumber }) => ({
        id,
        revision,
        episodeNumber,
      })),
      chunks: sources.flatMap((item) => planSubject(item, action, snapshot, field)),
      ...(field === undefined ? {} : { field }),
    };
    const parameters = [
      ownerId,
      project.id,
      input.requestId,
      baseRevision,
      action,
      subject?.id ?? null,
      snapshot.modelRef,
      subjectSpec(action, field, extract).templateVersion,
      JSON.stringify(snapshot),
      JSON.stringify(credential),
      JSON.stringify(plan),
    ];

    return db.write(ownerId, (client) =>
      db.replay(client, ownerId, scope, input.requestId, input, async () => {
        const revision = await this.checkSource(
          client,
          ownerId,
          project.id,
          subject?.id ?? null,
          baseRevision,
          plan,
          episodeIds,
        );
        await db.checkStyleRevision(client, ownerId, revision.visualStyle, style.revision);
        const { rows } = await client.query<SubjectTaskRow>(
          `INSERT INTO mio_drama_tasks(owner_id,project_id,request_id,base_revision,action,item_id,model_ref,template_version,snapshot,credential_snapshot,input)
          VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING ${taskColumns}`,
          parameters,
        );
        return taskView(rows[0]!);
      }),
    );
  }

  private async checkSource(
    client: PoolClient,
    ownerId: string,
    projectId: string,
    subjectId: string | null,
    baseRevision: number,
    plan: Pick<
      SubjectTaskRow['input'],
      'projectRevision' | 'sourceRevision' | 'episodes' | 'subjects' | 'field'
    >,
    episodeIds: string | readonly string[],
  ) {
    const { db } = this.subjects;
    const subject =
      subjectId === null
        ? undefined
        : (
            await client.query<{ revision: number }>(
              'SELECT revision FROM mio_drama_subjects WHERE owner_id=$1 AND project_id=$2 AND id=$3 FOR UPDATE',
              [ownerId, projectId, subjectId],
            )
          ).rows[0];
    if (subjectId !== null && subject === undefined)
      throw new DramaError(HTTP_STATUS.NOT_FOUND, 'SUBJECT_NOT_FOUND');
    const project = await db.project(client, ownerId, projectId, true);
    const workspace = await db.workspaceState(client, projectId);
    checkRevision(subject?.revision ?? workspace.revision, baseRevision);

    const extract = subjectId === null;
    const { rows } = await client.query<RevisionRow>(
      `SELECT id,revision FROM mio_drama_episodes WHERE project_id=$1 AND
        ${episodeSelection(extract)} ORDER BY episode_number,id`,
      extract
        ? [projectId, episodeIds]
        : [projectId, subjectId, plan.field ? plan.episodes[0]!.id : null],
    );
    if (extract && rows.length !== plan.episodes.length)
      throw new DramaError(HTTP_STATUS.NOT_FOUND, 'EPISODE_NOT_FOUND');
    checkRevision(project.revision, plan.projectRevision);
    checkRevision(workspace.revision, plan.sourceRevision);
    if (
      !sameRevisions(rows, plan.episodes) ||
      (extract && !sameRevisions((await subjectRevisions(client, projectId)).rows, plan.subjects))
    )
      throw new DramaError(HTTP_STATUS.CONFLICT, 'REVISION_CONFLICT');
    return project;
  }

  settle(
    session: PoolClient,
    task: SubjectTaskRow,
    state: 'succeeded' | 'failed' | 'unknown',
    output: readonly ExtractedSubject[] | null,
    error: string | null,
  ) {
    const { db } = this.subjects;
    return db.writeOnSession(session, task.ownerId, async (client) => {
      const project = await db.project(client, task.ownerId, task.projectId);
      let finalState: SubjectTaskRow['state'] = state;
      let revision: number | null = null;
      let result = output;
      if (state === 'succeeded' && output !== null) {
        const workspace = await db.workspace(client, task.projectId);
        const extract = task.action === 'subject_extract';
        const episodes = await client.query<{ id: string; revision: number }>(
          `SELECT id,revision FROM mio_drama_episodes WHERE project_id=$1 AND
          ${episodeSelection(extract)} ORDER BY episode_number,id`,
          extract
            ? [task.projectId, task.input.episodes.map((episode) => episode.id)]
            : [task.projectId, task.itemId, task.input.field ? task.input.episodes[0]!.id : null],
        );
        const subjects = await client.query<SubjectRow>(
          `SELECT ${subjectColumns} FROM mio_drama_subjects WHERE project_id=$1 ORDER BY id`,
          [task.projectId],
        );
        const sameEpisodes = sameRevisions(episodes.rows, task.input.episodes);
        const target = subjects.rows.find((row) => row.id === task.itemId);
        const sameSubjects = extract
          ? sameRevisions(subjects.rows, task.input.subjects)
          : target?.revision === task.baseRevision;
        if (
          project.status === 'archived' ||
          project.revision !== task.input.projectRevision ||
          workspace.revision !== task.input.sourceRevision ||
          !sameEpisodes ||
          !sameSubjects
        )
          finalState = 'conflicted';
        else if (task.input.field === 'description') {
          const next = { ...target!, description: output[0]!.description };
          const saved = await client.query<{ revision: number }>(
            `UPDATE mio_drama_subjects SET description=$2,extraction=$3,revision=revision+1 WHERE id=$1 RETURNING revision`,
            [task.itemId, next.description, JSON.stringify(editedSubjectMetadata(target!, next))],
          );
          revision = saved.rows[0]!.revision;
        } else if (task.action === 'subject_fields') {
          const fields = output[0]!;
          const saved = await client.query<{ revision: number }>(
            `UPDATE mio_drama_subjects SET description=$2,attributes=$3,display_prompt=$4,art_style=$5,
              constraint_text=$6,extraction=$7,revision=revision+1 WHERE id=$1 RETURNING revision`,
            [
              task.itemId,
              fields.description,
              JSON.stringify(fields.attributes),
              fields.displayPrompt,
              fields.artStyle,
              fields.constraint,
              JSON.stringify(editedSubjectMetadata(target!, fields)),
            ],
          );
          revision = saved.rows[0]!.revision;
        } else {
          result = await saveSubjectExtraction(client, task, output, subjects.rows);
          revision = workspace.revision;
        }
      }
      await client.query(
        `UPDATE mio_drama_tasks SET state=$2,output=$3,error_code=$4,settled_revision=$5 WHERE id=$1`,
        [
          task.id,
          finalState,
          result === null ? null : JSON.stringify(subjectTaskOutput(result)),
          error,
          revision,
        ],
      );
    });
  }
}

function planSubject(
  input: SubjectPromptInput,
  action: 'subject_extract' | 'subject_fields',
  snapshot: FrozenChat,
  field?: 'description',
): readonly SubjectPromptInput[] {
  if (snapshot.contextWindow === undefined)
    throw new DramaError(HTTP_STATUS.CONFLICT, 'MODEL_CONTEXT_WINDOW_REQUIRED');
  const spec = subjectSpec(action, field, input.roster !== undefined);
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

const appearanceFields = {
  character: 'characters',
  scene: 'scenes',
  prop: 'props',
} as const satisfies Record<SubjectKind, keyof StructureItem>;

async function publishedSubjectRoster(
  client: PoolClient,
  projectId: string,
  itemIds: readonly string[],
) {
  const { rows } = await client.query<{
    readonly reviewed: readonly StructureSubject[];
    readonly items: readonly Pick<StructureItem, 'itemId' | 'characters' | 'scenes' | 'props'>[];
  }>(
    `SELECT published_data->'subjects' AS reviewed,
       (SELECT coalesce(jsonb_agg(jsonb_build_object(
          'itemId', item->'itemId', 'characters', item->'characters',
          'scenes', item->'scenes', 'props', item->'props')), '[]')
        FROM jsonb_array_elements(published_data->'items') item
        WHERE item->>'itemId'=ANY($2::text[])) AS items
     FROM mio_drama_structures WHERE project_id=$1 AND published_data IS NOT NULL`,
    [projectId, itemIds],
  );
  const source = rows[0];
  return {
    reviewed:
      source?.reviewed.map((item) => ({
        ...item,
        description: Array.from(item.description).slice(0, 400).join(''),
      })) ?? [],
    appearances: new Map(
      source?.items.map((item) => [
        item.itemId,
        (Object.keys(appearanceFields) as SubjectKind[]).flatMap((kind) =>
          (item[appearanceFields[kind]] ?? []).map((name) => ({ kind, name })),
        ) satisfies SubjectRoster['listed'],
      ]),
    ),
  };
}

type OrderedAppearance = {
  readonly episodeNumber: number;
  readonly extraction: SubjectAppearance;
};

function existingNames(subjects: readonly SubjectRow[], output: readonly ExtractedSubject[]) {
  const exact = new Map<string, SubjectRow>(
    subjects.map((row) => [`${row.kind}:${row.name}`, row]),
  );
  const folded = new Map<string, SubjectRow | null>();
  for (const row of subjects) {
    for (const label of [row.name, ...(row.extraction.aliases ?? [])]) {
      const key = subjectIdentityKey(row.kind, label);
      const prior = folded.get(key);
      folded.set(key, prior === undefined || prior === row ? row : null);
    }
  }
  const occupied = new Set(
    output.flatMap(({ kind, name }) => {
      const row = exact.get(`${kind}:${name}`);
      return row ? [row.id] : [];
    }),
  );
  return ({ kind, name, aliases }: ExtractedSubject) => {
    const direct = exact.get(`${kind}:${name}`);
    if (direct) return direct;
    const match = [name, ...(aliases ?? [])]
      .map((label) => folded.get(subjectIdentityKey(kind, label)))
      .find((row) => row && !occupied.has(row.id));
    if (match) occupied.add(match.id);
    return match ?? undefined;
  };
}

async function retainedAppearances(client: PoolClient, projectId: string, ids: readonly string[]) {
  const { rows } = await client.query<OrderedAppearance & { subjectId: string }>(
    `SELECT s.subject_id AS "subjectId",e.episode_number AS "episodeNumber",s.extraction
     FROM mio_drama_episode_subjects s JOIN mio_drama_episodes e
       ON e.project_id=s.project_id AND e.id=s.episode_id
     WHERE s.project_id=$1 AND s.episode_id<>ALL($2::uuid[]) AND s.extraction IS NOT NULL`,
    [projectId, ids],
  );
  const bySubject = new Map<string, OrderedAppearance[]>();
  for (const row of rows) {
    if (!bySubject.has(row.subjectId)) bySubject.set(row.subjectId, []);
    bySubject.get(row.subjectId)!.push(row);
  }
  return bySubject;
}

async function saveSubjectExtraction(
  client: PoolClient,
  task: SubjectTaskRow,
  output: readonly ExtractedSubject[],
  existing: readonly SubjectRow[],
): Promise<readonly ExtractedSubject[]> {
  const match = existingNames(existing, output);
  const episodes = new Map(task.input.episodes.map((episode) => [episode.id, episode]));
  const selected = [...episodes.keys()];
  const retained = await retainedAppearances(client, task.projectId, selected);
  const links: { subjectId: string; episodeId: string; extraction: SubjectAppearance | null }[] =
    [];
  const result: ExtractedSubject[] = [];
  for (const item of output) {
    const prior = match(item);
    const id = prior?.id ?? createId();
    const local = new Map(
      item.appearances?.map(({ episodeId, facts }) => [
        episodeId,
        { episodeRevision: episodes.get(episodeId)!.revision, facts },
      ]),
    );
    const ordered = [
      ...(retained.get(id) ?? []),
      ...Array.from(local, ([episodeId, extraction]) => ({
        episodeNumber: episodes.get(episodeId)!.episodeNumber!,
        extraction,
      })),
    ].sort((left, right) => left.episodeNumber - right.episodeNumber);
    const facts = ordered.flatMap(({ extraction }) => extraction.facts);
    const name = prior?.name ?? item.name;
    const knownAliases = [item.name, ...(item.aliases ?? [])].filter((alias) => alias !== name);
    const fields = acceptSubjectFacts(prior, preferredSubjectFacts([...facts, item]), knownAliases);
    if (prior === undefined)
      await insertSubject(client, task.ownerId, task.projectId, id, {
        ...fields,
        kind: item.kind,
        name,
        generationMode: 'single',
        voiceRef: null,
        materialId: null,
      });
    else
      await client.query(
        `UPDATE mio_drama_subjects SET description=$2,attributes=$3,display_prompt=$4,art_style=$5,
         constraint_text=$6,extraction=$7,revision=revision+1 WHERE id=$1`,
        [
          id,
          fields.description,
          JSON.stringify(fields.attributes),
          fields.displayPrompt,
          fields.artStyle,
          fields.constraint,
          JSON.stringify(fields.extraction),
        ],
      );
    for (const episodeId of item.episodeIds)
      links.push({ subjectId: id, episodeId, extraction: local.get(episodeId) ?? null });
    const { description, attributes, displayPrompt, artStyle, constraint } = fields;
    result.push({ ...item, name, description, attributes, displayPrompt, artStyle, constraint });
  }
  await client.query('DELETE FROM mio_drama_episode_subjects WHERE episode_id=ANY($1::uuid[])', [
    selected,
  ]);
  await client.query(
    `INSERT INTO mio_drama_episode_subjects(owner_id,project_id,episode_id,subject_id,extraction)
     SELECT $1,$2,x."episodeId",x."subjectId",x.extraction
     FROM jsonb_to_recordset($3::jsonb) x("episodeId" uuid,"subjectId" uuid,extraction jsonb)`,
    [task.ownerId, task.projectId, JSON.stringify(links)],
  );
  await client.query(
    `UPDATE mio_drama_episodes SET status=CASE WHEN status IN ('draft','scripted') THEN 'extracted' ELSE status END,
     revision=revision+1 WHERE id=ANY($1::uuid[])`,
    [selected],
  );
  return result;
}

export type ClaimedSubjectTask = SubjectTaskRow & {
  readonly credential: AccountCredentialSnapshot;
};
