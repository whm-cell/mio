import { createCipheriv, createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getMigrations } from 'better-auth/db/migration';
import { Pool } from 'pg';
import { expect, onTestFinished } from 'vitest';
import { authDatabase } from '../support/auth-database.ts';
import { assetSchemaSQL } from '../../src/assets/schema.ts';
import { authOptions, readAuthConfig } from '../../src/auth/config.ts';
import { authDeletionGuardsSQL } from '../../src/auth/deletion-schema.ts';
import { trialSchemaSQL } from '../../src/auth/trial-schema.ts';
import { migrateCanvasSchema } from '../../src/canvas/schema.ts';
import { dramaSchemaSQL } from '../../src/drama/schema.ts';
import { materialSchemaSQL } from '../../src/materials/schema.ts';
import { providerSchemaSQL } from '../../src/providers/schema.ts';
import type { ModelTransport } from '../../src/integrations/onelink/models.ts';
import type { AssetObjectStore } from '../../src/assets/contracts.ts';
import type { MigrationObjects } from '../../scripts/service/legacy-migration/cos.ts';
import type {
  LegacyCipher,
  MigrationAsset,
  MigrationPlan,
  MigrationProvider,
  MigrationUser,
} from '../../scripts/service/legacy-migration/load-model.ts';

const time = '2021-07-14T00:00:00.000Z';
const sha = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
export const identity = (id: string = randomUUID()) => ({
  id,
  sourceId: id,
  sourceDigest: sha(id),
});

export function syntheticUser(): MigrationUser {
  const entity = identity();
  return {
    ...entity,
    email: 'phone-' + entity.id + '@auth.mio.invalid',
    name: '原账户',
    phoneNumber: null,
    phoneNumberVerified: false,
    wechat: null,
    displayId: null,
    disabled: false,
    disabledAt: null,
    avatarAssetId: null,
    createdAt: time,
    updatedAt: time,
  };
}

export function syntheticProvider(ownerId: string, key: Buffer, secret: string): MigrationProvider {
  const nonce = randomBytes(12);
  const aes = createCipheriv('aes-256-gcm', key, nonce);
  const aad = Buffer.from('historical authenticated metadata');
  aes.setAAD(aad);
  const encrypted = Buffer.concat([aes.update(secret, 'utf8'), aes.final()]);
  const cipher: LegacyCipher = {
    format: 'aes-256-gcm.v1',
    nonce: nonce.toString('base64'),
    ciphertext: encrypted.toString('base64'),
    authTag: aes.getAuthTag().toString('base64'),
    aad: aad.toString('base64'),
  };
  return {
    ...identity(),
    ownerId,
    enabled: true,
    defaultImageWatermark: false,
    defaultVideoWatermark: true,
    cipher,
    createdAt: time,
    updatedAt: time,
    lastTestedAt: time,
  };
}

export function emptyPlan(): MigrationPlan {
  const counts = { count: 0, bytes: 0 };
  return {
    users: [],
    providers: [],
    assets: [],
    styles: [],
    dramaProjects: [],
    materialGroups: [],
    materials: [],
    materialArchive: [],
    canvasProjects: [],
    canvases: [],
    history: [],
    references: [],
    archives: [],
    sourceRecords: [],
    report: {
      sourceCounts: {},
      projectUploadSourceIds: [],
      placements: {
        expected: 0,
        history: 0,
        tombstones: 0,
        projectUploads: 0,
        certifiedMaterials: 0,
        residual: 0,
        excludedResults: 0,
      },
      files: {
        inventory: counts,
        retained: counts,
        retired: counts,
        drifted: counts,
        missing: [],
        orphan: { ...counts, entries: [] },
        unreferenced: { ...counts, entries: [] },
      },
      residuals: [],
      adjustments: [],
    },
  };
}

function fakeObjects() {
  const stored = new Map<
    string,
    { bytes: Buffer; sha256: string; etag: string; contentType: string }
  >();
  const calls: string[] = [];
  let simulateLostAck = false;
  const head: MigrationObjects['head'] = async (key) => {
    const row = stored.get(key);
    if (!row) throw Object.assign(new Error('fixture not found'), { statusCode: 404 });
    return {
      size: row.bytes.length,
      etag: row.etag,
      sha256: row.sha256,
      contentType: row.contentType,
    };
  };
  const objects: MigrationObjects = {
    head,
    async put(input) {
      calls.push(input.key);
      expect(input.key).toMatch(/^mio\/raw\/[0-9a-f-]{36}\/[0-9a-f-]{36}$/);
      expect(stored.has(input.key)).toBe(false);
      const chunks: Buffer[] = [];
      for await (const chunk of input.body) chunks.push(Buffer.from(chunk));
      const bytes = Buffer.concat(chunks);
      expect(bytes.length).toBe(input.sizeBytes);
      expect(createHash('md5').update(bytes).digest('base64')).toBe(input.md5);
      expect(sha(bytes)).toBe(input.sha256);
      const etag = '"' + randomUUID() + '"';
      stored.set(input.key, { bytes, etag, sha256: input.sha256, contentType: input.contentType });
      if (simulateLostAck) {
        simulateLostAck = false;
        throw new Error('fixture acknowledgement lost');
      }
      return etag;
    },
  };
  let serial = 0;
  function sign(key: string) {
    return 'https://cos.invalid/' + key + '?serial=' + ++serial;
  }
  const reader: AssetObjectStore = {
    head,
    originalUrl: sign,
    downloadUrl: sign,
    uploadUrl: () => {
      throw new Error('fixture unexpected staging');
    },
    copy: async () => {
      throw new Error('fixture unexpected copy');
    },
    delete: async () => {
      throw new Error('fixture unexpected deletion');
    },
  };
  return {
    objects,
    reader,
    staleAck() {
      simulateLostAck = true;
    },
    calls,
    bytes: (url: string) => stored.get(new URL(url).pathname.slice(1))?.bytes,
  };
}

export async function migrationFixture() {
  const root = await mkdtemp(join(tmpdir(), 'mio-legacy-fixture-'));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  async function database() {
    const fixture = await authDatabase();
    const pool = new Pool({ connectionString: fixture.url });
    onTestFinished(async () => {
      await pool.end();
      await fixture.close();
    });
    return { pool, url: fixture.url };
  }
  const [media, auth, providers] = await Promise.all([database(), database(), database()]);
  const config = readAuthConfig({
    MIO_AUTH_BASE_URL: 'http://127.0.0.1:8080',
    MIO_AUTH_SECRET: 'synthetic-fixture-only-secret-for-tests',
    MIO_AUTH_DATABASE_URL: auth.url,
    MIO_AUTH_EMAIL_PASSWORD_ENABLED: 'false',
  })!;
  await Promise.all([
    media.pool.query(assetSchemaSQL),
    providers.pool.query(providerSchemaSQL),
    (async () => {
      await (await getMigrations(authOptions(config, auth.pool))).runMigrations();
      await auth.pool.query(authDeletionGuardsSQL);
      await auth.pool.query(trialSchemaSQL);
    })(),
  ]);
  await media.pool.query(dramaSchemaSQL);
  await media.pool.query(materialSchemaSQL);
  await migrateCanvasSchema(media.url);
  const cos = fakeObjects();
  const providerConfig = {
    databaseURL: providers.url,
    masterKey: randomBytes(32),
    masterKeyId: 'fixture',
  };
  async function asset(
    ownerId: string,
    contentType: string,
    filename: string,
    bytes = Buffer.from(filename),
  ): Promise<MigrationAsset> {
    await writeFile(join(root, filename), bytes);
    return {
      ...identity(),
      ownerId,
      contentType,
      filename,
      relativePath: filename,
      sizeBytes: bytes.length,
      sha256: sha(bytes),
      md5: createHash('md5').update(bytes).digest('hex'),
      aliases: [identity(), identity()],
      createdAt: time,
    };
  }
  return {
    mediaURL: media.url,
    auth: config,
    cos,
    asset,
    targets: {
      root,
      media: media.pool,
      auth: auth.pool,
      providers: providers.pool,
      providerConfig,
      legacyKey: randomBytes(32),
      objects: cos.objects,
      modelTransport: (async () => {
        throw new Error('fixture unexpected directory request');
      }) as ModelTransport,
    },
  };
}
