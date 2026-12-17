import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, it, onTestFinished, vi } from 'vitest';
import type { EpisodeRow, ProjectRow } from '../../src/drama/contracts.ts';
import type { ShotCandidateRow, ShotRow } from '../../src/drama/storyboard-contracts.ts';
import type { CandidateRow, SubjectRow } from '../../src/drama/subject-contracts.ts';
import { SubjectImageStore } from '../../src/drama/subject-images.ts';
import { dramaFixture } from './fixture.ts';
import {
  storyboardHeaders,
  storyboardShotRow,
  storyboardWorkbook,
} from './import-formats-fixture.ts';

let f: Awaited<ReturnType<typeof dramaFixture>>;
let modelRef: string;
const submissions: string[] = [];
const ready = new Set<string>();
const queries: string[] = [];
const heldQuery = new Map<string, Promise<void>>();

beforeAll(async () => {
  f = await dramaFixture({ images: true, imports: true });
  modelRef = await f.imageModel(f.owner.userId, 'image-kling-v3');
  f.imageTransport.mockImplementation(async (url, options) => {
    const endpoint = new URL(String(url));
    if (options?.method === 'POST') {
      expect(endpoint.pathname).toBe('/kling/v1/images/generations');
      const id = `retry-fixture-${submissions.length + 1}`;
      submissions.push(id);
      return Response.json({ code: 0, data: { task_id: id } });
    }
    const id = endpoint.pathname.split('/').at(-1)!;
    expect(submissions).toContain(id);
    queries.push(id);
    await heldQuery.get(id);
    if (!ready.has(id))
      return Response.json({
        code: 0,
        message: 'success',
        data: { task_id: id, task_status: 'failed', task_status_msg: '当前参数无法生成图片' },
      });
    return Response.json({
      code: 0,
      data: {
        task_id: id,
        task_status: 'succeed',
        task_result: { images: [{ url: 'https://cdn.kling.example/recovered.png' }] },
      },
    });
  });
}, 45_000);
afterAll(async () => f?.close());

function request() {
  return { requestId: randomUUID() };
}

const api = (path: string, body?: unknown, method?: string) =>
  f.api('/api/v1' + path, body, f.owner.cookie, method);

async function json<T>(response: Response, status = 200): Promise<T> {
  expect(response.status, await response.clone().text()).toBe(status);
  return response.json() as Promise<T>;
}

async function scene() {
  const project = await json<ProjectRow>(
    await api('/drama-projects', {
      ...request(),
      name: '恢复',
      aspectRatio: '16:9',
      creationMode: 'dialogue',
      visualStyle: '水彩',
    }),
    201,
  );
  const episode = await json<EpisodeRow>(
    await api(`/drama-projects/${project.id}/episodes`, {
      ...request(),
      episodeNumber: 1,
      title: '第一集',
    }),
    201,
  );
  return { project, episode };
}

async function shot(episodeId: string, shotNumber = 1, baseRevision?: number) {
  return json<ShotRow & { setRevision: number }>(
    await api(`/drama-episodes/${episodeId}/shots`, {
      ...request(),
      shotNumber,
      description: `镜头 ${shotNumber}`,
      framing: '中景',
      cameraMotion: '固定机位',
      angle: '平视拍摄',
      composition: '中心构图',
      durationSeconds: 4,
      ...(baseRevision === undefined ? {} : { baseRevision }),
    }),
    201,
  );
}

interface ImageItem {
  status: string;
  jobId: string | null;
  errorCode: string | null;
  candidateIds: string[];
}

interface Task {
  id: string;
  state: string;
  output: ImageItem[] | null;
}

interface ImageView {
  jobId: string;
  status: string;
  assetIds: string[];
}

function taskPath(projectId: string, id: string) {
  return `/drama-projects/${projectId}/tasks/${id}`;
}

function readTask(projectId: string, id: string, state: 'failed' | 'succeeded' | 'conflicted') {
  return vi.waitFor(
    async () => {
      const result = await json<Task>(await api(taskPath(projectId, id)));
      expect(result.state).toBe(state);
      return result;
    },
    { timeout: 6000 },
  );
}

async function recover(jobId: string) {
  const { rows } = await f.pool.query<{ upstream_task_id: string }>(
    'SELECT upstream_task_id FROM mio_image_jobs WHERE owner_id=$1 AND id=$2',
    [f.owner.userId, jobId],
  );
  const upstreamId = rows[0]!.upstream_task_id;
  expect(submissions).toContain(upstreamId);
  const countBefore = submissions.length;
  const queriesBefore = queries.filter((id) => id === upstreamId).length;
  ready.add(upstreamId);
  const path = '/compute/images/' + jobId;
  expect(await json(await api(path + '/recover', {}), 202)).toMatchObject({ jobId });
  const result = await vi.waitFor(
    async () => {
      const view = await json<ImageView>(await api(path));
      expect(view.status).toBe('completed');
      return view;
    },
    { timeout: 6000 },
  );
  expect(result.jobId).toBe(jobId);
  expect(submissions).toHaveLength(countBefore);
  expect(queries.filter((id) => id === upstreamId).length).toBeGreaterThan(queriesBefore);
  expect(result.assetIds).toHaveLength(1);
  return result.assetIds[0]!;
}

function watchDispatch() {
  const wake = vi.spyOn(f.drama, 'wake');
  onTestFinished(() => wake.mockRestore());
  return wake;
}

function startImage(path: string, baseRevision: number) {
  return api(path, { ...request(), baseRevision, modelRef, parameters: { async: true } });
}

async function recoveredGeneration(jobId: string) {
  const { rows } = await f.pool.query<{ created_at: Date }>(
    `SELECT a.created_at FROM mio_image_outputs o JOIN mio_assets a ON a.id=o.asset_id
     WHERE o.job_id=$1 AND o.output_index=0`,
    [jobId],
  );
  return {
    modelRef,
    modelName: 'image-kling-v3',
    ratio: null,
    resolution: null,
    references: [],
    completedAt: rows[0]!.created_at.toISOString(),
  };
}

async function historyFor(jobId: string) {
  const { rows } = await f.pool.query(
    `SELECT asset_id,output_index,source_deleted,context_type FROM mio_asset_history
     WHERE owner_id=$1 AND producer_kind='image' AND business_task_id=$2 ORDER BY output_index`,
    [f.owner.userId, jobId],
  );
  return rows;
}

function createSubject(projectId: string) {
  return api(`/drama-projects/${projectId}/subjects`, {
    ...request(),
    kind: 'character',
    name: '阿青',
    displayPrompt: '蓝色长衫',
  });
}

it.each(['unchanged', 'edited'] as const)(
  'attaches one recovered image without a second generation or history when its shot was %s',
  async (change) => {
    const { project, episode } = await scene();
    const initial = await shot(episode.id);
    const path = '/drama-shots/' + initial.id;
    const accepted = await json<Task>(
      await startImage(path + '/image-generations', initial.revision),
      202,
    );
    const failed = await readTask(project.id, accepted.id, 'failed');
    expect(failed).toMatchObject({ errorMessage: '当前参数无法生成图片' });
    expect(failed.output).toEqual([
      expect.objectContaining({
        status: 'failed',
        errorCode: 'IMAGE_QUERY_FAILED',
        errorMessage: '当前参数无法生成图片',
        candidateIds: [],
      }),
    ]);
    const jobId = failed.output![0]!.jobId!;
    if (change === 'edited')
      await json(
        await api(
          path,
          { ...request(), baseRevision: initial.revision, description: '修订' },
          'PATCH',
        ),
      );
    const assetId = await recover(jobId);
    const attached = await readTask(project.id, accepted.id, 'succeeded');
    const candidates = await json<{ revision: number; items: ShotCandidateRow[] }>(
      await api(path + '/candidates'),
    );
    expect(candidates.revision).toBe(initial.revision + (change === 'edited' ? 2 : 1));
    expect(attached).toMatchObject({ errorMessage: null });
    expect(attached.output).toEqual([
      expect.objectContaining({
        status: 'succeeded',
        errorMessage: null,
        jobId,
        candidateIds: [candidates.items[0]!.id],
      }),
    ]);
    expect(candidates.items).toEqual([
      expect.objectContaining({
        assetId,
        taskId: accepted.id,
        outputIndex: 0,
        source: 'generated',
        generation: await recoveredGeneration(jobId),
      }),
    ]);
    const history = await json<{ items: unknown[] }>(await api(path + '/generation-history'));
    expect(history.items).toHaveLength(1);
    expect(await historyFor(jobId)).toEqual([
      { asset_id: assetId, output_index: 0, source_deleted: false, context_type: 'drama_shot' },
    ]);
  },
  30_000,
);

it('updates only the recovered target of a partially failed episode image batch', async () => {
  const { project, episode } = await scene();
  const first = await shot(episode.id);
  const second = await shot(episode.id, 2, first.setRevision);
  const countBefore = submissions.length;
  const upstreamIds = [countBefore + 1, countBefore + 2].map((n) => `retry-fixture-${n}`);
  ready.add(upstreamIds[0]!);
  const accepted = await json<Task>(
    await startImage(`/drama-episodes/${episode.id}/image-generations`, second.setRevision),
    202,
  );
  // The episode dispatches its shots serially. Make each persisted first query due
  // before waiting for the next shot, while retaining the real submission and polling path.
  for (const upstreamId of upstreamIds) {
    await vi.waitFor(
      async () => {
        const owner = f.owner.userId;
        const result = await f.pool.query(
          'SELECT id FROM mio_image_jobs WHERE owner_id=$1 AND upstream_task_id=$2',
          [owner, upstreamId],
        );
        expect(result.rowCount).toBe(1);
        await f.pool.query(
          `UPDATE mio_image_jobs SET next_query_at=statement_timestamp()
         WHERE owner_id=$1 AND upstream_task_id=$2 AND state='submitted'
           AND next_query_at>statement_timestamp()`,
          [owner, upstreamId],
        );
      },
      { timeout: 6000 },
    );
  }
  const { output } = await readTask(project.id, accepted.id, 'failed');
  expect(output).toEqual([
    expect.objectContaining({
      shotId: first.id,
      status: 'succeeded',
      candidateIds: [expect.any(String)],
    }),
    expect.objectContaining({
      shotId: second.id,
      status: 'failed',
      errorCode: 'IMAGE_QUERY_FAILED',
      candidateIds: [],
    }),
  ]);
  expect(submissions.slice(countBefore)).toEqual(upstreamIds);
  const secondJob = output![1]!.jobId!;
  const assetId = await recover(secondJob);
  const attached = await readTask(project.id, accepted.id, 'succeeded');
  expect(attached.output![0]).toEqual(output![0]);
  const firstCandidates = await json<{ items: ShotCandidateRow[] }>(
    await api(`/drama-shots/${first.id}/candidates`),
  );
  expect(firstCandidates.items.map(({ id }) => id)).toEqual(output![0]!.candidateIds);
  const secondCandidates = await json<{ items: ShotCandidateRow[] }>(
    await api(`/drama-shots/${second.id}/candidates`),
  );
  expect(secondCandidates.items).toEqual([
    expect.objectContaining({
      assetId,
      taskId: accepted.id,
      outputIndex: 0,
      generation: await recoveredGeneration(secondJob),
    }),
  ]);
  expect(attached.output![1]!.candidateIds).toEqual([secondCandidates.items[0]!.id]);
  expect(await historyFor(output![0]!.jobId!)).toHaveLength(1);
  expect(await historyFor(secondJob)).toHaveLength(1);
}, 30_000);

it('attaches the same original job to a failed subject task and produces one U1 row', async () => {
  const { project } = await scene();
  const subject = await json<SubjectRow>(await createSubject(project.id), 201);
  const path = `/drama-subjects/${subject.id}`;
  const wake = watchDispatch();
  const accepted = await json<Task>(await startImage(path + '/generations', subject.revision), 202);
  const { output } = await readTask(project.id, accepted.id, 'failed');
  expect(wake).toHaveBeenCalledWith('dispatch');
  expect(output![0]).toMatchObject({
    errorCode: 'IMAGE_QUERY_FAILED',
    errorMessage: '当前参数无法生成图片',
    candidateIds: [],
  });
  const jobId = output![0]!.jobId!;
  const finish = SubjectImageStore.prototype.finishTarget;
  const interrupted = vi
    .spyOn(SubjectImageStore.prototype, 'finishTarget')
    .mockImplementation(async function (this: SubjectImageStore, ...args) {
      await finish.apply(this, args);
      throw new Error('fixture interrupted after the candidate commit');
    });
  try {
    const assetId = await recover(jobId);
    const attached = await readTask(project.id, accepted.id, 'succeeded');
    expect(interrupted).toHaveBeenCalledTimes(1);
    const candidates = await json<{ items: CandidateRow[] }>(await api(path + '/candidates'));
    expect(candidates.items).toEqual([
      expect.objectContaining({
        assetId,
        taskId: accepted.id,
        outputIndex: 0,
        displayPrompt: '蓝色长衫',
        generation: { ...(await recoveredGeneration(jobId)), generationMode: 'single' },
      }),
    ]);
    expect(attached.output![0]).toMatchObject({ jobId, candidateIds: [candidates.items[0]!.id] });
    expect(await historyFor(jobId)).toEqual([
      { asset_id: assetId, output_index: 0, source_deleted: false, context_type: 'drama_subject' },
    ]);
    for (const staleState of ['running', 'unknown']) {
      // A previous worker had separate output and parent state commits.
      await f.pool.query('UPDATE mio_drama_tasks SET state=$1 WHERE id=$2', [
        staleState,
        accepted.id,
      ]);
      expect(await readTask(project.id, accepted.id, 'succeeded')).toEqual(attached);
    }
    expect(interrupted).toHaveBeenCalledTimes(1);
    expect(await historyFor(jobId)).toHaveLength(1);
  } finally {
    interrupted.mockRestore();
  }
}, 30_000);

it('marks the late U1 history when the subject was deleted before its first native failure', async () => {
  const { project } = await scene();
  const subject = await json<SubjectRow>(await createSubject(project.id), 201);
  const path = `/drama-subjects/${subject.id}`;
  const upstreamId = `retry-fixture-${submissions.length + 1}`;
  const firstQuery = Promise.withResolvers<void>();
  heldQuery.set(upstreamId, firstQuery.promise);
  let accepted: Task;
  try {
    accepted = await json<Task>(await startImage(path + '/generations', subject.revision), 202);
    await vi.waitFor(() => expect(queries).toContain(upstreamId), { timeout: 6000 });
    await json(await api(path, { baseRevision: subject.revision }, 'DELETE'));
  } finally {
    heldQuery.delete(upstreamId);
    firstQuery.resolve();
  }
  const { output } = await readTask(project.id, accepted.id, 'conflicted');
  const jobId = output![0]!.jobId!;
  expect(await historyFor(jobId)).toEqual([]);
  const assetId = await recover(jobId);
  await vi.waitFor(
    async () => {
      expect(await historyFor(jobId)).toEqual([
        { asset_id: assetId, output_index: 0, source_deleted: true, context_type: 'drama_subject' },
      ]);
    },
    { timeout: 6000 },
  );
  const settled = await readTask(project.id, accepted.id, 'conflicted');
  expect(settled.output![0]).toMatchObject({ jobId, candidateIds: [] });
}, 30_000);

it.each(['deleted', 'switched', 'archived'] as const)(
  'retains the original history without attaching a recovered image when its shot was %s',
  async (change) => {
    const { project, episode } = await scene();
    const initial = await shot(episode.id);
    const path = `/drama-shots/${initial.id}`;
    const wake = watchDispatch();
    const accepted = await json<Task>(
      await startImage(path + '/image-generations', initial.revision),
      202,
    );
    const { output } = await readTask(project.id, accepted.id, 'failed');
    expect(wake).toHaveBeenCalledWith('dispatch');
    const jobId = output![0]!.jobId!;
    if (change === 'deleted')
      await json(await api(path, { baseRevision: initial.revision }, 'DELETE'));
    if (change === 'switched') {
      const assetId = await f.uploadOriginal(
        '分镜.xlsx',
        'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        storyboardWorkbook([{ name: '01.分集', rows: [storyboardHeaders, storyboardShotRow] }]),
      );
      await json(
        await api(`/drama-episodes/${episode.id}/storyboard/imports`, {
          ...request(),
          baseSetRevision: initial.setRevision,
          assetId,
        }),
        201,
      );
    }
    if (change === 'archived') {
      const current = await json<ProjectRow>(await api(`/drama-projects/${project.id}`));
      await json(
        await api(`/drama-projects/${project.id}`, { baseRevision: current.revision }, 'DELETE'),
      );
    }
    const assetId = await recover(jobId);
    const settled = await readTask(project.id, accepted.id, 'conflicted');
    expect(settled.output![0]).toMatchObject({
      jobId,
      status: 'conflicted',
      errorCode: 'REVISION_CONFLICT',
      candidateIds: [],
    });
    expect(await historyFor(jobId)).toEqual([
      {
        asset_id: assetId,
        output_index: 0,
        source_deleted: change === 'deleted',
        context_type: 'drama_shot',
      },
    ]);
    expect(
      (
        await f.pool.query('SELECT id FROM mio_drama_shot_candidates WHERE task_id=$1', [
          accepted.id,
        ])
      ).rows,
    ).toEqual([]);
  },
  30_000,
);
