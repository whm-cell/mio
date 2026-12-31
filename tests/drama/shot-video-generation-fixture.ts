import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, vi } from 'vitest';
import { AssetStore } from '../../src/assets/store.ts';
import { ShotVideoRunner } from '../../src/drama/shot-video-runner.ts';
import { generationSchemaSQL } from '../../src/generations/schema.ts';
import { SEEDANCE_ARK_V2_MODEL_IDS } from '../../src/generations/video/contracts.ts';
import { KLING_OMNI_MODEL } from '../../src/generations/video/driver-capabilities.ts';
import { createVideoInputResolver } from '../../src/generations/video/inputs.ts';
import { createVideoRunner } from '../../src/generations/video/runner.ts';
import { createVideoGenerationService } from '../../src/generations/video/service.ts';
import { VideoGenerationStore } from '../../src/generations/video/store.ts';
import { VideoSubmissionReceipts } from '../../src/generations/video/submission-receipts.ts';
import { createVideoProtocol } from '../../src/integrations/onelink/video/index.ts';
import { createMaterialUpstream } from '../../src/integrations/onelink/materials.ts';
import { createMaterialService } from '../../src/materials/service.ts';
import { createMaterialStore } from '../../src/materials/store.ts';
import { materialSchemaSQL } from '../../src/materials/schema.ts';
import { createProviderService } from '../../src/providers/service.ts';
import { createProviderStore } from '../../src/providers/store.ts';
import { legacyVideoRouteEntries } from '../../scripts/service/legacy-video-routes.ts';
import { envelope } from '../materials/fixture.ts';
import { makeAudioRouteFixture } from '../providers/fixtures/onelink-audio-route.ts';
import type { dramaFixture } from './fixture.ts';

const buildProvider = createProviderService;
type Fixture = Awaited<ReturnType<typeof dramaFixture>>;
const audioModelId = 'shot-video-test-tts';

/** Real admission, material guards, executor receipts, protocol encoding and output registration. */
export async function nativeShotVideoFixture(
  f: Fixture,
  options: {
    integrated?: boolean;
    modelId?: string;
    outputCount?: number;
    owner?: Fixture['owner'];
    durationOptions?: readonly number[];
  } = {},
) {
  const rawModelId = options.modelId ?? SEEDANCE_ARK_V2_MODEL_IDS[0];
  const kling = rawModelId === KLING_OMNI_MODEL;
  const happyhorse = rawModelId.startsWith('happyhorse-');
  const owner = options.owner ?? (await f.register());
  const actor = { userId: owner.userId, sessionId: 'native-shot-video-test' };
  const directory = await mkdtemp(join(tmpdir(), 'mio-native-shot-video-'));
  const cleanup: (() => Promise<unknown>)[] = [
    () => rm(directory, { recursive: true, force: true }),
  ];
  const close = async () => {
    for (const action of cleanup.splice(0).reverse()) await action();
  };
  try {
    await f.pool.query(generationSchemaSQL);
    await f.pool.query(materialSchemaSQL);
    const config = {
      databaseURL: f.database.url,
      masterKey: randomBytes(32),
      masterKeyId: 'native-shot-video-test',
    };
    const providers = buildProvider(
      await createProviderStore(config),
      config,
      async () => Response.json({ data: [{ id: rawModelId }, { id: audioModelId }] }),
      true,
    );
    cleanup.push(() => providers.close());
    await providers.save(actor, 0, 'synthetic-video-fixture-key');
    await providers.discover(actor);
    const { durationOptions } = options;
    const routes = legacyVideoRouteEntries([rawModelId]).map((route) =>
      durationOptions
        ? {
            ...route,
            paramSpec: {
              ...route.paramSpec,
              parameters: { ...route.paramSpec.parameters, durations: durationOptions },
            },
          }
        : route,
    );
    await providers.importRoutes([...routes, makeAudioRouteFixture(audioModelId)]);
    const modelRef = (await providers.catalog(actor, 'video')).items.find(
      (item) => item.modelId === rawModelId,
    )!.modelRef;
    const { capabilitiesVersion } = await providers.videoCapabilities(actor, modelRef);
    const groupId = 'group-20261129000000-qw123';
    const supplierAssetId = 'asset-20261129000000-qw123';
    const materialState = {
      status: 'Active',
      offline: false,
      assetType: 'Image' as 'Image' | 'Video',
    };
    const reads: string[] = [];
    const upstream = createMaterialUpstream(async (url) => {
      const requestUrl = new URL(String(url));
      if (requestUrl.pathname === '/v1/key/suppliers')
        return Response.json({
          asset_supplier_id: '33',
          only_suppliers: { [rawModelId]: ['33'] },
        });
      const action = requestUrl.searchParams.get('Action')!;
      reads.push(action);
      if (materialState.offline) throw new Error('synthetic network interruption');
      if (action === 'GetAssetGroup') return envelope(action, { Id: groupId, Name: 'fixture' });
      if (action === 'GetAsset')
        return envelope(action, {
          Id: supplierAssetId,
          GroupId: groupId,
          Name: 'character',
          AssetType: materialState.assetType,
          Status: materialState.status,
        });
      throw new Error('unexpected material operation');
    });
    const materials = createMaterialService(
      await createMaterialStore(f.database.url),
      providers,
      upstream,
    );
    cleanup.push(() => materials.close());
    const assets = new AssetStore(f.pool);
    const resolver = createVideoInputResolver(assets, {
      ...f.objects,
      materialUrl: (key) => `https://cos.invalid/${key}?signed`,
      readPrefix: async (key, etag, size, maxBytes, signal) => {
        signal.throwIfAborted();
        const object = f.stored.get(key)!;
        expect({ etag: object.etag, size: object.bytes.length }).toEqual({ etag, size });
        return object.bytes.subarray(0, maxBytes);
      },
    });
    const store = new VideoGenerationStore(f.pool);
    const executor = store.executorStore();
    cleanup.push(() => executor.close());
    await executor.startExecutor(() => {});
    const receipts = new VideoSubmissionReceipts(directory);
    cleanup.push(() => receipts.close());
    const stop = new AbortController();
    const native = createVideoGenerationService(
      store,
      () => providers,
      { signal: stop.signal, wake: () => {} },
      resolver.inspect,
      materials,
    );
    cleanup.push(() => native.close());
    const removeVideoPort = options.integrated
      ? f.installDramaVideoPort(native)
      : (() => {
          const route = vi
            .spyOn(f.drama, 'createShotVideos')
            .mockImplementation((ownerId, scope, input) =>
              f.drama.run((app) => app.shotVideos.create(ownerId, scope, input, native)),
            );
          return () => route.mockRestore();
        })();
    cleanup.push(async () => {
      removeVideoPort();
      stop.abort();
    });
    const runner = new ShotVideoRunner(f.dramaStore.shotVideos, () => native);
    const submissions: Record<string, unknown>[] = [];
    const responses: Array<'failed' | 'succeeded' | 'unknown'> = [];
    const jobs = new Map<string, 'failed' | 'succeeded'>();
    const failedOutputs = new Set<number>();
    const transport = vi.fn<typeof fetch>(async (url, init) => {
      if (init?.method === 'POST') {
        const command = JSON.parse(String(init.body)) as Record<string, unknown>;
        const id = 'fixture-video-' + (submissions.length + 1);
        submissions.push(command);
        const reply = responses.shift() ?? 'succeeded';
        if (reply === 'unknown') throw new Error('synthetic video acknowledgement lost');
        jobs.set(id, reply);
        return Response.json(
          kling
            ? { code: 0, data: { task_id: id } }
            : happyhorse
              ? { output: { task_id: id } }
              : { id },
        );
      }
      expect(init?.method).toBe('GET');
      const id = new URL(String(url)).pathname.split('/').at(-1)!;
      const status = jobs.get(id);
      expect(status).toBeDefined();
      if (happyhorse)
        return Response.json({
          output: {
            task_id: id,
            task_status: status!.toUpperCase(),
            video_url: 'https://supplier.invalid/result.mp4',
          },
        });
      if (kling)
        return Response.json({
          code: 0,
          data: {
            task_id: id,
            task_status: status === 'succeeded' ? 'succeed' : status,
            task_result: {
              videos: Array.from({ length: options.outputCount ?? 1 }, (_, index) => ({
                url: `https://supplier.invalid/result-${index}.mp4`,
              })),
            },
          },
        });
      return Response.json({
        id,
        status,
        ...(status === 'failed' ? { error: { message: '视频参考素材比例不符合要求' } } : {}),
        content: { video_url: 'https://supplier.invalid/result.mp4' },
      });
    });
    const media = f.dramaMedia;
    const runNative = createVideoRunner(
      executor,
      () => providers,
      async (row, _url, index) => {
        if (failedOutputs.has(index)) throw new Error('VIDEO_STORAGE_UNAVAILABLE');
        const assetId = randomUUID();
        const key = `mio/derived/video/${assetId}.mp4`;
        const bytes = Buffer.from('fixture verified mp4 content');
        const etag = 'verified-video-' + assetId;
        const sha256 = createHash('sha256').update(bytes).digest('hex');
        f.stored.set(key, { bytes, etag, sha256 });
        return {
          index,
          assetId,
          key,
          etag,
          sha256,
          sizeBytes: bytes.length,
          contentType: 'video/mp4',
          width: 16,
          height: 16,
          durationMs: options.durationOptions
            ? (row.command.request.parameters.durationSeconds ?? 4) * 1000
            : 4000,
          hasAudio: happyhorse,
        };
      },
      stop.signal,
      {
        protocol: createVideoProtocol,
        transport,
        materials,
        ...(media && { media }),
        materialUrl: async (_ownerId, source, signal) => {
          signal.throwIfAborted();
          return `https://cos.invalid/${source.rawKey}?signed`;
        },
        references: (row, signal) =>
          resolver.resolve(
            row.owner_id,
            row.command.inputSnapshot,
            signal,
            row.command.inputObjects,
          ),
      },
      receipts,
    );
    const advanceNative = async () => {
      // Only the test clock becomes due. The producer still uses its actual query/receipt transactions.
      await f.pool.query(
        "UPDATE mio_video_executions SET next_query_at=now()-interval '1 millisecond' WHERE phase='waiting'",
      );
      const work = await executor.claim();
      if (work !== undefined) await runNative(work);
    };
    const providerConfigId = (
      await f.pool.query<{ id: string }>('SELECT id FROM mio_provider_configs WHERE owner_id=$1', [
        actor.userId,
      ])
    ).rows[0]!.id;
    async function material() {
      const id = randomUUID();
      const group = randomUUID();
      const groupBinding = randomUUID();
      const sourceAssetId = await f.asset(actor.userId);
      await f.pool.query(
        `INSERT INTO mio_material_groups(id,owner_id,provider_type,provider_config_id,group_type,name,auth_status,state)
        VALUES($1,$2,'onelink',$3,'aigc','test','not_applicable','ready')`,
        [group, actor.userId, providerConfigId],
      );
      await f.pool.query(
        `INSERT INTO mio_material_group_bindings(
          id,owner_id,provider_type,group_id,supplier_id,upstream_group_id,state)
         VALUES($1,$2,'onelink',$3,'33',$4,'ready')`,
        [groupBinding, actor.userId, group, groupId],
      );
      await f.pool.query(
        `INSERT INTO mio_materials(id,owner_id,provider_type,group_id,source_asset_id,asset_type,name,state,registration_credential_version)
        VALUES($1,$2,'onelink',$3,$4,'image','character','active',1)`,
        [id, actor.userId, group, sourceAssetId],
      );
      await f.pool.query(
        `INSERT INTO mio_material_asset_bindings(
          id,owner_id,provider_type,material_id,group_binding_id,supplier_id,
          upstream_asset_id,upstream_status,state)
         VALUES($1,$2,'onelink',$3,$4,'33',$5,'Active','active')`,
        [randomUUID(), actor.userId, id, groupBinding, supplierAssetId],
      );
      return id;
    }
    async function voice() {
      return (
        await f.pool.query<{ id: string }>(
          `INSERT INTO mio_provider_voices(provider_id,source,upstream_id,name,descriptions,seen_seq)
         VALUES($1,'system',$2,'fixture voice','[]',1) RETURNING id`,
          [providerConfigId, randomUUID()],
        )
      ).rows[0]!.id;
    }
    return {
      owner,
      actor,
      rawModelId,
      modelRef,
      capabilitiesVersion,
      native,
      runner,
      advanceNative,
      submissions,
      responses,
      failedOutputs,
      material,
      materials,
      voice,
      materialState,
      reads,
      supplierAssetId,
      close,
      async advance() {
        if (!options.integrated) await runner.round();
        await advanceNative();
        if (!options.integrated) await runner.round();
      },
    };
  } catch (error) {
    await close();
    throw error;
  }
}
