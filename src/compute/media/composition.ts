import { MEDIA_MAX_INPUTS } from '@mio/compute-contracts';
import type {
  MediaParameters,
  MediaRequest,
  SubtitleStyle,
  TimelineItem,
  TimelineTrack,
} from '@mio/compute-contracts';
import { HttpError } from '@mio/foundation/errors';
import { HTTP_STATUS } from '@mio/foundation/http-status';

export interface CompositionSubtitleStyle extends SubtitleStyle {
  readonly fontFamily?: string;
  readonly outlineOn?: boolean;
}

export interface CompositionTimelineItem extends Omit<
  TimelineItem,
  'inputIndex' | 'transform' | 'style'
> {
  readonly assetId?: string;
  readonly visualTransform?: TimelineItem['transform'];
  readonly hasAudio?: boolean;
  readonly style?: CompositionSubtitleStyle;
}

export interface CompositionTrackSettings extends TimelineTrack {
  readonly isMain?: boolean;
  readonly excludeGaps?: boolean;
}

type RenderParameters = MediaParameters['composition.render'];
export interface CompositionDraft {
  readonly resolution: RenderParameters['resolution'];
  readonly aspectRatio: NonNullable<RenderParameters['aspectRatio']>;
  readonly timeline: readonly CompositionTimelineItem[];
  readonly trackSettings: readonly CompositionTrackSettings[];
  readonly subtitleStyle: CompositionSubtitleStyle | null;
}

export type NormalizedTransform =
  | { readonly mode: 'legacy_contain' | 'cover' }
  | {
      readonly mode: 'manual';
      readonly center_x: number;
      readonly center_y: number;
      readonly width: number;
      readonly height: number;
    };

export interface NormalizedSubtitleStyle {
  readonly fontFamily?: string;
  readonly fontSize?: number;
  readonly color?: string;
  readonly outlineColor?: string;
  readonly background?: string;
  readonly textOpacity?: number;
  readonly outlineOpacity?: number;
  readonly backgroundOpacity?: number;
  readonly outlineOn?: boolean;
  readonly backgroundOn?: boolean;
  readonly outline?: number;
  readonly x?: number;
  readonly y?: number;
  readonly align?: 'left' | 'center' | 'right';
}

export function pixelTransform(
  transform: NormalizedTransform,
  size: { width: number; height: number },
): NonNullable<TimelineItem['transform']> {
  if (transform.mode !== 'manual') {
    return {
      fit: transform.mode === 'cover' ? 'cover' : 'contain',
      x: 0,
      y: 0,
      scale: 1,
      rotation: 0,
    };
  }
  return {
    fit: 'manual',
    scale: 1,
    rotation: 0,
    x: (transform.center_x - 0.5) * size.width,
    y: (transform.center_y - 0.5) * size.height,
    width: Math.max(2, transform.width * size.width),
    height: Math.max(2, transform.height * size.height),
  };
}

function rgba(color: string, opacity = 100) {
  return (
    color.toLowerCase() +
    Math.round((opacity * 255) / 100)
      .toString(16)
      .padStart(2, '0')
  );
}
export function subtitleStyle(style: NormalizedSubtitleStyle): CompositionSubtitleStyle {
  const {
    x,
    y,
    align,
    color,
    outlineColor,
    background,
    textOpacity,
    outlineOpacity,
    backgroundOpacity,
    backgroundOn,
    ...rest
  } = style;
  return {
    ...rest,
    ...(x === undefined ? {} : { positionX: x }),
    ...(y === undefined ? {} : { positionY: y }),
    ...(align === undefined ? {} : { textAlign: align }),
    ...(color === undefined ? {} : { color: rgba(color, textOpacity) }),
    ...(outlineColor === undefined ? {} : { outlineColor: rgba(outlineColor, outlineOpacity) }),
    ...(background === undefined
      ? {}
      : { background: rgba(background, backgroundOn ? backgroundOpacity : 0) }),
  };
}

function timelineTrackKind(kind: CompositionTimelineItem['kind']): TimelineTrack['kind'] {
  return kind === 'image' ? 'video' : kind;
}

function renderSubtitleStyle({
  fontFamily,
  outlineOn,
  ...style
}: CompositionSubtitleStyle): SubtitleStyle {
  if (fontFamily !== undefined)
    style.font = fontFamily === 'serif' || fontFamily === 'Noto Serif CJK SC' ? 'serif' : 'sans';
  if (outlineOn === false) style.outline = 0;
  return style;
}

/** Both media processing and packaging consume the same frozen positions and effective values. */
export function compositionTimeline(draft: CompositionDraft) {
  const tracks = new Map<string, TimelineTrack>(
    draft.trackSettings.map(({ kind, index, hidden, locked, volume }) => [
      `${kind}:${index}`,
      {
        kind,
        index,
        ...(hidden === undefined ? {} : { hidden }),
        ...(locked === undefined ? {} : { locked }),
        ...(volume === undefined ? {} : { volume }),
      },
    ]),
  );
  const items = draft.timeline.map(({ visualTransform, hasAudio, style, ...item }) => {
    const kind = timelineTrackKind(item.kind);
    const key = `${kind}:${item.track}`;
    if (!tracks.has(key)) tracks.set(key, { kind, index: item.track });
    const value: Omit<TimelineItem, 'inputIndex'> & { assetId?: string } = {
      ...item,
      ...(visualTransform === undefined ? {} : { transform: visualTransform }),
      ...(hasAudio === false ? { muted: true } : {}),
      ...(item.kind === 'subtitle' && (draft.subtitleStyle !== null || style !== undefined)
        ? { style: renderSubtitleStyle({ ...draft.subtitleStyle, ...style }) }
        : {}),
    };
    return value;
  });
  return {
    tracks: [...tracks.values()],
    items,
  };
}

/** An input shared by several tracks (including detached audio) occupies one stable slot. */
export function compileComposition(
  draft: CompositionDraft,
  requestId: string,
): Extract<MediaRequest, { operation: 'composition.render' }> {
  const timeline = compositionTimeline(draft);
  const byAsset = new Map<string, number>();
  let durationSeconds = 0;
  const items = timeline.items.map(({ assetId, ...item }) => {
    durationSeconds = Math.max(durationSeconds, item.startSeconds + item.durationSeconds);
    if (assetId === undefined) return item;
    let inputIndex = byAsset.get(assetId);
    if (inputIndex === undefined) {
      inputIndex = byAsset.size;
      byAsset.set(assetId, inputIndex);
    }
    return { ...item, inputIndex };
  });
  if (byAsset.size === 0) throw new HttpError(HTTP_STATUS.CONFLICT, 'COMPOSITION_MEDIA_REQUIRED');
  if (byAsset.size > MEDIA_MAX_INPUTS)
    throw new HttpError(HTTP_STATUS.BAD_REQUEST, 'COMPOSITION_INPUT_LIMIT');
  return {
    requestId,
    operation: 'composition.render',
    inputs: Array.from(byAsset.keys(), (assetId) => ({ assetId })),
    parameters: {
      resolution: draft.resolution,
      aspectRatio: draft.aspectRatio,
      durationSeconds,
      tracks: timeline.tracks,
      items,
    },
  };
}
