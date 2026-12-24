import { draftMarker } from './legacy-composition.ts';
import { HttpError } from '@mio/foundation/errors';
import { readJsonBody } from './http-request.ts';
import { MAX_DOCUMENT_REQUEST_BYTES } from './canvas/document.ts';
import { readLegacyCanvas } from './legacy-canvases.ts';
import { sendLegacyVideo } from './legacy-video.ts';
import { openLegacyProjectStore } from './legacy-project-store.ts';
import { HTTP_STATUS } from '@mio/foundation/http-status';
import { isUuidV4 } from '@mio/foundation/identifiers';
import { readRehearsalMedia, streamRehearsalAsset, validDigest } from './legacy-media-files.ts';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { matchesLegacySession } from './auth/legacy-session.ts';
import type { Authentication } from './auth/service.ts';
import { startHttpResponse, writeApiError } from './http-response.ts';
import {
  allowJsonWrite,
  allowRouteMethod,
  applyAllowedOrigin,
  replyToPreflight,
} from './http-route-guard.ts';

// Older generated assets use stable v5 IDs. Keep v4-only routing for projects and canvases.
function isLegacyAssetId(id: string) {
  return (
    isUuidV4(id) || /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(id)
  );
}

export async function openLegacyProjects(
  databaseURL: string,
  identity: Authentication['identity'],
  origins: readonly string[],
  rehearsalMediaRoot?: string,
) {
  const allowed = new Set(origins);
  const store = await openLegacyProjectStore(databaseURL);
  async function handler(request: IncomingMessage, response: ServerResponse) {
    const requestId = startHttpResponse(response);
    const fail = (status: number, code: string) =>
      writeApiError(response, status, { code, message: code, requestId }, 'application/json');
    try {
      if (!applyAllowedOrigin(request, response, allowed, fail)) return;
      const url = new URL(request.url ?? '/', 'http://mio.invalid');
      const usage = url.pathname === '/api/users/me/storage-usage';
      const popup = url.pathname === '/api/announcements/latest-popup';
      const mark = /^\/api\/announcements\/([^/]+)\/read$/.exec(url.pathname);
      if (mark && !isUuidV4(mark[1] ?? '')) return fail(HTTP_STATUS.NOT_FOUND, 'NOT_FOUND');
      const inbox =
        url.pathname === '/api/notifications' || url.pathname === '/api/notifications/unread-count';
      const providers = url.pathname === '/api/providers';
      const models = url.pathname === '/api/models' || url.pathname === '/api/models/version';
      const canvas = /^\/api\/canvas-documents(?:\/([^/]+)(\/share|\/resolve-assets)?)?$/.exec(
        url.pathname,
      );
      const assetPage = url.pathname === '/api/assets';
      const asset = /^\/api\/assets\/([^/]+)(\/file|\/composition-preview|\/waveform)?$/.exec(
        url.pathname,
      );
      const match =
        /^\/api\/projects(?:\/([^/]+)(?:\/(?:(episodes|compositions|storyboards)|cover\/(original|thumbnail)|compositions\/([^/]+)\/output|storyboards\/([^/]+)\/media-candidates(?:\/([^/]+)\/download)?|episodes\/([^/]+)\/start-edit|compositions\/([^/]+)))?)?$/.exec(
          url.pathname,
        );
      const id = match?.[1];
      const outputId = match?.[4];
      const storyboardId = match?.[5];
      const downloadId = match?.[6];
      const startEdit = match?.[7];
      const saveId = match?.[8];
      if (
        (canvas?.[1] !== undefined && !isUuidV4(canvas[1])) ||
        (!usage &&
          !popup &&
          !mark &&
          !inbox &&
          !providers &&
          !models &&
          !assetPage &&
          !match &&
          !canvas &&
          !isLegacyAssetId(asset?.[1] ?? '')) ||
        (saveId !== undefined && !isUuidV4(saveId)) ||
        (startEdit !== undefined && !isUuidV4(startEdit)) ||
        (downloadId !== undefined && !isUuidV4(downloadId)) ||
        (storyboardId !== undefined && !isUuidV4(storyboardId)) ||
        (outputId !== undefined && !isUuidV4(outputId)) ||
        (id !== undefined && !isUuidV4(id))
      )
        return fail(HTTP_STATUS.NOT_FOUND, 'NOT_FOUND');
      const methods = saveId
        ? ['PATCH']
        : startEdit || canvas?.[2] === '/resolve-assets'
          ? ['POST']
          : mark
            ? ['POST']
            : canvas?.[1] && !canvas[2]
              ? ['GET', 'PATCH']
              : ['GET'];
      if (request.method === 'OPTIONS') return replyToPreflight(request, response, methods, fail);
      if (!allowRouteMethod(request, response, methods, fail)) return;
      const headers = new Headers({ cookie: request.headers.cookie ?? '' });
      const actor = await identity(headers);
      if (request.headers.authorization !== undefined)
        headers.set('authorization', request.headers.authorization);
      if (
        !actor ||
        (headers.has('authorization') && !matchesLegacySession(headers, actor.sessionId))
      )
        return fail(HTTP_STATUS.UNAUTHORIZED, 'UNAUTHORIZED');

      if (startEdit && id) {
        if (!allowJsonWrite(request, fail)) return;
        const payload = await readJsonBody(request, 8192, true);
        if (Object.keys(payload).length) return fail(HTTP_STATUS.BAD_REQUEST, 'INVALID_INPUT');
        const episode = await store.startEdit(actor.userId, id, startEdit);
        if (!episode) return fail(HTTP_STATUS.NOT_FOUND, 'EPISODE_NOT_FOUND');
        if (episode.status !== 'editing' && episode.status !== 'edited')
          return fail(HTTP_STATUS.CONFLICT, 'EPISODE_STORYBOARD_REQUIRED');
        response.writeHead(HTTP_STATUS.OK, {
          'content-type': 'application/json',
          'cache-control': 'private, no-store',
        });
        response.end(JSON.stringify(episode));
        return;
      }
      if (usage) {
        const data = await store.storageUsage(actor.userId);
        if (!data) return fail(HTTP_STATUS.SERVICE_UNAVAILABLE, 'STORAGE_USAGE_UNAVAILABLE');
        response.writeHead(HTTP_STATUS.OK, {
          'content-type': 'application/json',
          'cache-control': 'private, no-store',
        });
        response.end(JSON.stringify(data));
        return;
      }
      if (popup || mark) {
        if (mark && !request.headers.origin) return fail(HTTP_STATUS.FORBIDDEN, 'ORIGIN_REQUIRED');
        const force = (url.searchParams.get('force') ?? 'false').toLowerCase();
        if (
          popup &&
          !['true', '1', 'yes', 'on', 't', 'y', 'false', '0', 'no', 'off', 'f', 'n'].includes(force)
        )
          return fail(HTTP_STATUS.BAD_REQUEST, 'INVALID_INPUT');
        if (mark?.[1] && !(await store.markAnnouncement(actor.userId, mark[1])))
          return fail(HTTP_STATUS.NOT_FOUND, 'ANNOUNCEMENT_NOT_FOUND');
        const result = mark
          ? { ok: true, id: mark[1] }
          : {
              announcement: await store.latestPopup(
                actor.userId,
                ['true', '1', 'yes', 'on', 't', 'y'].includes(force),
              ),
            };
        response.writeHead(HTTP_STATUS.OK, {
          'content-type': 'application/json',
          'cache-control': 'private, no-store',
        });
        response.end(JSON.stringify(result));
        return;
      }
      if (inbox || providers) {
        let data: unknown;
        if (providers) data = await store.providers(actor.userId);
        else if (url.pathname.endsWith('/unread-count'))
          data = await store.unreadCount(actor.userId);
        else {
          const page = Number(url.searchParams.get('page') ?? 1);
          const size = Number(url.searchParams.get('page_size') ?? 20);
          const type = url.searchParams.get('type') || null;
          const read = url.searchParams.get('is_read')?.toLowerCase();
          const yes = ['true', '1', 'yes', 'on', 't', 'y'];
          if (
            !Number.isInteger(page) ||
            page < 1 ||
            !Number.isInteger(size) ||
            size < 1 ||
            size > 100 ||
            !Number.isSafeInteger(page * size) ||
            type?.includes('\0') ||
            (read !== undefined &&
              !yes.includes(read) &&
              !['false', '0', 'no', 'off', 'f', 'n'].includes(read))
          )
            return fail(HTTP_STATUS.BAD_REQUEST, 'INVALID_INPUT');
          const offset = (page - 1) * size;
          const result = await store.notifications(
            actor.userId,
            type,
            read === undefined ? null : yes.includes(read),
            size,
            offset,
          );
          const more = offset + result.list.length < result.total;
          data = {
            ...result,
            has_more: more,
            hasMore: more,
            page,
            page_size: size,
            pageSize: size,
          };
        }
        response.writeHead(HTTP_STATUS.OK, {
          'content-type': 'application/json',
          'cache-control': 'private, no-store',
        });
        response.end(JSON.stringify(data));
        return;
      }
      if (models) {
        const flag = (url.searchParams.get('available_only') ?? 'false').toLowerCase();
        const category = url.searchParams.get('category') || null;
        if (
          !['true', 'false', '1', '0', 'yes', 'no', 'on', 'off'].includes(flag) ||
          category?.includes('\0')
        )
          return fail(HTTP_STATUS.BAD_REQUEST, 'INVALID_INPUT');
        const versionOnly = url.pathname.endsWith('/version');
        const catalog = await store.modelCatalog(
          actor.userId,
          category,
          versionOnly,
          ['true', '1', 'yes', 'on'].includes(flag),
        );
        if (!catalog) return fail(HTTP_STATUS.SERVICE_UNAVAILABLE, 'MODEL_CATALOG_UNAVAILABLE');
        response.writeHead(HTTP_STATUS.OK, {
          'content-type': 'application/json',
          'cache-control': 'private, no-store',
          'X-Models-Version': String(catalog.models_version),
        });
        response.end(
          JSON.stringify(versionOnly ? { models_version: catalog.models_version } : catalog.items),
        );
        return;
      }
      if (canvas?.[1] && canvas[2] === '/resolve-assets') {
        if (!allowJsonWrite(request, fail)) return;
        const body = await readJsonBody(request, 64 * 1024, true);
        const ids = body.asset_ids === undefined ? [] : body.asset_ids;
        const live = body.live_material_asset_ids === undefined ? [] : body.live_material_asset_ids;
        if (
          !Array.isArray(ids) ||
          !Array.isArray(live) ||
          [...ids, ...live].some((id) => typeof id !== 'string' || !isLegacyAssetId(id))
        )
          return fail(HTTP_STATUS.BAD_REQUEST, 'INVALID_INPUT');
        if (new Set([...ids, ...live]).size > 200)
          return fail(422, 'CANVAS_RESOLVE_ASSET_LIMIT_EXCEEDED');
        const items = await store.resolveCanvasAssets(actor.userId, canvas[1], [
          ...new Set<string>(ids),
        ]);
        if (!items) return fail(HTTP_STATUS.NOT_FOUND, 'CANVAS_NOT_FOUND');
        if (live.length)
          return fail(HTTP_STATUS.CONFLICT, 'CANVAS_LIVE_MATERIAL_MIGRATION_PENDING');
        const resolved = items.map((item) => {
          const ready = item.asset_type !== null && !!rehearsalMediaRoot;
          const file = ready ? '/api/assets/' + item.asset_id + '/file' : null;
          const type = ready ? item.asset_type : 'image';
          return {
            asset_id: item.asset_id,
            media_type: type,
            title: ready ? item.name?.trim() || '未命名资产' : '',
            thumbnail_url: type === 'image' ? file : null,
            preview_url: file,
            preview_variant: type === 'image' ? 'original' : null,
            playback_variant: type === 'video' ? 'original' : null,
            poster_url: null,
            original_url: file,
            download_url: file,
            width: null,
            height: null,
            duration_ms: null,
            transcript: type === 'audio' ? item.prompt : null,
            availability: ready
              ? 'ready'
              : item.forbidden
                ? 'forbidden'
                : item.known
                  ? 'unavailable'
                  : 'missing',
          };
        });
        response.writeHead(HTTP_STATUS.OK, {
          'content-type': 'application/json',
          'cache-control': 'private, no-store',
        });
        response.end(
          JSON.stringify({
            items: resolved,
            live_material_items: [],
            missing_ids: resolved
              .filter((x) => x.availability === 'missing')
              .map((x) => x.asset_id),
            forbidden_ids: resolved
              .filter((x) => x.availability === 'forbidden')
              .map((x) => x.asset_id),
          }),
        );
        return;
      }
      if (canvas?.[1] && canvas[2]) {
        const status = await store.shareStatus(actor.userId, canvas[1]);
        if (!status) return fail(HTTP_STATUS.NOT_FOUND, 'CANVAS_NOT_FOUND');
        if (status.pending) return fail(HTTP_STATUS.CONFLICT, 'CANVAS_SHARE_MIGRATION_PENDING');
        response.writeHead(HTTP_STATUS.OK, {
          'content-type': 'application/json',
          'cache-control': 'private, no-store',
        });
        response.end(
          JSON.stringify({
            canvas_id: canvas[1],
            share_enabled: false,
            share_token: null,
            share_path: null,
            share_enabled_at: null,
          }),
        );
        return;
      }
      if (canvas?.[1] && request.method === 'PATCH') {
        if (!allowJsonWrite(request, fail)) return;
        const body = await readJsonBody(request, MAX_DOCUMENT_REQUEST_BYTES, true);
        const result = await store.patchCanvas(actor.userId, canvas[1], body);
        response.writeHead(HTTP_STATUS.OK, { 'content-type': 'application/json' });
        response.end(JSON.stringify(result));
        return;
      }
      if (canvas)
        return await readLegacyCanvas(
          store,
          actor.userId,
          canvas[1],
          url.searchParams,
          response,
          fail,
        );
      if (assetPage) {
        const params = url.searchParams;
        const project = params.get('project_id');
        const kind = params.get('asset_type');
        const limit = Number(params.get('limit') ?? 100);
        const offset = Number(params.get('offset') ?? 0);
        if (
          !project ||
          !isUuidV4(project) ||
          params.get('scope') !== 'project' ||
          params.get('category') !== 'storyboard' ||
          !kind ||
          !['image', 'video', 'audio'].includes(kind) ||
          !['false', '0'].includes(params.get('include_deleted') ?? 'false') ||
          params.has('cursor') ||
          !Number.isSafeInteger(offset) ||
          offset < 0 ||
          !Number.isInteger(limit) ||
          limit < 1 ||
          limit > 200
        )
          return fail(HTTP_STATUS.BAD_REQUEST, 'INVALID_INPUT');
        const page = await store.projectStoryboardAssets(
          actor.userId,
          project,
          kind,
          limit,
          offset,
        );
        if (!page) return fail(HTTP_STATUS.NOT_FOUND, 'PROJECT_NOT_FOUND');
        if (page.items.length && !rehearsalMediaRoot)
          return fail(HTTP_STATUS.SERVICE_UNAVAILABLE, 'ASSET_UNAVAILABLE');
        const list = page.items.map((item) => {
          const file_url =
            '/api/projects/' +
            project +
            '/storyboards/' +
            item.storyboard_id +
            '/media-candidates/' +
            item.candidate_id +
            '/download';
          return {
            id: item.id,
            project_id: project,
            scope: 'project',
            category: 'storyboard',
            asset_type: kind,
            name: item.name,
            file_url,
            thumbnail_url: kind === 'image' ? file_url : null,
          };
        });
        response.writeHead(HTTP_STATUS.OK, {
          'content-type': 'application/json',
          'cache-control': 'private, no-store',
        });
        response.end(
          JSON.stringify({
            list,
            total: page.total,
            has_more: offset + list.length < page.total,
            next_cursor: null,
          }),
        );
        return;
      }
      if (asset?.[1] && (asset[2] === '/composition-preview' || asset[2] === '/waveform')) {
        const info = await store.editorMedia(actor.userId, asset[1]);
        if (!info || !rehearsalMediaRoot) return fail(HTTP_STATUS.NOT_FOUND, 'ASSET_NOT_FOUND');
        if (!info.waveform) return fail(HTTP_STATUS.SERVICE_UNAVAILABLE, 'MEDIA_INFO_UNAVAILABLE');
        const identity = { asset_id: asset[1], asset_type: info.asset_type };
        if (asset[2] === '/waveform') {
          response.writeHead(HTTP_STATUS.OK, {
            'content-type': 'application/json',
            'cache-control': 'private, no-store',
          });
          response.end(JSON.stringify({ ...info.waveform, ...identity }));
          return;
        }
        if (info.asset_type === 'audio')
          return fail(422, 'COMPOSITION_PREVIEW_ASSET_TYPE_UNSUPPORTED');
        if (!info.source) return fail(HTTP_STATUS.SERVICE_UNAVAILABLE, 'MEDIA_INFO_UNAVAILABLE');
        const file = info.candidate_id
          ? '/api/projects/' +
            info.project_id +
            '/storyboards/' +
            info.storyboard_id +
            '/media-candidates/' +
            info.candidate_id +
            '/download'
          : '/api/assets/' + asset[1] + '/file';
        const image = info.asset_type === 'image';
        response.writeHead(HTTP_STATUS.OK, {
          'content-type': 'application/json',
          'cache-control': 'private, no-store',
        });
        response.end(
          JSON.stringify({
            ...identity,
            source_version: info.version,
            source: info.source,
            poster_url: null,
            original_image_url: image ? file : null,
            original_image_expires_at: null,
            preview: image
              ? null
              : {
                  ...info.source,
                  status: 'ready',
                  url: file,
                  expires_at: null,
                  mime_type: info.content_type,
                  size_bytes: Number(info.size),
                  error: null,
                },
          }),
        );
        return;
      }
      if (asset?.[1]) {
        const row = await store.asset(actor.userId, asset[1]);
        if (!row || !rehearsalMediaRoot) return fail(HTTP_STATUS.NOT_FOUND, 'ASSET_NOT_FOUND');
        const { sha256, content_type, size, ...detail } = row;
        if (asset[2]) {
          if (
            !(await streamRehearsalAsset(
              rehearsalMediaRoot,
              sha256,
              Number(size),
              content_type,
              response,
              request.headers.range,
            ))
          )
            return fail(HTTP_STATUS.SERVICE_UNAVAILABLE, 'ASSET_UNAVAILABLE');
          return;
        }
        const file_url = '/api/assets/' + detail.id + '/file';
        response.writeHead(HTTP_STATUS.OK, { 'content-type': 'application/json' });
        response.end(
          JSON.stringify({
            ...detail,
            file_url,
            thumbnail_url: detail.asset_type === 'image' ? file_url : null,
          }),
        );
        return;
      }
      if (!match) return fail(HTTP_STATUS.NOT_FOUND, 'NOT_FOUND');
      const variant = match[3];
      const params = url.searchParams;
      const boardsPage = match[2] === 'storyboards';
      const limit = boardsPage
        ? Number(params.get('limit') ?? 100)
        : id
          ? 1
          : Number(params.get('limit') ?? 50);
      const offset = id && !boardsPage ? 0 : Number(params.get('offset') ?? 0);
      const type = id ? null : params.get('project_type') || null;
      const search = id ? null : params.get('search');
      if (
        !Number.isInteger(limit) ||
        limit < 1 ||
        limit > 200 ||
        !Number.isSafeInteger(offset) ||
        offset < 0 ||
        (type && type.length > 50) ||
        search?.includes('\0')
      )
        return fail(HTTP_STATUS.BAD_REQUEST, 'INVALID_INPUT');
      const { rows } = await store.read(
        actor.userId,
        id ?? null,
        type,
        search,
        boardsPage ? 1 : limit,
        boardsPage ? 0 : offset,
      );
      if (id && !rows.length) return fail(HTTP_STATUS.NOT_FOUND, 'PROJECT_NOT_FOUND');
      if (id && storyboardId) {
        const page = await store.storyboardCandidates(actor.userId, id, storyboardId);
        if (!page) return fail(HTTP_STATUS.NOT_FOUND, 'STORYBOARD_NOT_FOUND');
        if (!page.current || !page.complete || (!rehearsalMediaRoot && page.items.length > 0))
          return fail(HTTP_STATUS.CONFLICT, 'STORYBOARD_MEDIA_MIGRATION_PENDING');
        if (downloadId) {
          const file = page.items.find((item) => item.id === downloadId);
          if (!file?.asset_id || !rehearsalMediaRoot)
            return fail(HTTP_STATUS.NOT_FOUND, 'ASSET_NOT_FOUND');
          if (
            !(await streamRehearsalAsset(
              rehearsalMediaRoot,
              file.sha256,
              Number(file.size),
              file.content_type,
              response,
              request.headers.range,
            ))
          )
            return fail(HTTP_STATUS.SERVICE_UNAVAILABLE, 'ASSET_UNAVAILABLE');
          return;
        }
        const candidates = page.items.map((item) => {
          const { asset_id } = item;
          const info = {
            id: item.id,
            storyboard_id: item.storyboard_id,
            media_type: item.media_type,
            source: item.source,
            is_finalized: item.is_finalized,
            created_at: item.created_at,
          };
          if (asset_id === null)
            return {
              ...info,
              url: '',
              download_url: '',
              thumbnail_url: null,
              poster_url: null,
              metadata: { availability: 'unavailable', reason: 'legacy_video_image_only' },
            };
          const download =
            '/api/projects/' +
            id +
            '/storyboards/' +
            storyboardId +
            '/media-candidates/' +
            item.id +
            '/download';
          const url = item.scope === 'project' ? download : '/api/assets/' + asset_id + '/file';
          return {
            ...info,
            url,
            download_url: download,
            thumbnail_url: item.media_type === 'image' ? url : null,
            poster_url: null,
            metadata: { asset_id },
          };
        });
        response.writeHead(HTTP_STATUS.OK, {
          'content-type': 'application/json',
          'cache-control': 'private, no-store',
        });
        response.end(JSON.stringify(candidates));
        return;
      }
      if (id && match[2] === 'storyboards') {
        const ep = params.get('episode_id') || null;
        const flag = (params.get('include_gen_params') ?? 'false').toLowerCase();
        if (
          !['true', 'false', '1', '0', 'yes', 'no', 'on', 'off', 't', 'f', 'y', 'n'].includes(flag)
        )
          return fail(HTTP_STATUS.BAD_REQUEST, 'INVALID_INPUT');
        const boards =
          ep && !isUuidV4(ep)
            ? []
            : await store.storyboards(
                actor.userId,
                id,
                ep,
                limit,
                offset,
                ['true', '1', 'yes', 'on', 't', 'y'].includes(flag),
              );
        if (boards.some((x) => !x.matches))
          return fail(HTTP_STATUS.CONFLICT, 'STORYBOARD_MIGRATION_PENDING');
        response.writeHead(HTTP_STATUS.OK, {
          'content-type': 'application/json',
          'cache-control': 'private, no-store',
        });
        response.end(JSON.stringify(boards.map((x) => x.board)));
        return;
      }
      if (id && (match[2] === 'compositions' || outputId || saveId)) {
        if (saveId) {
          if (!allowJsonWrite(request, fail)) return;
          const marker = request.headers.cookie
            ?.split(';')
            .map((v) => v.trim())
            .find((v) => v.startsWith('mio_draft='))
            ?.slice('mio_draft='.length);
          await store.saveComposition(
            actor.userId,
            actor.sessionId,
            id,
            saveId,
            marker,
            await readJsonBody(request, 2 * 1024 * 1024, true),
          );
        }
        const episode = outputId || saveId ? null : params.get('episode_id') || null;
        const drafts =
          episode && !isUuidV4(episode)
            ? []
            : await store.compositions(actor.userId, id, episode, outputId ?? saveId ?? null);
        if (!drafts) return fail(HTTP_STATUS.NOT_FOUND, 'EPISODE_NOT_FOUND');
        if (drafts.some((d) => !d.current))
          return fail(HTTP_STATUS.CONFLICT, 'COMPOSITION_REVISION_CHANGED');
        if (outputId) {
          const digest = drafts[0]?.output_sha256;
          if (!rehearsalMediaRoot || !digest)
            return fail(HTTP_STATUS.NOT_FOUND, 'OUTPUT_NOT_FOUND');
          const video = await readRehearsalMedia(rehearsalMediaRoot, digest);
          if (video?.mime !== 'video/mp4')
            return fail(HTTP_STATUS.SERVICE_UNAVAILABLE, 'OUTPUT_UNAVAILABLE');
          return sendLegacyVideo(response, video.bytes, request.headers.range);
        }
        if (saveId && !drafts.length) return fail(HTTP_STATUS.NOT_FOUND, 'COMPOSITION_NOT_FOUND');
        const cookies: string[] = [];
        const items = drafts.map(({ output_sha256, current, revision, ...draft }) => {
          cookies.push(
            'mio_draft=' +
              draftMarker(actor.sessionId, draft.id, revision) +
              '; Path=/api/projects/' +
              id +
              '/compositions/' +
              draft.id +
              '; HttpOnly; SameSite=Strict',
          );
          return {
            ...draft,
            output_url:
              current && rehearsalMediaRoot && output_sha256
                ? '/api/projects/' + id + '/compositions/' + draft.id + '/output'
                : null,
          };
        });
        if (cookies.length) response.setHeader('set-cookie', cookies);
        response.setHeader('cache-control', 'private, no-store');
        response.writeHead(HTTP_STATUS.OK, { 'content-type': 'application/json' });
        response.end(JSON.stringify(saveId ? items[0] : items));
        return;
      }
      if (id && match[2] === 'episodes') {
        const result = await store.episodes(actor.userId, id);
        response.writeHead(HTTP_STATUS.OK, { 'content-type': 'application/json' });
        response.end(JSON.stringify(result.rows));
        return;
      }
      if (variant === 'original' || variant === 'thumbnail') {
        const hash = rows[0]?.[variant];
        if (!rehearsalMediaRoot || !hash || !validDigest.test(hash))
          return fail(HTTP_STATUS.NOT_FOUND, 'COVER_NOT_FOUND');
        const image = await readRehearsalMedia(rehearsalMediaRoot, hash);
        if (!image || !image.mime.startsWith('image/'))
          return fail(HTTP_STATUS.SERVICE_UNAVAILABLE, 'COVER_UNAVAILABLE');
        const { bytes, mime } = image;
        response.writeHead(HTTP_STATUS.OK, {
          'content-type': mime,
          'cross-origin-resource-policy': 'same-origin',
        });
        response.end(bytes);
        return;
      }
      const items = rows.map(({ original, thumbnail, ...project }) => {
        const base = '/api/projects/' + project.id + '/cover/';
        return {
          ...project,
          cover_url:
            rehearsalMediaRoot && original && validDigest.test(original) ? base + 'original' : null,
          cover_thumbnail_url:
            rehearsalMediaRoot && thumbnail && validDigest.test(thumbnail)
              ? base + 'thumbnail'
              : null,
        };
      });
      response.writeHead(HTTP_STATUS.OK, { 'content-type': 'application/json' });
      response.end(JSON.stringify(id ? items[0] : items));
    } catch (error) {
      if (error instanceof HttpError && !response.headersSent)
        return fail(error.status, error.code);
      if (response.headersSent || response.destroyed) {
        response.destroy();
        return;
      }
      fail(HTTP_STATUS.SERVICE_UNAVAILABLE, 'LEGACY_PROJECTS_UNAVAILABLE');
    }
  }
  return { handler, close: store.close };
}
