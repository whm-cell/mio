import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { materialFixture, envelope } from './fixture.ts';
import { generationSchemaSQL } from '../../src/generations/schema.ts';
import { VideoGenerationStore } from '../../src/generations/video-store.ts';
import { createVideoGenerationService } from '../../src/generations/video-service.ts';
import { createVideoRunner } from '../../src/generations/video-runner.ts';
import { createVideoGenerationHandler } from '../../src/generations/video-http.ts';
import { decodeVideoCreateRequest } from '../../src/generations/video-contracts.ts';
import { createVideoProtocol } from '../../src/integrations/onelink/video/index.ts';
import type { VideoAdmissionSnapshot, VideoRouteConfig } from '../../src/providers/contracts.ts';
import type { VideoMaterializedOutput } from '../../src/generations/video-execution.ts';

async function fixture() {
  const f = await materialFixture();
  const resources: { video?: () => Promise<void>; execution?: () => Promise<void> } = {};
  onTestFinished(async () => {
    await resources.video?.();
    await resources.execution?.();
    await f.close();
  });
  await f.pool.query(generationSchemaSQL);
  const group = await f.create(),
    upstreamId = f.add(group.upstreamId);
  await f.service.sync(f.actor, group.groupId);
  const material = (await f.service.materials(f.actor, group.groupId, 20)).items[0]!;
  const account = await f.provider.snapshotAccount(f.actor.userId);
  const route: VideoRouteConfig = {
    driver: 'volcengine-ark-videos',
    vendor: 'volcengine',
    submitPath: '/volc/api/v3/contents/generations/tasks',
    queryPathTemplate: '/volc/api/v3/contents/generations/tasks/{task_id}',
    paramSpec: {
      supportedModes: ['full'],
      parameters: {
        ratios: ['16:9'],
        resolutions: ['720p'],
        durations: [4],
        maxPromptCodepoints: 5000,
        maxImages: 3,
        maxVideos: 1,
        maxAudios: 1,
        maxInputs: 4,
        maxSubjects: 0,
        maxSubjectImages: 0,
        generateAudio: false,
        watermark: false,
        offPeak: false,
        audioSettings: [],
        requiresResolution: false,
        referenceAudioRequiresVisual: true,
        referenceDurations: [4],
        materialImages: true,
      },
    },
    requestDefaults: {},
    outputSpec: {},
  };
  const admitted = {
    ...account,
    modelRef: 'onelink:model:material-fixture',
    modelId: 'doubao-seedance-2.0',
    profile: route.driver,
    route,
    capabilitiesVersion: 'material-input-v1',
    defaultVideoWatermark: false,
  } as VideoAdmissionSnapshot;
  vi.spyOn(f.provider, 'snapshotVideo').mockImplementation(async () => admitted);
  vi.spyOn(f.provider, 'videoCapabilities').mockImplementation(async () => ({
    modelRef: admitted.modelRef,
    capabilitiesVersion: admitted.capabilitiesVersion,
    available: true,
    unavailableReason: null,
    modes: [{ mode: 'full', supported: true }],
    cancellation: { supported: false },
  }));
  const store = new VideoGenerationStore(f.pool),
    execution = store.executorStore();
  resources.execution = () => execution.close();
  await execution.startExecutor(() => {});
  const wake = vi.fn();
  const video = createVideoGenerationService(
    store,
    () => f.provider,
    { wake },
    undefined,
    f.service,
  );
  resources.video = () => video.close();
  const request = decodeVideoCreateRequest({
    requestId: randomUUID(),
    modelRef: admitted.modelRef,
    expectedCapabilitiesVersion: admitted.capabilitiesVersion,
    parameters: {
      mode: 'full',
      prompt: 'a synthetic certified image',
      durationSeconds: 4,
      references: [
        { materialId: material.materialId, mediaType: 'image', role: 'reference_image' },
      ],
    },
  });
  const videoTransport = vi.fn<typeof fetch>(async (_url, init) =>
    init?.method === 'POST'
      ? Response.json({ id: 'certified-task' })
      : Response.json({
          status: 'succeeded',
          content: { video_url: 'https://output.fixture/video.mp4' },
        }),
  );
  const output: VideoMaterializedOutput = {
    index: 0,
    assetId: randomUUID(),
    key: 'mio/raw/' + randomUUID() + '/' + randomUUID(),
    etag: 'synthetic-video-etag',
    sha256: 'a'.repeat(64),
    sizeBytes: 3,
    contentType: 'video/mp4',
    width: 32,
    height: 32,
    durationMs: 4000,
    hasAudio: false,
  };
  const run = createVideoRunner(
    execution,
    () => f.provider,
    vi.fn(async () => [output]),
    new AbortController().signal,
    {
      protocol: createVideoProtocol,
      transport: videoTransport,
      materials: async (row, signal) => {
        const expected = row.command.materialInputs!;
        const inputs = await f.service.videoInputs(
          row.owner_id,
          expected,
          {
            providerConfigId: row.snapshot.providerConfigId,
            credentialVersion: row.snapshot.credentialVersion,
            modelId: row.route_snapshot.modelId,
          },
          signal,
          expected,
        );
        return Object.fromEntries(
          inputs.map((input) => [
            'material:' + input.materialId,
            'asset://' + input.upstreamAssetId,
          ]),
        );
      },
    },
  );
  const next = async () => {
    await f.pool.query('UPDATE mio_video_executions SET next_query_at=now()');
    const row = await execution.claim();
    expect(row).toBeDefined();
    return row!;
  };
  const holds = async () =>
    (await f.pool.query('SELECT * FROM mio_material_references ORDER BY position_key')).rows;
  return {
    ...f,
    materialStore: f.store,
    group,
    material,
    upstreamId,
    route,
    admitted,
    store,
    execution,
    video,
    request,
    videoTransport,
    output,
    run,
    next,
    holds,
    create: () => video.create(f.actor, request),
  };
}

describe('certified video material references', () => {
  it.each([
    { materialId: 'asset-00000000000001-abcde' },
    { materialId: randomUUID(), assetId: randomUUID() },
    { materialId: randomUUID(), mediaType: 'video' },
    { materialId: randomUUID(), role: 'first_frame' },
    { materialId: randomUUID(), url: 'asset://asset-00000000000001-abcde' },
  ])('rejects unsafe material syntax before admission: %j', (reference) => {
    expect(() =>
      decodeVideoCreateRequest({
        requestId: randomUUID(),
        modelRef: 'onelink:model:fixture',
        expectedCapabilitiesVersion: 'fixture',
        parameters: { mode: 'full', prompt: 'fixture', references: [reference] },
      }),
    ).toThrow('VIDEO_INPUT_INVALID');
  });
  it('admits only local IDs, freezes duplicate positions, encodes asset:// and registers one durable result', async () => {
    const f = await fixture();
    f.request.parameters.references!.push({ ...f.request.parameters.references![0]! });
    const first = await f.create();
    expect((await f.holds()).map((row) => row.position_key)).toEqual([
      'reference:0',
      'reference:1',
    ]);
    const audit = (await f.holds())[0]!.snapshot;
    expect(audit).toMatchObject({
      materialId: f.material.materialId,
      upstreamAssetId: f.upstreamId,
      groupId: f.group.groupId,
    });
    expect(JSON.stringify(first.job)).not.toContain(f.upstreamId);
    expect(JSON.stringify(first.job)).not.toContain(f.group.upstreamId);
    const readCalls = f.transport.mock.calls.length;
    expect((await f.create()).job.id).toBe(first.job.id);
    expect(f.transport).toHaveBeenCalledTimes(readCalls);
    await f.run(await f.next());
    const posts = f.videoTransport.mock.calls.filter((call) => call[1]?.method === 'POST');
    expect(posts).toHaveLength(1);
    const payload = JSON.parse(String(posts[0]![1]?.body));
    expect(payload.content).toEqual([
      { type: 'text', text: f.request.parameters.prompt },
      { type: 'image_url', image_url: { url: 'asset://' + f.upstreamId }, role: 'reference_image' },
      { type: 'image_url', image_url: { url: 'asset://' + f.upstreamId }, role: 'reference_image' },
    ]);
    expect(
      f.transport.mock.calls.filter(
        (call) => new URL(String(call[0])).searchParams.get('Action') === 'GetAsset',
      ),
    ).toHaveLength(2);
    await f.run(await f.next());
    expect((await f.store.get(f.actor.userId, first.job.id)).state).toBe('completed');
    expect((await f.holds()).every((row) => row.released_at !== null)).toBe(true);
    expect(
      (
        await f.pool.query('SELECT id FROM mio_library_history WHERE asset_id=$1', [
          f.output.assetId,
        ])
      ).rowCount,
    ).toBe(1);
  });

  it.each(['local', 'upstream'] as const)(
    'blocks %s material deletion and confirmed group cascade during an accepted job',
    async (scope) => {
      const f = await fixture();
      await f.create();
      const before = f.transport.mock.calls.length;
      await expect(
        f.service.remove(
          f.actor,
          'material',
          f.material.materialId,
          randomUUID(),
          f.material.revision,
          scope,
        ),
      ).rejects.toMatchObject({ code: 'RESOURCE_IN_USE' });
      await expect(
        f.service.remove(
          f.actor,
          'group',
          f.group.groupId,
          randomUUID(),
          f.group.revision,
          'upstream',
          true,
        ),
      ).rejects.toMatchObject({ code: 'RESOURCE_IN_USE' });
      expect(f.transport).toHaveBeenCalledTimes(before);
      expect((await f.holds()).every((row) => row.released_at === null)).toBe(true);
    },
  );

  it.each([
    'unknown',
    'query-limit',
    'query-auth',
    'query-invalid',
    'upstream-failed',
    'rejected',
  ] as const)(
    'retains or releases references correctly for %s and preserves audit',
    async (kind) => {
      const f = await fixture();
      await f.create();
      const row = await f.next();
      await f.execution.terminal(
        row,
        kind === 'unknown' ? 'unknown' : kind === 'rejected' ? 'rejected' : 'failed',
        kind === 'query-limit'
          ? 'VIDEO_QUERY_LIMIT'
          : kind === 'query-auth'
            ? 'VIDEO_AUTH'
            : kind === 'query-invalid'
              ? 'VIDEO_RESPONSE_INVALID'
              : kind === 'upstream-failed'
                ? 'VIDEO_UPSTREAM_FAILED'
                : 'SYNTHETIC_TEST',
      );
      const rows = await f.holds();
      expect(rows).toHaveLength(1);
      expect(rows[0]!.released_at === null).toBe(kind !== 'rejected' && kind !== 'upstream-failed');
      if (kind === 'rejected')
        await expect(
          f.service.remove(
            f.actor,
            'material',
            f.material.materialId,
            randomUUID(),
            f.material.revision,
            'local',
          ),
        ).resolves.toBeDefined();
    },
  );

  it.each(['disabled', 'model', 'owner', 'processing', '403', '404', 'unknown'] as const)(
    'rejects %s before persisting a task or generating video',
    async (kind) => {
      const f = await fixture();
      if (kind === 'disabled')
        Object.assign(f.route.paramSpec.parameters!, { materialImages: false });
      if (kind === 'model') Object.assign(f.admitted, { modelId: 'another-model' });
      if (kind === 'processing')
        await f.pool.query("UPDATE mio_materials SET state='processing' WHERE id=$1", [
          f.material.materialId,
        ]);
      if (['403', '404', 'unknown'].includes(kind))
        f.override(async (action) =>
          action === 'GetAsset'
            ? kind === 'unknown'
              ? Promise.reject(new Error('synthetic unavailable'))
              : envelope(
                  action,
                  {},
                  Number(kind),
                  kind === '404' ? 'ResourceNotFound' : 'AccessDenied',
                )
            : undefined,
        );
      const code =
        kind === 'disabled' || kind === 'model'
          ? 'VIDEO_INPUT_INVALID'
          : kind === '403'
            ? 'PROVIDER_RESOURCE_FORBIDDEN'
            : kind === '404'
              ? 'UPSTREAM_RESOURCE_NOT_FOUND'
              : kind === 'unknown'
                ? 'UPSTREAM_RESULT_UNKNOWN'
                : 'MATERIAL_NOT_ACTIVE';
      await expect(
        f.video.create(kind === 'owner' ? { userId: randomUUID() } : f.actor, f.request),
      ).rejects.toMatchObject({ code });
      expect((await f.pool.query('SELECT id FROM mio_video_jobs')).rowCount).toBe(0);
      expect(await f.holds()).toHaveLength(0);
      expect(f.videoTransport).not.toHaveBeenCalled();
    },
  );

  it('rejects a changed remote binding before the generation POST and releases the hold', async () => {
    const f = await fixture();
    const first = await f.create();
    await f.pool.query(
      "UPDATE mio_materials SET upstream_asset_id='asset-99999999999999-abcde' WHERE id=$1",
      [f.material.materialId],
    );
    await f.run(await f.next());
    expect((await f.store.get(f.actor.userId, first.job.id)).state).toBe('rejected');
    expect((await f.holds())[0]!.released_at).not.toBeNull();
    expect(f.videoTransport).not.toHaveBeenCalled();
  });

  it('rejects a pending deletion that wins before the reference transaction', async () => {
    const f = await fixture();
    f.override(async (action) => {
      if (action === 'GetAsset')
        await f.materialStore.removeLocal(
          f.actor.userId,
          'material',
          f.material.materialId,
          f.material.revision,
        );
      return undefined;
    });
    await expect(f.create()).rejects.toMatchObject({ code: 'MATERIAL_NOT_ACTIVE' });
    expect((await f.pool.query('SELECT id FROM mio_video_jobs')).rowCount).toBe(0);
    expect(await f.holds()).toHaveLength(0);
  });

  it('allows exactly one winner when new admission races a local material deletion', async () => {
    const f = await fixture();
    const results = await Promise.allSettled([
      f.create(),
      f.service.remove(
        f.actor,
        'material',
        f.material.materialId,
        randomUUID(),
        f.material.revision,
        'local',
      ),
    ]);
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    const jobs = (await f.pool.query('SELECT id FROM mio_video_jobs')).rows;
    if (results[0]!.status === 'fulfilled') {
      expect(jobs).toHaveLength(1);
      expect((await f.holds())[0]!.released_at).toBeNull();
      expect(results[1]).toMatchObject({ status: 'rejected', reason: { code: 'RESOURCE_IN_USE' } });
    } else {
      expect(jobs).toHaveLength(0);
      expect(await f.holds()).toHaveLength(0);
    }
  });

  it('retains an uncertain submitted reference without generating again', async () => {
    const f = await fixture();
    const job = (await f.create()).job;
    f.videoTransport.mockRejectedValueOnce(new Error('lost supplier receipt'));
    await f.run(await f.next());
    expect((await f.store.get(f.actor.userId, job.id)).state).toBe('unknown');
    expect((await f.holds())[0]!.released_at).toBeNull();
    expect((await f.create()).job.id).toBe(job.id);
    expect(f.videoTransport).toHaveBeenCalledTimes(1);
    await expect(
      f.service.remove(
        f.actor,
        'group',
        f.group.groupId,
        randomUUID(),
        f.group.revision,
        'upstream',
        true,
      ),
    ).rejects.toMatchObject({ code: 'RESOURCE_IN_USE' });
  });
  it('serves local material IDs through the real cookie and Origin HTTP boundary', async () => {
    const f = await fixture();
    const handler = createVideoGenerationHandler(
      f.video,
      async (headers) => (headers.get('cookie') === 'fixture=material' ? f.actor : null),
      ['http://material.fixture'],
    );
    const server = createServer((req, res) => void handler(req, res));
    onTestFinished(async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('HTTP fixture unavailable');
    const origin = 'http://127.0.0.1:' + address.port;
    const headers = {
      cookie: 'fixture=material',
      origin: 'http://material.fixture',
      'content-type': 'application/json',
    };
    const response = await fetch(origin + '/api/v1/compute/videos', {
      method: 'POST',
      headers,
      body: JSON.stringify(f.request),
    });
    expect(response.status).toBe(202);
    const body = (await response.json()) as { id: string };
    const read = await fetch(origin + '/api/v1/compute/videos/' + body.id, { headers });
    expect(read.status).toBe(200);
    const view = await read.text();
    expect(view).toContain(f.material.materialId);
    expect(view).not.toContain(f.upstreamId);
    expect(view).not.toContain(f.group.upstreamId);
    const denied = await fetch(origin + '/api/v1/compute/videos/' + body.id);
    expect(denied.status).toBe(401);
  });

  it('preserves an existing frozen submission through a group rename', async () => {
    const f = await fixture();
    const job = (await f.create()).job;
    await f.service.rename(f.actor, f.group.groupId, f.group.revision, 'Renamed during generation');
    await f.run(await f.next());
    expect((await f.store.get(f.actor.userId, job.id)).state).toBe('submitted');
    expect(f.videoTransport).toHaveBeenCalledTimes(1);
  });

  it('rejects a rotated current account before POST and releases its reference', async () => {
    const f = await fixture();
    const job = (await f.create()).job;
    await f.provider.save(f.actor, 1, 'synthetic-rotated-material-key');
    await f.run(await f.next());
    expect((await f.store.get(f.actor.userId, job.id)).state).toBe('rejected');
    expect(f.videoTransport).not.toHaveBeenCalled();
    expect((await f.holds())[0]!.released_at).not.toBeNull();
  });
});
