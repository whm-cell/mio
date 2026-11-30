import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { epochMs } from '@mio/foundation/time';
import type { ImageAdmissionSnapshot } from '../../src/providers/contracts.ts';

export function libraryImageLiveInvocation(
  argv: string[],
  optIn: string | undefined,
): { ownerId: string; scenario: 'seedream-sync' | 'vidu-async' } {
  assert.equal(optIn, 'yes', 'LIBRARY_IMAGE_LIVE_REQUIRES_EXPLICIT_TEST_ENV');
  assert(/^[A-Za-z0-9_-]{1,128}$/.test(argv[0] ?? ''), 'LIVE_OWNER_REQUIRED');
  const scenario = argv.length === 1 ? 'seedream-sync' : argv[2];
  assert(
    (argv.length === 1 || (argv.length === 3 && argv[1] === '--scenario')) &&
      (scenario === 'seedream-sync' || scenario === 'vidu-async'),
    'LIVE_SCENARIO',
  );
  return { ownerId: argv[0]!, scenario };
}

export function libraryImageLiveNeedsPolling(status: string) {
  return ['accepted', 'submitted', 'processing', 'materializing'].includes(status);
}

export async function waitLibraryImageLiveTask(
  read: () => Promise<{
    upstream_task_id: string | null;
    async_deadline: Date | null;
    state: string;
  }>,
  deadline: number,
) {
  while (epochMs() < deadline) {
    const task = await read();
    if (task.upstream_task_id && task.async_deadline)
      return { upstreamTaskId: task.upstream_task_id, deadline: task.async_deadline.getTime() };
    if (!libraryImageLiveNeedsPolling(task.state)) break;
    await delay(500);
  }
  throw new Error('LIVE_UPSTREAM_ID_NOT_PERSISTED');
}

export function assertLibraryImageLiveMembership(
  models: readonly { id: string }[],
  modelId: string,
) {
  assert(
    models.some((model) => model.id === modelId),
    'LIVE_CURRENT_MODEL_UNAVAILABLE',
  );
}

/** Explicit scenario selection never imports or substitutes a route. */
export function assertLibraryImageLiveRoute(
  snapshot: Pick<ImageAdmissionSnapshot, 'modelId' | 'profile' | 'route'>,
  scenario: 'seedream-sync' | 'vidu-async',
) {
  if (scenario === 'vidu-async') {
    assert(
      snapshot.modelId === 'image-vidu-q2' &&
        snapshot.profile === 'vidu-images' &&
        snapshot.route.submitPath === '/vidu/ent/v2/reference2image' &&
        snapshot.route.queryPathTemplate === '/vidu/ent/v2/tasks/{task_id}/creations' &&
        snapshot.route.requiresAsync &&
        snapshot.route.paramSpec.allowedSizes?.includes('1080p') &&
        snapshot.route.paramSpec.async?.operations.includes('generate') &&
        snapshot.route.paramSpec.async.maxQueries <= 8 &&
        snapshot.route.paramSpec.async.maxAgeSeconds <= 600,
      'LIVE_EXISTING_ASYNC_ROUTE_REQUIRED',
    );
    return;
  }
  assert(
    snapshot.modelId === 'doubao-seedream-4.0' &&
      snapshot.profile === 'volcengine-ark-images' &&
      snapshot.route.submitPath === '/volc/api/v3/images/generations' &&
      !snapshot.route.requiresAsync &&
      snapshot.route.paramSpec.supportedOperations.includes('generate') &&
      snapshot.route.paramSpec.allowedSizes?.includes('1024x1024'),
    'LIVE_EXISTING_SYNC_ROUTE_REQUIRED',
  );
}
