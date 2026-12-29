import { createHash, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import sharp from 'sharp';
import { afterAll, beforeAll, expect, it, onTestFinished, vi } from 'vitest';
import { MEDIA_PROFILE, MEDIA_VERSION, mediaObjectPrefix } from '@mio/compute-contracts';
import type { AudioInspectionInput, MediaManifest } from '@mio/compute-contracts';
import type { AssetObjectStore } from '../../src/assets/contracts.ts';
import { StorageAccounting } from '../../src/assets/storage-store.ts';
import { defaultStoragePolicy } from '../../src/assets/storage.ts';
import * as AudioOutbox from '../../src/audio/jobs/asset-outbox.ts';
import * as AudioJobs from '../../src/audio/jobs/service.ts';
import { VoiceError } from '../../src/audio/voices/contracts.ts';
import { submitAudio } from '../../src/integrations/onelink/audio.ts';
import type { ModelTransport } from '../../src/integrations/onelink/models.ts';
import * as ImageRunner from '../../src/generations/image/runner.ts';
import * as Providers from '../../src/providers/service.ts';
import { ShotMediaRunner } from '../../src/drama/shot-media-runner.ts';
import { ShotMediaStore } from '../../src/drama/shot-media.ts';
import { planShotImages } from '../../src/drama/shot-media-plan.ts';
import type { ShotMediaTaskRow } from '../../src/drama/shot-media-contracts.ts';
import { StoryboardStore } from '../../src/drama/storyboard-store.ts';
import { StoryboardEditor } from '../../src/drama/storyboard-editor.ts';
import { resolveVisualStyleSpec } from '../../src/drama/visual-style-catalog.ts';
import { emptyCreationForm, shotDirectorMeta } from '../../src/drama/storyboard-contracts.ts';
import type { ShotFields, ShotRow } from '../../src/drama/storyboard-contracts.ts';
import {
  bindImageSceneFixture,
  findFixtureRoute,
  makeChatRouteFixture,
  makeKlingExpandRoute,
} from '../providers/fixtures/onelink-routes-fixture.ts';
import { makeAudioRouteFixture } from '../providers/fixtures/onelink-audio-route.ts';
import { dramaFixture } from './fixture.ts';
import { migrateCanvasSchema } from '../../src/canvas/schema.ts';
import { document, node } from '../canvas/fixture.ts';
import {
  readCustomProviderPolicy,
  writeCustomProviderPolicy,
} from '../../src/custom-providers/storage/policy.ts';
import { listenLoopback } from '../support/http-server.ts';

let f: Awaited<ReturnType<typeof dramaFixture>>;
const round = ShotMediaRunner.prototype.round;
const createAudioJobService = AudioJobs.createAudioJobService;
let audio: ReturnType<typeof audioFixture>;
beforeAll(async () => {
  // Step the durable runner explicitly to control mutations between acceptance, outbox delivery and settlement.
  vi.spyOn(ShotMediaRunner.prototype, 'round').mockResolvedValue();
  vi.spyOn(AudioOutbox, 'startAudioAssetDelivery').mockReturnValue({ close: async () => {} });
  vi.spyOn(AudioJobs, 'createAudioJobService').mockImplementation((...args) => {
    audio = audioFixture(...args);
    return audio.jobs;
  });
  f = await dramaFixture({ images: true, imports: true, media: true });
}, 45000);
afterAll(async () => f?.close());

function fields(shotNumber: number, overrides: Partial<ShotFields> = {}): ShotFields {
  return {
    ...shotDirectorMeta({}),
    shotNumber,
    description: `画面 ${shotNumber}`,
    framing: '中景',
    cameraMotion: '固定机位',
    angle: '平视拍摄',
    composition: '中心构图',
    lighting: '',
    ambientSound: '',
    durationSeconds: 4,
    dialogues: [],
    imagePrompt: '',
    videoPrompt: '',
    subjectIds: [],
    creationForm: emptyCreationForm,
    ...overrides,
  };
}

async function project(
  owner: string,
  narratorVoiceRef: string | null = null,
  visualStyle = 'PRIVATE_FROZEN_STYLE',
) {
  return f.dramaStore.projects.create(owner, {
    requestId: randomUUID(),
    name: '镜头媒体',
    description: '',
    coverAssetId: null,
    narratorVoiceRef,
    aspectRatio: '16:9',
    creationMode: 'dialogue',
    visualStyle,
    language: 'zh',
    notes: '',
  });
}

async function character(owner: string, projectId: string, voiceRef: string | null = null) {
  return f.dramaStore.subjects.create(owner, projectId, {
    requestId: randomUUID(),
    name: '阿青',
    kind: 'character',
    description: '',
    attributes: {},
    displayPrompt: '蓝衣',
    generationMode: 'single',
    voiceRef,
    materialId: null,
  });
}

async function storyboard(owner: string, projectId: string, shots: ShotFields[]) {
  const episode = await f.dramaStore.episodes.create(owner, projectId, {
    requestId: randomUUID(),
    episodeNumber: 1,
    title: '第一集',
    summary: '',
  });
  const store = new StoryboardStore(f.dramaStore.subjects.db);
  const set = await store.db.write(owner, (client) =>
    store.createVersion(client, owner, episode, null, shots),
  );
  return {
    episode,
    store,
    editor: new StoryboardEditor(store),
    media: new ShotMediaStore(store),
    set,
    shots: await store.listShots(f.pool, set.id),
  };
}

async function task(id: string) {
  return (
    await f.pool.query<Pick<ShotMediaTaskRow, 'state' | 'input' | 'output'>>(
      'SELECT state,input,output FROM mio_drama_tasks WHERE id=$1',
      [id],
    )
  ).rows[0]!;
}

async function providers(owner: string, modelIds: string[]) {
  const service = vi.mocked(Providers.createProviderService).mock.results.at(-1)!
    .value as ReturnType<typeof Providers.createProviderService>;
  const actor = { userId: owner, sessionId: 'shot-media-fixture' };
  await service.save(actor, 0, 'synthetic-shot-media-key');
  const transport: ModelTransport = f.providerTransport;
  vi.mocked(transport).mockResolvedValueOnce(
    Response.json({ data: modelIds.map((id) => ({ id })) }),
  );
  await service.discover(actor);
  return { service, actor };
}

it('uses general negatives on every shot and deduplicates legacy style prefixes', async () => {
  const owner = f.owner.userId;
  const style = resolveVisualStyleSpec('xianxia-3d')!;
  const p = await project(owner, null, style.id);
  const person = await character(owner, p.id);
  const landscape = await f.dramaStore.subjects.create(owner, p.id, {
    requestId: randomUUID(),
    name: '山门',
    kind: 'scene',
    description: '',
    attributes: {},
    displayPrompt: '',
    generationMode: 'single',
    voiceRef: null,
    materialId: null,
  });
  const s = await storyboard(owner, p.id, [
    fields(1, { subjectIds: [landscape.id, person.id], description: '  ' }),
    fields(2, {
      subjectIds: [landscape.id],
      imagePrompt: '  ',
      description: '@[' + landscape.id + ']走来一位旅人',
      lighting: '清晨',
      emotionalTone: '警惕',
    }),
    fields(3, { imagePrompt: style.coreDna.slice(0, 16).toLowerCase() + '，一位旅人' }),
    fields(4, { creationForm: { ...emptyCreationForm, imagePromptOverride: '纸伞下的行人' } }),
  ]);
  const targets = await s.store.db.read(async (client) =>
    planShotImages(
      client,
      p,
      s.shots,
      {
        requestId: randomUUID(),
        baseRevision: s.set.revision,
        modelRef: 'fixture-model',
        parameters: { n: 1 },
        onlyWithoutFinalImage: false,
      },
      await s.store.db.style(client, owner, p.visualStyle),
    ),
  );
  const prompts = targets.map(({ parameters }) => parameters.prompt);
  expect(prompts).toHaveLength(4);
  expect(prompts[0]).not.toContain('分镜画面：');
  expect(prompts[1]).toContain(
    '分镜画面：山门走来一位旅人\n用中景，固定机位，平视拍摄，中心构图。\n光影：清晨\n情绪：警惕',
  );
  expect(prompts[1]).toContain(style.coreDna);
  expect(prompts[2]).not.toContain('画面风格：');
  expect(prompts[3]).not.toContain('固定机位');
  for (const prompt of prompts) {
    expect(prompt.endsWith('负向规避：' + style.negativePrompt)).toBe(true);
    expect(prompt).not.toContain(style.sceneNegativePrompt);
    expect(prompt).not.toContain('<mio_material');
  }
});

it('skips image and video finals in a batch, freezes subject and explicit references without frame slots, and exposes only the saved prompt', async () => {
  const owner = f.owner.userId;
  const p = await project(owner);
  const subject = await character(owner, p.id);
  const png = await sharp({ create: { width: 2, height: 2, channels: 3, background: 'blue' } })
    .png()
    .toBuffer();
  const assets = await Promise.all(
    ['role', 'tail', 'draft', 'replacement'].map((name) =>
      f.uploadOriginal(`${name}.png`, 'image/png', png),
    ),
  );
  const [role, tail, draft, replacement] = assets as [string, string, string, string];
  const original = await f.dramaStore.subjectMedia.add(owner, subject.id, {
    requestId: randomUUID(),
    baseRevision: subject.revision,
    source: 'project_upload',
    assetId: role,
  });
  await f.dramaStore.subjectMedia.primary(owner, subject.id, original.id, original.revision);
  const s = await storyboard(owner, p.id, [
    fields(1, { creationForm: { ...emptyCreationForm, lastFrameAssetId: tail } }),
    fields(2, {
      description: `@[${subject.id}] 走进房间`,
      subjectIds: [subject.id],
      creationForm: {
        ...emptyCreationForm,
        firstFrameAssetId: replacement,
        lastFrameAssetId: tail,
        references: [{ assetId: draft, mediaType: 'image' }],
      },
    }),
    fields(3),
  ]);
  const [first, second, third] = s.shots;
  const select = async (shot: ShotRow, mediaType: 'image' | 'video', assetId: string) => {
    const path = '/api/v1/drama-shots/' + shot.id;
    const added = await f.api(
      path + '/candidates',
      {
        requestId: randomUUID(),
        baseRevision: shot.revision,
        assetId,
        mediaType,
        source: 'library_selected',
      },
      f.owner.cookie,
    );
    expect(added.status, await added.clone().text()).toBe(201);
    const candidate = (await added.json()) as { id: string; revision: number };
    const selected = await f.api(
      path + '/final',
      {
        requestId: randomUUID(),
        baseRevision: candidate.revision,
        mediaType,
        candidateId: candidate.id,
      },
      f.owner.cookie,
      'PUT',
    );
    expect(selected.status, await selected.clone().text()).toBe(200);
    return selected.json() as Promise<{ revision: number }>;
  };
  const final = await select(first!, 'image', role);
  const video = await f.uploadOriginal('已定稿.mp4', 'video/mp4', Buffer.from('video fixture'));
  await select(third!, 'video', video);
  const models = ['doubao-seedream-4.5', 'gpt-image-2'];
  const { service, actor } = await providers(owner, models);
  await service.importRoutes(models.map((id) => findFixtureRoute(id, 'image.generate')));
  const available = (await service.catalog(actor, 'image')).items;
  const modelRef = available.find((item) => item.modelId === models[0])!.modelRef;
  const gpt = available.find((item) => item.modelId === models[1])!.modelRef;
  const response = await f.api(
    `/api/v1/drama-episodes/${s.episode.id}/image-generations`,
    {
      requestId: randomUUID(),
      baseRevision: (await s.store.current(f.pool, s.episode.id))!.revision,
      modelRef,
      parameters: { n: 1 },
      onlyWithoutFinalImage: true,
    },
    f.owner.cookie,
  );
  expect(response.status, await response.clone().text()).toBe(202);
  const admitted = (await response.json()) as { id: string };
  expect((await task(admitted.id)).input.targets).toMatchObject([
    { shotId: second!.id, parameters: { imageAssetIds: [role, draft] } },
  ]);
  const next = await f.dramaStore.subjectMedia.add(owner, subject.id, {
    requestId: randomUUID(),
    baseRevision: original.revision + 1,
    source: 'library_selected',
    assetId: replacement,
  });
  await f.dramaStore.subjectMedia.primary(owner, subject.id, next.id, next.revision);
  await s.editor.patch(owner, first!.id, {
    requestId: randomUUID(),
    baseRevision: final.revision,
    fields: { creationForm: emptyCreationForm },
  });
  const editedDraft = await f.api(
    '/api/v1/drama-shots/' + second!.id,
    { requestId: randomUUID(), baseRevision: second!.revision, description: '修改后的画面' },
    f.owner.cookie,
    'PATCH',
  );
  expect(editedDraft.status, await editedDraft.clone().text()).toBe(200);
  const jpeg = await sharp(png).jpeg().toBuffer();
  f.imageTransport.mockResolvedValueOnce(
    Response.json({ data: [{ b64_json: jpeg.toString('base64') }] }),
  );
  const runner = new ShotMediaRunner(s.media, () => f.images);
  await vi.waitFor(
    async () => {
      await round.call(runner);
      expect((await task(admitted.id)).state).toBe('succeeded');
    },
    { timeout: 7000 },
  );
  const providerBody = JSON.parse(String(f.imageTransport.mock.calls.at(-1)![1]?.body));
  expect(providerBody.prompt).toContain('PRIVATE_FROZEN_STYLE');
  expect(providerBody.prompt).toContain('阿青（参考图1） 走进房间');
  expect(providerBody.prompt).not.toContain('负向规避：');
  expect(providerBody.image).toEqual(
    Array(2).fill('data:image/png;base64,' + png.toString('base64')),
  );
  const frozenJob = (
    await f.pool.query('SELECT command FROM mio_image_jobs WHERE owner_id=$1', [owner])
  ).rows[0]!.command;
  expect(frozenJob.input.operation).toBe('generate');
  expect(frozenJob.input.images.map((item: { assetId: string }) => item.assetId)).toEqual([
    role,
    draft,
  ]);
  expect(
    (
      await f.pool.query('SELECT holder_id FROM mio_asset_holders WHERE holder_id LIKE $1', [
        `%/task/${admitted.id}`,
      ])
    ).rows,
  ).toEqual([]);
  const candidate = (
    await f.pool.query(`SELECT id,display_prompt FROM mio_drama_shot_candidates WHERE shot_id=$1`, [
      second!.id,
    ])
  ).rows[0]!;
  expect(candidate.display_prompt).toBe('');
  const list = async (shotId: string) => {
    const response = await f.api(
      '/api/v1/drama-shots/' + shotId + '/candidates',
      undefined,
      f.owner.cookie,
    );
    expect(response.status).toBe(200);
    return response.json();
  };
  expect(await list(third!.id)).toMatchObject({
    items: [{ mediaType: 'video', source: 'library_selected', generation: null }],
  });
  expect(await list(second!.id)).toMatchObject({
    items: [
      {
        generation: {
          modelRef,
          modelName: models[0],
          ratio: null,
          resolution: '2K',
          references: [
            { assetId: role, role: 'character', name: '阿青' },
            { assetId: draft, role: 'reference_image' },
          ],
        },
      },
    ],
  });
  const result = await f.api(
    `/api/v1/drama-shots/${second!.id}/generation-history`,
    undefined,
    f.owner.cookie,
  );
  expect(result.status).toBe(200);
  const publicHistory = await result.json();
  expect(publicHistory).toMatchObject({ items: [{ displayPrompt: '' }] });
  expect(JSON.stringify(publicHistory)).not.toContain('PRIVATE_FROZEN_STYLE');

  const loaded = await s.store.findShot(f.pool, owner, second!.id);
  expect(loaded).toMatchObject({ revision: second!.revision + 2, description: '修改后的画面' });
  await expect(
    s.media.editImage(owner, loaded.id, {
      requestId: randomUUID(),
      baseRevision: loaded.revision,
      candidateId: candidate.id,
      mode: 'uploaded',
      assetId: await f.asset(owner, 'pending'),
    }),
  ).rejects.toMatchObject({ code: 'ASSET_NOT_FOUND' });
  const edited = await s.media.editImage(owner, loaded.id, {
    requestId: randomUUID(),
    baseRevision: loaded.revision,
    candidateId: candidate.id,
    mode: 'model',
    routeTarget: { kind: 'model', modelRef: gpt },
    instruction: '改用蓝色光线',
    parameters: {},
  });
  await vi.waitFor(
    async () => {
      await round.call(runner);
      expect((await task(edited.id)).state).toBe('succeeded');
    },
    { timeout: 7000 },
  );
  expect(
    (
      await f.pool.query(
        `SELECT display_prompt,producer_kind FROM mio_asset_history WHERE context_id=$1 ORDER BY history_seq`,
        [loaded.id],
      )
    ).rows,
  ).toEqual([
    { display_prompt: '', producer_kind: 'image' },
    { display_prompt: null, producer_kind: 'image' },
  ]);

  expect(await list(second!.id)).toMatchObject({
    items: [{ source: 'generated' }, { source: 'edited', generation: null }],
  });
  const scene = await s.store.findShot(f.pool, owner, first!.id);
  const lost = await s.media.createImages(
    owner,
    { shotId: scene.id },
    {
      requestId: randomUUID(),
      baseRevision: scene.revision,
      modelRef: gpt,
      parameters: { n: 2 },
    },
  );
  const fromProducer = f.images;
  const interrupted = vi.fn<typeof fromProducer.createBusinessImage>(async (...args) => {
    await fromProducer.createBusinessImage(...args);
    throw new Error('lost producer receipt');
  });
  const lookup = vi
    .fn(fromProducer.findImage)
    .mockRejectedValueOnce(new Error('observation interrupted'));
  const afterLoss = new ShotMediaRunner(s.media, () => ({
    createBusinessImage: interrupted,
    findImage: lookup,
    getBusinessImage: fromProducer.getBusinessImage,
  }));
  const posts = f.imageTransport.mock.calls.length;
  const sync = vi.spyOn(s.store, 'syncCandidates');
  f.imageTransport.mockResolvedValueOnce(
    Response.json({
      data: [{ b64_json: png.toString('base64') }, { b64_json: png.toString('base64') }],
    }),
  );
  await round.call(afterLoss);
  expect((await task(lost.id)).output?.[0]).toMatchObject({ status: 'processing', jobId: null });
  await vi.waitFor(
    async () => {
      await round.call(afterLoss);
      expect((await task(lost.id)).state).toBe('succeeded');
    },
    { timeout: 7000 },
  );
  expect(interrupted).toHaveBeenCalledTimes(1);
  expect(f.imageTransport).toHaveBeenCalledTimes(posts + 1);
  const candidates = (
    await f.pool.query<{ id: string; output_index: number }>(
      'SELECT id,output_index FROM mio_drama_shot_candidates WHERE task_id=$1 ORDER BY output_index',
      [lost.id],
    )
  ).rows;
  expect(candidates.map(({ output_index }) => output_index)).toEqual([0, 1]);
  expect((await task(lost.id)).output?.[0]).toMatchObject({
    candidateIds: candidates.map(({ id }) => id),
  });
  expect(sync).toHaveBeenCalledTimes(1);
  sync.mockRestore();
  const { rows: receipts } = await f.pool.query(
    `SELECT o.asset_id,o.output_index,a.created_at FROM mio_image_outputs o
     JOIN mio_assets a ON a.id=o.asset_id
     JOIN mio_drama_shot_candidates c ON c.asset_id=o.asset_id WHERE c.task_id=$1 ORDER BY o.output_index`,
    [lost.id],
  );
  expect(receipts).toHaveLength(2);
  expect(receipts[0].created_at).toEqual(receipts[1].created_at);
  const generated = (await list(scene.id)).items.filter(
    (item: { taskId: string }) => item.taskId === lost.id,
  );
  expect(generated).toHaveLength(2);
  for (const row of receipts)
    expect(generated).toContainEqual(
      expect.objectContaining({
        outputIndex: row.output_index,
        assetId: row.asset_id,
        generation: {
          modelRef: gpt,
          modelName: 'gpt-image-2',
          ratio: null,
          resolution: null,
          completedAt: row.created_at.toISOString(),
          references: [],
        },
      }),
    );
});

function audioFixture(...args: Parameters<typeof createAudioJobService>) {
  const [store, service, objects, media, assets] = args;
  const bytes = Buffer.from('verified audio fixture');
  const storage: AssetObjectStore = {
    ...objects,
    head: async (key) => {
      const item = f.stored.get(key);
      if (item === undefined) throw Object.assign(new Error('missing object'), { statusCode: 404 });
      return { size: item.bytes.length, etag: item.etag, sha256: item.sha256 };
    },
    putAudio: async (key, input, format, sha256) => {
      const etag = randomUUID();
      f.stored.set(key, { bytes: Buffer.from(input), etag, sha256 });
      return { key, sizeBytes: input.length, sha256, etag, contentType: `audio/${format}` };
    },
  };
  const submit = vi.fn<typeof submitAudio>(async (...args) =>
    args[0].providerKind === 'custom' ? submitAudio(...args) : { bytes },
  );
  const inspect = async (input: AudioInspectionInput) => ({
    durationMs: 1500,
    format: 'wav' as const,
    mimeType: 'audio/wav' as const,
    codec: 'pcm_s16le',
    sampleRate: 32000,
    channels: 1 as const,
    sizeBytes: input.sizeBytes,
    sha256: createHash('sha256').update(f.stored.get(input.key)!.bytes).digest('hex'),
  });
  const jobs = createAudioJobService(
    store,
    service,
    storage,
    { inspect, close: media.close },
    assets,
    { submit, pollMs: 5 },
  );
  const deliver = () => store.assetOutbox.deliver(assets.applyAudioAssetEvent.bind(assets));
  return { jobs, service, submit, deliver };
}

it('sends the one-time image prompt, then the saved manual image prompt, then the dedicated prompt after clearing', async () => {
  const ownerSession = await f.register();
  const owner = ownerSession.userId;
  const p = await project(owner, null, 'Quiet   Garden style');
  const prop = (name: string) =>
    f.dramaStore.subjects.create(owner, p.id, {
      requestId: randomUUID(),
      name,
      kind: 'prop',
      description: '',
      attributes: {},
      displayPrompt: name,
      generationMode: 'single',
      voiceRef: null,
      materialId: null,
    });
  const person = await character(owner, p.id);
  const lamp = await prop('宫灯'),
    pin = await prop('发簪'),
    fan = await prop('折扇'),
    letter = await prop('信笺');
  async function upload(color: string, subject?: { id: string; revision: number }) {
    const bytes = await sharp({ create: { width: 3, height: 3, channels: 3, background: color } })
      .png()
      .toBuffer();
    const assetId = await f.uploadOriginal(color + '.png', 'image/png', bytes, ownerSession);
    if (subject) {
      const added = await f.dramaStore.subjectMedia.add(owner, subject.id, {
        requestId: randomUUID(),
        baseRevision: subject.revision,
        source: 'project_upload',
        assetId,
      });
      await f.dramaStore.subjectMedia.primary(owner, subject.id, added.id, added.revision);
    }
    return { assetId, data: 'data:image/png;base64,' + bytes.toString('base64') };
  }
  const portrait = await upload('red', person);
  const lantern = await upload('green', lamp);
  const hairpin = await upload('blue', pin);
  const paper = await upload('yellow', fan);
  const draft = await upload('black');
  const previous = await f.asset(owner);
  const s = await storyboard(owner, p.id, [
    fields(1, { creationForm: { ...emptyCreationForm, lastFrameAssetId: previous } }),
    fields(2, {
      imagePrompt: '专属静帧提示 @[' + lamp.id + ']',
      subjectIds: [person.id, pin.id, lamp.id],
      lighting: '旧光影',
      emotionalTone: '旧情绪',
      creationForm: {
        ...emptyCreationForm,
        firstFrameAssetId: portrait.assetId,
        lastFrameAssetId: hairpin.assetId,
        references: [
          { assetId: draft.assetId, mediaType: 'image', role: '色调' },
          { assetId: lantern.assetId, mediaType: 'image', role: '光源' },
        ],
        imagePromptOverride: '手写图像总词，阿青摇扇',
        videoPromptOverride: '手写视频总词',
      },
    }),
  ]);
  const shotId = s.shots[1]!.id;
  const rawModel = 'doubao-seedream-4.5';
  const { service, actor } = await providers(owner, [rawModel]);
  await service.importRoutes([findFixtureRoute(rawModel, 'image.generate')]);
  const modelRef = (await service.catalog(actor, 'image')).items[0]!.modelRef;
  const path = '/api/v1/drama-shots/' + shotId;
  const runner = new ShotMediaRunner(s.media, () => f.images);
  const output = await sharp({ create: { width: 2, height: 2, channels: 3, background: 'navy' } })
    .jpeg()
    .toBuffer();
  async function submit(override?: string) {
    const shot = await s.store.findShot(f.pool, owner, shotId);
    const response = await f.api(
      path + '/image-generations',
      {
        requestId: randomUUID(),
        baseRevision: shot.revision,
        modelRef,
        parameters: { n: 1 },
        ...(override === undefined ? {} : { promptOverride: override }),
      },
      ownerSession.cookie,
    );
    expect(response.status, await response.clone().text()).toBe(202);
    const { id } = (await response.json()) as { id: string };
    f.imageTransport.mockResolvedValueOnce(
      Response.json({ data: [{ b64_json: output.toString('base64') }] }),
    );
    await vi.waitFor(
      async () => {
        await round.call(runner);
        expect(await task(id)).toMatchObject({
          state: 'succeeded',
          output: [{ status: 'succeeded', errorCode: null }],
        });
      },
      { timeout: 7000 },
    );
    const body = JSON.parse(String(f.imageTransport.mock.calls.at(-1)![1]?.body)) as {
      prompt: string;
      image: string[];
    };
    expect(body).not.toHaveProperty('seed');
    expect(body).not.toHaveProperty('sequential_image_generation');
    return body;
  }
  const excessive = await f.api(
    path + '/image-generations',
    {
      requestId: randomUUID(),
      baseRevision: 1,
      modelRef,
      parameters: { n: 1 },
      promptOverride: '图'.repeat(32001),
    },
    ownerSession.cookie,
  );
  expect(excessive.status).toBe(400);
  expect(await excessive.json()).toMatchObject({
    error: { code: 'BODY_INVALID', message: '图片提示词不能超过 32000 字' },
  });
  const immediate = await submit(
    '本次图像总词 @[' + fan.id + ']与@[' + lamp.id + ']，@[' + letter.id + ']在@[' + fan.id + ']旁',
  );
  expect(immediate.image).toEqual([paper.data, lantern.data, draft.data]);
  expect(immediate.prompt).toContain(
    '本次图像总词 折扇（参考图1）与宫灯（参考图2），信笺在折扇（参考图1）旁',
  );
  expect(immediate.prompt).toContain('参考图3用于色调。');
  expect(immediate.prompt).not.toMatch(
    /手写图像总词|专属静帧提示|阿青|参考图[12]用于|@\[|固定机位|旧光影|旧情绪/u,
  );
  const stored = await submit('   ');
  expect(stored.image).toEqual([draft.data, lantern.data]);
  expect(stored.prompt).toContain('手写图像总词，阿青摇扇');
  expect(stored.prompt).toContain('画面风格：Quiet Garden style');
  expect(stored.prompt).toContain('参考图1用于色调。\n参考图2用于光源。');
  expect(stored.prompt).not.toMatch(/手写视频总词|宫灯|折扇|固定机位|旧光影|旧情绪/u);
  const current = await s.store.findShot(f.pool, owner, shotId);
  const cleared = await f.api(
    path,
    {
      requestId: randomUUID(),
      baseRevision: current.revision,
      creationForm: { ...current.creationForm, imagePromptOverride: null },
    },
    ownerSession.cookie,
    'PATCH',
  );
  expect(cleared.status, await cleared.clone().text()).toBe(200);
  expect(await cleared.json()).toMatchObject({
    creationForm: { imagePromptOverride: null, videoPromptOverride: '手写视频总词' },
  });
  const dedicated = await submit();
  expect(dedicated.image).toEqual([lantern.data, portrait.data, hairpin.data, draft.data]);
  expect(dedicated.prompt).toContain(
    '专属静帧提示 宫灯（参考图1）\n用中景，固定机位，平视拍摄，中心构图。\n光影：旧光影\n情绪：旧情绪',
  );
  expect(dedicated.prompt).toContain(
    '参考图2用于已定稿角色阿青。\n参考图3用于已定稿道具发簪。\n参考图4用于色调。',
  );
  expect(dedicated.prompt).not.toMatch(/手写图像总词|画面 2|参考图1用于|@\[/u);
  const edited = await f.api(
    path,
    {
      requestId: randomUUID(),
      baseRevision: (await s.store.findShot(f.pool, owner, shotId)).revision,
      framing: '近景',
      lighting: '@[' + pin.id + ']反光',
      emotionalTone: '@[' + fan.id + ']落下，迟疑',
    },
    ownerSession.cookie,
    'PATCH',
  );
  expect(edited.status, await edited.clone().text()).toBe(200);
  const updated = await submit();
  expect(updated.image).toEqual([
    lantern.data,
    hairpin.data,
    paper.data,
    portrait.data,
    draft.data,
  ]);
  expect(updated.prompt).toContain(
    '专属静帧提示 宫灯（参考图1）\n用近景，固定机位，平视拍摄，中心构图。\n光影：发簪（参考图2）反光\n情绪：折扇（参考图3）落下，迟疑',
  );
  expect(updated.prompt).toContain('参考图4用于已定稿角色阿青。\n参考图5用于色调。');
  expect(updated.prompt).not.toMatch(/中景|旧光影|旧情绪|参考图[123]用于|@\[/u);
  const legacy = await submit('quiet  garden STYLE，路人在门外');
  expect(legacy.prompt).not.toContain('画面风格：');
});

it.each(['shot', 'episode'])(
  'appends two independent Ark candidates per %s request',
  async (scope) => {
    const { userId, cookie } = f.owner;
    const p = await project(userId);
    const s = await storyboard(userId, p.id, [fields(1)]);
    const shot = s.shots[0]!;
    const modelRef = await f.imageModel(userId, 'doubao-seedream-5.0-lite');
    const endpoint =
      scope === 'shot'
        ? '/api/v1/drama-shots/' + shot.id + '/image-generations'
        : '/api/v1/drama-episodes/' + s.episode.id + '/image-generations';
    const input = {
      requestId: randomUUID(),
      baseRevision: scope === 'shot' ? shot.revision : s.set.revision,
      modelRef,
      parameters: { n: 2 },
    };
    const before = f.imageTransport.mock.calls.length;
    const response = await f.api(endpoint, input, cookie);
    expect(response.status, await response.clone().text()).toBe(202);
    const { id } = await response.json();
    const runner = new ShotMediaRunner(s.media, () => f.images);
    await vi.waitFor(
      async () => {
        await round.call(runner);
        expect(await task(id)).toMatchObject({
          state: 'succeeded',
          output: [{ shotId: shot.id, candidateIds: [expect.any(String), expect.any(String)] }],
        });
      },
      { timeout: 7000 },
    );
    expect((await (await f.api(endpoint, input, cookie)).json()).id).toBe(id);
    expect(f.imageTransport).toHaveBeenCalledTimes(before + 2);
    const { rows } = await f.pool.query(
      'SELECT output_index FROM mio_drama_shot_candidates WHERE task_id=$1 ORDER BY output_index',
      [id],
    );
    expect(rows).toEqual([{ output_index: 0 }, { output_index: 1 }]);
  },
);

it('preflights shot and episode scalars once, replays before lookup and settles batch reference limits per shot', async () => {
  const { userId, cookie } = f.owner;
  const p = await project(userId);
  const assetIds = [await f.asset(), await f.asset()];
  const s = await storyboard(userId, p.id, [
    fields(1, {
      creationForm: {
        ...emptyCreationForm,
        references: assetIds.map((assetId) => ({ assetId, mediaType: 'image' })),
      },
    }),
    fields(2),
  ]);
  const [withRefs, plain] = s.shots;
  const provider = vi.mocked(Providers.createProviderService).mock.results.at(-1)!
    .value as ReturnType<typeof Providers.createProviderService>;
  const snapshot = vi.spyOn(provider, 'snapshotImage');
  onTestFinished(() => {
    snapshot.mockRestore();
  });
  const single = (shot: ShotRow) => '/api/v1/drama-shots/' + shot.id + '/image-generations';
  const episode = '/api/v1/drama-episodes/' + s.episode.id + '/image-generations';
  const reject = async (
    shot: ShotRow | null,
    modelRef: string,
    parameters: object,
    status: number,
  ) => {
    const response = await f.api(
      shot ? single(shot) : episode,
      {
        requestId: randomUUID(),
        baseRevision: shot?.revision ?? s.set.revision,
        modelRef,
        parameters,
      },
      cookie,
    );
    expect(response.status, await response.clone().text()).toBe(status);
    expect(await response.json()).toMatchObject({
      error: { code: status === 400 ? 'IMAGE_INPUT_INVALID' : 'IMAGE_OPERATION_UNSUPPORTED' },
    });
  };
  const foreign = await character(userId, (await project(userId)).id);
  for (const promptOverride of [
    '@[]',
    '@[bad]',
    '@[00000000-0000-1000-8000-000000000000]',
    '@[' + foreign.id + ']',
  ]) {
    const response = await f.api(
      single(plain!),
      {
        requestId: randomUUID(),
        baseRevision: plain!.revision,
        modelRef: 'unresolved',
        promptOverride,
      },
      cookie,
    );
    const missing = promptOverride.includes(foreign.id);
    expect(response.status).toBe(missing ? 404 : 400);
    expect(await response.json()).toMatchObject({
      error: { code: missing ? 'SUBJECT_NOT_FOUND' : 'SHOT_REFERENCE_INVALID' },
    });
  }
  expect(snapshot).not.toHaveBeenCalled();
  const ark = await f.imageModel(userId, 'doubao-seedream-4.5');
  for (const scope of [plain!, null]) {
    await reject(scope, ark, { n: 5 }, 400);
    await reject(scope, ark, { n: 16 }, 400);
    await reject(scope, ark, { size: '3K' }, 400);
  }
  const kling = await f.imageModel(userId, 'image-kling-v3');
  await reject(withRefs!, kling, {}, 409);
  await reject(plain!, kling, { async: false }, 400);
  const gpt = await f.imageModel();
  for (const parameters of [
    { n: 0 },
    { n: 1.5 },
    { n: 11 },
    { aspect_ratio: '4:3' },
    { background: 'transparent', output_format: 'jpeg' },
    { output_compression: 50 },
    { user: 'x'.repeat(257) },
  ])
    await reject(plain!, gpt, parameters, 400);
  expect(
    (await f.pool.query('SELECT id FROM mio_drama_tasks WHERE project_id=$1', [p.id])).rows,
  ).toEqual([]);

  const runner = new ShotMediaRunner(s.media, () => f.images);
  async function submit(endpoint: string, input: object) {
    snapshot.mockClear();
    const accepted = await f.api(endpoint, input, cookie);
    expect(accepted.status, await accepted.clone().text()).toBe(202);
    const job = await accepted.json();
    expect(await (await f.api(endpoint, input, cookie)).json()).toEqual(job);
    expect(snapshot).toHaveBeenCalledExactlyOnceWith({ userId }, gpt);
    return job.id as string;
  }
  const png = await sharp({ create: { width: 2, height: 2, channels: 3, background: 'red' } })
    .png()
    .toBuffer();
  const job = await submit(single(plain!), {
    requestId: randomUUID(),
    baseRevision: plain!.revision,
    modelRef: gpt,
    parameters: { n: 2 },
  });
  f.imageTransport.mockResolvedValueOnce(
    Response.json({
      data: [png, png].map((bytes) => ({ b64_json: bytes.toString('base64') })),
    }),
  );
  await vi.waitFor(
    async () => {
      await round.call(runner);
      expect((await task(job)).state).toBe('succeeded');
    },
    { timeout: 7000 },
  );
  expect(JSON.parse(String(f.imageTransport.mock.calls.at(-1)![1]?.body))).toMatchObject({ n: 2 });

  const route = findFixtureRoute('gpt-image-2', 'image.generate');
  await provider.importRoutes([
    {
      ...route,
      paramSpec: {
        ...route.paramSpec,
        allowExplicitN: false,
        maxReferenceImages: 1,
        allowedSizes: ['1K', '2K'],
        allowedAspectRatios: ['1:1', '16:9'],
        resolutionSizeMap: { '1K': { '1:1': '1024x1024' }, '2K': { '16:9': '2048x1152' } },
      },
      requestDefaults: { ...route.requestDefaults, defaultSize: '1K' },
    },
  ]);
  await reject(withRefs!, gpt, {}, 409);
  await reject(withRefs!, gpt, { n: 2 }, 400);
  const baseRevision = (await s.store.current(f.pool, s.episode.id))!.revision;
  const invalid = await f.api(
    episode,
    {
      requestId: randomUUID(),
      baseRevision,
      modelRef: gpt,
      parameters: { size: '1K', aspect_ratio: '16:9' },
    },
    cookie,
  );
  expect(invalid.status).toBe(400);
  expect(await invalid.json()).toEqual({
    error: {
      code: 'IMAGE_INPUT_INVALID',
      message: '当前图片模型不支持该分辨率与比例组合',
      requestId: invalid.headers.get('x-request-id'),
    },
  });
  const batch = await submit(episode, {
    requestId: randomUUID(),
    baseRevision,
    modelRef: gpt,
    parameters: { n: 1, size: '1K' },
  });
  f.imageTransport.mockResolvedValueOnce(
    Response.json({ data: [{ b64_json: png.toString('base64') }] }),
  );
  await vi.waitFor(
    async () => {
      await round.call(runner);
      const errorMessage = '参考图片数量（2 张）超出当前模型上限（最多 1 张）';
      expect(await f.dramaStore.tasks.get(userId, p.id, batch)).toMatchObject({
        state: 'failed',
        errorCode: 'IMAGE_OPERATION_UNSUPPORTED',
        errorMessage,
        output: [
          {
            shotId: withRefs!.id,
            status: 'failed',
            errorCode: 'IMAGE_OPERATION_UNSUPPORTED',
            errorMessage,
          },
          { shotId: plain!.id, status: 'succeeded', errorMessage: null },
        ],
      });
    },
    { timeout: 7000 },
  );
  expect(JSON.parse(String(f.imageTransport.mock.calls.at(-1)![1]?.body))).toMatchObject({
    size: '1024x1024',
  });
  const next = await s.store.findShot(f.pool, userId, plain!.id);
  const byRatio = await submit(single(next), {
    requestId: randomUUID(),
    baseRevision: next.revision,
    modelRef: gpt,
    parameters: { aspect_ratio: '1:1' },
  });
  f.imageTransport.mockResolvedValueOnce(
    Response.json({ data: [{ b64_json: png.toString('base64') }] }),
  );
  await vi.waitFor(
    async () => {
      await round.call(runner);
      expect((await task(byRatio)).state).toBe('succeeded');
    },
    { timeout: 7000 },
  );
  const body = JSON.parse(String(f.imageTransport.mock.calls.at(-1)![1]?.body));
  expect(body.size).toBe('1024x1024');
  expect(body).not.toHaveProperty('n');
});

it('keeps Omni slots aligned with the actual ordered images without changing the frozen shot prompt', async () => {
  const { userId, cookie } = f.owner;
  const p = await project(userId);
  const person = await character(userId, p.id);
  const images = await Promise.all(
    ['red', 'blue', 'green', 'yellow'].map(async (color) => {
      const bytes = await sharp({ create: { width: 3, height: 3, channels: 3, background: color } })
        .png()
        .toBuffer();
      const assetId = await f.uploadOriginal(color + '.png', 'image/png', bytes);
      return { assetId, image: bytes.toString('base64') };
    }),
  );
  const primary = await f.dramaStore.subjectMedia.add(userId, person.id, {
    requestId: randomUUID(),
    baseRevision: person.revision,
    assetId: images[0]!.assetId,
    source: 'project_upload',
  });
  await f.dramaStore.subjectMedia.primary(userId, person.id, primary.id, primary.revision);
  const s = await storyboard(userId, p.id, [
    fields(1, {
      imagePrompt: '@[' + person.id + ']站在门边',
      subjectIds: [person.id],
      creationForm: {
        ...emptyCreationForm,
        references: images.slice(1).map(({ assetId }) => ({ assetId, mediaType: 'image' })),
      },
    }),
  ]);
  const shot = s.shots[0]!;
  const route = findFixtureRoute('image-kling-v3-omni', 'image.generate');
  const modelRef = await f.imageModel(userId, route.rawModelId);
  const provider = vi.mocked(Providers.createProviderService).mock.results.at(-1)!
    .value as ReturnType<typeof Providers.createProviderService>;
  const request = { requestId: randomUUID(), baseRevision: shot.revision, modelRef };
  const send = () =>
    f.api('/api/v1/drama-shots/' + shot.id + '/image-generations', request, cookie);
  const limited = await send();
  expect(limited.status).toBe(409);
  expect(await limited.json()).toMatchObject({ error: { code: 'IMAGE_OPERATION_UNSUPPORTED' } });
  await provider.importRoutes([
    { ...route, paramSpec: { ...route.paramSpec, maxReferenceImages: 10 } },
  ]);
  const admitted = await send();
  expect(admitted.status, await admitted.clone().text()).toBe(202);
  const { id } = await admitted.json();
  const before = f.imageTransport.mock.calls.length;
  f.imageTransport
    .mockResolvedValueOnce(Response.json({ code: 0, data: { task_id: 'omni_shot' } }))
    .mockResolvedValueOnce(
      Response.json({
        code: 0,
        data: {
          task_id: 'omni_shot',
          task_status: 'success',
          task_result: { images: [{ url: 'https://cdn.kling.example/omni.png' }] },
        },
      }),
    );
  const runner = new ShotMediaRunner(s.media, () => f.images);
  await vi.waitFor(
    async () => {
      await round.call(runner);
      expect((await task(id)).state).toBe('succeeded');
    },
    { timeout: 7000 },
  );
  const [url, options] = f.imageTransport.mock.calls[before]!;
  expect(new URL(String(url)).pathname).toBe(route.submitPath);
  const body = JSON.parse(String(options?.body));
  expect(body.image_list).toEqual(images.map(({ image }) => ({ image })));
  expect(body.prompt).toContain('阿青（<<<image_1>>>）站在门边');
  expect(body.prompt.match(/<<<image_\d+>>>/gu)).toEqual([
    '<<<image_1>>>',
    '<<<image_2>>>',
    '<<<image_3>>>',
    '<<<image_4>>>',
  ]);
  expect((await task(id)).input.targets).toMatchObject([
    {
      parameters: {
        prompt: expect.stringContaining('阿青（参考图1）站在门边'),
        imageAssetIds: images.map(({ assetId }) => assetId),
      },
    },
  ]);
});

it('outpaints and repaints the selected shot candidate through the respective platform scenes', async () => {
  const session = await f.register();
  const owner = session.userId;
  const p = await project(owner);
  const s = await storyboard(owner, p.id, [fields(1), fields(2)]);
  const [shot, next] = s.shots;
  const original = await sharp({
    create: { width: 16, height: 16, channels: 4, background: '#3258ad' },
  })
    .png()
    .toBuffer();
  const mask = await sharp(Buffer.from([10, 20, 30, 0, 40, 50, 60, 255]), {
    raw: { width: 2, height: 1, channels: 4 },
  })
    .png()
    .toBuffer();
  const assetId = await f.uploadOriginal(
    'original.png',
    'image/png',
    original,
    session,
    true,
    true,
  );
  const maskAssetId = await f.uploadOriginal('mask.png', 'image/png', mask, session, true, true);
  const leases = async () =>
    (
      await f.pool.query(
        `SELECT h.asset_id,a.expires_at FROM mio_asset_holders h JOIN mio_assets a ON a.id=h.asset_id
    WHERE h.owner_id=$1 AND h.holder_type='upload_lease' AND h.holder_id='upload' ORDER BY h.asset_id`,
        [owner],
      )
    ).rows;
  const initial = await leases();
  expect(initial.map((row) => row.asset_id)).toEqual([assetId, maskAssetId].sort());
  const maskLease = initial.filter((row) => row.asset_id === maskAssetId);
  const candidate = await s.editor.addCandidate(owner, shot!.id, {
    requestId: randomUUID(),
    baseRevision: shot!.revision,
    assetId,
    mediaType: 'image',
    source: 'library_selected',
  });
  expect(await leases()).toEqual(maskLease);
  const rawModel = 'gpt-image-2';
  const { service, actor } = await providers(owner, [rawModel]);
  const declaration = findFixtureRoute(rawModel, 'image.generate');
  await service.importRoutes([declaration]);
  const model = async () => {
    const item = (await service.catalog(actor, 'image')).items.find(
      ({ modelId }) => modelId === rawModel,
    );
    expect(item).toBeDefined();
    return item!.modelRef;
  };
  const geometry = { left: 8, top: 0, right: 8, bottom: 0 };
  const input = {
    requestId: randomUUID(),
    baseRevision: candidate.revision,
    candidateId: candidate.id,
    mode: 'model',
    instruction: '延伸两侧的天空',
    operation: 'outpaint',
    parameters: { geometry },
  };
  const path = `/api/v1/drama-shots/${shot!.id}`;
  const call = (body: unknown) => f.api(path + '/candidate-edits', body, session.cookie);
  for (const [patch, message] of [
    [{ instruction: '  ' }, 'BODY_INVALID'],
    [
      { parameters: { geometry: { ...geometry, left: -1 } } },
      '当前图片模型不支持扩图或扩图边距设置无效',
    ],
    [{ parameters: { geometry: { ...geometry, left: '-1' } } }, 'BODY_INVALID'],
  ] as const) {
    const response = await call({ ...input, ...patch });
    expect(await response.json()).toMatchObject({ error: { code: 'BODY_INVALID', message } });
  }
  for (const invalid of [
    { ...input, modelRef: await model() },
    { ...input, modelRef: null },
    { ...input, parameters: { geometry: { ...geometry, left: -1 } } },
    { ...input, parameters: { geometry, maskAssetId } },
    { ...input, parameters: { geometry, size: '2K' } },
  ]) {
    const rejected = await call(invalid);
    expect(rejected.status).toBe(400);
    expect(await rejected.json()).toMatchObject({ error: { code: 'BODY_INVALID' } });
  }
  const wrongShot = await f.api(
    `/api/v1/drama-shots/${next!.id}/candidate-edits`,
    {
      ...input,
      baseRevision: next!.revision,
    },
    session.cookie,
  );
  expect(wrongShot.status, await wrongShot.clone().text()).toBe(404);
  expect(await wrongShot.json()).toMatchObject({ error: { code: 'CANDIDATE_NOT_FOUND' } });

  const runner = new ShotMediaRunner(s.media, () => f.images);
  const submit = async (payload: unknown) => {
    const response = await call(payload);
    expect(response.status, await response.clone().text()).toBe(202);
    const { id } = (await response.json()) as { id: string };
    return id;
  };
  const complete = async (id: string) => {
    return vi.waitFor(
      async () => {
        await round.call(runner);
        const state = await f.api(
          `/api/v1/drama-projects/${p.id}/tasks/${id}`,
          undefined,
          session.cookie,
        );
        expect(state.status).toBe(200);
        const record = await state.json();
        expect(record, JSON.stringify(record.output)).toMatchObject({ id, state: 'succeeded' });
        return record;
      },
      { timeout: 7000 },
    );
  };
  const calls = f.imageTransport.mock.calls.length;
  const unavailable = await call(input);
  expect(unavailable.status).toBe(409);
  expect(await unavailable.json()).toMatchObject({
    error: { code: 'SCENE_NOT_ENABLED' },
  });
  expect(
    (await f.pool.query('SELECT id FROM mio_drama_tasks WHERE request_id=$1', [input.requestId]))
      .rows,
  ).toEqual([]);
  expect(f.imageTransport).toHaveBeenCalledTimes(calls);
  const sceneKey = 'image.outpaint';
  const route = makeKlingExpandRoute('shot-expand-private');
  await bindImageSceneFixture(f.pool, service, sceneKey, [route]);
  const upstream = 'shot-expand';
  f.imageTransport
    .mockResolvedValueOnce(Response.json({ code: 0, data: { task_id: upstream } }))
    .mockResolvedValueOnce(
      Response.json({
        code: 0,
        data: {
          task_id: upstream,
          task_status: 'succeed',
          task_result: { images: [{ url: 'https://cdn.kling.example/shot.png' }] },
        },
      }),
    );
  try {
    const finished = await complete(await submit(input));
    expect(finished).toMatchObject({ sceneKey, modelRef: null });
    const [url, options] = f.imageTransport.mock.calls[calls]!;
    expect(new URL(String(url)).pathname).toBe(route.submitPath);
    expect(JSON.parse(String(options?.body))).toEqual({
      model_name: route.rawModelId,
      prompt: input.instruction,
      image: original.toString('base64'),
      n: 1,
      left_expansion_ratio: 0.5,
      up_expansion_ratio: 0,
      right_expansion_ratio: 0.5,
      down_expansion_ratio: 0,
    });
    const response = await f.api(path + '/candidates', undefined, session.cookie);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      items: expect.arrayContaining([
        expect.objectContaining({ id: candidate.id, assetId }),
        expect.objectContaining({ id: finished.output[0].candidateIds[0], taskId: finished.id }),
      ]),
    });
  } finally {
    await f.pool.query('DELETE FROM mio_provider_scene_bindings WHERE scene_key=$1', [sceneKey]);
  }

  const maskedEdit = {
    requestId: randomUUID(),
    baseRevision: (await s.store.findShot(f.pool, owner, shot!.id)).revision,
    candidateId: candidate.id,
    mode: 'model',
    instruction: '局部重绘天空',
    parameters: { maskAssetId },
  };
  for (const modelRef of [await model(), null]) {
    const invalid = await call({ ...maskedEdit, modelRef });
    expect(invalid.status).toBe(400);
    expect(await invalid.json()).toMatchObject({ error: { code: 'BODY_INVALID' } });
  }
  const disabled = await call(maskedEdit);
  expect(disabled.status).toBe(409);
  expect(await disabled.json()).toMatchObject({ error: { code: 'SCENE_NOT_ENABLED' } });
  expect(
    (
      await f.pool.query('SELECT id FROM mio_drama_tasks WHERE request_id=$1', [
        maskedEdit.requestId,
      ])
    ).rows,
  ).toEqual([]);
  expect(f.imageTransport).toHaveBeenCalledTimes(calls + 2);
  const hidden = 'shot-inpaint-private';
  await service.importRoutes([{ ...declaration, rawModelId: hidden }]);
  await f.pool.query(
    'UPDATE mio_provider_catalog_models SET user_visible=false WHERE raw_model_id=$1',
    [hidden],
  );
  await f.pool.query(
    "INSERT INTO mio_provider_scene_bindings(scene_key,enabled) VALUES('image.inpaint',true)",
  );
  // The drama fixture replaces the image transports. Keep its protocol stubs and the plugin runtime.
  const create = ImageRunner.createGenerationRunner;
  const inject = vi
    .spyOn(ImageRunner, 'createGenerationRunner')
    .mockImplementation((store, files, objects, providers, stop, decode, transports) =>
      create(store, files, objects, providers, stop, decode, {
        ...transports,
        prompts: f.ctx.mioPromptRuntime,
      }),
    );
  try {
    await f.pool.query(
      "INSERT INTO mio_provider_scene_binding_models(scene_key,priority,raw_model_id) VALUES ('image.inpaint',0,$1)",
      [hidden],
    );
    const noVision = await call(maskedEdit);
    expect(noVision.status).toBe(409);
    expect(await noVision.json()).toMatchObject({
      error: { code: 'SCENE_NOT_ENABLED', message: expect.stringContaining('视觉理解') },
    });
    await bindImageSceneFixture(f.pool, service, 'chat.vision_understand', [
      {
        ...makeChatRouteFixture('shot-inpaint-vision', 'openai'),
        capabilityMetadata: {
          inputModalities: ['text', 'image'],
          allowedInputImageTypes: ['image/jpeg'],
          maxOutputTokens: 1024,
        },
      },
    ]);
    const instruction = '重绘画面左侧天空，衔接云层。';
    f.respond(JSON.stringify({ ambiguous: false, edit_instruction: instruction }));
    const taskId = await submit(maskedEdit);
    const taskPosition = `episode/${s.episode.id}/shot-candidate/${shot!.id}/task/${taskId}`;
    const held = async (type: string, id: string) =>
      (
        await f.pool.query(
          'SELECT asset_id FROM mio_asset_holders WHERE owner_id=$1 AND holder_type=$2 AND holder_id=$3 ORDER BY asset_id',
          [owner, type, id],
        )
      ).rows.map((row) => row.asset_id);
    const temporary = () => held('drama_project:' + p.id, taskPosition);
    expect(await temporary()).toEqual([assetId, maskAssetId].sort());
    expect(await leases()).toEqual(maskLease);
    expect(await submit(maskedEdit)).toBe(taskId);
    expect(
      (
        await f.pool.query(
          "SELECT 1 FROM mio_asset_holders WHERE holder_type='image_input' AND asset_id=$1",
          [maskAssetId],
        )
      ).rows,
    ).toEqual([]);
    const release = Promise.withResolvers<void>();
    const respond = f.imageTransport.getMockImplementation()!;
    f.imageTransport.mockImplementationOnce(async (...args) => {
      await release.promise;
      return respond(...args);
    });
    let jobId: string;
    try {
      await round.call(runner);
      await expect.poll(() => f.imageTransport.mock.calls.length).toBe(calls + 3);
      const jobs = await f.pool.query(
        "SELECT holder_id FROM mio_asset_holders WHERE holder_type='image_input' AND asset_id=$1",
        [maskAssetId],
      );
      expect(jobs.rowCount).toBe(1);
      jobId = jobs.rows[0].holder_id;
      expect(await held('image_input', jobId)).toEqual([assetId, maskAssetId].sort());
      expect(await leases()).toEqual(maskLease);
    } finally {
      release.resolve();
    }
    const sceneResult = await complete(taskId);
    expect(await temporary()).toEqual([]);
    expect(await held('image_input', jobId)).toEqual([]);
    expect(await leases()).toEqual(maskLease);
    expect(sceneResult).toMatchObject({
      sceneKey: 'image.inpaint',
      modelRef: null,
      output: [{ status: 'succeeded', candidateIds: [expect.any(String)] }],
    });
    const sceneForm = f.imageTransport.mock.calls.at(-1)![1]?.body as FormData;
    expect(sceneForm.get('model')).toBe(hidden);
    expect(sceneForm.has('input_fidelity')).toBe(false);
    expect(sceneForm.has('mask')).toBe(false);
    expect(sceneForm.get('prompt')).toBe(instruction);
    expect(Buffer.from(await (sceneForm.get('image') as File).arrayBuffer())).toEqual(original);
    const output = await sharp(
      f.objects.putImage.mock.calls.findLast(([key]) => !key.startsWith('mio/thumbnails/'))![1],
    )
      .raw()
      .toBuffer({ resolveWithObject: true });
    expect(output.info).toMatchObject({ width: 3, height: 2 });
    expect(output.data).toEqual(Buffer.alloc(24, Buffer.from([119, 153, 187, 255])));
    const history = await f.pool.query(
      'SELECT source_snapshot,display_prompt,width,height FROM mio_asset_history WHERE business_task_id=$1',
      [jobId],
    );
    expect(history.rows).toMatchObject([
      {
        source_snapshot: { parameters: { prompt: maskedEdit.instruction } },
        display_prompt: null,
        width: 3,
        height: 2,
      },
    ]);
    expect(JSON.stringify(history.rows)).not.toContain(instruction);
    expect(f.imageTransport).toHaveBeenCalledTimes(calls + 3);

    f.respond(JSON.stringify({ ambiguous: false, edit_instruction: instruction }));
    const failed = await submit({
      ...maskedEdit,
      requestId: randomUUID(),
      baseRevision: (await s.store.findShot(f.pool, owner, shot!.id)).revision,
    });
    const pending = () =>
      held(
        'drama_project:' + p.id,
        `episode/${s.episode.id}/shot-candidate/${shot!.id}/task/${failed}`,
      );
    expect(await leases()).toEqual(maskLease);
    await f.pool.query(
      "UPDATE mio_assets SET created_at=now()-interval '25 hours',expires_at=statement_timestamp() WHERE id=$1",
      [maskAssetId],
    );
    await new StorageAccounting(f.pool, () => defaultStoragePolicy).reconcileOwner(owner);
    expect(await leases()).toEqual([]);
    expect(await pending()).toEqual([assetId, maskAssetId].sort());
    f.imageTransport.mockResolvedValueOnce(
      Response.json({ error: { message: 'invalid' } }, { status: 400 }),
    );
    await vi.waitFor(
      async () => {
        await round.call(runner);
        const res = await f.api(
          `/api/v1/drama-projects/${p.id}/tasks/${failed}`,
          undefined,
          session.cookie,
        );
        expect(await res.json()).toMatchObject({ state: 'failed' });
      },
      { timeout: 7000 },
    );
    expect(await pending()).toEqual([]);
    expect(
      (await f.pool.query('SELECT 1 FROM mio_asset_holders WHERE asset_id=$1', [maskAssetId])).rows,
    ).toEqual([]);
    expect(f.imageTransport).toHaveBeenCalledTimes(calls + 4);
  } finally {
    inject.mockRestore();
    await f.pool.query(
      "DELETE FROM mio_provider_scene_bindings WHERE scene_key IN ('image.inpaint','chat.vision_understand')",
    );
  }
}, 15000);

it('freezes the selected shot and mask for erase and rechecks vision before native admission', async () => {
  const session = f.owner;
  const owner = session.userId;
  const p = await project(owner);
  const s = await storyboard(owner, p.id, [fields(1)]);
  const shot = s.shots[0]!;
  const png = (background: string) =>
    sharp({ create: { width: 16, height: 9, channels: 4, background } })
      .png()
      .toBuffer();
  const assetId = await f.uploadOriginal('source.png', 'image/png', await png('#3258ad'), session);
  const maskAssetId = await f.uploadOriginal(
    'mask.png',
    'image/png',
    await png('#00000000'),
    session,
  );
  const candidate = await s.editor.addCandidate(owner, shot.id, {
    requestId: randomUUID(),
    baseRevision: shot.revision,
    assetId,
    mediaType: 'image',
    source: 'library_selected',
  });
  await f.imageModel(owner);
  const service = vi.mocked(Providers.createProviderService).mock.results.at(-1)!
    .value as ReturnType<typeof Providers.createProviderService>;
  const input = {
    requestId: randomUUID(),
    baseRevision: candidate.revision,
    candidateId: candidate.id,
    mode: 'model',
    operation: 'erase',
    parameters: { maskAssetId },
  };
  const call = (change: object = {}) =>
    f.api(
      `/api/v1/drama-shots/${shot.id}/candidate-edits`,
      { ...input, ...change },
      session.cookie,
    );
  const sends = f.imageTransport.mock.calls.length;
  for (const change of [
    { modelRef: null },
    { instruction: '自己改写' },
    { parameters: {} },
    { parameters: { maskAssetId, n: 1 } },
    { parameters: { maskAssetId: 'bad' } },
  ]) {
    const response = await call(change);
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: { code: 'BODY_INVALID' } });
  }
  await bindImageSceneFixture(f.pool, service, 'image.inpaint', [
    { ...findFixtureRoute('gpt-image-2', 'image.generate'), rawModelId: 'shot-erase-image' },
  ]);
  try {
    const disabled = await call();
    expect(disabled.status).toBe(409);
    expect(await disabled.json()).toMatchObject({
      error: { code: 'SCENE_NOT_ENABLED', message: expect.stringContaining('视觉理解') },
    });
    expect(
      (await f.pool.query('SELECT id FROM mio_drama_tasks WHERE request_id=$1', [input.requestId]))
        .rows,
    ).toEqual([]);
    await bindImageSceneFixture(f.pool, service, 'chat.vision_understand', [
      {
        ...makeChatRouteFixture('shot-erase-vision', 'openai'),
        capabilityMetadata: {
          inputModalities: ['text', 'image'],
          allowedInputImageTypes: ['image/jpeg'],
          maxOutputTokens: 1024,
        },
      },
    ]);
    const response = await call();
    expect(response.status, await response.clone().text()).toBe(202);
    const accepted = await response.json();
    expect(accepted).toMatchObject({ sceneKey: 'image.inpaint', modelRef: null });
    expect(accepted).not.toHaveProperty('input');
    const target = (await task(accepted.id)).input.targets[0]!;
    if (target.kind !== 'image') throw new Error('Expected an image target');
    expect(target).toMatchObject({
      parameters: { operation: 'edit', imageAssetId: assetId, maskAssetId, maskMode: 'erase' },
      history: { displayPrompt: null },
    });
    await f.pool.query(
      "UPDATE mio_provider_scene_bindings SET enabled=false WHERE scene_key='chat.vision_understand'",
    );
    expect(await (await call()).json()).toEqual(accepted);
    await round.call(new ShotMediaRunner(s.media, () => f.images));
    expect(await task(accepted.id)).toMatchObject({
      state: 'failed',
      output: [
        {
          jobId: null,
          errorCode: 'SCENE_NOT_ENABLED',
          errorMessage: expect.stringContaining('视觉理解'),
        },
      ],
    });
    expect(
      (await f.pool.query('SELECT id FROM mio_image_jobs WHERE request_id=$1', [target.requestId]))
        .rows,
    ).toEqual([]);
    expect(f.imageTransport).toHaveBeenCalledTimes(sends);
  } finally {
    await f.pool.query(
      "DELETE FROM mio_provider_scene_bindings WHERE scene_key IN ('image.inpaint','chat.vision_understand')",
    );
  }
});

it('upscales a shot candidate through the native runner with no explicit edit operation', async () => {
  const session = await f.register();
  const owner = session.userId;
  const p = await project(owner);
  const s = await storyboard(owner, p.id, [fields(1)]);
  const [shot] = s.shots;
  const original = await sharp({
    create: { width: 16, height: 9, channels: 4, background: '#3258ad' },
  })
    .png()
    .toBuffer();
  const assetId = await f.uploadOriginal('source.png', 'image/png', original, session);
  const candidate = await s.editor.addCandidate(owner, shot!.id, {
    requestId: randomUUID(),
    baseRevision: shot!.revision,
    assetId,
    mediaType: 'image',
    source: 'library_selected',
  });
  const sceneKey = 'image.smart_upscale';
  const route = {
    ...findFixtureRoute('doubao-seedream-5.0-lite', 'image.generate'),
    rawModelId: 'shot-upscale-private',
  };
  const { service } = await providers(owner, [route.rawModelId]);
  await bindImageSceneFixture(f.pool, service, sceneKey, [route]);
  try {
    const endpoint = `/api/v1/drama-shots/${shot!.id}/candidate-edits`;
    const body = {
      requestId: randomUUID(),
      baseRevision: candidate.revision,
      candidateId: candidate.id,
      mode: 'model',
      operation: 'smart_upscale',
      instruction: '提高分镜清晰度',
      parameters: { size: '4K' },
    };
    for (const modelRef of ['onelink:model:' + randomUUID(), null]) {
      const response = await f.api(endpoint, { ...body, modelRef }, session.cookie);
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({ error: { code: 'BODY_INVALID' } });
    }
    const response = await f.api(endpoint, body, session.cookie);
    expect(response.status, await response.clone().text()).toBe(202);
    const accepted = await response.json();
    const picked = await f.api(
      '/api/v1/drama-shots/' + shot!.id + '/final',
      {
        requestId: randomUUID(),
        baseRevision: candidate.revision,
        mediaType: 'image',
        candidateId: candidate.id,
      },
      session.cookie,
      'PUT',
    );
    expect(picked.status, await picked.clone().text()).toBe(200);
    expect(accepted).toMatchObject({ sceneKey, modelRef: null });
    const runner = new ShotMediaRunner(s.media, () => f.images);
    await vi.waitFor(
      async () => {
        await round.call(runner);
        expect(await task(accepted.id)).toMatchObject({
          state: 'succeeded',
          output: [{ status: 'succeeded', candidateIds: [expect.any(String)] }],
        });
      },
      { timeout: 7000 },
    );
    expect(await s.store.findShot(f.pool, owner, shot!.id)).toMatchObject({
      revision: candidate.revision + 2,
      finalImageCandidateId: candidate.id,
    });
    const [target] = (await task(accepted.id)).input.targets;
    expect(target).toMatchObject({
      parameters: { size: '4K', prompt: body.instruction, imageAssetId: assetId },
    });
    expect(target?.parameters).not.toHaveProperty('operation');
    const [url, options] = f.imageTransport.mock.calls.at(-1)!;
    expect(new URL(String(url)).pathname).toBe(route.submitPath);
    expect(JSON.parse(String(options?.body))).toMatchObject({
      model: route.rawModelId,
      size: '4K',
      image: 'data:image/png;base64,' + original.toString('base64'),
    });
  } finally {
    await f.pool.query('DELETE FROM mio_provider_scene_bindings WHERE scene_key=$1', [sceneKey]);
  }
});

it('appends a frame and a queued trim accepted on the same revision across a draft edit', async () => {
  const session = f.owner;
  const p = await project(session.userId);
  const s = await storyboard(session.userId, p.id, [fields(1)]);
  const shot = s.shots[0]!;
  const path = '/api/v1/drama-shots/' + shot.id;
  const call = async (suffix: string, body?: object, method?: string) => {
    const response = await f.api(path + suffix, body, session.cookie, method);
    expect(response.ok, await response.clone().text()).toBe(true);
    return response.json();
  };
  const assetId = await f.uploadOriginal(
    '原片.mp4',
    'video/mp4',
    Buffer.from('fixture video'),
    session,
  );
  const candidate = await call('/candidates', {
    requestId: randomUUID(),
    baseRevision: shot.revision,
    assetId,
    mediaType: 'video',
    source: 'project_upload',
  });
  const input = { baseRevision: candidate.revision, candidateId: candidate.id };
  const frame = await call('/frames', {
    ...input,
    requestId: randomUUID(),
    target: { position: 'first' },
  });
  const trim = await call('/candidate-edits', {
    ...input,
    requestId: randomUUID(),
    mode: 'trim',
    startSeconds: 0,
    endSeconds: 1,
  });
  await call(
    '',
    { requestId: randomUUID(), baseRevision: candidate.revision, description: '新稿' },
    'PATCH',
  );

  for (const operation of ['frames.extract', 'video.trim'] as const) {
    const command = await vi.waitFor(
      () => {
        const found = f.mediaCommands.find(
          (c) => c.operation === operation && c.inputs[0]?.assetId === assetId,
        );
        expect(found).toBeDefined();
        return found!;
      },
      { timeout: 8000 },
    );
    const { jobId, attemptId, attempt, messageId } = command;
    const prefix = mediaObjectPrefix(jobId, attemptId);
    const store = (name: string, bytes: Buffer) => {
      const sha256 = createHash('sha256').update(bytes).digest('hex');
      const key = prefix + name;
      const etag = 'fixture-' + sha256;
      f.stored.set(key, { bytes, etag, sha256 });
      return { key, sha256, etag, sizeBytes: bytes.length };
    };
    const isFrame = operation === 'frames.extract';
    const name = isFrame ? 'frame-0.jpg' : 'result.mp4';
    const bytes = isFrame
      ? await sharp({ create: { width: 16, height: 16, channels: 3, background: 'blue' } })
          .jpeg()
          .toBuffer()
      : Buffer.from('trim result');
    const manifest: MediaManifest = {
      version: MEDIA_VERSION,
      profile: MEDIA_PROFILE,
      jobId,
      attemptId,
      operation,
      data: {},
      files: [
        {
          ...store(name, bytes),
          name,
          role: isFrame ? 'frame' : 'primary',
          contentType: isFrame ? 'image/jpeg' : 'video/mp4',
        },
      ],
    };
    await f.receiveMedia({
      version: MEDIA_VERSION,
      type: 'media.result',
      messageId: randomUUID(),
      commandId: messageId,
      jobId,
      attemptId,
      attempt,
      state: 'succeeded',
      manifest: store('manifest.json', Buffer.from(JSON.stringify(manifest))),
    });
  }
  await vi.waitFor(
    async () => {
      expect(await call('/candidates')).toMatchObject({
        revision: candidate.revision + 3,
        items: [
          { id: candidate.id },
          { taskId: frame.jobId, mediaType: 'image' },
          { taskId: trim.id, mediaType: 'video' },
        ],
      });
    },
    { timeout: 8000 },
  );
}, 30_000);

it('freezes TTS lines and both voices, preserves one native history per clip, and marks a deleted shot on late delivery', async () => {
  const { userId: owner } = f.other;
  const rawModel = 'drama-tts-fixture';
  const { service, actor } = await providers(owner, [rawModel]);
  await service.importRoutes([makeAudioRouteFixture(rawModel)]);
  const modelRef = (await service.listAudioModels(actor, 'tts'))[0]!.modelRef;
  const voiceRows = (
    await f.pool.query<{ id: string; upstream_id: string }>(
      `INSERT INTO mio_provider_voices(provider_id,source,upstream_id,name,descriptions,seen_seq)
     SELECT p.id,'system',v.id,v.id,'[]',1 FROM mio_provider_configs p
     CROSS JOIN unnest($2::text[]) v(id) WHERE p.owner_id=$1 RETURNING id,upstream_id`,
      [owner, ['character-voice', 'narrator-voice', 'explicit-voice']],
    )
  ).rows;
  const voices = new Map(voiceRows.map(({ id, upstream_id }) => [upstream_id, id]));
  const roleVoice = voices.get('character-voice')!,
    narrator = voices.get('narrator-voice')!,
    explicit = voices.get('explicit-voice')!;
  await f.pool.query(
    `WITH catalog AS (
       INSERT INTO mio_official_voices(upstream_id,name,published)
       VALUES('narrator-voice','旁白',true) RETURNING id
     ) UPDATE mio_provider_voices SET official_voice_id=(SELECT id FROM catalog)
       WHERE id=$1`,
    [narrator],
  );
  const p = await project(owner, narrator);
  const subject = await character(owner, p.id, roleVoice);
  const s = await storyboard(owner, p.id, [
    fields(1, {
      dialogues: [
        {
          speaker: '阿青',
          subjectId: subject.id,
          text: '往前走。',
          speed: 1.25,
          voiceRef: explicit,
        },
        { speaker: '旁白', text: '已经天亮。', speed: 0.85 },
      ],
    }),
    fields(2, { dialogues: [{ speaker: '阿青', text: '再见。' }] }),
  ]);
  const input = {
    requestId: randomUUID(),
    baseRevision: s.set.revision,
    modelRef,
    parameters: { pitch: 0 },
  };
  const { jobs, deliver, submit } = audio;
  const job = await s.media.createAudios(owner, { episodeId: s.episode.id }, input, jobs);
  // No sentence has reached the provider yet. A new batch must fail while every
  // sentence of the accepted batch can still use its frozen voice and receipt.
  await f.pool.query(
    "UPDATE mio_official_voices SET published=false WHERE upstream_id='narrator-voice'",
  );
  await expect(
    s.media.createAudios(
      owner,
      { episodeId: s.episode.id },
      { ...input, requestId: randomUUID() },
      jobs,
    ),
  ).rejects.toMatchObject({ code: 'SHOT_VOICE_MODEL_MISMATCH' });
  expect(submit).not.toHaveBeenCalled();
  await f.dramaStore.subjects.patch(owner, subject.id, {
    baseRevision: subject.revision,
    voiceRef: null,
  });
  const cleared = await f.dramaStore.projects.patch(owner, p.id, {
    baseRevision: p.revision,
    narratorVoiceRef: null,
  });
  expect(
    await s.media.createAudios(owner, { episodeId: s.episode.id }, input, undefined),
  ).toMatchObject({ id: job.id });
  await expect(
    s.media.createAudios(
      owner,
      { episodeId: s.episode.id },
      { ...input, requestId: randomUUID() },
      undefined,
    ),
  ).rejects.toMatchObject({ status: 503, code: 'AUDIO_UNAVAILABLE' });
  try {
    const runner = new ShotMediaRunner(s.media, undefined, () => jobs);
    const firstInput = (await task(job.id)).input.targets[0]!;
    if (firstInput.kind !== 'audio') throw new Error('Missing audio plan');
    await vi.waitFor(async () => {
      await round.call(runner);
      expect(await jobs.findBusinessAudio(actor, firstInput.lines[0]!.requestId)).toMatchObject({
        status: 'ready',
        historyPublished: false,
      });
    });
    expect(await jobs.findBusinessAudio(actor, firstInput.lines[1]!.requestId)).toBeNull();
    expect((await task(job.id)).output).toMatchObject([
      { status: 'processing', lines: [{ status: 'processing' }, { status: 'pending' }] },
      { status: 'pending' },
    ]);
    expect(
      (await f.pool.query('SELECT id FROM mio_drama_shot_audio_clips WHERE project_id=$1', [p.id]))
        .rows,
    ).toEqual([]);
    await vi.waitFor(
      async () => {
        await deliver();
        await round.call(runner);
        expect((await task(job.id)).output?.[0]).toMatchObject({ status: 'succeeded' });
      },
      { timeout: 7000 },
    );
    const lateInput = (await task(job.id)).input.targets[1]!;
    if (lateInput.kind !== 'audio') throw new Error('Missing second audio target');
    await vi.waitFor(async () => {
      await round.call(runner);
      expect(await jobs.findBusinessAudio(actor, lateInput.lines[0]!.requestId)).toMatchObject({
        status: 'ready',
        historyPublished: false,
      });
    });
    const late = s.shots[1]!;
    await s.editor.remove(owner, late.id, late.revision);
    await deliver();
    await round.call(runner);
    expect((await task(job.id)).state).toBe('conflicted');
    expect(
      submit.mock.calls.map(([, , command]) => [
        command.text,
        command.upstreamVoiceId,
        command.parameters?.pitch,
        command.parameters?.speed,
      ]),
    ).toEqual([
      ['往前走。', 'explicit-voice', 0, 1.25],
      ['已经天亮。', 'narrator-voice', 0, 0.85],
      ['再见。', 'character-voice', 0, 1],
    ]);
    const saved = (await s.store.get(owner, s.episode.id)).shots[0]!;
    expect(saved.audioClips).toMatchObject([
      {
        dialogueIndex: 0,
        voiceRef: explicit,
        transcript: '往前走。',
        durationMs: 1500,
        speed: 1.25,
        dialogueSpeed: 1.25,
      },
      {
        dialogueIndex: 1,
        voiceRef: narrator,
        transcript: '已经天亮。',
        durationMs: 1500,
        speed: 0.85,
        dialogueSpeed: 0.85,
      },
    ]);
    await s.media.removeAudio(owner, saved.id, saved.audioClips[0]!.id, saved.revision);
    expect(
      (
        await f.pool.query('SELECT asset_id FROM mio_asset_holders WHERE holder_id=$1', [
          `episode/${s.episode.id}/shot-audio/${saved.id}`,
        ])
      ).rows,
    ).toEqual([{ asset_id: saved.audioClips[1]!.assetId }]);
    expect(
      (
        await f.pool.query(
          `SELECT producer_kind,display_prompt,transcript,source_deleted FROM mio_asset_history WHERE project_id=$1 ORDER BY history_seq`,
          [p.id],
        )
      ).rows,
    ).toEqual([
      {
        producer_kind: 'audio',
        display_prompt: '往前走。',
        transcript: '往前走。',
        source_deleted: false,
      },
      {
        producer_kind: 'audio',
        display_prompt: '已经天亮。',
        transcript: '已经天亮。',
        source_deleted: false,
      },
      {
        producer_kind: 'audio',
        display_prompt: '再见。',
        transcript: '再见。',
        source_deleted: true,
      },
    ]);
    await f.pool.query(
      "UPDATE mio_official_voices SET published=true WHERE upstream_id='narrator-voice'",
    );
    await f.dramaStore.projects.patch(owner, p.id, {
      baseRevision: cleared.revision,
      narratorVoiceRef: narrator,
    });
    const latest = await s.store.findShot(f.pool, owner, saved.id);
    const overridden = await s.media.createAudios(
      owner,
      { shotId: latest.id },
      {
        requestId: randomUUID(),
        baseRevision: latest.revision,
        modelRef,
        parameters: { speed: 1.6 },
      },
      jobs,
    );
    await vi.waitFor(
      async () => {
        await deliver();
        await round.call(runner);
        expect((await task(overridden.id)).state).toBe('succeeded');
      },
      { timeout: 7000 },
    );
    expect(submit.mock.calls.slice(3).map(([, , command]) => command.parameters?.speed)).toEqual([
      1.6, 1.6,
    ]);
    const refreshed = await s.store.findShot(f.pool, owner, saved.id);
    const newer = await s.media.createAudios(
      owner,
      { shotId: saved.id },
      {
        requestId: randomUUID(),
        baseRevision: refreshed.revision,
        modelRef,
        parameters: { speed: 1.8 },
      },
      jobs,
    );
    await vi.waitFor(
      async () => {
        await deliver();
        await round.call(runner);
        expect((await task(newer.id)).state).toBe('succeeded');
      },
      { timeout: 7000 },
    );
    // Put the latest UUID last in lexical order to isolate task chronology from the old random order.
    await f.pool.query(
      `UPDATE mio_drama_shot_audio_clips SET id=CASE WHEN task_id=$1 THEN $3::uuid ELSE $4::uuid END
       WHERE task_id IN($1,$2) AND dialogue_index=0`,
      [
        newer.id,
        overridden.id,
        'ffffffff-ffff-4fff-8fff-fffffffffff0',
        '00000000-0000-4000-8000-000000000001',
      ],
    );
    const response = await f.api(
      `/api/v1/drama-episodes/${s.episode.id}/storyboard`,
      undefined,
      f.other.cookie,
    );
    expect(response.status).toBe(200);
    const board = (await response.json()) as Awaited<ReturnType<StoryboardStore['get']>>;
    const matching = board.shots[0]!.audioClips.filter(({ dialogueIndex }) => dialogueIndex === 0);
    expect(matching).toMatchObject([
      {
        taskId: newer.id,
        voiceRef: explicit,
        transcript: '往前走。',
        dialogueSpeed: 1.25,
        speed: 1.8,
      },
      {
        taskId: overridden.id,
        voiceRef: explicit,
        transcript: '往前走。',
        dialogueSpeed: 1.25,
        speed: 1.6,
      },
    ]);
    const resolved = await f.api(
      '/api/v1/assets/resolve',
      {
        dramaProjectId: p.id,
        assetIds: matching.map(({ assetId }) => assetId),
      },
      f.other.cookie,
    );
    expect(resolved.status).toBe(200);
    expect(await resolved.json()).toMatchObject({
      assets: matching.map(({ assetId }) => ({
        assetId,
        available: true,
        originalUrl: expect.stringContaining(assetId),
      })),
    });
  } finally {
    submit.mockClear();
  }
});

it('submits one custom OpenAI model with references from workbench, canvas, subject and shot', async () => {
  await migrateCanvasSchema(f.database.url);
  await f.reload();
  const actor = f.owner;
  const owner = actor.userId;
  const editor = randomUUID();
  const call = async (path: string, body: object, status = 202, method = 'POST') => {
    const response = await f.api(
      '/api/v1/' + path,
      body,
      actor.cookie,
      method,
      path.startsWith('canvases/') ? { 'X-Canvas-Editor': editor } : {},
    );
    expect(response.status, await response.clone().text()).toBe(status);
    return response.json();
  };
  await writeCustomProviderPolicy(f.pool, {
    enabled: true,
    expectedRevision: 0,
    updatedBy: 'shot-media-test',
  });
  const baseUrl = 'https://relay.example.com/v1';
  const card = await call(
    'providers/custom',
    {
      displayName: 'Image relay',
      baseUrl,
      authMode: 'bearer',
      apiKey: 'fixture-image-key',
      defaultProtocol: 'openai-chat',
    },
    201,
  );
  const rawModelId = 'reference-model';
  const { model } = await call(
    `providers/custom/${card.id}/models`,
    { rawModelId, usage: 'image', driver: 'openai-images', operation: 'image.generate' },
    201,
  );
  const { modelRef } = model;
  const reference = await sharp({
    create: { width: 4, height: 3, channels: 3, background: '#ff4050' },
  })
    .png()
    .toBuffer();
  const assetId = await f.uploadOriginal('reference.png', 'image/png', reference, actor);
  const parameters = { size: '1K', aspect_ratio: '3:2' };
  const workbench = {
    requestId: randomUUID(),
    modelRef,
    parameters: { ...parameters, prompt: '工作台', imageAssetIds: [assetId] },
  };
  const { firstCanvasId } = await call(
    'canvas-projects',
    { requestId: randomUUID(), name: '图' },
    201,
  );
  const canvas = 'canvases/' + firstCanvasId;
  expect(await call(canvas + '/edit-lease', { action: 'acquire', token: editor }, 200)).toEqual({
    granted: true,
  });
  await call(
    canvas,
    {
      requestId: randomUUID(),
      baseRevision: 0,
      document: document([node('draw', 'image', { references: [{ assetId }] })]),
    },
    200,
    'PATCH',
  );
  const draw = {
    requestId: randomUUID(),
    modelRef,
    nodeId: 'draw',
    operation: 'image.generate',
    baseRevision: 1,
    expectedOutputVersion: 0,
    parameters: {
      prompt: '画布',
      imageAssetIds: [assetId],
      size: parameters.size,
      aspectRatio: parameters.aspect_ratio,
    },
  };
  const p = await project(owner);
  const subject = await character(owner, p.id);
  const subjectPath = 'drama-subjects/' + subject.id;
  const { revision } = await call(
    subjectPath + '/references',
    { baseRevision: subject.revision, assetIds: [assetId] },
    200,
    'PUT',
  );
  const portrait = { requestId: randomUUID(), baseRevision: revision, modelRef, parameters };
  const board = await storyboard(owner, p.id, [
    fields(1, {
      imagePrompt: '镜头',
      creationForm: { ...emptyCreationForm, references: [{ assetId, mediaType: 'image' }] },
    }),
  ]);
  const shot = board.shots[0]!;
  const frame = { requestId: randomUUID(), baseRevision: shot.revision, modelRef, parameters };
  const shotPath = `drama-shots/${shot.id}/image-generations`;
  const before = f.imageTransport.mock.calls.length;
  const job = await call('compute/images', workbench);
  const execution = await call(canvas + '/executions', draw);
  const subjectTask = await call(subjectPath + '/generations', portrait);
  const shotTask = await call(shotPath, frame);
  const runner = new ShotMediaRunner(board.media, () => f.images);
  await vi.waitFor(
    async () => {
      await round.call(runner);
      expect(await task(shotTask.id)).toMatchObject({ state: 'succeeded' });
      expect(await task(subjectTask.id)).toMatchObject({ state: 'succeeded' });
      expect(await f.images.getImage(actor, job.jobId)).toMatchObject({ status: 'completed' });
      const result = await f.api(
        `/api/v1/${canvas}/executions/${execution.executionId}`,
        undefined,
        actor.cookie,
      );
      expect(await result.json()).toMatchObject({
        status: 'succeeded',
        operation: 'image.generate',
      });
    },
    { timeout: 8000 },
  );

  expect((await call('compute/images', workbench)).jobId).toBe(job.jobId);
  expect(await call(canvas + '/executions', draw)).toEqual(execution);
  expect(await call(subjectPath + '/generations', portrait)).toEqual(subjectTask);
  expect(await call(shotPath, frame)).toEqual(shotTask);
  const calls = f.imageTransport.mock.calls.slice(before);
  expect(calls).toHaveLength(4);
  for (const [url, options] of calls) {
    expect(String(url)).toBe(baseUrl + '/images/edits');
    expect(options?.method).toBe('POST');
    const form = options?.body as FormData;
    expect(form).toBeInstanceOf(FormData);
    expect(form.get('model')).toBe(rawModelId);
    expect(form.get('size')).toBe('1248x832');
    expect(form.has('mask')).toBe(false);
    expect(Buffer.from(await (form.get('image') as File).arrayBuffer())).toEqual(reference);
  }
  const { rows } = await f.pool.query(
    `SELECT j.id,j.request_id,j.command,j.admitted,h.context_type,h.display_prompt FROM mio_image_jobs j
     JOIN mio_asset_history h ON h.business_task_id=j.id::text
     WHERE j.owner_id=$1 AND j.admitted->>'providerConfigId'=$2 ORDER BY h.context_type`,
    [owner, card.id],
  );
  expect(rows.map(({ context_type, display_prompt }) => [context_type, display_prompt])).toEqual([
    ['canvas', '画布'],
    ['drama_shot', '镜头'],
    ['drama_subject', '蓝衣'],
    ['workbench', null],
  ]);
  for (const { id, request_id, command, admitted, context_type } of rows) {
    expect(command.input).toMatchObject({ operation: 'edit', images: [{ assetId }] });
    expect(admitted).toMatchObject({
      operation: 'image.edit',
      providerKind: 'custom',
      providerConfigId: card.id,
      modelRef,
    });
    if (context_type === 'workbench') continue;
    const replay = await f.images.createBusinessImage(
      actor,
      request_id,
      modelRef,
      {
        ...parameters,
        operation: 'generate',
        prompt: command.input.prompt,
        imageAssetIds: [assetId],
      },
      command.history,
      context_type === 'canvas' ? { signal: new AbortController().signal } : undefined,
    );
    expect(replay).toMatchObject({ jobId: id, status: 'completed' });
  }
  expect(f.imageTransport.mock.calls).toHaveLength(before + 4);
}, 20000);

async function customSpeech(actor: typeof f.owner) {
  const owner = actor.userId;
  const requests: { method: string | undefined; path: string | undefined; body: unknown }[] = [];
  const supplier = createServer((request, response) => {
    void (async () => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      const body = JSON.parse(Buffer.concat(chunks).toString());
      requests.push({ method: request.method, path: request.url, body });
      const result =
        body.text === '这一句失败。'
          ? { base_resp: { status_code: 1001, status_msg: '当前音色不支持所选语言' } }
          : { base_resp: { status_code: 0 }, data: { audio: '494433' } };
      response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(result));
    })();
  });
  const address = await listenLoopback(supplier);
  onTestFinished(async () => {
    supplier.closeAllConnections();
    await new Promise<void>((resolve) => supplier.close(() => resolve()));
  });
  const policy = async (enabled: boolean) => {
    const { revision } = await readCustomProviderPolicy(f.pool);
    expect(
      await writeCustomProviderPolicy(f.pool, {
        enabled,
        allowLoopback: enabled,
        expectedRevision: revision,
        updatedBy: 'drama-tts-fixture',
      }),
    ).not.toBeNull();
  };
  await policy(true);
  const post = async (path: string, body: object, status: number) => {
    const response = await f.api('/api/v1/' + path, body, actor.cookie);
    expect(response.status, await response.clone().text()).toBe(status);
    return response.json();
  };
  async function card(name: string) {
    const provider = await post(
      'providers/custom',
      {
        displayName: name,
        baseUrl: `http://127.0.0.1:${address.port}/${name}/v1`,
        authMode: 'bearer',
        apiKey: 'fixture-tts-key',
        defaultProtocol: 'openai-chat',
      },
      201,
    );
    const { model } = await post(
      `providers/custom/${provider.id}/models`,
      { rawModelId: 'speech', usage: 'voice', driver: 'minimax-tts', operation: 'audio.tts' },
      201,
    );
    const { voiceRef } = await post(
      'providers/custom/voices',
      { modelRef: model.modelRef, upstreamId: 'shared', name: '相同上游音色' },
      201,
    );
    return {
      modelRef: model.modelRef as string,
      voiceRef: voiceRef as string,
      path: `/api/v1/providers/custom/${provider.id}/models/${model.modelKey}`,
    };
  }
  const a = await card('a');
  const b = await card('b');
  const snapshot = vi.spyOn(audio.service, 'snapshotAudio');
  const resolve = vi.spyOn(audio.service, 'resolveAudioVoice');
  onTestFinished(() => {
    snapshot.mockRestore();
    resolve.mockRestore();
  });
  return { owner, post, a, b, requests, policy, snapshot, resolve };
}

it('rejects the final line of a shot and the last shot of an episode before accepting any work', async () => {
  const { owner, post, a, b, requests, snapshot, resolve } = await customSpeech(f.owner);
  const p = await project(owner, a.voiceRef);
  const role = await character(owner, p.id, b.voiceRef);
  await character(owner, (await project(owner)).id, a.voiceRef);
  const s = await storyboard(owner, p.id, [
    fields(5, { dialogues: [{ speaker: '旁白', text: '开场。' }] }),
    fields(27, {
      dialogues: [
        { speaker: '阿青', text: '显式覆盖。', voiceRef: a.voiceRef },
        { speaker: '旁白', text: '过了一会儿。' },
        { speaker: '旧称', subjectId: role.id, text: '最后一句。' },
      ],
    }),
  ]);
  const shot = s.shots[1]!;
  const single = `drama-shots/${shot.id}/audio-generations`;
  const episode = `drama-episodes/${s.episode.id}/audio-generations`;
  for (const [path, baseRevision] of [
    [single, shot.revision],
    [episode, s.set.revision],
  ] as const) {
    const result = await post(
      path,
      { requestId: randomUUID(), baseRevision, modelRef: a.modelRef },
      409,
    );
    expect(result.error).toEqual({
      code: 'SHOT_VOICE_MODEL_MISMATCH',
      message: '镜头 27 中「阿青」的音色无法用于所选配音模型，请更换音色或模型。',
      requestId: expect.any(String),
    });
    expect(snapshot).toHaveBeenCalledExactlyOnceWith({ userId: owner }, a.modelRef, 'tts');
    expect(resolve.mock.calls.map(([, ref]) => ref)).toEqual([a.voiceRef, b.voiceRef]);
    snapshot.mockClear();
    resolve.mockClear();
  }
  const input = { requestId: randomUUID(), baseRevision: shot.revision, modelRef: b.modelRef };
  expect((await post(single, input, 409)).error.message).toContain('镜头 27 中「阿青」');
  expect(
    (await post(episode, { ...input, baseRevision: s.set.revision }, 409)).error.message,
  ).toContain('镜头 5 中「旁白」');
  resolve.mockRejectedValueOnce(new VoiceError(503, 'VOICE_UNAVAILABLE', 'private failure'));
  expect((await post(single, input, 503)).error).toMatchObject({
    code: 'VOICE_UNAVAILABLE',
    message: 'VOICE_UNAVAILABLE',
  });
  const disabled = await f.api(b.path, { enabled: false }, f.owner.cookie, 'PATCH');
  expect(disabled.status).toBe(200);
  expect((await post(single, input, 409)).error.code).toBe('MODEL_DISABLED');
  expect((await post(single, { ...input, modelRef: a.modelRef }, 409)).error).toMatchObject({
    code: 'SHOT_VOICE_MODEL_MISMATCH',
    message: expect.stringContaining('镜头 27 中「阿青」'),
  });
  await f.dramaStore.subjects.patch(owner, role.id, {
    baseRevision: role.revision,
    voiceRef: null,
  });
  snapshot.mockClear();
  expect((await post(single, input, 409)).error.code).toBe('SHOT_VOICE_REQUIRED');
  expect(snapshot).not.toHaveBeenCalled();
  await round.call(new ShotMediaRunner(s.media, undefined, () => audio.jobs));
  const counts = await f.pool.query(
    `SELECT (SELECT count(*)::int FROM mio_drama_requests WHERE owner_id=$1 AND scope LIKE 'shot_audio:%') AS receipts,
      (SELECT count(*)::int FROM mio_drama_tasks WHERE owner_id=$1 AND project_id=$2 AND action='shot_audio') AS tasks,
      (SELECT count(*)::int FROM mio_audio_jobs WHERE owner_id=$1) AS jobs`,
    [owner, p.id],
  );
  expect(counts.rows).toEqual([{ receipts: 0, tasks: 0, jobs: 0 }]);
  expect(requests).toEqual([]);
});

it.each(['before dispatch', 'before settlement'] as const)(
  'rejects stale audio after the dialogue changes %s',
  async (timing) => {
    const session = f.owner;
    const { owner, a, post, requests } = await customSpeech(session);
    const p = await project(owner, a.voiceRef);
    const s = await storyboard(owner, p.id, [
      fields(1, { dialogues: [{ speaker: '旁白', text: '原来的对白。' }] }),
    ]);
    const shot = s.shots[0]!;
    const path = 'drama-shots/' + shot.id;
    const accepted = await post(
      path + '/audio-generations',
      {
        requestId: randomUUID(),
        baseRevision: shot.revision,
        modelRef: a.modelRef,
        parameters: { format: 'wav' },
      },
      202,
    );
    const runner = new ShotMediaRunner(s.media, undefined, () => audio.jobs);
    if (timing === 'before settlement') {
      await round.call(runner);
      await vi.waitFor(() => expect(requests).toHaveLength(1), { timeout: 7000 });
    }
    const edit = await f.api(
      '/api/v1/' + path,
      {
        requestId: randomUUID(),
        baseRevision: shot.revision,
        dialogues: [{ speaker: '旁白', text: '新的对白。' }],
      },
      session.cookie,
      'PATCH',
    );
    expect(edit.status, await edit.clone().text()).toBe(200);
    await vi.waitFor(
      async () => {
        await audio.deliver();
        await round.call(runner);
        const receipt = await f.api(
          '/api/v1/drama-projects/' + p.id + '/tasks/' + accepted.id,
          undefined,
          session.cookie,
        );
        expect(await receipt.json()).toMatchObject({
          state: 'conflicted',
          errorCode: 'REVISION_CONFLICT',
          output: [{ status: 'conflicted', errorCode: 'REVISION_CONFLICT' }],
        });
      },
      { timeout: 7000 },
    );
    expect(requests).toHaveLength(timing === 'before dispatch' ? 0 : 1);
    expect((await s.store.get(owner, s.episode.id)).shots[0]).toMatchObject({
      revision: shot.revision + 1,
      audioClips: [],
    });
  },
);

it('preflights one shared voice once, keeps runtime partial receipts and replays before policy checks', async () => {
  const { owner, post, a, requests, policy, snapshot, resolve } = await customSpeech(f.other);
  const p = await project(owner, a.voiceRef);
  await character(owner, p.id, a.voiceRef);
  const s = await storyboard(owner, p.id, [
    fields(1, {
      dialogues: [
        { speaker: '旁白', text: '第一句。' },
        { speaker: '阿青', text: '第二句。' },
      ],
    }),
    fields(9, {
      dialogues: [
        { speaker: '阿青', text: '这一句成功。' },
        { speaker: '阿青', text: '这一句失败。', voiceRef: a.voiceRef },
      ],
    }),
  ]);
  const runner = new ShotMediaRunner(s.media, undefined, () => audio.jobs);
  const accept = async (shot: (typeof s.shots)[number], state: 'succeeded' | 'failed') => {
    snapshot.mockClear();
    resolve.mockClear();
    const path = `drama-shots/${shot.id}/audio-generations`;
    const body = {
      requestId: randomUUID(),
      baseRevision: shot.revision,
      modelRef: a.modelRef,
      parameters: { format: 'wav' },
    };
    const accepted = await post(path, body, 202);
    expect(snapshot).toHaveBeenCalledExactlyOnceWith({ userId: owner }, a.modelRef, 'tts');
    expect(resolve).toHaveBeenCalledExactlyOnceWith(owner, a.voiceRef, expect.any(Object));
    await vi.waitFor(
      async () => {
        await audio.deliver();
        await round.call(runner);
        expect((await task(accepted.id)).state).toBe(state);
      },
      { timeout: 7000 },
    );
    return { path, body, accepted };
  };
  const ok = await accept(s.shots[0]!, 'succeeded');
  const partial = await accept(s.shots[1]!, 'failed');
  const errorMessage = '当前音色不支持所选语言';
  const failed = await f.dramaStore.tasks.get(owner, p.id, partial.accepted.id);
  expect(failed).toMatchObject({
    state: 'failed',
    errorCode: 'AUDIO_UPSTREAM_REJECTED',
    errorMessage,
  });
  expect(failed.output).toMatchObject([
    {
      status: 'failed',
      errorMessage,
      lines: [
        {
          dialogueIndex: 0,
          status: 'succeeded',
          errorMessage: null,
          clipId: expect.any(String),
          assetId: expect.any(String),
        },
        {
          dialogueIndex: 1,
          status: 'failed',
          clipId: null,
          errorCode: 'AUDIO_UPSTREAM_REJECTED',
          errorMessage,
        },
      ],
    },
  ]);
  const saved = (await s.store.get(owner, s.episode.id)).shots;
  expect(saved[0]!.audioClips).toHaveLength(2);
  expect(saved[1]!.audioClips).toMatchObject([{ transcript: '这一句成功。', dialogueIndex: 0 }]);
  await policy(false);
  snapshot.mockClear();
  expect(await post(ok.path, ok.body, 202)).toEqual(ok.accepted);
  expect((await post(ok.path, { ...ok.body, modelRef: 'changed' }, 409)).error.code).toBe(
    'REQUEST_CONFLICT',
  );
  expect(snapshot).not.toHaveBeenCalled();
  const next = { ...ok.body, requestId: randomUUID(), baseRevision: saved[0]!.revision };
  expect((await post(ok.path, next, 403)).error.code).toBe('CUSTOM_PROVIDER_DISABLED');
  await round.call(runner);
  expect(requests).toMatchObject(
    ['第一句。', '第二句。', '这一句成功。', '这一句失败。'].map((text) => ({
      method: 'POST',
      path: '/a/v1/t2a_v2',
      body: { text, model: 'speech', voice_setting: { voice_id: 'shared' } },
    })),
  );
}, 20000);
