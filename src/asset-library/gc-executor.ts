import { epochMs } from '@mio/foundation/time';
import type { createGcClaimStore, GcClaim } from './gc-claims.ts';

export interface GcObjectIdentity {
  versionId: string;
  etag: string;
  size: number;
}
export interface VersionedGcStorage {
  /** Null must be an authenticated exact object/version 404, never a permission error. */
  head(key: string, versionId?: string): Promise<GcObjectIdentity | null>;
  deleteVersion(key: string, versionId: string): Promise<void>;
}
const matches = (head: GcObjectIdentity, claim: GcClaim) =>
  head.versionId === claim.object_version &&
  head.etag === claim.etag &&
  head.size === Number(claim.size_bytes);

/** One bounded DELETE; uncertain responses recover the original immutable version. */
export async function executeGcClaim(
  store: ReturnType<typeof createGcClaimStore>,
  storage: VersionedGcStorage,
  id: string,
) {
  const claim = await store.acquire(id);
  if (!claim) return { claimId: id, status: 'busy-or-completed' as const };
  try {
    const original = await storage.head(claim.object_key, claim.object_version);
    if (original && !matches(original, claim)) throw new Error('GC_OBJECT_IDENTITY_CONFLICT');
    const current = await storage.head(claim.object_key);
    if (current && !matches(current, claim)) throw new Error('GC_OBJECT_IDENTITY_CONFLICT');
    if (original) {
      if (claim.lease_until.getTime() - epochMs() < 180_000) throw new Error('GC_LEASE_LOST');
      await storage.deleteVersion(claim.object_key, claim.object_version);
    }
    if (await storage.head(claim.object_key, claim.object_version))
      throw new Error('GC_OBJECT_UNCONFIRMED');
    if (await storage.head(claim.object_key)) throw new Error('GC_OBJECT_IDENTITY_CONFLICT');
    await store.settle(claim, true);
    return { claimId: id, status: 'completed' as const };
  } catch {
    await store.settle(claim, false).catch(() => {});
    return { claimId: id, status: 'unconfirmed' as const };
  }
}
