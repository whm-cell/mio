import {
  MAX_STRUCTURE_SUBJECT_DESCRIPTION_BYTES,
  MAX_STRUCTURE_SUBJECT_NAME_BYTES,
} from '../../../src/drama/script-contracts.ts';
import {
  boolean,
  choice,
  entity,
  flag,
  int,
  invalid,
  items,
  json,
  maybe,
  named,
  nullable,
  number,
  object,
  optional,
  owned,
  plainText,
  positive,
  revision,
  text,
  uuid,
} from './input-primitives.ts';
import type { Reader } from './input-primitives.ts';
import { link, mediaType } from './extract-media.ts';
import { optionalTime, resultCompletionColumns, sourceTime } from './time.ts';

export const subjectKind = choice('character', 'scene', 'prop');
const stage = choice('draft', 'dialogue', 'structured', 'published');

const legacyStructure = object({
  schema: choice('mio.drama.structure.v1'),
  worldbuilding: plainText,
  scriptDesign: plainText,
  subjects: items(
    object({
      kind: subjectKind,
      name: text(MAX_STRUCTURE_SUBJECT_NAME_BYTES, 1),
      description: optional(text(MAX_STRUCTURE_SUBJECT_DESCRIPTION_BYTES), ''),
    }),
  ),
  items: items(object({ itemId: uuid, title: named(100), summary: plainText, text: plainText })),
});

const scriptSourceFields = {
  asset: link,
  kind: optional(choice('upload', 'xlsx_import'), 'upload'),
  summary: optional(json, {}),
  episodeId: maybe(uuid),
  createdAt: sourceTime('project_script_sources.created_at'),
};
const workspace = object({
  stage,
  text: plainText,
  parsedText: maybe(text()),
  revision,
  structure: maybe(legacyStructure),
  publishedStructure: maybe(legacyStructure),
  publishedRevision: maybe(positive),
  lastUploadedFile: maybe(
    object({ ...scriptSourceFields, createdAt: sourceTime('script_workspaces.last_uploaded_at') }),
  ),
});
const scriptRevision = object({
  ...entity,
  revision: positive,
  source: choice(
    'manual',
    'upload',
    'xlsx_import',
    'xlsx_upload',
    'finalize',
    'reopen',
    'chat',
    'dialogue',
    'confirm',
    'publish',
    'episode_snapshot',
    'migration',
  ),
  text: plainText,
  stage,
  structure: maybe(legacyStructure),
  restoredFrom: maybe(uuid),
  episodeId: maybe(uuid),
  createdAt: sourceTime('script_revisions.created_at'),
});

const episode = object({
  ...entity,
  episodeNumber: positive,
  title: named(100),
  summary: plainText,
  text: plainText,
  status: choice('draft', 'scripted', 'extracted', 'storyboarded', 'editing', 'edited'),
  itemId: maybe(uuid),
  revision,
  createdAt: sourceTime('episodes.created_at'),
});
const candidate = {
  ...entity,
  asset: link,
  displayPrompt: maybe(text()),
};
const subject = object({
  ...entity,
  kind: subjectKind,
  name: named(100),
  description: plainText,
  attributes: optional(json, {}),
  displayPrompt: plainText,
  artStyle: plainText,
  constraintText: plainText,
  generationMode: optional(choice('single', 'three_view'), 'single'),
  voiceRef: maybe(text(256, 1)),
  materialId: maybe(uuid),
  revision,
  episodeId: maybe(uuid),
  createdAt: optionalTime('subjects.created_at'),
  primaryImage: maybe(link),
  candidates: items(
    object({ ...candidate, isPrimary: flag, createdAt: sourceTime('subject_images.created_at') }),
  ),
  references: items(object({ asset: link, isPrimary: flag })),
});

const version = object({
  ...entity,
  episodeId: uuid,
  sourceId: maybe(uuid),
  version: positive,
  revision,
  isCurrent: boolean,
  createdAt: sourceTime('storyboard_versions.created_at'),
});

const shot = object({
  ...entity,
  episodeId: maybe(uuid),
  versionId: maybe(uuid),
  sortOrder: int,
  shotNumber: positive,
  description: plainText,
  framing: plainText,
  cameraMotion: plainText,
  angle: plainText,
  composition: plainText,
  lighting: plainText,
  ambientSound: plainText,
  dialogues: items(object({ speaker: plainText, text: plainText, subjectId: maybe(uuid) })),
  durationSeconds: number(0, 3600),
  imagePrompt: plainText,
  videoPrompt: plainText,
  subjectRefs: items(object({ subjectId: uuid, kind: maybe(subjectKind) })),
  characterIds: items(uuid),
  sceneId: maybe(uuid),
  propIds: items(uuid),
  creationForm: maybe(
    object({
      videoFramePrompt: plainText,
      firstFrame: maybe(link),
      lastFrame: maybe(link),
      references: items(object({ asset: link, mediaType, role: maybe(text(128, 1)) })),
    }),
  ),
  generationParameters: optional(json, {}),
  revision,
  createdAt: sourceTime('storyboards.created_at'),
  finalImage: maybe(link),
  finalVideo: maybe(link),
  candidates: items(
    object({
      ...candidate,
      mediaType: choice('image', 'video'),
      isFinal: flag,
      createdAt: sourceTime('storyboard_candidates.created_at'),
    }),
  ),
  audioClips: items(
    object({
      ...entity,
      asset: link,
      dialogueIndex: int,
      voiceRef: maybe(text(256, 1)),
      transcript: plainText,
      durationMs: maybe(int),
    }),
  ),
});

const color: Reader<string> = (value, path) => {
  const checked = text(9, 1)(value, path);
  if (!/^#[0-9a-f]{6}(?:[0-9a-f]{2})?$/i.test(checked)) return invalid(path);
  return checked;
};
// Omitted editor fields must serialize exactly as in existing v1 source digests.
const subtitleStyle = object({
  positionX: optional<number | undefined>(number(0, 100), undefined),
  positionY: optional<number | undefined>(number(0, 100), undefined),
  textAlign: optional<'left' | 'center' | 'right' | undefined>(
    choice('left', 'center', 'right'),
    undefined,
  ),
  fontFamily: optional<string | undefined>(text(400, 1, 100), undefined),
  outlineOn: optional<boolean | undefined>(boolean, undefined),
  font: maybe(choice('sans', 'serif')),
  fontSize: maybe(number(8, 240)),
  color: maybe(color),
  background: maybe(color),
  outlineColor: maybe(color),
  outline: maybe(number(0, 12)),
  alignment: maybe(choice('bottom', 'middle', 'top')),
  margin: maybe(number(0, 500)),
});
const track = object({
  kind: choice('video', 'audio', 'subtitle'),
  index: number(0, 5, true),
  hidden: flag,
  locked: flag,
  isMain: optional<boolean | undefined>(boolean, undefined),
  excludeGaps: optional<boolean | undefined>(boolean, undefined),
  volume: maybe(number(0, 2)),
});
const timelineItem = object({
  kind: choice('video', 'image', 'audio', 'subtitle'),
  track: number(0, 5, true),
  startSeconds: number(0, 3600),
  durationSeconds: number(0.001, 3600),
  hidden: flag,
  asset: maybe(link),
  sourceStartSeconds: maybe(number(0, 3600)),
  speed: maybe(number(0.5, 4)),
  volume: maybe(number(0, 2)),
  muted: flag,
  hasAudio: maybe(boolean),
  visualTransform: maybe(
    object({
      x: number(-8192, 8192),
      y: number(-8192, 8192),
      scale: number(0.01, 8),
      rotation: number(-360, 360),
      fit: choice('contain', 'cover', 'manual'),
      width: maybe(number(2, 16384)),
      height: maybe(number(2, 16384)),
    }),
  ),
  text: maybe(text(4096)),
  style: maybe(subtitleStyle),
});

const compositionFields = {
  name: named(100),
  resolution: choice('720p', '1080p', '4k'),
  aspectRatio: choice('16:9', '9:16', '1:1', 'auto'),
  libraryAssets: items(link),
  timeline: items(timelineItem),
  trackSettings: items(track),
  subtitleStyle: maybe(subtitleStyle),
};
const frozenDraft = object({
  source: choice('render_snapshot', 'composition_revision'),
  baseRevision: positive,
  draft: object(compositionFields),
});

const renderFields = object({
  ...entity,
  version: positive,
  baseRevision: optional<number | null>(positive, null),
  state: choice('succeeded', 'failed', 'running', 'pending'),
  resultId: maybe(uuid),
  createdAt: sourceTime('composition_renders.created_at'),
  completedAt: optionalTime(...resultCompletionColumns.drama_composition),
  frozenDraft: maybe(frozenDraft),
});
const render: Reader<
  Omit<ReturnType<typeof renderFields>, 'baseRevision'> & {
    baseRevision: number;
  }
> = (value, path) => {
  const row = renderFields(value, path);
  const frozen = row.frozenDraft;
  if (frozen?.source === 'composition_revision' && row.baseRevision === null)
    return invalid(path, 'RENDER_SOURCE_BASE_REVISION_REQUIRED');
  if (frozen !== null && row.baseRevision !== null && frozen.baseRevision !== row.baseRevision)
    return invalid(path, 'RENDER_SNAPSHOT_REVISION_MISMATCH');
  return { ...row, baseRevision: row.baseRevision ?? frozen?.baseRevision ?? 1 };
};

const composition = object({
  ...entity,
  episodeId: uuid,
  revision,
  ...compositionFields,
  createdAt: sourceTime('compositions.created_at'),
  updatedAt: sourceTime('compositions.updated_at'),
  renders: items(render),
});

export const dramaProject = object({
  ...owned,
  projectType: nullable(choice('video')),
  workflow: choice('legacy_v1', 'dialogue_v2'),
  name: named(50),
  description: optional(text(1200, 0, 300), ''),
  cover: maybe(link),
  narratorVoiceRef: maybe(text(256, 1)),
  aspectRatio: choice('16:9', '9:16', '1:1'),
  creationMode: choice('dialogue', 'narration'),
  visualStyle: named(128),
  language: named(128),
  notes: plainText,
  status: optional(choice('active', 'archived'), 'active'),
  revision,
  createdAt: sourceTime('projects.created_at'),
  updatedAt: sourceTime('projects.updated_at'),
  workspace: maybe(workspace),
  scriptRevisions: items(scriptRevision),
  scriptSources: items(object({ ...entity, ...scriptSourceFields })),
  episodes: items(episode),
  subjects: items(subject),
  episodeSubjectLinks: items(object({ episodeId: uuid, subjectId: uuid })),
  storyboardVersions: items(version),
  shots: items(shot),
  compositions: items(composition),
});

export const style = object({ ...owned, name: named(50), profile: text(16384, 1), revision });
export type LegacyDrama = ReturnType<typeof dramaProject>;
export type LegacyShot = ReturnType<typeof shot>;
export type LegacySubject = ReturnType<typeof subject>;
export type LegacyComposition = ReturnType<typeof composition>;
export type LegacyFrozenDraft = ReturnType<typeof frozenDraft>;
export type LegacyStructure = ReturnType<typeof legacyStructure>;
