import { randomUUID, createHash } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { sha256Utf8 } from '@mio/foundation/hash';
import { canonicalImageValue, imageOutputKey } from '../../src/generations/contracts.ts';
import type { ImageRequestParameters } from '../../src/generations/contracts.ts';
import type { GeneratedObject } from '../../src/generations/execution.ts';
import { canvasSchemaSQL } from '../../src/canvas/schema.ts';
import { createCanvasProjects } from '../../src/canvas/store.ts';
import { generationFixture } from './fixture.ts';

function graph(nodeType = 'image', present = true) {
  return {
    schemaVersion: 1,
    records: present
      ? [
          {
            id: 'image:生成',
            type: 'free-canvas-node',
            x: 0,
            y: 0,
            props: { nodeType, content: '草稿不是输出' },
          },
        ]
      : [],
    businessBindings: [],
    viewport: { x: 0, y: 0, zoom: 1 },
  };
}

async function fixture() {
  const f = await generationFixture();
  await f.pool.query(canvasSchemaSQL);
  const canvas = await createCanvasProjects(f.database.url, 'isolated-generation-canvas');
  const owner = f.actor.userId;
  const project = await canvas.createProject(owner, { requestId: randomUUID(), name: '冻结项目' });
  const canvasId = project.firstCanvasId;
  let revision = '0';
  async function save(nodeType = 'image', present = true) {
    await canvas.saveCanvas(owner, canvasId, {
      requestId: randomUUID(),
      baseRevision: revision,
      document: graph(nodeType, present),
    });
    revision = (BigInt(revision) + 1n).toString();
  }
  await save();
  const node = async () =>
    (await f.pool.query('SELECT * FROM mio_canvas_nodes WHERE canvas_id=$1', [canvasId])).rows[0]!;
  async function intent(
    parameters: ImageRequestParameters = { prompt: '真实生成', operation: 'generate', n: 4 },
  ) {
    const n = await node();
    const id = randomUUID(),
      requestId = randomUUID();
    const sourceSnapshot = {
      module: 'canvas',
      contextType: 'canvas',
      projectId: project.projectId,
      canvasId,
      nodeId: 'image:生成',
      nodeInstanceId: n.instance_id,
      projectName: '冻结项目',
      canvasName: '画布1',
      contextName: '画布1',
    };
    await f.pool.query(
      `INSERT INTO mio_canvas_image_executions(id,owner_id,project_id,canvas_id,node_id,node_instance_id,
       request_id,input_hash,generation_request_id,base_revision,expected_output_version,model_ref,parameters,input_snapshot,source_snapshot)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$15,$14)`,
      [
        id,
        owner,
        project.projectId,
        canvasId,
        'image:生成',
        n.instance_id,
        randomUUID(),
        sha256Utf8(JSON.stringify(parameters)),
        requestId,
        revision,
        n.output_version,
        f.modelRef,
        JSON.stringify(parameters),
        JSON.stringify(sourceSnapshot),
        JSON.stringify({
          originals: (
            await f.pool.query(
              'SELECT id AS "assetId",raw_key AS key,content_type AS "contentType",size_bytes::float8 AS "sizeBytes" FROM mio_assets WHERE owner_id=$1 AND id=ANY($2::uuid[]) ORDER BY array_position($2::uuid[],id)',
              [
                owner,
                parameters.imageAssetIds ??
                  (parameters.imageAssetId ? [parameters.imageAssetId] : []),
              ],
            )
          ).rows,
        }),
      ],
    );
    const admit = () => f.admit(requestId, parameters.prompt, parameters);
    return { id, requestId, parameters, sourceSnapshot, admit };
  }
  const outputs = (jobId: string, indexes: number[]): GeneratedObject[] =>
    indexes.map((index) => ({
      key: imageOutputKey(jobId, index, randomUUID(), 'png'),
      sizeBytes: f.bytes.length,
      sha256: createHash('sha256').update(f.bytes).digest('hex'),
      etag: 'fixture-verified',
      contentType: 'image/png',
    }));
  const accept = async (
    values: GeneratedObject[],
    state: 'materializing' | 'partial' | 'completed' = 'materializing',
  ) => {
    const row = (await f.store.claim())!;
    expect(row).toBeDefined();
    expect(
      await f.store.acceptOutputs(row, values, state, {
        file: 'fixture-checkpoint',
        sha256: 'a'.repeat(64),
        revision: 1,
      }),
    ).toBe(true);
  };
  const state = async () =>
    (
      await f.pool.query(`SELECT
    (SELECT jsonb_agg(to_jsonb(i) ORDER BY id) FROM mio_canvas_image_executions i) AS intents,
    (SELECT jsonb_agg(to_jsonb(r) ORDER BY output_index) FROM mio_canvas_results r) AS results,
    (SELECT jsonb_agg(to_jsonb(h) ORDER BY sequence) FROM mio_library_history h) AS histories,
    (SELECT jsonb_agg(to_jsonb(r) ORDER BY position_key) FROM mio_library_references r WHERE consumer_kind='canvas-result') AS holds`)
    ).rows[0]!;
  return {
    ...f,
    get service() {
      return f.service;
    },
    get store() {
      return f.store;
    },
    node,
    owner,
    canvasId,
    project,
    canvas,
    save,
    intent,
    outputs,
    accept,
    state,
    async close() {
      await canvas.close();
      await f.close();
    },
  };
}

it('runs the actual image service: four verified outputs, four histories and holds, one reserved version', async () => {
  const f = await fixture();
  try {
    const intent = await f.intent();
    const service = await f.start();
    const job = await service.createImage(f.actor, intent.requestId, f.modelRef, intent.parameters);
    await vi.waitFor(
      async () => expect((await service.getImage(f.actor, job.jobId)).status).toBe('completed'),
      { timeout: 6000 },
    );
    const result = await service.getImage(f.actor, job.jobId);
    const s = await f.state();
    expect(f.transport).toHaveBeenCalledOnce();
    expect(f.objects.putImage).toHaveBeenCalledTimes(4);
    expect(s.results).toHaveLength(4);
    expect(s.histories).toHaveLength(4);
    expect(s.holds).toHaveLength(4);
    expect(s.results.map((r: { asset_id: string }) => r.asset_id)).toEqual(result.assetIds);
    expect(s.results.map((r: { batch_id: string }) => r.batch_id)).toEqual(
      Array(4).fill(intent.id),
    );
    expect(s.results.map((r: { output_index: number }) => r.output_index)).toEqual([0, 1, 2, 3]);
    expect(
      s.results.map((r: { created_output_version: number }) => r.created_output_version),
    ).toEqual([1, 1, 1, 1]);
    for (const r of s.results)
      expect(s.holds).toContainEqual(
        expect.objectContaining({
          owner_id: f.owner,
          asset_id: r.asset_id,
          consumer_kind: 'canvas-result',
          resource_id: f.canvasId,
          position_key: r.id,
        }),
      );
    for (const h of s.histories)
      expect(h.source_snapshot).toEqual({ ...intent.sourceSnapshot, sourceName: '图片生成' });
    expect(await f.node()).toMatchObject({
      output_version: '1',
      current_result_id: s.results[0].id,
    });
    expect(s.intents[0]).toMatchObject({
      admitted_job_id: job.jobId,
      created_result_version: 1,
      result_error_code: null,
    });
    expect((await f.pool.query('SELECT * FROM mio_library_asset_integrity')).rowCount).toBe(4);
    await f.stop();
    await f.start();
    expect(
      (await f.service.createImage(f.actor, intent.requestId, f.modelRef, intent.parameters)).jobId,
    ).toBe(job.jobId);
    expect(f.transport).toHaveBeenCalledOnce();
    expect(await f.state()).toEqual(s);
  } finally {
    await f.close();
  }
});

it('atomically transfers only exact intent input holds, and rebinds an existing request without resubmission', async () => {
  const f = await fixture();
  try {
    const source = await f.addImageSource();
    const intent = await f.intent({
      prompt: '输入接力',
      operation: 'edit',
      imageAssetId: source.assetId,
      n: 1,
    });
    const otherIntent = randomUUID();
    for (const id of [intent.id, otherIntent])
      await f.pool.query(
        "INSERT INTO mio_library_references(id,owner_id,asset_id,consumer_kind,resource_id,position_key) VALUES($1,$2,$3,'canvas-image-execution-input',$4,'image:0')",
        [randomUUID(), f.owner, source.assetId, id],
      );
    const job = await intent.admit();
    const refs = (await f.pool.query('SELECT * FROM mio_library_references')).rows;
    expect(refs).toHaveLength(2);
    expect(refs).toContainEqual(
      expect.objectContaining({
        consumer_kind: 'image-generation-task',
        resource_id: job.jobId,
        asset_id: source.assetId,
      }),
    );
    expect(refs).toContainEqual(
      expect.objectContaining({
        consumer_kind: 'canvas-image-execution-input',
        resource_id: otherIntent,
      }),
    );
    // Exercise imageCreate's actual existing-request branch, beyond admission's early replay.
    const row = (await f.store.claim())!;
    await f.store.release(row);
    const snapshot = row.snapshot!;
    const hash = sha256Utf8(JSON.stringify([f.modelRef, canonicalImageValue(intent.parameters)]));
    expect(
      await f.store.imageCreate(
        f.owner,
        intent.requestId,
        hash,
        row.command,
        row.admitted,
        snapshot,
      ),
    ).toBe(job.jobId);
    expect((await f.pool.query('SELECT count(*) FROM mio_image_jobs')).rows[0].count).toBe('1');
    expect(f.transport).not.toHaveBeenCalled();
  } finally {
    await f.close();
  }
});

it('rolls back job and hold writes when intent admission conflicts after input validation', async () => {
  const f = await fixture();
  try {
    const source = await f.addImageSource();
    const intent = await f.intent({
      prompt: '原始指纹',
      operation: 'edit',
      imageAssetId: source.assetId,
    });
    await f.pool.query(
      "INSERT INTO mio_library_references(id,owner_id,asset_id,consumer_kind,resource_id,position_key) VALUES($1,$2,$3,'canvas-image-execution-input',$4,'image:0')",
      [randomUUID(), f.owner, source.assetId, intent.id],
    );
    await f.pool.query('UPDATE mio_canvas_image_executions SET admitted_job_id=$2 WHERE id=$1', [
      intent.id,
      randomUUID(),
    ]);
    await expect(intent.admit()).rejects.toMatchObject({ code: 'RESULT_CONFLICT' });
    expect((await f.pool.query('SELECT id FROM mio_image_jobs')).rowCount).toBe(0);
    expect((await f.pool.query('SELECT * FROM mio_library_references')).rows).toEqual([
      expect.objectContaining({
        consumer_kind: 'canvas-image-execution-input',
        resource_id: intent.id,
      }),
    ]);
    expect(f.transport).not.toHaveBeenCalled();
  } finally {
    await f.close();
  }
});

it('rejects a different generation fingerprint instead of labeling an arbitrary job as canvas origin', async () => {
  const f = await fixture();
  try {
    const intent = await f.intent();
    await expect(
      f.admit(intent.requestId, '篡改提示词', { n: 4, operation: 'generate' }),
    ).rejects.toMatchObject({ code: 'RESULT_CONFLICT' });
    expect((await f.pool.query('SELECT id FROM mio_image_jobs')).rowCount).toBe(0);
    expect((await f.state()).intents[0].admitted_job_id).toBeNull();
  } finally {
    await f.close();
  }
});

it('reserves once across partial calls and exact replays; tombstones and newer explicit selections survive', async () => {
  const f = await fixture();
  try {
    const intent = await f.intent();
    const job = await intent.admit();
    const outputs = f.outputs(job.jobId, [0, 1, 2, 3]);
    await f.accept(outputs.slice(0, 2));
    const before = await f.state();
    const second = before.results[1];
    await f.canvas.selectResult(f.owner, f.canvasId, 'image:生成', {
      requestId: randomUUID(),
      expectedOutputVersion: '1',
      resultId: second.id,
    });
    const hidden = before.histories[0];
    await f.pool.query(
      'INSERT INTO mio_library_history_tombstones(output_id,deleted_at) VALUES($1,now())',
      [hidden.output_id],
    );
    await f.pool.query('DELETE FROM mio_library_history WHERE id=$1', [hidden.id]);
    await f.accept(outputs.slice(0, 3));
    await f.accept(outputs, 'completed');
    const after = await f.state();
    expect(after.results).toHaveLength(4);
    expect(after.holds).toHaveLength(4);
    expect(after.histories).toHaveLength(3);
    expect(
      after.histories.some((h: { output_id: string }) => h.output_id === hidden.output_id),
    ).toBe(false);
    expect(after.results.slice(0, 2)).toEqual(before.results);
    expect(after.intents[0].created_result_version).toBe(1);
    expect(
      after.results.every(
        (r: { created_output_version: number }) => r.created_output_version === 1,
      ),
    ).toBe(true);
    expect(await f.node()).toMatchObject({ output_version: '2', current_result_id: second.id });
    expect((await f.pool.query('SELECT id FROM mio_library_outputs')).rowCount).toBe(4);
    expect(f.transport).not.toHaveBeenCalled();
  } finally {
    await f.close();
  }
});

it.each(['remove', 'recreate', 'typechange'] as const)(
  'retains genuine history after original node %s without recreating results or holds',
  async (change) => {
    const f = await fixture();
    try {
      const intent = await f.intent();
      const job = await intent.admit();
      const outputs = f.outputs(job.jobId, [0, 1, 2, 3]);
      await f.accept(outputs.slice(0, 1));
      await f.save('image', false);
      if (change === 'recreate') await f.save();
      if (change === 'typechange') await f.save('video');
      const changedNode = await f.node();
      await f.accept(outputs, 'completed');
      const s = await f.state();
      expect(s.results).toBeNull();
      expect(s.holds).toBeNull();
      expect(s.histories).toHaveLength(4);
      for (const h of s.histories)
        expect(h.source_snapshot).toEqual({ ...intent.sourceSnapshot, sourceName: '图片生成' });
      expect(await f.node()).toEqual(changedNode);
      expect(s.intents[0]).toMatchObject({
        created_result_version: 1,
        result_error_code: 'NODE_CHANGED',
      });
    } finally {
      await f.close();
    }
  },
);

it('retains frozen names and admits retained work in an archived real context', async () => {
  const f = await fixture();
  try {
    const intent = await f.intent({ prompt: '归档仍完成', operation: 'generate', n: 1 });
    await f.pool.query(
      "UPDATE mio_canvas_projects SET name='新名称',archived_at=now() WHERE id=$1",
      [f.project.projectId],
    );
    await f.pool.query("UPDATE mio_canvases SET title='改过标题',archived_at=now() WHERE id=$1", [
      f.canvasId,
    ]);
    const job = await intent.admit();
    await f.accept(f.outputs(job.jobId, [0]), 'completed');
    const s = await f.state();
    expect(s.histories[0].source_snapshot).toEqual({
      ...intent.sourceSnapshot,
      sourceName: '图片生成',
    });
    expect(s.results).toHaveLength(1);
    expect(s.holds).toHaveLength(1);
  } finally {
    await f.close();
  }
});

it('keeps a newer execution selection when an older frozen intent first returns', async () => {
  const f = await fixture();
  try {
    const older = await f.intent({ prompt: '旧执行', operation: 'generate', n: 1 });
    const newer = await f.intent({ prompt: '新执行', operation: 'generate', n: 1 });
    const newJob = await newer.admit();
    await f.accept(f.outputs(newJob.jobId, [0]), 'completed');
    const selected = (await f.node()).current_result_id;
    const oldJob = await older.admit();
    await f.accept(f.outputs(oldJob.jobId, [0]), 'completed');
    expect(await f.node()).toMatchObject({ output_version: '2', current_result_id: selected });
    expect(
      (await f.state()).results
        .map((r: { created_output_version: number }) => r.created_output_version)
        .sort(),
    ).toEqual([1, 2]);
  } finally {
    await f.close();
  }
});

it.each(['fingerprint', 'binding', 'source', 'context'] as const)(
  'fails publication atomically when real intent %s is inconsistent',
  async (fault) => {
    const f = await fixture();
    try {
      const intent = await f.intent({ prompt: '不可伪造', operation: 'generate', n: 1 });
      const job = await intent.admit();
      if (fault === 'fingerprint')
        await f.pool.query("UPDATE mio_image_jobs SET input_hash='bad' WHERE id=$1", [job.jobId]);
      if (fault === 'binding')
        await f.pool.query(
          'UPDATE mio_canvas_image_executions SET admitted_job_id=$2 WHERE id=$1',
          [intent.id, randomUUID()],
        );
      if (fault === 'source')
        await f.pool.query(
          "UPDATE mio_canvas_image_executions SET source_snapshot='{}' WHERE id=$1",
          [intent.id],
        );
      if (fault === 'context')
        await f.pool.query('UPDATE mio_canvas_image_executions SET project_id=$2 WHERE id=$1', [
          intent.id,
          randomUUID(),
        ]);
      const row = (await f.store.claim())!;
      await expect(
        f.store.acceptOutputs(row, f.outputs(job.jobId, [0]), 'completed', {
          file: 'checkpoint',
          sha256: 'a'.repeat(64),
          revision: 1,
        }),
      ).rejects.toMatchObject({ code: 'RESULT_CONFLICT' });
      for (const table of [
        'mio_image_outputs',
        'mio_assets',
        'mio_library_outputs',
        'mio_library_history',
        'mio_library_asset_integrity',
        'mio_canvas_results',
      ])
        expect((await f.pool.query(`SELECT * FROM ${table}`)).rowCount).toBe(0);
      expect((await f.pool.query('SELECT state FROM mio_image_jobs')).rows[0].state).toBe(
        'accepted',
      );
    } finally {
      await f.close();
    }
  },
);

it('locks graph identity before the existing output asset during replay', async () => {
  const f = await fixture();
  const blocker = await f.pool.connect(),
    probe = await f.pool.connect();
  let pending: Promise<boolean> | undefined;
  try {
    const intent = await f.intent({ prompt: '锁顺序', operation: 'generate', n: 2 });
    const job = await intent.admit();
    const outputs = f.outputs(job.jobId, [0]);
    await f.accept(outputs);
    const assetId = (await f.state()).results[0].asset_id;
    const row = (await f.store.claim())!;
    await blocker.query('BEGIN');
    await blocker.query('SELECT id FROM mio_canvases WHERE id=$1 FOR UPDATE', [f.canvasId]);
    pending = f.store.acceptOutputs(row, outputs, 'materializing', {
      file: 'checkpoint',
      sha256: 'a'.repeat(64),
      revision: 1,
    });
    await vi.waitFor(async () => {
      const waiting = await f.pool.query(
        "SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND query LIKE 'SELECT id FROM mio_canvases WHERE id=%' AND wait_event_type='Lock'",
      );
      expect(waiting.rowCount).toBeGreaterThan(0);
    });
    await probe.query('BEGIN');
    expect(
      (await probe.query('SELECT id FROM mio_assets WHERE id=$1 FOR UPDATE NOWAIT', [assetId]))
        .rowCount,
    ).toBe(1);
    await probe.query('COMMIT');
    await blocker.query('COMMIT');
    expect(await pending).toBe(true);
    expect((await f.state()).results).toHaveLength(1);
    expect((await f.node()).output_version).toBe('1');
  } finally {
    await probe.query('ROLLBACK');
    await blocker.query('ROLLBACK');
    if (pending) await pending.catch(() => {});
    probe.release();
    blocker.release();
    await f.close();
  }
});

it.each([false, true])(
  'preserves standalone generation when the optional intent table is absent (other canvas tables=%s)',
  async (withCanvas) => {
    const f = await generationFixture();
    try {
      if (withCanvas) {
        await f.pool.query(canvasSchemaSQL);
        await f.pool.query('DROP TABLE mio_canvas_image_executions');
      }
      const service = await f.start();
      const job = await service.createImage(f.actor, randomUUID(), f.modelRef, {
        prompt: '普通调用',
      });
      await vi.waitFor(
        async () => expect((await service.getImage(f.actor, job.jobId)).status).toBe('completed'),
        { timeout: 6000 },
      );
      expect((await f.pool.query('SELECT source_snapshot FROM mio_library_history')).rows).toEqual([
        { source_snapshot: { sourceName: '图片生成' } },
      ]);
      expect(f.transport).toHaveBeenCalledOnce();
    } finally {
      await f.close();
    }
  },
);
