import type { SubtitleStyle, TimelineItem, TimelineTrack } from '@mio/compute-contracts';
import type {
  CompositionFields,
  CompositionSubtitleStyle,
  CompositionTimelineItem,
} from './composition-contracts.ts';

export function timelineTrackKind(kind: CompositionTimelineItem['kind']): TimelineTrack['kind'] {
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
export function compositionDraft(draft: CompositionFields) {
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
    name: draft.name,
    resolution: draft.resolution,
    aspectRatio: draft.aspectRatio,
    tracks: [...tracks.values()],
    items,
  };
}

export function compositionAssetIds(draft: CompositionFields): string[] {
  const all = new Set(draft.libraryAssetIds);
  for (const { assetId } of draft.timeline) if (assetId !== undefined) all.add(assetId);
  return [...all];
}
