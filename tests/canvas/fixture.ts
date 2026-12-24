import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { onTestFinished } from 'vitest';
import type { AssetObjectStore, AssetPrincipal } from '../../src/assets/contracts.ts';
import type { AssetLibraryService } from '../../src/asset-library/service.ts';
import { startCanvasExecutions } from '../../src/canvas/execution-worker.ts';
import type { CanvasMediaPorts } from '../../src/canvas/media-worker.ts';
import { startCanvasMediaExecutions } from '../../src/canvas/media-worker.ts';
import type { CanvasImages } from '../../src/canvas/execution-worker.ts';
import type { SceneRouteProvider } from '../../src/providers/service.ts';
import type { CanvasTextPorts } from '../../src/canvas/text-prompt.ts';
import { startCanvasTextExecutions } from '../../src/canvas/text-worker.ts';
import { createAssetLibraryHandler } from '../../src/asset-library/http.ts';
import { createCanvasHandler } from '../../src/canvas/http.ts';
import { withCanvasAssetResolution } from '../../src/canvas/resolve.ts';
import { migrateCanvasSchema } from '../../src/canvas/schema.ts';
import { createCanvasService } from '../../src/canvas/service.ts';
import { openCanvasStore } from '../../src/canvas/store.ts';
import type { CanvasRecord } from '../../src/canvas/contracts.ts';
import { libraryFixture } from '../asset-library/fixture.ts';
import { listenLoopback } from '../support/http-server.ts';

export const document = (records: readonly CanvasRecord[] = []) => ({
  schemaVersion: 1 as const,
  engine: 'xyflow' as const,
  engineVersion: '12.11.2',
  records,
  businessBindings: [],
  viewport: { x: 0, y: 0, zoom: 1 },
});

export const node = (
  id: string,
  nodeType: 'text' | 'image' | 'video' | 'audio',
  props = {},
): CanvasRecord => ({
  id,
  type: 'free-canvas-node',
  x: 0,
  y: 0,
  props: { ...props, nodeType },
});

export async function serveCanvas(
  databaseURL: string,
  actor: AssetPrincipal,
  otherId: string,
  derivatives: boolean,
  library?: { service: AssetLibraryService; objects: AssetObjectStore },
  images?: CanvasImages,
  objects?: AssetObjectStore,
  text?: { ports: CanvasTextPorts; start?: false },
  media?: { ports: CanvasMediaPorts; start?: false },
  providers?: SceneRouteProvider,
  session?: { identity: (headers: Headers) => Promise<AssetPrincipal | null>; cookie: string },
) {
  await migrateCanvasSchema(databaseURL);
  const store = (await openCanvasStore(databaseURL, derivatives))!;
  const executions = images && startCanvasExecutions(store, images);
  const textExecutions =
    text && text.start !== false ? startCanvasTextExecutions(store, text.ports) : undefined;
  const mediaExecutions =
    media && media.start !== false ? startCanvasMediaExecutions(store, media.ports) : undefined;
  const localFetch = fetch;
  const identity =
    session?.identity ??
    (async (headers: Headers) => {
      const cookie = headers.get('cookie');
      return cookie === 'alice'
        ? actor
        : cookie === 'bob'
          ? { userId: otherId, sessionId: 'bob' }
          : null;
    });
  const origin = 'https://app.invalid';
  const canvas = createCanvasHandler(
    createCanvasService(
      store,
      () => Boolean(images),
      () => {
        executions?.wake();
        textExecutions?.wake();
        mediaExecutions?.wake();
      },
      objects ?? library?.objects,
      () => text?.ports,
      (id) => textExecutions?.cancelLocal(id),
      () => media?.ports ?? {},
      () => providers,
    ),
    identity,
    [origin],
    library?.service,
  );
  const resolve =
    library &&
    createAssetLibraryHandler(
      withCanvasAssetResolution(library.service, store, library.objects),
      identity,
      [origin],
    );
  const server = createServer((request, response) => {
    const handler = request.url === '/api/v1/assets/resolve' && resolve ? resolve : canvas;
    void handler(request, response);
  });
  const { port } = await listenLoopback(server);
  onTestFinished(async () => {
    await new Promise<void>((done, failed) =>
      server.close((error) => (error ? failed(error) : done())),
    );
    await mediaExecutions?.close();
    await executions?.close();
    await textExecutions?.close();
    await store.close();
  });

  const rawRequest = (
    path: string,
    method = 'GET',
    body?: unknown,
    {
      editor,
      cookie = session?.cookie ?? 'alice',
      requestOrigin = origin,
    }: { editor?: string; cookie?: string; requestOrigin?: string } = {},
  ) =>
    localFetch('http://127.0.0.1:' + port + '/api/v1/' + path, {
      method,
      headers: {
        cookie,
        ...(editor === undefined ? {} : { 'X-Canvas-Editor': editor }),
        ...(requestOrigin ? { origin: requestOrigin } : {}),
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  // Existing flows model one editor. Concurrent first writes share one HTTP acquisition.
  const editor = randomUUID();
  const acquired = new Map<string, Promise<void>>();
  async function request(
    path: string,
    method = 'GET',
    body?: unknown,
    cookie = session?.cookie ?? 'alice',
    requestOrigin = origin,
  ) {
    const [resource, id, area] = path.split('/');
    if (
      method === 'GET' ||
      method === 'OPTIONS' ||
      (resource !== 'canvases' && resource !== 'canvas-projects')
    )
      return rawRequest(path, method, body, { cookie, requestOrigin });
    if (
      resource === 'canvases' &&
      id &&
      (area === 'nodes' ||
        area === 'executions' ||
        (method === 'PATCH' && typeof body === 'object' && body !== null && 'document' in body))
    ) {
      if (!acquired.has(id)) {
        const lease = rawRequest(
          'canvases/' + id + '/edit-lease',
          'POST',
          { action: 'acquire', token: editor },
          { cookie, requestOrigin },
        );
        acquired.set(
          id,
          lease.then(async (response) => {
            // Preserve the target route's own errors for foreign or archived canvases.
            if (!response.ok) {
              acquired.delete(id);
              return;
            }
            if (!(await response.json()).granted) throw new Error('fixture editor denied');
          }),
        );
      }
      await acquired.get(id);
    }
    return rawRequest(path, method, body, { editor, cookie, requestOrigin });
  }
  async function project(name = '作品', cookie = session?.cookie ?? 'alice') {
    const response = await request(
      'canvas-projects',
      'POST',
      { requestId: randomUUID(), name },
      cookie,
    );
    if (!response.ok) throw new Error('create project returned ' + (await response.text()));
    return response.json() as Promise<{ projectId: string; firstCanvasId: string }>;
  }
  return {
    store,
    editor,
    rawRequest,
    request,
    project,
    stopExecutions: () => executions?.close(),
    stopTextExecutions: () => textExecutions?.close(),
    stopMediaExecutions: () => mediaExecutions?.close(),
  };
}

export async function canvasFixture(derivatives = false) {
  const f = await libraryFixture(derivatives);
  return { ...f, ...(await serveCanvas(f.database.url, f.actor, f.otherId, derivatives, f)) };
}
