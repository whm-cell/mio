import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { openZip } from '../../src/drama/imports/zip.ts';
import { readClipExportPolicy } from '../../src/assets/config.ts';
import { AccountDomainStore } from '../../src/account-deletion/domain-store.ts';
import { createMediaAssetGc } from '../../src/assets/gc.ts';
import { caption, draft, json, photo, project } from './clip-media-fixture.ts';
import { document, node } from './fixture.ts';

const mp4 = '/clip-downloads';
const jypack = '/clip-jianying-exports';
const draftRoot = '##_draftpath_placeholder_0E685133-18CE-45ED-8CB8-2904A212EC80_##/';
const input = (baseRevision = 1) => ({ nodeId: 'cut', baseRevision, requestId: randomUUID() });
const queries = { timeout: 10000 };

async function fixture() {
  const p = await project(true);
  const { f, owner, canvas } = p;
  await f.pool.query(`CREATE TABLE clip_history_writes(id uuid);
    CREATE FUNCTION observe_history() RETURNS trigger AS $$
    BEGIN INSERT INTO clip_history_writes VALUES(NEW.id); RETURN NEW; END $$ LANGUAGE plpgsql;
    CREATE TRIGGER history_inserted AFTER INSERT ON mio_asset_history FOR EACH ROW EXECUTE FUNCTION observe_history()`);
  const post = (path: string, body: object, status = 202) =>
    json(f.api(canvas + path, body, owner), status);
  const history = () => json(f.api('/api/v1/asset-history', undefined, owner));
  const isolated = async () => {
    expect((await history()).items).toEqual([]);
    expect((await p.read('/generation-history?mediaType=video')).items).toEqual([]);
    expect((await p.read('/executions')).items).toEqual([]);
    for (const table of [
      'mio_asset_history',
      'clip_history_writes',
      'mio_personal_items',
      'mio_drama_exports',
      'mio_canvas_results',
    ]) {
      expect((await f.pool.query('SELECT id FROM ' + table)).rows, table).toEqual([]);
    }
  };
  const expire = async (path: string, jobId: string) => {
    const gc = createMediaAssetGc(new AccountDomainStore(f.pool), f.objects, [], true);
    const output = (
      await f.pool.query<{ id: string; raw_key: string }>(
        'SELECT a.id,a.raw_key FROM mio_canvas_clip_exports e JOIN mio_assets a ON e.output_id=a.id WHERE e.id=$1',
        [jobId],
      )
    ).rows[0]!;
    expect(await gc.inspect(f.owner.userId, output.id)).toBeNull();
    await json(f.api('/api/v1/assets/' + output.id, undefined, owner), 404);
    await f.pool.query(
      "UPDATE mio_canvas_clip_exports SET expires_at=now()-interval '1 second',run_after=now() WHERE id=$1",
      [jobId],
    );
    expect(await json(f.api(canvas + path + '/' + jobId, undefined, owner), 410)).toMatchObject({
      error: { code: 'CLIP_EXPORT_EXPIRED', requestId: expect.any(String) },
    });
    await expect
      .poll(
        async () =>
          (await f.pool.query('SELECT 1 FROM mio_asset_holders WHERE holder_id=$1', [jobId]))
            .rowCount,
        queries,
      )
      .toBe(0);
    expect(
      (
        await f.pool.query('SELECT state FROM mio_asset_gc_objects WHERE object_key=$1', [
          output.raw_key,
        ])
      ).rows,
    ).toEqual([{ state: 'pending' }]);
    expect(await gc.collect(f.owner.userId, AbortSignal.timeout(5000))).toEqual({
      done: true,
      remaining: 0,
    });
    expect(f.stored.has(output.raw_key)).toBe(false);
    await json(f.api('/api/v1/assets/' + output.id, undefined, owner), 404);
  };
  return { ...p, post, isolated, expire };
}

it('runs a private MP4 job from a saved snapshot and signs only that job, without an editor lease header', async () => {
  const { f, read, canvas, owner, patch, assetId, post, worker, renders, isolated, expire } =
    await fixture();
  const saved = draft([[node('photo', 'image', { assetId }), assetId]], [photo, caption]);
  await patch(0, saved);
  const body = input();
  const [receipt, replay] = await Promise.all([post(mp4, body), post(mp4, body)]);
  const { jobId } = receipt;
  expect(replay.jobId).toBe(jobId);
  const path = mp4 + '/' + jobId;
  expect(await post(mp4, { ...body, baseRevision: 2 }, 409)).toMatchObject({
    error: { code: 'REQUEST_CONFLICT' },
  });
  expect(await post(jypack, { ...body, format: 'jypack' }, 409)).toMatchObject({
    error: { code: 'REQUEST_CONFLICT' },
  });
  await json(f.api(canvas + jypack + '/' + jobId, undefined, owner), 404);
  await json(f.api(canvas + path, undefined, f.other.cookie), 404);
  await json(f.api(canvas + path), 401);
  const { firstCanvasId } = await json(
    f.api('/api/v1/canvas-projects', { requestId: randomUUID(), name: '另一画布' }, owner),
    201,
  );
  await json(f.api('/api/v1/canvases/' + firstCanvasId + path, undefined, owner), 404);
  await expect.poll(renders, queries).toHaveLength(1);
  expect(await read(path)).toEqual({ jobId, status: 'processing' });
  const command = renders()[0]!;
  expect(
    (await f.pool.query('SELECT business_context FROM mio_media_jobs WHERE id=$1', [command.jobId]))
      .rows[0],
  ).toMatchObject({ business_context: { publish: false, clipExportId: jobId } });
  await isolated();
  expect(await read()).toMatchObject({ revision: 1, document: saved });
  await patch(1, document());
  await f.reload();
  await worker.handle(command, () => {});
  await worker.handle(command, () => {});
  await expect.poll(() => read(path), queries).toMatchObject({ jobId, status: 'succeeded' });
  const result = await read(path);
  const key = new URL(result.downloadUrl).pathname.slice(1);
  const file = f.stored.get(key)!;
  expect(file.contentType).toBe('video/mp4');
  const dimensions = execFileSync(
    'ffprobe',
    [
      '-v',
      'error',
      '-select_streams',
      'v:0',
      '-show_entries',
      'stream=width,height',
      '-of',
      'csv=p=0',
      '-',
    ],
    { input: file.bytes, encoding: 'utf8', timeout: 10000 },
  );
  expect(dimensions.trim()).toBe('900,720');
  expect(f.objects.downloadUrl).toHaveBeenCalledWith(key, result.filename, 300);
  expect(await post(mp4, body)).toEqual(result);
  f.objects.head.mockRejectedValueOnce(new Error('unavailable'));
  await json(f.api(canvas + path, undefined, owner), 503);
  await f.pool.query(
    "UPDATE mio_canvas_clip_exports SET expires_at=now()+interval '1 minute' WHERE id=$1",
    [jobId],
  );
  f.objects.downloadUrl.mockImplementationOnce(
    (target) => 'https://cos.invalid/' + target + '?renewed',
  );
  expect((await read(path)).downloadUrl).toBe('https://cos.invalid/' + key + '?renewed');
  const ttl = (f.objects.downloadUrl.mock.lastCall as unknown[])[2];
  expect(ttl).toBeGreaterThan(0);
  expect(ttl).toBeLessThanOrEqual(60);
  expect(renders()).toHaveLength(1);
  const outputs = (
    await f.pool.query(
      `SELECT a.storage_class,d.asset_id FROM mio_media_files m JOIN mio_assets a ON a.id=m.asset_id
      LEFT JOIN mio_asset_derivative_intents d ON d.asset_id=m.asset_id WHERE m.job_id=$1`,
      [command.jobId],
    )
  ).rows;
  expect(outputs.length).toBeGreaterThan(0);
  for (const row of outputs) expect(row).toEqual({ storage_class: 'internal', asset_id: null });
  expect(await read()).toMatchObject({ revision: 2, document: document() });
  await isolated();
  await expire(mp4, jobId);
  expect(
    [...f.stored.keys()].filter((key) => key.startsWith('mio/media/' + command.jobId + '/')),
  ).toEqual([]);
  await post(mp4, body, 410);
  expect(
    (await f.pool.query("SELECT id FROM mio_assets WHERE id=$1 AND state='ready'", [assetId]))
      .rowCount,
  ).toBe(1);
}, 60000);

it('packs editable tracks from referenced originals only and recovers a lost ZIP receipt without a second upload', async () => {
  const { f, post, read, patch, assetId, worker, renders, isolated, expire } = await fixture();
  const bytes = execFileSync(
    'ffmpeg',
    ['-v', 'error', '-f', 'lavfi', '-i', 'anullsrc=r=16000:cl=mono', '-t', '2', '-f', 'wav', '-'],
    { timeout: 10000 },
  );
  const sound = await f.uploadOriginal('sound.wav', 'audio/wav', bytes);
  const unused = await f.material();
  const draftDoc = draft(
    [
      [node('photo', 'image', { assetId }), assetId],
      [node('sound', 'audio', { assetId: sound }), sound],
      [node('unused', 'image', { materialId: unused }), unused],
    ],
    [
      {
        ...photo,
        visualTransform: {
          mode: 'manual',
          center_x: 0.75,
          center_y: 0.25,
          width: 0.5,
          height: 0.5,
        },
      },
      { ...photo, id: 'copy', track: 'V2', start: 0.2 },
      {
        id: 'audio',
        type: 'audio',
        sourceId: 'sound',
        track: 'A1',
        start: 0.1,
        duration: 0.4,
        speed: 2,
        offset: 0.2,
        volume: 0.5,
      },
      { ...caption, text: '字幕可改', style: { color: '#ff0000', fontSize: 48 } },
    ],
  );
  const saved = {
    ...draftDoc,
    records: draftDoc.records.map((item) =>
      item.id === 'cut' && item.type === 'free-canvas-node'
        ? { ...item, props: { ...item.props, label: '示例/剪辑' } }
        : item,
    ),
  };
  await patch(0, saved);
  const body = { ...input(), format: 'jypack' };
  const upload = f.archiveTransport.getMockImplementation()!;
  f.archiveTransport.mockImplementationOnce(async (...args) => {
    await upload(...args);
    throw new Error('reply lost');
  });
  const { jobId } = await post(jypack, body);
  const path = jypack + '/' + jobId;
  expect((await post(jypack, body)).jobId).toBe(jobId);
  const probes = () => f.mediaCommands.filter((cmd) => cmd.operation === 'media.probe');
  await expect.poll(probes, queries).toHaveLength(1);
  expect(probes()[0]!.inputs.map((v) => v.assetId)).toEqual([sound]);
  await isolated();
  await worker.handle(probes()[0]!, () => {});
  await expect
    .poll(() => read(path), { timeout: 16000 })
    .toMatchObject({ jobId, status: 'succeeded' });
  const result = await read(path);
  expect(result.filename).toBe('示例_剪辑_剪映工程包.zip');
  const key = new URL(result.downloadUrl).pathname.slice(1);
  const archive = f.stored.get(key)!;
  expect(archive.contentType).toBe('application/zip');
  expect(f.objects.downloadUrl).toHaveBeenCalledWith(key, result.filename, 300);
  const root = '示例_剪辑_剪映工程包/';
  const outer = openZip(archive.bytes);
  expect(outer.read(root + '字幕.srt').toString()).toContain('字幕可改');
  expect(outer.read(root + '导入说明.txt').toString()).toContain('示例_剪辑.jypack');
  expect(archive.bytes.includes(Buffer.from('分镜清单.csv'))).toBe(false);
  const zip = openZip(outer.read(root + '示例_剪辑.jypack'));
  expect(zip.read('字幕.srt')).toEqual(outer.read(root + '字幕.srt'));
  const serialized = zip.read('draft_content.json').toString();
  expect(serialized).not.toMatch(/https?:\/\//);
  expect(serialized).not.toContain(unused);
  const content = JSON.parse(serialized);
  expect(content.canvas_config).toMatchObject({ width: 900, height: 720, ratio: 'original' });
  expect(content.tracks).toMatchObject([
    { type: 'video', segments: [{ clip: { transform: { x: 0.5, y: 0.5 } } }] },
    { type: 'video', segments: [{ target_timerange: { start: 200000 } }] },
    {
      type: 'audio',
      segments: [
        {
          speed: 2,
          volume: 0.5,
          source_timerange: { start: 200000, duration: 800000 },
          target_timerange: { start: 100000, duration: 400000 },
        },
      ],
    },
    { type: 'text', segments: [{ target_timerange: { duration: 800000 } }] },
  ]);
  expect(content.materials.texts[0]).toMatchObject({
    base_content: '字幕可改',
    text_color: '#ff0000',
  });
  expect(content.materials.videos).toHaveLength(1);
  const audioPath = `materials/${sound}.wav`;
  const imagePath = `materials/${assetId}.png`;
  expect(content.materials.audios[0].path).toBe(draftRoot + audioPath);
  expect(content.materials.videos[0].path).toBe(draftRoot + imagePath);
  expect(zip.read(audioPath)).toEqual(bytes);
  expect(zip.read(imagePath).length).toBeGreaterThan(0);
  expect(zip.read(`Timelines/${content.id}/draft_info.json`).toString()).toBe(serialized);
  expect(await post(jypack, body)).toEqual(result);
  expect(f.archiveTransport).toHaveBeenCalledTimes(1);
  expect(renders()).toHaveLength(0);
  expect(await read()).toMatchObject({ revision: 1, document: saved });
  await isolated();
  await expire(jypack, jobId);
  expect(f.stored.has(probes()[0]!.inputs[0]!.key)).toBe(true);
  await post(jypack, body, 410);
}, 60000);

function movieSource() {
  return execFileSync(
    'ffmpeg',
    [
      '-v',
      'error',
      '-f',
      'lavfi',
      '-i',
      'testsrc2=s=128x72:r=25:d=2',
      '-f',
      'lavfi',
      '-i',
      'sine=frequency=440:sample_rate=48000:duration=2',
      '-t',
      '2',
      '-c:v',
      'libx264',
      '-pix_fmt',
      'yuv420p',
      '-c:a',
      'aac',
      '-movflags',
      'frag_keyframe+empty_moov',
      '-f',
      'mp4',
      '-',
    ],
    { timeout: 10000 },
  );
}

it('matches the decoded picture and audio of the same edit exported to the canvas', async () => {
  const { f, worker, renders, post, write, read, patch, assetId, isolated } = await fixture();
  const movie = await f.uploadOriginal('movie.mp4', 'video/mp4', movieSource());
  const timing = { sourceId: 'movie', offset: 0.1, start: 0, duration: 0.8, speed: 1.5 };
  const saved = draft(
    [
      [node('movie', 'video', { assetId: movie }), movie],
      [node('photo', 'image', { assetId }), assetId],
    ],
    [
      { ...timing, type: 'video', track: 'V1', id: 'picture', hasAudio: false },
      { ...timing, type: 'audio', track: 'A1', id: 'sound', volume: 0.5 },
      {
        ...photo,
        track: 'V2',
        visualTransform: { mode: 'manual', center_x: 0.7, center_y: 0.4, width: 0.4, height: 0.5 },
      },
      caption,
    ],
  );
  await patch(0, saved);
  const { jobId } = await post(mp4, input());
  await expect.poll(renders, queries).toHaveLength(1);
  await worker.handle(renders()[0]!, () => {});
  const path = mp4 + '/' + jobId;
  await expect.poll(() => read(path), queries).toMatchObject({ status: 'succeeded' });
  const key = new URL((await read(path)).downloadUrl).pathname.slice(1);
  await isolated();
  expect(await read()).toMatchObject({ revision: 1, document: saved });
  const { executionId } = await json(
    write('/executions', {
      ...input(),
      expectedOutputVersion: 0,
      operation: 'clip.render',
      parameters: { targetNodeId: 'published' },
    }),
    202,
  );
  await expect.poll(renders, queries).toHaveLength(2);
  const command = renders()[1]!;
  expect(command.parameters).toEqual(renders()[0]!.parameters);
  await worker.handle(command, () => {});
  await expect
    .poll(() => read('/executions/' + executionId), queries)
    .toMatchObject({ status: 'succeeded' });
  const { rows } = await f.pool.query(
    'SELECT a.raw_key FROM mio_assets a JOIN mio_asset_history h ON h.asset_id=a.id',
  );
  expect(rows).toHaveLength(1);
  expect(rows[0].raw_key).not.toBe(key);
  const streams = (target: string) =>
    execFileSync(
      'ffmpeg',
      [
        '-v',
        'error',
        '-i',
        '-',
        '-map',
        '0:v:0',
        '-map',
        '0:a:0',
        '-f',
        'streamhash',
        '-hash',
        'sha256',
        '-',
      ],
      { input: f.stored.get(target)!.bytes, encoding: 'utf8', timeout: 10000 },
    );
  const decoded = streams(key);
  expect(decoded.trim().split('\n')).toHaveLength(2);
  expect(streams(rows[0].raw_key)).toBe(decoded);
}, 60000);

it('keeps the original video and detached sound editable after the saved clip is removed', async () => {
  const { f, post, read, patch, worker, isolated } = await fixture();
  const bytes = movieSource();
  const video = await f.uploadOriginal('source.mp4', 'video/mp4', bytes);
  const segment = { sourceId: 'movie', offset: 0.2, speed: 1.5, start: 0, duration: 0.5 };
  await patch(
    0,
    draft(
      [[node('movie', 'video', { assetId: video }), video]],
      [
        { ...segment, type: 'video', id: 'visual', track: 'V1', hasAudio: false },
        { ...segment, type: 'audio', id: 'detached', track: 'A1', volume: 0.75 },
        caption,
      ],
    ),
  );
  const { jobId } = await post(jypack, { ...input(), format: 'jypack' });
  await patch(1, document());
  const probes = () => f.mediaCommands.filter((command) => command.operation === 'media.probe');
  await expect.poll(probes, queries).toHaveLength(1);
  await worker.handle(probes()[0]!, () => {});
  const path = jypack + '/' + jobId;
  await expect.poll(() => read(path), queries).toMatchObject({ status: 'succeeded' });
  const result = await read(path);
  const archive = f.stored.get(new URL(result.downloadUrl).pathname.slice(1))!;
  const draftPath =
    result.filename.slice(0, -4) + '/' + result.filename.replace('_剪映工程包.zip', '.jypack');
  const zip = openZip(openZip(archive.bytes).read(draftPath));
  const content = JSON.parse(zip.read('draft_content.json').toString());
  const sourcePath = draftRoot + `materials/${video}.mp4`;
  expect(content.materials.videos[0].path).toBe(sourcePath);
  expect(zip.read(`materials/${video}.mp4`)).toEqual(bytes);
  expect(content.materials.audios[0]).toMatchObject({
    type: 'video_original_sound',
    path: sourcePath,
  });
  const timing = {
    speed: 1.5,
    source_timerange: { start: 200000, duration: 750000 },
    target_timerange: { start: 0, duration: 500000 },
  };
  expect(content.tracks).toMatchObject([
    { type: 'video', segments: [{ ...timing, volume: 0 }] },
    { type: 'audio', segments: [{ ...timing, volume: 0.75 }] },
    { type: 'text' },
  ]);
  expect(await read()).toMatchObject({ revision: 2, document: document() });
  await isolated();
}, 60000);

it('retires an unsuccessful ZIP reservation and never retries its PUT or exposes a broken file', async () => {
  const { f, post, read, patch, assetId, isolated } = await fixture();
  await patch(0, draft([[node('photo', 'image', { assetId }), assetId]], [photo]));
  f.archiveTransport.mockRejectedValueOnce(new Error('write failed'));
  const body = { ...input(), format: 'jypack' };
  const { jobId } = await post(jypack, body);
  const path = jypack + '/' + jobId;
  await expect
    .poll(() => read(path), queries)
    .toMatchObject({
      status: 'failed',
      error: { code: 'CLIP_EXPORT_STORAGE_UNAVAILABLE' },
    });
  expect(await post(jypack, body)).not.toHaveProperty('downloadUrl');
  expect(f.archiveTransport).toHaveBeenCalledTimes(1);
  expect(
    (await f.pool.query('SELECT 1 FROM mio_asset_holders WHERE holder_id=$1', [jobId])).rowCount,
  ).toBe(0);
  expect(
    (
      await f.pool.query('SELECT state FROM mio_asset_gc_objects WHERE object_key=$1', [
        f.archiveTransport.mock.calls[0]![0],
      ])
    ).rows,
  ).toEqual([{ state: 'pending' }]);
  await isolated();
}, 30000);

it('validates revisions and access and fails without writing canvas results or history', async () => {
  const { f, post, canvas, patch, read, assetId, isolated, renders, worker } = await fixture();
  await patch(0, draft([], []));
  await json(f.api(canvas + mp4, input(), f.other.cookie), 404);
  for (const [path, extra] of [
    [mp4, {}],
    [jypack, { format: 'jypack' }],
  ] as const) {
    expect(await post(path, { ...input(), ...extra }, 409)).toMatchObject({
      error: { code: 'COMPOSITION_MEDIA_REQUIRED' },
    });
    expect(await post(path, { ...input(0), ...extra }, 409)).toMatchObject({
      error: { code: 'REVISION_CONFLICT' },
    });
    expect(await post(path, { ...input(), ...extra, nodeId: 'absent' }, 404)).toMatchObject({
      error: { code: 'NODE_NOT_FOUND' },
    });
    await post(path, { ...input(), ...extra, url: 'https://example.invalid/injected' }, 400);
  }
  await post(jypack, input(), 400);
  await post(jypack, { ...input(), format: 'directory' }, 400);
  await post(mp4, { ...input(), format: 'jypack' }, 400);
  await patch(1, draft([[node('photo', 'image', { assetId }), randomUUID()]], [photo]));
  expect(await post(jypack, { ...input(2), format: 'jypack' }, 409)).toMatchObject({
    error: { code: 'UPSTREAM_RESULT_CHANGED' },
  });
  await post(mp4, { ...input(2), nodeId: 'photo' }, 400);
  const wav = execFileSync(
    'ffmpeg',
    ['-v', 'error', '-f', 'lavfi', '-i', 'anullsrc=r=16000:cl=mono', '-t', '0.5', '-f', 'wav', '-'],
    { timeout: 10000 },
  );
  const id = await f.uploadOriginal('short.wav', 'audio/wav', wav);
  const saved = draft(
    [[node('audio', 'audio', { assetId: id }), id]],
    [
      {
        id: 'overrun',
        type: 'audio',
        sourceId: 'audio',
        track: 'A1',
        start: 0,
        duration: 1,
        offset: 1,
      },
    ],
  );
  await patch(2, saved);
  const request = input(3);
  const zip = { ...input(3), format: 'jypack' };
  const movie = await post(mp4, request);
  const archive = await post(jypack, zip);
  await expect
    .poll(
      () =>
        f.mediaCommands.filter((cmd) =>
          ['composition.render', 'media.probe'].includes(cmd.operation),
        ),
      queries,
    )
    .toHaveLength(2);
  for (const command of f.mediaCommands.filter((cmd) =>
    ['composition.render', 'media.probe'].includes(cmd.operation),
  ))
    await worker.handle(command, () => {});
  await expect
    .poll(() => read(mp4 + '/' + movie.jobId), queries)
    .toMatchObject({ status: 'failed', error: { code: 'CLIP_RENDER_FAILED' } });
  await expect
    .poll(() => read(jypack + '/' + archive.jobId), queries)
    .toMatchObject({ status: 'failed', error: { code: 'JIANYING_SOURCE_WINDOW_INVALID' } });
  expect(await post(mp4, request)).toMatchObject({ jobId: movie.jobId, status: 'failed' });
  expect(renders()).toHaveLength(1);
  expect(f.archiveTransport).not.toHaveBeenCalled();
  expect(
    (
      await f.pool.query(
        "SELECT 1 FROM mio_asset_holders WHERE holder_type IN ('clip_export_output','canvas_execution')",
      )
    ).rowCount,
  ).toBe(0);
  expect(await read()).toMatchObject({ revision: 3, document: saved });
  await isolated();
}, 60000);

it('configures retention separately from the signing lifetime', () => {
  expect(readClipExportPolicy({})).toEqual({ urlSeconds: 300, retentionSeconds: 86400 });
  expect(
    readClipExportPolicy({
      MIO_CLIP_EXPORT_URL_SECONDS: '180',
      MIO_CLIP_EXPORT_RETENTION_SECONDS: '60',
    }),
  ).toEqual({ urlSeconds: 180, retentionSeconds: 60 });
  expect(() => readClipExportPolicy({ MIO_CLIP_EXPORT_URL_SECONDS: '0' })).toThrow(
    'CLIP_EXPORT_CONFIG',
  );
});
