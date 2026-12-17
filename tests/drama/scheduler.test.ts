import type { Pool } from 'pg';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { AssetObjectStore } from '../../src/assets/contracts.ts';
import { createDramaService } from '../../src/drama/service.ts';
import type { DramaPorts } from '../../src/drama/service.ts';
import { DramaStore } from '../../src/drama/store.ts';
import { DramaTaskRunner } from '../../src/drama/task-runner.ts';
import { SubjectImageRunner } from '../../src/drama/subject-image-runner.ts';
import { ShotMediaRunner } from '../../src/drama/shot-media-runner.ts';
import { ShotVideoRunner } from '../../src/drama/shot-video-runner.ts';
import type { TaskRow } from '../../src/drama/script-contracts.ts';

const id = '00000000-0000-4000-8000-000000000001';
const requestId = '00000000-0000-4000-8000-000000000002';
const actor = { userId: 'owner', sessionId: 'session' };
const modelRef = 'fixture';
const input = { requestId, baseRevision: 1, modelRef };
const receipt = { id, projectId: id, state: 'pending' };
const settled = async () => {};

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

function blockedRound() {
  const entered = Promise.withResolvers<void>();
  const released = Promise.withResolvers<void>();
  return {
    entered: entered.promise,
    release: released.resolve,
    async run() {
      entered.resolve();
      await released.promise;
    },
  };
}

it('runs at most four task sessions and reuses a free slot without waiting for the slowest owner', async () => {
  const rows = Array.from({ length: 6 }, (_, index) => ({ id: String(index) }));
  const release = vi.fn();
  const pool = {
    query: async () => ({ rows }),
    connect: async () => ({
      on: vi.fn(),
      removeListener: vi.fn(),
      release,
      query: async () => ({ rows: [{ locked: true, unlocked: true }] }),
    }),
  };
  const store = new DramaStore(pool as unknown as Pool, settled);
  const gates = rows.map(() => blockedRound());
  const claim = vi.spyOn(store.tasks, 'claim').mockImplementation(async (_client, taskId) => {
    await gates[Number(taskId)]!.run();
    return null;
  });
  const runner = new DramaTaskRunner(
    store.tasks,
    {} as NonNullable<DramaPorts['runtime']>,
    {} as NonNullable<DramaPorts['providers']>,
    store.subjectTasks,
  );
  const running = runner.round();
  try {
    await vi.advanceTimersByTimeAsync(0);
    expect(claim.mock.calls.map(([, taskId]) => taskId)).toEqual(['0', '1', '2', '3']);
    gates[2]!.release();
    await vi.advanceTimersByTimeAsync(0);
    expect(claim.mock.calls.map(([, taskId]) => taskId)).toEqual(['0', '1', '2', '3', '4']);
    expect(release).toHaveBeenCalledOnce();
  } finally {
    for (const gate of gates) gate.release();
    await running;
  }
  expect(claim).toHaveBeenCalledTimes(rows.length);
  expect(release).toHaveBeenCalledTimes(rows.length);
});

async function scheduler() {
  const closePool = vi.fn(settled);
  const store = new DramaStore({ end: closePool } as unknown as Pool, settled);
  const rounds = {
    copies: vi.spyOn(store.copies, 'round').mockImplementation(settled),
    images: vi.spyOn(SubjectImageRunner.prototype, 'round').mockImplementation(settled),
    shotMedia: vi.spyOn(ShotMediaRunner.prototype, 'round').mockImplementation(settled),
    shotVideo: vi.spyOn(ShotVideoRunner.prototype, 'round').mockImplementation(settled),
    edits: vi.spyOn(store.shotMediaEdits, 'round').mockImplementation(settled),
    composition: vi.spyOn(store.compositionMedia, 'round').mockImplementation(settled),
    llm: vi.spyOn(DramaTaskRunner.prototype, 'round').mockImplementation(settled),
    export: vi.spyOn(store.jianyingExports, 'round').mockImplementation(settled),
  };
  const providers = {} as NonNullable<DramaPorts['providers']>;
  const service = createDramaService(store, {
    runtime: {} as NonNullable<DramaPorts['runtime']>,
    providers,
    images: () => ({}) as NonNullable<ReturnType<NonNullable<DramaPorts['images']>>>,
    videos: () => ({}) as NonNullable<ReturnType<NonNullable<DramaPorts['videos']>>>,
    media: () => ({}) as NonNullable<ReturnType<NonNullable<DramaPorts['media']>>>,
    objects: () => ({ readMedia: settled, putArchive: settled }) as unknown as AssetObjectStore,
  });
  const flush = () => vi.advanceTimersByTimeAsync(0);
  const calls = () => ({
    dispatch: rounds.copies.mock.calls.length,
    llm: rounds.llm.mock.calls.length,
    export: rounds.export.mock.calls.length,
  });
  const clear = () => {
    for (const round of Object.values(rounds)) round.mockClear();
  };
  await flush();
  expect(calls()).toEqual({ dispatch: 1, llm: 1, export: 1 });
  clear();
  return { service, store, providers, rounds, closePool, flush, calls, clear };
}

it.each(['export', 'llm'] as const)(
  'advances both other lanes while %s is waiting, with no overlapping rounds',
  async (lane) => {
    const f = await scheduler();
    const gate = blockedRound();
    f.rounds[lane].mockImplementationOnce(gate.run);
    try {
      f.service.wake();
      await gate.entered;
      f.service.wake();
      await f.flush();
      expect(f.rounds.composition).toHaveBeenCalledOnce();
      expect(f.calls()).toEqual({ dispatch: 1, llm: 1, export: 1 });
    } finally {
      gate.release();
      await f.service.close();
    }
  },
);

it('wakes only the owning lane after task, subject, storyboard, shot image, archive and copy writes succeed', async () => {
  const f = await scheduler();
  const createTask = vi.spyOn(f.store.tasks, 'create').mockResolvedValue(receipt as never);
  const createSubject = vi
    .spyOn(f.store.subjectTasks, 'create')
    .mockResolvedValue(receipt as never);
  const createStoryboard = vi
    .spyOn(f.store.storyboardTasks, 'create')
    .mockResolvedValue(receipt as never);
  const createImages = vi
    .spyOn(f.store.shotMedia, 'createImages')
    .mockResolvedValue(receipt as never);
  const createArchive = vi
    .spyOn(f.store.jianyingExports, 'create')
    .mockResolvedValue(receipt as never);
  const createCopy = vi.spyOn(f.store.copies, 'create').mockResolvedValue(receipt as never);
  const getArchive = vi
    .spyOn(f.store.jianyingExports, 'get')
    .mockResolvedValueOnce({ ...receipt, state: 'succeeded' } as never)
    .mockResolvedValue({ ...receipt, state: 'unknown' } as never);
  const scope = { shotId: id };
  const cases = [
    {
      lane: 'llm',
      write: () => f.service.createTask(actor, id, 'script_confirm', null, input),
      persist: createTask,
    },
    {
      lane: 'llm',
      write: () =>
        f.service.createSubjectTask(actor, id, 'subject_extract', {
          requestId,
          sourceRevision: 1,
          episodeIds: [id],
          modelRef,
        }),
      persist: createSubject,
    },
    {
      lane: 'llm',
      write: () => f.service.submitStoryboard(actor, id, { requestId, modelRef }),
      persist: createStoryboard,
    },
    {
      lane: 'dispatch',
      write: () => f.service.createShotImages(actor.userId, scope, { ...input, parameters: {} }),
      persist: createImages,
    },
    {
      lane: 'export',
      write: () => f.service.createJianyingExport(actor.userId, id, { requestId }),
      persist: createArchive,
    },
    {
      lane: 'dispatch',
      write: () => f.service.createCopy(actor.userId, id, { requestId, baseRevision: 1 }),
      persist: createCopy,
    },
  ] as const;
  try {
    for (const { lane, write, persist } of cases) {
      const saved = Promise.withResolvers<typeof receipt>();
      // The round must not start while the write is still pending.
      persist.mockImplementationOnce(() => saved.promise as never);
      const result = write();
      await f.flush();
      expect(f.calls()).toEqual({ dispatch: 0, llm: 0, export: 0 });
      saved.resolve(receipt);
      expect(await result).toBe(receipt);
      expect(persist).toHaveBeenCalledOnce();
      await f.flush();
      expect(f.calls()).toEqual({ dispatch: 0, llm: 0, export: 0, [lane]: 1 });
      f.clear();
    }

    createArchive.mockRejectedValueOnce(new Error('fixture write failure'));
    await expect(f.service.createJianyingExport(actor.userId, id, { requestId })).rejects.toThrow(
      'fixture write failure',
    );
    expect(await f.service.getJianyingExport(actor.userId, id, id)).toMatchObject({
      state: 'succeeded',
    });
    await f.flush();
    expect(f.calls()).toEqual({ dispatch: 0, llm: 0, export: 0 });
    expect(await f.service.getJianyingExport(actor.userId, id, id)).toMatchObject({
      state: 'unknown',
    });
    await f.flush();
    expect(f.calls()).toEqual({ dispatch: 0, llm: 0, export: 1 });
    expect(getArchive).toHaveBeenCalledTimes(2);
  } finally {
    await f.service.close();
  }
});

it.each(['subject candidate', 'shot image'] as const)(
  'wakes dispatch only for a model edit of a %s',
  async (kind) => {
    const f = await scheduler();
    const uploaded = {
      requestId,
      baseRevision: 1,
      candidateId: id,
      assetId: id,
      mode: 'uploaded',
    } as const;
    const model = {
      requestId,
      baseRevision: 1,
      candidateId: id,
      mode: 'model',
      routeTarget: { kind: 'model', modelRef },
      instruction: 'Fixture',
      parameters: {},
    } as const;
    const uploadSubject = vi
      .spyOn(f.store.subjectMedia, 'uploadedEdit')
      .mockResolvedValue(receipt as never);
    const editSubject = vi.spyOn(f.store.subjectImages, 'edit').mockResolvedValue(receipt as never);
    const editShot = vi.spyOn(f.store.shotMedia, 'editImage').mockResolvedValue(receipt as never);
    const edit =
      kind === 'subject candidate'
        ? (value: typeof uploaded | typeof model) => f.service.editCandidate(actor, id, value)
        : (value: typeof uploaded | typeof model) =>
            f.service.editShotImage(actor.userId, id, value);
    try {
      expect(await edit(uploaded)).toBe(receipt);
      await f.flush();
      expect(f.calls()).toEqual({ dispatch: 0, llm: 0, export: 0 });
      expect(await edit(model)).toBe(receipt);
      await f.flush();
      expect(f.calls()).toEqual({ dispatch: 1, llm: 0, export: 0 });
      if (kind === 'subject candidate') {
        expect(uploadSubject).toHaveBeenCalledExactlyOnceWith(actor.userId, id, uploaded);
        expect(editSubject).toHaveBeenCalledExactlyOnceWith(actor.userId, id, model, f.providers);
        expect(editSubject.mock.calls[0]![3]).toBe(f.providers);
      } else {
        expect(editShot).toHaveBeenCalledTimes(2);
        expect(editShot).toHaveBeenNthCalledWith(1, actor.userId, id, uploaded, f.providers);
        expect(editShot).toHaveBeenNthCalledWith(2, actor.userId, id, model, f.providers);
        for (const [, , , providers] of editShot.mock.calls) expect(providers).toBe(f.providers);
      }
    } finally {
      await f.service.close();
    }
  },
);

it('coalesces writes committed after a dispatch scan into the next single-flight round', async () => {
  const f = await scheduler();
  const gate = blockedRound();
  vi.spyOn(f.store.copies, 'create').mockResolvedValue(receipt as never);
  f.rounds.shotMedia.mockImplementationOnce(gate.run);
  try {
    f.service.wake('dispatch');
    await gate.entered;
    for (const copyRequest of [id, requestId]) {
      await f.service.createCopy(actor.userId, id, { requestId: copyRequest, baseRevision: 1 });
    }
    expect(f.calls()).toEqual({ dispatch: 1, llm: 0, export: 0 });
    gate.release();
    await f.flush();
    expect(f.calls()).toEqual({ dispatch: 2, llm: 0, export: 0 });
  } finally {
    gate.release();
    await f.service.close();
  }
});

it('keeps later dispatch work moving after an earlier runner throws and emits only a fixed event', async () => {
  const f = await scheduler();
  const logged = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
  f.rounds.images.mockRejectedValueOnce(new Error('private-session-fixture'));
  try {
    f.service.wake('dispatch');
    await f.flush();
    expect(f.rounds.copies).toHaveBeenCalledOnce();
    expect(f.rounds.shotMedia).toHaveBeenCalledOnce();
    expect(f.rounds.shotVideo).toHaveBeenCalledOnce();
    expect(f.rounds.edits).toHaveBeenCalledOnce();
    expect(f.rounds.composition).toHaveBeenCalledOnce();
    expect(logged).toHaveBeenCalledOnce();
    const message = String(logged.mock.calls[0]?.[0]);
    expect(JSON.parse(message)).toMatchObject({ event: 'DRAMA_IMAGE_ROUND_FAILED' });
    expect(message).not.toContain('private-session-fixture');
  } finally {
    logged.mockRestore();
    await f.service.close();
  }
});

it.each(['completion', 'timeout'] as const)(
  'ends an execute storyboard wait on LLM %s while an export remains blocked',
  async (outcome) => {
    const f = await scheduler();
    const exporting = blockedRound();
    const generating = blockedRound();
    f.rounds.export.mockImplementationOnce(exporting.run);
    f.rounds.llm.mockImplementationOnce(generating.run);
    const get = vi
      .spyOn(f.store.tasks, 'get')
      .mockResolvedValueOnce(receipt as TaskRow)
      .mockResolvedValue({ ...receipt, state: 'succeeded' } as TaskRow);
    vi.spyOn(f.store.storyboardTasks, 'create').mockResolvedValue(receipt as never);
    try {
      f.service.wake('export');
      await exporting.entered;
      const pending = f.service.submitStoryboard(actor, id, {
        requestId,
        modelRef,
        baseSetRevision: 1,
        mode: 'execute',
        instruction: 'Fixture',
      });
      await generating.entered;
      await vi.advanceTimersByTimeAsync(749);
      expect(get).toHaveBeenCalledOnce();
      if (outcome === 'completion') {
        generating.release();
        await f.flush();
      } else {
        await vi.advanceTimersByTimeAsync(1);
      }
      expect(get).toHaveBeenCalledTimes(2);
      expect(await pending).toMatchObject({ id });
      expect(f.calls()).toEqual({ dispatch: 0, llm: 1, export: 1 });
    } finally {
      generating.release();
      exporting.release();
      await f.service.close();
    }
  },
);

it.each(['dispatch', 'llm', 'export', 'request'] as const)(
  'stops 2000 ms polling and drains %s before closing the pool',
  async (last) => {
    const f = await scheduler();
    const work = {
      dispatch: blockedRound(),
      llm: blockedRound(),
      export: blockedRound(),
      request: blockedRound(),
    };
    f.rounds.copies.mockImplementationOnce(work.dispatch.run);
    f.rounds.llm.mockImplementationOnce(work.llm.run);
    f.rounds.export.mockImplementationOnce(work.export.run);
    try {
      await vi.advanceTimersByTimeAsync(1999);
      expect(f.calls()).toEqual({ dispatch: 0, llm: 0, export: 0 });
      await vi.advanceTimersByTimeAsync(1);
      const admitted = f.service.run(work.request.run);
      await Promise.all(Object.values(work).map((job) => job.entered));
      const closing = f.service.close();
      expect(f.service.close()).toBe(closing);
      expect(vi.getTimerCount()).toBe(0);
      f.service.wake('llm');
      f.service.wake();
      await expect(f.service.run(settled)).rejects.toMatchObject({ code: 'DRAMA_UNAVAILABLE' });
      for (const [kind, job] of Object.entries(work)) {
        if (kind !== last) job.release();
      }
      await f.flush();
      expect(f.closePool).not.toHaveBeenCalled();
      work[last].release();
      await admitted;
      await closing;
      expect(f.closePool).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(6000);
      expect(f.calls()).toEqual({ dispatch: 1, llm: 1, export: 1 });
    } finally {
      for (const job of Object.values(work)) job.release();
      await f.service.close();
    }
  },
);
