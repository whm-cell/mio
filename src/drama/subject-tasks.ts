import { createId } from '@mio/foundation/identifiers';
import { HTTP_STATUS } from '@mio/foundation/http-status';
import type { AccountCredentialSnapshot, ProviderPrincipal } from '../providers/contracts.ts';
import type { PoolClient } from 'pg';
import { estimateTokens, remainingPromptTokens } from '../prompts/budget.ts';
import { DramaError } from './contracts.ts';
import { checkRevision } from './database.ts';
import type { EpisodeRow } from './contracts.ts';
import type { FrozenChat, StructureItem, StructureSubject } from './script-contracts.ts';
import type { DramaProviders } from './tasks.ts';
import { freezeDramaChat, taskColumns, taskView } from './tasks.ts';
import type { SubjectStore } from './subjects.ts';
import { insertSubject, subjectColumns } from './subjects.ts';
import { subjectDiscoverSpec, subjectFieldsSpec } from './subject-spec.ts';
import { splitPromptText } from './prompt-plan.ts';
import {
  acceptSubjectFacts,
  editedSubjectMetadata,
  preferredSubjectFacts,
} from './subject-facts.ts';
import {
  indexSubjectNames,
  prepareSubjectDiscovery,
  subjectIdentityKey,
  subjectTaskOutput,
} from './subject-extraction.ts';
import type {
  ExtractedSubject,
  FrozenSubjectCard,
  SubjectAppearance,
  SubjectKind,
  SubjectRoster,
  SubjectExtractionInput,
  SubjectFieldsInput,
  SubjectPromptInput,
  SubjectRow,
  SubjectTaskRow,
} from './subject-contracts.ts';

export const SUBJECT_EXTRACT_TEMPLATE = 'drama.subject_extract@v3';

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
              Pick<
                SubjectRow,
                | 'id'
                | 'revision'
                | 'kind'
                | 'name'
                | 'extraction'
                | 'description'
                | 'attributes'
                | 'displayPrompt'
              >
            >(
              `SELECT id,revision,kind,name,extraction,description,attributes,display_prompt AS "displayPrompt"
               FROM mio_drama_subjects WHERE project_id=$1 ORDER BY id`,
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
      chunks: sources.flatMap((item) => planSubject(item, snapshot, field)),
      ...(extract
        ? {
            knownCards: known.map(({ kind, name, description, attributes, displayPrompt }) => ({
              kind,
              name,
              description,
              attributes,
              displayPrompt,
            })),
          }
        : {}),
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
      extract ? SUBJECT_EXTRACT_TEMPLATE : subjectFieldsSpec(field).templateVersion,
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

  async withFrozenCards(client: PoolClient, task: ClaimedSubjectTask): Promise<ClaimedSubjectTask> {
    const { input } = task;
    if (
      task.action !== 'subject_extract' ||
      input.knownCards !== undefined ||
      !input.subjects.length
    )
      return task;
    // Older accepted plans recorded the row identities and revisions without copying their cards.
    const { rows: knownCards } = await client.query<FrozenSubjectCard>(
      `SELECT s.kind,s.name,s.description,s.attributes,s.display_prompt AS "displayPrompt"
       FROM jsonb_to_recordset($3::jsonb) AS frozen(id uuid,revision integer)
       JOIN mio_drama_subjects s USING(id,revision)
       WHERE s.owner_id=$1 AND s.project_id=$2 ORDER BY s.id`,
      [task.ownerId, task.projectId, JSON.stringify(input.subjects)],
    );
    return { ...task, input: { ...input, knownCards } };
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
    errorMessage: string | null = null,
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
        const episodes = await client.query<
          Pick<SubjectEpisode, 'id' | 'revision' | 'episodeNumber'>
        >(
          `SELECT id,revision,episode_number AS "episodeNumber"
          FROM mio_drama_episodes WHERE project_id=$1 AND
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
          result = await saveSubjectExtraction(client, task, output, subjects.rows, episodes.rows);
          revision = workspace.revision;
        }
      }
      await client.query(
        `UPDATE mio_drama_tasks SET state=$2,output=$3,error_code=$4,settled_revision=$5,error_message=$6 WHERE id=$1`,
        [
          task.id,
          finalState,
          result === null ? null : JSON.stringify(subjectTaskOutput(result)),
          error,
          revision,
          finalState === 'failed' ? errorMessage : null,
        ],
      );
    });
  }
}

function planSubject(
  input: SubjectPromptInput,
  snapshot: FrozenChat,
  field?: 'description',
): readonly SubjectPromptInput[] {
  const { contextWindow, maxOutputTokens } = snapshot;
  if (contextWindow === undefined)
    throw new DramaError(HTTP_STATUS.CONFLICT, 'MODEL_CONTEXT_WINDOW_REQUIRED');
  const discoveryInput =
    input.roster === undefined
      ? undefined
      : { discovery: prepareSubjectDiscovery(input), episodeId: input.episodes[0]!.id };
  const fields = subjectFieldsSpec(field);
  const build =
    discoveryInput === undefined
      ? (text: string) => fields.buildInput({ ...input, text })
      : (text: string) => subjectDiscoverSpec.buildInput({ ...discoveryInput, text });
  const spec = discoveryInput === undefined ? fields : subjectDiscoverSpec;
  const built = build('');
  const remaining = remainingPromptTokens(
    { contextWindow, maxOutputTokens },
    built,
    spec.maxOutputTokens,
    Boolean(spec.repair),
  );
  return splitPromptText(input.text, (text) => estimateTokens(build(text).prompt) <= remaining).map(
    (text) => ({ ...input, text }),
  );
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
  const { exact, aliases } = indexSubjectNames(
    subjects.map((subject) => ({
      kind: subject.kind,
      name: subject.name,
      aliases: subject.extraction.aliases ?? [],
      subject,
    })),
  );
  const occupied = new Set(
    output.flatMap(({ kind, name }) => {
      const row = exact.get(subjectIdentityKey(kind, name));
      return row ? [row.subject.id] : [];
    }),
  );
  return ({ kind, name }: ExtractedSubject) => {
    const key = subjectIdentityKey(kind, name);
    const direct = exact.get(key);
    if (direct) return direct.subject;
    const match = aliases.get(key)?.subject;
    if (match === undefined || occupied.has(match.id)) return undefined;
    occupied.add(match.id);
    return match;
  };
}

async function affectedAppearances(
  client: PoolClient,
  projectId: string,
  selected: readonly string[],
  extractedIds: readonly string[],
) {
  const { rows } = await client.query<{
    readonly subjectId: string;
    readonly episodeNumber: number;
    readonly extraction: SubjectAppearance | null;
  }>(
    `WITH replaced AS (
       SELECT DISTINCT subject_id FROM mio_drama_episode_subjects
       WHERE project_id=$1 AND episode_id=ANY($2::uuid[]) AND extraction IS NOT NULL
     )
     SELECT s.subject_id AS "subjectId",e.episode_number AS "episodeNumber",
       CASE WHEN s.episode_id=ANY($2::uuid[]) THEN NULL ELSE s.extraction END AS extraction
     FROM mio_drama_episode_subjects s JOIN mio_drama_episodes e
       ON e.project_id=s.project_id AND e.id=s.episode_id
     WHERE s.project_id=$1 AND s.extraction IS NOT NULL AND
       (s.subject_id=ANY($3::uuid[]) OR s.subject_id IN (SELECT subject_id FROM replaced))`,
    [projectId, selected, extractedIds],
  );
  const removed = new Set<string>();
  const retained = new Map<string, OrderedAppearance[]>();
  for (const { subjectId, episodeNumber, extraction } of rows) {
    if (extraction === null) {
      removed.add(subjectId);
      continue;
    }
    if (!retained.has(subjectId)) retained.set(subjectId, []);
    retained.get(subjectId)!.push({ episodeNumber, extraction });
  }
  return { removed, retained };
}

function writeExtractedFacts(
  client: PoolClient,
  id: string,
  fields: ReturnType<typeof acceptSubjectFacts>,
) {
  return client.query(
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
}

function orderedAppearanceFacts(appearances: OrderedAppearance[]) {
  return appearances
    .sort((left, right) => left.episodeNumber - right.episodeNumber)
    .flatMap(({ extraction }) => extraction.facts);
}

async function saveSubjectExtraction(
  client: PoolClient,
  task: SubjectTaskRow,
  output: readonly ExtractedSubject[],
  existing: readonly SubjectRow[],
  selectedEpisodes: readonly Pick<SubjectEpisode, 'id' | 'revision' | 'episodeNumber'>[],
): Promise<readonly ExtractedSubject[]> {
  const match = existingNames(existing, output);
  const episodes = new Map(selectedEpisodes.map((episode) => [episode.id, episode]));
  const selected = [...episodes.keys()];
  const matches = output.map((item) => ({ item, prior: match(item) }));
  const { removed, retained } = await affectedAppearances(
    client,
    task.projectId,
    selected,
    matches.flatMap(({ prior }) => (prior ? [prior.id] : [])),
  );
  const links: { subjectId: string; episodeId: string; extraction: SubjectAppearance | null }[] =
    [];
  const result: ExtractedSubject[] = [];
  for (const { item, prior } of matches) {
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
        episodeNumber: episodes.get(episodeId)!.episodeNumber,
        extraction,
      })),
    ];
    const facts = orderedAppearanceFacts(ordered);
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
    else await writeExtractedFacts(client, id, fields);
    removed.delete(id);
    for (const episodeId of item.episodeIds)
      links.push({ subjectId: id, episodeId, extraction: local.get(episodeId) ?? null });
    const { description, attributes, displayPrompt, artStyle, constraint } = fields;
    result.push({ ...item, name, description, attributes, displayPrompt, artStyle, constraint });
  }
  for (const prior of existing) {
    if (!removed.has(prior.id)) continue;
    const facts = orderedAppearanceFacts(retained.get(prior.id) ?? []);
    const fields = acceptSubjectFacts(prior, preferredSubjectFacts(facts), []);
    await writeExtractedFacts(client, prior.id, fields);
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
