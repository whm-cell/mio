import { expect, it, vi } from 'vitest';
import {
  extractUpstreamErrorMessage,
  readBoundedErrorJson,
  sanitizePublicMessage,
} from '../../src/integrations/outbound/public-error.ts';

const secrets = ['test-key', 'other key', ''];

it('reads a UTF-8 object within the exact byte budget and drops non-object diagnostics', async () => {
  const raw = JSON.stringify({ message: '敏感' });
  const maxBytes = Buffer.byteLength(raw);
  expect(await readBoundedErrorJson(new Response(raw), undefined, { maxBytes })).toEqual({
    message: '敏感',
  });
  expect(
    await readBoundedErrorJson(new Response(raw), undefined, { maxBytes: maxBytes - 1 }),
  ).toBeNull();
  for (const body of [
    null,
    'null',
    '"text"',
    '[]',
    '0',
    '<html>',
    'plain',
    new Uint8Array([123, 34, 255, 34, 58, 49, 125]),
  ]) {
    expect(await readBoundedErrorJson(new Response(body), undefined)).toBeNull();
  }
});

it.each(['oversize', 'abort', 'timeout'])(
  'cancels a stalled %s body without awaiting cleanup',
  async (mode) => {
    const cancel = vi.fn(() => new Promise<void>(() => {}));
    const response = new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('{"message":"incomplete stream"}'));
        },
        cancel,
      }),
    );
    const controller = new AbortController();
    const reading = readBoundedErrorJson(response, controller.signal, {
      maxBytes: mode === 'oversize' ? 1 : 100,
      timeoutMs: mode === 'timeout' ? 10 : 1000,
    });
    if (mode === 'abort') controller.abort();
    await expect(reading).resolves.toBeNull();
    expect(cancel).toHaveBeenCalledOnce();
    expect(response.body?.locked).toBe(false);
  },
);

it('normalizes spaces, strips controls and truncates by code point only after screening', () => {
  expect(sanitizePublicMessage(' \u0001版权\r\n限制\u007f\u009f ', secrets)).toBe('版权 限制');
  const full = '📺'.repeat(300);
  expect(sanitizePublicMessage(full, secrets)).toBe(full);
  expect(sanitizePublicMessage(full + '汉', secrets)).toBe(full + '…');
  expect(sanitizePublicMessage(full + 'test-key', secrets)).toBeUndefined();
  expect(sanitizePublicMessage('one\t two', ['one\t two'])).toBeUndefined();
});

it.each([
  null,
  23,
  {},
  [],
  '\t\n',
  'test-key',
  'test-\u0002key',
  'other\n key',
  'Bearer abc',
  '<!DOCTYPE html>',
  '<html lang=en>',
  'asset-12345678901234-xy123',
  'GROUP-12345678901234-AZZ89',
  'invalid asset-20261226060718-02gvpufdh',
  'GROUP-20261226060718-02GVPUFDH not found',
  'invalid asset-1x_7-different-length',
  '?X-Amz-Signature=v',
  '&token=0',
  '?sign=v',
  'data:image/jpeg;base64,abcdef',
])('drops unsafe or empty diagnostic %#', (value) => {
  expect(sanitizePublicMessage(value, secrets)).toBeUndefined();
});

it.each(['asset-management busy', 'group-permission denied'])(
  'preserves ordinary diagnostics: %s',
  (message) => {
    expect(sanitizePublicMessage(message, secrets)).toBe(message);
  },
);

it('uses the first nonblank field and never falls through after a sensitive match', () => {
  const value = {
    message: 'last',
    base_resp: { status_msg: 'audio' },
    ResponseMetadata: { Error: { Message: 'ark' } },
  };
  expect(extractUpstreamErrorMessage(value, secrets, [null, '  ', ' task '])).toBe('task');
  expect(extractUpstreamErrorMessage(value, secrets, ['test-key'])).toBeUndefined();
  expect(extractUpstreamErrorMessage({ ...value, error: { message: 'first' } }, secrets)).toBe(
    'first',
  );
  expect(extractUpstreamErrorMessage(value, secrets)).toBe('ark');
  expect(
    extractUpstreamErrorMessage({ base_resp: value.base_resp, message: 'last' }, secrets),
  ).toBe('audio');
  expect(extractUpstreamErrorMessage({ message: 'last' }, secrets)).toBe('last');
});
