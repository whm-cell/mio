import { randomUUID } from 'node:crypto';
import { HttpError } from '@mio/foundation/errors';
import { Client } from 'pg';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { computeSchemaSQL } from '../../src/compute/schema.ts';
import type { AssetObjectStore } from '../../src/assets/contracts.ts';
import { lockAssetOwner } from '../../src/asset-library/references.ts';
import { observeMediaDispatch } from '../../src/drama/media-dispatch.ts';
import { withDramaTaskLock } from '../../src/drama/media-task-lock.ts';
import { syncDramaReferences } from '../../src/drama/references.ts';
import { ShotMediaRunner } from '../../src/drama/shot-media-runner.ts';
import { ShotVideoRunner } from '../../src/drama/shot-video-runner.ts';
import type { DramaVideos, ShotVideoResult } from '../../src/drama/shot-video-contracts.ts';
import type { DramaMedia } from '../../src/drama/shot-media-contracts.ts';
import { emptyCreationForm, shotDirectorMeta } from '../../src/drama/storyboard-contracts.ts';
import type { ShotRow } from '../../src/drama/storyboard-contracts.ts';
import { shotHistoryContext } from '../../src/drama/storyboard-references.ts';
import { SubjectImageRunner } from '../../src/drama/subject-image-runner.ts';
import type { DramaImages } from '../../src/drama/subject-images.ts';
import type { SubjectImageResult, SubjectImageTaskRow } from '../../src/drama/subject-contracts.ts';
import { DramaTaskRunner } from '../../src/drama/task-runner.ts';
import type { DramaProviders } from '../../src/drama/tasks.ts';
import { generationSchemaSQL } from '../../src/generations/schema.ts';
import { IMAGE_GLOBAL_QUOTA, IMAGE_USER_QUOTA } from '../../src/generations/image/contracts.ts';
import type { VideoBusinessHistory } from '../../src/generations/video/business.ts';
import { VIDEO_GLOBAL_QUOTA } from '../../src/generations/video/contracts.ts';
import type { PromptExecution, PromptRuntime } from '../../src/prompts/runner.ts';
import { dramaFixture } from './fixture.ts';
import { episodeDraft, scriptBlueprint } from './script-plan-fixture.ts';

let f: Awaited<ReturnType<typeof dramaFixture>>;
const dispatchLLM = DramaTaskRunner.prototype.round;
const request = () => ({ requestId: randomUUID() });
const modelRef = 'dispatch-fixture';

beforeAll(async () => {
  vi.spyOn(DramaTaskRunner.prototype, 'round').mockResolvedValue();
  f = await dramaFixture();
  await f.pool.query(generationSchemaSQL);
  await f.pool.query(computeSchemaSQL);
}, 45000);
afterAll(async () => f?.close());

async function scene() {
  const ownerId = randomUUID();
  const project = await f.dramaStore.projects.create(ownerId, {
    ...request(),
    name: '调度回归',
    description: '',
    coverAssetId: null,
    narratorVoiceRef: null,
    aspectRatio: '16:9',
    creationMode: 'dialogue',
    visualStyle: '水墨',
    language: 'zh-CN',
    notes: '',
  });
  const episode = await f.dramaStore.episodes.create(ownerId, project.id, {
    ...request(),
    episodeNumber: 1,
    title: '山城',
    summary: '',
  });
  return { ownerId, project, episode };
}
type Scene = Awaited<ReturnType<typeof scene>>;

function createSubject({ ownerId, project }: Scene, name: string) {
  return f.dramaStore.subjects.create(ownerId, project.id, {
    ...request(),
    kind: 'character',
    name,
    description: '探路',
    attributes: {},
    displayPrompt: name,
    generationMode: 'single',
    voiceRef: null,
    materialId: null,
  });
}

async function subjects(scene: Scene, n: number) {
  const batch = [];
  for (let index = 0; index < n; index++) batch.push(await createSubject(scene, '角色 ' + index));
  return batch;
}

const subjectBatch = (scene: Scene, subjectIds: string[]) =>
  f.dramaStore.subjectImages.create(scene.ownerId, scene.project.id, {
    ...request(),
    baseRevision: scene.project.revision,
    modelRef,
    subjectIds,
    onlyWithoutPrimary: false,
    parameters: {},
  });

const task = ({ ownerId, project }: Scene, taskId: string) =>
  f.dramaStore.tasks.get(ownerId, project.id, taskId);

async function inFlight(ownerId: string) {
  const { rows } = await f.pool.query<{ count: number }>(
    `SELECT count(*)::integer AS count
    FROM mio_drama_tasks t CROSS JOIN LATERAL jsonb_path_query(t.output, '$[*] ? (@.status == "processing")')
    WHERE owner_id=$1 AND action IN ('subject_image','subject_edit') AND state IN ('pending','running')`,
    [ownerId],
  );
  return rows[0]!.count;
}

type ImageJob = Awaited<ReturnType<DramaImages['createBusinessImage']>> &
  Awaited<ReturnType<DramaImages['getBusinessImage']>>;
function imageJob(status: ImageJob['status'], assetId?: string) {
  return {
    jobId: randomUUID(),
    status,
    errorCode: null,
    errorMessage: null,
    requestedCount: 1,
    recoverable: false,
    assetIds: assetId === undefined ? [] : [assetId],
    execution: { modelRef: 'fixture', modelName: 'fixture', ratio: null, resolution: null },
    outputs:
      assetId === undefined ? [] : [{ index: 0, assetId, completedAt: '2026-09-23T07:08:26.000Z' }],
  };
}

function imagePorts() {
  const byRequest = new Map<string, ImageJob>();
  const byJob = new Map<string, ImageJob>();
  const saves = new Map<string, number>();
  const create = vi.fn<DramaImages['createBusinessImage']>(async ({ userId }, id) => {
    const job = imageJob('processing');
    expect(await inFlight(userId)).toBeLessThanOrEqual(4);
    saves.set(userId, Math.max(saves.get(userId) ?? 0, await inFlight(userId)));
    byRequest.set(id, job);
    byJob.set(job.jobId, job);
    return job;
  });
  const get = vi.fn<DramaImages['getBusinessImage']>(async (_actor, id) => byJob.get(id)!);
  const find = vi.fn<DramaImages['findImage']>(async (_actor, id) => byRequest.get(id) ?? null);
  const ports: DramaImages = {
    createBusinessImage: create,
    getBusinessImage: get,
    findImage: find,
  };
  return {
    create,
    get,
    find,
    byJob,
    saves,
    round: () => new SubjectImageRunner(f.dramaStore.subjectImages, () => ports).round(),
    finish() {
      for (const [id, job] of byJob) byJob.set(id, { ...job, status: 'completed' });
    },
  };
}

it('caps more than 35 subject targets across batches, observes other active rows, and skips stable progress writes', async () => {
  const a = await scene(),
    b = await scene();
  const many = await subjects(a, 40);
  const batch = await subjectBatch(
    a,
    many.slice(0, 36).map(({ id }) => id),
  );
  const sibling = await subjectBatch(
    a,
    many.slice(36).map(({ id }) => id),
  );
  const queues = [];
  for (let i = 0; i < 21; i++) queues.push((await subjectBatch(a, [many[0]!.id])).id);
  const other = await subjectBatch(b, [(await createSubject(b, '其他用户')).id]);
  const ports = imagePorts();
  const legacyJobs = many.slice(36).map(() => imageJob('processing'));
  for (const job of legacyJobs) ports.byJob.set(job.jobId, job);
  await f.pool.query("UPDATE mio_drama_tasks SET state='running',output=$2 WHERE id=$1", [
    sibling.id,
    JSON.stringify(
      legacyJobs.map(({ jobId }, index) => ({
        subjectId: many[index + 36]!.id,
        jobId,
        status: 'processing',
        errorCode: null,
        candidateIds: [],
      })),
    ),
  ]);

  const writes = vi.spyOn(f.dramaStore.subjectImages, 'saveProgress');
  const startTarget = vi.spyOn(f.dramaStore.subjectImages, 'startTarget');
  try {
    await ports.round();
    expect(ports.get.mock.calls.map(([, id]) => id)).toEqual(legacyJobs.map(({ jobId }) => jobId));
    expect(ports.create.mock.calls.map(([actor]) => actor.userId)).toEqual([b.ownerId]);
    expect(await task(a, batch.id)).toMatchObject({ state: 'pending' });
    expect(await task(b, other.id)).toMatchObject({ state: 'running' });

    writes.mockClear();
    await ports.round();
    expect(writes).not.toHaveBeenCalled();
    expect(await inFlight(a.ownerId)).toBe(4);

    ports.finish();
    await ports.round();
    expect(await inFlight(a.ownerId)).toBe(4);
    startTarget.mockClear();
    writes.mockClear();
    await ports.round();
    expect(startTarget).not.toHaveBeenCalled();
    expect(writes).not.toHaveBeenCalled();

    for (let round = 0; round < 12; round++) {
      ports.finish();
      await ports.round();
      expect(await inFlight(a.ownerId)).toBeLessThanOrEqual(4);
      if ((await task(a, batch.id)).state === 'succeeded') break;
    }
    expect(await task(a, sibling.id)).toMatchObject({ state: 'succeeded' });
    expect(await task(a, batch.id)).toMatchObject({ state: 'succeeded' });
    expect(ports.create.mock.calls.filter(([actor]) => actor.userId === a.ownerId)).toHaveLength(
      36,
    );
    expect(ports.saves.get(a.ownerId)).toBe(4);
  } finally {
    writes.mockRestore();
    startTarget.mockRestore();
    await f.pool.query('DELETE FROM mio_drama_tasks WHERE id=ANY($1::uuid[])', [queues]);
  }
});

function pendingSubject(subjectId: string): SubjectImageResult {
  return { subjectId, status: 'pending', jobId: null, candidateIds: [], errorCode: null };
}

it('reserves one remaining subject slot across concurrent task sessions', async () => {
  const s = await scene();
  const rows = await subjects(s, 5);
  const active = await subjectBatch(
    s,
    rows.slice(0, 3).map(({ id }) => id),
  );
  const contenders = await Promise.all(rows.slice(3).map(({ id }) => subjectBatch(s, [id])));
  await f.pool.query("UPDATE mio_drama_tasks SET state='running',output=$2 WHERE id=$1", [
    active.id,
    JSON.stringify(
      rows.slice(0, 3).map(({ id }) => ({ ...pendingSubject(id), status: 'processing' })),
    ),
  ]);
  const { rows: candidateTasks } = await f.pool.query<SubjectImageTaskRow>(
    `SELECT id,owner_id AS "ownerId", project_id AS "projectId",state,input
      FROM mio_drama_tasks WHERE id=ANY($1::uuid[])`,
    [contenders.map(({ id }) => id)],
  );
  const start = f.dramaStore.subjectImages;
  try {
    await Promise.all(
      candidateTasks.map((row) =>
        withDramaTaskLock(start.subjects.db.pool, row.id, async (client) => {
          const target = row.input[0]!;
          await start.startTarget(client, row, target, [pendingSubject(target.subjectId)], 4);
        }),
      ),
    );
    expect(await inFlight(s.ownerId)).toBe(4);
  } finally {
    await f.pool.query('DELETE FROM mio_drama_tasks WHERE owner_id=$1', [s.ownerId]);
  }
});

it('reads each new admission from the live limit and settles previously admitted subject images', async () => {
  const s = await scene();
  const batch = await subjectBatch(
    s,
    (await subjects(s, 10)).map(({ id }) => id),
  );
  const ports = imagePorts();
  ports.create.mockImplementation(async () => {
    const job = imageJob('processing');
    ports.byJob.set(job.jobId, job);
    return job;
  });
  let concurrency = 2;
  const runner = new SubjectImageRunner(
    f.dramaStore.subjectImages,
    () => ({
      createBusinessImage: ports.create,
      getBusinessImage: ports.get,
      findImage: ports.find,
    }),
    () => concurrency,
  );
  const queries = vi.spyOn(Client.prototype, 'query');
  try {
    await runner.round();
    expect(ports.create).toHaveBeenCalledTimes(2);
    expect(await inFlight(s.ownerId)).toBe(2);

    concurrency = 6;
    await runner.round();
    expect(ports.create).toHaveBeenCalledTimes(6);
    expect(await inFlight(s.ownerId)).toBe(6);

    const observing = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    ports.get.mockClear().mockImplementationOnce(async (_actor, id) => {
      observing.resolve();
      await resume.promise;
      return ports.byJob.get(id)!;
    });
    const lowering = runner.round();
    try {
      await Promise.race([observing.promise, lowering]);
      expect(ports.get).toHaveBeenCalledOnce();
      concurrency = 2;
      for (const [id, job] of [...ports.byJob].slice(0, 4))
        ports.byJob.set(id, { ...job, status: 'completed' });
    } finally {
      resume.resolve();
      await lowering;
    }
    expect(ports.get.mock.calls.map(([, id]) => id)).toEqual([...ports.byJob.keys()]);
    expect(ports.create).toHaveBeenCalledTimes(6);
    expect(await inFlight(s.ownerId)).toBe(2);

    for (const count of [8, 10, 10]) {
      ports.finish();
      await runner.round();
      expect(ports.create).toHaveBeenCalledTimes(count);
      expect(await inFlight(s.ownerId)).toBeLessThanOrEqual(2);
    }
    const result = await task(s, batch.id);
    expect(result.state).toBe('succeeded');
    expect((result.output as SubjectImageResult[]).map(({ status }) => status)).toEqual(
      Array.from({ length: 10 }, () => 'succeeded'),
    );
    expect(new Set(ports.create.mock.calls.map(([, requestId]) => requestId)).size).toBe(10);
    expect(
      queries.mock.calls.some(
        ([sql]) => typeof sql === 'string' && sql.includes('mio_admin_global_settings'),
      ),
    ).toBe(false);
  } finally {
    queries.mockRestore();
  }
});

it('checks a lower subject image limit after waiting for the owner lock', async () => {
  const s = await scene();
  const batch = await subjectBatch(
    s,
    (await subjects(s, 3)).map(({ id }) => id),
  );
  const ports = imagePorts();
  let concurrency = 2;
  const runner = new SubjectImageRunner(
    f.dramaStore.subjectImages,
    () => ({
      createBusinessImage: ports.create,
      getBusinessImage: ports.get,
      findImage: ports.find,
    }),
    () => concurrency,
  );
  await runner.round();
  expect(ports.create).toHaveBeenCalledTimes(2);

  const locker = await f.pool.connect();
  let admission: Promise<void> | undefined;
  try {
    await locker.query('BEGIN');
    await lockAssetOwner(locker, s.ownerId);
    const { rows } = await locker.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
    concurrency = 6;
    admission = runner.round();
    let blocked = false;
    for (let attempt = 0; attempt < 60 && !blocked; attempt++) {
      const wait = await f.pool.query<{ blocked: boolean }>(
        'SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE $1::int=ANY(pg_blocking_pids(pid))) AS blocked',
        [rows[0]!.pid],
      );
      blocked = wait.rows[0]!.blocked;
    }
    expect(blocked).toBe(true);
    concurrency = 2;
  } finally {
    try {
      await locker.query('ROLLBACK');
    } finally {
      locker.release();
      await admission;
    }
  }
  expect(ports.create).toHaveBeenCalledTimes(2);
  expect(await inFlight(s.ownerId)).toBe(2);
  expect((await task(s, batch.id)).output).toEqual([
    expect.objectContaining({ status: 'processing' }),
    expect.objectContaining({ status: 'processing' }),
    expect.objectContaining({ status: 'pending' }),
  ]);

  ports.finish();
  await runner.round();
  expect(ports.create).toHaveBeenCalledTimes(3);
  ports.finish();
  await runner.round();
  expect(await task(s, batch.id)).toMatchObject({ state: 'succeeded' });
});

it('bounds each new subject dispatch round even when upstream reports capacity exhaustion or settles immediately', async () => {
  const s = await scene();
  const batch = await subjectBatch(
    s,
    (await subjects(s, 36)).map(({ id }) => id),
  );
  const ports = imagePorts();
  ports.create.mockRejectedValue(new HttpError(429, 'UPSTREAM_CAPACITY'));
  await ports.round();
  expect(ports.create).toHaveBeenCalledTimes(4);
  expect(ports.find).toHaveBeenCalledTimes(4);
  expect(await inFlight(s.ownerId)).toBe(0);
  const { output } = await task(s, batch.id);
  expect((output as SubjectImageResult[]).every(({ status }) => status === 'pending')).toBe(true);
  ports.create.mockReset().mockImplementation(async () => imageJob('completed'));
  await ports.round();
  expect(ports.create).toHaveBeenCalledTimes(4);
  for (let wave = 1; wave < 9; wave++) await ports.round();
  expect(ports.create).toHaveBeenCalledTimes(36);
  expect(await task(s, batch.id)).toMatchObject({ state: 'succeeded' });
});

it.each([429, 503, 400, 404, 409, 413, 422])(
  'only returns a rejected %s admission to pending after confirming an empty receipt',
  async (status) => {
    const start = vi.fn(async () => {
      throw new HttpError(status, 'FIXTURE_ADMISSION', 'internal only', {
        publicMessage: '请减少参考图片',
      });
    });
    const lookup = vi.fn(async () => null);
    await expect(observeMediaDispatch(start, lookup, 'UNKNOWN')).resolves.toEqual({
      job: null,
      status: status === 429 || status === 503 ? 'pending' : 'failed',
      errorCode: 'FIXTURE_ADMISSION',
      errorMessage: status === 429 || status === 503 ? null : '请减少参考图片',
    });
    expect(start).toHaveBeenCalledOnce();
    expect(lookup).toHaveBeenCalledOnce();
    const existingReceipt = { id: randomUUID() };
    await expect(
      observeMediaDispatch(start, async () => existingReceipt, 'UNKNOWN'),
    ).resolves.toEqual({ job: existingReceipt });
  },
);

it('never converts a failed receipt lookup or an interrupted no-receipt execution into a new admission', async () => {
  const refusal = async () => {
    throw new HttpError(503, 'UPSTREAM_CAPACITY');
  };
  const lookupError = new HttpError(503, 'LOOKUP_UNAVAILABLE');
  await expect(
    observeMediaDispatch(
      refusal,
      async () => {
        throw lookupError;
      },
      'UNKNOWN',
    ),
  ).rejects.toBe(lookupError);
  await expect(observeMediaDispatch(undefined, async () => null, 'UNKNOWN')).resolves.toEqual({
    job: null,
    status: 'unknown',
    errorCode: 'UNKNOWN',
    errorMessage: null,
  });
});

async function insertTask(
  s: Scene,
  action: string,
  input: unknown,
  output: unknown = null,
  state = 'pending',
  itemId: string | null = null,
  revision = 1,
  templateVersion = 'fixture',
) {
  const id = randomUUID();
  await f.pool.query(
    `INSERT INTO mio_drama_tasks(id,owner_id,project_id,request_id,base_revision,action,item_id,state,
      model_ref,template_version,snapshot,credential_snapshot,input,output)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$13,'{}',$11,$12)`,
    [
      id,
      s.ownerId,
      s.project.id,
      randomUUID(),
      revision,
      action,
      itemId,
      state,
      modelRef,
      templateVersion,
      JSON.stringify(input),
      output === null ? null : JSON.stringify(output),
      JSON.stringify(
        action === 'script_confirm' ||
          action === 'subject_extract' ||
          action === 'storyboard_generate'
          ? { contextWindow: 32768, maxOutputTokens: 2048 }
          : {},
      ),
    ],
  );
  return id;
}

it.each([
  'script_confirm',
  'script_resplit',
  'episode_regenerate',
  'script_blueprint_refresh',
  'episode_script_generate',
  'subject_extract',
  'subject_fields',
  'storyboard_generate',
  'storyboard_rework',
] as const)(
  'persists the %s prompt refusal and returns only its public message',
  async (action) => {
    const s = await scene();
    const source = { project: '{}', text: '阿青抵达山城。', instruction: '' };
    const structure = { ...scriptBlueprint, items: [episodeDraft(1)] };
    const plan = {
      script_confirm: source,
      script_resplit: { ...source, blueprint: scriptBlueprint },
      episode_regenerate: { ...source, itemIndex: 0, structure },
      script_blueprint_refresh: { ...source, structure },
      episode_script_generate: { ...source, episode: s.episode },
      subject_extract: { subjects: [], chunks: [{ ...source, episodes: [{ id: s.episode.id }] }] },
      subject_fields: { chunks: [source] },
      storyboard_generate: { instruction: '', chunks: [source.text] },
      storyboard_rework: { mode: 'analyze', instruction: '', shots: [{}], chunkEnds: [1] },
    };
    const id = await insertTask(s, action, plan[action], null, 'pending', s.episode.id);
    await f.pool.query('UPDATE mio_drama_tasks SET snapshot=$2 WHERE id=$1', [
      id,
      { contextWindow: 32768, maxOutputTokens: 2048 },
    ]);
    const errorMessage = '当前模型请求过于频繁';
    const executeStructuredPrompt = vi.fn(async () => ({
      status: 'failed',
      error: 'MODEL_RATE_LIMITED',
      errorMessage,
      observations: [],
    }));
    const runner = new DramaTaskRunner(
      f.dramaStore.tasks,
      { executeStructuredPrompt } as unknown as PromptRuntime,
      {
        selectChat: vi.fn(),
        resolveChat: vi.fn(),
        snapshotAccount: vi.fn(),
        openAccountSnapshot: () => 'fixture',
        assertChatRouteAvailable: vi.fn(),
      },
      f.dramaStore.subjectTasks,
      f.dramaStore.storyboardTasks,
    );
    await dispatchLLM.call(runner);
    expect(await task(s, id)).toMatchObject({
      state: 'failed',
      errorCode: 'MODEL_RATE_LIMITED',
      errorMessage,
      output: null,
    });
    expect(executeStructuredPrompt).toHaveBeenCalledOnce();
  },
);

it('selects only the oldest structured task per owner before limiting a round', async () => {
  const busy = await scene();
  const other = await scene();
  const runner = new DramaTaskRunner(
    f.dramaStore.tasks,
    {} as PromptRuntime,
    {} as DramaProviders,
    f.dramaStore.subjectTasks,
  );
  const interrupted = (s: Scene) => insertTask(s, 'script_confirm', {}, null, 'running');
  try {
    const first = await interrupted(busy);
    await f.pool.query("UPDATE mio_drama_tasks SET error_message='previous' WHERE id=$1", [first]);
    for (let i = 0; i < 20; i++) await interrupted(busy);
    const next = await interrupted(other);
    await dispatchLLM.call(runner);
    for (const [s, id] of [
      [busy, first],
      [other, next],
    ] as const)
      expect(await task(s, id)).toMatchObject({
        state: 'unknown',
        errorCode: 'EXECUTION_INTERRUPTED',
        errorMessage: null,
      });
    const remaining = await f.pool.query(
      "SELECT id FROM mio_drama_tasks WHERE owner_id=$1 AND state='running'",
      [busy.ownerId],
    );
    expect(remaining.rowCount).toBe(20);
  } finally {
    await f.pool.query('DELETE FROM mio_drama_tasks WHERE owner_id=ANY($1::text[])', [
      [busy.ownerId, other.ownerId],
    ]);
  }
});

it('settles a corrupt pending frozen chat binding before credentials or runtime are opened', async () => {
  const s = await scene();
  const id = await insertTask(s, 'subject_extract', { chunks: [{}] });
  expect(
    (
      await f.pool.query(
        "UPDATE mio_drama_tasks SET snapshot=snapshot-'maxOutputTokens' WHERE id=$1 AND state='pending'",
        [id],
      )
    ).rowCount,
  ).toBe(1);
  const executeStructuredPrompt = vi.fn();
  const openAccountSnapshot = vi.fn();
  const runner = new DramaTaskRunner(
    f.dramaStore.tasks,
    { executeStructuredPrompt } as unknown as PromptRuntime,
    {
      selectChat: vi.fn(),
      resolveChat: vi.fn(),
      snapshotAccount: vi.fn(),
      openAccountSnapshot,
      assertChatRouteAvailable: vi.fn(),
    },
    f.dramaStore.subjectTasks,
    f.dramaStore.storyboardTasks,
  );
  const first = f.modelRequests.length;
  await dispatchLLM.call(runner);
  expect(await task(s, id)).toMatchObject({
    state: 'failed',
    errorCode: 'BINDING_REQUIRED',
    observations: [],
  });
  expect(openAccountSnapshot).not.toHaveBeenCalled();
  expect(executeStructuredPrompt).not.toHaveBeenCalled();
  expect(f.modelRequests).toHaveLength(first);
});

it.each([
  [
    'script_confirm',
    {
      text: '阿青抵达山城。',
      project: '{}',
      instruction: '',
      episodeCount: 1,
      episodeDurationSeconds: null,
      previousItems: [],
    },
  ],
  ['subject_extract', null],
  [
    'storyboard_generate',
    { context: '', instruction: '', subjects: [], chunks: ['first', 'second'] },
  ],
] as const)('only requeues %s before the first outbound attempt', async (action, input) => {
  const s = await scene();
  const noRuntime = new HttpError(503, 'PROMPT_RUNTIME_UNAVAILABLE');
  const setup: DramaProviders = {
    selectChat: vi.fn(),
    resolveChat: vi.fn(),
    snapshotAccount: vi.fn(),
    openAccountSnapshot: () => 'fixture',
    assertChatRouteAvailable: vi.fn(),
  };
  const firstValue =
    action === 'script_confirm'
      ? scriptBlueprint
      : action === 'subject_extract'
        ? { output: [], issues: [] }
        : [];
  const plan = input ?? {
    subjects: [],
    chunks: ['阿青抵达山城。', '阿青来到城门。'].map((text) => ({
      text,
      episodes: [{ id: s.episode.id, label: '第一集' }],
      context: '',
      styleProfile: '',
      subject: null,
    })),
  };
  const observation = { status: 200, finish: 'stop' };

  const executeStructuredPrompt = vi.fn(async ({ observe }: PromptExecution) => {
    await observe(observation);
    return { status: 'succeeded', value: firstValue, observations: [observation] };
  });
  const runner = new DramaTaskRunner(
    f.dramaStore.tasks,
    { executeStructuredPrompt } as unknown as PromptRuntime,
    setup,
    f.dramaStore.subjectTasks,
    f.dramaStore.storyboardTasks,
  );
  const templateVersion = `drama.${action}@v${action === 'script_confirm' ? 2 : 1}`;
  const id = await insertTask(s, action, plan, null, 'pending', s.episode.id, 1, templateVersion);
  await f.pool.query("UPDATE mio_drama_tasks SET error_message='previous' WHERE id=$1", [id]);
  executeStructuredPrompt.mockRejectedValueOnce(noRuntime);
  await dispatchLLM.call(runner);
  expect(await task(s, id)).toMatchObject({
    state: 'pending',
    errorCode: null,
    errorMessage: null,
    observations: [],
  });
  expect(executeStructuredPrompt).toHaveBeenCalledTimes(1);
  executeStructuredPrompt
    .mockImplementationOnce(async ({ observe }) => {
      await observe(observation);
      return { status: 'succeeded', value: firstValue, observations: [observation] };
    })
    .mockRejectedValueOnce(noRuntime);
  await dispatchLLM.call(runner);
  expect(await task(s, id)).toMatchObject({
    state: 'unknown',
    errorCode: 'EXECUTION_INTERRUPTED',
    observations: [{ status: 200, finish: 'stop' }],
  });

  const observed = await insertTask(
    s,
    action,
    plan,
    null,
    'pending',
    s.episode.id,
    1,
    templateVersion,
  );
  executeStructuredPrompt.mockImplementationOnce(async ({ observe }) => {
    await observe({ status: 502, finish: 'error' });
    throw noRuntime;
  });
  await dispatchLLM.call(runner);
  expect(await task(s, observed)).toMatchObject({
    state: 'unknown',
    errorCode: 'EXECUTION_INTERRUPTED',
    observations: [{ status: 502, finish: 'error' }],
  });
  await dispatchLLM.call(runner);
  expect(executeStructuredPrompt).toHaveBeenCalledTimes(4);
});

it('settles a filtered empty batch once and lets the following subject batch run', async () => {
  const s = await scene();
  const empty = await f.dramaStore.subjectImages.create(s.ownerId, s.project.id, {
    ...request(),
    baseRevision: s.project.revision,
    modelRef,
    subjectIds: null,
    onlyWithoutPrimary: true,
    parameters: {},
  });
  const following = await subjectBatch(s, [(await createSubject(s, '后续目标')).id]);
  const ports = imagePorts();
  const writes = vi.spyOn(f.dramaStore.subjectImages, 'saveProgress');
  try {
    await ports.round();
    expect(await task(s, empty.id)).toMatchObject({ state: 'succeeded', output: [] });
    expect(await task(s, following.id)).toMatchObject({ state: 'pending' });
    expect(writes).toHaveBeenCalledTimes(1);
    writes.mockClear();
    ports.create.mockResolvedValue(imageJob('completed'));
    await ports.round();
    expect(await task(s, following.id)).toMatchObject({ state: 'succeeded' });
    expect(writes).not.toHaveBeenCalled();
  } finally {
    writes.mockRestore();
  }
});

async function holdCount(id: string) {
  const { rows } = await f.pool.query<{ count: number }>(
    'SELECT count(*)::integer AS count FROM mio_asset_holders WHERE holder_id LIKE $1 OR holder_id LIKE $2',
    ['%/task/' + id, '%/' + id + '/task/%'],
  );
  return rows[0]!.count;
}

it('settles a missing subject output once and releases only that target while others are active', async () => {
  const s = await scene();
  const [missing, other] = await subjects(s, 2);
  const first = missing!,
    second = other!;
  const reference = await f.asset(s.ownerId);
  for (const subject of [first, second])
    await f.dramaStore.subjectMedia.references(s.ownerId, subject.id, {
      baseRevision: subject.revision,
      assetIds: [reference],
      primaryAssetId: null,
    });
  const batch = await subjectBatch(s, [first.id, second.id]);
  expect(await holdCount(batch.id)).toBe(2);
  const image = imagePorts();
  const lost = imageJob('completed', await f.asset(s.ownerId, 'pending'));
  const waiting = imageJob('processing');
  image.byJob.set(waiting.jobId, waiting);
  image.create.mockImplementation(async (_actor, _id, _model, _params, history) =>
    history.context.contextId === first.id ? lost : waiting,
  );
  const finish = vi.spyOn(f.dramaStore.subjectImages, 'finishTarget');
  try {
    await image.round();
    expect(await task(s, batch.id)).toMatchObject({
      state: 'running',
      output: [
        {
          subjectId: first.id,
          jobId: lost.jobId,
          status: 'failed',
          errorCode: 'ASSET_NOT_FOUND',
          candidateIds: [],
        },
        { subjectId: second.id, jobId: waiting.jobId, status: 'processing' },
      ],
    });
    expect(await holdCount(batch.id)).toBe(1);
    await image.round();
    expect(finish).toHaveBeenCalledOnce();
    expect(image.create).toHaveBeenCalledTimes(2);
    image.finish();
    await image.round();
    expect(await task(s, batch.id)).toMatchObject({ state: 'failed' });
    expect(await holdCount(batch.id)).toBe(0);
  } finally {
    finish.mockRestore();
  }
});

function createShot(s: Scene, shotNumber = 1, baseRevision?: number) {
  return f.dramaStore.storyboardEditor.create(s.ownerId, s.episode.id, {
    ...request(),
    ...(baseRevision === undefined ? {} : { baseRevision }),
    fields: {
      shotNumber,
      description: '阿青登山',
      framing: '中景',
      cameraMotion: '固定机位',
      angle: '平视拍摄',
      composition: '中心构图',
      lighting: '',
      ambientSound: '',
      dialogues: [],
      durationSeconds: 4,
      imagePrompt: '',
      videoPrompt: '',
      subjectIds: [],
      creationForm: emptyCreationForm,
      ...shotDirectorMeta({}),
    },
  });
}

function videoHistory(shot: ShotRow): VideoBusinessHistory {
  return {
    context: shotHistoryContext(shot.projectId, shot.id),
    sourceLabel: '镜头生视频',
    sourceSnapshot: { episodeId: shot.episodeId, shotNumber: shot.shotNumber },
  };
}

function mediaJob(assetId: string) {
  return {
    jobId: randomUUID(),
    status: 'succeeded',
    errorCode: null,
    updatedAt: new Date().toISOString(),
    outputs: [{ assetId }],
  };
}

it('resumes a running frame with no receipt and settles a missing output once', async () => {
  const s = await scene();
  const shot = await createShot(s);
  const video = await f.asset(s.ownerId);
  await f.pool.query("UPDATE mio_assets SET content_type='video/mp4' WHERE id=$1", [video]);
  const candidate = await f.dramaStore.storyboardEditor.addCandidate(s.ownerId, shot.id, {
    ...request(),
    baseRevision: shot.revision,
    assetId: video,
    mediaType: 'video',
    source: 'project_upload',
  });
  const frame = await f.dramaStore.shotMediaEdits.createFrame(s.ownerId, shot.id, {
    ...request(),
    baseRevision: candidate.revision,
    candidateId: candidate.id,
    target: { position: 'first' },
  });
  const job = mediaJob(randomUUID());
  const createForBusiness = vi
    .fn(async () => ({ job }))
    .mockRejectedValueOnce(new Error('fixture transport interruption'));
  const source = {
    createForBusiness,
    findForBusiness: vi.fn(async () => null),
  } as unknown as DramaMedia;
  await f.pool.query("UPDATE mio_drama_tasks SET state='running' WHERE id=$1", [frame.jobId]);
  expect(await holdCount(frame.jobId)).toBe(1);
  await f.dramaStore.shotMediaEdits.round(source);
  expect(await f.dramaStore.shotMediaEdits.frame(s.ownerId, shot.id, frame.jobId)).toMatchObject({
    state: 'running',
  });
  expect(await holdCount(frame.jobId)).toBe(1);
  await f.dramaStore.shotMediaEdits.round(source);
  expect(await f.dramaStore.shotMediaEdits.frame(s.ownerId, shot.id, frame.jobId)).toMatchObject({
    state: 'failed',
    errorCode: 'ASSET_NOT_FOUND',
    assetId: null,
    candidateId: null,
  });
  expect(await holdCount(frame.jobId)).toBe(0);
  await f.dramaStore.shotMediaEdits.round(source);
  expect(createForBusiness).toHaveBeenCalledTimes(2);
  expect(createForBusiness.mock.calls[0]).toEqual(createForBusiness.mock.calls[1]);
  expect(source.findForBusiness).toHaveBeenCalledTimes(2);
});

it('resumes a running render with no receipt and settles a missing output once', async () => {
  const s = await scene();
  await createShot(s);
  const episode = (await f.dramaStore.episodes.list(s.ownerId, s.project.id)).items[0]!;
  await f.dramaStore.compositions.startEdit(s.ownerId, episode.id, {
    ...request(),
    baseRevision: episode.revision,
  });
  const input = await f.asset(s.ownerId);
  const composition = await f.dramaStore.compositions.create(s.ownerId, episode.id, {
    ...request(),
    name: '成片',
  });
  const draft = await f.dramaStore.compositions.patch(s.ownerId, composition.id, {
    ...request(),
    baseRevision: composition.revision,
    fields: {
      timeline: [{ kind: 'image', track: 0, assetId: input, startSeconds: 0, durationSeconds: 2 }],
    },
  });
  const render = await f.dramaStore.compositionMedia.createRender(s.ownerId, draft.id, {
    ...request(),
    baseRevision: draft.revision,
  });
  const job = mediaJob(randomUUID());
  const findForBusiness = vi.fn(async () => null);
  const createForBusiness = vi.fn(async () => ({ job }));
  const source = { findForBusiness, createForBusiness } as unknown as DramaMedia;
  await f.pool.query("UPDATE mio_drama_composition_renders SET state='running' WHERE id=$1", [
    render.id,
  ]);
  expect(await holdCount(render.id)).toBe(1);
  await f.dramaStore.compositionMedia.round(source);
  expect(await f.dramaStore.compositionMedia.render(s.ownerId, draft.id, render.id)).toMatchObject({
    state: 'failed',
    errorCode: 'ASSET_NOT_FOUND',
    assetId: null,
  });
  expect(await holdCount(render.id)).toBe(0);
  await f.dramaStore.compositionMedia.round(source);
  expect(findForBusiness).toHaveBeenCalledOnce();
  expect(createForBusiness).toHaveBeenCalledOnce();
});

it('clears unavailable video recovery, releases its input, and does not inspect it on the next round', async () => {
  const s = await scene();
  const shot = await createShot(s);
  const input = await f.asset(s.ownerId);
  const jobId = randomUUID();
  const target = {
    shotId: shot.id,
    revision: shot.revision,
    request: {
      ...request(),
      parameters: { prompt: '阿青登山', firstFrame: { assetId: input } },
      history: videoHistory(shot),
    },
  };
  const id = await insertTask(
    s,
    'shot_video',
    {
      episodeId: s.episode.id,
      setId: shot.setId,
      targets: [target],
      preflight: null,
    },
    [
      {
        shotId: shot.id,
        jobId,
        status: 'processing',
        candidateIds: [],
        errorCode: null,
        recovery: {
          shotRevision: shot.revision,
          nativeState: 'partial',
          observedIndexes: [0],
          candidates: [],
        },
      },
    ],
    'running',
    shot.id,
    shot.revision,
  );
  try {
    await f.dramaStore.compositions.db.write(s.ownerId, (client) =>
      syncDramaReferences(client, s.ownerId, s.project.id, [
        {
          position: {
            kind: 'shot-candidate',
            episodeId: s.episode.id,
            id: shot.id + '/task/' + id,
          },
          assetIds: [input],
        },
      ]),
    );
    const get = vi.fn(async () => ({
      id: jobId,
      state: 'completed',
      outputs: [{ assetId: randomUUID(), status: 'registered', index: 1 }],
      error: null,
      recovery: { available: false },
    }));
    const source = { get } as unknown as DramaVideos;
    const runner = new ShotVideoRunner(f.dramaStore.shotVideos, () => source);
    expect(await holdCount(id)).toBe(1);
    await runner.round();
    expect(await task(s, id)).toMatchObject({
      state: 'failed',
      output: [{ jobId, status: 'failed', errorCode: 'ASSET_NOT_FOUND', candidateIds: [] }],
    });
    const { rows } = await f.pool.query<{ output: ShotVideoResult[] }>(
      'SELECT output FROM mio_drama_tasks WHERE id=$1',
      [id],
    );
    expect(rows[0]!.output[0]).not.toHaveProperty('recovery');
    expect(await holdCount(id)).toBe(0);
    await runner.round();
    expect(get).toHaveBeenCalledOnce();
  } finally {
    await f.pool.query('DELETE FROM mio_drama_tasks WHERE id=$1', [id]);
  }
});

it('defers only an unprepared export with a confirmed empty probe receipt', async () => {
  const s = await scene();
  const assetId = randomUUID(),
    id = randomUUID();
  await f.pool.query(
    "INSERT INTO mio_drama_exports(id,owner_id,project_id,episode_id,source,request_id,snapshot) VALUES ($1,$2,$3,$4,'storyboard',$5,$6)",
    [
      id,
      s.ownerId,
      s.project.id,
      s.episode.id,
      randomUUID(),
      JSON.stringify({
        assets: [{ assetId, key: 'fixture', contentType: 'video/mp4' }],
      }),
    ],
  );
  const sourceProbes = vi.fn(async () => [{ assetId, state: null as string | null }]);
  const createForBusiness = vi.fn(async () => {
    throw new HttpError(503, 'MEDIA_CAPACITY');
  });
  const findForBusiness = vi.fn(async () => null as { status: string } | null);
  const source = { sourceProbes, createForBusiness, findForBusiness } as unknown as DramaMedia;
  const objects = f.objects as unknown as AssetObjectStore;
  const round = () => f.dramaStore.jianyingExports.round(objects, source);
  const current = async () =>
    (
      await f.pool.query(
        `SELECT state,prepared,error_code,
      (next_attempt_at>clock_timestamp()+interval '4 seconds'
        AND next_attempt_at<=clock_timestamp()+interval '5 seconds') AS deferred
      FROM mio_drama_exports WHERE id=$1`,
        [id],
      )
    ).rows[0];
  const due = () =>
    f.pool.query('UPDATE mio_drama_exports SET next_attempt_at=clock_timestamp() WHERE id=$1', [
      id,
    ]);

  await round();
  expect(await current()).toMatchObject({ state: 'pending', prepared: null, deferred: true });
  await round();
  expect(createForBusiness).toHaveBeenCalledOnce();

  await due();
  findForBusiness.mockRejectedValueOnce(new HttpError(503, 'LOOKUP_UNAVAILABLE'));
  await round();
  expect(await current()).toMatchObject({ state: 'running', prepared: null, deferred: false });
  sourceProbes.mockResolvedValueOnce([{ assetId, state: 'running' }]);
  await due();
  await round();
  expect(createForBusiness).toHaveBeenCalledTimes(2);
  expect(createForBusiness.mock.calls[0]).toEqual(createForBusiness.mock.calls[1]);

  sourceProbes.mockResolvedValueOnce([{ assetId, state: 'reconciling' }]);
  await due();
  await round();
  const unknown = { state: 'unknown', prepared: null, error_code: 'JIANYING_PROBE_UNKNOWN' };
  expect(await current()).toMatchObject(unknown);
  await f.dramaStore.jianyingExports.get(s.ownerId, s.episode.id, id);
  sourceProbes.mockRejectedValueOnce(new HttpError(503, 'LOOKUP_UNAVAILABLE'));
  await round();
  expect(await current()).toMatchObject(unknown);
  expect(createForBusiness).toHaveBeenCalledTimes(2);
});

it.each(['shot_image', 'shot_video'] as const)(
  'restores the %s marker to pending after each confirmed refusal',
  async (action) => {
    const s = await scene();
    const shot = await createShot(s);
    const requestId = randomUUID();
    const result = {
      shotId: shot.id,
      status: 'pending',
      jobId: null,
      candidateIds: [],
      errorCode: 'MEDIA_CAPACITY',
      errorMessage: 'previous',
    };
    const target =
      action === 'shot_image'
        ? {
            kind: 'image',
            shotId: shot.id,
            revision: shot.revision,
            requestId,
            parameters: { prompt: '阿青', operation: 'generate' },
            history: {},
          }
        : {
            shotId: shot.id,
            revision: shot.revision,
            request: { requestId, parameters: { prompt: '阿青' }, history: videoHistory(shot) },
          };
    const id = await insertTask(
      s,
      action,
      {
        episodeId: s.episode.id,
        setId: shot.setId,
        targets: [target],
        preflight: null,
      },
      [action === 'shot_image' ? { ...result, kind: 'image' } : result],
      'pending',
      shot.id,
      shot.revision,
    );
    const receipt = imageJob('processing');
    const failure = new HttpError(503, 'MEDIA_CAPACITY', undefined, { publicMessage: '稍后再试' });
    const create = vi.fn(async () => {
      throw failure;
    });
    const find = vi.fn(async () => null as ImageJob | null);
    const get = vi.fn(async () => receipt);
    const source: DramaImages = {
      createBusinessImage: create,
      findImage: find,
      getBusinessImage: get,
    };
    const round =
      action === 'shot_image'
        ? () => new ShotMediaRunner(f.dramaStore.shotMedia, () => source).round()
        : () =>
            new ShotVideoRunner(
              f.dramaStore.shotVideos,
              () =>
                ({
                  createForBusiness: create,
                  findByRequest: async () => {
                    const existing = await find();
                    if (existing !== null)
                      return { id: existing.jobId, state: 'processing', error: null, outputs: [] };
                    return null;
                  },
                  get: async () => ({
                    id: (await get()).jobId,
                    state: 'processing',
                    error: null,
                    outputs: [],
                  }),
                }) as unknown as DramaVideos,
            ).round();

    try {
      await round();
      expect(await task(s, id)).toMatchObject({
        errorMessage: null,
        output: [
          { status: 'pending', jobId: null, errorCode: 'MEDIA_CAPACITY', errorMessage: null },
        ],
      });
      await round();
      expect(await task(s, id)).toMatchObject({
        errorMessage: null,
        output: [
          { status: 'pending', jobId: null, errorCode: 'MEDIA_CAPACITY', errorMessage: null },
        ],
      });
      expect(create).toHaveBeenCalledTimes(2);
      find.mockResolvedValueOnce(receipt);
      await round();
      await round();
      expect(await task(s, id)).toMatchObject({
        errorMessage: null,
        output: [
          { status: 'processing', jobId: receipt.jobId, errorCode: null, errorMessage: null },
        ],
      });
      expect(create).toHaveBeenCalledTimes(3);
      expect(find).toHaveBeenCalledTimes(3);
    } finally {
      await f.pool.query('DELETE FROM mio_drama_tasks WHERE id=$1', [id]);
    }
  },
);

function imageTarget(shot: { id: string; revision: number }) {
  return {
    kind: 'image',
    shotId: shot.id,
    revision: shot.revision,
    ...request(),
    parameters: { prompt: '阿青', operation: 'generate' },
    history: {},
  };
}

it('keeps a definite refusal on both the image edit item and its task', async () => {
  const s = await scene();
  const subject = await createSubject(s, '阿青');
  const shot = await createShot(s);
  const target = imageTarget(shot);
  const edit = await insertTask(s, 'shot_image_edit', {
    episodeId: s.episode.id,
    setId: shot.setId,
    targets: [target],
  });
  const subjectEdit = await insertTask(s, 'subject_edit', [
    {
      ...target,
      subjectId: subject.id,
      revision: subject.revision,
      projectRevision: s.project.revision,
    },
  ]);
  const errorMessage = '当前模型不支持编辑此图';
  const ports = imagePorts();
  ports.create.mockRejectedValue(
    new HttpError(400, 'IMAGE_INPUT_INVALID', 'internal only', { publicMessage: errorMessage }),
  );
  await ports.round();
  await new ShotMediaRunner(f.dramaStore.shotMedia, () => ({
    createBusinessImage: ports.create,
    findImage: ports.find,
    getBusinessImage: ports.get,
  })).round();
  for (const id of [subjectEdit, edit]) {
    expect(await task(s, id)).toMatchObject({
      state: 'failed',
      errorMessage,
      output: [{ status: 'failed', errorCode: 'IMAGE_INPUT_INVALID', errorMessage }],
    });
  }
});

it('shares five shot image slots across an episode and edits and fills only freed slots', async () => {
  const s = await scene();
  const first = await createShot(s);
  const shots = [first];
  for (let i = 2; i <= 7; i++) shots.push(await createShot(s, i, shots.at(-1)!.setRevision));
  const targets = shots.map(imageTarget);
  const input = { episodeId: s.episode.id, setId: first.setId };
  const batch = await insertTask(s, 'shot_image', { ...input, targets: targets.slice(0, 4) });
  const edits = [];
  for (const target of targets.slice(4))
    edits.push(await insertTask(s, 'shot_image_edit', { ...input, targets: [target] }));
  const ports = imagePorts();
  const runner = new ShotMediaRunner(f.dramaStore.shotMedia, () => ({
    createBusinessImage: ports.create,
    getBusinessImage: ports.get,
    findImage: ports.find,
  }));
  const requests = () => ports.create.mock.calls.map(([, requestId]) => requestId);
  try {
    await runner.round();
    expect(requests()).toEqual(targets.slice(0, 5).map((t) => t.requestId));
    await runner.round();
    expect(ports.get).toHaveBeenCalledTimes(5);
    expect(ports.create).toHaveBeenCalledTimes(5);
    for (const [id, job] of [...ports.byJob].slice(0, 2))
      ports.byJob.set(id, { ...job, status: 'completed' });
    await runner.round();
    expect(requests()).toEqual(targets.map((t) => t.requestId));
    expect(await task(s, batch)).toMatchObject({
      output: [
        { status: 'succeeded' },
        { status: 'succeeded' },
        { status: 'processing' },
        { status: 'processing' },
      ],
    });
    ports.finish();
    await runner.round();
    for (const id of [batch, ...edits])
      expect(await task(s, id)).toMatchObject({ state: 'succeeded' });
  } finally {
    await f.pool.query('DELETE FROM mio_drama_tasks WHERE owner_id=$1', [s.ownerId]);
  }
});

it('skips exhausted image quotas, stops on a confirmed 429, and observes lost receipts at capacity', async () => {
  const s = await scene();
  const shot = await createShot(s);
  const targets = [imageTarget(shot), imageTarget(shot), imageTarget(shot)];
  const input = { episodeId: s.episode.id, setId: shot.setId, targets };
  const id = await insertTask(s, 'shot_image', input);
  const create = vi.fn<DramaImages['createBusinessImage']>(async () => imageJob('processing'));
  const find = vi.fn(async () => null);
  const get = vi.fn<DramaImages['getBusinessImage']>(async (_actor, jobId) => ({
    ...imageJob('completed'),
    jobId,
  }));
  const runner = new ShotMediaRunner(f.dramaStore.shotMedia, () => ({
    createBusinessImage: create,
    findImage: find,
    getBusinessImage: get,
  }));
  const group = randomUUID();
  const fill = (owner: string, n: number) =>
    f.pool.query(
      `INSERT INTO mio_image_jobs(id,owner_id,request_id,input_hash,command,state)
     SELECT gen_random_uuid(),$1,gen_random_uuid(),$2,'{}',
       (ARRAY['accepted','materializing'])[1+i%2] FROM generate_series(1,$3::integer) i`,
      [owner, group, n],
    );
  try {
    await fill(s.ownerId, IMAGE_USER_QUOTA);
    await runner.round();
    expect(create).not.toHaveBeenCalled();
    expect(await task(s, id)).toMatchObject({ state: 'pending', output: null });
    await f.pool.query('DELETE FROM mio_image_jobs WHERE input_hash=$1', [group]);
    create.mockRejectedValueOnce(new HttpError(429, 'COMPUTE_QUOTA_EXCEEDED'));
    await runner.round();
    expect(create).toHaveBeenCalledOnce();
    expect(find).toHaveBeenCalledExactlyOnceWith({ userId: s.ownerId }, targets[0]!.requestId);
    await fill(s.ownerId, IMAGE_USER_QUOTA - 1);
    await runner.round();
    expect(create).toHaveBeenCalledTimes(2);
    await fill(randomUUID(), IMAGE_GLOBAL_QUOTA - IMAGE_USER_QUOTA + 1);
    await f.pool.query(
      `UPDATE mio_drama_tasks SET output=jsonb_set(output,'{0,jobId}','null') WHERE id=$1`,
      [id],
    );
    await runner.round();
    await runner.round();
    expect(find).toHaveBeenCalledTimes(2);
    expect(find).toHaveBeenLastCalledWith({ userId: s.ownerId }, targets[0]!.requestId);
    expect(create).toHaveBeenCalledTimes(2);
    expect(await task(s, id)).toMatchObject({
      output: [
        { status: 'unknown', errorCode: 'IMAGE_ADMISSION_UNKNOWN' },
        { status: 'pending' },
        { status: 'pending' },
      ],
    });
    // A recovered native job can finish while its siblings are still waiting for capacity.
    const recovered = randomUUID();
    await f.pool.query(
      `INSERT INTO mio_image_jobs(id,owner_id,request_id,input_hash,command,state)
       VALUES($1,$2,$3,$4,'{}','completed')`,
      [recovered, s.ownerId, targets[0]!.requestId, group],
    );
    await f.pool.query(
      `UPDATE mio_drama_tasks SET output=jsonb_set(output,'{0,jobId}',to_jsonb($2::uuid)) WHERE id=$1`,
      [id, recovered],
    );
    await runner.round();
    expect(get).toHaveBeenCalledExactlyOnceWith({ userId: s.ownerId }, recovered);
    expect(create).toHaveBeenCalledTimes(2);
    expect(await task(s, id)).toMatchObject({
      output: [{ status: 'succeeded' }, { status: 'pending' }, { status: 'pending' }],
    });
  } finally {
    await f.pool.query('DELETE FROM mio_image_jobs WHERE input_hash=$1', [group]);
    await f.pool.query('DELETE FROM mio_drama_tasks WHERE id=$1', [id]);
  }
});

it('rotates past a full page of in-flight shot images without dispatching them again', async () => {
  const s = await scene();
  const shot = await createShot(s);
  const ids = [];
  const seen = new Set<string>();
  const get = vi.fn<DramaImages['getBusinessImage']>(async (_actor, jobId) => {
    seen.add(jobId);
    return { ...imageJob('processing'), jobId };
  });
  const create = vi.fn<DramaImages['createBusinessImage']>();
  const runner = new ShotMediaRunner(f.dramaStore.shotMedia, () => ({
    createBusinessImage: create,
    getBusinessImage: get,
    findImage: async () => null,
  }));
  try {
    for (let i = 0; i < 51; i++) {
      ids.push(
        await insertTask(
          s,
          'shot_image',
          { episodeId: s.episode.id, setId: shot.setId, targets: [imageTarget(shot)] },
          [
            {
              kind: 'image',
              shotId: shot.id,
              status: 'processing',
              jobId: randomUUID(),
              candidateIds: [],
              errorCode: null,
            },
          ],
          'running',
        ),
      );
    }
    await f.pool.query('UPDATE mio_drama_tasks SET created_at=now() WHERE id=ANY($1::uuid[])', [
      ids,
    ]);
    await runner.round();
    expect(seen.size).toBe(50);
    await runner.round();
    expect(seen.size).toBe(51);
    expect(create).not.toHaveBeenCalled();
  } finally {
    await f.pool.query('DELETE FROM mio_drama_tasks WHERE owner_id=$1', [s.ownerId]);
  }
});

it('observes at global video capacity and defers new admissions for a refused owner', async () => {
  const first = await scene();
  const other = await scene();
  const firstShot = await createShot(first);
  const secondShot = await createShot(first, 2, firstShot.setRevision);
  const otherShot = await createShot(other);
  const targets = [firstShot, secondShot, otherShot].map((shot) => ({
    shotId: shot.id,
    revision: shot.revision,
    request: { ...request(), parameters: { prompt: '阿青登山' }, history: videoHistory(shot) },
  }));
  const add = (s: Scene, shot: typeof firstShot, items: typeof targets) =>
    insertTask(
      s,
      'shot_video',
      { episodeId: s.episode.id, setId: shot.setId, targets: items, preflight: null },
      items.map(({ shotId }) => ({
        shotId,
        status: 'pending',
        jobId: null,
        errorCode: null,
        candidateIds: [],
      })),
    );
  const ownTask = await add(first, firstShot, targets.slice(0, 2));
  const otherTask = await add(other, otherShot, targets.slice(2));
  const accepted = (id: string) => ({ id, state: 'accepted', error: null, outputs: [] });
  const createForBusiness = vi.fn(
    async (_actor: unknown, { requestId }: { requestId: string }) => ({
      job: accepted(requestId),
    }),
  );
  createForBusiness.mockRejectedValueOnce(new HttpError(503, 'MEDIA_CAPACITY'));
  const findByRequest = vi.fn(async () => null);
  const get = vi.fn(async (_actor: unknown, id: string) => accepted(id));
  const source = { createForBusiness, findByRequest, get } as unknown as DramaVideos;
  const runner = new ShotVideoRunner(f.dramaStore.shotVideos, () => source);
  const [refused, deferred, admitted] = targets.map(({ request }) => request.requestId);
  const attempts = () => createForBusiness.mock.calls.map(([, input]) => input.requestId);
  const globalJobs = randomUUID();
  const clearGlobalJobs = () =>
    f.pool.query('DELETE FROM mio_video_jobs WHERE input_hash=$1', [globalJobs]);
  try {
    await runner.round();
    expect(attempts()).toEqual([refused, admitted]);
    expect(findByRequest).toHaveBeenCalledExactlyOnceWith({ userId: first.ownerId }, refused);
    expect(await task(first, ownTask)).toMatchObject({
      output: [
        { status: 'pending', jobId: null, errorCode: 'MEDIA_CAPACITY' },
        { status: 'pending', jobId: null, errorCode: null },
      ],
    });
    expect(await task(other, otherTask)).toMatchObject({
      output: [{ status: 'processing', jobId: admitted }],
    });

    await f.pool.query(
      `INSERT INTO mio_video_jobs(id,owner_id,request_id,input_hash,command,state)
       SELECT gen_random_uuid(),'independent-owner-'||i,gen_random_uuid(),$1,'{}',
         (ARRAY['accepted','submitted','processing','materializing'])[1+i%4]
       FROM generate_series(1,$2::integer) i`,
      [globalJobs, VIDEO_GLOBAL_QUOTA],
    );
    await runner.round();
    expect(get).toHaveBeenCalledExactlyOnceWith({ userId: other.ownerId }, admitted);
    expect(attempts()).toEqual([refused, admitted]);
    await clearGlobalJobs();

    await runner.round();
    expect(attempts()).toEqual([refused, admitted, refused, deferred]);
    expect(await task(first, ownTask)).toMatchObject({
      output: [
        { status: 'processing', jobId: refused, errorCode: null },
        { status: 'processing', jobId: deferred, errorCode: null },
      ],
    });
  } finally {
    await clearGlobalJobs();
    await f.pool.query('DELETE FROM mio_drama_tasks WHERE id=ANY($1::uuid[])', [
      [ownTask, otherTask],
    ]);
  }
});

it('reaches a completed video behind a full observation page of stable tasks', async () => {
  const s = await scene();
  const shot = await createShot(s);
  const input = {
    episodeId: s.episode.id,
    setId: shot.setId,
    targets: [
      {
        shotId: shot.id,
        revision: shot.revision,
        request: { ...request(), parameters: { prompt: '阿青登山' }, history: videoHistory(shot) },
      },
    ],
    preflight: null,
  };
  const work: { id: string; jobId: string }[] = [];
  for (let index = 0; index <= VIDEO_GLOBAL_QUOTA; index++) {
    const jobId = randomUUID();
    const id = await insertTask(
      s,
      'shot_video',
      input,
      [{ shotId: shot.id, jobId, status: 'processing', errorCode: null, candidateIds: [] }],
      'running',
    );
    work.push({ id, jobId });
  }
  const ordered = [
    ...work.slice(0, -2),
    ...work.slice(-2).sort((a, b) => a.id.localeCompare(b.id)),
  ];
  const ids = ordered.map(({ id }) => id);
  const completed = ordered.at(-1)!;
  const assetId = await f.asset(s.ownerId);
  await f.pool.query("UPDATE mio_assets SET content_type='video/mp4' WHERE id=$1", [assetId]);
  // The cursor boundary is within one millisecond, and the last two rows share a timestamp.
  await f.pool.query(
    `UPDATE mio_drama_tasks t SET created_at=date_trunc('second',now())+least(p.position,$2)*interval '1 microsecond'
     FROM unnest($1::uuid[]) WITH ORDINALITY p(id,position) WHERE t.id=p.id`,
    [ids, VIDEO_GLOBAL_QUOTA],
  );
  const get = vi.fn(async (_actor: unknown, id: string) => ({
    id,
    state: id === completed.jobId ? 'completed' : 'processing',
    error: null,
    outputs:
      id === completed.jobId ? [{ assetId, status: 'registered', index: 0, errorCode: null }] : [],
  }));
  const source = { get } as unknown as DramaVideos;
  const runner = new ShotVideoRunner(f.dramaStore.shotVideos, () => source);
  try {
    await runner.round();
    expect(get.mock.calls.map(([, id]) => id)).toEqual(
      ordered.slice(0, -1).map(({ jobId }) => jobId),
    );
    expect(await task(s, completed.id)).toMatchObject({ state: 'running' });
    get.mockClear();

    await runner.round();
    expect(get).toHaveBeenCalledExactlyOnceWith({ userId: s.ownerId }, completed.jobId);
    const settled = await task(s, completed.id);
    expect(settled).toMatchObject({
      state: 'succeeded',
      output: [{ status: 'succeeded', candidateIds: [expect.any(String)] }],
    });
    expect(
      (
        await f.pool.query('SELECT asset_id FROM mio_drama_shot_candidates WHERE shot_id=$1', [
          shot.id,
        ])
      ).rows,
    ).toEqual([{ asset_id: assetId }]);
  } finally {
    await f.pool.query('DELETE FROM mio_drama_tasks WHERE id=ANY($1::uuid[])', [ids]);
  }
});
