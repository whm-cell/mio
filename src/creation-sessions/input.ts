import { HttpError } from '@mio/foundation/errors';
import { sha256Utf8 } from '@mio/foundation/hash';
import { isUuidV4 } from '@mio/foundation/identifiers';
import { decodeAudioCreate } from '../audio/jobs/service.ts';
import { decodeWorkbenchImageParameters } from '../generations/image/admission.ts';
import { canonicalImageValue } from '../generations/image/contracts.ts';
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
