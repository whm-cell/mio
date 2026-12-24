import { describe, expect, it } from 'vitest';
import { migrationFixture, time, timestamps } from './transform-fixtures.ts';

const legacyDrama = {
  projectType: 'video',
  workflow: 'legacy_v1',
  name: '遗留漫剧',
  aspectRatio: '9:16',
  creationMode: 'dialogue',
  visualStyle: 'original-style',
  language: 'zh',
  ...timestamps('projects'),
};

describe('legacy drama projection', () => {
  it('retains original source labels when projecting legacy script operations', () => {
    const input = migrationFixture();
    const scriptRevisions = ['xlsx_upload', 'finalize', 'reopen', 'manual'].map((source, i) => ({
      id: input.id(),
      source,
      revision: i + 1,
      stage: 'draft',
      text: '旧剧本 ' + i,
      createdAt: time('script_revisions.created_at'),
    }));
    input.add('dramaProject', { ...legacyDrama, ownerId: input.user(), scriptRevisions });
    const plan = input.plan();
    expect(plan.dramaProjects[0]!.scriptRevisions.map((r) => r.source)).toEqual([
      'xlsx_import',
      'confirm',
      'migration',
      'manual',
    ]);
    expect(plan.archives.filter((r) => r.kind === 'script-revision-origin')).toEqual(
      scriptRevisions
        .slice(0, 3)
        .map(({ id, source }) =>
          expect.objectContaining({ sourceId: id, payload: { source, episodeId: null } }),
        ),
    );
  });

  it('synthesizes published structure and migrates sources, versions, subjects, shots and renders', () => {
    const input = migrationFixture();
    const ownerId = input.user();
    const projectId = input.id();
    const subjectId = input.id();
    const sceneId = input.id();
    const lateEpisodeId = input.id();
    const earlyEpisodeId = input.id();
    const shotId = input.id();
    const unassignedId = input.id();
    const firstSetId = input.id();
    const currentSetId = input.id();
    const compositionId = input.id();
    const styleId = input.add('style', { ownerId, name: '私有风格', profile: '风格描述' });
    const cover = input.media(ownerId, 'cover.png', 'image/png');
    const script = input.media(ownerId, 'script.pdf', 'application/pdf');
    const first = input.media(ownerId, 'subject.png', 'image/png');
    const final = input.media(ownerId, 'primary.png', 'image/png');
    const frame = input.media(ownerId, 'frame.png', 'image/png');
    const clip = input.media(ownerId, 'shot.mp4', 'video/mp4');
    const audio = input.media(ownerId, 'voice.mp3', 'audio/mpeg');
    const completed = input.media(ownerId, 'master.mp4', 'video/mp4');
    const subjectResult = input.result(ownerId, {
      assetId: first.assetId,
      source: { domain: 'drama_subject', projectId, contextId: subjectId },
      completedAt: time('subject_outputs.finished_at', null, 'unknown'),
    });
    const shotResult = input.result(ownerId, {
      assetId: clip.assetId,
      mediaType: 'video',
      outputKind: 'edit',
      source: { domain: 'drama_shot', projectId, contextId: shotId },
    });
    const renderResult = input.result(ownerId, {
      assetId: completed.assetId,
      mediaType: 'video',
      outputKind: 'export',
      source: { domain: 'drama_composition', projectId, contextId: compositionId },
    });
    const audioClipId = input.id();
    const currentVoice = input.id();
    const coverLink = input.link(cover.assetId);
    const pdfLink = input.link(script.assetId);
    const finalLink = input.link(final.assetId);
    const frameLink = input.link(frame.assetId);
    const clipLink = input.link(clip.assetId, 'result', shotResult);
    const timelineLink = input.link(clip.assetId, 'result', shotResult);
    const audioLink = input.link(audio.assetId);
    input.add('dramaProject', {
      ...legacyDrama,
      id: projectId,
      ownerId,
      projectType: null,
      cover: coverLink,
      visualStyle: 'custom:' + styleId,
      narratorVoiceRef: currentVoice,
      workspace: {
        stage: 'draft',
        text: '当前剧本',
        parsedText: '源文件解析文本',
        lastUploadedFile: { asset: pdfLink, createdAt: time('script_workspaces.last_uploaded_at') },
      },
      scriptRevisions: [
        {
          id: input.id(),
          revision: 1,
          source: 'chat',
          stage: 'dialogue',
          text: '对话中的剧本快照',
          createdAt: time('script_revisions.created_at'),
        },
        {
          id: input.id(),
          revision: 2,
          source: 'episode_snapshot',
          stage: 'published',
          episodeId: earlyEpisodeId,
          text: '分集剧本快照',
          createdAt: time('script_revisions.created_at'),
        },
      ],
      episodes: [
        {
          id: lateEpisodeId,
          episodeNumber: 1,
          title: '实际第二集',
          status: 'edited',
          createdAt: time('episodes.created_at', '2026-11-26T10:00:00Z'),
        },
        {
          id: earlyEpisodeId,
          episodeNumber: 1,
          title: '实际第一集',
          status: 'storyboarded',
          createdAt: time('episodes.created_at', '2026-11-24T16:00:00+08:00'),
        },
      ],
      storyboardVersions: [
        {
          id: firstSetId,
          episodeId: earlyEpisodeId,
          version: 1,
          isCurrent: false,
          createdAt: time('storyboard_versions.created_at'),
        },
        {
          id: currentSetId,
          episodeId: earlyEpisodeId,
          version: 2,
          isCurrent: true,
          createdAt: time('storyboard_versions.created_at'),
        },
      ],
      subjects: [
        {
          id: subjectId,
          kind: 'character',
          name: '主角',
          episodeId: lateEpisodeId,
          voiceRef: currentVoice,
          attributes: { trait: '清晰', raw: { source: true } },
          primaryImage: finalLink,
          candidates: [
            {
              id: input.id(),
              asset: input.link(first.assetId, 'result', subjectResult),
              isPrimary: true,
              createdAt: time('subject_images.created_at'),
            },
          ],
        },
        { id: sceneId, kind: 'scene', name: '未出现的场景' },
      ],
      shots: [
        {
          id: shotId,
          episodeId: earlyEpisodeId,
          versionId: currentSetId,
          sortOrder: 0,
          shotNumber: 1,
          framing: '旧景别文字',
          description: '完整文本',
          durationSeconds: 8,
          characterIds: [subjectId],
          finalImage: frameLink,
          finalVideo: clipLink,
          candidates: [
            {
              id: input.id(),
              asset: clipLink,
              isFinal: true,
              mediaType: 'video',
              createdAt: time('storyboard_candidates.created_at'),
            },
          ],
          audioClips: [
            {
              id: audioClipId,
              asset: audioLink,
              dialogueIndex: 0,
              voiceRef: currentVoice,
              transcript: '对白',
            },
          ],
          generationParameters: { oldModel: 'synthetic-model', stableSeed: 17 },
          createdAt: time('storyboards.created_at'),
        },
        {
          id: input.id(),
          episodeId: earlyEpisodeId,
          versionId: firstSetId,
          sortOrder: 0,
          shotNumber: 1,
          durationSeconds: 6,
          createdAt: time('storyboards.created_at'),
        },
        {
          id: unassignedId,
          sortOrder: 0,
          shotNumber: 1,
          durationSeconds: 3,
          createdAt: time('storyboards.created_at'),
        },
      ],
      compositions: [
        {
          id: compositionId,
          episodeId: earlyEpisodeId,
          name: '剪辑旧稿',
          resolution: '1080p',
          aspectRatio: '9:16',
          ...timestamps('compositions'),
          trackSettings: [{ kind: 'video', index: 0, isMain: true, excludeGaps: false }],
          timeline: [
            {
              kind: 'subtitle',
              track: 0,
              startSeconds: 0,
              durationSeconds: 2,
              text: '字幕',
              style: {
                positionX: 22,
                positionY: 70.25,
                textAlign: 'center',
                fontFamily: 'Microsoft YaHei',
                outlineOn: false,
                outline: 3,
              },
            },
            { kind: 'video', track: 0, startSeconds: 0, durationSeconds: 3, asset: timelineLink },
          ],
          renders: [
            {
              id: input.id(),
              version: 1,
              state: 'succeeded',
              resultId: renderResult,
              createdAt: time('composition_renders.created_at'),
              completedAt: time(
                'composition_renders.rendered_at',
                '2026-11-27T12:00:00.999999+08:00',
              ),
            },
          ],
        },
      ],
    });
    const plan = input.plan();
    const project = plan.dramaProjects[0]!;
    expect(project).toMatchObject({
      id: projectId,
      visualStyle: 'custom:' + styleId,
      narratorVoiceRef: currentVoice,
      coverAssetId: cover.storageObjectId,
      workspace: { text: '当前剧本', stage: 'published', revision: 2, conversationId: null },
    });
    expect(
      project.episodes.map(({ id, episodeNumber, status }) => ({ id, episodeNumber, status })),
    ).toEqual([
      { id: earlyEpisodeId, episodeNumber: 1, status: 'storyboarded' },
      { id: lateEpisodeId, episodeNumber: 2, status: 'edited' },
      { id: project.episodes[2]!.id, episodeNumber: 3, status: 'storyboarded' },
    ]);
    expect(project.episodes[2]?.title).toBe('未归属分镜（迁移）');
    expect(project.structure?.publishedData?.items.map((item) => item.itemId)).toEqual(
      project.episodes.map((episode) => episode.itemId),
    );
    expect(project.scriptSources).toMatchObject([
      {
        assetId: script.storageObjectId,
        kind: 'upload',
        summary: { textBytes: Buffer.byteLength('源文件解析文本') },
      },
    ]);
    expect(project.scriptRevisions.map((row) => row.source)).toEqual([
      'dialogue',
      'episode_snapshot',
    ]);
    expect(plan.archives).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: 'parsed-script-text',
          payload: { text: '源文件解析文本' },
        }),
        expect.objectContaining({
          kind: 'script-revision-origin',
          payload: { source: 'chat', episodeId: null },
        }),
        expect.objectContaining({
          kind: 'script-revision-origin',
          payload: { source: 'episode_snapshot', episodeId: earlyEpisodeId },
        }),
        expect.objectContaining({
          kind: 'subject-original-attributes',
          payload: { raw: { source: true } },
        }),
        expect.objectContaining({ kind: 'shot-generation-parameters', sourceId: shotId }),
      ]),
    );
    const subject = project.subjects.find((item) => item.id === subjectId)!;
    expect(subject).toMatchObject({ voiceRef: currentVoice, attributes: { trait: '清晰' } });
    expect(new Set(subject.episodeIds)).toEqual(new Set([earlyEpisodeId, lateEpisodeId]));
    expect(project.subjects.find((item) => item.id === sceneId)?.episodeIds).toEqual([]);
    expect(subject.candidates).toHaveLength(2);
    expect(subject.candidates.find((item) => item.id === subject.primaryCandidateId)?.assetId).toBe(
      final.storageObjectId,
    );
    expect(project.storyboardSets).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: firstSetId, version: 1, isCurrent: false }),
        expect.objectContaining({ id: currentSetId, version: 2, isCurrent: true }),
        expect.objectContaining({
          episodeId: project.episodes[2]!.id,
          version: 1,
          isCurrent: true,
        }),
      ]),
    );
    const shot = project.shots.find((item) => item.id === shotId)!;
    expect(shot).toMatchObject({
      setId: currentSetId,
      framing: '旧景别文字',
      shotGoal: '',
      emotionalTone: '',
      soundEffects: [],
      bgmMood: '',
      dialogues: [],
      subjectIds: [subjectId],
      audioClips: [{ id: audioClipId, assetId: audio.storageObjectId }],
    });
    expect(shot.candidates.find((item) => item.id === shot.finalImageCandidateId)?.assetId).toBe(
      frame.storageObjectId,
    );
    expect(shot.candidates.find((item) => item.id === shot.finalVideoCandidateId)?.source).toBe(
      'edited',
    );
    expect(project.shots.find((item) => item.id === unassignedId)).toMatchObject({
      episodeId: project.episodes[2]?.id,
      durationSeconds: 4,
    });
    expect(project.compositions[0]?.draft.trackSettings[0]).toMatchObject({
      isMain: true,
      excludeGaps: false,
    });
    expect(project.compositions[0]?.draft.timeline[0]?.style).toEqual({
      positionX: 22,
      positionY: 70.25,
      textAlign: 'center',
      fontFamily: 'Microsoft YaHei',
      outlineOn: false,
      outline: 3,
    });
    expect(project.compositions[0]?.draft.timeline[1]?.assetId).toBe(clip.storageObjectId);
    expect(project.renders).toMatchObject([
      { completedAt: '2026-11-27T04:00:00.999999Z', assetId: completed.storageObjectId },
    ]);
    expect(plan.history.find((row) => row.sourceId === renderResult)?.completedAt).toBe(
      '2026-11-27T04:00:00.999999Z',
    );
    expect(plan.report.projectUploadSourceIds).toEqual([
      coverLink.id,
      pdfLink.id,
      finalLink.id,
      frameLink.id,
      audioLink.id,
    ]);
    expect(plan.report.placements).toMatchObject({
      expected: 8,
      history: 3,
      projectUploads: 5,
      residual: 0,
    });
  });

  it('keeps dialogue_v2 links and its original structured stage and assigns an orphan to the only episode', () => {
    const input = migrationFixture();
    const ownerId = input.user();
    const episodeId = input.id();
    const subjectId = input.id();
    const itemId = input.id();
    const shotId = input.id();
    input.add('dramaProject', {
      ...legacyDrama,
      ownerId,
      workflow: 'dialogue_v2',
      workspace: {
        stage: 'structured',
        structure: {
          schema: 'mio.drama.structure.v1',
          scriptDesign: '旧故事梗概',
          worldbuilding: '旧世界设定',
          subjects: [{ kind: 'prop', name: 'k'.repeat(101), description: '旧铜钥匙' }],
          items: [{ itemId, title: '唯一分集', summary: '手写摘要', text: '保留正文' }],
        },
      },
      episodes: [
        {
          id: episodeId,
          episodeNumber: 1,
          itemId,
          title: '唯一分集',
          status: 'extracted',
          createdAt: time('episodes.created_at'),
        },
      ],
      subjects: [{ id: subjectId, kind: 'prop', name: '有链接的道具' }],
      episodeSubjectLinks: [{ episodeId, subjectId }],
      shots: [
        {
          id: shotId,
          sortOrder: 0,
          shotNumber: 1,
          durationSeconds: 5,
          createdAt: time('storyboards.created_at'),
        },
      ],
    });
    const project = input.plan().dramaProjects[0]!;
    expect(project.workspace).toMatchObject({ stage: 'structured', conversationId: null });
    expect(project.episodes.map((row) => row.id)).toEqual([episodeId]);
    expect(project.shots[0]).toMatchObject({ id: shotId, episodeId });
    expect(project.subjects[0]?.episodeIds).toEqual([episodeId]);
    expect(project.structure).toMatchObject({
      publishedData: null,
      data: {
        schema: 'mio.drama.structure.v1',
        scriptDesign: {
          storySynopsis: '旧故事梗概',
          storyBackground: '',
          worldSetting: '旧世界设定',
          coreConflict: '',
        },
        subjects: [
          { kind: 'prop', name: 'k'.repeat(101), description: '旧铜钥匙', displayRole: '' },
        ],
        items: [
          {
            itemId,
            title: '唯一分集',
            summary: '手写摘要',
            text: '保留正文',
            keyPlotPoints: [],
            characters: [],
            scenes: [],
            props: [],
            cliffhanger: '',
          },
        ],
      },
    });
  });

  it.each([
    ['四项设计每项 16 KiB', { scriptDesign: 's'.repeat(16 * 1024 + 1) }, 1, 1],
    ['结构至少一集', {}, 0, 0],
    ['分集最多 200 集', {}, 201, 1],
    ['单集正文最多 256 KiB', {}, 1, 256 * 1024 + 1],
    ['整份结构最多 8 MiB', {}, 32, 256 * 1024],
  ] as const)(
    'rejects imported v1 structures outside the v2 limit %s',
    (_label, fields, count, bytes) => {
      const input = migrationFixture();
      const ownerId = input.user();
      input.add('dramaProject', {
        ...legacyDrama,
        ownerId,
        workflow: 'dialogue_v2',
        workspace: {
          stage: 'structured',
          structure: {
            schema: 'mio.drama.structure.v1',
            ...fields,
            items: Array.from({ length: count }, () => ({
              itemId: input.id(),
              title: '分集',
              text: 'x'.repeat(bytes),
            })),
          },
        },
      });
      expect(() => input.plan()).toThrow('SCRIPT_STRUCTURE_TOO_LARGE');
    },
  );
});
