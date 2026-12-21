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
export interface ProjectSnapshot {
  name: string;
  assets: ReadonlyMap<string, string>;
  coverId: string | null;
  voiceBindings: VoiceBindings;
  restore(
    client: AssetTransaction,
    ownerId: string,
    ids: ReadonlyMap<string, string>,
  ): Promise<string>;
}
