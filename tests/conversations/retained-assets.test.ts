import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AttachmentId } from '@deepseek-ai/dsh-attachment';
import {
  createAssistantMessage,
  createToolResultMessage,
  createUserMessage,
  ToolCallId,
} from '@deepseek-ai/dsh-llm';
import type { ImageBlock } from '@deepseek-ai/dsh-llm';
import type { SessionEvent } from '@deepseek-ai/dsh-session';
import { expect, it, vi } from 'vitest';
import { createDshConversationEngine } from '../../src/dsh/conversations.ts';
import { kernelRuntime, modelOptions, ScriptedModel } from '../support/kernel-runtime.ts';

it('retains typed persisted media outputs and successful known inputs without scanning arbitrary JSON or text', async () => {
  const root = await mkdtemp(join(tmpdir(), 'mio-retained-assets-'));
  const ctx = await kernelRuntime(root, new ScriptedModel([]));
  const engine = createDshConversationEngine(ctx, { databaseURL: 'unused', ...modelOptions });
  const image = randomUUID();
  const video = randomUUID();
  const audio = randomUUID();
  const reference = randomUUID();
  const mask = randomUUID();
  const inspection = randomUUID();
  const arbitrary = randomUUID();
  const denied = randomUUID();
  const calls = [
    {
      name: 'submit_image_job',
      args: { imageAssetIds: [reference, reference], maskAssetId: mask, prompt: arbitrary },
      meta: {
        kind: 'mio.image-job',
        tool: 'submit_image_job',
        job: {
          jobId: randomUUID(),
          status: 'completed',
          requestedCount: 1,
          errorCode: null,
          assetIds: [image],
          outputs: [{ index: 0, assetId: image }],
        },
      },
    },
    {
      name: 'get_video_job',
      args: { jobId: randomUUID() },
      meta: {
        kind: 'mio.video-job',
        tool: 'get_video_job',
        job: {
          jobId: randomUUID(),
          status: 'completed',
          mode: 'text_to_video',
          modelRef: 'fixture-video',
          createdAt: '2026-11-28T00:00:00Z',
          errorCode: null,
          outputs: [
            {
              index: 0,
              assetId: video,
              status: 'ready',
              errorCode: null,
              width: 1280,
              height: 720,
              durationSeconds: 5,
              hasAudio: true,
            },
          ],
        },
      },
    },
    {
      name: 'get_audio_job',
      args: { jobId: randomUUID() },
      meta: {
        kind: 'mio.audio-job',
        tool: 'get_audio_job',
        job: {
          jobId: randomUUID(),
          kind: 'tts',
          status: 'ready',
          errorCode: null,
          recordId: randomUUID(),
          voiceRef: randomUUID(),
          text: arbitrary,
          parameters: { speed: 1, volume: 1, pitch: 0, format: 'mp3' },
          recoverable: false,
          cancelRequested: false,
          assetIds: [audio],
          outputs: [{ index: 0, assetId: audio, durationMs: 1000, format: 'mp3' }],
        },
      },
    },
    { name: 'inspect_image_asset', args: { assetId: inspection } },
    { name: 'inspect_image_asset', args: { assetId: denied }, isError: true },
    {
      name: 'unrelated_tool',
      args: { assetId: arbitrary, imageAssetIds: [arbitrary] },
      meta: { assetIds: [arbitrary] },
    },
    {
      name: 'get_image_job',
      args: { jobId: randomUUID() },
      meta: { kind: 'mio.image-job', tool: 'get_image_job', job: { assetIds: [arbitrary] } },
    },
  ];
  try {
    const handle = await ctx.mioKernel.create('media-history', modelOptions);
    const session = handle.agent.session;
    session.append('turn/start', { turn: 1 });
    session.append('step/start', { turn: 1, step: 1 });
    session.append(
      'user/message',
      createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: arbitrary }] }),
      { surfaceOp: 'append' },
    );
    const toolCalls = calls.map((call, index) => ({
      type: 'tool-call' as const,
      id: ToolCallId(`call-${index}`),
      name: call.name,
      arguments: JSON.stringify(call.args),
    }));
    session.append(
      'assistant/message',
      {
        turn: 1,
        step: 1,
        message: createAssistantMessage({
          source: { provider: modelOptions.provider, model: modelOptions.model },
          content: toolCalls,
        }),
        stream: [],
      },
      { surfaceOp: 'append' },
    );
    for (const [index, call] of calls.entries()) {
      const tool = toolCalls[index]!;
      session.append('tool/call', {
        turn: 1,
        step: 1,
        callId: tool.id,
        name: tool.name,
        arguments: tool.arguments,
      });
      session.append(
        'tool/result',
        {
          turn: 1,
          step: 1,
          message: createToolResultMessage({
            callId: tool.id,
            content: [{ type: 'text', text: JSON.stringify({ assetId: arbitrary }) }],
            isError: 'isError' in call && call.isError === true,
          }),
          ...(call.meta
            ? { meta: call.meta as NonNullable<SessionEvent<'tool/result'>['data']['meta']> }
            : {}),
        },
        { surfaceOp: 'append' },
      );
    }
    session.append('step/end', { turn: 1, step: 1 });
    const cutoff = session.append('turn/end', { turn: 1, reason: { kind: 'completed' } }).seq;
    await ctx.mioKernel.flush(session);
    await handle.dispose();
    const writeOpen = vi.spyOn(ctx.mioKernel, 'resume');
    expect(new Set(await engine.retainedAssetIds!('media-history'))).toEqual(
      new Set([image, video, audio, reference, mask, inspection]),
    );
    expect(writeOpen).not.toHaveBeenCalled();
    await engine.fork!('media-history', 'media-fork', cutoff);
    expect(new Set(await engine.retainedAssetIds!('media-fork'))).toEqual(
      new Set([image, video, audio, reference, mask, inspection]),
    );
    expect(
      (await engine.history('media-history', -1, 100)).items.filter((item) => item.role === 'tool'),
    ).toHaveLength(3);
  } finally {
    await engine.close();
    await ctx.fiber.dispose();
    await rm(root, { recursive: true, force: true });
  }
});

it('distinguishes an unmaterialized native log from an empty log and propagates read failures', async () => {
  const root = await mkdtemp(join(tmpdir(), 'mio-retained-missing-'));
  const ctx = await kernelRuntime(root, new ScriptedModel([]));
  const engine = createDshConversationEngine(ctx, { databaseURL: 'unused', ...modelOptions });
  try {
    expect(await engine.retainedAssetIds!('unmaterialized')).toBeNull();
    const readFailure = new Error('native log read failed');
    const read = vi.spyOn(ctx.mioKernel, 'readPersistedHistory').mockRejectedValueOnce(readFailure);
    await expect(engine.retainedAssetIds!('unmaterialized')).rejects.toBe(readFailure);
    read.mockRestore();
    await engine.create('unmaterialized');
    expect(await engine.retainedAssetIds!('unmaterialized')).toEqual([]);
  } finally {
    await engine.close();
    await ctx.fiber.dispose();
    await rm(root, { recursive: true, force: true });
  }
});

it('reads only the persisted visual prefix and retains prior images after model-surface replacement', async () => {
  const root = await mkdtemp(join(tmpdir(), 'mio-retained-visual-'));
  const ctx = await kernelRuntime(root, new ScriptedModel([]));
  const engine = createDshConversationEngine(ctx, { databaseURL: 'unused', ...modelOptions });
  const assetId = randomUUID();
  const unflushedId = randomUUID();
  const attachment = (id: string): ImageBlock => ({
    type: 'image',
    attachment: {
      attachmentId: AttachmentId(
        `mio-v1:${id}:${'a'.repeat(64)}:${'b'.repeat(64)}:${'c'.repeat(64)}`,
      ),
      mediaType: 'image/png',
      width: 2,
      height: 2,
      bytes: 10,
    },
  });
  try {
    const handle = await ctx.mioKernel.create('visual-history', modelOptions);
    const session = handle.agent.session;
    const original = session.append(
      'user/message',
      createUserMessage({
        source: { kind: 'user' },
        content: [{ type: 'text', text: 'picture' }, attachment(assetId)],
      }),
      { surfaceOp: 'append' },
    );
    await ctx.mioKernel.flush(session);
    session.append(
      'user/message',
      createUserMessage({
        source: { kind: 'user' },
        content: [{ type: 'text', text: 'not persisted yet' }, attachment(unflushedId)],
      }),
      { surfaceOp: 'append' },
    );
    expect(await engine.retainedAssetIds!('visual-history')).toEqual([assetId]);
    session.append(
      'user/message',
      createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'summary' }] }),
      {
        surfaceOp: { op: 'replace', startSeq: original.seq, endSeq: original.seq },
        sourceEventSeqs: [original.seq],
      },
    );
    await ctx.mioKernel.flush(session);
    await handle.dispose();
    expect(
      (await ctx.mioKernel.readPersistedView('visual-history')).deriveMessages()[0]!.content,
    ).not.toContainEqual(attachment(assetId));
    expect(await engine.retainedAssetIds!('visual-history')).toEqual([assetId, unflushedId]);
  } finally {
    await engine.close();
    await ctx.fiber.dispose();
    await rm(root, { recursive: true, force: true });
  }
});
