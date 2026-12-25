import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { dramaFixture } from './fixture.ts';
import { generationSchemaSQL } from '../../src/generations/schema.ts';
import { registerAssetHistory } from '../../src/asset-library/history.ts';
import { syncDramaReferences } from '../../src/drama/references.ts';
import { transaction } from '../../src/generations/transaction.ts';
import { checkDramaSchema } from '../../src/drama/schema.ts';
import type { EpisodeRow, OperationRow, ProjectRow, StyleRow } from '../../src/drama/contracts.ts';

let f: Awaited<ReturnType<typeof dramaFixture>>;
beforeAll(async () => {
  f = await dramaFixture();
}, 45000);
afterAll(async () => {
  await f?.close();
});
const input = (name = '漫剧项目') => ({
  requestId: randomUUID(),
  name,
  description: '说明',
  aspectRatio: '16:9',
  creationMode: 'dialogue',
  visualStyle: '水墨',
});
const call = (
  path: string,
  body?: unknown,
  method = body === undefined ? 'GET' : 'POST',
  cookie?: string,
) => f.api(path, body, cookie ?? f.owner.cookie, method);
async function json<T>(response: Response, status = 200): Promise<T> {
  expect(response.status, await response.clone().text()).toBe(status);
  return response.json() as Promise<T>;
}
async function project(overrides: Record<string, unknown> = {}) {
  return json<ProjectRow>(await call('/api/v1/drama-projects', { ...input(), ...overrides }), 201);
}
async function episode(projectId: string, episodeNumber = 1) {
  return json<EpisodeRow>(
    await call(`/api/v1/drama-projects/${projectId}/episodes`, {
      requestId: randomUUID(),
      episodeNumber,
      title: `第${episodeNumber}集`,
    }),
    201,
  );
}
async function error(response: Response, status: number, code: string) {
  expect(await json(response, status)).toMatchObject({
    error: { code, requestId: expect.any(String) },
  });
}

it('creates project + draft workspace atomically, replays concurrent request IDs, and checks revisions/owner/cursors', async () => {
  const body = input('分页专用 %_');
  const results = await Promise.all([
    call('/api/v1/drama-projects', body),
    call('/api/v1/drama-projects', body),
  ]);
  const created = await json<ProjectRow>(results[0]!, 201);
  expect(await json(results[1]!, 201)).toEqual(created);
  expect(
    (
      await f.pool.query(
        'SELECT stage,text,revision FROM mio_drama_script_workspaces WHERE project_id=$1',
        [created.id],
      )
    ).rows,
  ).toEqual([{ stage: 'draft', text: '', revision: 1 }]);
  await error(
    await call('/api/v1/drama-projects', { ...body, name: '异参' }),
    409,
    'REQUEST_CONFLICT',
  );
  const changed = await json<ProjectRow>(
    await call(
      `/api/v1/drama-projects/${created.id}`,
      { baseRevision: 1, name: '分页专用 %_ 改名', description: '', notes: '' },
      'PATCH',
    ),
  );
  expect(changed).toMatchObject({ revision: 2, description: '', notes: '' });
  await error(
    await call(
      `/api/v1/drama-projects/${created.id}`,
      { baseRevision: 1, name: '旧版本' },
      'PATCH',
    ),
    409,
    'REVISION_CONFLICT',
  );
  await error(
    await call(`/api/v1/drama-projects/${created.id}`, undefined, 'GET', f.other.cookie),
    404,
    'PROJECT_NOT_FOUND',
  );
  await project({ name: '分页专用 %_ 第二项' });
  const first = await json<{ items: ProjectRow[]; nextCursor: string }>(
    await call('/api/v1/drama-projects?q=%25_&limit=1'),
  );
  expect(first.items).toHaveLength(1);
  expect(first.nextCursor).toEqual(expect.any(String));
  const path = `/api/v1/drama-projects?q=%25_&limit=1&cursor=${first.nextCursor}`;
  const second = await json<{ items: ProjectRow[]; nextCursor: null }>(await call(path));
  expect(second.items).toHaveLength(1);
  expect(second.items[0]!.id).not.toBe(first.items[0]!.id);
  expect(second.nextCursor).toBeNull();
  await error(await call(path, undefined, 'GET', f.other.cookie), 400, 'QUERY_INVALID');
  await error(
    await call(`/api/v1/drama-projects?q=其他&cursor=${first.nextCursor}`),
    400,
    'QUERY_INVALID',
  );
  expect(
    (
      await json<{ items: ProjectRow[] }>(
        await call('/api/v1/drama-projects', undefined, 'GET', f.other.cookie),
      )
    ).items,
  ).toEqual([]);
});

it('lists active history and successful task activity without changing project timestamps or UUID order', async () => {
  const first = await project({ name: '活动测试 A' });
  const second = await project({ name: '活动测试 B' });
  const [projectId, topId] = [first.id, second.id].sort();
  const updatedAt = '2026-11-20T00:00:00.000Z';
  const taskAt = '2026-11-21T00:00:00.123Z';
  const completedAt = '2026-11-22T00:00:00.456Z';
  const ignoredAt = '2026-11-23T00:00:00.000Z';
  await f.pool.query('UPDATE mio_drama_projects SET updated_at=$3 WHERE id IN ($1,$2)', [
    projectId,
    topId,
    updatedAt,
  ]);
  for (const [state, createdAt] of [
    ['succeeded', taskAt],
    ['succeeded', updatedAt],
    ['failed', ignoredAt],
  ]) {
    await f.pool.query(
      `INSERT INTO mio_drama_tasks(owner_id,project_id,request_id,base_revision,action,state,
         model_ref,template_version,snapshot,credential_snapshot,input,created_at)
       VALUES($1,$2,gen_random_uuid(),1,'script_confirm',$3,'fixture','v1','{}','{}','{}',$4)`,
      [f.owner.userId, projectId, state, createdAt],
    );
  }
  const history = await f.history(await f.asset());
  await f.pool.query('UPDATE mio_asset_history SET project_id=$2,completed_at=$3 WHERE id=$1', [
    history.historyId,
    projectId,
    completedAt,
  ]);
  await f.pool.query(
    `INSERT INTO mio_asset_history(owner_id,project_id,asset_id,producer_kind,business_task_id,
       output_index,media_type,completed_at,display_name,source_snapshot)
     VALUES($1,$2,$3,'image',gen_random_uuid()::text,0,'image',$4,'foreign','{}')`,
    [f.other.userId, projectId, await f.asset(f.other.userId), ignoredAt],
  );
  const path = '/api/v1/drama-projects?q=活动测试&limit=1';
  const page = await json<{ nextCursor: string }>(await call(path));
  expect(page).toMatchObject({
    items: [{ id: topId, updatedAt, lastActivityAt: updatedAt }],
    nextCursor: expect.any(String),
  });
  const next = async () => json(await call(path + '&cursor=' + page.nextCursor));
  expect(await next()).toMatchObject({
    items: [{ id: projectId, updatedAt, lastActivityAt: completedAt }],
    nextCursor: null,
  });
  await json(
    await call('/api/v1/asset-history/deletions', {
      requestId: randomUUID(),
      historyIds: [history.historyId],
    }),
  );
  expect(await next()).toMatchObject({
    items: [{ id: projectId, updatedAt, lastActivityAt: taskAt }],
    nextCursor: null,
  });
  const detailPath = '/api/v1/drama-projects/' + projectId;
  const detail = await json<ProjectRow>(await call(detailPath));
  expect(detail.updatedAt).toBe(updatedAt);
  expect(detail).not.toHaveProperty('lastActivityAt');
  const renamed = await json(await call(detailPath, { baseRevision: 1, name: '新名称' }, 'PATCH'));
  expect(renamed).not.toHaveProperty('lastActivityAt');
});

it('validates HTTP once, preserves security/JSON/size boundaries and rolls back invalid asset references', async () => {
  await error(await call('/api/v1/drama-projects', input(), 'POST', ''), 401, 'UNAUTHORIZED');
  await error(
    await f.api('/api/v1/drama-projects', input(), f.owner.cookie, 'POST', {
      origin: 'https://evil.invalid',
    }),
    403,
    'ORIGIN_DENIED',
  );
  await error(
    await f.api('/api/v1/drama-projects', input(), f.owner.cookie, 'POST', {
      'content-type': 'text/plain',
    }),
    415,
    'JSON_REQUIRED',
  );
  await error(await call('/api/v1/drama-projects', undefined, 'PUT'), 405, 'METHOD_NOT_ALLOWED');
  for (const overrides of [
    { name: '字'.repeat(51) },
    { description: '字'.repeat(301) },
    { aspectRatio: '2:1' },
    { creationMode: 'other' },
    { narratorVoiceRef: 'bad' },
    { visualStyle: 'custom:bad' },
    { legacy: true },
  ])
    await error(
      await call('/api/v1/drama-projects', { ...input(), ...overrides }),
      400,
      'BODY_INVALID',
    );
  expect(
    (await project({ name: '😀'.repeat(50), description: '字'.repeat(300) })).name,
  ).toHaveLength(100);
  const foreign = await f.asset(f.other.userId),
    pending = await f.asset(f.owner.userId, 'pending');
  const before = (await f.pool.query('SELECT count(*) FROM mio_drama_projects')).rows[0]!.count;
  for (const coverAssetId of [foreign, pending, randomUUID()])
    await error(
      await call('/api/v1/drama-projects', { ...input(), coverAssetId }),
      404,
      'ASSET_NOT_FOUND',
    );
  expect((await f.pool.query('SELECT count(*) FROM mio_drama_projects')).rows[0]!.count).toBe(
    before,
  );
  await error(
    await call('/api/v1/drama-projects', { ...input(), visualStyle: `custom:${randomUUID()}` }),
    404,
    'STYLE_NOT_FOUND',
  );
  const p = await project();
  await error(
    await call(`/api/v1/drama-projects/${p.id}`, { baseRevision: 0, name: '拒绝' }, 'PATCH'),
    400,
    'BODY_INVALID',
  );
  const e = await episode(p.id);
  await error(
    await call(
      `/api/v1/drama-episodes/${e.id}/script`,
      { requestId: randomUUID(), baseRevision: 1, text: 'x'.repeat(2 * 1024 * 1024) },
      'PUT',
    ),
    413,
    'BODY_TOO_LARGE',
  );
  const preflight = await call('/api/v1/drama-projects', undefined, 'OPTIONS');
  expect(preflight.status).toBe(204);
  expect(preflight.headers.get('cache-control')).toBe('no-store');
  expect(preflight.headers.get('access-control-allow-methods')).toBe('GET, POST, OPTIONS');
});

it('writes manual episode scripts idempotently, advances monotonically, forbids editing bypass, and reports read-only overview', async () => {
  const p = await project();
  const e = await episode(p.id, 2);
  await episode(p.id, 1);
  await error(
    await call(`/api/v1/drama-episodes/${e.id}`, { baseRevision: 1, status: 'scripted' }, 'PATCH'),
    409,
    'SCRIPT_REQUIRED',
  );
  const body = { requestId: randomUUID(), baseRevision: 1, text: '角色：你好，世界。' };
  const saved = await json<EpisodeRow>(
    await call(`/api/v1/drama-episodes/${e.id}/script`, body, 'PUT'),
  );
  expect(saved).toMatchObject({ status: 'scripted', revision: 2, text: body.text });
  expect(await json(await call(`/api/v1/drama-episodes/${e.id}/script`, body, 'PUT'))).toEqual(
    saved,
  );
  await error(
    await call(`/api/v1/drama-episodes/${e.id}/script`, { ...body, text: '不同正文' }, 'PUT'),
    409,
    'REQUEST_CONFLICT',
  );
  await error(
    await call(
      `/api/v1/drama-episodes/${e.id}/script`,
      { ...body, requestId: randomUUID() },
      'PUT',
    ),
    409,
    'REVISION_CONFLICT',
  );
  await error(
    await call(`/api/v1/drama-episodes/${e.id}`, { baseRevision: 2, status: 'draft' }, 'PATCH'),
    409,
    'EPISODE_STATUS_CONFLICT',
  );
  const extracted = await json<EpisodeRow>(
    await call(`/api/v1/drama-episodes/${e.id}`, { baseRevision: 2, status: 'extracted' }, 'PATCH'),
  );
  const storyboarded = await json<EpisodeRow>(
    await call(
      `/api/v1/drama-episodes/${e.id}`,
      { baseRevision: extracted.revision, status: 'storyboarded' },
      'PATCH',
    ),
  );
  for (const status of ['editing', 'edited'])
    await error(
      await call(
        `/api/v1/drama-episodes/${e.id}`,
        { baseRevision: storyboarded.revision, status },
        'PATCH',
      ),
      409,
      'EPISODE_STATUS_CONFLICT',
    );
  await error(
    await call(
      `/api/v1/drama-episodes/${e.id}`,
      { baseRevision: storyboarded.revision, title: '他人' },
      'PATCH',
      f.other.cookie,
    ),
    404,
    'EPISODE_NOT_FOUND',
  );
  const overview = await json<{ episodes: { episodeNumber: number }[] }>(
    await call(`/api/v1/drama-projects/${p.id}/overview`),
  );
  expect(overview).toMatchObject({
    script: { stage: 'draft', hasText: false },
    progress: { episodes: 2, scripted: 1, edited: 0 },
    subjects: {
      character: { total: 0, finalized: 0 },
      scene: { total: 0, finalized: 0 },
      prop: { total: 0, finalized: 0 },
    },
    media: { subjects: [], shots: [], audio: [], films: [] },
  });
  expect(overview.episodes.map((item) => item.episodeNumber)).toEqual([1, 2]);
  expect(await json(await call(`/api/v1/drama-projects/${p.id}/overview`))).toEqual(overview);
  await error(
    await call(`/api/v1/drama-projects/${p.id}/episodes`, {
      requestId: randomUUID(),
      episodeNumber: 2,
      title: '重复',
    }),
    409,
    'EPISODE_NUMBER_CONFLICT',
  );
});

it('copies persisted structure + independent asset holders with no object copies or history increment and survives reload', async () => {
  const coverAssetId = await f.asset();
  await f.history(coverAssetId);
  const p = await project({ coverAssetId });
  const e = await episode(p.id);
  await json(
    await call(
      `/api/v1/drama-episodes/${e.id}/script`,
      { requestId: randomUUID(), baseRevision: 1, text: '手工剧本' },
      'PUT',
    ),
  );
  const histories = (await f.pool.query('SELECT count(*) FROM mio_asset_history')).rows[0]!.count;
  const assets = (await f.pool.query('SELECT count(*) FROM mio_assets')).rows[0]!.count;
  const body = { requestId: randomUUID(), baseRevision: 1, name: '复制的项目' };
  const op = await json<OperationRow>(
    await call(`/api/v1/drama-projects/${p.id}/copies`, body),
    202,
  );
  await expect
    .poll(
      async () => (await json<OperationRow>(await call(`/api/v1/drama-operations/${op.id}`))).state,
    )
    .toBe('succeeded');
  const copied = await json<ProjectRow>(await call(`/api/v1/drama-projects/${op.projectId}`));
  expect(copied).toMatchObject({ name: body.name, coverAssetId, status: 'active', revision: 1 });
  const copiedEpisodes = await json<{ items: EpisodeRow[] }>(
    await call(`/api/v1/drama-projects/${copied.id}/episodes`),
  );
  expect(copiedEpisodes.items).toHaveLength(1);
  expect(copiedEpisodes.items[0]).toMatchObject({
    title: e.title,
    text: '手工剧本',
    status: 'scripted',
    revision: 1,
  });
  expect(copiedEpisodes.items[0]!.id).not.toBe(e.id);
  expect(await json(await call(`/api/v1/drama-projects/${p.id}/copies`, body), 202)).toEqual(op);
  await error(
    await call(`/api/v1/drama-projects/${p.id}/copies`, { ...body, name: '异参' }),
    409,
    'REQUEST_CONFLICT',
  );
  await error(
    await call(`/api/v1/drama-operations/${op.id}`, undefined, 'GET', f.other.cookie),
    404,
    'OPERATION_NOT_FOUND',
  );
  await json(
    await call(`/api/v1/drama-projects/${p.id}`, { baseRevision: 1, coverAssetId: null }, 'PATCH'),
  );
  expect(
    (
      await f.pool.query(
        'SELECT holder_type FROM mio_asset_holders WHERE asset_id=$1 AND holder_type LIKE $2',
        [coverAssetId, 'drama_project:%'],
      )
    ).rows,
  ).toEqual([{ holder_type: `drama_project:${copied.id}` }]);
  expect((await f.pool.query('SELECT count(*) FROM mio_asset_history')).rows[0]!.count).toBe(
    histories,
  );
  expect((await f.pool.query('SELECT count(*) FROM mio_assets')).rows[0]!.count).toBe(assets);
  expect(f.objects.copy).not.toHaveBeenCalled();
  expect(f.objects.head).not.toHaveBeenCalled();
  await f.reload();
  expect(await json(await call(`/api/v1/drama-projects/${copied.id}`))).toEqual(copied);
});

it('archives instead of deleting, stops new writes, retains cover after source history removal, and resolves through the existing endpoint', async () => {
  const coverAssetId = await f.asset();
  const history = await f.history(coverAssetId);
  const p = await project({ coverAssetId });
  const e = await episode(p.id);
  await json(
    await call('/api/v1/asset-history/deletions', {
      requestId: randomUUID(),
      historyIds: [history.historyId],
    }),
  );
  const archived = await json<ProjectRow>(
    await call(`/api/v1/drama-projects/${p.id}`, { baseRevision: p.revision }, 'DELETE'),
  );
  expect(archived).toMatchObject({ status: 'archived', revision: 2 });
  const active = await json<{ items: ProjectRow[] }>(
    await call('/api/v1/drama-projects?limit=100'),
  );
  expect(active.items.map((item) => item.id)).not.toContain(p.id);
  const archives = await json<{ items: ProjectRow[] }>(
    await call('/api/v1/drama-projects?status=archived'),
  );
  expect(archives.items.map((item) => item.id)).toContain(p.id);
  await error(
    await call(`/api/v1/drama-projects/${p.id}`, { baseRevision: 2, name: '不能写' }, 'PATCH'),
    409,
    'PROJECT_ARCHIVED',
  );
  await error(
    await call(`/api/v1/drama-projects/${p.id}/episodes`, {
      requestId: randomUUID(),
      episodeNumber: 2,
      title: '不能新建',
    }),
    409,
    'PROJECT_ARCHIVED',
  );
  await error(
    await call(
      `/api/v1/drama-episodes/${e.id}/script`,
      { requestId: randomUUID(), baseRevision: 1, text: '不能写' },
      'PUT',
    ),
    409,
    'PROJECT_ARCHIVED',
  );
  const resolved = await json(
    await call('/api/v1/assets/resolve', { assetIds: [coverAssetId], dramaProjectId: p.id }),
  );
  expect(resolved).toMatchObject({
    assets: [
      {
        assetId: coverAssetId,
        available: true,
        originalUrl: expect.any(String),
        downloadUrl: expect.any(String),
      },
    ],
  });
  expect(
    await json(
      await call(
        '/api/v1/assets/resolve',
        { assetIds: [coverAssetId], dramaProjectId: p.id },
        'POST',
        f.other.cookie,
      ),
    ),
  ).toMatchObject({ assets: [{ available: false }] });
  expect(
    await json(await call('/api/v1/assets/resolve', { assetIds: [coverAssetId] })),
  ).toMatchObject({ assets: [{ available: false }] });
});

it('releases exactly one episode subtree across the nine reserved position kinds without affecting cover or another episode', async () => {
  const coverAssetId = await f.asset(),
    media = await f.asset();
  const p = await project({ coverAssetId });
  const e = await episode(p.id),
    other = await episode(p.id, 2);
  const kinds = [
    'source',
    'subject',
    'shot-candidate',
    'creation-form',
    'shot-audio',
    'composition',
    'render',
    'export',
  ] as const;
  await transaction(f.pool, (client) =>
    syncDramaReferences(client, f.owner.userId, p.id, [
      ...kinds.map((kind) => ({
        position: { kind, id: randomUUID(), episodeId: e.id },
        assetIds: [media],
      })),
      {
        position: { kind: 'composition', id: randomUUID(), episodeId: other.id },
        assetIds: [media],
      },
    ]),
  );
  await error(
    await call(`/api/v1/drama-episodes/${e.id}`, { baseRevision: 2 }, 'DELETE'),
    409,
    'REVISION_CONFLICT',
  );
  expect(
    await json(await call(`/api/v1/drama-episodes/${e.id}`, { baseRevision: 1 }, 'DELETE')),
  ).toEqual({ id: e.id, deleted: true });
  const remaining = (
    await f.pool.query(
      'SELECT holder_id FROM mio_asset_holders WHERE holder_type=$1 ORDER BY holder_id',
      [`drama_project:${p.id}`],
    )
  ).rows.map((row) => row.holder_id as string);
  expect(remaining).toHaveLength(2);
  expect(remaining).toContain('cover');
  expect(remaining.some((id) => id.startsWith(`episode/${other.id}/`))).toBe(true);
  expect(remaining.some((id) => id.startsWith(`episode/${e.id}/`))).toBe(false);
});

it('maintains owner-scoped visual styles with idempotency and revisions, without hidden media generation', async () => {
  const body = { requestId: randomUUID(), name: '自定义风格', profile: '柔和水彩、线条简洁' };
  const style = await json<StyleRow>(await call('/api/v1/visual-styles', body), 201);
  expect(await json(await call('/api/v1/visual-styles', body), 201)).toEqual(style);
  await error(
    await call('/api/v1/visual-styles', { ...body, profile: '变化' }),
    409,
    'REQUEST_CONFLICT',
  );
  const updated = await json<StyleRow>(
    await call(
      `/api/v1/visual-styles/${style.id}`,
      { baseRevision: 1, profile: '新的画风' },
      'PATCH',
    ),
  );
  expect(updated.revision).toBe(2);
  await error(
    await call(`/api/v1/visual-styles/${style.id}`, { baseRevision: 1, name: '过期' }, 'PATCH'),
    409,
    'REVISION_CONFLICT',
  );
  await error(
    await call(
      `/api/v1/visual-styles/${style.id}`,
      { baseRevision: 2, name: '他人' },
      'PATCH',
      f.other.cookie,
    ),
    404,
    'STYLE_NOT_FOUND',
  );
  const p = await project({ visualStyle: `custom:${style.id}` });
  await error(
    await call(`/api/v1/visual-styles/${style.id}`, { baseRevision: 2 }, 'DELETE'),
    409,
    'STYLE_IN_USE',
  );
  await json(
    await call(
      `/api/v1/drama-projects/${p.id}`,
      { baseRevision: 1, visualStyle: '水彩', narratorVoiceRef: null },
      'PATCH',
    ),
  );
  expect(
    await json(await call(`/api/v1/visual-styles/${style.id}`, { baseRevision: 2 }, 'DELETE')),
  ).toEqual({ id: style.id, deleted: true });
});

it('validates narrator voice ownership/availability using existing reads and never submits paid TTS', async () => {
  const narratorVoiceRef = await f.voice();
  const otherVoice = await f.voice(f.other.userId);
  const created = await project({ narratorVoiceRef });
  expect(created.narratorVoiceRef).toBe(narratorVoiceRef);
  const jobs = (await f.pool.query('SELECT count(*) FROM mio_audio_jobs')).rows[0]!.count;
  const changed = await json<ProjectRow>(
    await call(
      `/api/v1/drama-projects/${created.id}`,
      { baseRevision: 1, narratorVoiceRef },
      'PATCH',
    ),
  );
  expect(changed.revision).toBe(2);
  await error(
    await call(
      `/api/v1/drama-projects/${created.id}`,
      { baseRevision: 2, narratorVoiceRef: otherVoice },
      'PATCH',
    ),
    404,
    'VOICE_NOT_FOUND',
  );
  await f.pool.query('UPDATE mio_provider_voices SET present=false WHERE id=$1', [
    narratorVoiceRef,
  ]);
  await error(
    await call(
      `/api/v1/drama-projects/${created.id}`,
      { baseRevision: 2, narratorVoiceRef },
      'PATCH',
    ),
    409,
    'VOICE_UNAVAILABLE',
  );
  expect(
    await json(
      await call(
        `/api/v1/drama-projects/${created.id}`,
        { baseRevision: 2, narratorVoiceRef: null },
        'PATCH',
      ),
    ),
  ).toMatchObject({ narratorVoiceRef: null, revision: 3 });
  expect((await f.pool.query('SELECT count(*) FROM mio_audio_jobs')).rows[0]!.count).toBe(jobs);
  expect(f.providerTransport).not.toHaveBeenCalled();
});

it('installs read-only-checked closure triggers on every new table and real DELETE /me removes drama rows before releasing holders', async () => {
  await checkDramaSchema(f.pool);
  const owner = await f.register();
  const p = await json<ProjectRow>(
    await call('/api/v1/drama-projects', input('销户项目'), 'POST', owner.cookie),
    201,
  );
  await json(
    await call(
      `/api/v1/drama-projects/${p.id}/episodes`,
      { requestId: randomUUID(), episodeNumber: 1, title: '集一' },
      'POST',
      owner.cookie,
    ),
    201,
  );
  await json(
    await call(
      '/api/v1/visual-styles',
      { requestId: randomUUID(), name: '销户画风', profile: '画风' },
      'POST',
      owner.cookie,
    ),
    201,
  );
  expect(
    (
      await f.pool.query('SELECT count(*) FROM mio_drama_projects WHERE owner_id=$1', [
        f.owner.userId,
      ])
    ).rows[0]!.count,
  ).not.toBe('0');
  const closure = await call('/api/v1/me', {}, 'DELETE', owner.cookie);
  expect(await json(closure)).toMatchObject({ status: true });
  await expect
    .poll(
      async () =>
        (
          await f.pool.query(
            "SELECT completed_at IS NOT NULL AS done FROM mio_account_cleanup_receipts WHERE user_id=$1 AND domain='drama'",
            [owner.userId],
          )
        ).rows[0]?.done,
      { timeout: 10000 },
    )
    .toBe(true);
  for (const table of [
    'mio_drama_projects',
    'mio_drama_episodes',
    'mio_drama_script_workspaces',
    'mio_visual_styles',
    'mio_drama_requests',
    'mio_drama_operations',
  ]) {
    expect(
      (await f.pool.query(`SELECT count(*) FROM ${table} WHERE owner_id=$1`, [owner.userId]))
        .rows[0]!.count,
    ).toBe('0');
    const trigger = await f.pool.query(
      `SELECT 1 FROM pg_trigger WHERE tgrelid=$1::regclass AND tgname='mio_closed_account_write' AND tgenabled='O'`,
      [table],
    );
    expect(trigger.rowCount).toBe(1);
  }
  await expect(
    f.pool.query(`INSERT INTO mio_visual_styles(owner_id,name,profile) VALUES($1,'late','late')`, [
      owner.userId,
    ]),
  ).rejects.toMatchObject({ message: 'ACCOUNT_DELETED' });
  await expect(
    f.pool.query(
      `INSERT INTO mio_drama_projects(owner_id,name,aspect_ratio,creation_mode,visual_style,language) VALUES($1,'late','16:9','dialogue','水彩','zh-CN')`,
      [owner.userId],
    ),
  ).rejects.toMatchObject({ message: 'ACCOUNT_DELETED' });
  await error(
    await call('/api/v1/drama-projects', input(), 'POST', owner.cookie),
    401,
    'UNAUTHORIZED',
  );
  expect(
    (
      await f.pool.query('SELECT count(*) FROM mio_drama_projects WHERE owner_id=$1', [
        f.owner.userId,
      ])
    ).rows[0]!.count,
  ).not.toBe('0');
});

it('projects only script presence for overview using the same trim semantics as saved scripts', async () => {
  const p = await project();
  const ep = await episode(p.id);
  for (const text of [
    '\n\r\t\v\f ',
    '\u00A0\u1680\u2007\u2028\u2029\u202F\u205F\u3000\uFEFF',
    '\u0085',
    '\t正文\n',
  ]) {
    await f.pool.query('UPDATE mio_drama_script_workspaces SET text=$2 WHERE project_id=$1', [
      p.id,
      text,
    ]);
    await f.pool.query('UPDATE mio_drama_episodes SET text=$2 WHERE id=$1', [ep.id, text]);
    const result = await json<{
      script: { stage: string; revision: number; hasText: boolean };
      episodes: Array<Omit<EpisodeRow, 'text'> & { hasScript: boolean }>;
    }>(await call('/api/v1/drama-projects/' + p.id + '/overview'));
    const hasText = text.trim().length > 0;
    expect(result.script).toEqual({ stage: 'draft', revision: 1, hasText });
    expect(result.episodes).toEqual([
      {
        id: ep.id,
        projectId: p.id,
        episodeNumber: 1,
        title: ep.title,
        summary: '',
        itemId: null,
        status: 'draft',
        revision: 1,
        hasScript: hasText,
      },
    ]);
  }
});

it('pages only current shots, keeps empty positions and scopes continuation to owner, project, section and episode', async () => {
  const p = await project(),
    e = await episode(p.id),
    other = await episode(p.id, 2);
  const base = `/api/v1/drama-projects/${p.id}/overview/media`;
  const url = base + '?section=storyboards&episodeId=' + e.id + '&limit=1';
  await error(await call(url, undefined, 'GET', f.other.cookie), 404, 'PROJECT_NOT_FOUND');
  await error(await call(url, undefined, 'GET', ''), 401, 'UNAUTHORIZED');
  for (const q of [
    '',
    'section=x',
    'section=audio&section=exports',
    'section=audio&episodeId=' + e.id,
    'section=exports&limit=11',
    'section=exports&limit=0',
    'section=storyboards&episodeId=x',
    'section=audio&cursor=bad',
    'section=audio&extra=1',
  ])
    await error(await call(base + '?' + q), 400, 'QUERY_INVALID');
  const owner = f.owner.userId;
  const [shot, empty] = [randomUUID(), randomUUID()];
  const asset = await f.asset(),
    candidate = randomUUID();
  await f.pool.query(
    `WITH sets AS (
      INSERT INTO mio_drama_storyboard_sets(owner_id,project_id,episode_id,version,is_current)
      VALUES ($1,$2,$3,1,false),($1,$2,$3,2,true),($1,$2,$4,1,true)
      RETURNING *
    )
    INSERT INTO mio_drama_shots(id,owner_id,project_id,set_id,sort_order,shot_number,description,framing,camera_motion,angle,composition,lighting,ambient_sound,dialogues,duration_seconds)
    SELECT CASE WHEN version=2 THEN CASE n WHEN 1 THEN $5::uuid ELSE $6::uuid END ELSE gen_random_uuid() END,
    owner_id,project_id,id,n-1,n,'','','','','','','','[]',4 FROM sets CROSS JOIN generate_series(1,2) n`,
    [owner, p.id, e.id, other.id, shot, empty],
  );
  const generation = {
    modelName: '原模型',
    completedAt: '2026-01-01T00:00:00.000Z',
    references: [],
  };
  await f.pool.query(
    `INSERT INTO mio_drama_shot_candidates(id,owner_id,project_id,shot_id,asset_id,media_type,source,display_prompt,generation_snapshot)
    VALUES($1,$2,$3,$4,$5,'image','generated','用户词',$6)`,
    [candidate, owner, p.id, shot, asset, generation],
  );
  await f.pool.query('UPDATE mio_drama_shots SET final_image_candidate_id=$2 WHERE id=$1', [
    shot,
    candidate,
  ]);
  const resource = {
    kind: 'business_reference',
    context: { type: 'drama_project', id: p.id },
    assetId: asset,
  };
  const first = await json<{ nextCursor: string }>(await call(url));
  expect(first).toMatchObject({
    items: [
      {
        id: shot,
        episodeId: e.id,
        shotNumber: 1,
        sortOrder: 0,
        name: expect.any(String),
        finalizedMedia: {
          candidateId: candidate,
          assetId: asset,
          mediaType: 'image',
          displayPrompt: '用户词',
          createdAt: expect.any(String),
          generation,
          resource: { ...resource, positionId: `episode/${e.id}/shot-candidate/${shot}` },
        },
      },
    ],
    nextCursor: expect.any(String),
  });
  const next = url + '&cursor=' + first.nextCursor;
  expect(await json(await call(next))).toMatchObject({
    items: [{ id: empty, finalizedMedia: null }],
    nextCursor: null,
  });
  await error(await call(next, undefined, 'GET', f.other.cookie), 400, 'QUERY_INVALID');
  for (const invalid of [
    next.replace(e.id, other.id),
    next.replace(p.id, (await project()).id),
    next.replace('&episodeId=' + e.id, ''),
    base + '?section=audio&cursor=' + first.nextCursor,
    next + '!',
  ])
    await error(await call(invalid), 400, 'QUERY_INVALID');
  expect(
    (await json<{ items: unknown[] }>(await call(base + '?section=storyboards'))).items,
  ).toHaveLength(4);

  const voice = randomUUID(),
    record = randomUUID(),
    job = randomUUID(),
    clip = randomUUID(),
    clip2 = randomUUID(),
    otherAsset = await f.asset();
  await f.pool.query(
    `INSERT INTO mio_drama_shot_audio_clips(id,owner_id,project_id,shot_id,asset_id,dialogue_index,voice_ref,transcript,duration_ms,speed)
    VALUES($1,$2,$3,$4,$5,0,$6,'台词',1234,1.2),($7,$2,$3,$4,$8,1,$6,'另一句',1500,NULL)`,
    [clip, owner, p.id, shot, asset, voice, clip2, otherAsset],
  );
  await f.pool.query(
    `INSERT INTO mio_audio_jobs(id,owner_id,request_id,digest,kind,status,input,admission,output_asset_id,output_key)
    VALUES($1,$2,gen_random_uuid(),'digest','tts','ready','{}','{}',$3,'fixture')`,
    [job, owner, asset],
  );
  await f.pool.query(
    `INSERT INTO mio_audio_records(id,job_id,owner_id,asset_id,kind,text,parameters,voice_ref,voice_snapshot,model_ref,duration_ms,format,completed_at)
    VALUES($1,$2,$3,$4,'tts','台词','{"pitch":0,"volume":1,"format":"mp3"}',$5,'{"name":"云","source":"system","private":"hidden"}','model',1234,'mp3',now())`,
    [record, job, owner, asset, voice],
  );
  await f.pool.query(
    `INSERT INTO mio_asset_holders(owner_id,asset_id,holder_type,holder_id)
    VALUES($1,$2,'audio_record',$3),($1,$4,'audio_record',$3)`,
    [owner, asset, record, otherAsset],
  );
  const audio = base + '?section=audio&limit=1';
  const page = await json<{ nextCursor: string }>(await call(audio));
  expect(page).toMatchObject({
    items: [
      {
        id: clip,
        shotId: shot,
        episodeId: e.id,
        transcript: '台词',
        durationMs: 1234,
        speed: 1.2,
        voiceRef: voice,
        mediaType: 'audio',
        voiceSnapshot: { name: '云', source: 'system' },
        parameters: { pitch: 0, volume: 1 },
        modelRef: 'model',
        completedAt: expect.any(String),
        resource: { ...resource, positionId: `episode/${e.id}/shot-audio/${shot}` },
      },
    ],
  });
  expect(JSON.stringify(page)).not.toMatch(/hidden|recordId|format/);
  const last = await json<{ items: unknown[] }>(await call(audio + '&cursor=' + page.nextCursor));
  expect(last).toMatchObject({ items: [{ id: clip2, transcript: '另一句' }], nextCursor: null });
  expect(last.items[0]).not.toHaveProperty('voiceSnapshot');
  await error(
    await call(base + '?section=exports&cursor=' + page.nextCursor),
    400,
    'QUERY_INVALID',
  );
});

it('orders successful films by exact completion time and render ID and reads the frozen name', async () => {
  const p = await project(),
    e = await episode(p.id),
    asset = await f.asset();
  const composition = randomUUID();
  const { rows } = await f.pool.query<{ id: string }>(
    `INSERT INTO mio_drama_composition_renders(id,owner_id,project_id,episode_id,composition_id,base_revision,version,
    request_id,native_request_id,snapshot,asset_id,state,completed_at)
    SELECT gen_random_uuid(),$1,$2,$3,$4,1,n,gen_random_uuid(),gen_random_uuid(),'{"business":{"sourceSnapshot":{"name":"片名"}}}',$5,
    CASE n WHEN 3 THEN 'failed' ELSE 'succeeded' END,now() FROM generate_series(1,3) n RETURNING id`,
    [f.owner.userId, p.id, e.id, composition, asset],
  );
  const [first, second] = rows
    .slice(0, 2)
    .map((r) => r.id)
    .sort()
    .reverse();
  const path = `/api/v1/drama-projects/${p.id}/overview/media?section=exports&limit=1`;
  const page = await json<{ nextCursor: string }>(await call(path));
  expect(page).toMatchObject({
    items: [
      {
        id: first,
        compositionId: composition,
        assetId: asset,
        episodeId: e.id,
        mediaType: 'video',
        completedAt: expect.any(String),
        versionName: expect.stringMatching(/^V[12]$/),
        name: '片名',
        resource: { kind: 'business_reference', positionId: `episode/${e.id}/render/${first}` },
      },
    ],
  });
  expect(await json(await call(path + '&cursor=' + page.nextCursor))).toMatchObject({
    items: [{ id: second }],
    nextCursor: null,
  });
});

it('purges the locked revision, retains an independent project copy, replays and rejects late edits', async () => {
  const asset = await f.asset();
  const p = await project({ coverAssetId: asset });
  const root = '/api/v1/drama-projects/' + p.id;
  const op = await json<OperationRow>(
    await call(root + '/copies', { requestId: randomUUID(), baseRevision: 1 }),
    202,
  );
  await expect
    .poll(
      async () => (await json<OperationRow>(await call('/api/v1/drama-operations/' + op.id))).state,
    )
    .toBe('succeeded');
  const archive = await json<ProjectRow>(await call(root, { baseRevision: 1 }, 'DELETE'));
  const request = { requestId: randomUUID(), baseRevision: archive.revision };
  const usage = async () =>
    Number(
      (
        await f.pool.query('SELECT used_bytes FROM mio_storage_usage WHERE owner_id=$1', [
          f.owner.userId,
        ])
      ).rows[0].used_bytes,
    );
  const held = await usage();
  await error(
    await call(root + '/purge', request, 'POST', f.other.cookie),
    404,
    'PROJECT_NOT_FOUND',
  );
  await error(
    await call(root + '/purge', { ...request, baseRevision: 1 }),
    409,
    'REVISION_CONFLICT',
  );
  await error(await call(root + '/purge', { ...request, confirmed: true }), 400, 'BODY_INVALID');
  const receipt = { id: p.id, purged: true };
  for (const response of await Promise.all([1, 2].map(() => call(root + '/purge', request))))
    expect(await json(response)).toEqual(receipt);
  await error(
    await call(root + '/purge', { ...request, baseRevision: 1 }),
    409,
    'REQUEST_CONFLICT',
  );
  await error(
    await call(root + '/purge', { ...request, requestId: randomUUID() }),
    404,
    'PROJECT_NOT_FOUND',
  );
  await error(
    await call(root, { name: 'late', baseRevision: 2 }, 'PATCH'),
    404,
    'PROJECT_NOT_FOUND',
  );
  expect(await usage()).toBe(held);
  const resolve = async (dramaProjectId: string) =>
    json(await call('/api/v1/assets/resolve', { dramaProjectId, assetIds: [asset] }));
  expect(await resolve(p.id)).toMatchObject({ assets: [{ available: false }] });
  expect(await resolve(op.projectId)).toMatchObject({ assets: [{ available: true }] });
  expect(
    await json(
      await call('/api/v1/drama-projects/' + op.projectId + '/purge', {
        requestId: randomUUID(),
        baseRevision: 1,
      }),
    ),
  ).toEqual({ id: op.projectId, purged: true });
  expect(await usage()).toBe(held - 42);
  expect(await json(await call(root + '/purge', request))).toEqual(receipt);
  expect(await usage()).toBe(held - 42);
});

it('guards recoverable episode drafts, releases all project positions and restores only matching source snapshots', async () => {
  const assetId = await f.asset();
  const p = await project({ coverAssetId: assetId });
  const e = await episode(p.id);
  const root = '/api/v1/drama-projects/' + p.id;
  const key = { requestId: randomUUID(), baseRevision: p.revision };
  const kinds = [
    'source',
    'subject',
    'shot-candidate',
    'creation-form',
    'shot-audio',
    'composition',
    'render',
    'export',
  ] as const;
  await transaction(f.pool, (client) =>
    syncDramaReferences(
      client,
      f.owner.userId,
      p.id,
      kinds.map((kind) => ({
        position: { kind, id: randomUUID(), episodeId: e.id },
        assetIds: [assetId],
      })),
    ),
  );
  const register = (contextType: string) =>
    transaction(f.pool, (client) =>
      registerAssetHistory(client, {
        ownerId: f.owner.userId,
        producerKind: 'image',
        businessTaskId: randomUUID(),
        outputIndex: 0,
        assetId,
        mediaType: 'image',
        completedAt: new Date().toISOString(),
        outputKind: 'generation',
        displayPrompt: '图',
        transcript: null,
        sourceLabel: '图',
        sourceSnapshot: { name: '快照' },
        width: 100,
        height: 200,
        durationSeconds: null,
        context: { projectId: p.id, contextType, contextId: randomUUID() },
      }),
    );
  const source = await register('drama_shot'),
    other = await register('canvas'),
    active = await register('drama_subject');
  const deleted = await json<{ items: { recycleBatchId: string }[] }>(
    await call('/api/v1/asset-history/deletions', {
      requestId: randomUUID(),
      historyIds: [source.historyId],
    }),
  );
  await f.pool.query(
    `INSERT INTO mio_drama_tasks(owner_id,project_id,request_id,base_revision,action,state,model_ref,
    template_version,snapshot,credential_snapshot,input,error_code,script_progress)
    VALUES($1,$2,$3,1,'script_confirm','failed','test','1','{}','{}','{}','SCRIPT_DAG_EPISODES_INCOMPLETE',
      '{"states":{"1":"failed"},"recoveryUsed":false}')`,
    [f.owner.userId, p.id, randomUUID()],
  );
  const positions = async () =>
    (
      await f.pool.query(
        'SELECT holder_id FROM mio_asset_holders WHERE owner_id=$1 AND holder_type=$2',
        [f.owner.userId, 'drama_project:' + p.id],
      )
    ).rowCount;
  await error(await call(root + '/purge', key), 409, 'PROJECT_BUSY');
  expect(await positions()).toBe(9);
  await f.pool.query(
    `UPDATE mio_drama_tasks SET script_progress=jsonb_set(script_progress,'{recoveryUsed}','true') WHERE project_id=$1`,
    [p.id],
  );
  expect(await json(await call(root + '/purge', key))).toEqual({ id: p.id, purged: true });
  expect(await positions()).toBe(0);
  await json(
    await call('/api/v1/recycle-bin/restores', {
      requestId: randomUUID(),
      batchIds: [deleted.items[0]!.recycleBatchId],
    }),
  );
  const read = async (id: string) =>
    (
      await f.pool.query(
        'SELECT state,source_deleted,source_snapshot FROM mio_asset_history WHERE id=$1',
        [id],
      )
    ).rows[0];
  expect(await read(source.historyId)).toMatchObject({
    state: 'active',
    source_deleted: true,
    source_snapshot: { name: '快照' },
  });
  expect((await read(active.historyId)).source_deleted).toBe(true);
  expect((await read(other.historyId)).source_deleted).toBe(false);
});

it('protects an unknown image while recovery is available and allows purge once the last query is exhausted', async () => {
  await f.pool.query(generationSchemaSQL);
  const p = await project();
  const job = randomUUID();
  await f.pool.query(
    `INSERT INTO mio_image_jobs(id,owner_id,request_id,input_hash,command,state,upstream_task_id,query_attempt,async_max_queries,async_deadline)
    VALUES($1,$2,$3,'test',jsonb_build_object('expiresAt',extract(epoch from now()+interval '1 hour')*1000),'unknown','upstream',1,2,now()+interval '1 hour')`,
    [job, f.owner.userId, randomUUID()],
  );
  await f.pool.query("INSERT INTO mio_image_executions(job_id,phase) VALUES($1,'done')", [job]);
  await f.pool.query(
    `INSERT INTO mio_drama_tasks(owner_id,project_id,request_id,base_revision,action,state,model_ref,
    template_version,snapshot,credential_snapshot,input,output)
    VALUES($1,$2,$3,1,'subject_image','unknown','test','1','{}','{}','{}',$4)`,
    [
      f.owner.userId,
      p.id,
      randomUUID(),
      JSON.stringify([{ status: 'unknown', jobId: job, candidateIds: [] }]),
    ],
  );
  const purge = () =>
    call('/api/v1/drama-projects/' + p.id + '/purge', { requestId: randomUUID(), baseRevision: 1 });
  await error(await purge(), 409, 'PROJECT_BUSY');
  await f.pool.query('UPDATE mio_image_jobs SET query_attempt=async_max_queries WHERE id=$1', [
    job,
  ]);
  expect(await json(await purge())).toEqual({ id: p.id, purged: true });
});

it('fences the late video submission receipt window but not exhausted unknown queries', async () => {
  await f.pool.query(generationSchemaSQL);
  const p = await project();
  const job = randomUUID(),
    requestId = randomUUID();
  await f.pool.query(
    `INSERT INTO mio_video_jobs(id,owner_id,request_id,input_hash,command,state,error_code)
    VALUES($1,$2,$3,'test','{}','unknown','VIDEO_SUBMISSION_UNKNOWN')`,
    [job, f.owner.userId, requestId],
  );
  await f.pool.query(
    `INSERT INTO mio_video_executions(job_id,phase,snapshot,async_max_queries,async_deadline)
    VALUES($1,'done','{}',2,now()+interval '1 hour')`,
    [job],
  );
  await f.pool.query(
    `INSERT INTO mio_drama_tasks(owner_id,project_id,request_id,base_revision,action,state,model_ref,
    template_version,snapshot,credential_snapshot,input,output)
    VALUES($1,$2,$3,1,'shot_video','unknown','test','1','{}','{}',$4,$5)`,
    [
      f.owner.userId,
      p.id,
      randomUUID(),
      JSON.stringify({ targets: [{ request: { requestId } }] }),
      JSON.stringify([{ status: 'unknown', jobId: job }]),
    ],
  );
  const purge = () =>
    call('/api/v1/drama-projects/' + p.id + '/purge', { requestId: randomUUID(), baseRevision: 1 });
  await error(await purge(), 409, 'PROJECT_BUSY');
  await f.pool.query(
    "UPDATE mio_video_jobs SET state='materializing',error_code=NULL WHERE id=$1",
    [job],
  );
  await f.pool.query("UPDATE mio_video_executions SET phase='materializing' WHERE job_id=$1", [
    job,
  ]);
  await f.pool.query(
    "UPDATE mio_drama_tasks SET state='conflicted',output=$2 WHERE project_id=$1",
    [
      p.id,
      JSON.stringify([
        {
          status: 'conflicted',
          jobId: job,
          recovery: { nativeState: 'materializing', observedIndexes: [] },
        },
      ]),
    ],
  );
  await error(await purge(), 409, 'PROJECT_BUSY');
  await f.pool.query(
    "UPDATE mio_video_jobs SET state='unknown',error_code='VIDEO_SUBMISSION_UNKNOWN' WHERE id=$1",
    [job],
  );
  await f.pool.query("UPDATE mio_drama_tasks SET state='unknown',output=$2 WHERE project_id=$1", [
    p.id,
    JSON.stringify([{ status: 'unknown', jobId: job }]),
  ]);
  await f.pool.query(
    "UPDATE mio_video_executions SET phase='done',async_deadline=now() WHERE job_id=$1",
    [job],
  );
  expect(await json(await purge())).toEqual({ id: p.id, purged: true });
});

it('includes script, episode and subject saves in list activity without editing project metadata', async () => {
  const p = await project({ name: '手动保存回归' });
  const path = '/api/v1/drama-projects/' + p.id;
  const old = '2000-01-01T00:00:00.000Z';
  const reset = () =>
    f.pool.query('UPDATE mio_drama_projects SET updated_at=$2,content_edited_at=NULL WHERE id=$1', [
      p.id,
      old,
    ]);
  const activity = async () => {
    const { items } = await json<{ items: { lastActivityAt: string }[] }>(
      await call('/api/v1/drama-projects?q=' + encodeURIComponent('手动保存回归')),
    );
    expect(items).toMatchObject([{ id: p.id, updatedAt: old, revision: p.revision }]);
    expect(items[0]).not.toHaveProperty('content_edited_at');
    return items[0]!.lastActivityAt;
  };
  await reset();
  expect(await activity()).toBe(old);
  await json(
    await call(
      path + '/script/text',
      { requestId: randomUUID(), baseRevision: 1, text: '手动修改剧本' },
      'PUT',
    ),
  );
  expect(await activity()).not.toBe(old);
  await reset();
  const e = await episode(p.id);
  expect(await activity()).not.toBe(old);
  await reset();
  await json(
    await call(
      '/api/v1/drama-episodes/' + e.id + '/script',
      { requestId: randomUUID(), baseRevision: e.revision, text: '分集内容' },
      'PUT',
    ),
  );
  expect(await activity()).not.toBe(old);
  await reset();
  await json(
    await call(path + '/subjects', { requestId: randomUUID(), kind: 'character', name: '小雨' }),
    201,
  );
  expect(await activity()).not.toBe(old);
});
