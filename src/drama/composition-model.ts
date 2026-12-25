import type { CompositionFields } from './composition-contracts.ts';

export function compositionAssetIds(draft: CompositionFields): string[] {
  const all = new Set(draft.libraryAssetIds);
  for (const { assetId } of draft.timeline) if (assetId !== undefined) all.add(assetId);
  return [...all];
}
