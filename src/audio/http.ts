import { readOfficialAudio } from './voices/official-preview.ts';
import type { AssetObjectStore } from '../assets/contracts.ts';
import { HTTP_STATUS } from '@mio/foundation/http-status';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { readJsonBody, RequestBodyError } from '../http-request.ts';
import { startHttpResponse, writeApiError } from '../http-response.ts';
import { AudioError } from './contracts.ts';
import type { AudioJobService } from './jobs/service.ts';
import { VoiceError } from './voices/contracts.ts';
import { ProviderError } from '../providers/contracts.ts';
import type { ProviderPrincipal } from '../providers/contracts.ts';
import type { ProviderService } from '../providers/service.ts';

const BASE = '/api/v1/audio';
type AudioHttpProvider = Pick<ProviderService, 'listVoiceModels'> & {
  voices: {
    list(
      owner: string,
      query: URLSearchParams,
      generationEnabled?: boolean,
    ): ReturnType<ProviderService['voices']['list']>;
    get: ProviderService['voices']['get'];
    preview?: ProviderService['voices']['preview'];
    favorite: ProviderService['voices']['favorite'];
    delete: ProviderService['voices']['delete'];
    refresh(
      owner: string,
      modelRef?: string,
    ): Promise<
      Omit<Awaited<ReturnType<ProviderService['voices']['refresh']>>, 'source'> & {
        source: 'local' | 'upstream';
      }
    >;
  };
};
export function createAudioHandler(
  service: AudioHttpProvider,
  identity: (headers: Headers) => Promise<ProviderPrincipal | null>,
  origins: readonly string[],
  jobs?: AudioJobService,
  voiceObjects?: Pick<AssetObjectStore, 'readAudio'>,
) {
  const allowed = new Set(origins);
  const generationEnabled = Boolean(jobs);
  return async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    const requestId = startHttpResponse(response);
    const fail = (status: number, code: string, message = code) =>
      writeApiError(response, status, { code, message, requestId }, 'application/json');
    try {
      const origin = request.headers.origin;
      if (origin !== undefined && !allowed.has(origin))
        return fail(HTTP_STATUS.FORBIDDEN, 'ORIGIN_DENIED');
      if (origin !== undefined) {
        response.setHeader('access-control-allow-origin', origin);
        response.setHeader('access-control-allow-credentials', 'true');
        response.setHeader('vary', 'Origin');
      }
      const url = new URL(request.url ?? '', 'http://mio.invalid');
      const create = url.pathname === `${BASE}/jobs`;
      const clone = url.pathname === `${BASE}/voices/clone`;
      const records = url.pathname === `${BASE}/records`;
      const job = /^\/api\/v1\/audio\/jobs\/([0-9a-f-]{36})(?:\/(recover|cancel))?$/.exec(
        url.pathname,
      );
      const record = /^\/api\/v1\/audio\/records\/([0-9a-f-]{36})$/.exec(url.pathname);
      const model = url.pathname === `${BASE}/models`;
      const list = url.pathname === `${BASE}/voices`;
      const refresh = url.pathname === `${BASE}/voices/refresh`;
      const match = /^\/api\/v1\/audio\/voices\/([0-9a-f-]{36})$/.exec(url.pathname);
      const preview = /^\/api\/v1\/audio\/voices\/([0-9a-f-]{36})\/preview$/.exec(url.pathname);
      const methods =
        preview || model || list || records || record || (job && !job[2])
          ? ['GET']
          : refresh || create || clone || job
            ? ['POST']
            : match
              ? ['GET', 'PATCH', 'DELETE']
              : null;
      if (!methods) return fail(HTTP_STATUS.NOT_FOUND, 'NOT_FOUND');
      if (request.method === 'OPTIONS') {
        if (!origin) return fail(HTTP_STATUS.FORBIDDEN, 'ORIGIN_REQUIRED');
        response.writeHead(HTTP_STATUS.NO_CONTENT, {
          'access-control-allow-methods': [...methods, 'OPTIONS'].join(', '),
          'access-control-allow-headers': 'Content-Type',
        });
        response.end();
        return;
      }
      if (!methods.includes(request.method ?? '')) {
        response.setHeader('allow', [...methods, 'OPTIONS'].join(', '));
        return fail(HTTP_STATUS.METHOD_NOT_ALLOWED, 'METHOD_NOT_ALLOWED');
      }
      if (!(list || records || model) && url.searchParams.size)
        return fail(HTTP_STATUS.BAD_REQUEST, 'QUERY_INVALID');
      const writing = request.method !== 'GET';
      const deleting = request.method === 'DELETE';
      if (writing && !origin) return fail(HTTP_STATUS.FORBIDDEN, 'ORIGIN_REQUIRED');
      if (
        writing &&
        !deleting &&
        request.headers['content-type']?.split(';')[0]?.trim() !== 'application/json'
      )
        return fail(HTTP_STATUS.UNSUPPORTED_MEDIA_TYPE, 'JSON_REQUIRED');
      const headers = new Headers();
      if (request.headers.cookie) headers.set('cookie', request.headers.cookie);
      const actor = await identity(headers);
      if (!actor) return fail(HTTP_STATUS.UNAUTHORIZED, 'UNAUTHORIZED');
      if (
        deleting &&
        (request.headers['transfer-encoding'] !== undefined ||
          (request.headers['content-length'] !== undefined &&
            request.headers['content-length'] !== '0'))
      )
        return fail(HTTP_STATUS.BAD_REQUEST, 'BODY_INVALID');
      const body = writing && !deleting ? await readJsonBody(request, 160 * 1024) : {};
      const send = (value: unknown, status: number = HTTP_STATUS.OK) => {
        response.writeHead(status, { 'content-type': 'application/json' });
        response.end(JSON.stringify(value));
      };
      if (model) {
        if (!url.searchParams.size) return send({ items: await service.listVoiceModels(actor) });
        const operation = url.searchParams.get('operation');
        if (url.searchParams.size !== 1 || (operation !== 'tts' && operation !== 'clone'))
          return fail(HTTP_STATUS.BAD_REQUEST, 'QUERY_INVALID');
        if (operation === 'tts')
          return send(
            jobs ? await jobs.ttsModelCatalog(actor) : { items: [], defaultModelRef: null },
          );
        return send({ items: jobs ? await jobs.listModels(actor, operation) : [] });
      }
      if (create || clone || job || records || record) {
        if (!jobs) return fail(HTTP_STATUS.SERVICE_UNAVAILABLE, 'AUDIO_UNAVAILABLE');
        if (create || clone) {
          const result = await (create
            ? jobs.create(actor, body, { source: 'workbench' })
            : jobs.clone(actor, body));
          return send(result.job, result.created ? HTTP_STATUS.ACCEPTED : HTTP_STATUS.OK);
        }
        if (job) {
          if (job[2] && Object.keys(body).length)
            return fail(HTTP_STATUS.BAD_REQUEST, 'BODY_INVALID');
          return send(
            job[2] === 'recover'
              ? await jobs.recover(actor, job[1]!)
              : job[2] === 'cancel'
                ? await jobs.cancel(actor, job[1]!)
                : await jobs.get(actor, job[1]!),
          );
        }
        return send(
          records
            ? await jobs.records(actor, url.searchParams)
            : await jobs.record(actor, record![1]!),
        );
      }
      if (preview) {
        if (!service.voices.preview) return fail(404, 'VOICE_NOT_FOUND');
        const file = await service.voices.preview(actor.userId, preview[1]!);
        const bytes = await readOfficialAudio(voiceObjects, file);
        response.writeHead(200, {
          'content-type': 'audio/mpeg',
          'content-length': bytes.length,
          'cache-control': 'private, no-store',
        });
        response.end(bytes);
        return;
      }
      if (list)
        return send(await service.voices.list(actor.userId, url.searchParams, generationEnabled));
      if (refresh) {
        if (
          Object.keys(body).some((key) => key !== 'modelRef') ||
          (body.modelRef !== undefined && typeof body.modelRef !== 'string')
        )
          return fail(HTTP_STATUS.BAD_REQUEST, 'BODY_INVALID');
        return send(await service.voices.refresh(actor.userId, body.modelRef));
      }
      if (request.method === 'GET')
        return send(await service.voices.get(actor.userId, match![1]!, generationEnabled));
      if (deleting) {
        await service.voices.delete(actor.userId, match![1]!);
        response.writeHead(HTTP_STATUS.NO_CONTENT).end();
        return;
      }
      if (Object.keys(body).length !== 1 || typeof body.favorite !== 'boolean')
        return fail(HTTP_STATUS.BAD_REQUEST, 'BODY_INVALID');
      return send(
        await service.voices.favorite(actor.userId, match![1]!, body.favorite, generationEnabled),
      );
    } catch (error) {
      if (
        error instanceof AudioError ||
        error instanceof VoiceError ||
        error instanceof ProviderError ||
        error instanceof RequestBodyError
      ) {
        const { code, message } = error.toPublicError();
        return fail(error.status, code, message);
      }
      return fail(HTTP_STATUS.SERVICE_UNAVAILABLE, 'VOICE_UNAVAILABLE');
    }
  };
}
