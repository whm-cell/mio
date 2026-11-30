import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { open, readdir, realpath, stat } from 'node:fs/promises';
import { join } from 'node:path';
import type { LegacyFile } from './load-model.ts';
import { MigrationError } from './ledger.ts';

export async function uploadsRoot(path: string): Promise<string> {
  const root = await realpath(path);
  if (!(await stat(root)).isDirectory()) throw new MigrationError('MIGRATION_UPLOAD_ROOT_INVALID');
  return root;
}

/** A snapshot path is relative to its verified uploads root and resolves only through real files. */
export async function openUpload(root: string, relativePath: string) {
  const parts = relativePath.split('/');
  if (parts.some((part) => !part || part === '.' || part === '..' || /[\\\x00]/.test(part)))
    throw new MigrationError('MIGRATION_UPLOAD_PATH_INVALID');
  const path = join(root, ...parts);
  if ((await realpath(path)) !== path) throw new MigrationError('MIGRATION_UPLOAD_LINK');
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const metadata = await handle.stat();
    if (!metadata.isFile() || !Number.isSafeInteger(metadata.size))
      throw new MigrationError('MIGRATION_UPLOAD_NOT_FILE');
    return { handle, size: metadata.size };
  } catch (error) {
    await handle.close();
    throw error;
  }
}

async function checksum(root: string, relativePath: string): Promise<LegacyFile> {
  const { handle, size } = await openUpload(root, relativePath);
  const sha256 = createHash('sha256');
  const md5 = createHash('md5');
  let length = 0;
  try {
    for await (const chunk of handle.createReadStream({ autoClose: false })) {
      length += chunk.length;
      sha256.update(chunk);
      md5.update(chunk);
    }
  } finally {
    await handle.close();
  }
  if (length !== size) throw new MigrationError('MIGRATION_UPLOAD_CHANGED');
  return {
    relativePath,
    sizeBytes: length,
    sha256: sha256.digest('hex'),
    md5: md5.digest('hex'),
  };
}

/** Include unlisted regular files so the transform can reconcile the actual snapshot inventory. */
export async function inventoryUploads(root: string): Promise<LegacyFile[]> {
  const files: LegacyFile[] = [];
  const directories = [''];
  while (directories.length > 0) {
    const directory = directories.pop()!;
    const entries = await readdir(join(root, directory), { withFileTypes: true });
    for (const entry of entries) {
      const relativePath = directory ? directory + '/' + entry.name : entry.name;
      if (entry.isDirectory()) directories.push(relativePath);
      else if (entry.isFile()) files.push(await checksum(root, relativePath));
      else throw new MigrationError('MIGRATION_UPLOAD_NOT_FILE');
    }
  }
  return files.sort((left, right) => left.relativePath.localeCompare(right.relativePath, 'en'));
}
