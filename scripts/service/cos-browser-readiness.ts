import { chmod, lstat, mkdir, readFile, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createCosCorsTransport } from '../../src/integrations/cos.ts';
import { readLocalEnvironment } from './local-environment.ts';

export const BROWSER_READ_ORIGIN = 'http://localhost:4320';
export const REQUIRED_READ_METHODS = ['GET', 'HEAD'] as const;
export const REQUIRED_READ_HEADERS = ['Range', 'If-Match'] as const;
export const REQUIRED_EXPOSE_HEADERS = [
  'Content-Range',
  'Content-Length',
  'Accept-Ranges',
  'ETag',
] as const;
const REPO_ROOT = resolve(import.meta.dirname, '../..');
const DEFAULT_BACKUP_DIR = resolve(REPO_ROOT, '.runtime/dev/asset-live-readiness-20261130');
const MAX_CORS_RULES = 100;

export interface CorsRule {
  ID?: string;
  AllowedOrigins: string[];
  AllowedMethods: string[];
  AllowedHeaders: string[];
  ExposeHeaders: string[];
  MaxAgeSeconds?: number;
}

export interface CorsClient {
  getBucketCors(
    params: { Bucket: string; Region: string },
    callback: (error: unknown, data?: { CORSRules?: unknown; ResponseVary?: unknown }) => void,
  ): void;
  putBucketCors(
    params: { Bucket: string; Region: string; CORSRules: CorsRule[] },
    callback: (error: unknown, data?: { statusCode?: number }) => void,
  ): void;
  getObjectUrl(params: {
    Bucket: string;
    Region: string;
    Key: string;
    Sign: boolean;
    Expires: number;
    Method?: string;
  }): string;
}

export interface CorsAssessment {
  ok: boolean;
  issues: string[];
}

export interface RangeReadCheck {
  ok: boolean;
  preflightStatus: number;
  headPreflightStatus: number;
  getStatus: number;
  headStatus: number;
  allowOrigin: string | null;
  allowMethods: string | null;
  allowHeaders: string | null;
  exposeHeaders: string | null;
  contentRange: string | null;
  contentLength: string | null;
  acceptRanges: string | null;
  etag: string | null;
  headOrigin: string | null;
  headAcceptRanges: string | null;
  headEtag: string | null;
  keySha256: string;
  issues: string[];
}

export interface ReadinessReport {
  ok: boolean;
  mode: 'read' | 'apply' | 'restore';
  origin: string;
  before: { rules: CorsRule[]; assessment: CorsAssessment };
  backupFile: string | null;
  applied: boolean;
  after: { rules: CorsRule[]; assessment: CorsAssessment } | null;
  verify: RangeReadCheck | null;
}

function stringList(value: unknown): string[] {
  if (value === undefined || value === null) return [];
  const values = Array.isArray(value) ? value : [value];
  if (!values.every((item) => typeof item === 'string')) throw new Error('COS_CORS_RULE_INVALID');
  return values as string[];
}

function canonicalList(values: readonly string[], upper = false): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const value of values) {
    const text = upper ? value.toUpperCase() : value;
    const key = text.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(text);
  }
  return result;
}

function normalizeRule(value: unknown): CorsRule {
  if (!value || typeof value !== 'object') throw new Error('COS_CORS_RULE_INVALID');
  const raw = value as Record<string, unknown>;
  const origins = canonicalList(stringList(raw.AllowedOrigins ?? raw.AllowedOrigin));
  const methods = canonicalList(
    stringList(raw.AllowedMethods ?? raw.AllowedMethod ?? raw.AllowedMethods),
    true,
  );
  const headers = canonicalList(
    stringList(raw.AllowedHeaders ?? raw.AllowedHeader ?? raw.AllowedHeaders),
  );
  const expose = canonicalList(
    stringList(raw.ExposeHeaders ?? raw.ExposeHeader ?? raw.ExposeHeaders),
  );
  if (origins.some((origin) => origin === '*')) throw new Error('COS_CORS_WILDCARD_ORIGIN');
  if (methods.some((method) => method === '*')) throw new Error('COS_CORS_WILDCARD_METHOD');
  if (!origins.length || !methods.length) throw new Error('COS_CORS_RULE_INVALID');
  const id = typeof raw.ID === 'string' && raw.ID.length > 0 ? raw.ID : undefined;
  const maxAge =
    typeof raw.MaxAgeSeconds === 'number' && Number.isInteger(raw.MaxAgeSeconds)
      ? raw.MaxAgeSeconds
      : undefined;
  return {
    ...(id ? { ID: id } : {}),
    AllowedOrigins: origins,
    AllowedMethods: methods,
    AllowedHeaders: headers,
    ExposeHeaders: expose,
    ...(maxAge === undefined ? {} : { MaxAgeSeconds: maxAge }),
  };
}

export function normalizeCorsRules(value: unknown): CorsRule[] {
  if (!Array.isArray(value)) throw new Error('COS_CORS_RULES_INVALID');
  if (value.length > MAX_CORS_RULES) throw new Error('COS_CORS_LIMIT');
  return value.map(normalizeRule);
}

function exactOrigin(value: string): string {
  if (value === '*' || value.includes('*')) throw new Error('COS_CORS_WILDCARD_ORIGIN');
  const parsed = new URL(value);
  if (parsed.origin !== value) throw new Error('COS_CORS_ORIGIN_INVALID');
  return parsed.origin;
}

function includesAll(values: readonly string[], required: readonly string[]): boolean {
  const present = new Set(values.map((value) => value.toLowerCase()));
  return required.every((value) => present.has(value.toLowerCase()));
}

export function assessBrowserReadCors(
  rules: readonly CorsRule[],
  origin: string = BROWSER_READ_ORIGIN,
): CorsAssessment {
  const exact = exactOrigin(origin);
  const matching = rules.filter((rule) => rule.AllowedOrigins.includes(exact));
  const issues: string[] = [];
  if (!matching.some((rule) => rule.AllowedMethods.includes('GET')))
    issues.push('missing GET method');
  if (!matching.some((rule) => rule.AllowedMethods.includes('HEAD')))
    issues.push('missing HEAD method');
  const getRule = matching.find(
    (rule) =>
      rule.AllowedMethods.includes('GET') &&
      includesAll(rule.AllowedHeaders, REQUIRED_READ_HEADERS) &&
      includesAll(rule.ExposeHeaders, REQUIRED_EXPOSE_HEADERS),
  );
  if (!getRule) issues.push('missing GET request headers or exposed response headers');
  const headRule = matching.find(
    (rule) =>
      rule.AllowedMethods.includes('HEAD') &&
      includesAll(rule.AllowedHeaders, REQUIRED_READ_HEADERS),
  );
  if (!headRule) issues.push('missing HEAD request headers');
  return { ok: issues.length === 0, issues };
}

export function mergeBrowserReadCors(
  rules: readonly CorsRule[],
  origin: string = BROWSER_READ_ORIGIN,
): CorsRule[] {
  const exact = exactOrigin(origin);
  const next = normalizeCorsRules(rules).map((rule) => ({
    ...rule,
    AllowedOrigins: [...rule.AllowedOrigins],
    AllowedMethods: [...rule.AllowedMethods],
    AllowedHeaders: [...rule.AllowedHeaders],
    ExposeHeaders: [...rule.ExposeHeaders],
  }));
  const dedicated = next.find(
    (rule) => rule.AllowedOrigins.length === 1 && rule.AllowedOrigins[0] === exact,
  );
  if (dedicated) {
    dedicated.AllowedMethods = canonicalList(
      [...dedicated.AllowedMethods, ...REQUIRED_READ_METHODS],
      true,
    );
    dedicated.AllowedHeaders = canonicalList([
      ...dedicated.AllowedHeaders,
      ...REQUIRED_READ_HEADERS,
    ]);
    dedicated.ExposeHeaders = canonicalList([
      ...dedicated.ExposeHeaders,
      ...REQUIRED_EXPOSE_HEADERS,
    ]);
    return next;
  }
  if (next.length >= MAX_CORS_RULES) throw new Error('COS_CORS_LIMIT');
  next.push({
    AllowedOrigins: [exact],
    AllowedMethods: [...REQUIRED_READ_METHODS],
    AllowedHeaders: [...REQUIRED_READ_HEADERS],
    ExposeHeaders: [...REQUIRED_EXPOSE_HEADERS],
    MaxAgeSeconds: 600,
  });
  return next;
}

function sameCorsRules(left: readonly CorsRule[], right: readonly CorsRule[]): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

function fail(error: unknown): Error {
  if (error instanceof Error) return error;
  const code =
    error && typeof error === 'object' && 'code' in error
      ? String((error as { code?: unknown }).code)
      : 'COS_CORS_REQUEST_FAILED';
  return new Error(code);
}

async function within<T>(promise: Promise<T>, timeoutMs = 5000): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error('COS_CORS_TIMEOUT')), timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export function readCors(client: CorsClient, bucket: string, region: string): Promise<CorsRule[]> {
  return within(
    new Promise<CorsRule[]>((resolveRules, reject) => {
      client.getBucketCors({ Bucket: bucket, Region: region }, (error, data) => {
        if (error) {
          reject(fail(error));
          return;
        }
        try {
          resolveRules(normalizeCorsRules(data?.CORSRules ?? []));
        } catch (invalid) {
          reject(invalid);
        }
      });
    }),
  );
}

export function writeCors(
  client: CorsClient,
  bucket: string,
  region: string,
  rules: readonly CorsRule[],
): Promise<void> {
  return within(
    new Promise<void>((resolveWrite, reject) => {
      client.putBucketCors(
        { Bucket: bucket, Region: region, CORSRules: [...rules] },
        (error, data) => {
          if (error || (data?.statusCode !== undefined && data.statusCode >= 300)) {
            reject(fail(error ?? { code: 'COS_CORS_WRITE_FAILED' }));
            return;
          }
          resolveWrite();
        },
      );
    }),
  );
}

function stamp(): string {
  return new Date().toISOString().replace(/[:.]/g, '-');
}

export async function backupCors(
  rules: readonly CorsRule[],
  directory: string,
  bucket: string,
  region: string,
): Promise<string> {
  const absolute = resolve(directory);
  await mkdir(absolute, { recursive: true, mode: 0o700 });
  await chmod(absolute, 0o700);
  const file = resolve(absolute, `cos-cors-backup-${stamp()}-${randomUUID()}.json`);
  await writeFile(
    file,
    JSON.stringify(
      {
        schemaVersion: 1,
        kind: 'cos-cors-backup',
        capturedAt: new Date().toISOString(),
        bucket,
        region,
        rules,
      },
      null,
      2,
    ) + '\n',
    { mode: 0o600, flag: 'wx' },
  );
  await chmod(file, 0o600);
  return file;
}

export async function readCorsBackup(file: string): Promise<CorsRule[]> {
  const info = await lstat(file);
  if (!info.isFile() || info.isSymbolicLink() || (info.mode & 0o077) !== 0)
    throw new Error('COS_CORS_BACKUP_PRIVATE_FILE_REQUIRED');
  const parsed = JSON.parse(await readFile(file, 'utf8')) as Record<string, unknown>;
  return normalizeCorsRules(parsed.rules ?? parsed.CORSRules);
}

function headerList(value: string | null): string[] {
  return (value ?? '')
    .split(',')
    .map((item) => item.trim().toLowerCase())
    .filter(Boolean);
}

export async function verifyRangedRead(
  client: CorsClient,
  input: { bucket: string; region: string; key: string; origin?: string },
): Promise<RangeReadCheck> {
  const origin = exactOrigin(input.origin ?? BROWSER_READ_ORIGIN);
  const url = client.getObjectUrl({
    Bucket: input.bucket,
    Region: input.region,
    Key: input.key,
    Sign: true,
    Expires: 300,
  });
  const issues: string[] = [];
  const preflight = await fetch(url, {
    method: 'OPTIONS',
    headers: {
      Origin: origin,
      'Access-Control-Request-Method': 'GET',
      'Access-Control-Request-Headers': REQUIRED_READ_HEADERS.join(','),
    },
    redirect: 'manual',
    signal: AbortSignal.timeout(5000),
  });
  const allowOrigin = preflight.headers.get('access-control-allow-origin');
  const allowMethods = preflight.headers.get('access-control-allow-methods');
  const allowHeaders = preflight.headers.get('access-control-allow-headers');
  const exposeHeaders = preflight.headers.get('access-control-expose-headers');
  await preflight.body?.cancel();
  if (preflight.status < 200 || preflight.status >= 300) issues.push('preflight status');
  if (allowOrigin !== origin) issues.push('preflight origin');
  if (!headerList(allowMethods).includes('get')) issues.push('preflight GET');
  if (!includesAll(headerList(allowHeaders), REQUIRED_READ_HEADERS))
    issues.push('preflight request headers');
  if (!includesAll(headerList(exposeHeaders), REQUIRED_EXPOSE_HEADERS))
    issues.push('preflight exposed headers');

  const headPreflight = await fetch(url, {
    method: 'OPTIONS',
    headers: {
      Origin: origin,
      'Access-Control-Request-Method': 'HEAD',
      'Access-Control-Request-Headers': REQUIRED_READ_HEADERS.join(','),
    },
    redirect: 'manual',
    signal: AbortSignal.timeout(5000),
  });
  await headPreflight.body?.cancel();
  if (headPreflight.status < 200 || headPreflight.status >= 300)
    issues.push('HEAD preflight status');
  if (headPreflight.headers.get('access-control-allow-origin') !== origin)
    issues.push('HEAD preflight origin');
  if (!headerList(headPreflight.headers.get('access-control-allow-methods')).includes('head'))
    issues.push('HEAD preflight method');
  if (
    !includesAll(
      headerList(headPreflight.headers.get('access-control-allow-headers')),
      REQUIRED_READ_HEADERS,
    )
  )
    issues.push('HEAD preflight request headers');

  const response = await fetch(url, {
    method: 'GET',
    headers: { Origin: origin, Range: 'bytes=0-0' },
    redirect: 'manual',
    signal: AbortSignal.timeout(5000),
  });
  const headUrl = client.getObjectUrl({
    Bucket: input.bucket,
    Region: input.region,
    Key: input.key,
    Sign: true,
    Expires: 300,
    Method: 'HEAD',
  });
  const headResponse = await fetch(headUrl, {
    method: 'HEAD',
    headers: { Origin: origin, Range: 'bytes=0-0' },
    redirect: 'manual',
    signal: AbortSignal.timeout(5000),
  });
  const headOrigin = headResponse.headers.get('access-control-allow-origin');
  const headAcceptRanges = headResponse.headers.get('accept-ranges');
  const headEtag = headResponse.headers.get('etag');
  await headResponse.body?.cancel();
  if (headResponse.status < 200 || headResponse.status >= 300) issues.push('HEAD status');
  if (headOrigin !== origin) issues.push('HEAD origin');
  if (headAcceptRanges?.toLowerCase() !== 'bytes') issues.push('HEAD Accept-Ranges');
  if (!headEtag) issues.push('HEAD ETag');
  const getOrigin = response.headers.get('access-control-allow-origin');
  const contentRange = response.headers.get('content-range');
  const contentLength = response.headers.get('content-length');
  const acceptRanges = response.headers.get('accept-ranges');
  const etag = response.headers.get('etag');
  await response.body?.cancel();
  if (response.status !== 206) issues.push('GET status');
  if (getOrigin !== origin) issues.push('GET origin');
  if (!contentRange?.startsWith('bytes 0-0/')) issues.push('GET Content-Range');
  if (contentLength !== '1') issues.push('GET Content-Length');
  if (acceptRanges?.toLowerCase() !== 'bytes') issues.push('GET Accept-Ranges');
  if (!etag) issues.push('GET ETag');

  const { createHash } = await import('node:crypto');
  return {
    ok: issues.length === 0,
    preflightStatus: preflight.status,
    headPreflightStatus: headPreflight.status,
    getStatus: response.status,
    headStatus: headResponse.status,
    allowOrigin,
    allowMethods,
    allowHeaders,
    exposeHeaders,
    contentRange,
    contentLength,
    acceptRanges,
    etag,
    headOrigin,
    headAcceptRanges,
    headEtag,
    keySha256: createHash('sha256').update(input.key).digest('hex'),
    issues,
  };
}

export async function executeCosBrowserReadiness(options: {
  client: CorsClient;
  bucket: string;
  region: string;
  mode: 'read' | 'apply' | 'restore';
  backupDir?: string;
  restoreRules?: readonly CorsRule[];
  verifyKey?: string;
  origin?: string;
}): Promise<ReadinessReport> {
  const origin = exactOrigin(options.origin ?? BROWSER_READ_ORIGIN);
  const beforeRules = await readCors(options.client, options.bucket, options.region);
  const before = { rules: beforeRules, assessment: assessBrowserReadCors(beforeRules, origin) };
  let backupFile: string | null = null;
  let after: ReadinessReport['after'] = null;
  let applied = false;

  if (options.mode === 'restore' && !options.restoreRules)
    throw new Error('COS_CORS_RESTORE_RULES_REQUIRED');
  if (options.mode !== 'read') {
    const target =
      options.mode === 'restore'
        ? normalizeCorsRules(options.restoreRules ?? [])
        : mergeBrowserReadCors(beforeRules, origin);
    if (sameCorsRules(beforeRules, target)) {
      after = { rules: beforeRules, assessment: before.assessment };
    } else {
      backupFile = await backupCors(
        beforeRules,
        options.backupDir ?? DEFAULT_BACKUP_DIR,
        options.bucket,
        options.region,
      );
      await writeCors(options.client, options.bucket, options.region, target);
      const readBack = await readCors(options.client, options.bucket, options.region);
      after = { rules: readBack, assessment: assessBrowserReadCors(readBack, origin) };
      applied = true;
    }
  }

  const verification = options.verifyKey
    ? await verifyRangedRead(options.client, {
        bucket: options.bucket,
        region: options.region,
        key: options.verifyKey,
        origin,
      })
    : null;

  const effective = after ?? before;
  return {
    ok:
      (options.mode === 'restore' ? after !== null : effective.assessment.ok) &&
      (verification?.ok ?? true),
    mode: options.mode,
    origin,
    before,
    backupFile,
    applied,
    after,
    verify: verification,
  };
}

function parseArgs(argv: readonly string[]) {
  let mode: 'read' | 'apply' | 'restore' = 'read';
  let restoreFile: string | undefined;
  let verifyKey: string | undefined;
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    if (arg === '--apply-cors') {
      if (mode !== 'read') throw new Error('COS_CORS_MODE_CONFLICT');
      mode = 'apply';
    } else if (arg === '--restore-cors') {
      if (mode !== 'read' || !argv[index + 1]) throw new Error('COS_CORS_MODE_CONFLICT');
      mode = 'restore';
      restoreFile = argv[++index]!;
    } else if (arg === '--verify-read') {
      if (!argv[index + 1]) throw new Error('COS_CORS_VERIFY_KEY_REQUIRED');
      verifyKey = argv[++index]!;
    } else {
      throw new Error('COS_CORS_ARGUMENT_INVALID');
    }
  }
  return { mode, restoreFile, verifyKey };
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const environment = await readLocalEnvironment('dev', REPO_ROOT);
  const { values } = environment;
  const bucket = values.MIO_COS_BUCKET;
  const region = values.MIO_COS_REGION;
  const secretId = values.MIO_COS_SECRET_ID;
  const secretKey = values.MIO_COS_SECRET_KEY;
  if (!bucket || !region || !secretId || !secretKey)
    throw new Error('COS_READINESS_CONFIG_REQUIRED');
  const client = createCosCorsTransport({
    bucket,
    region,
    secretId,
    secretKey,
    ...(values.MIO_COS_SESSION_TOKEN ? { sessionToken: values.MIO_COS_SESSION_TOKEN } : {}),
  }) as CorsClient;
  const restoreRules = args.restoreFile ? await readCorsBackup(args.restoreFile) : undefined;
  const report = await executeCosBrowserReadiness({
    client,
    bucket,
    region,
    mode: args.mode,
    ...(restoreRules ? { restoreRules } : {}),
    ...(args.verifyKey ? { verifyKey: args.verifyKey } : {}),
  });
  process.stdout.write(JSON.stringify(report, null, 2) + '\n');
  if (!report.ok) process.exitCode = 1;
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  main().catch((error: unknown) => {
    const message = error instanceof Error ? error.message : 'COS_CORS_FAILED';
    process.stderr.write(
      JSON.stringify({ ok: false, error: message.split(':')[0]?.slice(0, 80) }) + '\n',
    );
    process.exitCode = 1;
  });
}
