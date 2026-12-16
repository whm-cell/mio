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

const privateValue =
  /[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}|(?:^|[^a-z0-9])(?:sk[-_]|bearer\b|api[-_ ]?key|token\b|secret\b|password\b|authorization\b)/i;

export function isPatchIdentifier(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    Buffer.byteLength(value) <= 256 &&
    /^[\p{L}\p{N}][\p{L}\p{N} ._+():（）-]*$/u.test(value) &&
    !privateValue.test(value) &&
    !/^[a-f0-9]{32}$/i.test(value)
  );
}

export function isPatchSource(value: unknown): value is string {
  return (
    isPatchIdentifier(value) &&
    value.length <= 128 &&
    value.trim() === value &&
    !value.includes(':') &&
    !['onelink-v1-models', 'legacy-complete-discovery'].includes(value)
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
    if (![row.raw_model_id, row.vendor, row.driver].every(isPatchIdentifier))
      throw new AdminError(HTTP_STATUS.BAD_REQUEST, 'ADMIN_INPUT_INVALID');
    items.push({
      rawModelId: row.raw_model_id,
      operation: row.operation,
      vendor: row.vendor,
      driver: row.driver,
      inputFormats,
      // The existing route source may contain a full URL or private operator notes.
      ...(isPatchSource(row.source) && row.source === row.vendor ? { source: row.source } : {}),
      ...(isPatchSource(row.source_version) &&
      /^(?:sha256-[a-f0-9]{64}|v?\d{1,4}(?:[.-]\d{1,4}){0,3})$/.test(row.source_version)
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
  try {
    return mergeRouteFormats(
      {
        ...row,
        source: item.source ?? row.source,
        source_version: item.sourceVersion ?? row.source_version,
      },
      formats,
    );
  } catch (error) {
    if (error instanceof ProviderError && error.code === 'ROUTE_INVALID')
      return 'invalid_formats' as const;
    throw error;
  }
}

export function previewFormatPatch(
  rows: readonly PlatformRouteRecord[],
  items: readonly FormatPatchItem[],
) {
  const lookup = matchRoutes(rows);
  return {
    items: items.map((item) => {
      const row = lookup(item);
      const candidate = patchCandidate(row, item);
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
  try {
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
    if (error instanceof ProviderError) throw new AdminError(error.status, error.code);
    throw error;
  }
}
