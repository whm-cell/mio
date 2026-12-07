import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { basename, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { AUDIO_VIDEO_REFERENCE, audioVideoReferenceKey } from '@mio/compute-contracts';
import { inspectAudioFile, makeVoiceReference } from '../../compute/src/adapters/media.ts';
import type { Pool, PoolClient } from 'pg';
import type { AssetRow } from '../../src/assets/store.ts';
import { AssetStore } from '../../src/assets/store.ts';
import { selectAudioModel } from '../../src/providers/audio-admission.ts';
import { providerModelStateSQL } from '../../src/providers/state.ts';
import {
  createAudioAssetOutbox,
  enqueueAudioAssetEvent,
  enqueueAudioVoiceAssets,
} from '../../src/audio/jobs/asset-outbox.ts';
import type { ProviderState } from '../../src/providers/state.ts';

import {
  publishVoiceReference,
  voiceReferenceAssetId,
} from '../../src/audio/jobs/video-reference.ts';

const { minDurationMs, maxDurationMs } = AUDIO_VIDEO_REFERENCE;
const SOURCE_MANIFEST_LIMIT = 2 * 1024 * 1024;
const STAGED_MANIFEST_LIMIT = 4 * 1024 * 1024;
const PREVIEW_BYTES_LIMIT = 20 * 1024 * 1024;
const PREVIEW_DURATION_LIMIT_MS = 300_000;
const PREVIEW_ASSET_FILENAME = 'voice-preview.mp3';

interface StagedRecording {
  sizeBytes: number;
  sha256: string;
  durationMs: number;
}
export interface StagedVoicePreview extends StagedRecording {
  upstreamId: string;
  file: string;
  shortReference?: StagedRecording;
}

export interface VoicePreviewManifest {
  version: 1 | 2;
  sourceManifestSha256: string;
  entries: StagedVoicePreview[];
}

interface VoiceRow {
  voice_ref: string;
  upstream_id: string;
  preview_asset_id: string | null;
  video_reference_asset_id: string | null;
  video_reference_duration_ms: number | null;
  registration_model_key: string | null;
  present: boolean;
  clone_status: string;
  deleted_at: Date | null;
}

export interface PlannedVoicePreview extends StagedVoicePreview {
  voiceRef: string;
  providerId: string;
  assetId: string;
  objectKey: string;
  alreadyBound: boolean;
  referenceAlreadyBound: boolean;
  reference: (StagedRecording & { assetId: string }) | null;
}

interface SystemVoiceRegistration {
  readonly upstreamId: string;
  readonly name: string;
  readonly sourceVoiceRef: string;
}

export interface VoicePreviewPlan {
  ownerId: string;
  modelId: string;
  providerId: string;
  modelKey: string;
  credentialVersion: number;
  catalogVersion: number;
  adaptationVersion: number;
  whitelist: boolean;
  entries: PlannedVoicePreview[];
  registrations: (SystemVoiceRegistration & { durationMs: number; sizeBytes: number })[];
  totalBytes: number;
}

export interface PreviewObjectStore {
  head(key: string): Promise<{ size: number; etag: string; sha256?: string }>;
  ensureAudioPrivate?(
    key: string,
    expected: { sizeBytes: number; etag: string; sha256?: string },
    signal: AbortSignal,
  ): Promise<void>;
  readAudio?(key: string, etag: string, size: number, signal: AbortSignal): Promise<Uint8Array>;
  putAudio?(
    key: string,
    bytes: Uint8Array,
    format: string,
    sha256: string,
    signal: AbortSignal,
  ): Promise<{ key: string; sizeBytes: number; sha256: string; etag: string }>;
}

function sha256(bytes: Uint8Array | string): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function assertPlainObject(value: unknown): asserts value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error('VOICE_PREVIEW_MANIFEST_INVALID');
}

function assertSafeUpstreamId(value: string): void {
  if (!value || Buffer.byteLength(value) > 256 || /[\u0000-\u001f\u007f]/.test(value))
    throw new Error('VOICE_PREVIEW_UPSTREAM_ID_INVALID');
}

function assertSafeFileName(value: string): void {
  if (
    !value ||
    basename(value) !== value ||
    value === '.' ||
    value === '..' ||
    value.includes('\\') ||
    !value.toLowerCase().endsWith('.mp3')
  )
    throw new Error('VOICE_PREVIEW_FILE_INVALID');
}

async function readBoundedJson(
  path: string,
  limit: number,
): Promise<{ raw: Buffer; value: unknown }> {
  const info = await lstat(path);
  if (!info.isFile() || info.isSymbolicLink() || info.size < 2 || info.size > limit)
    throw new Error('VOICE_PREVIEW_MANIFEST_INVALID');
  const raw = await readFile(path);
  return { raw, value: JSON.parse(raw.toString('utf8')) as unknown };
}

function sourceEntries(value: unknown): { upstreamId: string; file: string }[] {
  assertPlainObject(value);
  const seenFiles = new Set<string>();
  const entries = Object.entries(value).map(([upstreamId, file]) => {
    assertSafeUpstreamId(upstreamId);
    if (typeof file !== 'string') throw new Error('VOICE_PREVIEW_MANIFEST_INVALID');
    assertSafeFileName(file);
    if (seenFiles.has(file)) throw new Error('VOICE_PREVIEW_FILE_DUPLICATE');
    seenFiles.add(file);
    return { upstreamId, file };
  });
  if (entries.length < 1 || entries.length > 5000)
    throw new Error('VOICE_PREVIEW_MANIFEST_INVALID');
  return entries.sort((left, right) => left.upstreamId.localeCompare(right.upstreamId, 'en'));
}

function stagedManifest(value: unknown): VoicePreviewManifest {
  assertPlainObject(value);
  if (
    Object.keys(value).some(
      (key) => !['version', 'sourceManifestSha256', 'entries'].includes(key),
    ) ||
    (value.version !== 1 && value.version !== 2) ||
    typeof value.sourceManifestSha256 !== 'string' ||
    !/^[a-f0-9]{64}$/.test(value.sourceManifestSha256) ||
    !Array.isArray(value.entries) ||
    value.entries.length < 1 ||
    value.entries.length > 5000
  )
    throw new Error('VOICE_PREVIEW_MANIFEST_INVALID');
  const upstreamIds = new Set<string>();
  const files = new Set<string>();
  const entries = value.entries.map((item) => {
    assertPlainObject(item);
    if (
      Object.keys(item).some(
        (key) =>
          !['upstreamId', 'file', 'sizeBytes', 'sha256', 'durationMs', 'shortReference'].includes(
            key,
          ),
      ) ||
      typeof item.upstreamId !== 'string' ||
      typeof item.file !== 'string' ||
      typeof item.sizeBytes !== 'number' ||
      !Number.isSafeInteger(item.sizeBytes) ||
      item.sizeBytes < 1 ||
      item.sizeBytes > PREVIEW_BYTES_LIMIT ||
      typeof item.sha256 !== 'string' ||
      !/^[a-f0-9]{64}$/.test(item.sha256) ||
      typeof item.durationMs !== 'number' ||
      !Number.isSafeInteger(item.durationMs) ||
      item.durationMs < 1 ||
      item.durationMs > PREVIEW_DURATION_LIMIT_MS
    )
      throw new Error('VOICE_PREVIEW_MANIFEST_INVALID');
    assertSafeUpstreamId(item.upstreamId);
    assertSafeFileName(item.file);
    if (upstreamIds.has(item.upstreamId) || files.has(item.file))
      throw new Error('VOICE_PREVIEW_MANIFEST_DUPLICATE');
    upstreamIds.add(item.upstreamId);
    files.add(item.file);
    const shortReference = item.shortReference;
    if (shortReference !== undefined) {
      assertPlainObject(shortReference);
      if (
        Object.keys(shortReference).length !== 3 ||
        typeof shortReference.sizeBytes !== 'number' ||
        !Number.isSafeInteger(shortReference.sizeBytes) ||
        shortReference.sizeBytes < 1 ||
        shortReference.sizeBytes > PREVIEW_BYTES_LIMIT ||
        typeof shortReference.sha256 !== 'string' ||
        !/^[a-f0-9]{64}$/.test(shortReference.sha256) ||
        typeof shortReference.durationMs !== 'number' ||
        !Number.isSafeInteger(shortReference.durationMs) ||
        shortReference.durationMs < minDurationMs ||
        shortReference.durationMs > maxDurationMs ||
        item.durationMs <= maxDurationMs
      )
        throw new Error('VOICE_PREVIEW_MANIFEST_INVALID');
    }
    return {
      upstreamId: item.upstreamId,
      file: item.file,
      sizeBytes: item.sizeBytes,
      sha256: item.sha256,
      durationMs: item.durationMs,
      ...(shortReference === undefined
        ? {}
        : { shortReference: shortReference as unknown as StagedRecording }),
    };
  });
  return { version: value.version, sourceManifestSha256: value.sourceManifestSha256, entries };
}

export async function inspectMp3(path: string): Promise<number> {
  const { format, codec, durationMs } = await inspectAudioFile(
    path,
    'output',
    AbortSignal.timeout(30_000),
  );
  if (format !== 'mp3' || codec !== 'mp3' || durationMs > PREVIEW_DURATION_LIMIT_MS)
    throw new Error('VOICE_PREVIEW_AUDIO_INVALID');
  return durationMs;
}

async function mapConcurrent<T, R>(
  values: T[],
  concurrency: number,
  action: (value: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(values.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(concurrency, values.length) }, async () => {
      for (;;) {
        const index = next++;
        if (index >= values.length) return;
        results[index] = await action(values[index]!);
      }
    }),
  );
  return results;
}

async function atomicWrite(path: string, bytes: Uint8Array): Promise<void> {
  const temporary = `${path}.${randomUUID()}.tmp`;
  await writeFile(temporary, bytes, { flag: 'wx', mode: 0o600 });
  await rename(temporary, path);
}

export async function stageVoicePreviews(options: {
  sourceManifest: string;
  sourceDirectory: string;
  stagingDirectory: string;
  inspect?: (path: string) => Promise<number>;
}): Promise<VoicePreviewManifest> {
  const source = await readBoundedJson(resolve(options.sourceManifest), SOURCE_MANIFEST_LIMIT);
  const entries = sourceEntries(source.value);
  const root = resolve(options.stagingDirectory);
  const filesDirectory = resolve(root, 'files');
  await mkdir(filesDirectory, { recursive: true, mode: 0o700 });
  const inspect = options.inspect ?? inspectMp3;
  const staged = await mapConcurrent(entries, 8, async (entry) => {
    const sourcePath = resolve(options.sourceDirectory, entry.file);
    const sourceInfo = await lstat(sourcePath);
    if (
      !sourceInfo.isFile() ||
      sourceInfo.isSymbolicLink() ||
      sourceInfo.size < 1 ||
      sourceInfo.size > PREVIEW_BYTES_LIMIT
    )
      throw new Error('VOICE_PREVIEW_SOURCE_INVALID');
    const bytes = await readFile(sourcePath);
    if (bytes.length !== sourceInfo.size) throw new Error('VOICE_PREVIEW_SOURCE_CHANGED');
    const targetPath = resolve(filesDirectory, entry.file);
    await atomicWrite(targetPath, bytes);
    const durationMs = await inspect(targetPath);
    const staged: StagedVoicePreview = {
      ...entry,
      sizeBytes: bytes.length,
      sha256: sha256(bytes),
      durationMs,
    };
    if (durationMs > maxDurationMs) {
      const references = resolve(root, 'references');
      await mkdir(references, { recursive: true, mode: 0o700 });
      const temporary = resolve(references, randomUUID() + '.mp3');
      try {
        const clipped = await makeVoiceReference(
          targetPath,
          temporary,
          durationMs,
          AbortSignal.timeout(30_000),
        );
        await rename(temporary, resolve(references, entry.file));
        staged.shortReference = {
          durationMs: clipped.durationMs,
          sizeBytes: clipped.size,
          sha256: clipped.sha256,
        };
      } finally {
        await rm(temporary, { force: true });
      }
    }
    return staged;
  });
  const expected = new Set(staged.map((entry) => entry.file));
  const unexpected = (await readdir(filesDirectory)).filter((file) => !expected.has(file));
  if (unexpected.length > 0) throw new Error('VOICE_PREVIEW_STAGING_EXTRA_FILE');
  const manifest: VoicePreviewManifest = {
    version: 2,
    sourceManifestSha256: sha256(source.raw),
    entries: staged,
  };
  await atomicWrite(
    resolve(root, 'manifest.json'),
    Buffer.from(JSON.stringify(manifest, null, 2) + '\n'),
  );
  return manifest;
}

export async function loadStagedVoicePreviews(
  stagingDirectory: string,
): Promise<VoicePreviewManifest> {
  const root = resolve(stagingDirectory);
  const { value } = await readBoundedJson(resolve(root, 'manifest.json'), STAGED_MANIFEST_LIMIT);
  const manifest = stagedManifest(value);
  await mapConcurrent(manifest.entries, 8, async (entry) => {
    const source = resolve(root, 'files', entry.file);
    await stagedBytes(source, entry);
    if (manifest.version === 1) {
      entry.durationMs = await inspectMp3(source);
      if (entry.durationMs > maxDurationMs && !entry.shortReference)
        throw new Error(
          'VOICE_PREVIEW_RESTAGE_REQUIRED: run --stage again with the original manifest and MP3 files',
        );
    }
    if (entry.shortReference)
      await stagedBytes(resolve(root, 'references', entry.file), entry.shortReference);
  });
  const expected = new Set(manifest.entries.map((entry) => entry.file));
  if ((await readdir(resolve(root, 'files'))).some((file) => !expected.has(file)))
    throw new Error('VOICE_PREVIEW_STAGING_EXTRA_FILE');
  return manifest;
}

async function stagedBytes(path: string, recording: StagedRecording) {
  const info = await lstat(path);
  if (!info.isFile() || info.isSymbolicLink() || info.size !== recording.sizeBytes)
    throw new Error('VOICE_PREVIEW_STAGING_CHANGED');
  const bytes = await readFile(path);
  if (sha256(bytes) !== recording.sha256) throw new Error('VOICE_PREVIEW_STAGING_CHANGED');
  return bytes;
}

function deterministicAssetId(providerId: string, digest: string): string {
  const bytes = createHash('sha256')
    .update(`mio:voice-preview:v1:${providerId}:${digest}`)
    .digest()
    .subarray(0, 16);
  bytes[6] = (bytes[6]! & 0x0f) | 0x40;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

async function previewTarget(
  pool: Pick<Pool, 'query'>,
  ownerId: string,
  modelId: string,
  whitelist: boolean,
) {
  const state = (
    await pool.query<ProviderState>(providerModelStateSQL, [ownerId, null, modelId, null])
  ).rows[0];
  if (!state) throw new Error('VOICE_PREVIEW_MODEL_UNAVAILABLE');
  const discovered = state.models.find((candidate) => candidate.raw_model_id === modelId);
  if (!discovered) throw new Error('VOICE_PREVIEW_MODEL_UNAVAILABLE');
  try {
    const { adaptation } = selectAudioModel(
      state,
      `onelink:model:${discovered.model_key}`,
      'tts',
      whitelist,
    );
    return {
      providerId: state.id,
      modelKey: discovered.model_key,
      credentialVersion: state.credential_version,
      catalogVersion: state.catalog_version!,
      adaptationVersion: adaptation.declarationVersion,
    };
  } catch {
    throw new Error('VOICE_PREVIEW_MODEL_UNAVAILABLE');
  }
}

export async function planVoicePreviewMigration(
  pool: Pick<Pool, 'query'>,
  options: { ownerId: string; modelId: string; stagingDirectory: string; whitelist?: boolean },
): Promise<VoicePreviewPlan> {
  if (!options.ownerId.trim() || !options.modelId.trim())
    throw new Error('VOICE_PREVIEW_TARGET_REQUIRED');
  const manifest = await loadStagedVoicePreviews(options.stagingDirectory);
  return planOwnerVoicePreviews(pool, options, manifest);
}

async function planOwnerVoicePreviews(
  pool: Pick<Pool, 'query'>,
  options: { ownerId: string; modelId: string; whitelist?: boolean },
  manifest: VoicePreviewManifest,
  shared?: ReadonlyMap<string, SystemVoiceRegistration>,
): Promise<VoicePreviewPlan> {
  const whitelist = Boolean(options.whitelist);
  const target = await previewTarget(pool, options.ownerId, options.modelId, whitelist);
  const rows = (
    await pool.query<VoiceRow>(
      `SELECT v.id AS voice_ref,v.upstream_id,v.preview_asset_id,v.video_reference_asset_id,
        v.video_reference_duration_ms,v.registration_model_key,v.present,v.clone_status,v.deleted_at
       FROM mio_provider_voices v
       WHERE v.provider_id=$1 AND v.source='system' AND v.upstream_id=ANY($2::text[])`,
      [target.providerId, manifest.entries.map((entry) => entry.upstreamId)],
    )
  ).rows;
  const byUpstream = new Map(rows.map((row) => [row.upstream_id, row]));
  const active = new Map(
    rows
      .filter(
        (v) =>
          v.present &&
          v.deleted_at === null &&
          v.clone_status === 'ready' &&
          (v.registration_model_key === null || v.registration_model_key === target.modelKey),
      )
      .map((row) => [row.upstream_id, row]),
  );
  const missing = manifest.entries.filter((entry) => !active.has(entry.upstreamId));
  if (!shared && missing.length > 0)
    throw new Error(`VOICE_PREVIEW_VOICE_UNAVAILABLE:${missing.length}`);
  const registrations = missing.flatMap(({ upstreamId, durationMs, sizeBytes }) => {
    const identity = shared?.get(upstreamId);
    return byUpstream.has(upstreamId) || !identity ? [] : [{ ...identity, durationMs, sizeBytes }];
  });
  const entries = manifest.entries.flatMap((entry) => {
    const voice = active.get(entry.upstreamId);
    if (!voice) return [];
    const assetId = voice.preview_asset_id ?? deterministicAssetId(target.providerId, entry.sha256);
    const reference = entry.shortReference
      ? { ...entry.shortReference, assetId: voiceReferenceAssetId(assetId) }
      : entry.durationMs >= minDurationMs && entry.durationMs <= maxDurationMs
        ? {
            sizeBytes: entry.sizeBytes,
            sha256: entry.sha256,
            durationMs: entry.durationMs,
            assetId,
          }
        : null;
    return {
      ...entry,
      voiceRef: voice.voice_ref,
      providerId: target.providerId,
      assetId,
      objectKey: previewObjectKey(assetId),
      alreadyBound: voice.preview_asset_id !== null,
      referenceAlreadyBound:
        reference !== null &&
        voice.video_reference_asset_id === reference.assetId &&
        voice.video_reference_duration_ms === reference.durationMs,
      reference,
    };
  });
  return {
    ownerId: options.ownerId,
    modelId: options.modelId,
    ...target,
    whitelist,
    entries,
    registrations,
    totalBytes: [...entries, ...registrations].reduce((total, entry) => total + entry.sizeBytes, 0),
  };
}

export async function planAllVoicePreviewMigrations(
  pool: Pick<Pool, 'query'>,
  options: { modelId: string; stagingDirectory: string; whitelist: boolean },
): Promise<VoicePreviewPlan[]> {
  const manifest = await loadStagedVoicePreviews(options.stagingDirectory);
  const { rows } = await pool.query<{ owner_id: string }>(
    `SELECT c.owner_id FROM mio_provider_configs c
     JOIN mio_provider_models m ON m.provider_id=c.id AND m.raw_model_id=$1 COLLATE "C"
     WHERE c.enabled AND c.credential_auth_state<>'rejected'
       AND m.membership_state='current' AND m.catalog_version=c.catalog_version
       AND m.credential_version=c.credential_version
       AND NOT EXISTS(SELECT 1 FROM mio_closed_accounts x WHERE x.user_id=c.owner_id)
     ORDER BY c.owner_id`,
    [options.modelId],
  );
  const verified = await pool.query<SystemVoiceRegistration>(
    `SELECT DISTINCT ON(v.upstream_id) v.upstream_id AS "upstreamId",v.name,v.id AS "sourceVoiceRef"
     FROM mio_provider_voices v JOIN mio_provider_models m ON m.model_key=v.registration_model_key
      AND m.provider_id=v.provider_id
     JOIN mio_provider_configs p ON p.id=v.provider_id
     WHERE m.raw_model_id=$1 COLLATE "C" AND v.source='system' AND v.present
      AND v.clone_status='ready' AND v.deleted_at IS NULL AND NULLIF(btrim(v.registration_evidence),'') IS NOT NULL
      AND v.upstream_id=ANY($2::text[])
      AND NOT EXISTS(SELECT 1 FROM mio_closed_accounts x WHERE x.user_id=p.owner_id)
     ORDER BY v.upstream_id,v.created_at,v.id`,
    [options.modelId, manifest.entries.map((entry) => entry.upstreamId)],
  );
  const shared = new Map(verified.rows.map((v) => [v.upstreamId, v]));
  const plans: VoicePreviewPlan[] = [];
  for (const { owner_id: ownerId } of rows) {
    let plan: VoicePreviewPlan;
    try {
      plan = await planOwnerVoicePreviews(pool, { ...options, ownerId }, manifest, shared);
    } catch (error) {
      if (error instanceof Error && error.message === 'VOICE_PREVIEW_MODEL_UNAVAILABLE') continue;
      throw error;
    }
    if (plan.entries.length || plan.registrations.length) plans.push(plan);
  }
  return plans;
}

function previewObjectKey(assetId: string) {
  return `mio/raw/${assetId}/${PREVIEW_ASSET_FILENAME}`;
}

function assertPreviewObject(
  head: Awaited<ReturnType<PreviewObjectStore['head']>>,
  entry: StagedRecording,
) {
  if (head.size !== entry.sizeBytes || head.sha256 !== entry.sha256 || !head.etag)
    throw new Error('VOICE_PREVIEW_OBJECT_CONFLICT');
}

function objectMissing(error: unknown): boolean {
  const value = error as { statusCode?: number; code?: string };
  return value.statusCode === 404 || value.code === 'NoSuchKey' || value.code === 'NotFound';
}

function assertPreviewAsset(asset: AssetRow, entry: PlannedVoicePreview, etag: string) {
  if (
    asset.state !== 'ready' ||
    asset.content_type !== 'audio/mpeg' ||
    asset.raw_key !== entry.objectKey ||
    asset.source_etag !== etag ||
    Number(asset.size_bytes) !== entry.sizeBytes
  )
    throw new Error('VOICE_PREVIEW_ASSET_CONFLICT');
}

async function plannedVoice(
  database: Pick<Pool, 'query'>,
  plan: VoicePreviewPlan,
  entry: PlannedVoicePreview,
  locking = false,
) {
  const voice = (
    await database.query<VoiceRow>(
      `SELECT v.id AS voice_ref,v.upstream_id,v.preview_asset_id,
        v.video_reference_asset_id,v.video_reference_duration_ms
       FROM mio_provider_voices v JOIN mio_provider_configs c ON c.id=v.provider_id
       WHERE c.owner_id=$1 AND v.provider_id=$2 AND v.id=$3 AND v.source='system'
        AND v.upstream_id=$4 AND v.present AND v.deleted_at IS NULL AND v.clone_status='ready'
        AND NOT EXISTS (SELECT 1 FROM mio_closed_accounts x WHERE x.user_id=c.owner_id)
        AND (v.registration_model_key IS NULL OR v.registration_model_key=$5)${locking ? ' FOR UPDATE OF v' : ''}`,
      [plan.ownerId, plan.providerId, entry.voiceRef, entry.upstreamId, plan.modelKey],
    )
  ).rows[0];
  if (!voice) throw new Error('VOICE_PREVIEW_VOICE_CHANGED');
  if (
    (entry.alreadyBound || voice.preview_asset_id !== null) &&
    voice.preview_asset_id !== entry.assetId
  )
    throw new Error('VOICE_PREVIEW_BINDING_CHANGED');
  if (
    entry.reference &&
    voice.video_reference_asset_id !== null &&
    (voice.video_reference_asset_id !== entry.reference.assetId ||
      voice.video_reference_duration_ms !== entry.reference.durationMs)
  )
    throw new Error('VOICE_PREVIEW_BINDING_CHANGED');
  return voice;
}

async function bindPreviewVoice(
  client: PoolClient,
  plan: VoicePreviewPlan,
  entry: PlannedVoicePreview,
): Promise<'bound' | 'existing'> {
  await client.query('BEGIN');
  try {
    await client.query(
      'SELECT id FROM mio_provider_configs WHERE id=$1 AND owner_id=$2 FOR SHARE',
      [plan.providerId, plan.ownerId],
    );
    const target = await previewTarget(client, plan.ownerId, plan.modelId, plan.whitelist);
    if (
      target.providerId !== plan.providerId ||
      target.modelKey !== plan.modelKey ||
      target.credentialVersion !== plan.credentialVersion ||
      target.catalogVersion !== plan.catalogVersion ||
      target.adaptationVersion !== plan.adaptationVersion
    )
      throw new Error('VOICE_PREVIEW_MODEL_CHANGED');
    const voice = await plannedVoice(client, plan, entry, true);
    if (voice.preview_asset_id && (!entry.reference || voice.video_reference_asset_id)) {
      await client.query('COMMIT');
      return 'existing';
    }
    const updated = await client.query(
      `UPDATE mio_provider_voices SET preview_asset_id=$2,
         video_reference_asset_id=COALESCE($3,video_reference_asset_id),
         video_reference_duration_ms=COALESCE($4,video_reference_duration_ms),updated_at=now()
       WHERE id=$1`,
      [
        entry.voiceRef,
        entry.assetId,
        entry.reference?.assetId ?? null,
        entry.reference?.durationMs ?? null,
      ],
    );
    if (updated.rowCount !== 1) throw new Error('VOICE_PREVIEW_VOICE_CHANGED');
    await enqueueAudioVoiceAssets(client.query.bind(client), entry.voiceRef);
    await client.query('COMMIT');
    return 'bound';
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  }
}

async function receiveRecording(
  objects: PreviewObjectStore,
  assets: AssetStore,
  ownerId: string,
  key: string,
  recording: StagedRecording,
  bytes: () => Promise<Uint8Array>,
  signal: AbortSignal,
) {
  let head: Awaited<ReturnType<PreviewObjectStore['head']>>;
  let uploaded = false;
  try {
    head = await objects.head(key);
  } catch (error) {
    if (!objectMissing(error)) throw error;
    const body = await bytes();
    await assets.rememberObject(ownerId, key);
    try {
      await objects.putAudio!(key, body, 'mp3', recording.sha256, signal);
      uploaded = true;
    } catch (conflict) {
      if ((conflict as { statusCode?: number })?.statusCode !== 409) throw conflict;
    }
    head = await objects.head(key);
  }
  assertPreviewObject(head, recording);
  return { etag: head.etag, uploaded };
}

export async function applyVoicePreviewMigration(
  providerPool: Pool,
  assetPool: Pool,
  objects: PreviewObjectStore,
  plan: VoicePreviewPlan,
  options: { stagingDirectory: string; concurrency?: number; signal?: AbortSignal },
): Promise<{
  bound: number;
  existing: number;
  uploaded: number;
  reconciled: number;
  failed: number;
}> {
  if (!objects.putAudio || !objects.ensureAudioPrivate)
    throw new Error('VOICE_PREVIEW_COS_WRITE_UNAVAILABLE');
  const concurrency = options.concurrency ?? 4;
  if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 8)
    throw new Error('VOICE_PREVIEW_CONCURRENCY_INVALID');
  const signal = options.signal ?? new AbortController().signal;
  const assets = new AssetStore(assetPool);
  const results = await mapConcurrent(plan.entries, concurrency, async (entry) => {
    let uploaded = 0;
    try {
      signal.throwIfAborted();
      if (
        entry.providerId !== plan.providerId ||
        entry.objectKey !== previewObjectKey(entry.assetId) ||
        (!entry.alreadyBound &&
          entry.assetId !== deterministicAssetId(plan.providerId, entry.sha256))
      )
        throw new Error('VOICE_PREVIEW_ASSET_CONFLICT');
      if (entry.alreadyBound) {
        await plannedVoice(providerPool, plan, entry);
        const asset = await assets.owned(entry.assetId, plan.ownerId);
        const head = await objects.head(entry.objectKey);
        assertPreviewObject(head, entry);
        assertPreviewAsset(asset, entry, head.etag);
        await objects.ensureAudioPrivate!(
          entry.objectKey,
          { sizeBytes: entry.sizeBytes, sha256: entry.sha256, etag: head.etag },
          signal,
        );
      } else {
        const { etag, uploaded: wrote } = await receiveRecording(
          objects,
          assets,
          plan.ownerId,
          entry.objectKey,
          entry,
          () => stagedBytes(resolve(options.stagingDirectory, 'files', entry.file), entry),
          signal,
        );
        uploaded += Number(wrote);
        if (!wrote) await plannedVoice(providerPool, plan, entry);
        try {
          await assets.publishAudio({
            assetId: entry.assetId,
            ownerId: plan.ownerId,
            filename: PREVIEW_ASSET_FILENAME,
            contentType: 'audio/mpeg',
            sizeBytes: entry.sizeBytes,
            key: entry.objectKey,
            etag,
            ...(entry.reference?.assetId === entry.assetId
              ? { assetKind: 'derived' as const, storageClass: 'internal' as const }
              : {}),
          });
        } catch (error) {
          if (!(error instanceof Error && 'code' in error && error.code === 'ASSET_SOURCE_CHANGED'))
            throw error;
          // Keep a ready import checkpoint or earlier preview with the same content identity.
          assertPreviewAsset(await assets.owned(entry.assetId, plan.ownerId), entry, etag);
        }
        if (!wrote)
          await objects.ensureAudioPrivate!(
            entry.objectKey,
            { sizeBytes: entry.sizeBytes, sha256: entry.sha256, etag },
            signal,
          );
      }
      if (entry.reference && entry.reference.assetId !== entry.assetId) {
        const reference = entry.reference;
        const { etag, uploaded: wrote } = await receiveRecording(
          objects,
          assets,
          plan.ownerId,
          audioVideoReferenceKey(reference.assetId),
          reference,
          () => stagedBytes(resolve(options.stagingDirectory, 'references', entry.file), reference),
          signal,
        );
        uploaded += Number(wrote);
        await publishVoiceReference(assets, plan.ownerId, { ...reference, etag });
        if (!wrote)
          await objects.ensureAudioPrivate!(
            audioVideoReferenceKey(reference.assetId),
            { sizeBytes: reference.sizeBytes, sha256: reference.sha256, etag },
            signal,
          );
      }
      const providerClient = await providerPool.connect();
      try {
        return { status: await bindPreviewVoice(providerClient, plan, entry), uploaded };
      } finally {
        providerClient.release();
      }
    } catch (error) {
      return { status: 'failed' as const, uploaded, error };
    }
  });
  const report = { bound: 0, existing: 0, uploaded: 0, reconciled: 0, failed: 0 };
  for (const result of results) {
    report.uploaded += result.uploaded;
    if (result.status === 'failed') report.failed++;
    else {
      report[result.status]++;
      if (result.uploaded === 0 && result.status === 'bound') report.reconciled++;
    }
  }
  return report;
}

export async function deliverVoiceImportHolders(
  providerPool: Pool,
  assetPool: Pool,
  voiceRefs: readonly string[],
  discardEvents: readonly string[] = [],
) {
  if (!voiceRefs.length && !discardEvents.length) return { delivered: 0, pending: 0 };
  const { rows: initial } = await providerPool.query<{ event_id: string; owner_id: string }>(
    `SELECT event_id,owner_id FROM (
      SELECT o.event_id,o.owner_id,o.event_seq FROM mio_audio_asset_outbox o
      JOIN mio_provider_voices v ON (o.payload->'holders'->0->>'holderId')=v.id::text
      JOIN mio_provider_configs p ON p.id=v.provider_id AND p.owner_id=o.owner_id
      WHERE v.id=ANY($1::uuid[]) AND o.delivered_at IS NULL AND o.payload->'history' IS NULL
       AND jsonb_array_length(o.payload->'holders')=1
       AND o.payload#>>'{holders,0,holderType}'='provider_voice'
       AND ((o.payload#>'{holders,0,assetIds}') ? v.video_reference_asset_id::text
         OR (v.deleted_at IS NOT NULL AND o.payload#>'{holders,0,assetIds}'='[]'::jsonb))
      UNION SELECT event_id,owner_id,event_seq FROM mio_audio_asset_outbox
       WHERE event_id=ANY($2::uuid[]) AND delivered_at IS NULL
    ) targets ORDER BY event_seq`,
    [voiceRefs, discardEvents],
  );
  if (!initial.length) return { delivered: 0, pending: 0 };
  const query = providerPool.query.bind(providerPool);
  const outbox = createAudioAssetOutbox(query, async (action) => {
    const client = await providerPool.connect();
    try {
      await client.query('BEGIN');
      const result = await action(client.query.bind(client));
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  });
  const assets = new AssetStore(assetPool);
  const receive = (id: string, event: Parameters<AssetStore['applyAudioAssetEvent']>[1]) =>
    assets.applyAudioAssetEvent(id, event);
  const byOwner = Map.groupBy(initial, ({ owner_id }) => owner_id);
  const cursors = new Map(Array.from(byOwner, ([owner]) => [owner, 0]));
  while (cursors.size) {
    const batch: { owner: string; position: number; eventId: string }[] = [];
    for (const [owner, position] of cursors) {
      batch.push({ owner, position, eventId: byOwner.get(owner)![position]!.event_id });
      if (batch.length === 20) break;
    }
    const identities = batch.map(({ eventId }) => eventId);
    await outbox.deliverVoiceImports(identities, receive);
    const { rows } = await providerPool.query<{ event_id: string }>(
      'SELECT event_id FROM mio_audio_asset_outbox WHERE event_id=ANY($1::uuid[]) AND delivered_at IS NOT NULL',
      [identities],
    );
    const settled = new Set(rows.map(({ event_id }) => event_id));
    for (const { owner, position, eventId } of batch) {
      if (settled.has(eventId) && position + 1 < byOwner.get(owner)!.length)
        cursors.set(owner, position + 1);
      else cursors.delete(owner);
    }
  }
  const {
    rows: [state],
  } = await providerPool.query<{ pending: number }>(
    'SELECT count(*)::integer AS pending FROM mio_audio_asset_outbox WHERE event_id=ANY($1::uuid[]) AND delivered_at IS NULL',
    [initial.map(({ event_id }) => event_id)],
  );
  return { delivered: initial.length - state!.pending, pending: state!.pending };
}

interface CloneReferenceTarget {
  id: string;
  owner_id: string;
  preview_asset_id: string | null;
}

export async function backfillClonedVoiceReferences(
  providerPool: Pool,
  assetPool: Pool,
  objects: PreviewObjectStore | undefined,
  ownerId?: string,
) {
  const { rows } = await providerPool.query<
    CloneReferenceTarget & { video_reference_asset_id: string | null }
  >(
    `SELECT v.id,p.owner_id,v.preview_asset_id,v.video_reference_asset_id FROM mio_provider_voices v
     JOIN mio_provider_configs p ON p.id=v.provider_id
     WHERE v.source='voice_cloning' AND v.present AND v.clone_status='ready' AND v.deleted_at IS NULL
      AND ($1::text IS NULL OR p.owner_id=$1)
      AND NOT EXISTS(SELECT 1 FROM mio_closed_accounts x WHERE x.user_id=p.owner_id)
     ORDER BY v.id`,
    [ownerId ?? null],
  );
  const targets = rows.filter((row) => !row.video_reference_asset_id);
  const report = {
    matched: rows.length,
    missing: targets.length,
    bound: 0,
    existing: 0,
    obsolete: 0,
    failed: 0,
    delivered: 0,
    pending: 0,
  };
  if (!objects) return report;
  if (!objects.putAudio || !objects.ensureAudioPrivate || !objects.readAudio)
    throw new Error('VOICE_PREVIEW_COS_WRITE_UNAVAILABLE');
  const assets = new AssetStore(assetPool);
  const discardEvents: string[] = [];
  for (const target of targets) {
    try {
      const completion = await backfillCloneReference(providerPool, assets, objects, target);
      report[completion.status]++;
      if (completion.eventId) discardEvents.push(completion.eventId);
    } catch {
      report.failed++;
    }
  }
  return {
    ...report,
    ...(await deliverVoiceImportHolders(
      providerPool,
      assetPool,
      rows.map(({ id }) => id),
      discardEvents,
    )),
  };
}

async function backfillCloneReference(
  providerPool: Pool,
  assets: AssetStore,
  objects: PreviewObjectStore,
  target: CloneReferenceTarget,
) {
  if (!target.preview_asset_id) throw new Error('VOICE_PREVIEW_SOURCE_INVALID');
  const preview = await assets.owned(target.preview_asset_id, target.owner_id);
  if (
    preview.state !== 'ready' ||
    !preview.raw_key ||
    !preview.source_etag ||
    !preview.content_type.startsWith('audio/')
  )
    throw new Error('VOICE_PREVIEW_SOURCE_INVALID');
  const signal = AbortSignal.timeout(120_000);
  const directory = await mkdtemp(resolve(tmpdir(), 'mio-clone-reference-'));
  try {
    const source = resolve(directory, 'audition');
    const bytes = await objects.readAudio!(
      preview.raw_key,
      preview.source_etag,
      Number(preview.size_bytes),
      signal,
    );
    if (bytes.length !== Number(preview.size_bytes))
      throw new Error('VOICE_PREVIEW_SOURCE_CHANGED');
    await writeFile(source, bytes, { mode: 0o600 });
    const media = await inspectAudioFile(source, 'output', signal);
    if (media.mimeType !== preview.content_type || media.durationMs < minDurationMs)
      throw new Error('VOICE_PREVIEW_SOURCE_INVALID');
    await objects.ensureAudioPrivate!(
      preview.raw_key,
      {
        sizeBytes: bytes.length,
        etag: preview.source_etag,
        sha256: sha256(bytes),
      },
      signal,
    );
    const reference =
      media.format === 'mp3' && media.codec === 'mp3' && media.durationMs <= maxDurationMs
        ? { assetId: preview.id, durationMs: media.durationMs }
        : await publishClippedClone(
            assets,
            objects,
            preview,
            source,
            resolve(directory, 'reference.mp3'),
            media.durationMs,
            signal,
          );
    return await bindClonedReference(providerPool, target, reference);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

async function publishClippedClone(
  assets: AssetStore,
  objects: PreviewObjectStore,
  preview: AssetRow,
  source: string,
  output: string,
  durationMs: number,
  signal: AbortSignal,
) {
  const clip = await makeVoiceReference(source, output, durationMs, signal);
  const assetId = voiceReferenceAssetId(preview.id);
  const recording = {
    assetId,
    sizeBytes: clip.size,
    sha256: clip.sha256,
    durationMs: clip.durationMs,
  };
  const { etag, uploaded } = await receiveRecording(
    objects,
    assets,
    preview.owner_id,
    audioVideoReferenceKey(assetId),
    recording,
    () => stagedBytes(output, recording),
    signal,
  );
  await publishVoiceReference(assets, preview.owner_id, { ...recording, etag });
  if (!uploaded)
    await objects.ensureAudioPrivate!(
      audioVideoReferenceKey(assetId),
      { sizeBytes: recording.sizeBytes, sha256: recording.sha256, etag },
      signal,
    );
  return recording;
}

async function bindClonedReference(
  pool: Pool,
  target: CloneReferenceTarget,
  reference: { assetId: string; durationMs: number },
) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const changed = await client.query(
      `UPDATE mio_provider_voices v SET video_reference_asset_id=$4,video_reference_duration_ms=$5,updated_at=now()
       FROM mio_provider_configs p WHERE p.id=v.provider_id AND v.id=$1 AND p.owner_id=$2
        AND v.preview_asset_id=$3 AND v.source='voice_cloning' AND v.present AND v.clone_status='ready'
        AND v.deleted_at IS NULL AND v.video_reference_asset_id IS NULL
        AND NOT EXISTS(SELECT 1 FROM mio_closed_accounts x WHERE x.user_id=p.owner_id)`,
      [
        target.id,
        target.owner_id,
        target.preview_asset_id,
        reference.assetId,
        reference.durationMs,
      ],
    );
    if (changed.rowCount) {
      await enqueueAudioVoiceAssets(client.query.bind(client), target.id);
      await client.query('COMMIT');
      return { status: 'bound' as const };
    }
    const matched = await client.query(
      `SELECT v.id FROM mio_provider_voices v JOIN mio_provider_configs p ON p.id=v.provider_id
       WHERE v.id=$1 AND p.owner_id=$2 AND v.preview_asset_id=$3 AND v.video_reference_asset_id=$4
        AND v.video_reference_duration_ms=$5 AND v.source='voice_cloning' AND v.present
        AND v.clone_status='ready' AND v.deleted_at IS NULL`,
      [
        target.id,
        target.owner_id,
        target.preview_asset_id,
        reference.assetId,
        reference.durationMs,
      ],
    );
    if (matched.rowCount) {
      await client.query('COMMIT');
      return { status: 'existing' as const };
    }
    let eventId: string | undefined;
    if (
      reference.assetId !== target.preview_asset_id &&
      !(await client.query('SELECT 1 FROM mio_closed_accounts WHERE user_id=$1', [target.owner_id]))
        .rowCount
    )
      eventId = await enqueueAudioAssetEvent(client.query.bind(client), {
        ownerId: target.owner_id,
        holders: [],
        discardVoiceReferenceAssetId: reference.assetId,
      });
    await client.query('COMMIT');
    return { status: 'obsolete' as const, eventId };
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}
