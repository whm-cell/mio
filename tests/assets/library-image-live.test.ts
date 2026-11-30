import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { expect, it, vi } from 'vitest';
import {
  libraryImageLiveInvocation,
  libraryImageLiveNeedsPolling,
  assertLibraryImageLiveRoute,
  assertLibraryImageLiveMembership,
  waitLibraryImageLiveTask,
} from './library-image-live-input.ts';
import { findFixtureImageRouteConfig } from '../providers/fixtures/onelink-routes-fixture.ts';

it('waits for a durable task returned after 30 seconds within the same total budget', async () => {
  vi.useFakeTimers();
  vi.setSystemTime(0);
  try {
    let finished = false;
    const task = waitLibraryImageLiveTask(
      async () => ({
        upstream_task_id: Date.now() >= 45000 ? 'same-upstream-task' : null,
        async_deadline: new Date(600000),
        state: 'accepted',
      }),
      660000,
    ).then((value) => {
      finished = true;
      return value;
    });
    await vi.advanceTimersByTimeAsync(30000);
    expect(finished).toBe(false);
    await vi.advanceTimersByTimeAsync(15000);
    expect(await task).toEqual({ upstreamTaskId: 'same-upstream-task', deadline: 600000 });
    await expect(
      waitLibraryImageLiveTask(
        async () => ({ upstream_task_id: null, async_deadline: null, state: 'unknown' }),
        660000,
      ),
    ).rejects.toThrow('LIVE_UPSTREAM_ID_NOT_PERSISTED');
    const expired = expect(
      waitLibraryImageLiveTask(
        async () => ({
          upstream_task_id: null,
          async_deadline: null,
          state: 'accepted',
        }),
        46000,
      ),
    ).rejects.toThrow('LIVE_UPSTREAM_ID_NOT_PERSISTED');
    await vi.advanceTimersByTimeAsync(1000);
    await expired;
  } finally {
    vi.useRealTimers();
  }
});

it('stops on rejection or uncertainty instead of waiting until the probe deadline', () => {
  for (const state of [
    'rejected',
    'unknown',
    'failed',
    'completed',
    'partial',
    'materialization_failed',
  ])
    expect(libraryImageLiveNeedsPolling(state)).toBe(false);
  for (const state of ['accepted', 'submitted', 'processing', 'materializing'])
    expect(libraryImageLiveNeedsPolling(state)).toBe(true);
});

it('requires opt-in and one explicit retained dev owner', () => {
  expect(() => libraryImageLiveInvocation(['owner'], undefined)).toThrow(
    'LIBRARY_IMAGE_LIVE_REQUIRES_EXPLICIT_TEST_ENV',
  );
  expect(libraryImageLiveInvocation(['owner_1'], 'yes')).toEqual({
    ownerId: 'owner_1',
    scenario: 'seedream-sync',
  });
  expect(libraryImageLiveInvocation(['owner_1', '--scenario', 'vidu-async'], 'yes')).toEqual({
    ownerId: 'owner_1',
    scenario: 'vidu-async',
  });
  for (const args of [[], ['../owner'], [''], ['a'.repeat(129)]])
    expect(() => libraryImageLiveInvocation(args, 'yes')).toThrow('LIVE_OWNER_REQUIRED');
  for (const args of [
    ['owner', 'other'],
    ['owner', '--scenario', 'other'],
    ['owner', '--scenario'],
    ['owner', '--scenario', 'vidu-async', 'extra'],
  ])
    expect(() => libraryImageLiveInvocation(args, 'yes')).toThrow('LIVE_SCENARIO');
});

it('accepts the existing synchronous minimum-size route and rejects route changes before admission', () => {
  const snapshot = {
    modelId: 'doubao-seedream-4.0',
    profile: 'volcengine-ark-images' as const,
    route: findFixtureImageRouteConfig('doubao-seedream-4.0'),
  };
  expect(() => assertLibraryImageLiveRoute(snapshot, 'seedream-sync')).not.toThrow();
  for (const route of [
    { ...snapshot.route, requiresAsync: true },
    { ...snapshot.route, submitPath: '/volc/other' },
    { ...snapshot.route, paramSpec: { ...snapshot.route.paramSpec, allowedSizes: ['4K'] } },
    { ...snapshot.route, paramSpec: { ...snapshot.route.paramSpec, supportedOperations: [] } },
  ])
    expect(() => assertLibraryImageLiveRoute({ ...snapshot, route }, 'seedream-sync')).toThrow(
      'LIVE_EXISTING_SYNC_ROUTE_REQUIRED',
    );
  expect(() =>
    assertLibraryImageLiveRoute({ ...snapshot, modelId: 'other' }, 'seedream-sync'),
  ).toThrow('LIVE_EXISTING_SYNC_ROUTE_REQUIRED');
});

it('rejects a stale stored model missing from the current supplier catalog without substituting another model', () => {
  const current = [{ id: 'image-vidu-q2' }, { id: 'doubao-seedream-5-0-pro-260628' }];
  expect(() => assertLibraryImageLiveMembership(current, 'doubao-seedream-4.0')).toThrow(
    'LIVE_CURRENT_MODEL_UNAVAILABLE',
  );
  expect(() => assertLibraryImageLiveMembership(current, 'image-vidu-q2')).not.toThrow();
});

it('requires the existing Vidu endpoint and bounded async route for an explicitly selected scenario', () => {
  const route = findFixtureImageRouteConfig('image-vidu-q2');
  const snapshot = {
    modelId: 'image-vidu-q2',
    profile: 'vidu-images' as const,
    route: {
      ...route,
      paramSpec: {
        ...route.paramSpec,
        async: { operations: ['generate' as const], maxQueries: 8, maxAgeSeconds: 600 },
      },
    },
  };
  expect(() => assertLibraryImageLiveRoute(snapshot, 'vidu-async')).not.toThrow();
  for (const changed of [
    { ...snapshot.route, requiresAsync: false },
    { ...snapshot.route, queryPathTemplate: '/vidu/ent/v2/tasks/{task_id}/other' },
    {
      ...snapshot.route,
      paramSpec: {
        ...snapshot.route.paramSpec,
        async: { operations: ['generate' as const], maxQueries: 9, maxAgeSeconds: 600 },
      },
    },
    {
      ...snapshot.route,
      paramSpec: {
        ...snapshot.route.paramSpec,
        async: { operations: ['generate' as const], maxQueries: 8, maxAgeSeconds: 601 },
      },
    },
  ])
    expect(() =>
      assertLibraryImageLiveRoute({ ...snapshot, route: changed }, 'vidu-async'),
    ).toThrow('LIVE_EXISTING_ASYNC_ROUTE_REQUIRED');
});

it('exits the actual entry before reading dev configuration without explicit authorization', () => {
  const result = spawnSync(
    process.execPath,
    [fileURLToPath(new URL('./library-image-live.ts', import.meta.url)), 'owner'],
    {
      cwd: tmpdir(),
      env: { PATH: process.env.PATH },
      encoding: 'utf8',
      timeout: 10000,
    },
  );
  expect(result.status).toBe(1);
  expect(result.stderr).toContain('LIBRARY_IMAGE_LIVE_REQUIRES_EXPLICIT_TEST_ENV');
  expect(result.stdout).toBe('');
});
