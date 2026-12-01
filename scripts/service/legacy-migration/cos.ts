import COS from 'cos-nodejs-sdk-v5';
import type { Readable } from 'node:stream';
import type { AssetConfig } from '../../../src/assets/config.ts';
import type { AssetObjectStore } from '../../../src/assets/contracts.ts';
import { createCosStorage } from '../../../src/integrations/cos.ts';

export interface DirectUpload {
  readonly key: string;
  readonly body: Readable;
  readonly sizeBytes: number;
  readonly contentType: string;
  readonly md5: string;
  readonly sha256: string;
}

export interface MigrationObjects {
  readonly head: AssetObjectStore['head'];
  put(input: DirectUpload, signal: AbortSignal): Promise<string>;
}

/** Restricted migration credentials have only PUT and HEAD on formal raw keys. */
export function migrationCos(config: AssetConfig): MigrationObjects {
  const cos = new COS({
    SecretId: config.secretId,
    SecretKey: config.secretKey,
    ...(config.sessionToken ? { SecurityToken: config.sessionToken } : {}),
    Protocol: 'https:',
    Timeout: 60_000,
    FollowRedirect: false,
  });
  return {
    head: createCosStorage(config).head,
    async put(input, signal) {
      signal.throwIfAborted();
      if (!/^mio\/raw\/[0-9a-f-]{36}\/[0-9a-f-]{36}$/.test(input.key))
        throw new Error('MIGRATION_RAW_KEY_INVALID');
      const abort = () => input.body.destroy(new Error('MIGRATION_PUT_ABORTED'));
      signal.addEventListener('abort', abort, { once: true });
      try {
        const result = await cos.putObject({
          Bucket: config.bucket,
          Region: config.region,
          Key: input.key,
          Body: input.body,
          ContentLength: input.sizeBytes,
          ContentType: input.contentType,
          ACL: 'private',
          'x-cos-meta-sha256': input.sha256,
          Headers: {
            'x-cos-forbid-overwrite': 'true',
            'Content-MD5': input.md5,
          },
        });
        signal.throwIfAborted();
        if (!result.ETag) throw new Error('MIGRATION_PUT_ETAG_MISSING');
        return result.ETag;
      } finally {
        signal.removeEventListener('abort', abort);
        input.body.destroy();
      }
    },
  };
}
