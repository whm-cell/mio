import { HttpError } from '@mio/foundation/errors';
import { HTTP_STATUS } from '@mio/foundation/http-status';
import { epochMs } from '@mio/foundation/time';
import { readClipExportPolicy } from '../assets/config.ts';
import { waitForObjectHead, type AssetObjectStore } from '../assets/contracts.ts';
import { startClipExportWorker, type ClipMedia } from './clip-export-worker.ts';
import { admitClipExport, readClipExport, type ExportInput } from './clip-export-store.ts';
import { CanvasError } from './contracts.ts';
import type { CanvasStore } from './store.ts';

const messages: Record<string, string> = {
  NODE_NOT_FOUND: '剪辑节点不存在，请刷新画布后重试',
  CANVAS_NOT_FOUND: '画布不存在或无权访问',
  CANVAS_GRANTED_MEDIA_READ_ONLY: '时间线中有只读素材，请替换为有权导出的原件',
  CANVAS_VIDEO_MATERIAL_UNSUPPORTED: '时间线中有不支持导出的认证素材，请替换后重试',
  COMPOSITION_MEDIA_REQUIRED: '请先将视频、图片或音频放入时间线',
  REVISION_CONFLICT: '画布版本已变更，请保存最新剪辑后重试',
  UPSTREAM_RESULT_CHANGED: '素材版本已变更，请核对时间线并重新保存',
  REQUEST_CONFLICT: '此请求编号已用于其他导出参数',
  CLIP_SOURCE_UNAVAILABLE: '时间线素材不可用，请检查原件和下载权限后重试',
  CLIP_RENDER_FAILED: '成片合成失败，请检查素材后重试',
  JIANYING_ASSET_UNAVAILABLE: '素材缺失或媒体检测失败，请检查原件后重试',
  JIANYING_EXPORT_TOO_LARGE: '剪映工程包超过大小限制，请减少素材或缩短时间线',
  JIANYING_SOURCE_WINDOW_INVALID: '片段裁剪范围超出原素材时长，请检查时间线',
  JIANYING_TIMELINE_INVALID: '剪映不支持当前时间线，请检查片段时长和位置',
  JIANYING_PROBE_UNKNOWN: '素材检测未能完成，请稍后重试',
  JIANYING_ARCHIVE_MISMATCH: '剪映工程包校验失败，请重新导出',
  CLIP_PACKAGE_FAILED: '剪映工程打包失败，请检查素材后重试',
  CLIP_EXPORT_STORAGE_UNAVAILABLE: '导出文件暂时不可用，请稍后重试',
};

function expired(kind: ExportInput['kind']): never {
  throw new CanvasError(HTTP_STATUS.GONE, 'CLIP_EXPORT_EXPIRED', undefined, {
    publicMessage: kind === 'mp4' ? '成片已过期，请重新导出' : '剪映工程包已过期，请重新导出',
  });
}

export function startClipExports(
  store: CanvasStore,
  objects: AssetObjectStore,
  media: () => ClipMedia | undefined,
  env: NodeJS.ProcessEnv,
) {
  const { urlSeconds, retentionSeconds } = readClipExportPolicy(env);
  const worker = startClipExportWorker(store, objects, media, retentionSeconds);

  async function get(owner: string, canvasId: string, kind: ExportInput['kind'], jobId: string) {
    const row = await readClipExport(store, owner, canvasId, kind, jobId);
    const { status } = row;
    if (status === 'failed') {
      const code = row.error_code!;
      return { jobId, status, error: { code, message: messages[code] ?? '导出失败，请重试' } };
    }
    if (status !== 'succeeded') return { jobId, status };
    const remaining = () => Math.floor((row.expires_at!.getTime() - epochMs()) / 1000);
    const key = row.raw_key;
    if (!key || remaining() < 1) expired(kind);
    const signal = AbortSignal.timeout(5000);
    const head = await waitForObjectHead(() => objects.head(key, signal), signal).catch(
      (error: unknown) => {
        if (error && typeof error === 'object' && 'statusCode' in error && error.statusCode === 404)
          expired(kind);
        throw new CanvasError(HTTP_STATUS.SERVICE_UNAVAILABLE, 'CANVAS_STORAGE_UNAVAILABLE');
      },
    );
    if (
      head.etag !== row.source_etag ||
      head.size !== Number(row.size_bytes) ||
      row.content_type !== (kind === 'mp4' ? 'video/mp4' : 'application/zip') ||
      (head.contentType && head.contentType !== row.content_type)
    )
      expired(kind);
    const ttl = Math.min(remaining(), urlSeconds);
    if (ttl < 1) expired(kind);
    return {
      jobId,
      status,
      filename: row.filename,
      downloadUrl: objects.downloadUrl(key, row.filename, ttl),
    };
  }

  return {
    async create(owner: string, canvasId: string, requestId: string, input: ExportInput) {
      const available = Boolean(media() && (input.kind === 'mp4' || objects.putArchive));
      const { created, jobId } = await admitClipExport(
        store,
        owner,
        canvasId,
        requestId,
        input,
        available,
      ).catch((error: unknown) => {
        if (!(error instanceof HttpError)) throw error;
        const code = error.code === 'ASSET_NOT_FOUND' ? 'CLIP_SOURCE_UNAVAILABLE' : error.code;
        const publicMessage = messages[code];
        if (!publicMessage) throw error;
        const status = code === 'CLIP_SOURCE_UNAVAILABLE' ? HTTP_STATUS.CONFLICT : error.status;
        throw new HttpError(status, code, undefined, { publicMessage });
      });
      // A replay re-authorizes the current canvas and re-signs only the original file.
      if (!created) return get(owner, canvasId, input.kind, jobId);
      worker.wake();
      return { jobId, status: 'queued' };
    },
    get,
    close: worker.close,
  };
}
