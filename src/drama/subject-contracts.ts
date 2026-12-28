import { ERASE_EDIT_INSTRUCTION } from '../generations/image/contracts.ts';
import type { ImageGeometry, ImageRequestParameters } from '../generations/image/contracts.ts';
import type { ImageBusinessHistory, ImageRouteTarget } from '../generations/image/execution.ts';
import type { EpisodeRow } from './contracts.ts';
import type { DramaImageTaskRoute, StructureSubject, TaskRow } from './script-contracts.ts';
import type { VisualStyleSpec } from './visual-style-catalog.ts';

export type SubjectKind = 'character' | 'scene' | 'prop';
export type GenerationMode = 'single' | 'three_view';
export interface SubjectFields {
  readonly kind: SubjectKind;
  readonly name: string;
  readonly description: string;
  readonly attributes: Readonly<Record<string, string>>;
  readonly displayPrompt: string;
  readonly generationMode: GenerationMode;
  readonly voiceRef: string | null;
  readonly materialId: string | null;
}
export interface SubjectRow extends SubjectFields {
  readonly id: string;
  readonly ownerId: string;
  readonly projectId: string;
  readonly artStyle: string;
  readonly constraint: string;
  readonly revision: number;
  readonly primaryCandidateId: string | null;
  readonly extraction: SubjectExtractionMetadata;
}
export type SubjectFactFields = Pick<
  SubjectRow,
  'description' | 'attributes' | 'displayPrompt' | 'artStyle' | 'constraint'
>;
export interface SubjectExtractionMetadata {
  readonly aliases?: readonly string[];
  readonly authorship?: Readonly<Record<string, 'editor' | 'model'>>;
}
export interface SubjectAppearance {
  readonly episodeRevision: number;
  readonly facts: readonly SubjectAppearanceFact[];
}
export interface SubjectAppearanceFact extends SubjectFactFields {
  readonly evidence: readonly string[];
}
export type SubjectCreate = SubjectFields & { readonly requestId: string };
export type SubjectPatch = Readonly<Partial<Omit<SubjectFields, 'kind'>>> & {
  readonly baseRevision: number;
};
export interface SubjectQuery {
  readonly kind: SubjectKind | null;
  readonly episodeId: string | null;
}
export interface CandidateGenerationSnapshot {
  readonly modelRef: string;
  readonly modelName: string;
  readonly ratio: string | null;
  readonly resolution: string | null;
  readonly generationMode?: GenerationMode;
  readonly completedAt: string;
  readonly references: readonly {
    readonly assetId: string;
    readonly role: 'reference_image' | SubjectKind;
    readonly name?: string;
  }[];
}

export interface CandidateRow {
  readonly createdAt: string;
  readonly generation: CandidateGenerationSnapshot | null;
  readonly id: string;
  readonly subjectId: string;
  readonly assetId: string;
  readonly source: 'generated' | 'edited' | 'project_upload' | 'library_selected';
  readonly displayPrompt: string | null;
  readonly taskId: string | null;
  readonly outputIndex: number | null;
}
export interface CandidateInput {
  readonly requestId: string;
  readonly baseRevision: number;
  readonly assetId: string;
  readonly source: 'project_upload' | 'library_selected';
}
export interface ReferenceInput {
  readonly baseRevision: number;
  readonly assetIds: readonly string[];
  readonly primaryAssetId: string | null;
}
export interface SubjectExtractionInput {
  readonly requestId: string;
  readonly sourceRevision: number;
  readonly episodeIds: readonly string[];
  readonly modelRef: string;
}
export interface SubjectFieldsInput {
  readonly requestId: string;
  readonly baseRevision: number;
  readonly modelRef: string;
  readonly field?: 'description';
  readonly episodeId?: string;
}
export interface ExtractedSubject extends SubjectFactFields {
  readonly kind: SubjectKind;
  readonly name: string;
  readonly episodeIds: readonly string[];
  readonly aliases?: readonly string[];
  readonly appearances?: readonly {
    readonly episodeId: string;
    readonly facts: readonly SubjectAppearanceFact[];
  }[];
  readonly evidence?: readonly { readonly episodeId: string; readonly quotes: readonly string[] }[];
}
export interface KnownSubject {
  readonly kind: SubjectKind;
  readonly name: string;
  readonly aliases: readonly string[];
}
export type FrozenSubjectCard = Pick<
  SubjectRow,
  'kind' | 'name' | 'description' | 'attributes' | 'displayPrompt'
>;
export interface SubjectRoster {
  readonly reviewed: readonly StructureSubject[];
  readonly known: readonly KnownSubject[];
  readonly listed: readonly Pick<KnownSubject, 'kind' | 'name'>[];
}
export interface SubjectPromptInput {
  readonly text: string;
  readonly context: string;
  readonly styleProfile: string | VisualStyleSpec;
  readonly episodes: readonly { readonly id: string; readonly label: string }[];
  readonly subject: Pick<
    SubjectRow,
    'id' | 'kind' | 'name' | 'description' | 'attributes' | 'displayPrompt'
  > | null;
  readonly roster?: SubjectRoster;
}
export interface SubjectTaskPlan {
  readonly projectRevision: number;
  readonly sourceRevision: number;
  readonly subjects: readonly { readonly id: string; readonly revision: number }[];
  readonly episodes: readonly (Pick<EpisodeRow, 'id' | 'revision'> & {
    readonly episodeNumber?: number;
  })[];
  readonly chunks: readonly SubjectPromptInput[];
  readonly knownCards?: readonly FrozenSubjectCard[];
  readonly field?: 'description';
}
export interface SubjectTaskRow extends Omit<TaskRow, 'action' | 'input' | 'output'> {
  readonly action: 'subject_extract' | 'subject_fields';
  readonly input: SubjectTaskPlan;
  readonly output: readonly ExtractedSubject[] | null;
}
export type SubjectImageParameters = Omit<
  ImageRequestParameters,
  'prompt' | 'operation' | 'imageAssetId' | 'imageAssetIds' | 'geometry' | 'maskMode'
>;
export interface SubjectGenerationInput {
  readonly requestId: string;
  readonly baseRevision: number;
  readonly modelRef: string;
  readonly generationMode?: GenerationMode;
  readonly parameters: SubjectImageParameters;
}
export interface SubjectBatchGenerationInput extends SubjectGenerationInput {
  readonly subjectIds: readonly string[] | null;
  readonly onlyWithoutPrimary: boolean;
}
export type CandidateEditInput = {
  readonly requestId: string;
  readonly baseRevision: number;
  readonly candidateId: string;
} & (
  | { readonly mode: 'uploaded'; readonly assetId: string }
  | {
      readonly mode: 'model';
      readonly routeTarget: { readonly kind: 'scene'; readonly sceneKey: 'image.inpaint' };
      readonly operation: 'erase';
      readonly parameters: { readonly maskAssetId: string };
    }
  | {
      readonly mode: 'model';
      readonly routeTarget: ImageRouteTarget;
      readonly instruction: string;
      readonly operation?: 'outpaint' | 'smart_upscale';
      readonly parameters: SubjectImageParameters & { readonly geometry?: ImageGeometry };
    }
);
export function candidateEditParameters(
  input: Extract<CandidateEditInput, { mode: 'model' }>,
  imageAssetId: string,
): ImageRequestParameters {
  if (input.operation === 'erase')
    return {
      operation: 'edit',
      imageAssetId,
      maskAssetId: input.parameters.maskAssetId,
      maskMode: 'erase',
      prompt: ERASE_EDIT_INSTRUCTION,
    };
  return {
    ...input.parameters,
    ...(input.operation === 'smart_upscale' || input.operation === 'outpaint'
      ? {}
      : { operation: 'edit' }),
    prompt: input.instruction,
    imageAssetId,
  };
}

/** Retain the replay identity written by the original explicit-model edit entry points. */
export function candidateEditReplayInput(input: CandidateEditInput) {
  if (input.mode !== 'model' || input.routeTarget.kind !== 'model') return input;
  const { routeTarget, ...request } = input;
  return { ...request, modelRef: routeTarget.modelRef };
}
export interface SubjectImageTarget {
  readonly generationMode?: GenerationMode;
  readonly subjectId: string;
  readonly revision: number;
  readonly projectRevision: number;
  readonly requestId: string;
  readonly parameters: ImageRequestParameters;
  readonly history: ImageBusinessHistory;
}
export interface SubjectImageResult {
  readonly subjectId: string;
  readonly jobId: string | null;
  readonly status: 'pending' | 'processing' | 'succeeded' | 'failed' | 'unknown' | 'conflicted';
  readonly candidateIds: readonly string[];
  readonly errorCode: string | null;
  readonly errorMessage?: string | null;
}
export type SubjectImageTaskRow = Omit<TaskRow, 'action' | 'input' | 'output' | 'modelRef'> &
  DramaImageTaskRoute & {
    readonly action: 'subject_image' | 'subject_edit';
    readonly input: readonly SubjectImageTarget[];
    readonly output: readonly SubjectImageResult[] | null;
  };
export type AnyDramaTask = TaskRow | SubjectTaskRow | SubjectImageTaskRow;
export type MaterialCheck = (ownerId: string, materialId: string) => Promise<void>;

export interface SubjectWithPrimaryAsset extends SubjectRow {
  readonly primaryAssetId: string | null;
}

/** Explicit projection is the only public subject shape; private compiler fields stay server-side. */
export function subjectView(row: SubjectWithPrimaryAsset) {
  return {
    id: row.id,
    projectId: row.projectId,
    kind: row.kind,
    name: row.name,
    description: row.description,
    attributes: row.attributes,
    displayPrompt: row.displayPrompt,
    generationMode: row.generationMode,
    voiceRef: row.voiceRef,
    materialId: row.materialId,
    revision: row.revision,
    primaryCandidateId: row.primaryCandidateId,
    primaryAssetId: row.primaryAssetId,
  };
}
