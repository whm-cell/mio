import { randomBytes } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { Pool } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { authDatabase } from '../support/auth-database.ts';
import { packedAuthRuntime } from '../support/auth-runtime.ts';
import { importDeclaration } from '../providers/fixtures/provider-declaration.ts';
import type { Conversation, HistoryPage, Receipt } from '../../src/conversations/contracts.ts';

let database: Awaited<ReturnType<typeof authDatabase>>;
let runtime: Awaited<ReturnType<typeof packedAuthRuntime>>;
let observer: Pool;
let declarationEnv: NodeJS.ProcessEnv;
const cookies: string[] = [];
const owners: string[] = [];
const ref = 'onelink:chat:deepseek-v4.1-flash';
const terminalStatuses = ['completed', 'failed', 'cancelled', 'unknown'];
const call = (path: string, method = 'GET', value?: unknown, owner = 0) =>
  fetch(`${runtime.origin}${path}`, {
    method,
    headers: {
      origin: runtime.origin,
      cookie: cookies[owner] ?? '',
      ...(value === undefined ? {} : { 'content-type': 'application/json' }),
    },
    ...(value === undefined ? {} : { body: JSON.stringify(value) }),
  });
async function create(owner = 0, modelRef?: string) {
  const response = await call('/api/v1/conversations', 'POST', modelRef ? { modelRef } : {}, owner);
  expect(response.status, await response.clone().text()).toBe(201);
  return ((await response.json()) as { id: string }).id;
}
const send = (id: string, requestId: string, text: string, owner = 0) =>
  call(`/api/v1/conversations/${id}/messages`, 'POST', { requestId, text }, owner);
async function refresh(owner = 0) {
  const response = await call('/api/v1/providers/onelink/test', 'POST', {}, owner);
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({ status: 'connected' });
}
async function revision(owner = 0) {
  return (
    (await (await call('/api/v1/providers/onelink', 'GET', undefined, owner)).json()) as {
      revision: number;
    }
  ).revision;
}
async function terminal(id: string, requestId: string, timeout = 8000, owner = 0) {
  let receipt: { status: string } = { status: '' };
  await expect
    .poll(
      async () => {
        receipt = (await (
          await call(`/api/v1/conversations/${id}/requests/${requestId}`, 'GET', undefined, owner)
        ).json()) as { status: string };
        return terminalStatuses.includes(receipt.status);
      },
      { timeout },
    )
    .toBe(true);
  return receipt.status;
}

async function readTerminalState(response: Response, requestId: string) {
  expect(response.status).toBe(200);
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  const prefix = 'event: state\ndata: ';
  let buffer = '';
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) throw new Error('SSE closed before the final receipt');
      buffer += decoder.decode(value, { stream: true });
      let boundary: number;
      while ((boundary = buffer.indexOf('\n\n')) !== -1) {
        const frame = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + 2);
        if (!frame.startsWith(prefix)) continue;
        const state = JSON.parse(frame.slice(prefix.length)) as { type: 'state'; receipt: Receipt };
        if (
          state.receipt.requestId === requestId &&
          terminalStatuses.includes(state.receipt.status)
        )
          return state;
      }
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
}
beforeAll(async () => {
  database = await authDatabase();
  observer = new Pool({ connectionString: database.observerURL });
  const master = randomBytes(32).toString('base64');
  const env = {
    PATH: process.env.PATH ?? '',
    MIO_AUTH_DATABASE_URL: database.url,
    MIO_AUTH_BASE_URL: 'http://127.0.0.1:4311',
    MIO_AUTH_SECRET: randomBytes(40).toString('hex'),
    MIO_CONVERSATIONS_DATABASE_URL: database.url,
    MIO_PROVIDERS_DATABASE_URL: database.url,
    MIO_PROVIDERS_MASTER_KEY: master,
    MIO_PROVIDERS_MASTER_KEY_ID: 'w2-profile',
  };
  declarationEnv = env;
  for (const file of ['auth', 'providers', 'conversations']) {
    const result = spawnSync(process.execPath, [`scripts/service/migrate-${file}.ts`, '--apply'], {
      env,
      encoding: 'utf8',
      timeout: 30000,
    });
    expect(result.status, result.stderr).toBe(0);
  }
  runtime = await packedAuthRuntime(database.url, '', 'unused', {
    conversations: true,
    providerMasterKey: master,
    providerKeyId: 'w2-profile',
    onelinkFixture: true,
  });
  await runtime.start('database');
  for (const name of ['one', 'two', 'no-key']) {
    const response = await call('/api/auth/sign-up/email', 'POST', {
      name,
      email: `w2-${name}@example.test`,
      password: 'w2-packed-password-strong-7412',
    });
    expect(response.status).toBe(200);
    cookies.push(
      response.headers
        .getSetCookie()
        .map((value) => value.split(';')[0])
        .join('; '),
    );
    owners.push(((await response.json()) as { user: { id: string } }).user.id);
  }
  const unset = await call('/api/v1/conversations', 'POST', {}, 2);
  expect(unset.status).toBe(404);
  expect(await unset.json()).toMatchObject({ error: { code: 'PROVIDER_NOT_CONFIGURED' } });
  const explicit = await call('/api/v1/conversations', 'POST', { modelRef: ref }, 2);
  expect(explicit.status).toBe(404);
  expect(await explicit.json()).toMatchObject({ error: { code: 'PROVIDER_NOT_CONFIGURED' } });
  for (const owner of [0, 1, 2]) {
    expect(
      (
        await call(
          '/api/v1/providers/onelink/credential',
          'PUT',
          {
            apiKey: `synthetic-profile-owner-${owner}`,
            expectedRevision: 0,
          },
          owner,
        )
      ).status,
    ).toBe(200);
    const withoutDefault = await call('/api/v1/conversations', 'POST', {}, owner);
    expect(withoutDefault.status).toBe(409);
    expect(await withoutDefault.json()).toMatchObject({ error: { code: 'MODEL_DEFAULT_NOT_SET' } });
    await refresh(owner);
    await importDeclaration(env, owners[owner]!, await revision(owner), ref, 'openai-chat');
    await importDeclaration(
      env,
      owners[owner]!,
      await revision(owner),
      'onelink:chat:claude-sonnet-4.5-20250929',
      'anthropic-messages',
    );
    expect(
      (
        await call(
          '/api/v1/providers/onelink/models',
          'PATCH',
          {
            modelRef: ref,
            isDefault: true,
            expectedRevision: await revision(owner),
          },
          owner,
        )
      ).status,
    ).toBe(200);
  }
}, 45000);
afterAll(async () => {
  try {
    await runtime?.close();
  } finally {
    await observer?.end();
    await database?.close();
  }
}, 30000);

it('keeps owner snapshots across interleaved streams, rotation/disable, cancel, old receipts and restart', async () => {
  const a = await create();
  const b = await create(1);
  const count = (await runtime.onelinkRequests()).length;
  expect((await send(a, 'first', 'remember context')).status).toBe(202);
  expect(await terminal(a, 'first')).toBe('completed');
  expect((await send(a, 'holding-a', 'HOLD')).status).toBe(202);
  expect((await send(b, 'holding-b', 'HOLD', 1)).status).toBe(202);
  await expect.poll(async () => (await runtime.onelinkRequests()).length).toBe(count + 3);
  const seen = await runtime.onelinkRequests();
  expect(
    seen
      .slice(-2)
      .map((value) => value.authorization)
      .sort(),
  ).toEqual(['Bearer synthetic-profile-owner-0', 'Bearer synthetic-profile-owner-1']);
  const held = seen.slice(-2);
  const heldA = held.find((value) => value.authorization === 'Bearer synthetic-profile-owner-0')!;
  const heldB = held.find((value) => value.authorization === 'Bearer synthetic-profile-owner-1')!;
  expect(JSON.stringify(heldA.body.messages)).toContain('remember context');
  expect(JSON.stringify(heldB.body.messages)).not.toContain('remember context');
  const rotated = await call('/api/v1/providers/onelink/credential', 'PUT', {
    apiKey: 'synthetic-profile-rotated',
    expectedRevision: await revision(),
  });
  expect(rotated.status).toBe(200);
  expect(await rotated.json()).toMatchObject({
    credentialVersion: 2,
    credentialAuthState: 'unchecked',
    catalog: { current: false },
  });
  expect(
    (
      await call(
        '/api/v1/providers/onelink',
        'PATCH',
        { enabled: false, expectedRevision: await revision(1) },
        1,
      )
    ).status,
  ).toBe(200);
  expect((await send(a, 'first', 'remember context')).status).toBe(202);
  expect((await send(a, 'first', 'different')).status).toBe(409);
  expect((await send(a, 'busy', 'new')).status).toBe(409);
  await call(`/api/v1/conversations/${a}/cancel`, 'POST', {});
  await call(`/api/v1/conversations/${b}/cancel`, 'POST', {}, 1);
  expect(await terminal(a, 'holding-a')).toBe('cancelled');
  const bReceipt = await call(`/api/v1/conversations/${b}/requests/holding-b`, 'GET', undefined, 1);
  await expect
    .poll(
      async () =>
        (
          (await (
            await call(`/api/v1/conversations/${b}/requests/holding-b`, 'GET', undefined, 1)
          ).json()) as { status: string }
        ).status,
    )
    .toBe('cancelled');
  expect(bReceipt.status).toBe(200);
  expect((await send(b, 'new-disabled', 'new', 1)).status).toBe(409);
  expect((await send(b, 'holding-b', 'HOLD', 1)).status).toBe(202);
  expect((await send(a, 'rotated', 'continue')).status).toBe(202);
  expect(await terminal(a, 'rotated')).toBe('completed');
  expect(
    (await runtime.onelinkRequests()).slice(count + 3).map((item) => item.authorization),
  ).toEqual(['Bearer synthetic-profile-rotated']);
  await refresh();
  expect((await send(a, 'rotated', 'continue')).status).toBe(202);
  expect((await runtime.onelinkRequests()).length).toBe(count + 4);
  const stored = (
    await observer.query<{
      model_binding: Record<string, unknown>;
      model_observations: Record<string, unknown>[];
    }>(
      'SELECT model_binding,model_observations FROM mio_conversation_requests WHERE conversation_id=$1 AND request_id=$2',
      [a, 'holding-a'],
    )
  ).rows[0]!;
  expect(stored.model_binding).toMatchObject({
    credentialVersion: 1,
    capabilityVersion: 'onelink-text:1',
    catalogVersion: 1,
    adaptationVersion: 1,
    operation: 'chat',
    profile: 'openai-chat',
  });
  expect(stored.model_observations).toHaveLength(1);
  expect(stored.model_observations[0]).toMatchObject({
    providerRequestId: 'fixture-request-id',
    finish: 'aborted',
    usageStatus: 'unknown',
  });
  expect(JSON.stringify(stored)).not.toContain('synthetic-profile');
  await runtime.stop();
  await runtime.start('database');
  expect((await send(a, 'first', 'remember context')).status).toBe(202);
  expect((await runtime.onelinkRequests()).length).toBe(count + 4);
  expect(JSON.stringify(await (await call(`/api/v1/conversations/${a}/history`)).json())).toContain(
    'fixture answer',
  );
});

it('reads unbound old history, binds it explicitly, and switches to the Messages protocol', async () => {
  const id = await create();
  await observer.query('UPDATE mio_conversations SET model_binding=NULL WHERE id=$1', [id]);
  expect((await call(`/api/v1/conversations/${id}/history`)).status).toBe(200);
  expect((await send(id, 'unbound', 'no')).status).toBe(409);
  expect(
    (await call(`/api/v1/conversations/${id}/model`, 'PUT', { modelRef: ref }, 1)).status,
  ).toBe(404);
  expect((await call(`/api/v1/conversations/${id}/model`, 'PUT', { modelRef: ref })).status).toBe(
    200,
  );
  expect((await call(`/api/v1/conversations/${id}/model`, 'PUT', { modelRef: ref })).status).toBe(
    200,
  );
  const claudeId = 'claude-sonnet-4.5-20250929';
  const claude = `onelink:chat:${claudeId}`;
  const catalog = (await (await call('/api/v1/providers/onelink/models')).json()) as {
    items: { modelId: string; modelRef: string }[];
  };
  const declared = catalog.items.find(({ modelId }) => modelId === claudeId);
  expect(declared).toBeDefined();
  const beforeSwitch = (await runtime.onelinkRequests()).length;
  const switched = await call(`/api/v1/conversations/${id}/model`, 'PUT', { modelRef: claude });
  expect(switched.status, await switched.clone().text()).toBe(200);
  expect(await switched.json()).toMatchObject({ modelRef: declared!.modelRef });
  expect((await runtime.onelinkRequests()).length).toBe(beforeSwitch);
  expect((await send(id, 'after-switch', 'continue in Messages')).status).toBe(202);
  expect(await terminal(id, 'after-switch')).toBe('completed');
  expect((await runtime.onelinkRequests()).slice(beforeSwitch)).toEqual([
    expect.objectContaining({
      path: '/v1/messages',
      body: expect.objectContaining({ model: claudeId }),
    }),
  ]);
  const messages = await create(0, claude);
  for (const requestId of ['messages-one', 'messages-two']) {
    expect((await send(messages, requestId, 'Messages protocol')).status).toBe(202);
    expect(await terminal(messages, requestId)).toBe('completed');
  }
});

it('reads cache-only, partial and zero accounting from real PostgreSQL after fixed Messages decoding', async () => {
  const id = await create(0, 'onelink:chat:claude-sonnet-4.5-20250929');
  const count = (await runtime.onelinkRequests()).length;
  const cases = [
    {
      requestId: 'cache-read',
      input: 'FIXTURE_CACHE_READ',
      status: 'completed',
      finish: 'stop',
      usageStatus: 'reported',
      usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 48, totalTokens: 48 },
    },
    {
      requestId: 'cache-write',
      input: 'FIXTURE_CACHE_WRITE',
      status: 'completed',
      finish: 'stop',
      usageStatus: 'reported',
      usage: { inputTokens: 0, outputTokens: 0, cacheWriteTokens: 14, totalTokens: 14 },
    },
    {
      requestId: 'cache-partial',
      input: 'FIXTURE_CACHE_PARTIAL',
      status: 'failed',
      finish: 'error',
      usageStatus: 'partial',
      usage: {
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 31,
        cacheWriteTokens: 12,
        totalTokens: 43,
      },
    },
    {
      requestId: 'cache-zero',
      input: 'FIXTURE_CACHE_ZERO',
      status: 'completed',
      finish: 'stop',
      usageStatus: 'unknown',
      usage: undefined,
    },
  ];
  for (const test of cases) {
    expect((await send(id, test.requestId, test.input)).status).toBe(202);
    expect(await terminal(id, test.requestId)).toBe(test.status);
    const receipt = await (
      await call(`/api/v1/conversations/${id}/requests/${test.requestId}`)
    ).json();
    expect(receipt).not.toHaveProperty('usage');
    expect(receipt).not.toHaveProperty('truncation');
    const stored = (
      await observer.query<{ model_observations: Record<string, unknown>[] }>(
        'SELECT model_observations FROM mio_conversation_requests WHERE conversation_id=$1 AND request_id=$2',
        [id, test.requestId],
      )
    ).rows[0]!.model_observations;
    expect(stored).toHaveLength(1);
    expect(stored[0]).toMatchObject({
      status: 200,
      providerRequestId: 'fixture-request-id',
      finish: test.finish,
      usageStatus: test.usageStatus,
    });
    if (test.usage) expect(stored[0]!.usage).toEqual(test.usage);
    else expect(stored[0]).not.toHaveProperty('usage');
    expect((await send(id, test.requestId, test.input)).status).toBe(202);
  }
  expect((await runtime.onelinkRequests()).length).toBe(count + cases.length);
});

it('publishes the same sanitized failure in GET and SSE after one real BYOK adapter attempt', async () => {
  const cases = [
    ['401', 401, 'AUTH', 'MODEL_AUTH_FAILED'],
    ['402', 402, 'QUOTA_EXCEEDED', 'MODEL_QUOTA_EXCEEDED'],
    ['429', 429, 'RATE_LIMIT', 'MODEL_RATE_LIMITED'],
    ['500', 500, 'SERVER', 'MODEL_UPSTREAM_ERROR'],
    ['504', 504, 'TIMEOUT', 'MODEL_TIMEOUT'],
    ['CONTEXT', 400, 'CONTEXT_OVERFLOW', 'MODEL_CONTEXT_OVERFLOW'],
    ['INVALID', 400, 'INVALID_REQUEST', 'MODEL_FAILED'],
  ] as const;
  const id = await create(0, 'onelink:chat:claude-sonnet-4.5-20250929');
  for (const [fixture, status, failureCode, error] of cases) {
    const requestId = `failure-${fixture}`;
    const count = (await runtime.onelinkRequests()).length;
    const stream = await fetch(`${runtime.origin}/api/v1/conversations/${id}/events`, {
      headers: { origin: runtime.origin, cookie: cookies[0]! },
      signal: AbortSignal.timeout(5000),
    });
    expect((await send(id, requestId, `FIXTURE_FAILURE_${fixture}`)).status).toBe(202);
    const state = await readTerminalState(stream, requestId);
    expect(state).toEqual({
      type: 'state',
      receipt: { conversationId: id, requestId, status: 'failed', error },
      contextUsage: { estimatedTokens: expect.any(Number), contextWindow: null, compacted: false },
    });
    const response = await call(`/api/v1/conversations/${id}/requests/${requestId}`);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(state.receipt);

    const { model_observations: observations } = (
      await observer.query<{ model_observations: Record<string, unknown>[] }>(
        'SELECT model_observations FROM mio_conversation_requests WHERE conversation_id=$1 AND request_id=$2',
        [id, requestId],
      )
    ).rows[0]!;
    expect(observations).toEqual([
      { status, failureCode, finish: 'error', usageStatus: 'unknown' },
    ]);
    const requests = (await runtime.onelinkRequests()).slice(count);
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({
      path: '/v1/messages',
      authorization: expect.stringMatching(/^Bearer synthetic-profile-/),
    });
    expect(JSON.stringify(requests[0]!.body)).toContain(`FIXTURE_FAILURE_${fixture}`);
  }
});

it('keeps the first title and history through a BYOK rate limit and archive replay', async () => {
  const id = await create(0, 'onelink:chat:claude-sonnet-4.5-20250929');
  const path = `/api/v1/conversations/${id}`;
  const requestId = 'first-turn';
  const title = '雨夜 码头 侦探 拿起 剧本 发现 线索 要求 保留 人物 与 对白';
  const text =
    '雨夜\n码头 侦探 拿起 剧本 发现 线索 要求 保留 人物 与 对白 PAUSE_WIRE FIXTURE_FAILURE_429';
  const failure = { conversationId: id, requestId, status: 'failed', error: 'MODEL_RATE_LIMITED' };
  const conversation = async () => {
    const response = await call('/api/v1/conversations?limit=100');
    expect(response.status).toBe(200);
    const { items } = (await response.json()) as { items: Conversation[] };
    return items.find((item) => item.id === id);
  };
  const receipt = async () => {
    const response = await call(`${path}/requests/${requestId}`);
    expect(response.status).toBe(200);
    return (await response.json()) as Receipt;
  };
  const created = await conversation();
  expect(created).toMatchObject({ title: null });
  const count = (await runtime.onelinkRequests()).length;

  let stream: Response;
  try {
    expect((await send(id, requestId, text)).status).toBe(202);
    await expect.poll(() => runtime.onelinkPaused(), { timeout: 5000 }).toBe(true);
    await expect.poll(conversation, { timeout: 5000 }).toMatchObject({ title });
    expect((await receipt()).status).toBe('input-persisted');
    expect(await runtime.onelinkRequests()).toHaveLength(count);
    stream = await fetch(`${runtime.origin}${path}/events`, {
      headers: { origin: runtime.origin, cookie: cookies[0]! },
      signal: AbortSignal.timeout(5000),
    });
  } finally {
    if (await runtime.onelinkPaused()) {
      await runtime.releaseOnelink();
      await expect.poll(() => runtime.onelinkPaused(), { timeout: 5000 }).toBe(false);
    }
  }

  expect(await readTerminalState(stream, requestId)).toEqual({
    type: 'state',
    receipt: failure,
    contextUsage: { estimatedTokens: expect.any(Number), contextWindow: null, compacted: false },
  });
  expect(await receipt()).toEqual(failure);
  const sent = (await runtime.onelinkRequests()).slice(count);
  expect(sent).toHaveLength(1);
  expect(sent[0]).toMatchObject({
    path: '/v1/messages',
    body: {
      system: expect.arrayContaining([
        expect.objectContaining({ type: 'text', cache_control: { type: 'ephemeral' } }),
      ]),
    },
  });
  expect(JSON.stringify(sent[0]!.body)).toContain('FIXTURE_FAILURE_429');

  await runtime.stop();
  await runtime.start('database');
  const cold = await conversation();
  expect(cold).toMatchObject({ title });
  expect(Date.parse(cold!.updatedAt)).toBeGreaterThan(Date.parse(created!.updatedAt));
  const manualTitle = '确认版·雨夜码头';
  const renamed = await call(path, 'PATCH', { title: manualTitle });
  expect(renamed.status).toBe(200);
  expect(await renamed.json()).toMatchObject({ id, title: manualTitle });
  const pinned = await observer.query(
    'SELECT title, title_pinned FROM mio_conversations WHERE id=$1',
    [id],
  );
  expect(pinned.rows).toEqual([{ title: manualTitle, title_pinned: true }]);

  const archive = await call(path, 'DELETE');
  expect(archive.status).toBe(200);
  const archived = await archive.json();
  expect(archived).toMatchObject({ id, archivedAt: expect.any(String) });
  const repeated = await call(path, 'DELETE');
  expect(repeated.status).toBe(200);
  expect(await repeated.json()).toEqual(archived);
  expect(await conversation()).toBeUndefined();
  const fresh = await send(id, 'fresh', '归档后新消息');
  expect(fresh.status).toBe(409);
  expect(await fresh.json()).toMatchObject({ error: { code: 'CONVERSATION_ARCHIVED' } });
  const replay = await send(id, requestId, text);
  expect(replay.status).toBe(202);
  expect(await replay.json()).toEqual(failure);
  expect(await receipt()).toEqual(failure);
  const history = await call(`${path}/history`);
  expect(history.status).toBe(200);
  const { items } = (await history.json()) as HistoryPage;
  expect(items).toMatchObject([
    { role: 'user', text },
    { role: 'status', status: 'failed' },
  ]);
  expect((await runtime.onelinkRequests()).slice(count)).toEqual(sent);
});

it('preserves both wire protocols’ capped text and settled receipts after a real Profile restart', async () => {
  const count = (await runtime.onelinkRequests()).length;
  const openai = await create();
  const messages = await create(0, 'onelink:chat:claude-sonnet-4.5-20250929');
  const truncation = { reason: 'max-tokens', message: '已达输出上限' };
  for (const id of [openai, messages]) {
    expect((await send(id, 'limited', 'FIXTURE_OUTPUT_LIMIT')).status).toBe(202);
    expect(await terminal(id, 'limited')).toBe('completed');
    const stored = (
      await observer.query<{
        truncation_reason: string;
        model_observations: Record<string, unknown>[];
      }>(
        'SELECT truncation_reason,model_observations FROM mio_conversation_requests WHERE conversation_id=$1 AND request_id=$2',
        [id, 'limited'],
      )
    ).rows[0]!;
    expect(stored.truncation_reason).toBe('max-tokens');
    expect(stored.model_observations).toHaveLength(1);
    expect(stored.model_observations[0]).toMatchObject({
      finish: 'max-tokens',
      usageStatus: 'reported',
    });
  }
  expect((await runtime.onelinkRequests()).length).toBe(count + 2);
  await runtime.stop();
  await runtime.start('database');
  for (const id of [openai, messages]) {
    const requestPath = `/api/v1/conversations/${id}/requests/limited`;
    const settled = { conversationId: id, requestId: 'limited', status: 'completed', truncation };
    expect(await (await call(requestPath)).json()).toEqual(settled);
    expect(await (await send(id, 'limited', 'FIXTURE_OUTPUT_LIMIT')).json()).toEqual(settled);
    const history = await (await call(`/api/v1/conversations/${id}/history`)).json();
    expect(history.items).toMatchObject([
      { role: 'user', text: 'FIXTURE_OUTPUT_LIMIT' },
      { role: 'assistant', text: '保留已生成的正文' },
      { role: 'status', status: 'completed', truncation },
    ]);
  }
  expect((await runtime.onelinkRequests()).length).toBe(count + 2);

  // The old adapter wrote failed for the same native max-tokens end. History can prove the
  // old output limit from JSONL while the read-only receipt still reflects the old PG row.
  await observer.query(
    "UPDATE mio_conversation_requests SET status='failed',error_code='MODEL_FAILED',truncation_reason=NULL WHERE conversation_id=$1 AND request_id='limited'",
    [openai],
  );
  expect(await (await call(`/api/v1/conversations/${openai}/requests/limited`)).json()).toEqual({
    conversationId: openai,
    requestId: 'limited',
    status: 'failed',
    error: 'MODEL_FAILED',
  });
  const historical = await (await call(`/api/v1/conversations/${openai}/history`)).json();
  expect(historical.items.at(-1)).toMatchObject({
    role: 'status',
    status: 'completed',
    truncation,
  });
  expect((await runtime.onelinkRequests()).length).toBe(count + 2);
});

it.each(['one call', 'FIXTURE_OUTPUT_LIMIT'])(
  'settles an observation persistence failure unknown without repeating %s',
  async (text) => {
    const id = await create();
    const count = (await runtime.onelinkRequests()).length;
    await observer.query(
      `CREATE FUNCTION w2_fail_observation() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.model_observations IS DISTINCT FROM OLD.model_observations THEN RAISE EXCEPTION 'fixture observation failure'; END IF; RETURN NEW; END $$; CREATE TRIGGER w2_fail_observation BEFORE UPDATE ON mio_conversation_requests FOR EACH ROW EXECUTE FUNCTION w2_fail_observation()`,
    );
    try {
      expect((await send(id, 'observation-failed', text)).status).toBe(202);
      expect(await terminal(id, 'observation-failed')).toBe('unknown');
      expect(await (await send(id, 'observation-failed', text)).json()).toMatchObject({
        status: 'unknown',
      });
      const receipt = await (
        await call(`/api/v1/conversations/${id}/requests/observation-failed`)
      ).json();
      expect(receipt).not.toHaveProperty('truncation');
      const history = await (await call(`/api/v1/conversations/${id}/history`)).json();
      expect(history.items.at(-1)).toMatchObject({ role: 'status', status: 'failed' });
      expect(history.items.at(-1)).not.toHaveProperty('truncation');
      expect((await runtime.onelinkRequests()).length).toBe(count + 1);
    } finally {
      await observer.query(
        'DROP TRIGGER w2_fail_observation ON mio_conversation_requests; DROP FUNCTION w2_fail_observation()',
      );
    }
  },
);

it('freezes accepted credentials through a pause after prepare and before actual fetch', async () => {
  const owner = 2;
  const initial = (await (
    await call('/api/v1/providers/onelink', 'GET', undefined, owner)
  ).json()) as { revision: number; credentialVersion: number };
  expect(initial.credentialVersion).toBe(1);
  expect(
    (
      await call(
        '/api/v1/providers/onelink/credential',
        'PUT',
        { apiKey: 'synthetic-profile-rotated', expectedRevision: initial.revision },
        owner,
      )
    ).status,
  ).toBe(200);
  expect(
    await (await call('/api/v1/providers/onelink', 'GET', undefined, owner)).json(),
  ).toMatchObject({ credentialVersion: 2 });
  await refresh(owner);
  const id = await create(owner);
  const count = (await runtime.onelinkRequests()).length;
  expect((await send(id, 'prepared', 'PAUSE_WIRE', owner)).status).toBe(202);
  await expect.poll(() => runtime.onelinkPaused()).toBe(true);
  expect((await runtime.onelinkRequests()).length).toBe(count);
  const current = (await (
    await call('/api/v1/providers/onelink', 'GET', undefined, owner)
  ).json()) as { revision: number };
  expect(
    (
      await call(
        '/api/v1/providers/onelink/credential',
        'PUT',
        { apiKey: 'synthetic-after-prepare', expectedRevision: current.revision },
        owner,
      )
    ).status,
  ).toBe(200);
  expect(
    await (await call('/api/v1/providers/onelink', 'GET', undefined, owner)).json(),
  ).toMatchObject({
    credentialVersion: 3,
    credentialAuthState: 'unchecked',
    catalog: { current: false },
  });
  await runtime.releaseOnelink();
  expect(await terminal(id, 'prepared', 8000, owner)).toBe('completed');
  expect((await runtime.onelinkRequests()).at(-1)!.authorization).toBe(
    'Bearer synthetic-profile-rotated',
  );
  const stored = (
    await observer.query<{ model_binding: { credentialVersion: number } }>(
      'SELECT model_binding FROM mio_conversation_requests WHERE conversation_id=$1 AND request_id=$2',
      [id, 'prepared'],
    )
  ).rows[0]!;
  expect(stored.model_binding.credentialVersion).toBe(2);
  expect((await send(id, 'after-prepare', 'fresh input', owner)).status).toBe(202);
  expect(await terminal(id, 'after-prepare', 8000, owner)).toBe('completed');
  expect((await runtime.onelinkRequests()).slice(count).map((item) => item.authorization)).toEqual([
    'Bearer synthetic-profile-rotated',
    'Bearer synthetic-after-prepare',
  ]);
  await refresh(owner);
  expect((await send(id, 'after-prepare', 'fresh input', owner)).status).toBe(202);
  expect((await runtime.onelinkRequests()).length).toBe(count + 2);
});

it('discovers new exact IDs after startup and reuses declared protocols through the packed user flow', async () => {
  const suffix = randomBytes(8).toString('hex');
  const variants = [
    {
      id: `Future.Mixed:Route-X-${suffix}`,
      profile: 'openai-chat' as const,
      path: '/v1/chat/completions',
    },
    {
      id: `future.Mixed:Route-X-${suffix}`,
      profile: 'openai-chat' as const,
      path: '/v1/chat/completions',
    },
    {
      id: `openai-looking.Messages:${suffix}`,
      profile: 'anthropic-messages' as const,
      path: '/v1/messages',
    },
  ];
  const pendingId = `claude-looking.Pending:${suffix}`;
  const originalIds = ['deepseek-v4.1-flash', 'claude-sonnet-4.5-20250929'];
  const count = (await runtime.onelinkRequests()).length;
  try {
    await runtime.setOnelinkCatalog([
      ...originalIds,
      ...variants.map((item) => item.id),
      pendingId,
    ]);
    await refresh();
    const discovered = (await (await call('/api/v1/providers/onelink/models')).json()) as {
      items: {
        modelId: string;
        modelRef: string;
        modelKey: string;
        category: string | null;
        adaptation: unknown;
        unavailableReason: string;
      }[];
    };
    expect(discovered.items.filter((item) => item.modelId.endsWith(suffix))).toEqual([]);
    for (const rawId of [...variants.map((item) => item.id), pendingId, `absent-${suffix}`]) {
      const denied = await call('/api/v1/conversations', 'POST', {
        modelRef: `onelink:chat:${rawId}`,
      });
      expect(denied.status).toBe(409);
      expect(await denied.json()).toMatchObject({ error: { code: 'MODEL_HIDDEN' } });
    }
    expect((await runtime.onelinkRequests()).length).toBe(count);
    for (const variant of variants)
      await importDeclaration(
        declarationEnv,
        owners[0]!,
        await revision(),
        `onelink:chat:${variant.id}`,
        variant.profile,
      );
    const catalog = (await (
      await call('/api/v1/providers/onelink/models')
    ).json()) as typeof discovered;
    const additions = catalog.items.filter((item) => item.modelId.endsWith(suffix));
    expect(additions).toHaveLength(3);
    expect(new Set(additions.map((item) => item.modelKey)).size).toBe(3);
    const state = (await (await call('/api/v1/providers/onelink')).json()) as {
      credentialVersion: number;
      catalog: { version: number };
    };
    for (const variant of variants) {
      const model = additions.find((item) => item.modelId === variant.id)!;
      const id = await create(0, model.modelRef);
      const before = (await runtime.onelinkRequests()).length;
      for (const requestId of ['extension-first', 'extension-second']) {
        expect((await send(id, requestId, `remember ${variant.id}`)).status).toBe(202);
        expect(await terminal(id, requestId)).toBe('completed');
      }
      const requests = (await runtime.onelinkRequests()).slice(before);
      expect(requests).toHaveLength(2);
      expect(requests.map((request) => request.path)).toEqual([variant.path, variant.path]);
      expect(requests.map((request) => request.body.model)).toEqual([variant.id, variant.id]);
      expect(JSON.stringify(requests[1]!.body.messages)).toContain('fixture answer');
      const rows = (
        await observer.query<{ model_binding: Record<string, unknown> }>(
          'SELECT model_binding FROM mio_conversation_requests WHERE conversation_id=$1 ORDER BY created_at',
          [id],
        )
      ).rows;
      expect(rows).toHaveLength(2);
      for (const row of rows)
        expect(row.model_binding).toMatchObject({
          modelId: variant.id,
          modelKey: model.modelKey,
          profile: variant.profile,
          credentialVersion: state.credentialVersion,
          catalogVersion: state.catalog.version,
          adaptationVersion: 1,
        });
      expect((await call(`/api/v1/conversations/${id}/history`)).status).toBe(200);
    }
    expect((await runtime.onelinkRequests()).length).toBe(count + 6);
    const after = (await (
      await call('/api/v1/providers/onelink/models')
    ).json()) as typeof discovered;
    for (const model of additions)
      expect(after.items.find((item) => item.modelId === model.modelId)).toMatchObject({
        modelRef: model.modelRef,
        modelKey: model.modelKey,
      });
    expect(after.items.find((item) => item.modelId === pendingId)).toBeUndefined();
  } finally {
    await runtime.setOnelinkCatalog(originalIds);
    await refresh();
  }
}, 30000);

it('settles a real stream idle deadline without reposting the paid request', async () => {
  const id = await create();
  const count = (await runtime.onelinkRequests()).length;
  expect((await send(id, 'idle-deadline', 'HOLD until the configured idle deadline')).status).toBe(
    202,
  );
  expect(await terminal(id, 'idle-deadline', 40_000)).toBe('failed');
  const row = (
    await observer.query<{ model_observations: { finish: string; usageStatus: string }[] }>(
      'SELECT model_observations FROM mio_conversation_requests WHERE conversation_id=$1 AND request_id=$2',
      [id, 'idle-deadline'],
    )
  ).rows[0]!;
  expect(row.model_observations).toHaveLength(1);
  expect(['error', 'unknown']).toContain(row.model_observations[0]!.finish);
  expect(row.model_observations[0]!.usageStatus).toBe('unknown');
  expect((await runtime.onelinkRequests()).length).toBe(count + 1);
}, 45_000);

it('keeps history and routed chat usable after an empty discovery and blocks fresh inputs on platform hide', async () => {
  const id = await create();
  const unbound = await create();
  await observer.query('UPDATE mio_conversations SET model_binding=NULL WHERE id=$1', [unbound]);
  expect((await send(id, 'before-removal', 'remember before removal')).status).toBe(202);
  expect(await terminal(id, 'before-removal')).toBe('completed');
  await runtime.setOnelinkCatalog([]);
  await refresh();
  expect((await send(id, 'after-empty-discovery', 'still admitted')).status).toBe(202);
  expect(await terminal(id, 'after-empty-discovery')).toBe('completed');
  await observer.query(
    "UPDATE mio_provider_catalog_models SET user_visible=false WHERE raw_model_id='deepseek-v4.1-flash'",
  );
  const count = (await runtime.onelinkRequests()).length;
  for (const restart of [false, true]) {
    if (restart) {
      await runtime.stop();
      await runtime.start('database');
    }
    expect((await send(id, 'before-removal', 'remember before removal')).status).toBe(202);
    expect((await send(id, 'before-removal', 'different')).status).toBe(409);
    const fresh = await send(id, 'after-removal', 'no new bill');
    expect(fresh.status).toBe(409);
    expect(await fresh.json()).toMatchObject({ error: { code: 'MODEL_HIDDEN' } });
    expect((await call('/api/v1/conversations', 'POST', {})).status).toBe(409);
    expect(
      (await call(`/api/v1/conversations/${unbound}/model`, 'PUT', { modelRef: ref })).status,
    ).toBe(409);
    expect((await call(`/api/v1/conversations/${id}/history`)).status).toBe(200);
    expect((await runtime.onelinkRequests()).length).toBe(count);
    expect(
      (
        await observer.query(
          'SELECT * FROM mio_conversation_requests WHERE conversation_id=$1 AND request_id=$2',
          [id, 'after-removal'],
        )
      ).rows,
    ).toHaveLength(0);
  }
});
