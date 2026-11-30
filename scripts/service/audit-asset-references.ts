import { once } from 'node:events';
import { readAssetDatabaseURL } from '../../src/assets/config.ts';
import { auditAssetReferences } from '../../src/asset-library/reference-audit.ts';
import { auditExternalAssetReferences } from '../../src/asset-library/external-reference-audit.ts';
import { auditAssetDependencies } from '../../src/asset-library/dependency-audit.ts';
import { auditMediaDependencies } from '../../src/asset-library/media-dependency-audit.ts';

const controller = new AbortController(),
  interrupt = () => controller.abort();
let outputFailed = false,
  databaseCleanupFinished = false;
const outputError = () => {
  outputFailed = true;
  process.exitCode = 1;
  controller.abort();
  if (databaseCleanupFinished) process.exit(1);
};
process.once('SIGINT', interrupt);
process.once('SIGTERM', interrupt);
// This standalone command keeps its handler until process exit, including pending pipe errors.
process.stdout.on('error', outputError);
const emit = async (value: unknown) => {
  controller.signal.throwIfAborted();
  if (process.stdout.destroyed) throw new Error('REFERENCE_AUDIT_OUTPUT_FAILED');
  if (!process.stdout.write(JSON.stringify(value) + '\n'))
    await once(process.stdout, 'drain', { signal: controller.signal });
};
try {
  const args = process.argv.slice(2),
    ids: string[] = [];
  const external = args.length === 1 && args[0] === '--external';
  const dependencies = args.length === 1 && args[0] === '--dependencies';
  const media = args.length === 1 && args[0] === '--media-dependencies';
  for (let index = 0; !external && !dependencies && !media && index < args.length; index += 2) {
    if (args[index] !== '--asset-id' || !args[index + 1])
      throw new Error('REFERENCE_AUDIT_INPUT_INVALID');
    ids.push(args[index + 1]!);
  }
  const url = readAssetDatabaseURL();
  if (!url) throw new Error('REFERENCE_AUDIT_CONFIG_REQUIRED');
  const report = media
    ? await auditMediaDependencies(url, { signal: controller.signal, onPage: emit })
    : dependencies
      ? await auditAssetDependencies(url, { signal: controller.signal, onPage: emit })
      : external
        ? await auditExternalAssetReferences(url, {
            ...(process.env.MIO_AUTH_DATABASE_URL
              ? { authDatabaseURL: process.env.MIO_AUTH_DATABASE_URL }
              : {}),
            ...(process.env.MIO_PROVIDERS_DATABASE_URL
              ? { providerDatabaseURL: process.env.MIO_PROVIDERS_DATABASE_URL }
              : {}),
            signal: controller.signal,
            onPage: emit,
          })
        : await auditAssetReferences(url, {
            ...(ids.length ? { assetIds: ids } : {}),
            signal: controller.signal,
            onPage: emit,
          });
  if (controller.signal.aborted) {
    report.status = outputFailed ? 'failed' : 'interrupted';
    report.errorCode = outputFailed
      ? 'REFERENCE_AUDIT_OUTPUT_FAILED'
      : media
        ? 'MEDIA_DEPENDENCY_AUDIT_INTERRUPTED'
        : 'REFERENCE_AUDIT_INTERRUPTED';
    console.error(JSON.stringify(report));
  } else await emit(report);
  if (
    report.status !== 'complete' ||
    !('poolClosed' in report ? report.poolClosed : report.poolsClosed)
  )
    process.exitCode = 1;
} catch (error) {
  const message = error instanceof Error ? error.message : '';
  const report = {
    type: 'summary',
    mode: 'read-only',
    status: 'failed',
    gcEnabled: false,
    deletionEligible: false,
    errorCode: ['REFERENCE_AUDIT_INPUT_INVALID', 'REFERENCE_AUDIT_CONFIG_REQUIRED'].includes(
      message,
    )
      ? message
      : 'REFERENCE_AUDIT_FAILED',
  };
  if (controller.signal.aborted || outputFailed) console.error(JSON.stringify(report));
  else await emit(report).catch(() => console.error(JSON.stringify(report)));
  process.exitCode = 1;
} finally {
  process.off('SIGINT', interrupt);
  process.off('SIGTERM', interrupt);
  databaseCleanupFinished = true;
  // Native stdout can keep a queued pipe write alive even after destroy(). The standalone
  // command abandons that incomplete output only after the audit has closed its database pool.
  if (controller.signal.aborted || outputFailed) process.exit(1);
}
