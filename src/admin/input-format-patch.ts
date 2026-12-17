import { HTTP_STATUS } from '@mio/foundation/http-status';
import type { InputMediaFormats } from '../assets/media-formats.ts';
import { ProviderError } from '../providers/contracts.ts';
import type {
  PlatformRouteRecord,
  ProviderOperation,
  VideoParameterSpec,
} from '../providers/contracts.ts';
import { mergeRouteFormats } from '../providers/input-formats.ts';
import { canonicalRouteComparable } from '../providers/onelink/router.ts';
import type { ProviderService } from '../providers/service.ts';
import { AdminError } from './contracts.ts';
import type { AdminPrincipal } from './contracts.ts';

export interface FormatPatchItem {
  rawModelId: string;
  operation: ProviderOperation;
  vendor: string;
  driver: string;
  inputFormats: InputMediaFormats | null;
  source?: string;
  sourceVersion?: string;
}

export function isPatchSource(value: unknown, field: 'source' | 'sourceVersion'): value is string {
  if (typeof value !== 'string' || /[\x00-\x1f\x7f]/.test(value)) return false;
  const label = value.trim();
  return (
    label.length > 0 &&
    label.length <= (field === 'source' ? 500 : 200) &&
    label !== 'onelink-v1-models' &&
    label !== 'legacy-complete-discovery' &&
    !label.includes('://') &&
    !label.startsWith('//') &&
    // Legacy route sources can point to local directories. Versions are opaque labels.
    (field === 'sourceVersion' || (!label.startsWith('/') && !label.endsWith('/')))
  );
}

function routeFormats(row: PlatformRouteRecord): InputMediaFormats | undefined {
  switch (row.operation) {
    case 'chat':
      if (!row.capability_metadata.inputModalities?.includes('image')) return;
      return { image: row.capability_metadata.allowedInputImageTypes!, video: [], audio: [] };
    case 'image.generate': {
      const image = row.param_spec.allowedInputImageTypes as string[];
      if (image.length) return { image, video: [], audio: [] };
      return;
    }
    case 'video.generate': {
      const parameters = row.param_spec.parameters as VideoParameterSpec | undefined;
      if (!parameters || (!parameters.maxImages && !parameters.maxVideos && !parameters.maxAudios))
        return;
      const { image, video, audio } = parameters.allowedInputMedia!;
      return { image, video, audio };
    }
    case 'audio.clone':
      return { image: [], video: [], audio: row.param_spec.allowedSampleTypes as string[] };
  }
}

export function exportFormatPatch(rows: readonly PlatformRouteRecord[]) {
  const items = [];
  for (const row of rows) {
    const inputFormats = routeFormats(row);
    if (!inputFormats) continue;
    items.push({
      rawModelId: row.raw_model_id,
      operation: row.operation,
      vendor: row.vendor,
      driver: row.driver,
      inputFormats,
      ...(isPatchSource(row.source, 'source') ? { source: row.source } : {}),
      ...(isPatchSource(row.source_version, 'sourceVersion')
        ? { sourceVersion: row.source_version }
        : {}),
    });
  }
  return { schemaVersion: 1 as const, items };
}

function matchRoutes(rows: readonly PlatformRouteRecord[]) {
  const byKey = new Map(rows.map((row) => [row.raw_model_id + '\0' + row.operation, row]));
  return (item: FormatPatchItem) => byKey.get(item.rawModelId + '\0' + item.operation);
}

function patchCandidate(row: PlatformRouteRecord | undefined, item: FormatPatchItem) {
  if (!row) return 'skipped_not_found' as const;
  if (row.driver !== item.driver || row.vendor !== item.vendor)
    return 'skipped_driver_mismatch' as const;
  const formats = item.inputFormats;
  if (
    !formats ||
    !routeFormats(row) ||
    (row.operation !== 'video.generate' &&
      (formats.video.length ||
        (row.operation === 'audio.clone' ? formats.image.length : formats.audio.length)))
  )
    return 'invalid_formats' as const;
  return mergeRouteFormats(
    {
      ...row,
      source: item.source ?? row.source,
      source_version: item.sourceVersion ?? row.source_version,
    },
    formats,
  );
}

export function previewFormatPatch(
  rows: readonly PlatformRouteRecord[],
  items: readonly FormatPatchItem[],
) {
  const lookup = matchRoutes(rows);
  return {
    items: items.map((item) => {
      const row = lookup(item);
      let candidate;
      try {
        candidate = patchCandidate(row, item);
      } catch (error) {
        if (!(error instanceof ProviderError) || error.code !== 'ROUTE_INVALID') throw error;
        candidate = 'invalid_formats' as const;
      }
      const status =
        typeof candidate === 'string'
          ? candidate
          : canonicalRouteComparable(row!) === canonicalRouteComparable(candidate)
            ? ('unchanged' as const)
            : ('ready_to_update' as const);
      return {
        rawModelId: item.rawModelId,
        operation: item.operation,
        status,
        declarationVersion: row?.declaration_version ?? null,
        currentFormats: row ? (routeFormats(row) ?? null) : null,
        nextFormats: item.inputFormats,
      };
    }),
  };
}

export async function publishFormatPatch(
  rows: readonly PlatformRouteRecord[],
  items: readonly (FormatPatchItem & { expectedDeclarationVersion: number })[],
  principal: AdminPrincipal,
  providers: ProviderService,
) {
  const lookup = matchRoutes(rows);
  try {
    const entries = items.map((item) => {
      const row = lookup(item);
      if (row?.declaration_version !== item.expectedDeclarationVersion)
        throw new AdminError(HTTP_STATUS.CONFLICT, 'ROUTE_REVISION_CONFLICT');
      const candidate = patchCandidate(row, item);
      if (candidate === 'invalid_formats')
        throw new AdminError(HTTP_STATUS.BAD_REQUEST, 'ROUTE_INVALID');
      if (typeof candidate === 'string')
        throw new AdminError(HTTP_STATUS.CONFLICT, 'ROUTE_REVISION_CONFLICT');
      return candidate;
    });
    return await providers.importRouteEntries(
      entries,
      {
        actorType: 'admin',
        actorId: principal.admin.id,
        actorName: principal.admin.username,
        summary: 'Import model input formats',
      },
      items.map((item) => item.expectedDeclarationVersion),
    );
  } catch (error) {
    if (error instanceof ProviderError) {
      const { status, code, publicMessage } = error;
      throw new AdminError(
        status,
        code,
        code,
        publicMessage === undefined ? undefined : { publicMessage },
      );
    }
    throw error;
  }
}
