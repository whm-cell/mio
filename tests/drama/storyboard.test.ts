import { randomUUID } from 'node:crypto';
import { Client } from 'pg';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { registerAssetHistory } from '../../src/asset-library/history.ts';
import { transaction } from '../../src/generations/transaction.ts';
import { shotDirectorMeta } from '../../src/drama/storyboard-contracts.ts';
import type { EpisodeRow, OperationRow, ProjectRow } from '../../src/drama/contracts.ts';
import type {
  CreationForm,
  ShotRow,
  StoryboardSetRow,
} from '../../src/drama/storyboard-contracts.ts';
import { dramaFixture } from './fixture.ts';
import {
  storyboardHeaders,
  storyboardShotRow,
  storyboardWorkbook,
} from './import-formats-fixture.ts';
import { runStoryboardMilestone } from './storyboard-milestone.ts';

let f: Awaited<ReturnType<typeof dramaFixture>>;
beforeAll(async () => {
  f = await dramaFixture({ imports: true, dialogue: true, images: true });
}, 45_000);
afterAll(async () => {
  await f?.close();
});

const call = (
  path: string,
  body?: unknown,
  method = body === undefined ? 'GET' : 'POST',
  cookie = f.owner.cookie,
) => f.api(path, body, cookie, method);

async function json<T>(response: Response, status = 200): Promise<T> {
  expect(response.status, await response.clone().text()).toBe(status);
  return response.json() as Promise<T>;
}

const requestId = () => ({ requestId: randomUUID() });
const xlsx = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const defaults = {
  shotNumber: 1,
  description: '',
  framing: '中景',
  cameraMotion: '固定机位',
  angle: '平视拍摄',
  composition: '中心构图',
  durationSeconds: 4,
};

async function projectEpisode(cookie = f.owner.cookie) {
  const create = (path: string, body: object) => call(path, body, 'POST', cookie);
  const project = await json<ProjectRow>(
    await create('/api/v1/drama-projects', {
      ...requestId(),
      name: '分镜场景',
      visualStyle: '水墨',
      creationMode: 'dialogue',
      aspectRatio: '16:9',
    }),
    201,
  );
  const projectPath = '/api/v1/drama-projects/' + project.id;
  const episode = await json<EpisodeRow>(
    await create(projectPath + '/episodes', {
      ...requestId(),
      episodeNumber: 1,
      title: '第一集',
    }),
    201,
  );
  const episodePath = '/api/v1/drama-episodes/' + episode.id;
  return { project, episode, projectPath, episodePath, board: episodePath + '/storyboard' };
}

type CurrentBoard = {
  set: StoryboardSetRow;
  shots: (ShotRow & { finalImageAssetId: string | null; finalVideoAssetId: string | null })[];
};
const shotPath = (id: string) => '/api/v1/drama-shots/' + id;

it('batches owned candidate lists in two reads, keeping empty shots and omitting foreign and missing IDs', async () => {
  const { episodePath } = await projectEpisode();
  const other = await projectEpisode(f.other.cookie);
  const first = await json<ShotRow>(
    await call(episodePath + '/shots', { ...requestId(), ...defaults }),
    201,
  );
  const empty = await json<ShotRow>(
    await call(episodePath + '/shots', {
      ...requestId(),
      ...defaults,
      shotNumber: 2,
      baseRevision: 1,
    }),
    201,
  );
  const foreign = await json<ShotRow>(
    await call(
      other.episodePath + '/shots',
      { ...requestId(), ...defaults },
      'POST',
      f.other.cookie,
    ),
    201,
  );
  const path = shotPath(first.id);
  for (const baseRevision of [1, 2]) {
    await json(
      await call(path + '/candidates', {
        ...requestId(),
        baseRevision,
        assetId: await f.asset(),
        mediaType: 'image',
        source: 'project_upload',
      }),
      201,
    );
  }
  const single = await json<{ items: { id: string }[] }>(await call(path + '/candidates'));
  await json(
    await call(
      path + '/final',
      {
        ...requestId(),
        baseRevision: 3,
        mediaType: 'image',
        candidateId: single.items[1]!.id,
      },
      'PUT',
    ),
  );
  const expected = {
    [first.id]: await json(await call(path + '/candidates')),
    [empty.id]: await json(await call(shotPath(empty.id) + '/candidates')),
  };
  const batch = '/api/v1/drama-shots/candidates/batch';
  const missing = randomUUID();
  const shotIds = [foreign.id, empty.id, first.id, missing, first.id];
  const queries = vi.spyOn(Client.prototype, 'query');
  try {
    expect(await json(await call(batch, { shotIds }))).toEqual({ shots: expected });
    const reads = queries.mock.calls
      .map(([sql]) => String(sql))
      .filter((sql) => /FROM mio_drama_(shots|shot_candidates)\b/.test(sql));
    expect(reads).toHaveLength(2);
    expect(reads[0]).toContain('FROM mio_drama_shots');
    expect(reads[1]).toContain('FROM mio_drama_shot_candidates');
  } finally {
    queries.mockRestore();
  }
  expect(
    await json(await call(batch, { shotIds: [first.id, missing] }, 'POST', f.other.cookie)),
  ).toEqual({ shots: {} });
  expect(await json(await call(shotPath(foreign.id) + '/candidates'), 404)).toMatchObject({
    error: { code: 'SHOT_NOT_FOUND' },
  });
});

it('publishes three scripted episodes, selects the project subject, generates a storyboard and reopens it', async () => {
  await runStoryboardMilestone(f);
}, 30_000);

it('admits one concurrent manual first shot and requires the current revision for later add, order, copy and deletion', async () => {
  const { episodePath, board } = await projectEpisode();
  expect(await json(await call(board))).toEqual({ set: null, shots: [] });
  const left = { ...requestId(), ...defaults };
  const right = { ...requestId(), ...defaults, shotNumber: 2 };
  const joined = await Promise.all(
    [left, right].map((input) => call(episodePath + '/shots', input)),
  );
  expect(joined.map(({ status }) => status).sort()).toEqual([201, 409]);
  const first = await json<ShotRow>(
    joined.find(({ status }) => status === 201)!,
    201,
  );
  expect(first).toMatchObject({
    ...shotDirectorMeta({}),
    sortOrder: 0,
    revision: 1,
    description: '',
    imagePrompt: '',
    videoPrompt: '',
    dialogues: [],
    creationForm: {
      firstFrameAssetId: null,
      lastFrameAssetId: null,
      references: [],
      videoFramePrompt: null,
    },
  });
  const chosenInput = first.shotNumber === left.shotNumber ? left : right;
  expect(await json(await call(episodePath + '/shots', chosenInput), 201)).toEqual(first);
  expect(
    await json(
      await call(episodePath + '/shots', { ...chosenInput, ...shotDirectorMeta({}) }),
      201,
    ),
  ).toEqual(first);
  const later = { ...requestId(), ...defaults, shotNumber: 3 };
  expect(await json(await call(episodePath + '/shots', later), 409)).toMatchObject({
    error: { code: 'REVISION_CONFLICT' },
  });
  const second = await json<ShotRow>(
    await call(episodePath + '/shots', { ...later, baseRevision: 1 }),
    201,
  );
  expect(
    await json(
      await call(
        board + '/order',
        {
          ...requestId(),
          baseRevision: 2,
          shotIds: [first.id],
        },
        'PUT',
      ),
      409,
    ),
  ).toMatchObject({ error: { code: 'STORYBOARD_ORDER_CONFLICT' } });
  const ordered = await json<CurrentBoard>(
    await call(
      board + '/order',
      {
        ...requestId(),
        baseRevision: 2,
        shotIds: [second.id, first.id],
      },
      'PUT',
    ),
  );
  expect(ordered.set.revision).toBe(3);
  expect(ordered.shots.map(({ id, sortOrder }) => [id, sortOrder])).toEqual([
    [second.id, 0],
    [first.id, 1],
  ]);
  for (const invalid of [
    { framing: '远景' },
    { cameraMotion: '固定镜头' },
    { durationSeconds: 3 },
    { soundEffects: '雨声' },
    { dialogues: [{ speaker: '旁白', text: '天亮了。', speed: 2.01 }] },
    { dialogues: [{ speaker: '旁白', text: '天亮了。', speed: '1' }] },
    { creationForm: { firstFrameAssetId: null, referenceAssetIds: [] } },
  ])
    expect(
      await json(
        await call(
          shotPath(first.id),
          {
            ...requestId(),
            baseRevision: first.revision,
            ...invalid,
          },
          'PATCH',
        ),
        400,
      ),
    ).toMatchObject({ error: { code: 'BODY_INVALID' } });
  const absent = randomUUID();
  expect(
    await json(
      await call(
        shotPath(first.id),
        {
          ...requestId(),
          baseRevision: first.revision,
          dialogues: [{ speaker: '@[' + absent + ']', text: '对白' }],
        },
        'PATCH',
      ),
      404,
    ),
  ).toMatchObject({ error: { code: 'SUBJECT_NOT_FOUND' } });
  expect(
    await json(
      await call(
        shotPath(first.id),
        {
          ...requestId(),
          baseRevision: first.revision,
          dialogues: [{ speaker: '旁白', text: '未知的 @[R01]' }],
        },
        'PATCH',
      ),
      400,
    ),
  ).toMatchObject({ error: { code: 'SHOT_REFERENCE_INVALID' } });
  const copy = await json<ShotRow>(
    await call(shotPath(first.id) + '/copies', {
      ...requestId(),
      baseRevision: first.revision,
    }),
    201,
  );
  expect(copy).toMatchObject({ sortOrder: 2, revision: 1, framing: '中景', description: '' });
  expect(copy.id).not.toBe(first.id);
  await json(await call(shotPath(first.id), { baseRevision: first.revision }, 'DELETE'));
  const read = await json<CurrentBoard>(await call(board));
  expect(read.set.revision).toBe(5);
  expect(read.shots.map(({ id, sortOrder }) => [id, sortOrder])).toEqual([
    [second.id, 0],
    [copy.id, 1],
  ]);
  expect(await json(await call(board, undefined, 'GET', f.other.cookie), 404)).toMatchObject({
    error: { code: 'EPISODE_NOT_FOUND' },
  });
});

it('retains an owned delisted official voice only for its saved bindings, including a whole dialogue PATCH', async () => {
  const { episodePath, projectPath, project } = await projectEpisode();
  const voiceRef = await f.voice();
  const bound = await json<ProjectRow>(
    await call(
      projectPath,
      { baseRevision: project.revision, narratorVoiceRef: voiceRef },
      'PATCH',
    ),
  );
  const role = await json<{ id: string; revision: number }>(
    await call(projectPath + '/subjects', {
      ...requestId(),
      kind: 'character',
      name: '阿青',
      voiceRef,
    }),
    201,
  );
  const retained = { speaker: '旁白', text: '天亮了。', voiceRef };
  const shot = await json<ShotRow>(
    await call(episodePath + '/shots', {
      ...requestId(),
      ...defaults,
      dialogues: [retained, { speaker: '旁白', text: '天晴。' }],
    }),
    201,
  );
  await f.pool.query(
    `WITH catalog AS (
    INSERT INTO mio_official_voices(upstream_id,name,published)
    SELECT upstream_id,name,false FROM mio_provider_voices WHERE id=$1 RETURNING id
  ) UPDATE mio_provider_voices SET official_voice_id=(SELECT id FROM catalog) WHERE id=$1`,
    [voiceRef],
  );
  expect(
    await json(
      await call(
        projectPath,
        { baseRevision: bound.revision, narratorVoiceRef: voiceRef, name: '保留旁白' },
        'PATCH',
      ),
    ),
  ).toMatchObject({ narratorVoiceRef: voiceRef, name: '保留旁白' });
  expect(
    await json(
      await call(
        '/api/v1/drama-subjects/' + role.id,
        { baseRevision: role.revision, voiceRef, description: '保留绑定' },
        'PATCH',
      ),
    ),
  ).toMatchObject({ voiceRef, description: '保留绑定' });
  expect(
    await json(
      await call(shotPath(shot.id) + '/copies', { ...requestId(), baseRevision: shot.revision }),
      409,
    ),
  ).toMatchObject({ error: { code: 'VOICE_UNAVAILABLE' } });
  const patch = (baseRevision: number, dialogues: ShotRow['dialogues']) =>
    call(shotPath(shot.id), { ...requestId(), baseRevision, dialogues }, 'PATCH');
  const edited = await json<ShotRow>(
    await patch(shot.revision, [retained, { speaker: '旁白', text: '天晴了。' }]),
  );
  expect(edited.dialogues[0]?.voiceRef).toBe(voiceRef);
  expect(
    await json(await patch(edited.revision, [retained, { ...retained, text: '另一句。' }]), 409),
  ).toMatchObject({ error: { code: 'VOICE_UNAVAILABLE' } });
  expect(
    await json(await patch(edited.revision, [{ ...retained, voiceRef: randomUUID() }]), 404),
  ).toMatchObject({ error: { code: 'VOICE_NOT_FOUND' } });
  const cleared = await json<ShotRow>(
    await patch(edited.revision, [{ speaker: '旁白', text: '已清除。' }]),
  );
  expect(await json(await patch(cleared.revision, [retained]), 409)).toMatchObject({
    error: { code: 'VOICE_UNAVAILABLE' },
  });
});

it('flattens deleted subject references across episodes and restorable versions, touching only changed shots and sets', async () => {
  const { projectPath, episodePath, board } = await projectEpisode();
  const subject = async (name: string) =>
    json<{ id: string; name: string; revision: number }>(
      await call(projectPath + '/subjects', { ...requestId(), kind: 'character', name }),
      201,
    );
  const target = await subject('小雨');
  const other = await subject('阿青');
  const mention = `@[${target.id}]`;
  const kept = `@[${other.id}]`;
  const frame = await f.asset();
  const reference = await f.asset();
  const fields = (name: string, subjectId?: string) => ({
    description: `${name}牵着${kept}，${name}回头。`,
    lighting: name + '的背光',
    ambientSound: name + '的脚步',
    imagePrompt: name + '的近景',
    videoPrompt: name + '走近',
    shotGoal: name + '登场',
    emotionalTone: name + '放松',
    soundEffects: ['开门', name + '笑声'],
    bgmMood: name + '主题',
    creationForm: {
      firstFrameAssetId: frame,
      lastFrameAssetId: null,
      references: [{ assetId: reference, mediaType: 'image', role: '色调' }],
      videoFramePrompt: name + '首帧',
      imagePromptOverride: name + '静止',
      videoPromptOverride: name + '转身',
    },
    subjectIds: subjectId ? [subjectId, other.id] : [other.id],
    dialogues: [
      {
        speaker: name,
        text: name + '来了',
        emotion: name + '惊喜',
        ...(subjectId && { subjectId }),
      },
      { speaker: kept, text: '好久不见', subjectId: other.id },
    ],
  });
  const bound = fields(mention, target.id);
  const read = async (path: string) => json<CurrentBoard>(await call(path));
  const add = async (path: string, input: object) =>
    json<ShotRow>(await call(path + '/shots', { ...requestId(), ...defaults, ...input }), 201);
  const first = await add(episodePath, bound);
  const historical = board + '/versions/' + first.setId;
  const assetId = await f.uploadOriginal(
    '新版.xlsx',
    xlsx,
    storyboardWorkbook([{ name: '第一集', rows: [storyboardHeaders, storyboardShotRow] }]),
  );
  await json(await call(board + '/imports', { ...requestId(), assetId, baseSetRevision: 1 }), 201);
  const imported = (await read(board)).shots[0]!;
  expect(imported.sourceRow).toMatchObject({ rowNumber: 2 });
  await json(
    await call(shotPath(imported.id), { ...requestId(), baseRevision: 1, ...bound }, 'PATCH'),
  );
  await add(episodePath, { baseRevision: 3, shotNumber: 2, subjectIds: [target.id] });
  await add(episodePath, { baseRevision: 4, shotNumber: 3, description: kept });
  const episode = async (episodeNumber: number) => {
    const { id } = await json<EpisodeRow>(
      await call(projectPath + '/episodes', { ...requestId(), episodeNumber, title: '续集' }),
      201,
    );
    return '/api/v1/drama-episodes/' + id;
  };
  const second = await episode(2);
  const unbound = await add(second, { dialogues: [{ speaker: '小雨', text: '保留对白' }] });
  const textOnly = await add(second, { baseRevision: 1, shotNumber: 2 });
  const third = await episode(3);
  await add(third, { description: kept });

  // Legacy rows can have uppercase mentions or dialogue bindings without a join row.
  await f.pool.query(
    `UPDATE mio_drama_shots SET description=replace(description,$2,$3),
       lighting=replace(lighting,$2,$3),ambient_sound=replace(ambient_sound,$2,$3),
       image_prompt=replace(image_prompt,$2,$3),video_prompt=replace(video_prompt,$2,$3),
       creation_form=replace(creation_form::text,$2,$3)::jsonb,
       director_meta=replace(director_meta::text,$2,$3)::jsonb,
       dialogues=replace(dialogues::text,$2,$3)::jsonb WHERE id=$1`,
    [first.id, target.id, target.id.toUpperCase()],
  );
  await f.pool.query('UPDATE mio_drama_shots SET image_prompt=$2 WHERE id=$1', [
    textOnly.id,
    mention.toUpperCase(),
  ]);
  const audio = await f.uploadOriginal('对白.mp3', 'audio/mpeg', Buffer.from('audio fixture'));
  await f.pool.query(
    `UPDATE mio_drama_shots SET dialogues=jsonb_set(dialogues,'{0}',dialogues->0 || $2::jsonb) WHERE id=$1`,
    [unbound.id, { subjectId: target.id.toUpperCase(), frozenAudioAssetId: audio }],
  );
  await f.pool.query(
    `INSERT INTO mio_drama_shot_audio_clips(owner_id,project_id,shot_id,asset_id,dialogue_index,voice_ref,transcript)
     VALUES($1,$2,$3,$4,0,$5,'保留对白')`,
    [f.owner.userId, unbound.projectId, unbound.id, audio, randomUUID()],
  );
  const current = await read(board);
  const history = await read(historical);
  const untouched = await read(third + '/storyboard');
  const path = '/api/v1/drama-subjects/' + target.id;
  expect(
    await json(await call(path, { baseRevision: target.revision + 1 }, 'DELETE'), 409),
  ).toMatchObject({ error: { code: 'REVISION_CONFLICT' } });
  expect(await read(board)).toEqual(current);
  await json(await call(path, { baseRevision: target.revision }, 'DELETE'));

  const flattened = fields(target.name);
  const updated = await read(board);
  expect(updated).toEqual({
    set: { ...current.set, revision: current.set.revision + 1 },
    shots: [
      { ...current.shots[0], ...flattened, revision: current.shots[0]!.revision + 1 },
      { ...current.shots[1], subjectIds: [], revision: 2 },
      current.shots[2],
    ],
  });
  expect(await read(historical)).toEqual({
    set: { ...history.set, revision: history.set.revision + 1 },
    shots: [{ ...history.shots[0], ...flattened, revision: first.revision + 1 }],
  });
  expect(await read(third + '/storyboard')).toEqual(untouched);
  const lines = await read(second + '/storyboard');
  expect(lines).toMatchObject({
    set: { revision: 3 },
    shots: [
      { id: unbound.id, revision: 2, subjectIds: [], audioClips: [{ assetId: audio }] },
      { id: textOnly.id, revision: 2, subjectIds: [], imagePrompt: target.name },
    ],
  });
  expect(lines.shots[0]!.dialogues).toEqual(unbound.dialogues);
  expect(
    (await f.pool.query('SELECT dialogues FROM mio_drama_shots WHERE id=$1', [unbound.id])).rows,
  ).toEqual([{ dialogues: [{ ...unbound.dialogues[0], frozenAudioAssetId: audio }] }]);
  await json(
    await call(historical + '/restore', { ...requestId(), baseSetRevision: updated.set.revision }),
    201,
  );
  expect((await read(board)).shots[0]).toMatchObject({ id: first.id, ...flattened });
});

it('keeps candidates and generation snapshots and allows editing and regenerating after deletion without accepting bad references', async () => {
  const { projectPath, episodePath, board } = await projectEpisode();
  const role = await json<{ id: string; revision: number }>(
    await call(projectPath + '/subjects', { ...requestId(), kind: 'character', name: '小雨' }),
    201,
  );
  const prompt = `@[${role.id}]走过石桥`;
  const shot = await json<ShotRow>(
    await call(episodePath + '/shots', { ...requestId(), ...defaults, imagePrompt: prompt }),
    201,
  );
  const path = shotPath(shot.id);
  const modelRef = await f.imageModel();
  const generate = async (baseRevision: number) => {
    const task = await json<{ id: string }>(
      await call(path + '/image-generations', {
        ...requestId(),
        baseRevision,
        modelRef,
        parameters: { n: 1 },
      }),
      202,
    );
    await expect
      .poll(async () => json(await call(projectPath + '/tasks/' + task.id)), { timeout: 8000 })
      .toMatchObject({ state: 'succeeded', output: [{ shotId: shot.id, status: 'succeeded' }] });
  };
  const video = await f.uploadOriginal('视频.mp4', 'video/mp4', Buffer.from('video fixture'));
  await json(
    await call(path + '/candidates', {
      ...requestId(),
      baseRevision: shot.revision,
      mediaType: 'video',
      source: 'project_upload',
      assetId: video,
    }),
    201,
  );
  await generate(shot.revision + 1);
  const candidates = await json<{ revision: number; items: unknown[] }>(
    await call(path + '/candidates'),
  );
  expect(candidates.items).toMatchObject([
    { mediaType: 'video', assetId: video },
    { mediaType: 'image', generation: expect.any(Object), displayPrompt: '@小雨走过石桥' },
  ]);
  await json(
    await call('/api/v1/drama-subjects/' + role.id, { baseRevision: role.revision }, 'DELETE'),
  );
  const baseRevision = candidates.revision + 1;
  expect(await json(await call(path + '/candidates'))).toEqual({
    ...candidates,
    revision: baseRevision,
  });
  const patch = (fields: object) =>
    call(path, { ...requestId(), baseRevision, ...fields }, 'PATCH');
  expect(await json(await patch({ imagePrompt: '@[R01]' }), 400)).toMatchObject({
    error: { code: 'SHOT_REFERENCE_INVALID' },
  });
  expect(await json(await patch({ imagePrompt: prompt }), 404)).toMatchObject({
    error: { code: 'SUBJECT_NOT_FOUND' },
  });
  const saved = await json<ShotRow>(await patch({ lighting: '夕阳' }));
  expect(saved).toMatchObject({
    imagePrompt: '小雨走过石桥',
    subjectIds: [],
    revision: baseRevision + 1,
  });
  await generate(saved.revision);
  expect((await json<CurrentBoard>(await call(board))).shots[0]).toMatchObject({
    id: shot.id,
    lighting: '夕阳',
    imagePrompt: saved.imagePrompt,
    revision: saved.revision + 1,
  });
}, 30_000);

it('replays a normalized no-op PATCH without advancing either revision and still checks voices', async () => {
  const { projectPath, episodePath, board } = await projectEpisode();
  const subject = await json<{ id: string }>(
    await call(projectPath + '/subjects', { ...requestId(), kind: 'character', name: '阿青' }),
    201,
  );
  const voiceRef = await f.voice();
  const creationForm = {
    references: [],
    lastFrameAssetId: null,
    firstFrameAssetId: null,
    videoFramePrompt: '',
  };
  const fields = {
    ...defaults,
    description: '@[' + subject.id + '] 入场。',
    lighting: '晨光',
    ambientSound: '虫鸣',
    dialogues: [{ text: '早上好。', voiceRef, speaker: '阿青' }],
    imagePrompt: '日出',
    videoPrompt: '走近',
    subjectIds: [],
    creationForm,
    shotGoal: '登场',
    emotionalTone: '轻松',
    soundEffects: ['脚步', '敲门'],
    bgmMood: '明快',
  };
  const shot = await json<ShotRow>(
    await call(episodePath + '/shots', { ...requestId(), ...fields }),
    201,
  );
  expect(shot.subjectIds).toEqual([subject.id]);
  await json(
    await call(episodePath + '/shots', {
      ...requestId(),
      ...defaults,
      shotNumber: 2,
      baseRevision: 1,
    }),
    201,
  );
  const patch = (input: object) => call(shotPath(shot.id), input, 'PATCH');
  const noChange = { ...requestId(), ...fields, baseRevision: shot.revision };
  const original = { ...shot, setRevision: 2 };
  expect(await json(await patch(noChange))).toEqual(original);
  expect(await json(await patch({ ...noChange, ...requestId() }))).toEqual(original);
  expect(await json(await call(board))).toMatchObject({ set: { revision: 2 } });
  await f.pool.query('UPDATE mio_provider_voices SET present=false WHERE id=$1', [voiceRef]);
  expect(await json(await patch({ ...noChange, ...requestId() }), 409)).toMatchObject({
    error: { code: 'VOICE_UNAVAILABLE' },
  });
  const change = {
    ...requestId(),
    baseRevision: shot.revision,
    creationForm: { ...creationForm, imagePromptOverride: null },
  };
  expect(await json(await patch(change))).toMatchObject({
    creationForm: change.creationForm,
    revision: 2,
    setRevision: 3,
  });
  expect(await json(await patch({ ...change, ...requestId() }), 409)).toMatchObject({
    error: { code: 'REVISION_CONFLICT' },
  });
  expect(await json(await patch(noChange))).toEqual(original);
  expect(
    await json(await patch({ ...requestId(), baseRevision: 2, soundEffects: ['敲门', '脚步'] })),
  ).toMatchObject({
    revision: 3,
    setRevision: 4,
  });
});

it('converges a legacy double final, restores the workbook after history purge and copies only adopted media and draft slots', async () => {
  const { board, episode, episodePath, project, projectPath } = await projectEpisode();
  const source = await f.uploadOriginal(
    '单集.xlsx',
    xlsx,
    storyboardWorkbook([{ name: '07.工作簿片名', rows: [storyboardHeaders, storyboardShotRow] }]),
  );
  const admitted = { ...requestId(), assetId: source };
  const imported = await json<{ set: StoryboardSetRow; source: { id: string } }>(
    await call(board + '/imports', admitted),
    201,
  );
  expect(imported.set).toMatchObject({ version: 1, revision: 1, episodeId: episode.id });
  expect(await json(await call(board + '/imports', admitted), 201)).toEqual(imported);
  expect(
    await json(await call(board + '/imports', { ...requestId(), assetId: source }), 409),
  ).toMatchObject({ error: { code: 'REVISION_CONFLICT' } });
  expect(
    (
      await f.pool.query(
        'SELECT holder_type FROM mio_asset_holders WHERE asset_id=$1 ORDER BY holder_type',
        [source],
      )
    ).rows,
  ).toEqual([{ holder_type: 'drama_project:' + project.id }]);

  const assetId = await f.uploadOriginal('历史定稿.png', 'image/png', Buffer.from('ready image'));
  const firstFrame = await f.asset();
  const pendingCandidate = await f.asset();
  const video = await f.uploadOriginal('已有视频.mp4', 'video/mp4', Buffer.from('ready fixture'));
  const foreign = await f.asset(f.other.userId);
  const shot = (await json<CurrentBoard>(await call(board))).shots[0]!;
  const path = shotPath(shot.id);
  const form: CreationForm = {
    videoFramePrompt: '',
    firstFrameAssetId: firstFrame,
    lastFrameAssetId: null,
    references: [
      { assetId, mediaType: 'image', role: '' },
      { assetId: video, mediaType: 'video' },
    ],
  };
  const history = await transaction(f.pool, (client) =>
    registerAssetHistory(client, {
      ownerId: f.owner.userId,
      producerKind: 'image',
      businessTaskId: randomUUID(),
      outputIndex: 0,
      assetId,
      mediaType: 'image',
      completedAt: new Date().toISOString(),
      outputKind: 'generation',
      displayPrompt: '',
      transcript: null,
      sourceLabel: '分镜图',
      sourceSnapshot: {},
      context: { projectId: project.id, contextType: 'drama_shot', contextId: shot.id },
      width: null,
      height: null,
      durationSeconds: null,
    }),
  );
  await f.pool.query("UPDATE mio_drama_shots SET director_meta='{}' WHERE id=$1", [shot.id]);
  expect((await json<CurrentBoard>(await call(board))).shots[0]).toMatchObject(
    shotDirectorMeta({}),
  );
  const director = {
    shotGoal: '交代场景中的来客',
    emotionalTone: '惊讶到放松',
    soundEffects: ['木门转轴轻响', '鞋跟碰到石阶'],
    bgmMood: '低弦渐弱',
  };
  const dialogue = { speaker: '旁白', text: '门打开了。', speed: 2, emotion: '平静' };
  const update = {
    ...requestId(),
    baseRevision: 1,
    creationForm: form,
    ...director,
    dialogues: [dialogue],
  };
  const updated = await json(await call(path, update, 'PATCH'));
  expect(updated).toMatchObject({ ...director, dialogues: [dialogue] });
  expect(await json(await call(path, update, 'PATCH'))).toEqual(updated);
  expect(
    (await f.pool.query('SELECT director_meta FROM mio_drama_shots WHERE id=$1', [shot.id])).rows,
  ).toEqual([{ director_meta: director }]);
  const add = (id: string, mediaType: 'image' | 'video', baseRevision: number) =>
    call(path + '/candidates', {
      ...requestId(),
      baseRevision,
      assetId: id,
      mediaType,
      source: 'project_upload',
    });
  expect(await json(await add(foreign, 'image', 2), 404)).toMatchObject({
    error: { code: 'ASSET_NOT_FOUND' },
  });
  expect(await json(await add(video, 'image', 2), 404)).toMatchObject({
    error: { code: 'ASSET_NOT_FOUND' },
  });
  const imageCandidate = await json<{ id: string }>(await add(assetId, 'image', 2), 201);
  const videoCandidate = await json<{ id: string }>(await add(video, 'video', 3), 201);
  await json(await add(pendingCandidate, 'image', 4), 201);
  const selected = (
    mediaType: 'image' | 'video',
    candidateId: string | null,
    baseRevision: number,
  ) =>
    call(
      path + '/final',
      {
        ...requestId(),
        baseRevision,
        mediaType,
        ...(candidateId === null ? {} : { candidateId }),
      },
      candidateId === null ? 'DELETE' : 'PUT',
    );
  // Reproduce an existing row that predates exclusive selection in the isolated schema.
  await f.pool.query(
    'UPDATE mio_drama_shots SET final_image_candidate_id=$2,final_video_candidate_id=$3 WHERE id=$1',
    [shot.id, imageCandidate.id, videoCandidate.id],
  );
  expect((await json<CurrentBoard>(await call(board))).shots[0]).toMatchObject({
    finalImageAssetId: assetId,
    finalVideoAssetId: video,
    creationForm: form,
  });
  await json(await selected('image', imageCandidate.id, 5));
  const imageFinal = { finalImageCandidateId: imageCandidate.id, finalVideoCandidateId: null };
  expect(await json(await call(path + '/candidates'))).toMatchObject(imageFinal);
  await json(await selected('video', null, 6));
  expect(await json(await call(path + '/candidates'))).toMatchObject(imageFinal);
  expect(await json(await selected('image', null, 7))).toEqual({
    shotId: shot.id,
    mediaType: 'image',
    candidateId: null,
    revision: 8,
  });
  expect(await json(await call(path + '/candidates'))).toMatchObject({
    finalImageCandidateId: null,
    finalVideoCandidateId: null,
    items: expect.arrayContaining([
      expect.objectContaining({ id: imageCandidate.id }),
      expect.objectContaining({ id: videoCandidate.id }),
    ]),
  });
  await json(await selected('image', imageCandidate.id, 8));

  const historyId = history.historyId;
  await json(
    await call('/api/v1/asset-history/deletions', {
      ...requestId(),
      historyIds: [historyId],
    }),
  );
  // Establish the equivalent post-purge fixture through isolated PG. U3 is not part of this phase.
  await transaction(f.pool, async (client) => {
    const batchId = (
      await client.query<{ id: string }>(
        'SELECT recycle_batch_id AS id FROM mio_asset_history WHERE id=$1 AND state=$2',
        [historyId, 'recycled'],
      )
    ).rows[0]!.id;
    await client.query("UPDATE mio_asset_history SET state='purged',asset_id=NULL WHERE id=$1", [
      historyId,
    ]);
    await client.query("UPDATE mio_recycle_batches SET state='purged' WHERE id=$1", [batchId]);
    await client.query('DELETE FROM mio_recycle_members WHERE owner_id=$1 AND batch_id=$2', [
      f.owner.userId,
      batchId,
    ]);
    await client.query(
      "DELETE FROM mio_asset_holders WHERE owner_id=$1 AND holder_type='recycle_batch' AND holder_id=$2",
      [f.owner.userId, batchId],
    );
  });
  const resolve = async (projectId: string, assetIds: string[]) =>
    json(
      await call('/api/v1/assets/resolve', {
        dramaProjectId: projectId,
        assetIds,
      }),
    );
  expect(await resolve(project.id, [assetId, video, firstFrame])).toMatchObject({
    assets: [assetId, video, firstFrame].map((id) => ({ assetId: id, available: true })),
  });
  expect(await json(await call(path + '/generation-history'))).toMatchObject({ items: [] });
  const before = await json<CurrentBoard>(await call(board));
  expect(await json(await call(projectPath + '/overview'))).toMatchObject({
    media: { shots: [{ shotId: shot.id, imageAssetId: assetId, videoAssetId: null }] },
  });
  const sourceForDownload = (id: string) => ({
    kind: 'business_reference',
    assetId: id,
    context: { type: 'drama_project', id: project.id },
    positionId: `episode/${episode.id}/shot-candidate/${shot.id}`,
  });
  const items = [assetId, video].map(sourceForDownload);
  expect(
    await json(await call('/api/v1/downloads/manifest', { dramaProjectId: project.id })),
  ).toMatchObject({ files: [{ assetId, source: items[0] }] });
  const manifest = await json<{ files: unknown[] }>(
    await call('/api/v1/downloads/manifest', { items }),
  );
  expect(manifest.files).toHaveLength(2);
  expect(manifest.files).toEqual(
    expect.arrayContaining(
      items.map((source) =>
        expect.objectContaining({
          assetId: source.assetId,
          source,
          downloadUrl: expect.stringContaining('attachment'),
        }),
      ),
    ),
  );
  expect(
    await json(await call('/api/v1/downloads/manifest', { items }, 'POST', f.other.cookie), 404),
  ).toMatchObject({
    error: { code: 'ASSET_NOT_FOUND' },
  });
  const replacement = await f.uploadOriginal(
    '新版.xlsx',
    xlsx,
    storyboardWorkbook([{ name: '第二版本', rows: [storyboardHeaders, storyboardShotRow] }]),
  );
  const reimported = await json<{ set: StoryboardSetRow }>(
    await call(board + '/imports', {
      ...requestId(),
      assetId: replacement,
      baseSetRevision: before.set.revision,
    }),
    201,
  );
  expect(reimported.set).toMatchObject({ version: 2, revision: before.set.revision + 1 });
  const newest = await json<CurrentBoard>(await call(board));
  expect(newest.shots[0]).toMatchObject({ finalImageAssetId: null, finalVideoAssetId: null });
  expect(
    await json(await selected('video', videoCandidate.id, before.shots[0]!.revision), 409),
  ).toMatchObject({ error: { code: 'STORYBOARD_NOT_CURRENT' } });
  const versionPath = board + '/versions/' + imported.set.id;
  const observedRequests = f.modelRequests.length;
  expect(await json(await call(versionPath))).toEqual({
    set: { ...before.set, isCurrent: false },
    shots: before.shots,
  });
  expect(await resolve(project.id, [assetId, video])).toMatchObject({
    assets: [assetId, video].map((id) => ({
      assetId: id,
      available: true,
      downloadUrl: expect.any(String),
    })),
  });
  expect(await json(await call(versionPath, undefined, 'GET', f.other.cookie), 404)).toMatchObject({
    error: { code: 'STORYBOARD_VERSION_NOT_FOUND' },
  });
  const otherEpisode = await json<EpisodeRow>(
    await call(projectPath + '/episodes', { ...requestId(), episodeNumber: 2, title: '第二集' }),
    201,
  );
  expect(
    await json(
      await call(
        `/api/v1/drama-episodes/${otherEpisode.id}/storyboard/versions/${imported.set.id}`,
      ),
      404,
    ),
  ).toMatchObject({ error: { code: 'STORYBOARD_VERSION_NOT_FOUND' } });
  expect(await json(await call(board))).toEqual(newest);
  expect(f.modelRequests).toHaveLength(observedRequests);
  const restorePath = versionPath + '/restore';
  expect(
    await json(
      await call(restorePath, {
        ...requestId(),
        baseSetRevision: before.set.revision,
      }),
      409,
    ),
  ).toMatchObject({ error: { code: 'REVISION_CONFLICT' } });
  await json(
    await call(restorePath, { ...requestId(), baseSetRevision: newest.set.revision }),
    201,
  );
  const restored = await json<CurrentBoard>(await call(board));
  expect(restored.set).toMatchObject({
    id: imported.set.id,
    version: 1,
    revision: newest.set.revision + 1,
  });
  expect(restored.shots[0]).toMatchObject({
    ...director,
    dialogues: [dialogue],
    id: shot.id,
    creationForm: form,
    ...imageFinal,
    finalImageAssetId: assetId,
    finalVideoAssetId: null,
  });
  expect(
    await json(
      await call(
        path,
        {
          ...requestId(),
          baseRevision: before.shots[0]!.revision,
          description: 'stale',
        },
        'PATCH',
      ),
      409,
    ),
  ).toMatchObject({ error: { code: 'REVISION_CONFLICT' } });

  const copy = await json<OperationRow>(
    await call(projectPath + '/copies', {
      ...requestId(),
      baseRevision: project.revision,
    }),
    202,
  );
  await expect
    .poll(
      async () =>
        (await json<OperationRow>(await call('/api/v1/drama-operations/' + copy.id))).state,
    )
    .toBe('succeeded');
  const copyEpisodes = await json<{ items: EpisodeRow[] }>(
    await call('/api/v1/drama-projects/' + copy.projectId + '/episodes'),
  );
  const copyBoard = await json<CurrentBoard>(
    await call('/api/v1/drama-episodes/' + copyEpisodes.items[0]!.id + '/storyboard'),
  );
  expect(copyBoard.shots[0]).toMatchObject({
    ...director,
    dialogues: [dialogue],
    creationForm: form,
    finalImageAssetId: assetId,
    finalVideoAssetId: null,
  });
  expect(copyBoard.shots[0]!.id).not.toBe(shot.id);
  expect(await json(await call(shotPath(copyBoard.shots[0]!.id) + '/candidates'))).toMatchObject({
    finalImageCandidateId: copyBoard.shots[0]!.finalImageCandidateId,
    finalVideoCandidateId: null,
    items: [{ id: copyBoard.shots[0]!.finalImageCandidateId, assetId }],
  });
  expect(
    await resolve(copy.projectId, [assetId, video, firstFrame, pendingCandidate, source]),
  ).toMatchObject({
    assets: [assetId, video, firstFrame, pendingCandidate, source].map((id) => ({
      assetId: id,
      available: id !== pendingCandidate,
    })),
  });
  // A candidate read that starts before a concurrent deletion sees one consistent version.
  const entered = Promise.withResolvers<void>();
  const proceed = Promise.withResolvers<void>();
  const store = f.dramaStore.storyboards;
  const originalFind = store.findShot.bind(store);
  const holdRead = vi.spyOn(store, 'findShot').mockImplementationOnce(async (...args) => {
    const loaded = await originalFind(...args);
    entered.resolve();
    await proceed.promise;
    return loaded;
  });
  const pendingRead = call(path + '/candidates');
  try {
    await entered.promise;
    await json(
      await call(
        path + '/candidates/' + imageCandidate.id,
        {
          baseRevision: restored.shots[0]!.revision,
        },
        'DELETE',
      ),
    );
  } finally {
    proceed.resolve();
    holdRead.mockRestore();
  }
  expect(await json(await pendingRead)).toMatchObject({
    finalImageCandidateId: imageCandidate.id,
    items: expect.arrayContaining([expect.objectContaining({ id: imageCandidate.id })]),
  });
  expect(await json(await call(path + '/candidates'))).toMatchObject({
    finalImageCandidateId: null,
    finalVideoCandidateId: null,
    items: expect.arrayContaining([expect.objectContaining({ id: videoCandidate.id })]),
  });
  const episodeList = await json<{ items: EpisodeRow[] }>(await call(projectPath + '/episodes'));
  await json(await call(episodePath, { baseRevision: episodeList.items[0]!.revision }, 'DELETE'));
  expect(await resolve(project.id, [source, replacement, firstFrame])).toMatchObject({
    assets: [source, replacement, firstFrame].map((id) => ({ assetId: id, available: false })),
  });
  expect(
    (
      await f.pool.query('SELECT id FROM mio_drama_script_sources WHERE episode_id=$1', [
        episode.id,
      ])
    ).rowCount,
  ).toBe(0);
  expect(await resolve(copy.projectId, [assetId, source])).toMatchObject({
    assets: [assetId, source].map((id) => ({ assetId: id, available: true })),
  });
  expect(
    (
      await f.pool.query('SELECT state,source_deleted FROM mio_asset_history WHERE id=$1', [
        historyId,
      ])
    ).rows,
  ).toEqual([{ state: 'purged', source_deleted: true }]);
});

it('persists uploaded and library shot references on creationForm and candidates', async () => {
  const { episodePath, board } = await projectEpisode();
  const shot = await json<ShotRow>(
    await call(episodePath + '/shots', { ...requestId(), ...defaults }),
    201,
  );
  const uploaded = await f.asset();
  const selected = await f.asset();
  const patched = await json<ShotRow>(
    await call(
      shotPath(shot.id),
      {
        ...requestId(),
        baseRevision: shot.revision,
        creationForm: {
          ...shot.creationForm,
          references: [
            { assetId: uploaded, mediaType: 'image' },
            { assetId: selected, mediaType: 'image' },
          ],
        },
      },
      'PATCH',
    ),
  );
  expect(patched.creationForm.references.map((item) => item.assetId)).toEqual([uploaded, selected]);
  expect((await json<CurrentBoard>(await call(board))).shots[0]).toMatchObject({
    creationForm: {
      references: [
        { assetId: uploaded, mediaType: 'image' },
        { assetId: selected, mediaType: 'image' },
      ],
    },
  });
  const candidate = await json<{ assetId: string; source: string; revision: number }>(
    await call(shotPath(shot.id) + '/candidates', {
      ...requestId(),
      baseRevision: patched.revision,
      assetId: uploaded,
      mediaType: 'image',
      source: 'project_upload',
    }),
    201,
  );
  expect(candidate).toMatchObject({ assetId: uploaded, source: 'project_upload' });
  expect(
    (
      await json<{ items: { assetId: string; source: string }[] }>(
        await call(shotPath(shot.id) + '/candidates'),
      )
    ).items,
  ).toEqual([expect.objectContaining({ assetId: uploaded, source: 'project_upload' })]);
});

it('counts a shot text save once, ignoring reads, unchanged patches, conflicts and replays', async () => {
  const { project, episodePath, projectPath } = await projectEpisode();
  const shot = await json<ShotRow>(
    await call(episodePath + '/shots', { ...requestId(), ...defaults }),
    201,
  );
  const patch = (input: object) => call(shotPath(shot.id), input, 'PATCH');
  const reset = () =>
    f.pool.query(
      "UPDATE mio_drama_projects SET content_edited_at=NULL, updated_at='2000-01-01' WHERE id=$1",
      [project.id],
    );
  const edit = async () =>
    (
      await f.pool.query('SELECT content_edited_at FROM mio_drama_projects WHERE id=$1', [
        project.id,
      ])
    ).rows[0]!.content_edited_at;
  expect(await edit()).toBeInstanceOf(Date);
  await reset();
  await json(await call(projectPath));
  await json(
    await patch({ ...requestId(), baseRevision: shot.revision, description: defaults.description }),
  );
  expect(await edit()).toBeNull();
  const input = { ...requestId(), baseRevision: shot.revision, description: '只修改一行分镜文字' };
  const saved = await json(await patch(input));
  const at = await edit();
  expect(at).toBeInstanceOf(Date);
  const { items } = await json<{ items: { id: string }[] }>(
    await call('/api/v1/drama-projects?limit=100'),
  );
  expect(items.find((row) => row.id === project.id)).toMatchObject({
    revision: project.revision,
    lastActivityAt: at.toISOString(),
  });
  await reset();
  expect(await json(await patch(input))).toEqual(saved);
  await json(await patch({ ...input, ...requestId() }), 409);
  expect(await edit()).toBeNull();
});
