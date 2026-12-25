import { expect, it } from 'vitest';
import {
  planSubtitleChunks,
  subtitleBatchSize,
  subtitleTargetSeconds,
} from '../../src/generations/video/subtitle-chunks.ts';

it.each([
  [16, [], [8, 16]],
  [16, [14], [8, 16]],
  [16, [4, 9, 14], [9, 16]],
  [24, [], [12, 24]],
  [24, [1, 4, 10, 16, 20], [10, 24]],
  [30, [29], [14.5, 22.25, 30]],
  [35, [5, 10], [10, 22.5, 35]],
  [35, [1, 7, 13, 22, 24, 31], [13, 24, 35]],
] as const)('plans %ss at %j without a short tail', (duration, scenes, ends) => {
  expect(planSubtitleChunks(duration, scenes)).toEqual(
    ends.map((endSec, index) => ({ startSec: index === 0 ? 0 : ends[index - 1], endSec })),
  );
});

it('uses one absolute timeline for fractional cuts across leaf batches', () => {
  const chunks = planSubtitleChunks(24, [13.01]);
  expect(chunks.map((c) => subtitleTargetSeconds(c, 24))).toEqual([313 / 24, 263 / 24]);
});

it('uses equal subdivisions for long shots and covers the unsampled tail after 4096 cuts', () => {
  const shots = planSubtitleChunks(35, []);
  expect(shots).toHaveLength(3);
  for (const { startSec, endSec } of shots) expect(endSec - startSec).toBeCloseTo(35 / 3, 8);
  const duration = 86400;
  const chunks = planSubtitleChunks(
    duration,
    Array.from({ length: 4096 }, (_, i) => (i + 1) * 0.25),
  );
  let previous = 0;
  for (const { startSec, endSec } of chunks) {
    expect(startSec).toBe(previous);
    expect(endSec - startSec).toBeGreaterThanOrEqual(3.2);
    expect(endSec - startSec).toBeLessThanOrEqual(14.5);
    previous = endSec;
  }
  expect(previous).toBe(duration);
});

it.each([2, 63, 64, 65, 127, 63 * 63 + 1, 63 * 64])(
  'partitions %d inputs into complete concat levels',
  (count) => {
    while (count > 1) {
      let batches = 0;
      for (let remaining = count; remaining > 0;) {
        const take = subtitleBatchSize(remaining);
        expect(take).toBeGreaterThanOrEqual(2);
        expect(take).toBeLessThanOrEqual(Math.min(remaining, 63));
        remaining -= take;
        batches++;
      }
      expect(batches).toBe(Math.ceil(count / 63));
      count = batches;
    }
  },
);
