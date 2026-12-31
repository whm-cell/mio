import { compositionDimensions } from '@mio/compute-contracts';
import { HTTP_STATUS } from '@mio/foundation/http-status';
import { compileComposition, pixelTransform, subtitleStyle } from '../compute/media/composition.ts';
import type {
  CompositionTimelineItem,
  CompositionTrackSettings,
} from '../compute/media/composition.ts';
import { parseMediaEditRequest } from './media-input.ts';
import { CanvasError, invalidBody } from './contracts.ts';
import type { ClipProject } from './contracts.ts';

const lanes = { V: 'video', A: 'audio', S: 'subtitle' } as const;

/** The editor stores one-based tracks and normalized geometry. The worker consumes zero-based tracks and pixels. */
export function clipRenderRequest(
  clip: ClipProject,
  assetBySource: ReadonlyMap<string, string>,
  requestId: string,
) {
  // Match the editor canvas before an aspect ratio has been chosen (including sound-only projects).
  const resolution = clip.resolution ?? '1080p';
  const aspectRatio = clip.aspectRatio ?? '16:9';
  let size: ReturnType<typeof compositionDimensions> | undefined;
  const timeline = clip.segments.map((segment): CompositionTimelineItem => {
    const timing = {
      track: Number(segment.track.slice(1)) - 1,
      startSeconds: segment.start,
      durationSeconds: segment.duration,
      ...(segment.hidden === undefined ? {} : { hidden: segment.hidden }),
      ...(segment.muted === undefined ? {} : { muted: segment.muted }),
    };
    if (segment.type === 'subtitle')
      return {
        ...timing,
        kind: segment.type,
        text: segment.text,
        ...(segment.style === undefined ? {} : { style: subtitleStyle(segment.style) }),
      };
    const assetId = assetBySource.get(segment.sourceId);
    if (assetId === undefined)
      throw new CanvasError(
        HTTP_STATUS.CONFLICT,
        'CLIP_SOURCE_UNAVAILABLE',
        'CLIP_SOURCE_NOT_RESOLVED',
      );
    if (segment.visualTransform && !size) {
      try {
        size = compositionDimensions(resolution, aspectRatio);
      } catch (error) {
        if (error instanceof Error && error.message === 'MEDIA_INPUT_INVALID') invalidBody();
        throw error;
      }
    }
    return {
      ...timing,
      kind: segment.type,
      assetId,
      ...(segment.offset === undefined ? {} : { sourceStartSeconds: segment.offset }),
      ...(segment.speed === undefined ? {} : { speed: segment.speed }),
      ...(segment.volume === undefined ? {} : { volume: segment.volume }),
      ...(segment.hasAudio === undefined ? {} : { hasAudio: segment.hasAudio }),
      ...(segment.useSourceEnd ? { useSourceEnd: true } : {}),
      ...(segment.visualTransform
        ? { visualTransform: pixelTransform(segment.visualTransform, size!) }
        : {}),
    };
  });
  const trackSettings = Object.entries(clip.trackSettings ?? {}).map(
    ([track, settings]): CompositionTrackSettings => ({
      ...settings,
      kind: lanes[track[0] as keyof typeof lanes],
      index: Number(track.slice(1)) - 1,
    }),
  );
  return parseMediaEditRequest(
    compileComposition(
      { resolution, aspectRatio, timeline, trackSettings, subtitleStyle: null },
      requestId,
    ),
  );
}
