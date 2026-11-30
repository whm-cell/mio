import { isUuidV4 } from '@mio/foundation/identifiers';
import { readAssetConfig } from '../../src/assets/config.ts';
import { createCosStorage } from '../../src/integrations/cos.ts';
import { verifyAssetIntegrity } from '../../src/asset-library/integrity-verifier.ts';

const controller = new AbortController();
const abort = () => controller.abort();
process.once('SIGINT', abort);
process.once('SIGTERM', abort);
try {
  const args = process.argv.slice(2);
  const apply = args.includes('--apply');
  const input = args.filter((arg) => arg !== '--apply');
  if (
    input.length !== 2 ||
    input[0] !== '--asset-id' ||
    !isUuidV4(input[1]!.toLowerCase()) ||
    args.filter((arg) => arg === '--apply').length > 1
  )
    throw new Error('ASSET_INTEGRITY_INPUT_INVALID');
  const config = readAssetConfig();
  if (!config) throw new Error('ASSET_INTEGRITY_CONFIG_REQUIRED');
  const report = await verifyAssetIntegrity(config.databaseURL, createCosStorage(config), {
    assetId: input[1]!,
    apply,
    signal: controller.signal,
  });
  console.log(JSON.stringify(report));
  if (report.status !== 'verified' || !report.databaseClosed) process.exitCode = 1;
} catch (error) {
  const code =
    error instanceof Error && error.message === 'ASSET_INTEGRITY_INPUT_INVALID'
      ? 'ASSET_INTEGRITY_INPUT_INVALID'
      : 'ASSET_INTEGRITY_CONFIG_REQUIRED';
  console.error(
    JSON.stringify({ status: 'failed', phase: 'input', errorCode: code, write: 'not-applied' }),
  );
  process.exitCode = 1;
} finally {
  process.removeListener('SIGINT', abort);
  process.removeListener('SIGTERM', abort);
}
