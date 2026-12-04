import { randomUUID } from 'node:crypto';
import sharp from 'sharp';
import { expect, vi } from 'vitest';
import type { EpisodeRow } from '../../src/drama/contracts.ts';
import type {
  ShotCandidateRow,
  ShotRow,
  StoryboardSetRow,
} from '../../src/drama/storyboard-contracts.ts';
import type { ShotImageResult } from '../../src/drama/shot-media-contracts.ts';
import type { CandidateRow, SubjectRow } from '../../src/drama/subject-contracts.ts';
import * as Providers from '../../src/providers/service.ts';
import type { ModelTransport } from '../../src/integrations/onelink/models.ts';
import { findFixtureRoute } from '../providers/fixtures/onelink-routes-fixture.ts';
import type { dramaFixture } from './fixture.ts';
import { emptyCharacterAudit, episodeDraft, scriptBlueprint } from './script-plan-fixture.ts';

type Fixture = Awaited<ReturnType<typeof dramaFixture>>;
const taskPath = (project: string, taskId: string) => `${project}/tasks/${taskId}`;

async function milestoneModels(f: Fixture) {
  const chat = await f.chat();
  const provider = vi.mocked(Providers.createProviderService).mock.results.at(-1)!
    .value as ReturnType<typeof Providers.createProviderService>;
  const portrait = 'gpt-image-2';
  const withReference = 'doubao-seedream-4.5';
  const transport: ModelTransport = f.providerTransport;
  vi.mocked(transport).mockResolvedValueOnce(
    Response.json({ data: [chat.modelId, portrait, withReference].map((id) => ({ id })) }),
  );
  await provider.discover(chat.actor);
  await provider.importRoutes([
    findFixtureRoute(portrait, 'image.generate'),
    findFixtureRoute(withReference, 'image.generate'),
  ]);
  const { items } = await provider.catalog(chat.actor, 'image');
  return {
    chat: chat.modelRef,
    portrait: items.find(({ modelId }) => modelId === portrait)!.modelRef,
    withReference: items.find(({ modelId }) => modelId === withReference)!.modelRef,
  };
}

export async function runStoryboardMilestone(f: Fixture): Promise<void> {
  const models = await milestoneModels(f);
  async function call<T>(
    path: string,
    body?: unknown,
    method?: string,
    status = body === undefined || method === 'PUT' ? 200 : 201,
  ): Promise<T> {
    const response = await f.api(path, body, f.owner.cookie, method);
    expect(response.status, await response.clone().text()).toBe(status);
    return response.json() as Promise<T>;
  }
  const { id: projectId } = await call<{ id: string }>('/api/v1/drama-projects', {
    requestId: randomUUID(),
    name: '雨夜线索',
    visualStyle: '水墨',
    aspectRatio: '16:9',
    creationMode: 'dialogue',
  });
  const project = `/api/v1/drama-projects/${projectId}`;
  const script = `${project}/script`;
  async function submit<T = unknown>(
    path: string,
    body: object,
  ): Promise<{ id: string; settledRevision: number; output: T }> {
    const admitted = await call<{ id: string }>(
      path,
      { requestId: randomUUID(), ...body },
      'POST',
      202,
    );
    const read = () =>
      call<{
        id: string;
        state: string;
        errorCode: string | null;
        settledRevision: number;
        output: T;
      }>(taskPath(project, admitted.id));
    let result: Awaited<ReturnType<typeof read>> | undefined;
    await vi.waitFor(
      async () => {
        result = await read();
        expect(['running', 'pending']).not.toContain(result.state);
      },
      { timeout: 8000, interval: 50 },
    );
    expect(result).toMatchObject({ state: 'succeeded', errorCode: null });
    return result!;
  }

  const text = '阿青带着折伞穿过雨巷，在石桥上捡到纸条。她循线到渡口，回家向祖母讲述这一夜。';
  const written = await call<{ revision: number; text: string }>(
    `${script}/text`,
    {
      requestId: randomUUID(),
      baseRevision: 1,
      text,
    },
    'PUT',
  );
  expect(written.text).toBe(text);
  const summaries = [
    { title: '雨巷', summary: '桥上出现纸条。', text: '阿青从石桥上拾起纸条。' },
    { title: '渡口', summary: '顺着纸条找到渡口。', text: '阿青来到渡口调查线索。' },
    { title: '回家', summary: '祖母听到奇遇。', text: '阿青回家向祖母讲述这一夜。' },
  ];
  const drafts = summaries.map(({ title, text }, index) => ({
    ...episodeDraft(index + 1),
    title,
    text,
  }));
  f.respond(JSON.stringify(scriptBlueprint));
  f.respond(emptyCharacterAudit);
  f.respond(
    JSON.stringify({
      episodes: drafts.map(({ text, ...outline }, index) => {
        void text;
        return { episodeNumber: index + 1, ...outline };
      }),
    }),
  );
  for (const draft of drafts) f.respond(JSON.stringify(draft));
  const confirmation = await submit(`${script}/confirm`, {
    baseRevision: written.revision,
    episodeCount: 3,
    modelRef: models.chat,
  });
  const published = await call<{ revision: number; stage: string }>(`${script}/structure/publish`, {
    requestId: randomUUID(),
    baseRevision: confirmation.settledRevision,
    impactPolicy: 'preserve_downstream',
  });
  expect(published.stage).toBe('published');
  const { items: episodes } = await call<{ items: EpisodeRow[] }>(`${project}/episodes`);
  expect(episodes.map(({ title, status }) => [title, status])).toEqual(
    summaries.map(({ title }) => [title, 'scripted']),
  );
  const firstEpisode = episodes[0]!;
  for (const { text } of drafts) {
    f.respond(
      JSON.stringify({
        subjects: [
          {
            kind: 'character',
            name: '阿青',
            description: '撑折伞的青年人',
            attributes: { appearance: '青色长衫' },
            displayPrompt: '穿青色长衫的阿青立于雨巷',
            artStyle: '',
            constraint: '',
            episodeRefs: ['E01'],
            evidence: [text],
            aliases: [],
          },
        ],
      }),
    );
  }
  for (let index = 0; index < episodes.length; index++) {
    f.respond('{"missingCharacters":[]}');
  }
  const fittedAppearance =
    '黑发齐耳，眉毛平直，左侧衣襟缝有暗纹。青色长衫是旧棉布，袖口略深，掌心撑一把带竹骨的灰布折伞。'.repeat(
      4,
    );
  f.respond(JSON.stringify({ items: [{ ref: 'S01', displayPrompt: fittedAppearance }] }));
  await submit(`${script}/extract-subjects`, {
    sourceRevision: published.revision,
    episodeIds: episodes.map(({ id }) => id),
    modelRef: models.chat,
  });
  const { items: subjects } = await call<{ items: SubjectRow[] }>(
    `${project}/subjects?kind=character&episodeId=${firstEpisode.id}`,
  );
  expect(subjects).toMatchObject([{ name: '阿青', displayPrompt: fittedAppearance }]);
  const subject = subjects[0]!;
  const subjectPath = `/api/v1/drama-subjects/${subject.id}`;
  await submit(`${subjectPath}/generations`, {
    baseRevision: subject.revision,
    modelRef: models.portrait,
    parameters: { n: 1 },
  });
  const { items: portraits } = await call<{ items: CandidateRow[] }>(`${subjectPath}/candidates`);
  expect(portraits).toMatchObject([{ source: 'generated' }]);
  const portrait = portraits[0]!;
  const subjectAfterGeneration = await call<SubjectRow>(subjectPath);
  await call(
    `${subjectPath}/primary`,
    { baseRevision: subjectAfterGeneration.revision, candidateId: portrait.id },
    'PUT',
  );

  const storyboard = `/api/v1/drama-episodes/${firstEpisode.id}/storyboard`;
  f.respond(
    JSON.stringify({
      schema: 'mio.drama.storyboard.v1',
      shots: [
        {
          description:
            '@[R01]在石桥栏杆旁折起伞沿，低头弯腰拾起纸条。她戒备地向身后张望，前景露出湿石台，河面在后景，结束时纸条停在左手掌心。',
          framing: '近景',
          cameraMotion: '固定机位',
          angle: '平视拍摄',
          composition: '三分法构图',
          lighting:
            '路灯从桥上右后方打下暖色硬光，河面反射冷色辅光，湿石板亮出一条斜线，栏杆在人物左脚旁投下长影。',
          ambientSound: '雨声',
          dialogues: [],
          imagePrompt:
            '特写定格在@[R01]弯腰捡纸条时，她穿深色长袖雨衣，前景有湿石台和白纸，背景是雨雾笼罩的石桥和河面，路灯暖光从右后方勾亮她的肩线。',
          videoPrompt:
            '镜头缓慢推向石台，@[R01]抬起折伞，湿石板上的雨点跳动，她弯腰把纸条捡起，最后把纸条放到左手掌心。暖色路灯从右后照进画面，雨声持续。',
          durationSeconds: 5,
          shotGoal: '展示主人公在石桥上拿到纸条',
          emotionalTone: '小心试探',
          soundEffects: [],
          bgmMood: '',
        },
      ],
    }),
  );
  await submit(`${storyboard}/generations`, { modelRef: models.chat });
  const current = await call<{ set: StoryboardSetRow; shots: ShotRow[] }>(storyboard);
  expect(current).toMatchObject({ set: { version: 1 }, shots: [{ subjectIds: [subject.id] }] });
  const shot = current.shots[0]!;
  const shotPath = `/api/v1/drama-shots/${shot.id}`;
  const jpeg = await sharp({ create: { width: 3, height: 2, channels: 3, background: '#314759' } })
    .jpeg()
    .toBuffer();
  const requestsBefore = f.imageTransport.mock.calls.length;
  f.imageTransport.mockResolvedValueOnce(
    Response.json({ data: [{ b64_json: jpeg.toString('base64') }] }),
  );
  const image = await submit<readonly ShotImageResult[]>(`${shotPath}/image-generations`, {
    baseRevision: shot.revision,
    modelRef: models.withReference,
    parameters: { n: 1 },
  });
  expect(image.output).toMatchObject([{ shotId: shot.id, status: 'succeeded' }]);
  expect(f.imageTransport.mock.calls.length - requestsBefore).toBe(1);
  const supplierBody = JSON.parse(String(f.imageTransport.mock.calls[requestsBefore]![1]?.body));
  const { raw_key: rawKey, content_type: contentType } = (
    await f.pool.query<{ raw_key: string; content_type: string }>(
      'SELECT raw_key,content_type FROM mio_assets WHERE id=$1 AND owner_id=$2',
      [portrait.assetId, f.owner.userId],
    )
  ).rows[0]!;
  const portraitBytes = f.stored.get(rawKey)!.bytes;
  expect(supplierBody.image).toBe(`data:${contentType};base64,${portraitBytes.toString('base64')}`);
  const imageJob = (
    await f.pool.query<{ command: { input: { images: { assetId: string }[] } } }>(
      'SELECT command FROM mio_image_jobs WHERE id=$1 AND owner_id=$2',
      [image.output[0]!.jobId, f.owner.userId],
    )
  ).rows[0]!;
  expect(imageJob.command.input.images.map(({ assetId }) => assetId)).toEqual([portrait.assetId]);
  const { items: candidates } = await call<{ items: ShotCandidateRow[] }>(`${shotPath}/candidates`);
  expect(candidates.map(({ id }) => id)).toEqual(image.output[0]!.candidateIds);

  const readWorkspace = () =>
    Promise.all([
      call(script),
      call(`${project}/episodes`),
      call<SubjectRow>(subjectPath),
      call(storyboard),
      call(`${shotPath}/candidates`),
    ]);
  const beforeRefresh = await readWorkspace();
  expect(beforeRefresh[2]).toMatchObject({ primaryCandidateId: portrait.id });
  await f.reload();
  expect(await readWorkspace()).toEqual(beforeRefresh);
  // Move the only references into the dialogue, then prove that copying keeps them actionable.
  const latest = (await call<{ shots: ShotRow[] }>(storyboard)).shots[0]!;
  const withDialogue = await call<ShotRow>(
    shotPath,
    {
      requestId: randomUUID(),
      baseRevision: latest.revision,
      description: '石桥上的对白',
      imagePrompt: '',
      videoPrompt: '',
      subjectIds: [],
      dialogues: [{ speaker: '@[' + subject.id + ']', text: '沿桥找到 @[' + subject.id + ']' }],
    },
    'PATCH',
    200,
  );
  expect(withDialogue.subjectIds).toEqual([subject.id]);
  const copied = await call<{ id: string; projectId: string }>(
    project + '/copies',
    { requestId: randomUUID(), baseRevision: 1 },
    'POST',
    202,
  );
  await vi.waitFor(
    async () => {
      expect(await call('/api/v1/drama-operations/' + copied.id)).toMatchObject({
        state: 'succeeded',
      });
    },
    { timeout: 8000, interval: 50 },
  );
  const target = '/api/v1/drama-projects/' + copied.projectId;
  const { items: targetEpisodes } = await call<{ items: EpisodeRow[] }>(target + '/episodes');
  const { items: targetSubjects } = await call<{ items: SubjectRow[] }>(target + '/subjects');
  const targetSubject = targetSubjects[0]!;
  expect(targetSubject.id).not.toBe(subject.id);
  const targetBoard = '/api/v1/drama-episodes/' + targetEpisodes[0]!.id + '/storyboard';
  const copiedShot = (await call<{ shots: ShotRow[] }>(targetBoard)).shots[0]!;
  expect(copiedShot).toMatchObject({
    subjectIds: [targetSubject.id],
    dialogues: [
      {
        speaker: '@[' + targetSubject.id + ']',
        text: '沿桥找到 @[' + targetSubject.id + ']',
      },
    ],
  });
  f.imageTransport.mockResolvedValueOnce(
    Response.json({ data: [{ b64_json: jpeg.toString('base64') }] }),
  );
  const copyImage = await call<{ id: string }>(
    '/api/v1/drama-shots/' + copiedShot.id + '/image-generations',
    {
      requestId: randomUUID(),
      baseRevision: copiedShot.revision,
      modelRef: models.withReference,
      parameters: { n: 1 },
    },
    'POST',
    202,
  );
  const frozen = (
    await f.pool.query<{ input: { targets: { parameters: { imageAssetIds: string[] } }[] } }>(
      'SELECT input FROM mio_drama_tasks WHERE id=$1',
      [copyImage.id],
    )
  ).rows[0]!;
  expect(frozen.input.targets[0]!.parameters.imageAssetIds).toEqual([portrait.assetId]);
  await vi.waitFor(
    async () => {
      expect(await call(taskPath(target, copyImage.id))).toMatchObject({ state: 'succeeded' });
    },
    { timeout: 8000, interval: 50 },
  );
  const copiedBody = JSON.parse(String(f.imageTransport.mock.calls.at(-1)![1]?.body));
  expect(copiedBody.image).toBe(supplierBody.image);
}
