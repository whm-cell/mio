import { expect, it, vi } from 'vitest';
import type { DramaSettings } from '../../src/admin/contracts.ts';
import {
  createDramaSettingsSnapshot,
  defaultDramaSettings,
} from '../../src/admin/drama-settings.ts';

it('keeps synchronous reads off the admin pool and converges after stale and failed refreshes', async () => {
  vi.useFakeTimers();
  const stale = Promise.withResolvers<DramaSettings>();
  const draining = Promise.withResolvers<DramaSettings>();
  const initial = {
    ...defaultDramaSettings,
    revision: 1,
    subjectImageConcurrency: 3,
    updatedAt: '2026-01-01T00:00:00.000Z',
  };
  const saved = { ...initial, revision: 2, subjectImageConcurrency: 6 };
  const read = vi
    .fn<() => Promise<DramaSettings>>()
    .mockReturnValueOnce(stale.promise)
    .mockRejectedValueOnce(new Error('admin database unavailable'))
    .mockResolvedValueOnce({ ...saved, subjectImageConcurrency: 2 })
    .mockReturnValueOnce(draining.promise);
  const snapshot = createDramaSettingsSnapshot({
    initialDramaSettings: initial,
    readDramaSettings: read,
  });
  try {
    await vi.advanceTimersByTimeAsync(9999);
    for (let i = 0; i < 20; i++) expect(snapshot.get()).toBe(3);
    expect(read).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(read).toHaveBeenCalledTimes(1);
    expect(snapshot.get()).toBe(3);

    const late = Promise.withResolvers<DramaSettings>();
    const latePatch = snapshot.save(() => late.promise);
    await snapshot.save(async () => saved);
    late.resolve(initial);
    await latePatch;
    expect(snapshot.get()).toBe(6);
    await vi.advanceTimersByTimeAsync(20000);
    expect(read).toHaveBeenCalledTimes(1);
    stale.resolve({ ...saved, subjectImageConcurrency: 3 });
    await vi.advanceTimersByTimeAsync(0);
    expect(snapshot.get()).toBe(6);

    await vi.advanceTimersByTimeAsync(10000);
    expect(read).toHaveBeenCalledTimes(2);
    expect(snapshot.get()).toBe(6);
    await vi.advanceTimersByTimeAsync(10000);
    expect(read).toHaveBeenCalledTimes(3);
    expect(snapshot.get()).toBe(2);

    await vi.advanceTimersByTimeAsync(10000);
    expect(read).toHaveBeenCalledTimes(4);
    const closed = vi.fn();
    const closing = snapshot.close().then(closed);
    await vi.advanceTimersByTimeAsync(30000);
    expect(read).toHaveBeenCalledTimes(4);
    expect(closed).not.toHaveBeenCalled();
    draining.resolve({ ...saved, subjectImageConcurrency: 1 });
    await closing;
    expect(closed).toHaveBeenCalledOnce();
  } finally {
    stale.resolve(saved);
    draining.resolve(saved);
    await snapshot.close();
    vi.useRealTimers();
  }
});
