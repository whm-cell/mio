import { spawnSync } from 'node:child_process';
import { expect, it } from 'vitest';
import { legacyVideoRouteEntries } from '../../scripts/service/legacy-video-routes.ts';
import { mediaExtension } from '../../src/assets/contracts.ts';
import { MEDIA_FORMATS } from '../../src/assets/media-formats.ts';
import { makeAudioRouteFixture } from './fixtures/onelink-audio-route.ts';
import { findFixtureRoute, makeChatRouteFixture } from './fixtures/onelink-routes-fixture.ts';
import { providerSqlFixture } from './fixtures/provider-sql-fixture.ts';

it('exposes only the 19 canonical platform media formats with unique extensions', () => {
  expect(MEDIA_FORMATS.map((f) => mediaExtension(f.canonicalMime))).toEqual([
    'jpg',
    'png',
    'webp',
    'gif',
    'tif',
    'bmp',
    'heic',
    'heif',
    'mp4',
    'mov',
    'webm',
    'mkv',
    'avi',
    'mp3',
    'wav',
    'm4a',
    'flac',
    'aac',
    'ogg',
  ]);
  const extensions = MEDIA_FORMATS.flatMap((f) => [...f.extensions]);
  expect(new Set(extensions).size).toBe(21);
  expect(mediaExtension('image/svg+xml')).toBeUndefined();
});

it('rejects incomplete, duplicated, noncanonical and out-of-scope vision or clone lists before publishing', async () => {
  const { store } = await providerSqlFixture();
  const chat = makeChatRouteFixture('vision', 'openai');
  const clone = makeAudioRouteFixture('voice', 'audio.clone');
  for (const list of [
    undefined,
    [],
    ['image/gif'],
    ['image/jpeg', 'image/jpeg'],
    ['image/jpg'],
    ['image/svg+xml'],
  ]) {
    await expect(
      store.importRoutes({
        ...chat,
        capabilityMetadata: { inputModalities: ['text', 'image'], allowedInputImageTypes: list },
      }),
    ).rejects.toThrow('ROUTE_INVALID');
  }
  for (const list of [undefined, [], ['audio/mp3'], ['audio/wav', 'audio/wav'], ['audio/flac']])
    await expect(
      store.importRoutes({ ...clone, paramSpec: { ...clone.paramSpec, allowedSampleTypes: list } }),
    ).rejects.toThrow('ROUTE_INVALID');
  await expect(
    store.importRoutes({ ...chat, capabilityMetadata: { allowedInputImageTypes: [] } }),
  ).rejects.toThrow('ROUTE_INVALID');
  await expect(
    store.importRoutes({ ...makeAudioRouteFixture('tts'), paramSpec: clone.paramSpec }),
  ).rejects.toThrow('ROUTE_INVALID');
});

it('backfills exactly missing route declarations in one audited batch, preserving versions on repeat', async () => {
  const { store, pool, database, config } = await providerSqlFixture();
  const ref = findFixtureRoute('doubao-seedream-4.5', 'image.generate');
  await store.importRoutes([
    {
      ...makeChatRouteFixture('vision', 'openai'),
      capabilityMetadata: {
        inputModalities: ['text', 'image'],
        allowedInputImageTypes: ['image/png'],
      },
    },
    { ...ref, enabled: false },
    findFixtureRoute('gpt-image-2', 'image.generate'),
    {
      ...ref,
      rawModelId: 'text-image',
      paramSpec: {
        ...ref.paramSpec,
        maxReferenceImages: 0,
        allowGenerateReferences: false,
        allowedInputImageTypes: [],
      },
    },
    ...legacyVideoRouteEntries(['doubao-seedance-2.0', 'video-kling-v3']),
    makeAudioRouteFixture('clone', 'audio.clone'),
    {
      ...ref,
      rawModelId: 'restricted',
      paramSpec: { ...ref.paramSpec, allowedInputImageTypes: ['image/png'] },
    },
  ]);
  await pool.query(`UPDATE mio_provider_model_routes SET
    param_spec=(param_spec-'allowedInputImageTypes'-'allowedSampleTypes') #- '{parameters,allowedInputMedia}',
    capability_metadata=capability_metadata-'allowedInputImageTypes' WHERE raw_model_id <> 'restricted'`);
  await pool.query(
    `UPDATE mio_provider_model_routes SET param_spec=jsonb_set(param_spec,'{allowGenerateReferences}','true') WHERE driver='openai-images'`,
  );
  const run = (...args: string[]) => {
    const result = spawnSync(
      process.execPath,
      ['scripts/service/migrate-input-formats.ts', ...args],
      {
        env: {
          PATH: process.env.PATH,
          MIO_PROVIDERS_DATABASE_URL: database.url,
          MIO_PROVIDERS_MASTER_KEY: config.masterKey.toString('base64'),
          MIO_PROVIDERS_MASTER_KEY_ID: config.masterKeyId,
        },
        encoding: 'utf8',
      },
    );
    expect(result.status, result.stderr).toBe(0);
    return JSON.parse(result.stdout);
  };
  expect(run()).toEqual({ apply: false, candidates: 7 });
  expect(run('--apply')).toEqual({ apply: true, candidates: 7 });
  expect(run('--apply')).toEqual({ apply: true, candidates: 0 });
  const rows = (await pool.query('SELECT * FROM mio_provider_model_routes')).rows;
  const byId = (id: string) => rows.find((r) => r.raw_model_id === id);
  const image = ['image/jpeg', 'image/png', 'image/webp'];
  expect(byId('vision').capability_metadata.allowedInputImageTypes).toEqual(image);
  expect(byId(ref.rawModelId)).toMatchObject({
    enabled: false,
    declaration_version: 2,
    param_spec: { allowedInputImageTypes: image },
  });
  expect(byId('gpt-image-2').param_spec).toMatchObject({
    allowedInputImageTypes: image,
    allowGenerateReferences: true,
  });
  expect(byId('text-image').param_spec.allowedInputImageTypes).toEqual([]);
  expect(byId('restricted')).toMatchObject({
    declaration_version: 1,
    param_spec: { allowedInputImageTypes: ['image/png'] },
  });
  expect(byId('doubao-seedance-2.0').param_spec.parameters.allowedInputMedia).toEqual({
    image,
    video: ['video/mp4', 'video/quicktime'],
    audio: ['audio/mpeg', 'audio/wav'],
  });
  expect(byId('video-kling-v3').param_spec.parameters.allowedInputMedia).toEqual({
    image,
    video: [],
    audio: [],
  });
  expect(byId('clone').param_spec.allowedSampleTypes).toEqual([
    'audio/mpeg',
    'audio/wav',
    'audio/mp4',
  ]);
  expect(
    (
      await pool.query(
        "SELECT * FROM mio_provider_model_route_revisions WHERE actor_name='migrate-input-formats' AND before_route IS NOT NULL AND after_route IS NOT NULL",
      )
    ).rows,
  ).toHaveLength(7);
});
