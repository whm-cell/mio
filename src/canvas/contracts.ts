import { HttpError } from '@mio/foundation/errors';
import { HTTP_STATUS } from '@mio/foundation/http-status';
import type { MediaType } from '../asset-library/contracts.ts';

export type NodeKind = 'text' | 'clip' | MediaType;

export type ClipTransform =
  | { readonly mode: 'legacy_contain' | 'cover' }
  | {
      readonly mode: 'manual';
      readonly center_x: number;
      readonly center_y: number;
      readonly width: number;
      readonly height: number;
    };

export interface ClipSubtitleStyle {
  readonly fontFamily?: string;
  readonly fontSize?: number;
  readonly color?: string;
  readonly outlineColor?: string;
  readonly background?: string;
  readonly textOpacity?: number;
  readonly outlineOpacity?: number;
  readonly backgroundOpacity?: number;
  readonly outlineOn?: boolean;
  readonly backgroundOn?: boolean;
  readonly outline?: number;
  readonly x?: number;
  readonly y?: number;
  readonly align?: 'left' | 'center' | 'right';
}

export type ClipSegment = {
  readonly id: string;
  readonly track: string;
  readonly start: number;
  readonly duration: number;
  readonly hidden?: boolean;
  readonly muted?: boolean;
} & (
  | {
      readonly type: 'subtitle';
      readonly sourceId: string | null;
      readonly text: string;
      readonly style?: ClipSubtitleStyle;
    }
  | {
      readonly type: MediaType;
      readonly sourceId: string;
      readonly offset?: number;
      readonly speed?: number;
      readonly volume?: number;
      readonly hasAudio?: boolean;
      readonly useSourceEnd?: boolean;
      readonly visualTransform?: ClipTransform;
    }
);

export interface ClipProject {
  readonly sources: readonly { readonly sourceId: string; readonly key: string | null }[];
  readonly segments: readonly ClipSegment[];
  readonly trackSettings?: Readonly<
    Record<
      string,
      {
        readonly hidden?: boolean;
        readonly locked?: boolean;
        readonly volume?: number;
        readonly excludeGaps?: boolean;
        readonly isMain?: boolean;
      }
    >
  >;
  readonly mainTracks?: Readonly<Partial<Record<'V' | 'A' | 'S', string | null>>>;
  readonly resolution?: '720p' | '1080p' | '4k';
  readonly aspectRatio?: string;
}

export type CanvasProps = Readonly<Record<string, unknown>>;
interface RecordPosition {
  readonly id: string;
  readonly x: number;
  readonly y: number;
}
export type CanvasRecord = RecordPosition &
  (
    | { readonly type: 'canvasGroup'; readonly props: CanvasProps }
    | {
        readonly type: 'free-canvas-node';
        readonly props: CanvasProps & { readonly nodeType: NodeKind; readonly clip?: ClipProject };
      }
  );
export interface BusinessBinding {
  readonly id: string;
  readonly fromId: string;
  readonly toId: string;
  readonly role: 'prompt' | 'reference';
  readonly order: number;
  readonly enabled: boolean;
}
export interface CanvasDocument {
  readonly schemaVersion: 1;
  readonly engine: 'xyflow';
  readonly engineVersion: string;
  readonly records: readonly CanvasRecord[];
  readonly businessBindings: readonly BusinessBinding[];
  readonly viewport: { readonly x: number; readonly y: number; readonly zoom: number };
}

export type MediaSelection =
  | { readonly assetId: string; readonly materialId?: never }
  | { readonly materialId: string; readonly assetId?: never };
export type ResultValue = MediaSelection | { readonly text: string };
export interface InputPosition {
  readonly nodeId: string;
  readonly positionId: string;
  readonly selection: MediaSelection;
  readonly mediaType: MediaType | null;
}

export interface ParsedDocument {
  readonly document: CanvasDocument;
  readonly nodes: ReadonlyMap<string, NodeKind>;
  readonly inputs: readonly InputPosition[];
}
export interface CanvasPatch {
  readonly requestId: string;
  readonly baseRevision: number;
  readonly title?: string;
  readonly parsed?: ParsedDocument;
}
export interface PageInput {
  readonly scope: string;
  readonly limit: number;
  readonly after: string | null;
  readonly orderVersion?: number;
}
export interface UsedInput {
  readonly nodeId: string;
  readonly resultId: string;
  readonly outputVersion: number;
}
export interface NodeState {
  readonly nodeId: string;
  readonly currentResultId: string | null;
  readonly currentResult: CanvasResult | null;
  readonly outputVersion: number;
  readonly usedInputs: readonly UsedInput[];
}
export type CanvasResult = ResultValue & {
  readonly resultId: string;
  readonly index: number;
  readonly transcript?: string;
};
export interface ResultBatch {
  readonly batchId: string;
  readonly usedInputs: readonly UsedInput[];
  readonly outputs: readonly CanvasResult[];
  readonly createdAt: string;
}
export interface AppendResult {
  readonly requestId: string;
  readonly expectedOutputVersion: number;
  readonly value: ResultValue;
}
export interface SelectResult {
  readonly requestId: string;
  readonly expectedOutputVersion: number;
  readonly resultId: string;
}

export class CanvasError extends HttpError<
  | 'CANVAS_NOT_FOUND'
  | 'CANVAS_EDIT_LOST'
  | 'CANVAS_EDIT_OCCUPIED'
  | 'PROJECT_NOT_FOUND'
  | 'NODE_NOT_FOUND'
  | 'RESULT_NOT_FOUND'
  | 'MATERIAL_NOT_FOUND'
  | 'ASSET_NOT_FOUND'
  | 'REQUEST_CONFLICT'
  | 'REVISION_CONFLICT'
  | 'OUTPUT_VERSION_CONFLICT'
  | 'CANVAS_ORDER_VERSION_CONFLICT'
  | 'CANVAS_ORDER_MEMBERSHIP_CONFLICT'
  | 'IMPORT_ITEM_NOT_FOUND'
  | 'IMPORT_ITEM_NOT_ACTIVE'
  | 'OPERATION_NOT_FOUND'
  | 'SHARE_NOT_FOUND'
  | 'CANVAS_ARCHIVED'
  | 'PROJECT_ARCHIVED'
  | 'LAST_ACTIVE_CANVAS'
  | 'NODE_TYPE_CONFLICT'
  | 'BODY_INVALID'
  | 'QUERY_INVALID'
  | 'ACCOUNT_DELETED'
  | 'EXECUTION_NOT_FOUND'
  | 'EXECUTION_NOT_RECOVERABLE'
  | 'CANVAS_IMAGE_UNAVAILABLE'
  | 'CANVAS_VIDEO_UNAVAILABLE'
  | 'CANVAS_AUDIO_UNAVAILABLE'
  | 'CANVAS_MEDIA_UNAVAILABLE'
  | 'CANVAS_VIDEO_MATERIAL_UNSUPPORTED'
  | 'CANVAS_TEXT_UNAVAILABLE'
  | 'CANVAS_EXECUTION_SNAPSHOT_TOO_LARGE'
  | 'CANVAS_TEXT_BINDING_CHANGED'
  | 'CANVAS_TEXT_BUDGET_EXCEEDED'
  | 'EXECUTION_CANCEL_UNSUPPORTED'
  | 'CANVAS_IMAGE_REFERENCE_UNSUPPORTED'
  | 'CANVAS_GRANTED_MEDIA_READ_ONLY'
  | 'UPSTREAM_RESULT_REQUIRED'
  | 'UPSTREAM_RESULT_CHANGED'
  | 'UPLOAD_ORIGIN_REQUIRED'
  | 'ASSET_SOURCE_CHANGED'
  | 'CANVAS_STORAGE_UNAVAILABLE'
> {}

export function invalidBody(publicMessage?: string): never {
  throw new CanvasError(
    HTTP_STATUS.BAD_REQUEST,
    'BODY_INVALID',
    undefined,
    publicMessage ? { publicMessage } : undefined,
  );
}

/** A public clone grants private playback and saved positions. Native media inputs still need ownership. */
export function requireProcessableCanvasMedia(granted: boolean): void {
  if (granted) throw new CanvasError(HTTP_STATUS.CONFLICT, 'CANVAS_GRANTED_MEDIA_READ_ONLY');
}
