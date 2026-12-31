import { randomUUID } from 'node:crypto';
import sharp from 'sharp';
import { sha256Bytes } from '@mio/foundation/hash';
import { describe, expect, it, vi } from 'vitest';
import { buildJianyingExport, putJianyingExport } from '../../src/drama/jianying-export.ts';
import type { JianyingAsset, JianyingDraft } from '../../src/drama/jianying-export.ts';
import { openZip } from '../../src/drama/imports/zip.ts';
import { jianyingZipLayout, writeJianyingZip } from '../../src/drama/jianying-export-zip.ts';

const signal = new AbortController().signal;
const identity = { id: randomUUID(), createdAt: new Date('2026-11-30T00:00:00Z') };
const video = Buffer.from('private video original');
const voice = Buffer.from('private speech original');
const videoAsset: JianyingAsset = {
  assetId: randomUUID(),
  key: 'private-video-key',
  contentType: 'video/mp4',
  sizeBytes: video.length,
  width: 1920,
  height: 1080,
  durationSeconds: 5,
  hasAudio: true,
  etag: 'etag:private-video-key',
  sourceRanges: { video: { start: 0, end: 5 }, audio: { start: 0, end: 5 } },
};
const voiceAsset: JianyingAsset = {
  assetId: randomUUID(),
  key: 'private-speech-key',
  contentType: 'audio/mpeg',
  sizeBytes: voice.length,
  width: null,
  height: null,
  durationSeconds: 4,
  hasAudio: true,
  etag: 'etag:private-speech-key',
  sourceRanges: { video: null, audio: { start: 0, end: 4 } },
};
const videoItem = {
  kind: 'video',
  track: 0,
  assetId: videoAsset.assetId,
  startSeconds: 0,
  durationSeconds: 1,
} as const;
const videoDraft: JianyingDraft = {
  name: '第一集',
  resolution: '720p',
  aspectRatio: '9:16',
  items: [videoItem],
  tracks: [{ kind: 'video', index: 0 }],
};

function storage(...additional: [string, Buffer][]) {
  const originals = new Map([[videoAsset.key, video], [voiceAsset.key, voice], ...additional]);
  return {
    head: vi.fn(async (key: string) => ({ size: originals.get(key)!.length, etag: 'etag:' + key })),
    readMedia: vi.fn(async (key: string) => originals.get(key)!),
  };
}

describe('Jianying draft archive', () => {
  it('packages one copy of each private original and preserves timeline references', async () => {
    const objects = storage();
    const draft: JianyingDraft = {
      ...videoDraft,
      name: '../第一集:剪辑',
      items: [
        {
          ...videoItem,
          durationSeconds: 1.125,
          speed: 2,
          muted: true,
          transform: {
            fit: 'manual',
            x: 36,
            y: 64,
            width: 720,
            height: 640,
            scale: 1,
            rotation: 5,
          },
        },
        {
          kind: 'audio',
          track: 0,
          assetId: videoAsset.assetId,
          startSeconds: 0,
          durationSeconds: 1.125,
          speed: 2,
          sourceStartSeconds: 0,
        },
        {
          kind: 'audio',
          track: 1,
          assetId: voiceAsset.assetId,
          startSeconds: 1.25,
          durationSeconds: 0.5,
          speed: 0.5,
          sourceStartSeconds: 0.25,
          volume: 0,
        },
        {
          kind: 'subtitle',
          track: 0,
          startSeconds: 0.125,
          durationSeconds: 0.75,
          text: '对白',
          style: {
            color: '#12345680',
            fontSize: 48,
            alignment: 'top',
            margin: 40,
            outline: 2,
            background: '#00000080',
          },
        },
      ],
      tracks: [
        { kind: 'video', index: 0 },
        { kind: 'audio', index: 0, volume: 0.75 },
        { kind: 'audio', index: 1 },
        { kind: 'subtitle', index: 0 },
      ],
    };
    const file = await buildJianyingExport(
      draft,
      [videoAsset, voiceAsset],
      objects,
      signal,
      identity,
    );
    expect(file.filename).toBe('_第一集_剪辑.zip');
    const root = file.filename.slice(0, -4);
    const zip = openZip(file.bytes);
    const videoPath = `Resources/${videoAsset.assetId}.mp4`;
    const voicePath = `Resources/${voiceAsset.assetId}.mp3`;
    expect(zip.read(`${root}/${videoPath}`)).toEqual(video);
    expect(zip.read(`${root}/${voicePath}`)).toEqual(voice);
    expect(file.bytes.readUInt16LE(file.bytes.length - 12)).toBe(4);
    expect(objects.head.mock.calls).toEqual([
      [videoAsset.key, signal],
      [voiceAsset.key, signal],
    ]);
    expect(objects.readMedia.mock.calls).toEqual([
      [videoAsset.key, 'etag:' + videoAsset.key, video.length, signal],
      [voiceAsset.key, 'etag:' + voiceAsset.key, voice.length, signal],
    ]);

    const serialized = zip.read(`${root}/draft_content.json`).toString('utf8');
    const content = JSON.parse(serialized);
    const meta = JSON.parse(zip.read(`${root}/draft_meta_info.json`).toString('utf8'));
    expect(serialized).not.toContain(videoAsset.key);
    expect(serialized).not.toContain(voiceAsset.key);
    expect(content).toMatchObject({
      version: 360000,
      new_version: '114.0.0',
      fps: 30,
      duration: 1_750_000,
      canvas_config: { width: 720, height: 1280, ratio: '9:16' },
    });
    const [picture] = content.materials.videos;
    const [originalSound, speech] = content.materials.audios;
    expect(picture).toMatchObject({
      path: videoPath,
      width: 1920,
      height: 1080,
      duration: 5_000_000,
    });
    expect(originalSound).toMatchObject({
      type: 'video_original_sound',
      path: videoPath,
      local_material_id: picture.local_material_id,
    });
    expect(speech).toMatchObject({ path: voicePath, type: 'extract_music' });
    expect(meta).toMatchObject({
      draft_id: content.id,
      draft_name: root,
      tm_duration: 1_750_000,
      draft_timeline_materials_size: video.length + voice.length,
    });
    expect(meta.draft_materials[0].value).toMatchObject([
      { id: picture.local_material_id, file_Path: videoPath, metetype: 'video' },
      { id: speech.local_material_id, file_Path: voicePath, metetype: 'music' },
    ]);

    const [videoTrack, detachedTrack, voiceTrack, textTrack] = content.tracks;
    expect([videoTrack.type, detachedTrack.type, voiceTrack.type, textTrack.type]).toEqual([
      'video',
      'audio',
      'audio',
      'text',
    ]);
    expect(videoTrack.segments[0]).toMatchObject({
      material_id: picture.id,
      speed: 2,
      volume: 0,
      source_timerange: { start: 0, duration: 2_250_000 },
      target_timerange: { start: 0, duration: 1_125_000 },
      clip: { transform: { x: 0.1, y: -0.1 }, rotation: 5 },
    });
    expect(detachedTrack.segments[0]).toMatchObject({
      material_id: originalSound.id,
      volume: 0.75,
      source_timerange: { start: 0, duration: 2_250_000 },
    });
    expect(voiceTrack.segments[0]).toMatchObject({
      material_id: speech.id,
      volume: 0,
      speed: 0.5,
      source_timerange: { start: 250_000, duration: 250_000 },
      target_timerange: { start: 1_250_000, duration: 500_000 },
    });
    const [text] = content.materials.texts;
    expect(text).toMatchObject({
      text_color: '#123456',
      background_color: '#000000',
      base_content: '对白',
    });
    expect(JSON.parse(text.content)).toMatchObject({ text: '对白' });
    expect(textTrack.segments[0]).toMatchObject({
      material_id: text.id,
      target_timerange: { start: 125_000, duration: 750_000 },
    });
    expect(textTrack.segments[0].clip.transform.y).toBeGreaterThan(0);
    const materialIds = new Set<string>(
      Object.values(content.materials)
        .flat()
        .map((material) => (material as { id: string }).id),
    );
    for (const track of content.tracks) {
      for (const segment of track.segments) {
        expect(materialIds.has(segment.material_id)).toBe(true);
        for (const ref of segment.extra_material_refs) expect(materialIds.has(ref)).toBe(true);
      }
    }
  });

  it('keeps the native timeline readable when Jianying rebuilds its index from the content ID', async () => {
    const file = await buildJianyingExport(
      videoDraft,
      [videoAsset],
      storage(),
      signal,
      identity,
      'jypack',
    );
    const zip = openZip(openZip(file.bytes).read('第一集_剪映工程包/第一集.jypack'));
    const content = zip.read('draft_content.json');
    const { id } = JSON.parse(content.toString()) as { id: string };
    expect(id).toBe(identity.id);
    expect(JSON.parse(zip.read('Timelines/project.json').toString())).toMatchObject({
      main_timeline_id: id,
      timelines: [{ id }],
    });
    expect(zip.read(`Timelines/${id}/draft_info.json`)).toEqual(content);
    expect(zip.read(`Timelines/${id}/draft_content.json`)).toEqual(content);
    expect(JSON.parse(zip.read('draft_meta_info.json').toString())).toMatchObject({
      draft_timeline_materials_size_: video.length,
    });
    const retry = await buildJianyingExport(
      videoDraft,
      [videoAsset],
      storage(),
      signal,
      identity,
      'jypack',
    );
    expect(retry.sha256).toBe(file.sha256);
  });

  it('bounds unique media bytes and expanded JSON before reading any original', async () => {
    const objects = storage();
    const oversize = { ...videoAsset, sizeBytes: 128 * 1024 ** 2 };
    await expect(
      buildJianyingExport(videoDraft, [oversize], objects, signal, identity),
    ).rejects.toMatchObject({ status: 413, code: 'JIANYING_EXPORT_TOO_LARGE' });
    await expect(
      buildJianyingExport(videoDraft, [oversize], objects, signal, identity, 'jypack'),
    ).rejects.toMatchObject({ status: 413, code: 'JIANYING_EXPORT_TOO_LARGE' });
    const items = Array.from({ length: 180 }, (_, index) => ({
      kind: 'subtitle' as const,
      track: 0,
      startSeconds: index,
      durationSeconds: 0.5,
      text: '界'.repeat(2048),
    }));
    await expect(
      buildJianyingExport(
        {
          ...videoDraft,
          items: [videoItem, ...items],
          tracks: [...videoDraft.tracks, { kind: 'subtitle', index: 0 }],
        },
        [videoAsset],
        objects,
        signal,
        identity,
      ),
    ).rejects.toMatchObject({
      status: 413,
      code: 'JIANYING_EXPORT_TOO_LARGE',
    });
    expect(objects.head).not.toHaveBeenCalled();
    expect(objects.readMedia).not.toHaveBeenCalled();
  });

  it('uses EXIF display dimensions from one read of the uploaded image for auto and transforms', async () => {
    const original = await sharp({
      create: { width: 640, height: 360, channels: 3, background: '#ff0000' },
    })
      .withMetadata({ orientation: 6 })
      .jpeg()
      .toBuffer();
    const image: JianyingAsset = {
      assetId: randomUUID(),
      key: 'original-image',
      contentType: 'image/jpeg',
      sizeBytes: original.length,
      width: null,
      height: null,
      durationSeconds: null,
    };
    const imageItem = { ...videoItem, kind: 'image' as const, assetId: image.assetId };
    const draft: JianyingDraft = {
      ...videoDraft,
      aspectRatio: 'auto',
      items: [imageItem],
    };
    const objects = storage([image.key, original]);
    const automatic = await buildJianyingExport(draft, [image], objects, signal, identity);
    const root = automatic.filename.slice(0, -4);
    const zip = openZip(automatic.bytes);
    const path = `Resources/${image.assetId}.jpg`;
    expect(zip.read(`${root}/${path}`)).toEqual(original);
    const content = JSON.parse(zip.read(`${root}/draft_content.json`).toString('utf8'));
    const meta = JSON.parse(zip.read(`${root}/draft_meta_info.json`).toString('utf8'));
    expect(content.canvas_config).toMatchObject({ width: 720, height: 1280, ratio: 'original' });
    expect(content.materials.videos).toMatchObject([
      { path, width: 360, height: 640, has_audio: false, duration: 10_800_000_000 },
    ]);
    expect(meta.draft_materials[0].value).toMatchObject([
      { file_Path: path, width: 360, height: 640 },
    ]);
    expect(objects.readMedia).toHaveBeenCalledTimes(1);

    const base = { x: 0, y: 0, scale: 1, rotation: 0 };
    const transformed = await buildJianyingExport(
      {
        ...draft,
        aspectRatio: '16:9',
        items: [
          { ...imageItem, transform: { ...base, fit: 'cover' } },
          {
            ...imageItem,
            startSeconds: 1,
            transform: { ...base, fit: 'manual', width: 810, height: 360 },
          },
        ],
      },
      [image],
      objects,
      signal,
      identity,
    );
    const transformedContent = JSON.parse(
      openZip(transformed.bytes).read(`${root}/draft_content.json`).toString('utf8'),
    );
    const [cover, manual] = transformedContent.tracks[0].segments;
    expect(cover.clip.scale).toEqual({ x: 1280 / 405, y: 1280 / 405 });
    expect(manual).toMatchObject({
      clip: { scale: { x: 2, y: 0.5 } },
      uniform_scale: { on: false },
    });
    expect(objects.readMedia).toHaveBeenCalledTimes(2);

    const oversized = { ...image, sizeBytes: 128 * 1024 ** 2 };
    await expect(
      buildJianyingExport(draft, [oversized], objects, signal, identity),
    ).rejects.toMatchObject({ status: 413, code: 'JIANYING_EXPORT_TOO_LARGE' });
    expect(objects.head).toHaveBeenCalledTimes(2);
  });

  it.each(['directory', 'jypack'] as const)(
    'preserves covered video tails, edits, detached sound and subtitles in %s',
    async (format) => {
      const asset = {
        ...videoAsset,
        durationSeconds: 6.08,
        sourceRanges: { video: { start: 0, end: 6.041667 }, audio: { start: 0, end: 6.08 } },
      };
      const draft: JianyingDraft = {
        ...videoDraft,
        tracks: [...videoDraft.tracks, { kind: 'audio', index: 0 }, { kind: 'subtitle', index: 0 }],
        items: [
          { ...videoItem, durationSeconds: 6.08, muted: true },
          {
            ...videoItem,
            startSeconds: 6.08,
            sourceStartSeconds: 5,
            durationSeconds: 0.54,
            speed: 2,
          },
          {
            ...videoItem,
            startSeconds: 6.62,
            sourceStartSeconds: 6,
            durationSeconds: 0.16,
            speed: 0.5,
          },
          { ...videoItem, kind: 'audio', durationSeconds: 6.08 },
          { kind: 'subtitle', track: 0, startSeconds: 6, durationSeconds: 0.78, text: '尾部' },
        ],
      };
      const objects = storage();
      const file = await buildJianyingExport(draft, [asset], objects, signal, identity, format);
      const outer = openZip(file.bytes);
      const native = format === 'jypack';
      const zip = native ? openZip(outer.read('第一集_剪映工程包/第一集.jypack')) : outer;
      const prefix = native ? '' : '第一集/';
      const bytes = zip.read(prefix + 'draft_content.json');
      if (native) expect(zip.read('draft_info.json')).toEqual(bytes);
      const entry = `${native ? 'materials' : 'Resources'}/${asset.assetId}.mp4`;
      expect(zip.read(prefix + entry)).toEqual(video);
      const path = native
        ? `##_draftpath_placeholder_0E685133-18CE-45ED-8CB8-2904A212EC80_##/${entry}`
        : entry;
      const meta = JSON.parse(zip.read(prefix + 'draft_meta_info.json').toString());
      expect(meta.draft_materials[0].value).toMatchObject([{ file_Path: path }]);
      expect(objects.readMedia).toHaveBeenCalledTimes(1);
      const full = { start: 0, duration: 6_080_000 };
      expect(JSON.parse(bytes.toString())).toMatchObject({
        duration: 6_780_000,
        materials: {
          videos: [{ duration: 6_080_000, path }],
          audios: [{ type: 'video_original_sound', duration: 6_080_000, path }],
        },
        tracks: [
          {
            type: 'video',
            segments: [
              { source_timerange: full, target_timerange: full, speed: 1, volume: 0 },
              {
                source_timerange: { start: 5_000_000, duration: 1_080_000 },
                target_timerange: { start: 6_080_000, duration: 540_000 },
                speed: 2,
              },
              {
                source_timerange: { start: 6_000_000, duration: 80_000 },
                target_timerange: { start: 6_620_000, duration: 160_000 },
                speed: 0.5,
              },
            ],
          },
          {
            type: 'audio',
            segments: [{ source_timerange: full, target_timerange: full, volume: 1 }],
          },
          {
            type: 'text',
            segments: [{ target_timerange: { start: 6_000_000, duration: 780_000 } }],
          },
        ],
      });
    },
  );

  it.each([
    { videoEnd: 6, audioEnd: null, total: 6.08, start: 0 },
    { videoEnd: 5.92, audioEnd: 6.08, total: 6.08, start: 0 },
    { videoEnd: 6, audioEnd: 6.07, total: 6.08, start: 0 },
    { videoEnd: 6, audioEnd: 6.08, total: 6.07, start: 0 },
    { videoEnd: 6, audioEnd: 6.08, total: 6.08, start: 6 },
  ])(
    'rejects an invalid tail from $start to 6.08 (video $videoEnd, audio $audioEnd, container $total)',
    async ({ videoEnd, audioEnd, total, start }) => {
      const asset = {
        ...videoAsset,
        durationSeconds: total,
        hasAudio: audioEnd !== null,
        sourceRanges: {
          video: { start: 0, end: videoEnd },
          audio: audioEnd === null ? null : { start: 0, end: audioEnd },
        },
      };
      const objects = storage();
      const item = { ...videoItem, sourceStartSeconds: start, durationSeconds: 6.08 - start };
      await expect(
        buildJianyingExport({ ...videoDraft, items: [item] }, [asset], objects, signal, identity),
      ).rejects.toMatchObject({ status: 409, code: 'JIANYING_SOURCE_WINDOW_INVALID' });
      expect(objects.readMedia).not.toHaveBeenCalled();
    },
  );

  it('keeps a silent four-second source inside a longer timeline and rejects explicit overrun', async () => {
    const silent = {
      ...videoAsset,
      width: 360,
      height: 640,
      durationSeconds: 4,
      hasAudio: false,
      sourceRanges: { video: { start: 0, end: 4 }, audio: null },
      rotation: 90,
      sampleAspectRatio: '4:3',
      etag: 'etag:' + videoAsset.key,
    };
    const draft: JianyingDraft = {
      ...videoDraft,
      aspectRatio: 'auto',
      tracks: [...videoDraft.tracks, { kind: 'subtitle', index: 0 }],
      items: [
        { ...videoItem, durationSeconds: 4 },
        { kind: 'subtitle', track: 0, startSeconds: 0, durationSeconds: 15, text: '字幕' },
      ],
    };
    const objects = storage();
    const file = await buildJianyingExport(draft, [silent], objects, signal, identity);
    const content = JSON.parse(
      openZip(file.bytes).read('第一集/draft_content.json').toString('utf8'),
    );
    expect(content).toMatchObject({
      duration: 15_000_000,
      canvas_config: { width: 720, height: 1280 },
      materials: { videos: [{ width: 360, height: 640, duration: 4_000_000, has_audio: false }] },
    });
    expect(content.tracks[0].segments[0]).toMatchObject({
      source_timerange: { start: 0, duration: 4_000_000 },
    });
    await expect(
      buildJianyingExport(
        {
          ...videoDraft,
          items: [{ ...videoItem, durationSeconds: 1.5, sourceStartSeconds: 2, speed: 2 }],
        },
        [silent],
        objects,
        signal,
        identity,
      ),
    ).rejects.toMatchObject({
      status: 409,
      code: 'JIANYING_SOURCE_WINDOW_INVALID',
    });
    await expect(
      buildJianyingExport(
        {
          ...videoDraft,
          tracks: [{ kind: 'audio', index: 0 }],
          items: [{ ...videoItem, kind: 'audio' }],
        },
        [silent],
        objects,
        signal,
        identity,
      ),
    ).rejects.toMatchObject({
      status: 409,
      code: 'JIANYING_ASSET_UNAVAILABLE',
    });
    expect(objects.head).toHaveBeenCalledTimes(1);
  });

  it('does not pack an original whose ETag changed after its trusted media probe', async () => {
    const objects = storage();
    await expect(
      buildJianyingExport(
        videoDraft,
        [{ ...videoAsset, etag: 'prior-original' }],
        objects,
        signal,
        identity,
      ),
    ).rejects.toMatchObject({ status: 409, code: 'JIANYING_ASSET_UNAVAILABLE' });
    expect(objects.readMedia).not.toHaveBeenCalled();
  });

  it('uses the selected stream window, even when the same original is present on both tracks', async () => {
    const shortAudio: JianyingAsset = {
      ...videoAsset,
      durationSeconds: 4,
      sourceRanges: { video: { start: 0, end: 4 }, audio: { start: 0.5, end: 2.5 } },
    };
    const audio = { ...videoItem, kind: 'audio' as const };
    const withAudio = (item: JianyingDraft['items'][number]): JianyingDraft => ({
      ...videoDraft,
      tracks: [...videoDraft.tracks, { kind: 'audio', index: 0 }],
      items: [{ ...videoItem, durationSeconds: 4, muted: true }, item],
    });
    const objects = storage();
    for (const item of [
      { ...audio, durationSeconds: 4 },
      { ...audio, sourceStartSeconds: 0.25, durationSeconds: 0.125, speed: 2 },
      { ...audio, sourceStartSeconds: 0.25, durationSeconds: 1.125002, speed: 2 },
    ]) {
      await expect(
        buildJianyingExport(withAudio(item), [shortAudio], objects, signal, identity),
      ).rejects.toMatchObject({ status: 409, code: 'JIANYING_SOURCE_WINDOW_INVALID' });
    }
    await expect(
      buildJianyingExport(
        withAudio(audio),
        [{ ...shortAudio, sourceRanges: undefined }],
        objects,
        signal,
        identity,
      ),
    ).rejects.toMatchObject({ status: 409, code: 'JIANYING_ASSET_UNAVAILABLE' });
    expect(objects.head).not.toHaveBeenCalled();

    const fitted = withAudio({
      ...audio,
      sourceStartSeconds: 0.25,
      durationSeconds: 1.1250005,
      speed: 2,
    });
    const file = await buildJianyingExport(fitted, [shortAudio], objects, signal, identity);
    const content = JSON.parse(
      openZip(file.bytes).read('第一集/draft_content.json').toString('utf8'),
    );
    expect(content.materials.audios).toMatchObject([
      { type: 'video_original_sound', duration: 2_500_000 },
    ]);
    expect(content.tracks[1].segments[0]).toMatchObject({
      speed: 2,
      source_timerange: { start: 250_000, duration: 2_250_001 },
    });
    expect(objects.readMedia).toHaveBeenCalledTimes(1);
  });

  it('accepts the exact ZIP budget and refuses to read at one byte over it', async () => {
    const bytes = Buffer.from('media');
    const read = vi.fn(() => bytes);
    const path = '第一集/Resources/file.mp4';
    const file = { path, sizeBytes: bytes.length, read };
    const exact = 30 + 46 + 22 + Buffer.byteLength(path) * 2 + bytes.length;
    await expect(writeJianyingZip([file], exact)).resolves.toHaveLength(exact);
    await expect(writeJianyingZip([file], exact - 1)).rejects.toMatchObject({ status: 413 });
    expect(read).toHaveBeenCalledTimes(1);
  });

  it('reports empty and stale original assets without partial exports', async () => {
    const objects = storage();
    await expect(
      buildJianyingExport({ ...videoDraft, items: [] }, [], objects, signal, identity),
    ).rejects.toMatchObject({ status: 409, code: 'JIANYING_MEDIA_REQUIRED' });
    await expect(
      buildJianyingExport(videoDraft, [], objects, signal, identity),
    ).rejects.toMatchObject({
      status: 409,
      code: 'JIANYING_ASSET_UNAVAILABLE',
    });
    expect(objects.head).not.toHaveBeenCalled();
    objects.readMedia.mockRejectedValueOnce({ statusCode: 412, message: 'private origin address' });
    await expect(
      buildJianyingExport(videoDraft, [videoAsset], objects, signal, identity),
    ).rejects.toMatchObject({ status: 409, message: 'JIANYING_ASSET_UNAVAILABLE' });
  });

  it.each(['directory', 'jypack'] as const)(
    'rebuilds byte-identical %s content from the saved identity',
    async (format) => {
      const draft: JianyingDraft = {
        ...videoDraft,
        tracks: [...videoDraft.tracks, { kind: 'subtitle', index: 0 }],
        items: [
          ...videoDraft.items,
          {
            kind: 'subtitle',
            track: 0,
            startSeconds: 0,
            durationSeconds: 1,
            text: '保存的字幕位置',
            style: { positionX: 25, positionY: 75, textAlign: 'left' },
          },
        ],
      };
      const build = () =>
        buildJianyingExport(draft, [videoAsset], storage(), signal, identity, format);
      const first = await build();
      const next = await build();
      expect(next.bytes).toEqual(first.bytes);
      const archive = openZip(next.bytes);
      const content =
        format === 'jypack'
          ? openZip(archive.read('第一集_剪映工程包/第一集.jypack')).read('draft_content.json')
          : archive.read('第一集/draft_content.json');
      expect(JSON.parse(content.toString('utf8'))).toMatchObject({
        id: identity.id,
        create_time: identity.createdAt.getTime() * 1000,
        materials: { texts: [{ alignment: 0 }] },
        tracks: [
          { type: 'video' },
          { type: 'text', segments: [{ clip: { transform: { x: -0.5, y: -0.5 } } }] },
        ],
      });
    },
  );

  it('counts an embedded native ZIP and its outer headers against the same byte budget', async () => {
    const source = Buffer.from('one asset');
    const read = vi.fn(() => source);
    const inner = [{ path: 'materials/source.mp4', sizeBytes: source.length, read }];
    const files = [
      { path: 'first.jypack', sizeBytes: jianyingZipLayout(inner, 1024).total, entries: inner },
    ];
    const exact = jianyingZipLayout(files, 1024).total;
    await expect(writeJianyingZip(files, exact - 1)).rejects.toMatchObject({ status: 413 });
    expect(read).not.toHaveBeenCalled();
    const bytes = await writeJianyingZip(files, exact);
    expect(bytes).toHaveLength(exact);
    expect(openZip(openZip(bytes).read('first.jypack')).read('materials/source.mp4')).toEqual(
      source,
    );
    expect(read).toHaveBeenCalledOnce();
  });

  it('passes the exact ZIP bytes and SHA-256 to the private archive writer', async () => {
    const archive = await buildJianyingExport(
      videoDraft,
      [videoAsset],
      storage(),
      signal,
      identity,
    );
    const assetId = randomUUID();
    const key = `mio/raw/${assetId}/${assetId}`;
    const putArchive = vi.fn(async (key: string, bytes: Uint8Array, sha256: string) => ({
      key,
      sizeBytes: bytes.length,
      sha256,
      contentType: 'application/zip',
      etag: 'stored',
    }));
    await expect(putJianyingExport({ putArchive }, assetId, archive, signal)).resolves.toEqual({
      key,
      filename: '第一集.zip',
      sizeBytes: archive.bytes.length,
      etag: 'stored',
      contentType: 'application/zip',
    });
    expect(putArchive).toHaveBeenCalledWith(key, archive.bytes, sha256Bytes(archive.bytes), signal);
  });
});

it('packages a JPEG with a harmless EXIF warning using its display geometry and original bytes', async () => {
  const original = await sharp({
    create: { width: 16, height: 9, channels: 3, background: '#5a93c8' },
  })
    .withMetadata({ orientation: 6 })
    .jpeg()
    .toBuffer();
  const exif = original.indexOf(Buffer.from('Exif\0\0'));
  expect(exif).toBeGreaterThan(0);
  const tiff = exif + 6;
  const ifd = tiff + original.readUInt32LE(tiff + 4);
  const entry = Array.from(
    { length: original.readUInt16LE(ifd) },
    (_, index) => ifd + 2 + index * 12,
  ).find((offset) => original.readUInt16LE(offset) === 0x0128)!;
  expect(original.readUInt16LE(entry + 8)).toBe(2);
  original.writeUInt16LE(4, entry + 8);

  const warnings: string[] = [];
  const metadata = await sharp(original)
    .on('warning', (warning: string) => warnings.push(warning))
    .metadata();
  expect(warnings).toContain('unknown EXIF resolution unit');
  expect(metadata).toMatchObject({ width: 16, height: 9, autoOrient: { width: 9, height: 16 } });

  const image: JianyingAsset = {
    assetId: randomUUID(),
    key: 'warning-jpeg',
    contentType: 'image/jpeg',
    sizeBytes: original.length,
    width: null,
    height: null,
    durationSeconds: null,
  };
  const archive = await buildJianyingExport(
    {
      ...videoDraft,
      aspectRatio: 'auto',
      items: [{ ...videoItem, kind: 'image', assetId: image.assetId }],
    },
    [image],
    storage([image.key, original]),
    signal,
    identity,
  );
  const root = archive.filename.slice(0, -4);
  const zip = openZip(archive.bytes);
  expect(zip.read(root + '/Resources/' + image.assetId + '.jpg')).toEqual(original);
  expect(JSON.parse(zip.read(root + '/draft_content.json').toString('utf8'))).toMatchObject({
    materials: { videos: [{ width: 9, height: 16 }] },
  });
});

it('reads mixed original batches in parallel and writes the same ZIP when completion order is reversed', async () => {
  const photo = await sharp({
    create: { width: 4, height: 3, channels: 3, background: '#446688' },
  })
    .jpeg()
    .toBuffer();
  const photos: JianyingAsset[] = Array.from({ length: 5 }, (_, i) => ({
    assetId: randomUUID(),
    key: 'photo' + i,
    contentType: 'image/jpeg',
    sizeBytes: photo.length,
    width: null,
    height: null,
    durationSeconds: null,
  }));
  const videos: JianyingAsset[] = Array.from({ length: 7 }, (_, i) => ({
    ...videoAsset,
    assetId: randomUUID(),
    key: 'video' + i,
    etag: 'etag:video' + i,
  }));
  const voices: JianyingAsset[] = Array.from({ length: 2 }, (_, i) => ({
    ...voiceAsset,
    assetId: randomUUID(),
    key: 'voice' + i,
    etag: 'etag:voice' + i,
  }));
  const ordered = [photos[0]!, ...videos, ...photos.slice(1), ...voices];
  const originals: [string, Buffer][] = ordered.map((asset) => [
    asset.key,
    asset.contentType === 'image/jpeg' ? photo : asset.contentType === 'video/mp4' ? video : voice,
  ]);
  const draft: JianyingDraft = {
    ...videoDraft,
    items: ordered.map((asset, index) => ({
      ...videoItem,
      assetId: asset.assetId,
      startSeconds: index,
      kind:
        asset.contentType === 'image/jpeg'
          ? 'image'
          : asset.contentType === 'video/mp4'
            ? 'video'
            : 'audio',
    })),
    tracks: [...videoDraft.tracks, { kind: 'audio', index: 0 }],
  };
  const baseline = await buildJianyingExport(
    draft,
    ordered,
    storage(...originals),
    signal,
    identity,
  );
  const objects = storage(...originals);
  const data = new Map(originals);
  const waiting: Array<() => void> = [];
  let releasing = false;
  objects.readMedia.mockImplementation(async (key) => {
    if (!releasing) await new Promise<void>((resolve) => waiting.push(resolve));
    return data.get(key)!;
  });
  const reversed = buildJianyingExport(draft, ordered, objects, signal, identity);
  try {
    // Photos finish in their metadata batches, then non-photo reads finish in ZIP order batches.
    for (const count of [4, 1, 1, 4, 2, 2]) {
      await vi.waitFor(() => expect(waiting).toHaveLength(count));
      for (const release of waiting.splice(0).reverse()) release();
    }
    const actual = await reversed;
    expect(actual.bytes).toEqual(baseline.bytes);
    expect(actual.sha256).toBe(baseline.sha256);
    expect(objects.readMedia).toHaveBeenCalledTimes(ordered.length);
  } finally {
    releasing = true;
    for (const release of waiting.splice(0)) release();
    await reversed.catch(() => {});
  }
});
