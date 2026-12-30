import type {
  CompositionSubtitleStyle,
  CompositionTimelineItem,
  CompositionTrackSettings,
} from '../compute/media/composition.ts';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { HttpError } from '@mio/foundation/errors';
import { HTTP_STATUS } from '@mio/foundation/http-status';
import { isValidModelRef } from '../providers/model-ref.ts';
import { isUuidV4 } from '@mio/foundation/identifiers';
import type { AssetPrincipal } from '../assets/contracts.ts';
import { mediaTerminal, type MediaJobRow } from '../compute/media/model.ts';
import {
  IMAGE_MAX_PROMPT_CHARACTERS,
  SMART_UPSCALE_SIZES,
  validImageGeometry,
  diagnoseImageGeometry,
} from '../generations/image/contracts.ts';
import { VIDEO_MAX_PROMPT_CODEPOINTS } from '../generations/video/contracts.ts';
import { readJsonBody, RequestBodyError } from '../http-request.ts';
import { startHttpResponse, writeApiError } from '../http-response.ts';
import type {
  CopyInput,
  EpisodeCreate,
  EpisodePatch,
  OverviewMediaQuery,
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
import {
  emptyEpisodeDetails,
  MAX_DRAMA_EPISODE_NUMBER,
  MAX_DRAMA_EPISODES,
} from './script-contracts.ts';
import {
  MAX_EPISODE_TEXT_BYTES,
  MAX_SCRIPT_DESIGN_BYTES,
  MAX_STRUCTURE_SUBJECT_DESCRIPTION_BYTES,
  MAX_STRUCTURE_SUBJECT_NAME_BYTES,
} from './structure-limits.ts';
import type {
  AdoptionInput,
  BlueprintOperation,
  PublishInput,
  RestoreInput,
  RevisionInput,
  StructureOperation,
  StructurePatch,
  StructureSubject,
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
import type { HistoryQuery, HistoryCursor, MediaType } from '../asset-library/contracts.ts';

import type { AudioParameters } from '../audio/contracts.ts';
import { STORYBOARD_SHOT_FIELDS } from './imports/index.ts';
import {
  countCodePoints,
  MAX_SCRIPT_CODE_POINTS,
  normalizeScriptText,
  scriptTooLarge,
} from './imports/limits.ts';
import {
  emptyCreationForm,
  SHOT_SPEECH_MAX_SPEED,
  SHOT_SPEECH_MIN_SPEED,
} from './storyboard-contracts.ts';
import type {
  CreationForm,
  ShotCandidateInput,
  ShotCreateInput,
  ShotFields,
  ShotFinalInput,
  ShotPatchInput,
  StoryboardImportInput,
} from './storyboard-contracts.ts';
import type {
  GenerateStoryboardInput,
  ReworkStoryboardInput,
} from './storyboard-task-contracts.ts';
import type { ShotImageGenerationInput, ShotAudioGenerationInput } from './shot-media-contracts.ts';
import type { ShotFrameInput, ShotTrimInput } from './shot-media-contracts.ts';
import { SHOT_VIDEO_MODES } from './shot-video-contracts.ts';
import { COMPOSITION_ASPECT_RATIOS, COMPOSITION_RESOLUTIONS } from './composition-contracts.ts';
import type {
  CompositionCopy,
  CompositionCreate,
  CompositionFields,
  CompositionPatch,
  JianyingExportInput,
  MediaWaveformInput,
} from './composition-contracts.ts';
import { MEDIA_MAX_ITEMS } from '@mio/compute-contracts';
import type { ShotVideoEditInput, ShotVideoGenerationInput } from './shot-video-contracts.ts';

const MAX_BATCH_CANDIDATE_SHOTS = 100;

function invalid(publicMessage?: string): never {
  throw new RequestBodyError(
    HTTP_STATUS.BAD_REQUEST,
    'BODY_INVALID',
    undefined,
    publicMessage ? { publicMessage } : undefined,
  );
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
function assertText(value: unknown): asserts value is string {
  if (typeof value !== 'string' || !value.isWellFormed() || value.includes('\u0000')) invalid();
}
function text(value: unknown, max: number, required = false, label?: string): string {
  assertText(value);
  if (Array.from(value).length > max)
    invalid(label ? label + '不能超过 ' + max + ' 字' : undefined);
  if (required && !value.trim()) invalid();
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
  if (
    typeof value !== 'number' ||
    !Number.isSafeInteger(value) ||
    value < 1 ||
    value > MAX_DRAMA_EPISODE_NUMBER
  )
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
function workspaceScriptInput(body: Record<string, unknown>): ScriptInput {
  keys(body, ['requestId', 'baseRevision', 'text']);
  const input = revisionInput(body);
  assertText(body.text);
  const text = normalizeScriptText(body.text);
  if (countCodePoints(text) > MAX_SCRIPT_CODE_POINTS) scriptTooLarge();
  return { ...input, text };
}
function episodeScriptInput(body: Record<string, unknown>): ScriptInput {
  keys(body, ['requestId', 'baseRevision', 'text']);
  return { ...revisionInput(body), text: episodeScriptText(body.text) };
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
    count != null &&
    (typeof count !== 'number' ||
      !Number.isInteger(count) ||
      count < 1 ||
      count > MAX_DRAMA_EPISODES)
  )
    invalid();
  if (
    duration != null &&
    (typeof duration !== 'number' || !Number.isInteger(duration) || duration < 1 || duration > 3600)
  )
    invalid();
  return {
    ...revisionInput(body),
    modelRef: text(body.modelRef, 512, true),
    ...(count === undefined ? {} : { episodeCount: count as number | null }),
    ...(duration === undefined ? {} : { episodeDurationSeconds: duration as number | null }),
    ...(body.instruction === undefined ? {} : { instruction: text(body.instruction, 3000) }),
  };
}
function object(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) invalid();
  return value as Record<string, unknown>;
}
function episodeScriptText(value: unknown): string {
  if (typeof value === 'string' && Buffer.byteLength(value) > MAX_EPISODE_TEXT_BYTES)
    throw new RequestBodyError(HTTP_STATUS.PAYLOAD_TOO_LARGE, 'BODY_TOO_LARGE');
  assertText(value);
  return value;
}
const structureItemFields = [
  'title',
  'summary',
  'text',
  'keyPlotPoints',
  'characters',
  'scenes',
  'props',
  'cliffhanger',
];

function structureSubjectNames(value: unknown): readonly string[] {
  if (!Array.isArray(value)) invalid();
  return value.map((entry) => {
    const name = text(entry, MAX_STRUCTURE_SUBJECT_NAME_BYTES, true);
    if (Buffer.byteLength(name) > MAX_STRUCTURE_SUBJECT_NAME_BYTES) invalid();
    return name;
  });
}

function keyPlotPoints(value: unknown): readonly string[] {
  if (!Array.isArray(value)) invalid();
  const points = value.map((entry) => text(entry, 3000, true));
  if (Array.from(points.join('、')).length > 3000) invalid();
  return points;
}

function episodeDetails(item: Record<string, unknown>) {
  return {
    ...(item.keyPlotPoints === undefined
      ? {}
      : { keyPlotPoints: keyPlotPoints(item.keyPlotPoints) }),
    ...(item.characters === undefined
      ? {}
      : { characters: structureSubjectNames(item.characters) }),
    ...(item.scenes === undefined ? {} : { scenes: structureSubjectNames(item.scenes) }),
    ...(item.props === undefined ? {} : { props: structureSubjectNames(item.props) }),
    ...(item.cliffhanger === undefined ? {} : { cliffhanger: text(item.cliffhanger, 500) }),
  };
}

const structureDesignFields = [
  'storySynopsis',
  'storyBackground',
  'worldSetting',
  'coreConflict',
] as const;
const structureRosterFields = ['name', 'displayRole', 'description'] as const;
function blueprintText(value: unknown, limit: number, required = false) {
  const field = text(value, limit, required);
  if (Buffer.byteLength(field) > limit) invalid();
  return field;
}
function blueprintSubjectKind(value: unknown): StructureSubject['kind'] {
  return choice(value, ['character', 'scene', 'prop']);
}
function blueprintDisplayRole(value: unknown, kind: StructureSubject['kind']) {
  const role = blueprintText(value, 400);
  if (kind !== 'character' && role !== '') invalid();
  return role;
}
function blueprintOperation(
  op: BlueprintOperation['op'],
  operation: Record<string, unknown>,
): BlueprintOperation {
  if (op === 'updateDesign') {
    keys(operation, ['op', 'changes']);
    const changes = object(operation.changes);
    keys(changes, structureDesignFields);
    if (Object.keys(changes).length === 0) invalid();
    return {
      op,
      changes: Object.fromEntries(
        Object.entries(changes).map(([field, value]) => [
          field,
          blueprintText(value, MAX_SCRIPT_DESIGN_BYTES),
        ]),
      ),
    };
  }
  if (op === 'addSubject') {
    keys(operation, ['op', 'subject']);
    const subject = object(operation.subject);
    keys(subject, ['kind', ...structureRosterFields]);
    const kind = blueprintSubjectKind(subject.kind);
    return {
      op,
      subject: {
        kind,
        name: blueprintText(subject.name, MAX_STRUCTURE_SUBJECT_NAME_BYTES, true).trim(),
        displayRole: blueprintDisplayRole(subject.displayRole, kind),
        description: blueprintText(subject.description, MAX_STRUCTURE_SUBJECT_DESCRIPTION_BYTES),
      },
    };
  }
  const kind = blueprintSubjectKind(operation.kind);
  const name = blueprintText(operation.name, MAX_STRUCTURE_SUBJECT_NAME_BYTES, true).trim();
  if (op === 'removeSubject') {
    keys(operation, ['op', 'kind', 'name']);
    return { op, kind, name };
  }
  keys(operation, ['op', 'kind', 'name', 'changes']);
  const changes = object(operation.changes);
  keys(changes, structureRosterFields);
  if (Object.keys(changes).length === 0) invalid();
  return {
    op,
    kind,
    name,
    changes: {
      ...(changes.name === undefined
        ? {}
        : { name: blueprintText(changes.name, MAX_STRUCTURE_SUBJECT_NAME_BYTES, true).trim() }),
      ...(changes.displayRole === undefined
        ? {}
        : { displayRole: blueprintDisplayRole(changes.displayRole, kind) }),
      ...(changes.description === undefined
        ? {}
        : {
            description: blueprintText(
              changes.description,
              MAX_STRUCTURE_SUBJECT_DESCRIPTION_BYTES,
            ),
          }),
    },
  };
}

function structureOperation(value: unknown): StructureOperation {
  const operation = object(value);
  const op = choice(operation.op, [
    'add',
    'update',
    'remove',
    'reorder',
    'updateDesign',
    'addSubject',
    'updateSubject',
    'removeSubject',
  ]);
  if (
    op === 'updateDesign' ||
    op === 'addSubject' ||
    op === 'updateSubject' ||
    op === 'removeSubject'
  )
    return blueprintOperation(op, operation);
  if (op === 'add') {
    keys(operation, ['op', 'item', 'index']);
    const item = object(operation.item);
    keys(item, ['itemId', ...structureItemFields]);
    if (
      typeof operation.index !== 'number' ||
      !Number.isInteger(operation.index) ||
      operation.index < 0 ||
      operation.index > MAX_DRAMA_EPISODES
    )
      invalid();
    const provided = {
      itemId: uuid(item.itemId),
      title: text(item.title, 100, true),
      summary: text(item.summary, 3000),
      text: episodeScriptText(item.text),
      ...episodeDetails(item),
    };
    return { op, index: operation.index, item: { ...emptyEpisodeDetails, ...provided } };
  }
  if (op === 'reorder') {
    keys(operation, ['op', 'itemIds']);
    if (!Array.isArray(operation.itemIds) || operation.itemIds.length > MAX_DRAMA_EPISODES)
      invalid();
    return { op, itemIds: operation.itemIds.map(uuid) };
  }
  if (op === 'remove') {
    keys(operation, ['op', 'itemId']);
    return { op, itemId: uuid(operation.itemId) };
  }
  keys(operation, ['op', 'itemId', 'changes']);
  const changes = object(operation.changes);
  keys(changes, structureItemFields);
  if (Object.keys(changes).length === 0) invalid();
  return {
    op,
    itemId: uuid(operation.itemId),
    changes: {
      ...(changes.title === undefined ? {} : { title: text(changes.title, 100, true) }),
      ...(changes.summary === undefined ? {} : { summary: text(changes.summary, 3000) }),
      ...(changes.text === undefined ? {} : { text: episodeScriptText(changes.text) }),
      ...episodeDetails(changes),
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
  keys(body, ['requestId', 'baseRevision', 'conversationId', 'turnRequestId', 'mode']);
  const turnRequestId = text(body.turnRequestId, 80, true);
  if (!/^[A-Za-z0-9_-]+$/.test(turnRequestId)) invalid();
  return {
    ...revisionInput(body),
    conversationId: uuid(body.conversationId),
    turnRequestId,
    mode: body.mode === undefined ? 'auto' : choice(body.mode, ['auto', 'replace']),
  };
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

function overviewMediaQuery(
  params: URLSearchParams,
  ownerId: string,
  projectId: string,
): OverviewMediaQuery {
  const fail = (): never => {
    throw new HttpError(HTTP_STATUS.BAD_REQUEST, 'QUERY_INVALID');
  };
  const section = params.get('section');
  const episodeId = params.get('episodeId');
  const limit = params.get('limit') ?? '10';
  if (
    (section !== 'storyboards' && section !== 'audio' && section !== 'exports') ||
    (episodeId !== null && (section !== 'storyboards' || !isUuidV4(episodeId))) ||
    !/^(?:[1-9]|10)$/.test(limit) ||
    [...params.keys()].some(
      (key) =>
        !['section', 'episodeId', 'limit', 'cursor'].includes(key) ||
        params.getAll(key).length !== 1,
    )
  )
    return fail();
  const raw = params.get('cursor');
  let afterId: string | null = null;
  if (raw !== null) {
    if (raw.length > 4096) return fail();
    let value: unknown;
    try {
      value = JSON.parse(Buffer.from(raw, 'base64url').toString());
    } catch {
      return fail();
    }
    if (
      !Array.isArray(value) ||
      typeof value[4] !== 'string' ||
      !isUuidV4(value[4]) ||
      Buffer.from(JSON.stringify([ownerId, projectId, section, episodeId, value[4]])).toString(
        'base64url',
      ) !== raw
    )
      return fail();
    afterId = value[4];
  }
  return { section, episodeId, limit: Number(limit), afterId };
}

function uuidList(value: unknown, max?: number, allowEmpty = true): readonly string[] {
  if (
    !Array.isArray(value) ||
    (max !== undefined && value.length > max) ||
    (!allowEmpty && value.length === 0)
  )
    invalid();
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
    episodeIds: uuidList(body.episodeIds, MAX_DRAMA_EPISODES, false),
    modelRef: text(body.modelRef, 512, true),
  };
}
function fieldsInput(body: Record<string, unknown>): SubjectFieldsInput {
  keys(body, ['requestId', 'baseRevision', 'modelRef', 'field', 'episodeId']);
  const input = { ...revisionInput(body), modelRef: text(body.modelRef, 512, true) };
  if (body.field === undefined && body.episodeId === undefined) return input;
  if (body.field !== 'description') invalid();
  return {
    ...input,
    field: body.field,
    ...(body.episodeId === undefined ? {} : { episodeId: uuid(body.episodeId) }),
  };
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
    ...(mode === 'uploaded' ? ['assetId'] : ['modelRef', 'instruction', 'parameters', 'operation']),
  ]);
  const common = { ...revisionInput(body), candidateId: uuid(body.candidateId) };
  if (mode === 'uploaded') return { ...common, mode, assetId: uuid(body.assetId) };
  if (body.operation === 'erase') {
    if (Object.hasOwn(body, 'modelRef') || Object.hasOwn(body, 'instruction')) invalid();
    const parameters = object(body.parameters);
    keys(parameters, ['maskAssetId']);
    return {
      ...common,
      mode,
      operation: body.operation,
      routeTarget: { kind: 'scene', sceneKey: 'image.inpaint' },
      parameters: { maskAssetId: uuid(parameters.maskAssetId) },
    };
  }
  const model = {
    ...common,
    mode,
    instruction: text(body.instruction, 8000, true),
  };
  if (body.operation === 'smart_upscale') {
    if (Object.hasOwn(body, 'modelRef')) invalid();
    const { size, aspect_ratio: ratio, ...other } = object(body.parameters);
    if (Object.keys(other).length > 0) invalid();
    return {
      ...model,
      operation: body.operation,
      routeTarget: { kind: 'scene', sceneKey: 'image.smart_upscale' },
      parameters: {
        size: choice(size, SMART_UPSCALE_SIZES),
        ...(ratio === undefined ? {} : { aspect_ratio: text(ratio, 1000) }),
      },
    };
  }
  if (body.operation === undefined) {
    const parameters = imageParameters(body.parameters);
    if (parameters.maskAssetId !== undefined) {
      if (Object.hasOwn(body, 'modelRef')) invalid();
      return { ...model, routeTarget: { kind: 'scene', sceneKey: 'image.inpaint' }, parameters };
    }
    return {
      ...model,
      routeTarget: { kind: 'model', modelRef: text(body.modelRef, 512, true) },
      parameters,
    };
  }
  const operation = choice(body.operation, ['outpaint']);
  const { geometry, ...other } = object(body.parameters);
  if (Object.hasOwn(body, 'modelRef') || Object.keys(other).length) invalid();
  if (!validImageGeometry(geometry)) invalid(diagnoseImageGeometry(geometry) ?? undefined);
  return {
    ...model,
    routeTarget: { kind: 'scene', sceneKey: 'image.outpaint' },
    operation,
    parameters: { geometry },
  };
}
function domainHistoryQuery(
  params: URLSearchParams,
  ownerId: string,
  defaultType: 'image' | null,
): HistoryQuery {
  const fail = (): never => {
    throw new HttpError(HTTP_STATUS.BAD_REQUEST, 'QUERY_INVALID');
  };
  const allowed = defaultType === null ? ['limit', 'cursor', 'mediaType'] : ['limit', 'cursor'];
  const selected = params.get('mediaType');
  if (selected !== null && !['image', 'video', 'audio'].includes(selected)) return fail();
  const mediaType = defaultType ?? (selected as MediaType | null);
  if ([...params.keys()].some((key) => !allowed.includes(key) || params.getAll(key).length !== 1))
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
        value.mediaType !== mediaType ||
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
  return { mediaType, limit: limit === null ? 20 : Number(limit), cursor };
}

const shotFields = [
  'shotNumber',
  'description',
  'framing',
  'cameraMotion',
  'angle',
  'composition',
  'lighting',
  'ambientSound',
  'dialogues',
  'durationSeconds',
  'imagePrompt',
  'videoPrompt',
  'shotGoal',
  'emotionalTone',
  'soundEffects',
  'bgmMood',
  'subjectIds',
  'creationForm',
] as const;

function readCreationForm(value: unknown): CreationForm {
  const body = object(value);
  keys(body, [
    'videoFramePrompt',
    'imagePromptOverride',
    'videoPromptOverride',
    'firstFrameAssetId',
    'lastFrameAssetId',
    'references',
  ]);
  if (!Array.isArray(body.references)) invalid();
  return {
    videoFramePrompt:
      body.videoFramePrompt === null ? null : text(body.videoFramePrompt, 256 * 1024),
    ...(body.imagePromptOverride === undefined
      ? {}
      : {
          imagePromptOverride:
            body.imagePromptOverride === null
              ? null
              : text(body.imagePromptOverride, IMAGE_MAX_PROMPT_CHARACTERS, false, '图片提示词'),
        }),
    ...(body.videoPromptOverride === undefined
      ? {}
      : {
          videoPromptOverride:
            body.videoPromptOverride === null
              ? null
              : text(body.videoPromptOverride, VIDEO_MAX_PROMPT_CODEPOINTS),
        }),
    firstFrameAssetId: body.firstFrameAssetId === null ? null : uuid(body.firstFrameAssetId),
    lastFrameAssetId: body.lastFrameAssetId === null ? null : uuid(body.lastFrameAssetId),
    references: body.references.map((raw) => {
      const reference = object(raw);
      keys(reference, ['assetId', 'mediaType', 'role']);
      return {
        assetId: uuid(reference.assetId),
        mediaType: choice(reference.mediaType, ['image', 'audio', 'video']),
        ...(reference.role === undefined ? {} : { role: text(reference.role, 100) }),
      };
    }),
  };
}

function shotDuration(value: unknown): number {
  if (
    typeof value !== 'number' ||
    !Number.isInteger(value) ||
    value < STORYBOARD_SHOT_FIELDS.minDurationSeconds ||
    value > STORYBOARD_SHOT_FIELDS.maxDurationSeconds
  )
    invalid();
  return value;
}

function speechSpeed(value: unknown): number {
  if (
    typeof value !== 'number' ||
    !Number.isFinite(value) ||
    value < SHOT_SPEECH_MIN_SPEED ||
    value > SHOT_SPEECH_MAX_SPEED
  )
    invalid();
  return value;
}

function readShotFields(body: Record<string, unknown>): Readonly<Partial<ShotFields>> {
  const fields: { -readonly [K in keyof ShotFields]?: ShotFields[K] } = {};
  const closed = STORYBOARD_SHOT_FIELDS;
  for (const key of [
    'description',
    'lighting',
    'ambientSound',
    'imagePrompt',
    'videoPrompt',
    'shotGoal',
    'emotionalTone',
    'bgmMood',
  ] as const)
    if (body[key] !== undefined) fields[key] = text(body[key], 256 * 1024);
  if (body.shotNumber !== undefined) {
    const value = body.shotNumber;
    if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > 2_147_483_647)
      invalid();
    fields.shotNumber = value;
  }
  if (body.durationSeconds !== undefined)
    fields.durationSeconds = shotDuration(body.durationSeconds);
  if (body.framing !== undefined) fields.framing = choice(body.framing, closed.framing);
  if (body.cameraMotion !== undefined)
    fields.cameraMotion = choice(body.cameraMotion, closed.cameraMotion);
  if (body.angle !== undefined) fields.angle = choice(body.angle, closed.angle);
  if (body.composition !== undefined)
    fields.composition = choice(body.composition, closed.composition);
  if (body.subjectIds !== undefined) fields.subjectIds = uuidList(body.subjectIds, Infinity);
  if (body.soundEffects !== undefined) {
    if (!Array.isArray(body.soundEffects)) invalid();
    fields.soundEffects = body.soundEffects.map((effect) => text(effect, 256 * 1024, true));
  }
  if (body.dialogues !== undefined) {
    if (!Array.isArray(body.dialogues)) invalid();
    fields.dialogues = body.dialogues.map((raw) => {
      const line = object(raw);
      keys(line, ['speaker', 'text', 'subjectId', 'voiceRef', 'emotion', 'speed']);
      return {
        speaker: text(line.speaker, 100, true),
        text: text(line.text, 256 * 1024, true),
        ...(line.subjectId === undefined ? {} : { subjectId: uuid(line.subjectId) }),
        ...(line.voiceRef === undefined || line.voiceRef === null
          ? {}
          : { voiceRef: uuid(line.voiceRef) }),
        ...(line.emotion === undefined ? {} : { emotion: text(line.emotion, 100) }),
        ...(line.speed === undefined ? {} : { speed: speechSpeed(line.speed) }),
      };
    });
  }
  if (body.creationForm !== undefined) fields.creationForm = readCreationForm(body.creationForm);
  return fields;
}

function createShotInput(body: Record<string, unknown>): ShotCreateInput {
  keys(body, ['requestId', 'baseRevision', ...shotFields]);
  const fields = readShotFields(body);
  const { shotNumber, framing, cameraMotion, angle, composition, durationSeconds } = fields;
  if (
    shotNumber === undefined ||
    framing === undefined ||
    cameraMotion === undefined ||
    angle === undefined ||
    composition === undefined ||
    durationSeconds === undefined
  )
    invalid();
  return {
    requestId: uuid(body.requestId),
    ...(body.baseRevision === undefined ? {} : { baseRevision: revision(body.baseRevision) }),
    fields: {
      ...fields,
      shotNumber,
      framing,
      cameraMotion,
      angle,
      composition,
      durationSeconds,
      description: fields.description ?? '',
      lighting: fields.lighting ?? '',
      ambientSound: fields.ambientSound ?? '',
      dialogues: fields.dialogues ?? [],
      imagePrompt: fields.imagePrompt ?? '',
      videoPrompt: fields.videoPrompt ?? '',
      subjectIds: fields.subjectIds ?? [],
      creationForm: fields.creationForm ?? emptyCreationForm,
      shotGoal: fields.shotGoal ?? '',
      emotionalTone: fields.emotionalTone ?? '',
      soundEffects: fields.soundEffects ?? [],
      bgmMood: fields.bgmMood ?? '',
    },
  };
}

function patchShotInput(body: Record<string, unknown>): ShotPatchInput {
  keys(body, ['requestId', 'baseRevision', ...shotFields]);
  const fields = readShotFields(body);
  if (Object.keys(fields).length === 0) invalid();
  return { ...revisionInput(body), fields };
}

function importStoryboardInput(body: Record<string, unknown>): StoryboardImportInput {
  keys(body, ['requestId', 'baseSetRevision', 'assetId']);
  return {
    requestId: uuid(body.requestId),
    ...(body.baseSetRevision === undefined
      ? {}
      : { baseSetRevision: revision(body.baseSetRevision) }),
    assetId: uuid(body.assetId),
  };
}

function generateStoryboardInput(body: Record<string, unknown>): GenerateStoryboardInput {
  keys(body, ['requestId', 'baseSetRevision', 'modelRef', 'instruction', 'source']);
  return {
    requestId: uuid(body.requestId),
    ...(body.baseSetRevision === undefined
      ? {}
      : { baseSetRevision: revision(body.baseSetRevision) }),
    modelRef: text(body.modelRef, 512, true),
    ...(body.source === undefined ? {} : { source: choice(body.source, ['workbook'] as const) }),
    ...(body.instruction === undefined ? {} : { instruction: text(body.instruction, 8000) }),
  };
}

function reworkStoryboardInput(body: Record<string, unknown>): ReworkStoryboardInput {
  keys(body, [
    'requestId',
    'baseSetRevision',
    'modelRef',
    'instruction',
    'mode',
    'targetShotIds',
    'analysisTaskId',
  ]);
  const mode = choice(body.mode, ['analyze', 'execute']);
  if (mode !== 'execute' && body.analysisTaskId !== undefined) return invalid();
  return {
    requestId: uuid(body.requestId),
    baseSetRevision: revision(body.baseSetRevision),
    modelRef: text(body.modelRef, 512, true),
    instruction: text(body.instruction, 8000, true),
    mode,
    ...(body.targetShotIds === undefined
      ? {}
      : { targetShotIds: uuidList(body.targetShotIds, Infinity, false) }),
    ...(body.analysisTaskId === undefined ? {} : { analysisTaskId: uuid(body.analysisTaskId) }),
  };
}

function addShotCandidateInput(body: Record<string, unknown>): ShotCandidateInput {
  keys(body, ['requestId', 'baseRevision', 'assetId', 'mediaType', 'source']);
  return {
    ...revisionInput(body),
    assetId: uuid(body.assetId),
    mediaType: choice(body.mediaType, ['image', 'video']),
    source: choice(body.source, ['project_upload', 'library_selected']),
  };
}

function shotFinalInput(body: Record<string, unknown>, adding: boolean): ShotFinalInput {
  keys(body, ['requestId', 'baseRevision', 'mediaType', ...(adding ? ['candidateId'] : [])]);
  return {
    ...revisionInput(body),
    mediaType: choice(body.mediaType, ['image', 'video']),
    candidateId: adding ? uuid(body.candidateId) : null,
  };
}

function shotImageInput(body: Record<string, unknown>, batch: boolean): ShotImageGenerationInput {
  keys(body, [
    'requestId',
    'baseRevision',
    'modelRef',
    'parameters',
    'promptOverride',
    ...(batch ? ['onlyWithoutFinalImage'] : []),
  ]);
  if (body.onlyWithoutFinalImage !== undefined && typeof body.onlyWithoutFinalImage !== 'boolean')
    invalid();
  return {
    ...revisionInput(body),
    modelRef: text(body.modelRef, 512, true),
    parameters: imageParameters(body.parameters),
    ...(body.promptOverride === undefined
      ? {}
      : {
          promptOverride: text(
            body.promptOverride,
            IMAGE_MAX_PROMPT_CHARACTERS,
            false,
            '图片提示词',
          ),
        }),
    ...(body.onlyWithoutFinalImage === undefined
      ? {}
      : { onlyWithoutFinalImage: body.onlyWithoutFinalImage }),
  };
}

function shotAudioInput(body: Record<string, unknown>): ShotAudioGenerationInput {
  keys(body, ['requestId', 'baseRevision', 'modelRef', 'parameters']);
  const parameters: Partial<AudioParameters> = {};
  if (body.parameters !== undefined) {
    const fields = object(body.parameters);
    keys(fields, ['speed', 'volume', 'pitch', 'format']);
    for (const key of ['speed', 'volume', 'pitch'] as const) {
      const value = fields[key];
      if (value === undefined) continue;
      if (typeof value !== 'number' || !Number.isFinite(value)) invalid();
      parameters[key] = value;
    }
    if (fields.format !== undefined)
      parameters.format = choice(fields.format, ['mp3', 'wav', 'flac']);
  }
  return {
    ...revisionInput(body),
    modelRef: text(body.modelRef, 512, true),
    ...(body.parameters === undefined ? {} : { parameters }),
  };
}

function shotVideoInput(body: Record<string, unknown>, batch: boolean): ShotVideoGenerationInput {
  keys(body, [
    'requestId',
    'baseRevision',
    'modelRef',
    'expectedCapabilitiesVersion',
    'parameters',
    'promptOverride',
    ...(batch ? ['onlyWithoutFinalVideo'] : []),
  ]);
  const source = object(body.parameters);
  const strings = { ratio: 16, resolution: 24, audioType: 64, audioSetting: 128 } as const;
  const booleans = ['generateAudio', 'watermark', 'offPeak'] as const;
  keys(source, ['mode', 'durationSeconds', ...Object.keys(strings), ...booleans]);
  const parameters: ShotVideoGenerationInput['parameters'] = {
    mode: choice(source.mode, SHOT_VIDEO_MODES),
  };
  const parsed: { -readonly [K in keyof typeof parameters]: (typeof parameters)[K] } = parameters;
  for (const key of Object.keys(strings) as (keyof typeof strings)[])
    if (source[key] !== undefined) parsed[key] = text(source[key], strings[key], true);
  for (const key of booleans) {
    const value = source[key];
    if (value !== undefined) {
      if (typeof value !== 'boolean') invalid();
      parsed[key] = value;
    }
  }
  if (source.durationSeconds !== undefined)
    parsed.durationSeconds = shotDuration(source.durationSeconds);
  const onlyWithoutFinalVideo = body.onlyWithoutFinalVideo;
  if (onlyWithoutFinalVideo !== undefined && typeof onlyWithoutFinalVideo !== 'boolean') invalid();
  const modelRef = text(body.modelRef, 300, true);
  if (!isValidModelRef(modelRef)) invalid();
  return {
    ...revisionInput(body),
    modelRef,
    expectedCapabilitiesVersion: text(body.expectedCapabilitiesVersion, 200, true),
    parameters,
    ...(body.promptOverride === undefined
      ? {}
      : { promptOverride: text(body.promptOverride, VIDEO_MAX_PROMPT_CODEPOINTS) }),
    ...(onlyWithoutFinalVideo === undefined ? {} : { onlyWithoutFinalVideo }),
  };
}

function mediaSecond(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 3600) invalid();
  return value;
}

function shotFrameInput(body: Record<string, unknown>): ShotFrameInput {
  keys(body, ['requestId', 'baseRevision', 'candidateId', 'target']);
  const target = object(body.target);
  if (Object.keys(target).length !== 1) invalid();
  return {
    ...revisionInput(body),
    candidateId: uuid(body.candidateId),
    target:
      'position' in target
        ? { position: choice(target.position, ['first', 'last']) }
        : { timestampSeconds: mediaSecond(target.timestampSeconds) },
  };
}

function shotTrimInput(body: Record<string, unknown>): ShotTrimInput {
  keys(body, ['requestId', 'baseRevision', 'mode', 'candidateId', 'startSeconds', 'endSeconds']);
  const startSeconds = mediaSecond(body.startSeconds);
  const endSeconds = mediaSecond(body.endSeconds);
  if (endSeconds < 0.001 || endSeconds <= startSeconds || endSeconds - startSeconds > 600)
    invalid();
  return {
    ...revisionInput(body),
    mode: 'trim',
    candidateId: uuid(body.candidateId),
    startSeconds,
    endSeconds,
  };
}

function shotVideoEditInput(body: Record<string, unknown>): ShotVideoEditInput {
  const mode = choice(body.mode, ['subtitle_remove', 'upscale']);
  const fields = ['requestId', 'baseRevision', 'mode', 'candidateId'];
  const candidate = { ...revisionInput(body), candidateId: uuid(body.candidateId) };
  if (mode === 'upscale') {
    keys(body, [...fields, 'resolution']);
    return { ...candidate, mode, resolution: choice(body.resolution, ['1080p', '4k']) };
  }
  keys(body, [...fields, 'modelRef', 'expectedCapabilitiesVersion', 'region']);
  const common = {
    ...candidate,
    modelRef: text(body.modelRef, 512, true),
    expectedCapabilitiesVersion: text(body.expectedCapabilitiesVersion, 200, true),
  };
  if (body.region === undefined) return { ...common, mode };
  const region = object(body.region);
  keys(region, ['x', 'y', 'width', 'height']);
  const x = ranged(region.x, 0, 1),
    y = ranged(region.y, 0, 1);
  const width = ranged(region.width, 0, 1),
    height = ranged(region.height, 0, 1);
  if (width <= 0 || height <= 0 || x + width > 1.000001 || y + height > 1.000001) invalid();
  return { ...common, mode, region: { x, y, width, height } };
}

function ranged(value: unknown, min: number, max: number, integer = false): number {
  if (
    typeof value !== 'number' ||
    !Number.isFinite(value) ||
    value < min ||
    value > max ||
    (integer && !Number.isInteger(value))
  )
    invalid();
  return value;
}

function boolean(value: unknown): boolean {
  if (typeof value !== 'boolean') invalid();
  return value;
}

function subtitleStyle(value: unknown): CompositionSubtitleStyle {
  const input = object(value);
  const fields = {
    fontSize: [8, 240],
    outline: [0, 12],
    margin: [0, 500],
    positionX: [0, 100],
    positionY: [0, 100],
  } as const;
  const colors = ['color', 'background', 'outlineColor'] as const;
  keys(input, [
    'font',
    'alignment',
    'textAlign',
    'fontFamily',
    'outlineOn',
    ...colors,
    ...Object.keys(fields),
  ]);
  const style: CompositionSubtitleStyle = {
    ...(input.fontFamily === undefined ? {} : { fontFamily: text(input.fontFamily, 100, true) }),
    ...(input.outlineOn === undefined ? {} : { outlineOn: boolean(input.outlineOn) }),
  };
  if (input.font !== undefined) style.font = choice(input.font, ['sans', 'serif']);
  if (input.alignment !== undefined)
    style.alignment = choice(input.alignment, ['bottom', 'middle', 'top']);
  if (input.textAlign !== undefined)
    style.textAlign = choice(input.textAlign, ['left', 'center', 'right']);
  for (const color of colors)
    if (input[color] !== undefined) {
      const rgb = text(input[color], 9);
      if (!/^#[a-fA-F0-9]{6}(?:[a-fA-F0-9]{2})?$/.test(rgb)) invalid();
      style[color] = rgb;
    }
  for (const field of Object.keys(fields) as (keyof typeof fields)[])
    if (input[field] !== undefined)
      style[field] = ranged(input[field], fields[field][0], fields[field][1]);
  return style;
}

function visualTransform(value: unknown): NonNullable<CompositionTimelineItem['visualTransform']> {
  const input = object(value);
  keys(input, ['x', 'y', 'scale', 'rotation', 'fit', 'width', 'height']);
  const fit = choice(input.fit, ['contain', 'cover', 'manual']);
  const width = input.width === undefined ? undefined : ranged(input.width, 2, 16384);
  const height = input.height === undefined ? undefined : ranged(input.height, 2, 16384);
  if (fit === 'manual' && (width === undefined || height === undefined)) invalid();
  return {
    x: ranged(input.x, -8192, 8192),
    y: ranged(input.y, -8192, 8192),
    scale: ranged(input.scale, 0.01, 8),
    rotation: ranged(input.rotation, -360, 360),
    fit,
    ...(width === undefined ? {} : { width }),
    ...(height === undefined ? {} : { height }),
  };
}

function timelineItem(raw: unknown): CompositionTimelineItem {
  const input = object(raw);
  const kind = choice(input.kind, ['video', 'image', 'audio', 'subtitle']);
  const shared = ['kind', 'track', 'startSeconds', 'durationSeconds', 'hidden'];
  keys(
    input,
    kind === 'subtitle'
      ? [...shared, 'text', 'style']
      : [
          ...shared,
          'assetId',
          'sourceStartSeconds',
          'speed',
          'volume',
          'muted',
          kind === 'audio' ? 'useSourceEnd' : 'visualTransform',
          ...(kind === 'video' ? ['hasAudio'] : []),
        ],
  );
  const startSeconds = mediaSecond(input.startSeconds);
  const durationSeconds = ranged(input.durationSeconds, 0.001, 3600);
  if (startSeconds + durationSeconds > 3600.000001) invalid();
  const common = {
    kind,
    track: ranged(input.track, 0, 5, true),
    startSeconds,
    durationSeconds,
    ...(input.hidden === undefined ? {} : { hidden: boolean(input.hidden) }),
  };
  if (kind === 'subtitle')
    return {
      ...common,
      text: text(input.text, 4096, true),
      ...(input.style === undefined ? {} : { style: subtitleStyle(input.style) }),
    };
  if (input.useSourceEnd !== undefined && input.useSourceEnd !== true) invalid();
  return {
    ...common,
    assetId: uuid(input.assetId),
    ...(input.sourceStartSeconds === undefined
      ? {}
      : { sourceStartSeconds: mediaSecond(input.sourceStartSeconds) }),
    ...(input.useSourceEnd === true ? { useSourceEnd: true } : {}),
    ...(input.speed === undefined ? {} : { speed: ranged(input.speed, 0.5, 4) }),
    ...(input.volume === undefined ? {} : { volume: ranged(input.volume, 0, 2) }),
    ...(input.muted === undefined ? {} : { muted: boolean(input.muted) }),
    ...(input.hasAudio === undefined ? {} : { hasAudio: boolean(input.hasAudio) }),
    ...(input.visualTransform === undefined
      ? {}
      : { visualTransform: visualTransform(input.visualTransform) }),
  };
}

function compositionTracks(value: unknown): CompositionTrackSettings[] {
  if (!Array.isArray(value) || value.length > 18) invalid();
  const ids = new Set<string>();
  return value.map((raw) => {
    const input = object(raw);
    keys(input, ['kind', 'index', 'hidden', 'locked', 'volume', 'isMain', 'excludeGaps']);
    const kind = choice(input.kind, ['video', 'audio', 'subtitle']);
    const index = ranged(input.index, 0, 5, true);
    const id = `${kind}:${index}`;
    if (ids.has(id)) invalid();
    ids.add(id);
    return {
      kind,
      index,
      ...(input.hidden === undefined ? {} : { hidden: boolean(input.hidden) }),
      ...(input.locked === undefined ? {} : { locked: boolean(input.locked) }),
      ...(input.volume === undefined ? {} : { volume: ranged(input.volume, 0, 2) }),
      ...(input.isMain === undefined ? {} : { isMain: boolean(input.isMain) }),
      ...(input.excludeGaps === undefined ? {} : { excludeGaps: boolean(input.excludeGaps) }),
    };
  });
}

function createComposition(body: Record<string, unknown>): CompositionCreate {
  keys(body, ['requestId', 'name', 'resolution', 'aspectRatio']);
  return {
    requestId: uuid(body.requestId),
    name: text(body.name, 100),
    ...(body.resolution === undefined
      ? {}
      : { resolution: choice(body.resolution, COMPOSITION_RESOLUTIONS) }),
    ...(body.aspectRatio === undefined
      ? {}
      : { aspectRatio: choice(body.aspectRatio, COMPOSITION_ASPECT_RATIOS) }),
  };
}

function patchComposition(body: Record<string, unknown>): CompositionPatch {
  keys(body, [
    'requestId',
    'baseRevision',
    'name',
    'resolution',
    'aspectRatio',
    'timeline',
    'libraryAssetIds',
    'trackSettings',
    'subtitleStyle',
  ]);
  const input = body.timeline;
  if (input !== undefined && (!Array.isArray(input) || input.length > MEDIA_MAX_ITEMS)) invalid();
  const fields: Partial<CompositionFields> = {
    ...(body.name === undefined ? {} : { name: text(body.name, 100) }),
    ...(body.resolution === undefined
      ? {}
      : { resolution: choice(body.resolution, COMPOSITION_RESOLUTIONS) }),
    ...(body.aspectRatio === undefined
      ? {}
      : { aspectRatio: choice(body.aspectRatio, COMPOSITION_ASPECT_RATIOS) }),
    ...(input === undefined ? {} : { timeline: input.map(timelineItem) }),
    ...(body.libraryAssetIds === undefined
      ? {}
      : { libraryAssetIds: uuidList(body.libraryAssetIds, 4096) }),
    ...(body.trackSettings === undefined
      ? {}
      : { trackSettings: compositionTracks(body.trackSettings) }),
    ...(body.subtitleStyle === undefined
      ? {}
      : { subtitleStyle: body.subtitleStyle === null ? null : subtitleStyle(body.subtitleStyle) }),
  };
  if (Object.keys(fields).length === 0) invalid();
  return { ...revisionInput(body), fields };
}

function copyComposition(body: Record<string, unknown>): CompositionCopy {
  keys(body, ['requestId', 'baseRevision', 'name']);
  return {
    ...revisionInput(body),
    ...(body.name === undefined ? {} : { name: text(body.name, 100) }),
  };
}

function jianyingExport(body: Record<string, unknown>): JianyingExportInput {
  keys(body, ['requestId', 'compositionId', 'baseRevision', 'format']);
  return {
    requestId: uuid(body.requestId),
    ...(body.compositionId === undefined ? {} : { compositionId: uuid(body.compositionId) }),
    ...(body.baseRevision === undefined ? {} : { baseRevision: revision(body.baseRevision) }),
    ...(body.format === undefined ? {} : { format: choice(body.format, ['jypack'] as const) }),
  };
}

function mediaWaveform(body: Record<string, unknown>): MediaWaveformInput {
  keys(body, ['requestId', 'assetId']);
  return { requestId: uuid(body.requestId), assetId: uuid(body.assetId) };
}

type Kind =
  | 'start-edit'
  | 'episode-compositions'
  | 'composition'
  | 'composition-copy'
  | 'composition-renders'
  | 'composition-render'
  | 'media-waveforms'
  | 'jianying-exports'
  | 'jianying-export'
  | 'projects'
  | 'project'
  | 'project-purge'
  | 'copies'
  | 'overview'
  | 'overview-media'
  | 'episodes'
  | 'episode'
  | 'script'
  | 'episode-script-generation'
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
  | 'blueprint-refresh'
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
  | 'storyboard'
  | 'storyboard-versions'
  | 'storyboard-version'
  | 'storyboard-generations'
  | 'storyboard-workbook'
  | 'storyboard-order'
  | 'storyboard-restore'
  | 'storyboard-rework'
  | 'shot-create'
  | 'shot'
  | 'shot-copy'
  | 'shot-candidates-batch'
  | 'shot-candidates'
  | 'shot-candidate'
  | 'shot-final'
  | 'shot-images'
  | 'episode-images'
  | 'shot-audios'
  | 'episode-audios'
  | 'shot-videos'
  | 'episode-videos'
  | 'shot-frames'
  | 'shot-frame'
  | 'shot-audio'
  | 'shot-edits'
  | 'shot-history'
  | 'task'
  | 'episode-recovery';
interface Route {
  readonly kind: Kind;
  readonly id: string;
  readonly methods: readonly string[];
  readonly childId?: string;
}
function storyboardRoute(path: string): Route | undefined {
  const episode = path.match(
    /^\/api\/v1\/drama-episodes\/([^/]+)\/(storyboard(?:\/.*)?|shots|image-generations|audio-generations|video-generations)$/,
  );
  if (episode?.[1] && isUuidV4(episode[1])) {
    const id = episode[1];
    const suffix = episode[2];
    const routes: Readonly<Record<string, Omit<Route, 'id'>>> = {
      storyboard: { kind: 'storyboard', methods: ['GET'] },
      'storyboard/versions': { kind: 'storyboard-versions', methods: ['GET'] },
      'storyboard/generations': { kind: 'storyboard-generations', methods: ['POST'] },
      'storyboard/imports': { kind: 'storyboard-workbook', methods: ['POST'] },
      'storyboard/order': { kind: 'storyboard-order', methods: ['PUT'] },
      'storyboard/rework': { kind: 'storyboard-rework', methods: ['POST'] },
      shots: { kind: 'shot-create', methods: ['POST'] },
      'image-generations': { kind: 'episode-images', methods: ['POST'] },
      'audio-generations': { kind: 'episode-audios', methods: ['POST'] },
      'video-generations': { kind: 'episode-videos', methods: ['POST'] },
    };
    const selected =
      suffix !== undefined && Object.hasOwn(routes, suffix) ? routes[suffix] : undefined;
    if (selected) return { ...selected, id };
    const version = suffix?.match(/^storyboard\/versions\/([^/]+)(\/restore)?$/);
    const source = version?.[1];
    if (source && isUuidV4(source))
      return version?.[2]
        ? { kind: 'storyboard-restore', id, childId: source, methods: ['POST'] }
        : { kind: 'storyboard-version', id, childId: source, methods: ['GET'] };
  }
  if (path === '/api/v1/drama-shots/candidates/batch')
    return { kind: 'shot-candidates-batch', id: '', methods: ['POST'] };
  const shot = path.match(/^\/api\/v1\/drama-shots\/([^/]+)(?:\/([^/]+)(?:\/([^/]+))?)?$/);
  if (!shot?.[1] || !isUuidV4(shot[1])) return;
  const [, id, action, child] = shot;
  if (child !== undefined) {
    if (!isUuidV4(child)) return;
    if (action === 'audios')
      return { id: id!, childId: child, kind: 'shot-audio', methods: ['DELETE'] };
    if (action === 'candidates')
      return { id: id!, childId: child, kind: 'shot-candidate', methods: ['DELETE'] };
    if (action === 'frames')
      return { id: id!, childId: child, kind: 'shot-frame', methods: ['GET'] };
    return;
  }
  const routes: Readonly<Record<string, Omit<Route, 'id'>>> = {
    '': { kind: 'shot', methods: ['PATCH', 'DELETE'] },
    copies: { kind: 'shot-copy', methods: ['POST'] },
    candidates: { kind: 'shot-candidates', methods: ['GET', 'POST'] },
    final: { kind: 'shot-final', methods: ['PUT', 'DELETE'] },
    'image-generations': { kind: 'shot-images', methods: ['POST'] },
    'audio-generations': { kind: 'shot-audios', methods: ['POST'] },
    'video-generations': { kind: 'shot-videos', methods: ['POST'] },
    frames: { kind: 'shot-frames', methods: ['POST'] },
    'candidate-edits': { kind: 'shot-edits', methods: ['POST'] },
    'generation-history': { kind: 'shot-history', methods: ['GET'] },
  };
  const key = action ?? '';
  if (Object.hasOwn(routes, key)) return { ...routes[key]!, id: id! };
}

function compositionRoute(path: string): Route | undefined {
  const project = path.match(/^\/api\/v1\/drama-projects\/([^/]+)\/media-waveforms$/);
  if (project?.[1] && isUuidV4(project[1]))
    return { kind: 'media-waveforms', id: project[1], methods: ['POST'] };
  const episode = path.match(
    /^\/api\/v1\/drama-episodes\/([^/]+)\/(start-edit|compositions|jianying-exports)(?:\/([^/]+))?$/,
  );
  if (episode?.[1] && isUuidV4(episode[1])) {
    const [, id, kind, child] = episode;
    if (child !== undefined)
      return kind === 'jianying-exports' && isUuidV4(child)
        ? { kind: 'jianying-export', id: id!, childId: child, methods: ['GET'] }
        : undefined;
    if (kind === 'start-edit') return { kind: 'start-edit', id: id!, methods: ['POST'] };
    if (kind === 'compositions')
      return { kind: 'episode-compositions', id: id!, methods: ['GET', 'POST'] };
    return { kind: 'jianying-exports', id: id!, methods: ['POST'] };
  }
  const composition = path.match(
    /^\/api\/v1\/drama-compositions\/([^/]+)(?:\/(copies|renders)(?:\/([^/]+))?)?$/,
  );
  if (!composition?.[1] || !isUuidV4(composition[1])) return;
  const [, id, kind, child] = composition;
  if (child !== undefined)
    return kind === 'renders' && isUuidV4(child)
      ? { kind: 'composition-render', id: id!, childId: child, methods: ['GET'] }
      : undefined;
  if (kind === 'copies') return { kind: 'composition-copy', id: id!, methods: ['POST'] };
  if (kind === 'renders') return { kind: 'composition-renders', id: id!, methods: ['POST'] };
  return { kind: 'composition', id: id!, methods: ['GET', 'PATCH', 'DELETE'] };
}

function route(path: string): Route | undefined {
  const composition = compositionRoute(path);
  if (composition) return composition;
  const storyboard = storyboardRoute(path);
  if (storyboard) return storyboard;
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
    const key = subjectRoute[2];
    if (key === undefined) return { kind: 'subject', id, methods: ['GET', 'PATCH', 'DELETE'] };
    if (Object.hasOwn(kinds, key)) return { ...kinds[key]!, id };
    return;
  }
  const episodeScript = path.match(/^\/api\/v1\/drama-episodes\/([^/]+)\/script\/generations$/u);
  if (episodeScript?.[1] && isUuidV4(episodeScript[1]))
    return { kind: 'episode-script-generation', id: episodeScript[1], methods: ['POST'] };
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
    /^\/api\/v1\/drama-projects\/([^/]+)\/(script(?:\/.*)?|overview\/media|storyboard-imports|tasks\/([^/]+)(\/episode-recovery)?)$/,
  );
  if (nested?.[1] && isUuidV4(nested[1])) {
    const id = nested[1];
    const suffix = nested[2];
    if (nested[3] && isUuidV4(nested[3]))
      return nested[4]
        ? { kind: 'episode-recovery', id, childId: nested[3], methods: ['POST'] }
        : { kind: 'task', id, childId: nested[3], methods: ['GET'] };
    const routes: Readonly<Record<string, { kind: Kind; methods: readonly string[] }>> = {
      'overview/media': { kind: 'overview-media', methods: ['GET'] },
      script: { kind: 'workspace', methods: ['GET'] },
      'script/text': { kind: 'workspace-text', methods: ['PUT'] },
      'script/sources': { kind: 'script-sources', methods: ['POST'] },
      'storyboard-imports': { kind: 'storyboard-imports', methods: ['POST'] },
      'script/confirm': { kind: 'confirm', methods: ['POST'] },
      'script/structure': { kind: 'structure', methods: ['GET', 'PATCH'] },
      'script/structure/resplit': { kind: 'resplit', methods: ['POST'] },
      'script/structure/blueprint/extractions': { kind: 'blueprint-refresh', methods: ['POST'] },
      'script/structure/publish': { kind: 'publish', methods: ['POST'] },
      'script/reopen': { kind: 'reopen', methods: ['POST'] },
      'script/revisions': { kind: 'revisions', methods: ['GET'] },
      'script/restore': { kind: 'restore', methods: ['POST'] },
      'script/dialogue': { kind: 'dialogue', methods: ['POST'] },
      'script/adoptions': { kind: 'adoptions', methods: ['POST'] },
    };
    const selected =
      suffix !== undefined && Object.hasOwn(routes, suffix) ? routes[suffix] : undefined;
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
    /^\/api\/v1\/(drama-projects|drama-episodes|drama-operations|visual-styles)\/([^/]+)(?:\/(copies|overview|episodes|script|purge))?$/,
  );
  if (!match?.[2] || !isUuidV4(match[2])) return;
  const id = match[2];
  if (match[1] === 'drama-projects') {
    if (match[3] === 'purge') return { kind: 'project-purge', id, methods: ['POST'] };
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
    case 'start-edit': {
      keys(body, ['requestId', 'baseRevision']);
      const input = revisionInput(body);
      return service.run((store) => store.compositions.startEdit(ownerId, id, input));
    }
    case 'episode-compositions':
      if (method === 'GET') return service.run((store) => store.compositions.list(ownerId, id));
      return service.run((store) =>
        store.compositions.create(ownerId, id, createComposition(body)),
      );
    case 'composition': {
      if (method === 'GET') return service.run((store) => store.compositions.get(ownerId, id));
      if (method === 'PATCH')
        return service.run((store) =>
          store.compositions.patch(ownerId, id, patchComposition(body)),
        );
      keys(body, ['requestId', 'baseRevision']);
      const input = revisionInput(body);
      return service.run((store) => store.compositions.remove(ownerId, id, input));
    }
    case 'composition-copy':
      return service.run((store) => store.compositions.copy(ownerId, id, copyComposition(body)));
    case 'composition-renders': {
      keys(body, ['requestId', 'baseRevision']);
      return service.createCompositionRender(ownerId, id, revisionInput(body));
    }
    case 'composition-render':
      return service.run((store) => store.compositionMedia.render(ownerId, id, selected.childId!));
    case 'media-waveforms':
      return service.mediaWaveform(ownerId, id, mediaWaveform(body));
    case 'jianying-exports':
      return service.createJianyingExport(ownerId, id, jianyingExport(body));
    case 'jianying-export':
      return service.getJianyingExport(ownerId, id, selected.childId!);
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
      const subjectIds = uuidList(body.subjectIds);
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
      return service.subjectHistory(
        actor,
        id,
        domainHistoryQuery(url.searchParams, ownerId, 'image'),
      );
    case 'storyboard':
      return service.run((store) => store.storyboards.get(ownerId, id));
    case 'storyboard-versions':
      return service.run((store) => store.storyboards.versions(ownerId, id));
    case 'storyboard-version':
      return service.run((store) => store.storyboards.version(ownerId, id, selected.childId!));
    case 'storyboard-generations':
      return service.submitStoryboard(actor, id, generateStoryboardInput(body));
    case 'storyboard-rework':
      return service.submitStoryboard(actor, id, reworkStoryboardInput(body));
    case 'storyboard-workbook':
      return service.importStoryboard(ownerId, id, importStoryboardInput(body));
    case 'storyboard-order': {
      keys(body, ['requestId', 'baseRevision', 'shotIds']);
      const input = { ...revisionInput(body), shotIds: uuidList(body.shotIds, Infinity) };
      return service.run((store) => store.storyboardEditor.order(ownerId, id, input));
    }
    case 'storyboard-restore': {
      keys(body, ['requestId', 'baseSetRevision']);
      const input = {
        requestId: uuid(body.requestId),
        baseSetRevision: revision(body.baseSetRevision),
      };
      return service.run((store) =>
        store.storyboardEditor.restore(ownerId, id, selected.childId!, input),
      );
    }
    case 'shot-create': {
      const input = createShotInput(body);
      return service.run((store) => store.storyboardEditor.create(ownerId, id, input));
    }
    case 'shot':
      if (method === 'PATCH') {
        const input = patchShotInput(body);
        return service.run((store) => store.storyboardEditor.patch(ownerId, id, input));
      }
      return service.run((store) => store.storyboardEditor.remove(ownerId, id, deleteInput(body)));
    case 'shot-copy': {
      keys(body, ['requestId', 'baseRevision']);
      const input = revisionInput(body);
      return service.run((store) => store.storyboardEditor.copy(ownerId, id, input));
    }
    case 'shot-candidates-batch': {
      keys(body, ['shotIds']);
      if (!Array.isArray(body.shotIds) || body.shotIds.length === 0) invalid();
      const ids = new Set<string>();
      for (const shotId of body.shotIds) {
        ids.add(uuid(shotId));
        if (ids.size > MAX_BATCH_CANDIDATE_SHOTS) invalid();
      }
      return service.run((store) => store.storyboardEditor.batchCandidates(ownerId, [...ids]));
    }
    case 'shot-candidates':
      if (method === 'GET')
        return service.run((store) => store.storyboardEditor.candidates(ownerId, id));
      return service.run((store) =>
        store.storyboardEditor.addCandidate(ownerId, id, addShotCandidateInput(body)),
      );
    case 'shot-candidate':
      return service.run((store) =>
        store.storyboardEditor.removeCandidate(ownerId, id, selected.childId!, deleteInput(body)),
      );
    case 'shot-final':
      return service.run((store) =>
        store.storyboardEditor.final(ownerId, id, shotFinalInput(body, method === 'PUT')),
      );
    case 'shot-images':
      return service.createShotImages(ownerId, { shotId: id }, shotImageInput(body, false));
    case 'episode-images':
      return service.createShotImages(ownerId, { episodeId: id }, shotImageInput(body, true));
    case 'shot-audios':
      return service.createShotAudios(ownerId, { shotId: id }, shotAudioInput(body));
    case 'episode-audios':
      return service.createShotAudios(ownerId, { episodeId: id }, shotAudioInput(body));
    case 'shot-audio':
      return service.run((store) =>
        store.shotMedia.removeAudio(ownerId, id, selected.childId!, deleteInput(body)),
      );
    case 'shot-videos':
      return service.createShotVideos(ownerId, { shotId: id }, shotVideoInput(body, false));
    case 'episode-videos':
      return service.createShotVideos(ownerId, { episodeId: id }, shotVideoInput(body, true));
    case 'shot-frames':
      return service.extractShotFrame(ownerId, id, shotFrameInput(body));
    case 'shot-frame':
      return service.run((store) => store.shotMediaEdits.frame(ownerId, id, selected.childId!));
    case 'shot-edits':
      if (body.mode === 'trim') return service.trimShotVideo(ownerId, id, shotTrimInput(body));
      if (body.mode === 'upscale' || body.mode === 'subtitle_remove')
        return service.createShotVideoEdit(ownerId, id, shotVideoEditInput(body));
      return service.editShotImage(ownerId, id, candidateEdit(body));
    case 'shot-history':
      return service.shotHistory(actor, id, domainHistoryQuery(url.searchParams, ownerId, null));
    case 'workspace':
      return service.scriptWorkspace(actor, id);
    case 'workspace-text':
      return service.run((store) => store.scripts.text(ownerId, id, workspaceScriptInput(body)));
    case 'script-sources':
      return service.importScript(ownerId, id, 'upload', importInput(body));
    case 'storyboard-imports':
      return service.importScript(ownerId, id, 'xlsx_import', importInput(body));
    case 'confirm':
      return service.createTask(actor, id, 'script_confirm', null, taskInput(body));
    case 'resplit':
      return service.createTask(actor, id, 'script_resplit', null, taskInput(body));
    case 'blueprint-refresh':
      keys(body, ['requestId', 'baseRevision', 'modelRef', 'instruction']);
      return service.createTask(actor, id, 'script_blueprint_refresh', null, taskInput(body));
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
    case 'episode-script-generation':
      keys(body, [
        'requestId',
        'baseRevision',
        'modelRef',
        'episodeDurationSeconds',
        'instruction',
      ]);
      return service.generateEpisodeScript(actor, id, taskInput(body));
    case 'episode-recovery':
      keys(body, ['requestId', 'baseRevision']);
      return service.recoverScriptEpisodes(ownerId, id, selected.childId!, revisionInput(body));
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
    case 'project-purge': {
      keys(body, ['requestId', 'baseRevision']);
      const input = revisionInput(body);
      return service.run((store) => store.projects.purge(ownerId, id, input));
    }
    case 'copies':
      return service.createCopy(ownerId, id, copyInput(body));
    case 'overview-media':
      return service.overviewMedia(ownerId, id, overviewMediaQuery(url.searchParams, ownerId, id));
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
      return service.run((store) => store.episodes.script(ownerId, id, episodeScriptInput(body)));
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
    const fail = (status: number, code: string, message = code) =>
      writeApiError(response, status, { code, message, requestId }, 'application/json');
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
          method === 'GET' &&
          ['projects', 'subjects', 'subject-history', 'shot-history', 'overview-media'].includes(
            selected.kind,
          )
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
      const actor = await identity(headers);
      if (!actor) return fail(HTTP_STATUS.UNAUTHORIZED, 'UNAUTHORIZED');
      const limit = selected.kind === 'workspace-text' ? 4 * 1024 * 1024 : 2 * 1024 * 1024;
      const body = writing ? await readJsonBody(request, limit, true) : {};
      const result = await dispatch(service, selected, method, actor.userId, url, body, actor);
      const asyncTask =
        [
          'confirm',
          'resplit',
          'blueprint-refresh',
          'episode-recovery',
          'episode-script-generation',
          'regenerate',
          'subject-extract',
          'subject-fields',
          'subject-generations',
          'subject-batch',
          'storyboard-generations',
          'storyboard-rework',
          'shot-images',
          'episode-images',
          'shot-audios',
          'episode-audios',
          'shot-videos',
          'episode-videos',
          'shot-frames',
          'composition-renders',
          'jianying-exports',
        ].includes(selected.kind) ||
        (['subject-edits', 'shot-edits'].includes(selected.kind) && body.mode === 'model') ||
        (selected.kind === 'shot-edits' &&
          ['trim', 'upscale', 'subtitle_remove'].includes(String(body.mode)));
      const status =
        selected.kind === 'copies' || asyncTask
          ? HTTP_STATUS.ACCEPTED
          : selected.kind === 'media-waveforms'
            ? mediaTerminal(result as Pick<MediaJobRow, 'state'>)
              ? HTTP_STATUS.OK
              : HTTP_STATUS.ACCEPTED
            : selected.kind === 'project-purge' ||
                selected.kind === 'start-edit' ||
                selected.kind === 'shot-candidates-batch'
              ? HTTP_STATUS.OK
              : method === 'POST'
                ? HTTP_STATUS.CREATED
                : HTTP_STATUS.OK;
      response
        .writeHead(status, { 'content-type': 'application/json' })
        .end(JSON.stringify(result));
    } catch (error) {
      if (error instanceof HttpError) {
        const { code, message } = error.toPublicError();
        return fail(error.status, code, message);
      }
      const pg = error as { code?: string; constraint?: string; message?: string };
      if (
        pg.code === '23505' &&
        pg.constraint === 'mio_drama_episodes_project_id_episode_number_key'
      )
        return fail(HTTP_STATUS.CONFLICT, 'EPISODE_NUMBER_CONFLICT');
      if (pg.code === '23505' && pg.constraint === 'mio_drama_subjects_project_id_kind_name_key')
        return fail(HTTP_STATUS.CONFLICT, 'SUBJECT_NAME_CONFLICT');
      if (pg.code === '23505' && pg.constraint === 'mio_drama_shots_set_id_shot_number_key')
        return fail(HTTP_STATUS.CONFLICT, 'SHOT_NUMBER_CONFLICT');
      if (pg.code === 'P0001' && pg.message === 'ACCOUNT_DELETED')
        return fail(HTTP_STATUS.FORBIDDEN, 'ACCOUNT_DELETED');
      return fail(HTTP_STATUS.SERVICE_UNAVAILABLE, 'DRAMA_UNAVAILABLE');
    }
  };
}
