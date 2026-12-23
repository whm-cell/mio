import type { InputMediaFormats } from '../assets/media-formats.ts';
import type { PlatformRouteRecord } from '../providers/contracts.ts';
import { fetchOneLinkAutofillSpecs } from './onelink/model-specs.ts';
import type { OneLinkAutofillSpec } from './onelink/model-specs.ts';
import type { ModelTransport } from './onelink/models.ts';
import {
  mapDocumentTargets,
  readDocumentSuggestion,
  savedDocumentRoute,
  VIDEO_REFERENCE_KEYS,
} from './input-formats.ts';
import type { DocumentRoute, FormatTarget, OfficialLimits } from './input-formats.ts';

type Kind = keyof InputMediaFormats;

export interface AutofillDraft {
  vendor: string;
  driver: string;
  submitPath: string;
  acceptsReferences?: boolean;
  videoMediaKinds?: readonly Kind[];
}

export interface AutofillTarget extends FormatTarget {
  draft?: AutofillDraft;
}

interface AutofillFields {
  contextWindow?: number;
  maxOutputTokens?: number;
  inputModalities?: ['text'] | ['text', 'image'];
  reasoningSupported?: true;
  resolutions?: string[];
  inputFormats?: InputMediaFormats;
  maxReferenceImages?: number;
}

export interface AutofillItem extends FormatTarget {
  readonly status: 'ok' | 'failed';
  readonly fields: AutofillFields;
  onelink:
    | { readonly status: 'ok' | 'not_found' }
    | { readonly status: 'failed'; readonly errorCode: string };
  readonly officialDocs:
    | { readonly status: 'ok'; readonly sourceUrl: string; readonly sourceVersion: string }
    | { readonly status: 'skipped'; readonly reason: 'VISION_DISABLED_BY_ONELINK' }
    | {
        readonly status: 'unsupported_vendor' | 'upstream_unreachable' | 'parse_failed';
        readonly reason: string;
      };
  readonly videoReferences?: OfficialLimits['videoReferences'];
  commonResolutions?: string[];
  contextRange?: [number, number];
  maxOutputRange?: [number, number];
  readonly ignoredFormats?: readonly string[];
  readonly warnings: readonly string[];
}

function documentRoute(
  { rawModelId, operation, draft }: AutofillTarget,
  row: PlatformRouteRecord | undefined,
  enableVision: boolean,
): DocumentRoute | undefined {
  if (!draft) {
    if (!row) return;
    const route = savedDocumentRoute(row);
    if (enableVision) route.mediaKinds = ['image'];
    return route;
  }
  let mediaKinds: readonly Kind[] = [];
  if (
    (operation === 'chat' && (enableVision || draft.acceptsReferences)) ||
    (operation === 'image.generate' && draft.acceptsReferences)
  )
    mediaKinds = ['image'];
  if (operation === 'video.generate' && draft.videoMediaKinds) mediaKinds = draft.videoMediaKinds;
  if (operation === 'audio.clone') mediaKinds = ['audio'];
  return {
    rawModelId,
    operation,
    vendor: draft.vendor,
    driver: draft.driver,
    submitPath: draft.submitPath,
    mediaKinds,
  };
}

async function autofillItem(
  target: AutofillTarget,
  row: PlatformRouteRecord | undefined,
  spec: OneLinkAutofillSpec,
  cancellation: AbortSignal,
  transport: ModelTransport,
): Promise<AutofillItem> {
  const { rawModelId, operation } = target;
  const fields: AutofillFields = {};
  const warnings: string[] = [];
  const base: Omit<AutofillItem, 'status' | 'officialDocs'> = {
    rawModelId,
    operation,
    fields,
    warnings,
    onelink:
      spec.status === 'failed'
        ? { status: spec.status, errorCode: spec.errorCode }
        : { status: spec.status },
  };
  const methods = spec.status === 'ok' && spec.inputMethods?.length ? spec.inputMethods : undefined;
  if (operation === 'chat' && spec.status === 'ok') {
    if (spec.windowFailure) base.onelink = spec.windowFailure;
    warnings.push(...spec.warnings);
    if (spec.contextRange) base.contextRange = spec.contextRange;
    if (spec.maxOutputRange) base.maxOutputRange = spec.maxOutputRange;
    if (spec.contextWindow !== null) fields.contextWindow = spec.contextWindow;
    if (spec.maxOutputTokens !== null) fields.maxOutputTokens = spec.maxOutputTokens;
    if (spec.reasoningSupported) fields.reasoningSupported = true;
    const vision = spec.supportsVision ?? methods?.includes('image');
    if (vision === false) {
      fields.inputModalities = ['text'];
      warnings.push('VISION_DISABLED_BY_ONELINK');
      return {
        ...base,
        status: 'ok',
        officialDocs: { status: 'skipped', reason: 'VISION_DISABLED_BY_ONELINK' },
      };
    }
    if (vision) fields.inputModalities = ['text', 'image'];
  }
  if (operation === 'video.generate' && spec.status === 'ok' && spec.resolutions?.length) {
    fields.resolutions = spec.resolutions;
    if (spec.commonResolutions) {
      base.commonResolutions = spec.commonResolutions;
      warnings.push('CHANNEL_RESOLUTIONS_DIVERGED');
    }
  }

  const enableVision = fields.inputModalities?.length === 2;
  const route = documentRoute(target, row, enableVision);
  const confirmedKinds: readonly Kind[] | undefined =
    operation === 'chat'
      ? enableVision
        ? ['image']
        : undefined
      : methods?.filter((method) => method === 'image' || method === 'video' || method === 'audio');
  const suggestion = await readDocumentSuggestion(route, cancellation, transport, {
    confirmedKinds,
  });
  const { limits } = suggestion;
  if (operation === 'image.generate' && limits?.maxReferenceImages !== undefined)
    fields.maxReferenceImages = limits.maxReferenceImages;
  const videoReferences = limits?.videoReferences && { ...limits.videoReferences };
  if (suggestion.status === 'ok') {
    warnings.push(...suggestion.warnings);
    if (Object.values(suggestion.formats).some((types) => types.length))
      fields.inputFormats = suggestion.formats;
  }
  if (confirmedKinds) {
    for (const [kind, key] of VIDEO_REFERENCE_KEYS) {
      if (confirmedKinds.includes(kind)) continue;
      if (route?.mediaKinds.includes(kind) || videoReferences?.[key])
        warnings.push('ONELINK_REJECTS_' + kind.toUpperCase());
      if (videoReferences) videoReferences[key] = 0;
    }
  } else if (fields.inputFormats || fields.maxReferenceImages || videoReferences) {
    warnings.push('ONELINK_UNCONFIRMED');
  }
  return {
    ...base,
    status: Object.keys(fields).length || videoReferences ? 'ok' : 'failed',
    officialDocs:
      suggestion.status === 'ok'
        ? { status: 'ok', sourceUrl: suggestion.sourceUrl, sourceVersion: suggestion.sourceVersion }
        : { status: suggestion.status, reason: suggestion.reason },
    ...(videoReferences ? { videoReferences } : {}),
    ...(suggestion.status === 'ok' && suggestion.ignoredUpstreamFormats.length
      ? { ignoredFormats: suggestion.ignoredUpstreamFormats }
      : {}),
  };
}

/** Resolve each model once before selecting documents for the effective media inputs. */
export async function fetchModelAutofill(
  targets: readonly AutofillTarget[],
  rows: readonly PlatformRouteRecord[],
  cancellation: AbortSignal,
  transport: ModelTransport = fetch,
) {
  const ids = [...new Set(targets.map((target) => target.rawModelId))];
  const chatIds = new Set(
    targets.filter((target) => target.operation === 'chat').map((target) => target.rawModelId),
  );
  const specs = await fetchOneLinkAutofillSpecs(ids, chatIds, cancellation, transport);
  const byId = new Map(specs.map((spec) => [spec.rawModelId, spec]));
  const items = await mapDocumentTargets(targets, rows, (target, row) =>
    autofillItem(target, row, byId.get(target.rawModelId)!, cancellation, transport),
  );
  return { items };
}
