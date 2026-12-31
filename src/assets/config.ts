export interface AssetConfig {
  databaseURL: string;
  bucket: string;
  region: string;
  secretId: string;
  secretKey: string;
  sessionToken?: string;
}

export function readClipExportPolicy(env: NodeJS.ProcessEnv) {
  const urlSeconds = Number(env.MIO_CLIP_EXPORT_URL_SECONDS ?? 300);
  const retentionSeconds = Number(env.MIO_CLIP_EXPORT_RETENTION_SECONDS ?? 86400);
  if (
    !Number.isSafeInteger(urlSeconds) ||
    urlSeconds < 1 ||
    urlSeconds > 3600 ||
    !Number.isSafeInteger(retentionSeconds) ||
    retentionSeconds < 1 ||
    retentionSeconds > 604800
  )
    throw new Error('CLIP_EXPORT_CONFIG: invalid download or retention duration');
  return { urlSeconds, retentionSeconds };
}

export function readAssetDatabaseURL(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const databaseURL = env.MIO_ASSETS_DATABASE_URL;
  if (databaseURL === undefined) return;
  try {
    if (!['postgres:', 'postgresql:'].includes(new URL(databaseURL).protocol)) throw new Error();
    return databaseURL;
  } catch {
    throw new Error('ASSET_CONFIG: explicit PostgreSQL URL required');
  }
}

/** A separate opt-in and pool; never inherit authentication or legacy storage settings. */
export function readAssetConfig(env: NodeJS.ProcessEnv = process.env): AssetConfig | undefined {
  const databaseURL = readAssetDatabaseURL(env);
  const bucket = env.MIO_COS_BUCKET;
  const region = env.MIO_COS_REGION;
  const secretId = env.MIO_COS_SECRET_ID;
  const secretKey = env.MIO_COS_SECRET_KEY;
  const sessionToken = env.MIO_COS_SESSION_TOKEN;
  if (
    [databaseURL, bucket, region, secretId, secretKey, sessionToken].every(
      (value) => value === undefined,
    )
  )
    return;
  try {
    if (!databaseURL) throw new Error();
    if (!bucket || bucket.length > 63 || !/^[a-z0-9][a-z0-9-]{0,48}-[0-9]{4,20}$/.test(bucket))
      throw new Error();
    if (!region || !/^[a-z0-9]+(?:-[a-z0-9]+)+$/.test(region)) throw new Error();
    if (!secretId || !secretKey || /\s/.test(secretId + secretKey)) throw new Error();
    if (sessionToken !== undefined && (!sessionToken || /\s/.test(sessionToken))) throw new Error();
    return {
      databaseURL,
      bucket,
      region,
      secretId,
      secretKey,
      ...(sessionToken ? { sessionToken } : {}),
    };
  } catch {
    throw new Error('ASSET_CONFIG: explicit PostgreSQL and private COS settings required');
  }
}

/** Formal-object reclamation opts in separately and never expands the signing/staging identity. */
export function readMediaGcConfig(
  asset: AssetConfig,
  env: NodeJS.ProcessEnv = process.env,
): AssetConfig | undefined {
  if (env.MIO_ASSETS_MEDIA_GC_DELETE_ENABLED !== 'true') return;
  const secretId = env.MIO_ASSETS_MEDIA_GC_COS_SECRET_ID;
  const secretKey = env.MIO_ASSETS_MEDIA_GC_COS_SECRET_KEY;
  const sessionToken = env.MIO_ASSETS_MEDIA_GC_COS_SESSION_TOKEN;
  if (
    !secretId ||
    !secretKey ||
    /\s/.test(secretId + secretKey) ||
    secretId === asset.secretId ||
    (sessionToken !== undefined && (!sessionToken || /\s/.test(sessionToken)))
  )
    throw new Error('ASSET_MEDIA_GC_CONFIG: distinct formal-object COS identity required');
  return {
    databaseURL: asset.databaseURL,
    bucket: asset.bucket,
    region: asset.region,
    secretId,
    secretKey,
    ...(sessionToken ? { sessionToken } : {}),
  };
}
