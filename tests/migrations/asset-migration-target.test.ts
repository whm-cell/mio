import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Pool } from 'pg';
import { expect, it } from 'vitest';
import { authDatabase } from '../support/auth-database.ts';
import {
  assertAbsoluteTargetDatabase,
  prepareTarget,
  validateMigrationTargetIdentity,
} from '../../scripts/migrations/asset-migration/database.ts';
import {
  createMigrationObjectTransport,
  openBoundedMigrationSource,
} from '../../scripts/migrations/asset-migration/transport.ts';

const fixtureSchema = 'mio_auth_' + 'a'.repeat(32);
const fixtureComment = 'mio-auth-fixture:' + 'b'.repeat(64);

it('accepts dedicated targets or authDatabase-owned random schemas', () => {
  expect(() =>
    validateMigrationTargetIdentity({
      database: 'mio_migration',
      schema: 'mio_migration',
      comment: null,
    }),
  ).not.toThrow();
  expect(() =>
    validateMigrationTargetIdentity({
      database: 'mio_auth_test',
      schema: fixtureSchema,
      comment: fixtureComment,
    }),
  ).not.toThrow();
  expect(() =>
    validateMigrationTargetIdentity({
      database: 'mio_rehearsal',
      schema: 'mio_rehearsal',
      comment: null,
    }),
  ).not.toThrow();
  expect(() =>
    validateMigrationTargetIdentity({
      database: 'mio_regression_test',
      schema: fixtureSchema,
      comment: fixtureComment,
    }),
  ).not.toThrow();
});

it('rejects public schemas, unowned regression schemas, and ordinary databases', () => {
  for (const identity of [
    { database: 'mio_migration', schema: 'public', comment: null },
    { database: 'mio_regression_test', schema: 'public', comment: null },
    { database: 'mio_regression_test', schema: fixtureSchema, comment: null },
    { database: 'mio_auth_test', schema: 'public', comment: fixtureComment },
    { database: 'postgres', schema: fixtureSchema, comment: fixtureComment },
    { database: 'mio_test', schema: 'mio_test', comment: null },
  ])
    expect(() => validateMigrationTargetIdentity(identity)).toThrow(/MIGRATION_TARGET_/);
  for (const url of [
    'postgresql://user:pass@example.invalid/isolated_target',
    'postgresql://user:pass@example.invalid/mio_test',
    'postgresql://user:pass@example.invalid/mio_prod',
  ])
    expect(() => assertAbsoluteTargetDatabase(url)).toThrow(/MIGRATION_TARGET_/);
  expect(() =>
    assertAbsoluteTargetDatabase('postgresql://user:pass@example.invalid/mio_migration'),
  ).not.toThrow();
  expect(() =>
    assertAbsoluteTargetDatabase('postgresql://user:pass@example.invalid/mio_regression_test'),
  ).not.toThrow();
  expect(() =>
    assertAbsoluteTargetDatabase('postgresql://user:pass@example.invalid/mio_auth_test'),
  ).not.toThrow();
});

it('derives the COS transport from the explicit target without a business database env fallback', () => {
  const transport = createMigrationObjectTransport(
    'postgresql://user:pass@example.invalid/mio_migration',
    {
      MIO_COS_BUCKET: 'mio-test-1234567890',
      MIO_COS_REGION: 'ap-shanghai',
      MIO_COS_SECRET_ID: 'fixture-id',
      MIO_COS_SECRET_KEY: 'fixture-secret',
    },
  );
  expect(transport).toBeDefined();
});

it('hashes the opened source and rejects symlinked files and escaped parents', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'mio-migration-source-'));
  const root = join(directory, 'uploads');
  const outside = join(directory, 'outside');
  try {
    await mkdir(root, { recursive: true });
    await mkdir(outside, { recursive: true });
    const file = join(root, 'file.bin');
    const bytes = Buffer.from('source-bytes');
    await writeFile(file, bytes);
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    const source = await openBoundedMigrationSource(root, file, bytes.length, sha256);
    expect(source.size).toBe(bytes.length);
    expect(source.sha256).toBe(sha256);
    await source.handle.close();

    const link = join(root, 'link.bin');
    await symlink(file, link);
    await expect(openBoundedMigrationSource(root, link, bytes.length, sha256)).rejects.toThrow(
      'MIGRATION_UPLOAD_SYMLINK',
    );

    const escaped = join(root, 'escaped');
    await symlink(outside, escaped, 'dir');
    await writeFile(join(outside, 'secret.bin'), bytes);
    await expect(
      openBoundedMigrationSource(root, join(escaped, 'secret.bin'), bytes.length, sha256),
    ).rejects.toThrow('MIGRATION_UPLOAD_PATH_ESCAPED');

    await expect(
      openBoundedMigrationSource(root, file, bytes.length, '0'.repeat(64)),
    ).rejects.toThrow('MIGRATION_SOURCE_SHA256_CHANGED');
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

it('rejects a real public-schema connection before creating migration tables', async () => {
  const database = await authDatabase();
  const url = new URL(database.url);
  url.searchParams.set('options', '-csearch_path=public');
  const pool = new Pool({ connectionString: url.toString() });
  try {
    await expect(prepareTarget(pool)).rejects.toThrow('MIGRATION_TARGET_PUBLIC_SCHEMA');
  } finally {
    await pool.end();
    await database.close();
  }
});
