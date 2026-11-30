import {
  appendFileSync,
  closeSync,
  fsyncSync,
  openSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';

const directory = process.env.MIO_DRAMA_PROBE_AUDIT_DIRECTORY;
const providerOrigin = 'https://api.onelinkai.cloud';

// Installed only in the probe's A process. Reserve and sync the single dispatch
// before fetch, so a lost network reply or a restarted process cannot spend again.
if (directory && process.env.MIO_RUN_LIVE_DRAMA === 'yes') {
  const fetchOriginal = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input);
    const method = (
      init?.method ?? (input instanceof Request ? input.method : 'GET')
    ).toUpperCase();
    if (url.origin !== providerOrigin || method === 'GET' || method === 'HEAD')
      return fetchOriginal(input, init);

    const log = (event: string, fields: object = {}) =>
      appendFileSync(
        join(directory, 'supplier-events.jsonl'),
        `${JSON.stringify({ at: new Date().toISOString(), event, ...fields })}\n`,
        { mode: 0o600 },
      );
    let requestId: string;
    let operation: string;
    let reason = 'NO_ACTIVE_INTENT';
    try {
      const intent = JSON.parse(readFileSync(join(directory, 'supplier-intent.json'), 'utf8')) as {
        requestId: string;
        expiresAt: number;
        operation: string;
        path: string;
        marker: string;
      };
      reason = 'PATH_OR_METHOD_MISMATCH';
      if (
        method !== 'POST' ||
        url.pathname !== intent.path ||
        !/^[0-9a-f-]{36}$/.test(intent.requestId) ||
        !(Date.now() < intent.expiresAt)
      )
        throw new Error('DRAMA_PROBE_SUPPLIER_INTENT_INVALID');
      reason = 'BODY_IDENTITY_MISMATCH';
      const payload =
        typeof init?.body === 'string'
          ? init.body
          : input instanceof Request && init?.body === undefined
            ? await input.clone().text()
            : '';
      if (!intent.marker || !payload.includes(intent.marker))
        throw new Error('DRAMA_PROBE_SUPPLIER_INTENT_INVALID');

      // Cloning a Request body may yield. Match the active intent again before reserving.
      const active = JSON.parse(readFileSync(join(directory, 'supplier-intent.json'), 'utf8')) as {
        requestId: string;
      };
      if (active.requestId !== intent.requestId || !(Date.now() < intent.expiresAt))
        throw new Error('DRAMA_PROBE_SUPPLIER_INTENT_EXPIRED');
      requestId = intent.requestId;
      operation = intent.operation;
      reason = 'SINGLE_POST_LIMIT';
      const receipt = openSync(join(directory, `${requestId}.supplier-post.json`), 'wx', 0o600);
      try {
        writeFileSync(
          receipt,
          JSON.stringify({ requestId, operation, at: new Date().toISOString() }),
        );
        fsyncSync(receipt);
      } finally {
        closeSync(receipt);
      }
    } catch {
      log('supplier-post-blocked', { reason });
      throw new Error('DRAMA_PROBE_SUPPLIER_POST_BLOCKED');
    }

    try {
      const response = await fetchOriginal(input, { ...init, redirect: 'error' });
      log('supplier-response', { requestId, operation, status: response.status });
      return response;
    } catch {
      log('supplier-response-unknown', { requestId, operation });
      throw new Error('DRAMA_PROBE_SUPPLIER_RESPONSE_UNKNOWN');
    }
  };
}
