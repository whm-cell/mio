import type { transaction } from '../generations/transaction.ts';
import type { lockAssetOwner } from '../asset-library/references.ts';

export type MediaPool = Parameters<typeof transaction>[0];
export type AssetTransaction = Parameters<typeof lockAssetOwner>[0];

export const HOME_EXAMPLE_OWNER_ID = 'system:home-example';
export type Slot = 'canvas' | 'drama';
export type VoiceBindings = Record<
  string,
  { kind: 'private' } | { kind: 'official'; officialVoiceId: string }
>;
export interface NodeDisplay {
  prompt?: string;
  modelName?: string;
  params?: {
    ratio?: string;
    resolution?: string;
    quality?: string;
    generationMode?: string;
    duration?: number;
    voiceName?: string;
    speed?: number;
    pitch?: number;
  };
}
export type CanvasDisplayMeta = Record<string, Record<string, NodeDisplay>>;
type ResolveNames = (
  ownerId: string,
  refs: readonly string[],
) => Promise<ReadonlyMap<string, string>>;
export interface DisplayNames {
  resolveModelNames?: ResolveNames | undefined;
  privateVoiceLabels?:
    ((ownerId: string, jobIds: readonly string[]) => Promise<ReadonlySet<string>>) | undefined;
  resolveVoiceNames?: ResolveNames | undefined;
}
export interface DramaFilm {
  episodeId: string;
  assetId: string;
  completedAt: string;
}
export interface RestoredProject {
  projectId: string;
  canvasDisplayMeta?: CanvasDisplayMeta;
  dramaFilms?: DramaFilm[];
}
export interface ProjectSnapshot {
  name: string;
  assets: ReadonlyMap<string, string>;
  coverId: string | null;
  voiceBindings: VoiceBindings;
  restore(
    client: AssetTransaction,
    ownerId: string,
    ids: ReadonlyMap<string, string>,
  ): Promise<RestoredProject>;
}
