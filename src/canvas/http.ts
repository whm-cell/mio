import type { IncomingMessage, ServerResponse } from 'node:http';
import { HttpError } from '@mio/foundation/errors';
import { sha256Utf8 } from '@mio/foundation/hash';
import { HTTP_STATUS } from '@mio/foundation/http-status';
import { isValidModelRef } from '../providers/model-ref.ts';
import { isUuidV4 } from '@mio/foundation/identifiers';
import type { AssetPrincipal } from '../assets/contracts.ts';
import type { AssetLibraryService } from '../asset-library/service.ts';
import { mediaTerminal, type MediaJobRow } from '../compute/media/model.ts';
import { PERSONAL_SELECTION_LIMIT } from '../personal-library/contracts.ts';
import {
  allowJsonWrite,
  allowRouteMethod,
  applyAllowedOrigin,
  replyToPreflight,
  requestCookieHeaders,
} from '../http-route-guard.ts';
import { readJsonBody } from '../http-request.ts';
import { startHttpResponse, writeApiError } from '../http-response.ts';
import { CanvasError, invalidBody } from './contracts.ts';
import type {
  AppendResult,
  CanvasPatch,
  PageInput,
  ResultValue,
  SelectResult,
} from './contracts.ts';
import {
  isNodeId,
  isStorableText,
  MAX_DOCUMENT_REQUEST_BYTES,
  parseCanvasDocument,
} from './document.ts';
import {
  IMAGE_GEOMETRY_EDGES,
  IMAGE_MAX_PROMPT_CHARACTERS,
  diagnoseImageGeometry,
  DUPLICATE_IMAGE_REFERENCE_MESSAGE,
  SMART_UPSCALE_SIZES,
  isSmartUpscaleSize,
  validImageGeometry,
} from '../generations/image/contracts.ts';
import { remoteImageOperations } from './execution-contracts.ts';
import type {
  CanvasImageParameters,
  ExecutionInput,
  RemoteImageOperation,
} from './execution-contracts.ts';
import type { LeaseInput } from './edit-lease.ts';
import { parseMediaExecution } from './media-input.ts';
import { canvasHistoryQuery } from './history-query.ts';
import type { ImportItem, ProjectImport } from './import-project.ts';
import { isShareToken } from './share-view.ts';
import type { CanvasService } from './service.ts';

type Body = Readonly<Record<string, unknown>>;
const MAX_PROJECT_IMPORT_REQUEST_BYTES = 32 * 1024;
const MAX_RESULT_REQUEST_BYTES = 256 * 1024;
type Route =
  | { kind: 'projects' | 'canvases'; methods: readonly ['GET', 'POST'] }
  | { kind: 'project' | 'canvas'; id: string; methods: readonly ['GET', 'PATCH', 'DELETE'] }
  | { kind: 'history' | 'operation'; id: string; methods: readonly ['GET'] }
  | { kind: 'projectImport'; methods: readonly ['POST'] }
  | {
      kind: 'projectCopy' | 'canvasCopy' | 'projectPurge' | 'canvasPurge';
      id: string;
      methods: readonly ['POST'];
    }
  | { kind: 'lease' | 'waveform'; id: string; methods: readonly ['POST'] }
  | { kind: 'clipExport'; id: string; format: 'mp4' | 'jypack'; methods: readonly ['POST'] }
  | {
      kind: 'clipJob';
      id: string;
      format: 'mp4' | 'jypack';
      jobId: string;
      methods: readonly ['GET'];
    }
  | { kind: 'canvasOrder'; id: string; methods: readonly ['PUT'] }
  | { kind: 'share'; id: string; methods: readonly ['GET', 'PUT'] }
  | { kind: 'sharedCanvas'; token: string; methods: readonly ['GET'] }
  | { kind: 'sharedAsset'; token: string; assetId: string; methods: readonly ['GET'] }
  | { kind: 'shareImport'; token: string; methods: readonly ['POST'] }
  | { kind: 'results'; id: string; nodeId: string; methods: readonly ['GET', 'POST'] }
  | { kind: 'selection'; id: string; nodeId: string; methods: readonly ['PUT'] }
  | { kind: 'executions'; id: string; methods: readonly ['GET', 'POST'] }
  | { kind: 'execution'; id: string; executionId: string; methods: readonly ['GET'] }
  | { kind: 'recovery' | 'cancel'; id: string; executionId: string; methods: readonly ['POST'] };

function pathNodeId(segment: string | undefined): string | undefined {
  if (segment === undefined) return undefined;
  try {
    const id = decodeURIComponent(segment);
    return isNodeId(id) ? id : undefined;
  } catch {
    return undefined;
  }
}

function route(path: string): Route | undefined {
  if (path === '/api/v1/canvas-projects') return { kind: 'projects', methods: ['GET', 'POST'] };
  if (path === '/api/v1/canvases') return { kind: 'canvases', methods: ['GET', 'POST'] };
  if (path === '/api/v1/canvas-project-imports')
    return { kind: 'projectImport', methods: ['POST'] };
  const parts = path.split('/');
  const [, , , resource, id, area, segment, action] = parts;
  if (resource === 'canvas-shares' && id && isShareToken(id)) {
    if (parts.length === 5) return { kind: 'sharedCanvas', token: id, methods: ['GET'] };
    if (parts.length === 6 && area === 'imports')
      return { kind: 'shareImport', token: id, methods: ['POST'] };
    if (parts.length === 7 && area === 'assets' && segment && isUuidV4(segment))
      return { kind: 'sharedAsset', token: id, assetId: segment, methods: ['GET'] };
    return undefined;
  }
  if (!id || !isUuidV4(id)) return undefined;
  if (parts.length === 5) {
    if (resource === 'canvas-projects')
      return { kind: 'project', id, methods: ['GET', 'PATCH', 'DELETE'] };
    if (resource === 'canvases') return { kind: 'canvas', id, methods: ['GET', 'PATCH', 'DELETE'] };
    if (resource === 'canvas-operations') return { kind: 'operation', id, methods: ['GET'] };
  }
  if (parts.length === 6) {
    if (area === 'purge' && (resource === 'canvas-projects' || resource === 'canvases'))
      return {
        kind: resource === 'canvas-projects' ? 'projectPurge' : 'canvasPurge',
        id,
        methods: ['POST'],
      };
    if (resource === 'canvas-projects' && area === 'copies')
      return { kind: 'projectCopy', id, methods: ['POST'] };
    if (resource === 'canvas-projects' && area === 'canvas-order')
      return { kind: 'canvasOrder', id, methods: ['PUT'] };
    if (resource === 'canvases' && area === 'edit-lease')
      return { kind: 'lease', id, methods: ['POST'] };
    if (resource === 'canvases' && area === 'media-waveforms')
      return { kind: 'waveform', id, methods: ['POST'] };
    if (resource === 'canvases' && area === 'copies')
      return { kind: 'canvasCopy', id, methods: ['POST'] };
    if (resource === 'canvases' && area === 'share')
      return { kind: 'share', id, methods: ['GET', 'PUT'] };
    if (resource === 'canvases' && area === 'generation-history')
      return { kind: 'history', id, methods: ['GET'] };
  }
  if (resource !== 'canvases') return undefined;
  if (area === 'clip-downloads' || area === 'clip-jianying-exports') {
    const format = area === 'clip-downloads' ? 'mp4' : 'jypack';
    if (parts.length === 6) return { kind: 'clipExport', id, format, methods: ['POST'] };
    if (parts.length === 7 && segment && isUuidV4(segment))
      return { kind: 'clipJob', id, format, jobId: segment, methods: ['GET'] };
    return undefined;
  }
  if (area === 'nodes' && parts.length === 8) {
    const nodeId = pathNodeId(segment);
    if (!nodeId) return undefined;
    if (action === 'results') return { kind: 'results', id, nodeId, methods: ['GET', 'POST'] };
    if (action === 'current-result') return { kind: 'selection', id, nodeId, methods: ['PUT'] };
  }
  if (area === 'executions') {
    if (parts.length === 6) return { kind: 'executions', id, methods: ['GET', 'POST'] };
    if (!segment || !isUuidV4(segment)) return undefined;
    if (parts.length === 7)
      return { kind: 'execution', id, executionId: segment, methods: ['GET'] };
    if (parts.length === 8 && (action === 'recover' || action === 'cancel'))
      return {
        kind: action === 'recover' ? 'recovery' : 'cancel',
        id,
        executionId: segment,
        methods: ['POST'],
      };
  }
  return undefined;
}

function queryError(): never {
  throw new CanvasError(HTTP_STATUS.BAD_REQUEST, 'QUERY_INVALID');
}
function queryFields(params: URLSearchParams, fields: readonly string[]): void {
  const keys = new Set<string>();
  for (const key of params.keys()) {
    if (!fields.includes(key) || keys.has(key)) queryError();
    keys.add(key);
  }
}
function pagination(params: URLSearchParams, scope: string, ordered = false): PageInput {
  const rawLimit = params.get('limit');
  if (rawLimit !== null && !/^(?:[1-9]|[1-9][0-9]|100)$/.test(rawLimit)) queryError();
  const limit = rawLimit === null ? 20 : Number(rawLimit);
  const cursor = params.get('cursor');
  if (cursor === null) return { scope, limit, after: null };
  try {
    if (!/^[a-zA-Z0-9_-]{1,256}$/.test(cursor)) queryError();
    const bytes = Buffer.from(cursor, 'base64url');
    if (bytes.toString('base64url') !== cursor) queryError();
    const value: unknown = JSON.parse(bytes.toString('utf8'));
    if (
      !value ||
      typeof value !== 'object' ||
      !('scope' in value) ||
      value.scope !== scope ||
      !('after' in value) ||
      typeof value.after !== 'string' ||
      !/^[1-9][0-9]{0,18}$/.test(value.after) ||
      BigInt(value.after) > 9223372036854775807n ||
      Object.keys(value).length !== (ordered ? 3 : 2)
    )
      queryError();
    if (!ordered) return { scope, limit, after: value.after };
    if (!('orderVersion' in value) || !integerVersion(value.orderVersion)) queryError();
    return { scope, limit, after: value.after, orderVersion: value.orderVersion };
  } catch {
    return queryError();
  }
}
function requestBody(body: Body, fields: readonly string[]): string {
  if (Object.keys(body).some((key) => key !== 'requestId' && !fields.includes(key))) invalidBody();
  return uuid(body.requestId);
}
function uuid(value: unknown): string {
  if (typeof value !== 'string' || !isUuidV4(value)) return invalidBody();
  return value;
}
function label(value: unknown): string {
  if (!isStorableText(value)) invalidBody();
  const text = value.trim();
  if (text.length === 0 || text.length > 128 || /[\x00-\x1f\x7f]/.test(text)) invalidBody();
  return text;
}
function integerVersion(value: unknown): value is number {
  return (
    typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= 2147483647
  );
}
function version(value: unknown): number {
  if (!integerVersion(value)) return invalidBody();
  return value;
}
function idList(value: unknown): readonly string[] {
  if (!Array.isArray(value)) return invalidBody();
  const ids = value.map(uuid);
  if (new Set(ids).size !== ids.length) return invalidBody();
  return ids;
}
function parseProjectImport(body: Body): ProjectImport {
  const requestId = requestBody(body, ['projectName', 'items']);
  const projectName = label(body.projectName);
  if (
    !Array.isArray(body.items) ||
    body.items.length === 0 ||
    body.items.length > PERSONAL_SELECTION_LIMIT
  )
    return invalidBody();
  const ids = new Set<string>();
  const items = body.items.map((value: unknown): ImportItem => {
    if (
      !value ||
      typeof value !== 'object' ||
      Array.isArray(value) ||
      Object.keys(value).length !== 2
    )
      return invalidBody();
    const item = value as Body;
    if (item.type !== 'history' && item.type !== 'libraryItem') return invalidBody();
    const id = uuid(item.type === 'history' ? item.historyId : item.libraryItemId);
    if (ids.has(id)) return invalidBody();
    ids.add(id);
    return item.type === 'history'
      ? { type: item.type, historyId: id }
      : { type: item.type, libraryItemId: id };
  });
  return { requestId, projectName, items };
}
function leaseInput(body: Body): LeaseInput {
  const { action, expectedHolderId } = body;
  if (
    Object.keys(body).some((key) => !['action', 'token', 'expectedHolderId'].includes(key)) ||
    (action !== 'acquire' && action !== 'takeover' && action !== 'renew' && action !== 'release') ||
    (expectedHolderId !== undefined &&
      (action !== 'takeover' || !isStorableText(expectedHolderId) || !expectedHolderId.trim()))
  )
    return invalidBody();
  return {
    action,
    token: uuid(body.token),
    ...(expectedHolderId === undefined ? {} : { expectedHolderId }),
  };
}
function parsePatch(body: Body): CanvasPatch {
  const requestId = requestBody(body, ['baseRevision', 'title', 'document']);
  const baseRevision = version(body.baseRevision);
  if (body.title === undefined && body.document === undefined) invalidBody();
  return {
    requestId,
    baseRevision,
    ...(body.title === undefined ? {} : { title: label(body.title) }),
    ...(body.document === undefined ? {} : { parsed: parseCanvasDocument(body.document) }),
  };
}
function resultInput(body: Body): AppendResult {
  const requestId = requestBody(body, ['expectedOutputVersion', 'text', 'assetId', 'materialId']);
  const expectedOutputVersion = version(body.expectedOutputVersion);
  const fields = ['text', 'assetId', 'materialId'].filter((field) => Object.hasOwn(body, field));
  if (fields.length !== 1) invalidBody();
  let value: ResultValue;
  if (fields[0] === 'text') {
    if (!isStorableText(body.text)) invalidBody();
    value = { text: body.text };
  } else if (fields[0] === 'assetId') value = { assetId: uuid(body.assetId) };
  else value = { materialId: uuid(body.materialId) };
  return { requestId, expectedOutputVersion, value };
}
function selectInput(body: Body): SelectResult {
  const requestId = requestBody(body, ['expectedOutputVersion', 'resultId']);
  return {
    requestId,
    expectedOutputVersion: version(body.expectedOutputVersion),
    resultId: uuid(body.resultId),
  };
}

const imageParameterFields = [
  'prompt',
  'async',
  'imageAssetId',
  'imageAssetIds',
  'maskAssetId',
  'geometry',
  'n',
  'background',
  'moderation',
  'quality',
  'size',
  'aspectRatio',
  'outputFormat',
  'outputCompression',
  'user',
];

function executionInput(body: Body): ExecutionInput {
  const requestId = requestBody(body, [
    'nodeId',
    'baseRevision',
    'expectedOutputVersion',
    'operation',
    'modelRef',
    'expectedCapabilitiesVersion',
    'parameters',
  ]);
  if (
    !isNodeId(body.nodeId) ||
    !body.parameters ||
    typeof body.parameters !== 'object' ||
    Array.isArray(body.parameters)
  )
    invalidBody();
  const identity = {
    requestId,
    nodeId: body.nodeId,
    baseRevision: version(body.baseRevision),
    expectedOutputVersion: version(body.expectedOutputVersion),
  };
  const parameters = body.parameters as Body;
  const media = parseMediaExecution(body, identity, parameters);
  if (media) return media;
  if (body.expectedCapabilitiesVersion !== undefined) invalidBody();
  if (body.operation === 'text.generate') {
    const { prompt } = parameters;
    if (
      Object.keys(parameters).some((key) => key !== 'prompt') ||
      (prompt !== undefined && !isStorableText(prompt))
    )
      invalidBody();
    const modelRef = body.modelRef;
    if (modelRef !== undefined && (!isStorableText(modelRef) || !isValidModelRef(modelRef)))
      invalidBody();
    return {
      ...identity,
      operation: 'text.generate',
      ...(modelRef === undefined ? {} : { modelRef }),
      parameters: prompt === undefined ? {} : { prompt },
    };
  }
  if (body.operation === 'image.transform') {
    if (
      body.modelRef !== undefined ||
      Object.keys(parameters).some((key) => key !== 'sourceAssetId' && key !== 'assetId')
    )
      invalidBody();
    const sourceAssetId = uuid(parameters.sourceAssetId);
    const assetId = uuid(parameters.assetId);
    if (sourceAssetId === assetId) invalidBody();
    return { ...identity, operation: body.operation, parameters: { sourceAssetId, assetId } };
  }
  if (body.operation === 'image.erase') {
    const { imageAssetId, maskAssetId, ...other } = parameters;
    if (Object.hasOwn(body, 'modelRef') || Object.keys(other).length) invalidBody();
    return {
      ...identity,
      operation: body.operation,
      routeTarget: { kind: 'scene', sceneKey: 'image.inpaint' },
      parameters: { imageAssetId: uuid(imageAssetId), maskAssetId: uuid(maskAssetId) },
    };
  }
  if (body.operation === 'image.smart_upscale') {
    const { imageAssetId, prompt, size, aspectRatio, ...other } = parameters;
    if (
      Object.hasOwn(body, 'modelRef') ||
      Object.keys(other).length > 0 ||
      (prompt !== undefined && !isStorableText(prompt)) ||
      (aspectRatio !== undefined && !isStorableText(aspectRatio))
    )
      invalidBody();
    if (!isSmartUpscaleSize(size))
      invalidBody(
        typeof size === 'string'
          ? `请选择有效的超分档位（${SMART_UPSCALE_SIZES.join('、')}）`
          : undefined,
      );
    return {
      ...identity,
      operation: body.operation,
      routeTarget: { kind: 'scene', sceneKey: body.operation },
      parameters: {
        imageAssetId: uuid(imageAssetId),
        size,
        ...(prompt === undefined ? {} : { prompt }),
        ...(aspectRatio === undefined ? {} : { aspect_ratio: aspectRatio }),
      },
    };
  }
  if (body.operation === 'image.outpaint') {
    const { imageAssetId, geometry, prompt, ...other } = parameters;
    if (Object.hasOwn(body, 'modelRef') || Object.keys(other).length > 0) invalidBody();
    if (!validImageGeometry(geometry)) invalidBody(diagnoseImageGeometry(geometry) ?? undefined);
    if (
      prompt !== undefined &&
      (!isStorableText(prompt) || prompt.length > IMAGE_MAX_PROMPT_CHARACTERS)
    )
      invalidBody();
    return {
      ...identity,
      operation: body.operation,
      routeTarget: { kind: 'scene', sceneKey: body.operation },
      parameters: {
        imageAssetId: uuid(imageAssetId),
        geometry,
        ...(prompt === undefined ? {} : { prompt }),
      },
    };
  }
  if (
    typeof body.operation !== 'string' ||
    !remoteImageOperations.includes(body.operation as RemoteImageOperation) ||
    Object.keys(parameters).some((key) => !imageParameterFields.includes(key))
  )
    invalidBody();
  const {
    prompt,
    imageAssetId,
    imageAssetIds,
    maskAssetId,
    aspectRatio,
    outputFormat,
    outputCompression,
    ...options
  } = parameters;
  let routeTarget;
  if (body.operation === 'image.edit' && maskAssetId !== undefined) {
    if (Object.hasOwn(body, 'modelRef')) invalidBody();
    routeTarget = { kind: 'scene' as const, sceneKey: 'image.inpaint' };
  } else {
    const modelRef = body.modelRef;
    if (!isStorableText(modelRef) || !isValidModelRef(modelRef)) invalidBody();
    routeTarget = { kind: 'model' as const, modelRef };
  }
  if (prompt !== undefined && !isStorableText(prompt)) invalidBody();
  for (const name of ['background', 'moderation', 'quality', 'size', 'user']) {
    if (options[name] !== undefined && !isStorableText(options[name])) invalidBody();
  }
  if (
    (aspectRatio !== undefined && !isStorableText(aspectRatio)) ||
    (outputFormat !== undefined && !isStorableText(outputFormat)) ||
    (options.async !== undefined && typeof options.async !== 'boolean') ||
    (options.n !== undefined && !Number.isInteger(options.n)) ||
    (outputCompression !== undefined && !Number.isFinite(outputCompression))
  )
    invalidBody();
  if (options.geometry !== undefined) {
    const geometry = options.geometry;
    if (
      geometry === null ||
      typeof geometry !== 'object' ||
      Array.isArray(geometry) ||
      Object.keys(geometry).length !== IMAGE_GEOMETRY_EDGES.length ||
      IMAGE_GEOMETRY_EDGES.some((key) => !Number.isInteger((geometry as Body)[key]))
    )
      invalidBody(diagnoseImageGeometry(geometry) ?? undefined);
  }
  if (imageAssetId !== undefined && imageAssetIds !== undefined)
    invalidBody('单张参考图和参考图列表只能选择一种输入方式');
  let references: string[] | undefined;
  if (imageAssetIds !== undefined) {
    if (!Array.isArray(imageAssetIds)) invalidBody();
    references = imageAssetIds.map(uuid);
    if (new Set(references).size !== references.length)
      invalidBody(DUPLICATE_IMAGE_REFERENCE_MESSAGE);
  }
  return {
    ...identity,
    operation: body.operation as RemoteImageOperation,
    routeTarget,
    parameters: {
      ...options,
      ...(prompt === undefined ? {} : { prompt }),
      ...(imageAssetId === undefined ? {} : { imageAssetId: uuid(imageAssetId) }),
      ...(references === undefined ? {} : { imageAssetIds: references }),
      ...(maskAssetId === undefined ? {} : { maskAssetId: uuid(maskAssetId) }),
      ...(aspectRatio === undefined ? {} : { aspect_ratio: aspectRatio }),
      ...(outputFormat === undefined ? {} : { output_format: outputFormat }),
      ...(outputCompression === undefined ? {} : { output_compression: outputCompression }),
    } as CanvasImageParameters,
  };
}

function read(
  service: CanvasService,
  actor: AssetPrincipal,
  params: URLSearchParams,
  target: Route,
  library: Pick<AssetLibraryService, 'contextHistory'> | undefined,
) {
  const owner = actor.userId;
  if (target.kind === 'history')
    return service.generationHistory(
      actor,
      target.id,
      canvasHistoryQuery(params, owner, target.id),
      library,
    );
  if (target.kind === 'projects' || target.kind === 'canvases') {
    const status = params.get('status') ?? 'active';
    if (status !== 'active' && status !== 'archived') queryError();
    if (target.kind === 'projects') {
      queryFields(params, ['q', 'cursor', 'limit', 'status']);
      const search = params.get('q')?.trim() ?? null;
      if (
        search !== null &&
        (!isStorableText(search) || search.length === 0 || search.length > 128)
      )
        queryError();
      return service.projects(
        owner,
        pagination(params, sha256Utf8(JSON.stringify([owner, 'projects', search, status]))),
        search,
        status === 'archived',
      );
    }
    queryFields(params, ['projectId', 'cursor', 'limit', 'status']);
    const projectId = params.get('projectId');
    if (projectId === null || !isUuidV4(projectId)) queryError();
    return service.canvases(
      owner,
      projectId,
      pagination(params, sha256Utf8(JSON.stringify([owner, 'canvases', projectId, status])), true),
      status === 'archived',
    );
  }
  if (target.kind === 'executions') {
    queryFields(params, ['cursor', 'limit']);
    return service.executions(
      owner,
      target.id,
      pagination(params, sha256Utf8(JSON.stringify([owner, 'executions', target.id]))),
    );
  }
  queryFields(params, []);
  if (target.kind === 'execution') return service.execution(owner, target.id, target.executionId);
  if (target.kind === 'clipJob')
    return service.clipExports().get(owner, target.id, target.format, target.jobId);
  if (target.kind === 'operation') return service.operation(owner, target.id);
  if (target.kind === 'share') return service.share(owner, target.id);
  if (target.kind === 'project') return service.project(owner, target.id);
  if (target.kind === 'canvas') return service.canvas(owner, target.id);
  if (target.kind === 'results') return service.results(owner, target.id, target.nodeId);
  throw new Error('CANVAS_READ_ROUTE_UNREACHABLE');
}

function write(
  service: CanvasService,
  owner: string,
  method: string,
  target: Route,
  body: Body,
  token: string | undefined,
) {
  switch (target.kind) {
    case 'clipExport': {
      const jianying = target.format === 'jypack';
      const requestId = requestBody(
        body,
        jianying ? ['nodeId', 'baseRevision', 'format'] : ['nodeId', 'baseRevision'],
      );
      if (!isNodeId(body.nodeId) || (jianying && body.format !== 'jypack')) invalidBody();
      return service.clipExports().create(owner, target.id, requestId, {
        nodeId: body.nodeId,
        baseRevision: version(body.baseRevision),
        kind: target.format,
      });
    }
    case 'lease':
      return service.updateLease(owner, target.id, leaseInput(body));
    case 'waveform':
      return service.mediaWaveform(
        owner,
        target.id,
        requestBody(body, ['assetId']),
        uuid(body.assetId),
      );
    case 'projectImport':
      return service.importProject(owner, parseProjectImport(body));
    case 'projectCopy':
    case 'canvasCopy':
      return service.copy(owner, requestBody(body, []), { kind: target.kind, sourceId: target.id });
    case 'canvasOrder':
      return service.orderCanvases(
        owner,
        target.id,
        requestBody(body, ['expectedOrderVersion', 'canvasIds']),
        version(body.expectedOrderVersion),
        idList(body.canvasIds),
      );
    case 'share': {
      const requestId = requestBody(body, ['enabled', 'rotate']);
      const { enabled, rotate } = body;
      if (
        typeof enabled !== 'boolean' ||
        (rotate !== undefined && typeof rotate !== 'boolean') ||
        (!enabled && rotate === true)
      )
        return invalidBody();
      return service.updateShare(owner, target.id, requestId, enabled, rotate ?? false);
    }
    case 'shareImport':
      return service.importShare(owner, target.token, requestBody(body, []));
    case 'projects':
      return service.createProject(owner, requestBody(body, ['name']), label(body.name));
    case 'canvases':
      return service.createCanvas(
        owner,
        requestBody(body, ['projectId', 'title']),
        uuid(body.projectId),
        label(body.title),
      );
    case 'projectPurge':
    case 'canvasPurge':
      return service.purge(owner, target.kind, target.id, requestBody(body, []), token);
    case 'project':
      return method === 'DELETE'
        ? service.archiveProject(owner, target.id, requestBody(body, []), token)
        : service.renameProject(owner, target.id, requestBody(body, ['name']), label(body.name));
    case 'canvas':
      return method === 'DELETE'
        ? service.archiveCanvas(owner, target.id, requestBody(body, []), token)
        : service.patchCanvas(owner, target.id, parsePatch(body), token);
    case 'results':
      return service.appendResult(owner, target.id, target.nodeId, resultInput(body), token);
    case 'selection':
      return service.selectResult(owner, target.id, target.nodeId, selectInput(body), token);
    case 'executions':
      return service.startExecution(owner, target.id, executionInput(body), token);
    case 'recovery':
      return service.recoverExecution(
        owner,
        target.id,
        target.executionId,
        requestBody(body, []),
        token,
      );
    case 'cancel':
      return service.cancelExecution(
        owner,
        target.id,
        target.executionId,
        requestBody(body, []),
        token,
      );
    default:
      throw new Error('CANVAS_WRITE_ROUTE_UNREACHABLE');
  }
}

export function createCanvasHandler(
  service: CanvasService,
  identity: (headers: Headers) => Promise<AssetPrincipal | null>,
  origins: readonly string[],
  library?: Pick<AssetLibraryService, 'contextHistory'>,
) {
  const allowed = new Set(origins);
  return async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    const requestId = startHttpResponse(response);
    const fail = (status: number, code: string, message = code) =>
      writeApiError(response, status, { code, message, requestId }, 'application/json');
    let actor: AssetPrincipal | null = null;
    try {
      if (!applyAllowedOrigin(request, response, allowed, fail)) return;
      const url = new URL(request.url ?? '', 'http://mio.invalid');
      const target = route(url.pathname);
      if (!target) return fail(HTTP_STATUS.NOT_FOUND, 'NOT_FOUND');
      if (target.kind === 'clipExport' || target.kind === 'clipJob')
        response.setHeader('Cache-Control', 'private, no-store');
      if (request.method === 'OPTIONS')
        return replyToPreflight(request, response, target.methods, fail, ['X-Canvas-Editor']);
      if (!allowRouteMethod(request, response, target.methods, fail)) return;
      const method = request.method!;
      if (target.kind === 'sharedCanvas' || target.kind === 'sharedAsset') {
        queryFields(url.searchParams, []);
        const result =
          target.kind === 'sharedCanvas'
            ? await service.publicShare(target.token)
            : await service.publicShareAsset(target.token, target.assetId);
        response.writeHead(HTTP_STATUS.OK, { 'content-type': 'application/json' });
        response.end(JSON.stringify(result));
        return;
      }
      const reading = method === 'GET';
      if (!reading) {
        queryFields(url.searchParams, []);
        if (!allowJsonWrite(request, fail)) return;
      }
      const headers = requestCookieHeaders(request);
      actor = await identity(headers);
      if (!actor) return fail(HTTP_STATUS.UNAUTHORIZED, 'UNAUTHORIZED');
      let result: unknown;
      if (reading) result = await read(service, actor, url.searchParams, target, library);
      else {
        const limit =
          target.kind === 'projectImport'
            ? MAX_PROJECT_IMPORT_REQUEST_BYTES
            : target.kind === 'canvasOrder' || (target.kind === 'canvas' && method === 'PATCH')
              ? MAX_DOCUMENT_REQUEST_BYTES
              : target.kind === 'results' && method === 'POST'
                ? MAX_RESULT_REQUEST_BYTES
                : 8192;
        const body = await readJsonBody(request, limit, true);
        const editor = request.headers['x-canvas-editor'];
        result = await write(
          service,
          actor.userId,
          method,
          target,
          body,
          typeof editor === 'string' && isUuidV4(editor) ? editor : undefined,
        );
      }
      const status =
        method !== 'POST' ||
        target.kind === 'lease' ||
        target.kind === 'projectPurge' ||
        target.kind === 'canvasPurge' ||
        (target.kind === 'waveform' && mediaTerminal(result as Pick<MediaJobRow, 'state'>))
          ? HTTP_STATUS.OK
          : target.kind === 'executions' ||
              target.kind === 'clipExport' ||
              target.kind === 'waveform' ||
              target.kind === 'recovery' ||
              target.kind === 'cancel' ||
              target.kind === 'canvasCopy' ||
              target.kind === 'projectCopy' ||
              target.kind === 'shareImport'
            ? HTTP_STATUS.ACCEPTED
            : HTTP_STATUS.CREATED;
      response.writeHead(status, {
        'content-type': 'application/json',
      });
      response.end(JSON.stringify(result));
    } catch (error) {
      if (error instanceof HttpError) {
        if (!actor) return fail(error.status, error.code);
        const { code, message } = error.toPublicError();
        return fail(error.status, code, message);
      }
      if (
        error instanceof Error &&
        'code' in error &&
        error.code === 'P0001' &&
        error.message === 'ACCOUNT_DELETED'
      )
        return fail(HTTP_STATUS.UNAUTHORIZED, 'ACCOUNT_DELETED');
      return fail(HTTP_STATUS.SERVICE_UNAVAILABLE, 'CANVAS_UNAVAILABLE');
    }
  };
}
