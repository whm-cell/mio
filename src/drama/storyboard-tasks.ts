import { HTTP_STATUS } from '@mio/foundation/http-status';
import type { PoolClient } from 'pg';
import { verifyDramaImportFile } from '../asset-library/project-files.ts';
import type { ProviderPrincipal } from '../providers/contracts.ts';
import { DramaError } from './contracts.ts';
import type { EpisodeRow, ProjectRow } from './contracts.ts';
import { assertProjectActive, checkRevision } from './database.ts';
import type { FrozenChat } from './script-contracts.ts';
import { planStoryboardGeneration, planStoryboardRework, promptBudget } from './storyboard-plan.ts';
import { checkSetRevision } from './storyboard-persistence.ts';
import { freezeTaskShot, shotSubjectMentions, subjectNames } from './storyboard-spec-fields.ts';
import { storyboardGenerateSpec, storyboardReworkSpec } from './storyboard-spec.ts';
import { readStoryboardWorkbookRows } from './storyboard-workbook-source.ts';
import type { ReadStoryboardWorkbook, WorkbookSource } from './storyboard-workbook-source.ts';
import { planWorkbookPrompts, workbookTemplateVersion } from './storyboard-workbook-spec.ts';
import type { SubjectAppearance, SubjectRow } from './subject-contracts.ts';
import { subjectMentionIndex } from './subject-extraction.ts';
import { acceptSubjectFacts, preferredSubjectFacts } from './subject-facts.ts';
import { subjectColumns } from './subjects.ts';
import { STORYBOARD_REWORK_SUBJECT_REFERENCE_LOST } from './storyboard-task-contracts.ts';
import type {
  ExistingShotParameters,
  GenerateStoryboardInput,
  ReworkStoryboardInput,
  StoryboardAllowedFields,
  StoryboardAnalysisResult,
  StoryboardGeneratePlan,
  StoryboardReworkPlan,
  StoryboardTaskAction,
  StoryboardTaskOutput,
  StoryboardTaskPersistence,
  StoryboardTaskPlanBase,
  StoryboardTaskRow,
  StoryboardTaskSnapshot,
  StoryboardTaskSubject,
  StoryboardWorkbookPlan,
} from './storyboard-task-contracts.ts';
import { freezeDramaChat, taskColumns, taskView } from './tasks.ts';
import type { DramaProviders } from './tasks.ts';

function targetShots(current: StoryboardTaskSnapshot['current'], request: ReworkStoryboardInput) {
  if (current === null || current.shots.length === 0) {
    throw new DramaError(HTTP_STATUS.CONFLICT, 'STORYBOARD_REQUIRED');
  }
  if (request.targetShotIds === undefined) return { shots: current.shots.map(freezeTaskShot) };
  const requested = new Set(request.targetShotIds);
  const selected = current.shots.filter((shot) => requested.has(shot.id));
  if (selected.length !== requested.size)
    throw new DramaError(HTTP_STATUS.NOT_FOUND, 'SHOT_NOT_FOUND');
  const shots = selected.map(freezeTaskShot);
  if (request.mode === 'analyze' || shots.length === current.shots.length) return { shots };
  return {
    shots,
    outsideSelection: {
      count: current.shots.length - selected.length,
      durationSeconds: current.shots.reduce(
        (total, shot) => total + (requested.has(shot.id) ? 0 : shot.durationSeconds),
        0,
      ),
    },
  };
}

function checkRequiredSubjects(
  subjects: readonly StoryboardTaskSubject[],
  required: ReadonlySet<string>,
): void {
  const known = new Set(subjects.map((subject) => subject.id));
  if ([...required].some((id) => !known.has(id)))
    throw new DramaError(HTTP_STATUS.CONFLICT, STORYBOARD_REWORK_SUBJECT_REFERENCE_LOST);
}

function scopedFacts(
  subjects: readonly StoryboardTaskSubject[],
  material: string,
  required: ReadonlySet<string>,
  includeEpisode: boolean,
): readonly StoryboardTaskSubject[] {
  const source = material.normalize('NFKC').toLowerCase();
  const names = subjects.map(subjectNames);
  const completeNames = names.flat();
  return subjects.map((subject, index) => {
    const { id, kind, name, revision, inEpisode } = subject;
    if (
      required.has(id) ||
      (includeEpisode && inEpisode) ||
      source.includes(`@[${id}]`) ||
      names[index]!.some((alias) => subjectMentionIndex(source, alias, completeNames) >= 0)
    )
      return subject;
    // Keep the closed R dictionary and admission revision even when dropping unrelated facts.
    return { id, kind, name, ...(revision === undefined ? {} : { revision }) };
  });
}

function planTask(
  base: StoryboardTaskPlanBase,
  loaded: StoryboardTaskSnapshot,
  input: GenerateStoryboardInput | ReworkStoryboardInput,
  snapshot: FrozenChat,
  existingShots: readonly ExistingShotParameters[] | undefined,
  allowedFields: StoryboardAllowedFields | undefined,
  episodeTargetDurationSeconds: number | undefined,
): {
  plan: StoryboardGeneratePlan | StoryboardReworkPlan;
  requiredSubjects: ReadonlySet<string> | undefined;
} {
  if ('mode' in input) {
    const spec = storyboardReworkSpec();
    const fits = promptBudget(snapshot, spec);
    const selection = targetShots(
      loaded.current,
      allowedFields === undefined ? input : { ...input, targetShotIds: Object.keys(allowedFields) },
    );
    const requiredSubjects =
      input.mode === 'execute'
        ? new Set(selection.shots.flatMap((shot) => [...shotSubjectMentions(shot)]))
        : undefined;
    if (requiredSubjects !== undefined) checkRequiredSubjects(base.subjects, requiredSubjects);
    const rich = {
      ...base,
      mode: input.mode,
      ...selection,
      ...(allowedFields === undefined
        ? {}
        : { analysisTaskId: input.analysisTaskId!, allowedFields }),
    };
    const subjects = fits(spec.buildInput({ ...rich, partial: false }))
      ? base.subjects
      : scopedFacts(
          base.subjects,
          base.instruction + '\n' + JSON.stringify(selection.shots),
          new Set(
            selection.shots.flatMap(({ subjectIds, dialogues }) => [
              ...subjectIds,
              ...dialogues.flatMap(({ subjectId }) => (subjectId === undefined ? [] : [subjectId])),
            ]),
          ),
          allowedFields === undefined && input.targetShotIds === undefined,
        );
    const context = { ...rich, subjects };
    return {
      plan: { ...context, chunkEnds: planStoryboardRework(context, snapshot) },
      requiredSubjects,
    };
  }
  const rich = {
    ...base,
    ...(existingShots === undefined ? {} : { existingShots }),
    ...(episodeTargetDurationSeconds === undefined ? {} : { episodeTargetDurationSeconds }),
  };
  const text = loaded.episode.text;
  const spec = storyboardGenerateSpec();
  const fits = promptBudget(snapshot, spec);
  const subjects = fits(spec.buildInput({ ...rich, text }))
    ? base.subjects
    : scopedFacts(
        base.subjects,
        [
          text,
          base.instruction,
          ...(existingShots ?? []).map(({ description }) => description),
        ].join('\n'),
        new Set(),
        true,
      );
  const context = { ...rich, subjects };
  return {
    plan: {
      ...context,
      chunks: planStoryboardGeneration({ ...context, text }, snapshot),
    },
    requiredSubjects: undefined,
  };
}

function sameSource(
  task: StoryboardTaskRow,
  loaded: StoryboardTaskSnapshot | null,
): loaded is StoryboardTaskSnapshot {
  return (
    loaded !== null &&
    loaded.project.status !== 'archived' &&
    loaded.project.revision === task.input.projectRevision &&
    loaded.episode.revision === task.input.episodeRevision &&
    (loaded.current?.id ?? null) === (task.input.current?.id ?? null) &&
    (loaded.current?.revision ?? null) === (task.input.current?.revision ?? null)
  );
}

async function refsStillInProject(
  client: PoolClient,
  task: StoryboardTaskRow,
  output: StoryboardTaskOutput,
): Promise<boolean> {
  const ids =
    'shots' in output
      ? output.shots.flatMap((shot) => shot.subjectIds)
      : 'changes' in output
        ? output.changes.flatMap(({ changes }) => changes.subjectIds ?? [])
        : [];
  if (!ids.length) return true;
  const unique = [...new Set(ids)];
  const found = await client.query(
    'SELECT id FROM mio_drama_subjects WHERE owner_id=$1 AND project_id=$2 AND id=ANY($3::uuid[])',
    [task.ownerId, task.projectId, unique],
  );
  return found.rowCount === unique.length;
}

const subjectScope = 'WHERE s.owner_id=$1 AND s.project_id=$2 ORDER BY s.kind,s.name,s.id';

async function directorSubjects(
  client: PoolClient,
  ownerId: string,
  episode: EpisodeRow,
  useAppearance: boolean,
): Promise<readonly StoryboardTaskSubject[]> {
  const { rows } = await client.query<
    SubjectRow & { inEpisode: boolean; appearance: SubjectAppearance | null }
  >(
    `SELECT ${subjectColumns},COALESCE(es.linked,false) AS "inEpisode",es.appearance
     FROM mio_drama_subjects s
     LEFT JOIN LATERAL (
       SELECT true AS linked,CASE WHEN $4 THEN e.extraction END AS appearance
       FROM mio_drama_episode_subjects e
       WHERE e.owner_id=s.owner_id AND e.project_id=s.project_id
       AND e.episode_id=$3 AND e.subject_id=s.id
     ) es ON true ${subjectScope}`,
    [ownerId, episode.projectId, episode.id, useAppearance],
  );
  return rows.map((subject) => {
    const { id, kind, name, revision, inEpisode, appearance } = subject;
    const aliases = subject.extraction.aliases;
    const { description, attributes, displayPrompt, constraint } =
      appearance === null
        ? subject
        : acceptSubjectFacts(subject, preferredSubjectFacts([...appearance.facts, subject]), []);
    return {
      id,
      kind,
      name,
      revision,
      inEpisode,
      description,
      attributes,
      displayPrompt,
      constraint,
      ...(aliases === undefined ? {} : { aliases }),
    };
  });
}

async function publishedEpisodeDuration(client: PoolClient, ownerId: string, episode: EpisodeRow) {
  if (episode.itemId === null) return undefined;
  const { rows } = await client.query<{ seconds: number | null }>(
    `SELECT r.dialogue_settings->'episodeDurationSeconds' AS seconds
     FROM mio_drama_structures s
     JOIN mio_drama_script_revisions r
       ON r.owner_id=s.owner_id AND r.project_id=s.project_id AND r.revision=s.published_revision
     WHERE s.owner_id=$1 AND s.project_id=$2 AND r.source='publish'
       AND s.published_data @> jsonb_build_object('items',jsonb_build_array(jsonb_build_object('itemId',$3::text)))`,
    [ownerId, episode.projectId, episode.itemId],
  );
  const seconds = rows[0]?.seconds;
  return typeof seconds === 'number' && Number.isInteger(seconds) && seconds > 0 && seconds <= 3600
    ? seconds
    : undefined;
}

async function findStoryboardWorkbook(
  client: PoolClient,
  ownerId: string,
  loaded: StoryboardTaskSnapshot,
): Promise<WorkbookSource> {
  const sourceId = loaded.current?.sourceId;
  if (sourceId == null) throw new DramaError(HTTP_STATUS.CONFLICT, 'STORYBOARD_WORKBOOK_REQUIRED');
  const {
    rows: [source],
  } = await client.query<WorkbookSource>(
    `SELECT asset_id AS "assetId",episode_id AS "episodeId"
     FROM mio_drama_script_sources WHERE owner_id=$1 AND project_id=$2 AND id=$3
     AND kind='xlsx_import' AND (episode_id=$4 OR episode_id IS NULL)`,
    [ownerId, loaded.project.id, sourceId, loaded.episode.id],
  );
  if (source === undefined)
    throw new DramaError(HTTP_STATUS.CONFLICT, 'STORYBOARD_WORKBOOK_REQUIRED');
  return source;
}

async function confirmedReworkFields(
  client: PoolClient,
  ownerId: string,
  loaded: StoryboardTaskSnapshot,
  input: ReworkStoryboardInput,
): Promise<StoryboardAllowedFields> {
  const { episode, project, current } = loaded;
  const { rows } = await client.query<{ output: StoryboardAnalysisResult | null }>(
    `SELECT output FROM mio_drama_tasks WHERE owner_id=$1 AND project_id=$2 AND item_id=$3 AND id=$4
      AND action='storyboard_rework' AND state='succeeded' AND input->>'mode'='analyze'
      AND base_revision=$5 AND input->'current'->>'id'=$6`,
    [ownerId, project.id, episode.id, input.analysisTaskId, input.baseSetRevision, current!.id],
  );
  const analysis = rows[0]?.output;
  const approved = new Map(analysis?.targets.map(({ shotId, fields }) => [shotId, fields]));
  const selected = input.targetShotIds ?? [...approved.keys()];
  if (
    !analysis ||
    analysis.needsClarification ||
    !selected.length ||
    selected.some((id) => !approved.has(id))
  )
    throw new DramaError(HTTP_STATUS.CONFLICT, 'STORYBOARD_REWORK_ANALYSIS_CONFLICT');
  return Object.fromEntries(selected.map((id) => [id, approved.get(id)!]));
}

export class StoryboardTaskStore {
  private readonly storyboards: StoryboardTaskPersistence;
  constructor(storyboards: StoryboardTaskPersistence) {
    this.storyboards = storyboards;
  }

  async create(
    actor: ProviderPrincipal,
    episodeId: string,
    action: StoryboardTaskAction,
    input: GenerateStoryboardInput | ReworkStoryboardInput,
    providers: DramaProviders,
    readWorkbook?: ReadStoryboardWorkbook,
  ) {
    const { db } = this.storyboards;
    const ownerId = actor.userId;
    const scope = `${action}:${episodeId}`;
    const rework = 'mode' in input;
    const workbook = !rework && input.source === 'workbook';
    const ordinary = !rework && !workbook;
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
      const loaded = await this.storyboards.taskSnapshot(client, ownerId, episodeId, {
        readOnly: true,
        includeShots: rework || workbook,
      });
      if (loaded === null) throw new DramaError(HTTP_STATUS.NOT_FOUND, 'EPISODE_NOT_FOUND');
      const { episode, project, current } = loaded;
      assertProjectActive(project.status);
      if (rework && current === null)
        throw new DramaError(HTTP_STATUS.CONFLICT, 'STORYBOARD_REQUIRED');
      checkSetRevision(current, input.baseSetRevision);
      const allowedFields =
        rework && input.analysisTaskId !== undefined
          ? await confirmedReworkFields(client, ownerId, loaded, input)
          : undefined;
      if (ordinary && (episode.status === 'draft' || !episode.text.trim()))
        throw new DramaError(HTTP_STATUS.CONFLICT, 'SCRIPT_REQUIRED');
      const workbookSource = workbook
        ? await findStoryboardWorkbook(client, ownerId, loaded)
        : undefined;
      const subjects = await directorSubjects(client, ownerId, episode, ordinary);
      const style = await db.styleSnapshot(client, ownerId, project.visualStyle);
      if (style === undefined) throw new DramaError(HTTP_STATUS.NOT_FOUND, 'STYLE_NOT_FOUND');
      const existingShots =
        current !== null && ordinary
          ? await this.storyboards.generationParameters(client, current.id)
          : undefined;
      const episodeTargetDurationSeconds = ordinary
        ? await publishedEpisodeDuration(client, ownerId, episode)
        : undefined;
      return {
        loaded,
        subjects,
        style,
        workbookSource,
        existingShots,
        allowedFields,
        episodeTargetDurationSeconds,
      };
    });
    if (source.response !== undefined) return source.response;

    const {
      loaded,
      subjects,
      style,
      workbookSource,
      existingShots,
      allowedFields,
      episodeTargetDurationSeconds,
    } = source;
    const { episode, project, current } = loaded;
    if (workbookSource !== undefined && readWorkbook === undefined)
      throw new DramaError(HTTP_STATUS.SERVICE_UNAVAILABLE, 'ASSET_STORAGE_UNAVAILABLE');
    const workbookRows =
      workbookSource === undefined
        ? undefined
        : await readStoryboardWorkbookRows(
            readWorkbook!,
            ownerId,
            loaded,
            workbookSource,
            subjects,
          );
    const { snapshot, credential } = await freezeDramaChat(providers, actor, input.modelRef);
    const base = {
      projectRevision: project.revision,
      episodeRevision: episode.revision,
      current: current === null ? null : { id: current.id, revision: current.revision },
      context: JSON.stringify({
        projectName: project.name,
        episodeNumber: episode.episodeNumber,
        title: episode.title,
        summary: episode.summary,
        visualStyle: project.visualStyle,
        styleProfile: style.spec?.coreDna ?? style.profile,
        creationMode: project.creationMode,
        aspectRatio: project.aspectRatio,
        language: project.language,
      }),
      subjects,
      instruction: input.instruction ?? '',
    };
    const {
      plan,
      requiredSubjects,
    }: {
      plan: StoryboardGeneratePlan | StoryboardReworkPlan | StoryboardWorkbookPlan;
      requiredSubjects: ReadonlySet<string> | undefined;
    } =
      workbookRows === undefined
        ? planTask(
            base,
            loaded,
            input,
            snapshot,
            existingShots,
            allowedFields,
            episodeTargetDurationSeconds,
          )
        : {
            plan: planWorkbookPrompts(
              {
                ...base,
                subjects: scopedFacts(
                  subjects,
                  '',
                  new Set(workbookRows.rows.flatMap(({ shot }) => shot.subjectIds)),
                  false,
                ),
              },
              workbookRows.rows,
              snapshot,
            ),
            requiredSubjects: undefined,
          };
    const templateVersion =
      workbookRows !== undefined
        ? workbookTemplateVersion
        : action === 'storyboard_generate'
          ? storyboardGenerateSpec().templateVersion
          : storyboardReworkSpec().templateVersion;
    const parameters = [
      ownerId,
      project.id,
      input.requestId,
      current?.revision ?? episode.revision,
      action,
      episodeId,
      snapshot.modelRef,
      templateVersion,
      JSON.stringify(snapshot),
      JSON.stringify(credential),
      JSON.stringify(plan),
    ];

    return db.write(ownerId, (client) =>
      db.replay(client, ownerId, scope, input.requestId, input, async () => {
        await this.checkSource(client, ownerId, episodeId, plan, input, requiredSubjects);
        await db.checkStyleRevision(client, ownerId, project.visualStyle, style.revision);
        if (workbookRows !== undefined)
          await verifyDramaImportFile(
            client,
            ownerId,
            project.id,
            workbookRows.assetId,
            workbookRows.file,
          );
        const { rows } = await client.query<StoryboardTaskRow>(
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
    episodeId: string,
    plan: StoryboardTaskPlanBase,
    input: GenerateStoryboardInput | ReworkStoryboardInput,
    requiredSubjects: ReadonlySet<string> | undefined,
  ) {
    const { rows } = await client.query<{
      projectId: string;
      status: ProjectRow['status'];
      projectRevision: number;
      episodeRevision: number;
      setId: string | null;
      setRevision: number | null;
    }>(
      `SELECT p.id AS "projectId",p.status,p.revision AS "projectRevision",
        e.revision AS "episodeRevision",v.id AS "setId",v.revision AS "setRevision"
        FROM mio_drama_episodes e JOIN mio_drama_projects p ON p.id=e.project_id AND p.owner_id=e.owner_id
        LEFT JOIN mio_drama_storyboard_sets v ON v.episode_id=e.id AND v.is_current
        WHERE e.owner_id=$1 AND e.id=$2 FOR UPDATE OF e`,
      [ownerId, episodeId],
    );
    const source = rows[0];
    if (source === undefined) throw new DramaError(HTTP_STATUS.NOT_FOUND, 'EPISODE_NOT_FOUND');
    assertProjectActive(source.status);
    if ('mode' in input && source.setId === null)
      throw new DramaError(HTTP_STATUS.CONFLICT, 'STORYBOARD_REQUIRED');
    checkRevision(source.projectRevision, plan.projectRevision);
    checkRevision(source.episodeRevision, plan.episodeRevision);
    if (source.setId !== (plan.current?.id ?? null))
      throw new DramaError(HTTP_STATUS.CONFLICT, 'REVISION_CONFLICT');

    const current = source.setRevision === null ? null : { revision: source.setRevision };
    if (requiredSubjects === undefined) checkSetRevision(current, input.baseSetRevision);
    const { rows: subjects } = await client.query<StoryboardTaskSubject>(
      `SELECT id,kind,name,revision FROM mio_drama_subjects s ${subjectScope}`,
      [ownerId, source.projectId],
    );
    if (requiredSubjects !== undefined) {
      // Removing a mentioned subject also advances the current set revision.
      checkRequiredSubjects(subjects, requiredSubjects);
      checkSetRevision(current, input.baseSetRevision);
    }
    if (
      subjects.length !== plan.subjects.length ||
      subjects.some(({ id, kind, name, revision }, index) => {
        const frozen = plan.subjects[index]!;
        return (
          id !== frozen.id ||
          kind !== frozen.kind ||
          name !== frozen.name ||
          revision !== frozen.revision
        );
      })
    )
      throw new DramaError(HTTP_STATUS.CONFLICT, 'REVISION_CONFLICT');
  }

  settle(
    session: PoolClient,
    task: StoryboardTaskRow,
    state: 'succeeded' | 'failed' | 'unknown',
    output: StoryboardTaskOutput | null,
    error: string | null,
    errorMessage: string | null,
  ) {
    return this.storyboards.db.writeOnSession(session, task.ownerId, async (client) => {
      let finalState: StoryboardTaskRow['state'] = state;
      let finalError = error;
      let revision: number | null = null;
      let result = output;
      if (state === 'succeeded' && output !== null) {
        const loaded = await this.storyboards.taskSnapshot(client, task.ownerId, task.itemId, {
          includeShots: 'changes' in output,
        });
        if (!sameSource(task, loaded) || !(await refsStillInProject(client, task, output))) {
          finalState = 'conflicted';
          finalError = 'REVISION_CONFLICT';
        } else if ('shots' in output) {
          const {
            id,
            version,
            revision: setRevision,
          } = await this.storyboards.createVersion(
            client,
            task.ownerId,
            loaded.episode,
            loaded.current,
            output.shots,
          );
          result = { ...output, storyboardSet: { id, version, revision: setRevision } };
          revision = setRevision;
        } else if ('changes' in output) {
          const {
            id,
            version,
            revision: setRevision,
          } = await this.storyboards.applyTaskChanges(
            client,
            task.ownerId,
            loaded.episode,
            loaded.current!,
            output.changes,
          );
          result = { ...output, storyboardSet: { id, version, revision: setRevision } };
          revision = setRevision;
        } else {
          revision = loaded.current?.revision ?? null;
        }
      }
      await client.query(
        `UPDATE mio_drama_tasks SET state=$3,output=$4,error_code=$5,settled_revision=$6,error_message=$7 WHERE owner_id=$1 AND id=$2`,
        [
          task.ownerId,
          task.id,
          finalState,
          result === null ? null : JSON.stringify(result),
          finalError,
          revision,
          finalState === 'failed' ? errorMessage : null,
        ],
      );
    });
  }
}
