import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { legacyVideoRouteEntries } from '../../scripts/service/legacy-video-routes.ts';
import { makeAudioRouteFixture } from '../providers/fixtures/onelink-audio-route.ts';
import {
  findFixtureRoute,
  makeChatRouteFixture,
} from '../providers/fixtures/onelink-routes-fixture.ts';
import { providerSqlFixture } from '../providers/fixtures/provider-sql-fixture.ts';

const model = 'gpt-image-2';
const voice = '声音复刻 （测试）';
const seed = 'doubao-seedance-2-0';
const imageOnly = { image: ['image/png'], video: [], audio: [] };

async function fixture() {
  const f = await providerSqlFixture([]);
  await f.service.importRoutes([
    {
      ...makeChatRouteFixture(model, 'openai', {
        source: 'Bearer synthetic-only',
        sourceVersion: randomUUID(),
      }),
      capabilityMetadata: {
        inputModalities: ['text', 'image'],
        allowedInputImageTypes: ['image/webp', 'image/png'],
        maxOutputTokens: 4000,
      },
    },
    { ...findFixtureRoute(model, 'image.generate'), enabled: false },
    ...legacyVideoRouteEntries([seed, 'happyhorse-1.0-t2v']),
    makeAudioRouteFixture(voice, 'audio.clone'),
    makeAudioRouteFixture(voice),
    makeChatRouteFixture('only-text', 'openai'),
    findFixtureRoute('doubao-seedream-4.0', 'image.generate'),
  ]);
  const patch = await f.adminService.exportInputFormats();
  const chat = patch.items.find((i) => i.operation === 'chat')!;
  const image = patch.items.find((i) => i.operation === 'image.generate')!;
  const video = patch.items.find((i) => i.operation === 'video.generate')!;
  const clone = patch.items.find((i) => i.operation === 'audio.clone')!;
  const revisions = () =>
    f.pool
      .query(
        `SELECT actor_id, before_route, after_route FROM mio_provider_model_route_revisions
     WHERE actor_type='admin' AND action='update' ORDER BY operation`,
      )
      .then((result) => result.rows);
  return { ...f, patch, chat, image, video, clone, revisions };
}

it('exports only portable input declarations and previews every item without writes', async () => {
  const { adminService, patch, chat, image, video, clone, revisions } = await fixture();
  expect(patch.schemaVersion).toBe(1);
  expect(patch.items).toHaveLength(4);
  expect(chat).toEqual({
    rawModelId: model,
    operation: 'chat',
    vendor: 'openai',
    driver: 'openai-chat',
    inputFormats: { image: ['image/webp', 'image/png'], video: [], audio: [] },
  });
  expect(image).not.toHaveProperty('source');
  expect(video).not.toHaveProperty('source');
  expect(clone.rawModelId).toBe(voice);
  for (const item of patch.items)
    expect(
      Object.keys(item).every((key) =>
        [
          'rawModelId',
          'operation',
          'vendor',
          'driver',
          'inputFormats',
          'source',
          'sourceVersion',
        ].includes(key),
      ),
    ).toBe(true);
  const { items } = await adminService.previewInputFormats([
    { ...chat, inputFormats: imageOnly },
    image,
    { ...video, rawModelId: 'missing' },
    { ...clone, driver: 'minimax-tts' },
    { ...chat, rawModelId: 'only-text' },
  ]);
  expect(items.map((item) => [item.status, item.declarationVersion])).toEqual([
    ['ready_to_update', 1],
    ['unchanged', 1],
    ['skipped_not_found', null],
    ['skipped_driver_mismatch', 1],
    ['invalid_formats', 1],
  ]);
  expect(items[2]).toMatchObject({ currentFormats: null, nextFormats: video.inputFormats });
  for (const invalid of [
    { ...chat, inputFormats: null },
    { ...image, inputFormats: { ...imageOnly, video: ['video/mp4'] } },
    { ...image, inputFormats: { ...imageOnly, image: ['image/tiff'] } },
    { ...video, inputFormats: imageOnly },
    { ...clone, inputFormats: { ...imageOnly, audio: ['audio/wav'] } },
  ])
    await expect(adminService.previewInputFormats([invalid])).resolves.toMatchObject({
      items: [{ status: 'invalid_formats', declarationVersion: 1 }],
    });
  await expect(
    adminService.previewInputFormats([
      { ...chat, source: 'openai', sourceVersion: 'sha256-' + 'b'.repeat(64) },
      { ...video, vendor: 'kling' },
    ]),
  ).resolves.toMatchObject({
    items: [{ status: 'ready_to_update' }, { status: 'skipped_driver_mismatch' }],
  });
  expect(await revisions()).toEqual([]);
  expect(await adminService.exportInputFormats()).toEqual(patch);
});

it('publishes all four modalities in one audited merge and preserves every unrelated declaration field', async () => {
  const { adminService, principal, chat, image, video, clone, revisions } = await fixture();
  const items = [
    {
      ...chat,
      inputFormats: imageOnly,
      source: 'openai',
      sourceVersion: 'sha256-' + 'a'.repeat(64),
    },
    { ...image, inputFormats: imageOnly },
    {
      ...video,
      inputFormats: { image: ['image/heic'], video: ['video/webm'], audio: ['audio/ogg'] },
    },
    { ...clone, inputFormats: { image: [], video: [], audio: ['audio/mp4'] } },
  ];
  const result = await adminService.publishInputFormats(
    principal,
    items.map((item) => ({ ...item, expectedDeclarationVersion: 1 })),
  );
  expect(result).toMatchObject({ total: 4, inserted: 0, updated: 4, unchanged: 0 });
  const history = await revisions();
  expect(history).toHaveLength(4);
  for (const { actor_id, before_route, after_route } of history) {
    expect(actor_id).toBe(principal.admin.id);
    const expected = items.find((i) => i.operation === before_route.operation)!;
    switch (expected.operation) {
      case 'chat':
        before_route.capabilityMetadata.allowedInputImageTypes = expected.inputFormats.image;
        before_route.source = expected.source;
        before_route.sourceVersion = expected.sourceVersion;
        break;
      case 'image.generate':
        expect(before_route.enabled).toBe(false);
        before_route.paramSpec.allowedInputImageTypes = expected.inputFormats.image;
        break;
      case 'video.generate':
        before_route.paramSpec.parameters.allowedInputMedia = expected.inputFormats;
        break;
      case 'audio.clone':
        before_route.paramSpec.allowedSampleTypes = expected.inputFormats.audio;
        break;
    }
    expect(after_route).toEqual(before_route);
  }
  expect((await adminService.previewInputFormats(items)).items).toEqual(
    items.map(({ rawModelId, operation, inputFormats }) => ({
      currentFormats: inputFormats,
      nextFormats: inputFormats,
      rawModelId,
      operation,
      status: 'unchanged',
      declarationVersion: 2,
    })),
  );
  await expect(
    adminService.publishInputFormats(
      principal,
      items.map((item) => ({ ...item, expectedDeclarationVersion: 2 })),
    ),
  ).resolves.toMatchObject({ updated: 0, unchanged: 4 });
  expect(await revisions()).toHaveLength(4);
  const updated = await adminService.exportInputFormats();
  expect(updated.items).toContainEqual(items[0]);
});

it('rejects the entire batch on a missing, mismatched, stale or invalid target, even after a successful preview', async () => {
  const { adminService, principal, chat, image, revisions, patch } = await fixture();
  const first = { ...chat, inputFormats: imageOnly, expectedDeclarationVersion: 1 };
  const last = { ...image, inputFormats: imageOnly, expectedDeclarationVersion: 1 };
  await expect(adminService.previewInputFormats([first, last])).resolves.toMatchObject({
    items: [{ status: 'ready_to_update' }, { status: 'ready_to_update' }],
  });
  for (const mismatch of [
    { rawModelId: 'missing' },
    { driver: 'kling-images' },
    { vendor: 'vidu' },
    { expectedDeclarationVersion: 2 },
  ]) {
    await expect(
      adminService.publishInputFormats(principal, [first, { ...last, ...mismatch }]),
    ).rejects.toMatchObject({
      status: 409,
      code: 'ROUTE_REVISION_CONFLICT',
    });
  }
  await expect(
    adminService.publishInputFormats(principal, [
      first,
      { ...last, inputFormats: { ...imageOnly, image: ['image/gif'] } },
    ]),
  ).rejects.toMatchObject({
    status: 400,
    code: 'ROUTE_INVALID',
  });
  expect(await revisions()).toEqual([]);
  expect(await adminService.exportInputFormats()).toEqual(patch);
  const results = await Promise.allSettled([
    adminService.publishInputFormats(principal, [first, last]),
    adminService.publishInputFormats(
      principal,
      [last, first].map((item) => ({
        ...item,
        inputFormats: { ...imageOnly, image: ['image/jpeg'] },
      })),
    ),
  ]);
  expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
  expect(results.find((r) => r.status === 'rejected')).toMatchObject({
    reason: { status: 409, code: 'ROUTE_REVISION_CONFLICT' },
  });
  expect(await revisions()).toHaveLength(2);
  const updated = (await adminService.exportInputFormats()).items.filter(
    (i) => i.rawModelId === model,
  );
  expect(updated[0]!.inputFormats).toEqual(updated[1]!.inputFormats);
});

it('fails a non-portable match key rather than dropping it from the export', async () => {
  const { service, adminService } = await providerSqlFixture([]);
  await service.importRoutes([makeAudioRouteFixture(randomUUID(), 'audio.clone')]);
  await expect(adminService.exportInputFormats()).rejects.toMatchObject({
    status: 400,
    code: 'ADMIN_INPUT_INVALID',
  });
});
