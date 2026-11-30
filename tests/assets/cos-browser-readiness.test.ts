import { mkdtemp, readFile, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import {
  BROWSER_READ_ORIGIN,
  backupCors,
  assessBrowserReadCors,
  executeCosBrowserReadiness,
  mergeBrowserReadCors,
  readCorsBackup,
  type CorsClient,
  type CorsRule,
} from '../../scripts/service/cos-browser-readiness.ts';

const existing: CorsRule[] = [
  {
    AllowedOrigins: ['http://localhost:4320', 'http://localhost:4310', 'http://127.0.0.1:4320'],
    AllowedMethods: ['PUT'],
    AllowedHeaders: ['Content-Type', 'x-cos-acl'],
    ExposeHeaders: [],
  },
  {
    AllowedOrigins: ['http://localhost:4310'],
    AllowedMethods: ['GET', 'HEAD'],
    AllowedHeaders: [],
    ExposeHeaders: [],
  },
];

function fakeClient(initial: readonly CorsRule[]) {
  let current = structuredClone(initial) as CorsRule[];
  const get = vi.fn(
    (
      _params: { Bucket: string; Region: string },
      callback: (error: unknown, data?: { CORSRules?: unknown }) => void,
    ) => callback(null, { CORSRules: structuredClone(current) }),
  );
  const put = vi.fn(
    (
      params: { Bucket: string; Region: string; CORSRules: CorsRule[] },
      callback: (error: unknown, data?: { statusCode?: number }) => void,
    ) => {
      current = structuredClone(params.CORSRules);
      callback(null, { statusCode: 200 });
    },
  );
  const client: CorsClient = {
    getBucketCors: get,
    putBucketCors: put,
    getObjectUrl: () => 'https://example.invalid/object',
  };
  return { client, get, put, rules: () => structuredClone(current) };
}

it('defaults to a read-only assessment and never writes CORS', async () => {
  const fake = fakeClient(existing);
  const report = await executeCosBrowserReadiness({
    client: fake.client,
    bucket: 'bucket',
    region: 'region',
    mode: 'read',
  });
  expect(fake.put).not.toHaveBeenCalled();
  expect(report.applied).toBe(false);
  expect(report.after).toBeNull();
  expect(report.before.rules).toEqual(existing);
  expect(report.before.assessment.ok).toBe(false);
});

it('adds one dedicated exact-origin read rule and preserves every existing rule', async () => {
  const fake = fakeClient(existing);
  const backupDir = await mkdtemp(join(tmpdir(), 'mio-cos-cors-'));
  const report = await executeCosBrowserReadiness({
    client: fake.client,
    bucket: 'bucket',
    region: 'region',
    mode: 'apply',
    backupDir,
  });
  expect(report.applied).toBe(true);
  expect(report.after?.assessment).toEqual({ ok: true, issues: [] });
  const rules = fake.rules();
  expect(rules.slice(0, 2)).toEqual(existing);
  expect(rules[2]).toEqual({
    AllowedOrigins: [BROWSER_READ_ORIGIN],
    AllowedMethods: ['GET', 'HEAD'],
    AllowedHeaders: ['Range', 'If-Match'],
    ExposeHeaders: ['Content-Range', 'Content-Length', 'Accept-Ranges', 'ETag'],
    MaxAgeSeconds: 600,
  });
  expect(rules.flatMap((rule) => rule.AllowedOrigins)).not.toContain('*');
  expect(report.backupFile).not.toBeNull();
  const info = await stat(report.backupFile!);
  expect(info.mode & 0o777).toBe(0o600);
  const backup = JSON.parse(await readFile(report.backupFile!, 'utf8'));
  expect(backup.rules).toEqual(existing);
});

it('is idempotent across repeated apply calls', async () => {
  const fake = fakeClient(existing);
  const backupDir = await mkdtemp(join(tmpdir(), 'mio-cos-cors-'));
  const first = await executeCosBrowserReadiness({
    client: fake.client,
    bucket: 'bucket',
    region: 'region',
    mode: 'apply',
    backupDir,
  });
  const second = await executeCosBrowserReadiness({
    client: fake.client,
    bucket: 'bucket',
    region: 'region',
    mode: 'apply',
    backupDir,
  });
  expect(first.applied).toBe(true);
  expect(second.applied).toBe(false);
  expect(fake.put).toHaveBeenCalledTimes(1);
  expect(second.before.rules).toEqual(first.after?.rules);
  expect(second.after).toEqual(second.before);
});

it('does not widen a multi-origin rule to add methods or exposed headers', () => {
  const shared: CorsRule[] = [
    {
      AllowedOrigins: [BROWSER_READ_ORIGIN, 'http://localhost:4310'],
      AllowedMethods: ['GET'],
      AllowedHeaders: [],
      ExposeHeaders: [],
    },
  ];
  const merged = mergeBrowserReadCors(shared);
  expect(merged[0]).toEqual(shared[0]);
  expect(merged[1]?.AllowedOrigins).toEqual([BROWSER_READ_ORIGIN]);
  expect(merged[1]?.AllowedMethods).toEqual(['GET', 'HEAD']);
});

it('rejects wildcard origins instead of broadening the bucket policy', () => {
  expect(() => mergeBrowserReadCors(existing, '*')).toThrow('COS_CORS_WILDCARD_ORIGIN');
  expect(() =>
    mergeBrowserReadCors(
      [
        {
          AllowedOrigins: ['*'],
          AllowedMethods: ['GET'],
          AllowedHeaders: [],
          ExposeHeaders: [],
        },
      ],
      BROWSER_READ_ORIGIN,
    ),
  ).toThrow('COS_CORS_WILDCARD_ORIGIN');
});

it('reports missing methods, request headers and exposed headers', () => {
  const assessment = assessBrowserReadCors([
    {
      AllowedOrigins: [BROWSER_READ_ORIGIN],
      AllowedMethods: ['GET'],
      AllowedHeaders: ['Range'],
      ExposeHeaders: [],
    },
  ]);
  expect(assessment.ok).toBe(false);
  expect(assessment.issues).toEqual([
    'missing HEAD method',
    'missing GET request headers or exposed response headers',
    'missing HEAD request headers',
  ]);
});

it('keeps distinct backups when two operations share the same clock instant', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'mio-cos-cors-'));
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-11-30T10:23:37.458Z'));
  try {
    const first = await backupCors(existing, directory, 'bucket', 'region');
    const second = await backupCors(existing, directory, 'bucket', 'region');
    expect(second).not.toBe(first);
    expect(await readCorsBackup(first)).toEqual(existing);
    expect(await readCorsBackup(second)).toEqual(existing);
  } finally {
    vi.useRealTimers();
  }
});

it('restores the exact backed-up rules and verifies the read-back', async () => {
  const fake = fakeClient(existing);
  const backupDir = await mkdtemp(join(tmpdir(), 'mio-cos-cors-'));
  const applied = await executeCosBrowserReadiness({
    client: fake.client,
    bucket: 'bucket',
    region: 'region',
    mode: 'apply',
    backupDir,
  });
  const restoredRules = await readCorsBackup(applied.backupFile!);
  const restored = await executeCosBrowserReadiness({
    client: fake.client,
    bucket: 'bucket',
    region: 'region',
    mode: 'restore',
    backupDir,
    restoreRules: restoredRules,
  });
  expect(restored.applied).toBe(true);
  expect(restored.after?.rules).toEqual(existing);
  expect(fake.rules()).toEqual(existing);
});
