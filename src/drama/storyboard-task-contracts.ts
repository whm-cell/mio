import type { PoolClient } from 'pg';
import type { EpisodeRow, ProjectRow } from './contracts.ts';
import type { DramaDatabase } from './database.ts';
import type { WorkbookRowLocation, WorkbookShot } from './imports/index.ts';
import type { TaskRow } from './script-contracts.ts';
import type { ShotFields, ShotRow } from './storyboard-contracts.ts';
import type { SubjectRow } from './subject-contracts.ts';

export const STORYBOARD_REWORK_SUBJECT_REFERENCE_LOST = 'STORYBOARD_REWORK_SUBJECT_REFERENCE_LOST';
export const STORYBOARD_REWORK_FIELD_SCOPE_VIOLATION = 'STORYBOARD_REWORK_FIELD_SCOPE_VIOLATION';
export type StoryboardTaskAction = 'storyboard_generate' | 'storyboard_rework';

export interface StoryboardTotals {
  readonly count: number;
  readonly durationSeconds: number;
}

export interface GenerateStoryboardInput {
  readonly requestId: string;
  readonly modelRef: string;
  readonly baseSetRevision?: number;
  readonly instruction?: string;
  readonly source?: 'workbook';
}

export interface ReworkStoryboardInput {
  readonly requestId: string;
  readonly modelRef: string;
  readonly baseSetRevision: number;
  readonly mode: 'analyze' | 'execute';
  readonly instruction: string;
  readonly targetShotIds?: readonly string[];
  readonly analysisTaskId?: string;
}

export type StoryboardTaskNewShot = Omit<ShotFields, 'creationForm'>;
export type StoryboardTaskContent = Omit<StoryboardTaskNewShot, 'shotNumber' | 'subjectIds'>;
export type StoryboardAllowedFields = Readonly<
  Record<string, readonly (keyof StoryboardTaskContent)[]>
>;
export type StoryboardTaskShot = StoryboardTaskNewShot & { readonly id: string };
export interface StoryboardTaskChange {
  readonly shotId: string;
  readonly changes: Readonly<Partial<Omit<StoryboardTaskNewShot, 'shotNumber'>>>;
  readonly sourceRow?: WorkbookRowLocation;
}

interface StoryboardVersion {
  readonly id: string;
  readonly version: number;
  readonly revision: number;
}

interface StoryboardTaskCurrent {
  readonly id: string;
  readonly revision: number;
  readonly sourceId: string | null;
  readonly shots: readonly ShotRow[];
}

export interface StoryboardTaskSnapshot {
  readonly episode: EpisodeRow;
  readonly project: ProjectRow;
  readonly current: StoryboardTaskCurrent | null;
}

export interface StoryboardTaskPersistence {
  readonly db: DramaDatabase;
  taskSnapshot(
    client: PoolClient,
    ownerId: string,
    episodeId: string,
    options?: { readonly readOnly?: boolean; readonly includeShots?: boolean },
  ): Promise<StoryboardTaskSnapshot | null>;
  generationParameters(
    client: PoolClient,
    setId: string,
  ): Promise<readonly ExistingShotParameters[]>;
  createVersion(
    client: PoolClient,
    ownerId: string,
    episode: EpisodeRow,
    current: Pick<StoryboardTaskCurrent, 'id' | 'revision'> | null,
    shots: readonly StoryboardTaskNewShot[],
  ): Promise<StoryboardVersion>;
  applyTaskChanges(
    client: PoolClient,
    ownerId: string,
    episode: EpisodeRow,
    current: StoryboardTaskCurrent,
    changes: readonly StoryboardTaskChange[],
  ): Promise<StoryboardVersion>;
}

export type StoryboardTaskSubject = Pick<SubjectRow, 'id' | 'kind' | 'name'> &
  Partial<
    Pick<SubjectRow, 'description' | 'attributes' | 'displayPrompt' | 'constraint' | 'revision'>
  > & { readonly inEpisode?: boolean; readonly aliases?: readonly string[] };
export type ExistingShotParameters = Pick<
  ShotFields,
  | 'shotNumber'
  | 'description'
  | 'framing'
  | 'cameraMotion'
  | 'angle'
  | 'composition'
  | 'durationSeconds'
>;
export interface StoryboardPromptContext {
  readonly context: string;
  readonly instruction: string;
  readonly subjects: readonly StoryboardTaskSubject[];
}
export interface StoryboardGeneratePromptInput extends StoryboardPromptContext {
  readonly text: string;
  readonly partial?: boolean;
  readonly existingShots?: readonly ExistingShotParameters[];
  readonly episodeTargetDurationSeconds?: number;
}
export interface StoryboardReworkPromptInput extends StoryboardPromptContext {
  readonly mode: ReworkStoryboardInput['mode'];
  readonly shots: readonly StoryboardTaskShot[];
  readonly partial: boolean;
  readonly outsideSelection?: StoryboardTotals;
  readonly allowedFields?: StoryboardAllowedFields;
}

export interface StoryboardTaskPlanBase extends StoryboardPromptContext {
  readonly projectRevision: number;
  readonly episodeRevision: number;
  readonly current: Pick<StoryboardVersion, 'id' | 'revision'> | null;
}
export interface StoryboardGeneratePlan
  extends
    StoryboardTaskPlanBase,
    Pick<StoryboardGeneratePromptInput, 'existingShots' | 'episodeTargetDurationSeconds'> {
  readonly chunks: readonly string[];
}
export interface StoryboardWorkbookRow {
  readonly shot: StoryboardTaskShot;
  readonly sourceRow: WorkbookRowLocation;
  readonly sourceFields: WorkbookShot['sourceFields'];
}
export interface StoryboardWorkbookPlan extends StoryboardTaskPlanBase {
  readonly workbookChunks: readonly (readonly StoryboardWorkbookRow[])[];
}
export interface StoryboardReworkPlan
  extends StoryboardTaskPlanBase, Pick<StoryboardReworkPromptInput, 'allowedFields'> {
  readonly mode: ReworkStoryboardInput['mode'];
  readonly shots: readonly StoryboardTaskShot[];
  /** End offsets of contiguous, non-empty chunks of shots. */
  readonly chunkEnds: readonly number[];
  readonly outsideSelection?: StoryboardTotals;
  readonly analysisTaskId?: string;
}

export interface StoryboardGenerationResult {
  readonly shots: readonly StoryboardTaskNewShot[];
  readonly totalDurationSeconds: number;
  readonly storyboardSet?: StoryboardVersion;
}
export interface StoryboardAnalysisResult {
  readonly mode: 'analyze';
  readonly targets: readonly {
    readonly shotId: string;
    readonly shotNumber: number;
    readonly fields: readonly (keyof StoryboardTaskContent)[];
  }[];
  readonly needsClarification: boolean;
  readonly clarification: string | null;
}
export interface StoryboardExecutionResult {
  readonly mode: 'execute';
  readonly changes: readonly StoryboardTaskChange[];
  readonly storyboardSet?: StoryboardVersion;
}
export type StoryboardReworkResult = StoryboardAnalysisResult | StoryboardExecutionResult;
export interface StoryboardWorkbookResult {
  readonly mode: 'workbook';
  readonly changes: readonly StoryboardTaskChange[];
  readonly fallbackRows: readonly (WorkbookRowLocation & { readonly reason: string })[];
  readonly storyboardSet?: StoryboardVersion;
}
export type StoryboardTaskOutput =
  StoryboardGenerationResult | StoryboardReworkResult | StoryboardWorkbookResult;
type StoredTaskBase = Omit<TaskRow, 'action' | 'input' | 'output' | 'itemId'> & {
  readonly itemId: string;
};
export type StoryboardTaskRow = StoredTaskBase &
  (
    | {
        readonly action: 'storyboard_generate';
        readonly input: StoryboardGeneratePlan | StoryboardWorkbookPlan;
        readonly output: StoryboardGenerationResult | StoryboardWorkbookResult | null;
      }
    | {
        readonly action: 'storyboard_rework';
        readonly input: StoryboardReworkPlan;
        readonly output: StoryboardReworkResult | null;
      }
  );
