import { PassThrough } from 'node:stream';
import type { IncomingMessage } from 'node:http';
import { afterEach, expect, it, vi } from 'vitest';
import { createLogger } from '@mio/foundation/logging';
import { ApplicationError, HttpError } from '@mio/foundation/errors';
import { createId, isUuidV4 } from '@mio/foundation/identifiers';
import { sha256Utf8 } from '@mio/foundation/hash';
import { epochMs, monotonicMs, utcISOString } from '@mio/foundation/time';
import * as time from '@mio/foundation/time';
import { readBody, readJsonBody } from '../../src/http-request.ts';

afterEach(() => vi.useRealTimers());

it('emits only allowed UUID correlations and contains sink failures', () => {
  const lines: string[] = [];
  const requestId = createId();
  const jobId = createId();
  const log = createLogger('app', 'http', (line) => {
    lines.push(line);
  });
  log.child({ requestId, jobId }).warn('REQUEST_FAILED', {
    attemptId: 'cookie=secret',
    body: 'password secret',
    error: new Error('signed-url-secret'),
  } as never);
  const entry = JSON.parse(lines[0]!) as Record<string, unknown>;
  expect(entry).toMatchObject({
    level: 'warn',
    service: 'app',
    component: 'http',
    event: 'REQUEST_FAILED',
    requestId,
    jobId,
  });
  expect(Object.keys(entry).sort()).toEqual([
    'component',
    'event',
    'jobId',
    'level',
    'requestId',
    'service',
    'timestamp',
  ]);
  expect(lines[0]).not.toMatch(/secret|password|cookie|signed-url/);
  createLogger('secret=value', 'cookie=secret', (line) => {
    lines.push(line);
  }).error('password=secret');
  expect(JSON.parse(lines[1]!)).toMatchObject({
    service: 'invalid',
    component: 'invalid',
    event: 'INVALID_EVENT',
  });
  expect(lines[1]).not.toContain('secret');
  expect(() =>
    createLogger('app', 'http', () => {
      throw new Error('sink');
    }).error('FAILED'),
  ).not.toThrow();
});

it.each([
  ['conversations', 'CONVERSATION_ENGINE_FAILED', 'NativeFailure_1'],
  ['conversations', 'CONVERSATION_HTTP_FAILED', 'E'],
  ['storage-reconciliation', 'STORAGE_OWNER_RECONCILIATION_UNAVAILABLE', 'E'.repeat(64)],
] as const)('allows a safe exception name for %s %s', (component, event, errorName) => {
  const sink = vi.fn<(line: string) => void>();
  const requestId = createId();
  createLogger('app', component, sink).error(event, {
    requestId,
    errorName,
    message: 'fixture-private-message',
    stack: 'fixture-private-stack',
    url: 'https://fixture.invalid/?token=private',
    password: 'fixture-private-password',
  } as never);
  expect(sink).toHaveBeenCalledOnce();
  expect(JSON.parse(sink.mock.lastCall![0])).toEqual({
    timestamp: expect.any(String),
    service: 'app',
    component,
    event,
    level: 'error',
    requestId,
    errorName,
  });
});

it('drops unsafe exception names and names supplied to unrelated diagnostics', () => {
  const sink = vi.fn<(line: string) => void>();
  const log = createLogger('app', 'conversations', sink);
  const event = 'CONVERSATION_HTTP_FAILED';
  const invalid = [
    undefined,
    '',
    '0Error',
    'Error.Name',
    'Error\n',
    'A'.repeat(65),
    'https://fixture.invalid/?token=private',
    'password=private',
    12,
    ['SafeError'],
    Symbol('private'),
  ];
  for (const errorName of invalid) log.error(event, { errorName } as never);
  log.error('CONVERSATION_ACTIVITY_UNAVAILABLE', { errorName: 'SafeError' });
  log.error('STORAGE_OWNER_RECONCILIATION_UNAVAILABLE', { errorName: 'SafeError' });
  createLogger('app', 'storage-reconciliation', sink).warn('CONVERSATION_ENGINE_FAILED', {
    errorName: 'SafeError',
  });
  createLogger('app', 'storage-reconciliation', sink).warn(
    'STORAGE_POLICY_PROJECTION_UNAVAILABLE',
    {
      errorName: 'SafeError',
    },
  );
  log.child({ errorName: 'SafeError' }).error(event, { requestId: 'fixture-private-id' });
  expect(sink).toHaveBeenCalledTimes(invalid.length + 5);
  for (const [line] of sink.mock.calls) {
    expect(JSON.parse(line)).not.toHaveProperty('errorName');
    expect(JSON.parse(line)).not.toHaveProperty('requestId');
    expect(line).not.toContain('private');
  }
});

it('limits upstream request IDs and sync failure labels to their diagnostic event', () => {
  const lines: string[] = [];
  const log = createLogger('app', 'generation-executor', (line) => {
    lines.push(line);
  });
  const context = { driver: 'openai-images', errorCode: 'IMAGE_AUTH', requestId: 'ola.req:1' };
  log.warn('IMAGE_SYNC_SUBMIT_FAILED', context);
  expect(JSON.parse(lines[0]!)).toMatchObject(context);
  log.warn('OTHER_EVENT', context);
  log.warn('IMAGE_SYNC_SUBMIT_FAILED', {
    driver: 'credential',
    errorCode: 'raw-message',
    requestId: 'x'.repeat(129),
  });
  for (const line of lines.slice(1))
    expect(Object.keys(JSON.parse(line)).sort()).toEqual([
      'component',
      'event',
      'level',
      'service',
      'timestamp',
    ]);
});

it('allows only media upload diagnostics for the matching component and event', () => {
  const sink = vi.fn<(line: string) => void>();
  const log = createLogger('worker', 'media', sink);
  const event = 'MEDIA_UPLOAD_FAILED';
  const context = {
    jobId: createId(),
    attemptId: createId(),
    artifact: 'hls/720p/seg-001.ts',
    errorCode: 'EAI_AGAIN',
    errorName: 'NetworkError_1',
    httpStatus: 503,
    requestId: 'COS_1.a-b+/=:9',
  };
  for (const stage of ['put', 'head', 'verify']) {
    log.warn(event, {
      ...context,
      stage,
      messageId: createId(),
      totalBytes: 23,
      body: 'private-body',
      signature: 'private-signature',
      error: new Error('private-url'),
    } as never);
    expect(JSON.parse(sink.mock.lastCall![0])).toEqual({
      timestamp: expect.any(String),
      level: 'warn',
      service: 'worker',
      component: 'media',
      event,
      ...context,
      stage,
    });
  }
  const fields = { ...context, stage: 'put' };
  log.info('MEDIA_UPLOAD_TIMING', fields);
  createLogger('worker', 'other', sink).warn(event, fields);
  for (const [line] of sink.mock.calls.slice(-2)) {
    const entry = JSON.parse(line);
    for (const key of ['stage', 'artifact', 'errorCode', 'errorName', 'requestId'])
      expect(entry).not.toHaveProperty(key);
  }
  const requestId = createId();
  log.warn('OTHER_EVENT', { requestId });
  expect(JSON.parse(sink.mock.lastCall![0])).toHaveProperty('requestId', requestId);
  const child = log.child({ jobId: context.jobId, messageId: createId(), putMs: 14 });
  child.warn(event, { stage: 'head', requestId: context.requestId });
  expect(JSON.parse(sink.mock.lastCall![0])).toEqual({
    timestamp: expect.any(String),
    level: 'warn',
    service: 'worker',
    component: 'media',
    event,
    jobId: context.jobId,
    stage: 'head',
    requestId: context.requestId,
  });
});

it('drops object keys, buckets, private error text and invalid upload correlations', () => {
  const sink = vi.fn<(line: string) => void>();
  const log = createLogger('worker', 'media', sink);
  for (const artifact of [
    '',
    '../secret',
    'x/../secret',
    'x/./secret',
    'x/.hidden',
    'x//secret',
    'x/',
    '/secret',
    'x'.repeat(241),
    'x?secret',
    'https://bucket.invalid/file',
    'private-1234567890/secret',
    'private-1234567890.cos.ap-shanghai.myqcloud.com/file',
    'private-1234567890.cos.ap-shanghai.MYQCLOUD.COM/file',
    `mio/media/${createId()}/${createId()}/preview.mp4`,
    `prefix/mio/media/${createId()}/${createId()}/preview.mp4`,
    ['preview.mp4'],
  ]) {
    log.error('MEDIA_UPLOAD_FAILED', {
      artifact,
      jobId: 'not-uuid',
      attemptId: 'secret',
      stage: 'download',
      errorCode: 'failed with secret',
      errorName: 'Bad.Name',
      httpStatus: -1,
      requestId: 'https://private.example',
    } as never);
  }
  log.warn('MEDIA_UPLOAD_FAILED', {
    stage: 'PUT',
    artifact: '.hidden',
    errorCode: 'x'.repeat(65),
    errorName: 'E'.repeat(65),
    httpStatus: 1.5,
    requestId: 'a'.repeat(129),
  });
  for (const [line] of sink.mock.calls)
    expect(Object.keys(JSON.parse(line)).sort()).toEqual([
      'component',
      'event',
      'level',
      'service',
      'timestamp',
    ]);
});

it('limits image fallback scene keys to their diagnostic event and safe values', () => {
  const sink = vi.fn<(line: string) => void>();
  const log = createLogger('app', 'generation-executor', sink);
  const event = 'IMAGE_SCENE_FALLBACK';
  const sceneKey = 'image.smart_upscale';
  log.warn(event, { sceneKey });
  expect(JSON.parse(sink.mock.lastCall![0])).toMatchObject({ sceneKey });
  log.warn('OTHER_EVENT', { sceneKey });
  expect(JSON.parse(sink.mock.lastCall![0])).not.toHaveProperty('sceneKey');
  createLogger('app', 'http', sink).warn(event, { sceneKey });
  expect(JSON.parse(sink.mock.lastCall![0])).not.toHaveProperty('sceneKey');

  for (const invalid of [
    [sceneKey],
    123,
    'Image.smart_upscale',
    'x',
    'x'.repeat(65),
    'image.smart_upscale\n',
    'https://fixture.invalid/?token=private',
  ]) {
    log.warn(event, { sceneKey: invalid } as never);
    const line = sink.mock.lastCall![0];
    expect(JSON.parse(line)).not.toHaveProperty('sceneKey');
    expect(line).not.toContain('private');
  }
});

it('limits image aspect ratio fields to their diagnostic event and safe values', () => {
  const lines: string[] = [];
  const sink = (line: string) => {
    lines.push(line);
  };
  const log = createLogger('app', 'generation-executor', sink);
  const event = 'IMAGE_OUTPUT_ASPECT_RATIO_MISMATCH';
  const context = {
    model: 'gpt-image-2.5-flare',
    requestedAspectRatio: '16:9',
    requestedSize: '2K',
    actualWidth: 1024,
    actualHeight: 1024,
  };
  log.warn(event, context);
  expect(JSON.parse(lines[0]!)).toMatchObject(context);
  log.warn('OTHER_EVENT', context);
  createLogger('app', 'http', sink).warn(event, context);
  log.warn(event, {
    model: 'https://private.example/model',
    requestedAspectRatio: 'private:1',
    requestedSize: 'token=private',
    actualWidth: 0,
    actualHeight: 1.5,
  });
  for (const line of lines.slice(1))
    expect(Object.keys(JSON.parse(line)).sort()).toEqual([
      'component',
      'event',
      'level',
      'service',
      'timestamp',
    ]);
});

it('whitelists safe integer media diagnostics and closed query outcomes', () => {
  const lines: string[] = [];
  const jobId = createId();
  const log = createLogger('app', 'generation-executor', (line) => {
    lines.push(line);
  });
  const metrics = {
    queryAttempt: 2,
    httpStatus: 200,
    upstreamCode: 0,
    queryMs: 0,
    downloadMs: 23,
    downloadTtfbMs: 7,
    downloadBodyMs: 16,
    outputIndex: 1,
    cosPutMs: 57,
    probeMs: 12,
    cosCopyMs: 6,
    totalBytes: Number.MAX_SAFE_INTEGER,
  };
  for (const queryOutcome of ['processing', 'returned', 'retry', 'failed', 'unknown'] as const) {
    log.child({ jobId, queryOutcome }).info('IMAGE_ASYNC_STEP', metrics);
    expect(JSON.parse(lines.at(-1)!)).toMatchObject({ jobId, ...metrics, queryOutcome });
    log.child({ jobId, queryOutcome }).info('VIDEO_STEP', metrics);
    expect(JSON.parse(lines.at(-1)!)).toMatchObject({ jobId, ...metrics, queryOutcome });
  }
  for (const value of [
    undefined,
    null,
    false,
    -1,
    1.25,
    Infinity,
    NaN,
    Number.MAX_SAFE_INTEGER + 1,
    3n,
    '123',
    'https://secret.example/?token=private',
    { user: 'secret' },
  ]) {
    log.child({ jobId, queryMs: value, queryOutcome: value } as never).info('IMAGE_ASYNC_STEP', {
      queryAttempt: value,
      httpStatus: value,
      upstreamCode: value,
      downloadMs: value,
      downloadTtfbMs: value,
      downloadBodyMs: value,
      outputIndex: value,
      cosPutMs: value,
      probeMs: value,
      cosCopyMs: value,
      totalBytes: value,
      upstreamTaskId: 'private-task',
      prompt: 'private-prompt',
      url: 'https://private.example',
      key: 'private-key',
    } as never);
    const line = lines.at(-1)!;
    expect(Object.keys(JSON.parse(line)).sort()).toEqual([
      'component',
      'event',
      'jobId',
      'level',
      'service',
      'timestamp',
    ]);
    expect(line).not.toMatch(/secret|private/);
  }
});

it('observes asynchronous sink rejection without changing the caller outcome', async () => {
  let reject!: (reason: Error) => void;
  const failure = new Promise<void>((_resolve, rejectPromise) => {
    reject = rejectPromise;
  });
  const handled = vi.spyOn(failure, 'catch');
  const log = createLogger('app', 'test', () => failure);
  const outcome = (() => {
    log.error('WRITE_FAILED');
    return 'business-completed';
  })();
  reject(new Error('asynchronous sink failure'));
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(handled).toHaveBeenCalledOnce();
  expect(outcome).toBe('business-completed');
});

it('drops output while a standard stream is backpressured and resumes on drain', () => {
  const write = vi.spyOn(process.stdout, 'write').mockReturnValue(false);
  try {
    const log = createLogger('app', 'test');
    log.info('FIRST');
    log.info('DROPPED');
    expect(write).toHaveBeenCalledTimes(1);
    process.stdout.emit('drain');
    log.info('RESUMED');
    expect(write).toHaveBeenCalledTimes(2);
    process.stdout.emit('drain');
  } finally {
    write.mockRestore();
  }
});

it('keeps wall and monotonic clocks separate, and preserves basic primitive semantics', () => {
  const clock = { epochMs: () => 1_700_000_000_000, monotonicMs: () => 42 };
  expect(epochMs(clock)).toBe(1_700_000_000_000);
  expect(monotonicMs(clock)).toBe(42);
  expect(utcISOString(clock)).toBe('2023-11-14T22:13:20.000Z');
  expect(Object.keys(time)).not.toContain('systemClock');
  expect(sha256Utf8('abc')).toBe(
    'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
  );
  const id = createId();
  expect(isUuidV4(id)).toBe(true);
  expect(isUuidV4('AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA')).toBe(false);
  const error = new HttpError(409, 'CONFLICT');
  expect(error).toBeInstanceOf(ApplicationError);
  expect(error).toMatchObject({ status: 409, code: 'CONFLICT', message: 'CONFLICT' });
  expect(error.toPublicError()).toEqual({ code: 'CONFLICT', message: 'CONFLICT' });
});

it('only exposes an explicitly public message, never the private exception text', () => {
  const internal = new ApplicationError('REJECTED', 'private details');
  expect(internal.message).toBe('private details');
  expect(internal.publicMessage).toBeUndefined();
  expect(internal.toPublicError()).toEqual({ code: 'REJECTED', message: 'REJECTED' });
  const exposed = new HttpError(403, 'FORBIDDEN', 'private details', {
    publicMessage: '无权访问此资源',
  });
  expect(exposed.message).toBe('private details');
  expect(exposed.toPublicError()).toEqual({ code: 'FORBIDDEN', message: '无权访问此资源' });
});

function request(): PassThrough & IncomingMessage {
  return new PassThrough() as PassThrough & IncomingMessage;
}

it.each([8192, 16384])(
  'counts bytes at the %i boundary, including multibyte input',
  async (limit) => {
    const exact = request();
    const accepted = readBody(exact, limit);
    exact.end(Buffer.from('界'.repeat(Math.floor(limit / 3)) + 'x'.repeat(limit % 3)));
    expect((await accepted).length).toBe(limit);
    const excess = request();
    const rejected = readBody(excess, limit);
    excess.end(Buffer.alloc(limit + 1));
    await expect(rejected).rejects.toMatchObject({ status: 413, code: 'BODY_TOO_LARGE' });
    expect(excess.listenerCount('data')).toBe(0);
    expect(excess.listenerCount('aborted')).toBe(0);
  },
);

it('cleans up on abort and timeout and rejects malformed JSON', async () => {
  const aborted = request();
  const abortedResult = readBody(aborted);
  aborted.emit('aborted');
  await expect(abortedResult).rejects.toMatchObject({ status: 400, code: 'BODY_INVALID' });
  for (const event of ['data', 'end', 'error', 'aborted'])
    expect(aborted.listenerCount(event)).toBe(0);
  vi.useFakeTimers();
  const slow = request();
  const timed = readBody(slow);
  vi.advanceTimersByTime(10_000);
  await expect(timed).rejects.toMatchObject({ status: 408, code: 'BODY_TIMEOUT' });
  expect(slow.listenerCount('data')).toBe(0);
  const bad = request();
  const json = readJsonBody(bad);
  bad.end('[]');
  await expect(json).rejects.toMatchObject({ status: 400, code: 'BODY_INVALID' });
});
