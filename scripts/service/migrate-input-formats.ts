import { Pool } from 'pg';
import {
  IMAGE_INPUT_TYPES,
  SAMPLE_INPUT_TYPES,
  legacyVideoInputs,
} from '../../src/assets/media-formats.ts';
import type { InputMediaFormats } from '../../src/assets/media-formats.ts';
import { readProviderConfig } from '../../src/providers/config.ts';
import type { PlatformRouteRecord, VideoParameterSpec } from '../../src/providers/contracts.ts';
import { mergeRouteFormats } from '../../src/providers/input-formats.ts';
import { ProviderStore } from '../../src/providers/store.ts';

function missingFormats(row: PlatformRouteRecord): InputMediaFormats | undefined {
  const spec = row.param_spec;
  const metadata = row.capability_metadata;
  switch (row.operation) {
    case 'chat':
      if (metadata.inputModalities?.includes('image') && !('allowedInputImageTypes' in metadata))
        return { image: IMAGE_INPUT_TYPES, video: [], audio: [] };
      break;
    case 'image.generate':
      if (!('allowedInputImageTypes' in spec)) {
        const operations = spec.supportedOperations as string[];
        const references =
          spec.allowGenerateReferences ||
          operations.includes('edit') ||
          operations.includes('outpaint');
        return { image: references ? IMAGE_INPUT_TYPES : [], video: [], audio: [] };
      }
      break;
    case 'video.generate': {
      const parameters = spec.parameters as VideoParameterSpec | undefined;
      // V1 declarations with no parameters are display-only and cannot accept files.
      if (parameters && !('allowedInputMedia' in parameters)) return legacyVideoInputs(parameters);
      break;
    }
    case 'audio.clone':
      if (!('allowedSampleTypes' in spec))
        return { image: [], video: [], audio: SAMPLE_INPUT_TYPES };
  }
}

const args = process.argv.slice(2);
if (args.length && (args.length !== 1 || args[0] !== '--apply'))
  throw new Error('Usage: migrate-input-formats.ts [--apply]');
const config = readProviderConfig();
if (!config) throw new Error('PROVIDER_CONFIG: provider configuration required');
const pool = new Pool({ connectionString: config.databaseURL, connectionTimeoutMillis: 5000 });
try {
  const { rows } = await pool.query<PlatformRouteRecord>(
    "SELECT * FROM mio_provider_model_routes WHERE provider_type='onelink' ORDER BY raw_model_id,operation",
  );
  const entries = [];
  const versions = [];
  for (const row of rows) {
    const formats = missingFormats(row);
    if (!formats) continue;
    entries.push(mergeRouteFormats(row, formats));
    versions.push(row.declaration_version);
  }
  const apply = args[0] === '--apply';
  if (apply && entries.length)
    await new ProviderStore(pool, config).importRouteEntries(
      entries,
      {
        actorType: 'cli',
        actorId: null,
        actorName: 'migrate-input-formats',
        actionOverride: 'cli-import',
        summary: 'Backfill input media formats',
      },
      versions,
    );
  console.log(JSON.stringify({ apply, candidates: entries.length }));
} finally {
  await pool.end();
}
