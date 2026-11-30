import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { AttachmentId } from '@deepseek-ai/dsh-attachment';
import { SessionId } from '@deepseek-ai/dsh-session';
import type { SessionEvent } from '@deepseek-ai/dsh-session';
import { createUserMessage, ToolCallId } from '@deepseek-ai/dsh-llm';
import type { StreamChunk } from '@deepseek-ai/dsh-llm';
import { defineTool } from '@deepseek-ai/dsh-tools';
import { Pool } from 'pg';
import { expect, it, onTestFinished, vi } from 'vitest';
import { assetSchemaSQL } from '../../src/assets/schema.ts';
import { assetLibrarySchemaSQL } from '../../src/asset-library/schema.ts';
import { conversationSchemaSQL } from '../../src/conversations/schema.ts';
import { createHistoryStore } from '../../src/asset-library/history.ts';
import { historyImageReferences } from '../../src/dsh/history-images.ts';
import { authorizeConversationImageTools } from '../../src/dsh/policy.ts';
import * as mixed from '../../src/dsh/mixed-session-persistence.ts';
import { authDatabase } from '../support/auth-database.ts';
import {
  kernelRuntime,
  modelOptions,
  ScriptedModel,
  textResponse,
} from '../support/kernel-runtime.ts';

const privateBody = 'private transcript text must never enter a backfill report';
const image = (id: string) =>
  'mio-v1:' + id + ':' + 'a'.repeat(64) + ':' + 'b'.repeat(64) + ':' + 'c'.repeat(64);
type Card = { meta: NonNullable<SessionEvent<'tool/result'>['data']['meta']>; images?: string[] };
function imageCard(assetIds: string[]) {
  return {
    kind: 'mio.image-job',
    tool: 'get_image_job',
    job: {
      jobId: randomUUID(),
      status: 'partial',
      requestedCount: 4,
      errorCode: null,
      assetIds,
      outputs: assetIds.map((assetId, index) => ({ index: index * 2, assetId })),
    },
  };
}
function videoCard(assetIds: (string | null)[]) {
  return {
    kind: 'mio.video-job',
    tool: 'get_video_job',
    job: {
      jobId: randomUUID(),
      status: 'completed',
      mode: 'text_to_video',
      modelRef: 'onelink:model:fixture',
      createdAt: '2026-11-27T00:00:00.000Z',
      errorCode: null,
      outputs: assetIds.map((assetId, index) => ({
        index,
        assetId,
        status: assetId ? 'registered' : 'failed',
        errorCode: assetId ? null : 'OUTPUT_FAILED',
        width: null,
        height: null,
        durationSeconds: null,
        hasAudio: null,
      })),
    },
  };
}
function cardsResponse(count: number): StreamChunk[] {
  const result: StreamChunk[] = [];
  for (let index = 0; index < count; index++) {
    const id = ToolCallId('persisted-card-' + index),
      args = JSON.stringify({ position: index });
    result.push(
      { type: 'block-start', index, blockType: 'tool-call' },
      { type: 'tool-call-delta', index, id, name: 'get_image_job', argumentsDelta: args },
      {
        type: 'block-end',
        index,
        block: { type: 'tool-call', id, name: 'get_image_job', arguments: args },
      },
    );
  }
  result.push({ type: 'finish', reason: { kind: 'tool-calls' } });
  return result;
}
async function fixture() {
  const assetDatabase = await authDatabase(),
    conversationDatabase = await authDatabase();
  const assets = new Pool({ connectionString: assetDatabase.url });
  const conversations = new Pool({ connectionString: conversationDatabase.url });
  const root = await mkdtemp(join(tmpdir(), 'mio-conversation-reference-'));
  await mkdir(join(root, 'sessions'));
  await mkdir(join(root, 'sessions-zstd'));
  onTestFinished(async () => {
    await Promise.all([assets.end(), conversations.end()]);
    await Promise.all([assetDatabase.close(), conversationDatabase.close()]);
    await rm(root, { recursive: true });
  });
  await assets.query(assetSchemaSQL);
  await assets.query(assetLibrarySchemaSQL);
  await conversations.query(conversationSchemaSQL);
  const asset = async (owner = 'owner', contentType = 'image/png') => {
    const id = randomUUID();
    await assets.query(
      "INSERT INTO mio_assets(id,owner_id,filename,content_type,size_bytes,staging_key,raw_key,state,expires_at) VALUES($1,$2,'fixture', $5,3,$3,$4,'ready',now())",
      [id, owner, 'stage/' + id, 'raw/' + id, contentType],
    );
    return id;
  };
  const conversation = async (sessionId: string) => {
    const id = randomUUID();
    await conversations.query(
      "INSERT INTO mio_conversations(id,owner_id,dsh_session_id,state) VALUES($1,'owner',$2,'ready')",
      [id, sessionId],
    );
    return id;
  };
  const seed = async (
    id: string,
    attachments: string[] = [],
    compressed = false,
    cards: Card[] = [],
    forkId?: string,
  ) => {
    const ctx = await kernelRuntime(
      join(root, 'sessions'),
      new ScriptedModel([
        ...(cards.length ? [cardsResponse(cards.length)] : []),
        textResponse('ok'),
      ]),
      compressed
        ? (context) =>
            context.plugin(mixed, {
              legacyRoot: join(root, 'sessions'),
              compressedRoot: join(root, 'sessions-zstd'),
            })
        : undefined,
    );
    try {
      const handle = await ctx.mioKernel.create(id, modelOptions, (agentCtx, agent) => {
        if (!cards.length) return;
        authorizeConversationImageTools(agentCtx, agent);
        agentCtx.tools.register(
          defineTool({
            name: 'get_image_job',
            description: 'Persist test-only presentation cards.',
            parameters: { position: { type: 'integer', required: true } },
            output: {
              schema: {
                type: 'object',
                additionalProperties: false,
                properties: { position: { type: 'integer', required: true } },
              },
              render: (_args, value) => [
                { type: 'text', text: privateBody },
                ...(cards[value.position]!.images ?? []).map((assetId) => ({
                  type: 'image' as const,
                  attachment: {
                    attachmentId: AttachmentId(image(assetId)),
                    mediaType: 'image/png' as const,
                    bytes: 3,
                    width: 1,
                    height: 1,
                  },
                })),
              ],
              presentationMeta: (_args, value) => cards[value.position]!.meta,
            },
            execute: async (args) => ({ position: args.position }),
          }),
        );
      });
      try {
        handle.agent.followup(
          createUserMessage({
            source: { kind: 'user' },
            content: [
              { type: 'text', text: privateBody },
              ...attachments.map((attachmentId) => ({
                type: 'image' as const,
                attachment: {
                  attachmentId: AttachmentId(attachmentId),
                  mediaType: 'image/png' as const,
                  bytes: 3,
                  width: 1,
                  height: 1,
                },
              })),
            ],
          }),
        );
        await handle.agent.whenIdle();
        await ctx.mioKernel.flush(handle.agent.session);
        const reader = await ctx.sessionPersistence.open(SessionId(id), 'read');
        let seq: number;
        let events: readonly SessionEvent[];
        try {
          events = (await reader.read(0)).events;
          seq = events.find((event) => event.type === 'user/message')!.seq;
        } finally {
          await reader.close();
        }
        const snapshot = await ctx.sessionPersistence.stat(SessionId(id));
        expect(snapshot?.location?.path).toBeTypeOf('string');
        expect(events!.filter((event) => event.type === 'tool/result')).toHaveLength(cards.length);
        let fork: { path: string; events: readonly SessionEvent[] } | undefined;
        if (forkId) {
          await ctx.mioKernel.createFork(id, forkId, events!, modelOptions);
          const inherited = await ctx.mioKernel.readPersistedHistory(forkId);
          const forkSnapshot = await ctx.sessionPersistence.stat(SessionId(forkId));
          expect(inherited.inheritedEventCount).toBe(events!.length);
          expect(forkSnapshot?.location?.path).toBeTypeOf('string');
          fork = { path: forkSnapshot!.location!.path, events: inherited.events };
        }
        return { path: snapshot!.location!.path, seq, events: events!, fork };
      } finally {
        await handle.dispose();
      }
    } finally {
      await ctx.fiber.dispose();
    }
  };
  const env = {
    ...process.env,
    MIO_ASSETS_DATABASE_URL: assetDatabase.url,
    MIO_CONVERSATIONS_DATABASE_URL: conversationDatabase.url,
    DSH_HOME: root,
    DSH_TELEMETRY_DISABLED: '1',
  };
  const run = (apply: boolean, extra: NodeJS.ProcessEnv = {}) => {
    const child = spawnSync(
      process.execPath,
      ['scripts/service/backfill-conversation-references.ts', ...(apply ? ['--apply'] : [])],
      { env: { ...env, ...extra }, encoding: 'utf8', timeout: 30000 },
    );
    expect(child.error).toBeUndefined();
    expect(child.stdout + child.stderr).not.toContain(privateBody);
    return { code: child.status, error: child.stderr, report: JSON.parse(child.stdout) };
  };
  return {
    assets,
    conversations,
    root,
    asset,
    conversation,
    seed,
    run,
    env,
    assetDatabase,
    conversationDatabase,
  };
}
function readOnly(value: string): string {
  const url = new URL(value);
  url.searchParams.set(
    'options',
    (url.searchParams.get('options') ?? '') + ' -cdefault_transaction_read_only=on',
  );
  return url.toString();
}

it('protects both storage formats but refuses a clean result until a missing session is genuinely readable', async () => {
  const f = await fixture(),
    asset = await f.asset();
  const logs = [];
  for (const compressed of [false, true]) {
    const sessionId = compressed ? 'compressed-session' : 'legacy-session';
    logs.push(await f.seed(sessionId, [image(asset)], compressed));
    await f.conversation(sessionId);
  }
  const missing = await f.conversation('missing-session');
  const before = await Promise.all(logs.map((log) => readFile(log.path)));
  const preview = f.run(false, {
    MIO_ASSETS_DATABASE_URL: readOnly(f.assetDatabase.url),
    MIO_CONVERSATIONS_DATABASE_URL: readOnly(f.conversationDatabase.url),
  });
  expect(preview.code, preview.error).toBe(2);
  expect(preview.report).toMatchObject({
    status: 'incomplete',
    conversations: 3,
    unreadable: 1,
    image_events: 2,
    inputs: 2,
    missing_reference: 2,
    bound: 0,
  });
  expect(preview.report.details).toContainEqual({
    conversationId: missing,
    code: 'SESSION_NOT_FOUND',
  });
  expect((await f.assets.query('SELECT id FROM mio_library_references')).rowCount).toBe(0);
  const applied = f.run(true);
  expect(applied.code, applied.error).toBe(2);
  expect(applied.report).toMatchObject({ status: 'incomplete', bound: 2, unreadable: 1 });
  const repeat = f.run(true);
  expect(repeat.code, repeat.error).toBe(2);
  expect(repeat.report).toMatchObject({ bound: 0, missing_reference: 0, unreadable: 1 });
  expect(await Promise.all(logs.map((log) => readFile(log.path)))).toEqual(before);
  await f.seed('missing-session');
  const repaired = f.run(false);
  expect(repaired.code, repaired.error).toBe(0);
  expect(repaired.report).toMatchObject({
    status: 'observed',
    unreadable: 0,
    missing_reference: 0,
    bound: 0,
    cleanup_failures: 0,
  });
});

it('distinguishes unsupported formats, corrupt logs and unknown image identities without leaking or rewriting their bodies', async () => {
  const f = await fixture();
  const future = await f.seed('future-session');
  const corrupt = await f.seed('corrupt-session');
  const unknown = await f.seed('unknown-image-session', ['foreign-private-image-identity']);
  const ids = [
    await f.conversation('future-session'),
    await f.conversation('corrupt-session'),
    await f.conversation('unknown-image-session'),
  ];
  const contents = (await readFile(future.path, 'utf8')).split('\n');
  const header = JSON.parse(contents[0]!);
  expect(header.version).toBeTypeOf('number');
  header.version = 999;
  contents[0] = JSON.stringify(header);
  await writeFile(future.path, contents.join('\n'));
  const futurePath = join(dirname(future.path), basename(future.path).replace(/v\d+/, 'v999'));
  expect(futurePath).not.toBe(future.path);
  await rename(future.path, futurePath);
  const broken = (await readFile(corrupt.path, 'utf8')).split('\n');
  broken.splice(1, 0, 'this is private corrupt body content');
  await writeFile(corrupt.path, broken.join('\n'));
  const paths = [futurePath, corrupt.path, unknown.path];
  const before = await Promise.all(paths.map((path) => readFile(path)));
  const result = f.run(false);
  expect(result.code, result.error).toBe(2);
  expect(result.report).toMatchObject({ status: 'incomplete', unreadable: 3, bound: 0 });
  expect(result.report.details).toEqual(
    expect.arrayContaining([
      { conversationId: ids[0], code: 'SESSION_FORMAT_UNSUPPORTED' },
      { conversationId: ids[1], code: 'SESSION_CORRUPT' },
      { conversationId: ids[2], code: 'IMAGE_IDENTITY_UNREADABLE' },
    ]),
  );
  expect(JSON.stringify(result.report) + result.error).not.toContain(
    'foreign-private-image-identity',
  );
  expect(JSON.stringify(result.report) + result.error).not.toContain('private corrupt body');
  expect(await Promise.all(paths.map((path) => readFile(path)))).toEqual(before);
});

it('counts only committed positions when a later image in one event fails, then resumes idempotently', async () => {
  const f = await fixture();
  const ids = [await f.asset(), await f.asset()].sort((a, b) => a.localeCompare(b));
  await f.seed('atomic-event', ids.map(image));
  await f.conversation('atomic-event');
  await f.assets.query(
    "CREATE FUNCTION reject_conversation_hold() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'injected'; END $$; CREATE TRIGGER reject_conversation_hold BEFORE INSERT ON mio_library_references FOR EACH ROW WHEN (NEW.consumer_kind='conversation-image' AND NEW.position_key='input:1') EXECUTE FUNCTION reject_conversation_hold()",
  );
  try {
    const failed = f.run(true);
    expect(failed.code).toBe(1);
    expect(failed.report).toMatchObject({
      status: 'incomplete',
      phase: 'scan',
      errorCode: 'P0001',
      bound: 0,
      unreadable: 0,
    });
    expect((await f.assets.query('SELECT id FROM mio_library_references')).rowCount).toBe(0);
  } finally {
    await f.assets.query(
      'DROP TRIGGER reject_conversation_hold ON mio_library_references; DROP FUNCTION reject_conversation_hold()',
    );
  }
  const applied = f.run(true);
  expect(applied.code, applied.error).toBe(0);
  expect(applied.report).toMatchObject({ status: 'observed', bound: 2 });
  expect(f.run(true).report).toMatchObject({ bound: 0, missing_reference: 0 });
});

it('reports owner violations and exact-position conflicts without changing the existing hold', async () => {
  const f = await fixture();
  const own = await f.asset(),
    foreign = await f.asset('other');
  const log = await f.seed('invalid-assets', [image(own), image(foreign)]);
  const conversationId = await f.conversation('invalid-assets');
  await f.assets.query(
    "INSERT INTO mio_library_references(id,owner_id,asset_id,consumer_kind,resource_id,position_key) VALUES($1,'owner',$2,'conversation-image',$3,'input:0')",
    [randomUUID(), foreign, JSON.stringify([conversationId, 'history:' + log.seq, 'persisted'])],
  );
  const before = (await f.assets.query('SELECT * FROM mio_library_references')).rows;
  const result = f.run(true);
  expect(result.code, result.error).toBe(2);
  expect(result.report).toMatchObject({
    status: 'incomplete',
    invalid_asset: 1,
    conflicting_reference: 1,
    bound: 0,
  });
  expect(result.report.details).toEqual(
    expect.arrayContaining([
      { conversationId, seq: log.seq, position: 'input:0', code: 'REFERENCE_CONFLICT' },
      { conversationId, seq: log.seq, position: 'input:1', code: 'ASSET_NOT_CONFIRMED' },
    ]),
  );
  expect((await f.assets.query('SELECT * FROM mio_library_references')).rows).toEqual(before);
});

it('reports a ready asset with an empty raw key as invalid and does not bind it', async () => {
  const f = await fixture();
  const asset = await f.asset();
  await f.assets.query("UPDATE mio_assets SET raw_key='' WHERE id=$1", [asset]);
  await f.seed('empty-raw', [image(asset)]);
  await f.conversation('empty-raw');
  for (const apply of [false, true]) {
    const result = f.run(apply);
    expect(result.code, result.error).toBe(2);
    expect(result.report).toMatchObject({
      status: 'incomplete',
      invalid_asset: 1,
      missing_reference: 1,
      bound: 0,
    });
  }
  expect((await f.assets.query('SELECT id FROM mio_library_references')).rowCount).toBe(0);
});

it('bounds missing-session diagnostics across metadata pages and never fabricates a source session', async () => {
  const f = await fixture();
  await f.conversations.query(
    "INSERT INTO mio_conversations(id,owner_id,dsh_session_id,state) SELECT gen_random_uuid(),'owner','missing-'||n,'ready' FROM generate_series(1,105) n",
  );
  const result = f.run(false);
  expect(result.code, result.error).toBe(2);
  expect(result.report).toMatchObject({
    status: 'incomplete',
    conversations: 105,
    unreadable: 105,
    omitted_details: 5,
    bound: 0,
  });
  expect(result.report.details).toHaveLength(100);
  expect(
    result.report.details.every((detail: { code: string }) => detail.code === 'SESSION_NOT_FOUND'),
  ).toBe(true);
  expect(await readdir(join(f.root, 'sessions'))).toEqual([]);
  expect(await readdir(join(f.root, 'sessions-zstd'))).toEqual([]);
});

it('handles SIGTERM while waiting for an asset lock without committing a new position', async () => {
  const f = await fixture(),
    asset = await f.asset();
  await f.seed('interrupted-session', [image(asset)]);
  await f.conversation('interrupted-session');
  const writer = await f.assets.connect();
  const pid = (await writer.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]!.pid;
  await writer.query('BEGIN');
  await writer.query('SELECT id FROM mio_assets WHERE id=$1 FOR UPDATE', [asset]);
  const child = spawn(
    process.execPath,
    ['scripts/service/backfill-conversation-references.ts', '--apply'],
    { env: f.env, stdio: ['ignore', 'pipe', 'pipe'] },
  );
  let output = '',
    errors = '';
  child.stdout.on('data', (chunk: Buffer) => {
    output += chunk.toString();
  });
  child.stderr.on('data', (chunk: Buffer) => {
    errors += chunk.toString();
  });
  const exited = new Promise<number | null>((resolve, reject) => {
    child.once('error', reject);
    child.once('close', resolve);
  });
  try {
    await vi.waitFor(
      async () =>
        expect(
          (
            await f.assets.query(
              "SELECT 1 FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid)) AND query LIKE 'SELECT 1 FROM mio_assets%'",
              [pid],
            )
          ).rowCount,
        ).toBeGreaterThan(0),
      { timeout: 4000 },
    );
    expect(child.kill('SIGTERM')).toBe(true);
    await vi.waitFor(() =>
      expect(errors).toContain('CONVERSATION_REFERENCE_BACKFILL_INTERRUPTING'),
    );
    await writer.query('COMMIT');
    expect(await exited, errors).toBe(1);
    expect(JSON.parse(output)).toMatchObject({
      status: 'incomplete',
      signal: 'SIGTERM',
      bound: 0,
      cleanup_failures: 0,
    });
    expect((await f.assets.query('SELECT id FROM mio_library_references')).rowCount).toBe(0);
  } finally {
    await writer.query('ROLLBACK');
    writer.release();
    if (child.exitCode === null) child.kill();
    await exited;
  }
});

it.each([false, true])(
  'backfills PNG/MP4 cards and their persisted fork in storage format compressed=%s without rewriting transcripts',
  async (compressed) => {
    const f = await fixture(),
      png = await f.asset(),
      mp4 = await f.asset('owner', 'video/mp4');
    const log = await f.seed(
      'media-source',
      [image(png)],
      compressed,
      [
        { meta: imageCard([png, png]), images: [png] },
        { meta: videoCard([null, mp4, mp4]) },
        { meta: imageCard([]) },
        { meta: videoCard([]) },
      ],
      'media-fork',
    );
    const sourceId = await f.conversation('media-source'),
      forkId = await f.conversation('media-fork');
    const paths = [log.path, log.fork!.path],
      before = await Promise.all(paths.map((path) => readFile(path)));
    const cards = log.events.filter((event) => event.type === 'tool/result');
    expect(cards.map((event) => event.data.message.isError)).toEqual([false, false, false, false]);
    const expected = [
      { seq: log.seq, assetIds: [png] },
      { seq: cards[0]!.seq, assetIds: [png, png, png] },
      { seq: cards[1]!.seq, assetIds: [mp4, mp4] },
    ];
    expect(historyImageReferences(log.events)).toEqual(expected);
    expect(historyImageReferences(log.fork!.events)).toEqual(expected);
    expect(historyImageReferences(log.events, cards[0]!.seq)).toEqual(expected.slice(0, 2));
    const preview = f.run(false, {
      MIO_ASSETS_DATABASE_URL: readOnly(f.assetDatabase.url),
      MIO_CONVERSATIONS_DATABASE_URL: readOnly(f.conversationDatabase.url),
    });
    expect(preview.code, preview.error).toBe(0);
    expect(preview.report).toMatchObject({
      status: 'observed',
      conversations: 2,
      image_events: 6,
      inputs: 12,
      missing_reference: 12,
      bound: 0,
      unreadable: 0,
    });
    expect((await f.assets.query('SELECT id FROM mio_library_references')).rowCount).toBe(0);
    const applied = f.run(true);
    expect(applied.code, applied.error).toBe(0);
    expect(applied.report).toMatchObject({ status: 'observed', bound: 12, invalid_asset: 0 });
    for (const id of [sourceId, forkId]) {
      const rows = (
        await f.assets.query(
          'SELECT resource_id,position_key,asset_id FROM mio_library_references WHERE consumer_kind=$1 AND owner_id=$2 ORDER BY resource_id,position_key',
          ['conversation-image', 'owner'],
        )
      ).rows.filter((row) => JSON.parse(row.resource_id)[0] === id);
      expect(rows).toHaveLength(6);
      for (const event of expected) {
        expect(
          rows.filter(
            (row) => row.resource_id === JSON.stringify([id, 'history:' + event.seq, 'persisted']),
          ),
        ).toEqual(
          event.assetIds.map((assetId, index) => ({
            resource_id: JSON.stringify([id, 'history:' + event.seq, 'persisted']),
            position_key: 'input:' + index,
            asset_id: assetId,
          })),
        );
      }
    }
    const references = (
      await f.assets.query('SELECT *,xmin::text AS version FROM mio_library_references ORDER BY id')
    ).rows;
    const replay = f.run(true);
    expect(replay.code, replay.error).toBe(0);
    expect(replay.report).toMatchObject({
      status: 'observed',
      bound: 0,
      missing_reference: 0,
      inputs: 12,
    });
    expect(
      (
        await f.assets.query(
          'SELECT *,xmin::text AS version FROM mio_library_references ORDER BY id',
        )
      ).rows,
    ).toEqual(references);
    expect(await Promise.all(paths.map((path) => readFile(path)))).toEqual(before);
  },
);

it('refuses malformed persisted media cards without leaking metadata or binding their otherwise valid content blocks', async () => {
  const f = await fixture(),
    png = await f.asset(),
    mp4 = await f.asset('owner', 'video/mp4');
  const malformed = [
    { ...imageCard([png]), owner: privateBody },
    {
      ...imageCard([png]),
      job: { ...imageCard([png]).job, outputs: [{ index: 0, assetId: mp4 }] },
    },
    {
      ...videoCard([mp4]),
      job: { ...videoCard([mp4]).job, outputs: [{ index: 0, assetId: privateBody }] },
    },
    { kind: 'mio.video-job', owner: privateBody, url: 'https://private.invalid/' + mp4 },
  ];
  const paths: string[] = [];
  for (const [index, meta] of malformed.entries()) {
    const session = 'malformed-card-' + index;
    paths.push((await f.seed(session, [], index % 2 === 1, [{ meta, images: [png] }])).path);
    await f.conversation(session);
  }
  const before = await Promise.all(paths.map((path) => readFile(path)));
  for (const apply of [false, true, true]) {
    const result = f.run(apply);
    expect(result.code, result.error).toBe(2);
    expect(result.report).toMatchObject({
      status: 'incomplete',
      conversations: 4,
      unreadable: 4,
      inputs: 0,
      bound: 0,
      image_events: 0,
    });
    expect(
      result.report.details.every(
        (detail: { code: string }) => detail.code === 'MEDIA_IDENTITY_UNREADABLE',
      ),
    ).toBe(true);
    expect(JSON.stringify(result.report) + result.error).not.toContain('private.invalid');
    expect(JSON.stringify(result.report) + result.error).not.toContain(mp4);
    expect((await f.assets.query('SELECT id FROM mio_library_references')).rowCount).toBe(0);
  }
  expect(await Promise.all(paths.map((path) => readFile(path)))).toEqual(before);
});

it('rolls back a card event when an insert fails and resumes its repeated positions idempotently', async () => {
  const f = await fixture(),
    png = await f.asset(),
    mp4 = await f.asset('owner', 'video/mp4');
  const log = await f.seed('atomic-media-card', [], true, [
    { meta: videoCard([mp4, mp4]), images: [png] },
  ]);
  await f.conversation('atomic-media-card');
  const before = await readFile(log.path);
  await f.assets.query(
    "CREATE FUNCTION reject_media_hold() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'private failure'; END $$; CREATE TRIGGER reject_media_hold BEFORE INSERT ON mio_library_references FOR EACH ROW WHEN (NEW.consumer_kind='conversation-image' AND NEW.position_key='input:2') EXECUTE FUNCTION reject_media_hold()",
  );
  try {
    const failed = f.run(true);
    expect(failed.code).toBe(1);
    expect(failed.report).toMatchObject({ status: 'incomplete', errorCode: 'P0001', bound: 0 });
    expect(failed.error).not.toContain('private failure');
    expect((await f.assets.query('SELECT id FROM mio_library_references')).rowCount).toBe(0);
  } finally {
    await f.assets.query(
      'DROP TRIGGER reject_media_hold ON mio_library_references; DROP FUNCTION reject_media_hold()',
    );
  }
  const applied = f.run(true);
  expect(applied.code, applied.error).toBe(0);
  expect(applied.report).toMatchObject({ status: 'observed', bound: 3 });
  const replay = f.run(true);
  expect(replay.code, replay.error).toBe(0);
  expect(replay.report).toMatchObject({ status: 'observed', bound: 0, missing_reference: 0 });
  expect(await readFile(log.path)).toEqual(before);
});

it('rejects cross-owner inherited card outputs atomically through the existing conversation-image hold', async () => {
  const f = await fixture();
  const ids = [await f.asset(), await f.asset()].sort((a, b) => a.localeCompare(b));
  await f.assets.query(
    "UPDATE mio_assets SET owner_id='other',content_type='video/mp4' WHERE id=$1",
    [ids[1]],
  );
  const log = await f.seed('foreign-card', [], false, [{ meta: videoCard(ids) }]);
  const conversationId = await f.conversation('foreign-card');
  const before = await readFile(log.path);
  const store = await createHistoryStore(f.assetDatabase.url, 'test-only', {
    downloadUrl: () => 'signed',
  });
  onTestFinished(() => store.close());
  const event = historyImageReferences(log.events)[0]!;
  expect(event.assetIds).toEqual(ids);
  await expect(
    store.holdConversationInputs(
      'owner',
      conversationId,
      'fork:' + event.seq,
      'persisted',
      event.assetIds,
    ),
  ).rejects.toThrow();
  expect((await f.assets.query('SELECT id FROM mio_library_references')).rowCount).toBe(0);
  const preview = f.run(false);
  expect(preview.code, preview.error).toBe(2);
  expect(preview.report).toMatchObject({
    status: 'incomplete',
    invalid_asset: 1,
    bound: 0,
    inputs: 2,
  });
  expect(preview.report.details).toContainEqual({
    conversationId,
    seq: event.seq,
    position: 'input:1',
    code: 'ASSET_NOT_CONFIRMED',
  });
  expect(await readFile(log.path)).toEqual(before);
});

it('leaves foreign-only card positions unbound during apply and replay', async () => {
  const f = await fixture(),
    foreign = await f.asset('other', 'video/mp4');
  const log = await f.seed('foreign-only-card', [], true, [
    { meta: videoCard([null, foreign, foreign]) },
  ]);
  await f.conversation('foreign-only-card');
  const before = await readFile(log.path);
  for (let attempt = 0; attempt < 2; attempt++) {
    const result = f.run(true);
    expect(result.code, result.error).toBe(2);
    expect(result.report).toMatchObject({
      status: 'incomplete',
      bound: 0,
      invalid_asset: 2,
      missing_reference: 2,
      inputs: 2,
    });
    expect((await f.assets.query('SELECT id FROM mio_library_references')).rowCount).toBe(0);
  }
  expect(await readFile(log.path)).toEqual(before);
});

function retainedAudioCard(assetId: string, tool = 'get_audio_job', kind = 'tts') {
  return {
    kind: 'mio.audio-job',
    tool,
    job: {
      jobId: randomUUID(),
      kind,
      status: 'ready',
      errorCode: null,
      recordId: randomUUID(),
      voiceRef: randomUUID(),
      text: privateBody,
      parameters: null,
      recoverable: false,
      cancelRequested: false,
      assetIds: [assetId],
      outputs: [{ index: 0, assetId, durationMs: 1000, format: 'mp3' }],
    },
  };
}

it.each([false, true])(
  'backfills durable audio cards in compressed=%s without rewriting source bytes',
  async (compressed) => {
    const f = await fixture(),
      output = await f.asset('owner', 'audio/mpeg');
    const sessionId = compressed ? 'audio-compressed' : 'audio-legacy';
    const log = await f.seed(sessionId, [], compressed, [
      { meta: retainedAudioCard(output, 'submit_audio_job') },
      { meta: retainedAudioCard(output) },
      { meta: retainedAudioCard(output, 'clone_audio_voice', 'clone') },
    ]);
    const conversationId = await f.conversation(sessionId);
    const before = await readFile(log.path);
    const assetsBefore = (await f.assets.query('SELECT * FROM mio_assets ORDER BY id')).rows;
    const preview = f.run(false, {
      MIO_ASSETS_DATABASE_URL: readOnly(f.assetDatabase.url),
      MIO_CONVERSATIONS_DATABASE_URL: readOnly(f.conversationDatabase.url),
    });
    expect(preview.code, preview.error).toBe(0);
    expect(preview.report).toMatchObject({
      conversations: 1,
      unreadable: 0,
      image_events: 3,
      inputs: 3,
      missing_reference: 3,
      bound: 0,
    });
    expect((await f.assets.query('SELECT id FROM mio_library_references')).rows).toEqual([]);
    const applied = f.run(true);
    expect(applied.code, applied.error).toBe(0);
    expect(applied.report).toMatchObject({
      inputs: 3,
      missing_reference: 3,
      bound: 3,
      unreadable: 0,
    });
    const expected = log.events
      .filter(
        (event) =>
          event.type === 'tool/result' &&
          !event.data.message.isError &&
          event.data.meta !== null &&
          typeof event.data.meta === 'object' &&
          !Array.isArray(event.data.meta) &&
          event.data.meta.kind === 'mio.audio-job',
      )
      .map((event) => ({
        consumer_kind: 'conversation-image',
        resource_id: JSON.stringify([conversationId, 'history:' + event.seq, 'persisted']),
        position_key: 'input:0',
        asset_id: output,
      }))
      .sort((a, b) => (a.resource_id < b.resource_id ? -1 : a.resource_id > b.resource_id ? 1 : 0));
    expect(expected).toHaveLength(3);
    expect(
      (
        await f.assets.query(
          'SELECT consumer_kind,resource_id,position_key,asset_id FROM mio_library_references ORDER BY resource_id COLLATE "C"',
        )
      ).rows,
    ).toEqual(expected);
    const repeated = f.run(true);
    expect(repeated.code, repeated.error).toBe(0);
    expect(repeated.report).toMatchObject({
      inputs: 3,
      missing_reference: 0,
      bound: 0,
      unreadable: 0,
    });
    expect(await readFile(log.path)).toEqual(before);
    expect((await f.assets.query('SELECT * FROM mio_assets ORDER BY id')).rows).toEqual(
      assetsBefore,
    );
    expect((await f.assets.query('SELECT id FROM mio_library_history')).rows).toEqual([]);
  },
);

it('keeps malformed audio-card history unknown and never applies an otherwise readable earlier audio position', async () => {
  const f = await fixture(),
    output = await f.asset('owner', 'audio/mpeg');
  const valid = retainedAudioCard(output);
  const log = await f.seed('malformed-audio', [], true, [
    { meta: valid },
    { meta: { ...valid, job: { ...valid.job, privateUrl: 'must-never-appear-in-diagnostics' } } },
  ]);
  const conversationId = await f.conversation('malformed-audio');
  const before = await readFile(log.path);
  for (const apply of [false, true]) {
    const result = f.run(apply);
    expect(result.code, result.error).toBe(2);
    expect(result.report).toMatchObject({
      status: 'incomplete',
      unreadable: 1,
      image_events: 0,
      inputs: 0,
      bound: 0,
    });
    expect(result.report.details).toEqual([{ conversationId, code: 'MEDIA_IDENTITY_UNREADABLE' }]);
    expect(JSON.stringify(result.report)).not.toContain('must-never-appear-in-diagnostics');
    expect((await f.assets.query('SELECT id FROM mio_library_references')).rows).toEqual([]);
  }
  expect(await readFile(log.path)).toEqual(before);
});
