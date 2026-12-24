import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { buildRenderSnapshot } from '../../src/drama/composition-media-plan.ts';

it('keeps all 256 positions on a shared source and rejects longer migrated timelines', () => {
  const assetId = randomUUID();
  const timeline = Array.from({ length: 256 }, (_, startSeconds) => ({
    kind: 'video' as const,
    assetId,
    track: 0,
    startSeconds,
    durationSeconds: 1,
  }));
  const row = {
    id: randomUUID(),
    ownerId: randomUUID(),
    episodeId: randomUUID(),
    projectId: randomUUID(),
    createdAt: new Date(),
    updatedAt: new Date(),
    revision: 1,
    draft: {
      name: '剪辑',
      resolution: '1080p' as const,
      aspectRatio: '16:9' as const,
      timeline,
      trackSettings: [],
      libraryAssetIds: [],
      subtitleStyle: null,
    },
  };
  const { request } = buildRenderSnapshot(row, randomUUID(), 1);
  expect(request.inputs).toEqual([{ assetId }]);
  expect(request.parameters.items).toHaveLength(256);
  timeline.push({ ...timeline[0]!, startSeconds: 256 });
  expect(() => buildRenderSnapshot(row, randomUUID(), 1)).toThrowError(
    expect.objectContaining({ code: 'COMPOSITION_TIMELINE_LIMIT' }),
  );
});
