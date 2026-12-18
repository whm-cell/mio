import { parseMediaParameters } from '@mio/compute-contracts';
import { HttpError } from '@mio/foundation/errors';
import { sha256Utf8 } from '@mio/foundation/hash';
import { isUuidV4 } from '@mio/foundation/identifiers';
import { decodeAudioCreate } from '../audio/jobs/service.ts';
import { decodeWorkbenchImageParameters } from '../generations/image/admission.ts';
import {
  canonicalImageValue,
  isSmartUpscaleSize,
  validImageGeometry,
  diagnoseImagePrompt,
} from '../generations/image/contracts.ts';
import type { ImageRequestParameters } from '../generations/image/contracts.ts';
import type { ImageRouteTarget } from '../generations/image/execution.ts';
import { decodeVideoCreateRequest } from '../generations/video/contracts.ts';
import type { CertifiedVideoSlot, VideoCreateRequest } from '../generations/video/contracts.ts';

type Fields = Record<string, unknown>;

export type Submission = {
  requestId: string;
  sessionId?: string;
  hash: string;
} & (
  | { kind: 'media.edit'; input: ReturnType<typeof parseEdit> }
  | { kind: 'image.generate'; target: string | ImageRouteTarget; input: ImageRequestParameters }
  | { kind: 'video.generate'; input: VideoCreateRequest; certifiedSlots: CertifiedVideoSlot[] }
  | { kind: 'audio.generate'; input: ReturnType<typeof decodeAudioCreate> }
);

function invalid(): never {
  throw new HttpError(400, 'BODY_INVALID');
}

function fields(value: unknown, allowed: readonly string[]): Fields {
  if (
    !value ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    Object.keys(value).some((name) => !allowed.includes(name))
  )
    invalid();
  return value as Fields;
}

function uuid(value: unknown): value is string {
  return typeof value === 'string' && isUuidV4(value);
}

export type EditRequest = Extract<Submission, { kind: 'media.edit' }>;

function editSource(value: unknown, sessionId: string | undefined) {
  if (!value || typeof value !== 'object' || !('type' in value) || !('assetId' in value)) invalid();
  const { type, assetId } = value;
  if (!uuid(assetId)) invalid();
  if (type === 'creation_turn') {
    const { turnId, cardIndex } = fields(value, ['type', 'turnId', 'cardIndex', 'assetId']);
    if (
      !sessionId ||
      !uuid(turnId) ||
      typeof cardIndex !== 'number' ||
      !Number.isSafeInteger(cardIndex) ||
      cardIndex < 0 ||
      cardIndex > 2147483647
    )
      invalid();
    return { type, turnId, cardIndex, assetId } as const;
  }
  if (sessionId !== undefined) invalid();
  if (type === 'generation_history') {
    const { historyId } = fields(value, ['type', 'assetId', 'historyId']);
    if (!uuid(historyId)) invalid();
    return { type, assetId, historyId } as const;
  }
  if (type === 'library_item') {
    const { itemId } = fields(value, ['type', 'assetId', 'itemId']);
    if (!uuid(itemId)) invalid();
    return { type, assetId, itemId } as const;
  }
  return invalid();
}

function editPrompt(value: unknown, allowEmpty: boolean) {
  if (allowEmpty && (value === undefined || (typeof value === 'string' && !value.trim())))
    return '';
  if (typeof value !== 'string' || !value.isWellFormed() || value.includes('\0')) invalid();
  const issue = diagnoseImagePrompt(value);
  if (issue !== null)
    throw new HttpError(400, 'IMAGE_INPUT_INVALID', undefined, { publicMessage: issue });
  return value;
}

function parseEdit(input: unknown, sessionId: string | undefined) {
  const {
    operation,
    source: raw,
    parameters,
  } = fields(input, ['operation', 'source', 'parameters']);
  const source = editSource(raw, sessionId);
  switch (operation) {
    case 'image.upscale': {
      const { size } = fields(parameters, ['size']);
      if (!isSmartUpscaleSize(size)) invalid();
      return { operation, source, parameters: { size } } as const;
    }
    case 'image.outpaint': {
      const { geometry, prompt } = fields(parameters, ['geometry', 'prompt']);
      if (!validImageGeometry(geometry)) invalid();
      return {
        operation,
        source,
        parameters: { geometry, prompt: editPrompt(prompt, true) },
      } as const;
    }
    case 'image.inpaint': {
      const { maskAssetId, prompt } = fields(parameters, ['maskAssetId', 'prompt']);
      if (!uuid(maskAssetId)) invalid();
      return {
        operation,
        source,
        parameters: { maskAssetId, prompt: editPrompt(prompt, false) },
      } as const;
    }
    case 'image.erase': {
      const { maskAssetId } = fields(parameters, ['maskAssetId']);
      if (!uuid(maskAssetId)) invalid();
      return { operation, source, parameters: { maskAssetId } } as const;
    }
    case 'image.crop':
    case 'image.flip': {
      const { resultAssetId } = fields(parameters, ['resultAssetId']);
      if (!uuid(resultAssetId) || resultAssetId === source.assetId) invalid();
      return { operation, source, parameters: { resultAssetId } } as const;
    }
    case 'video.frame_extract': {
      const { timestamp } = fields(parameters, ['timestamp']);
      if (
        typeof timestamp !== 'number' ||
        !Number.isFinite(timestamp) ||
        timestamp < 0 ||
        timestamp > 3600
      )
        invalid();
      return { operation, source, parameters: { timestamp } } as const;
    }
    case 'video.upscale': {
      const { resolution } = fields(parameters, ['resolution']);
      if (resolution !== '1080p' && resolution !== '4k') invalid();
      return { operation, source, parameters: { resolution } } as const;
    }
    case 'video.subtitle_remove': {
      const { region } = fields(parameters, ['region']);
      if (region === undefined) return { operation, source, parameters: {} } as const;
      const { x, y, width, height } = fields(region, ['x', 'y', 'width', 'height']);
      if (
        typeof x !== 'number' ||
        typeof y !== 'number' ||
        typeof width !== 'number' ||
        typeof height !== 'number' ||
        !(x >= 0 && y >= 0 && width > 0 && height > 0 && x + width <= 1 && y + height <= 1)
      )
        invalid();
      return { operation, source, parameters: { region: { x, y, width, height } } } as const;
    }
    case 'video.trim':
    case 'audio.trim':
    case 'audio.speed':
      try {
        if (operation === 'audio.speed')
          return {
            operation,
            source,
            parameters: parseMediaParameters('audio.speed', parameters, 1),
          } as const;
        return {
          operation,
          source,
          parameters: parseMediaParameters(operation, parameters, 1),
        } as const;
      } catch (error) {
        if (error instanceof Error && error.message === 'MEDIA_INPUT_INVALID') invalid();
        throw error;
      }
    default:
      return invalid();
  }
}

export function parseSubmission(body: Fields): Submission {
  const { requestId, sessionId, kind, input } = fields(body, [
    'requestId',
    'sessionId',
    'kind',
    'input',
  ]);
  if (!uuid(requestId) || (sessionId !== undefined && !uuid(sessionId))) invalid();
  if (
    !input ||
    typeof input !== 'object' ||
    Array.isArray(input) ||
    Object.hasOwn(input, 'requestId')
  )
    invalid();
  const identity = () => ({
    requestId,
    ...(sessionId === undefined ? {} : { sessionId }),
    hash: sha256Utf8(JSON.stringify(canonicalImageValue(body))),
  });
  switch (kind) {
    case 'media.edit': {
      const edit = parseEdit(input, sessionId);
      return { ...identity(), kind, input: edit };
    }
    case 'image.generate': {
      const { modelRef, sceneKey, parameters } = fields(input, [
        'modelRef',
        'sceneKey',
        'parameters',
      ]);
      const target =
        typeof modelRef === 'string' && sceneKey === undefined
          ? modelRef
          : modelRef === undefined &&
              (sceneKey === 'image.smart_upscale' || sceneKey === 'image.outpaint')
            ? { kind: 'scene' as const, sceneKey }
            : invalid();
      const decoded = decodeWorkbenchImageParameters(requestId, target, parameters);
      return { ...identity(), kind, target, input: decoded };
    }
    case 'video.generate': {
      const certifiedSlots: CertifiedVideoSlot[] = [];
      const request = decodeVideoCreateRequest({ ...input, requestId }, certifiedSlots);
      return { ...identity(), kind, input: request, certifiedSlots };
    }
    case 'audio.generate': {
      const request = decodeAudioCreate({ ...input, requestId }, 'workbench');
      if (request.params.voiceModify !== undefined)
        fields(request.params.voiceModify, ['pitch', 'intensity', 'timbre', 'soundEffects']);
      return { ...identity(), kind, input: request };
    }
    default:
      return invalid();
  }
}

export function parseTitle(body: Fields): string {
  const { title } = fields(body, ['title']);
  if (
    typeof title !== 'string' ||
    !title.isWellFormed() ||
    title.includes('\0') ||
    !title.trim() ||
    Array.from(title.trim()).length > 80
  )
    invalid();
  return title.trim();
}

function badQuery(): never {
  throw new HttpError(400, 'QUERY_INVALID');
}

function cursor(raw: string, owner: string): Fields {
  if (raw.length > 1024 || !/^[\w-]+$/.test(raw)) badQuery();
  const bytes = Buffer.from(raw, 'base64url');
  if (bytes.toString('base64url') !== raw) badQuery();
  let value: unknown;
  try {
    value = JSON.parse(bytes.toString('utf8'));
  } catch {
    return badQuery();
  }
  if (
    !value ||
    typeof value !== 'object' ||
    !('ownerId' in value) ||
    value.ownerId !== owner ||
    Object.keys(value).length !== 3
  )
    badQuery();
  return value as Fields;
}

export function queryKeys(query: URLSearchParams, keys: readonly string[]) {
  for (const key of query.keys()) {
    if (!keys.includes(key) || query.getAll(key).length !== 1) badQuery();
  }
}

function page(query: URLSearchParams, owner: string, initial: number) {
  queryKeys(query, ['limit', 'cursor']);
  const raw = query.get('cursor');
  const limit = query.get('limit');
  if (limit !== null && !/^(?:[1-9]\d?|100)$/.test(limit)) badQuery();
  return {
    limit: limit === null ? (raw === null ? initial : 10) : Number(limit),
    after: raw === null ? null : cursor(raw, owner),
  };
}

export function sessionPage(query: URLSearchParams, owner: string) {
  const { limit, after } = page(query, owner, 20);
  if (!after) return { limit, after: null };
  const { lastAcceptedAt, id } = after;
  if (
    !uuid(id) ||
    typeof lastAcceptedAt !== 'string' ||
    !/^(?!0000)\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{6}Z$/.test(lastAcceptedAt) ||
    !Number.isFinite(Date.parse(lastAcceptedAt)) ||
    new Date(lastAcceptedAt).toISOString() !== lastAcceptedAt.slice(0, 23) + 'Z'
  )
    badQuery();
  return { limit, after: { lastAcceptedAt, id } };
}

export function turnPage(query: URLSearchParams, owner: string, sessionId: string) {
  const { limit, after } = page(query, owner, 10);
  if (!after) return { limit, before: null };
  const { sequence } = after;
  if (
    after.sessionId !== sessionId ||
    typeof sequence !== 'number' ||
    !Number.isInteger(sequence) ||
    sequence < 1 ||
    sequence > 2147483647
  )
    badQuery();
  return { limit, before: sequence };
}

export function watchedTurns(query: URLSearchParams): string[] {
  queryKeys(query, ['watchTurnIds']);
  const raw = query.get('watchTurnIds');
  if (raw === null) return [];
  const ids = raw.split(',');
  if (ids.length > 50 || !ids.every(uuid)) badQuery();
  return ids;
}
