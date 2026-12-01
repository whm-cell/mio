import type { LegacyFrozenDraft } from './extract-drama.ts';
import type { CanvasDocument, NodeKind, UsedInput } from '../../../src/canvas/contracts.ts';
import type { CompositionFields } from '../../../src/drama/composition-contracts.ts';
import type { EpisodeRow, ProjectRow, WorkspaceRow } from '../../../src/drama/contracts.ts';
import type { ScriptRevision, StructureRow } from '../../../src/drama/script-contracts.ts';
import type {
  ShotAudioClipRow,
  ShotCandidateRow,
  ShotRow,
  StoryboardSetRow,
} from '../../../src/drama/storyboard-contracts.ts';

export interface SourceIdentity {
  readonly sourceId: string;
  readonly sourceDigest: string;
}

export interface MigrationIdentity extends SourceIdentity {
  readonly id: string;
}

export interface LegacyCipher {
  readonly format: 'aes-256-gcm.v1';
  readonly nonce: string;
  readonly ciphertext: string;
  readonly authTag: string;
  /** Original AES-GCM authenticated bytes in canonical Base64. Omission means empty AAD. */
  readonly aad?: string;
}

export interface LegacyFile {
  readonly relativePath: string;
  readonly sizeBytes: number;
  readonly sha256: string;
  readonly md5: string;
}

export interface MigrationAsset extends MigrationIdentity, LegacyFile {
  readonly ownerId: string;
  readonly filename: string;
  readonly contentType: string;
  readonly createdAt: string;
  readonly aliases: readonly SourceIdentity[];
}
export interface MigrationUser extends MigrationIdentity {
  readonly name: string;
  readonly email: string;
  readonly phoneNumber: string | null;
  readonly phoneNumberVerified: boolean;
  readonly wechat: {
    readonly id: string;
    readonly appId: string;
    readonly openid: string;
    readonly accountId: string;
  } | null;
  readonly displayId: string | null;
  readonly disabled: boolean;
  readonly disabledAt: string | null;
  readonly avatarAssetId: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}
export interface MigrationProvider extends MigrationIdentity {
  readonly ownerId: string;
  readonly enabled: boolean;
  readonly defaultImageWatermark: boolean;
  readonly defaultVideoWatermark: boolean;
  readonly cipher: LegacyCipher;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly lastTestedAt: string | null;
}
export interface MigrationStyle extends MigrationIdentity {
  readonly ownerId: string;
  readonly name: string;
  readonly profile: string;
  readonly revision: number;
}
export interface MigrationScriptSource extends MigrationIdentity {
  readonly assetId: string;
  readonly kind: 'upload' | 'xlsx_import';
  readonly episodeId: string | null;
  readonly summary: Readonly<Record<string, unknown>>;
  readonly createdAt: string;
}
export interface MigrationSubject extends MigrationIdentity {
  readonly kind: 'character' | 'scene' | 'prop';
  readonly name: string;
  readonly description: string;
  readonly attributes: Readonly<Record<string, string>>;
  readonly displayPrompt: string;
  readonly artStyle: string;
  readonly constraintText: string;
  readonly generationMode: 'single' | 'three_view';
  readonly voiceRef: string | null;
  readonly materialId: string | null;
  readonly primaryCandidateId: string | null;
  readonly revision: number;
  readonly episodeIds: readonly string[];
  readonly candidates: readonly (MigrationIdentity &
    Omit<ShotCandidateRow, 'shotId' | 'mediaType'> & { readonly createdAt: string })[];
  readonly references: readonly {
    readonly assetId: string;
    readonly position: number;
    readonly isPrimary: boolean;
  }[];
}
export interface MigrationShot
  extends
    MigrationIdentity,
    Omit<ShotRow, 'projectId' | 'framing' | 'cameraMotion' | 'angle' | 'composition'> {
  // Older creative labels are text in the database and remain readable verbatim.
  readonly framing: string;
  readonly cameraMotion: string;
  readonly angle: string;
  readonly composition: string;
  readonly candidates: readonly (MigrationIdentity &
    ShotCandidateRow & {
      readonly createdAt: string;
    })[];
  readonly audioClips: readonly (MigrationIdentity & ShotAudioClipRow)[];
}
export interface MigrationComposition extends MigrationIdentity {
  readonly episodeId: string;
  readonly revision: number;
  readonly draft: CompositionFields;
  readonly createdAt: string;
  readonly updatedAt: string;
}
export type MigrationRenderSnapshot = {
  readonly schema: 'mio.legacy.render-snapshot.v1';
} & (
  | { readonly availability: 'unknown' }
  | (LegacyFrozenDraft & {
      readonly availability: 'available';
      readonly inputArchiveId: string | null;
      readonly inputs: readonly {
        readonly sourceLinkId: string;
        readonly archivedAssetId: string | null;
      }[];
    })
);

export interface MigrationRender extends MigrationIdentity {
  readonly episodeId: string;
  readonly compositionId: string;
  readonly baseRevision: number;
  readonly version: number;
  readonly requestId: string;
  readonly nativeRequestId: string;
  readonly snapshot: MigrationRenderSnapshot;
  readonly assetId: string | null;
  readonly state: 'succeeded';
  readonly errorCode: 'RENDER_ORIGINAL_UNAVAILABLE' | null;
  readonly createdAt: string;
  readonly completedAt: string | null;
}
export interface MigrationDrama extends MigrationIdentity, ProjectRow {
  readonly workspace: WorkspaceRow;
  readonly structure: StructureRow | null;
  readonly scriptRevisions: readonly (MigrationIdentity & ScriptRevision)[];
  readonly scriptSources: readonly MigrationScriptSource[];
  readonly episodes: readonly (MigrationIdentity & EpisodeRow)[];
  readonly subjects: readonly MigrationSubject[];
  readonly storyboardSets: readonly (MigrationIdentity &
    Omit<StoryboardSetRow, 'sourceId'> & { readonly scriptSourceId: string | null })[];
  readonly shots: readonly MigrationShot[];
  readonly compositions: readonly MigrationComposition[];
  readonly renders: readonly MigrationRender[];
}
export interface MigrationMaterialGroup extends MigrationIdentity {
  readonly ownerId: string;
  readonly providerConfigId: string;
  readonly upstreamGroupId: string;
  readonly groupType: 'aigc' | 'real';
  readonly name: string;
  readonly authStatus: 'not_applicable' | 'verified';
  readonly createdAt: string;
  readonly updatedAt: string;
}
interface MaterialFields extends MigrationIdentity {
  readonly ownerId: string;
  readonly groupId: string;
  readonly sourceAssetId: string | null;
  readonly upstreamAssetId: string;
  readonly name: string;
  readonly state: 'active' | 'failed';
  readonly upstreamStatus: 'Active' | 'Failed';
  readonly rawSnapshot: Readonly<Record<string, unknown>>;
  readonly createdAt: string;
  readonly updatedAt: string;
}
export interface MigrationMaterial extends MaterialFields {
  readonly assetType: 'image';
}
export interface ArchivedMaterial extends MaterialFields {
  readonly assetType: 'video';
  readonly upstreamGroupId: string;
  readonly providerConfigId: string;
}
export interface MigrationCanvasProject extends MigrationIdentity {
  readonly ownerId: string;
  readonly name: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly archivedAt: string | null;
}
export interface MigrationCanvasResult extends MigrationIdentity {
  readonly outputIndex: number;
  readonly assetId: string | null;
  readonly materialId: string | null;
  readonly text: string | null;
  readonly transcript: string | null;
  readonly historyId: string | null;
}
export interface MigrationCanvas extends MigrationIdentity {
  readonly ownerId: string;
  readonly projectId: string;
  readonly title: string;
  readonly document: CanvasDocument;
  readonly revision: number;
  readonly sortOrder: number | null;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly archivedAt: string | null;
  readonly nodes: readonly {
    readonly nodeId: string;
    readonly nodeType: NodeKind;
    readonly outputVersion: number;
    readonly currentResultId: string | null;
  }[];
  readonly inputs: readonly {
    readonly nodeId: string;
    readonly positionId: string;
    readonly positionOrder: number;
    readonly assetId: string | null;
    readonly materialId: string | null;
  }[];
  readonly batches: readonly (MigrationIdentity & {
    readonly nodeId: string;
    readonly createdAt: string;
    readonly usedInputs: readonly UsedInput[];
    readonly outputs: readonly MigrationCanvasResult[];
  })[];
}
export const migrationMediaTypes = ['image', 'video', 'audio'] as const;
export type MigrationMediaType = (typeof migrationMediaTypes)[number];

export type MigrationHistory = MigrationIdentity & {
  readonly ownerId: string;
  readonly producerKind: string;
  readonly businessTaskId: string;
  readonly outputIndex: number;
  readonly mediaType: MigrationMediaType;
  readonly completedAt: string | null;
  readonly displayPrompt: string | null;
  readonly transcript: string | null;
  readonly displayName: string;
  readonly sourceSnapshot: Readonly<Record<string, unknown>>;
  readonly sourceDeleted: boolean;
  readonly projectId: string | null;
  readonly contextType: string | null;
  readonly contextId: string | null;
  readonly width: number | null;
  readonly height: number | null;
  readonly durationSeconds: number | null;
} & (
    | {
        readonly state: 'active';
        readonly assetId: string;
        readonly inputAssetIds: readonly string[];
      }
    | { readonly state: 'purged'; readonly assetId: null }
  );

export interface MigrationReference {
  readonly ownerId: string;
  readonly context: { readonly type: 'canvas' | 'drama_project'; readonly id: string };
  readonly positionId: string;
  readonly assetIds: readonly string[];
}
export interface MigrationArchive extends MigrationIdentity {
  readonly ownerId: string;
  readonly kind: string;
  readonly scopeId: string;
  readonly assetIds: readonly string[];
  readonly payload: Readonly<Record<string, unknown>>;
}
export interface MigrationIssue {
  readonly code: string;
  readonly sourceId: string;
  readonly sourceKind?: 'result' | 'asset' | 'businessLink';
  readonly field?: string;
}
export interface FileCount {
  readonly count: number;
  readonly bytes: number;
}
export interface MigrationReport {
  readonly sourceCounts: Readonly<Record<string, number>>;
  readonly placements: {
    readonly expected: number;
    readonly history: number;
    readonly tombstones: number;
    readonly projectUploads: number;
    readonly certifiedMaterials: number;
    readonly residual: number;
    readonly excludedResults: number;
  };
  readonly files: {
    readonly inventory: FileCount;
    readonly retained: FileCount;
    readonly orphan: FileCount & {
      readonly entries: readonly { readonly fileRef: string; readonly sizeBytes: number }[];
    };
    readonly missing: readonly { readonly fileRef: string; readonly sizeBytes: number }[];
    readonly unreferenced: FileCount & {
      readonly entries: readonly { readonly fileRef: string; readonly sizeBytes: number }[];
    };
    readonly drifted: FileCount;
    readonly retired: FileCount;
  };
  readonly projectUploadSourceIds: readonly string[];
  readonly residuals: readonly MigrationIssue[];
  readonly adjustments: readonly MigrationIssue[];
}
export interface MigrationPlan {
  readonly users: readonly MigrationUser[];
  readonly providers: readonly MigrationProvider[];
  readonly assets: readonly MigrationAsset[];
  readonly styles: readonly MigrationStyle[];
  readonly dramaProjects: readonly MigrationDrama[];
  readonly materialGroups: readonly MigrationMaterialGroup[];
  readonly materials: readonly MigrationMaterial[];
  readonly materialArchive: readonly ArchivedMaterial[];
  readonly canvasProjects: readonly MigrationCanvasProject[];
  readonly canvases: readonly MigrationCanvas[];
  readonly history: readonly MigrationHistory[];
  readonly references: readonly MigrationReference[];
  readonly archives: readonly MigrationArchive[];
  readonly sourceRecords: readonly (SourceIdentity & { readonly kind: string })[];
  readonly report: MigrationReport;
}

/** Frozen draft or video archive originals do not imply a live owner asset. */
export function requiredNativeAssetIds(plan: MigrationPlan): ReadonlySet<string> {
  return new Set([
    ...plan.references.flatMap(({ assetIds }) => assetIds),
    ...plan.history.flatMap((row) =>
      row.state === 'active' ? [row.assetId, ...row.inputAssetIds] : [],
    ),
    ...plan.materials.flatMap(({ sourceAssetId }) =>
      sourceAssetId === null ? [] : [sourceAssetId],
    ),
    ...plan.users.flatMap(({ avatarAssetId }) => (avatarAssetId === null ? [] : [avatarAssetId])),
  ]);
}
