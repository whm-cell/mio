import type { IncomingMessage, ServerResponse } from 'node:http';
import { HttpError } from '@mio/foundation/errors';
import { HTTP_STATUS } from '@mio/foundation/http-status';
import { isUuidV4 } from '@mio/foundation/identifiers';
import type { AssetPrincipal } from '../assets/contracts.ts';
import { readJsonBody, RequestBodyError } from '../http-request.ts';
import { startHttpResponse, writeApiError } from '../http-response.ts';
import type {
  CopyInput,
  EpisodeCreate,
  EpisodePatch,
  ProjectCreate,
  ProjectFields,
  ProjectPatch,
  ProjectQuery,
  ScriptInput,
  StyleCreate,
  StylePatch,
} from './contracts.ts';
import type { DramaService } from './service.ts';
import type { ScriptImportInput } from './script-imports.ts';
import type {
  AdoptionInput,
  PublishInput,
  RestoreInput,
  RevisionInput,
  StructureOperation,
  StructurePatch,
  TaskInput,
} from './script-contracts.ts';
import type { ProviderPrincipal } from '../providers/contracts.ts';
import type {
  CandidateEditInput,
  CandidateInput,
  ReferenceInput,
  SubjectCreate,
  SubjectFields,
  SubjectPatch,
  SubjectQuery,
  SubjectExtractionInput,
  SubjectFieldsInput,
  SubjectGenerationInput,
  SubjectBatchGenerationInput,
  SubjectImageParameters,
} from './subject-contracts.ts';
import type { HistoryQuery, HistoryCursor } from '../asset-library/contracts.ts';

function invalid(): never {
  throw new RequestBodyError(HTTP_STATUS.BAD_REQUEST, 'BODY_INVALID');
}
function keys(value: Record<string, unknown>, allowed: readonly string[]): void {
  if (Object.keys(value).some((key) => !allowed.includes(key))) invalid();
}
function uuid(value: unknown): string {
  if (typeof value !== 'string' || !isUuidV4(value)) invalid();
  return value;
}
function revision(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) invalid();
  return value;
}
function text(value: unknown, max: number, required = false): string {
  if (
    typeof value !== 'string' ||
    !value.isWellFormed() ||
    value.includes('\u0000') ||
    Array.from(value).length > max ||
    (required && value.trim().length === 0)
  )
    invalid();
  return value;
}
function choice<T extends string>(value: unknown, allowed: readonly T[]): T {
  if (typeof value !== 'string' || !allowed.includes(value as T)) invalid();
  return value as T;
}
const projectKeys = [
  'name',
  'description',
  'coverAssetId',
  'narratorVoiceRef',
  'aspectRatio',
  'creationMode',
  'visualStyle',
  'language',
  'notes',
];
function projectFields(body: Record<string, unknown>): Readonly<Partial<ProjectFields>> {
  const fields: Partial<{ -readonly [K in keyof ProjectFields]: ProjectFields[K] }> = {};
  if (body.name !== undefined) fields.name = text(body.name, 50, true);
  if (body.description !== undefined) fields.description = text(body.description, 300);
  if (body.coverAssetId !== undefined)
    fields.coverAssetId = body.coverAssetId === null ? null : uuid(body.coverAssetId);
  if (body.narratorVoiceRef !== undefined)
    fields.narratorVoiceRef = body.narratorVoiceRef === null ? null : uuid(body.narratorVoiceRef);
  if (body.aspectRatio !== undefined)
    fields.aspectRatio = choice(body.aspectRatio, ['16:9', '9:16', '1:1']);
  if (body.creationMode !== undefined)
    fields.creationMode = choice(body.creationMode, ['dialogue', 'narration']);
  if (body.visualStyle !== undefined) {
    fields.visualStyle = text(body.visualStyle, 1000, true);
    if (fields.visualStyle.startsWith('custom:') && !isUuidV4(fields.visualStyle.slice(7)))
      invalid();
  }
  if (body.language !== undefined) fields.language = text(body.language, 50, true);
  if (body.notes !== undefined) fields.notes = text(body.notes, 3000);
  return fields;
}
function createProject(body: Record<string, unknown>): ProjectCreate {
  keys(body, ['requestId', ...projectKeys]);
  const fields = projectFields(body);
  if (
    fields.name === undefined ||
    fields.aspectRatio === undefined ||
    fields.creationMode === undefined ||
    fields.visualStyle === undefined
  )
    invalid();
  return {
    requestId: uuid(body.requestId),
    name: fields.name,
    aspectRatio: fields.aspectRatio,
    creationMode: fields.creationMode,
    visualStyle: fields.visualStyle,
    description: fields.description ?? '',
    coverAssetId: fields.coverAssetId ?? null,
    narratorVoiceRef: fields.narratorVoiceRef ?? null,
    language: fields.language ?? 'zh-CN',
    notes: fields.notes ?? '',
  };
}
function patchProject(body: Record<string, unknown>): ProjectPatch {
  keys(body, ['baseRevision', ...projectKeys]);
  if (Object.keys(body).length < 2) invalid();
  return { baseRevision: revision(body.baseRevision), ...projectFields(body) };
}
function copyInput(body: Record<string, unknown>, nameLimit = 50): CopyInput {
  keys(body, ['requestId', 'baseRevision', 'name']);
  return {
    requestId: uuid(body.requestId),
    baseRevision: revision(body.baseRevision),
    ...(body.name === undefined ? {} : { name: text(body.name, nameLimit, true) }),
  };
}
function episodeNumber(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1 || value > 100000)
    invalid();
  return value;
}
function createEpisode(body: Record<string, unknown>): EpisodeCreate {
  keys(body, ['requestId', 'episodeNumber', 'title', 'summary']);
  return {
    requestId: uuid(body.requestId),
    episodeNumber: episodeNumber(body.episodeNumber),
    title: text(body.title, 100, true),
    summary: body.summary === undefined ? '' : text(body.summary, 3000),
  };
}
function patchEpisode(body: Record<string, unknown>): EpisodePatch {
  keys(body, ['baseRevision', 'episodeNumber', 'title', 'summary', 'status']);
  if (Object.keys(body).length < 2) invalid();
  return {
    baseRevision: revision(body.baseRevision),
    ...(body.episodeNumber === undefined
      ? {}
      : { episodeNumber: episodeNumber(body.episodeNumber) }),
    ...(body.title === undefined ? {} : { title: text(body.title, 100, true) }),
    ...(body.summary === undefined ? {} : { summary: text(body.summary, 3000) }),
    ...(body.status === undefined
      ? {}
      : {
          status: choice(body.status, [
            'draft',
            'scripted',
            'extracted',
            'storyboarded',
            'editing',
            'edited',
          ]),
        }),
  };
}
function scriptInput(body: Record<string, unknown>): ScriptInput {
  keys(body, ['requestId', 'baseRevision', 'text']);
  return {
    requestId: uuid(body.requestId),
    baseRevision: revision(body.baseRevision),
    text: scriptText(body.text),
  };
}
function importInput(body: Record<string, unknown>): ScriptImportInput {
  keys(body, ['requestId', 'baseRevision', 'assetId']);
  return { ...revisionInput(body), assetId: uuid(body.assetId) };
}
function revisionInput(body: Record<string, unknown>): RevisionInput {
  return { requestId: uuid(body.requestId), baseRevision: revision(body.baseRevision) };
}
function taskInput(body: Record<string, unknown>): TaskInput {
  keys(body, [
    'requestId',
    'baseRevision',
    'modelRef',
    'episodeCount',
    'episodeDurationSeconds',
    'instruction',
  ]);
  const count = body.episodeCount;
  const duration = body.episodeDurationSeconds;
  if (
    count !== undefined &&
    (typeof count !== 'number' || !Number.isInteger(count) || count < 1 || count > 10)
  )
    invalid();
  if (
    duration !== undefined &&
    (typeof duration !== 'number' || !Number.isInteger(duration) || duration < 1 || duration > 3600)
  )
    invalid();
  return {
    ...revisionInput(body),
    modelRef: text(body.modelRef, 512, true),
    ...(count === undefined ? {} : { episodeCount: count as number }),
    ...(duration === undefined ? {} : { episodeDurationSeconds: duration as number }),
    ...(body.instruction === undefined ? {} : { instruction: text(body.instruction, 3000) }),
  };
}
function object(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) invalid();
  return value as Record<string, unknown>;
}
function scriptText(value: unknown): string {
  if (typeof value === 'string' && Buffer.byteLength(value) > 256 * 1024)
    throw new RequestBodyError(HTTP_STATUS.PAYLOAD_TOO_LARGE, 'BODY_TOO_LARGE');
  return text(value, 256 * 1024);
}
function structureOperation(value: unknown): StructureOperation {
  const operation = object(value);
  const op = choice(operation.op, ['add', 'update', 'remove', 'reorder']);
  if (op === 'add') {
    keys(operation, ['op', 'item', 'index']);
    const item = object(operation.item);
    keys(item, ['itemId', 'title', 'summary', 'text']);
    if (
      typeof operation.index !== 'number' ||
      !Number.isInteger(operation.index) ||
      operation.index < 0 ||
      operation.index > 10
    )
      invalid();
    return {
      op,
      index: operation.index,
      item: {
        itemId: uuid(item.itemId),
        title: text(item.title, 100, true),
        summary: text(item.summary, 3000),
        text: scriptText(item.text),
      },
    };
  }
  if (op === 'reorder') {
    keys(operation, ['op', 'itemIds']);
    if (!Array.isArray(operation.itemIds) || operation.itemIds.length > 10) invalid();
    return { op, itemIds: operation.itemIds.map(uuid) };
  }
  if (op === 'remove') {
    keys(operation, ['op', 'itemId']);
    return { op, itemId: uuid(operation.itemId) };
  }
  keys(operation, ['op', 'itemId', 'changes']);
  const changes = object(operation.changes);
  keys(changes, ['title', 'summary', 'text']);
  if (Object.keys(changes).length === 0) invalid();
  return {
    op,
    itemId: uuid(operation.itemId),
    changes: {
      ...(changes.title === undefined ? {} : { title: text(changes.title, 100, true) }),
      ...(changes.summary === undefined ? {} : { summary: text(changes.summary, 3000) }),
      ...(changes.text === undefined ? {} : { text: scriptText(changes.text) }),
    },
  };
}
function structurePatch(body: Record<string, unknown>): StructurePatch {
  keys(body, ['requestId', 'baseRevision', 'operations']);
  if (!Array.isArray(body.operations) || body.operations.length < 1 || body.operations.length > 100)
    invalid();
  return { ...revisionInput(body), operations: body.operations.map(structureOperation) };
}
function publishInput(body: Record<string, unknown>): PublishInput {
  keys(body, ['requestId', 'baseRevision', 'impactPolicy']);
  return {
    ...revisionInput(body),
    impactPolicy: choice(body.impactPolicy, ['preserve_downstream', 'archive_removed']),
  };
}
function adoptionInput(body: Record<string, unknown>): AdoptionInput {
  keys(body, ['requestId', 'baseRevision', 'conversationId', 'turnRequestId']);
  const turnRequestId = text(body.turnRequestId, 80, true);
  if (!/^[A-Za-z0-9_-]+$/.test(turnRequestId)) invalid();
  return { ...revisionInput(body), conversationId: uuid(body.conversationId), turnRequestId };
}
function restoreInput(body: Record<string, unknown>): RestoreInput {
  keys(body, ['requestId', 'baseRevision', 'revisionId']);
  return { ...revisionInput(body), revisionId: uuid(body.revisionId) };
}
function createStyle(body: Record<string, unknown>): StyleCreate {
  keys(body, ['requestId', 'name', 'profile']);
  const profile = text(body.profile, 16384, true);
  if (Buffer.byteLength(profile) > 16384) invalid();
  return { requestId: uuid(body.requestId), name: text(body.name, 50, true), profile };
}
function patchStyle(body: Record<string, unknown>): StylePatch {
  keys(body, ['baseRevision', 'name', 'profile']);
  if (Object.keys(body).length < 2) invalid();
  const profile = body.profile === undefined ? undefined : text(body.profile, 16384, true);
  if (profile !== undefined && Buffer.byteLength(profile) > 16384) invalid();
  return {
    baseRevision: revision(body.baseRevision),
    ...(body.name === undefined ? {} : { name: text(body.name, 50, true) }),
    ...(profile === undefined ? {} : { profile }),
  };
}
function deleteInput(body: Record<string, unknown>): number {
  keys(body, ['baseRevision']);
  return revision(body.baseRevision);
}
function queryInput(params: URLSearchParams, ownerId: string): ProjectQuery {
  const fail = (): never => {
    throw new HttpError(HTTP_STATUS.BAD_REQUEST, 'QUERY_INVALID');
  };
  if (
    [...params.keys()].some(
      (key) => !['q', 'status', 'limit', 'cursor'].includes(key) || params.getAll(key).length !== 1,
    )
  )
    fail();
  const q = params.get('q') ?? '';
  const status = params.get('status') ?? 'active';
  const limit = params.get('limit');
  if (
    !q.isWellFormed() ||
    q.includes('\u0000') ||
    Array.from(q).length > 300 ||
    (status !== 'active' && status !== 'archived') ||
    (limit !== null && !/^[1-9]\d?$|^100$/.test(limit))
  )
    fail();
  let cursor: ProjectQuery['cursor'] = null;
  const raw = params.get('cursor');
  if (raw !== null) {
    try {
      if (raw.length > 4096) return fail();
      const value: unknown = JSON.parse(
        new TextDecoder('utf-8', { fatal: true }).decode(Buffer.from(raw, 'base64url')),
      );
      if (
        !value ||
        typeof value !== 'object' ||
        Array.isArray(value) ||
        Object.keys(value).length !== 4 ||
        !('ownerId' in value) ||
        value.ownerId !== ownerId ||
        !('q' in value) ||
        value.q !== q ||
        !('status' in value) ||
        value.status !== status ||
        !('id' in value) ||
        typeof value.id !== 'string' ||
        !isUuidV4(value.id) ||
        Buffer.from(JSON.stringify(value)).toString('base64url') !== raw
      )
        return fail();
      cursor = value as ProjectQuery['cursor'];
    } catch {
      return fail();
    }
  }
  return {
    q,
    status: status as ProjectQuery['status'],
    limit: limit === null ? 20 : Number(limit),
    cursor,
  };
}

function uuidList(value: unknown, max: number, allowEmpty = true): readonly string[] {
  if (!Array.isArray(value) || value.length > max || (!allowEmpty && value.length === 0)) invalid();
  const ids = value.map(uuid);
  if (new Set(ids).size !== ids.length) invalid();
  return ids;
}
function attributes(value: unknown): Readonly<Record<string, string>> {
  const fields = object(value);
  if (Object.keys(fields).length > 32) invalid();
  return Object.fromEntries(
    Object.entries(fields).map(([key, value]) => [text(key, 50, true), text(value, 1000)]),
  );
}
const subjectKeys = [
  'name',
  'description',
  'attributes',
  'displayPrompt',
  'generationMode',
  'voiceRef',
  'materialId',
];
function subjectFields(
  body: Record<string, unknown>,
): Readonly<Partial<Omit<SubjectFields, 'kind'>>> {
  return {
    ...(body.name === undefined ? {} : { name: text(body.name, 100, true) }),
    ...(body.description === undefined ? {} : { description: text(body.description, 3000) }),
    ...(body.attributes === undefined ? {} : { attributes: attributes(body.attributes) }),
    ...(body.displayPrompt === undefined ? {} : { displayPrompt: text(body.displayPrompt, 3000) }),
    ...(body.generationMode === undefined
      ? {}
      : { generationMode: choice(body.generationMode, ['single', 'three_view']) }),
    ...(body.voiceRef === undefined
      ? {}
      : { voiceRef: body.voiceRef === null ? null : uuid(body.voiceRef) }),
    ...(body.materialId === undefined
      ? {}
      : { materialId: body.materialId === null ? null : uuid(body.materialId) }),
  };
}
function createSubject(body: Record<string, unknown>): SubjectCreate {
  keys(body, ['requestId', 'kind', ...subjectKeys]);
  const fields = subjectFields(body);
  if (fields.name === undefined) invalid();
  const kind = choice(body.kind, ['character', 'scene', 'prop']);
  if (kind !== 'character' && (fields.voiceRef != null || fields.materialId != null)) invalid();
  return {
    requestId: uuid(body.requestId),
    kind,
    name: fields.name,
    description: fields.description ?? '',
    attributes: fields.attributes ?? {},
    displayPrompt: fields.displayPrompt ?? '',
    generationMode: fields.generationMode ?? 'single',
    voiceRef: fields.voiceRef ?? null,
    materialId: fields.materialId ?? null,
  };
}
function patchSubject(body: Record<string, unknown>): SubjectPatch {
  keys(body, ['baseRevision', ...subjectKeys]);
  if (Object.keys(body).length < 2) invalid();
  return { baseRevision: revision(body.baseRevision), ...subjectFields(body) };
}
function subjectQuery(params: URLSearchParams): SubjectQuery {
  if (
    [...params.keys()].some(
      (key) => !['kind', 'episodeId'].includes(key) || params.getAll(key).length !== 1,
    )
  )
    throw new HttpError(HTTP_STATUS.BAD_REQUEST, 'QUERY_INVALID');
  return {
    kind: params.has('kind')
      ? choice(params.get('kind'), ['character', 'scene', 'prop'] as const)
      : null,
    episodeId: params.has('episodeId') ? uuid(params.get('episodeId')) : null,
  };
}
function candidateInput(body: Record<string, unknown>): CandidateInput {
  keys(body, ['requestId', 'baseRevision', 'assetId', 'source']);
  return {
    ...revisionInput(body),
    assetId: uuid(body.assetId),
    source: choice(body.source, ['project_upload', 'library_selected']),
  };
}
function referenceInput(body: Record<string, unknown>): ReferenceInput {
  keys(body, ['baseRevision', 'assetIds', 'primaryAssetId']);
  const assetIds = uuidList(body.assetIds, 54);
  const primaryAssetId =
    body.primaryAssetId === undefined || body.primaryAssetId === null
      ? null
      : uuid(body.primaryAssetId);
  if (primaryAssetId !== null && !assetIds.includes(primaryAssetId)) invalid();
  return { baseRevision: revision(body.baseRevision), assetIds, primaryAssetId };
}
function extractSubjectsInput(body: Record<string, unknown>): SubjectExtractionInput {
  keys(body, ['requestId', 'sourceRevision', 'episodeIds', 'modelRef']);
  return {
    requestId: uuid(body.requestId),
    sourceRevision: revision(body.sourceRevision),
    episodeIds: uuidList(body.episodeIds, 10, false),
    modelRef: text(body.modelRef, 512, true),
  };
}
function fieldsInput(body: Record<string, unknown>): SubjectFieldsInput {
  keys(body, ['requestId', 'baseRevision', 'modelRef']);
  return { ...revisionInput(body), modelRef: text(body.modelRef, 512, true) };
}
function imageParameters(value: unknown): SubjectImageParameters {
  const fields = value === undefined ? {} : object(value);
  keys(fields, [
    'async',
    'maskAssetId',
    'n',
    'background',
    'moderation',
    'quality',
    'size',
    'aspect_ratio',
    'output_format',
    'output_compression',
    'user',
  ]);
  const strings = ['size', 'aspect_ratio', 'user'] as const;
  const parsed: { -readonly [K in keyof SubjectImageParameters]: SubjectImageParameters[K] } = {};
  for (const key of strings) if (fields[key] !== undefined) parsed[key] = text(fields[key], 1000);
  if (fields.background !== undefined)
    parsed.background = choice(fields.background, ['transparent', 'opaque', 'auto']);
  if (fields.moderation !== undefined)
    parsed.moderation = choice(fields.moderation, ['low', 'auto']);
  if (fields.quality !== undefined)
    parsed.quality = choice(fields.quality, ['high', 'medium', 'low', 'auto']);
  if (fields.output_format !== undefined)
    parsed.output_format = choice(fields.output_format, ['png', 'jpeg', 'webp']);
  for (const key of ['n', 'output_compression'] as const)
    if (fields[key] !== undefined) {
      if (typeof fields[key] !== 'number' || !Number.isFinite(fields[key])) invalid();
      parsed[key] = fields[key];
    }
  if (fields.async !== undefined) {
    if (typeof fields.async !== 'boolean') invalid();
    parsed.async = fields.async;
  }
  if (fields.maskAssetId !== undefined) parsed.maskAssetId = uuid(fields.maskAssetId);
  return parsed;
}
function subjectGeneration(
  body: Record<string, unknown>,
  batch: boolean,
): SubjectGenerationInput | SubjectBatchGenerationInput {
  keys(body, [
    'requestId',
    'baseRevision',
    'modelRef',
    'generationMode',
    'parameters',
    ...(batch ? ['subjectIds', 'onlyWithoutPrimary'] : []),
  ]);
  const common: SubjectGenerationInput = {
    ...revisionInput(body),
    modelRef: text(body.modelRef, 512, true),
    ...(body.generationMode === undefined
      ? {}
      : { generationMode: choice(body.generationMode, ['single', 'three_view']) }),
    parameters: imageParameters(body.parameters),
  };
  if (!batch) return common;
  if (body.onlyWithoutPrimary !== undefined && typeof body.onlyWithoutPrimary !== 'boolean')
    invalid();
  return {
    ...common,
    subjectIds: body.subjectIds === undefined ? null : uuidList(body.subjectIds, 54),
    onlyWithoutPrimary: body.onlyWithoutPrimary === true,
  };
}
function candidateEdit(body: Record<string, unknown>): CandidateEditInput {
  const mode = choice(body.mode, ['uploaded', 'model']);
  keys(body, [
    'requestId',
    'baseRevision',
    'candidateId',
    'mode',
    ...(mode === 'uploaded' ? ['assetId'] : ['modelRef', 'instruction', 'parameters']),
  ]);
  const common = { ...revisionInput(body), candidateId: uuid(body.candidateId) };
  return mode === 'uploaded'
    ? { ...common, mode, assetId: uuid(body.assetId) }
    : {
        ...common,
        mode,
        modelRef: text(body.modelRef, 512, true),
        instruction: text(body.instruction, 8000, true),
        parameters: imageParameters(body.parameters),
      };
}
function subjectHistoryQuery(params: URLSearchParams, ownerId: string): HistoryQuery {
  const fail = (): never => {
    throw new HttpError(HTTP_STATUS.BAD_REQUEST, 'QUERY_INVALID');
  };
  if (
    [...params.keys()].some(
      (key) => !['limit', 'cursor'].includes(key) || params.getAll(key).length !== 1,
    )
  )
    fail();
  const limit = params.get('limit');
  if (limit !== null && !/^(?:[1-9]|[1-9][0-9]|100)$/.test(limit)) fail();
  const raw = params.get('cursor');
  let cursor: HistoryCursor | null = null;
  if (raw !== null) {
    try {
      if (raw.length > 1024 || !/^[\w-]+$/.test(raw)) return fail();
      const bytes = Buffer.from(raw, 'base64url');
      if (bytes.toString('base64url') !== raw) return fail();
      const parsed: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
      const value = object(parsed);
      if (
        Object.keys(value).length !== 4 ||
        value.ownerId !== ownerId ||
        value.mediaType !== 'image' ||
        typeof value.historySeq !== 'string' ||
        !/^[1-9][0-9]{0,18}$/.test(value.historySeq) ||
        BigInt(value.historySeq) > 9223372036854775807n ||
        (value.completedAt !== null &&
          (typeof value.completedAt !== 'string' ||
            !/^(?!0000)\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/.test(value.completedAt) ||
            new Date(value.completedAt).toISOString() !==
              value.completedAt.replace(/(\.\d{3})\d{3}Z$/, '$1Z')))
      )
        return fail();
      cursor = value as unknown as HistoryCursor;
    } catch {
      return fail();
    }
  }
  return { mediaType: 'image', limit: limit === null ? 20 : Number(limit), cursor };
}

type Kind =
  | 'projects'
  | 'project'
  | 'copies'
  | 'overview'
  | 'episodes'
  | 'episode'
  | 'script'
  | 'styles'
  | 'style'
  | 'operation'
  | 'workspace'
  | 'workspace-text'
  | 'script-sources'
  | 'storyboard-imports'
  | 'confirm'
  | 'structure'
  | 'resplit'
  | 'regenerate'
  | 'publish'
  | 'reopen'
  | 'revisions'
  | 'revision'
  | 'restore'
  | 'dialogue'
  | 'adoptions'
  | 'subjects'
  | 'subject'
  | 'subject-copies'
  | 'episode-subjects'
  | 'subject-candidates'
  | 'subject-candidate'
  | 'subject-primary'
  | 'subject-references'
  | 'subject-fields'
  | 'subject-extract'
  | 'subject-generations'
  | 'subject-batch'
  | 'subject-edits'
  | 'subject-history'
  | 'task';
interface Route {
  readonly kind: Kind;
  readonly id: string;
  readonly methods: readonly string[];
  readonly childId?: string;
}
function route(path: string): Route | undefined {
  const subjectRoute = path.match(
    /^\/api\/v1\/drama-subjects\/([^/]+)(?:\/(copies|extract-fields|candidates|primary|references|generations|candidate-edits|generation-history)(?:\/([^/]+))?)?$/,
  );
  if (subjectRoute?.[1] && isUuidV4(subjectRoute[1])) {
    const id = subjectRoute[1];
    const childId = subjectRoute[3];
    if (childId !== undefined)
      return subjectRoute[2] === 'candidates' && isUuidV4(childId)
        ? { kind: 'subject-candidate', id, childId, methods: ['DELETE'] }
        : undefined;
    const kinds: Readonly<Record<string, { kind: Kind; methods: readonly string[] }>> = {
      copies: { kind: 'subject-copies', methods: ['POST'] },
      'extract-fields': { kind: 'subject-fields', methods: ['POST'] },
      candidates: { kind: 'subject-candidates', methods: ['GET', 'POST'] },
      primary: { kind: 'subject-primary', methods: ['PUT', 'DELETE'] },
      references: { kind: 'subject-references', methods: ['PUT'] },
      generations: { kind: 'subject-generations', methods: ['POST'] },
      'candidate-edits': { kind: 'subject-edits', methods: ['POST'] },
      'generation-history': { kind: 'subject-history', methods: ['GET'] },
    };
    return subjectRoute[2] === undefined
      ? { kind: 'subject', id, methods: ['GET', 'PATCH', 'DELETE'] }
      : { ...kinds[subjectRoute[2]]!, id };
  }
  const subjects = path.match(
    /^\/api\/v1\/(drama-projects|drama-episodes)\/([^/]+)\/(subjects|subject-generations|script\/extract-subjects)$/,
  );
  if (subjects?.[2] && isUuidV4(subjects[2])) {
    if (subjects[1] === 'drama-episodes')
      return subjects[3] === 'subjects'
        ? { kind: 'episode-subjects', id: subjects[2], methods: ['PUT'] }
        : undefined;
    return {
      id: subjects[2],
      kind:
        subjects[3] === 'subjects'
          ? 'subjects'
          : subjects[3] === 'subject-generations'
            ? 'subject-batch'
            : 'subject-extract',
      methods: subjects[3] === 'subjects' ? ['GET', 'POST'] : ['POST'],
    };
  }
  const nested = path.match(
    /^\/api\/v1\/drama-projects\/([^/]+)\/(script(?:\/.*)?|storyboard-imports|tasks\/([^/]+))$/,
  );
  if (nested?.[1] && isUuidV4(nested[1])) {
    const id = nested[1];
    const suffix = nested[2];
    if (nested[3] && isUuidV4(nested[3]))
      return { kind: 'task', id, childId: nested[3], methods: ['GET'] };
    const routes: Readonly<Record<string, { kind: Kind; methods: readonly string[] }>> = {
      script: { kind: 'workspace', methods: ['GET'] },
      'script/text': { kind: 'workspace-text', methods: ['PUT'] },
      'script/sources': { kind: 'script-sources', methods: ['POST'] },
      'storyboard-imports': { kind: 'storyboard-imports', methods: ['POST'] },
      'script/confirm': { kind: 'confirm', methods: ['POST'] },
      'script/structure': { kind: 'structure', methods: ['GET', 'PATCH'] },
      'script/structure/resplit': { kind: 'resplit', methods: ['POST'] },
      'script/structure/publish': { kind: 'publish', methods: ['POST'] },
      'script/reopen': { kind: 'reopen', methods: ['POST'] },
      'script/revisions': { kind: 'revisions', methods: ['GET'] },
      'script/restore': { kind: 'restore', methods: ['POST'] },
      'script/dialogue': { kind: 'dialogue', methods: ['POST'] },
      'script/adoptions': { kind: 'adoptions', methods: ['POST'] },
    };
    const selected = suffix === undefined ? undefined : routes[suffix];
    if (selected) return { ...selected, id };
    const child = suffix?.match(
      /^script\/(?:revisions\/([^/]+)|structure\/items\/([^/]+)\/regenerate)$/,
    );
    const childId = child?.[1] ?? child?.[2];
    if (childId && isUuidV4(childId))
      return {
        kind: child?.[1] === undefined ? 'regenerate' : 'revision',
        id,
        childId,
        methods: child?.[1] === undefined ? ['POST'] : ['GET'],
      };
  }
  if (path === '/api/v1/drama-projects')
    return { kind: 'projects', id: '', methods: ['GET', 'POST'] };
  if (path === '/api/v1/visual-styles') return { kind: 'styles', id: '', methods: ['GET', 'POST'] };
  const match = path.match(
    /^\/api\/v1\/(drama-projects|drama-episodes|drama-operations|visual-styles)\/([^/]+)(?:\/(copies|overview|episodes|script))?$/,
  );
  if (!match?.[2] || !isUuidV4(match[2])) return;
  const id = match[2];
  if (match[1] === 'drama-projects') {
    if (match[3] === 'copies') return { kind: 'copies', id, methods: ['POST'] };
    if (match[3] === 'overview') return { kind: 'overview', id, methods: ['GET'] };
    if (match[3] === 'episodes') return { kind: 'episodes', id, methods: ['GET', 'POST'] };
    if (match[3] === undefined) return { kind: 'project', id, methods: ['GET', 'PATCH', 'DELETE'] };
  }
  if (match[1] === 'drama-episodes') {
    if (match[3] === 'script') return { kind: 'script', id, methods: ['PUT'] };
    if (match[3] === undefined) return { kind: 'episode', id, methods: ['PATCH', 'DELETE'] };
  }
  if (match[3] !== undefined) return;
  if (match[1] === 'visual-styles') return { kind: 'style', id, methods: ['PATCH', 'DELETE'] };
  if (match[1] === 'drama-operations') return { kind: 'operation', id, methods: ['GET'] };
}

async function dispatch(
  service: DramaService,
  selected: Route,
  method: string,
  ownerId: string,
  url: URL,
  body: Record<string, unknown>,
  actor: ProviderPrincipal,
): Promise<unknown> {
  const id = selected.id;
  switch (selected.kind) {
    case 'subjects':
      if (method === 'GET')
        return service.run((store) =>
          store.subjects.list(ownerId, id, subjectQuery(url.searchParams)),
        );
      return service.run((store) => store.subjects.create(ownerId, id, createSubject(body)));
    case 'subject':
      if (method === 'GET') return service.run((store) => store.subjects.get(ownerId, id));
      if (method === 'PATCH')
        return service.run((store) => store.subjects.patch(ownerId, id, patchSubject(body)));
      return service.run((store) => store.subjects.remove(ownerId, id, deleteInput(body)));
    case 'subject-copies':
      return service.run((store) => store.subjects.copy(ownerId, id, copyInput(body, 100)));
    case 'episode-subjects': {
      keys(body, ['baseRevision', 'subjectIds']);
      const baseRevision = revision(body.baseRevision);
      const subjectIds = uuidList(body.subjectIds, 54);
      return service.run((store) =>
        store.subjects.replaceEpisode(ownerId, id, baseRevision, subjectIds),
      );
    }
    case 'subject-candidates':
      if (method === 'GET') return service.run((store) => store.subjectMedia.list(ownerId, id));
      return service.run((store) => store.subjectMedia.add(ownerId, id, candidateInput(body)));
    case 'subject-candidate':
      return service.run((store) =>
        store.subjectMedia.remove(ownerId, id, selected.childId!, deleteInput(body)),
      );
    case 'subject-primary': {
      keys(body, method === 'PUT' ? ['baseRevision', 'candidateId'] : ['baseRevision']);
      const baseRevision = revision(body.baseRevision);
      const candidateId = method === 'PUT' ? uuid(body.candidateId) : null;
      return service.run((store) =>
        store.subjectMedia.primary(ownerId, id, candidateId, baseRevision),
      );
    }
    case 'subject-references':
      return service.run((store) =>
        store.subjectMedia.references(ownerId, id, referenceInput(body)),
      );
    case 'subject-extract':
      return service.createSubjectTask(actor, id, 'subject_extract', extractSubjectsInput(body));
    case 'subject-fields':
      return service.createSubjectTask(actor, id, 'subject_fields', fieldsInput(body));
    case 'subject-generations':
      return service.generateSubjects(actor, id, subjectGeneration(body, false));
    case 'subject-batch':
      return service.generateSubjects(actor, id, subjectGeneration(body, true));
    case 'subject-edits':
      return service.editCandidate(actor, id, candidateEdit(body));
    case 'subject-history':
      return service.subjectHistory(actor, id, subjectHistoryQuery(url.searchParams, ownerId));
    case 'workspace':
      return service.run((store) => store.scripts.get(ownerId, id));
    case 'workspace-text':
      return service.run((store) => store.scripts.text(ownerId, id, scriptInput(body)));
    case 'script-sources':
      return service.importScript(ownerId, id, 'upload', importInput(body));
    case 'storyboard-imports':
      return service.importScript(ownerId, id, 'xlsx_import', importInput(body));
    case 'confirm':
      return service.createTask(actor, id, 'script_confirm', null, taskInput(body));
    case 'resplit':
      return service.createTask(actor, id, 'script_resplit', null, taskInput(body));
    case 'regenerate':
      return service.createTask(
        actor,
        id,
        'episode_regenerate',
        selected.childId!,
        taskInput(body),
      );
    case 'structure':
      if (method === 'GET') return service.run((store) => store.scripts.structure(ownerId, id));
      return service.run((store) => store.scripts.patch(ownerId, id, structurePatch(body)));
    case 'publish':
      return service.run((store) => store.scripts.publish(ownerId, id, publishInput(body)));
    case 'reopen':
      keys(body, ['requestId', 'baseRevision']);
      return service.run((store) => store.scripts.reopen(ownerId, id, revisionInput(body)));
    case 'revisions':
      return service.run((store) => store.scripts.revisions(ownerId, id));
    case 'revision':
      return service.run((store) => store.scripts.revision(ownerId, id, selected.childId!));
    case 'restore':
      return service.run((store) => store.scripts.restore(ownerId, id, restoreInput(body)));
    case 'task':
      return service.run((store) => store.tasks.get(ownerId, id, selected.childId!));
    case 'dialogue':
      keys(body, ['modelRef']);
      return service.dialogue(
        actor,
        id,
        body.modelRef === undefined ? undefined : text(body.modelRef, 512, true),
      );
    case 'adoptions':
      return service.adopt(actor, id, adoptionInput(body));
    case 'projects':
      if (method === 'GET')
        return service.run((store) =>
          store.projects.list(ownerId, queryInput(url.searchParams, ownerId)),
        );
      return service.run((store) => store.projects.create(ownerId, createProject(body)));
    case 'project':
      if (method === 'GET') return service.run((store) => store.projects.get(ownerId, id));
      if (method === 'PATCH')
        return service.run((store) => store.projects.patch(ownerId, id, patchProject(body)));
      return service.run((store) => store.projects.archive(ownerId, id, deleteInput(body)));
    case 'copies':
      return service.run((store) => store.copies.create(ownerId, id, copyInput(body)));
    case 'overview':
      return service.run((store) => store.projects.overview(ownerId, id));
    case 'episodes':
      if (method === 'GET') return service.run((store) => store.episodes.list(ownerId, id));
      return service.run((store) => store.episodes.create(ownerId, id, createEpisode(body)));
    case 'episode':
      if (method === 'PATCH')
        return service.run((store) => store.episodes.patch(ownerId, id, patchEpisode(body)));
      return service.run((store) => store.episodes.remove(ownerId, id, deleteInput(body)));
    case 'script':
      return service.run((store) => store.episodes.script(ownerId, id, scriptInput(body)));
    case 'operation':
      return service.run((store) => store.copies.get(ownerId, id));
    case 'styles':
      if (method === 'GET') return service.run((store) => store.styles.list(ownerId));
      return service.run((store) => store.styles.create(ownerId, createStyle(body)));
    case 'style':
      if (method === 'PATCH')
        return service.run((store) => store.styles.patch(ownerId, id, patchStyle(body)));
      return service.run((store) => store.styles.remove(ownerId, id, deleteInput(body)));
  }
}

export function createDramaHandler(
  service: DramaService,
  identity: (headers: Headers) => Promise<AssetPrincipal | null>,
  origins: readonly string[],
) {
  const allowed = new Set(origins);
  return async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    const requestId = startHttpResponse(response);
    const fail = (status: number, code: string) =>
      writeApiError(response, status, { code, message: code, requestId }, 'application/json');
    try {
      const origin = request.headers.origin;
      if (origin !== undefined && !allowed.has(origin))
        return fail(HTTP_STATUS.FORBIDDEN, 'ORIGIN_DENIED');
      if (origin !== undefined) {
        response.setHeader('access-control-allow-origin', origin);
        response.setHeader('access-control-allow-credentials', 'true');
        response.setHeader('vary', 'Origin');
      }
      const url = new URL(request.url ?? '', 'http://mio.invalid');
      const selected = route(url.pathname);
      if (!selected) return fail(HTTP_STATUS.NOT_FOUND, 'NOT_FOUND');
      const method = request.method ?? '';
      const methods = [...selected.methods, 'OPTIONS'].join(', ');
      if (method === 'OPTIONS') {
        if (origin === undefined) return fail(HTTP_STATUS.FORBIDDEN, 'ORIGIN_REQUIRED');
        response
          .writeHead(HTTP_STATUS.NO_CONTENT, {
            'access-control-allow-methods': methods,
            'access-control-allow-headers': 'Content-Type',
          })
          .end();
        return;
      }
      if (!selected.methods.includes(method)) {
        response.setHeader('allow', methods);
        return fail(HTTP_STATUS.METHOD_NOT_ALLOWED, 'METHOD_NOT_ALLOWED');
      }
      if (
        !(
          method === 'GET' && ['projects', 'subjects', 'subject-history'].includes(selected.kind)
        ) &&
        url.search
      )
        return fail(HTTP_STATUS.BAD_REQUEST, 'QUERY_INVALID');
      const writing = method !== 'GET';
      if (writing && origin === undefined) return fail(HTTP_STATUS.FORBIDDEN, 'ORIGIN_REQUIRED');
      if (writing && request.headers['content-type']?.split(';')[0]?.trim() !== 'application/json')
        return fail(HTTP_STATUS.UNSUPPORTED_MEDIA_TYPE, 'JSON_REQUIRED');
      const headers = new Headers();
      if (request.headers.cookie) headers.set('cookie', request.headers.cookie);
      let actor = await identity(headers);
      if (!actor) return fail(HTTP_STATUS.UNAUTHORIZED, 'UNAUTHORIZED');
      const body = writing ? await readJsonBody(request, 2 * 1024 * 1024, true) : {};
      if (writing) actor = await identity(headers);
      if (!actor) return fail(HTTP_STATUS.UNAUTHORIZED, 'UNAUTHORIZED');
      const result = await dispatch(service, selected, method, actor.userId, url, body, actor);
      const asyncTask =
        [
          'confirm',
          'resplit',
          'regenerate',
          'subject-extract',
          'subject-fields',
          'subject-generations',
          'subject-batch',
        ].includes(selected.kind) ||
        (selected.kind === 'subject-edits' && body.mode === 'model');
      const status =
        selected.kind === 'copies' || asyncTask
          ? HTTP_STATUS.ACCEPTED
          : method === 'POST'
            ? HTTP_STATUS.CREATED
            : HTTP_STATUS.OK;
      response
        .writeHead(status, { 'content-type': 'application/json' })
        .end(JSON.stringify(result));
      if (selected.kind === 'copies' || asyncTask) service.wake();
    } catch (error) {
      if (error instanceof HttpError) return fail(error.status, error.code);
      const pg = error as { code?: string; constraint?: string; message?: string };
      if (
        pg.code === '23505' &&
        pg.constraint === 'mio_drama_episodes_project_id_episode_number_key'
      )
        return fail(HTTP_STATUS.CONFLICT, 'EPISODE_NUMBER_CONFLICT');
      if (pg.code === '23505' && pg.constraint === 'mio_drama_subjects_project_id_kind_name_key')
        return fail(HTTP_STATUS.CONFLICT, 'SUBJECT_NAME_CONFLICT');
      if (pg.code === 'P0001' && pg.message === 'ACCOUNT_DELETED')
        return fail(HTTP_STATUS.FORBIDDEN, 'ACCOUNT_DELETED');
      return fail(HTTP_STATUS.SERVICE_UNAVAILABLE, 'DRAMA_UNAVAILABLE');
    }
  };
}
