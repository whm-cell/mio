import type { VideoDriver } from '../../../generations/video/contracts.ts';
import type { VideoQueryResult, VideoResultSource } from '../../../generations/video/execution.ts';
import { sanitizePublicMessage } from '../../outbound/public-error.ts';
import { object, operationPath, parseVideoMediaUrl, TASK_ID, ONELINK_ORIGIN } from './shared.ts';

const invalid: VideoQueryResult = { state: 'failed', code: 'VIDEO_RESPONSE_INVALID' };
const identityInvalid: VideoQueryResult = {
  state: 'unknown',
  code: 'VIDEO_QUERY_IDENTITY_INVALID',
};
const statusUnknown: VideoQueryResult = { state: 'unknown', code: 'VIDEO_QUERY_STATUS_UNKNOWN' };
const KLING_TASK_FIELDS = [
  'task_id',
  'task_status',
  'task_status_msg',
  'task_info',
  'task_result',
  'watermark_info',
  'final_unit_deduction',
  'final_balance_deduction',
  'created_at',
  'updated_at',
];

export function submissionTask(
  driver: VideoDriver,
  data: Record<string, unknown>,
  providerKind: 'onelink' | 'custom' = 'onelink',
): string | undefined {
  if (driver === 'veo-videos') return operationPath(data.name, providerKind);
  const inner = object(data.data);
  const output = object(data.output);
  const id =
    driver === 'kling-videos'
      ? inner.task_id
      : driver === 'wanxiang-videos'
        ? output.task_id
        : driver === 'happyhorse-videos'
          ? (output.task_id ?? data.task_id)
          : (data.id ?? data.task_id ?? inner.id ?? inner.task_id);
  if (driver === 'kling-videos' && data.code !== 0) return;
  return typeof id === 'string' && TASK_ID.test(id) ? id : undefined;
}

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function failed(
  key: string | null,
  message: unknown,
  upstreamStatus?: unknown,
  upstreamErrorCode?: unknown,
): VideoQueryResult {
  const code = nonEmptyString(upstreamErrorCode);
  const publicMessage = key === null ? undefined : sanitizePublicMessage(message, [key]);
  return {
    state: 'failed',
    code: 'VIDEO_UPSTREAM_FAILED',
    ...(publicMessage ? { publicMessage } : {}),
    ...(typeof upstreamStatus === 'string' ? { upstreamStatus } : {}),
    ...(code !== undefined ? { upstreamErrorCode: code } : {}),
  };
}

function returned(values: unknown[]): VideoQueryResult {
  if (!values.length || values.length > 16) return invalid;
  const videos = values.map<VideoResultSource>((value) => {
    const url = parseVideoMediaUrl(value);
    return url ? { url: url.href } : { errorCode: 'VIDEO_RESULT_INVALID' };
  });
  return videos.some((video) => 'url' in video) ? { state: 'returned', videos } : invalid;
}

function identityConflicts(expectedId: string, ids: unknown[]): boolean {
  return ids.some((id) => id !== undefined && id !== expectedId);
}

function ark(
  data: Record<string, unknown>,
  expectedId: string,
  key: string | null,
): VideoQueryResult {
  const inner = object(data.data);
  const task = typeof data.status === 'string' ? data : inner;
  if (
    (task.id ?? task.task_id) !== expectedId ||
    identityConflicts(expectedId, [data.id, data.task_id, inner.id, inner.task_id])
  )
    return identityInvalid;
  if (['queued', 'pending', 'running', 'processing'].includes(String(task.status)))
    return { state: 'processing' };
  if (['failed', 'cancelled', 'canceled', 'expired'].includes(String(task.status))) {
    const { message, code } = object(task.error);
    return failed(key, message, task.status, code);
  }
  if (task.status !== 'succeeded') return invalid;
  return returned([object(task.content).video_url]);
}

function kling(
  data: Record<string, unknown>,
  expectedId: string,
  key: string | null,
): VideoQueryResult {
  const task = object(data.data);
  const { code, task_id: envelopeId } = data;
  const hasTask = KLING_TASK_FIELDS.some(
    (field) =>
      Object.hasOwn(task, field) || (field.startsWith('task_') && Object.hasOwn(data, field)),
  );
  if (
    ((code === 0 || hasTask) && task.task_id !== expectedId) ||
    (envelopeId !== undefined && envelopeId !== expectedId)
  )
    return identityInvalid;
  if (!Number.isInteger(code)) return invalid;
  if (code !== 0) return failed(key, data.message, undefined, String(code));
  const status = task.task_status;
  if (typeof status !== 'string' || !status.trim()) return invalid;
  const inFlight = /^[A-Z_]+$/.test(status) ? status.toLowerCase() : status;
  if (
    [
      'created',
      'not_start',
      'submitted',
      'queued',
      'queueing',
      'in_progress',
      'processing',
      'running',
    ].includes(inFlight)
  )
    return { state: 'processing' };
  if (['failed', 'cancelled', 'canceled'].includes(status))
    return failed(key, task.task_status_msg, status);
  if (status !== 'succeed') return statusUnknown;
  const videos = object(task.task_result).videos;
  return Array.isArray(videos) ? returned(videos.map((video) => object(video).url)) : invalid;
}

function vidu(
  data: Record<string, unknown>,
  expectedId: string,
  key: string | null,
): VideoQueryResult {
  // Vidu may omit the task ID. IDs inside creations are scoped to the output.
  if (identityConflicts(expectedId, [data.id, data.task_id])) return identityInvalid;
  if (['created', 'queueing', 'queued', 'processing', 'running'].includes(String(data.state)))
    return { state: 'processing' };
  if (['failed', 'cancelled', 'canceled'].includes(String(data.state)))
    return failed(key, data.message, data.state, data.err_code);
  if (data.state !== 'success' || !Array.isArray(data.creations)) return invalid;
  return returned(
    data.creations.map((creation) => object(creation).url ?? object(creation).watermarked_url),
  );
}

function dashScope(
  data: Record<string, unknown>,
  expectedId: string,
  key: string | null,
): VideoQueryResult {
  const output = object(data.output);
  const task = output.task_status === undefined || output.task_status === null ? data : output;
  if (task.task_id !== expectedId || identityConflicts(expectedId, [output.task_id, data.task_id]))
    return identityInvalid;
  if (typeof task.task_status !== 'string' || !task.task_status.trim()) return invalid;
  const status = task.task_status.toUpperCase();
  if (['PENDING', 'RUNNING', 'QUEUED', 'PROCESSING'].includes(status))
    return { state: 'processing' };
  if (['FAILED', 'CANCELED', 'CANCELLED'].includes(status))
    return failed(
      key,
      nonEmptyString(task.message) ?? nonEmptyString(data.message),
      status.toLowerCase(),
      nonEmptyString(task.code) ?? nonEmptyString(data.code),
    );
  if (status !== 'SUCCEEDED') return statusUnknown;
  return returned([task.video_url]);
}

function veo(
  data: Record<string, unknown>,
  expectedId: string,
  key: string | null,
  origin: string,
  providerKind: 'onelink' | 'custom',
): VideoQueryResult {
  const hasName = Object.hasOwn(data, 'name');
  if (hasName && operationPath(data.name, providerKind) !== expectedId) return identityInvalid;
  if (data.done === false || (data.done === undefined && hasName)) return { state: 'processing' };
  if (data.done !== true) return invalid;
  if (data.error !== undefined) {
    const { status, code, message } = object(data.error);
    return failed(
      key,
      message,
      undefined,
      nonEmptyString(status) ?? (Number.isInteger(code) ? String(code) : undefined),
    );
  }
  const response = object(data.response);
  const generation = object(response.generateVideoResponse);
  const samples = generation.generatedSamples ?? response.generatedVideos ?? response.videos;
  if (!Array.isArray(samples)) return invalid;
  const urls = samples.map((sample) => {
    const value = object(sample);
    return object(value.video).uri ?? value.uri;
  });
  // Private files and inline bytes require a distinct credential-aware media consumer.
  // A plain URL checkpoint must never pretend that such a result is publicly downloadable.
  if (urls.some((url) => typeof url !== 'string'))
    return { state: 'failed', code: 'VIDEO_INLINE_RESULT_UNSUPPORTED' };
  if (
    urls.some((url) => {
      try {
        return new URL(String(url)).origin === origin;
      } catch {
        return false;
      }
    })
  )
    return { state: 'failed', code: 'VIDEO_AUTHENTICATED_RESULT_UNSUPPORTED' };
  return returned(urls);
}

export function videoQueryResult(
  driver: VideoDriver,
  data: Record<string, unknown>,
  expectedId: string,
  key: string | null,
  origin: string = ONELINK_ORIGIN,
  providerKind: 'onelink' | 'custom' = 'onelink',
): VideoQueryResult {
  if (driver === 'volcengine-ark-videos') return ark(data, expectedId, key);
  if (driver === 'kling-videos') return kling(data, expectedId, key);
  if (driver === 'vidu-videos') return vidu(data, expectedId, key);
  if (driver === 'veo-videos') return veo(data, expectedId, key, origin, providerKind);
  if (driver === 'wanxiang-videos' && object(data.output).task_id !== expectedId)
    return identityInvalid;
  return dashScope(data, expectedId, key);
}
