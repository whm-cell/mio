import { createCipheriv, createHash, randomBytes } from 'node:crypto';
import { parseLegacyJsonl } from '../../scripts/service/legacy-migration/extract-format.ts';
import type { LegacyRecord } from '../../scripts/service/legacy-migration/extract-format.ts';
import type { LegacyFile } from '../../scripts/service/legacy-migration/load-model.ts';
import { transformLegacySnapshot } from '../../scripts/service/legacy-migration/transform.ts';
import type { TransformOptions } from '../../scripts/service/legacy-migration/transform-identity.ts';

export function time(
  column: string,
  value: string | null = '2026-11-23T04:28:26.123456Z',
  writer: 'offset' | 'utc-naive' | 'shanghai-naive' | 'unknown' = 'offset',
) {
  return { column, writer, value };
}

export function timestamps(relation: string) {
  return { createdAt: time(relation + '.created_at'), updatedAt: time(relation + '.updated_at') };
}

export function syntheticCipher() {
  const key = randomBytes(32);
  const nonce = randomBytes(12);
  const aad = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, nonce);
  cipher.setAAD(aad);
  const ciphertext = Buffer.concat([cipher.update(randomBytes(32)), cipher.final()]);
  return {
    format: 'aes-256-gcm.v1',
    nonce: nonce.toString('base64'),
    ciphertext: ciphertext.toString('base64'),
    authTag: cipher.getAuthTag().toString('base64'),
    aad: aad.toString('base64'),
  };
}

export function migrationFixture() {
  let sequence = 0;
  const rows: { version: 1; kind: LegacyRecord['kind']; data: Record<string, unknown> }[] = [];
  const files: LegacyFile[] = [];
  const id = () => '10000000-0000-4000-8000-' + String(++sequence).padStart(12, '0');

  const add = (kind: LegacyRecord['kind'], data: Record<string, unknown>) => {
    const rowId = typeof data.id === 'string' ? data.id : id();
    rows.push({ version: 1, kind, data: { ...data, id: rowId } });
    return rowId;
  };
  const user = (data: Record<string, unknown> = {}) =>
    add('user', {
      nickname: '合成账号',
      isActive: true,
      ...timestamps('users'),
      ...data,
    });
  const file = (relativePath: string, content: string) => {
    const row = {
      relativePath,
      sizeBytes: Buffer.byteLength(content),
      sha256: createHash('sha256').update(content).digest('hex'),
      md5: createHash('md5').update(content).digest('hex'),
    };
    files.push(row);
    return row;
  };
  const media = (
    ownerId: string,
    filename: string,
    contentType: string,
    data: {
      readonly deleted?: boolean;
      readonly derived?: boolean;
      readonly missing?: boolean;
      readonly drifted?: boolean;
    } = {},
  ) => {
    const relativePath = 'fixture-private-path/' + filename;
    const summary = data.missing ? { sizeBytes: 22 } : file(relativePath, 'synthetic-' + filename);
    const storageObjectId = add('storageObject', {
      ownerId,
      filename,
      relativePath,
      contentType,
      sizeBytes: summary.sizeBytes + Number(data.drifted ?? false),
      createdAt: time('storage_objects.created_at'),
      derived: data.derived ?? false,
    });
    const assetId = add('asset', { ownerId, storageObjectId, deleted: data.deleted ?? false });
    return { assetId, storageObjectId };
  };
  const result = (ownerId: string, data: Record<string, unknown> = {}) =>
    add('result', {
      ownerId,
      businessTaskId: id(),
      outputIndex: 0,
      outputKind: 'generation',
      mediaType: 'image',
      state: 'succeeded',
      source: { domain: 'standalone' },
      ...data,
    });
  const link = (assetId: string | null, origin = 'upload', resultId?: string) => ({
    id: id(),
    assetId,
    origin,
    ...(resultId === undefined ? {} : { resultId }),
  });
  const jsonl = () => rows.map((line) => JSON.stringify(line)).join('\n');
  const plan = (options?: TransformOptions) =>
    transformLegacySnapshot(parseLegacyJsonl(jsonl()), files, options);
  return { id, rows, add, user, media, file, result, link, files, jsonl, plan };
}
