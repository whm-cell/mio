import { randomBytes } from 'node:crypto';
import { isUuidV4 } from '@mio/foundation/identifiers';
import { Pool } from 'pg';
import { expect, it, onTestFinished, vi } from 'vitest';
import { AccountDomainStore } from '../../src/account-deletion/domain-store.ts';
import { accountClosureSchemaSQL } from '../../src/account-deletion/domain-schema.ts';
import {
  deleteCustomProviderAccount,
  revokeCustomProviderAccount,
} from '../../src/custom-providers/storage/account-deletion.ts';
import { createCustomProviderStore } from '../../src/custom-providers/storage/index.ts';
import { writeCustomProviderPolicy } from '../../src/custom-providers/storage/policy.ts';
import {
  checkCustomProviderSchema,
  customProviderSchemaSQL,
} from '../../src/custom-providers/storage/schema.ts';
import type { CatalogVoice, VoiceFilters } from '../../src/audio/voices/contracts.ts';
import { authDatabase } from '../support/auth-database.ts';

const filters: VoiceFilters = {
  search: '',
  source: null,
  favorite: null,
  before: null,
  limit: 100,
};
const catalog = (upstreamId: string, source: CatalogVoice['source'] = 'system'): CatalogVoice => ({
  upstreamId,
  source,
  name: upstreamId,
  descriptions: ['English voice'],
});

async function fixture() {
  const database = await authDatabase();
  const pool = new Pool({ connectionString: database.url });
  await pool.query(accountClosureSchemaSQL([]) + customProviderSchemaSQL);
  await writeCustomProviderPolicy(pool, {
    expectedRevision: 0,
    enabled: true,
    updatedBy: 'fixture',
  });
  const store = await createCustomProviderStore({
    databaseURL: database.url,
    masterKey: randomBytes(32),
    masterKeyId: 'voice-fixture',
  });
  onTestFinished(async () => {
    await store.close();
    await pool.end();
    await database.close();
  });
  const input = {
    displayName: 'Voice relay',
    baseUrl: 'https://relay.fixture/v1',
    apiKey: 'voice-secret',
    authMode: 'bearer',
    defaultProtocol: 'openai-chat',
  } as const;
  const first = await store.createProvider('owner', input);
  const second = await store.createProvider('owner', input);
  const foreign = await store.createProvider('other', input);
  return { database, pool, store, first, second, foreign };
}

it('generates voice UUIDs and enforces the declared upstream byte and name codepoint boundaries', async () => {
  const { pool, first } = await fixture();
  const insert = (upstreamId: string, name: string) =>
    pool.query<{ id: string }>(
      `INSERT INTO mio_custom_provider_voices(provider_id,owner_id,source,upstream_id,name)
      VALUES($1,'owner','system',$2,$3) RETURNING id`,
      [first.id, upstreamId, name],
    );
  const firstId = (await insert('😀'.repeat(64), '😀'.repeat(100))).rows[0]!.id;
  const secondId = (await insert('short', 'x')).rows[0]!.id;
  expect(isUuidV4(firstId)).toBe(true);
  expect(isUuidV4(secondId)).toBe(true);
  expect(secondId).not.toBe(firstId);
  for (const [upstreamId, name] of [
    ['', 'Valid'],
    ['v'.repeat(257), 'Valid'],
    ['😀'.repeat(65), 'Valid'],
    ['line\nbreak', 'Valid'],
    ['voice', ''],
    ['voice', 'x'.repeat(101)],
    ['voice', '😀'.repeat(101)],
  ] as const)
    await expect(insert(upstreamId, name)).rejects.toMatchObject({ code: '23514' });
});

it('sync preserves UUID/favorite/manual, hides missing nonmanual voices, and rolls back the entire failed refresh', async () => {
  const { pool, store, first } = await fixture();
  await store.voices.sync('owner', first, [
    catalog('Original'),
    catalog('original'),
    catalog('gone'),
    catalog('Original', 'voice_cloning'),
    catalog('Original', 'voice_generation'),
  ]);
  const initial = await store.voices.list('owner', filters, [first.id]);
  expect(initial.total).toBe(5);
  const retained = initial.items.find(
    (row) => row.upstream_id === 'Original' && row.source === 'system',
  )!;
  const missing = initial.items.find((row) => row.upstream_id === 'gone')!;
  await store.voices.favorite('owner', retained.id, true);
  const manual = await store.voices.upsertManual('owner', first.id, {
    upstreamId: 'Manual',
    name: 'My name',
  });
  await store.voices.favorite('owner', manual, true);
  await store.voices.sync('owner', first, [
    { ...catalog('Original'), name: 'Updated' },
    { ...catalog('Manual'), name: 'Upstream name', descriptions: ['upstream replacement'] },
  ]);
  expect(await store.voices.owned('owner', retained.id)).toMatchObject({
    name: 'Updated',
    favorite: true,
    present: true,
  });
  expect(await store.voices.owned('owner', manual)).toMatchObject({
    name: 'My name',
    descriptions: [],
    manual: true,
    favorite: true,
    present: true,
  });
  expect(await store.voices.owned('owner', missing.id)).toMatchObject({ present: false });
  const beforeFailure = await pool.query('SELECT * FROM mio_custom_provider_voices ORDER BY id');
  await expect(
    store.voices.sync('owner', first, [catalog('duplicate'), catalog('duplicate')]),
  ).rejects.toMatchObject({ code: '21000' });
  expect((await pool.query('SELECT * FROM mio_custom_provider_voices ORDER BY id')).rows).toEqual(
    beforeFailure.rows,
  );
  await store.voices.sync('owner', first, []);
  expect(
    (await store.voices.list('owner', filters, [first.id])).items.map((row) => row.id),
  ).toEqual([manual]);
  expect(await store.voices.owned('owner', manual)).toMatchObject({ present: true, manual: true });
  await store.voices.sync('owner', first, [catalog('Original')]);
  expect(await store.voices.owned('owner', retained.id)).toMatchObject({
    favorite: true,
    present: true,
  });
});

it('waits for the card lock and checks its committed target before applying an empty response', async () => {
  const { pool, store, first } = await fixture();
  await store.voices.sync('owner', first, [catalog('kept')]);
  const editor = await pool.connect();
  let committed = false;
  try {
    await editor.query('BEGIN');
    const { rows } = await editor.query<{ pid: number }>(
      `UPDATE mio_custom_provider_configs SET auth_mode='token',revision=revision+1
       WHERE id=$1 RETURNING pg_backend_pid() AS pid`,
      [first.id],
    );
    const pending = store.voices.sync('owner', first, []).catch((error: unknown) => error);
    await vi.waitFor(async () => {
      const blocked = await pool.query(
        'SELECT 1 FROM pg_stat_activity WHERE $1::int=ANY(pg_blocking_pids(pid))',
        [rows[0]!.pid],
      );
      expect(blocked.rowCount).toBe(1);
    });
    await editor.query('COMMIT');
    committed = true;
    expect(await pending).toMatchObject({ status: 409, code: 'PROVIDER_REVISION_CONFLICT' });
    expect(await store.voices.list('owner', filters, [first.id])).toMatchObject({
      items: [{ name: 'kept', present: true }],
    });
  } finally {
    if (!committed) await editor.query('ROLLBACK');
    editor.release();
  }
});

it('isolates owner/card reads and mutations and pages equal microsecond timestamps without loss', async () => {
  const { pool, store, first, second, foreign } = await fixture();
  await store.voices.sync('owner', first, [
    catalog('alpha'),
    { ...catalog('literal%_'), name: '中😀 voice' },
    catalog('beta'),
  ]);
  await store.voices.sync('owner', second, [catalog('sibling')]);
  await store.voices.sync('other', foreign, [catalog('foreign')]);
  await pool.query(
    "UPDATE mio_custom_provider_voices SET created_at='2026-12-12T01:02:03.123456Z'",
  );
  const all = await store.voices.list('owner', filters, [first.id, second.id]);
  expect(all.total).toBe(4);
  expect(await store.voices.list('owner', filters, [])).toEqual({
    items: [],
    total: 0,
    catalogTotal: 0,
  });
  expect((await store.voices.list('owner', filters, [foreign.id])).items).toEqual([]);
  const selected = await store.voices.list('owner', { ...filters, limit: 2 }, [first.id]);
  expect(selected.total).toBe(3);
  expect(selected.items).toHaveLength(3);
  const last = selected.items[1]!;
  const next = await store.voices.list(
    'owner',
    { ...filters, limit: 2, before: { time: last.cursor_time, id: last.id } },
    [first.id],
  );
  expect(next.total).toBe(3);
  expect([...selected.items.slice(0, 2), ...next.items].map((row) => row.id)).toEqual(
    selected.items.map((row) => row.id),
  );
  expect(
    (await store.voices.list('owner', { ...filters, search: '%_' }, [first.id, second.id])).items,
  ).toHaveLength(1);
  expect(
    (await store.voices.list('owner', { ...filters, search: 'English' }, [first.id, second.id]))
      .total,
  ).toBe(4);
  const id = selected.items[0]!.id;
  await expect(store.voices.owned('other', id)).rejects.toMatchObject({ code: 'VOICE_NOT_FOUND' });
  await expect(store.voices.owned('owner', id, second.id)).rejects.toMatchObject({
    code: 'VOICE_NOT_FOUND',
  });
  await expect(store.voices.favorite('other', id, true)).rejects.toMatchObject({
    code: 'VOICE_NOT_FOUND',
  });
  await expect(store.voices.deleteManual('other', id)).rejects.toMatchObject({
    code: 'VOICE_NOT_FOUND',
  });
  await expect(store.voices.deleteManual('owner', id)).rejects.toMatchObject({
    code: 'VOICE_NOT_FOUND',
  });
  await store.voices.favorite('owner', id, true);
  expect(
    (
      await store.voices.list('owner', { ...filters, favorite: true }, [first.id, second.id])
    ).items.map((row) => row.id),
  ).toEqual([id]);
  const converted = selected.items[0]!;
  expect(
    await store.voices.upsertManual('owner', first.id, {
      upstreamId: converted.upstream_id,
      name: 'Manual override',
    }),
  ).toBe(id);
  expect(await store.voices.owned('owner', id)).toMatchObject({ manual: true, favorite: true });
  await store.voices.deleteManual('owner', id);
  await expect(store.voices.owned('owner', id)).rejects.toMatchObject({ code: 'VOICE_NOT_FOUND' });
});

it('requires the new table and closure fence at startup and cleans voices in batches before deleting their config', async () => {
  const { database, pool, store, first, foreign } = await fixture();
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('DROP TRIGGER mio_closed_account_write ON mio_custom_provider_voices');
    await expect(checkCustomProviderSchema(client)).rejects.toThrow('ACCOUNT_CLOSURE_SCHEMA');
    await client.query('ROLLBACK');
    await client.query('BEGIN');
    await client.query('DROP TABLE mio_custom_provider_voices');
    await expect(checkCustomProviderSchema(client)).rejects.toThrow('CUSTOM_PROVIDER_SCHEMA');
    await client.query('ROLLBACK');
  } finally {
    client.release();
  }
  await store.voices.sync(
    'owner',
    first,
    Array.from({ length: 205 }, (_, i) => catalog('batch-' + i)),
  );
  await store.voices.sync('other', foreign, [catalog('kept')]);
  const domainPool = new Pool({ connectionString: database.url });
  const domain = new AccountDomainStore(domainPool);
  onTestFinished(() => domainPool.end());
  await revokeCustomProviderAccount(domain, 'owner', new Date());
  await expect(
    store.voices.upsertManual('owner', first.id, { upstreamId: 'closed', name: 'Closed' }),
  ).rejects.toThrow('ACCOUNT_DELETED');
  expect(await deleteCustomProviderAccount(domain, 'owner')).toEqual({
    done: false,
    remaining: 106,
  });
  expect(
    (
      await pool.query(
        'SELECT count(*)::integer AS count FROM mio_custom_provider_voices WHERE owner_id=$1',
        ['owner'],
      )
    ).rows[0].count,
  ).toBe(105);
  expect((await store.listProviders('owner')).map((row) => row.id)).toEqual([first.id]);
  expect(await deleteCustomProviderAccount(domain, 'owner')).toEqual({ done: false, remaining: 6 });
  expect(await deleteCustomProviderAccount(domain, 'owner')).toEqual({ done: true, remaining: 0 });
  expect(await store.listProviders('owner')).toEqual([]);
  expect((await store.voices.list('other', filters, [foreign.id])).total).toBe(1);
  expect(
    (
      await pool.query(
        'SELECT remaining FROM mio_account_cleanup_receipts WHERE user_id=$1 AND domain=$2',
        ['owner', 'custom-providers'],
      )
    ).rows[0],
  ).toEqual({ remaining: 0 });
});
