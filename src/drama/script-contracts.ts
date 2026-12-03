import type { ChatRuntimeSnapshot, ModelObservation } from '../providers/contracts.ts';
import type { WorkspaceRow } from './contracts.ts';

export interface StructureItem {
  readonly itemId: string;
  readonly title: string;
  readonly summary: string;
  readonly text: string;
}
export interface StructureSubject {
  readonly kind: 'character' | 'scene' | 'prop';
  readonly name: string;
  readonly description: string;
}
export interface ScriptStructure {
  readonly schema: 'mio.drama.structure.v1';
  readonly worldbuilding: string;
  readonly scriptDesign: string;
  readonly subjects: readonly StructureSubject[];
  readonly items: readonly StructureItem[];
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
export interface TaskInput extends RevisionInput {
  readonly modelRef: string;
  readonly episodeCount?: number;
  readonly episodeDurationSeconds?: number;
  readonly instruction?: string;
}
export type StructureOperation =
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
export interface AdoptionInput extends RevisionInput {
  readonly conversationId: string;
  readonly turnRequestId: string;
}
export interface RestoreInput extends RevisionInput {
  readonly revisionId: string;
}
export type TaskAction = 'script_confirm' | 'script_resplit' | 'episode_regenerate';
export interface StructurePromptInput {
  readonly text: string;
  readonly context: string;
  readonly instruction: string;
  readonly episodeCount: number;
  readonly episodeDurationSeconds: number | null;
  readonly partial?: boolean;
  readonly slots: readonly { readonly id: string; readonly label: string }[];
}
export type FrozenChat = Omit<ChatRuntimeSnapshot, 'apiKey'>;
export interface TaskRow {
  readonly id: string;
  readonly ownerId: string;
  readonly projectId: string;
  readonly requestId: string;
  readonly baseRevision: number;
  readonly action: TaskAction;
  readonly itemId: string | null;
  readonly state: 'pending' | 'running' | 'succeeded' | 'failed' | 'conflicted' | 'unknown';
  readonly modelRef: string;
  readonly templateVersion: string;
  readonly snapshot: FrozenChat;
  readonly input: readonly StructurePromptInput[];
  readonly output: ScriptStructure | null;
  readonly observations: readonly ModelObservation[];
  readonly errorCode: string | null;
  readonly settledRevision: number | null;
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
