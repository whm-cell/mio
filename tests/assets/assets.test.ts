import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import type { Server } from 'node:http';
import { spawnSync } from 'node:child_process';
import { Context } from '@deepseek-ai/cordis';
import WebServer from '@deepseek-ai/dsh-host-webserver';
import Tools from '@deepseek-ai/dsh-tools';
import SystemPrompt from '@deepseek-ai/dsh-system-prompt';
import * as NativeExecutor from '@deepseek-ai/dsh-tool-executor-native';
import { Pool } from 'pg';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import * as Mio from '../../src/plugin.ts';
import * as AssetServices from '../../src/assets/service.ts';
import { authDatabase } from '../support/auth-database.ts';
import { recordAssetIntegrities } from '../../src/asset-library/integrity.ts';

const cloud = vi.hoisted(() => ({
  origin: '',
  bytes: new Map<string, Buffer>(),
  sizes: new Map<string, number>(),
  copies: [] as string[],
  failNext: false,
  downloads: [] as { key: string; filename: string; contentType: string }[],
  failAfterCopy: false,
  gate: undefined as undefined | { entered: () => void; release: Promise<void> },
  deleteGate: undefined as undefined | { entered: () => void; release: Promise<void> },
}));

vi.mock('../../src/integrations/cos.ts', () => ({
  createCosStorage: () => ({
    uploadUrl(key: string, size: number) {
      cloud.sizes.set(key, size);
      return `${cloud.origin}/${key}`;
    },
    downloadUrl: (key: string) => `${cloud.origin}/${key}`,
    downloadTicket(key: string, filename: string, contentType: string) {
      cloud.downloads.push({ key, filename, contentType });
      return { downloadUrl: `${cloud.origin}/${key}`, expiresAt: '2026-11-27T12:05:00.000Z' };
    },
    async head(key: string) {
      const value = cloud.bytes.get(key);
      if (!value) throw { statusCode: 404 };
      return { size: value.length, etag: createHash('sha256').update(value).digest('hex') };
    },
    async readMedia(key: string, etag: string, size: number, signal: AbortSignal) {
      signal.throwIfAborted();
      const value = cloud.bytes.get(key);
      if (!value || createHash('sha256').update(value).digest('hex') !== etag)
        throw { statusCode: 412 };
      if (value.length !== size) throw new Error('size mismatch');
      return value;
    },
    async copy(source: string, target: string, etag: string) {
      if (cloud.failNext) {
        cloud.failNext = false;
        throw { statusCode: 503 };
      }
      if (cloud.gate) {
        const gate = cloud.gate;
        cloud.gate = undefined;
        gate.entered();
        await gate.release;
      }
      const value = cloud.bytes.get(source);
      if (!value || createHash('sha256').update(value).digest('hex') !== etag)
        throw { statusCode: 412 };
      if (cloud.bytes.has(target)) throw { statusCode: 409 };
      cloud.copies.push(target);
      cloud.bytes.set(target, Buffer.from(value));
      if (cloud.failAfterCopy) {
        cloud.failAfterCopy = false;
        throw { statusCode: 503 };
      }
    },
    async delete(key: string) {
      if (cloud.deleteGate) {
        const gate = cloud.deleteGate;
        cloud.deleteGate = undefined;
        gate.entered();
        await gate.release;
      }
      cloud.bytes.delete(key);
    },
  }),
}));

let database: Awaited<ReturnType<typeof authDatabase>>;
let observer: Pool;
let ctx: Context;
let plugin: ReturnType<Context['plugin']>;
let service: ReturnType<typeof AssetServices.createAssetService>;
let server: Server;
let origin: string;
let ownerCookie: string;
let otherCookie: string;
const secret = randomBytes(40).toString('hex');
const password = 'assets-test-password-strong-2026';

const call = (
  path: string,
  value?: unknown,
  cookie = ownerCookie,
  extra: Record<string, string> = {},
) =>
  fetch(`${origin}${path}`, {
    method: value === undefined ? 'GET' : 'POST',
    headers: {
      origin,
      ...(value === undefined ? {} : { 'content-type': 'application/json' }),
      ...(cookie ? { cookie } : {}),
      ...extra,
    },
    ...(value === undefined ? {} : { body: JSON.stringify(value) }),
  });
const cookies = (response: Response) =>
  response.headers
    .getSetCookie()
    .map((item) => item.split(';')[0])
    .join('; ');
async function create(bytes = Buffer.from('example video')) {
  const response = await call('/api/v1/assets/uploads', {
    filename: 'video.mp4',
    contentType: 'video/mp4',
    size: bytes.length,
  });
  expect(response.status, await response.clone().text()).toBe(201);
  const value = (await response.json()) as { assetId: string; uploadUrl: string };
  expect((await fetch(value.uploadUrl, { method: 'PUT', body: bytes })).status).toBe(200);
  return value;
}

async function selectionMetadataSnapshot() {
  return (
    await observer.query(`SELECT
      (SELECT jsonb_agg(to_jsonb(a) ORDER BY a.id) FROM mio_assets a) AS assets,
      (SELECT jsonb_agg(to_jsonb(o) ORDER BY o.id) FROM mio_library_outputs o) AS outputs,
      (SELECT jsonb_agg(to_jsonb(h) ORDER BY h.id) FROM mio_library_history h) AS history,
      (SELECT jsonb_agg(to_jsonb(r) ORDER BY r.id) FROM mio_library_references r) AS refs,
      (SELECT jsonb_agg(to_jsonb(f) ORDER BY f.id) FROM mio_personal_folders f) AS folders,
      (SELECT jsonb_agg(to_jsonb(i) ORDER BY i.id) FROM mio_personal_items i) AS items`)
  ).rows;
}

async function resolveSelectionWithoutMetadataWrites(assetIds: string[], cookie = ownerCookie) {
  const before = await selectionMetadataSnapshot();
  const tickets = cloud.downloads.length;
  const response = await call('/api/v1/assets/resolve', { assetIds }, cookie);
  expect(response.status, await response.clone().text()).toBe(200);
  const result = await response.json();
  expect(await selectionMetadataSnapshot()).toEqual(before);
  // This spy records explicit download tickets, not generic downloadUrl calls.
  expect(cloud.downloads.length).toBe(tickets);
  return result;
}

beforeAll(async () => {
  server = createServer(async (request, response) => {
    const key = decodeURIComponent((request.url ?? '').slice(1));
    if (request.method === 'PUT') {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      const data = Buffer.concat(chunks);
      if (cloud.sizes.get(key) !== data.length) {
        response.writeHead(400).end();
        return;
      }
      cloud.bytes.set(key, data);
      response.writeHead(200).end();
      return;
    }
    const data = cloud.bytes.get(key);
    if (!data) response.writeHead(404).end();
    else response.writeHead(200).end(data);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('fake cloud address missing');
  cloud.origin = `http://127.0.0.1:${address.port}`;
  database = await authDatabase();
  observer = new Pool({ connectionString: database.observerURL });
  ctx = new Context();
  await ctx.plugin(SystemPrompt);
  await ctx.plugin(Tools);
  await ctx.plugin(NativeExecutor);
  await ctx.plugin(WebServer, { host: '127.0.0.1', port: 0 });
  origin = ctx.webServer.getOrigin();
  vi.stubEnv('MIO_API_TOKEN', secret);
  vi.stubEnv('MIO_AUTH_DATABASE_URL', database.url);
  vi.stubEnv('MIO_AUTH_BASE_URL', origin);
  vi.stubEnv('MIO_AUTH_SECRET', secret);
  vi.stubEnv('MIO_AUTH_RATE_LIMIT_BACKEND', 'database');
  vi.stubEnv('MIO_AUTH_ALLOWED_ORIGINS', '[]');
  vi.stubEnv('MIO_ASSETS_DATABASE_URL', database.url);
  vi.stubEnv('MIO_PERSONAL_LIBRARY_ENABLED', 'true');
  vi.stubEnv('MIO_COS_BUCKET', 'mio-test-1234567890');
  vi.stubEnv('MIO_COS_REGION', 'ap-shanghai');
  vi.stubEnv('MIO_COS_SECRET_ID', 'test-secret-id');
  vi.stubEnv('MIO_COS_SECRET_KEY', 'test-secret-key');
  for (const file of [
    'scripts/service/migrate-auth.ts',
    'scripts/service/migrate-assets.ts',
    'scripts/service/migrate-asset-library.ts',
    'scripts/service/migrate-personal-library.ts',
  ]) {
    const result = spawnSync(process.execPath, [file, '--apply'], {
      encoding: 'utf8',
      timeout: 30000,
    });
    expect(result.status, result.stdout + result.stderr).toBe(0);
  }
  const original = AssetServices.createAssetService;
  vi.spyOn(AssetServices, 'createAssetService').mockImplementation((...args) => {
    service = original(...args);
    return service;
  });
  plugin = ctx.plugin(Mio, { tokenEnv: 'MIO_API_TOKEN', allowedOrigins: [] });
  await plugin;
  const owner = await call(
    '/api/auth/sign-up/email',
    { name: 'Owner', email: 'assets-owner@example.test', password },
    '',
  );
  expect(owner.status, await owner.clone().text()).toBe(200);
  ownerCookie = cookies(owner);
  const other = await call(
    '/api/auth/sign-up/email',
    { name: 'Other', email: 'assets-other@example.test', password },
    '',
  );
  expect(other.status, await other.clone().text()).toBe(200);
  otherCookie = cookies(other);
}, 45000);

afterAll(async () => {
  try {
    if (ctx) await ctx.fiber.dispose();
  } finally {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    if (observer) await observer.end();
    if (database) await database.close();
    if (server)
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
  }
}, 30000);

it('serves personal folders through the plugin with idempotency, ownership and revisions', async () => {
  const requestId = randomUUID();
  const path = '/api/v1/personal-library/folders';
  expect((await call(path, { requestId, name: '  风景  ' }, '')).status).toBe(401);
  const response = await call(path, { requestId, name: '  风景  ' });
  expect(response.status, await response.clone().text()).toBe(200);
  const folder = await response.json();
  expect(folder).toMatchObject({ name: '风景', displayDepth: 2, revision: '0' });
  expect(await (await call(path, { requestId, name: '  风景  ' })).json()).toEqual(folder);
  expect((await call(path, { requestId, name: 'different' })).status).toBe(409);
  expect((await call(`${path}/${folder.folderId}`, undefined, otherCookie)).status).toBe(404);
  expect(await (await call(`${path}/${folder.folderId}`)).json()).toEqual({
    folder,
    breadcrumbs: [folder],
  });
  expect((await call(`${path}/${folder.folderId}?limit=1`)).status).toBe(400);
  expect((await call(`${path}?limit=1`, { requestId: randomUUID(), name: 'query' })).status).toBe(
    400,
  );
  expect((await call(path, { requestId: randomUUID(), name: '风景' })).status).toBe(409);
  const patch = (body: unknown, cookie = ownerCookie) =>
    fetch(`${origin}${path}/${folder.folderId}`, {
      method: 'PATCH',
      headers: { origin, cookie, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
  const changed = await patch({ baseRevision: '0', name: '山景' });
  expect(changed.status).toBe(200);
  expect(await changed.json()).toMatchObject({ name: '山景', revision: '1' });
  expect((await patch({ baseRevision: '0', name: '旧版本' })).status).toBe(409);
  expect((await patch({ baseRevision: '1', name: 'unauthorized' }, otherCookie)).status).toBe(404);
  expect((await call(path, { requestId: randomUUID(), name: 'x', owner: 'other' })).status).toBe(
    400,
  );
});

it('browses personal nodes with breadcrumbs, mixed pagination and account-bound queries', async () => {
  const path = '/api/v1/personal-library/nodes';
  const folderPath = '/api/v1/personal-library/folders';
  const makeFolder = async (name: string, parentId: string | null = null) => {
    const response = await call(folderPath, { requestId: randomUUID(), parentId, name });
    expect(response.status, await response.clone().text()).toBe(200);
    return response.json();
  };
  const parent = await makeFolder('分页测试');
  const query = `${path}?folderId=${parent.folderId}`;
  expect((await call(path, undefined, '')).status).toBe(401);
  expect((await call(query, undefined, otherCookie)).status).toBe(404);
  expect((await call(`${path}?folderId=${randomUUID()}`)).status).toBe(404);
  const empty = await fetch(`${origin}${query}`, { headers: { cookie: ownerCookie } });
  expect(empty.status).toBe(200);
  expect(await empty.json()).toEqual({
    folder: parent,
    breadcrumbs: [parent],
    items: [],
    nextCursor: null,
  });
  const zeta = await makeFolder('zeta', parent.folderId);
  const alpha = await makeFolder('Alpha', parent.folderId);
  expect(await (await call(`${folderPath}/${alpha.folderId}`)).json()).toEqual({
    folder: alpha,
    breadcrumbs: [parent, alpha],
  });
  const asset = await create();
  expect((await call(`/api/v1/assets/${asset.assetId}/complete`, {})).status).toBe(200);
  const owner = (
    await observer.query<{ owner_id: string }>('SELECT owner_id FROM mio_assets WHERE id=$1', [
      asset.assetId,
    ])
  ).rows[0]!.owner_id;
  const fileIds = [randomUUID(), randomUUID()].sort();
  for (const id of fileIds)
    await observer.query(
      `INSERT INTO mio_personal_items(id,owner_id,folder_id,asset_id,name,name_key)
      VALUES($1,$2,$3,$4,'a.mp4','a.mp4')`,
      [id, owner, parent.folderId, asset.assetId],
    );
  const response = await call(query);
  expect(response.status, await response.clone().text()).toBe(200);
  const full = await response.json();
  expect(full).toMatchObject({ folder: parent, breadcrumbs: [parent], nextCursor: null });
  expect(full.items).toMatchObject([
    { kind: 'folder', folderId: alpha.folderId },
    { kind: 'folder', folderId: zeta.folderId },
    ...fileIds.map((libraryItemId) => ({
      kind: 'file',
      libraryItemId,
      folderId: parent.folderId,
      assetId: asset.assetId,
      name: 'a.mp4',
      contentType: 'video/mp4',
      size: 13,
      revision: '0',
    })),
  ]);
  for (const limit of [1, 2]) {
    const collected = [];
    let cursor: string | null = null;
    for (let page = 0; page < 10; page++) {
      const response = await call(
        `${query}&limit=${limit}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`,
      );
      expect(response.status, await response.clone().text()).toBe(200);
      const result = await response.json();
      collected.push(...result.items);
      cursor = result.nextCursor;
      if (cursor === null) break;
    }
    expect(collected).toEqual(full.items);
  }
  for (const suffix of [
    'unknown=1',
    'owner=forged',
    'folderId=bad',
    'folderId=root',
    'limit=',
    'limit=0',
    'limit=101',
    'limit=01',
    'limit=-1',
    'limit=1.5',
    'limit=1e2',
    'limit=1&limit=2',
    'folderId=&folderId=',
    'cursor=',
    'cursor=a&cursor=b',
  ]) {
    const response = await call(`${path}?${suffix}`);
    expect(response.status, suffix).toBe(400);
    expect(await response.json()).toMatchObject({ error: { code: 'QUERY_INVALID' } });
  }
  expect((await call(`${query}&limit=100`)).status).toBe(200);
  expect((await call(`${query}&folderId=${parent.folderId}`)).status).toBe(400);
  for (const rootPath of [path, `${path}?folderId=`]) {
    const response = await call(rootPath);
    expect(response.status).toBe(200);
    const result = await response.json();
    expect(result).toMatchObject({ folder: null, breadcrumbs: [] });
    expect(result.items).toContainEqual({ kind: 'folder', ...parent });
  }
  const rootPage = await (await call(`${path}?limit=1`)).json();
  expect(rootPage.nextCursor).toEqual(expect.any(String));
  const crossAccount = await call(
    `${path}?cursor=${encodeURIComponent(rootPage.nextCursor)}`,
    undefined,
    otherCookie,
  );
  expect(crossAccount.status).toBe(400);
  expect(await crossAccount.json()).toMatchObject({ error: { code: 'CURSOR_INVALID' } });
  const firstPage = await (await call(`${query}&limit=1`)).json();
  const crossDirectory = await call(
    `${path}?folderId=${alpha.folderId}&cursor=${encodeURIComponent(firstPage.nextCursor)}`,
  );
  expect(crossDirectory.status).toBe(400);
  expect(await crossDirectory.json()).toMatchObject({ error: { code: 'CURSOR_INVALID' } });
  const invalid = await call(`${query}&cursor=invalid`);
  expect(invalid.status).toBe(400);
  expect(await invalid.json()).toMatchObject({ error: { code: 'CURSOR_INVALID' } });
  expect(
    (await call(query, undefined, ownerCookie, { origin: 'https://other.invalid' })).status,
  ).toBe(403);
  const options = await fetch(`${origin}${path}`, { method: 'OPTIONS', headers: { origin } });
  expect(options.status).toBe(204);
  expect(options.headers.get('access-control-allow-methods')).toBe('GET, OPTIONS');
  expect((await fetch(`${origin}${path}`, { method: 'OPTIONS' })).status).toBe(403);
  const wrongMethod = await call(path, {});
  expect(wrongMethod.status).toBe(405);
  expect(wrongMethod.headers.get('allow')).toBe('GET, OPTIONS');
  expect((await call(`${path}/extra`)).status).toBe(404);
  expect(
    (
      await fetch(`${origin}${folderPath}/${alpha.folderId}?limit=1`, {
        method: 'PATCH',
        headers: { cookie: ownerCookie, origin, 'content-type': 'application/json' },
        body: JSON.stringify({ baseRevision: '0', name: 'invalid-query' }),
      })
    ).status,
  ).toBe(400);
  await observer.query('UPDATE mio_personal_folders SET deleted_at=now() WHERE id=$1', [
    alpha.folderId,
  ]);
  const stale = await call(`${query}&cursor=${encodeURIComponent(firstPage.nextCursor)}`);
  expect(stale.status).toBe(400);
  expect(await stale.json()).toMatchObject({ error: { code: 'CURSOR_INVALID' } });
  expect((await call(`${path}?folderId=${alpha.folderId}`)).status).toBe(404);
  expect((await call(`${folderPath}/${alpha.folderId}`)).status).toBe(404);
});

it('saves history to personal files with atomic references and independent selection authorization', async () => {
  const path = '/api/v1/personal-library/saves';
  const asset = await create();
  expect((await call(`/api/v1/assets/${asset.assetId}/complete`, {})).status).toBe(200);
  const owner = (
    await observer.query<{ owner_id: string }>('SELECT owner_id FROM mio_assets WHERE id=$1', [
      asset.assetId,
    ])
  ).rows[0]!.owner_id;
  const histories = [randomUUID(), randomUUID()];
  for (const history of histories) {
    const output = randomUUID();
    await observer.query(
      `INSERT INTO mio_library_outputs(id,owner_id,source_kind,business_task_id,output_index,asset_id)
      VALUES($1,$2,'test',$3,0,$4)`,
      [output, owner, randomUUID(), asset.assetId],
    );
    await observer.query(
      `INSERT INTO mio_library_history(id,owner_id,output_id,asset_id,display_name,media_type,source_snapshot)
      VALUES($1,$2,$3,$4,'saved.mp4','video','{}')`,
      [history, owner, output, asset.assetId],
    );
  }
  const folderResponse = await call('/api/v1/personal-library/folders', {
    requestId: randomUUID(),
    name: '主动保存',
  });
  expect(folderResponse.status).toBe(200);
  const folder = await folderResponse.json();
  const sources = histories.map((historyId) => ({ kind: 'generation_history', historyId }));
  const body = {
    requestId: randomUUID(),
    folderId: folder.folderId,
    sources: [sources[0], sources[0], sources[1]],
  };
  expect((await call(path, body, '')).status).toBe(401);
  expect((await call(path, body, otherCookie)).status).toBe(404);
  expect((await call(path, { ...body, folderId: null }, otherCookie)).status).toBe(404);
  expect(
    (
      await fetch(`${origin}${path}`, {
        method: 'POST',
        headers: { cookie: ownerCookie, 'content-type': 'application/json' },
        body: JSON.stringify(body),
      })
    ).status,
  ).toBe(403);
  expect((await call(path, body, ownerCookie, { origin: 'https://other.invalid' })).status).toBe(
    403,
  );
  expect((await call(path, body, ownerCookie, { 'content-type': 'text/plain' })).status).toBe(415);
  expect((await call(`${path}?limit=1`, body)).status).toBe(400);
  for (const invalid of [
    {},
    { ...body, requestId: 'bad' },
    { ...body, owner: 'forged' },
    { ...body, folderId: '' },
    { ...body, folderId: 'bad' },
    { ...body, sources: [] },
    { ...body, sources: null },
    { ...body, sources: [null] },
    { ...body, sources: ['history'] },
    { ...body, sources: [{}] },
    { ...body, sources: [{ kind: 'generation_history', historyId: 'bad' }] },
    { ...body, sources: [{ ...sources[0], assetId: asset.assetId }] },
    { ...body, sources: [{ kind: 'business_reference', businessReferenceId: randomUUID() }] },
    { ...body, sources: [{ kind: 'project_upload', assetId: asset.assetId }] },
    { ...body, sources: Array.from({ length: 101 }, () => sources[0]) },
  ]) {
    const response = await call(path, invalid);
    expect(response.status, JSON.stringify(invalid)).toBe(400);
    expect(await response.json()).toMatchObject({ error: { code: 'BODY_INVALID' } });
  }
  expect((await call(path, { ...body, padding: 'x'.repeat(33000) })).status).toBe(413);
  const options = await fetch(`${origin}${path}`, { method: 'OPTIONS', headers: { origin } });
  expect(options.status).toBe(204);
  expect(options.headers.get('access-control-allow-methods')).toBe('POST, OPTIONS');
  const get = await call(path);
  expect(get.status).toBe(405);
  expect(get.headers.get('allow')).toBe('POST, OPTIONS');
  expect((await call(`${path}/extra`, body)).status).toBe(404);
  const response = await call(path, body);
  expect(response.status, await response.clone().text()).toBe(200);
  const saved = await response.json();
  expect(saved.items).toHaveLength(2);
  for (const item of saved.items) {
    expect(item).toMatchObject({
      kind: 'file',
      folderId: folder.folderId,
      assetId: asset.assetId,
      name: 'saved.mp4',
      contentType: 'video/mp4',
      size: 13,
      revision: '0',
    });
    expect(item).not.toHaveProperty('raw_key');
  }
  expect(saved.items[0].libraryItemId).not.toBe(saved.items[1].libraryItemId);
  expect(await (await call(path, body)).json()).toEqual(saved);
  expect((await call(path, { ...body, folderId: null })).status).toBe(409);
  expect((await call(path, { ...body, sources: [sources[1], sources[0]] })).status).toBe(409);
  const again = await (
    await call(path, {
      requestId: randomUUID(),
      sources: Array.from({ length: 100 }, () => sources[0]),
    })
  ).json();
  expect(again.items).toHaveLength(1);
  expect(again.items[0].folderId).toBeNull();
  expect(saved.items.map((item: { libraryItemId: string }) => item.libraryItemId)).not.toContain(
    again.items[0].libraryItemId,
  );
  const list = await (
    await call(`/api/v1/personal-library/nodes?folderId=${folder.folderId}`)
  ).json();
  expect(list.items).toHaveLength(2);
  expect(list.items).toEqual(expect.arrayContaining(saved.items));
  const references = await observer.query(
    `SELECT resource_id,asset_id FROM mio_library_references
    WHERE owner_id=$1 AND asset_id=$2 AND consumer_kind='personal-library-item' AND position_key='source'`,
    [owner, asset.assetId],
  );
  expect(references.rows.map((row) => row.resource_id).sort()).toEqual(
    [...saved.items, ...again.items].map((item) => item.libraryItemId).sort(),
  );
  await observer.query('UPDATE mio_library_history SET deleted_at=now() WHERE asset_id=$1', [
    asset.assetId,
  ]);
  const resolve = async (cookie = ownerCookie) =>
    (await (await call('/api/v1/assets/resolve', { assetIds: [asset.assetId] }, cookie)).json())
      .items;
  expect(await resolve()).toMatchObject([{ assetId: asset.assetId, available: true }]);
  expect(await resolve(otherCookie)).toEqual([{ assetId: asset.assetId, available: false }]);
  expect((await call(path, { requestId: randomUUID(), sources })).status).toBe(404);
  expect(await (await call(path, body)).json()).toEqual(saved);
  await observer.query('UPDATE mio_personal_items SET deleted_at=now() WHERE asset_id=$1', [
    asset.assetId,
  ]);
  expect(await resolve()).toEqual([{ assetId: asset.assetId, available: false }]);
  const orphan = randomUUID();
  await observer.query(
    `INSERT INTO mio_personal_items(id,owner_id,asset_id,name,name_key) VALUES($1,$2,$3,'orphan.mp4','orphan.mp4')`,
    [orphan, owner, asset.assetId],
  );
  expect(await resolve()).toEqual([{ assetId: asset.assetId, available: false }]);
  await observer.query('UPDATE mio_personal_items SET deleted_at=NULL WHERE id=$1', [
    saved.items[0].libraryItemId,
  ]);
  await observer.query(
    `UPDATE mio_library_references SET position_key='wrong' WHERE owner_id=$1 AND consumer_kind='personal-library-item' AND resource_id=$2`,
    [owner, saved.items[0].libraryItemId],
  );
  expect(await resolve()).toEqual([{ assetId: asset.assetId, available: false }]);
});

it('uploads privately to personal files through the plugin and returns final cancellation facts', async () => {
  const base = '/api/v1/personal-library/uploads';
  const folder = await (
    await call('/api/v1/personal-library/folders', { requestId: randomUUID(), name: 'HTTP上传' })
  ).json();
  const data = Buffer.alloc(32);
  data.writeUInt32BE(16, 0);
  data.write('ftyp', 4);
  data.write('isom', 8);
  const body = {
    requestId: randomUUID(),
    folderId: folder.folderId,
    files: [
      { filename: '本地.MP4', contentType: '', size: data.length },
      { filename: 'wrong.webp', size: 12 },
    ],
  };
  const created = await call(base, body);
  expect(created.status, await created.clone().text()).toBe(200);
  const batch = await created.json();
  const ticket = batch.items[0];
  expect(batch.items[1]).toEqual({ index: 1, error: { code: 'UPLOAD_TYPE_INVALID' } });
  expect(ticket.uploadHeaders).toEqual({ 'x-cos-acl': 'private' });
  expect(ticket.uploadExpiresAt).toMatch(/Z$/);
  expect(await (await call(base, body)).json()).toEqual(batch);
  expect((await call(base, { ...body, files: body.files.slice(0, 1) })).status).toBe(409);
  expect((await call(`/api/v1/assets/${ticket.assetId}/complete`, {})).status).toBe(409);
  expect((await call(`${base}/${ticket.uploadId}/complete`, {}, otherCookie)).status).toBe(404);
  expect((await call(`${base}/${ticket.uploadId}/complete`, {})).status).toBe(409);
  expect(
    (await fetch(ticket.uploadUrl, { method: 'PUT', headers: ticket.uploadHeaders, body: data }))
      .status,
  ).toBe(200);
  const done = await call(`${base}/${ticket.uploadId}/complete`, {});
  expect(done.status, await done.clone().text()).toBe(200);
  const completed = await done.json();
  expect(completed).toMatchObject({
    uploadId: ticket.uploadId,
    state: 'completed',
    item: {
      kind: 'file',
      folderId: folder.folderId,
      assetId: ticket.assetId,
      name: '本地.MP4',
      contentType: 'video/mp4',
      size: 32,
    },
  });
  expect(await (await call(`${base}/${ticket.uploadId}/complete`, {})).json()).toEqual(completed);
  const remove = (id: string, cookie = ownerCookie) =>
    fetch(`${origin}${base}/${id}`, {
      method: 'DELETE',
      headers: { origin, cookie, 'content-type': 'application/json' },
      body: '{}',
    });
  expect(await (await remove(ticket.uploadId)).json()).toEqual(completed);
  expect(
    (await (await call(`/api/v1/personal-library/nodes?folderId=${folder.folderId}`)).json()).items,
  ).toMatchObject([completed.item]);
  expect(
    (await (await call('/api/v1/assets/resolve', { assetIds: [ticket.assetId] })).json()).items[0]
      .available,
  ).toBe(true);
  expect(
    (await observer.query('SELECT id FROM mio_library_history WHERE asset_id=$1', [ticket.assetId]))
      .rowCount,
  ).toBe(0);
  const cancelBatch = await (
    await call(base, { requestId: randomUUID(), files: [{ filename: 'cancel.mp4', size: 32 }] })
  ).json();
  const cancelled = cancelBatch.items[0];
  expect(await (await remove(cancelled.uploadId)).json()).toMatchObject({ state: 'cancelled' });
  expect((await call(`${base}/${cancelled.uploadId}/complete`, {})).status).toBe(409);
  expect((await remove(cancelled.uploadId, otherCookie)).status).toBe(404);
  for (const value of [
    { files: [] },
    { ...body, requestId: 'bad' },
    { ...body, files: [] },
    { ...body, files: Array(51).fill(body.files[0]) },
    { ...body, owner: 'other' },
    { ...body, folderId: '' },
    { ...body, files: [{ ...body.files[0], assetId: ticket.assetId }] },
  ])
    expect((await call(base, value)).status).toBe(400);
  expect((await call(base, body, '')).status).toBe(401);
  expect((await call(base + '?q=x', body)).status).toBe(400);
  expect(
    (await call(`${base}/${ticket.uploadId}/complete`, { assetId: ticket.assetId })).status,
  ).toBe(400);
  expect(
    (
      await call(base, {
        requestId: randomUUID(),
        files: [{ filename: 'x'.repeat(32768), size: 1 }],
      })
    ).status,
  ).toBe(413);
  expect((await call(base, body, ownerCookie, { origin: 'https://evil.invalid' })).status).toBe(
    403,
  );
  expect((await call(base, body, ownerCookie, { 'content-type': 'text/plain' })).status).toBe(415);
  expect((await call(`${base}/${ticket.uploadId}`)).status).toBe(405);
  for (const [path, method] of [
    [base, 'POST, OPTIONS'],
    [`${base}/${ticket.uploadId}`, 'DELETE, OPTIONS'],
    [`${base}/${ticket.uploadId}/complete`, 'POST, OPTIONS'],
  ]) {
    const options = await fetch(`${origin}${path}`, { method: 'OPTIONS', headers: { origin } });
    expect(options.status).toBe(204);
    expect(options.headers.get('access-control-allow-methods')).toBe(method);
  }
});

it('searches personal file names through the plugin with literal queries, paths and account-bound pagination', async () => {
  const base = '/api/v1/personal-library';
  const path = `${base}/search`;
  const parent = await (
    await call(`${base}/folders`, { requestId: randomUUID(), name: '搜索路径' })
  ).json();
  const child = await (
    await call(`${base}/folders`, {
      requestId: randomUUID(),
      name: '下层',
      parentId: parent.folderId,
    })
  ).json();
  const asset = await create();
  expect((await call(`/api/v1/assets/${asset.assetId}/complete`, {})).status).toBe(200);
  const owner = (
    await observer.query('SELECT owner_id FROM mio_assets WHERE id=$1', [asset.assetId])
  ).rows[0].owner_id;
  const ids = [randomUUID(), randomUUID()].sort();
  for (const id of ids)
    await observer.query(
      `INSERT INTO mio_personal_items(id,owner_id,folder_id,asset_id,name,name_key)
    VALUES($1,$2,$3,$4,'测试%_夜景.MP4','测试%_夜景.mp4')`,
      [id, owner, child.folderId, asset.assetId],
    );
  const query = `${path}?q=${encodeURIComponent('测试%_夜景')}`;
  const first = await call(`${query}&limit=1`);
  expect(first.status, await first.clone().text()).toBe(200);
  expect(first.headers.get('cache-control')).toContain('no-store');
  const page = await first.json();
  expect(page.items).toMatchObject([
    {
      libraryItemId: ids[0],
      folderId: child.folderId,
      assetId: asset.assetId,
      breadcrumbs: [
        { folderId: parent.folderId, name: '搜索路径' },
        { folderId: child.folderId, name: '下层' },
      ],
    },
  ]);
  expect(page.items).toHaveLength(1);
  const next = `${query}&cursor=${encodeURIComponent(page.nextCursor)}`;
  expect((await (await call(next)).json()).items).toMatchObject([{ libraryItemId: ids[1] }]);
  expect(await (await call(query, undefined, otherCookie)).json()).toEqual({
    items: [],
    nextCursor: null,
  });
  expect((await call(next, undefined, otherCookie)).status).toBe(400);
  expect((await call(`${path}?q=夜&cursor=${encodeURIComponent(page.nextCursor)}`)).status).toBe(
    400,
  );
  expect((await call(query, undefined, '')).status).toBe(401);
  expect(
    (await call(query, undefined, ownerCookie, { origin: 'https://evil.invalid' })).status,
  ).toBe(403);
  expect((await fetch(`${origin}${query}`, { headers: { cookie: ownerCookie } })).status).toBe(200);
  for (const params of [
    '',
    'q=',
    'q=%20%20',
    'q=夜&q=景',
    'q=夜&folderId=',
    'q=夜&owner=other',
    'q=夜&mediaType=video',
    'q=夜&limit=0',
    'q=夜&limit=101',
    'q=夜&limit=01',
    'q=夜&limit=2&limit=2',
    'q=夜&cursor=',
    'q=夜&cursor=a&cursor=b',
    'q=a%00b',
    `q=${encodeURIComponent('景'.repeat(86))}`,
  ]) {
    const response = await call(`${path}?${params}`);
    expect(response.status, params).toBe(400);
    expect(await response.json()).toMatchObject({ error: { code: 'QUERY_INVALID' } });
  }
  expect((await call(path, {})).status).toBe(405);
  const options = await fetch(`${origin}${path}`, { method: 'OPTIONS', headers: { origin } });
  expect(options.status).toBe(204);
  expect(options.headers.get('access-control-allow-methods')).toBe('GET, OPTIONS');
  await observer.query('UPDATE mio_personal_folders SET deleted_at=now() WHERE id=$1', [
    parent.folderId,
  ]);
  expect(await (await call(query)).json()).toEqual({ items: [], nextCursor: null });
  expect((await call(next)).status).toBe(400);
});

it('renames, moves and copies personal files and trees through the registered plugin', async () => {
  const base = '/api/v1/personal-library';
  const makeFolder = async (name: string, parentId: string | null = null) => {
    const response = await call(`${base}/folders`, { requestId: randomUUID(), parentId, name });
    expect(response.status, await response.clone().text()).toBe(200);
    return response.json();
  };
  const root = await makeFolder('原子整理');
  const child = await makeFolder('子目录', root.folderId);
  const target = await makeFolder('整理目标');
  const asset = await create();
  expect((await call(`/api/v1/assets/${asset.assetId}/complete`, {})).status).toBe(200);
  const owner = (
    await observer.query<{ owner_id: string }>('SELECT owner_id FROM mio_assets WHERE id=$1', [
      asset.assetId,
    ])
  ).rows[0]!.owner_id;
  const fileId = randomUUID();
  await observer.query(
    `INSERT INTO mio_personal_items(id,owner_id,folder_id,asset_id,name,name_key)
    VALUES($1,$2,$3,$4,'file.mp4','file.mp4')`,
    [fileId, owner, child.folderId, asset.assetId],
  );
  const patch = (body: unknown, cookie = ownerCookie, suffix = '') =>
    fetch(`${origin}${base}/items/${fileId}${suffix}`, {
      method: 'PATCH',
      headers: { origin, cookie, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
  expect((await patch({ baseRevision: '0', name: 'new.mp4' }, otherCookie)).status).toBe(404);
  expect((await patch({ baseRevision: '0', name: 'new.mp4' }, '')).status).toBe(401);
  expect((await patch({ baseRevision: '00', name: 'bad' })).status).toBe(400);
  const badName = await patch({ baseRevision: '0', name: 'a/b' });
  expect(badName.status).toBe(400);
  expect(await badName.json()).toMatchObject({ error: { code: 'ITEM_NAME_INVALID' } });
  expect((await patch({ baseRevision: '0', name: 'bad' }, ownerCookie, '?x=1')).status).toBe(400);
  const renamed = await patch({ baseRevision: '0', name: '  new.mp4  ' });
  expect(renamed.status).toBe(200);
  expect(await renamed.json()).toMatchObject({
    kind: 'file',
    libraryItemId: fileId,
    name: 'new.mp4',
    revision: '1',
  });
  expect((await patch({ baseRevision: '0', name: 'stale' })).status).toBe(409);
  const itemSelection = { kind: 'file', libraryItemId: fileId, revision: '1' };
  const folderSelection = { kind: 'folder', folderId: root.folderId, revision: '0' };
  for (const action of ['moves', 'copies']) {
    const path = `${base}/${action}`;
    const body = {
      requestId: randomUUID(),
      targetFolderId: target.folderId,
      items: [folderSelection],
    };
    expect((await call(path, body, '')).status).toBe(401);
    expect((await call(path, body, otherCookie)).status).toBe(404);
    expect((await call(path, body, ownerCookie, { origin: 'https://other.invalid' })).status).toBe(
      403,
    );
    expect((await call(path, body, ownerCookie, { 'content-type': 'text/plain' })).status).toBe(
      415,
    );
    expect((await call(`${path}?x=1`, body)).status).toBe(400);
    const invalidBodies = [
      {},
      { ...body, requestId: 'bad' },
      { ...body, owner: 'forged' },
      { ...body, targetFolderId: '' },
      { ...body, items: [] },
      { ...body, items: null },
      { ...body, items: [null] },
      { ...body, items: [{ ...folderSelection, revision: '01' }] },
      { ...body, items: [{ ...folderSelection, revision: -1 }] },
      { ...body, items: [{ ...folderSelection, libraryItemId: fileId }] },
      { ...body, items: [{ ...itemSelection, folderId: root.folderId }] },
      { ...body, items: [{ kind: 'file', libraryItemId: root.folderId }] },
      { ...body, items: [{ kind: 'unknown', revision: '0', folderId: root.folderId }] },
      { ...body, items: Array.from({ length: 101 }, () => folderSelection) },
    ];
    for (const invalid of invalidBodies) {
      const response = await call(path, invalid);
      expect(response.status, JSON.stringify(invalid)).toBe(400);
      expect(await response.json()).toMatchObject({ error: { code: 'BODY_INVALID' } });
    }
    expect((await call(path, { ...body, padding: 'x'.repeat(33000) })).status).toBe(413);
    const missing = await call(path, {
      ...body,
      targetFolderId: null,
      items: [{ ...itemSelection, libraryItemId: randomUUID() }],
    });
    expect(missing.status).toBe(404);
    expect(await missing.json()).toMatchObject({ error: { code: 'ITEM_NOT_FOUND' } });
    const cycle = await call(path, { ...body, targetFolderId: child.folderId });
    expect(cycle.status).toBe(409);
    expect(await cycle.json()).toMatchObject({ error: { code: 'FOLDER_CYCLE' } });
    const options = await fetch(`${origin}${path}`, { method: 'OPTIONS', headers: { origin } });
    expect(options.status).toBe(204);
    expect(options.headers.get('access-control-allow-methods')).toBe('POST, OPTIONS');
    expect((await call(path)).status).toBe(405);
    expect((await call(`${path}/extra`, body)).status).toBe(404);
  }
  const copyBody = {
    requestId: randomUUID(),
    targetFolderId: target.folderId,
    items: [itemSelection],
  };
  const copyResponse = await call(`${base}/copies`, copyBody);
  expect(copyResponse.status, await copyResponse.clone().text()).toBe(200);
  const copied = await copyResponse.json();
  expect(copied.items).toHaveLength(1);
  expect(copied.items[0]).toMatchObject({
    kind: 'file',
    folderId: target.folderId,
    assetId: asset.assetId,
    name: 'new.mp4',
    revision: '0',
  });
  expect(copied.items[0].libraryItemId).not.toBe(fileId);
  expect(await (await call(`${base}/copies`, copyBody)).json()).toEqual(copied);
  expect((await call(`${base}/moves`, copyBody)).status).toBe(409);
  const moveBody = {
    requestId: randomUUID(),
    targetFolderId: target.folderId,
    items: [itemSelection, folderSelection],
  };
  const moveResponse = await call(`${base}/moves`, moveBody);
  expect(moveResponse.status, await moveResponse.clone().text()).toBe(200);
  const moved = await moveResponse.json();
  expect(moved.items).toMatchObject([
    {
      kind: 'folder',
      folderId: root.folderId,
      parentId: target.folderId,
      revision: '1',
      displayDepth: 3,
    },
  ]);
  expect(await (await call(`${base}/moves`, moveBody)).json()).toEqual(moved);
  const detail = await (await call(`${base}/folders/${child.folderId}`)).json();
  expect(detail.breadcrumbs.map((folder: { folderId: string }) => folder.folderId)).toEqual([
    target.folderId,
    root.folderId,
    child.folderId,
  ]);
  const noOrigin = await fetch(`${origin}${base}/copies`, {
    method: 'POST',
    headers: { cookie: ownerCookie, 'content-type': 'application/json' },
    body: JSON.stringify(copyBody),
  });
  expect(noOrigin.status).toBe(403);
  const itemOptions = await fetch(`${origin}${base}/items/${fileId}`, {
    method: 'OPTIONS',
    headers: { origin },
  });
  expect(itemOptions.headers.get('access-control-allow-methods')).toBe('PATCH, OPTIONS');
  expect((await call(`${base}/items/${fileId}`)).status).toBe(405);
  expect((await call(`${base}/items/not-uuid`)).status).toBe(404);
});

it('serves authenticated history through the registered plugin with strict filters', async () => {
  const asset = await create();
  expect((await call(`/api/v1/assets/${asset.assetId}/complete`, {})).status).toBe(200);
  const owner = (
    await observer.query<{ owner_id: string }>('SELECT owner_id FROM mio_assets WHERE id=$1', [
      asset.assetId,
    ])
  ).rows[0]!.owner_id;
  for (let i = 0; i < 2; i++) {
    const output = randomUUID();
    await observer.query(
      `INSERT INTO mio_library_outputs(id,owner_id,source_kind,business_task_id,output_index,asset_id,completed_at)
      VALUES($1,$2,'test',$3,0,$4,now())`,
      [output, owner, randomUUID(), asset.assetId],
    );
    await observer.query(
      `INSERT INTO mio_library_history(id,owner_id,output_id,asset_id,display_name,media_type,completed_at,source_snapshot)
      VALUES($1,$2,$3,$4,'video.mp4','video',now(),'{"sourceName":"test","secret":"hidden"}')`,
      [randomUUID(), owner, output, asset.assetId],
    );
  }
  expect((await call('/api/v1/asset-history', undefined, '')).status).toBe(401);
  expect((await call('/api/v1/asset-history?projectId=1')).status).toBe(400);
  expect((await call('/api/v1/asset-history?limit=1&limit=2')).status).toBe(400);
  const response = await call('/api/v1/asset-history?mediaType=video&limit=1');
  expect(response.status).toBe(200);
  expect(response.headers.get('cache-control')).toBe('no-store');
  const page = (await response.json()) as { items: { source: object }[]; nextCursor: string };
  expect(page.items).toHaveLength(1);
  expect(page.items[0]!.source).toEqual({ sourceName: 'test' });
  const other = await call(
    `/api/v1/asset-history?mediaType=video&limit=1&cursor=${page.nextCursor}`,
    undefined,
    otherCookie,
  );
  expect(other.status).toBe(400);
  const next = await call(
    `/api/v1/asset-history?mediaType=video&limit=1&cursor=${page.nextCursor}`,
  );
  expect(next.status).toBe(200);
  expect((await next.json()).items).toHaveLength(1);
});

it('resolves authorized assets in input order without treating task holds as selection authority', async () => {
  const historical = await create();
  const held = await create();
  const material = await create();
  for (const value of [historical, held, material])
    expect((await call(`/api/v1/assets/${value.assetId}/complete`, {})).status).toBe(200);
  const owner = (
    await observer.query<{ owner_id: string }>('SELECT owner_id FROM mio_assets WHERE id=$1', [
      historical.assetId,
    ])
  ).rows[0]!.owner_id;
  const output = randomUUID();
  const history = randomUUID();
  await observer.query(
    'CREATE TABLE IF NOT EXISTS mio_materials (id uuid PRIMARY KEY, owner_id text NOT NULL, source_asset_id uuid, state text NOT NULL)',
  );
  await observer.query(
    "INSERT INTO mio_library_outputs(id,owner_id,source_kind,business_task_id,output_index,asset_id) VALUES($1,$2,'test',$3,0,$4)",
    [output, owner, randomUUID(), historical.assetId],
  );
  await observer.query(
    "INSERT INTO mio_library_history(id,owner_id,output_id,asset_id,display_name,media_type,source_snapshot) VALUES($1,$2,$3,$4,'x','video','{}')",
    [history, owner, output, historical.assetId],
  );
  const materialId = randomUUID();
  await observer.query(
    "INSERT INTO mio_materials(id,owner_id,source_asset_id,state) VALUES($1,$2,$3,'active')",
    [materialId, owner, material.assetId],
  );
  for (const [asset, kind, position] of [
    [held.assetId, 'media-task', 'input:0'],
    [material.assetId, 'material', 'source'],
  ])
    await observer.query(
      'INSERT INTO mio_library_references(id,owner_id,asset_id,consumer_kind,resource_id,position_key) VALUES($1,$2,$3,$4,$5,$6)',
      [randomUUID(), owner, asset, kind, kind === 'material' ? materialId : randomUUID(), position],
    );
  const missing = randomUUID();
  const body = {
    assetIds: [held.assetId, historical.assetId, historical.assetId, missing, material.assetId],
  };
  const response = await call('/api/v1/assets/resolve', body);
  expect(response.status, await response.clone().text()).toBe(200);
  const items = (await response.json()).items;
  expect(items).toMatchObject([
    { assetId: held.assetId, available: false },
    { assetId: historical.assetId, available: true, contentType: 'video/mp4' },
    { assetId: missing, available: false },
    { assetId: material.assetId, available: true },
  ]);
  expect(items[1]).not.toHaveProperty('rawKey');
  const other = await call(
    '/api/v1/assets/resolve',
    { assetIds: [historical.assetId] },
    otherCookie,
  );
  expect((await other.json()).items).toEqual([{ assetId: historical.assetId, available: false }]);
  expect((await call('/api/v1/assets/resolve', { ...body, canvasId: randomUUID() })).status).toBe(
    400,
  );
  expect(
    (
      await call('/api/v1/assets/resolve', {
        assetIds: Array.from({ length: 101 }, () => randomUUID()),
      })
    ).status,
  ).toBe(400);
  await observer.query('UPDATE mio_library_history SET deleted_at=now() WHERE id=$1', [history]);
  expect(
    (await (await call('/api/v1/assets/resolve', { assetIds: [historical.assetId] })).json()).items,
  ).toEqual([{ assetId: historical.assetId, available: false }]);
  await observer.query("UPDATE mio_materials SET state='deleted' WHERE id=$1", [materialId]);
  expect(
    (await (await call('/api/v1/assets/resolve', { assetIds: [material.assetId] })).json()).items,
  ).toEqual([{ assetId: material.assetId, available: false }]);
});

it('requires complete active personal ancestry for authenticated asset selection', async () => {
  const asset = await create();
  expect((await call(`/api/v1/assets/${asset.assetId}/complete`, {})).status).toBe(200);
  const owner = (
    await observer.query<{ owner_id: string }>('SELECT owner_id FROM mio_assets WHERE id=$1', [
      asset.assetId,
    ])
  ).rows[0]!.owner_id;
  const outputId = randomUUID();
  const historyId = randomUUID();
  await observer.query(
    `INSERT INTO mio_library_outputs(id,owner_id,source_kind,business_task_id,output_index,asset_id)
    VALUES($1,$2,'test',$3,0,$4)`,
    [outputId, owner, randomUUID(), asset.assetId],
  );
  await observer.query(
    `INSERT INTO mio_library_history(id,owner_id,output_id,asset_id,display_name,media_type,source_snapshot)
    VALUES($1,$2,$3,$4,'ancestry.mp4','video','{}')`,
    [historyId, owner, outputId, asset.assetId],
  );
  const makeFolder = async (name: string, parentId: string | null = null) => {
    const response = await call('/api/v1/personal-library/folders', {
      requestId: randomUUID(),
      parentId,
      name,
    });
    expect(response.status, await response.clone().text()).toBe(200);
    return (await response.json()) as { folderId: string; displayDepth: number };
  };
  const root = await makeFolder('Selection ancestor');
  const child = await makeFolder('Selection child', root.folderId);
  expect(root.displayDepth).toBe(2);
  expect(child.displayDepth).toBe(3);
  const save = async (folderId: string | null) => {
    const response = await call('/api/v1/personal-library/saves', {
      requestId: randomUUID(),
      folderId,
      sources: [{ kind: 'generation_history', historyId }],
    });
    expect(response.status, await response.clone().text()).toBe(200);
    const result = await response.json();
    expect(result.items).toHaveLength(1);
    expect(result.items[0]).toMatchObject({ folderId, assetId: asset.assetId });
    return result.items[0] as { libraryItemId: string };
  };
  const nested = await save(child.folderId);
  const independent = await save(null);
  expect(independent.libraryItemId).not.toBe(nested.libraryItemId);
  // Keep the root copy unavailable until the damaged-path checks have run.
  await observer.query('UPDATE mio_personal_items SET deleted_at=now() WHERE id=$1', [
    independent.libraryItemId,
  ]);
  await observer.query('UPDATE mio_library_history SET deleted_at=now() WHERE id=$1', [historyId]);

  const available = async () => {
    const result = await resolveSelectionWithoutMetadataWrites([asset.assetId]);
    expect(result.items).toHaveLength(1);
    expect(result.items[0]).toMatchObject({ assetId: asset.assetId, available: true });
    expect(result.items[0].downloadUrl).toEqual(expect.stringContaining(`${cloud.origin}/`));
    expect(Buffer.from(await (await fetch(result.items[0].downloadUrl)).arrayBuffer())).toEqual(
      Buffer.from('example video'),
    );
  };
  const unavailable = async (cookie = ownerCookie) => {
    expect(await resolveSelectionWithoutMetadataWrites([asset.assetId], cookie)).toEqual({
      items: [{ assetId: asset.assetId, available: false }],
    });
  };
  await available();
  await unavailable(otherCookie);

  await observer.query('UPDATE mio_personal_folders SET deleted_at=now() WHERE id=$1', [
    root.folderId,
  ]);
  await unavailable();
  await observer.query(
    'UPDATE mio_personal_folders SET deleted_at=NULL,display_depth=2 WHERE id=$1',
    [root.folderId],
  );
  await available();

  await observer.query('UPDATE mio_personal_folders SET display_depth=4 WHERE id=$1', [
    child.folderId,
  ]);
  await unavailable();
  await observer.query('UPDATE mio_personal_folders SET display_depth=3 WHERE id=$1', [
    child.folderId,
  ]);
  await available();

  await observer.query('UPDATE mio_personal_folders SET parent_id=$2 WHERE id=$1', [
    root.folderId,
    child.folderId,
  ]);
  await unavailable();
  await observer.query('UPDATE mio_personal_items SET deleted_at=NULL WHERE id=$1', [
    independent.libraryItemId,
  ]);
  await available();
  await unavailable(otherCookie);
  await observer.query('UPDATE mio_personal_items SET deleted_at=now() WHERE id=$1', [
    independent.libraryItemId,
  ]);
  await unavailable();
  await observer.query('UPDATE mio_personal_folders SET parent_id=NULL WHERE id=$1', [
    root.folderId,
  ]);
  await available();
});

it('rejects contradictory history output identities in authenticated lists and selection', async () => {
  const original = await create();
  const replacement = await create();
  const assetIds = [original.assetId, replacement.assetId];
  for (const assetId of assetIds)
    expect((await call(`/api/v1/assets/${assetId}/complete`, {})).status).toBe(200);
  const assets = await observer.query<{ owner_id: string; state: string }>(
    'SELECT owner_id,state FROM mio_assets WHERE id=ANY($1::uuid[])',
    [assetIds],
  );
  const owner = assets.rows[0]!.owner_id;
  expect(assets.rows).toEqual([
    { owner_id: owner, state: 'ready' },
    { owner_id: owner, state: 'ready' },
  ]);
  const outputId = randomUUID();
  const historyId = randomUUID();
  await observer.query(
    `INSERT INTO mio_library_outputs(id,owner_id,source_kind,business_task_id,output_index,asset_id)
    VALUES($1,$2,'test',$3,0,$4)`,
    [outputId, owner, randomUUID(), original.assetId],
  );
  await observer.query(
    `INSERT INTO mio_library_history(id,owner_id,output_id,asset_id,display_name,media_type,source_snapshot)
    VALUES($1,$2,$3,$4,'identity.mp4','video','{}')`,
    [historyId, owner, outputId, original.assetId],
  );
  expect(
    (
      await observer.query(
        'SELECT id,asset_id FROM mio_library_history WHERE asset_id=ANY($1::uuid[])',
        [assetIds],
      )
    ).rows,
  ).toEqual([{ id: historyId, asset_id: original.assetId }]);

  const list = async (cookie = ownerCookie) => {
    const before = await selectionMetadataSnapshot();
    const response = await call(
      '/api/v1/asset-history?mediaType=video&limit=30',
      undefined,
      cookie,
    );
    expect(response.status, await response.clone().text()).toBe(200);
    const result = (await response.json()) as {
      items: { historyId: string; assetId: string }[];
    };
    expect(await selectionMetadataSnapshot()).toEqual(before);
    return result.items;
  };
  expect(await list()).toContainEqual(
    expect.objectContaining({ historyId, assetId: original.assetId }),
  );
  const before = await resolveSelectionWithoutMetadataWrites(assetIds);
  expect(before.items).toEqual([
    expect.objectContaining({ assetId: original.assetId, available: true }),
    { assetId: replacement.assetId, available: false },
  ]);
  expect(before.items[0].downloadUrl).toEqual(expect.stringContaining(`${cloud.origin}/`));

  await observer.query('UPDATE mio_library_outputs SET asset_id=$2 WHERE id=$1', [
    outputId,
    replacement.assetId,
  ]);
  expect(await resolveSelectionWithoutMetadataWrites(assetIds)).toEqual({
    items: assetIds.map((assetId) => ({ assetId, available: false })),
  });
  const damaged = await list();
  expect(damaged.map((item) => item.historyId)).not.toContain(historyId);
  expect(damaged.filter((item) => assetIds.includes(item.assetId))).toEqual([]);
  expect(await resolveSelectionWithoutMetadataWrites(assetIds, otherCookie)).toEqual({
    items: assetIds.map((assetId) => ({ assetId, available: false })),
  });
  expect((await list(otherCookie)).map((item) => item.historyId)).not.toContain(historyId);

  await observer.query('UPDATE mio_library_outputs SET asset_id=$2 WHERE id=$1', [
    outputId,
    original.assetId,
  ]);
  expect((await resolveSelectionWithoutMetadataWrites(assetIds)).items).toEqual([
    expect.objectContaining({ assetId: original.assetId, available: true }),
    { assetId: replacement.assetId, available: false },
  ]);
  expect(await list()).toContainEqual(
    expect.objectContaining({ historyId, assetId: original.assetId }),
  );
});

it('registers logical original download renewal through the authenticated plugin before the API fallback', async () => {
  const bytes = Buffer.from('retained-original-download-bytes');
  const ticket = await create(bytes);
  expect((await call('/api/v1/assets/' + ticket.assetId + '/complete', {})).status).toBe(200);
  const owner = (await (await call('/api/v1/me')).json()) as { userId: string };
  const historyId = randomUUID(),
    outputId = randomUUID();
  await observer.query(
    "INSERT INTO mio_library_outputs(id,owner_id,source_kind,business_task_id,output_index,asset_id) VALUES($1,$2,'test',$3,0,$4)",
    [outputId, owner.userId, randomUUID(), ticket.assetId],
  );
  await observer.query(
    "INSERT INTO mio_library_history(id,owner_id,output_id,asset_id,display_name,media_type,source_snapshot) VALUES($1,$2,$3,$4,'下载历史.png','video','{}')",
    [historyId, owner.userId, outputId, ticket.assetId],
  );
  const file = (
    (await (
      await call('/api/v1/personal-library/saves', {
        requestId: randomUUID(),
        sources: [{ kind: 'generation_history', historyId }],
      })
    ).json()) as { items: { libraryItemId: string; revision: string }[] }
  ).items[0]!;
  const renamed = await fetch(origin + '/api/v1/personal-library/items/' + file.libraryItemId, {
    method: 'PATCH',
    headers: { origin, cookie: ownerCookie, 'content-type': 'application/json' },
    body: JSON.stringify({ baseRevision: file.revision, name: '独立下载副本' }),
  });
  expect(renamed.status).toBe(200);
  const copies = cloud.copies.length;
  const refs = (await observer.query('SELECT count(*)::integer AS n FROM mio_library_references'))
    .rows[0];
  for (const source of [
    { kind: 'generation_history', historyId },
    { kind: 'personal_library', libraryItemId: file.libraryItemId },
  ]) {
    const response = await call('/api/v1/downloads/resolve', { source });
    expect(response.status, await response.clone().text()).toBe(200);
    expect(response.headers.get('cache-control')).toContain('no-store');
    const resolved = (await response.json()) as {
      assetId: string;
      filename: string;
      sizeBytes: number;
      downloadUrl: string;
      expiresAt: string;
    };
    expect(resolved).toMatchObject({
      assetId: ticket.assetId,
      source,
      sizeBytes: bytes.length,
      filename: source.kind === 'generation_history' ? '下载历史.mp4' : '独立下载副本.mp4',
      expiresAt: '2026-11-27T12:05:00.000Z',
    });
    expect(cloud.downloads.at(-1)).toMatchObject({
      filename: resolved.filename,
      contentType: 'video/mp4',
    });
    expect(Buffer.from(await (await fetch(resolved.downloadUrl)).arrayBuffer())).toEqual(bytes);
    const denied = await call('/api/v1/downloads/resolve', { source }, otherCookie);
    expect(denied.status).toBe(409);
    expect(await denied.json()).toMatchObject({ error: { code: 'DOWNLOAD_SOURCE_UNAVAILABLE' } });
  }
  const manifestSources = [
    { kind: 'generation_history', historyId },
    { kind: 'personal_library', libraryItemId: file.libraryItemId },
  ];
  const beforeManifestTickets = cloud.downloads.length;
  const unknown = await call('/api/v1/downloads/manifest', { sources: manifestSources });
  expect(unknown.status).toBe(409);
  expect(await unknown.json()).toMatchObject({ error: { code: 'DOWNLOAD_INTEGRITY_UNAVAILABLE' } });
  expect(cloud.downloads.length).toBe(beforeManifestTickets);
  const snapshot = (
    await observer.query('SELECT raw_key,content_type,size_bytes FROM mio_assets WHERE id=$1', [
      ticket.assetId,
    ])
  ).rows[0];
  const integrity = await observer.connect();
  try {
    await integrity.query('BEGIN');
    await recordAssetIntegrities(integrity, [
      {
        ownerId: owner.userId,
        assetId: ticket.assetId,
        objectKey: snapshot.raw_key,
        contentType: snapshot.content_type,
        sizeBytes: Number(snapshot.size_bytes),
        sha256: createHash('sha256').update(bytes).digest('hex'),
      },
    ]);
    await integrity.query('COMMIT');
  } finally {
    integrity.release();
  }
  const empty = await (
    await call('/api/v1/personal-library/folders', { requestId: randomUUID(), name: '清单空目录' })
  ).json();
  const manifestResponse = await call('/api/v1/downloads/manifest', {
    sources: [...manifestSources, { kind: 'personal_folder', folderId: empty.folderId }],
  });
  expect(manifestResponse.status, await manifestResponse.clone().text()).toBe(200);
  expect(manifestResponse.headers.get('cache-control')).toContain('no-store');
  const manifest = (await manifestResponse.json()) as {
    manifestVersion: number;
    fileCount: number;
    directoryCount: number;
    totalBytes: number;
    files: { assetId: string; path: string; sha256: string; downloadUrl: string }[];
    directories: { path: string }[];
  };
  expect(manifest).toMatchObject({
    manifestVersion: 1,
    fileCount: 2,
    directoryCount: 1,
    totalBytes: bytes.length * 2,
  });
  expect(manifest.directories.map((d) => d.path)).toEqual(['清单空目录/']);
  for (const entry of manifest.files) {
    expect(entry.assetId).toBe(ticket.assetId);
    const downloaded = Buffer.from(await (await fetch(entry.downloadUrl)).arrayBuffer());
    expect(createHash('sha256').update(downloaded).digest('hex')).toBe(entry.sha256);
  }
  const deniedManifest = await call(
    '/api/v1/downloads/manifest',
    { sources: manifestSources },
    otherCookie,
  );
  expect(deniedManifest.status).toBe(409);
  expect(cloud.downloads.length).toBe(beforeManifestTickets + 2);
  await observer.query('UPDATE mio_library_history SET deleted_at=now() WHERE id=$1', [historyId]);
  expect(
    (await call('/api/v1/downloads/resolve', { source: { kind: 'generation_history', historyId } }))
      .status,
  ).toBe(409);
  expect(
    (
      await call('/api/v1/downloads/resolve', {
        source: { kind: 'personal_library', libraryItemId: file.libraryItemId },
      })
    ).status,
  ).toBe(200);
  expect(cloud.copies.length).toBe(copies);
  expect(
    (await observer.query('SELECT count(*)::integer AS n FROM mio_library_references')).rows[0],
  ).toEqual(refs);
});

it('enforces cookie, Origin, ownership and input boundaries through the registered plugin', async () => {
  const value = { filename: 'video.mp4', contentType: 'video/mp4', size: 4 };
  expect((await call('/api/v1/assets/uploads', value, '')).status).toBe(401);
  expect(
    (await call('/api/v1/assets/uploads', value, '', { authorization: `Bearer ${secret}` })).status,
  ).toBe(401);
  expect(
    (
      await fetch(`${origin}/api/v1/assets/uploads`, {
        method: 'POST',
        headers: { cookie: ownerCookie, 'content-type': 'application/json' },
        body: JSON.stringify(value),
      })
    ).status,
  ).toBe(403);
  expect(
    (await call('/api/v1/assets/uploads', value, ownerCookie, { origin: 'https://other.invalid' }))
      .status,
  ).toBe(403);
  expect((await call('/api/v1/assets/uploads', { ...value, owner: 'forged' })).status).toBe(400);
  expect((await call('/api/v1/assets/uploads', { ...value, size: 1024 ** 3 + 1 })).status).toBe(
    400,
  );
  const asset = await create();
  expect((await call(`/api/v1/assets/${asset.assetId}`, undefined, otherCookie)).status).toBe(404);
  expect((await call(`/api/v1/assets/${asset.assetId}/complete`, {}, otherCookie)).status).toBe(
    404,
  );
  const done = await call(`/api/v1/assets/${asset.assetId}/complete`, {});
  expect(done.status, await done.clone().text()).toBe(200);
  const result = (await done.json()) as { status: string; downloadUrl: string };
  expect(result.status).toBe('ready');
  expect(await (await fetch(result.downloadUrl)).text()).toBe('example video');
  const repeated = await call(`/api/v1/assets/${asset.assetId}/complete`, {});
  expect((await repeated.json()) as object).toEqual(result);
  expect((await call(`/api/v1/assets/${asset.assetId}`)).status).toBe(200);
});

it('freezes source and recovers after a failed copy, rejecting changed source and wrong size', async () => {
  const asset = await create(Buffer.from('first'));
  cloud.failNext = true;
  expect((await call(`/api/v1/assets/${asset.assetId}/complete`, {})).status).toBe(503);
  const key = `mio/staging/${asset.assetId}`;
  cloud.bytes.set(key, Buffer.from('other'));
  const changed = await call(`/api/v1/assets/${asset.assetId}/complete`, {});
  expect(changed.status).toBe(409);
  expect(await changed.json()).toMatchObject({ error: { code: 'ASSET_SOURCE_CHANGED' } });
  cloud.bytes.set(key, Buffer.from('first'));
  expect((await call(`/api/v1/assets/${asset.assetId}/complete`, {})).status).toBe(200);
  const oversized = await create(Buffer.from('small'));
  cloud.bytes.set(`mio/staging/${oversized.assetId}`, Buffer.from('larger'));
  expect(
    await (await call(`/api/v1/assets/${oversized.assetId}/complete`, {})).json(),
  ).toMatchObject({ error: { code: 'ASSET_SIZE_MISMATCH' } });
});

it('rejects a source overwritten between HEAD and conditional copy and retries unknown copy results safely', async () => {
  const asset = await create(Buffer.from('first'));
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  cloud.gate = { entered: entered.resolve, release: release.promise };
  const completing = call(`/api/v1/assets/${asset.assetId}/complete`, {});
  await entered.promise;
  cloud.bytes.set(`mio/staging/${asset.assetId}`, Buffer.from('other'));
  release.resolve();
  expect(await (await completing).json()).toMatchObject({
    error: { code: 'ASSET_SOURCE_CHANGED' },
  });
  cloud.bytes.set(`mio/staging/${asset.assetId}`, Buffer.from('first'));
  cloud.failAfterCopy = true;
  expect((await call(`/api/v1/assets/${asset.assetId}/complete`, {})).status).toBe(503);
  const recovered = await call(`/api/v1/assets/${asset.assetId}/complete`, {});
  expect(recovered.status).toBe(200);
  const targets = cloud.copies.filter((key) => key.startsWith(`mio/raw/${asset.assetId}/`));
  expect(targets).toHaveLength(2);
  expect(new Set(targets).size).toBe(2);
  const result = (await recovered.json()) as { downloadUrl: string };
  expect(await (await fetch(result.downloadUrl)).text()).toBe('first');
});

it('does not let a delayed expired lease overwrite a newer successful completion', async () => {
  const asset = await create();
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  cloud.gate = { entered: entered.resolve, release: release.promise };
  const first = call(`/api/v1/assets/${asset.assetId}/complete`, {});
  await entered.promise;
  await observer.query("UPDATE mio_assets SET lease_until=now()-interval '1 second' WHERE id=$1", [
    asset.assetId,
  ]);
  const second = await call(`/api/v1/assets/${asset.assetId}/complete`, {});
  expect(second.status, await second.clone().text()).toBe(200);
  const winner = (await second.json()) as { downloadUrl: string };
  release.resolve();
  const old = await first;
  expect(old.status).toBe(200);
  expect(await old.json()).toEqual(winner);
  const targets = cloud.copies.filter((key) => key.startsWith(`mio/raw/${asset.assetId}/`));
  expect(targets).toHaveLength(2);
  expect(new Set(targets).size).toBe(2);
  expect(await (await fetch(winner.downloadUrl)).text()).toBe('example video');
});

it('does not publish a copy after its lease expires even without a replacement claimant', async () => {
  const asset = await create();
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  cloud.gate = { entered: entered.resolve, release: release.promise };
  const first = call(`/api/v1/assets/${asset.assetId}/complete`, {});
  await entered.promise;
  await observer.query("UPDATE mio_assets SET lease_until=now()-interval '1 second' WHERE id=$1", [
    asset.assetId,
  ]);
  release.resolve();
  expect(await (await first).json()).toMatchObject({
    error: { code: 'ASSET_FINALIZE_SUPERSEDED' },
  });
  expect((await call(`/api/v1/assets/${asset.assetId}/complete`, {})).status).toBe(200);
});

it('retains registered raw data across plugin restart and deletes only expired owned staging', async () => {
  const ready = await create();
  const response = await call(`/api/v1/assets/${ready.assetId}/complete`, {});
  const result = (await response.json()) as { downloadUrl: string };
  const pending = await create();
  cloud.bytes.set('mio/staging/not-owned', Buffer.from('foreign'));
  const damaged = await create();
  await plugin.dispose();
  plugin = ctx.plugin(Mio, { tokenEnv: 'MIO_API_TOKEN', allowedOrigins: [] });
  await plugin;
  expect((await call(`/api/v1/assets/${ready.assetId}`)).status).toBe(200);
  await observer.query(
    "UPDATE mio_assets SET expires_at=now()-interval '1 second' WHERE id=ANY($1::uuid[])",
    [[ready.assetId, pending.assetId, damaged.assetId]],
  );
  await observer.query('UPDATE mio_assets SET staging_key=$2 WHERE id=$1', [
    damaged.assetId,
    'mio/staging/not-owned',
  ]);
  expect(await (await call(`/api/v1/assets/${pending.assetId}`)).json()).toMatchObject({
    status: 'expired',
  });
  await service.clean();
  expect(cloud.bytes.has(`mio/staging/${ready.assetId}`)).toBe(false);
  expect(cloud.bytes.has(`mio/staging/${pending.assetId}`)).toBe(false);
  expect(cloud.bytes.has('mio/staging/not-owned')).toBe(true);
  expect(await (await fetch(result.downloadUrl)).text()).toBe('example video');
  expect(await (await call(`/api/v1/assets/${pending.assetId}`)).json()).toMatchObject({
    status: 'expired',
  });
});

it('stops starting additional cleanup deletes when the service closes', async () => {
  const first = await create();
  const second = await create();
  await observer.query(
    "UPDATE mio_assets SET expires_at=now()-interval '1 second' WHERE id=ANY($1::uuid[])",
    [[first.assetId, second.assetId]],
  );
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  cloud.deleteGate = { entered: entered.resolve, release: release.promise };
  const cleaning = service.clean();
  await entered.promise;
  const closing = service.close();
  release.resolve();
  await Promise.all([cleaning, closing]);
  const remaining = [first, second].filter((asset) =>
    cloud.bytes.has(`mio/staging/${asset.assetId}`),
  );
  expect(remaining).toHaveLength(1);
  await plugin.dispose();
  plugin = ctx.plugin(Mio, { tokenEnv: 'MIO_API_TOKEN', allowedOrigins: [] });
  await plugin;
});

it('bounds shutdown of a stalled copy without publishing a late result', async () => {
  const asset = await create();
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  cloud.gate = { entered: entered.resolve, release: release.promise };
  const completing = call(`/api/v1/assets/${asset.assetId}/complete`, {});
  await entered.promise;
  const closing = plugin.dispose();
  expect((await completing).status).toBe(503);
  await closing;
  release.resolve();
  await new Promise((resolve) => setTimeout(resolve, 10));
  const row = await observer.query<{ state: string; raw_key: string | null }>(
    'SELECT state,raw_key FROM mio_assets WHERE id=$1',
    [asset.assetId],
  );
  expect(row.rows[0]).toMatchObject({ state: 'finalizing', raw_key: null });
  plugin = ctx.plugin(Mio, { tokenEnv: 'MIO_API_TOKEN', allowedOrigins: [] });
  await plugin;
  expect((await call(`/api/v1/assets/${asset.assetId}/complete`, {})).status).toBe(200);
}, 12000);

it('drains an in-flight copy before closing the plugin and its metadata pool', async () => {
  const asset = await create();
  const owner = await observer.query<{ owner_id: string }>(
    'SELECT owner_id FROM mio_assets WHERE id=$1',
    [asset.assetId],
  );
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  cloud.gate = { entered: entered.resolve, release: release.promise };
  const completing = call(`/api/v1/assets/${asset.assetId}/complete`, {});
  await entered.promise;
  let closed = false;
  const closing = plugin.dispose().then(() => {
    closed = true;
  });
  await new Promise((resolve) => setTimeout(resolve, 50));
  let denial: unknown;
  try {
    await service.get({ userId: owner.rows[0]!.owner_id, sessionId: 'test' }, asset.assetId);
  } catch (error) {
    denial = error;
  }
  expect(denial).toMatchObject({ status: 503, code: 'ASSET_UNAVAILABLE' });
  const closedWhileCopying = closed;
  release.resolve();
  const response = await completing;
  await closing;
  expect(closedWhileCopying).toBe(false);
  expect(response.status).toBe(200);
});
