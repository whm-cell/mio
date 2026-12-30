import type { ChatRuntimeSnapshot, ModelObservation } from '../providers/contracts.ts';
import type { ImageRouteTarget } from '../generations/image/execution.ts';
import type { EpisodeRow, WorkspaceRow } from './contracts.ts';

export const MAX_DRAMA_EPISODES = 200;
export const MAX_SCRIPT_BATCH_EPISODES = 8;
export const MAX_SCRIPT_PART_CODE_POINTS = 15_000;
export const MAX_DRAMA_EPISODE_NUMBER = 100_000;

export const MAX_STRUCTURE_BYTES = 8 * 1024 * 1024;
export const MAX_SCRIPT_DESIGN_BYTES = 16 * 1024;
export const MAX_EPISODE_TEXT_BYTES = 256 * 1024;
export const MAX_STRUCTURE_SUBJECT_NAME_BYTES = 300;
export const MAX_STRUCTURE_SUBJECT_DESCRIPTION_BYTES = 16 * 1024;

export interface ScriptDesign {
  readonly storySynopsis: string;
  readonly storyBackground: string;
  readonly worldSetting: string;
  readonly coreConflict: string;
}

export const emptyScriptDesign: ScriptDesign = {
  storySynopsis: '',
  storyBackground: '',
  worldSetting: '',
  coreConflict: '',
};

export interface StructureItem {
  readonly itemId: string;
  readonly title: string;
  readonly keyPlotPoints: readonly string[];
  readonly characters: readonly string[];
  readonly scenes: readonly string[];
  readonly props: readonly string[];
  readonly cliffhanger: string;
  readonly summary: string;
  readonly text: string;
}
export const emptyEpisodeDetails = {
  keyPlotPoints: [],
  characters: [],
  scenes: [],
  props: [],
  cliffhanger: '',
} as const;

export interface StructureSubject {
  readonly kind: 'character' | 'scene' | 'prop';
  readonly name: string;
  readonly displayRole: string;
  readonly description: string;
}
export interface ScriptBlueprint {
  readonly scriptDesign: ScriptDesign;
  readonly subjects: readonly StructureSubject[];
}

export interface ScriptStructure extends ScriptBlueprint {
  readonly schema: 'mio.drama.structure.v1';
  readonly items: readonly StructureItem[];
}
export function structureFitsBudget(value: ScriptStructure): boolean {
  return (
    value.items.length >= 1 &&
    value.items.length <= MAX_DRAMA_EPISODES &&
    Object.values(value.scriptDesign).every(
      (field) => Buffer.byteLength(field) <= MAX_SCRIPT_DESIGN_BYTES,
    ) &&
    value.items.every(
      (item) =>
        Buffer.byteLength(item.text) <= MAX_EPISODE_TEXT_BYTES &&
        Array.from(item.summary).length <= 3000,
    ) &&
    Buffer.byteLength(JSON.stringify(value)) <= MAX_STRUCTURE_BYTES
  );
}

export interface StructureRow {
  readonly revision: number;
  readonly data: ScriptStructure | null;
  readonly publishedRevision: number | null;
  readonly publishedData: ScriptStructure | null;
}
export interface RevisionInput {
  readonly requestId: string;
  readonly baseRevision: number;
}
export interface ScriptDialogueSettings {
  readonly episodeCount: number | null;
  readonly episodeDurationSeconds: number | null;
}
export type ScriptWorkspaceRow = WorkspaceRow & {
  readonly dialogueSettings: ScriptDialogueSettings;
};

export interface TaskInput extends RevisionInput {
  readonly modelRef: string;
  readonly episodeCount?: number | null;
  readonly episodeDurationSeconds?: number | null;
  readonly instruction?: string;
}
type StructureSubjectChanges = Readonly<Partial<Omit<StructureSubject, 'kind'>>>;
export type BlueprintOperation =
  | { readonly op: 'updateDesign'; readonly changes: Readonly<Partial<ScriptDesign>> }
  | { readonly op: 'addSubject'; readonly subject: StructureSubject }
  | {
      readonly op: 'updateSubject';
      readonly kind: StructureSubject['kind'];
      readonly name: string;
      readonly changes: StructureSubjectChanges;
    }
  | {
      readonly op: 'removeSubject';
      readonly kind: StructureSubject['kind'];
      readonly name: string;
    };
export type StructureOperation =
  | BlueprintOperation
  | { readonly op: 'add'; readonly item: StructureItem; readonly index: number }
  | {
      readonly op: 'update';
      readonly itemId: string;
      readonly changes: Readonly<Partial<Omit<StructureItem, 'itemId'>>>;
    }
  | { readonly op: 'remove'; readonly itemId: string }
  | { readonly op: 'reorder'; readonly itemIds: readonly string[] };
export interface StructurePatch extends RevisionInput {
  readonly operations: readonly StructureOperation[];
}
export interface PublishInput extends RevisionInput {
  readonly impactPolicy: 'preserve_downstream' | 'archive_removed';
}
export type AdoptionMode = 'auto' | 'replace';
export interface AdoptionInput extends RevisionInput {
  readonly conversationId: string;
  readonly turnRequestId: string;
  readonly mode?: AdoptionMode;
}
export interface RestoreInput extends RevisionInput {
  readonly revisionId: string;
}
export type TaskAction =
  'script_confirm' | 'script_resplit' | 'episode_regenerate' | 'script_blueprint_refresh';
export interface ScriptPromptSource {
  readonly text: string;
  readonly project: string;
}

type EpisodeIdentity = Pick<StructureItem, 'title' | 'itemId'>;
export interface ScriptSplitPlan extends ScriptPromptSource {
  readonly instruction: string;
  readonly episodeCount: number | null;
  readonly episodeDurationSeconds: number | null;
  readonly previousItems: readonly EpisodeIdentity[];
  readonly sourcePartEnds?: readonly number[];
}

export interface ScriptResplitPlan extends ScriptSplitPlan {
  readonly blueprint: ScriptBlueprint;
}

interface ScriptBlueprintRefreshPlan extends ScriptPromptSource {
  readonly structure: ScriptStructure;
  readonly instruction: string;
  readonly sourcePartEnds?: readonly number[];
}
export interface EpisodeRegeneratePlan {
  readonly project: string;
  readonly structure: ScriptStructure;
  readonly itemIndex: number;
  readonly instruction: string;
}
export const SCRIPT_EPISODES_INCOMPLETE = 'SCRIPT_DAG_EPISODES_INCOMPLETE';
export type ScriptEpisodeState = 'running' | 'succeeded' | 'failed' | 'unknown';
export interface ScriptEpisodeProgress {
  readonly blueprint: ScriptBlueprint;
  readonly outlines: readonly (Omit<StructureItem, 'itemId' | 'text'> & {
    readonly episodeNumber: number;
  })[];
  readonly states: Readonly<Record<string, ScriptEpisodeState>>;
  readonly drafts: Readonly<Record<string, Omit<StructureItem, 'itemId'> | null>>;
  readonly recoveryUsed: boolean;
}
export interface ScriptProgressView {
  readonly completedEpisodeNumbers: readonly number[];
  readonly failedEpisodeNumbers: readonly number[];
  readonly unknownEpisodeNumbers: readonly number[];
  readonly canRecover: boolean;
}
export type FrozenChat = Omit<ChatRuntimeSnapshot, 'apiKey'>;
export type DramaImageTaskRoute =
  | { readonly modelRef: string; readonly sceneKey: null }
  | { readonly modelRef: null; readonly sceneKey: string };

export function dramaImageTaskRoute(
  input: { readonly routeTarget: ImageRouteTarget } | { readonly modelRef: string },
): DramaImageTaskRoute {
  if ('modelRef' in input) return { modelRef: input.modelRef, sceneKey: null };
  return input.routeTarget.kind === 'model'
    ? { modelRef: input.routeTarget.modelRef, sceneKey: null }
    : { modelRef: null, sceneKey: input.routeTarget.sceneKey };
}

interface ScriptTaskRow {
  readonly id: string;
  readonly ownerId: string;
  readonly projectId: string;
  readonly requestId: string;
  readonly baseRevision: number;
  readonly itemId: string | null;
  readonly state: 'pending' | 'running' | 'succeeded' | 'failed' | 'conflicted' | 'unknown';
  readonly modelRef: string;
  readonly templateVersion: string;
  readonly snapshot: FrozenChat;
  readonly output: ScriptStructure | null;
  readonly observations: readonly ModelObservation[];
  readonly scriptCheckpoint?: ScriptEpisodeProgress | null;
  readonly errorCode: string | null;
  readonly errorMessage: string | null;
  readonly settledRevision: number | null;
}
export type ScriptTaskPlan =
  | {
      readonly action: 'script_confirm';
      readonly input: ScriptSplitPlan & { readonly episodeBatchEnds?: readonly number[] };
    }
  | { readonly action: 'script_resplit'; readonly input: ScriptResplitPlan }
  | { readonly action: 'episode_regenerate'; readonly input: EpisodeRegeneratePlan }
  | { readonly action: 'script_blueprint_refresh'; readonly input: ScriptBlueprintRefreshPlan };
export type TaskRow = ScriptTaskRow & ScriptTaskPlan;
export type EpisodeScriptGenerationInput = RevisionInput &
  Pick<TaskInput, 'modelRef' | 'episodeDurationSeconds' | 'instruction'>;
export interface EpisodeScriptGenerationPlan {
  readonly project: string;
  readonly projectRevision: number;
  readonly episode: Pick<EpisodeRow, 'episodeNumber' | 'title' | 'summary'>;
  readonly instruction: string;
}
export interface EpisodeScriptTaskRow extends Omit<
  ScriptTaskRow,
  'output' | 'itemId' | 'scriptCheckpoint'
> {
  readonly action: 'episode_script_generate';
  readonly itemId: string;
  readonly input: EpisodeScriptGenerationPlan;
  readonly output: { readonly episodeId: string; readonly text: string } | null;
}

export interface ScriptRevision {
  readonly id: string;
  readonly revision: number;
  readonly source:
    | 'manual'
    | 'upload'
    | 'xlsx_import'
    | 'dialogue'
    | 'confirm'
    | 'publish'
    | 'episode_snapshot'
    | 'migration';
  readonly text: string;
  readonly stage: WorkspaceRow['stage'];
  readonly structure: ScriptStructure | null;
  readonly restoredFrom: string | null;
  readonly createdAt: string;
}
