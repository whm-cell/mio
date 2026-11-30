import { auditAssetReferences } from './reference-audit.ts';
import type { ReferenceAuditAsset } from './reference-audit.ts';

export interface AssetGcObservation {
  assetId: string;
  disposition: 'retained' | 'review' | 'blocked';
  heldCategories: string[];
  reasons: string[];
  deletionEligible: false;
}

/** Zero observed holds are a review item, never permission to delete an object. */
export function inspectGcAsset(asset: ReferenceAuditAsset): AssetGcObservation {
  const reasons: string[] = [];
  const count = (value: string): bigint | undefined => {
    if (!/^(0|[1-9][0-9]{0,18})$/.test(value)) {
      if (!reasons.includes('AUDIT_COUNT_INVALID')) reasons.push('AUDIT_COUNT_INVALID');
      return;
    }
    return BigInt(value);
  };
  const heldCategories = Object.entries(asset.holds)
    .filter(([, value]) => (count(value) ?? 0n) > 0n)
    .map(([category]) => category);
  if (!asset.registeredKeyPresent) reasons.push('REGISTERED_KEY_MISSING');
  for (const [value, reason] of [
    [asset.unknownReferences, 'UNKNOWN_CONSUMER'],
    [asset.unverifiedReferences, 'UNVERIFIED_REFERENCE'],
    [asset.invalidReferenceOwners, 'REFERENCE_OWNER_CONFLICT'],
    [asset.dependencyEdges, 'DEPENDENCY_RECONCILIATION_REQUIRED'],
  ] as const)
    if ((count(value) ?? 0n) > 0n) reasons.push(reason);
  count(asset.storedReferences);
  for (const source of Object.values(asset.sources))
    for (const [value, reason] of [
      [source.observed, undefined],
      [source.missingReference, 'MISSING_REFERENCE'],
      [source.conflictingReference, 'REFERENCE_IDENTITY_CONFLICT'],
      [source.invalidOwner, 'SOURCE_OWNER_CONFLICT'],
    ] as const)
      if ((count(value) ?? 0n) > 0n && reason && !reasons.includes(reason)) reasons.push(reason);
  return {
    assetId: asset.assetId,
    disposition: reasons.length ? 'blocked' : heldCategories.length ? 'retained' : 'review',
    heldCategories,
    reasons,
    deletionEligible: false,
  };
}

/** Read-only planning uses the audit's single snapshot and bounded cursor pages. */
export async function dryRunAssetGc(
  databaseURL: string,
  options: {
    assetIds?: readonly string[];
    signal?: AbortSignal;
    onPage(page: {
      type: 'gc-observations';
      snapshotAt: string;
      items: AssetGcObservation[];
    }): Promise<void>;
  },
) {
  const counts = { retained: 0, review: 0, blocked: 0 };
  const audit = await auditAssetReferences(databaseURL, {
    ...(options.assetIds ? { assetIds: options.assetIds } : {}),
    ...(options.signal ? { signal: options.signal } : {}),
    async onPage(page) {
      const items = page.items.map(inspectGcAsset);
      for (const item of items) counts[item.disposition]++;
      await options.onPage({ type: 'gc-observations', snapshotAt: page.snapshotAt, items });
    },
  });
  const blockers = [
    'CONSUMER_COVERAGE_NOT_ATTESTED',
    ...audit.unobservedSources.map((source) => 'UNOBSERVED_SOURCE:' + source),
    ...Object.entries(audit.sourceIssues)
      .filter(([, value]) => value !== '0')
      .map(([source]) => 'SOURCE_ISSUE:' + source),
  ];
  if (audit.status !== 'complete' || !audit.poolClosed) blockers.push('AUDIT_INCOMPLETE');
  if (audit.missingRequestedIds.length) blockers.push('REQUESTED_ASSET_UNAVAILABLE');
  return {
    type: 'summary' as const,
    mode: 'dry-run' as const,
    status: audit.status,
    gcEnabled: false as const,
    deletionEligible: false as const,
    clearance: 'blocked' as const,
    snapshotAt: audit.snapshotAt,
    assets: audit.assets,
    counts,
    blockers,
    audit,
  };
}
