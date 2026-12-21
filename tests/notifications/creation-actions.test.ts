import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer, request as httpRequest } from 'node:http';
import type { IncomingMessage, Server } from 'node:http';
import { Pool } from 'pg';
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { createCreationRetentionSnapshot } from '../../src/admin/creation-logs.ts';
import { downloadName } from '../../src/asset-library/download-paths.ts';
import { assetSchemaSQL } from '../../src/assets/schema.ts';
import {
  createAudioCreationOutbox,
  enqueueAudioCreationLog,
} from '../../src/audio/jobs/creation-outbox.ts';
import type { CreationLogInput } from '../../src/notifications/creation-contracts.ts';
import { createCreationLogHandler } from '../../src/notifications/creation-http.ts';
import { creationLogSchemaSQL } from '../../src/notifications/creation-schema.ts';
import { createCreationLogStore } from '../../src/notifications/creation-store.ts';
import { notificationSchemaSQL } from '../../src/notifications/schema.ts';
import { providerSchemaSQL } from '../../src/providers/schema.ts';
import { authDatabase } from '../support/auth-database.ts';
import { listenLoopback } from '../support/http-server.ts';

const base = '/api/v1/notifications';
const unread = '/unread-count?type=creation_log';
const readAll = '/read-all';
const invalidDownloadPaths = [
  '/invalid/downloads',
  '/ABCDEF00-0000-4000-8000-000000000001/downloads',
];
const cookie = 'session=a';
const jsonBody = '{"type":"creation_log"}';
const readTime = '2026-01-01T00:00:00.123456Z';
const identity = vi.fn(async (headers: Headers) =>
  !revoked && headers.get('cookie') === cookie ? { userId: 'owner-a' } : null,
);
const signDownload = vi.fn(
  (key: string) => `https://cos.invalid/${key}?q-sign-time=1800000000%3B1800086400`,
);

let db: Awaited<ReturnType<typeof authDatabase>>;
let pool: Pool;
let providerDb: Awaited<ReturnType<typeof authDatabase>>;
let provider: Pool;
let store: Awaited<ReturnType<typeof createCreationLogStore>>;
let server: Server;
let origin: string;
let revoked = false;
let policy = (): number | null => null;

beforeAll(async () => {
  db = await authDatabase();
  pool = new Pool({ connectionString: db.url });
  await pool.query(assetSchemaSQL);
  await pool.query(creationLogSchemaSQL);
  await pool.query(notificationSchemaSQL);
  providerDb = await authDatabase();
  provider = new Pool({ connectionString: providerDb.url });
  await provider.query(providerSchemaSQL);
  store = await createCreationLogStore(db.url, () => policy(), { downloadName, signDownload });
  server = createServer();
  origin = `http://127.0.0.1:${(await listenLoopback(server)).port}`;
  server.on('request', createCreationLogHandler(store, identity, [origin]));
});

beforeEach(async () => {
  revoked = false;
  policy = () => null;
  identity.mockClear();
  signDownload.mockClear();
  await pool.query('TRUNCATE mio_creation_logs,mio_audio_creation_receipts');
});

afterAll(async () => {
  if (server) {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  await store?.close();
  await pool?.end();
  await provider?.end();
  await db?.close();
  await providerDb?.close();
});

function call(path: string, init: RequestInit = {}) {
  return fetch(`${origin}${base}${path}`, {
    ...init,
    headers: init.headers ?? { cookie, origin },
  });
}

function markAll(body = jsonBody, path = readAll) {
  return call(path, {
    method: 'POST',
    headers: { cookie, origin, 'Content-Type': 'application/json; charset=utf-8' },
    body,
  });
}

async function expectError(response: Response, status: number, code: string) {
  expect(response.status).toBe(status);
  expect(response.headers.get('Cache-Control')).toBe('no-store');
  expect(response.headers.get('X-Content-Type-Options')).toBe('nosniff');
  const requestId = response.headers.get('X-Request-Id');
  expect(requestId).toBeTruthy();
  expect(await response.json()).toEqual({ error: { code, message: code, requestId } });
}

async function addLog(owner: string, media: string, ageHours = 0, readAt: string | null = null) {
  const id = randomUUID();
  await pool.query(
    `INSERT INTO mio_creation_logs(id,owner_id,media_type,job_id,event_kind,title,summary,occurred_at,read_at)
     VALUES($1,$2,$3,gen_random_uuid(),'completed','title','summary',statement_timestamp()-$4*interval '1 hour',$5)`,
    [id, owner, media, ageHours, readAt],
  );
  return id;
}

async function addImageOutput(id: string, index: number, owner = 'owner-a', producer = 'image') {
  const asset = randomUUID();
  const key = `mio/raw/${asset}/original`;
  await pool.query(
    `INSERT INTO mio_assets(id,owner_id,filename,content_type,size_bytes,staging_key,raw_key,state,expires_at)
     VALUES($1,$2,'original','image/png',64,$3,$3,'ready',now())`,
    [asset, owner, key],
  );
  await pool.query(
    `INSERT INTO mio_asset_history(owner_id,producer_kind,business_task_id,output_index,asset_id,media_type,display_name,source_snapshot)
     SELECT $2,$3,job_id::text,$4,$5,'image',$6,'{}' FROM mio_creation_logs WHERE id=$1`,
    [id, owner, producer, index, asset, `星空 ${index}.jpg`],
  );
  return key;
}

it('signs only the matching partial outputs in index order and leaves the log untouched', async () => {
  const id = await addLog('owner-a', 'image');
  await pool.query("UPDATE mio_creation_logs SET event_kind='partial' WHERE id=$1", [id]);
  const last = await addImageOutput(id, 3);
  const first = await addImageOutput(id, 0);
  await addImageOutput(id, 1, 'owner-b');
  await addImageOutput(id, 2, 'owner-a', 'compute.media');
  await addImageOutput(await addLog('owner-a', 'image'), 1);
  const response = await call(`/${id}/downloads`, { headers: { cookie } });
  expect(response.status).toBe(200);
  expect(response.headers.get('Cache-Control')).toBe('no-store');
  expect(response.headers.get('Set-Cookie')).toBeNull();
  expect(identity).toHaveBeenCalledOnce();
  expect(await response.json()).toEqual({
    notificationId: id,
    ttlSeconds: 86400,
    items: [
      {
        index: 0,
        name: '星空 0.png',
        downloadUrl: `https://cos.invalid/${first}?q-sign-time=1800000000%3B1800086400`,
        expiresAt: new Date(1800086400000).toISOString(),
      },
      {
        index: 3,
        name: '星空 3.png',
        downloadUrl: `https://cos.invalid/${last}?q-sign-time=1800000000%3B1800086400`,
        expiresAt: new Date(1800086400000).toISOString(),
      },
    ],
  });
  expect(signDownload.mock.calls).toEqual([
    [first, '星空 0.png', 86400],
    [last, '星空 3.png', 86400],
  ]);
  expect(
    (await pool.query('SELECT summary,read_at FROM mio_creation_logs WHERE id=$1', [id])).rows,
  ).toEqual([{ summary: 'summary', read_at: null }]);
});

it('never signs failed, recycled, purged, unavailable or GC-claimed originals', async () => {
  const failed = await addLog('owner-a', 'image');
  await pool.query("UPDATE mio_creation_logs SET event_kind='failed' WHERE id=$1", [failed]);
  await addImageOutput(failed, 0);
  const id = await addLog('owner-a', 'image');
  for (const state of ['recycled', 'purged']) {
    const key = await addImageOutput(id, state === 'recycled' ? 0 : 1);
    await pool.query(
      'UPDATE mio_asset_history SET state=$1 WHERE asset_id=(SELECT id FROM mio_assets WHERE raw_key=$2)',
      [state, key],
    );
  }
  const expired = await addImageOutput(id, 2);
  await pool.query("UPDATE mio_assets SET state='expired' WHERE raw_key=$1", [expired]);
  const noKey = await addImageOutput(id, 3);
  await pool.query('UPDATE mio_assets SET raw_key=NULL WHERE raw_key=$1', [noKey]);
  for (const [index, state] of ['pending', 'deleting', 'deleted'].entries()) {
    const key = await addImageOutput(id, index + 4);
    await pool.query(
      "INSERT INTO mio_asset_gc_objects(object_key,owner_id,state) VALUES($1,'owner-a',$2)",
      [key, state],
    );
  }
  for (const notificationId of [failed, id]) {
    const response = await call(`/${notificationId}/downloads`);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ notificationId, ttlSeconds: 86400, items: [] });
  }
  expect(signDownload).not.toHaveBeenCalled();
});

it('requires a valid download request and a log owned by the caller before signing', async () => {
  const id = await addLog('owner-a', 'image');
  await addImageOutput(id, 0);
  for (const path of [`/${id}/downloads`, ...invalidDownloadPaths])
    await expectError(await call(`${path}?type=creation_log`), 400, 'QUERY_INVALID');
  const foreign = await addLog('owner-b', 'image');
  await addImageOutput(foreign, 0, 'owner-b');
  for (const target of [foreign, randomUUID(), 'invalid'])
    await expectError(await call(`/${target}/downloads`), 404, 'NOTIFICATION_NOT_FOUND');
  expect(signDownload).not.toHaveBeenCalled();
});

it('counts only visible unread logs and marks all of them at one time without touching other records', async () => {
  const image = await addLog('owner-a', 'image');
  const audio = await addLog('owner-a', 'audio');
  const alreadyRead = await addLog('owner-a', 'video', 0, readTime);
  const expired = await addLog('owner-a', 'image', 24);
  const otherOwner = await addLog('owner-b', 'video');
  const announcement = randomUUID();
  await pool.query(
    "INSERT INTO mio_announcements(id,title,body,status,published_at) VALUES($1,'fixture','body','published',now())",
    [announcement],
  );
  const reads = async () =>
    (
      await pool.query<{ id: string; read_at: string | null }>(
        'SELECT id,read_at::text FROM mio_creation_logs ORDER BY id',
      )
    ).rows;
  const lock = await pool.connect();
  try {
    await lock.query('BEGIN');
    // Keep this row present so its lack of visibility is attributable to the window, not cleanup.
    await lock.query('SELECT id FROM mio_creation_logs WHERE id=$1 FOR UPDATE', [expired]);
    policy = () => 1;
    const before = await reads();
    const count = await call(unread, { headers: { cookie, authorization: 'Bearer ignored' } });
    expect(count.status).toBe(200);
    expect(count.headers.get('Set-Cookie')).toBeNull();
    expect(count.headers.get('Cache-Control')).toBe('no-store');
    expect(count.headers.get('X-Content-Type-Options')).toBe('nosniff');
    expect(count.headers.get('X-Request-Id')).toBeTruthy();
    expect(await count.json()).toEqual({ unreadCount: 2 });
    expect(identity).toHaveBeenCalledOnce();
    expect(Object.fromEntries(identity.mock.calls[0]![0])).toEqual({ cookie });
    await expectError(await call(`/${expired}/downloads`), 404, 'NOTIFICATION_NOT_FOUND');
    expect(await reads()).toEqual(before);
    const marked = await markAll();
    expect(marked.status).toBe(200);
    expect(await marked.json()).toEqual({ updatedCount: 2 });
    const after = await reads();
    const imageReadAt = after.find(({ id }) => id === image)?.read_at;
    expect(imageReadAt).toBeTruthy();
    expect(after).toEqual(
      before.map((row) =>
        row.id === image || row.id === audio ? { ...row, read_at: imageReadAt } : row,
      ),
    );
    expect(before).toEqual(
      expect.arrayContaining([
        { id: alreadyRead, read_at: expect.any(String) },
        { id: expired, read_at: null },
        { id: otherOwner, read_at: null },
      ]),
    );
    expect(await (await markAll()).json()).toEqual({ updatedCount: 0 });
    expect(await reads()).toEqual(after);
    expect(await (await call(unread)).json()).toEqual({ unreadCount: 0 });
    await expectError(
      await call(`/${expired}`, { method: 'DELETE' }),
      404,
      'NOTIFICATION_NOT_FOUND',
    );
    expect((await pool.query('SELECT id FROM mio_announcements')).rows).toEqual([
      { id: announcement },
    ]);
    expect((await pool.query('SELECT * FROM mio_announcement_reads')).rows).toEqual([]);
  } finally {
    policy = () => null;
    await lock.query('ROLLBACK');
    lock.release();
  }
});

it('deletes only the owned log and preserves both the media history and original outbox receipt', async () => {
  const jobId = randomUUID();
  const assetId = randomUUID();
  const objectKey = `mio/derived/${assetId}/audio.mp3`;
  await provider.query(
    `INSERT INTO mio_audio_jobs(id,owner_id,request_id,digest,kind,status,input,admission,output_asset_id,output_key)
     VALUES($1,'owner-a',$2,'fixture','tts','ready','{}','{}',$3,$4)`,
    [jobId, randomUUID(), assetId, objectKey],
  );
  await enqueueAudioCreationLog(provider.query.bind(provider), jobId, 'completed');
  const event = (
    await provider.query<{ event_id: string; payload: CreationLogInput }>(
      'SELECT event_id,payload FROM mio_audio_creation_outbox WHERE job_id=$1',
      [jobId],
    )
  ).rows[0]!;
  const outbox = createAudioCreationOutbox(provider.query.bind(provider));
  await outbox.deliver(async (eventId, input) => {
    await store.receiveAudio(eventId, input);
    throw new Error('fixture lost acknowledgement after consumer commit');
  });
  const ownId = (
    await pool.query<{ id: string }>('SELECT id FROM mio_creation_logs WHERE job_id=$1', [jobId])
  ).rows[0]!.id;
  const otherId = await addLog('owner-b', 'audio');
  expect(await (await call(`/${ownId}/downloads`)).json()).toEqual({
    notificationId: ownId,
    ttlSeconds: 86400,
    items: [],
  });
  await pool.query(
    `INSERT INTO mio_assets(id,owner_id,filename,content_type,size_bytes,staging_key,raw_key,state,expires_at,asset_kind)
     VALUES($1,'owner-a','audio.mp3','audio/mpeg',64,$2,$3,'ready',now(),'derived')`,
    [assetId, `fixture/${assetId}`, objectKey],
  );
  await pool.query(
    `INSERT INTO mio_asset_history(owner_id,producer_kind,business_task_id,output_index,asset_id,media_type,completed_at,display_name,source_snapshot)
     VALUES('owner-a','audio',$1,0,$2,'audio',now(),'audio.mp3','{}'::jsonb)`,
    [jobId, assetId],
  );
  const originalReceipt = (
    await pool.query('SELECT * FROM mio_audio_creation_receipts WHERE event_id=$1', [
      event.event_id,
    ])
  ).rows[0];
  expect(originalReceipt).toMatchObject({ event_id: event.event_id });
  signDownload.mockReturnValueOnce('https://cos.invalid/audio');
  const before = Date.now();
  const audio = await (await call(`/${ownId}/downloads`)).json();
  expect(signDownload).toHaveBeenCalledWith(objectKey, 'audio.mp3', 86400);
  expect(audio.items).toEqual([
    {
      index: 0,
      name: 'audio.mp3',
      downloadUrl: 'https://cos.invalid/audio',
      expiresAt: expect.any(String),
    },
  ]);
  const expiry = Date.parse(audio.items[0].expiresAt);
  expect(expiry).toBeGreaterThanOrEqual(before + 86400_000);
  expect(expiry).toBeLessThanOrEqual(Date.now() + 86400_000);
  for (const id of [otherId, randomUUID(), 'ABCDEF00-0000-4000-8000-000000000001', 'invalid'])
    await expectError(await call(`/${id}`, { method: 'DELETE' }), 404, 'NOTIFICATION_NOT_FOUND');

  const removed = await call(`/${ownId}`, { method: 'DELETE' });
  expect(removed.status).toBe(204);
  expect(removed.headers.get('Cache-Control')).toBe('no-store');
  expect(removed.headers.get('X-Content-Type-Options')).toBe('nosniff');
  expect(removed.headers.get('X-Request-Id')).toBeTruthy();
  expect(await removed.text()).toBe('');
  await expectError(await call(`/${ownId}`, { method: 'DELETE' }), 404, 'NOTIFICATION_NOT_FOUND');
  await provider.query(
    'UPDATE mio_audio_creation_outbox SET next_attempt_at=now() WHERE event_id=$1 AND delivered_at IS NULL',
    [event.event_id],
  );
  const replay = vi.fn(store.receiveAudio);
  await outbox.deliver(replay);
  expect(replay).toHaveBeenCalledOnce();
  expect(replay).toHaveBeenCalledWith(event.event_id, event.payload);
  expect(
    (
      await provider.query(
        'SELECT delivered_at IS NOT NULL AS delivered FROM mio_audio_creation_outbox WHERE event_id=$1',
        [event.event_id],
      )
    ).rows,
  ).toEqual([{ delivered: true }]);
  expect((await pool.query('SELECT id FROM mio_creation_logs ORDER BY id')).rows).toEqual([
    { id: otherId },
  ]);
  expect((await pool.query('SELECT id,state FROM mio_assets WHERE id=$1', [assetId])).rows).toEqual(
    [{ id: assetId, state: 'ready' }],
  );
  expect(
    (
      await pool.query('SELECT asset_id,state FROM mio_asset_history WHERE business_task_id=$1', [
        jobId,
      ])
    ).rows,
  ).toEqual([{ asset_id: assetId, state: 'active' }]);
  expect(
    (
      await pool.query('SELECT * FROM mio_audio_creation_receipts WHERE event_id=$1', [
        event.event_id,
      ])
    ).rows,
  ).toEqual([originalReceipt]);
});

it('enforces exact CORS, Cookie authentication and endpoint-specific input constraints', async () => {
  const id = await addLog('owner-a', 'image');
  for (const [path, method] of [
    [unread, 'GET'],
    [readAll, 'POST'],
    [`/${id}`, 'DELETE'],
    [`/${id}/read`, 'PATCH'],
    [`/${id}/downloads`, 'GET'],
    ...invalidDownloadPaths.map((path) => [path, 'GET'] as const),
  ] as const) {
    const preflight = await call(path, { method: 'OPTIONS', headers: { origin } });
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get('Access-Control-Allow-Methods')).toBe(`${method}, OPTIONS`);
    expect(preflight.headers.get('Access-Control-Allow-Origin')).toBe(origin);
    expect(preflight.headers.get('Access-Control-Allow-Headers')).toBe('Content-Type');
    expect(preflight.headers.get('Access-Control-Allow-Credentials')).toBe('true');
    expect(preflight.headers.get('Vary')).toBe('Origin');
    expect(await preflight.text()).toBe('');
    const wrongMethod = await call(path, { method: 'PUT' });
    expect(wrongMethod.headers.get('Allow')).toBe(`${method}, OPTIONS`);
    await expectError(wrongMethod, 405, 'METHOD_NOT_ALLOWED');
    await expectError(await call(path, { method: 'OPTIONS', headers: {} }), 403, 'ORIGIN_REQUIRED');
    await expectError(
      await call(path, {
        method,
        headers: { origin, authorization: 'Bearer ignored', 'content-type': 'application/json' },
      }),
      401,
      'UNAUTHORIZED',
    );
    await expectError(
      await call(path, { method, headers: { cookie, origin: `${origin}/` } }),
      403,
      'ORIGIN_DENIED',
    );
    if (method !== 'GET')
      await expectError(await call(path, { method, headers: { cookie } }), 403, 'ORIGIN_REQUIRED');
  }
  for (const query of [
    '',
    '?type=announcement',
    '?type=creation_log&type=creation_log',
    '?type=creation_log&userId=owner-b',
  ])
    await expectError(await call(`/unread-count${query}`), 400, 'QUERY_INVALID');
  for (const body of [
    '',
    '[]',
    '{}',
    '{"type":"announcement"}',
    '{"type":"creation_log","userId":"owner-b"}',
  ])
    await expectError(await markAll(body), 400, 'BODY_INVALID');
  identity.mockClear();
  await expectError(await call(readAll, { method: 'POST', body: jsonBody }), 415, 'JSON_REQUIRED');
  expect(identity).not.toHaveBeenCalled();
  await expectError(await markAll(jsonBody, `${readAll}?type=creation_log`), 400, 'QUERY_INVALID');
  await expectError(
    await call(`/${id}?type=creation_log`, { method: 'DELETE' }),
    400,
    'QUERY_INVALID',
  );
  await expectError(await call(`/${id}`, { method: 'DELETE', body: '{}' }), 400, 'BODY_INVALID');
  expect(await (await call(unread)).json()).toEqual({ unreadCount: 1 });
});

async function readResponseBody(response: IncomingMessage) {
  const chunks: Buffer[] = [];
  for await (const chunk of response) chunks.push(chunk);
  return Buffer.concat(chunks).toString();
}

it('accepts empty chunked DELETE requests and rejects nonempty chunks', async () => {
  const id = await addLog('owner-a', 'image');
  async function requestDelete(body?: string) {
    const request = httpRequest(`${origin}${base}/${id}`, {
      method: 'DELETE',
      headers: { cookie, origin, 'Transfer-Encoding': 'chunked' },
    });
    const responseReceived = once(request, 'response');
    request.end(body);
    const [response] = await responseReceived;
    return { status: response.statusCode, body: await readResponseBody(response) };
  }
  const rejected = await requestDelete('{}');
  expect(rejected.status).toBe(400);
  expect(JSON.parse(rejected.body).error.code).toBe('BODY_INVALID');
  expect(await (await call(unread)).json()).toEqual({ unreadCount: 1 });
  expect(await requestDelete()).toEqual({ status: 204, body: '' });
  expect(await (await call(unread)).json()).toEqual({ unreadCount: 0 });
});

it.each(['POST', 'DELETE'] as const)(
  'checks the session once before reading the %s request stream',
  async (method) => {
    const id = await addLog('owner-a', 'video');
    const path = method === 'POST' ? readAll : `/${id}`;
    const request = httpRequest(`${origin}${base}${path}`, {
      method,
      headers: {
        cookie,
        origin,
        'Content-Type': 'application/json',
        'Transfer-Encoding': 'chunked',
      },
    });
    const responseReceived = once(request, 'response');
    try {
      if (method === 'POST') request.write('{');
      else request.flushHeaders();
      await vi.waitFor(() => expect(identity).toHaveBeenCalledOnce());
      revoked = true;
      request.end(method === 'POST' ? jsonBody.slice(1) : undefined);
      const [response] = await responseReceived;
      expect(response.statusCode).toBe(method === 'POST' ? 200 : 204);
      expect(await readResponseBody(response)).toBe(method === 'POST' ? '{"updatedCount":1}' : '');
      expect(identity).toHaveBeenCalledOnce();

      identity.mockClear();
      const denied = method === 'POST' ? await markAll() : await call(path, { method });
      await expectError(denied, 401, 'UNAUTHORIZED');
      expect(identity).toHaveBeenCalledOnce();
      revoked = false;
      expect(await (await call(unread)).json()).toEqual({ unreadCount: 0 });
    } finally {
      request.destroy();
    }
  },
);

it('returns 503 for an expired retention snapshot across count, read-all, downloads and deletion', async () => {
  const id = await addLog('owner-a', 'image');
  const snapshot = createCreationRetentionSnapshot({
    initialCreationLogSettings: { revision: 0, retentionDays: null },
    async readCreationLogSettings() {
      throw new Error('admin fixture unavailable');
    },
  });
  policy = snapshot.get;
  const now = vi.spyOn(Date, 'now');
  try {
    expect(await (await call(unread)).json()).toEqual({ unreadCount: 1 });
    now.mockReturnValue(Date.now() + 5001);
    await expectError(await call(unread), 503, 'NOTIFICATIONS_UNAVAILABLE');
    await expectError(await call(`/${id}/downloads`), 503, 'NOTIFICATIONS_UNAVAILABLE');
    identity.mockClear();
    for (const path of invalidDownloadPaths)
      await expectError(await call(path), 404, 'NOTIFICATION_NOT_FOUND');
    expect(identity).toHaveBeenCalledTimes(invalidDownloadPaths.length);
    await expectError(await markAll(), 503, 'NOTIFICATIONS_UNAVAILABLE');
    await expectError(await call(`/${id}`, { method: 'DELETE' }), 503, 'NOTIFICATIONS_UNAVAILABLE');
    expect((await pool.query('SELECT id,read_at FROM mio_creation_logs')).rows).toEqual([
      { id, read_at: null },
    ]);
  } finally {
    now.mockRestore();
    policy = () => null;
    await snapshot.close();
  }
});
