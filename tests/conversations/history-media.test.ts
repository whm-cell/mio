import { randomUUID } from 'node:crypto';
import { AttachmentId } from '@deepseek-ai/dsh-attachment';
import {
  createAssistantMessage,
  createToolResultMessage,
  createUserMessage,
  ToolCallId,
} from '@deepseek-ai/dsh-llm';
import { SessionSeq } from '@deepseek-ai/dsh-session';
import type { SessionEvent } from '@deepseek-ai/dsh-session';
import { expect, it } from 'vitest';
import { historyImageReferences } from '../../src/dsh/history-images.ts';

type Meta = SessionEvent<'tool/result'>['data']['meta'];
const first = randomUUID(),
  second = randomUUID();
const image = (id: string) => ({
  type: 'image' as const,
  attachment: {
    attachmentId: AttachmentId(
      'mio-v1:' + id + ':' + ['a', 'b', 'c'].map((v) => v.repeat(64)).join(':'),
    ),
    mediaType: 'image/png' as const,
    bytes: 3,
    width: 1,
    height: 1,
  },
});
function imageCard(assetIds: string[], tool = 'get_image_job') {
  return {
    kind: 'mio.image-job',
    tool,
    job: {
      jobId: randomUUID(),
      status: 'partial',
      requestedCount: 4,
      errorCode: null,
      assetIds,
      outputs: assetIds.map((assetId, index) => ({ index: index * 2, assetId })),
    },
  };
}
function videoCard(assetIds: (string | null)[], tool = 'get_video_job') {
  return {
    kind: 'mio.video-job',
    tool,
    job: {
      jobId: randomUUID(),
      status: 'completed',
      mode: 'text_to_video',
      modelRef: 'onelink:model:fixture',
      createdAt: '2026-11-27T00:00:00.000Z',
      errorCode: null,
      outputs: assetIds.map((assetId, index) => ({
        index: 15 - index,
        assetId,
        status: assetId ? 'registered' : 'failed',
        errorCode: assetId ? null : 'OUTPUT_FAILED',
        width: null,
        height: null,
        durationSeconds: null,
        hasAudio: null,
      })),
    },
  };
}
function toolEvent(
  seq: number,
  meta?: Meta,
  ids: string[] = [],
  isError = false,
): SessionEvent<'tool/result'> {
  return {
    seq: SessionSeq(seq),
    time: 0,
    type: 'tool/result',
    surfaceOp: 'append',
    data: {
      turn: 0,
      step: 0,
      ...(meta === undefined ? {} : { meta }),
      message: createToolResultMessage({
        callId: ToolCallId('fixture-' + seq),
        isError,
        content: [
          { type: 'text', text: JSON.stringify(meta) ?? 'private text' },
          ...ids.map(image),
        ],
      }),
    },
  };
}

it('keeps content blocks before card positions, repeats and declared output order', () => {
  expect(
    historyImageReferences([
      toolEvent(1, imageCard([second, first, first]), [first, second]),
      toolEvent(2, videoCard([second, null, first, second]), [first]),
      toolEvent(3, imageCard([])),
      toolEvent(4, videoCard([null])),
    ]),
  ).toEqual([
    { seq: 1, assetIds: [first, second, second, first, first] },
    { seq: 2, assetIds: [first, second, first, second] },
  ]);
});

it.each(['submit_image_job', 'get_image_job'])('accepts the whitelisted %s card', (tool) => {
  expect(historyImageReferences([toolEvent(1, imageCard([first], tool))])).toEqual([
    { seq: 1, assetIds: [first] },
  ]);
});
it.each(['submit_video_job', 'get_video_job'])('accepts the whitelisted %s card', (tool) => {
  expect(historyImageReferences([toolEvent(1, videoCard([null, second], tool))])).toEqual([
    { seq: 1, assetIds: [second] },
  ]);
});

it('retains original image blocks in user, assistant and replacement tool messages', () => {
  const replacement = toolEvent(3, { kind: 'mio.image-job' }, [first, first]);
  replacement.surfaceOp = { op: 'replace', startSeq: SessionSeq(1), endSeq: SessionSeq(2) };
  const events: SessionEvent[] = [
    {
      seq: SessionSeq(1),
      time: 0,
      type: 'user/message',
      surfaceOp: 'append',
      data: createUserMessage({ content: [image(first)], source: { kind: 'user' } }),
    },
    {
      seq: SessionSeq(2),
      time: 0,
      type: 'assistant/message',
      surfaceOp: 'append',
      data: {
        turn: 0,
        step: 0,
        stream: [],
        message: createAssistantMessage({
          content: [image(second)],
          source: { provider: 'fixture', model: 'fixture' },
        }),
      },
    },
    replacement,
    toolEvent(4, { kind: 'mio.video-job' }, [second], true),
  ];
  expect(historyImageReferences(events)).toEqual([
    { seq: 1, assetIds: [first] },
    { seq: 2, assetIds: [second] },
    { seq: 3, assetIds: [first, first] },
  ]);
});

it('ignores text, URLs, non-target metadata, failed results and replacement cards', () => {
  const replacement = toolEvent(4, videoCard([first]));
  replacement.surfaceOp = { op: 'replace', startSeq: SessionSeq(1), endSeq: SessionSeq(2) };
  const textOnly = toolEvent(1);
  textOnly.data.message = createToolResultMessage({
    callId: ToolCallId('text-only'),
    isError: false,
    content: [
      {
        type: 'text',
        text: JSON.stringify(imageCard([first])) + ' https://private.invalid/' + second,
      },
    ],
  });
  expect(
    historyImageReferences([
      textOnly,
      toolEvent(2, { kind: 'other', assetIds: [first], owner: 'owner' }),
      toolEvent(3, { kind: 'mio.image-job' }, [], true),
      replacement,
      toolEvent(5, 'mio.video-job'),
      toolEvent(6, null),
    ]),
  ).toEqual([]);
});

it.each([
  { kind: 'mio.image-job' },
  { ...imageCard([first]), owner: 'owner' },
  { ...imageCard([first]), tool: 'untrusted_tool' },
  {
    ...imageCard([first]),
    job: { ...imageCard([first]).job, outputs: [{ index: 0, assetId: second }] },
  },
  { kind: 'mio.video-job' },
  { ...videoCard([first]), owner: 'owner' },
  videoCard(['https://private.invalid/video.mp4']),
  { ...videoCard([first]), job: { ...videoCard([first]).job, unexpected: 'private secret' } },
])('fails closed for malformed identified media metadata %#', (meta) => {
  expect(() => historyImageReferences([toolEvent(1, meta, [first])])).toThrow(
    'MIO_MEDIA_HISTORY_INVALID',
  );
});

it('never inspects data after the inclusive history boundary', () => {
  const beyond = toolEvent(3, { kind: 'mio.video-job' });
  Object.defineProperty(beyond, 'data', {
    get() {
      throw new Error('READ_BEYOND_BOUNDARY');
    },
  });
  expect(
    historyImageReferences(
      [toolEvent(1, imageCard([first])), toolEvent(2, videoCard([second])), beyond],
      2,
    ),
  ).toEqual([
    { seq: 1, assetIds: [first] },
    { seq: 2, assetIds: [second] },
  ]);
  expect(historyImageReferences([beyond], 2)).toEqual([]);
});

it('preserves the existing invalid image attachment error', () => {
  const event = toolEvent(1, imageCard([first]));
  event.data.message = createToolResultMessage({
    callId: ToolCallId('bad-image'),
    isError: false,
    content: [image('not-a-uuid')],
  });
  expect(() => historyImageReferences([event])).toThrow('MIO_IMAGE_HISTORY_INVALID');
});

function audioCard(assetId: string | null = first, tool = 'get_audio_job', kind = 'tts') {
  return {
    kind: 'mio.audio-job',
    tool,
    job: {
      jobId: randomUUID(),
      kind,
      status: assetId === null ? 'queued' : 'ready',
      errorCode: null,
      recordId: assetId === null ? null : randomUUID(),
      voiceRef: assetId === null ? null : randomUUID(),
      text: 'private retained audio text',
      parameters: null,
      recoverable: false,
      cancelRequested: false,
      assetIds: assetId === null ? [] : [assetId],
      outputs: assetId === null ? [] : [{ index: 0, assetId, durationMs: 1000, format: 'mp3' }],
    },
  };
}

it.each(['submit_audio_job', 'get_audio_job', 'clone_audio_voice'])(
  'retains validated audio cards for %s after original image positions',
  (tool) => {
    const card = audioCard(first, tool, tool === 'clone_audio_voice' ? 'clone' : 'tts');
    expect(historyImageReferences([toolEvent(1, card, [second, first])])).toEqual([
      { seq: 1, assetIds: [second, first, first] },
    ]);
  },
);

it('keeps audio cards in original media event order and respects the persisted fork cutoff', () => {
  const events = [
    toolEvent(1, imageCard([first])),
    toolEvent(2, audioCard(second)),
    toolEvent(3, videoCard([first, second])),
    toolEvent(4, audioCard(first, 'clone_audio_voice', 'clone')),
  ];
  expect(historyImageReferences(events, 3)).toEqual([
    { seq: 1, assetIds: [first] },
    { seq: 2, assetIds: [second] },
    { seq: 3, assetIds: [first, second] },
  ]);
  expect(historyImageReferences(events).at(-1)).toEqual({ seq: 4, assetIds: [first] });
});

it.each(['identity', 'private-field', 'outputs'] as const)(
  'rejects a recognized malformed audio card (%s) instead of silently dropping its source',
  (fault) => {
    const card = audioCard(first);
    const malformed =
      fault === 'identity'
        ? { ...card, job: { ...card.job, assetIds: ['not-a-uuid'] } }
        : fault === 'private-field'
          ? { ...card, job: { ...card.job, downloadUrl: 'private-url-must-not-be-accepted' } }
          : {
              ...card,
              job: {
                ...card.job,
                outputs: [{ index: 0, assetId: second, durationMs: 1000, format: 'mp3' }],
              },
            };
    expect(() => historyImageReferences([toolEvent(1, malformed)])).toThrow(
      'MIO_MEDIA_HISTORY_INVALID',
    );
  },
);

it('does not invent audio holds from empty, errored, replaced, unknown or text-only cards', () => {
  const replacement = toolEvent(3, audioCard(first), [second]);
  replacement.surfaceOp = { op: 'replace', startSeq: SessionSeq(1), endSeq: SessionSeq(2) };
  const text = toolEvent(5);
  text.data.message = createToolResultMessage({
    callId: ToolCallId('audio-as-text'),
    isError: false,
    content: [{ type: 'text', text: JSON.stringify(audioCard(first)) }],
  });
  expect(
    historyImageReferences([
      toolEvent(1, audioCard(null)),
      toolEvent(2, { kind: 'mio.audio-job' }, [], true),
      replacement,
      toolEvent(4, { ...audioCard(first), kind: 'other.audio-job' }),
      text,
    ]),
  ).toEqual([{ seq: 3, assetIds: [second] }]);
});
