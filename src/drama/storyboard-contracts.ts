import type { CandidateGenerationSnapshot } from './subject-contracts.ts';
import type { ShotVideoGenerationSnapshot } from './shot-video-contracts.ts';
import type { EpisodeRow, ProjectRow } from './contracts.ts';
import type { ImportedShot, WorkbookRowLocation } from './imports/index.ts';

export interface ShotDialogue {
  readonly speaker: string;
  readonly text: string;
  readonly subjectId?: string;
  readonly voiceRef?: string | null;
  /** Server-only association to the exact speech chosen before crossing owners. */
  readonly frozenAudioAssetId?: string;
  readonly emotion?: string;
  readonly speed?: number;
}

export function publicDialogues(lines: readonly ShotDialogue[]): readonly ShotDialogue[] {
  return lines.map((line) => {
    if (line.frozenAudioAssetId === undefined) return line;
    const { frozenAudioAssetId, ...fields } = line;
    void frozenAudioAssetId;
    return fields;
  });
}

/** Matching is positional, as are speech clips. The HTTP writer omits null voice overrides. */
export function retainDialogueAudio(
  previous: readonly ShotDialogue[],
  lines: readonly ShotDialogue[],
) {
  return lines.map((line, index) => {
    const prior = previous[index];
    if (!prior || line.speaker !== prior.speaker || line.subjectId !== prior.subjectId) return line;
    const updated =
      prior.voiceRef === null && line.voiceRef === undefined ? { ...line, voiceRef: null } : line;
    if (
      prior.frozenAudioAssetId !== undefined &&
      prior.voiceRef === updated.voiceRef &&
      prior.text === line.text &&
      prior.speed === line.speed &&
      prior.emotion === line.emotion
    )
      return prior;
    return updated;
  });
}

export const SHOT_SPEECH_MIN_SPEED = 0.5;
export const SHOT_SPEECH_MAX_SPEED = 2;

export interface ShotDirectorMeta {
  readonly shotGoal: string;
  readonly emotionalTone: string;
  readonly soundEffects: readonly string[];
  readonly bgmMood: string;
}

export function shotDirectorMeta({
  shotGoal = '',
  emotionalTone = '',
  soundEffects = [],
  bgmMood = '',
}: Partial<ShotDirectorMeta>): ShotDirectorMeta {
  return { shotGoal, emotionalTone, soundEffects, bgmMood };
}

export interface DraftAssetReference {
  readonly assetId: string;
  readonly mediaType: 'image' | 'audio' | 'video';
  readonly role?: string;
}

export interface CreationForm {
  readonly videoFramePrompt: string | null;
  readonly imagePromptOverride?: string | null;
  readonly videoPromptOverride?: string | null;
  readonly firstFrameAssetId: string | null;
  readonly lastFrameAssetId: string | null;
  readonly references: readonly DraftAssetReference[];
}

export const emptyCreationForm: CreationForm = {
  videoFramePrompt: null,
  firstFrameAssetId: null,
  lastFrameAssetId: null,
  references: [],
};

export interface ShotFields extends Omit<ImportedShot, 'dialogues'>, ShotDirectorMeta {
  readonly dialogues: readonly ShotDialogue[];
  readonly imagePrompt: string;
  readonly videoPrompt: string;
  readonly subjectIds: readonly string[];
  readonly creationForm: CreationForm;
}

export interface StoryboardSetRow {
  readonly id: string;
  readonly projectId: string;
  readonly episodeId: string;
  readonly sourceId: string | null;
  readonly version: number;
  readonly revision: number;
  readonly isCurrent: boolean;
  readonly createdAt: string;
}

export interface ShotRow extends ShotFields {
  readonly id: string;
  readonly projectId: string;
  readonly episodeId: string;
  readonly setId: string;
  readonly sortOrder: number;
  readonly sourceRow?: WorkbookRowLocation | null;
  readonly revision: number;
  readonly finalImageCandidateId: string | null;
  readonly finalVideoCandidateId: string | null;
}

export type ShotMediaType = 'image' | 'video';
export type ShotCandidateSource = 'generated' | 'edited' | 'project_upload' | 'library_selected';

export interface ShotCandidate extends ShotCandidateRow {
  readonly generation: CandidateGenerationSnapshot | ShotVideoGenerationSnapshot | null;
}

export interface ShotCandidateRow {
  readonly createdAt: string;
  readonly id: string;
  readonly shotId: string;
  readonly assetId: string;
  readonly mediaType: ShotMediaType;
  readonly source: ShotCandidateSource;
  readonly displayPrompt: string | null;
  readonly taskId: string | null;
  readonly outputIndex: number | null;
}

export interface ShotAudioClipRow {
  readonly id: string;
  readonly shotId: string;
  readonly assetId: string;
  readonly taskId: string | null;
  readonly outputIndex: number | null;
  readonly dialogueIndex: number;
  readonly voiceRef: string;
  readonly transcript: string;
  readonly durationMs: number | null;
  readonly speed?: number | null;
  readonly dialogueSpeed?: number | null;
}

export interface ShotContext {
  readonly project: ProjectRow;
  readonly episode: EpisodeRow;
  readonly set: StoryboardSetRow;
  readonly shot: ShotRow;
}

export interface ShotRevisionInput {
  readonly requestId: string;
  readonly baseRevision: number;
}

export interface StoryboardOrderInput extends ShotRevisionInput {
  readonly shotIds: readonly string[];
}

export interface StoryboardRestoreInput {
  readonly requestId: string;
  readonly baseSetRevision: number;
}

export interface StoryboardImportInput {
  readonly requestId: string;
  readonly baseSetRevision?: number;
  readonly assetId: string;
}

export interface ShotCreateInput {
  readonly requestId: string;
  readonly baseRevision?: number;
  readonly fields: ShotFields;
}

export interface ShotPatchInput extends ShotRevisionInput {
  readonly fields: Readonly<Partial<ShotFields>>;
}

export interface ShotCandidateInput extends ShotRevisionInput {
  readonly assetId: string;
  readonly mediaType: ShotMediaType;
  readonly source: 'project_upload' | 'library_selected';
}

export interface ShotFinalInput extends ShotRevisionInput {
  readonly mediaType: ShotMediaType;
  readonly candidateId: string | null;
}
