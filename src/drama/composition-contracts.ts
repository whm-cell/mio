import type {
  MediaParameters,
  SubtitleStyle,
  TimelineItem,
  TimelineTrack,
} from '@mio/compute-contracts';
import type { RevisionInput } from './script-contracts.ts';

export const COMPOSITION_ASPECT_RATIOS = ['16:9', '9:16', '1:1', 'auto'] as const;
export const COMPOSITION_RESOLUTIONS = ['720p', '1080p', '4k'] as const;
export type CompositionAspectRatio = (typeof COMPOSITION_ASPECT_RATIOS)[number];
export type CompositionResolution = MediaParameters['composition.render']['resolution'];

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

export interface CompositionFields {
  readonly name: string;
  readonly resolution: CompositionResolution;
  readonly aspectRatio: CompositionAspectRatio;
  readonly timeline: readonly CompositionTimelineItem[];
  readonly libraryAssetIds: readonly string[];
  readonly trackSettings: readonly CompositionTrackSettings[];
  readonly subtitleStyle: CompositionSubtitleStyle | null;
}

export interface CompositionRow {
  readonly id: string;
  readonly ownerId: string;
  readonly projectId: string;
  readonly episodeId: string;
  readonly revision: number;
  readonly draft: CompositionFields;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

export interface CompositionCreate {
  readonly requestId: string;
  readonly name: string;
  readonly resolution?: CompositionResolution;
  readonly aspectRatio?: CompositionAspectRatio;
}

export interface CompositionPatch extends RevisionInput {
  readonly fields: Partial<CompositionFields>;
}

export interface CompositionCopy extends RevisionInput {
  readonly name?: string;
}

export interface JianyingExportInput {
  readonly requestId: string;
  readonly compositionId?: string;
  readonly baseRevision?: number;
  readonly format?: 'jypack';
}

export type JianyingExportFormat = 'directory' | NonNullable<JianyingExportInput['format']>;

export type CompositionRenderInput = RevisionInput;

export interface MediaWaveformInput {
  readonly requestId: string;
  readonly assetId: string;
}
