import { HTTP_STATUS } from '@mio/foundation/http-status';
import { inspectBrowserPng } from '../assets/browser-image.ts';
import type { BrowserTransformProof } from '../assets/browser-image.ts';
import type { AssetObjectStore } from '../assets/contracts.ts';
import { CanvasError, invalidBody } from './contracts.ts';
import type { ExecutionInput } from './execution-contracts.ts';
import { authorizeCanvasMedia } from './media-bindings.ts';
import { ownedCanvas, ownedNode, requireActive } from './store.ts';
import type { CanvasStore } from './store.ts';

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
  const proof = await inspectBrowserPng(objects, object);
  if (!proof) invalidBody();
  return proof;
}
