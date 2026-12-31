import { sha256Utf8 } from '@mio/foundation/hash';
import { HTTP_STATUS } from '@mio/foundation/http-status';
import { createId } from '@mio/foundation/identifiers';
import type { ChatRuntimeSnapshot } from '../providers/contracts.ts';
import { assertSceneRouteAvailable } from '../providers/service.ts';
import type { SceneRouteProvider } from '../providers/service.ts';
import type { AssetObjectStore, AssetPrincipal } from '../assets/contracts.ts';
import type { AssetLibraryService } from '../asset-library/service.ts';
import type { HistoryQuery } from '../asset-library/contracts.ts';
import { canonicalMedia } from '../compute/media/model.ts';
import { loadWaveformSource, requestWaveform } from '../compute/media/waveform.ts';
import { checkEditor, updateLease, type LeaseInput } from './edit-lease.ts';
import { CanvasError } from './contracts.ts';
import type { OwnCopy } from './copy-store.ts';
import { scopedHistoryCursor } from './history-query.ts';
import { importCanvasProject } from './import-project.ts';
import type { ProjectImport } from './import-project.ts';
import { queueOperation, readOperation } from './operations.ts';
import { projectCovers } from './project-covers.ts';
import { ownedProject, requireActiveProject, writeCanvasOrder } from './project-store.ts';
import type { AppendResult, CanvasPatch, PageInput, SelectResult } from './contracts.ts';
import { purgeCanvasScope, saveCanvasPositions } from './document-store.ts';
import { mediaOperations } from './execution-contracts.ts';
import type { CanvasOperation, ExecutionInput, MediaOperation } from './execution-contracts.ts';
import {
  cancelExecution,
  createExecution,
  listExecutions,
  preflightVideoExecution,
  readExecution,
  requestExecutionRecovery,
} from './execution-store.ts';
import { mediaAvailable } from './media-worker.ts';
import type { CanvasMediaPorts } from './media-worker.ts';
import { appendManualResult, readNodeResults, selectCurrentResult } from './results.ts';
import { ownedCanvas, requireActive } from './store.ts';
import type { CanvasStore } from './store.ts';
import type { startClipExports } from './clip-exports.ts';
import type { ExecutionView } from './execution-store.ts';
import type { BrowserTransformProof } from '../assets/browser-image.ts';
import { textActor } from './text-prompt.ts';
import type { CanvasTextPorts } from './text-prompt.ts';
import {
  activeShareSource,
  readShareSnapshot,
  shareState,
  signShareAsset,
  writeShare,
} from './share-view.ts';
import { verifyBrowserTransform } from './transform-image.ts';

function fingerprint(input: unknown): string {
  return sha256Utf8(canonicalMedia(input));
}

export function createCanvasService(
  store: CanvasStore,
  imageAvailable: () => boolean = () => false,
  wakeExecutions: () => void = () => {},
  objects?: AssetObjectStore,
  text: () => CanvasTextPorts | undefined = () => undefined,
  cancelLocalText: (id: string) => void = () => {},
  media: () => CanvasMediaPorts = () => ({}),
  providers: () => SceneRouteProvider | undefined = () => undefined,
  clipExports?: ReturnType<typeof startClipExports>,
) {
  const available = (operation: CanvasOperation) =>
    mediaOperations.some((entry) => entry === operation)
      ? mediaAvailable(media(), operation as MediaOperation)
      : operation === 'text.generate'
        ? Boolean(text())
        : operation === 'image.transform' || imageAvailable();
  return {
    clipExports() {
      if (!clipExports)
        throw new CanvasError(HTTP_STATUS.SERVICE_UNAVAILABLE, 'CANVAS_MEDIA_UNAVAILABLE');
      return clipExports;
    },
    createProject(owner: string, requestId: string, name: string) {
      return store.write(owner, 'POST projects', requestId, fingerprint(name), (client) =>
        store.createProject(client, owner, name),
      );
    },
    async projects(owner: string, query: PageInput, search: string | null, archived = false) {
      const { items, nextCursor } = await store.projects(owner, query, search, archived);
      const covers = await projectCovers(
        store,
        owner,
        items.map((item) => item.id),
        objects,
      );
      return {
        items: items.map((item) => ({ ...item, coverUrl: covers.get(item.id) ?? null })),
        nextCursor,
      };
    },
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
    archiveProject(owner: string, projectId: string, requestId: string, token: string | undefined) {
      return store.write(
        owner,
        'DELETE project:' + projectId,
        requestId,
        '',
        (client) => store.archiveProject(client, owner, projectId),
        { editor: { scope: 'project', id: projectId, token } },
      );
    },
    purge(
      owner: string,
      kind: 'projectPurge' | 'canvasPurge',
      id: string,
      requestId: string,
      token: string | undefined,
    ) {
      const project = kind === 'projectPurge';
      return store.write(
        owner,
        'POST ' + kind + ':' + id,
        requestId,
        '',
        (client, locked) => purgeCanvasScope(client, owner, id, project, locked),
        {
          ...(project ? { grantProjectId: id } : { grantCanvasId: id }),
          editor: { scope: project ? 'project' : 'canvas', id, token },
        },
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
    canvases: (owner: string, projectId: string, query: PageInput, archived = false) =>
      store.canvases(owner, projectId, query, archived),
    canvas: (owner: string, canvasId: string) => store.canvas(owner, canvasId),
    async mediaWaveform(owner: string, canvasId: string, requestId: string, assetId: string) {
      const port = media().media;
      if (!port) throw new CanvasError(HTTP_STATUS.SERVICE_UNAVAILABLE, 'CANVAS_MEDIA_UNAVAILABLE');
      const authorize = async (db: Parameters<typeof ownedCanvas>[0]) => {
        const canvas = await ownedCanvas(db, owner, canvasId);
        requireActive(canvas);
        const source = await loadWaveformSource(
          db,
          owner,
          { type: 'canvas', id: canvasId },
          assetId,
        );
        return { projectId: canvas.project_id, source };
      };
      let admitted: Awaited<ReturnType<typeof authorize>> | undefined;
      const { nativeRequestId } = await store.write(
        owner,
        'POST media-waveforms:' + canvasId,
        requestId,
        fingerprint(assetId),
        async (client) => {
          admitted = await authorize(client);
          return { nativeRequestId: createId() };
        },
      );
      // A replay skips the admission callback. Its receipt grants no access to removed positions.
      const { projectId, source } = admitted ?? (await authorize(store.pool));
      return requestWaveform(port, owner, nativeRequestId, source, () => ({
        projectId,
        contextType: 'canvas',
        contextId: canvasId,
      }));
    },
    async generationHistory(
      actor: AssetPrincipal,
      canvasId: string,
      query: HistoryQuery,
      library: Pick<AssetLibraryService, 'contextHistory'> | undefined,
    ) {
      const canvas = await ownedCanvas(store.pool, actor.userId, canvasId);
      if (!library)
        throw new CanvasError(HTTP_STATUS.SERVICE_UNAVAILABLE, 'CANVAS_STORAGE_UNAVAILABLE');
      const history = await library.contextHistory(actor, query, {
        projectId: canvas.project_id,
        contextType: 'canvas',
        contextId: canvasId,
      });
      return { ...history, nextCursor: scopedHistoryCursor(canvasId, history.nextCursor) };
    },
    importProject(owner: string, input: ProjectImport) {
      return store.write(
        owner,
        'POST project-imports',
        input.requestId,
        fingerprint(input),
        (client) => importCanvasProject(store, client, owner, input),
      );
    },
    orderCanvases(
      owner: string,
      projectId: string,
      requestId: string,
      expectedOrderVersion: number,
      canvasIds: readonly string[],
    ) {
      return store.write(
        owner,
        'PUT canvas-order:' + projectId,
        requestId,
        fingerprint({ expectedOrderVersion, canvasIds }),
        (client) => writeCanvasOrder(client, owner, projectId, expectedOrderVersion, canvasIds),
      );
    },
    async copy(owner: string, requestId: string, input: OwnCopy) {
      const result = await store.write(
        owner,
        'POST ' + input.kind + ':' + input.sourceId,
        requestId,
        '',
        async (client) => {
          if (input.kind === 'projectCopy')
            requireActiveProject(await ownedProject(client, owner, input.sourceId));
          else requireActive(await ownedCanvas(client, owner, input.sourceId));
          return queueOperation(client, owner, input);
        },
      );
      store.operations.wake();
      return result;
    },
    operation: (owner: string, id: string) => readOperation(store.pool, owner, id),
    async share(owner: string, canvasId: string) {
      const canvas = await ownedCanvas(store.pool, owner, canvasId);
      if (canvas.archived_at !== null || canvas.project_archived_at !== null)
        return { enabled: false, token: null };
      return shareState(store.pool, owner, canvasId);
    },
    updateShare(
      owner: string,
      canvasId: string,
      requestId: string,
      enabled: boolean,
      rotate: boolean,
    ) {
      return store.write(
        owner,
        'PUT share:' + canvasId,
        requestId,
        fingerprint({ enabled, rotate }),
        async (client) => {
          requireActive(await ownedCanvas(client, owner, canvasId));
          return writeShare(client, owner, canvasId, enabled, rotate);
        },
      );
    },
    async publicShare(token: string) {
      return (await readShareSnapshot(store.pool, token)).snapshot;
    },
    publicShareAsset: (token: string, assetId: string) =>
      signShareAsset(store.pool, objects, token, assetId),
    async importShare(owner: string, token: string, requestId: string) {
      const result = await store.write(
        owner,
        'POST share-import:' + sha256Utf8(token),
        requestId,
        '',
        async (client) => {
          const source = await activeShareSource(client, token);
          return queueOperation(client, owner, {
            kind: 'shareImport',
            token,
            sourceOwnerId: source.owner_id,
            sourceCanvasId: source.id,
          });
        },
      );
      store.operations.wake();
      return result;
    },
    updateLease: (owner: string, canvasId: string, input: LeaseInput) =>
      updateLease(store.pool, owner, canvasId, input),
    async patchCanvas(
      owner: string,
      canvasId: string,
      input: CanvasPatch,
      token: string | undefined,
    ) {
      const { requestId, baseRevision, title, parsed } = input;
      const inputHash = fingerprint({
        baseRevision,
        title: title ?? null,
        document: parsed?.document ?? null,
      });
      let stopped: readonly string[] = [];
      const result = await store.write(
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
            stopped = await saveCanvasPositions(
              client,
              owner,
              canvasId,
              parsed,
              store.materialsInstalled,
            );
          return store.saveCanvas(client, owner, canvas, title, parsed?.document);
        },
        parsed
          ? { grantCanvasId: canvasId, editor: { action: 'content', canvasId, token } }
          : { editor: { action: 'rename', canvasId, token } },
      );
      for (const id of stopped) cancelLocalText(id);
      if (stopped.length > 0) wakeExecutions();
      return result;
    },
    archiveCanvas(owner: string, canvasId: string, requestId: string, token: string | undefined) {
      return store.write(
        owner,
        'DELETE canvas:' + canvasId,
        requestId,
        '',
        (client) => store.archiveCanvas(client, owner, canvasId),
        { editor: { scope: 'canvas', id: canvasId, token } },
      );
    },
    results: (owner: string, canvasId: string, nodeId: string) =>
      readNodeResults(store.pool, owner, canvasId, nodeId),
    appendResult(
      owner: string,
      canvasId: string,
      nodeId: string,
      input: AppendResult,
      token: string | undefined,
    ) {
      return store.write(
        owner,
        'POST results:' + canvasId + ':' + nodeId,
        input.requestId,
        fingerprint(input),
        (client) =>
          appendManualResult(client, owner, canvasId, nodeId, input, store.materialsInstalled),
        { editor: { action: 'content', canvasId, token } },
      );
    },
    async startExecution(
      owner: string,
      canvasId: string,
      input: ExecutionInput,
      token: string | undefined,
    ) {
      const editor = { action: 'content' as const, canvasId, token };
      const scope = 'POST execution:' + canvasId;
      let hash: string;
      if ('routeTarget' in input && input.routeTarget.kind === 'model') {
        const { routeTarget, ...request } = input;
        hash = fingerprint({ ...request, modelRef: routeTarget.modelRef });
      } else hash = fingerprint(input);
      let transformProof: BrowserTransformProof | undefined;
      let textSnapshot: ChatRuntimeSnapshot | undefined;
      let video: Awaited<ReturnType<typeof preflightVideoExecution>> | undefined;
      const scene =
        'sceneKey' in input
          ? input
          : 'routeTarget' in input && input.routeTarget.kind === 'scene'
            ? input.routeTarget
            : undefined;
      if (
        input.operation === 'image.transform' ||
        input.operation === 'text.generate' ||
        input.operation === 'video.generate' ||
        scene !== undefined
      ) {
        const previous = async () => {
          await checkEditor(store.pool, owner, editor, 'check');
          return store.replay<ExecutionView>(store.pool, owner, scope, input.requestId, hash);
        };
        const replay = await previous();
        if (replay !== undefined) return replay;
        try {
          if (input.operation === 'image.transform') {
            transformProof = await verifyBrowserTransform(store, owner, canvasId, input, objects);
          } else if (input.operation === 'video.generate') {
            video = await preflightVideoExecution(store, owner, canvasId, input, media().video);
          } else if (scene) {
            requireActive(await ownedCanvas(store.pool, owner, canvasId));
            await assertSceneRouteAvailable(providers(), owner, scene.sceneKey);
          } else if (input.operation === 'text.generate') {
            requireActive(await ownedCanvas(store.pool, owner, canvasId));
            const ports = text();
            if (!ports)
              throw new CanvasError(HTTP_STATUS.SERVICE_UNAVAILABLE, 'CANVAS_TEXT_UNAVAILABLE');
            const actor = textActor(owner);
            const selection = await ports.provider.selectChat(actor, input.modelRef);
            textSnapshot = await ports.provider.resolveChat(actor, selection);
          }
        } catch (error) {
          const concurrent = await previous();
          if (concurrent !== undefined) return concurrent;
          throw error;
        }
      }
      const result = await store.write(
        owner,
        scope,
        input.requestId,
        hash,
        (client) =>
          createExecution(
            store,
            client,
            owner,
            canvasId,
            input,
            available,
            transformProof,
            textSnapshot,
            video,
          ),
        { editor },
      );
      wakeExecutions();
      return result;
    },
    executions: (owner: string, canvasId: string, query: PageInput) =>
      listExecutions(store, owner, canvasId, query),
    execution: (owner: string, canvasId: string, id: string) =>
      readExecution(store, owner, canvasId, id),
    async recoverExecution(
      owner: string,
      canvasId: string,
      id: string,
      requestId: string,
      token: string | undefined,
    ) {
      const result = await store.write(
        owner,
        'POST execution recover:' + canvasId + ':' + id,
        requestId,
        '',
        (client) => requestExecutionRecovery(client, owner, canvasId, id, available),
        { editor: { action: 'content', canvasId, token } },
      );
      wakeExecutions();
      return result;
    },
    async cancelExecution(
      owner: string,
      canvasId: string,
      id: string,
      requestId: string,
      token: string | undefined,
    ) {
      let signal = false;
      const result = await store.write(
        owner,
        'POST execution cancel:' + canvasId + ':' + id,
        requestId,
        '',
        async (client) => {
          const requested = await cancelExecution(client, owner, canvasId, id);
          signal = requested.signal;
          return requested.view;
        },
        { editor: { action: 'content', canvasId, token } },
      );
      if (signal) cancelLocalText(id);
      wakeExecutions();
      return result;
    },
    selectResult(
      owner: string,
      canvasId: string,
      nodeId: string,
      input: SelectResult,
      token: string | undefined,
    ) {
      return store.write(
        owner,
        'PUT result:' + canvasId + ':' + nodeId,
        input.requestId,
        fingerprint(input),
        (client) => selectCurrentResult(client, owner, canvasId, nodeId, input),
        { editor: { action: 'content', canvasId, token } },
      );
    },
  };
}

export type CanvasService = ReturnType<typeof createCanvasService>;
