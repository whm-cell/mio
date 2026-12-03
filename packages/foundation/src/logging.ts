import { isUuidV4 } from './identifiers.ts';
import { utcISOString } from './time.ts';

export type LogLevel = 'info' | 'warn' | 'error';
export interface LogContext {
  requestId?: string;
  jobId?: string;
  attemptId?: string;
  messageId?: string;
  queryAttempt?: number;
  httpStatus?: number;
  driver?: string;
  errorCode?: string;
  upstreamCode?: number;
  queryOutcome?: 'processing' | 'returned' | 'retry' | 'failed' | 'unknown';
  queryMs?: number;
  downloadMs?: number;
  downloadTtfbMs?: number;
  downloadBodyMs?: number;
  cosPutMs?: number;
  totalBytes?: number;
}
export type LogSink = (line: string, level: LogLevel) => void | Promise<void>;

const handledStreams = new WeakSet<NodeJS.WriteStream>();
const blockedStreams = new WeakSet<NodeJS.WriteStream>();
const standardSink: LogSink = (line, level) => {
  const stream = level === 'info' ? process.stdout : process.stderr;
  if (!handledStreams.has(stream)) {
    stream.on('error', () => {});
    handledStreams.add(stream);
  }
  if (blockedStreams.has(stream)) return;
  if (!stream.write(line, () => {})) {
    blockedStreams.add(stream);
    stream.once('drain', () => blockedStreams.delete(stream));
  }
};

function safeContext(context: LogContext, event?: string): LogContext {
  const safe: LogContext = {};
  for (const key of ['requestId', 'jobId', 'attemptId', 'messageId'] as const) {
    const value = context[key];
    if (typeof value === 'string' && isUuidV4(value)) safe[key] = value;
  }
  if (event === 'IMAGE_SYNC_SUBMIT_FAILED') {
    const { requestId, driver, errorCode } = context;
    if (typeof requestId === 'string' && /^[A-Za-z0-9._:-]{1,128}$/.test(requestId))
      safe.requestId = requestId;
    if (
      driver &&
      ['openai-images', 'volcengine-ark-images', 'vidu-images', 'kling-images'].includes(driver)
    )
      safe.driver = driver;
    if (
      errorCode &&
      [
        'IMAGE_AUTH',
        'IMAGE_LIMITED',
        'IMAGE_REJECTED',
        'IMAGE_MODEL_NOT_FOUND',
        'IMAGE_INPUT_INVALID',
        'IMAGE_CREDENTIAL_UNAVAILABLE',
        'IMAGE_SUBMISSION_UNKNOWN',
      ].includes(errorCode)
    )
      safe.errorCode = errorCode;
  }
  for (const key of [
    'queryAttempt',
    'httpStatus',
    'upstreamCode',
    'queryMs',
    'downloadMs',
    'downloadTtfbMs',
    'downloadBodyMs',
    'cosPutMs',
    'totalBytes',
  ] as const) {
    const value = context[key];
    if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) safe[key] = value;
  }
  const outcome = context.queryOutcome;
  if (
    outcome === 'processing' ||
    outcome === 'returned' ||
    outcome === 'retry' ||
    outcome === 'failed' ||
    outcome === 'unknown'
  )
    safe.queryOutcome = outcome;
  return safe;
}

/** service, component and event are fixed application labels, never user input. */
export function createLogger(service: string, component: string, sink: LogSink = standardSink) {
  const safeService = /^[a-z][a-z0-9-]{0,31}$/.test(service) ? service : 'invalid';
  const safeComponent = /^[a-z][a-z0-9-]{0,31}$/.test(component) ? component : 'invalid';
  const logger = (context: LogContext) => ({
    child: (extra: LogContext) => logger({ ...context, ...safeContext(extra) }),
    info: (event: string, extra: LogContext = {}) => write('info', event, context, extra),
    warn: (event: string, extra: LogContext = {}) => write('warn', event, context, extra),
    error: (event: string, extra: LogContext = {}) => write('error', event, context, extra),
  });
  const write = (level: LogLevel, event: string, context: LogContext, extra: LogContext) => {
    try {
      const safeEvent = /^[A-Z][A-Z0-9_]{0,79}$/.test(event) ? event : 'INVALID_EVENT';
      const written = sink(
        `${JSON.stringify({ timestamp: utcISOString(), level, service: safeService, component: safeComponent, event: safeEvent, ...context, ...safeContext(extra, safeEvent) })}\n`,
        level,
      );
      if (written) void written.catch(() => {});
    } catch {
      // Logging must not alter the business outcome.
    }
  };
  return logger({});
}
