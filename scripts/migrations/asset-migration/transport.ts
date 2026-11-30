import { createHash } from 'node:crypto';
import { constants, createReadStream } from 'node:fs';
import { open, realpath } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import { dirname, sep } from 'node:path';
import { Readable } from 'node:stream';
import { readAssetConfig } from '../../../src/assets/config.ts';
import { createCosStorage } from '../../../src/integrations/cos.ts';

export interface MigrationUploadResult {
  etag: string;
  sha256: string;
}

export interface MigrationObjectTransport {
  head(key: string): Promise<{ size: number; etag: string; sha256?: string }>;
  upload(
    key: string,
    uploadsDirectory: string,
    filePath: string,
    sizeBytes: number,
    contentType: string,
    sha256: string,
  ): Promise<MigrationUploadResult>;
}

export interface MigrationSource {
  handle: FileHandle;
  md5: string;
  sha256: string;
  size: number;
}

async function boundedParent(rootDirectory: string, filePath: string): Promise<string> {
  const root = await realpath(rootDirectory);
  const parent = await realpath(dirname(filePath));
  if (parent !== root && !parent.startsWith(root + sep))
    throw new Error('MIGRATION_UPLOAD_PATH_ESCAPED');
  return root;
}

/** Hash and rewind one O_NOFOLLOW handle; the upload stream uses the same descriptor. */
export async function openBoundedMigrationSource(
  rootDirectory: string,
  filePath: string,
  expectedSize: number,
  expectedSha256: string,
): Promise<MigrationSource> {
  await boundedParent(rootDirectory, filePath);
  let handle: FileHandle;
  try {
    handle = await open(filePath, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ELOOP')
      throw new Error('MIGRATION_UPLOAD_SYMLINK');
    throw error;
  }
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size !== expectedSize)
      throw new Error('MIGRATION_SOURCE_SIZE_CHANGED');
    const md5 = createHash('md5');
    const sha256 = createHash('sha256');
    const buffer = Buffer.allocUnsafe(1024 * 1024);
    let position = 0;
    for (;;) {
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, position);
      if (!bytesRead) break;
      const part = buffer.subarray(0, bytesRead);
      md5.update(part);
      sha256.update(part);
      position += bytesRead;
    }
    if (position !== expectedSize) throw new Error('MIGRATION_SOURCE_SIZE_CHANGED');
    const digest = sha256.digest('hex');
    if (digest !== expectedSha256) throw new Error('MIGRATION_SOURCE_SHA256_CHANGED');
    return { handle, md5: md5.digest('hex'), sha256: digest, size: position };
  } catch (error) {
    await handle.close().catch(() => {});
    throw error;
  }
}

export function createMigrationObjectTransport(
  databaseURL: string,
  env: NodeJS.ProcessEnv = process.env,
): MigrationObjectTransport {
  // The explicit target is passed only to satisfy the shared COS config shape; it is not opened here.
  const config = readAssetConfig({ ...env, MIO_ASSETS_DATABASE_URL: databaseURL });
  if (!config) throw new Error('MIGRATION_COS_CONFIG_REQUIRED');
  const storage = createCosStorage(config);
  return {
    head: (key) => storage.head(key),
    async upload(key, uploadsDirectory, filePath, sizeBytes, contentType, sha256) {
      const source = await openBoundedMigrationSource(
        uploadsDirectory,
        filePath,
        sizeBytes,
        sha256,
      );
      let body: ReturnType<typeof createReadStream> | undefined;
      try {
        body = createReadStream(filePath, {
          fd: source.handle.fd,
          start: 0,
          autoClose: false,
        });
        const response = await fetch(storage.uploadUrl(key, sizeBytes, 'private'), {
          method: 'PUT',
          body: Readable.toWeb(body),
          redirect: 'error',
          signal: AbortSignal.timeout(60_000),
          duplex: 'half',
          headers: {
            'content-length': String(sizeBytes),
            'content-type': contentType,
            'content-md5': Buffer.from(source.md5, 'hex').toString('base64'),
            'x-cos-acl': 'private',
            'x-cos-forbid-overwrite': 'true',
            'x-cos-meta-sha256': sha256,
          },
        } as Parameters<typeof fetch>[1]);
        await response.arrayBuffer();
        if (!response.ok) throw new Error(`MIGRATION_COS_UPLOAD_FAILED: ${response.status}`);
        const etag = response.headers.get('etag');
        if (!etag) throw new Error('MIGRATION_COS_ETAG_MISSING');
        const found = await storage.head(key);
        if (
          found.size !== sizeBytes ||
          found.etag !== etag ||
          (found.sha256 !== undefined && found.sha256 !== sha256)
        )
          throw new Error('MIGRATION_COS_HEAD_MISMATCH');
        return { etag, sha256 };
      } catch (error) {
        body?.destroy();
        throw error;
      } finally {
        await source.handle.close().catch(() => {});
      }
    },
  };
}
