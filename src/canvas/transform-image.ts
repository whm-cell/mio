import { crc32 } from 'node:zlib';
import { HTTP_STATUS } from '@mio/foundation/http-status';
import { matchesImageSignature } from '../integrations/onelink/shared/index.ts';
import { waitForObjectHead } from '../assets/contracts.ts';
import type { AssetObjectStore } from '../assets/contracts.ts';
import { CanvasError, invalidBody } from './contracts.ts';
import type { ExecutionInput } from './execution-contracts.ts';
import { authorizeCanvasMedia } from './media-bindings.ts';
import { ownedCanvas, ownedNode, requireActive } from './store.ts';
import type { CanvasStore } from './store.ts';

export interface BrowserTransformProof {
  readonly rawKey: string;
  readonly size: number;
  readonly width: number;
  readonly height: number;
}

/** The confirmed private object is immutable; verify its PNG header before taking the write lock. */
export async function verifyBrowserTransform(
  store: CanvasStore,
  owner: string,
  canvasId: string,
  input: Extract<ExecutionInput, { operation: 'image.transform' }>,
  objects: AssetObjectStore | undefined,
): Promise<BrowserTransformProof> {
  const canvas = await ownedCanvas(store.pool, owner, canvasId);
  requireActive(canvas);
  if (canvas.revision !== input.baseRevision)
    throw new CanvasError(HTTP_STATUS.CONFLICT, 'REVISION_CONFLICT');
  const node = await ownedNode(store.pool, owner, canvasId, input.nodeId);
  if (node.output_version !== input.expectedOutputVersion)
    throw new CanvasError(HTTP_STATUS.CONFLICT, 'OUTPUT_VERSION_CONFLICT');
  if (node.node_type !== 'image') invalidBody();
  const [, selected] = await authorizeCanvasMedia(
    store.pool,
    owner,
    canvasId,
    [
      { selection: { assetId: input.parameters.sourceAssetId }, mediaType: 'image' },
      { selection: { assetId: input.parameters.assetId }, mediaType: 'image' },
    ],
    store.materialsInstalled,
  );
  if (selected!.bootstrapAssetId === null)
    throw new CanvasError(HTTP_STATUS.CONFLICT, 'UPLOAD_ORIGIN_REQUIRED');
  const object = selected!.uploadObject!;
  if (object.contentType !== 'image/png' || object.size < 46) invalidBody();
  if (!objects?.readPrefix)
    throw new CanvasError(HTTP_STATUS.SERVICE_UNAVAILABLE, 'CANVAS_STORAGE_UNAVAILABLE');
  const signal = AbortSignal.timeout(15_000);
  const head = await waitForObjectHead(() => objects.head(object.rawKey, signal), signal);
  if (head.size !== object.size || !head.etag)
    throw new CanvasError(HTTP_STATUS.CONFLICT, 'ASSET_SOURCE_CHANGED');
  const prefix = await waitForObjectHead(
    () => objects.readPrefix!(object.rawKey, head.etag, object.size, 33, signal),
    signal,
  );
  const header = Buffer.from(prefix.buffer, prefix.byteOffset, prefix.byteLength);
  if (
    header.length !== 33 ||
    !matchesImageSignature(header, 'image/png') ||
    header.readUInt32BE(8) !== 13 ||
    header.toString('ascii', 12, 16) !== 'IHDR' ||
    crc32(header.subarray(12, 29)) !== header.readUInt32BE(29)
  )
    invalidBody();
  const width = header.readUInt32BE(16);
  const height = header.readUInt32BE(20);
  if (width < 1 || height < 1 || width > 2147483647 || height > 2147483647) invalidBody();
  return { rawKey: object.rawKey, size: object.size, width, height };
}
