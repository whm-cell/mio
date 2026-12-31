import { createHash, randomUUID } from 'node:crypto';
import sharp from 'sharp';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { AssetStore } from '../../src/assets/store.ts';
import {
  SEEDANCE_ARK_V25_MODEL_ID,
  VIDEO_USER_QUOTA,
} from '../../src/generations/video/contracts.ts';
import { KLING_OMNI_MODEL } from '../../src/generations/video/driver-capabilities.ts';
import type { ShotVideoTaskRow } from '../../src/drama/shot-video-contracts.ts';
import { syncShotAudio } from '../../src/drama/shot-media.ts';
import { emptyCreationForm, shotDirectorMeta } from '../../src/drama/storyboard-contracts.ts';
import type { ShotFields } from '../../src/drama/storyboard-contracts.ts';
import { dramaFixture } from './fixture.ts';
import {
  storyboardHeaders,
  storyboardShotRow,
  storyboardWorkbook,
} from './import-formats-fixture.ts';
import { nativeShotVideoFixture } from './shot-video-generation-fixture.ts';

type Native = Awaited<ReturnType<typeof nativeShotVideoFixture>>;
type PublicTask = Pick<ShotVideoTaskRow, 'id' | 'projectId' | 'state' | 'output'>;
let f: Awaited<ReturnType<typeof dramaFixture>>;
beforeEach(async () => {
  f = await dramaFixture({ imports: true, materials: true });
}, 45000);
afterEach(async () => f?.close());

const shotPath = (id: string) => `/api/v1/drama-shots/${id}`;
const episodePath = (id: string) => `/api/v1/drama-episodes/${id}`;

async function scene(v: Native, shots: (projectId: string) => Promise<ShotFields[]>) {
  const { userId } = v.actor;
  const p = await f.dramaStore.projects.create(userId, {
    requestId: randomUUID(),
    name: '镜头视频',
    description: '',
    coverAssetId: null,
    narratorVoiceRef: null,
    aspectRatio: '16:9',
    creationMode: 'dialogue',
    visualStyle: 'PRIVATE_STYLE_FROZEN',
    language: 'zh',
    notes: '',
  });
  const episode = await f.dramaStore.episodes.create(userId, p.id, {
    requestId: randomUUID(),
    episodeNumber: 1,
    title: '第一集',
    summary: '',
  });
  const board = f.dramaStore.storyboards;
  const fields = await shots(p.id);
  const set = await board.db.write(userId, (client) =>
    board.createVersion(client, userId, episode, null, fields),
  );
  return { p, episode, set, shots: await board.listShots(f.pool, set.id) };
}

function shotFields(shotNumber: number, fields: Partial<ShotFields> = {}): ShotFields {
  return {
    ...shotDirectorMeta({}),
    shotNumber,
    description: '人物缓缓进入室内。',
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
    ...fields,
  };
}

async function existingSpeech(
  ownerId: string,
  label: string,
  contentType = 'audio/wav',
  assetId: string = randomUUID(),
) {
  const key = `mio/raw/${assetId}/${randomUUID()}`;
  const bytes = Buffer.concat([Buffer.from('RIFF\x20\x00\x00\x00WAVE'), Buffer.from(label)]);
  const etag = randomUUID();
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  f.stored.set(key, { bytes, etag, sha256 });
  const assets = new AssetStore(f.pool);
  await assets.publishAudio({
    assetId,
    ownerId,
    key,
    etag,
    sizeBytes: bytes.length,
    contentType,
    filename: `${label}.wav`,
  });
  return assetId;
}

async function measuredSpeech(ownerId: string, label: string, durationMs: number) {
  const assetId = await existingSpeech(ownerId, label);
  await new AssetStore(f.pool).applyAudioAssetEvent(randomUUID(), {
    ownerId,
    holders: [],
    history: {
      ownerId,
      assetId,
      producerKind: 'audio',
      businessTaskId: randomUUID(),
      outputIndex: 0,
      mediaType: 'audio',
      completedAt: new Date().toISOString(),
      outputKind: 'generation',
      displayPrompt: null,
      transcript: null,
      sourceLabel: label,
      sourceSnapshot: {},
      width: null,
      height: null,
      durationSeconds: durationMs / 1000,
    },
  });
  return assetId;
}

async function status(v: Native, task: PublicTask) {
  const response = await f.api(
    `/api/v1/drama-projects/${task.projectId}/tasks/${task.id}`,
    undefined,
    v.owner.cookie,
  );
  expect(response.status, await response.clone().text()).toBe(200);
  return response.json() as Promise<PublicTask>;
}

async function orderNativeWork(ids: readonly string[]) {
  await f.pool.query(
    `UPDATE mio_video_jobs j SET created_at=now()-interval '1 minute'+p.position*interval '1 second'
     FROM unnest($1::uuid[]) WITH ORDINALITY p(id,position) WHERE j.id=p.id`,
    [ids],
  );
}

async function checkHeldOwnerVoiceSamples(manualDurationMs: number | null) {
  const v = await nativeShotVideoFixture(f, { integrated: true });
  try {
    const ownerId = v.actor.userId;
    const [cloneVoice, previewVoice, overflowVoice, foreignVoice] = await Promise.all(
      Array.from({ length: 4 }, () => v.voice()),
    );
    const [manual, cloneSource, clonePreview, cloneAnchor, preview, overflow, foreign] =
      await Promise.all([
        manualDurationMs === null
          ? existingSpeech(ownerId, 'unmeasured audio')
          : measuredSpeech(ownerId, 'manual', manualDurationMs),
        existingSpeech(ownerId, 'clone original sample'),
        existingSpeech(ownerId, 'clone audition'),
        existingSpeech(ownerId, 'clone short anchor'),
        existingSpeech(ownerId, 'system audition'),
        existingSpeech(ownerId, 'voice beyond route cap'),
        existingSpeech(f.other.userId, 'other owner'),
      ]);
    const cloneId = randomUUID();
    await f.pool.query(
      `INSERT INTO mio_audio_jobs(id,owner_id,request_id,digest,kind,status,input,admission,output_asset_id,output_key)
       VALUES($1,$2,$3,'voice-reference-fixture','clone','ready',$4,'{}',$5,'fixture')`,
      [
        cloneId,
        ownerId,
        randomUUID(),
        JSON.stringify({ sampleAssetId: cloneSource }),
        clonePreview,
      ],
    );
    await f.pool.query('UPDATE mio_provider_voices SET local_clone_job_id=$2 WHERE id=$1', [
      cloneVoice,
      cloneId,
    ]);
    await f.pool.query(
      `UPDATE mio_provider_voices v SET preview_asset_id=a.preview,video_reference_asset_id=a.anchor,
        video_reference_duration_ms=CASE WHEN a.anchor IS NOT NULL THEN 4000 END
       FROM unnest($1::uuid[],$2::uuid[],$3::uuid[]) AS a(voice,preview,anchor) WHERE v.id=a.voice`,
      [
        [cloneVoice, previewVoice, overflowVoice, foreignVoice],
        [clonePreview, preview, overflow, foreign],
        [cloneAnchor, preview, null, foreign],
      ],
    );
    await f.pool.query('UPDATE mio_provider_voices SET present=false WHERE id=$1', [foreignVoice]);
    const assets = new AssetStore(f.pool);
    await assets.applyAudioAssetEvent(randomUUID(), {
      ownerId,
      holders: [
        {
          holderType: 'provider_voice',
          holderId: cloneVoice!,
          assetIds: [cloneSource, clonePreview, cloneAnchor],
        },
        { holderType: 'provider_voice', holderId: previewVoice!, assetIds: [preview] },
        { holderType: 'provider_voice', holderId: overflowVoice!, assetIds: [overflow] },
      ],
    });
    expect(
      (
        await f.pool.query(
          "SELECT holder_id,asset_id FROM mio_asset_holders WHERE owner_id=$1 AND holder_type='provider_voice'",
          [ownerId],
        )
      ).rows,
    ).toEqual(
      expect.arrayContaining([
        { holder_id: cloneVoice, asset_id: cloneSource },
        { holder_id: previewVoice, asset_id: preview },
      ]),
    );
    const png = await sharp({ create: { width: 2, height: 2, channels: 3, background: 'pink' } })
      .png()
      .toBuffer();
    const visual = await f.uploadOriginal('场景.png', 'image/png', png, v.owner);
    const { shots } = await scene(v, async () => [
      shotFields(1, {
        dialogues: [
          { speaker: '越权样本', text: '无参考。', voiceRef: foreignVoice! },
          { speaker: '阿青', text: '我找到了。', voiceRef: cloneVoice!, speed: 1.3 },
          { speaker: '旁白', text: '房间安静下来。', voiceRef: previewVoice! },
          { speaker: '阿青', text: '继续前进。', voiceRef: cloneVoice! },
          { speaker: '路人', text: '等等。', voiceRef: overflowVoice! },
        ],
        creationForm: {
          ...emptyCreationForm,
          references: [
            { assetId: visual, mediaType: 'image' },
            { assetId: manual, mediaType: 'audio' },
          ],
        },
      }),
    ]);
    const shot = shots[0]!;
    await f.pool.query("UPDATE mio_assets SET storage_class='internal' WHERE id=$1", [cloneAnchor]);
    if (manualDurationMs === null) {
      await f.pool.query(
        "UPDATE mio_drama_shots SET creation_form=jsonb_set(creation_form,'{references,1,assetId}',to_jsonb($2::text)) WHERE id=$1",
        [shot.id, cloneAnchor],
      );
      const denied = await f.api(
        shotPath(shot.id) + '/video-generations',
        {
          requestId: randomUUID(),
          modelRef: v.modelRef,
          baseRevision: shot.revision,
          expectedCapabilitiesVersion: v.capabilitiesVersion,
          parameters: { mode: 'full', durationSeconds: 4, generateAudio: true },
        },
        v.owner.cookie,
      );
      expect(denied.status).toBe(404);
      expect(await denied.json()).toMatchObject({ error: { code: 'ASSET_NOT_FOUND' } });
      await f.pool.query('UPDATE mio_drama_shots SET creation_form=$2 WHERE id=$1', [
        shot.id,
        shot.creationForm,
      ]);
    }
    const response = await f.api(
      shotPath(shot.id) + '/video-generations',
      {
        requestId: randomUUID(),
        modelRef: v.modelRef,
        baseRevision: shot.revision,
        expectedCapabilitiesVersion: v.capabilitiesVersion,
        parameters: { mode: 'full', durationSeconds: 4, generateAudio: true },
      },
      v.owner.cookie,
    );
    expect(response.status, await response.clone().text()).toBe(202);
    const pending = (await response.json()) as PublicTask;
    await vi.waitFor(
      async () => {
        await v.advance();
        expect((await status(v, pending)).state).toBe('succeeded');
      },
      { timeout: 8000 },
    );
    const { items } = await f.dramaStore.storyboardEditor.candidates(ownerId, shot.id);
    expect(items[0]!.generation?.references).toEqual([
      { assetId: visual, mediaType: 'image', role: 'reference_image' },
      { assetId: manual, mediaType: 'audio', role: 'reference_audio' },
    ]);
    for (const id of [cloneAnchor, preview, cloneSource, clonePreview])
      expect(JSON.stringify(items)).not.toContain(id);
    const content = v.submissions[0]!.content as { text?: string }[];
    expect(content).toEqual([
      expect.objectContaining({ type: 'text' }),
      expect.objectContaining({
        type: 'image_url',
        image_url: { url: expect.stringContaining(visual) },
      }),
      ...[manual, cloneAnchor, preview].map((assetId) =>
        expect.objectContaining({
          type: 'audio_url',
          audio_url: { url: expect.stringContaining(assetId) },
        }),
      ),
    ]);
    expect(content[0]?.text).toContain('阿青（参考音频2音色，语速1.3x）：我找到了。');
    expect(content[0]?.text).toContain('旁白（参考音频3音色）：房间安静下来。');
    expect(content[0]?.text).toContain('阿青（参考音频2音色）：继续前进。');
    expect(content[0]?.text).toContain('越权样本：无参考。');
    expect(content[0]?.text).toContain('路人：等等。');
    expect(content[0]?.text).toContain('音色素材仅参考声音特征');
    expect(JSON.stringify(content)).not.toContain(clonePreview);
    expect(JSON.stringify(content)).not.toContain(cloneSource);
    expect(
      await f.pool.query(
        'SELECT count(*)::int AS count FROM mio_audio_jobs WHERE owner_id=$1 AND kind=$2',
        [ownerId, 'tts'],
      ),
    ).toMatchObject({ rows: [{ count: 0 }] });
  } finally {
    await v.close();
  }
}

it.each([3000, 14_000, null])(
  'uses held owner voice samples within the audio limit with manual duration %s',
  checkHeldOwnerVoiceSamples,
);

it('freezes frame prompt unset or explicitly empty and keeps manual image and video overrides independent', async () => {
  const v = await nativeShotVideoFixture(f);
  try {
    const png = await sharp({ create: { width: 2, height: 2, channels: 3, background: 'blue' } })
      .png()
      .toBuffer();
    const frame = await f.uploadOriginal('首帧.png', 'image/png', png, v.owner);
    const { episode, set, shots } = await scene(v, async () =>
      [null, '', '自定义首帧词', '首帧动态保持独立'].map((videoFramePrompt, index) =>
        shotFields(index + 1, {
          videoPrompt: '普通动态词' + index,
          creationForm: {
            ...emptyCreationForm,
            firstFrameAssetId: frame,
            videoFramePrompt,
            ...(index !== 2
              ? { imagePromptOverride: '仅生图词', videoPromptOverride: '保存的视频总词' }
              : {}),
          },
        }),
      ),
    );
    const input = {
      requestId: randomUUID(),
      modelRef: v.modelRef,
      expectedCapabilitiesVersion: v.capabilitiesVersion,
      parameters: { mode: 'first_frame', durationSeconds: 4, generateAudio: false },
    };
    async function generate(path: string, request: object) {
      const response = await f.api(path + '/video-generations', request, v.owner.cookie);
      expect(response.status, await response.clone().text()).toBe(202);
      const pending = (await response.json()) as PublicTask;
      await vi.waitFor(
        async () => {
          await v.advance();
          expect((await status(v, pending)).state).toBe('succeeded');
        },
        { timeout: 8000 },
      );
    }
    await generate(episodePath(episode.id), { ...input, baseRevision: set.revision });
    const actualPrompts = () =>
      v.submissions.map(({ content }) => (content as { text: string }[])[0]!.text);
    expect(actualPrompts()[0]).toContain('普通动态词0');
    expect(actualPrompts()[0]).not.toContain('保存的视频总词');
    expect(actualPrompts()[1]).not.toContain('普通动态词1');
    expect(actualPrompts()[1]).not.toContain('保存的视频总词');
    expect(actualPrompts()[2]).toContain('自定义首帧词');
    expect(actualPrompts()[2]).not.toContain('普通动态词2');
    expect(actualPrompts()[3]).toContain('首帧动态保持独立');
    expect(actualPrompts()[3]).not.toContain('保存的视频总词');

    const changed = await f.dramaStore.storyboards.findShot(f.pool, v.actor.userId, shots[3]!.id);
    await generate(shotPath(changed.id), {
      ...input,
      requestId: randomUUID(),
      baseRevision: changed.revision,
      promptOverride: '本次的视频总词',
    });
    expect(actualPrompts().at(-1)).toBe('本次的视频总词');
    const current = await f.dramaStore.storyboards.findShot(f.pool, v.actor.userId, changed.id);
    await generate(shotPath(current.id), {
      ...input,
      requestId: randomUUID(),
      baseRevision: current.revision,
      parameters: { mode: 'text_to_video', durationSeconds: 4 },
    });
    expect(actualPrompts().at(-1)).toBe('保存的视频总词');
  } finally {
    await v.close();
  }
});

it('compiles dialogue for text-to-video with no synthetic reference audio or private history', async () => {
  const v = await nativeShotVideoFixture(f);
  try {
    const displayPrompt = '镜头沿桌沿推进';
    const line = '再靠近一点。';
    const { shots } = await scene(v, async () => [
      shotFields(1, {
        videoPrompt: displayPrompt,
        dialogues: [
          { speaker: '阿青', text: line, emotion: '警觉' },
          { speaker: '旁白', text: '外面雨还在下。' },
        ],
      }),
    ]);
    const shot = shots[0]!;
    const response = await f.api(
      shotPath(shot.id) + '/video-generations',
      {
        requestId: randomUUID(),
        baseRevision: shot.revision,
        modelRef: v.modelRef,
        expectedCapabilitiesVersion: v.capabilitiesVersion,
        parameters: { mode: 'text_to_video', durationSeconds: 4 },
      },
      v.owner.cookie,
    );
    expect(response.status, await response.clone().text()).toBe(202);
    const admitted = (await response.json()) as PublicTask;
    let jobId: string | null = null;
    await vi.waitFor(async () => {
      await v.advance();
      const finished = await status(v, admitted);
      expect(finished.state).toBe('succeeded');
      jobId = finished.output[0]!.jobId;
    });
    expect(v.submissions).toHaveLength(1);
    expect(v.submissions[0]).toMatchObject({
      content: [{ type: 'text', text: expect.stringContaining(`阿青（情感警觉）：${line}`) }],
    });
    const compiled = JSON.stringify(v.submissions[0]);
    expect(compiled).toContain('旁白：外面雨还在下。');
    expect(compiled).toContain('【配音要求】');
    expect(compiled).not.toContain('参考音频');
    expect(compiled).not.toContain('<mio_material');
    expect((await v.native.get(v.actor, jobId!)).effectiveParameters.prompt).toBe(displayPrompt);
  } finally {
    await v.close();
  }
});

it('rejects a certified project portrait on the next shot after a real refresh corrects its type to video', async () => {
  const v = await nativeShotVideoFixture(f);
  try {
    const materialId = await v.material();
    const { shots } = await scene(v, async (projectId) => {
      const bound = await f.api(
        `/api/v1/drama-projects/${projectId}/subjects`,
        {
          requestId: randomUUID(),
          kind: 'character',
          name: '阿青',
          materialId,
        },
        v.owner.cookie,
      );
      expect(bound.status, await bound.clone().text()).toBe(201);
      const role = await bound.json();
      expect(role.materialId).toBe(materialId);
      return [shotFields(1, { description: `@[${role.id}] 进门`, subjectIds: [role.id] })];
    });
    v.materialState.assetType = 'Video';
    await expect(v.materials.refresh(v.actor, materialId)).resolves.toMatchObject({
      assetType: 'video',
      state: 'active',
    });
    const response = await f.api(
      shotPath(shots[0]!.id) + '/video-generations',
      {
        requestId: randomUUID(),
        baseRevision: shots[0]!.revision,
        modelRef: v.modelRef,
        expectedCapabilitiesVersion: v.capabilitiesVersion,
        parameters: { mode: 'full', durationSeconds: 4, generateAudio: false },
      },
      v.owner.cookie,
    );
    expect(response.status, await response.clone().text()).toBe(409);
    expect(await response.json()).toMatchObject({ error: { code: 'MATERIAL_NOT_ACTIVE' } });
    expect(v.reads).toEqual(['GetAssetGroup', 'GetAsset']);
    expect(v.submissions).toEqual([]);
    expect((await f.pool.query('SELECT material_id FROM mio_material_references')).rows).toEqual(
      [],
    );
  } finally {
    await v.close();
  }
});

it('freezes suitable references, verifies certified material before admission and projects no private speech or identifiers', async () => {
  const v = await nativeShotVideoFixture(f);
  try {
    const { userId } = v.actor;
    const materialId = await v.material();
    const voiceRef = await v.voice();
    const oldVoice = await v.voice();
    const png = await sharp({ create: { width: 2, height: 2, channels: 3, background: 'yellow' } })
      .png()
      .toBuffer();
    const [draft, propImage, manual, matched, changedVoice, changedText, oldSpeed] =
      await Promise.all([
        f.uploadOriginal('draft.png', 'image/png', png, v.owner),
        f.uploadOriginal('prop.png', 'image/png', png, v.owner),
        measuredSpeech(userId, 'manual reference', 3000),
        existingSpeech(userId, 'current line'),
        existingSpeech(userId, 'wrong voice'),
        existingSpeech(userId, 'wrong text'),
        existingSpeech(userId, 'previous speaking rate'),
      ]);
    const video = await f.uploadOriginal(
      '运镜.mp4',
      'video/mp4',
      Buffer.from('000000186674797069736f6d0000020069736f6d69736f32', 'hex'),
      v.owner,
    );
    const line = '这段台词只供上游口型同步。';
    const { p, shots } = await scene(v, async (projectId) => {
      const roles = f.dramaStore.subjects;
      const primary = f.dramaStore.subjectMedia;
      const role = await roles.create(userId, projectId, {
        requestId: randomUUID(),
        name: '阿青',
        kind: 'character',
        description: '',
        attributes: {},
        displayPrompt: '',
        generationMode: 'single',
        voiceRef,
        materialId,
      });
      const prop = await roles.create(userId, projectId, {
        requestId: randomUUID(),
        name: '古灯',
        kind: 'prop',
        description: '',
        attributes: {},
        displayPrompt: '',
        generationMode: 'single',
        voiceRef: null,
        materialId: null,
      });
      const candidate = await primary.add(userId, prop.id, {
        requestId: randomUUID(),
        baseRevision: prop.revision,
        source: 'project_upload',
        assetId: propImage!,
      });
      await primary.primary(userId, prop.id, candidate.id, candidate.revision);
      return [
        shotFields(1, {
          description: `@[${role.id}] 提着 @[${prop.id}] 进门`,
          subjectIds: [role.id, prop.id],
          dialogues: [
            {
              speaker: role.name,
              subjectId: role.id,
              text: line,
              emotion: `看见@[${prop.id}]后放松`,
              speed: 1.2,
            },
            { speaker: role.name, subjectId: role.id, text: line },
            { speaker: '旁白', text: '夜已经深了。', speed: 1 },
          ],
          creationForm: {
            ...emptyCreationForm,
            references: [
              { assetId: draft!, mediaType: 'image', role: '场景参考' },
              { assetId: manual, mediaType: 'audio', role: '声音素材' },
              { assetId: video, mediaType: 'video' },
              { assetId: propImage!, mediaType: 'image', role: '灯光' },
            ],
          },
        }),
      ];
    });
    const shot = shots[0]!;
    const roleId = shot.dialogues[0]!.subjectId!;
    await f.dramaStore.storyboards.db.write(userId, async (client) => {
      await client.query(
        `INSERT INTO mio_drama_shot_audio_clips(owner_id,project_id,shot_id,asset_id,dialogue_index,voice_ref,transcript,speed,dialogue_speed,duration_ms)
         SELECT $1,$2,$3,asset_id,line_number,voice_ref,transcript,speed,dialogue_speed,3000
         FROM unnest($4::uuid[],$5::uuid[],$6::text[],$7::int[],$8::float8[],$9::float8[])
         d(asset_id,voice_ref,transcript,line_number,speed,dialogue_speed)`,
        [
          userId,
          p.id,
          shot.id,
          [matched, matched, changedVoice, changedText, oldSpeed],
          [voiceRef, voiceRef, oldVoice, voiceRef, voiceRef],
          [line, line, line, '以前的台词', line],
          [0, 1, 0, 0, 0],
          [1.2, 1, 1.2, 1.2, 0.8],
          [1.2, null, 1.2, 1.2, 0.8],
        ],
      );
      await syncShotAudio(client, userId, shot);
    });
    const request = {
      requestId: randomUUID(),
      baseRevision: shot.revision,
      modelRef: v.modelRef,
      expectedCapabilitiesVersion: v.capabilitiesVersion,
      parameters: {
        mode: 'full',
        ratio: '9:16',
        resolution: '720p',
        durationSeconds: 4,
        generateAudio: true,
      },
    };
    const submit = () => f.api(shotPath(shot.id) + '/video-generations', request, v.owner.cookie);
    v.materialState.status = 'Failed';
    await f.pool.query(
      `UPDATE mio_material_asset_bindings SET next_query_at=clock_timestamp()-interval '1 second'
       WHERE owner_id=$1 AND material_id=$2`,
      [userId, materialId],
    );
    await expect(v.materials.refresh(v.actor, materialId)).resolves.toMatchObject({
      state: 'failed',
      errorCode: 'UPSTREAM_MATERIAL_FAILED',
    });
    const expired = await submit();
    expect(expired.status, await expired.clone().text()).toBe(409);
    expect(await expired.json()).toMatchObject({ error: { code: 'MATERIAL_NOT_ACTIVE' } });
    v.materialState.status = 'Active';
    await f.pool.query(
      `UPDATE mio_material_asset_bindings SET next_query_at=clock_timestamp()-interval '1 second'
       WHERE owner_id=$1 AND material_id=$2`,
      [userId, materialId],
    );
    await expect(v.materials.refresh(v.actor, materialId)).resolves.toMatchObject({
      state: 'active',
      errorCode: null,
    });
    v.materialState.offline = true;
    await f.pool.query(
      `UPDATE mio_material_asset_bindings SET next_query_at=clock_timestamp()-interval '1 second'
       WHERE owner_id=$1 AND material_id=$2`,
      [userId, materialId],
    );
    await expect(v.materials.refresh(v.actor, materialId)).rejects.toMatchObject({
      status: 503,
      code: 'UPSTREAM_RESULT_UNKNOWN',
    });
    expect(v.submissions).toEqual([]);
    v.materialState.offline = false;
    v.reads.length = 0;
    const rename = (name: string) =>
      f.pool.query(
        'UPDATE mio_provider_models m SET display_name=$2 FROM mio_provider_configs c WHERE c.id=m.provider_id AND c.owner_id=$1',
        [userId, name],
      );
    await rename('受理时的模型名');
    const response = await submit();
    expect(response.status, await response.clone().text()).toBe(202);
    const admitted = (await response.json()) as PublicTask;
    expect(v.reads).toEqual([]);
    expect(await (await submit()).json()).toMatchObject({ id: admitted.id });
    expect(v.reads).toEqual([]);
    const references = await f.pool.query(
      'SELECT state,request_id FROM mio_material_references WHERE owner_id=$1',
      [userId],
    );
    expect(references.rows).toMatchObject([{ state: 'reserved', request_id: expect.any(String) }]);
    const deleteMaterial = async () => {
      const current = await f.pool.query<{ revision: number }>(
        'SELECT revision FROM mio_materials WHERE owner_id=$1 AND id=$2',
        [userId, materialId],
      );
      return f.api(
        `/api/v1/materials/items/${materialId}/delete`,
        {
          requestId: randomUUID(),
          revision: current.rows[0]!.revision,
          scope: 'local',
        },
        v.owner.cookie,
      );
    };
    const busy = await deleteMaterial();
    expect(busy.status, await busy.clone().text()).toBe(409);
    expect(await busy.json()).toMatchObject({ error: { code: 'RESOURCE_IN_USE' } });
    await rename('改名后的模型');
    const role = await f.dramaStore.subjects.get(userId, roleId);
    await f.dramaStore.subjects.patch(userId, roleId, {
      baseRevision: role.revision,
      voiceRef: null,
      materialId: null,
    });
    let finished: PublicTask = admitted;
    await vi.waitFor(async () => {
      await v.advance();
      finished = await status(v, admitted);
      expect(finished.state).toBe('succeeded');
    });
    expect(v.submissions).toHaveLength(1);
    expect(v.submissions[0]).toMatchObject({
      generate_audio: true,
      content: [
        { type: 'text', text: expect.stringContaining(line) },
        {
          type: 'image_url',
          image_url: { url: expect.stringContaining(draft!) },
          role: 'reference_image',
        },
        {
          type: 'audio_url',
          audio_url: { url: expect.stringContaining(manual) },
          role: 'reference_audio',
        },
        {
          type: 'video_url',
          video_url: { url: expect.stringContaining(video) },
          role: 'reference_video',
        },
        {
          type: 'image_url',
          image_url: { url: expect.stringContaining(propImage!) },
          role: 'reference_image',
        },
        {
          type: 'image_url',
          image_url: { url: 'asset://' + v.supplierAssetId },
          role: 'reference_image',
        },
        {
          type: 'audio_url',
          audio_url: { url: expect.stringContaining(matched!) },
          role: 'reference_audio',
        },
      ],
    });
    const compiled = JSON.stringify(v.submissions[0]);
    expect(compiled).toContain('【台词与旁白】');
    expect(compiled).toContain(`阿青（参考音频2，语速1.2x，情感看见古灯后放松）：${line}`);
    expect(compiled).toContain(`阿青（参考音频2）：${line}`);
    expect(compiled).toContain('旁白（语速1.0x）：夜已经深了。');
    expect(compiled).toContain('【配音要求】');
    expect(compiled).not.toContain('参考音频3');
    expect(compiled).not.toContain('<mio_material');
    const job = await v.native.get(v.actor, finished.output[0]!.jobId!);
    expect(job.requestId).toBe(references.rows[0]!.request_id);
    expect(job.effectiveParameters.prompt).toBe('');
    const history = await (
      await f.api(shotPath(shot.id) + '/generation-history', undefined, v.owner.cookie)
    ).json();
    expect(history).toMatchObject({
      items: [{ assetId: job.outputs[0]!.assetId, displayPrompt: '' }],
    });
    const publicData = JSON.stringify([finished, job, await v.native.list(v.actor, 20), history]);
    for (const privateValue of [
      line,
      'PRIVATE_STYLE_FROZEN',
      v.supplierAssetId,
      'asset://',
      matched!,
      manual,
      changedVoice!,
      changedText!,
    ])
      expect(publicData).not.toContain(privateValue);
    expect(
      (
        await f.pool.query(
          'SELECT producer_kind,business_task_id,display_prompt FROM mio_asset_history WHERE context_id=$1',
          [shot.id],
        )
      ).rows,
    ).toEqual([{ producer_kind: 'video', business_task_id: job.id, display_prompt: '' }]);
    const candidate = await f.pool.query(
      'SELECT source,display_prompt,asset_id FROM mio_drama_shot_candidates WHERE shot_id=$1',
      [shot.id],
    );
    expect(candidate.rows).toEqual([
      { source: 'generated', display_prompt: '', asset_id: job.outputs[0]!.assetId },
    ]);
    expect(
      (
        await f.pool.query(
          "SELECT request_id FROM mio_material_references WHERE owner_id=$1 AND state IN ('reserved','attached')",
          [userId],
        )
      ).rows,
    ).toEqual([]);
    const removed = await deleteMaterial();
    expect(removed.status, await removed.clone().text()).toBe(200);
    expect(await removed.json()).toMatchObject({ material: { state: 'deleted' } });
    const generation = {
      mediaType: 'video',
      modelRef: v.modelRef,
      modelName: '受理时的模型名',
      ...request.parameters,
      completedAt: job.completedAt,
      references: [
        { assetId: draft, mediaType: 'image', role: 'reference_image', name: '场景参考' },
        { assetId: manual, mediaType: 'audio', role: 'reference_audio', name: '声音素材' },
        { assetId: video, mediaType: 'video', role: 'reference_video' },
        { assetId: propImage, mediaType: 'image', role: 'reference_image', name: '灯光' },
        { materialId, mediaType: 'image', role: 'character', name: '阿青' },
        { assetId: propImage, mediaType: 'image', role: 'prop', name: '古灯' },
      ],
    };
    const editor = f.dramaStore.storyboardEditor;
    const original = await editor.candidates(userId, shot.id);
    expect(job.completedAt).toEqual(expect.any(String));
    expect(original.items[0]!.generation).toEqual(generation);
    const held = async (id: string) =>
      (
        await f.pool.query<{ asset_id: string }>(
          'SELECT asset_id FROM mio_asset_holders WHERE owner_id=$1 AND holder_type=$2 AND holder_id=$3',
          [userId, 'drama_project:' + p.id, `episode/${shot.episodeId}/shot-candidate/${id}`],
        )
      ).rows
        .map(({ asset_id }) => asset_id)
        .sort();
    const assets = [draft, manual, video, propImage, job.outputs[0]!.assetId].sort();
    expect(await held(shot.id)).toEqual(assets);
    const selected = await editor.final(userId, shot.id, {
      requestId: randomUUID(),
      baseRevision: original.revision,
      candidateId: original.items[0]!.id,
      mediaType: 'video',
    });
    const copy = await editor.copy(userId, shot.id, {
      requestId: randomUUID(),
      baseRevision: selected.revision,
    });
    const copied = await editor.candidates(userId, copy.id);
    expect(copied.items[0]!.generation).toEqual(generation);
    expect(copied.items[0]!.createdAt).not.toBe(original.items[0]!.createdAt);
    expect(await held(copy.id)).toEqual(assets);
    await editor.removeCandidate(userId, copy.id, copied.items[0]!.id, copied.revision);
    expect(await held(copy.id)).toEqual([]);
    expect(await held(shot.id)).toEqual(assets);
    const resolved = await f.api(
      '/api/v1/assets/resolve',
      {
        assetIds: [job.outputs[0]!.assetId],
        dramaProjectId: p.id,
      },
      v.owner.cookie,
    );
    expect(await resolved.json()).toMatchObject({
      assets: [{ available: true, assetId: job.outputs[0]!.assetId }],
    });
  } finally {
    await v.close();
  }
});

it.each([5, 6])(
  'fills the five native slots across %i single-shot tasks and settles their own candidates',
  async (count) => {
    const v = await nativeShotVideoFixture(f);
    try {
      const { shots } = await scene(v, async () =>
        Array.from({ length: count }, (_, index) => shotFields(index + 1)),
      );
      const tasks: PublicTask[] = [];
      for (const shot of shots) {
        const response = await f.api(
          shotPath(shot.id) + '/video-generations',
          {
            requestId: randomUUID(),
            baseRevision: shot.revision,
            modelRef: v.modelRef,
            expectedCapabilitiesVersion: v.capabilitiesVersion,
            parameters: { mode: 'text_to_video' },
          },
          v.owner.cookie,
        );
        expect(response.status, await response.clone().text()).toBe(202);
        tasks.push((await response.json()) as PublicTask);
      }
      const create = vi.spyOn(v.native, 'createForBusiness');
      const queued = tasks[5];
      const queuedVersion = async () =>
        (
          await f.pool.query('SELECT xmin::text AS version FROM mio_drama_tasks WHERE id=$1', [
            queued!.id,
          ])
        ).rows[0];
      const originalVersion = queued && (await queuedVersion());
      await v.runner.round();
      expect(create).toHaveBeenCalledTimes(5);
      const active = await Promise.all(tasks.slice(0, 5).map((task) => status(v, task)));
      for (const [index, task] of active.entries()) {
        expect(task.output).toMatchObject([
          {
            shotId: shots[index]!.id,
            status: 'processing',
            errorCode: null,
            jobId: expect.any(String),
          },
        ]);
        expect((await v.native.get(v.actor, task.output[0]!.jobId!)).state).toBe('accepted');
      }
      if (queued) {
        await v.runner.round();
        await v.runner.round();
        expect(create).toHaveBeenCalledTimes(5);
        expect(await queuedVersion()).toEqual(originalVersion);
        expect(await status(v, queued)).toMatchObject({
          state: 'pending',
          output: [{ status: 'pending', jobId: null, errorCode: null }],
        });
      }

      const jobIds = active.map(({ output }) => output[0]!.jobId!);
      await orderNativeWork(jobIds);
      for (const jobId of jobIds) {
        await v.advanceNative();
        // Leave every submitted provider job waiting while the executor claims the next admission.
        await f.pool.query('UPDATE mio_video_jobs SET created_at=now() WHERE id=$1', [jobId]);
      }
      expect(v.submissions).toHaveLength(5);
      for (const jobId of jobIds) {
        expect(await v.native.get(v.actor, jobId)).toMatchObject({
          state: 'submitted',
          stage: 'waiting',
        });
      }

      await orderNativeWork(jobIds.toReversed());
      await v.advanceNative();
      await v.runner.round();
      expect(await status(v, active[4]!)).toMatchObject({
        state: 'succeeded',
        output: [{ shotId: shots[4]!.id, candidateIds: [expect.any(String)] }],
      });
      for (const task of active.slice(0, 4)) {
        expect(await status(v, task)).toMatchObject({
          state: 'running',
          output: [{ status: 'processing', candidateIds: [] }],
        });
      }
      if (queued) {
        expect(create).toHaveBeenCalledTimes(6);
        expect(await status(v, queued)).toMatchObject({
          state: 'running',
          output: [{ status: 'processing', jobId: expect.any(String), errorCode: null }],
        });
      }

      for (let index = 0; index < (queued ? 6 : 4); index++) await v.advanceNative();
      await v.runner.round();
      expect(v.submissions).toHaveLength(count);
      for (const [index, task] of tasks.entries()) {
        const shotId = shots[index]!.id;
        const finished = await status(v, task);
        expect(finished).toMatchObject({
          state: 'succeeded',
          output: [
            { shotId, status: 'succeeded', errorCode: null, candidateIds: [expect.any(String)] },
          ],
        });
        const result = finished.output[0]!;
        const job = await v.native.get(v.actor, result.jobId!);
        const { rows } = await f.pool.query(
          'SELECT id,asset_id FROM mio_drama_shot_candidates WHERE shot_id=$1',
          [shotId],
        );
        expect(rows).toEqual([{ id: result.candidateIds[0], asset_id: job.outputs[0]!.assetId }]);
      }
    } finally {
      await v.close();
    }
  },
);

it('checks the shot again after video preflight but appends across later draft and final changes', async () => {
  const v = await nativeShotVideoFixture(f);
  try {
    const { shots, episode } = await scene(v, async () => [shotFields(1)]);
    const shot = shots[0]!;
    const path = shotPath(shot.id);
    const own = (url: string, body?: object, method?: string) =>
      f.api(url, body, v.owner.cookie, method);
    const generate = (baseRevision: number) =>
      own(path + '/video-generations', {
        requestId: randomUUID(),
        baseRevision,
        modelRef: v.modelRef,
        expectedCapabilitiesVersion: v.capabilitiesVersion,
        parameters: { mode: 'text_to_video' },
      });
    const edit = (baseRevision: number, videoPrompt: string) =>
      own(
        path,
        {
          requestId: randomUUID(),
          baseRevision,
          videoPrompt,
        },
        'PATCH',
      );
    const preflight = v.native.preflightForBusiness;
    vi.spyOn(v.native, 'preflightForBusiness').mockImplementationOnce(async (...args) => {
      const checked = await preflight(...args);
      expect((await edit(shot.revision, '受理时的稿件')).status).toBe(200);
      return checked;
    });
    const stale = await generate(shot.revision);
    expect(stale.status).toBe(409);
    expect(await stale.json()).toMatchObject({ error: { code: 'REVISION_CONFLICT' } });

    const admitted = await generate(shot.revision + 1);
    expect(admitted.status, await admitted.clone().text()).toBe(202);
    const task = (await admitted.json()) as PublicTask;
    expect((await edit(shot.revision + 1, '排队时的新稿件')).status).toBe(200);
    await v.advance();
    expect((await status(v, task)).state).toBe('running');
    const added = await own(path + '/candidates', {
      requestId: randomUUID(),
      baseRevision: shot.revision + 2,
      mediaType: 'image',
      source: 'project_upload',
      assetId: await f.asset(v.actor.userId),
    });
    expect(added.status, await added.clone().text()).toBe(201);
    const image = (await added.json()) as { id: string; revision: number };
    const selected = await own(
      path + '/final',
      {
        requestId: randomUUID(),
        baseRevision: image.revision,
        mediaType: 'image',
        candidateId: image.id,
      },
      'PUT',
    );
    expect(selected.status, await selected.clone().text()).toBe(200);
    await vi.waitFor(
      async () => {
        await v.advance();
        expect((await status(v, task)).state).toBe('succeeded');
      },
      { timeout: 7000 },
    );
    expect(v.submissions).toHaveLength(1);
    const { candidateIds } = (await status(v, task)).output[0]!;
    expect(candidateIds).toHaveLength(1);
    expect(await (await own(path + '/candidates')).json()).toMatchObject({
      revision: image.revision + 2,
      finalImageCandidateId: image.id,
      finalVideoCandidateId: null,
      items: [
        { id: image.id },
        { id: candidateIds[0], mediaType: 'video', displayPrompt: '受理时的稿件' },
      ],
    });
    expect(await (await own(episodePath(episode.id) + '/storyboard')).json()).toMatchObject({
      shots: [{ videoPrompt: '排队时的新稿件', revision: image.revision + 2 }],
      set: { revision: image.revision + 2 },
    });
  } finally {
    await v.close();
  }
});

it('bounds attempts on an archived episode and settles the remaining conflicts next round', async () => {
  const v = await nativeShotVideoFixture(f);
  try {
    const { p, episode, set, shots } = await scene(v, async () =>
      Array.from({ length: VIDEO_USER_QUOTA + 2 }, (_, index) => shotFields(index + 1)),
    );
    const response = await f.api(
      episodePath(episode.id) + '/video-generations',
      {
        requestId: randomUUID(),
        baseRevision: set.revision,
        modelRef: v.modelRef,
        expectedCapabilitiesVersion: v.capabilitiesVersion,
        parameters: { mode: 'text_to_video' },
      },
      v.owner.cookie,
    );
    expect(response.status, await response.clone().text()).toBe(202);
    const admitted = (await response.json()) as PublicTask;
    const removed = await f.api(
      `/api/v1/drama-projects/${p.id}`,
      { baseRevision: p.revision },
      v.owner.cookie,
      'DELETE',
    );
    expect(removed.status, await removed.clone().text()).toBe(200);
    const create = vi.spyOn(v.native, 'createForBusiness');
    const conflict = { status: 'conflicted', jobId: null, errorCode: 'REVISION_CONFLICT' };
    await v.runner.round();
    expect(await status(v, admitted)).toMatchObject({
      state: 'running',
      output: shots.map(({ id: shotId }, index) => ({
        shotId,
        ...(index < VIDEO_USER_QUOTA
          ? conflict
          : { status: 'pending', jobId: null, errorCode: null }),
      })),
    });

    await v.runner.round();
    expect(await status(v, admitted)).toMatchObject({
      state: 'conflicted',
      output: shots.map(({ id: shotId }) => ({ shotId, ...conflict })),
    });
    expect(create).not.toHaveBeenCalled();
  } finally {
    await v.close();
  }
});

it('returns the public rejection message on the native video, shot and task without recovery details', async () => {
  const v = await nativeShotVideoFixture(f);
  try {
    const { shots } = await scene(v, async () => [shotFields(1)]);
    const shot = shots[0]!;
    const response = await f.api(
      shotPath(shot.id) + '/video-generations',
      {
        requestId: randomUUID(),
        baseRevision: shot.revision,
        modelRef: v.modelRef,
        expectedCapabilitiesVersion: v.capabilitiesVersion,
        parameters: { mode: 'text_to_video' },
      },
      v.owner.cookie,
    );
    expect(response.status).toBe(202);
    const task = (await response.json()) as PublicTask;
    v.responses.push('failed');
    await v.advance();
    await v.advance();
    const current = await status(v, task);
    const error = {
      errorCode: 'VIDEO_UPSTREAM_FAILED',
      errorMessage: '视频参考素材比例不符合要求',
    };
    expect(current).toMatchObject({
      state: 'failed',
      ...error,
      output: [{ status: 'failed', ...error }],
    });
    expect(current.output[0]).not.toHaveProperty('recovery');
    expect((await v.native.get(v.actor, current.output[0]!.jobId!)).error).toEqual({
      code: error.errorCode,
      message: error.errorMessage,
    });
  } finally {
    await v.close();
  }
});

it('skips video finals, retains partial batch results and never re-submits an unknown native request', async () => {
  const v = await nativeShotVideoFixture(f);
  try {
    const { userId } = v.actor;
    const { episode, shots } = await scene(v, async () =>
      [1, 2, 3, 4].map((number) => shotFields(number, { videoPrompt: `镜头 ${number}` })),
    );
    const first = shots[0]!;
    const video = await f.uploadOriginal(
      'selected.mp4',
      'video/mp4',
      Buffer.from('fixture already selected video'),
      v.owner,
    );
    const editor = f.dramaStore.storyboardEditor;
    const candidate = await editor.addCandidate(userId, first.id, {
      requestId: randomUUID(),
      baseRevision: first.revision,
      assetId: video,
      mediaType: 'video',
      source: 'project_upload',
    });
    await editor.final(userId, first.id, {
      requestId: randomUUID(),
      baseRevision: candidate.revision,
      candidateId: candidate.id,
      mediaType: 'video',
    });
    const request = {
      requestId: randomUUID(),
      baseRevision: (await f.dramaStore.storyboards.current(f.pool, episode.id))!.revision,
      modelRef: v.modelRef,
      expectedCapabilitiesVersion: v.capabilitiesVersion,
      onlyWithoutFinalVideo: true,
      parameters: { mode: 'text_to_video', durationSeconds: 4 },
    };
    const route = episodePath(episode.id) + '/video-generations';
    const admitted = await f.api(route, request, v.owner.cookie);
    expect(admitted.status, await admitted.clone().text()).toBe(202);
    const task = (await admitted.json()) as PublicTask;
    await v.runner.round();
    const dispatched = await status(v, task);
    expect(dispatched.output).toMatchObject(
      shots
        .slice(1)
        .map(({ id: shotId }) => ({ shotId, status: 'processing', jobId: expect.any(String) })),
    );
    // Match the executor's creation order to the scripted transport replies.
    await orderNativeWork(dispatched.output.map(({ jobId }) => jobId!));
    v.responses.push('succeeded', 'failed', 'unknown');
    await v.advanceNative();
    // Let the next two jobs settle while the first result is still being queried.
    await f.pool.query('UPDATE mio_video_jobs SET created_at=now() WHERE id=$1', [
      dispatched.output[0]!.jobId,
    ]);
    for (let index = 0; index < 3; index++) await v.advanceNative();
    await v.runner.round();
    expect(await status(v, task)).toMatchObject({
      state: 'running',
      output: [
        { status: 'processing', candidateIds: [] },
        {
          status: 'failed',
          errorCode: 'VIDEO_UPSTREAM_FAILED',
          errorMessage: '视频参考素材比例不符合要求',
        },
        { status: 'unknown', errorCode: 'VIDEO_SUBMISSION_UNKNOWN' },
      ],
    });
    await v.advanceNative();
    await v.runner.round();
    const final = await status(v, task);
    expect(final).toMatchObject({ state: 'unknown', errorMessage: null });
    expect(final.output).toMatchObject([
      { shotId: shots[1]!.id, status: 'succeeded', candidateIds: [expect.any(String)] },
      {
        shotId: shots[2]!.id,
        status: 'failed',
        errorCode: 'VIDEO_UPSTREAM_FAILED',
        errorMessage: '视频参考素材比例不符合要求',
      },
      {
        shotId: shots[3]!.id,
        status: 'unknown',
        errorCode: 'VIDEO_SUBMISSION_UNKNOWN',
        errorMessage: null,
      },
    ]);
    expect(await (await f.api(route, request, v.owner.cookie)).json()).toMatchObject({
      id: task.id,
    });
    await v.advance();
    await v.advance();
    expect(v.submissions).toHaveLength(3);
    expect(
      (
        await f.pool.query('SELECT context_id FROM mio_asset_history WHERE project_id=$1', [
          task.projectId,
        ])
      ).rows,
    ).toEqual([{ context_id: shots[1]!.id }]);

    const removed = shots[2]!;
    const accepted = await f.api(
      shotPath(removed.id) + '/video-generations',
      {
        requestId: randomUUID(),
        baseRevision: removed.revision,
        modelRef: v.modelRef,
        expectedCapabilitiesVersion: v.capabilitiesVersion,
        parameters: { mode: 'text_to_video' },
      },
      v.owner.cookie,
    );
    expect(accepted.status, await accepted.clone().text()).toBe(202);
    const late = (await accepted.json()) as PublicTask;
    await v.advance();
    const active = await status(v, late);
    expect((await v.native.get(v.actor, active.output[0]!.jobId!)).state).toBe('submitted');
    await editor.remove(userId, removed.id, removed.revision);
    await v.advance();
    expect(await status(v, late)).toMatchObject({
      state: 'conflicted',
      errorMessage: null,
      output: [{ candidateIds: [], errorMessage: null }],
    });
    expect(
      (
        await f.pool.query('SELECT source_deleted FROM mio_asset_history WHERE context_id=$1', [
          removed.id,
        ])
      ).rows,
    ).toEqual([{ source_deleted: true }]);
    expect(v.submissions).toHaveLength(4);
  } finally {
    await v.close();
  }
});

it.each([
  'unchanged',
  'candidate-removed',
  'shot-removed',
  'project-archived',
  'version-switched',
] as const)(
  'observes explicit recovery of missing output indexes when the target is %s',
  async (mutation) => {
    const v = await nativeShotVideoFixture(f, { modelId: KLING_OMNI_MODEL, outputCount: 2 });
    const own = (path: string, body?: unknown, method?: string) =>
      f.api(path, body, v.owner.cookie, method);
    try {
      const {
        p,
        episode,
        shots: [shot],
      } = await scene(v, async () => [shotFields(1, { videoPrompt: '小舟靠岸' })]);
      const path = shotPath(shot!.id);
      v.failedOutputs.add(0);
      const admitted = await own(path + '/video-generations', {
        requestId: randomUUID(),
        baseRevision: shot!.revision,
        modelRef: v.modelRef,
        expectedCapabilitiesVersion: v.capabilitiesVersion,
        parameters: { mode: 'text_to_video' },
      });
      expect(admitted.status, await admitted.clone().text()).toBe(202);
      const task = (await admitted.json()) as PublicTask;
      await vi.waitFor(
        async () => {
          await v.advance();
          expect(await status(v, task)).toMatchObject({
            state: 'failed',
            output: [{ jobId: expect.any(String), candidateIds: [expect.any(String)] }],
          });
        },
        { timeout: 7000 },
      );
      const partial = await status(v, task);
      const { jobId, candidateIds } = partial.output[0]!;
      expect(JSON.stringify(partial)).not.toContain('observedIndexes');
      expect(await v.native.get(v.actor, jobId!)).toMatchObject({
        state: 'partial',
        recovery: { available: true },
      });
      const candidates = (await (await own(path + '/candidates')).json()) as {
        revision: number;
        items: { id: string; outputIndex: number }[];
      };
      expect(candidates.items).toEqual([
        expect.objectContaining({ id: candidateIds[0], outputIndex: 1 }),
      ]);
      const before = candidates.revision;
      await v.runner.round();
      expect(await status(v, task)).toEqual(partial);
      if (mutation === 'candidate-removed')
        expect(
          (await own(path + '/candidates/' + candidateIds[0], { baseRevision: before }, 'DELETE'))
            .status,
        ).toBe(200);
      if (mutation === 'shot-removed')
        expect((await own(path, { baseRevision: before }, 'DELETE')).status).toBe(200);
      if (mutation === 'project-archived')
        expect(
          (await own('/api/v1/drama-projects/' + p.id, { baseRevision: p.revision }, 'DELETE'))
            .status,
        ).toBe(200);

      if (mutation === 'version-switched') {
        const boardPath = episodePath(episode.id) + '/storyboard';
        const current = (await (await own(boardPath)).json()) as { set: { revision: number } };
        const assetId = await f.uploadOriginal(
          '新分镜.xlsx',
          'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
          storyboardWorkbook([{ name: '01.新分镜', rows: [storyboardHeaders, storyboardShotRow] }]),
          v.owner,
        );
        const replacement = await own(boardPath + '/imports', {
          requestId: randomUUID(),
          baseSetRevision: current.set.revision,
          assetId,
        });
        expect(replacement.status, await replacement.clone().text()).toBe(201);
      }

      v.failedOutputs.clear();
      await v.native.recover(v.actor, jobId!);
      await v.runner.round();
      expect((await status(v, task)).state).toBe('running');
      await vi.waitFor(
        async () => {
          await v.advance();
          expect((await status(v, task)).state).toBe(
            mutation === 'unchanged' || mutation === 'candidate-removed'
              ? 'succeeded'
              : 'conflicted',
          );
        },
        { timeout: 7000 },
      );
      const final = await status(v, task);
      expect(v.submissions).toHaveLength(1);
      expect(final.output[0]?.jobId).toBe(jobId);
      expect(await v.native.get(v.actor, jobId!)).toMatchObject({
        state: 'completed',
        outputs: [
          { index: 0, status: 'registered' },
          { index: 1, status: 'registered' },
        ],
      });
      const retained = (
        await f.pool.query<{ id: string; output_index: number }>(
          'SELECT id,output_index FROM mio_drama_shot_candidates WHERE task_id=$1 ORDER BY output_index',
          [task.id],
        )
      ).rows;
      if (mutation === 'unchanged') {
        expect(retained).toEqual([
          { id: expect.any(String), output_index: 0 },
          { id: candidateIds[0], output_index: 1 },
        ]);
        expect(final.output[0]?.candidateIds).toEqual(retained.map(({ id }) => id));
        expect(await (await own(path + '/candidates')).json()).toMatchObject({
          revision: before + 1,
        });
      } else if (mutation === 'candidate-removed') {
        expect(retained).toEqual([{ id: expect.any(String), output_index: 0 }]);
        expect(await (await own(path + '/candidates')).json()).toMatchObject({
          revision: before + 2,
          items: [{ id: retained[0]!.id, outputIndex: 0 }],
        });
        expect(final.output[0]?.candidateIds).toEqual([retained[0]!.id, candidateIds[0]]);
      } else {
        expect(final.output[0]?.candidateIds).toEqual(candidateIds);
        expect(retained).toEqual(
          mutation === 'project-archived' || mutation === 'version-switched'
            ? [{ id: candidateIds[0], output_index: 1 }]
            : [],
        );
      }
      const history = (
        await f.pool.query(
          'SELECT output_index,source_deleted FROM mio_asset_history WHERE context_id=$1 ORDER BY output_index',
          [shot!.id],
        )
      ).rows;
      expect(history).toEqual(
        [0, 1].map((output_index) => ({
          output_index,
          source_deleted: mutation === 'shot-removed',
        })),
      );
      await v.runner.round();
      expect(await status(v, task)).toEqual(final);
    } finally {
      await v.close();
    }
  },
  30_000,
);

it('only prepares short samples that fit and rejects a withdrawal during video preflight', async () => {
  const v = await nativeShotVideoFixture(f, { integrated: true });
  try {
    const owner = v.actor.userId;
    const voiceRefs = await Promise.all(Array.from({ length: 5 }, () => v.voice()));
    const png = await sharp({ create: { width: 2, height: 2, channels: 3, background: 'pink' } })
      .png()
      .toBuffer();
    const visual = await f.uploadOriginal('visual.png', 'image/png', png, v.owner);
    const { shots } = await scene(v, async () => [
      shotFields(1, {
        creationForm: {
          ...emptyCreationForm,
          references: [{ assetId: visual, mediaType: 'image' }],
        },
        dialogues: voiceRefs.map((voiceRef, i) => ({
          speaker: '角色' + i,
          voiceRef,
          text: '你好。',
        })),
      }),
    ]);
    const shot = shots[0]!;
    const ids = new Map<string, string>();
    for (const ref of voiceRefs) ids.set(ref, randomUUID());
    const prepared: string[] = [];
    let withdrawn = false;
    const check = v.native.preflightForBusiness;
    vi.spyOn(v.native, 'preflightForBusiness').mockImplementationOnce(async (...args) => {
      const checked = await check(...args);
      withdrawn = true;
      return checked;
    });
    await expect(
      f.dramaStore.shotVideos.create(
        owner,
        { shotId: shot.id },
        {
          requestId: randomUUID(),
          baseRevision: shot.revision,
          modelRef: v.modelRef,
          expectedCapabilitiesVersion: v.capabilitiesVersion,
          parameters: { mode: 'full', durationSeconds: 4, generateAudio: true },
        },
        v.native,
        async (_, refs, mode) => {
          if (withdrawn) return new Map();
          if (!mode) {
            prepared.push(...refs);
            for (const ref of refs) {
              const assetId = ids.get(ref)!;
              await existingSpeech(owner, 'sample', 'audio/wav', assetId);
              const assets = new AssetStore(f.pool);
              await assets.applyAudioAssetEvent(randomUUID(), {
                ownerId: owner,
                holders: [{ holderType: 'provider_voice', holderId: ref, assetIds: [assetId] }],
              });
            }
          }
          return new Map(
            refs.map((ref) => [
              ref,
              {
                state: 'ready' as const,
                assetId: ids.get(ref)!,
                durationMs: 5000,
                ...(mode === 'plan' ? { pending: true as const } : {}),
              },
            ]),
          );
        },
      ),
    ).rejects.toMatchObject({ code: 'REVISION_CONFLICT' });
    expect(prepared).toEqual(voiceRefs.slice(0, 3));
    expect(withdrawn).toBe(true);
    expect(v.submissions).toEqual([]);
    expect(
      (
        await f.pool.query(
          "SELECT id FROM mio_drama_tasks WHERE owner_id=$1 AND action='shot_video'",
          [owner],
        )
      ).rows,
    ).toEqual([]);
  } finally {
    await v.close();
  }
}, 30000);

it('rejects a missing own sample for a sound-enabled shot, accepts mute, and isolates the failure in an episode', async () => {
  const v = await nativeShotVideoFixture(f, { integrated: true });
  try {
    const voice = await v.voice();
    const foreign = await existingSpeech(f.other.userId, 'not the actor sample');
    await f.pool.query(
      'UPDATE mio_provider_voices SET video_reference_asset_id=$2,video_reference_duration_ms=3000 WHERE id=$1',
      [voice, foreign],
    );
    const png = await sharp({ create: { width: 2, height: 2, channels: 3, background: 'pink' } })
      .png()
      .toBuffer();
    const visual = await f.uploadOriginal('visual.png', 'image/png', png, v.owner);
    const creationForm = {
      ...emptyCreationForm,
      references: [{ assetId: visual, mediaType: 'image' as const }],
    };
    const { shots, episode } = await scene(v, async () => [
      shotFields(1, {
        creationForm,
        dialogues: [{ speaker: '甲', text: '这句不能在静音提示出现', voiceRef: voice }],
      }),
      shotFields(2, { creationForm }),
    ]);
    const [first] = shots;
    const request = {
      modelRef: v.modelRef,
      expectedCapabilitiesVersion: v.capabilitiesVersion,
      baseRevision: first!.revision,
      parameters: { mode: 'full', generateAudio: true, durationSeconds: 4 },
    };
    const rejected = await f.api(
      shotPath(first!.id) + '/video-generations',
      { ...request, requestId: randomUUID() },
      v.owner.cookie,
    );
    expect(rejected.status).toBe(409);
    expect(await rejected.json()).toMatchObject({
      error: { code: 'SHOT_VIDEO_VOICE_SAMPLE_REQUIRED' },
    });
    expect(v.submissions).toHaveLength(0);
    const muted = await f.api(
      shotPath(first!.id) + '/video-generations',
      {
        ...request,
        requestId: randomUUID(),
        parameters: { ...request.parameters, generateAudio: false },
      },
      v.owner.cookie,
    );
    expect(muted.status, await muted.clone().text()).toBe(202);
    const mutedTask = (await muted.json()) as PublicTask;
    await vi.waitFor(
      async () => {
        await v.advance();
        expect((await status(v, mutedTask)).state).toBe('succeeded');
      },
      { timeout: 8000 },
    );
    expect(v.submissions[0]).toMatchObject({
      generate_audio: false,
      content: [
        expect.objectContaining({ type: 'text' }),
        expect.objectContaining({ type: 'image_url' }),
      ],
    });
    const serialized = JSON.stringify(v.submissions[0]!.content);
    expect(serialized).not.toMatch(/台词与旁白|配音要求|这句不能在静音提示出现|reference_audio/);
    const bulk = await f.api(
      episodePath(episode.id) + '/video-generations',
      {
        ...request,
        requestId: randomUUID(),
        baseRevision: (await f.dramaStore.storyboards.current(f.pool, episode.id))!.revision,
      },
      v.owner.cookie,
    );
    expect(bulk.status, await bulk.clone().text()).toBe(202);
    const bulkTask = (await bulk.json()) as PublicTask;
    await vi.waitFor(
      async () => {
        await v.advance();
        expect((await status(v, bulkTask)).output).toEqual([
          expect.objectContaining({
            shotId: first!.id,
            status: 'failed',
            errorCode: 'SHOT_VIDEO_VOICE_SAMPLE_REQUIRED',
          }),
          expect.objectContaining({ shotId: shots[1]!.id, status: 'succeeded' }),
        ]);
      },
      { timeout: 8000 },
    );
    expect(v.submissions).toHaveLength(2);
  } finally {
    await v.close();
  }
});

it.each([
  { modelId: undefined, expectedClipCount: 1 },
  { modelId: SEEDANCE_ARK_V25_MODEL_ID, expectedClipCount: 2 },
])(
  'uses same-video voice reuse after invalid or budget-excluded clips for $modelId',
  async ({ modelId, expectedClipCount }) => {
    const v = await nativeShotVideoFixture(f, {
      integrated: true,
      ...(modelId ? { modelId } : {}),
    });
    try {
      const owner = v.actor.userId;
      const voice = await v.voice();
      const [valid, tooShort, flac, second] = await Promise.all([
        existingSpeech(owner, 'current line'),
        existingSpeech(owner, 'short line'),
        existingSpeech(owner, 'wrong media type', 'audio/flac'),
        existingSpeech(owner, 'another current line'),
      ]);
      const png = await sharp({ create: { width: 2, height: 2, channels: 3, background: 'pink' } })
        .png()
        .toBuffer();
      const visual = await f.uploadOriginal('scene.png', 'image/png', png, v.owner);
      const dialogue = ['第一句', '太短的句子', '不适用格式', '最后一句'].map((text) => ({
        speaker: '甲',
        voiceRef: voice,
        text,
      }));
      const { shots } = await scene(v, async () => [
        shotFields(1, {
          dialogues: dialogue,
          creationForm: {
            ...emptyCreationForm,
            references: [{ assetId: visual, mediaType: 'image' }],
          },
        }),
      ]);
      const [shot] = shots;
      await f.dramaStore.storyboards.db.write(owner, async (client) => {
        await client.query(
          `INSERT INTO mio_drama_shot_audio_clips(owner_id,project_id,shot_id,asset_id,dialogue_index,voice_ref,transcript,duration_ms)
         SELECT $1,$2,$3,clip,idx::integer-1,$4,text,duration
         FROM unnest($5::uuid[],$6::text[],$7::int[]) WITH ORDINALITY AS d(clip,text,duration,idx)`,
          [
            owner,
            shot!.projectId,
            shot!.id,
            voice,
            [valid, tooShort, flac, second],
            dialogue.map((d) => d.text),
            [12_000, 1999, 4000, 7000],
          ],
        );
        await client.query(
          `INSERT INTO mio_drama_shot_audio_clips(id,owner_id,project_id,shot_id,asset_id,dialogue_index,voice_ref,transcript,duration_ms)
           VALUES('ffffffff-ffff-4fff-bfff-ffffffffffff',$1,$2,$3,$4,1,$5,$6,1999)`,
          [owner, shot!.projectId, shot!.id, tooShort, voice, dialogue[1]!.text],
        );
        await client.query(
          `INSERT INTO mio_drama_shot_audio_clips(id,owner_id,project_id,shot_id,asset_id,dialogue_index,voice_ref,transcript,duration_ms)
           VALUES('00000000-0000-4000-8000-000000000000',$1,$2,$3,$4,1,$5,$6,3000)`,
          [owner, shot!.projectId, shot!.id, second, voice, dialogue[1]!.text],
        );
        await syncShotAudio(client, owner, shot!);
      });
      const response = await f.api(
        shotPath(shot!.id) + '/video-generations',
        {
          requestId: randomUUID(),
          modelRef: v.modelRef,
          expectedCapabilitiesVersion: v.capabilitiesVersion,
          baseRevision: shot!.revision,
          parameters: { mode: 'full', generateAudio: true, durationSeconds: 4 },
        },
        v.owner.cookie,
      );
      expect(response.status, await response.clone().text()).toBe(202);
      const task = (await response.json()) as PublicTask;
      await vi.waitFor(
        async () => {
          await v.advance();
          expect((await status(v, task)).state).toBe('succeeded');
        },
        { timeout: 8000 },
      );
      const content = v.submissions[0]!.content as {
        type: string;
        text?: string;
        audio_url?: { url: string };
      }[];
      const audio = content
        .filter(({ type }) => type === 'audio_url')
        .map(({ audio_url }) => audio_url!.url);
      expect(audio).toEqual(
        expectedClipCount === 1
          ? [expect.stringContaining(valid)]
          : [expect.stringContaining(valid), expect.stringContaining(second)],
      );
      expect(content[0]!.text).toContain('甲（参考音频1）：第一句');
      expect(content[0]!.text).toContain('甲（参考音频1音色）：太短的句子');
      expect(content[0]!.text).toContain('甲（参考音频1音色）：不适用格式');
      expect(content[0]!.text).toContain(
        expectedClipCount === 1 ? '甲（参考音频1音色）：最后一句' : '甲（参考音频2）：最后一句',
      );
    } finally {
      await v.close();
    }
  },
);
