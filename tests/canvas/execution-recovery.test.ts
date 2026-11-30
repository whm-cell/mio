import { randomUUID } from 'node:crypto';
import { expect, it, onTestFinished, vi } from 'vitest';
import { createHistoryStore } from '../../src/asset-library/history.ts';
import { createCanvasImageExecutionService } from '../../src/canvas/execution-service.ts';
import { canvasSchemaSQL } from '../../src/canvas/schema.ts';
import { createCanvasProjects } from '../../src/canvas/store.ts';
import type { CheckpointRef } from '../../src/generations/execution.ts';
import { generationFixture } from '../generations/fixture.ts';

const nodeId = 'image:恢复/原始位置%';
const secret = 'isolated-canvas-execution-recovery';

async function fixture() {
  const raw = await generationFixture();
  const stores: Awaited<ReturnType<typeof createCanvasProjects>>[] = [];
  const services: ReturnType<typeof createCanvasImageExecutionService>[] = [];
  const histories: Awaited<ReturnType<typeof createHistoryStore>>[] = [];
  onTestFinished(async () => {
    try {
      for (const service of services) await service.close();
      for (const store of histories) await store.close();
      for (const store of stores) await store.close();
    } finally {
      await raw.close();
    }
  });
  await raw.pool.query(canvasSchemaSQL);
  const open = async () => {
    const canvas = await createCanvasProjects(raw.database.url, secret, raw.objects);
    stores.push(canvas);
    const executions = createCanvasImageExecutionService(canvas, () => raw.service);
    services.push(executions);
    return { canvas, executions };
  };
  const { canvas, executions } = await open();
  const owner = raw.actor.userId;
  const project = await canvas.createProject(owner, { requestId: randomUUID(), name: '恢复来源' });
  const canvasId = project.firstCanvasId;
  await canvas.saveCanvas(owner, canvasId, {
    requestId: randomUUID(),
    baseRevision: '0',
    document: {
      schemaVersion: 1,
      records: [{ id: nodeId, type: 'free-canvas-node', x: 0, y: 0, props: { nodeType: 'image' } }],
      businessBindings: [],
      viewport: { x: 0, y: 0, zoom: 1 },
    },
  });
  const input = async (
    parameters: { prompt: string; n?: number; async?: boolean },
    async = false,
  ) => ({
    requestId: randomUUID(),
    nodeId,
    baseRevision: (await canvas.getCanvas(owner, canvasId)).revision,
    expectedOutputVersion: '0',
    operation: 'image.generate',
    modelRef: async ? raw.asyncModelRef : raw.modelRef,
    parameters,
  });
  const get = (id: string) => executions.get(raw.actor, canvasId, id);
  const wait = async (id: string, status: string) => {
    await vi.waitFor(async () => expect((await get(id)).status).toBe(status), { timeout: 7000 });
    return get(id);
  };
  const identity = async () =>
    (
      await raw.pool.query(`SELECT e.id,e.generation_request_id,e.admitted_job_id,
      j.id AS job_id,j.request_id,j.upstream_task_id,j.query_attempt,j.async_max_queries
      FROM mio_canvas_image_executions e JOIN mio_image_jobs j ON j.id=e.admitted_job_id`)
    ).rows;
  const snapshot = async () =>
    (
      await raw.pool.query(`SELECT
      (SELECT jsonb_agg(to_jsonb(e) ORDER BY id) FROM mio_canvas_image_executions e) AS intents,
      (SELECT jsonb_agg(to_jsonb(r) ORDER BY owner_id,operation,request_id) FROM mio_canvas_requests r) AS receipts,
      (SELECT jsonb_agg(to_jsonb(n) ORDER BY instance_id) FROM mio_canvas_nodes n) AS nodes,
      (SELECT jsonb_agg(to_jsonb(r) ORDER BY id) FROM mio_canvas_results r) AS results,
      (SELECT jsonb_agg(to_jsonb(h) ORDER BY id) FROM mio_library_references h) AS holds,
      (SELECT jsonb_agg(to_jsonb(h) ORDER BY id) FROM mio_library_history h) AS history,
      (SELECT jsonb_agg(to_jsonb(o) ORDER BY id) FROM mio_library_outputs o) AS outputs,
      (SELECT jsonb_agg(to_jsonb(i) ORDER BY asset_id) FROM mio_library_asset_integrity i) AS integrity`)
    ).rows[0];
  const history = async () => {
    const store = await createHistoryStore(raw.database.url, secret, raw.objects);
    histories.push(store);
    return store;
  };
  return {
    raw,
    canvas,
    executions,
    open,
    owner,
    canvasId,
    input,
    get,
    wait,
    identity,
    snapshot,
    history,
  };
}

it('refuses recovery of a genuinely uncertain synchronous submission without upstream identity across replay and restart', async () => {
  const f = await fixture();
  await f.raw.start();
  const input = await f.input({ prompt: 'unknown' });
  const submitted = await f.executions.create(f.raw.actor, f.canvasId, input);
  const unknown = await f.wait(submitted.executionId, 'unknown');
  expect(unknown).toMatchObject({
    jobId: submitted.jobId,
    canRecover: false,
    errorCode: 'IMAGE_SUBMISSION_UNKNOWN',
    outputs: [],
    createdOutputVersion: null,
  });
  const original = await f.identity();
  expect(original).toHaveLength(1);
  expect(original[0]).toMatchObject({
    id: unknown.executionId,
    job_id: unknown.jobId,
    admitted_job_id: unknown.jobId,
    upstream_task_id: null,
    query_attempt: 0,
  });
  expect(original[0].request_id).toBe(original[0].generation_request_id);
  expect(original[0].request_id).not.toBe(input.requestId);
  const before = await f.snapshot();
  await expect(
    f.executions.recover(f.raw.actor, f.canvasId, unknown.executionId),
  ).rejects.toMatchObject({ code: 'EXECUTION_RECOVERY_UNAVAILABLE' });
  expect(await f.executions.create(f.raw.actor, f.canvasId, input)).toEqual(unknown);
  await f.raw.stop();
  await f.raw.start();
  const reopened = await f.open();
  expect(await reopened.executions.get(f.raw.actor, f.canvasId, unknown.executionId)).toEqual(
    unknown,
  );
  expect(await reopened.executions.create(f.raw.actor, f.canvasId, input)).toEqual(unknown);
  await expect(
    reopened.executions.recover(f.raw.actor, f.canvasId, unknown.executionId),
  ).rejects.toMatchObject({ code: 'EXECUTION_RECOVERY_UNAVAILABLE' });
  expect(await f.identity()).toEqual(original);
  expect(await f.snapshot()).toEqual(before);
  expect(f.raw.transport).toHaveBeenCalledOnce();
  expect(f.raw.asyncTransport.submit).not.toHaveBeenCalled();
  expect(f.raw.objects.putImage).not.toHaveBeenCalled();
});

it('recovers actual durable image checkpoints through the canvas wrapper after COS stays offline, preserving the same job and output batch', async () => {
  const f = await fixture();
  f.raw.setOffline(true);
  await f.raw.start();
  const input = await f.input({ prompt: '保存原件失败后恢复', n: 4 });
  const submitted = await f.executions.create(f.raw.actor, f.canvasId, input);
  const failed = await f.wait(submitted.executionId, 'materialization_failed');
  expect(failed).toMatchObject({
    jobId: submitted.jobId,
    canRecover: true,
    outputs: [],
    createdOutputVersion: null,
  });
  expect(f.raw.transport).toHaveBeenCalledOnce();
  const durable = (
    await f.raw.pool.query<{ command: { messageId: string }; checkpoint: CheckpointRef }>(
      'SELECT j.command,e.checkpoint FROM mio_image_jobs j JOIN mio_image_executions e ON e.job_id=j.id WHERE j.id=$1',
      [failed.jobId],
    )
  ).rows[0]!;
  expect(durable.checkpoint).not.toBeNull();
  const saved = await f.raw.files.load(
    failed.jobId!,
    durable.command.messageId,
    4,
    durable.checkpoint,
  );
  expect(saved?.checkpoint).toMatchObject({
    jobId: failed.jobId,
    receivedAll: true,
    expectedCount: 4,
  });
  expect(saved!.checkpoint.images).toHaveLength(4);
  for (const image of saved!.checkpoint.images)
    expect(await f.raw.files.read(failed.jobId!, image)).toEqual(f.raw.bytes);
  const original = (await f.identity())[0]!;
  await f.raw.stop();
  f.raw.setOffline(false);
  await f.raw.start();
  const reopened = await f.open();
  expect((await reopened.executions.get(f.raw.actor, f.canvasId, failed.executionId)).status).toBe(
    'materialization_failed',
  );
  await expect(
    reopened.executions.recover(
      { ...f.raw.actor, userId: randomUUID() },
      f.canvasId,
      failed.executionId,
    ),
  ).rejects.toMatchObject({ code: 'EXECUTION_NOT_FOUND' });
  const recovered = await reopened.executions.recover(f.raw.actor, f.canvasId, failed.executionId);
  expect(recovered).toMatchObject({ executionId: failed.executionId, jobId: failed.jobId });
  const completed = await f.wait(failed.executionId, 'completed');
  expect(completed).toMatchObject({
    canRecover: false,
    errorCode: null,
    createdOutputVersion: '1',
  });
  expect(completed.outputs.map((output) => output.index)).toEqual([0, 1, 2, 3]);
  const page = await reopened.canvas.listResults(
    f.owner,
    f.canvasId,
    nodeId,
    new URLSearchParams(),
  );
  expect(page.outputVersion).toBe('1');
  expect(page.items).toHaveLength(4);
  expect(
    page.items.every(
      (result) => result.batchId === failed.executionId && result.createdOutputVersion === '1',
    ),
  ).toBe(true);
  expect(page.currentResultId).toBe(completed.outputs[0]!.resultId);
  const holds = (
    await f.raw.pool.query(
      "SELECT asset_id,position_key,resource_id FROM mio_library_references WHERE consumer_kind='canvas-result'",
    )
  ).rows;
  expect(holds).toHaveLength(4);
  for (const output of completed.outputs)
    expect(holds).toContainEqual({
      asset_id: output.assetId,
      position_key: output.resultId,
      resource_id: f.canvasId,
    });
  const history = await f.history();
  const global = await history.list(f.owner, { mediaType: 'image', limit: 100 });
  const local = await history.listCanvas(f.owner, f.canvasId, {
    mediaType: 'image',
    limit: 100,
    nodeId,
  });
  expect(global.items).toHaveLength(4);
  expect(local.items).toEqual(global.items);
  expect(new Set(local.items.map((item) => item.assetId))).toEqual(
    new Set(completed.outputs.map((output) => output.assetId)),
  );
  expect((await f.identity())[0]).toEqual(original);
  expect(f.raw.transport).toHaveBeenCalledOnce();
  const before = await f.snapshot();
  expect(await reopened.executions.create(f.raw.actor, f.canvasId, input)).toEqual(completed);
  await expect(
    reopened.executions.recover(f.raw.actor, f.canvasId, failed.executionId),
  ).rejects.toMatchObject({ code: 'EXECUTION_RECOVERY_UNAVAILABLE' });
  expect(await f.snapshot()).toEqual(before);
  expect(f.raw.transport).toHaveBeenCalledOnce();
}, 15000);

it.each(['unknown', 'failed'] as const)(
  'recovers an actual failed async job after an %s query result by querying the original upstream task, without another submit',
  async (queryFailure) => {
    const f = await fixture();
    let available = false;
    // These are typed upstream replies. The real runner owns every job state and publication write.
    f.raw.asyncTransport.query.mockImplementation(async (_input, _key, taskId) =>
      available
        ? {
            state: 'returned',
            upstreamTaskId: taskId,
            images: [{ base64: f.raw.bytes.toString('base64') }],
          }
        : queryFailure === 'unknown'
          ? { state: 'unknown', code: 'IMAGE_QUERY_UNKNOWN' }
          : { state: 'failed', code: 'IMAGE_QUERY_FAILED' },
    );
    await f.raw.start();
    const input = await f.input({ prompt: '只续查原任务', async: true }, true);
    const submitted = await f.executions.create(f.raw.actor, f.canvasId, input);
    const failed = await f.wait(submitted.executionId, 'failed');
    expect(failed).toMatchObject({
      jobId: submitted.jobId,
      canRecover: true,
      outputs: [],
      createdOutputVersion: null,
      errorCode: queryFailure === 'unknown' ? 'IMAGE_QUERY_UNKNOWN' : 'IMAGE_QUERY_FAILED',
    });
    const original = (await f.identity())[0]!;
    expect(original).toMatchObject({
      id: failed.executionId,
      admitted_job_id: failed.jobId,
      job_id: failed.jobId,
      upstream_task_id: 'original-upstream-task',
      query_attempt: 1,
    });
    expect(original.async_max_queries).toBeGreaterThan(1);
    expect(f.raw.asyncTransport.submit).toHaveBeenCalledOnce();
    expect(f.raw.asyncTransport.query).toHaveBeenCalledOnce();
    expect(await f.executions.create(f.raw.actor, f.canvasId, input)).toEqual(failed);
    expect(f.raw.asyncTransport.query).toHaveBeenCalledOnce();
    await f.raw.stop();
    await f.raw.start();
    const reopened = await f.open();
    expect(await reopened.executions.get(f.raw.actor, f.canvasId, failed.executionId)).toEqual(
      failed,
    );
    expect(f.raw.asyncTransport.query).toHaveBeenCalledOnce();
    available = true;
    expect(
      (await reopened.executions.recover(f.raw.actor, f.canvasId, failed.executionId)).jobId,
    ).toBe(failed.jobId);
    const completed = await f.wait(failed.executionId, 'completed');
    expect(completed).toMatchObject({
      canRecover: false,
      errorCode: null,
      createdOutputVersion: '1',
    });
    expect(completed.outputs).toHaveLength(1);
    expect(completed.outputs[0]!.resultId).not.toBeNull();
    const identity = await f.identity();
    expect(identity).toHaveLength(1);
    expect(identity[0]).toEqual({ ...original, query_attempt: 2 });
    expect(f.raw.asyncTransport.submit).toHaveBeenCalledOnce();
    expect(
      f.raw.asyncTransport.query.mock.calls.map(([, , taskId, attempt]) => [taskId, attempt]),
    ).toEqual([
      ['original-upstream-task', 1],
      ['original-upstream-task', 2],
    ]);
    expect(f.raw.transport).not.toHaveBeenCalled();
    const page = await reopened.canvas.listResults(
      f.owner,
      f.canvasId,
      nodeId,
      new URLSearchParams(),
    );
    expect(page).toMatchObject({
      outputVersion: '1',
      currentResultId: completed.outputs[0]!.resultId,
    });
    expect(page.items).toHaveLength(1);
    expect(page.items[0]).toMatchObject({
      batchId: failed.executionId,
      createdOutputVersion: '1',
      assetId: completed.outputs[0]!.assetId,
    });
    const history = await f.history();
    const local = await history.listCanvas(f.owner, f.canvasId, { mediaType: 'image', limit: 100 });
    expect(local.items).toHaveLength(1);
    expect(local.items[0]!.assetId).toBe(completed.outputs[0]!.assetId);
    const before = await f.snapshot();
    expect(await reopened.executions.create(f.raw.actor, f.canvasId, input)).toEqual(completed);
    await expect(
      reopened.executions.recover(f.raw.actor, f.canvasId, failed.executionId),
    ).rejects.toMatchObject({ code: 'EXECUTION_RECOVERY_UNAVAILABLE' });
    expect(await f.snapshot()).toEqual(before);
    expect(f.raw.asyncTransport.submit).toHaveBeenCalledOnce();
    expect(f.raw.asyncTransport.query).toHaveBeenCalledTimes(2);
  },
  15000,
);
