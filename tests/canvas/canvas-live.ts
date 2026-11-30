import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { withLocalTestBroker } from '../support/local-broker-fixture.ts';
import { createProviderService } from '../../src/providers/service.ts';
import { readProviderConfig } from '../../src/providers/config.ts';
import { getGlobalDispatcher, setGlobalDispatcher } from 'undici';
import { dirname } from 'node:path';
import { realpathSync } from 'node:fs';
import { join } from 'node:path';
import type { Close, RecordEvent } from './live-environment.ts';
import {
  drainResources,
  prepareCanvasLive,
  startProbeWorker,
  openStableCanvasServices,
  serveStableCanvas,
  openTextProbeHome,
  readOnlyDatabase,
  probeInputs,
  publicProviderSummary,
  openProbeProvider,
  auditSupplier,
  preflight,
  failureCode,
  assertBusinessTables,
  provisionBusinessSchema,
  readRetainedCanvas,
} from './live-environment.ts';
import type { NodeView } from './live-flows.ts';
import {
  createProbeCanvas,
  observeTextWindow,
  runTextExecution,
  runStableImageFlow,
  checkImageSelection,
  checkMaterialSelection,
  runImageTransform,
  runAudio,
  runVideo,
  seedVideo,
  runVideoEdits,
  checkHls,
} from './live-flows.ts';

async function observedStep<T>(record: RecordEvent, label: string, work: () => Promise<T>) {
  try {
    const value = await work();
    record('check', { label, result: 'complete' });
    return { done: true as const, value };
  } catch (error) {
    const errorCode = failureCode(error);
    record('check', {
      label,
      result: errorCode === 'CANVAS_LIVE_VIDEO_ROUTE_UNAVAILABLE' ? 'blocked' : 'failed',
      errorCode,
    });
    return { done: false as const };
  }
}

async function live(taskId: string) {
  const { dev, evidence, config } = await prepareCanvasLive(taskId);
  const { record } = evidence;
  const close: Close[] = [];
  let successful = false;
  try {
    const runDirectory = await mkdtemp(join(dirname(evidence.path), 'canvas-run-'));
    assert(realpathSync(runDirectory) === runDirectory, 'CANVAS_LIVE_RUN_DIRECTORY');
    const providerConfig = readProviderConfig(dev.runtime);
    assert(providerConfig, 'CANVAS_LIVE_PROVIDER_CONFIG');
    const readOnly = readOnlyDatabase(providerConfig.databaseURL);
    close.push(() => readOnly.end());
    const inputs = await probeInputs(dev.runtime, readOnly);
    const before = await publicProviderSummary(readOnly);
    record('public-provider-before', { summary: JSON.stringify(before) });
    close.push(async () => {
      const after = await publicProviderSummary(readOnly);
      record('public-provider-after', { summary: JSON.stringify(after) });
      assert.deepEqual(after, before, 'CANVAS_LIVE_PUBLIC_PROVIDER_CHANGED');
    });
    const privateRun = await provisionBusinessSchema(dev, config, inputs.owner.userId, record);
    const media = readOnlyDatabase(privateRun.config.databaseURL);
    close.push(() => media.end());
    await assertBusinessTables(media, privateRun.schema);
    const instanceId = 'mio-canvas-' + randomUUID();
    await withLocalTestBroker(
      async (broker) => {
        const resources: Close[] = [];
        try {
          const env: NodeJS.ProcessEnv = {
            ...dev.runtime,
            MIO_ASSETS_DATABASE_URL: privateRun.config.databaseURL,
            RABBITMQ_URL: broker.appBrokerUrl,
            MIO_COMPUTE_BROKER_USER: broker.userA,
            MIO_COMPUTE_EXPECTED_RESULT_USER: broker.userB,
            MIO_COMPUTE_WORKER_INSTANCE_IDS: instanceId,
          };
          delete env.MIO_COMPUTE_WORKER_RESULT_USERS;
          resources.push(await startProbeWorker(dev, runDirectory, broker, instanceId, record));
          const dsh = await openTextProbeHome(runDirectory);
          resources.push(async () => dsh.close());
          const projected = await openProbeProvider(
            inputs.config,
            inputs.publicRows,
            inputs.videoRoute,
            privateRun.schema,
          );
          const provider = createProviderService(projected.store, inputs.config, undefined, true);
          resources.push(async () => {
            try {
              const { rows: tables } = await projected.pool.query<{
                routes: number;
                revisions: number;
                verifications: number;
              }>(`SELECT (SELECT count(*)::int FROM mio_provider_model_routes) AS routes,
                (SELECT count(*)::int FROM mio_provider_model_route_revisions) AS revisions,
                (SELECT count(*)::int FROM mio_provider_model_verifications) AS verifications`);
              record('private-provider-tables', tables[0]!);
            } finally {
              await provider.close();
            }
          });
          for (const operation of inputs.publicRows)
            record('provider-route', {
              operation: operation.operation,
              source: 'existing-dev-platform',
            });
          if (inputs.videoRoute)
            record('provider-route', {
              operation: 'video.generate',
              source: 'legacy-protocol-declaration',
              private: true,
            });
          const initial = getGlobalDispatcher();
          const audit = auditSupplier(initial, inputs.routes, record, projected.signal);
          setGlobalDispatcher(audit.dispatcher);
          resources.push(async () => {
            setGlobalDispatcher(initial);
            const totals = audit.counts();
            record('supplier-totals', totals);
            successful = successful && totals.postsAllowed === 4 && totals.blocked === 0;
          });
          const services = await openStableCanvasServices(
            env,
            provider,
            privateRun.config,
            runDirectory,
            privateRun.materialOriginalKey,
          );
          resources.push(() => services.close());
          const api = await serveStableCanvas(env, inputs.owner.userId, services, record);
          resources.push(() => api.close());
          record('coverage-surface', {
            authenticatedCanvasHttp: true,
            candidateHandlers: true,
            isolatedBusinessSchema: true,
            isolatedBrokerVhost: true,
            officialProfile: false,
            frontendClick: false,
            existingMaterial: Boolean(privateRun.materialId),
            materialQr: false,
          });
          const graph = await createProbeCanvas(api, record);
          const text = await observedStep(record, 'stateless-text', () =>
            observeTextWindow(media, inputs.owner.userId, dsh.home, record, () =>
              runTextExecution(
                api,
                graph.canvas,
                graph.revision,
                graph.textResult.outputVersion,
                inputs.chat.modelRef,
                record,
              ),
            ),
          );
          if (text.done) {
            const selected = await api.request<NodeView>(
              'generated-text-selection',
              graph.canvas + '/nodes/text/results',
              200,
            );
            assert(
              selected.currentResultId === text.value.resultId,
              'CANVAS_LIVE_GENERATED_TEXT_SELECTION',
            );
            graph.textResult = selected;
            graph.text = text.value.text;
          } else {
            const selected = await api.request<NodeView>(
              'text-fallback-state',
              graph.canvas + '/nodes/text/results',
              200,
            );
            if (selected.currentResultId !== graph.textResult.currentResultId)
              graph.textResult = await api.request<NodeView>(
                'reset-hand-authored-text',
                graph.canvas + '/nodes/text/results',
                201,
                'POST',
                {
                  requestId: randomUUID(),
                  expectedOutputVersion: selected.outputVersion,
                  text: graph.text,
                },
              );
          }
          record('image-text-source', { generated: text.done });
          const image = await observedStep(record, 'image-generate', () =>
            runStableImageFlow(api, graph, inputs.image, record),
          );
          const selectedImage = await observedStep(record, 'image-selection', () =>
            checkImageSelection(
              api,
              privateRun.config,
              graph,
              image.done ? image.value : undefined,
              record,
            ),
          );
          const material = await observedStep(record, 'material-selection', () =>
            checkMaterialSelection(api, graph, privateRun.materialId, record),
          );
          const imageEdit = selectedImage.done
            ? await observedStep(record, 'image-transform', () =>
                runImageTransform(api, privateRun.config, graph, selectedImage.value, record),
              )
            : { done: false };
          const audio = await observedStep(record, 'audio', () =>
            runAudio(api, graph, inputs, record),
          );
          record('video-image-source', {
            source: !selectedImage.done
              ? 'none'
              : image.done
                ? 'supplier-generated'
                : 'probe-upload',
          });
          const video = await observedStep(record, 'video', () =>
            runVideo(api, graph, inputs, selectedImage.done, audio.done, record),
          );
          const source =
            video.done && video.value
              ? video.value
              : await seedVideo(api, privateRun.config, graph, runDirectory);
          record('video-source', {
            source: video.done && video.value ? 'supplier-video' : 'local-test-fixture',
            assetId: source,
          });
          const edits = await observedStep(record, 'video-edits', () =>
            runVideoEdits(api, privateRun.config, graph, record),
          );
          const hls = await observedStep(record, 'private-hls', () =>
            checkHls(api, privateRun.config, graph, source, record),
          );
          successful =
            image.done &&
            imageEdit.done &&
            text.done &&
            audio.done &&
            video.done &&
            Boolean(video.value) &&
            edits.done &&
            hls.done &&
            material.done;
        } finally {
          await drainResources(resources);
        }
      },
      { instanceId, instanceIds: [instanceId] },
    );
  } catch (error) {
    successful = false;
    record('failure', { errorCode: failureCode(error) });
  } finally {
    try {
      await drainResources(close);
    } catch (error) {
      successful = false;
      record('cleanup-failure', { errorCode: failureCode(error) });
    } finally {
      record('run-result', { status: successful ? 'succeeded' : 'incomplete' });
      evidence.close();
    }
  }
  console.log(
    JSON.stringify({
      status: successful ? 'succeeded' : 'incomplete',
      candidate: evidence.candidate,
    }),
  );
  if (!successful) process.exitCode = 1;
}

async function reuse(taskId: string, retainedCommit: string) {
  const task = await prepareCanvasLive(taskId, retainedCommit);
  const { dev, evidence } = task;
  const { record } = evidence;
  const initial = getGlobalDispatcher();
  const audit = auditSupplier(initial, new Map(), record, new AbortController().signal);
  let successful = false;
  try {
    const saved = await readRetainedCanvas(task);
    const runDirectory = await mkdtemp(join(dirname(evidence.path), 'canvas-reuse-'));
    const instanceId = 'mio-canvas-' + randomUUID();
    record('business-schema', { schema: saved.schema, retained: true });
    setGlobalDispatcher(audit.dispatcher);
    await withLocalTestBroker(
      async (broker) => {
        const close: Close[] = [];
        try {
          const env: NodeJS.ProcessEnv = {
            ...dev.runtime,
            MIO_ASSETS_DATABASE_URL: saved.config.databaseURL,
            RABBITMQ_URL: broker.appBrokerUrl,
            MIO_COMPUTE_BROKER_USER: broker.userA,
            MIO_COMPUTE_EXPECTED_RESULT_USER: broker.userB,
            MIO_COMPUTE_WORKER_INSTANCE_IDS: instanceId,
          };
          delete env.MIO_COMPUTE_WORKER_RESULT_USERS;
          close.push(await startProbeWorker(dev, runDirectory, broker, instanceId, record));
          const services = await openStableCanvasServices(
            env,
            undefined,
            saved.config,
            runDirectory,
            saved.materialOriginalKey,
          );
          close.push(() => services.close());
          const media = readOnlyDatabase(saved.config.databaseURL);
          close.push(() => media.end());
          const api = await serveStableCanvas(env, saved.ownerId, services, record);
          close.push(() => api.close());
          for (const execution of saved.received) {
            const read = await api.request<{ status: string; outputs: unknown[] }>(
              'retained-' + execution.operation,
              '/api/v1/canvases/' + saved.canvasId + '/executions/' + execution.id,
              200,
            );
            assert.equal(read.status, execution.status, 'CANVAS_LIVE_RETAINED_RECEIPT');
            record('retained-execution', {
              canvasId: saved.canvasId,
              executionId: execution.id,
              operation: execution.operation,
              status: read.status,
              outputs: read.outputs.length,
              errorCode: execution.error_code,
            });
          }
          const graph = await createProbeCanvas(api, record);
          const material = await observedStep(record, 'material-selection', () =>
            checkMaterialSelection(api, graph, saved.materialId, record),
          );
          const image = await observedStep(record, 'image-selection', () =>
            checkImageSelection(api, saved.config, graph, undefined, record),
          );
          const transform = image.done
            ? await observedStep(record, 'image-transform', () =>
                runImageTransform(api, saved.config, graph, image.value, record),
              )
            : { done: false as const };
          const edits = await observedStep(record, 'video-edits', async () => {
            const source = await api.request<NodeView>(
              'retained-video-binding',
              graph.canvas + '/nodes/video/results',
              201,
              'POST',
              { requestId: randomUUID(), expectedOutputVersion: 0, assetId: saved.sourceAssetId },
            );
            const state = await api.request<{ revision: number }>(
              'retained-video-state',
              graph.canvas,
              200,
            );
            for (const [operation, parameters] of [
              ['video.extract_frame', { timestampSeconds: -1, targetNodeId: 'invalid-frame' }],
              ['video.trim', { startSeconds: 2, endSeconds: 1, targetNodeId: 'invalid-trim' }],
            ] as const) {
              const requestId = randomUUID();
              const result = await api.request<{ error: { code: string } }>(
                'invalid-' + operation,
                graph.canvas + '/executions',
                400,
                'POST',
                {
                  requestId,
                  baseRevision: state.revision,
                  expectedOutputVersion: source.outputVersion,
                  nodeId: 'video',
                  operation,
                  parameters,
                },
              );
              assert.equal(result.error.code, 'BODY_INVALID', 'CANVAS_LIVE_INVALID_MEDIA_TIME');
              record('invalid-media-time', {
                requestId,
                canvasId: graph.firstCanvasId,
                operation,
                status: 400,
              });
            }
            record('video-source', {
              source: 'retained-supplier-video',
              assetId: saved.sourceAssetId,
            });
            return runVideoEdits(api, saved.config, graph, record);
          });
          const hls = edits.done
            ? await observedStep(record, 'private-hls', () =>
                checkHls(api, saved.config, graph, edits.value.trim, record),
              )
            : { done: false as const };
          if (image.done && transform.done && edits.done) {
            const outputs = [transform.value, edits.value.frame, edits.value.trim];
            const history = await media.query<{
              asset_id: string;
              prompt_null: boolean;
              canvas_holder: boolean;
              history_holder: boolean;
              source_asset_id: string | null;
            }>(
              `
            SELECT h.asset_id,h.display_prompt IS NULL AS prompt_null,
              h.source_snapshot->>'sourceAssetId' AS source_asset_id,
              EXISTS(SELECT FROM mio_asset_holders a WHERE a.owner_id=h.owner_id
                AND a.asset_id=h.asset_id AND a.holder_type='canvas:'||$2) AS canvas_holder,
              EXISTS(SELECT FROM mio_asset_holders a WHERE a.owner_id=h.owner_id
                AND a.asset_id=h.asset_id AND a.holder_type='history' AND a.holder_id=h.id::text) AS history_holder
              FROM mio_asset_history h
             WHERE h.owner_id=$1 AND h.asset_id=ANY($3::uuid[]) AND h.state='active'
          `,
              [saved.ownerId, graph.firstCanvasId, outputs],
            );
            assert(
              history.rows.length === outputs.length &&
                outputs.every((id) =>
                  history.rows.some(
                    (row) =>
                      row.asset_id === id &&
                      row.prompt_null &&
                      row.canvas_holder &&
                      row.history_holder &&
                      (id !== transform.value || row.source_asset_id === image.value.assetId),
                  ),
                ),
              'CANVAS_LIVE_EDIT_HISTORY',
            );
            record('edit-history', {
              count: outputs.length,
              nullPrompt: true,
              canvasAndHistoryHolders: true,
              transformSourceMatches: true,
            });
          }
          successful = material.done && image.done && transform.done && edits.done && hls.done;
        } finally {
          await drainResources(close);
        }
      },
      { instanceId, instanceIds: [instanceId] },
    );
  } catch (error) {
    successful = false;
    record('failure', { errorCode: failureCode(error) });
  } finally {
    setGlobalDispatcher(initial);
    const counts = audit.counts();
    record('supplier-totals', counts);
    successful = successful && Object.values(counts).every((count) => count === 0);
    record('run-result', { status: successful ? 'succeeded' : 'incomplete' });
    evidence.close();
  }
  console.log(
    JSON.stringify({
      status: successful ? 'succeeded' : 'incomplete',
      candidate: evidence.candidate,
    }),
  );
  if (!successful) process.exitCode = 1;
}

if (import.meta.main) {
  const [target, taskId, retainedCommit, ...extra] = process.argv.slice(2);
  if (process.env.MIO_RUN_LIVE_CANVAS !== 'yes') {
    console.log(JSON.stringify({ status: 'blocked', reason: 'MIO_RUN_LIVE_CANVAS_REQUIRED' }));
    process.exitCode = 1;
  } else if (
    !target ||
    (target === '--reuse' ? !taskId || !retainedCommit || extra.length : taskId)
  ) {
    console.error(
      JSON.stringify({ status: 'blocked', reason: 'CANVAS_LIVE_TASK_OR_PREFLIGHT_REQUIRED' }),
    );
    process.exitCode = 1;
  } else {
    try {
      if (target === '--preflight') await preflight();
      else if (target === '--reuse') await reuse(taskId!, retainedCommit!);
      else await live(target);
    } catch (error) {
      console.error(JSON.stringify({ status: 'blocked', reason: failureCode(error) }));
      process.exitCode = 1;
    }
  }
}
