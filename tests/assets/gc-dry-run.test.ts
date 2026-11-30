import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { Pool } from 'pg';
import { expect, it, onTestFinished } from 'vitest';
import { inspectGcAsset, dryRunAssetGc } from '../../src/asset-library/gc-dry-run.ts';
import type { ReferenceAuditAsset } from '../../src/asset-library/reference-audit.ts';
import { assetSchemaSQL } from '../../src/assets/schema.ts';
import { assetLibrarySchemaSQL } from '../../src/asset-library/schema.ts';
import { authDatabase } from '../support/auth-database.ts';

function observation(): ReferenceAuditAsset {
  return {
    assetId: randomUUID(),
    holds: {
      history: '0',
      personal: '0',
      business: '0',
      canvas: '0',
      materials: '0',
      recycle: '0',
      tasks: '0',
    },
    sources: {},
    storedReferences: '0',
    unknownReferences: '0',
    unverifiedReferences: '0',
    invalidReferenceOwners: '0',
    dependencyEdges: '0',
    registeredKeyPresent: true,
    deletionEligible: false,
  };
}

it('never promotes observed zero holds to deletion permission', () => {
  expect(inspectGcAsset(observation())).toMatchObject({
    disposition: 'review',
    heldCategories: [],
    deletionEligible: false,
  });
  for (const category of Object.keys(observation().holds)) {
    const item = observation();
    item.holds[category as keyof typeof item.holds] = '9007199254740993';
    expect(inspectGcAsset(item)).toMatchObject({
      disposition: 'retained',
      heldCategories: [category],
      deletionEligible: false,
    });
  }
});

it('blocks unknown consumers, missing bindings, owner conflicts and unresolved dependencies', () => {
  const item = observation();
  item.unknownReferences = '1';
  item.unverifiedReferences = '1';
  item.invalidReferenceOwners = '1';
  item.dependencyEdges = '1';
  item.registeredKeyPresent = false;
  item.sources = {
    fixture: { observed: '1', missingReference: '1', conflictingReference: '1', invalidOwner: '1' },
  };
  const result = inspectGcAsset(item);
  expect(result.disposition).toBe('blocked');
  expect(result.reasons).toEqual(
    expect.arrayContaining([
      'REGISTERED_KEY_MISSING',
      'UNKNOWN_CONSUMER',
      'UNVERIFIED_REFERENCE',
      'REFERENCE_OWNER_CONFLICT',
      'DEPENDENCY_RECONCILIATION_REQUIRED',
      'MISSING_REFERENCE',
      'REFERENCE_IDENTITY_CONFLICT',
      'SOURCE_OWNER_CONFLICT',
    ]),
  );
  item.holds.history = '-1';
  expect(inspectGcAsset(item).reasons).toContain('AUDIT_COUNT_INVALID');
});

it('runs against a real read-only PG snapshot without changing original rows or references', async () => {
  const database = await authDatabase();
  const pool = new Pool({ connectionString: database.observerURL });
  onTestFinished(async () => {
    await pool.end();
    await database.close();
  });
  await pool.query(assetSchemaSQL + assetLibrarySchemaSQL);
  const id = randomUUID();
  await pool.query(
    "INSERT INTO mio_assets(id,owner_id,filename,content_type,size_bytes,staging_key,raw_key,state,source_etag,expires_at) VALUES($1::uuid,'owner','fixture.png','image/png',3,'staging','mio/raw/'||$1::text||'/'||$1::text,'ready','etag',now())",
    [id],
  );
  const before = (await pool.query('SELECT to_jsonb(a) AS row FROM mio_assets a')).rows;
  const pages: unknown[] = [];
  const result = await dryRunAssetGc(database.url, {
    assetIds: [id],
    async onPage(page) {
      pages.push(page);
    },
  });
  expect(result.status).toBe('complete');
  expect(result.audit.poolClosed).toBe(true);
  expect(result).toMatchObject({
    mode: 'dry-run',
    clearance: 'blocked',
    gcEnabled: false,
    deletionEligible: false,
    assets: 1,
    counts: { retained: 0, review: 1, blocked: 0 },
  });
  expect(result.blockers).toContain('UNOBSERVED_SOURCE:native-conversation-logs');
  expect(pages).toHaveLength(1);
  expect(JSON.stringify(pages)).not.toContain('mio/raw/');
  expect((await pool.query('SELECT to_jsonb(a) AS row FROM mio_assets a')).rows).toEqual(before);
  expect(
    (await pool.query('SELECT count(*)::text AS n FROM mio_library_references')).rows[0].n,
  ).toBe('0');
});

it('rejects apply before opening a database or loading private configuration', () => {
  const run = spawnSync(process.execPath, ['scripts/service/asset-gc-dry-run.ts', '--apply'], {
    encoding: 'utf8',
    env: { PATH: process.env.PATH },
  });
  expect(run.status).toBe(1);
  expect(JSON.parse(run.stdout)).toMatchObject({
    errorCode: 'GC_DRY_RUN_INPUT_INVALID',
    deletionEligible: false,
    clearance: 'blocked',
  });
  expect(run.stdout).not.toMatch(/postgres|secret|mio\/raw/);
});
