import { randomUUID } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { legacyVideoRouteEntries } from '../../scripts/service/legacy-video-routes.ts';
import { providerSqlFixture } from '../providers/fixtures/provider-sql-fixture.ts';
import { makeAudioRouteFixture } from '../providers/fixtures/onelink-audio-route.ts';
import { uploadsFixture } from './uploads-fixture.ts';

const baseTypes = [
  'image/jpeg',
  'image/png',
  'image/webp',
  'video/mp4',
  'video/quicktime',
  'audio/mpeg',
  'audio/wav',
];

it('requires the personal-library session and exposes seven baseline formats without providers', async () => {
  const f = await uploadsFixture();
  const get = () => f.personalCall('/upload-policy');
  expect((await f.personalCall('/upload-policy', undefined, '')).status).toBe(401);
  expect((await f.personalCall('/upload-policy?q=1')).status).toBe(400);
  expect((await f.personalCall('/upload-policy', {})).status).toBe(405);
  const preflight = await f.personalCall('/upload-policy', undefined, '', 'OPTIONS');
  expect(preflight.status).toBe(204);
  expect(preflight.headers.get('access-control-allow-methods')).toContain('GET');
  const response = await get();
  expect(response.headers.get('access-control-allow-origin')).toBe(f.origin);
  const policy = await response.json();
  expect(policy.maxBytes).toBe(20 * 1024 * 1024);
  expect(policy.items.map((item: { contentType: string }) => item.contentType)).toEqual(baseTypes);
  expect(policy.items[0]).toEqual({
    contentType: 'image/jpeg',
    extensions: ['.jpg', '.jpeg'],
    mediaType: 'image',
    previewMode: 'thumbnail',
  });
  for (const [filename, contentType] of [
    ['bad.flac', 'audio/flac'],
    ['bad.wav', 'audio/x-wav'],
    ['bad.wav', 'audio/mpeg'],
    ['bad.svg', 'image/svg+xml'],
    ['bad.mov', 'video/mp4'],
  ]) {
    const response = await f.personalCall('/uploads', {
      files: [{ filename, contentType, size: 8 }],
    });
    expect(response.status).toBe(400);
    expect((await response.json()).error.code).toBe('BODY_INVALID');
  }
});

it('reads the enabled platform union once per request across separate databases and retains existing assets after disable', async () => {
  const providers = await providerSqlFixture();
  const f = await uploadsFixture(providers.service.enabledInputTypes);
  const seed = legacyVideoRouteEntries(['doubao-seedance-2.0'])[0]!;
  const video = {
    ...seed,
    paramSpec: {
      ...seed.paramSpec,
      parameters: {
        ...seed.paramSpec.parameters,
        allowedInputMedia: {
          image: ['image/heic', 'image/tiff', 'image/bmp'],
          video: ['video/x-matroska'],
          audio: ['audio/flac', 'audio/ogg'],
        },
      },
    },
  };
  const voice = makeAudioRouteFixture('voice', 'audio.clone');
  await providers.store.importRoutes([video, voice]);
  const query = vi.spyOn(providers.pool, 'query');
  const policy = await (await f.personalCall('/upload-policy')).json();
  expect(query).toHaveBeenCalledTimes(1);
  expect(policy.items.map((item: { contentType: string }) => item.contentType).sort()).toEqual(
    [
      ...baseTypes,
      'image/bmp',
      'image/heic',
      'image/tiff',
      'video/x-matroska',
      'audio/flac',
      'audio/ogg',
      'audio/mp4',
    ].sort(),
  );
  expect(policy.items).toContainEqual({
    contentType: 'image/heic',
    extensions: ['.heic'],
    mediaType: 'image',
    previewMode: 'placeholder',
  });
  const files = [
    ['clip.MOV', 'video/quicktime', 'video'],
    ['clip.mkv', 'video/x-matroska', 'video'],
    ['music.WaV', 'audio/wav', 'audio'],
    ['music.flac', 'audio/flac', 'audio'],
    ['voice.m4a', 'audio/mp4', 'audio'],
    ['photo.HEIC', 'image/heic', 'image'],
    ['photo.bmp', 'image/bmp', 'image'],
  ].map(([filename, contentType, mediaType]) => ({ filename, contentType, mediaType }));
  const upload = () =>
    f.personalCall('/uploads', {
      files: files.map(({ filename, contentType }) => ({ filename, contentType, size: 8 })),
    });
  const response = await upload();
  expect(response.status).toBe(201);
  expect(query).toHaveBeenCalledTimes(2);
  query.mockRestore();
  const { items } = await response.json();
  const done = [];
  for (const [index, file] of files.entries()) {
    const receipt = items[index];
    f.stage(receipt, Buffer.alloc(8), file.contentType!);
    const completed = await f.personalCall('/uploads/' + receipt.assetId + '/complete', {});
    expect(completed.status).toBe(200);
    const { item } = await completed.json();
    expect(item.mediaType).toBe(file.mediaType);
    done.push(item);
  }
  expect(f.objects.readImage).not.toHaveBeenCalled();
  expect((await f.pool.query('SELECT * FROM mio_asset_derivative_intents')).rowCount).toBe(4);
  await providers.store.importRoutes([
    { ...video, enabled: false },
    { ...voice, enabled: false },
  ]);
  expect((await (await f.personalCall('/upload-policy')).json()).items).toHaveLength(7);
  expect((await upload()).status).toBe(400);
  expect((await (await f.personalCall('/nodes')).json()).items).toHaveLength(files.length);
  const audio = done[3];
  const resolved = await f.call('/api/v1/assets/resolve', { assetIds: [audio.assetId] });
  expect((await resolved.json()).assets).toMatchObject([
    { available: true, contentType: 'audio/flac', originalUrl: expect.any(String) },
  ]);
  const source = { kind: 'item', libraryItemId: audio.libraryItemId };
  expect((await f.call('/api/v1/downloads/resolve', { source })).status).toBe(200);
  expect(
    (
      await f.personalCall('/deletions', {
        requestId: randomUUID(),
        items: [{ ...source, baseRevision: audio.revision }],
      })
    ).status,
  ).toBe(200);
});

it('reports failed provider reads and never signs against a stale policy', async () => {
  const provider = await providerSqlFixture();
  const f = await uploadsFixture(provider.service.enabledInputTypes);
  expect((await f.personalCall('/upload-policy')).status).toBe(200);
  await provider.pool.query('ALTER TABLE mio_provider_model_routes RENAME TO unavailable_routes');
  for (const response of [
    await f.personalCall('/upload-policy'),
    await f.personalCall('/uploads', {
      files: [{ filename: 'file.png', contentType: 'image/png', size: 1 }],
    }),
  ]) {
    expect(response.status).toBe(503);
    expect((await response.json()).error.code).toBe('ASSET_UNAVAILABLE');
  }
  expect(f.objects.uploadUrl).not.toHaveBeenCalled();
});
