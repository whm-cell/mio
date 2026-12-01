import { spawnSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { Context } from '@deepseek-ai/cordis';
import WebServer from '@deepseek-ai/dsh-host-webserver';
import Tools from '@deepseek-ai/dsh-tools';
import SystemPrompt from '@deepseek-ai/dsh-system-prompt';
import * as NativeExecutor from '@deepseek-ai/dsh-tool-executor-native';
import { Pool } from 'pg';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import * as Mio from '../../src/plugin.ts';
import { authDatabase } from '../support/auth-database.ts';

const cloud = vi.hoisted(() => ({
  io: vi.fn(() => {
    throw new Error('Drama foundation must not invoke cloud storage');
  }),
  sign: vi.fn((key: string) => `https://cos.test/${encodeURIComponent(key)}`),
}));
vi.mock('../../src/integrations/cos.ts', () => ({
  createCosStorage: () => ({
    uploadUrl: cloud.io,
    downloadUrl: cloud.sign,
    downloadTicket: cloud.io,
    head: cloud.io,
    readMedia: cloud.io,
    copy: cloud.io,
    delete: cloud.io,
  }),
}));

type Options = { method?: string; cookie?: string; origin?: string | null };
let database: Awaited<ReturnType<typeof authDatabase>>;
let observer: Pool;
let ctx: Context;
let plugin: ReturnType<Context['plugin']>;
let origin: string;
let ownerCookie: string;
let otherCookie: string;
let ownerId: string;
const secret = randomBytes(40).toString('hex');
const password = 'drama-test-password-strong-2026';

function call(path: string, value?: unknown, options: Options = {}) {
  const requestOrigin = options.origin === undefined ? origin : options.origin;
  const cookie = options.cookie ?? ownerCookie;
  return fetch(`${origin}${path}`, {
    method: options.method ?? (value === undefined ? 'GET' : 'POST'),
    headers: {
      ...(requestOrigin === null ? {} : { origin: requestOrigin }),
      ...(cookie ? { cookie } : {}),
      ...(value === undefined ? {} : { 'content-type': 'application/json' }),
    },
    ...(value === undefined ? {} : { body: JSON.stringify(value) }),
  });
}
async function read<T>(pending: Promise<Response>, status = 200): Promise<T> {
  const response = await pending;
  expect(response.status, await response.clone().text()).toBe(status);
  return response.json() as Promise<T>;
}
async function failure(pending: Promise<Response>, status: number, code: string) {
  const response = await pending;
  expect(response.status, await response.clone().text()).toBe(status);
  expect(await response.json()).toMatchObject({ error: { code } });
}
async function login(name: string, email: string) {
  const account = await read<{ user: { id: string } }>(
    call('/api/auth/sign-up/email', { name, email, password }, { cookie: '' }),
  );
  const response = await call('/api/auth/sign-in/email', { email, password }, { cookie: '' });
  expect(response.status).toBe(200);
  const cookie = response.headers
    .getSetCookie()
    .map((item) => item.split(';')[0])
    .join('; ');
  return { cookie, id: account.user.id };
}
async function asset(owner: string, contentType = 'image/png') {
  const id = randomUUID();
  await observer.query(
    `INSERT INTO mio_assets(id,owner_id,filename,content_type,size_bytes,staging_key,raw_key,state,expires_at,staging_deleted_at)
     VALUES($1,$2,$3,$4,16,$5,$6,'ready',now(),now())`,
    [
      id,
      owner,
      contentType === 'image/png' ? 'image.png' : 'clip.mp4',
      contentType,
      `staging-${id}`,
      `raw-${id}`,
    ],
  );
  await observer.query('INSERT INTO mio_asset_direct_uploads(asset_id,owner_id) VALUES($1,$2)', [
    id,
    owner,
  ]);
  return id;
}

beforeAll(async () => {
  for (const key of Object.keys(process.env))
    if (key.startsWith('MIO_') && !key.startsWith('MIO_TEST_')) vi.stubEnv(key, undefined);
  database = await authDatabase();
  observer = new Pool({ connectionString: database.observerURL });
  ctx = new Context();
  await ctx.plugin(SystemPrompt);
  await ctx.plugin(Tools);
  await ctx.plugin(NativeExecutor);
  await ctx.plugin(WebServer, { host: '127.0.0.1', port: 0 });
  origin = ctx.webServer.getOrigin();
  for (const [key, value] of Object.entries({
    MIO_API_TOKEN: secret,
    MIO_AUTH_DATABASE_URL: database.url,
    MIO_AUTH_BASE_URL: origin,
    MIO_AUTH_SECRET: secret,
    MIO_AUTH_RATE_LIMIT_BACKEND: 'database',
    MIO_AUTH_ALLOWED_ORIGINS: '[]',
    MIO_ASSETS_DATABASE_URL: database.url,
    MIO_DRAMA_ENABLED: 'true',
    MIO_COS_BUCKET: 'mio-test-1234567890',
    MIO_COS_REGION: 'ap-shanghai',
    MIO_COS_SECRET_ID: 'test-secret-id',
    MIO_COS_SECRET_KEY: 'test-secret-key',
  }))
    vi.stubEnv(key, value);
  for (const file of [
    'scripts/service/migrate-auth.ts',
    'scripts/service/migrate-assets.ts',
    'scripts/service/migrate-asset-library.ts',
    'scripts/service/migrate-drama.ts',
  ]) {
    const result = spawnSync(process.execPath, [file, '--apply'], {
      encoding: 'utf8',
      timeout: 30000,
      env: {
        ...process.env,
        MIO_AUTH_DATABASE_URL: database.url,
        MIO_ASSETS_DATABASE_URL: database.url,
      },
    });
    expect(result.status, `${file} must migrate the isolated fixture`).toBe(0);
  }
  plugin = ctx.plugin(Mio, { tokenEnv: 'MIO_API_TOKEN', allowedOrigins: [] });
  await plugin;
  const owner = await login('Drama owner', 'drama-owner@example.test');
  ownerCookie = owner.cookie;
  ownerId = owner.id;
  otherCookie = (await login('Other owner', 'drama-other@example.test')).cookie;
}, 45000);

afterAll(async () => {
  await plugin?.dispose();
  await observer?.end();
  await database?.close();
});

it('creates, reads, searches, archives and isolates a drama project over HTTP', async () => {
  const requestId = randomUUID();
  const project = await read<{ projectId: string; name: string; revision: string }>(
    call('/api/v1/drama-projects', { requestId, name: '雨巷漫剧' }),
    201,
  );
  const replay = await read<{ projectId: string }>(
    call('/api/v1/drama-projects', { requestId, name: '雨巷漫剧' }),
    201,
  );
  expect(replay.projectId).toBe(project.projectId);
  await failure(
    call('/api/v1/drama-projects', { requestId, name: '换名' }),
    409,
    'REQUEST_CONFLICT',
  );
  const page = await read<{ items: { projectId: string }[] }>(
    call('/api/v1/drama-projects?q=雨巷'),
  );
  expect(page.items.map((item) => item.projectId)).toEqual([project.projectId]);
  await failure(
    call(`/api/v1/drama-projects/${project.projectId}`, undefined, { cookie: otherCookie }),
    404,
    'PROJECT_NOT_FOUND',
  );
  await failure(
    call('/api/v1/drama-projects', { requestId: randomUUID(), name: '无来源' }, { origin: null }),
    403,
    'ORIGIN_REQUIRED',
  );
  const archived = await read<{ archived: boolean }>(
    call(
      `/api/v1/drama-projects/${project.projectId}`,
      {
        requestId: randomUUID(),
        baseRevision: project.revision,
      },
      { method: 'DELETE' },
    ),
  );
  expect(archived.archived).toBe(true);
  const after = await read<{ items: unknown[] }>(call('/api/v1/drama-projects'));
  expect(after.items).toEqual([]);
  const archivedPage = await read<{ items: { projectId: string; archivedAt: string }[] }>(
    call('/api/v1/drama-projects?status=archived&q=雨巷'),
  );
  expect(archivedPage.items.map((item) => item.projectId)).toEqual([project.projectId]);
  expect(archivedPage.items[0]?.archivedAt).toBeTruthy();
  expect(
    (
      await read<{ items: unknown[] }>(
        call('/api/v1/drama-projects?status=archived', undefined, { cookie: otherCookie }),
      )
    ).items,
  ).toEqual([]);
  for (const query of ['status=all', 'status=', 'status=archived&status=active'])
    await failure(call('/api/v1/drama-projects?' + query), 400, 'QUERY_INVALID');
  await failure(
    call(`/api/v1/drama-projects/${project.projectId}/episodes`, {
      requestId: randomUUID(),
      title: '不能修改已归档项目',
    }),
    409,
    'PROJECT_ARCHIVED',
  );
});

it('wires episodes, subjects, shots, finals and the overview read model', async () => {
  const project = await read<{ projectId: string; revision: string }>(
    call('/api/v1/drama-projects', { requestId: randomUUID(), name: '验收漫剧' }),
    201,
  );
  const episode = await read<{ episodeId: string; revision: string }>(
    call(`/api/v1/drama-projects/${project.projectId}/episodes`, {
      requestId: randomUUID(),
      title: '第一集',
      body: '雨夜，林序在钟楼下抬头。',
    }),
    201,
  );
  const scripted = await read<{ revision: string }>(
    call(
      `/api/v1/drama-episodes/${episode.episodeId}`,
      {
        baseRevision: episode.revision,
        status: 'scripted',
      },
      { method: 'PATCH' },
    ),
  );
  await failure(
    call(
      `/api/v1/drama-episodes/${episode.episodeId}`,
      {
        baseRevision: scripted.revision,
        status: 'draft',
      },
      { method: 'PATCH' },
    ),
    409,
    'EPISODE_STATUS_REGRESSION',
  );
  const subject = await read<{ subjectId: string; revision: string }>(
    call(`/api/v1/drama-projects/${project.projectId}/subjects`, {
      requestId: randomUUID(),
      type: 'character',
      name: '林序',
      description: '深色风衣',
    }),
    201,
  );
  await read(
    call(
      `/api/v1/drama-episodes/${episode.episodeId}/subjects`,
      {
        requestId: randomUUID(),
        subjectIds: [subject.subjectId],
      },
      { method: 'PUT' },
    ),
  );
  const image = await asset(ownerId);
  const candidate = await read<{ candidateId: string; assetId: string }>(
    call(`/api/v1/drama-subjects/${subject.subjectId}/candidates`, {
      requestId: randomUUID(),
      source: { kind: 'direct_upload', assetId: image },
    }),
    201,
  );
  const current = await read<{ revision: string }>(
    call(`/api/v1/drama-subjects/${subject.subjectId}`),
  );
  await read(
    call(
      `/api/v1/drama-subjects/${subject.subjectId}/primary`,
      {
        candidateId: candidate.candidateId,
        baseRevision: current.revision,
      },
      { method: 'PUT' },
    ),
  );
  const shot = await read<{ shotId: string; revision: string }>(
    call(`/api/v1/drama-episodes/${episode.episodeId}/shots`, {
      requestId: randomUUID(),
      content: { heading: '近景', description: '林序抬头' },
      subjectIds: [subject.subjectId],
    }),
    201,
  );
  const shotImage = await asset(ownerId);
  const shotCandidate = await read<{ candidateId: string }>(
    call(`/api/v1/drama-shots/${shot.shotId}/candidates`, {
      requestId: randomUUID(),
      source: { kind: 'direct_upload', assetId: shotImage },
      mediaType: 'image',
    }),
    201,
  );
  await read(
    call(
      `/api/v1/drama-shots/${shot.shotId}/final`,
      {
        candidateId: shotCandidate.candidateId,
        baseRevision: shot.revision,
      },
      { method: 'PUT' },
    ),
  );
  const overview = await read<{
    assets: {
      subjects: { primary: unknown; candidates: unknown[] }[];
      storyboards: { shots: { image: { assetId: string } | null }[] }[];
    };
  }>(call(`/api/v1/drama-projects/${project.projectId}/overview`));
  expect(overview.assets.subjects).toEqual([
    expect.objectContaining({
      primary: { candidateId: candidate.candidateId, assetId: image },
      candidates: [expect.objectContaining({ candidateId: candidate.candidateId })],
    }),
  ]);
  expect(overview.assets.storyboards[0]!.shots[0]!.image).toEqual({
    candidateId: shotCandidate.candidateId,
    assetId: shotImage,
  });
  const resolved = await read<{ items: { available: boolean }[] }>(
    call(`/api/v1/drama-projects/${project.projectId}/assets/resolve`, { assetIds: [image] }),
  );
  expect(resolved.items[0]!.available).toBe(true);
  const removed = await read<{ clearedFinal: boolean }>(
    call(
      `/api/v1/drama-shots/${shot.shotId}/candidates/${shotCandidate.candidateId}`,
      {
        requestId: randomUUID(),
      },
      { method: 'DELETE' },
    ),
  );
  expect(removed.clearedFinal).toBe(true);
  const after = await read<{ assets: { storyboards: { shots: { image: unknown }[] }[] } }>(
    call(`/api/v1/drama-projects/${project.projectId}/overview`),
  );
  expect(after.assets.storyboards[0]!.shots[0]!.image).toBeNull();
});
