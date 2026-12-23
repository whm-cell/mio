import { HttpError } from '@mio/foundation/errors';

export class DramaError extends HttpError {}
export type AspectRatio = '16:9' | '9:16' | '1:1';
export type CreationMode = 'dialogue' | 'narration';
export type EpisodeStatus =
  'draft' | 'scripted' | 'extracted' | 'storyboarded' | 'editing' | 'edited';
export interface ProjectFields {
  readonly name: string;
  readonly description: string;
  readonly coverAssetId: string | null;
  readonly narratorVoiceRef: string | null;
  readonly aspectRatio: AspectRatio;
  readonly creationMode: CreationMode;
  readonly visualStyle: string;
  readonly language: string;
  readonly notes: string;
}
export interface ProjectCreate extends ProjectFields {
  readonly requestId: string;
}
export type ProjectPatch = Readonly<Partial<ProjectFields>> & { readonly baseRevision: number };
export interface CopyInput {
  readonly requestId: string;
  readonly baseRevision: number;
  readonly name?: string;
}
export interface EpisodeFields {
  readonly episodeNumber: number;
  readonly title: string;
  readonly summary: string;
}
export interface EpisodeCreate extends EpisodeFields {
  readonly requestId: string;
}
export type EpisodePatch = Readonly<Partial<EpisodeFields>> & {
  readonly baseRevision: number;
  readonly status?: EpisodeStatus;
};
export interface ScriptInput {
  readonly requestId: string;
  readonly baseRevision: number;
  readonly text: string;
}
export interface StyleFields {
  readonly name: string;
  readonly profile: string;
}
export interface StyleCreate extends StyleFields {
  readonly requestId: string;
}
export type StylePatch = Readonly<Partial<StyleFields>> & { readonly baseRevision: number };
export interface ProjectQuery {
  readonly q: string;
  readonly status: 'active' | 'archived';
  readonly limit: number;
  readonly cursor: {
    readonly ownerId: string;
    readonly q: string;
    readonly status: string;
    readonly id: string;
  } | null;
}
export interface OverviewMediaQuery {
  readonly section: 'storyboards' | 'audio' | 'exports';
  readonly episodeId: string | null;
  readonly limit: number;
  readonly afterId: string | null;
}
export interface ProjectRow extends ProjectFields {
  readonly id: string;
  readonly ownerId: string;
  readonly revision: number;
  readonly status: 'active' | 'archived';
  readonly createdAt: string;
  readonly updatedAt: string;
}
export interface EpisodeRow extends EpisodeFields {
  readonly id: string;
  readonly projectId: string;
  readonly status: EpisodeStatus;
  readonly text: string;
  readonly itemId: string | null;
  readonly revision: number;
}
export interface WorkspaceRow {
  readonly stage: 'draft' | 'dialogue' | 'structured' | 'published';
  readonly text: string;
  readonly revision: number;
  readonly conversationId: string | null;
}
export interface StyleRow extends StyleFields {
  readonly id: string;
  readonly revision: number;
}
export interface CopySnapshot {
  readonly project: ProjectRow;
  readonly workspace: WorkspaceRow;
  readonly episodes: readonly EpisodeRow[];
  readonly references: readonly { readonly positionId: string; readonly assetId: string }[];
}
export interface OperationRow {
  readonly id: string;
  readonly projectId: string;
  readonly state: 'pending' | 'succeeded' | 'failed';
  readonly errorCode: string | null;
}
export type VoiceCheck = (
  ownerId: string,
  voiceRef: string,
  use?: 'retain-official',
) => Promise<void>;
