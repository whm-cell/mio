import { MEDIA_VERSION, parseMediaCommand, parseMediaManifest } from '@mio/compute-contracts';
import type { MediaInputSnapshot } from '@mio/compute-contracts';

export type MediaDependencyJob = {
  id: string;
  owner_id: string;
  attempt_id: string;
  command_id: string;
  attempt: number;
  operation: string;
  state: string;
  profile: string;
  inputs: unknown;
  parameters: unknown;
};
export type MediaDependencyFile = {
  asset_id: string;
  name: string;
  role: string;
  object_key: string;
  size_bytes: string;
  etag: string;
  sha256: string;
  content_type: string;
  ordinal: number;
};
export type MediaDependencyAsset = {
  id: string;
  owner_id: string;
  state: string;
  raw_key: string | null;
  size_bytes: string;
  source_etag: string | null;
  filename: string;
  content_type: string;
  asset_kind: string;
};
export function isMediaDependencyVideo(
  asset: MediaDependencyAsset | undefined,
  owner: string,
): asset is MediaDependencyAsset {
  return Boolean(
    asset &&
    asset.owner_id === owner &&
    asset.state === 'ready' &&
    asset.raw_key &&
    Number(asset.size_bytes) > 0 &&
    asset.content_type.toLowerCase().startsWith('video/'),
  );
}
export function readMediaDependencySource(job: MediaDependencyJob): MediaInputSnapshot | undefined {
  try {
    const command = parseMediaCommand({
      version: MEDIA_VERSION,
      type: 'media.request',
      messageId: job.command_id,
      jobId: job.id,
      attemptId: job.attempt_id,
      attempt: job.attempt,
      operation: job.operation,
      profile: job.profile,
      inputs: job.inputs,
      parameters: job.parameters,
    });
    if (command.operation === 'video.derivatives' && command.inputs.length === 1)
      return command.inputs[0];
  } catch {
    // Contract errors carry no source strings into diagnostics.
  }
}
export function matchesMediaDependencySource(
  asset: MediaDependencyAsset | undefined,
  owner: string,
  source: MediaInputSnapshot,
) {
  return (
    isMediaDependencyVideo(asset, owner) &&
    asset.raw_key === source.key &&
    Number(asset.size_bytes) === source.sizeBytes &&
    (source.key.startsWith('mio/raw/') || !asset.source_etag || asset.source_etag === source.etag)
  );
}
export function matchesMediaDependencyFile(
  asset: MediaDependencyAsset | undefined,
  owner: string,
  file: MediaDependencyFile,
) {
  return Boolean(
    asset &&
    asset.owner_id === owner &&
    asset.state === 'ready' &&
    asset.asset_kind === 'derived' &&
    asset.raw_key === file.object_key &&
    Number(asset.size_bytes) === Number(file.size_bytes) &&
    asset.source_etag === file.etag &&
    asset.filename === file.name &&
    asset.content_type === file.content_type,
  );
}
export function validateMediaDependencyFiles(
  job: MediaDependencyJob,
  files: MediaDependencyFile[],
  complete: boolean,
): boolean {
  try {
    parseMediaManifest({
      version: MEDIA_VERSION,
      jobId: job.id,
      attemptId: job.attempt_id,
      profile: job.profile,
      operation: job.operation,
      data: {},
      files: files.map((file) => ({
        name: file.name,
        role: file.role,
        key: file.object_key,
        sizeBytes: Number(file.size_bytes),
        etag: file.etag,
        sha256: file.sha256,
        contentType: file.content_type,
      })),
    });
    if (!complete) return true;
    // Metadata alone cannot verify playlist contents, but an incomplete inventory
    // must never pass as a successful video package. Both profiles require these.
    const inventory = new Map(files.map((file) => [file.name, file]));
    const required: [string, string, string][] = [
      ['preview.mp4', 'preview', 'video/mp4'],
      ['poster.jpg', 'poster', 'image/jpeg'],
      ['master.m3u8', 'hls', 'application/vnd.apple.mpegurl'],
    ];
    if (
      required.some(([name, role, type]) => {
        const file = inventory.get(name);
        return !file || file.role !== role || file.content_type !== type;
      })
    )
      return false;
    const profile = (job.parameters as { profile: string }).profile;
    const renditions = profile === 'ordinary' ? ['ordinary'] : ['720'];
    if (profile === 'canvas' && files.some((file) => /^(sub-480\.|seg-480-)/.test(file.name)))
      renditions.push('480');
    return renditions.every((rendition) => {
      const sub = inventory.get(`sub-${rendition}.m3u8`);
      if (sub?.role !== 'hls' || sub.content_type !== 'application/vnd.apple.mpegurl') return false;
      const pattern =
        rendition === 'ordinary'
          ? /^sub-ordinary(\d+)\.ts$/
          : new RegExp(`^seg-${rendition}-(\\d+)\\.ts$`);
      const segments = files.filter((file) => pattern.test(file.name));
      return (
        segments.length > 0 &&
        (profile !== 'canvas' || segments.length <= 120) &&
        segments.every((file) => file.role === 'segment' && file.content_type === 'video/mp2t') &&
        Array.from({ length: segments.length }, (_, index) =>
          rendition === 'ordinary'
            ? `sub-ordinary${index}.ts`
            : `seg-${rendition}-${String(index).padStart(3, '0')}.ts`,
        ).every((name) => inventory.has(name))
      );
    });
  } catch {
    return false;
  }
}
