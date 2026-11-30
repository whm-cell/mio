import { createHash, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { describe, expect, test, vi, onTestFinished } from 'vitest';
import { downloadName, downloadPaths } from '../../src/asset-library/download-paths.ts';
import type { AssetObjectStore } from '../../src/assets/contracts.ts';
import { replaceBusinessAssetReference } from '../../src/asset-library/references.ts';
import { dramaSchemaSQL } from '../../src/drama/schema.ts';
import { generationSchemaSQL } from '../../src/generations/schema.ts';
import { listenLoopback } from '../support/http-server.ts';
import { personalFixture } from './personal-fixture.ts';

const manifest = '/api/v1/downloads/manifest';
const resolve = '/api/v1/downloads/resolve';
const history = (historyId: string) => ({ kind: 'generation_history' as const, historyId });
const folder = (folderId: string) => ({ kind: 'folder' as const, folderId });
const item = (libraryItemId: string) => ({ kind: 'item' as const, libraryItemId });
const digest = (data: Buffer) => createHash('sha256').update(data).digest('hex');

async function downloadFixture() {
  const f = await personalFixture();
  const contents = Buffer.from('a'.repeat(42));
  let generation = 0;
  let oldestAccepted = 0;
  const server = createServer((request, response) => {
    const url = new URL(request.url!, 'http://cos.invalid');
    if (Number(url.searchParams.get('version')) < oldestAccepted) {
      response.writeHead(403).end();
      return;
    }
    response.writeHead(200, {
      'content-type': 'image/png',
      'content-disposition': `attachment; filename*=UTF-8''${encodeURIComponent(url.searchParams.get('name')!)}`,
    });
    response.end(contents);
  });
  const address = await listenLoopback(server);
  onTestFinished(() => new Promise<void>((done) => server.close(() => done())));
  const sign = vi.fn(
    (key: string, name?: string) =>
      `http://127.0.0.1:${address.port}/${key}?${new URLSearchParams({ name: name ?? '', version: String(++generation), 'q-sign-time': `${Math.floor(Date.now() / 1000)};${Math.floor(Date.now() / 1000) + 297}` })}`,
  );
  const head = vi.fn<AssetObjectStore['head']>(async () => ({
    size: contents.length,
    etag: 'opaque-etag',
    sha256: digest(contents),
    crc64: '1234',
  }));
  const read = vi.fn(async () => {
    throw new Error('downloads must never proxy bytes');
  });
  Object.assign(f.objects, {
    downloadUrl: sign,
    head,
    readImage: read,
    readMedia: read,
    readAudio: read,
  });
  const createFolder = (name: string, parentId: string | null = null) =>
    f.personal.createFolder(f.ownerId, { parentId, name });
  const save = async (historyId: string, targetFolderId: string | null = null) =>
    (
      await f.personal.save(f.ownerId, {
        requestId: randomUUID(),
        targetFolderId,
        sources: [history(historyId)],
      })
    ).items[0]!;
  return {
    ...f,
    sign,
    head,
    read,
    contents,
    createFolder,
    save,
    expire() {
      oldestAccepted = generation + 1;
    },
  };
}

describe('private download API', () => {
  test('resolves a stable history identity to an attachment and renews from a fresh request', async () => {
    const f = await downloadFixture();
    const { historyId } = await f.history({ displayName: '定稿 (第一张).jpeg' });
    const source = history(historyId);
    const first = await f.call(resolve, { source });
    expect(first.status).toBe(200);
    expect(first.headers.get('cache-control')).toBe('no-store');
    const view = await first.json();
    expect(view).toMatchObject({
      source,
      name: '定稿 (第一张).png',
      contentType: 'image/png',
      size: 42,
    });
    const signedUntil = Number(
      new URL(view.downloadUrl).searchParams.get('q-sign-time')!.split(';')[1],
    );
    expect(Date.parse(view.expiresAt)).toBe(signedUntil * 1000);
    expect(Date.parse(view.expiresAt) - Date.now()).toBeGreaterThan(295_000);
    expect(Date.parse(view.expiresAt) - Date.now()).toBeLessThanOrEqual(300_000);
    expect(f.head).not.toHaveBeenCalled();
    const bytes = await fetch(view.downloadUrl);
    expect(bytes.headers.get('content-disposition')).toContain('attachment');
    expect(digest(Buffer.from(await bytes.arrayBuffer()))).toBe(digest(f.contents));
    f.expire();
    expect((await fetch(view.downloadUrl)).status).toBe(403);
    const renewed = await (await f.call(resolve, { source })).json();
    expect(renewed.name).toBe(view.name);
    expect(digest(Buffer.from(await (await fetch(renewed.downloadUrl)).arrayBuffer()))).toBe(
      digest(f.contents),
    );
    expect(f.read).not.toHaveBeenCalled();
  });

  test('expands directories, removes overlap by identity and keeps real logical copies with safe paths', async () => {
    const f = await downloadFixture();
    const { historyId } = await f.history({ displayName: '../路径\\😀.jpeg' });
    const a = await f.createFolder('甲');
    const b = await f.createFolder('乙');
    const rootA = await f.createFolder('同名', a.folderId);
    const rootB = await f.createFolder('同名', b.folderId);
    const empty = await f.createFolder('空', rootA.folderId);
    const big = await f.createFolder('😀中'.repeat(60), rootA.folderId);
    const inner = await f.createFolder('中'.repeat(160), big.folderId);
    const left = await f.save(historyId, rootA.folderId);
    const duplicate = await f.save(historyId, rootA.folderId);
    const right = await f.save(historyId, rootB.folderId);
    const deep = await f.save(historyId, inner.folderId);
    await f.personal.renameItem(f.ownerId, deep.libraryItemId, {
      name: '長😀'.repeat(75) + '.txt',
      baseRevision: 1,
    });
    const selections = [
      folder(rootA.folderId),
      folder(rootB.folderId),
      item(left.libraryItemId),
      folder(empty.folderId),
      history(historyId),
    ];
    const response = await f.call(manifest, { items: selections });
    expect(response.status).toBe(200);
    const view = await response.json();
    expect(view.directories).toHaveLength(5);
    expect(view.files).toHaveLength(5);
    expect(view.directories.map((entry: { path: string }) => entry.path)).toEqual(
      expect.arrayContaining(['同名', '同名 (2)']),
    );
    expect(
      view.directories.find((entry: { folderId: string }) => entry.folderId === empty.folderId)
        .path,
    ).toMatch(/\/空$/);
    expect(view.files.map((entry: { source: unknown }) => entry.source)).toEqual(
      expect.arrayContaining([
        history(historyId),
        item(left.libraryItemId),
        item(duplicate.libraryItemId),
        item(right.libraryItemId),
        item(deep.libraryItemId),
      ]),
    );
    const paths: string[] = [...view.directories, ...view.files].map((entry) => entry.path);
    expect(new Set(paths.map((path) => path.toLowerCase())).size).toBe(paths.length);
    expect(view.files.some((entry: { path: string }) => entry.path.endsWith(' (2).png'))).toBe(
      true,
    );
    for (const path of paths) {
      expect(path.isWellFormed()).toBe(true);
      expect(Buffer.byteLength(path)).toBeLessThanOrEqual(240);
      expect(
        path.split('/').every((part) => part.length > 0 && part !== '..' && !/[:\\<>]/.test(part)),
      ).toBe(true);
    }
    expect(
      view.files.every(
        (entry: { sha256: string; crc64: string; size: number }) =>
          entry.sha256 === digest(f.contents) && entry.crc64 === '1234' && entry.size === 42,
      ),
    ).toBe(true);
    expect(f.head).toHaveBeenCalledTimes(1);
    const again = await (await f.call(manifest, { items: selections.toReversed() })).json();
    expect(again.directories).toEqual(view.directories);
    expect(again.files.map((entry: { path: string }) => entry.path)).toEqual(
      view.files.map((entry: { path: string }) => entry.path),
    );
    expect((await f.call(resolve, { source: view.files[0].source })).status).toBe(200);
    expect(f.read).not.toHaveBeenCalled();
  });

  test('rejects duplicate, over-limit, unauthorized and recycled selections before any signing', async () => {
    const f = await downloadFixture();
    const a = await f.history();
    const inactive = await f.history();
    const b = await f.history({ ownerId: f.otherId });
    await f.store.history.delete(f.ownerId, {
      requestId: randomUUID(),
      historyIds: [inactive.historyId],
    });
    const active = history(a.historyId);
    const invalid = [
      [[active, active], 400],
      [Array.from({ length: 201 }, () => history(randomUUID())), 400],
      [[active, history(b.historyId)], 404],
      [[active, history(randomUUID())], 404],
      [[active, history(inactive.historyId)], 409],
    ] as const;
    for (const [items, status] of invalid)
      expect((await f.call(manifest, { items })).status).toBe(status);
    const big = await f.createFolder('500 自有对象');
    await f.pool.query(
      `INSERT INTO mio_personal_items(owner_id,folder_id,name,asset_id,media_type,source)
       SELECT $1,$2,'sample', $3,'image','{}' FROM generate_series(1,500)`,
      [f.ownerId, big.folderId, a.input.assetId],
    );
    expect((await f.call(manifest, { items: [folder(big.folderId)] })).status).toBe(409);
    expect(f.head).not.toHaveBeenCalled();
    expect(f.sign).not.toHaveBeenCalled();
  });

  test('signs all 499 distinct originals with a 4.5 second HEAD inside the manifest budget', async () => {
    const f = await downloadFixture();
    const root = await f.createFolder('完整清单');
    await f.pool.query(
      `WITH keys AS MATERIALIZED (
        SELECT gen_random_uuid() AS id,gen_random_uuid() AS version,i FROM generate_series(1,499) i
      ), assets AS (
        INSERT INTO mio_assets(id,owner_id,filename,content_type,size_bytes,staging_key,raw_key,state,expires_at)
        SELECT id,$1,'image.png','image/png',42,'mio/staging/'||id,'mio/raw/'||id||'/'||version,'ready',now()
        FROM keys RETURNING id
      )
      INSERT INTO mio_personal_items(owner_id,folder_id,name,asset_id,media_type,source)
      SELECT $1,$2,'图片 '||k.i,k.id,'image','{}' FROM keys k JOIN assets a USING (id)`,
      [f.ownerId, root.folderId],
    );
    let active = 0;
    let peak = 0;
    let tailElapsed = 0;
    const keys = new Set<string>();
    const sha256 = digest(f.contents);
    f.head.mockImplementation(async (key, signal) => {
      keys.add(key);
      const isTail = keys.size === 1;
      const started = performance.now();
      peak = Math.max(peak, ++active);
      try {
        await delay(isTail ? 4500 : 80, undefined, { signal });
        if (isTail) tailElapsed = Math.round(performance.now() - started);
        return { size: 42, etag: 'test', sha256, crc64: '1234' };
      } finally {
        active--;
      }
    });
    const started = performance.now();
    const result = await f.call(manifest, { items: [folder(root.folderId)] });
    const view = await result.json();
    const elapsed = Math.round(performance.now() - started);
    expect(result.status).toBe(200);
    expect(view.directories).toHaveLength(1);
    expect(view.files).toHaveLength(499);
    expect(view.files.every((file: { sha256: string }) => file.sha256 === sha256)).toBe(true);
    expect(keys.size).toBe(499);
    expect(f.head).toHaveBeenCalledTimes(499);
    expect(new Set(f.head.mock.calls.map(([, signal]) => signal)).size).toBe(1);
    expect(f.sign).toHaveBeenCalledTimes(499);
    expect(peak).toBeGreaterThan(10);
    expect(peak).toBeLessThanOrEqual(24);
    expect(elapsed).toBeLessThan(10_000);
    process.stdout.write(
      `499-original download manifest returned ${result.status} in ${elapsed} ms, peak HEADs ${peak}, 498 × 80 ms with a ${tailElapsed} ms tail\n`,
    );
  });

  test('expires the whole manifest even when an outstanding HEAD ignores cancellation', async () => {
    const f = await downloadFixture();
    const { historyId } = await f.history();
    let completed = false;
    f.head.mockImplementation(async () => {
      await delay(12_000, undefined, { ref: false });
      completed = true;
      return { size: 42, etag: 'test' };
    });
    const response = await f.call(manifest, { items: [history(historyId)] });
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ error: { code: 'ASSET_UNAVAILABLE' } });
    expect(f.head.mock.calls[0]?.[1]?.reason).toMatchObject({ name: 'TimeoutError' });
    expect(completed).toBe(false);
    expect(f.sign).not.toHaveBeenCalled();
  });

  test('keeps storage and source errors and stops outstanding HEAD waits before any signing', async () => {
    const f = await downloadFixture();
    const sources = await Promise.all(
      Array.from({ length: 3 }, async () => history((await f.history()).historyId)),
    );
    const attempted: AbortSignal[] = [];
    f.head.mockImplementation(async (_key, signal) => {
      attempted.push(signal!);
      if (attempted.length === 1)
        throw Object.assign(new Error('storage down'), { statusCode: 503 });
      await delay(5000, undefined, { signal });
      throw new Error('must cancel sibling HEAD');
    });
    const unavailable = await f.call(manifest, { items: sources });
    expect(unavailable.status).toBe(503);
    expect(await unavailable.json()).toMatchObject({ error: { code: 'ASSET_UNAVAILABLE' } });
    expect(attempted).toHaveLength(3);
    expect(attempted.every(({ aborted }) => aborted)).toBe(true);
    expect(f.sign).not.toHaveBeenCalled();

    f.head.mockRejectedValue(Object.assign(new Error('missing'), { statusCode: 404 }));
    expect((await f.call(manifest, { items: sources })).status).toBe(404);
    f.head.mockResolvedValue({
      size: 41,
      etag: 'changed',
      sha256: digest(f.contents),
      crc64: '1234',
    });
    expect((await f.call(manifest, { items: sources })).status).toBe(409);
    expect(f.sign).not.toHaveBeenCalled();
  });

  test('fits special MIME aliases and dot-only logical names to the actual extension', () => {
    expect(downloadName('角色封面.xxx', 'image/vnd.microsoft.icon')).toBe('角色封面.ico');
    expect(downloadName('角色配音.wav', 'audio/x-ms-wma')).toBe('角色配音.wma');
    expect(downloadName('...', 'image/png')).toBe('_.png');
    expect(downloadName('原始.PNG', 'image/png')).toBe('原始.PNG');
  });

  test('keeps every deep, colliding code point and device-name escape within the path budget', () => {
    const ids = Array.from({ length: 9 }, () => randomUUID());
    const folders = ids.map((folderId, index) => ({
      folderId,
      parentId: ids[index - 1] ?? null,
      name: 'a'.repeat(80),
    }));
    const paths = downloadPaths(
      folders,
      Array.from({ length: 100 }, () => ({
        source: history(randomUUID()),
        parentId: ids.at(-1)!,
        name: 'con🦊.abcdefghijk',
        key: 'key',
        size: 42,
        assetId: 'some-asset',
        contentType: 'image/abcdefghijk',
      })),
    ).files.map(({ path }) => path);
    expect(new Set(paths).size).toBe(100);
    for (const path of paths) {
      expect(Buffer.byteLength(path)).toBeLessThanOrEqual(240);
      expect(path.isWellFormed()).toBe(true);
      expect(path.split('/').at(-1)).not.toMatch(/^con(?:[ .]|$)/i);
    }
  });

  test('checks exact saved business positions and limits project export to its adopted overview', async () => {
    const f = await downloadFixture();
    await f.pool.query(generationSchemaSQL);
    await f.pool.query(dramaSchemaSQL);
    const projectId = randomUUID();
    const cover = await f.asset();
    const candidate = await f.asset();
    const context = { type: 'drama_project' as const, id: projectId };
    const add = (positionId: string, assetId: string) =>
      f.transaction((client) =>
        replaceBusinessAssetReference(client, f.ownerId, {
          context,
          positionId,
          assetIds: [assetId],
        }),
      );
    await f.pool.query(
      `INSERT INTO mio_drama_projects(id,owner_id,name,cover_asset_id,aspect_ratio,creation_mode,visual_style,language,status)
       VALUES($1,$2,'已归档项目',$3,'16:9','narration','自定义','zh-CN','archived')`,
      [projectId, f.ownerId, cover],
    );
    await add('cover', cover);
    const pending = { ...context, id: randomUUID() };
    await f.pool.query(
      `INSERT INTO mio_drama_operations(owner_id,source_project_id,project_id,snapshot)
       VALUES($1,$2,$3,'{}')`,
      [f.ownerId, projectId, pending.id],
    );
    await f.transaction((client) =>
      replaceBusinessAssetReference(client, f.ownerId, {
        context: pending,
        positionId: 'cover',
        assetIds: [cover],
      }),
    );
    const pendingSource = {
      kind: 'business_reference',
      context: pending,
      positionId: 'cover',
      assetId: cover,
    };
    expect((await f.call(resolve, { source: pendingSource })).status).toBe(404);
    expect((await f.call(manifest, { items: [pendingSource] })).status).toBe(404);

    await add(`subject/${randomUUID()}/task/${randomUUID()}`, candidate);
    const subject = randomUUID();
    await add(`subject/${subject}`, candidate);
    await f.pool.query(
      `INSERT INTO mio_drama_subjects(id,owner_id,project_id,kind,name) VALUES($1,$2,$3,'scene','未定稿')`,
      [subject, f.ownerId, projectId],
    );
    const source = { kind: 'business_reference', context, positionId: 'cover', assetId: cover };
    expect((await f.call(resolve, { source: { ...source, positionId: 'missing' } })).status).toBe(
      404,
    );
    expect((await f.call(resolve, { source }, 'other')).status).toBe(404);
    expect((await f.call(manifest, { dramaProjectId: projectId }, 'other')).status).toBe(404);
    const response = await f.call(manifest, { dramaProjectId: projectId });
    expect(response.status).toBe(200);
    const plan = await response.json();
    expect(plan.files).toEqual([expect.objectContaining({ source, assetId: cover })]);
    expect((await f.call(resolve, { source: plan.files[0].source })).status).toBe(200);

    const pdf = await f.asset(f.ownerId, 'application/pdf');
    await add('cover', pdf);
    await f.pool.query('UPDATE mio_drama_projects SET cover_asset_id=$2 WHERE id=$1', [
      projectId,
      pdf,
    ]);
    const selected = randomUUID();
    await f.pool.query(
      `INSERT INTO mio_drama_subject_candidates(id,owner_id,project_id,subject_id,asset_id,source)
       VALUES($1,$2,$3,$4,$5,'project_upload')`,
      [selected, f.ownerId, projectId, subject, candidate],
    );
    await f.pool.query('UPDATE mio_drama_subjects SET primary_candidate_id=$2 WHERE id=$1', [
      subject,
      selected,
    ]);
    const revised = await f.call(manifest, { dramaProjectId: projectId });
    expect(revised.status).toBe(200);
    expect((await revised.json()).files).toEqual([expect.objectContaining({ assetId: candidate })]);
  });
});
