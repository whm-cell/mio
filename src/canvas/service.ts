import { sha256Utf8 } from '@mio/foundation/hash';
import { HTTP_STATUS } from '@mio/foundation/http-status';
import type { AssetObjectStore } from '../assets/contracts.ts';
import { canonicalMedia } from '../compute/media/model.ts';
import { CanvasError } from './contracts.ts';
import type { AppendResult, CanvasPatch, PageInput, SelectResult } from './contracts.ts';
import { saveCanvasPositions } from './document-store.ts';
import type { ExecutionInput } from './execution-contracts.ts';
import {
  createExecution,
  listExecutions,
  readExecution,
  requestExecutionRecovery,
} from './execution-store.ts';
import { appendManualResult, readNodeResults, selectCurrentResult } from './results.ts';
import { ownedCanvas, requireActive } from './store.ts';
import type { CanvasStore } from './store.ts';
import type { ExecutionView } from './execution-store.ts';
import type { BrowserTransformProof } from './transform-image.ts';
import { verifyBrowserTransform } from './transform-image.ts';

function fingerprint(input: unknown): string {
  return sha256Utf8(canonicalMedia(input));
}

export function createCanvasService(
  store: CanvasStore,
  imageAvailable: () => boolean = () => false,
  wakeExecutions: () => void = () => {},
  objects?: AssetObjectStore,
) {
  return {
    createProject(owner: string, requestId: string, name: string) {
      return store.write(owner, 'POST projects', requestId, fingerprint(name), (client) =>
        store.createProject(client, owner, name),
      );
    },
    projects: (owner: string, query: PageInput, search: string | null) =>
      store.projects(owner, query, search),
    project: (owner: string, projectId: string) => store.project(owner, projectId),
    renameProject(owner: string, projectId: string, requestId: string, name: string) {
      return store.write(
        owner,
        'PATCH project:' + projectId,
        requestId,
        fingerprint(name),
        (client) => store.renameProject(client, owner, projectId, name),
      );
    },
    archiveProject(owner: string, projectId: string, requestId: string) {
      return store.write(owner, 'DELETE project:' + projectId, requestId, '', (client) =>
        store.archiveProject(client, owner, projectId),
      );
    },
    createCanvas(owner: string, requestId: string, projectId: string, title: string) {
      return store.write(
        owner,
        'POST canvases',
        requestId,
        fingerprint({ projectId, title }),
        (client) => store.createCanvas(client, owner, projectId, title),
      );
    },
    canvases: (owner: string, projectId: string, query: PageInput) =>
      store.canvases(owner, projectId, query),
    canvas: (owner: string, canvasId: string) => store.canvas(owner, canvasId),
    patchCanvas(owner: string, canvasId: string, input: CanvasPatch) {
      const { requestId, baseRevision, title, parsed } = input;
      const inputHash = fingerprint({
        baseRevision,
        title: title ?? null,
        document: parsed?.document ?? null,
      });
      return store.write(
        owner,
        'PATCH canvas:' + canvasId,
        requestId,
        inputHash,
        async (client) => {
          const canvas = await ownedCanvas(client, owner, canvasId);
          requireActive(canvas);
          if (canvas.revision !== baseRevision)
            throw new CanvasError(HTTP_STATUS.CONFLICT, 'REVISION_CONFLICT');
          if (parsed)
            await saveCanvasPositions(client, owner, canvasId, parsed, store.materialsInstalled);
          return store.saveCanvas(client, owner, canvas, title, parsed?.document);
        },
      );
    },
    archiveCanvas(owner: string, canvasId: string, requestId: string) {
      return store.write(owner, 'DELETE canvas:' + canvasId, requestId, '', (client) =>
        store.archiveCanvas(client, owner, canvasId),
      );
    },
    results: (owner: string, canvasId: string, nodeId: string) =>
      readNodeResults(store.pool, owner, canvasId, nodeId),
    appendResult(owner: string, canvasId: string, nodeId: string, input: AppendResult) {
      return store.write(
        owner,
        'POST results:' + canvasId + ':' + nodeId,
        input.requestId,
        fingerprint(input),
        (client) =>
          appendManualResult(client, owner, canvasId, nodeId, input, store.materialsInstalled),
      );
    },
    async startExecution(owner: string, canvasId: string, input: ExecutionInput) {
      const scope = 'POST execution:' + canvasId;
      const hash = fingerprint(input);
      let transformProof: BrowserTransformProof | undefined;
      if (input.operation === 'image.transform') {
        const replay = await store.replay<ExecutionView>(
          store.pool,
          owner,
          scope,
          input.requestId,
          hash,
        );
        if (replay !== undefined) return replay;
        transformProof = await verifyBrowserTransform(store, owner, canvasId, input, objects);
      }
      const result = await store.write(owner, scope, input.requestId, hash, (client) =>
        createExecution(store, client, owner, canvasId, input, imageAvailable(), transformProof),
      );
      wakeExecutions();
      return result;
    },
    executions: (owner: string, canvasId: string, query: PageInput) =>
      listExecutions(store, owner, canvasId, query),
    execution: (owner: string, canvasId: string, id: string) =>
      readExecution(store, owner, canvasId, id),
    async recoverExecution(owner: string, canvasId: string, id: string, requestId: string) {
      const result = await store.write(
        owner,
        'POST execution recover:' + canvasId + ':' + id,
        requestId,
        '',
        (client) => requestExecutionRecovery(client, owner, canvasId, id, imageAvailable()),
      );
      wakeExecutions();
      return result;
    },
    selectResult(owner: string, canvasId: string, nodeId: string, input: SelectResult) {
      return store.write(
        owner,
        'PUT result:' + canvasId + ':' + nodeId,
        input.requestId,
        fingerprint(input),
        (client) => selectCurrentResult(client, owner, canvasId, nodeId, input),
      );
    },
  };
}

export type CanvasService = ReturnType<typeof createCanvasService>;
