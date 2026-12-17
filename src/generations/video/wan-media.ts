import { setTimeout as delay } from 'node:timers/promises';
import { sha256Utf8 } from '@mio/foundation/hash';
import type { createMediaService } from '../../compute/media/service.ts';
import { VideoInputRejected, type VideoJobCommand } from './execution.ts';

type InputProbes = Pick<
  ReturnType<typeof createMediaService>,
  'sourceProbes' | 'createForBusiness'
>;

// Measure each distinct, owned object once. Repeated reference slots still count
// against the provider's totals. The caller supplies the bounded pre-submit signal.
export async function checkWanMedia(
  media: InputProbes | undefined,
  ownerId: string,
  jobId: string,
  command: VideoJobCommand,
  signal: AbortSignal,
) {
  const timed = command.inputSnapshot.filter(
    (r) => r.mediaType === 'audio' || r.mediaType === 'video',
  );
  if (!timed.length) return;
  if (!media) throw new Error('VIDEO_INPUT_UNAVAILABLE');
  const targets = [...new Set(timed.map((ref) => ref.assetId))].map((assetId) => {
    const object = command.inputObjects?.[assetId];
    if (!object) throw new Error('VIDEO_INPUT_UNAVAILABLE');
    const hash = sha256Utf8(`mio:wan-probe:${jobId}:${assetId}`);
    const requestId = `${hash.slice(0, 8)}-${hash.slice(8, 12)}-4${hash.slice(13, 16)}-8${hash.slice(17, 20)}-${hash.slice(20, 32)}`;
    return { assetId, key: object.key, requestId };
  });
  const measured = new Map<string, number>();
  const requested = new Set<string>();
  while (measured.size < targets.length) {
    signal.throwIfAborted();
    const pending = targets.filter((t) => !measured.has(t.assetId));
    const probes = new Map((await media.sourceProbes(ownerId, pending)).map((p) => [p.assetId, p]));
    for (const target of pending) {
      signal.throwIfAborted();
      const found = probes.get(target.assetId);
      if (!found) throw new Error('VIDEO_INPUT_UNAVAILABLE');
      const { probe, etag, state } = found;
      if (probe && etag && etag === command.inputObjects?.[target.assetId]?.etag) {
        if (
          !Number.isFinite(probe.durationSeconds) ||
          probe.durationSeconds <= 0 ||
          timed.some(
            (r) =>
              r.assetId === target.assetId &&
              (r.mediaType === 'audio' ? !probe.hasAudio : !probe.hasVideo),
          )
        )
          throw new VideoInputRejected('万相参考素材需要有效时长和对应的音频或视频轨道');
        measured.set(target.assetId, probe.durationSeconds);
      } else if (state === null && !requested.has(target.assetId)) {
        requested.add(target.assetId);
        await media.createForBusiness(
          { userId: ownerId },
          {
            operation: 'media.probe',
            requestId: target.requestId,
            inputs: [{ assetId: target.assetId }],
            parameters: { sourceRanges: true },
          },
          { output: null },
        );
      } else if (state !== 'accepted' && state !== 'queued' && state !== 'running')
        throw new Error('VIDEO_INPUT_UNAVAILABLE');
    }
    if (measured.size < targets.length) await delay(1000, undefined, { signal });
  }
  let video = 0,
    audio = 0;
  for (const ref of timed) {
    const seconds = measured.get(ref.assetId)!;
    if (ref.mediaType === 'video') video += seconds;
    else audio += seconds;
  }
  const duration = command.request.parameters.durationSeconds ?? 5;
  if (video > 15 || audio > 15)
    throw new VideoInputRejected('万相参考视频和参考音频的总时长各不能超过 15 秒');
  if (duration !== -1 && video + duration > 30)
    throw new VideoInputRejected('万相参考视频和生成视频的总时长不能超过 30 秒');
}
