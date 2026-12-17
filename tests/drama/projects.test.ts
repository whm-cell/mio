import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { dramaFixture } from './fixture.ts';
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
