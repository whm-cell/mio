import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { dramaFixture } from './fixture.ts';
import type { ProjectRow, EpisodeRow } from '../../src/drama/contracts.ts';
import type { CandidateRow, SubjectRow } from '../../src/drama/subject-contracts.ts';
import { subjectSpec } from '../../src/drama/subject-spec.ts';
import { compileSubjectPrompt } from '../../src/drama/subject-compiler.ts';
import { SubjectImageRunner } from '../../src/drama/subject-image-runner.ts';
import { DramaTaskRunner } from '../../src/drama/task-runner.ts';
import type { SubjectImageResult, SubjectImageTaskRow } from '../../src/drama/subject-contracts.ts';
import { DramaError } from '../../src/drama/contracts.ts';

let f: Awaited<ReturnType<typeof dramaFixture>>;
beforeAll(async () => {
  f = await dramaFixture({ images: true, materials: true });
}, 45000);
afterAll(async () => {
  await f?.close();
});
const call = (
  path: string,
  body?: unknown,
  method = body === undefined ? 'GET' : 'POST',
  cookie = f.owner.cookie,
) => f.api(path, body, cookie, method);
async function json<T>(response: Response, status = 200): Promise<T> {
  expect(response.status, await response.clone().text()).toBe(status);
  return response.json() as Promise<T>;
}
const path = (id: string) => `/api/v1/drama-subjects/${id}`;
async function project(visualStyle = '水墨') {
  return json<ProjectRow>(
    await call('/api/v1/drama-projects', {
      requestId: randomUUID(),
      name: '主体测试',
      aspectRatio: '16:9',
      creationMode: 'dialogue',
      visualStyle,
    }),
    201,
  );
}
async function subject(projectId: string, changes: Record<string, unknown> = {}) {
  return json<SubjectRow>(
    await call(`/api/v1/drama-projects/${projectId}/subjects`, {
      requestId: randomUUID(),
      kind: 'character',
      name: '阿青',
      description: '年轻侦探',
      displayPrompt: '黑发，蓝色长衫',
      ...changes,
    }),
    201,
  );
}
async function get(id: string) {
  return json<SubjectRow>(await call(path(id)));
}
async function candidate(id: string, assetId: string, source = 'project_upload') {
  const current = await get(id);
  return json<CandidateRow>(
    await call(`${path(id)}/candidates`, {
      requestId: randomUUID(),
      baseRevision: current.revision,
      assetId,
      source,
    }),
    201,
  );
}
async function episode(
  projectId: string,
  episodeNumber: number,
  text = '阿青在古城调查一枚铜戒。',
) {
  const row = await json<EpisodeRow>(
    await call(`/api/v1/drama-projects/${projectId}/episodes`, {
      requestId: randomUUID(),
      episodeNumber,
      title: `第${episodeNumber}集`,
    }),
    201,
  );
  return json<EpisodeRow>(
    await call(
      `/api/v1/drama-episodes/${row.id}/script`,
      { requestId: randomUUID(), baseRevision: row.revision, text },
      'PUT',
    ),
  );
}
interface Task {
  id: string;
  state: string;
  output: unknown;
  errorCode: string | null;
}
async function task(projectId: string, id: string) {
  let result: Task;
  await vi.waitFor(
    async () => {
      result = await json<Task>(await call(`/api/v1/drama-projects/${projectId}/tasks/${id}`));
      expect(['pending', 'running']).not.toContain(result.state);
    },
    { timeout: 12000 },
  );
  return result!;
}
function extracted(name = '阿青', kind = 'character', refs = ['E01']) {
  return {
    kind,
    name,
    description: '剧本中出现的主体',
    attributes: { appearance: '黑发' },
    displayPrompt: '黑发，蓝色长衫',
    artStyle: 'PRIVATE_STYLE_DNA',
    constraint: 'PRIVATE_CONSTRAINT',
    episodeRefs: refs,
  };
}

it('extracts three episodes, merges exact kind/name once, records appearances, and exposes no private prompt segments', async () => {
  const p = await project();
  const episodes = await Promise.all([1, 2, 3].map((n) => episode(p.id, n)));
  const chat = await f.chat();
  for (let index = 0; index < 3; index++) f.respond(JSON.stringify({ subjects: [extracted()] }));
  const body = {
    requestId: randomUUID(),
    sourceRevision: 1,
    episodeIds: episodes.map((e) => e.id),
    modelRef: chat.modelRef,
  };
  const admitted = await json<Task>(
    await call(`/api/v1/drama-projects/${p.id}/script/extract-subjects`, body),
    202,
  );
  expect((await task(p.id, admitted.id)).state).toBe('succeeded');
  expect(
    await json(await call(`/api/v1/drama-projects/${p.id}/script/extract-subjects`, body), 202),
  ).toMatchObject({ id: admitted.id });
  const list = await json<{ items: SubjectRow[] }>(
    await call(
      `/api/v1/drama-projects/${p.id}/subjects?kind=character&episodeId=${episodes[1]!.id}`,
    ),
  );
  expect(list.items).toHaveLength(1);
  const s = list.items[0]!;
  const detail = await json<SubjectRow & { episodeIds: string[] }>(await call(path(s.id)));
  expect(detail.episodeIds.sort()).toEqual(episodes.map((e) => e.id).sort());
  expect(detail).not.toHaveProperty('artStyle');
  expect(detail).not.toHaveProperty('constraint');
  expect(JSON.stringify(await task(p.id, admitted.id))).not.toContain('PRIVATE_');
  expect(
    (
      await f.pool.query('SELECT status FROM mio_drama_episodes WHERE project_id=$1', [p.id])
    ).rows.map((e) => e.status),
  ).toEqual(['extracted', 'extracted', 'extracted']);
  const before = f.modelRequests.length;
  f.respond(
    JSON.stringify({
      subjects: [{ ...extracted(), attributes: { appearance: '银发', personality: '沉稳' } }],
    }),
  );
  const fields = await json<Task>(
    await call(`${path(s.id)}/extract-fields`, {
      requestId: randomUUID(),
      baseRevision: s.revision,
      modelRef: chat.modelRef,
    }),
    202,
  );
  expect((await task(p.id, fields.id)).state).toBe('succeeded');
  expect((await get(s.id)).attributes).toMatchObject({ appearance: '银发' });
  expect(f.modelRequests.length).toBe(before + 1);
  expect(
    (await f.pool.query('SELECT count(*) FROM mio_asset_history WHERE project_id=$1', [p.id]))
      .rows[0].count,
  ).toBe('0');
});

it('rejects invalid prop/model outputs once, deterministic chunks before dispatch, and conflicted or unknown work never overwrites or resends', async () => {
  const spec = subjectSpec('subject_extract');
  const input = {
    text: '',
    context: '',
    styleProfile: '水墨',
    episodes: [{ id: randomUUID(), label: '第一集' }],
    subject: null,
  };
  expect(
    spec.parseAndValidate(
      JSON.stringify({
        subjects: [{ ...extracted('戒指', 'prop'), displayPrompt: '特写，森林背景中的铜戒' }],
      }),
      input,
    ).ok,
  ).toBe(false);
  expect(
    spec.parseAndValidate(
      JSON.stringify({ subjects: [{ ...extracted(), episodeRefs: ['E99'] }] }),
      input,
    ).ok,
  ).toBe(false);
  expect(
    spec.parseAndValidate(
      JSON.stringify({
        subjects: [
          {
            ...extracted('camera', 'prop'),
            displayPrompt: 'Vintage black film camera with a silver lens and brown leather strap.',
          },
        ],
      }),
      input,
    ).ok,
  ).toBe(true);
  expect(
    spec.parseAndValidate(
      JSON.stringify({
        subjects: [{ ...extracted('镜头', 'prop'), displayPrompt: '银色金属镜头，黑色橡胶对焦环' }],
      }),
      input,
    ).ok,
  ).toBe(true);
  expect(
    spec.parseAndValidate(
      JSON.stringify({
        subjects: [
          {
            ...extracted(),
            displayPrompt: 'a'.repeat(12000),
            artStyle: 'b'.repeat(4000),
            constraint: 'c'.repeat(4000),
          },
        ],
      }),
      { ...input, styleProfile: 's'.repeat(16384) },
    ).ok,
  ).toBe(false);
  const p = await project();
  const e = await episode(p.id, 1, '阿青。'.repeat(9000));
  const chat = await f.chat(f.owner.userId, 8192);
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const held = vi.spyOn(f.dramaStore.copies, 'round').mockImplementation(async () => {
    entered.resolve();
    await release.promise;
  });
  await entered.promise;
  try {
    const started = await json<Task>(
      await call(`/api/v1/drama-projects/${p.id}/script/extract-subjects`, {
        requestId: randomUUID(),
        sourceRevision: 1,
        episodeIds: [e.id],
        modelRef: chat.modelRef,
      }),
      202,
    );
    const frozen = (
      await f.pool.query('SELECT input FROM mio_drama_tasks WHERE id=$1', [started.id])
    ).rows[0].input;
    expect(frozen.chunks.length).toBeGreaterThan(1);
    expect(frozen.chunks.map((chunk: { text: string }) => chunk.text).join('')).toBe(e.text);
    for (let index = 0; index < frozen.chunks.length; index++)
      f.respond(JSON.stringify({ subjects: [extracted()] }));
    await call(
      `/api/v1/drama-episodes/${e.id}/script`,
      { requestId: randomUUID(), baseRevision: e.revision, text: '并发改稿' },
      'PUT',
    );
    release.resolve();
    held.mockRestore();
    expect((await task(p.id, started.id)).state).toBe('conflicted');
    expect(
      (await json<{ items: unknown[] }>(await call(`/api/v1/drama-projects/${p.id}/subjects`)))
        .items,
    ).toEqual([]);
  } finally {
    release.resolve();
    held.mockRestore();
  }
});

it('keeps references out of candidates, enforces owners/revisions, and never promotes another candidate after primary removal', async () => {
  const p = await project(),
    s = await subject(p.id);
  const a = await f.asset(),
    b = await f.asset(),
    ref = await f.asset();
  const first = await candidate(s.id, a),
    second = await candidate(s.id, b);
  let current = await get(s.id);
  await json(
    await call(
      `${path(s.id)}/primary`,
      { baseRevision: current.revision, candidateId: first.id },
      'PUT',
    ),
  );
  current = await get(s.id);
  await json(
    await call(
      `${path(s.id)}/references`,
      { baseRevision: current.revision, assetIds: [ref], primaryAssetId: ref },
      'PUT',
    ),
  );
  expect(
    (await json<{ items: CandidateRow[] }>(await call(`${path(s.id)}/candidates`))).items.map(
      (c) => c.id,
    ),
  ).toEqual([first.id, second.id]);
  expect((await call(path(s.id), undefined, 'GET', f.other.cookie)).status).toBe(404);
  expect((await call(path(s.id), { baseRevision: 1, name: 'stale' }, 'PATCH')).status).toBe(409);
  expect(
    (
      await call(
        path(s.id),
        { baseRevision: (await get(s.id)).revision, providerPrompt: 'forged' },
        'PATCH',
      )
    ).status,
  ).toBe(400);
  const foreign = await f.asset(f.other.userId);
  expect(
    (
      await call(
        `${path(s.id)}/references`,
        { baseRevision: (await get(s.id)).revision, assetIds: [foreign] },
        'PUT',
      )
    ).status,
  ).toBe(404);
  await json(
    await call(
      `${path(s.id)}/candidates/${first.id}`,
      { baseRevision: (await get(s.id)).revision },
      'DELETE',
    ),
  );
  expect((await get(s.id)).primaryCandidateId).toBeNull();
  expect(
    (await json<{ items: CandidateRow[] }>(await call(`${path(s.id)}/candidates`))).items.map(
      (c) => c.id,
    ),
  ).toEqual([second.id]);
  expect(
    (
      await f.pool.query(
        'SELECT asset_id FROM mio_asset_holders WHERE holder_type=$1 AND holder_id=$2 ORDER BY asset_id',
        [`drama_project:${p.id}`, `subject/${s.id}`],
      )
    ).rows
      .map((r) => r.asset_id)
      .sort(),
  ).toEqual([b, ref].sort());
});

it('binds available owned voices and active materials without any TTS or supplier identity exposure', async () => {
  const p = await project(),
    s = await subject(p.id);
  const voiceRef = await f.voice(),
    foreignVoice = await f.voice(f.other.userId);
  const materialId = await f.material(),
    rejected = await f.material(f.owner.userId, 'rejected'),
    foreignMaterial = await f.material(f.other.userId);
  const before = f.providerTransport.mock.calls.length;
  const bound = await json<SubjectRow>(
    await call(path(s.id), { baseRevision: s.revision, voiceRef, materialId }, 'PATCH'),
  );
  expect(bound).toMatchObject({ voiceRef, materialId });
  expect(JSON.stringify(bound)).not.toContain('private-supplier');
  expect(
    (await call(path(s.id), { baseRevision: bound.revision, materialId: rejected }, 'PATCH'))
      .status,
  ).toBe(409);
  expect(
    (await call(path(s.id), { baseRevision: bound.revision, materialId: foreignMaterial }, 'PATCH'))
      .status,
  ).toBe(404);
  expect(
    (await call(path(s.id), { baseRevision: bound.revision, voiceRef: foreignVoice }, 'PATCH'))
      .status,
  ).toBe(404);
  await json(
    await call(
      path(s.id),
      { baseRevision: bound.revision, voiceRef: null, materialId: null },
      'PATCH',
    ),
  );
  expect(f.providerTransport.mock.calls.length).toBe(before);
  expect((await f.pool.query('SELECT count(*) FROM mio_audio_jobs')).rows[0].count).toBe('0');
});

it('copies valid portrait bindings and aborts new or pending copies after the material becomes a video', async () => {
  const p = await project();
  const materialId = await f.material();
  const coverAssetId = await f.asset(f.owner.userId);
  const covered = await json<ProjectRow>(
    await call(
      `/api/v1/drama-projects/${p.id}`,
      {
        baseRevision: p.revision,
        coverAssetId,
      },
      'PATCH',
    ),
  );
  const original = await subject(p.id, { materialId });
  const cloneBody = {
    requestId: randomUUID(),
    baseRevision: original.revision,
    name: '同类肖像副本',
  };
  const clonePath = path(original.id) + '/copies';
  const clone = await json<SubjectRow>(await call(clonePath, cloneBody), 201);
  expect(clone.materialId).toBe(materialId);
  const copyPath = `/api/v1/drama-projects/${p.id}/copies`;
  const body = { requestId: randomUUID(), baseRevision: covered.revision };
  const runCopy = f.dramaStore.copies.round.bind(f.dramaStore.copies);
  const hold = vi.spyOn(f.dramaStore.copies, 'round').mockResolvedValue(undefined);
  try {
    const valid = await json<{ id: string; projectId: string }>(await call(copyPath, body), 202);
    await runCopy();
    const list = await json<{ items: SubjectRow[] }>(
      await call(`/api/v1/drama-projects/${valid.projectId}/subjects`),
    );
    expect(list.items.map((row) => row.materialId)).toEqual([materialId, materialId]);
    const pendingBody = { ...body, requestId: randomUUID() };
    const pending = await json<{ id: string; projectId: string }>(
      await call(copyPath, pendingBody),
      202,
    );
    const holders = () =>
      f.pool.query('SELECT asset_id FROM mio_asset_holders WHERE holder_type=$1 AND owner_id=$2', [
        'drama_project:' + pending.projectId,
        f.owner.userId,
      ]);
    expect((await holders()).rows).toEqual([{ asset_id: coverAssetId }]);
    await f.pool.query("UPDATE mio_materials SET asset_type='video' WHERE id=$1", [materialId]);
    const reject = async (response: Response) => {
      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject({ error: { code: 'MATERIAL_NOT_ACTIVE' } });
    };
    await reject(await call(clonePath, { ...cloneBody, requestId: randomUUID(), name: '新副本' }));
    await reject(await call(copyPath, { ...body, requestId: randomUUID() }));
    expect(await json(await call(clonePath, cloneBody), 201)).toEqual(clone);
    expect(await json(await call(copyPath, pendingBody), 202)).toEqual(pending);
    await runCopy();
    expect(await json(await call(`/api/v1/drama-operations/${pending.id}`))).toMatchObject({
      state: 'failed',
      errorCode: 'MATERIAL_NOT_ACTIVE',
    });
    expect((await holders()).rows).toEqual([]);
    expect((await call(`/api/v1/drama-projects/${pending.projectId}`)).status).toBe(404);
    expect((await get(original.id)).materialId).toBe(materialId);
  } finally {
    hold.mockRestore();
  }
});

it('sends the six-layer three_view compiler upstream while candidates, task views and U1 history contain only displayPrompt; both edit modes append null history', async () => {
  const style = await json<{ id: string }>(
    await call('/api/v1/visual-styles', {
      requestId: randomUUID(),
      name: '私有画风',
      profile: 'PRIVATE_PROFILE_DNA',
    }),
    201,
  );
  const p = await project(`custom:${style.id}`),
    s = await subject(p.id, { generationMode: 'three_view' });
  const modelRef = await f.imageModel();
  const input = {
    requestId: randomUUID(),
    baseRevision: s.revision,
    modelRef,
    parameters: { n: 1 },
  };
  const started = await json<Task>(await call(`${path(s.id)}/generations`, input), 202);
  expect((await task(p.id, started.id)).state).toBe('succeeded');
  expect(await json(await call(`${path(s.id)}/generations`, input), 202)).toMatchObject({
    id: started.id,
  });
  const request = JSON.parse(String(f.imageTransport.mock.calls.at(-1)![1]?.body));
  expect(request.prompt).toContain('PRIVATE_PROFILE_DNA');
  expect(request.prompt).toContain('Horizontal four-panel character sheet');
  expect(request.prompt).toContain('Pure white');
  expect(request.prompt).toContain(s.displayPrompt);
  const candidates = await json<{ items: CandidateRow[] }>(await call(`${path(s.id)}/candidates`));
  expect(candidates.items).toHaveLength(1);
  expect(candidates.items[0]).toMatchObject({
    displayPrompt: s.displayPrompt,
    source: 'generated',
  });
  const history = await json<{ items: { id: string; displayPrompt: string | null }[] }>(
    await call(`${path(s.id)}/generation-history`),
  );
  expect(history.items).toHaveLength(1);
  expect(history.items[0]!.displayPrompt).toBe(s.displayPrompt);
  for (const publicValue of [candidates, history, await task(p.id, started.id)])
    expect(JSON.stringify(publicValue)).not.toContain('PRIVATE_');
  const edited = await json<CandidateRow>(
    await call(`${path(s.id)}/candidate-edits`, {
      requestId: randomUUID(),
      baseRevision: (await get(s.id)).revision,
      candidateId: candidates.items[0]!.id,
      mode: 'uploaded',
      assetId: await f.asset(),
    }),
    201,
  );
  expect(edited.displayPrompt).toBeNull();
  const modelEdit = await json<Task>(
    await call(`${path(s.id)}/candidate-edits`, {
      requestId: randomUUID(),
      baseRevision: (await get(s.id)).revision,
      candidateId: candidates.items[0]!.id,
      mode: 'model',
      modelRef,
      instruction: '把长衫改成绿色',
      parameters: {},
    }),
    202,
  );
  expect((await task(p.id, modelEdit.id)).state).toBe('succeeded');
  expect(
    (await json<{ items: CandidateRow[] }>(await call(`${path(s.id)}/candidates`))).items,
  ).toHaveLength(3);
  const editedHistory = await json<{ items: { displayPrompt: string | null }[] }>(
    await call(`${path(s.id)}/generation-history`),
  );
  expect(editedHistory.items.map((item) => item.displayPrompt)).toEqual([
    null,
    null,
    s.displayPrompt,
  ]);
});

it('isolates four deletion kinds and preserves adopted media through history purge, subject deletion, project copy and archive', async () => {
  const p = await project(),
    s = await subject(p.id);
  const original = await f.asset();
  const history = await f.history(original);
  const selected = await candidate(s.id, original, 'library_selected');
  const upload = await candidate(s.id, await f.asset());
  await json(
    await call(
      `${path(s.id)}/primary`,
      { baseRevision: (await get(s.id)).revision, candidateId: selected.id },
      'PUT',
    ),
  );
  await json(
    await call('/api/v1/asset-history/deletions', {
      requestId: randomUUID(),
      historyIds: [history.historyId],
    }),
  );
  expect((await get(s.id)).primaryCandidateId).toBe(selected.id);
  await json(
    await call(
      `${path(s.id)}/candidates/${upload.id}`,
      { baseRevision: (await get(s.id)).revision },
      'DELETE',
    ),
  );
  expect(
    (await f.pool.query('SELECT id FROM mio_asset_history WHERE asset_id=$1', [upload.assetId]))
      .rows,
  ).toEqual([]);
  const clone = await json<SubjectRow>(
    await call(`${path(s.id)}/copies`, {
      requestId: randomUUID(),
      baseRevision: (await get(s.id)).revision,
      name: '阿青副本',
    }),
    201,
  );
  expect(clone.primaryCandidateId).not.toBe(selected.id);
  const copied = await json<{ id: string; projectId: string }>(
    await call(`/api/v1/drama-projects/${p.id}/copies`, {
      requestId: randomUUID(),
      baseRevision: p.revision,
    }),
    202,
  );
  await vi.waitFor(
    async () =>
      expect(await json(await call(`/api/v1/drama-operations/${copied.id}`))).toMatchObject({
        state: 'succeeded',
      }),
    { timeout: 8000 },
  );
  expect(
    (
      await json<{ items: SubjectRow[] }>(
        await call(`/api/v1/drama-projects/${copied.projectId}/subjects`),
      )
    ).items,
  ).toHaveLength(2);
  const overview = await json<{
    subjects: { character: { finalized: number } };
    media: { subjects: { assetId: string }[] };
  }>(await call(`/api/v1/drama-projects/${copied.projectId}/overview`));
  expect(overview.subjects.character.finalized).toBe(2);
  expect(overview.media.subjects.map((item) => item.assetId)).toEqual([original, original]);
  const edit = await json<CandidateRow>(
    await call(`${path(s.id)}/candidate-edits`, {
      requestId: randomUUID(),
      baseRevision: (await get(s.id)).revision,
      candidateId: selected.id,
      mode: 'uploaded',
      assetId: await f.asset(),
    }),
    201,
  );
  await json(await call(path(s.id), { baseRevision: (await get(s.id)).revision }, 'DELETE'));
  expect(
    (
      await f.pool.query('SELECT source_deleted FROM mio_asset_history WHERE asset_id=$1', [
        edit.assetId,
      ])
    ).rows[0].source_deleted,
  ).toBe(true);
  expect(
    (
      await f.pool.query('SELECT id FROM mio_drama_subject_candidates WHERE subject_id=$1', [
        clone.id,
      ])
    ).rows,
  ).toHaveLength(1);
  await json(
    await call(`/api/v1/drama-projects/${copied.projectId}`, { baseRevision: 1 }, 'DELETE'),
  );
  expect(
    await json(
      await call('/api/v1/assets/resolve', {
        assetIds: [original],
        dramaProjectId: copied.projectId,
      }),
    ),
  ).toMatchObject({ assets: [{ available: true }] });
});

it('repairs subject fields only once and never resends an unknown structured request', async () => {
  const p = await project(),
    s = await subject(p.id);
  const chat = await f.chat();
  let before = f.modelRequests.length;
  f.respond('{"subjects":[]}');
  f.respond(JSON.stringify({ subjects: [extracted('阿青', 'character', [])] }));
  const repaired = await json<Task>(
    await call(`${path(s.id)}/extract-fields`, {
      requestId: randomUUID(),
      baseRevision: s.revision,
      modelRef: chat.modelRef,
    }),
    202,
  );
  expect((await task(p.id, repaired.id)).state).toBe('succeeded');
  expect(f.modelRequests.length - before).toBe(2);
  before = f.modelRequests.length;
  f.respond('{"subjects":[]}');
  f.respond('{"subjects":[]}');
  const failed = await json<Task>(
    await call(`${path(s.id)}/extract-fields`, {
      requestId: randomUUID(),
      baseRevision: (await get(s.id)).revision,
      modelRef: chat.modelRef,
    }),
    202,
  );
  expect(await task(p.id, failed.id)).toMatchObject({
    state: 'failed',
    errorCode: 'MODEL_OUTPUT_INVALID',
  });
  expect(f.modelRequests.length - before).toBe(2);
  before = f.modelRequests.length;
  f.modelResponses.push(() => {
    throw new Error('connection lost after dispatch');
  });
  const unknown = await json<Task>(
    await call(`${path(s.id)}/extract-fields`, {
      requestId: randomUUID(),
      baseRevision: (await get(s.id)).revision,
      modelRef: chat.modelRef,
    }),
    202,
  );
  expect((await task(p.id, unknown.id)).state).toBe('unknown');
  expect(f.modelRequests.length - before).toBe(1);
  f.drama.wake();
  await vi.waitFor(async () =>
    expect(
      (await f.pool.query('SELECT state FROM mio_drama_tasks WHERE id=$1', [unknown.id])).rows[0]
        .state,
    ).toBe('unknown'),
  );
  expect(f.modelRequests.length - before).toBe(1);
  const blocked = vi.spyOn(DramaTaskRunner.prototype, 'round').mockResolvedValue();
  let interrupted: Task;
  try {
    interrupted = await json<Task>(
      await call(`${path(s.id)}/extract-fields`, {
        requestId: randomUUID(),
        baseRevision: (await get(s.id)).revision,
        modelRef: chat.modelRef,
      }),
      202,
    );
    await f.pool.query("UPDATE mio_drama_tasks SET state='running' WHERE id=$1", [interrupted.id]);
  } finally {
    blocked.mockRestore();
  }
  expect(await task(p.id, interrupted!.id)).toMatchObject({
    state: 'unknown',
    errorCode: 'EXECUTION_INTERRUPTED',
  });
  expect(f.modelRequests.length - before).toBe(1);
});

it('filters finalized subjects at batch admission and keeps other successes when one image admission fails', async () => {
  const p = await project();
  const finalized = await subject(p.id, { name: '已定稿' });
  const good = await subject(p.id, { name: '成功角色' });
  const bad = await subject(p.id, { kind: 'prop', name: '失败道具', displayPrompt: '铜戒' });
  const chosen = await candidate(finalized.id, await f.asset());
  await json(
    await call(
      `${path(finalized.id)}/primary`,
      { baseRevision: (await get(finalized.id)).revision, candidateId: chosen.id },
      'PUT',
    ),
  );
  const modelRef = await f.imageModel();
  const create = f.images.createBusinessImage.bind(f.images);
  const spy = vi
    .spyOn(f.images, 'createBusinessImage')
    .mockImplementation((actor, requestId, model, parameters, history) => {
      if (history.context.contextId === bad.id)
        return Promise.reject(new DramaError(400, 'IMAGE_INPUT_INVALID'));
      return create(actor, requestId, model, parameters, history);
    });
  try {
    const before = f.imageTransport.mock.calls.length;
    const input = {
      requestId: randomUUID(),
      baseRevision: p.revision,
      modelRef,
      onlyWithoutPrimary: true,
      parameters: {},
    };
    const admitted = await json<Task>(
      await call(`/api/v1/drama-projects/${p.id}/subject-generations`, input),
      202,
    );
    const settled = await task(p.id, admitted.id);
    expect(settled.state).toBe('failed');
    expect(settled.output).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          subjectId: good.id,
          status: 'succeeded',
          candidateIds: [expect.any(String)],
        }),
        expect.objectContaining({
          subjectId: bad.id,
          status: 'failed',
          errorCode: 'IMAGE_INPUT_INVALID',
        }),
      ]),
    );
    expect((settled.output as SubjectImageResult[]).map((item) => item.subjectId)).not.toContain(
      finalized.id,
    );
    expect(f.imageTransport.mock.calls.length - before).toBe(1);
    expect((await get(good.id)).primaryCandidateId).toBeNull();
    expect(
      await json(await call(`/api/v1/drama-projects/${p.id}/subject-generations`, input), 202),
    ).toMatchObject({ id: admitted.id });
    expect(
      (
        await call(`/api/v1/drama-projects/${p.id}/subject-generations`, {
          ...input,
          onlyWithoutPrimary: false,
        })
      ).status,
    ).toBe(409);
    const empty = await json<Task>(
      await call(`/api/v1/drama-projects/${p.id}/subject-generations`, {
        ...input,
        requestId: randomUUID(),
        subjectIds: [],
      }),
      202,
    );
    expect((await task(p.id, empty.id)).state).toBe('succeeded');
    expect(f.imageTransport.mock.calls.length - before).toBe(1);
  } finally {
    spy.mockRestore();
  }
});

it('observes original image jobs after interruption or recovery, never resubmits unknown dispatch, and never resurrects deleted candidates', async () => {
  const p = await project(),
    s = await subject(p.id);
  const modelRef = await f.imageModel();
  const paused = vi.spyOn(SubjectImageRunner.prototype, 'round').mockResolvedValue();
  let recovered: Task, unknown: Task;
  const before = f.imageTransport.mock.calls.length;
  try {
    recovered = await json<Task>(
      await call(`${path(s.id)}/generations`, {
        requestId: randomUUID(),
        baseRevision: s.revision,
        modelRef,
        parameters: {},
      }),
      202,
    );
    const frozen = (
      await f.pool.query<{ input: SubjectImageTaskRow['input'] }>(
        'SELECT input FROM mio_drama_tasks WHERE id=$1',
        [recovered.id],
      )
    ).rows[0]!.input[0]!;
    const job = await f.images.createBusinessImage(
      { userId: f.owner.userId },
      frozen.requestId,
      modelRef,
      frozen.parameters,
      frozen.history,
    );
    await vi.waitFor(
      async () =>
        expect((await f.images.getImage({ userId: f.owner.userId }, job.jobId)).status).toBe(
          'completed',
        ),
      { timeout: 6000 },
    );
    await f.pool.query("UPDATE mio_drama_tasks SET state='unknown',output=$2 WHERE id=$1", [
      recovered.id,
      JSON.stringify([
        {
          subjectId: s.id,
          jobId: job.jobId,
          status: 'unknown',
          candidateIds: [],
          errorCode: 'IMAGE_RESULT_UNKNOWN',
        },
      ]),
    ]);
    const other = await subject(p.id, { name: '未明出站' });
    unknown = await json<Task>(
      await call(`${path(other.id)}/generations`, {
        requestId: randomUUID(),
        baseRevision: other.revision,
        modelRef,
        parameters: {},
      }),
      202,
    );
    await f.pool.query("UPDATE mio_drama_tasks SET state='running',output=$2 WHERE id=$1", [
      unknown.id,
      JSON.stringify([
        {
          subjectId: other.id,
          jobId: null,
          status: 'processing',
          candidateIds: [],
          errorCode: null,
        },
      ]),
    ]);
  } finally {
    paused.mockRestore();
  }
  await vi.waitFor(
    async () =>
      expect(
        (await json<Task>(await call(`/api/v1/drama-projects/${p.id}/tasks/${recovered!.id}`)))
          .state,
      ).toBe('succeeded'),
    { timeout: 6000 },
  );
  expect((await task(p.id, unknown!.id)).state).toBe('unknown');
  expect(f.imageTransport.mock.calls.length - before).toBe(1);
  const candidates = await json<{ items: CandidateRow[] }>(await call(`${path(s.id)}/candidates`));
  expect(candidates.items).toHaveLength(1);
  await json(
    await call(
      `${path(s.id)}/candidates/${candidates.items[0]!.id}`,
      { baseRevision: (await get(s.id)).revision },
      'DELETE',
    ),
  );
  await f.reload();
  expect(
    (await json<{ items: CandidateRow[] }>(await call(`${path(s.id)}/candidates`))).items,
  ).toEqual([]);
  expect((await task(p.id, unknown!.id)).state).toBe('unknown');
  expect(f.imageTransport.mock.calls.length - before).toBe(1);
});

it('marks late image history sourceDeleted without reattaching a deleted subject', async () => {
  const p = await project(),
    s = await subject(p.id);
  const modelRef = await f.imageModel();
  const entered = Promise.withResolvers<void>(),
    release = Promise.withResolvers<void>();
  f.imageTransport.mockImplementationOnce(async () => {
    entered.resolve();
    await release.promise;
    const image = [...f.stored.values()][0];
    if (image === undefined) throw new Error('fixture image missing');
    return Response.json({ data: [{ b64_json: image.bytes.toString('base64') }] });
  });
  try {
    const admitted = await json<Task>(
      await call(`${path(s.id)}/generations`, {
        requestId: randomUUID(),
        baseRevision: s.revision,
        modelRef,
        parameters: {},
      }),
      202,
    );
    await entered.promise;
    await json(await call(path(s.id), { baseRevision: s.revision }, 'DELETE'));
    release.resolve();
    expect((await task(p.id, admitted.id)).state).toBe('conflicted');
    expect(
      (
        await f.pool.query(
          'SELECT source_deleted,display_prompt FROM mio_asset_history WHERE project_id=$1 AND context_id=$2',
          [p.id, s.id],
        )
      ).rows,
    ).toEqual([{ source_deleted: true, display_prompt: s.displayPrompt }]);
    expect(
      (
        await f.pool.query('SELECT id FROM mio_drama_subject_candidates WHERE subject_id=$1', [
          s.id,
        ])
      ).rows,
    ).toEqual([]);
    expect(
      (
        await f.pool.query('SELECT asset_id FROM mio_asset_holders WHERE holder_type=$1', [
          `drama_project:${p.id}`,
        ])
      ).rows,
    ).toEqual([]);
  } finally {
    release.resolve();
  }
});

it('compiles scene and prop layout variants without changing the display facts', () => {
  const base = {
    id: randomUUID(),
    ownerId: 'owner',
    projectId: randomUUID(),
    kind: 'scene' as const,
    name: '古城',
    description: '',
    attributes: {},
    displayPrompt: '青石街道',
    artStyle: '',
    constraint: '',
    generationMode: 'single' as const,
    voiceRef: null,
    materialId: null,
    revision: 1,
    primaryCandidateId: null,
  };
  expect(compileSubjectPrompt(base, '水彩', 'three_view', true)).toContain(
    'Empty establishing scenes only',
  );
  expect(compileSubjectPrompt({ ...base, kind: 'prop' }, '水彩', 'single', false)).toContain(
    'isolated complete object on pure white',
  );
  expect(base.displayPrompt).toBe('青石街道');
});
