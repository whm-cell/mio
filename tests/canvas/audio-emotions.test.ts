import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { withAudioWorkbench } from '../creation-sessions/audio-workbench.ts';
import { document, node, serveCanvas } from './fixture.ts';

it('admits emotional canvas speech via HTTP, freezes the linked tail, and joins MP3 runs', async () => {
  await withAudioWorkbench(async (f, gateway) => {
    const api = await serveCanvas(
      f.database.url,
      f.actor,
      f.otherId,
      false,
      f,
      undefined,
      undefined,
      undefined,
      { ports: { audio: f.audio } },
    );
    const { firstCanvasId } = await api.project();
    const canvas = 'canvases/' + firstCanvasId;
    const sources = ['first', 'second'];
    const drawing = {
      ...document([
        ...sources.map((id) => node(id, 'text')),
        node('voice', 'audio', { textSourceIds: sources }),
      ]),
      businessBindings: sources.map((id, order) => ({
        id,
        order,
        fromId: id,
        toId: 'voice',
        role: 'prompt',
        enabled: true,
      })),
    };
    expect(
      (
        await api.request(canvas, 'PATCH', {
          requestId: randomUUID(),
          baseRevision: 0,
          document: drawing,
        })
      ).status,
    ).toBe(200);
    const result = (id: string, text: string, expectedOutputVersion: number) =>
      api.request(canvas + '/nodes/' + id + '/results', 'POST', {
        requestId: randomUUID(),
        text,
        expectedOutputVersion,
      });
    expect((await result('first', '尾声', 0)).status).toBe(201);
    expect((await result('second', '{happy}', 0)).status).toBe(201);
    const root = canvas + '/executions';
    const { modelRef, voiceRef } = f.audioInput;
    const execute = (speech: object, expectedOutputVersion = 0) =>
      api.request(root, 'POST', {
        requestId: randomUUID(),
        baseRevision: 1,
        nodeId: 'voice',
        operation: 'audio.generate',
        modelRef,
        expectedOutputVersion,
        parameters: { voiceRef, parameters: { format: 'mp3' }, ...speech },
      });
    const segments = ['甲', '乙', '丙', '丁', '戊'].map((text, i) => ({
      text,
      emotion: i % 2 ? 'happy' : 'sad',
    }));
    const blocked = await execute({ segments });
    expect(blocked.status).toBe(400);
    expect(await blocked.json()).toMatchObject({ error: { code: 'AUDIO_TEXT_MARKER_INVALID' } });
    expect((await result('second', '再见', 1)).status).toBe(201);
    for (const bad of [
      { segments: [] },
      { segments: [{ text: ' ' }] },
      { segments: [{ text: '甲', unknown: 0 }] },
      { segments: [{ text: '甲', emotion: 1 }] },
      { segments, text: '不兼容' },
      { segments, parameters: {} },
      { segments, parameters: { format: 'wav' } },
      { segments, parameters: { format: 'mp3', emotion: 'sad' } },
      { parameters: { voiceModify: { pitch: 1 } } },
      { segments: [{ text: '{ha' }, { text: 'ppy}' }] },
    ])
      expect((await execute(bad)).status).toBe(400);
    expect((await f.pool.query('SELECT id FROM mio_canvas_executions')).rows).toEqual([]);
    expect(gateway).not.toHaveBeenCalled();
    const ready = async (response: Response, transcript: string) => {
      expect(response.status).toBe(202);
      const { executionId } = await response.json();
      await expect
        .poll(
          async () => {
            await f.deliver();
            return (await api.request(root + '/' + executionId)).json();
          },
          { timeout: 12000 },
        )
        .toMatchObject({ status: 'succeeded', outputs: [{ transcript }] });
    };
    const tail = '尾声\n\n再见';
    await ready(await execute({ segments }), '甲乙丙丁戊' + tail);
    await ready(
      await execute({ text: '开场', parameters: { emotion: 'happy', format: 'mp3' } }, 1),
      '开场\n\n' + tail,
    );
    const calls = gateway.mock.calls.map(([, init]) => JSON.parse(String(init?.body)));
    expect(
      calls.map(({ text, voice_setting }) => ({ text, emotion: voice_setting.emotion })),
    ).toEqual([...segments, { text: tail }, { text: '开场\n\n' + tail, emotion: 'happy' }]);
    for (const call of calls) expect(call.audio_setting.format).toBe('mp3');
  });
}, 90_000);
