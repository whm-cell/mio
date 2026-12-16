import { randomBytes, randomUUID } from 'node:crypto';
import sharp from 'sharp';
import { expect, it, onTestFinished, vi } from 'vitest';
import { createProviderBridge } from '../../src/custom-providers/bridge/index.ts';
import { createCustomProviderStore } from '../../src/custom-providers/storage/index.ts';
import { writeCustomProviderPolicy } from '../../src/custom-providers/storage/policy.ts';
import { customProviderSchemaSQL } from '../../src/custom-providers/storage/schema.ts';
import type { ImageDriver } from '../../src/generations/image/contracts.ts';
import type { GenerationExecution } from '../../src/generations/image/execution.ts';
import { ONELINK_ORIGIN } from '../../src/integrations/onelink/models.ts';
import type { withPublicHttps } from '../../src/integrations/outbound/http.ts';
import type { CustomProviderAuthMode } from '../../src/providers/contracts.ts';
import { generationFixture } from '../generations/fixture.ts';
import {
  bindImageSceneFixture,
  findFixtureRoute,
  makeKlingExpandRoute,
} from '../providers/fixtures/onelink-routes-fixture.ts';
import { imageSupplier } from './image-supplier.ts';

const outputUrl = 'https://results.invalid/fixture.png';

async function fixture() {
  const f = await generationFixture();
  let openedCustom: Awaited<ReturnType<typeof createCustomProviderStore>> | undefined;
  // Default fetch is for OneLink. Keep this endpoint offline, including any mistaken fallback.
  const oneLinkWire = vi.fn<typeof fetch>().mockRejectedValue(new Error('unexpected OneLink call'));
  vi.stubGlobal('fetch', oneLinkWire);
  onTestFinished(async () => {
    try {
      await f.stop();
    } finally {
      vi.unstubAllGlobals();
      try {
        await openedCustom?.close();
      } finally {
        await f.close();
      }
    }
  });
  await f.pool.query(customProviderSchemaSQL);
  const custom = (openedCustom = await createCustomProviderStore({
    databaseURL: f.database.url,
    masterKey: randomBytes(32),
    masterKeyId: 'image-execution-test',
  }));
  const bridge = createProviderBridge(f.provider, f.providerStore, custom, true, false);
  const owner = f.actor.userId;
  const policy = async (enabled: boolean, allowLoopback: boolean) => {
    const { revision } = await custom.policy();
    const saved = await writeCustomProviderPolicy(f.pool, {
      expectedRevision: revision,
      enabled,
      allowLoopback,
      updatedBy: 'image-test-admin',
    });
    expect(saved).toMatchObject({ enabled, allowLoopback });
  };
  const addModel = async (
    driver: ImageDriver,
    baseUrl: string,
    apiKey: string,
    authMode: CustomProviderAuthMode = 'bearer',
  ) => {
    const card = await custom.createProvider(owner, {
      displayName: driver,
      baseUrl,
      apiKey,
      authMode,
      defaultProtocol: 'openai-chat',
    });
    const { model } = await custom.createModel(owner, card.id, {
      rawModelId: 'shared-image-id',
      displayName: '自定义图片模型',
      usage: 'image',
      driver,
      operation: 'image.generate',
    });
    return { card, model };
  };
  const readRow = async (jobId: string) =>
    (
      await f.pool.query<
        Pick<GenerationExecution, 'admitted' | 'snapshot' | 'upstream_task_id' | 'query_attempt'>
      >(
        `SELECT j.admitted,e.snapshot,j.upstream_task_id,j.query_attempt
         FROM mio_image_jobs j JOIN mio_image_executions e ON e.job_id=j.id WHERE j.id=$1`,
        [jobId],
      )
    ).rows[0]!;
  const downloaded = vi.fn<(href: string) => void>();
  const download: typeof withPublicHttps = async (url, signal, consume) => {
    signal.throwIfAborted();
    if (url.href !== outputUrl) throw new Error('unexpected download');
    downloaded(url.href);
    return consume(new Response(f.bytes));
  };
  return {
    ...f,
    custom,
    bridge,
    owner,
    oneLinkWire,
    policy,
    addModel,
    readRow,
    downloaded,
    start: () => f.start({ download }, () => bridge),
    syncResult: () => ({ data: [{ b64_json: f.bytes.toString('base64') }] }),
  };
}

function holdReferenceRead(f: Awaited<ReturnType<typeof generationFixture>>) {
  const read = vi.mocked(f.objects.readImage!);
  const readImage = read.getMockImplementation()!;
  const started = Promise.withResolvers<void>();
  const released = Promise.withResolvers<void>();
  read.mockImplementationOnce(async (...args) => {
    started.resolve();
    await released.promise;
    return readImage(...args);
  });
  return { started: started.promise, release: released.resolve };
}

it('persistently freezes the custom model, card, multipart endpoint and encrypted submit key', async () => {
  const f = await fixture();
  const wire = await imageSupplier(() => ({ json: f.syncResult() }));
  await f.policy(true, true);
  const baseUrl = wire.baseUrl + '/original/v1';
  const { card, model } = await f.addModel(
    'openai-images',
    baseUrl,
    'fixture-original',
    'x-api-key',
  );
  const service = await f.start();
  const source = await f.addImageSource();
  const blocked = holdReferenceRead(f);
  const requestId = randomUUID();
  const parameters = {
    prompt: 'fixture reference edit',
    size: '2K',
    aspect_ratio: '1:1',
    imageAssetIds: [source.assetId],
  };
  const accepted = await service.createImage(
    f.actor,
    requestId,
    model.modelRef,
    parameters,
    'workbench',
  );
  try {
    await blocked.started;
    expect(accepted).toMatchObject({ status: 'accepted', errorCode: null });
    const row = await f.readRow(accepted.jobId);
    expect(row.admitted).toMatchObject({
      providerKind: 'custom',
      providerConfigId: card.id,
      modelRef: model.modelRef,
      modelName: '自定义图片模型',
      endpoint: { baseUrl, authMode: 'x-api-key', allowLoopback: true },
      operation: 'image.edit',
    });
    expect(row.snapshot).toEqual({
      providerKind: 'custom',
      providerConfigId: card.id,
      credentialVersion: 1,
      credential: expect.objectContaining({ ciphertext: expect.any(String) }),
    });
    expect(f.bridge.openImageSnapshot(f.owner, row.snapshot!)).toBe('fixture-original');
    expect(JSON.stringify(row)).not.toContain('fixture-original');
    const moved = await f.custom.patchProvider(f.owner, card.id, card.revision, {
      baseUrl: wire.baseUrl + '/moved/v1',
      authMode: 'bearer',
    });
    await f.custom.putCredential(f.owner, card.id, moved.revision, 'fixture-replacement');
  } finally {
    blocked.release();
  }
  const complete = await vi.waitFor(async () => {
    const job = await service.getImage(f.actor, accepted.jobId);
    expect(job).toMatchObject({ status: 'completed', errorCode: null });
    expect(job.assetIds).toHaveLength(1);
    return job;
  });
  expect(wire.requests).toHaveLength(1);
  const [request] = wire.requests;
  expect(request).toMatchObject({
    method: 'POST',
    path: '/original/v1/images/edits',
    headers: {
      'x-api-key': 'fixture-original',
      'content-type': expect.stringContaining('multipart/form-data; boundary='),
    },
  });
  expect(request!.headers.authorization).toBeUndefined();
  const form = await new Response(request!.body, {
    headers: { 'Content-Type': request!.headers['content-type']! },
  }).formData();
  expect(form.has('response_format')).toBe(false);
  expect(form.get('prompt')).toBe('fixture reference edit');
  expect(form.get('size')).toBe('2048x2048');
  expect(form.get('image')).toMatchObject({ name: 'image.png', type: 'image/png' });
  expect(Buffer.from(await (form.get('image') as File).arrayBuffer())).toEqual(f.bytes);
  const { rows } = await f.pool.query(
    'SELECT source_snapshot FROM mio_asset_history WHERE business_task_id=$1',
    [accepted.jobId],
  );
  expect(rows).toEqual([
    { source_snapshot: expect.objectContaining({ modelRef: model.modelRef }) },
  ]);
  expect(
    await service.createImage(f.actor, requestId, model.modelRef, parameters, 'workbench'),
  ).toEqual(complete);
  expect(JSON.stringify([accepted, complete])).not.toMatch(
    /credential|ciphertext|endpoint|fixture-original/,
  );
  expect(f.oneLinkWire).not.toHaveBeenCalled();
});

it.each([
  ['image.inpaint', 'jpeg', '2496x1664'],
  ['image.smart_upscale', 'webp', '3456x2304'],
  ['image.outpaint', 'png', null],
] as const)(
  'submits %s once to custom OpenAI and materializes the %s response',
  async (sceneKey, format, size) => {
    const f = await fixture();
    const inpaint = sceneKey === 'image.inpaint';
    const result = await (inpaint ? sharp(f.bytes).removeAlpha().negate() : sharp(f.bytes))
      .resize(12, 8)
      .toFormat(format)
      .toBuffer();
    const wire = await imageSupplier(() => ({
      json: { data: [{ b64_json: result.toString('base64'), url: outputUrl }] },
    }));
    await f.policy(true, true);
    await f.bridge.settings(f.actor, (await f.bridge.get(f.actor))!.revision, { enabled: false });
    const platform =
      sceneKey === 'image.outpaint'
        ? makeKlingExpandRoute('platform/expand')
        : findFixtureRoute(
            sceneKey === 'image.inpaint' ? 'gpt-image-2' : 'doubao-seedream-4.5',
            'image.generate',
          );
    await bindImageSceneFixture(f.pool, f.provider, sceneKey, [platform]);
    const { card, model } = await f.addModel('openai-images', wire.baseUrl + '/v1', 'fixture-edit');
    await f.custom.patchModel(f.owner, card.id, model.modelKey, { isDefault: true });
    const service = await f.start();
    const { assetId: imageAssetId } = await f.addImageSource();
    const mask = inpaint
      ? await sharp(Buffer.from([1, 2, 3, 255, 4, 5, 6, 0, 7, 8, 9, 255]), {
          raw: { width: 3, height: 1, channels: 4 },
        })
          .png()
          .toBuffer()
      : undefined;
    const target = { kind: 'scene', sceneKey } as const;
    const geometry = { left: 1, top: 0, right: 2, bottom: 0 };
    const parameters = { prompt: sceneKey, imageAssetId };
    const { jobId } = mask
      ? await service.createBusinessImage(
          f.actor,
          randomUUID(),
          target,
          {
            ...parameters,
            maskAssetId: (await f.addImageSource(mask)).assetId,
            size: '2K',
            aspect_ratio: '3:2',
          },
          {
            displayPrompt: null,
            context: {
              contextType: 'drama_subject',
              projectId: randomUUID(),
              contextId: randomUUID(),
            },
            sourceLabel: '局部重绘',
            sourceSnapshot: { name: 'fixture' },
          },
        )
      : await service.createImage(
          f.actor,
          randomUUID(),
          target,
          {
            ...parameters,
            ...(sceneKey === 'image.outpaint' ? { geometry } : { size: '4K', aspect_ratio: '3:2' }),
          },
          'workbench',
        );
    const job = await vi.waitFor(async () => {
      const current = await service.getImage(f.actor, jobId);
      expect(current).toMatchObject({ status: 'completed', assetIds: [expect.any(String)] });
      return current;
    });
    expect(wire.requests).toHaveLength(1);
    const request = wire.requests[0]!;
    expect(request).toMatchObject({
      method: 'POST',
      path: '/v1/images/edits',
      headers: { authorization: 'Bearer fixture-edit' },
    });
    const form = await new Response(request.body, {
      headers: { 'Content-Type': request.headers['content-type']! },
    }).formData();
    expect(form.has('response_format')).toBe(false);
    expect(form.get('model')).toBe('shared-image-id');
    expect(form.get('prompt')).toBe(
      inpaint
        ? sceneKey +
            '\r\n\r\n严格仅在蒙版透明区域内执行上述修改，使修改内容在尺寸、透视、光影与材质上和原图自然协调；蒙版外的所有区域（包括画面的其他人物、视角与背景）必须与原图保持完全一致，不得改动。'
        : sceneKey,
    );
    expect(form.get('input_fidelity')).toBe(inpaint ? 'high' : null);
    expect(form.get('size')).toBe(size);
    expect(form.has('aspect_ratio')).toBe(false);
    expect(Buffer.from(await (form.get('image') as File).arrayBuffer())).toEqual(f.bytes);
    if (inpaint) {
      expect(form.get('mask')).toMatchObject({ type: 'image/png', name: 'mask.png' });
      const sent = Buffer.from(await (form.get('mask') as File).arrayBuffer());
      const row = Buffer.from([0, 0, 0, 255, 255, 255, 255, 0, 0, 0, 0, 255]);
      expect(await sharp(sent).raw().toBuffer()).toEqual(Buffer.concat([row, row]));
    } else expect(form.has('mask')).toBe(false);
    if (sceneKey === 'image.outpaint')
      expect(JSON.parse(String(form.get('geometry')))).toEqual(geometry);
    else expect(form.has('geometry')).toBe(false);
    const { rows } = await f.pool.query<{ raw_key: string }>(
      `SELECT a.raw_key, a.content_type, h.width, h.height FROM mio_assets a
       JOIN mio_asset_history h ON h.asset_id=a.id WHERE a.id=$1 AND h.business_task_id=$2`,
      [job.assetIds[0], jobId],
    );
    const outputFormat = inpaint ? 'png' : format;
    const dimensions = inpaint ? { width: 3, height: 2 } : { width: 12, height: 8 };
    expect(rows).toEqual([
      {
        raw_key: expect.stringMatching(new RegExp('[.]' + outputFormat + '$')),
        content_type: 'image/' + outputFormat,
        ...dimensions,
      },
    ]);
    const stored = f.stored.get(rows[0]!.raw_key)!.bytes;
    const { data, info } = await sharp(stored).raw().toBuffer({ resolveWithObject: true });
    expect(info).toMatchObject(dimensions);
    if (inpaint) {
      expect((await sharp(stored).metadata()).format).toBe('png');
      const expected = await sharp(f.bytes).raw().toBuffer();
      const edit = await sharp(result).resize(3, 2).ensureAlpha().raw().toBuffer();
      for (const offset of [4, 16]) edit.copy(expected, offset, offset, offset + 4);
      expect(data).toEqual(expected);
    } else expect(stored).toEqual(result);
    expect(f.downloaded).not.toHaveBeenCalled();
    expect(f.oneLinkWire).not.toHaveBeenCalled();
  },
);

it.each([
  [200, 'partial'],
  [400, 'rejected'],
  [421, 'unknown'],
] as const)(
  'never retries a malformed or rejected OpenAI edit after HTTP %s',
  async (status, expected) => {
    const f = await fixture();
    const wire = await imageSupplier(() => ({
      status,
      json:
        status === 200
          ? {
              data: [
                { b64_json: Buffer.from([0xff, 0xd8, 0xff]).toString('base64'), url: outputUrl },
              ],
            }
          : { error: { message: 'fixture refusal' } },
    }));
    await f.policy(true, true);
    const { model } = await f.addModel('openai-images', wire.baseUrl + '/v1', 'fixture-edit');
    const service = await f.start();
    const requestId = randomUUID();
    const parameters = { prompt: 'edit', imageAssetIds: [(await f.addImageSource()).assetId] };
    const submit = () =>
      service.createImage(f.actor, requestId, model.modelRef, parameters, 'workbench');
    const { jobId } = await submit();
    await vi.waitFor(async () => {
      expect(await service.getImage(f.actor, jobId)).toMatchObject({
        status: expected,
        assetIds: [],
      });
    });
    expect(await submit()).toMatchObject({ jobId, status: expected });
    expect(wire.requests).toHaveLength(1);
    expect(wire.requests[0]).toMatchObject({ method: 'POST', path: '/v1/images/edits' });
    expect(f.objects.putImage).not.toHaveBeenCalled();
    expect(f.downloaded).not.toHaveBeenCalled();
    expect(f.oneLinkWire).not.toHaveBeenCalled();
  },
);

it('materializes an OpenAI URL result with the default 1K request in a single generation POST', async () => {
  const f = await fixture();
  const wire = await imageSupplier(() => ({ json: { data: [{ url: outputUrl }] } }));
  await f.policy(true, true);
  const { model } = await f.addModel('openai-images', wire.baseUrl + '/v1', 'fixture-url-key');
  const service = await f.start();
  const accepted = await service.createImage(f.actor, randomUUID(), model.modelRef, {
    prompt: 'default image size',
    aspect_ratio: '1:1',
  });
  await vi.waitFor(async () => {
    expect(await service.getImage(f.actor, accepted.jobId)).toMatchObject({
      status: 'completed',
      errorCode: null,
      assetIds: [expect.any(String)],
    });
  });
  expect(wire.requests).toHaveLength(1);
  expect(wire.requests[0]).toMatchObject({ method: 'POST', path: '/v1/images/generations' });
  expect(JSON.parse(wire.requests[0]!.body.toString())).toEqual({
    model: 'shared-image-id',
    prompt: 'default image size',
    size: '1024x1024',
  });
  expect(f.downloaded.mock.calls).toEqual([[outputUrl]]);
  expect(f.oneLinkWire).not.toHaveBeenCalled();
});

it.each([
  [[429, 429], 'rejected', 'IMAGE_LIMITED'],
  [[429, 503], 'unknown', 'IMAGE_SUBMISSION_UNKNOWN'],
] as const)(
  'settles Ark responses %j as %s without replay',
  async (statuses, status, errorCode) => {
    const f = await fixture();
    let index = 0;
    const wire = await imageSupplier(() => ({ status: statuses[index++]!, json: {} }));
    await f.policy(true, true);
    const { model } = await f.addModel(
      'volcengine-ark-images',
      wire.baseUrl + '/api/v3',
      'fixture-ark',
    );
    const service = await f.start();
    const requestId = randomUUID();
    const parameters = { prompt: 'two draws', n: 2 };
    const job = await service.createImage(f.actor, requestId, model.modelRef, parameters);
    await vi.waitFor(async () => {
      expect(await service.getImage(f.actor, job.jobId)).toMatchObject({
        status,
        errorCode,
        outputs: [],
        recoverable: false,
      });
    });
    expect(await service.createImage(f.actor, requestId, model.modelRef, parameters)).toMatchObject(
      {
        jobId: job.jobId,
        status,
      },
    );
    expect(wire.requests).toHaveLength(2);
    expect(f.oneLinkWire).not.toHaveBeenCalled();
  },
);

it('sends two independent native Volcengine requests and never replays an unknown POST', async () => {
  const f = await fixture();
  const wire = await imageSupplier(({ body }) =>
    JSON.parse(body.toString()).prompt === 'unknown'
      ? { status: 421, json: {} }
      : { json: f.syncResult() },
  );
  await f.policy(true, true);
  const { model } = await f.addModel(
    'volcengine-ark-images',
    wire.baseUrl + '/api/v3',
    'fixture-ark',
    'token',
  );
  const service = await f.start();
  const accepted = await service.createImage(f.actor, randomUUID(), model.modelRef, {
    prompt: 'success',
    n: 2,
    size: '2K',
    aspect_ratio: '1:1',
  });
  await vi.waitFor(async () => {
    expect(await service.getImage(f.actor, accepted.jobId)).toMatchObject({ status: 'completed' });
  });
  const requestId = randomUUID();
  const unknown = await service.createImage(f.actor, requestId, model.modelRef, {
    prompt: 'unknown',
  });
  await vi.waitFor(async () => {
    expect(await service.getImage(f.actor, unknown.jobId)).toMatchObject({
      status: 'unknown',
      errorCode: 'IMAGE_SUBMISSION_UNKNOWN',
      recoverable: false,
    });
  });
  expect(
    await service.createImage(f.actor, requestId, model.modelRef, { prompt: 'unknown' }),
  ).toMatchObject({ jobId: unknown.jobId, status: 'unknown' });
  expect(wire.requests.map((r) => [r.method, r.path, r.headers.authorization])).toEqual([
    ['POST', '/api/v3/images/generations', 'Token fixture-ark'],
    ['POST', '/api/v3/images/generations', 'Token fixture-ark'],
    ['POST', '/api/v3/images/generations', 'Token fixture-ark'],
  ]);
  expect(wire.requests[1]!.body).toEqual(wire.requests[0]!.body);
  expect(JSON.parse(wire.requests[2]!.body.toString()).prompt).toBe('unknown');
  expect(JSON.parse(wire.requests[0]!.body.toString())).toMatchObject({
    model: 'shared-image-id',
    prompt: 'success',
    size: '2048x2048',
  });
  expect(f.oneLinkWire).not.toHaveBeenCalled();
});

it.each([
  { enabled: false, code: 'CUSTOM_PROVIDER_DISABLED' },
  { enabled: true, code: 'CUSTOM_PROVIDER_LOOPBACK_DISABLED' },
])(
  'rejects new and already admitted submissions with $code while allowing idempotent replay',
  async ({ enabled, code }) => {
    const f = await fixture();
    const wire = await imageSupplier(() => ({ json: f.syncResult() }));
    await f.policy(true, true);
    const { model } = await f.addModel(
      'volcengine-ark-images',
      wire.baseUrl + '/ark/v3',
      'fixture-ark',
    );
    const service = await f.start();
    const source = await f.addImageSource();
    const blocked = holdReferenceRead(f);
    const parameters = { prompt: 'fixture', imageAssetId: source.assetId };
    const requestId = randomUUID();
    const accepted = await service.createImage(f.actor, requestId, model.modelRef, parameters);
    try {
      await blocked.started;
      await f.policy(enabled, false);
      await expect(
        service.createImage(f.actor, randomUUID(), model.modelRef, parameters),
      ).rejects.toMatchObject({ status: 403, code });
      expect(
        await service.createImage(f.actor, requestId, model.modelRef, parameters),
      ).toMatchObject({ jobId: accepted.jobId, status: 'accepted' });
    } finally {
      blocked.release();
    }
    await vi.waitFor(async () => {
      expect(await service.getImage(f.actor, accepted.jobId)).toMatchObject({
        status: 'rejected',
        errorCode: code,
      });
    });
    expect(wire.requests).toEqual([]);
    expect(f.oneLinkWire).not.toHaveBeenCalled();
  },
);

it('queries native Vidu and Kling with the current key for the exact card after shutdown', async () => {
  const f = await fixture();
  const oneLinkCredential = vi.spyOn(f.provider, 'resolveImageTaskCredential');
  const resolvedCredential = vi.spyOn(f.bridge, 'resolveImageTaskCredential');
  const sendReceipts = Promise.withResolvers<void>();
  const wire = await imageSupplier(async ({ method, path }) => {
    const card = path!.split('/')[1];
    const taskId = 'task-' + card;
    if (method === 'POST') {
      await sendReceipts.promise;
      return {
        json: card === 'kling' ? { code: 0, data: { task_id: taskId } } : { task_id: taskId },
      };
    }
    const images = [{ url: outputUrl }];
    return {
      json:
        card === 'kling'
          ? { code: 0, data: { task_id: taskId, task_status: 'succeed', task_result: { images } } }
          : { task_id: taskId, state: 'success', creations: images },
    };
  });
  await f.policy(true, true);
  const service = await f.start();
  const cards = await Promise.all([
    f.addModel('vidu-images', wire.baseUrl + '/vidu/api/v2', 'vidu-old', 'x-api-key'),
    f.addModel('kling-images', wire.baseUrl + '/kling/v1', 'kling-old'),
    f.addModel('vidu-images', wire.baseUrl + '/removed/v2', 'removed-old'),
    f.addModel('vidu-images', wire.baseUrl + '/moved/v2', 'moved-old'),
  ]);
  const { actor, owner } = f;
  const input = { prompt: 'async image' };
  const run = cards.map(({ model }) =>
    service.createImage(actor, randomUUID(), model.modelRef, input, 'workbench'),
  );
  try {
    await Promise.all(run);
    // The supplier has handled all four requests. Hold its receipts until policy and cards change.
    await vi.waitFor(() => expect(wire.requests).toHaveLength(4));
    const [vidu, kling, removed, moved] = cards.map(({ card }) => card);
    await f.custom.putCredential(owner, vidu!.id, vidu!.revision, 'vidu-rotated');
    const klingKey = await f.custom.putCredential(
      owner,
      kling!.id,
      kling!.revision,
      'kling-rotated',
    );
    await f.custom.patchProvider(owner, kling!.id, klingKey.revision, { enabled: false });
    await f.custom.deleteProvider(owner, removed!.id);
    const newAddress = await f.custom.patchProvider(owner, moved!.id, moved!.revision, {
      baseUrl: wire.baseUrl + '/new-address/v2',
    });
    await f.custom.putCredential(owner, moved!.id, newAddress.revision, 'moved-rotated');
    await f.policy(false, false);
  } finally {
    sendReceipts.resolve();
  }

  const [vidu, kling, removed, moved] = await Promise.all(run);
  await vi.waitFor(
    async () => {
      for (const job of [vidu, kling]) {
        expect(await service.getImage(actor, job!.jobId)).toMatchObject({
          status: 'completed',
          errorCode: null,
          assetIds: [expect.any(String)],
        });
      }
      for (const job of [removed, moved]) {
        expect(await service.getImage(actor, job!.jobId)).toMatchObject({
          status: 'failed',
          errorCode: 'IMAGE_CREDENTIAL_UNAVAILABLE',
        });
        expect(await f.readRow(job!.jobId)).toMatchObject({
          upstream_task_id: job === removed ? 'task-removed' : 'task-moved',
          snapshot: null,
          query_attempt: 1,
        });
      }
    },
    { timeout: 8000 },
  );
  const observed = wire.requests.map(({ method, path, headers }) => [
    method,
    path,
    headers['x-api-key'] ?? headers.authorization,
  ]);
  expect(observed).toHaveLength(6);
  expect(observed).toEqual(
    expect.arrayContaining([
      ['POST', '/vidu/api/v2/reference2image', 'vidu-old'],
      ['POST', '/kling/v1/images/generations', 'Bearer kling-old'],
      ['POST', '/removed/v2/reference2image', 'Bearer removed-old'],
      ['POST', '/moved/v2/reference2image', 'Bearer moved-old'],
      ['GET', '/vidu/api/v2/tasks/task-vidu/creations', 'vidu-rotated'],
      ['GET', '/kling/v1/images/generations/task-kling', 'Bearer kling-rotated'],
    ]),
  );
  expect(f.downloaded.mock.calls).toEqual([[outputUrl], [outputUrl]]);
  expect(resolvedCredential.mock.calls).toHaveLength(4);
  expect(resolvedCredential.mock.calls).toEqual(
    expect.arrayContaining(cards.map(({ card }) => [owner, card.id, 'custom'])),
  );
  expect(oneLinkCredential).not.toHaveBeenCalled();
  expect(f.oneLinkWire).not.toHaveBeenCalled();
});

it.each([false, true])(
  'queries OneLink without a custom lookup when historical card omission is %s',
  async (historical) => {
    const f = await fixture();
    const customCredential = vi.spyOn(f.custom, 'getImageTaskCredential');
    const resolvedCredential = vi.spyOn(f.bridge, 'resolveImageTaskCredential');
    const { jobId } = await f.admit(randomUUID(), 'historical', { async: true }, true);
    if (historical)
      await f.pool.query(
        "UPDATE mio_image_jobs SET admitted=admitted-'providerConfigId' WHERE id=$1",
        [jobId],
      );
    const saved = await f.bridge.get(f.actor);
    await f.bridge.save(f.actor, saved!.revision, 'fixture-rotated-onelink');
    f.oneLinkWire.mockImplementation(async (_url, options) =>
      options?.method === 'POST'
        ? Response.json({ task_id: 'historical-task' })
        : Response.json({
            task_id: 'historical-task',
            state: 'success',
            creations: [{ url: outputUrl }],
          }),
    );
    const service = await f.start();
    await vi.waitFor(
      async () => {
        expect(await service.getImage(f.actor, jobId)).toMatchObject({
          status: 'completed',
          errorCode: null,
          assetIds: [expect.any(String)],
        });
      },
      { timeout: 8000 },
    );
    expect(
      f.oneLinkWire.mock.calls.map(([url, options]) => [
        url,
        options?.method,
        new Headers(options?.headers).get('authorization'),
      ]),
    ).toEqual([
      [ONELINK_ORIGIN + '/vidu/ent/v2/reference2image', 'POST', 'Bearer initial-image-key'],
      [
        ONELINK_ORIGIN + '/vidu/ent/v2/tasks/historical-task/creations',
        'GET',
        'Bearer fixture-rotated-onelink',
      ],
    ]);
    expect(customCredential).not.toHaveBeenCalled();
    expect(resolvedCredential).toHaveBeenCalledExactlyOnceWith(
      f.owner,
      historical ? undefined : saved!.id,
      'onelink',
    );
  },
);
