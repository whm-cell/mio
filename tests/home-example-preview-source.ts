import { randomUUID } from 'node:crypto';
import { expect, vi } from 'vitest';
import { customProviderSchemaSQL } from '../src/custom-providers/storage/schema.ts';
import { HOME_EXAMPLE_OWNER_ID as system } from '../src/home-examples/contracts.ts';
import { libraryFixture } from './asset-library/fixture.ts';
import { document, node, serveCanvas } from './canvas/fixture.ts';
import { providerSqlFixture } from './providers/fixtures/provider-sql-fixture.ts';

/** A separate provider schema keeps display lookups on the same boundary as publication. */
export async function previewSource() {
  const p = await providerSqlFixture(['writer', 'painter', 'film']);
  await p.pool.query(customProviderSchemaSQL);
  const media = await libraryFixture(false, p.actor.userId);
  const f = {
    ...media,
    ...(await serveCanvas(media.database.url, media.actor, media.otherId, false, media)),
    resolveModelNames: vi.fn(p.service.resolveModelNames),
    resolveVoiceNames: vi.fn(p.service.resolveVoiceNames),
    privateVoiceLabels: p.service.privateVoiceLabels,
  };
  const { projectId, firstCanvasId } = await f.project();
  const { rows } = await p.pool.query<{ raw_model_id: string; model_key: string }>(
    `UPDATE mio_provider_catalog_models SET display_label=CASE raw_model_id
       WHEN 'writer' THEN '文字模型' WHEN 'painter' THEN '默认绘图名' END
     RETURNING raw_model_id,model_key`,
  );
  const models = Object.fromEntries(
    rows.map((row) => [row.raw_model_id, 'onelink:model:' + row.model_key]),
  );
  await p.pool.query(
    `UPDATE mio_provider_models SET display_name='作者绘图名' WHERE raw_model_id='painter'`,
  );
  const savedVoice = randomUUID();
  const fallbackVoice = randomUUID();
  await p.pool.query(
    `INSERT INTO mio_provider_voices(id,provider_id,source,upstream_id,name,descriptions,seen_seq)
     VALUES ($1,$3,'system','private-first','更新后的名字','[]',1),
            ($2,$3,'system','private-second','目录音色','[]',1)`,
    [savedVoice, fallbackVoice, p.providerId],
  );
  const drawing = {
    ...document([
      node('caption', 'text', { prompt: 'private-draft' }),
      node('image', 'image', { model: models.writer, prompt: 'private-draft' }),
      node('video', 'video', { generationMode: 'first_frame' }),
      node('audio', 'audio'),
      node('other', 'audio', { model: models.writer }),
      node('manual', 'text', {
        model: 'custom:model:' + randomUUID(),
        promptSnapshot: {
          requestText: '待续',
          text: 'private-text',
          html: '<div>private-html</div>',
        },
      }),
      node('anonymous', 'audio'),
      node('empty', 'image', { prompt: '  ', model: 'custom:' + randomUUID() + ':private-model' }),
    ]),
    businessBindings: [
      {
        id: 'private-edge',
        fromId: 'image',
        toId: 'video',
        role: 'reference',
        enabled: true,
        order: 0,
      },
    ],
  };
  const path = 'canvases/' + firstCanvasId;
  expect(
    (
      await f.request(path, 'PATCH', {
        requestId: randomUUID(),
        baseRevision: 0,
        document: drawing,
      })
    ).status,
  ).toBe(200);

  // Seed only the historical producer rows. The source results, holders and selection use HTTP.
  async function execution(id: string, value: object, prepared: object, expectedOutputVersion = 0) {
    const response = await f.request(path + '/nodes/' + id + '/results', 'POST', {
      requestId: randomUUID(),
      expectedOutputVersion,
      ...value,
    });
    expect(response.status).toBe(201);
    const {
      currentResultId,
      batch: { batchId },
    } = await response.json();
    const downstreamId = randomUUID();
    await f.pool.query(
      `INSERT INTO mio_canvas_executions(id,owner_id,canvas_id,node_id,node_generation,
         expected_output_version,prepared,used_inputs,status,downstream_id)
       VALUES($1,$2,$3,$4,0,$5,$6,'[]','succeeded',$7)`,
      [batchId, f.ownerId, firstCanvasId, id, expectedOutputVersion, prepared, downstreamId],
    );
    return { downstreamId, currentResultId };
  }
  const chosen = await execution(
    'caption',
    { text: '正文' },
    {
      operation: 'text.generate',
      prompt: '台词 ' + f.ownerId + ' ' + system + ' ' + randomUUID(),
      binding: { modelRef: models.writer },
    },
  );
  await execution(
    'caption',
    { text: '未选结果' },
    { operation: 'text.generate', prompt: '未选草稿', binding: { modelRef: models.writer } },
    1,
  );
  const selection = await f.request(path + '/nodes/caption/current-result', 'PUT', {
    requestId: randomUUID(),
    expectedOutputVersion: 2,
    resultId: chosen.currentResultId,
  });
  expect(selection.status).toBe(200);
  await execution(
    'image',
    { assetId: await f.asset() },
    {
      operation: 'image.generate',
      displayPrompt: '画面',
      providerPrompt: 'private-upstream',
      routeTarget: { kind: 'model', modelRef: models.painter },
      parameters: { aspect_ratio: '16:9', size: '2K', quality: 'high', n: 2 },
    },
  );
  await execution(
    'video',
    { assetId: await f.asset(f.ownerId, 'video/mp4') },
    {
      operation: 'video.generate',
      displayPrompt: '运镜',
      request: {
        modelRef: models.film,
        parameters: {
          mode: 'full',
          ratio: '4:3',
          resolution: '720p',
          durationSeconds: -1,
          seed: 33,
        },
      },
    },
  );
  const audio = await f.asset(f.ownerId, 'audio/mpeg');
  const { downstreamId } = await execution(
    'audio',
    { assetId: audio },
    {
      operation: 'audio.generate',
      request: {
        voiceRef: savedVoice,
        text: '原始台词',
        parameters: { speed: 1.25, pitch: 0, volume: 0.9 },
      },
    },
  );
  await f.history({
    producerKind: 'audio',
    businessTaskId: downstreamId,
    assetId: audio,
    mediaType: 'audio',
    sourceSnapshot: { voiceSnapshot: { name: '历史音色', upstream_id: 'private-voice' } },
  });
  await execution(
    'other',
    { assetId: await f.asset(f.ownerId, 'audio/mpeg') },
    {
      operation: 'audio.generate',
      request: {
        voiceRef: fallbackVoice,
        segments: [{ text: '成品旁白' }],
        parameters: { format: 'mp3' },
      },
    },
  );
  await f.pool.query(
    "UPDATE mio_canvas_results SET transcript='成品旁白' WHERE canvas_id=$1 AND node_id='other'",
    [firstCanvasId],
  );
  const anonymous = await f.asset(f.ownerId, 'audio/mpeg');
  const job = await execution(
    'anonymous',
    { assetId: anonymous },
    {
      operation: 'audio.generate',
      request: { voiceRef: randomUUID(), text: '旁白' },
    },
  );
  await p.pool.query(
    `INSERT INTO mio_audio_jobs(id,owner_id,request_id,digest,kind,status,input,admission,output_asset_id,output_key)
    VALUES($1,$2,gen_random_uuid(),'fixture','tts','ready',$3,'{}',$4,'fixture')`,
    [
      job.downstreamId,
      f.ownerId,
      { voiceName: 'private-upstream-id', upstreamVoiceId: 'private-upstream-id' },
      anonymous,
    ],
  );
  await f.history({
    producerKind: 'audio',
    businessTaskId: job.downstreamId,
    assetId: anonymous,
    mediaType: 'audio',
    sourceSnapshot: { voiceSnapshot: { name: 'private-upstream-id' } },
  });
  return { f, projectId, firstCanvasId, drawing, fallbackVoice, savedVoice };
}
