import type { InputMediaFormats } from '../assets/media-formats.ts';
import type { PlatformRouteRecord } from './contracts.ts';
import { serializeRouteInputSnapshot, validateModelRouteEntry } from './onelink/router.ts';

/** Reuse route invariants, without rewriting unrelated fields from a prior declaration. */
export function mergeRouteFormats(row: PlatformRouteRecord, formats: InputMediaFormats) {
  const metadata = row.capability_metadata;
  const spec = row.param_spec;
  const capabilityMetadata =
    row.operation === 'chat'
      ? { ...metadata, allowedInputImageTypes: [...formats.image] }
      : metadata;
  let paramSpec = spec;
  switch (row.operation) {
    case 'image.generate':
      paramSpec = { ...spec, allowedInputImageTypes: formats.image };
      break;
    case 'audio.clone':
      paramSpec = { ...spec, allowedSampleTypes: formats.audio };
      break;
    case 'video.generate':
      paramSpec = {
        ...spec,
        parameters: { ...(spec.parameters as object), allowedInputMedia: formats },
      };
      break;
  }
  const entry = validateModelRouteEntry({
    ...serializeRouteInputSnapshot(row),
    capabilityMetadata,
    // Existing OpenAI edit declarations may still carry the retired generate flag.
    // Match resolveImageRoute for validation and keep the original stored flag.
    paramSpec:
      row.driver === 'openai-images' && paramSpec.allowGenerateReferences === true
        ? { ...paramSpec, allowGenerateReferences: false }
        : paramSpec,
  });
  return {
    ...entry,
    capabilityMetadata,
    paramSpec,
    requestDefaults: row.request_defaults,
    outputSpec: row.output_spec,
    source: row.source,
    sourceVersion: row.source_version,
  };
}
