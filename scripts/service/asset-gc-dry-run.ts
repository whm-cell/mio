import { once } from 'node:events';
import { readAssetDatabaseURL } from '../../src/assets/config.ts';
import { dryRunAssetGc } from '../../src/asset-library/gc-dry-run.ts';

const controller = new AbortController();
const interrupt = () => controller.abort();
const outputFailed = () => {
  process.exitCode = 1;
  controller.abort();
};
process.once('SIGINT', interrupt);
process.once('SIGTERM', interrupt);
process.stdout.on('error', outputFailed);
const emit = async (value: unknown) => {
  controller.signal.throwIfAborted();
  if (!process.stdout.write(JSON.stringify(value) + '\n'))
    await once(process.stdout, 'drain', { signal: controller.signal });
};
try {
  const args = process.argv.slice(2);
  const ids: string[] = [];
  for (let index = 0; index < args.length; index++) {
    if (args[index] === '--dry-run') continue;
    if (args[index] !== '--asset-id' || !args[index + 1])
      throw new Error('GC_DRY_RUN_INPUT_INVALID');
    ids.push(args[++index]!);
  }
  const databaseURL = readAssetDatabaseURL();
  if (!databaseURL) throw new Error('GC_DRY_RUN_CONFIG_REQUIRED');
  const report = await dryRunAssetGc(databaseURL, {
    ...(ids.length ? { assetIds: ids } : {}),
    signal: controller.signal,
    onPage: emit,
  });
  if (controller.signal.aborted) process.exitCode = 1;
  else await emit(report);
  if (report.status !== 'complete' || !report.audit.poolClosed) process.exitCode = 1;
} catch (error) {
  const message = error instanceof Error ? error.message : '';
  const failure = {
    type: 'summary',
    mode: 'dry-run',
    status: controller.signal.aborted ? 'interrupted' : 'failed',
    gcEnabled: false,
    deletionEligible: false,
    clearance: 'blocked',
    errorCode: [
      'GC_DRY_RUN_INPUT_INVALID',
      'GC_DRY_RUN_CONFIG_REQUIRED',
      'REFERENCE_AUDIT_INPUT_INVALID',
    ].includes(message)
      ? message
      : 'GC_DRY_RUN_FAILED',
  };
  await emit(failure).catch(() => console.error(JSON.stringify(failure)));
  process.exitCode = 1;
} finally {
  process.off('SIGINT', interrupt);
  process.off('SIGTERM', interrupt);
  if (controller.signal.aborted) process.exit(1);
}
