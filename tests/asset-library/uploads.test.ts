import { randomUUID } from 'node:crypto';
import sharp from 'sharp';
import { expect, it, onTestFinished, vi } from 'vitest';
import { startAssetDerivatives } from '../../src/assets/derivatives.ts';
import { createAssetLibraryStore } from '../../src/asset-library/store.ts';
import { createPersonalUploads } from '../../src/personal-library/uploads.ts';
import { MediaError } from '../../src/compute/media/model.ts';
import type {
  Folder,
  LibraryItem,
  PersonalUploadFile,
} from '../../src/personal-library/contracts.ts';
import { uploadSamples, uploadsFixture } from './uploads-fixture.ts';

const MAX_BYTES = 20_971_520;
type Fixture = Awaited<ReturnType<typeof uploadsFixture>>;
type Sample = Awaited<ReturnType<typeof uploadSamples>>[number];
interface Receipt {
  assetId: string;
  uploadUrl: string;
  expiresIn: number;
  uploadHeaders?: Record<string, string>;
}
interface Completed {
  status: 'completed';
  item: LibraryItem;
}

async function success<T>(response: Promise<Response>, status = 200): Promise<T> {
  const result = await response;
  const body = await result.json();
  expect(result.status, JSON.stringify(body)).toBe(status);
  expect(result.headers.get('cache-control')).toContain('no-store');
  return body as T;
}
async function failure(response: Promise<Response>, status: number, code: string) {
  const result = await response;
  const body = await result.json();
  expect(result.status, JSON.stringify(body)).toBe(status);
  expect(body.error.code).toBe(code);
}
const description = (file: Sample, size = file.bytes.byteLength): PersonalUploadFile => ({
  filename: file.filename,
  contentType: file.contentType,
  size,
});
async function create(
  f: Fixture,
  files: readonly PersonalUploadFile[],
  targetFolderId?: string | null,
) {
  const result = await success<{ items: Receipt[] }>(
    f.personalCall('/uploads', {
      files,
      ...(targetFolderId === undefined ? {} : { targetFolderId }),
    }),
    201,
  );
  return result.items;
}
async function stage(
  f: Fixture,
  file: Sample,
  targetFolderId: string | null = null,
  size = file.bytes.byteLength,
) {
  const receipt = (await create(f, [description(file, size)], targetFolderId))[0]!;
  f.stage(receipt.assetId, file.bytes, file.contentType, { size });
  return receipt;
}
const complete = (f: Fixture, id: string) => f.personalCall(`/uploads/${id}/complete`, {});
const cancel = (f: Fixture, id: string) =>
  f.personalCall(`/uploads/${id}`, undefined, 'owner', 'DELETE');
async function folder(f: Fixture, name: string, cookie = 'owner') {
  return success<Folder>(f.personalCall('/folders', { name }, cookie));
}
async function recycleFolder(f: Fixture, value: Folder) {
  await success(
    f.personalCall('/deletions', {
      requestId: randomUUID(),
      items: [{ kind: 'folder', folderId: value.folderId, baseRevision: value.revision }],
    }),
  );
}

it('U01: preserves all five suffixes and batch order, signs private direct PUTs, and publishes exactly one item each', async () => {
  const f = await uploadsFixture();
  const target = await folder(f, '上传目录');
  const files = await uploadSamples();
  const receipts = await create(
    f,
    files.map((file) => description(file)),
    target.folderId,
  );
  expect(receipts).toHaveLength(5);
  expect(new Set(receipts.map((value) => value.assetId)).size).toBe(5);
  expect(f.objects.uploadUrl).toHaveBeenCalledTimes(5);
  expect(f.objects.head).not.toHaveBeenCalled();
  expect(f.objects.copy).not.toHaveBeenCalled();
  const completed: LibraryItem[] = [];
  for (const [index, receipt] of receipts.entries()) {
    const file = files[index]!;
    expect(receipt.assetId).toMatch(/^[0-9a-f-]{36}$/);
    expect(receipt.expiresIn).toBe(300);
    expect(receipt.uploadUrl).toBe(
      `https://cos.invalid/mio/staging/${receipt.assetId}?size=${file.bytes.byteLength}`,
    );
    const signing = f.objects.uploadUrl.mock.calls[index]!;
    expect(signing.slice(0, 2)).toEqual([`mio/staging/${receipt.assetId}`, file.bytes.byteLength]);
    if (file.contentType === 'audio/mpeg') {
      expect(signing[2]).toBe('private');
      expect(receipt.uploadHeaders).toEqual({ 'x-cos-acl': 'private' });
    }
    f.stage(receipt.assetId, file.bytes, file.contentType);
    const result = await success<Completed>(complete(f, receipt.assetId));
    expect(result.status).toBe('completed');
    expect(result.item).toEqual({
      libraryItemId: expect.any(String),
      folderId: target.folderId,
      name: file.filename,
      assetId: receipt.assetId,
      mediaType: index < 3 ? 'image' : index === 3 ? 'video' : 'audio',
      revision: 1,
    });
    completed.push(result.item);
    expect(
      (
        await f.pool.query(
          `SELECT a.state,a.content_type,a.size_bytes,a.staging_key,a.raw_key,u.state AS upload_state,
        u.library_item_id FROM mio_assets a JOIN mio_personal_uploads u ON u.asset_id=a.id WHERE a.id=$1`,
          [receipt.assetId],
        )
      ).rows,
    ).toEqual([
      {
        state: 'ready',
        content_type: file.contentType,
        size_bytes: String(file.bytes.byteLength),
        staging_key: `mio/staging/${receipt.assetId}`,
        raw_key: expect.stringMatching(new RegExp(`^mio/raw/${receipt.assetId}/[0-9a-f-]{36}$`)),
        upload_state: 'completed',
        library_item_id: result.item.libraryItemId,
      },
    ]);
  }
  expect(new Set(completed.map((item) => item.libraryItemId)).size).toBe(5);
  expect(f.objects.readImage).toHaveBeenCalledTimes(3);
  expect(f.objects.readPrefix).toHaveBeenCalledTimes(2);
  expect(f.objects.readMedia).not.toHaveBeenCalled();
  expect(f.objects.readAudio).not.toHaveBeenCalled();
  expect(f.objects.ensureAudioPrivate).toHaveBeenCalledTimes(1);
  const audioId = receipts[4]!.assetId;
  expect(f.objects.ensureAudioPrivate).toHaveBeenCalledWith(
    `mio/staging/${audioId}`,
    { sizeBytes: files[4]!.bytes.byteLength, etag: `"staging-${audioId}"` },
    expect.any(AbortSignal),
  );
  for (const [source, targetKey, etag, acl, options] of f.objects.copy.mock.calls) {
    expect(source).toMatch(/^mio\/staging\/[0-9a-f-]{36}$/);
    expect(targetKey).toMatch(/^mio\/raw\/[0-9a-f-]{36}\/[0-9a-f-]{36}$/);
    expect(etag).toBe(`"staging-${source.split('/')[2]}"`);
    expect(acl).toBe('private');
    expect(options.signal).toBeInstanceOf(AbortSignal);
  }
  expect(
    (
      await f.pool.query(
        `SELECT asset_id,holder_id FROM mio_asset_holders WHERE holder_type='personal_item' ORDER BY holder_id`,
      )
    ).rows,
  ).toEqual(
    completed
      .map((item) => ({ asset_id: item.assetId, holder_id: item.libraryItemId }))
      .sort((a, b) => a.holder_id.localeCompare(b.holder_id)),
  );
  expect((await f.pool.query('SELECT * FROM mio_asset_derivative_intents')).rows).toMatchObject([
    { asset_id: receipts[3]!.assetId, profile: 'ordinary' },
  ]);
  expect((await f.pool.query('SELECT * FROM mio_asset_history')).rows).toEqual([]);
  const columns = await f.pool.query<{ column_name: string }>(
    `SELECT column_name FROM information_schema.columns WHERE table_schema=current_schema()
      AND table_name='mio_personal_uploads' ORDER BY ordinal_position`,
  );
  expect(columns.rows.map((row) => row.column_name)).toEqual([
    'asset_id',
    'owner_id',
    'target_folder_id',
    'state',
    'library_item_id',
  ]);
});

it('U01–U02: rejects missing/nonstandard or mismatched MIME, unsupported suffixes and malformed batches before signing', async () => {
  const f = await uploadsFixture();
  const files = await uploadSamples();
  const valid = description(files[0]!);
  const invalid: unknown[] = [
    {},
    { files: null },
    { files: {} },
    { files: [] },
    { files: [null] },
    { files: [[]] },
    { files: [{ filename: valid.filename, size: valid.size }] },
    { files: [{ contentType: valid.contentType, size: valid.size }] },
    { files: [{ filename: valid.filename, contentType: valid.contentType }] },
    ...['', 'IMAGE/JPEG', 'image/jpeg; charset=binary', ' image/jpeg', 'image/jpg'].map(
      (contentType) => ({
        files: [{ ...valid, contentType }],
      }),
    ),
    ...files.map((file) => ({
      files: [
        {
          ...description(file),
          contentType: file.contentType === 'image/png' ? 'image/jpeg' : 'image/png',
        },
      ],
    })),
    ...[
      'a.webp',
      'a.gif',
      'a.svg',
      'a.mov',
      'a.wav',
      'a.jpg.exe',
      'no-extension',
      '',
      ' ',
      '../a.jpg',
      'a\\b.jpg',
      'a\u0000.jpg',
    ].map((filename) => ({ files: [{ ...valid, filename }] })),
    ...[0, -1, MAX_BYTES + 1, 1.5, '1', null].map((size) => ({ files: [{ ...valid, size }] })),
    { targetFolderId: 'not-a-uuid', files: [valid] },
    { files: [valid], temporaryKey: 'browser-file-1' },
    { files: [valid], target_folder_id: randomUUID() },
    ...['temporaryKey', 'tempKey', 'key', 'stagingKey', 'assetId', 'uploadUrl'].map((key) => ({
      files: [{ ...valid, [key]: 'client-controlled' }],
    })),
    { files: [valid, { ...valid, contentType: 'application/octet-stream' }] },
  ];
  for (const body of invalid) await failure(f.personalCall('/uploads', body), 400, 'BODY_INVALID');
  expect(f.objects.uploadUrl).not.toHaveBeenCalled();
  expect((await f.pool.query('SELECT * FROM mio_personal_uploads')).rows).toEqual([]);
  expect((await f.pool.query('SELECT * FROM mio_assets')).rows).toEqual([]);
});

it('U02: accepts 1 and exactly 20 MiB bytes, allows exactly 20 files and rejects the twenty-first atomically', async () => {
  const f = await uploadsFixture();
  const mp4 = (await uploadSamples())[3]!;
  await failure(
    f.personalCall('/uploads', {
      files: Array.from({ length: 21 }, () => description(mp4)),
    }),
    400,
    'BODY_INVALID',
  );
  expect(f.objects.uploadUrl).not.toHaveBeenCalled();
  const receipts = await create(
    f,
    Array.from({ length: 20 }, (_, index) => description(mp4, index === 0 ? 1 : MAX_BYTES)),
  );
  expect(receipts).toHaveLength(20);
  expect(f.objects.uploadUrl).toHaveBeenCalledTimes(20);
  const deadline = (
    await f.pool.query(
      `SELECT bool_and(expires_at>clock_timestamp()+interval '23 hours'
      AND expires_at<=clock_timestamp()+interval '24 hours') AS valid FROM mio_assets`,
    )
  ).rows[0]!;
  expect(deadline.valid).toBe(true);
  const max = receipts[1]!;
  f.stage(max.assetId, mp4.bytes, mp4.contentType, { size: MAX_BYTES });
  expect(await success<Completed>(complete(f, max.assetId))).toMatchObject({
    status: 'completed',
    item: { mediaType: 'video' },
  });
  expect(f.objects.readPrefix).toHaveBeenCalledExactlyOnceWith(
    `mio/staging/${max.assetId}`,
    `"staging-${max.assetId}"`,
    MAX_BYTES,
    4096,
    expect.any(AbortSignal),
  );
  expect(f.objects.readImage).not.toHaveBeenCalled();
  expect(f.objects.readMedia).not.toHaveBeenCalled();
});

it('enforces upload auth, Origin, methods, body/query fields, and session recheck while DELETE needs no JSON body', async () => {
  const f = await uploadsFixture();
  const file = (await uploadSamples())[0]!;
  await failure(
    f.personalCall('/uploads', { files: [description(file)] }, ''),
    401,
    'UNAUTHORIZED',
  );
  await failure(
    fetch(f.base + '/api/v1/personal-library/uploads', {
      method: 'POST',
      headers: { cookie: 'owner', 'content-type': 'application/json' },
      body: '{}',
    }),
    403,
    'ORIGIN_REQUIRED',
  );
  await failure(
    fetch(f.base + '/api/v1/personal-library/uploads', {
      method: 'POST',
      headers: { origin: f.origin, cookie: 'owner', 'content-type': 'text/plain' },
      body: '{}',
    }),
    415,
    'JSON_REQUIRED',
  );
  const upload = await stage(f, file);
  const path = `/uploads/${upload.assetId}`;
  await failure(f.personalCall('/uploads', undefined), 405, 'METHOD_NOT_ALLOWED');
  await failure(f.personalCall(path, {}), 405, 'METHOD_NOT_ALLOWED');
  await failure(f.personalCall(path + '/complete', undefined), 405, 'METHOD_NOT_ALLOWED');
  await failure(
    f.personalCall('/uploads?temporaryKey=x', { files: [description(file)] }),
    400,
    'QUERY_INVALID',
  );
  await failure(f.personalCall(path + '/complete?key=x', {}), 400, 'QUERY_INVALID');
  await failure(
    f.personalCall(path + '/complete', { key: 'client-controlled' }),
    400,
    'BODY_INVALID',
  );
  await failure(f.personalCall(path + '/complete', {}, 'other'), 404, 'ASSET_NOT_FOUND');
  await failure(f.personalCall(path, undefined, 'other', 'DELETE'), 404, 'ASSET_NOT_FOUND');
  await failure(f.personalCall(`/uploads/${randomUUID()}/complete`, {}), 404, 'ASSET_NOT_FOUND');
  await failure(f.personalCall('/uploads/not-a-uuid/complete', {}), 404, 'NOT_FOUND');
  await failure(
    fetch(f.base + '/api/v1/personal-library' + path, {
      method: 'DELETE',
      headers: { cookie: 'owner', origin: 'https://evil.invalid' },
    }),
    403,
    'ORIGIN_DENIED',
  );
  await failure(
    fetch(f.base + '/api/v1/personal-library' + path, {
      method: 'DELETE',
      headers: { cookie: 'owner' },
    }),
    403,
    'ORIGIN_REQUIRED',
  );
  const preflight = await f.personalCall(path, undefined, '', 'OPTIONS');
  expect(preflight.status).toBe(204);
  expect(preflight.headers.get('access-control-allow-methods')).toBe('DELETE, OPTIONS');
  expect(await success(cancel(f, upload.assetId))).toEqual({
    status: 'cancelled',
    assetId: upload.assetId,
  });
  f.expireDuringNextBody();
  await failure(f.personalCall('/uploads', { files: [description(file)] }), 401, 'UNAUTHORIZED');
  expect(f.objects.uploadUrl).toHaveBeenCalledTimes(1);
  expect(f.objects.head).not.toHaveBeenCalled();
});

it('U07: validates missing, foreign and recycled target folders before issuing any PUT', async () => {
  const f = await uploadsFixture();
  const file = description((await uploadSamples())[0]!);
  const foreign = await folder(f, '其他人的目录', 'other');
  const recycled = await folder(f, '将被删除');
  await recycleFolder(f, recycled);
  for (const id of [randomUUID(), foreign.folderId])
    await failure(
      f.personalCall('/uploads', { targetFolderId: id, files: [file] }),
      404,
      'FOLDER_NOT_FOUND',
    );
  await failure(
    f.personalCall('/uploads', { targetFolderId: recycled.folderId, files: [file] }),
    409,
    'FOLDER_NOT_ACTIVE',
  );
  expect(f.objects.uploadUrl).not.toHaveBeenCalled();
  expect((await f.pool.query('SELECT * FROM mio_personal_uploads')).rows).toEqual([]);
});

it('U03: checks HEAD real sizes before reading or copying and never rewrites the declared MIME', async () => {
  const f = await uploadsFixture();
  const file = (await uploadSamples())[2]!;
  for (const size of [0, MAX_BYTES + 1, file.bytes.byteLength - 1, file.bytes.byteLength + 1]) {
    const receipt = await stage(f, file);
    f.stage(receipt.assetId, file.bytes, file.contentType, { size });
    await failure(complete(f, receipt.assetId), 409, 'ASSET_SIZE_MISMATCH');
  }
  expect(f.objects.readImage).not.toHaveBeenCalled();
  expect(f.objects.readPrefix).not.toHaveBeenCalled();
  expect(f.objects.copy).not.toHaveBeenCalled();
  expect((await f.pool.query('SELECT content_type,state,raw_key FROM mio_assets')).rows).toEqual(
    Array.from({ length: 4 }, () => ({
      content_type: 'image/png',
      state: 'pending',
      raw_key: null,
    })),
  );
  expect((await f.pool.query('SELECT * FROM mio_personal_items')).rows).toEqual([]);
});

it('U03: rejects forged image types and corrupt compressed pixels rather than accepting a valid header', async () => {
  const f = await uploadsFixture();
  const [jpg, , png] = await uploadSamples();
  const corrupt = Buffer.from(png!.bytes);
  const compressed = corrupt.indexOf('IDAT') + 4;
  expect(compressed).toBeGreaterThan(4);
  corrupt[compressed] = corrupt[compressed]! ^ 0xff;
  expect((await sharp(corrupt).metadata()).format).toBe('png');
  const cases = [
    { ...png!, bytes: jpg!.bytes },
    { ...jpg!, bytes: png!.bytes },
    { ...png!, bytes: corrupt },
    { ...jpg!, bytes: Buffer.from('not an image') },
  ];
  for (const file of cases) {
    const receipt = await stage(f, file);
    await failure(complete(f, receipt.assetId), 409, 'ASSET_INPUT_INVALID');
  }
  expect(f.objects.readImage).toHaveBeenCalledTimes(4);
  expect(f.objects.readPrefix).not.toHaveBeenCalled();
  expect(f.objects.copy).not.toHaveBeenCalled();
  expect((await f.pool.query('SELECT * FROM mio_personal_items')).rows).toEqual([]);
  expect((await f.pool.query('SELECT * FROM mio_recycle_batches')).rows).toEqual([]);
});

it('U03: rejects forged MP4/MP3 magic and reads only a 4096-byte prefix, never full media', async () => {
  const f = await uploadsFixture();
  const files = await uploadSamples();
  const mp4 = files[3]!;
  const mp3 = files[4]!;
  for (const file of [
    { ...mp4, bytes: mp3.bytes },
    { ...mp3, bytes: mp4.bytes },
    { ...mp4, bytes: Buffer.from('000000086674797069736f6d', 'hex') },
    { ...mp3, bytes: Buffer.from([0xff, 0x00, 0x90, 0x64]) },
  ]) {
    const receipt = await stage(f, file);
    await failure(complete(f, receipt.assetId), 409, 'ASSET_INPUT_INVALID');
  }
  expect(f.objects.copy).not.toHaveBeenCalled();
  const audio = { ...mp3, bytes: Buffer.from([0xff, 0xfb, 0x90, 0x64]) };
  const accepted = await stage(f, audio, null, MAX_BYTES);
  expect(await success<Completed>(complete(f, accepted.assetId))).toMatchObject({
    status: 'completed',
    item: { mediaType: 'audio' },
  });
  for (const [, , , limit] of f.objects.readPrefix.mock.calls) expect(limit).toBe(4096);
  expect(f.objects.readImage).not.toHaveBeenCalled();
  expect(f.objects.readMedia).not.toHaveBeenCalled();
  expect(f.objects.readAudio).not.toHaveBeenCalled();
});

it.each([
  {
    filename: 'high-bit.mp4',
    contentType: 'video/mp4' as const,
    bytes: Buffer.from('00000018e6f4f9f069736f6d0000000069736f6d6d703432', 'hex'),
  },
  {
    filename: 'high-bit.mp3',
    contentType: 'audio/mpeg' as const,
    bytes: Buffer.from('c9c4b30400000000000000000000', 'hex'),
  },
])('U03: rejects high-bit forged magic in $filename without publishing', async (file) => {
  const f = await uploadsFixture();
  const receipt = await stage(f, file);
  // Mirror COS's strict subrange for a small object, retaining every magic byte.
  f.objects.readPrefix.mockResolvedValueOnce(file.bytes.subarray(0, file.bytes.length - 1));
  await failure(complete(f, receipt.assetId), 409, 'ASSET_INPUT_INVALID');
  expect(f.objects.readPrefix).toHaveBeenCalledExactlyOnceWith(
    `mio/staging/${receipt.assetId}`,
    `"staging-${receipt.assetId}"`,
    file.bytes.length,
    4096,
    expect.any(AbortSignal),
  );
  expect(f.objects.readImage).not.toHaveBeenCalled();
  expect(f.objects.readMedia).not.toHaveBeenCalled();
  expect(f.objects.readAudio).not.toHaveBeenCalled();
  expect(f.objects.ensureAudioPrivate).not.toHaveBeenCalled();
  expect(f.objects.copy).not.toHaveBeenCalled();
  expect(
    (
      await f.pool.query('SELECT state,raw_key,content_type FROM mio_assets WHERE id=$1', [
        receipt.assetId,
      ])
    ).rows,
  ).toEqual([{ state: 'pending', raw_key: null, content_type: file.contentType }]);
  expect(
    (
      await f.pool.query(
        'SELECT state,library_item_id FROM mio_personal_uploads WHERE asset_id=$1',
        [receipt.assetId],
      )
    ).rows,
  ).toEqual([{ state: 'pending', library_item_id: null }]);
  expect((await f.pool.query('SELECT * FROM mio_personal_items')).rows).toEqual([]);
  expect(
    (await f.pool.query('SELECT * FROM mio_asset_holders WHERE asset_id=$1', [receipt.assetId]))
      .rows,
  ).toEqual([]);
  expect((await f.pool.query('SELECT * FROM mio_asset_derivative_intents')).rows).toEqual([]);
  expect((await f.pool.query('SELECT * FROM mio_asset_history')).rows).toEqual([]);
  expect([...f.stored.keys()]).toEqual([`mio/staging/${receipt.assetId}`]);
});

it.each(['readImage', 'readPrefix', 'copy'] as const)(
  'U03: maps conditional %s source changes to a conflict without publishing',
  async (operation) => {
    const f = await uploadsFixture();
    const files = await uploadSamples();
    const receipt = await stage(f, files[operation === 'readImage' ? 0 : 3]!);
    f.objects[operation].mockRejectedValueOnce(
      Object.assign(new Error('changed'), { statusCode: 412 }),
    );
    await failure(complete(f, receipt.assetId), 409, 'ASSET_SOURCE_CHANGED');
    expect(
      (await f.pool.query('SELECT state,raw_key FROM mio_assets WHERE id=$1', [receipt.assetId]))
        .rows,
    ).toEqual([{ state: 'pending', raw_key: null }]);
    expect((await f.pool.query('SELECT * FROM mio_personal_items')).rows).toEqual([]);
  },
);

it('U04: repeated complete and later cancel preserve the same completed item with no extra object I/O or history', async () => {
  const f = await uploadsFixture();
  const receipt = await stage(f, (await uploadSamples())[2]!);
  const first = await success<Completed>(complete(f, receipt.assetId));
  expect(await success<Completed>(complete(f, receipt.assetId))).toEqual(first);
  expect(await success<Completed>(cancel(f, receipt.assetId))).toEqual(first);
  expect(f.objects.head).toHaveBeenCalledTimes(1);
  expect(f.objects.readImage).toHaveBeenCalledTimes(1);
  expect(f.objects.copy).toHaveBeenCalledTimes(1);
  expect(f.objects.delete).not.toHaveBeenCalled();
  expect((await f.pool.query('SELECT id FROM mio_personal_items')).rows).toEqual([
    { id: first.item.libraryItemId },
  ]);
  expect((await f.pool.query('SELECT * FROM mio_asset_history')).rows).toEqual([]);
  expect((await f.pool.query('SELECT * FROM mio_recycle_batches')).rows).toEqual([]);
});

it('U04: completion wins a real race against cancel while copy holds publication locks', async () => {
  const f = await uploadsFixture();
  const receipt = await stage(f, (await uploadSamples())[2]!);
  const resume = Promise.withResolvers<void>();
  const copy = f.objects.copy.getMockImplementation()!;
  f.objects.copy.mockImplementationOnce(async (...args) => {
    await resume.promise;
    return copy(...args);
  });
  const completing = complete(f, receipt.assetId);
  let cancelling: Promise<Response> | undefined;
  try {
    await vi.waitFor(() => expect(f.objects.copy).toHaveBeenCalledTimes(1), { timeout: 2000 });
    cancelling = cancel(f, receipt.assetId);
    await vi.waitFor(
      async () => {
        const blocked = await f.pool.query(
          `SELECT 1 FROM pg_stat_activity a WHERE a.datname=current_database()
          AND cardinality(pg_blocking_pids(a.pid))>0 AND a.query LIKE '%mio_storage_usage%'
          AND EXISTS(SELECT 1 FROM pg_locks l WHERE l.pid=a.pid AND l.relation='mio_storage_usage'::regclass)`,
        );
        expect(blocked.rowCount).toBeGreaterThan(0);
      },
      { timeout: 2000 },
    );
    resume.resolve();
    const first = await success<Completed>(completing);
    expect(await success<Completed>(cancelling)).toEqual(first);
    expect(
      (await f.pool.query('SELECT state,library_item_id FROM mio_personal_uploads')).rows,
    ).toEqual([{ state: 'completed', library_item_id: first.item.libraryItemId }]);
    expect((await f.pool.query('SELECT id FROM mio_personal_items')).rows).toEqual([
      { id: first.item.libraryItemId },
    ]);
    expect(f.objects.delete).not.toHaveBeenCalled();
  } finally {
    resume.resolve();
    await Promise.allSettled([completing, ...(cancelling ? [cancelling] : [])]);
  }
});

it('U04: cancel wins a queued race behind a binding-row barrier and complete cannot publish afterwards', async () => {
  const f = await uploadsFixture();
  const receipt = await stage(f, (await uploadSamples())[2]!);
  const gate = await f.pool.connect();
  let cancelling: Promise<Response> | undefined;
  let completing: Promise<Response> | undefined;
  try {
    await gate.query('BEGIN');
    await gate.query('SELECT asset_id FROM mio_personal_uploads WHERE asset_id=$1 FOR UPDATE', [
      receipt.assetId,
    ]);
    cancelling = cancel(f, receipt.assetId);
    await vi.waitFor(
      async () => {
        const blocked = await f.pool.query(
          `SELECT 1 FROM pg_stat_activity a WHERE a.datname=current_database()
          AND cardinality(pg_blocking_pids(a.pid))>0 AND a.query LIKE '%mio_personal_uploads%'
          AND EXISTS(SELECT 1 FROM pg_locks l WHERE l.pid=a.pid AND l.relation='mio_personal_uploads'::regclass)`,
        );
        expect(blocked.rowCount).toBeGreaterThan(0);
      },
      { timeout: 2000 },
    );
    completing = complete(f, receipt.assetId);
    await vi.waitFor(
      async () => {
        const blocked = await f.pool.query(
          `SELECT 1 FROM pg_stat_activity a WHERE a.datname=current_database()
          AND cardinality(pg_blocking_pids(a.pid))>0 AND a.query LIKE '%mio_storage_usage%'
          AND EXISTS(SELECT 1 FROM pg_locks l WHERE l.pid=a.pid AND l.relation='mio_storage_usage'::regclass)`,
        );
        expect(blocked.rowCount).toBeGreaterThan(0);
      },
      { timeout: 2000 },
    );
    await gate.query('COMMIT');
    expect(await success(cancelling)).toEqual({ status: 'cancelled', assetId: receipt.assetId });
    await failure(completing, 409, 'ASSET_CANCELLED');
    expect(await success(cancel(f, receipt.assetId))).toEqual({
      status: 'cancelled',
      assetId: receipt.assetId,
    });
    expect(
      (await f.pool.query('SELECT state,library_item_id FROM mio_personal_uploads')).rows,
    ).toEqual([{ state: 'cancelled', library_item_id: null }]);
    expect((await f.pool.query('SELECT * FROM mio_personal_items')).rows).toEqual([]);
    expect(f.objects.head).not.toHaveBeenCalled();
    expect(f.objects.copy).not.toHaveBeenCalled();
    expect(f.objects.delete).not.toHaveBeenCalled();
  } finally {
    await gate.query('ROLLBACK');
    gate.release();
    await Promise.allSettled([
      ...(cancelling ? [cancelling] : []),
      ...(completing ? [completing] : []),
    ]);
  }
});

it('U06: asynchronous derivative failure preserves ready, the downloadable original and its completed item', async () => {
  const f = await uploadsFixture();
  const receipt = await stage(f, (await uploadSamples())[3]!);
  const first = await success<Completed>(complete(f, receipt.assetId));
  expect(
    (await f.pool.query('SELECT asset_id,profile FROM mio_asset_derivative_intents')).rows,
  ).toEqual([{ asset_id: receipt.assetId, profile: 'ordinary' }]);
  const admission = vi.fn(async () => {
    throw new MediaError(400, 'INPUT_INVALID');
  });
  const scheduler = startAssetDerivatives(f.assetStore, { create: admission });
  onTestFinished(() => scheduler.close());
  await vi.waitFor(() => expect(admission).toHaveBeenCalledTimes(1));
  await scheduler.close();
  expect(await success(f.genericCall('/' + receipt.assetId))).toMatchObject({
    status: 'ready',
    downloadUrl: expect.stringContaining(`/mio/raw/${receipt.assetId}/`),
    derivatives: {
      profiles: [{ profile: 'ordinary', status: 'failed', errorCode: 'INPUT_INVALID' }],
    },
  });
  expect(await success<Completed>(complete(f, receipt.assetId))).toEqual(first);
  expect(
    (
      await f.pool.query('SELECT state FROM mio_personal_items WHERE id=$1', [
        first.item.libraryItemId,
      ])
    ).rows,
  ).toEqual([{ state: 'active' }]);
  expect((await f.pool.query('SELECT * FROM mio_asset_history')).rows).toEqual([]);
  expect(f.objects.copy).toHaveBeenCalledTimes(1);
  expect(f.objects.delete).not.toHaveBeenCalled();
});

it('U07: folder deletion after signing rejects complete with 409 and never silently publishes into root', async () => {
  const f = await uploadsFixture();
  const target = await folder(f, '上传时还存在');
  const receipt = await stage(f, (await uploadSamples())[2]!, target.folderId);
  await recycleFolder(f, target);
  await failure(complete(f, receipt.assetId), 409, 'FOLDER_NOT_ACTIVE');
  expect(f.objects.head).not.toHaveBeenCalled();
  expect(f.objects.copy).not.toHaveBeenCalled();
  expect((await f.pool.query('SELECT * FROM mio_personal_items')).rows).toEqual([]);
  expect(
    (await f.pool.query('SELECT target_folder_id,state,library_item_id FROM mio_personal_uploads'))
      .rows,
  ).toEqual([{ target_folder_id: target.folderId, state: 'pending', library_item_id: null }]);
});

it('U08: expired, failed and cancelled staging is cleaned without recycle rows or deleting completed originals', async () => {
  const f = await uploadsFixture();
  const png = (await uploadSamples())[2]!;
  const expired = await stage(f, png);
  const cancelled = await stage(f, png);
  const failed = await stage(f, { ...png, bytes: Buffer.from('invalid png') });
  const ready = await stage(f, png);
  await failure(complete(f, failed.assetId), 409, 'ASSET_INPUT_INVALID');
  expect(await success(cancel(f, cancelled.assetId))).toEqual({
    status: 'cancelled',
    assetId: cancelled.assetId,
  });
  const completed = await success<Completed>(complete(f, ready.assetId));
  const raw = (
    await f.pool.query<{ raw_key: string }>('SELECT raw_key FROM mio_assets WHERE id=$1', [
      ready.assetId,
    ])
  ).rows[0]!.raw_key;
  await f.assets.cleanup();
  expect(f.objects.delete).not.toHaveBeenCalled();
  await f.pool.query("UPDATE mio_assets SET expires_at=clock_timestamp()-interval '1 second'");
  await failure(complete(f, expired.assetId), 409, 'ASSET_EXPIRED');
  await f.assets.cleanup();
  const staging = [expired, cancelled, failed, ready]
    .map((value) => `mio/staging/${value.assetId}`)
    .sort();
  expect(f.objects.delete.mock.calls.map(([key]) => key).sort()).toEqual(staging);
  expect(staging.every((key) => !f.stored.has(key))).toBe(true);
  expect(f.stored.has(raw)).toBe(true);
  expect(await success<Completed>(complete(f, ready.assetId))).toEqual(completed);
  expect((await f.pool.query('SELECT id,state FROM mio_personal_items')).rows).toEqual([
    { id: completed.item.libraryItemId, state: 'active' },
  ]);
  expect((await f.pool.query('SELECT * FROM mio_recycle_batches')).rows).toEqual([]);
  expect((await f.pool.query('SELECT * FROM mio_recycle_members')).rows).toEqual([]);
  expect((await f.pool.query('SELECT * FROM mio_asset_history')).rows).toEqual([]);
  expect(
    (
      await f.pool.query(
        'SELECT count(*)::int AS count FROM mio_assets WHERE staging_deleted_at IS NOT NULL',
      )
    ).rows[0]!.count,
  ).toBe(4);
});

it('does not let generic /assets/:id/complete bypass personal content verification or publish an unbound ready asset', async () => {
  const f = await uploadsFixture();
  const file = { ...(await uploadSamples())[2]!, bytes: Buffer.from('forged image') };
  const receipt = await stage(f, file);
  await failure(f.genericCall(`/${receipt.assetId}/complete`, {}), 409, 'ASSET_INPUT_INVALID');
  expect(f.objects.head).not.toHaveBeenCalled();
  expect(f.objects.copy).not.toHaveBeenCalled();
  expect(
    (await f.pool.query('SELECT state,raw_key FROM mio_assets WHERE id=$1', [receipt.assetId]))
      .rows,
  ).toEqual([{ state: 'pending', raw_key: null }]);
  expect(
    (await f.pool.query('SELECT state,library_item_id FROM mio_personal_uploads')).rows,
  ).toEqual([{ state: 'pending', library_item_id: null }]);
  expect((await f.pool.query('SELECT * FROM mio_personal_items')).rows).toEqual([]);
  await failure(complete(f, receipt.assetId), 409, 'ASSET_INPUT_INVALID');
});

it.each([false, true])(
  'uses configured automatic derivatives=%s rather than existing compute tables',
  async (automaticDerivatives) => {
    const f = await uploadsFixture();
    const library = await createAssetLibraryStore(f.database.url, automaticDerivatives);
    const uploads = createPersonalUploads(library.uploads, f.objects);
    onTestFinished(async () => {
      await uploads.close();
      await library.close();
    });
    const video = (await uploadSamples())[3]!;
    const receipt = (
      await uploads.create(f.ownerId, {
        targetFolderId: null,
        files: [description(video)],
      })
    ).items[0]!;
    f.stage(receipt.assetId, video.bytes, video.contentType);
    const result = await uploads.complete(f.ownerId, receipt.assetId);
    expect(result).toMatchObject({ status: 'completed', item: { assetId: receipt.assetId } });
    expect(
      (await f.pool.query('SELECT state FROM mio_assets WHERE id=$1', [receipt.assetId])).rows,
    ).toEqual([{ state: 'ready' }]);
    const intents = (
      await f.pool.query(
        'SELECT asset_id,profile FROM mio_asset_derivative_intents WHERE asset_id=$1',
        [receipt.assetId],
      )
    ).rows;
    expect(intents).toEqual(
      automaticDerivatives ? [{ asset_id: receipt.assetId, profile: 'ordinary' }] : [],
    );
  },
);
