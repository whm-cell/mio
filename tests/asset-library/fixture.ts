import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { Pool } from 'pg';
import type { PoolClient } from 'pg';
import { expect, onTestFinished } from 'vitest';
import { authDatabase } from '../support/auth-database.ts';
import { listenLoopback } from '../support/http-server.ts';
import { AssetStore } from '../../src/assets/store.ts';
import { dramaSchemaSQL } from '../../src/drama/schema.ts';
import { generationSchemaSQL } from '../../src/generations/schema.ts';
import { assetSchemaSQL, checkAssetSchema } from '../../src/assets/schema.ts';
import { materialSchemaSQL } from '../../src/materials/schema.ts';
import { migrateCanvasSchema } from '../../src/canvas/schema.ts';
import { computeSchemaSQL } from '../../src/compute/schema.ts';
import { AssetLibraryStore } from '../../src/asset-library/store.ts';
import { createAssetLibraryService } from '../../src/asset-library/service.ts';
import { createAssetLibraryHandler } from '../../src/asset-library/http.ts';
import { registerAssetHistory } from '../../src/asset-library/history.ts';
import type { HistoryRegistration } from '../../src/asset-library/contracts.ts';
import type { AssetObjectStore } from '../../src/assets/contracts.ts';

export async function libraryFixture(derivatives = false) {
  const database = await authDatabase();
  const pool = new Pool({ connectionString: database.url });
  const ownerId = randomUUID();
  const otherId = randomUUID();
  const actor = { userId: ownerId, sessionId: randomUUID() };
  await pool.query(assetSchemaSQL);
  await pool.query(materialSchemaSQL);
  if (derivatives) await pool.query(computeSchemaSQL);
  await checkAssetSchema(pool);
  const store = new AssetLibraryStore(pool, {
    materials: true,
    derivatives,
    automaticDerivatives: derivatives,
  });
  const objects: AssetObjectStore = {
    uploadUrl: () => {
      throw new Error('unexpected PUT signing');
    },
    originalUrl: (key, type) => `https://cos.invalid/${key}?inline=${encodeURIComponent(type)}`,
    downloadUrl: (key, name) =>
      `https://cos.invalid/${key}?attachment=${encodeURIComponent(name ?? '')}`,
    head: async () => {
      throw new Error('resolve must not read object bytes');
    },
    copy: async () => {
      throw new Error('unexpected object copy');
    },
    delete: async () => {
      throw new Error('history deletion must not delete objects');
    },
  };
  const service = createAssetLibraryService(store, objects, derivatives);
  const origin = 'https://app.invalid';
  const handler = createAssetLibraryHandler(
    service,
    async (headers) => {
      if (headers.get('cookie') === 'owner') return actor;
      if (headers.get('cookie') === 'other') return { userId: otherId, sessionId: randomUUID() };
      return null;
    },
    [origin],
  );
  const server = createServer((request, response) => void handler(request, response));
  const address = await listenLoopback(server);
  const base = `http://127.0.0.1:${address.port}`;
  onTestFinished(async () => {
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
    await service.close();
    await database.close();
  });
  const call = (path: string, body?: unknown, cookie = 'owner', method?: string) =>
    fetch(base + path, {
      method: method ?? (body === undefined ? 'GET' : 'POST'),
      headers: {
        origin,
        cookie,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  const waitForBlocked = async (pid: number) => {
    let waiter: number | undefined;
    await expect
      .poll(async () => {
        const { rows } = await pool.query<{ pid: number }>(
          'SELECT pid FROM pg_stat_activity WHERE $1::int=ANY(pg_blocking_pids(pid))',
          [pid],
        );
        waiter = rows[0]?.pid;
        return waiter;
      })
      .toBeDefined();
    return waiter!;
  };
  async function transaction<T>(run: (client: PoolClient) => Promise<T>): Promise<T> {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const result = await run(client);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }
  async function asset(owner: string = ownerId, contentType = 'image/png') {
    const id = randomUUID();
    await pool.query(
      `INSERT INTO mio_assets(id,owner_id,filename,content_type,size_bytes,staging_key,raw_key,state,expires_at)
      VALUES($1,$2,'source.png',$3,42,$4,$5,'ready',now())`,
      [id, owner, contentType, `mio/staging/${id}`, `mio/raw/${id}/${randomUUID()}`],
    );
    return id;
  }
  async function upload(contentType = 'image/png') {
    const store = new AssetStore(pool);
    const id = randomUUID(),
      claim = randomUUID();
    const ticket = await store.create(id, ownerId, 'source.png', contentType, 42, 'upload');
    await store.claim(id, ownerId, 'etag', claim);
    const ready = await store.commit(id, ownerId, claim, ticket.staging_key!);
    return ready!.id;
  }
  async function drama(owner: string = ownerId) {
    await pool.query(generationSchemaSQL);
    await pool.query(dramaSchemaSQL);
    const id = randomUUID();
    await pool.query(
      `INSERT INTO mio_drama_projects(id,owner_id,name,aspect_ratio,creation_mode,visual_style,language)
      VALUES($1,$2,'作品','16:9','narration','自定义','zh-CN')`,
      [id, owner],
    );
    return { type: 'drama_project' as const, id };
  }
  async function canvas(owner: string = ownerId) {
    await migrateCanvasSchema(database.url);
    const projectId = randomUUID(),
      id = randomUUID();
    await pool.query("INSERT INTO mio_canvas_projects(id,owner_id,name) VALUES($1,$2,'demo')", [
      projectId,
      owner,
    ]);
    await pool.query(
      "INSERT INTO mio_canvases(id,owner_id,project_id,title,document) VALUES($1,$2,$3,'canvas','{}')",
      [id, owner, projectId],
    );
    return { type: 'canvas' as const, id };
  }
  async function history(overrides: Partial<HistoryRegistration> = {}) {
    const input: HistoryRegistration = {
      ownerId,
      producerKind: 'image',
      businessTaskId: randomUUID(),
      outputIndex: 0,
      assetId: overrides.assetId === undefined ? await asset(overrides.ownerId) : overrides.assetId,
      mediaType: 'image',
      completedAt: '2026-11-28T12:00:00Z',
      outputKind: 'generation',
      displayPrompt: '一只可爱猫咪',
      transcript: null,
      sourceLabel: '生图',
      sourceSnapshot: { name: '角色甲' },
      width: 100,
      height: 200,
      durationSeconds: null,
      ...overrides,
    };
    return { input, ...(await transaction((client) => registerAssetHistory(client, input))) };
  }
  return {
    database,
    pool,
    ownerId,
    otherId,
    actor,
    store,
    objects,
    service,
    call,
    transaction,
    waitForBlocked,
    asset,
    upload,
    drama,
    canvas,
    history,
  };
}
