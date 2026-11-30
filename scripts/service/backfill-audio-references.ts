import {
  isAudioRawKey as rawKey,
  readAudioCloneSample as cloneSample,
} from '../../src/asset-library/audio-reference-snapshot.ts';
import type { AudioReferenceSnapshot as Expected } from '../../src/asset-library/audio-reference-snapshot.ts';
import { Pool } from 'pg';
import { isUuidV4 } from '@mio/foundation/identifiers';
import { readAssetDatabaseURL } from '../../src/assets/config.ts';
import { checkAssetLibrarySchema } from '../../src/asset-library/schema.ts';
import { bindLibraryReference } from '../../src/asset-library/store.ts';
import type { LibraryReference } from '../../src/asset-library/store.ts';
import { checkAudioSchema } from '../../src/audio/jobs/schema.ts';
import { checkVoiceSchema } from '../../src/audio/voices/schema.ts';

const args = process.argv.slice(2);
if (args.length > 1 || (args.length === 1 && args[0] !== '--apply'))
  throw new Error('Usage: audio-references:backfill [--apply]');
const assetURL = readAssetDatabaseURL();
if (!assetURL) throw new Error('ASSET_CONFIG: explicit database URL required');
const providerURL = process.env.MIO_PROVIDERS_DATABASE_URL;
try {
  if (!providerURL || !['postgres:', 'postgresql:'].includes(new URL(providerURL).protocol))
    throw new Error();
} catch {
  throw new Error('PROVIDER_CONFIG: explicit PostgreSQL database URL required');
}
const apply = args.includes('--apply');
const poolOptions = {
  max: 2,
  connectionTimeoutMillis: 5000,
  statement_timeout: 15000,
  lock_timeout: 5000,
};
const assets = new Pool({ ...poolOptions, connectionString: assetURL });
const providers = new Pool({ ...poolOptions, connectionString: providerURL });
const kinds = ['audio-clone-input', 'audio-output', 'voice-preview'] as const;
type Kind = (typeof kinds)[number];
type Issue = { source: 'job' | 'voice' | 'reference'; id: string; code: string };
type Job = {
  id: string;
  owner_id: string;
  request_id: string;
  digest: string;
  kind: string;
  status: string;
  input: unknown;
  output_asset_id: string;
  output_key: string;
  output_etag: string | null;
  record_id: string | null;
  record_owner: string | null;
  record_asset: string | null;
};
const zero = '00000000-0000-0000-0000-000000000000';
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const sampleProjection =
  "jsonb_build_object('sampleAssetId',j.input->'sampleAssetId','sampleAuthorization',j.input->'sampleAuthorization','sample',j.input->'sample')";
const report = {
  jobs: 0,
  clone_inputs: 0,
  output_positions: 0,
  unpublished_outputs: 0,
  voice_previews: 0,
  malformed_source: 0,
  invalid_asset: 0,
  missing_reference: 0,
  conflicting_reference: 0,
  bound: 0,
  references_scanned: 0,
  malformed_reference: 0,
  unmatched_reference: 0,
  unmatched_by_kind: { 'audio-clone-input': 0, 'audio-output': 0, 'voice-preview': 0 },
  details: [] as Issue[],
  omitted_details: 0,
};
let stopSignal: NodeJS.Signals | null = null;
function interrupt(signal: NodeJS.Signals) {
  stopSignal = signal;
  console.error('AUDIO_REFERENCE_BACKFILL_INTERRUPTING');
}
process.once('SIGINT', () => interrupt('SIGINT'));
process.once('SIGTERM', () => interrupt('SIGTERM'));
function checkStop() {
  if (stopSignal) throw new Error('AUDIO_REFERENCE_BACKFILL_INTERRUPTED');
}
function note(source: Issue['source'], id: string, code: string) {
  if (report.details.length < 100) report.details.push({ source, id, code });
  else report.omitted_details++;
}
/** One committed position at a time; conflicting and unconfirmed data is never rewritten. */
async function reconcile(
  reference: LibraryReference,
  sourceId: string,
  expected?: Expected,
  optional = false,
): Promise<boolean> {
  checkStop();
  const client = await assets.connect();
  let committed = false;
  try {
    await client.query(apply ? 'BEGIN' : 'BEGIN READ ONLY');
    const row = (
      await client.query<{
        owner_id: string;
        state: string;
        raw_key: string | null;
        source_etag: string | null;
        size_bytes: string;
        filename: string;
        content_type: string;
      }>(
        'SELECT owner_id,state,raw_key,source_etag,size_bytes,filename,content_type FROM mio_assets WHERE id=$1' +
          (apply ? ' FOR UPDATE' : ''),
        [reference.assetId],
      )
    ).rows[0];
    if (!row && optional) {
      await client.query('COMMIT');
      committed = true;
      return false;
    }
    const prior = (
      await client.query<{ asset_id: string }>(
        'SELECT asset_id FROM mio_library_references WHERE owner_id=$1 AND consumer_kind=$2 AND resource_id=$3 AND position_key=$4',
        [reference.ownerId, reference.consumerKind, reference.resourceId, reference.positionKey],
      )
    ).rows[0];
    const source = reference.consumerKind === 'voice-preview' ? 'voice' : 'job';
    const valid =
      row &&
      row.owner_id === reference.ownerId &&
      row.state === 'ready' &&
      row.raw_key &&
      (!expected ||
        (row.raw_key === expected.key &&
          expected.etag !== null &&
          (row.source_etag === expected.etag ||
            (row.source_etag === null && reference.consumerKind === 'audio-clone-input')) &&
          (expected.sizeBytes === undefined || Number(row.size_bytes) === expected.sizeBytes) &&
          (expected.filename === undefined || row.filename === expected.filename) &&
          (expected.contentType === undefined ||
            row.content_type.toLowerCase() === expected.contentType)));
    if (!valid) {
      report.invalid_asset++;
      note(source, sourceId, 'ASSET_NOT_CONFIRMED');
    }
    if (!prior) report.missing_reference++;
    else if (prior.asset_id !== reference.assetId) {
      report.conflicting_reference++;
      note(source, sourceId, 'REFERENCE_CONFLICT');
    }
    const bind = apply && valid && !prior;
    checkStop();
    if (bind) await bindLibraryReference(client, reference);
    await client.query('COMMIT');
    committed = true;
    if (bind) report.bound++;
    return true;
  } catch (error) {
    if (!committed) await client.query('ROLLBACK');
    if (error instanceof Error && error.message === 'LIBRARY_REFERENCE_CONFLICT') {
      report.conflicting_reference++;
      note(
        reference.consumerKind === 'voice-preview' ? 'voice' : 'job',
        sourceId,
        'REFERENCE_CONFLICT',
      );
      return true;
    }
    throw error;
  } finally {
    client.release();
  }
}

async function scanJobs() {
  let cursor = zero;
  for (;;) {
    const batch = await providers.query<{ id: string }>(
      'SELECT id FROM mio_audio_jobs WHERE id>$1 ORDER BY id LIMIT 100',
      [cursor],
    );
    if (!batch.rowCount) return;
    for (const item of batch.rows) {
      checkStop();
      cursor = item.id;
      const client = await providers.connect();
      try {
        await client.query(apply ? 'BEGIN' : 'BEGIN READ ONLY');
        const job = (
          await client.query<Job>(
            'SELECT j.id,j.owner_id,j.request_id,j.digest,j.kind,j.status,' +
              sampleProjection +
              ' AS input,' +
              'j.output_asset_id,j.output_key,j.output_etag,r.id AS record_id,r.owner_id AS record_owner,r.asset_id AS record_asset ' +
              'FROM mio_audio_jobs j LEFT JOIN mio_audio_records r ON r.job_id=j.id WHERE j.id=$1' +
              (apply ? ' FOR SHARE OF j' : ''),
            [item.id],
          )
        ).rows[0];
        if (job) {
          report.jobs++;
          if (job.kind === 'clone') {
            const sample = cloneSample(job.input);
            if (!sample || !isUuidV4(job.request_id) || !/^[0-9a-f]{64}$/.test(job.digest)) {
              report.malformed_source++;
              note('job', job.id, 'CLONE_SNAPSHOT_INVALID');
            } else {
              report.clone_inputs++;
              await reconcile(
                {
                  ownerId: job.owner_id,
                  assetId: sample.assetId,
                  consumerKind: 'audio-clone-input',
                  resourceId: JSON.stringify([job.request_id, job.digest]),
                  positionKey: 'sample',
                },
                job.id,
                sample.expected,
              );
            }
          }
          if (
            job.record_id &&
            (job.record_owner !== job.owner_id || job.record_asset !== job.output_asset_id)
          ) {
            report.malformed_source++;
            note('job', job.id, 'RECORD_IDENTITY_CONFLICT');
          }
          if (!rawKey(job.output_asset_id, job.output_key)) {
            report.malformed_source++;
            note('job', job.id, 'OUTPUT_SNAPSHOT_INVALID');
          } else {
            const observed = await reconcile(
              {
                ownerId: job.owner_id,
                assetId: job.output_asset_id,
                consumerKind: 'audio-output',
                resourceId: job.id,
                positionKey: 'output',
              },
              job.id,
              { key: job.output_key, etag: job.output_etag },
              job.status !== 'ready' && !job.record_id,
            );
            if (observed) report.output_positions++;
            else report.unpublished_outputs++;
          }
        }
        await client.query('COMMIT');
      } catch (error) {
        await client.query('ROLLBACK');
        throw error;
      } finally {
        client.release();
      }
    }
  }
}
async function scanVoices() {
  let cursor = zero;
  for (;;) {
    const batch = await providers.query<{ id: string }>(
      'SELECT id FROM mio_provider_voices WHERE id>$1 AND preview_asset_id IS NOT NULL ORDER BY id LIMIT 100',
      [cursor],
    );
    if (!batch.rowCount) return;
    for (const item of batch.rows) {
      checkStop();
      cursor = item.id;
      const client = await providers.connect();
      try {
        await client.query(apply ? 'BEGIN' : 'BEGIN READ ONLY');
        const voice = (
          await client.query<{ id: string; owner_id: string; preview_asset_id: string }>(
            'SELECT v.id,c.owner_id,v.preview_asset_id FROM mio_provider_voices v JOIN mio_provider_configs c ON c.id=v.provider_id ' +
              'WHERE v.id=$1 AND v.preview_asset_id IS NOT NULL' +
              (apply ? ' FOR SHARE OF v,c' : ''),
            [item.id],
          )
        ).rows[0];
        if (voice) {
          report.voice_previews++;
          await reconcile(
            {
              ownerId: voice.owner_id,
              assetId: voice.preview_asset_id,
              consumerKind: 'voice-preview',
              resourceId: voice.id,
              positionKey: 'preview',
            },
            voice.id,
          );
        }
        await client.query('COMMIT');
      } catch (error) {
        await client.query('ROLLBACK');
        throw error;
      } finally {
        client.release();
      }
    }
  }
}

type ReferenceRow = {
  id: string;
  owner_id: string;
  asset_id: string;
  consumer_kind: Kind;
  resource_id: string;
  position_key: string;
};
async function sourceMatch(row: ReferenceRow): Promise<{ matched: boolean; malformed: boolean }> {
  if (row.consumer_kind === 'audio-clone-input') {
    let identity: unknown;
    try {
      identity = JSON.parse(row.resource_id);
    } catch {
      return { matched: false, malformed: true };
    }
    if (
      !Array.isArray(identity) ||
      identity.length !== 2 ||
      !isUuidV4(identity[0]) ||
      typeof identity[1] !== 'string' ||
      !/^[0-9a-f]{64}$/.test(identity[1]) ||
      JSON.stringify(identity) !== row.resource_id ||
      row.position_key !== 'sample'
    )
      return { matched: false, malformed: true };
    const result = await providers.query<{ input: unknown }>(
      'SELECT ' +
        sampleProjection +
        " AS input FROM mio_audio_jobs j WHERE j.owner_id=$1 AND j.request_id=$2 AND j.digest=$3 AND j.kind='clone'",
      [row.owner_id, identity[0], identity[1]],
    );
    return {
      matched: cloneSample(result.rows[0]?.input)?.assetId === row.asset_id,
      malformed: false,
    };
  }
  const output = row.consumer_kind === 'audio-output';
  if (!uuid.test(row.resource_id) || row.position_key !== (output ? 'output' : 'preview'))
    return { matched: false, malformed: true };
  const found = output
    ? await providers.query(
        'SELECT 1 FROM mio_audio_jobs WHERE id=$1 AND owner_id=$2 AND output_asset_id=$3',
        [row.resource_id, row.owner_id, row.asset_id],
      )
    : await providers.query(
        'SELECT 1 FROM mio_provider_voices v JOIN mio_provider_configs c ON c.id=v.provider_id WHERE v.id=$1 AND c.owner_id=$2 AND v.preview_asset_id=$3',
        [row.resource_id, row.owner_id, row.asset_id],
      );
  return { matched: Boolean(found.rowCount), malformed: false };
}
async function scanReferences() {
  let cursor = zero;
  for (;;) {
    const batch = await assets.query<ReferenceRow>(
      'SELECT id,owner_id,asset_id,consumer_kind,resource_id,position_key FROM mio_library_references WHERE consumer_kind=ANY($1::text[]) AND id>$2 ORDER BY id LIMIT 100',
      [kinds, cursor],
    );
    if (!batch.rowCount) return;
    for (const row of batch.rows) {
      checkStop();
      cursor = row.id;
      report.references_scanned++;
      const result = await sourceMatch(row);
      if (!result.matched) {
        report.unmatched_reference++;
        report.unmatched_by_kind[row.consumer_kind]++;
        if (result.malformed) report.malformed_reference++;
        note(
          'reference',
          row.id,
          result.malformed ? 'REFERENCE_IDENTITY_INVALID' : 'SOURCE_NOT_CONFIRMED',
        );
      }
    }
  }
}
let phase = 'asset-schema';
try {
  checkStop();
  await checkAssetLibrarySchema(assets);
  phase = 'audio-schema';
  await checkAudioSchema(providers);
  phase = 'voice-schema';
  await checkVoiceSchema(providers);
  phase = 'jobs';
  await scanJobs();
  phase = 'voices';
  await scanVoices();
  phase = 'references';
  await scanReferences();
  checkStop();
  console.log(JSON.stringify({ mode: apply ? 'apply' : 'preview', status: 'observed', ...report }));
} catch (error) {
  const code = (error as { code?: unknown } | null)?.code;
  const errorCode = typeof code === 'string' && /^[0-9A-Z]{5}$/.test(code) ? code : null;
  process.exitCode = 1;
  console.error('AUDIO_REFERENCE_BACKFILL_FAILED');
  console.log(
    JSON.stringify({
      mode: apply ? 'apply' : 'preview',
      status: 'incomplete',
      phase,
      errorCode,
      signal: stopSignal,
      ...report,
    }),
  );
} finally {
  await Promise.all([assets.end(), providers.end()]);
}
