import { randomUUID } from 'node:crypto';
import { parseMediaRequest } from '@mio/compute-contracts';
import { expect, it } from 'vitest';
import { clipRenderRequest } from '../../src/canvas/clip-composition.ts';
import type { ClipProject } from '../../src/canvas/contracts.ts';
import { parseCanvasDocument } from '../../src/canvas/document.ts';
import { document, node } from './fixture.ts';

const asset = randomUUID();
const bindings = new Map([
  ['film', asset],
  ['alias', asset],
]);
const clip: ClipProject = {
  aspectRatio: '5:4',
  resolution: '720p',
  sources: [
    { sourceId: 'film', key: asset },
    { sourceId: 'alias', key: asset },
    { sourceId: 'unused', key: randomUUID() },
  ],
  trackSettings: {
    V1: { volume: 0.7, locked: true, excludeGaps: true },
    A2: { volume: 0, hidden: true },
  },
  segments: [
    {
      id: 'video',
      sourceId: 'film',
      track: 'V1',
      type: 'video',
      start: 1,
      duration: 4,
      offset: 0.5,
      speed: 1.5,
      hasAudio: false,
      visualTransform: { mode: 'manual', center_x: 0.75, center_y: 0.25, width: 0.5, height: 0.8 },
    },
    {
      id: 'audio',
      sourceId: 'film',
      track: 'A2',
      type: 'audio',
      start: 1,
      duration: 4,
      useSourceEnd: true,
      volume: 0.4,
    },
    {
      id: 'caption',
      sourceId: null,
      track: 'S6',
      type: 'subtitle',
      start: 4,
      duration: 2,
      text: '链接 https://example.test',
      style: {
        fontFamily: 'Noto Serif CJK SC',
        fontSize: 42,
        align: 'left',
        x: 36,
        y: 90,
        color: '#12ABEF',
        textOpacity: 50,
        outline: 3,
        outlineOn: false,
        outlineColor: '#ffffff',
        outlineOpacity: 0,
        background: '#000000',
        backgroundOn: true,
        backgroundOpacity: 30,
      },
    },
    {
      id: 'duplicate',
      sourceId: 'alias',
      track: 'V2',
      type: 'video',
      start: 0,
      duration: 1,
      visualTransform: { mode: 'cover' },
    },
    {
      id: 'fit',
      sourceId: 'film',
      track: 'V3',
      type: 'video',
      start: 1,
      duration: 1,
      hidden: true,
      visualTransform: { mode: 'legacy_contain' },
    },
  ],
};

it('converts normalized geometry, styled captions, detached audio and source aliases into one accepted compute request', () => {
  const requestId = randomUUID();
  const request = clipRenderRequest(clip, bindings, requestId);
  expect(parseMediaRequest(request)).toEqual(request);
  expect(request).toMatchObject({
    requestId,
    operation: 'composition.render',
    inputs: [{ assetId: asset }],
  });
  expect(request.parameters).toMatchObject({
    resolution: '720p',
    aspectRatio: '5:4',
    durationSeconds: 6,
    tracks: [
      { kind: 'video', index: 0, volume: 0.7, locked: true },
      { kind: 'audio', index: 1, volume: 0, hidden: true },
      { kind: 'subtitle', index: 5 },
      { kind: 'video', index: 1 },
      { kind: 'video', index: 2 },
    ],
    items: [
      {
        kind: 'video',
        track: 0,
        inputIndex: 0,
        sourceStartSeconds: 0.5,
        speed: 1.5,
        muted: true,
        transform: {
          x: 225,
          y: -180,
          width: 450,
          height: 576,
          fit: 'manual',
          scale: 1,
          rotation: 0,
        },
      },
      { kind: 'audio', track: 1, inputIndex: 0, useSourceEnd: true, volume: 0.4 },
      {
        kind: 'subtitle',
        track: 5,
        text: '链接 https://example.test',
        style: {
          font: 'serif',
          fontSize: 42,
          positionX: 36,
          positionY: 90,
          textAlign: 'left',
          color: '#12abef80',
          outline: 0,
          outlineColor: '#ffffff00',
          background: '#0000004d',
        },
      },
      { kind: 'video', inputIndex: 0, transform: { fit: 'cover' } },
      { kind: 'video', inputIndex: 0, hidden: true, transform: { fit: 'contain' } },
    ],
  });
  expect(JSON.stringify(request.parameters)).not.toMatch(
    /sourceId|assetId|excludeGaps|hasAudio|outlineOn/,
  );
});

it('rejects unresolved inputs and subtitle-only exports, but accepts a sound-only composition', () => {
  expect(() => clipRenderRequest(clip, new Map(), randomUUID())).toThrow(
    'CLIP_SOURCE_NOT_RESOLVED',
  );
  const captions = clip.segments.filter((s) => s.type === 'subtitle');
  expect(() =>
    clipRenderRequest({ sources: [], segments: captions }, new Map(), randomUUID()),
  ).toThrow(expect.objectContaining({ status: 409, code: 'COMPOSITION_MEDIA_REQUIRED' }));
  const audio = clipRenderRequest(
    { sources: clip.sources, segments: clip.segments.filter((s) => s.type === 'audio') },
    bindings,
    randomUUID(),
  );
  expect(parseMediaRequest(audio)).toMatchObject({
    parameters: { aspectRatio: '16:9', resolution: '1080p', tracks: [{ kind: 'audio', index: 1 }] },
  });
});

it('enforces the same even output size at save and render for the selected resolution', () => {
  const wide = { sources: [], segments: [], aspectRatio: '16:1' } as const;
  const parse = (settings: object) =>
    parseCanvasDocument(document([node('cut', 'clip', { clip: { ...wide, ...settings } })]));
  expect(() => parse({})).toThrow('BODY_INVALID');
  expect(() => parse({ resolution: '1080p' })).toThrow('BODY_INVALID');
  expect(() => parse({ resolution: '720p' })).not.toThrow();
  expect(() => parse({ resolution: '4k', aspectRatio: '1:8' })).toThrow('BODY_INVALID');
  expect(() => parse({ aspectRatio: '1080:16384' })).not.toThrow();
  expect(() => parse({ aspectRatio: '1080:16385' })).toThrow('BODY_INVALID');
  expect(() => clipRenderRequest(wide, new Map(), randomUUID())).toThrow(
    'COMPOSITION_MEDIA_REQUIRED',
  );
  expect(() =>
    clipRenderRequest(
      { ...clip, aspectRatio: '16:1', resolution: '1080p' },
      bindings,
      randomUUID(),
    ),
  ).toThrow('BODY_INVALID');
  expect(
    clipRenderRequest({ ...clip, aspectRatio: '16:1' }, bindings, randomUUID()).parameters
      .aspectRatio,
  ).toBe('16:1');
  for (const aspectRatio of ['auto', '5.5:4', '5:0', '-1:2'])
    expect(() =>
      parseCanvasDocument(
        document([node('cut', 'clip', { clip: { sources: [], segments: [], aspectRatio } })]),
      ),
    ).toThrow('BODY_INVALID');
});

it('rejects blank captions on save and rejects unrenderable or oversized requests before admission', () => {
  const caption = {
    id: 'caption',
    type: 'subtitle',
    sourceId: null,
    start: 0,
    duration: 2,
    track: 'S1',
  } as const;
  const visual = clip.segments[0]!;
  const save = (text: string) =>
    parseCanvasDocument(
      document([node('cut', 'clip', { clip: { sources: [], segments: [{ ...caption, text }] } })]),
    );
  expect(() => save('invalid\u0001')).not.toThrow();
  for (const blank of ['', '   ', '\t\n　']) expect(() => save(blank)).toThrow('BODY_INVALID');
  for (const text of ['   ', 'invalid\u0001']) {
    const segments = [{ ...caption, text }];
    expect(() => clipRenderRequest({ ...clip, segments }, bindings, randomUUID())).toThrow(
      'COMPOSITION_MEDIA_REQUIRED',
    );
    expect(() =>
      clipRenderRequest({ ...clip, segments: [visual, ...segments] }, bindings, randomUUID()),
    ).toThrow('BODY_INVALID');
  }
  const captions = Array.from({ length: 24 }, (_, i) => ({
    ...caption,
    id: 'cue' + i,
    start: i * 2,
    text: '字'.repeat(4000),
  }));
  expect(() =>
    clipRenderRequest({ ...clip, segments: [visual, ...captions] }, bindings, randomUUID()),
  ).toThrow(expect.objectContaining({ status: 413, code: 'CANVAS_EXECUTION_SNAPSHOT_TOO_LARGE' }));
});
