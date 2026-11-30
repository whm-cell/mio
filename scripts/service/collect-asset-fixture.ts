import { lstat, readFile } from 'node:fs/promises';
import { Pool } from 'pg';
import { isUuidV4 } from '@mio/foundation/identifiers';
import { readAssetConfig } from '../../src/assets/config.ts';
import { createVersionedCosGcStorage } from '../../src/integrations/cos.ts';
import { createGcClaimStore, validateGcApproval } from '../../src/asset-library/gc-claims.ts';
import type { GcApproval } from '../../src/asset-library/gc-claims.ts';
import { executeGcClaim } from '../../src/asset-library/gc-executor.ts';
import { checkAssetGcSchema } from '../../src/asset-library/gc-schema.ts';

// Historical collection remains unavailable. Only an explicitly reviewed disposable fixture
// can enter this bounded operator command, using separate restricted object credentials.
const [action, input, extra] = process.argv.slice(2);
let pool: Pool | undefined;
const ids: string[] = [];
try {
  if (
    extra ||
    !input ||
    !['--claim-fixture', '--resume-fixture'].includes(action ?? '') ||
    process.env.MIO_RUN_GC_FIXTURE !== 'yes'
  )
    throw new Error('GC_FIXTURE_OPT_IN_REQUIRED');
  if (!process.env.MIO_GC_COS_SECRET_ID || !process.env.MIO_GC_COS_SECRET_KEY)
    throw new Error('GC_RESTRICTED_CREDENTIALS_REQUIRED');
  const config = readAssetConfig({
    ...process.env,
    MIO_COS_SECRET_ID: process.env.MIO_GC_COS_SECRET_ID,
    MIO_COS_SECRET_KEY: process.env.MIO_GC_COS_SECRET_KEY,
    MIO_COS_SESSION_TOKEN: process.env.MIO_GC_COS_SESSION_TOKEN,
  });
  if (!config) throw new Error('GC_DATABASE_REQUIRED');
  let approval: GcApproval | undefined;
  if (action === '--claim-fixture') {
    const file = await lstat(input);
    if (!file.isFile() || file.isSymbolicLink() || file.size > 262144 || file.mode & 0o077)
      throw new Error('GC_APPROVAL_FILE_INVALID');
    approval = JSON.parse(await readFile(input, 'utf8')) as GcApproval;
    validateGcApproval(approval);
  } else if (!isUuidV4(input)) throw new Error('GC_CLAIM_ID_INVALID');
  pool = new Pool({ connectionString: config.databaseURL, connectionTimeoutMillis: 5000, max: 1 });
  await checkAssetGcSchema(pool);
  const store = createGcClaimStore(pool);
  const objects = createVersionedCosGcStorage(config);
  if (approval) {
    for (const object of approval.objects) {
      const claim = await store.claim(approval, object.assetId);
      ids.push(claim.id);
      console.log(JSON.stringify({ claimId: claim.id, status: 'claimed' }));
    }
  } else ids.push(input);
  // No automatic retry. A later explicit resume reconciles the same frozen version.
  for (const id of ids) {
    try {
      const result = await executeGcClaim(store, objects, id);
      console.log(JSON.stringify(result));
      if (result.status !== 'completed') process.exitCode = 1;
    } catch {
      console.log(JSON.stringify({ claimId: id, status: 'unconfirmed' }));
      process.exitCode = 1;
    }
  }
} catch (error) {
  const code =
    error instanceof Error && /^GC_[A-Z_]+$/.test(error.message)
      ? error.message
      : 'GC_FIXTURE_FAILED';
  console.error(JSON.stringify({ status: 'failed', errorCode: code, claimIds: ids }));
  process.exitCode = 1;
} finally {
  await pool?.end();
}
