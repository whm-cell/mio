import { randomUUID } from 'node:crypto';
import { Client, Pool } from 'pg';
import { expect, it, onTestFinished, vi } from 'vitest';
import { assetSchemaSQL } from '../../src/assets/schema.ts';
import { assetLibrarySchemaSQL } from '../../src/asset-library/schema.ts';
import { personalLibrarySchemaSQL } from '../../src/asset-library/personal-schema.ts';
import { PersonalFolders } from '../../src/asset-library/personal-folders.ts';
import { canvasSchemaSQL } from '../../src/canvas/schema.ts';
import { createCanvasProjects } from '../../src/canvas/store.ts';
import { authDatabase } from '../support/auth-database.ts';

it.each(['import', 'node-result'] as const)(
  'completes %s and a concurrent personal rename using physical-before-logical locks',
  async (kind) => {
    const db = await authDatabase();
    const pool = new Pool({ connectionString: db.url, statement_timeout: 5000 });
    let canvas: Awaited<ReturnType<typeof createCanvasProjects>> | undefined;
    onTestFinished(async () => {
      try {
        await canvas?.close();
      } finally {
        try {
          await pool.end();
        } finally {
          await db.close();
        }
      }
    });
    for (const sql of [
      assetSchemaSQL,
      assetLibrarySchemaSQL,
      personalLibrarySchemaSQL,
      canvasSchemaSQL,
    ])
      await pool.query(sql);
    const asset = randomUUID(),
      item = randomUUID();
    await pool.query(
      `INSERT INTO mio_assets(id,owner_id,filename,content_type,size_bytes,staging_key,raw_key,state,expires_at)
 VALUES($1,'owner','before.png','image/png',95,$2,$3,'ready',now())`,
      [asset, 'stage/' + asset, 'raw/' + asset],
    );
    await pool.query(
      `INSERT INTO mio_personal_items(id,owner_id,name,name_key,asset_id) VALUES($1,'owner','before.png','before.png',$2)`,
      [item, asset],
    );
    await pool.query(
      `INSERT INTO mio_library_references(id,owner_id,asset_id,consumer_kind,resource_id,position_key)
 VALUES($1,'owner',$2,'personal-library-item',$3,'source')`,
      [randomUUID(), asset, item],
    );
    const folders = new PersonalFolders(pool, 'lock-test-secret');
    const store = (canvas = await createCanvasProjects(db.url, 'lock-test-secret'));
    const project = await store.createProject('owner', { requestId: randomUUID(), name: 'locks' });
    await store.saveCanvas('owner', project.firstCanvasId, {
      requestId: randomUUID(),
      baseRevision: '0',
      document: {
        schemaVersion: 1,
        records: [
          { id: 'node', type: 'free-canvas-node', x: 0, y: 0, props: { nodeType: 'image' } },
        ],
        businessBindings: [],
        viewport: { x: 0, y: 0, zoom: 1 },
      },
    });
    const selected = { kind: 'personal_library' as const, libraryItemId: item };
    const acquired = Promise.withResolvers<void>(),
      resume = Promise.withResolvers<void>();
    const original = Client.prototype.query;
    let gated = false;
    const proxy = function (this: Client, ...args: unknown[]) {
      const first = args[0];
      const sql =
        typeof first === 'string'
          ? first
          : first && typeof first === 'object' && 'text' in first
            ? String(first.text)
            : '';
      const result: unknown = Reflect.apply(original, this, args);
      if (
        !gated &&
        /FROM mio_assets\b/u.test(sql) &&
        /FOR UPDATE\b/u.test(sql) &&
        result &&
        typeof result === 'object' &&
        'then' in result
      ) {
        gated = true;
        return (result as Promise<unknown>).then(async (value) => {
          acquired.resolve();
          await resume.promise;
          return value;
        });
      }
      return result;
    } as unknown as typeof Client.prototype.query;
    const spy = vi.spyOn(Client.prototype, 'query').mockImplementation(proxy);
    const pending =
      kind === 'import'
        ? store.importProject('owner', { requestId: randomUUID(), sources: [selected] })
        : store.createResult('owner', project.firstCanvasId, 'node', {
            requestId: randomUUID(),
            expectedOutputVersion: '0',
            assetId: asset,
            source: selected,
            select: true,
          });
    let rename: Promise<unknown> | undefined;
    try {
      await acquired.promise;
      rename = folders.renameItem('owner', item, '0', 'after.png');
      const deadline = Date.now() + 2000;
      let observed = false;
      while (Date.now() < deadline) {
        const wait = await pool.query<{ n: number }>(
          `SELECT count(*)::int AS n FROM pg_stat_activity
    WHERE application_name=$1 AND wait_event_type='Lock' AND query LIKE '%mio_assets%'`,
          [db.applicationName],
        );
        if (wait.rows[0]!.n > 0) {
          observed = true;
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(observed, 'real personal rename must be waiting on the held asset').toBe(true);
      resume.resolve();
      const outcomes = await Promise.allSettled([pending, rename]);
      const codes = outcomes.flatMap((r) =>
        r.status === 'rejected' ? [(r.reason as { code?: string }).code] : [],
      );
      expect(
        outcomes.map((r) => r.status),
        JSON.stringify({ codes }),
      ).toEqual(['fulfilled', 'fulfilled']);
      expect((outcomes[1] as PromiseFulfilledResult<unknown>).value).toMatchObject({
        name: 'after.png',
        revision: '1',
        assetId: asset,
      });
      expect(
        (
          await pool.query(
            "SELECT count(*)::int AS n FROM mio_library_references WHERE consumer_kind='canvas-result' AND asset_id=$1",
            [asset],
          )
        ).rows[0].n,
      ).toBe(1);
    } finally {
      resume.resolve();
      spy.mockRestore();
      await Promise.allSettled([pending, ...(rename ? [rename] : [])]);
    }
  },
);
