import { createHash, randomUUID } from 'node:crypto';
import { MEDIA_PROFILE, MEDIA_VERSION, mediaObjectPrefix } from '@mio/compute-contracts';
import type { MediaCommand, MediaManifest, MediaResult } from '@mio/compute-contracts';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import sharp from 'sharp';
import type { EpisodeRow, ProjectRow } from '../../src/drama/contracts.ts';
import { openZip } from '../../src/drama/imports/zip.ts';
import type {
  ShotRow,
  ShotCandidateRow,
  StoryboardSetRow,
} from '../../src/drama/storyboard-contracts.ts';
import { dramaFixture } from './fixture.ts';
import { nativeShotVideoFixture } from './shot-video-generation-fixture.ts';

let f: Awaited<ReturnType<typeof dramaFixture>>;
beforeAll(async () => {
  f = await dramaFixture({ imports: true, media: true, exports: true });
}, 45_000);
afterAll(async () => {
  await f?.close();
});

const requestId = () => ({ requestId: randomUUID() });
const call = (
  path: string,
  body?: unknown,
  method = body === undefined ? 'GET' : 'POST',
  cookie = f.owner.cookie,
) => f.api('/api/v1' + path, body, cookie, method);
async function json<T>(response: Response, status = 200): Promise<T> {
  expect(response.status, await response.clone().text()).toBe(status);
  return response.json() as Promise<T>;
}
const shotPath = (id: string) => '/drama-shots/' + id;
type Frame = {
  jobId: string;
  state: string;
  assetId: string | null;
  candidateId: string | null;
  revision: number | null;
  target: { position: 'first' | 'last' } | { timestampSeconds: number };
};
type Board = { set: StoryboardSetRow; shots: ShotRow[] };
type CandidateRead = {
  revision: number;
  finalImageCandidateId: string | null;
  finalVideoCandidateId: string | null;
  items: ShotCandidateRow[];
};
type EditReceipt = {
  id: string;
  state: string;
  output: { assetId: string; candidateId: string } | null;
  settledRevision: number | null;
};

async function createShotPair(owner = f.owner) {
  const owned = (path: string, body?: unknown, method?: string) =>
    call(path, body, method, owner.cookie);
  const project = await json<ProjectRow>(
    await owned('/drama-projects', {
      ...requestId(),
      name: '视频分镜',
      visualStyle: '水墨',
      creationMode: 'dialogue',
      aspectRatio: '16:9',
    }),
    201,
  );
  const projectPath = '/drama-projects/' + project.id;
  const episode = await json<EpisodeRow>(
    await owned(projectPath + '/episodes', {
      ...requestId(),
      episodeNumber: 1,
      title: '镜头连接',
    }),
    201,
  );
  const episodePath = '/drama-episodes/' + episode.id;
  const description = {
    description: '一叶小舟靠岸',
    framing: '中景',
    cameraMotion: '固定机位',
    angle: '平视拍摄',
    composition: '中心构图',
    durationSeconds: 4,
  };
  const shot = await json<ShotRow>(
    await owned(episodePath + '/shots', {
      ...requestId(),
      ...description,
      shotNumber: 1,
    }),
    201,
  );
  const boardPath = episodePath + '/storyboard';
  const board = await json<Board>(await owned(boardPath));
  const next = await json<ShotRow>(
    await owned(episodePath + '/shots', {
      ...requestId(),
      ...description,
      shotNumber: 2,
      baseRevision: board.set.revision,
    }),
    201,
  );
  const path = shotPath(shot.id);
  const originalId = await f.uploadOriginal(
    '候选原片.mp4',
    'video/mp4',
    Buffer.from('private video fixture'),
    owner,
  );
  const candidate = await json<ShotCandidateRow & { revision: number }>(
    await owned(path + '/candidates', {
      ...requestId(),
      baseRevision: shot.revision,
      assetId: originalId,
      mediaType: 'video',
      source: 'project_upload',
    }),
    201,
  );
  return {
    owned,
    project,
    projectPath,
    next,
    boardPath,
    episodePath,
    path,
    shot,
    candidate,
    originalId,
  };
}

async function nextMedia(operation: MediaCommand['operation'], assetId: string, from: number) {
  await vi.waitFor(
    () =>
      expect(
        f.mediaCommands
          .slice(from)
          .filter(
            (item) =>
              item.operation === operation &&
              item.inputs.some((input) => input.assetId === assetId),
          ),
      ).toHaveLength(1),
    { timeout: 8000 },
  );
  return f.mediaCommands
    .slice(from)
    .find(
      (item) =>
        item.operation === operation && item.inputs.some((input) => input.assetId === assetId),
    )!;
}

function workerEvent(command: MediaCommand) {
  return {
    version: MEDIA_VERSION,
    type: 'media.result',
    messageId: randomUUID(),
    commandId: command.messageId,
    jobId: command.jobId,
    attemptId: command.attemptId,
    attempt: command.attempt,
  } as const;
}

function object(key: string, value: string | Buffer) {
  const bytes = Buffer.from(value);
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const etag = 'fixture-' + sha256;
  f.stored.set(key, { bytes, etag, sha256 });
  return { key, sizeBytes: bytes.length, etag, sha256 };
}

async function workerSuccess(command: MediaCommand, fileCount?: number) {
  const prefix = mediaObjectPrefix(command.jobId, command.attemptId);
  const files: MediaManifest['files'] = [];
  if (command.operation === 'frames.extract') {
    const count =
      fileCount ?? (command.parameters.mode === 'single' ? 1 : (command.parameters.maxFrames ?? 2));
    for (let index = 0; index < count; index++) {
      const name = `frame-${index}.jpg`;
      const jpeg = await sharp({
        create: {
          width: 16,
          height: 16,
          channels: 3,
          background: index === 0 ? '#7799bb' : '#667755',
        },
      })
        .jpeg()
        .toBuffer();
      files.push({
        ...object(prefix + name, jpeg),
        name,
        role: 'frame',
        contentType: 'image/jpeg',
      });
    }
  } else {
    const name = 'result.mp4';
    files.push({
      ...object(prefix + name, 'trimmed result'),
      name,
      role: 'primary',
      contentType: 'video/mp4',
    });
  }
  const manifest: MediaManifest = {
    version: MEDIA_VERSION,
    jobId: command.jobId,
    attemptId: command.attemptId,
    profile: MEDIA_PROFILE,
    operation: command.operation,
    files,
    data: {},
  };
  const event: MediaResult = {
    ...workerEvent(command),
    state: 'succeeded',
    manifest: object(prefix + 'manifest.json', JSON.stringify(manifest)),
  };
  await f.receiveMedia(event);
  return event;
}

async function frameFinished(
  path: string,
  jobId: string,
  state = 'succeeded',
  owned: typeof call = call,
) {
  const fullPath = path + '/frames/' + jobId;
  await vi.waitFor(async () => expect(await json(await owned(fullPath))).toMatchObject({ state }), {
    timeout: 8000,
  });
  return json<Frame>(await owned(fullPath));
}

it('switches image to video in one revision and enforces per-shot idempotency across media types and methods', async () => {
  const { path, shot, next, boardPath, candidate } = await createShotPair();
  const image = await json<{ id: string; revision: number }>(
    await call(path + '/candidates', {
      ...requestId(),
      baseRevision: candidate.revision,
      assetId: await f.asset(),
      mediaType: 'image',
      source: 'project_upload',
    }),
    201,
  );
  const endpoint = path + '/final';
  const read = async () => json<Board>(await call(boardPath));
  expect((await read()).shots[0]).toMatchObject({
    finalImageCandidateId: null,
    finalVideoCandidateId: null,
  });
  const pick = {
    ...requestId(),
    baseRevision: image.revision,
    mediaType: 'image',
    candidateId: image.id,
  };
  const receipt = await json<{ revision: number }>(await call(endpoint, pick, 'PUT'));
  const before = await read();
  expect(before.shots[0]).toMatchObject({
    revision: receipt.revision,
    finalImageCandidateId: image.id,
    finalVideoCandidateId: null,
  });
  const video = {
    ...requestId(),
    baseRevision: receipt.revision,
    mediaType: 'video',
    candidateId: candidate.id,
  };
  expect(
    await json(await call(endpoint, { ...video, candidateId: image.id }, 'PUT'), 404),
  ).toMatchObject({ error: { code: 'CANDIDATE_NOT_FOUND' } });
  expect(
    await json(
      await call(shotPath(next.id) + '/final', { ...video, baseRevision: next.revision }, 'PUT'),
      404,
    ),
  ).toMatchObject({ error: { code: 'CANDIDATE_NOT_FOUND' } });
  expect(await read()).toEqual(before);
  const switched = await json(await call(endpoint, video, 'PUT'));
  expect(switched).toEqual({
    shotId: shot.id,
    mediaType: 'video',
    candidateId: candidate.id,
    revision: receipt.revision + 1,
  });
  const after = await read();
  expect(after.set.revision).toBe(before.set.revision + 1);
  expect(after.shots[0]).toMatchObject({
    revision: receipt.revision + 1,
    finalImageCandidateId: null,
    finalVideoCandidateId: candidate.id,
  });
  expect(await json(await call(endpoint, video, 'PUT'))).toEqual(switched);
  expect(await json(await call(endpoint, pick, 'PUT'))).toEqual(receipt);
  for (const change of [{ mediaType: 'image', candidateId: image.id }, { candidateId: image.id }]) {
    expect(await json(await call(endpoint, { ...video, ...change }, 'PUT'), 409)).toMatchObject({
      error: { code: 'REQUEST_CONFLICT' },
    });
  }
  const cancel = {
    requestId: video.requestId,
    baseRevision: video.baseRevision,
    mediaType: 'video',
  };
  expect(await json(await call(endpoint, cancel, 'DELETE'), 409)).toMatchObject({
    error: { code: 'REQUEST_CONFLICT' },
  });
  expect(await json(await call(endpoint, { ...video, ...requestId() }, 'PUT'), 409)).toMatchObject({
    error: { code: 'REVISION_CONFLICT' },
  });
  expect(await read()).toEqual(after);
  const clearVideo = { ...requestId(), mediaType: 'video', baseRevision: after.shots[0]!.revision };
  const cleared = await json(await call(endpoint, clearVideo, 'DELETE'));
  expect(await json(await call(endpoint, clearVideo, 'DELETE'))).toEqual(cleared);
  expect(await json(await call(path + '/candidates'))).toMatchObject({
    revision: clearVideo.baseRevision + 1,
    finalImageCandidateId: null,
    finalVideoCandidateId: null,
    items: expect.arrayContaining([
      expect.objectContaining({ id: candidate.id }),
      expect.objectContaining({ id: image.id }),
    ]),
  });
});

it('extracts the selected timestamp, head and tail, switches the export to the frame and trims the original video without changing the final', async () => {
  const { project, projectPath, next, boardPath, episodePath, path, shot, candidate, originalId } =
    await createShotPair();
  const finalized = await json<{ revision: number }>(
    await call(
      path + '/final',
      {
        ...requestId(),
        baseRevision: candidate.revision,
        mediaType: 'video',
        candidateId: candidate.id,
      },
      'PUT',
    ),
  );
  const target = { timestampSeconds: 0 };
  const timestampInput = {
    ...requestId(),
    baseRevision: finalized.revision,
    candidateId: candidate.id,
    target,
  };
  let commandOffset = f.mediaCommands.length;
  const admitted = await json<Frame>(await call(path + '/frames', timestampInput), 202);
  expect(admitted).toMatchObject({ state: 'pending', target, assetId: null, candidateId: null });
  expect(await json(await call(path + '/frames', timestampInput), 202)).toEqual(admitted);
  expect(
    await json(
      await call(path + '/frames', { ...timestampInput, target: { timestampSeconds: 1 } }),
      409,
    ),
  ).toMatchObject({ error: { code: 'REQUEST_CONFLICT' } });
  expect(
    (await call(path + '/frames/' + admitted.jobId, undefined, 'GET', f.other.cookie)).status,
  ).toBe(404);
  expect((await call(shotPath(next.id) + '/frames/' + admitted.jobId)).status).toBe(404);
  const timestamp = await nextMedia('frames.extract', originalId, commandOffset);
  expect(timestamp.parameters).toEqual({ mode: 'single', timestamp: 0 });
  expect(await json(await call('/compute/media/' + timestamp.jobId), 404)).toMatchObject({
    error: { code: 'JOB_NOT_FOUND' },
  });
  const sameResult = await workerSuccess(timestamp);
  const extracted = await frameFinished(path, admitted.jobId);
  await f.receiveMedia(sameResult);
  expect(extracted).toMatchObject({
    target,
    assetId: expect.any(String),
    candidateId: expect.any(String),
  });

  const named = [];
  let sourceRevision = extracted.revision!;
  for (const position of ['first', 'last'] as const) {
    commandOffset = f.mediaCommands.length;
    const started = await json<Frame>(
      await call(path + '/frames', {
        ...requestId(),
        baseRevision: sourceRevision,
        candidateId: candidate.id,
        target: { position },
      }),
      202,
    );
    const command = await nextMedia('frames.extract', originalId, commandOffset);
    expect(command.parameters).toEqual({
      mode: 'first_last',
      maxFrames: position === 'first' ? 1 : 2,
    });
    await workerSuccess(command);
    const frame = await frameFinished(path, started.jobId);
    expect(frame.target).toEqual({ position });
    sourceRevision = frame.revision!;
    named.push(frame);
  }
  const historyBefore = await json<{ items: unknown[] }>(await call(path + '/generation-history'));
  expect(historyBefore.items).toHaveLength(3);
  expect(historyBefore.items).toEqual(
    expect.arrayContaining(
      [extracted, ...named].map(({ assetId }) =>
        expect.objectContaining({ assetId, displayPrompt: null, mediaType: 'image' }),
      ),
    ),
  );
  const tail = named[1]!;
  const tailRegistration = (
    await f.pool.query(
      'SELECT h.output_index,a.filename FROM mio_asset_history h JOIN mio_assets a ON a.id=h.asset_id WHERE h.asset_id=$1',
      [tail.assetId],
    )
  ).rows;
  expect(tailRegistration).toEqual([{ output_index: 1, filename: 'frame-1.jpg' }]);
  const changed = await json<ShotRow>(
    await call(
      shotPath(next.id),
      {
        ...requestId(),
        baseRevision: next.revision,
        creationForm: {
          videoFramePrompt: '',
          firstFrameAssetId: extracted.assetId,
          lastFrameAssetId: tail.assetId,
          references: [],
        },
      },
      'PATCH',
    ),
  );
  expect(changed.creationForm).toMatchObject({
    firstFrameAssetId: extracted.assetId,
    lastFrameAssetId: tail.assetId,
  });
  expect(
    (
      await f.pool.query(
        'SELECT asset_id FROM mio_asset_holders WHERE owner_id=$1 AND holder_type=$2 AND holder_id LIKE $3 ORDER BY asset_id',
        [f.owner.userId, 'drama_project:' + project.id, '%/creation-form/' + next.id],
      )
    ).rows.map(({ asset_id }) => asset_id),
  ).toEqual([extracted.assetId, tail.assetId].sort());

  const beforePick = await json<Board>(await call(boardPath));
  expect(beforePick.shots[0]).toMatchObject({
    finalImageCandidateId: null,
    finalVideoCandidateId: candidate.id,
  });
  const pick = await json<{ revision: number }>(
    await call(
      path + '/final',
      {
        ...requestId(),
        baseRevision: sourceRevision,
        mediaType: 'image',
        candidateId: extracted.candidateId,
      },
      'PUT',
    ),
  );
  expect(pick.revision).toBe(sourceRevision + 1);
  const picked = await json<Board>(await call(boardPath));
  expect(picked.set.revision).toBe(beforePick.set.revision + 1);
  expect(picked.shots[0]).toMatchObject({
    finalImageCandidateId: extracted.candidateId,
    finalVideoCandidateId: null,
  });
  const exportsPath = episodePath + '/jianying-exports';
  const pins = async (position: string) =>
    (
      await f.pool.query(
        'SELECT asset_id FROM mio_asset_holders WHERE holder_type=$1 AND holder_id=$2',
        ['drama_project:' + project.id, `episode/${episodePath.split('/').at(-1)}/${position}`],
      )
    ).rows;
  const release = Promise.withResolvers<void>();
  const put = f.archiveTransport.getMockImplementation()!;
  f.archiveTransport.mockImplementationOnce(async (...args) => {
    await release.promise;
    return put(...args);
  });
  let direct: { id: string };
  try {
    direct = await json<{ id: string }>(
      await call(exportsPath, { ...requestId(), baseRevision: picked.set.revision }),
      202,
    );
    expect(await pins(`export/${direct.id}/task/inputs`)).toEqual([
      { asset_id: extracted.assetId },
    ]);
  } finally {
    release.resolve();
  }
  const archive = await vi.waitFor(
    async () => {
      const result = await json<{ state: string; assetId: string; filename: string }>(
        await call(exportsPath + '/' + direct.id),
      );
      expect(result.state).toBe('succeeded');
      return result;
    },
    { timeout: 8000 },
  );
  expect(await pins(`export/${direct.id}/task/inputs`)).toEqual([]);
  const zip = openZip(f.stored.get(`mio/raw/${archive.assetId}/${archive.assetId}`)!.bytes);
  const root = archive.filename.slice(0, -4);
  expect(JSON.parse(zip.read(root + '/draft_content.json').toString())).toMatchObject({
    materials: { videos: [{ type: 'photo', material_name: `${extracted.assetId}.jpg` }] },
  });
  expect(zip.read(`${root}/Resources/${extracted.assetId}.jpg`).length).toBeGreaterThan(0);
  expect(() => zip.read(`${root}/Resources/${originalId}.mp4`)).toThrow();
  commandOffset = f.mediaCommands.length;
  const input = {
    ...requestId(),
    baseRevision: pick.revision,
    candidateId: candidate.id,
    mode: 'trim',
    startSeconds: 0,
    endSeconds: 1.25,
  };
  const trim = await json<EditReceipt>(await call(path + '/candidate-edits', input), 202);
  expect(trim).toMatchObject({ action: 'shot_video_trim', state: 'pending', output: null });
  expect(await json(await call(path + '/candidate-edits', input), 202)).toEqual(trim);
  const trimPosition = `shot-candidate/${shot.id}/task/${trim.id}`;
  expect(await pins(trimPosition)).toEqual([{ asset_id: originalId }]);
  const native = await nextMedia('video.trim', originalId, commandOffset);
  expect(native.parameters).toEqual({ startSeconds: 0, endSeconds: 1.25 });
  await workerSuccess(native);
  const taskPath = projectPath + '/tasks/' + trim.id;
  await vi.waitFor(
    async () => expect(await json(await call(taskPath))).toMatchObject({ state: 'succeeded' }),
    {
      timeout: 8000,
    },
  );
  const trimmed = (await json<EditReceipt>(await call(taskPath))).output!;
  expect(await pins(trimPosition)).toEqual([]);
  expect(trimmed.assetId).not.toBe(originalId);
  const candidates = await json<CandidateRead>(await call(path + '/candidates'));
  expect(candidates).toMatchObject({
    finalImageCandidateId: extracted.candidateId,
    finalVideoCandidateId: null,
  });
  expect(candidates.items).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ id: candidate.id, assetId: originalId }),
      expect.objectContaining({
        id: trimmed.candidateId,
        assetId: trimmed.assetId,
        source: 'edited',
        displayPrompt: null,
      }),
    ]),
  );
  const overview = await json(await call(projectPath + '/overview'));
  expect(overview).toMatchObject({
    media: {
      shots: [
        expect.objectContaining({
          shotId: shot.id,
          imageAssetId: extracted.assetId,
          videoAssetId: null,
        }),
        expect.objectContaining({ shotId: next.id, imageAssetId: null, videoAssetId: null }),
      ],
    },
  });
  const history = await json<{ items: unknown[] }>(await call(path + '/generation-history'));
  expect(history.items).toHaveLength(4);
  expect(history.items).toContainEqual(
    expect.objectContaining({ assetId: trimmed.assetId, displayPrompt: null, mediaType: 'video' }),
  );
  expect(
    await json(
      await call('/assets/resolve', {
        dramaProjectId: project.id,
        assetIds: [originalId, trimmed.assetId, tail.assetId],
      }),
    ),
  ).toMatchObject({
    assets: [originalId, trimmed.assetId, tail.assetId].map((assetId) =>
      expect.objectContaining({
        assetId,
        available: true,
        downloadUrl: expect.stringContaining('?attachment'),
      }),
    ),
  });
  await f.reload();
  expect(await json(await call(projectPath + '/overview'))).toEqual(overview);
  expect((await json<Board>(await call(boardPath))).shots[1]?.creationForm).toEqual(
    changed.creationForm,
  );
}, 45_000);

it('keeps exact target and owner boundaries and observes an input-window worker failure', async () => {
  const { path, next, candidate, originalId } = await createShotPair();
  const request = {
    ...requestId(),
    baseRevision: candidate.revision,
    candidateId: candidate.id,
    target: { timestampSeconds: 3599.5 },
  };
  const start = f.mediaCommands.length;
  for (const target of [
    { position: 'first', timestampSeconds: 0 },
    { timestampSeconds: -1 },
    { position: 'middle' },
    {},
  ])
    expect((await call(path + '/frames', { ...request, target })).status).toBe(400);
  expect((await call(path + '/frames', { ...request, baseRevision: 1 })).status).toBe(409);
  expect((await call(path + '/frames', request, 'POST', f.other.cookie)).status).toBe(404);
  expect(
    (await call(shotPath(next.id) + '/frames', { ...request, baseRevision: next.revision })).status,
  ).toBe(404);
  const invalidTrim = {
    ...requestId(),
    baseRevision: candidate.revision,
    candidateId: candidate.id,
    mode: 'trim',
  };
  expect(
    (await call(path + '/candidate-edits', { ...invalidTrim, startSeconds: 0, endSeconds: 0 }))
      .status,
  ).toBe(400);
  expect(f.mediaCommands.slice(start).filter((job) => job.operation === 'frames.extract')).toEqual(
    [],
  );
  const admitted = await json<Frame>(await call(path + '/frames', request), 202);
  const command = await nextMedia('frames.extract', originalId, start);
  await f.receiveMedia({ ...workerEvent(command), state: 'failed', errorCode: 'INPUT_INVALID' });
  expect(await frameFinished(path, admitted.jobId, 'failed')).toMatchObject({
    assetId: null,
    candidateId: null,
    errorCode: 'INPUT_INVALID',
  });
  expect(await json(await call(path + '/generation-history'))).toMatchObject({ items: [] });
}, 30_000);

it('records a late verified result once with sourceDeleted after the owning shot is removed', async () => {
  const { projectPath, path, shot, candidate, originalId } = await createShotPair();
  const offset = f.mediaCommands.length;
  const admitted = await json<Frame>(
    await call(path + '/frames', {
      ...requestId(),
      baseRevision: candidate.revision,
      candidateId: candidate.id,
      target: { position: 'last' },
    }),
    202,
  );
  const native = await nextMedia('frames.extract', originalId, offset);
  expect(
    (
      await f.pool.query(
        'SELECT holder_id FROM mio_asset_holders WHERE asset_id=$1 AND holder_id LIKE $2',
        [originalId, '%/task/' + admitted.jobId],
      )
    ).rows,
  ).toHaveLength(1);
  await json(await call(path, { baseRevision: candidate.revision }, 'DELETE'));
  await workerSuccess(native);
  expect(await frameFinished(path, admitted.jobId, 'conflicted')).toMatchObject({
    assetId: null,
    candidateId: null,
    errorCode: 'REVISION_CONFLICT',
  });
  expect(await json(await call(projectPath + '/tasks/' + admitted.jobId))).toMatchObject({
    state: 'conflicted',
  });
  expect(
    (
      await f.pool.query(
        'SELECT output_index,display_prompt,source_deleted FROM mio_asset_history WHERE context_id=$1',
        [shot.id],
      )
    ).rows,
  ).toEqual([{ output_index: 1, display_prompt: null, source_deleted: true }]);
  expect(
    (
      await f.pool.query(
        'SELECT holder_id FROM mio_asset_holders WHERE asset_id=$1 AND holder_id LIKE $2',
        [originalId, '%/task/' + admitted.jobId],
      )
    ).rows,
  ).toEqual([]);
}, 30_000);

it('keeps a missing selected frame unverified without stalling the next edit or resending the command', async () => {
  const { path, candidate, originalId } = await createShotPair();
  const offset = f.mediaCommands.length;
  const input = {
    ...requestId(),
    baseRevision: candidate.revision,
    candidateId: candidate.id,
    target: { position: 'last' },
  };
  const missing = await json<Frame>(await call(path + '/frames', input), 202);
  const first = await nextMedia('frames.extract', originalId, offset);
  await workerSuccess(first, 1);
  expect(await frameFinished(path, missing.jobId, 'unknown')).toMatchObject({
    assetId: null,
    candidateId: null,
    errorCode: 'MEDIA_MANIFEST_MISMATCH',
  });
  expect(await json(await call(path + '/generation-history'))).toMatchObject({ items: [] });

  const newOffset = f.mediaCommands.length;
  const valid = await json<Frame>(
    await call(path + '/frames', { ...input, ...requestId(), target: { timestampSeconds: 0.25 } }),
    202,
  );
  const second = await nextMedia('frames.extract', originalId, newOffset);
  expect(second.jobId).not.toBe(first.jobId);
  await workerSuccess(second);
  const output = await frameFinished(path, valid.jobId);
  expect(await json(await call(path + '/generation-history'))).toMatchObject({
    items: [{ assetId: output.assetId, displayPrompt: null }],
  });
  expect(await frameFinished(path, missing.jobId, 'unknown')).toMatchObject({ assetId: null });
  expect(
    f.mediaCommands.slice(offset).filter((item) => item.operation === 'frames.extract'),
  ).toHaveLength(2);
}, 30_000);

it('sends the previous shot’s extracted frame through the native video provider and reopens the selected output', async () => {
  const native = await nativeShotVideoFixture(f, { integrated: true });
  try {
    const {
      owned,
      project,
      projectPath,
      path,
      next,
      candidate,
      originalId,
      boardPath,
      episodePath,
    } = await createShotPair(native.owner);
    const offset = f.mediaCommands.length;
    const extracting = await json<Frame>(
      await owned(path + '/frames', {
        ...requestId(),
        baseRevision: candidate.revision,
        candidateId: candidate.id,
        target: { timestampSeconds: 0 },
      }),
      202,
    );
    const command = await nextMedia('frames.extract', originalId, offset);
    await workerSuccess(command);
    const frame = await frameFinished(path, extracting.jobId, 'succeeded', owned);
    const { assetId } = frame;
    const nextPath = shotPath(next.id);
    const prompt = '船侧继续向前';
    const saved = await json<ShotRow>(
      await owned(
        nextPath,
        {
          ...requestId(),
          baseRevision: next.revision,
          creationForm: {
            videoFramePrompt: prompt,
            firstFrameAssetId: assetId,
            lastFrameAssetId: null,
            references: [],
          },
        },
        'PATCH',
      ),
    );
    const generation = {
      ...requestId(),
      baseRevision: saved.revision,
      modelRef: native.modelRef,
      expectedCapabilitiesVersion: native.capabilitiesVersion,
      parameters: {
        mode: 'first_frame',
        durationSeconds: 4,
        generateAudio: false,
        watermark: false,
      },
    };
    const batchPath = episodePath + '/video-generations';
    const current = (await json<Board>(await owned(boardPath))).set.revision;
    for (const durationSeconds of [3, 4.5, 16, 20]) {
      const parameters = { ...generation.parameters, durationSeconds };
      expect(
        await json(
          await owned(nextPath + '/video-generations', { ...generation, parameters }),
          400,
        ),
      ).toMatchObject({ error: { code: 'BODY_INVALID' } });
      expect(
        await json(
          await owned(batchPath, { ...generation, parameters, baseRevision: current }),
          400,
        ),
      ).toMatchObject({ error: { code: 'BODY_INVALID' } });
    }
    expect(native.submissions).toEqual([]);
    const accepted = await json<{ id: string }>(
      await owned(nextPath + '/video-generations', generation),
      202,
    );
    expect(await json(await owned(nextPath + '/video-generations', generation), 202)).toEqual(
      accepted,
    );
    const taskPath = projectPath + '/tasks/' + accepted.id;
    const videoPins = async () =>
      (
        await f.pool.query(
          'SELECT asset_id FROM mio_asset_holders WHERE holder_type=$1 AND holder_id=$2',
          [
            'drama_project:' + project.id,
            `episode/${episodePath.split('/').at(-1)}/shot-candidate/${next.id}/task/${accepted.id}`,
          ],
        )
      ).rows;
    expect(await videoPins()).toEqual([{ asset_id: assetId }]);
    await vi.waitFor(
      async () => {
        await native.advance();
        expect(await json(await owned(taskPath))).toMatchObject({
          action: 'shot_video',
          state: 'succeeded',
        });
      },
      { timeout: 12_000 },
    );
    expect(await videoPins()).toEqual([]);
    const rawKey = (
      await f.pool.query<{ key: string }>('SELECT raw_key AS key FROM mio_assets WHERE id=$1', [
        assetId,
      ])
    ).rows[0]!.key;
    expect(native.submissions).toEqual([
      expect.objectContaining({
        duration: 4,
        generate_audio: false,
        watermark: false,
        content: [
          { type: 'text', text: expect.stringContaining(prompt) },
          {
            type: 'image_url',
            image_url: { url: 'https://cos.invalid/' + rawKey + '?signed' },
            role: 'first_frame',
          },
        ],
      }),
    ]);
    const candidates = await json<CandidateRead>(await owned(nextPath + '/candidates'));
    const video = candidates.items.find((entry) => entry.mediaType === 'video')!;
    expect(video).toMatchObject({
      source: 'generated',
      displayPrompt: prompt,
      generation: {
        mediaType: 'video',
        mode: 'first_frame',
        durationSeconds: 4,
        generateAudio: false,
        ratio: null,
        resolution: null,
        references: [{ assetId, mediaType: 'image', role: 'first_frame' }],
      },
    });
    await json(
      await owned(
        nextPath + '/final',
        {
          ...requestId(),
          baseRevision: candidates.revision,
          mediaType: 'video',
          candidateId: video.id,
        },
        'PUT',
      ),
    );
    const history = await json(await owned(nextPath + '/generation-history'));
    expect(history).toMatchObject({
      items: [{ assetId: video.assetId, displayPrompt: prompt, mediaType: 'video' }],
    });
    expect(
      await json(
        await owned('/assets/resolve', { dramaProjectId: project.id, assetIds: [video.assetId] }),
      ),
    ).toMatchObject({ assets: [{ assetId: video.assetId, available: true }] });
    const overview = await json(await owned(projectPath + '/overview'));
    expect(overview).toMatchObject({
      media: {
        shots: [
          expect.objectContaining({ videoAssetId: null }),
          expect.objectContaining({ shotId: next.id, videoAssetId: video.assetId }),
        ],
      },
    });
    await f.reload();
    expect(await json(await owned(projectPath + '/overview'))).toEqual(overview);
    expect(await json(await owned(nextPath + '/generation-history'))).toEqual(history);

    await json(
      await owned(
        path + '/final',
        {
          ...requestId(),
          baseRevision: frame.revision,
          mediaType: 'image',
          candidateId: frame.candidateId,
        },
        'PUT',
      ),
    );
    const currentBoard = await json<Board>(await owned(boardPath));
    expect(currentBoard.shots[0]).toMatchObject({
      finalImageCandidateId: frame.candidateId,
      finalVideoCandidateId: null,
    });
    const batch = await json<{ id: string }>(
      await owned(batchPath, {
        ...generation,
        ...requestId(),
        baseRevision: currentBoard.set.revision,
        onlyWithoutFinalVideo: true,
        parameters: { mode: 'text_to_video', durationSeconds: 15 },
      }),
      202,
    );
    await vi.waitFor(
      async () => {
        await native.advance();
        expect(await json(await owned(projectPath + '/tasks/' + batch.id))).toMatchObject({
          state: 'succeeded',
          output: [{ shotId: currentBoard.shots[0]!.id }],
        });
      },
      { timeout: 12_000 },
    );
    expect(native.submissions).toHaveLength(2);
    expect(native.submissions[1]).toMatchObject({ duration: 15 });
  } finally {
    await native.close();
  }
}, 45_000);
