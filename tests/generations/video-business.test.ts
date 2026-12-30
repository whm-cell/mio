import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { expect, it, vi } from 'vitest';
import { legacyVideoRouteEntries } from '../../scripts/service/legacy-video-routes.ts';
import { AccountDomainStore } from '../../src/account-deletion/domain-store.ts';
import { assetSchemaSQL } from '../../src/assets/schema.ts';
import { generationSchemaSQL } from '../../src/generations/schema.ts';
import { transaction } from '../../src/generations/transaction.ts';
import type { VideoBusinessCreateRequest } from '../../src/generations/video/business.ts';
import { createVideoGenerationService } from '../../src/generations/video/service.ts';
import { VideoGenerationStore } from '../../src/generations/video/store.ts';
import { createMaterialUpstream } from '../../src/integrations/onelink/materials.ts';
import { deleteMaterialAccount } from '../../src/materials/account-deletion.ts';
import { MaterialAuthStore } from '../../src/materials/auth-store.ts';
import { materialSchemaSQL } from '../../src/materials/schema.ts';
import { createMaterialService } from '../../src/materials/service.ts';
import { MaterialStore } from '../../src/materials/store.ts';
import type { VideoAdmissionSnapshot } from '../../src/providers/contracts.ts';
import type { ProviderService } from '../../src/providers/service.ts';
import { authDatabase } from '../support/auth-database.ts';

const owner = { userId: 'video-owner', sessionId: 'video-session' };
const other = { userId: 'other-video-owner', sessionId: 'other-video-session' };
const upstreamAsset = 'asset-20261130000000-Cert1';
const upstreamGroup = 'group-20261130000000-Cert1';
const modelId = 'doubao-seedance-2-0';
const modelRef = 'onelink:model:00000000-0000-4000-8000-000000000014';
const version = 'fixture-capabilities';

async function withFixture<T>(
  check: (fixture: Awaited<ReturnType<typeof createFixture>>) => Promise<T>,
) {
  const fixture = await createFixture();
  try {
    return await check(fixture);
  } finally {
    await fixture.close();
  }
}

async function createFixture() {
  const db = await authDatabase();
  const pool = new Pool({ connectionString: db.url });
  try {
    await pool.query(assetSchemaSQL + generationSchemaSQL + materialSchemaSQL);
    const groupId = randomUUID();
    const materialId = randomUUID();
    const groupBindingId = randomUUID();
    const providerConfigId = randomUUID();
    await pool.query(
      `INSERT INTO mio_material_groups(id,owner_id,provider_type,provider_config_id,
      group_type,name,auth_status,state)
      VALUES($1,$2,'onelink',$3,'aigc','group','not_applicable','ready')`,
      [groupId, owner.userId, providerConfigId],
    );
    await pool.query(
      `INSERT INTO mio_material_group_bindings(id,owner_id,provider_type,group_id,supplier_id,upstream_group_id,state)
       VALUES($1,$2,'onelink',$3,'33',$4,'ready')`,
      [groupBindingId, owner.userId, groupId, upstreamGroup],
    );
    await pool.query(
      `INSERT INTO mio_materials(id,owner_id,provider_type,group_id,asset_type,
      name,state,upstream_status,registration_credential_version)
      VALUES($1,$2,'onelink',$3,'image','material','active','Active',1)`,
      [materialId, owner.userId, groupId],
    );
    await pool.query(
      `INSERT INTO mio_material_asset_bindings(id,owner_id,provider_type,material_id,group_binding_id,supplier_id,upstream_asset_id,upstream_status,state)
       VALUES($1,$2,'onelink',$3,$4,'33',$5,'Active','active')`,
      [randomUUID(), owner.userId, materialId, groupBindingId, upstreamAsset],
    );
    const declaration = legacyVideoRouteEntries([modelId])[0]!;
    const snapshot: VideoAdmissionSnapshot = {
      providerConfigId,
      credentialVersion: 1,
      credential: { cipherFormat: 1, masterKeyId: '', nonce: '', ciphertext: '', authTag: '' },
      modelRef,
      modelId,
      modelKey: 'seedance',
      modelName: '动态画面',
      vendor: declaration.vendor,
      profile: declaration.driver,
      route: { ...declaration, requestDefaults: {}, outputSpec: {} },
      defaultVideoWatermark: false,
      providerRevision: 1,
      catalogVersion: 1,
      adaptationVersion: 1,
      capabilitiesVersion: version,
    };
    const videoAdmission = vi.fn(async () => ({
      capabilitiesVersion: version,
      available: true,
      supportedModes: snapshot.route.paramSpec.supportedModes,
      snapshot: () => snapshot,
    }));
    const store = new VideoGenerationStore(pool);
    const materialStore = new MaterialStore(pool, new MaterialAuthStore(pool), false);
    const actions: string[] = [];
    let upstreamState = 'Active';
    const upstream = createMaterialUpstream(async (url, options) => {
      if (new URL(String(url)).pathname === '/v1/key/suppliers')
        return Response.json({ asset_supplier_id: '33', only_suppliers: { [modelId]: ['33'] } });
      const action = new URL(String(url)).searchParams.get('Action')!;
      actions.push(action);
      expect(String(options?.body)).toContain(
        action === 'GetAssetGroup' ? upstreamGroup : upstreamAsset,
      );
      const response = { Action: action, Version: '2024-01-01', Service: 'ark' };
      if (action === 'GetAssetGroup') {
        return Response.json({ ResponseMetadata: response, Result: { Id: upstreamGroup } });
      }
      expect(action).toBe('GetAsset');
      if (upstreamState === 'offline') throw new TypeError('fixture network error');
      if (upstreamState === 'gone' || upstreamState === 'inconsistent')
        return Response.json(
          {
            ResponseMetadata: { ...response, Error: { Code: 'ResourceNotFound' } },
            ...(upstreamState === 'gone' ? {} : { Result: { Id: upstreamAsset } }),
          },
          { status: 404 },
        );
      if (upstreamState === 'forbidden')
        return Response.json(
          {
            ResponseMetadata: { ...response, Error: { Code: 'Forbidden' } },
          },
          { status: 403 },
        );
      return Response.json({
        ResponseMetadata: response,
        Result: {
          Id: upstreamAsset,
          GroupId: upstreamGroup,
          AssetType: 'Image',
          Name: 'material',
          Status: upstreamState,
        },
      });
    });
    const materials = createMaterialService(
      materialStore,
      {
        snapshotAccount: async () => snapshot,
        openAccountSnapshot: () => 'fixture-key',
      },
      upstream,
    );
    const native = createVideoGenerationService(
      store,
      () => ({ videoAdmission }) as unknown as ProviderService,
      { signal: new AbortController().signal, wake: vi.fn() },
      undefined,
      materials,
    );
    const request = (): VideoBusinessCreateRequest => ({
      requestId: randomUUID(),
      modelRef,
      expectedCapabilitiesVersion: version,
      parameters: {
        mode: 'full',
        prompt: '',
        references: [{ materialId }],
      },
      providerPrompt: '内部口播台词',
      history: {
        context: { projectId: randomUUID(), contextType: 'drama_shot', contextId: randomUUID() },
        sourceLabel: '镜头生视频',
        sourceSnapshot: {},
      },
    });
    return {
      pool,
      store,
      materials,
      native,
      actions,
      request,
      materialId,
      groupId,
      videoAdmission,
      setStatus: (value: string) => {
        upstreamState = value;
      },
      async close() {
        await native.close();
        await materials.close();
        await db.close();
      },
    };
  } catch (error) {
    await pool.end();
    await db.close();
    throw error;
  }
}

it('reserves one observation across two shots and takes over the exact input in the video transaction', () =>
  withFixture(async (f) => {
    const first = f.request();
    const second = f.request();
    await expect(f.native.admissionForBusiness(owner, modelRef, version, 'full')).resolves.toEqual({
      modelName: '动态画面',
      certifiedImages: true,
      certifiedVideos: true,
      referenceAudio: true,
      referenceAudioLimits: {
        maxAudios: 3,
        maxInputs: 15,
        requiresVisual: true,
        minDurationMs: 2000,
        maxDurationMs: 15_000,
        contentTypes: ['audio/mpeg', 'audio/wav'],
        maxTotalDurationMs: 15_000,
      },
    });
    await expect(f.native.preflightForBusiness(other, [first])).rejects.toMatchObject({
      status: 404,
      code: 'MATERIAL_NOT_FOUND',
    });
    expect(f.actions).toEqual([]);
    const verified = await f.native.preflightForBusiness(owner, [first, second]);
    expect(f.actions).toEqual([]);
    const frozen = JSON.parse(JSON.stringify(verified)) as typeof verified;
    await transaction(f.pool, (client) =>
      f.native.reserveForBusiness(client, owner, [first, second], frozen),
    );
    await expect(
      f.materials.remove(owner, 'material', f.materialId, randomUUID(), 1, 'local'),
    ).rejects.toMatchObject({ status: 409, code: 'RESOURCE_IN_USE' });
    await expect(
      f.materials.remove(owner, 'group', f.groupId, randomUUID(), 1, 'upstream', true),
    ).rejects.toMatchObject({ status: 409, code: 'RESOURCE_IN_USE' });
    const { job } = await f.native.createForBusiness(owner, first, frozen);
    expect(job.effectiveParameters.prompt).toBe('');
    expect(job.inputSnapshot).toEqual([]);
    expect(JSON.stringify(job)).not.toContain(upstreamAsset);
    expect(JSON.stringify(job)).not.toContain(first.providerPrompt);
    const execution = f.store.executorStore();
    const claim = (await execution.claim())!;
    expect(claim.command.certifiedImages).toEqual([
      {
        index: 0,
        materialId: f.materialId,
        upstreamAssetId: null,
        mediaType: 'image',
      },
    ]);
    expect(claim.command.providerPrompt).toBe(first.providerPrompt);
    expect(
      await execution.saveMaterialPrep(claim, {
        supplierId: '33',
        deadlineAt: new Date(Date.now() + 75_000).toISOString(),
        healedMaterialIds: [],
      }),
    ).toBe(true);
    expect(await execution.submitting(claim)).toBe(true);
    expect(claim.command.certifiedImages?.[0]?.upstreamAssetId).toBe(upstreamAsset);
    await transaction(f.pool, (client) =>
      f.native.releaseForBusiness(client, owner, [first.requestId, second.requestId]),
    );
    await expect(
      f.materials.remove(owner, 'material', f.materialId, randomUUID(), 1, 'local'),
    ).rejects.toMatchObject({ status: 409, code: 'RESOURCE_IN_USE' });
    await execution.terminal(claim, 'rejected', 'VIDEO_UPSTREAM_REJECTED', null);
    await expect(
      f.materials.remove(owner, 'material', f.materialId, randomUUID(), 1, 'local'),
    ).resolves.toMatchObject({ material: { state: 'deleted' } });
    await expect(f.native.findByRequest(other, first.requestId)).resolves.toBeNull();
    f.videoAdmission.mockRejectedValueOnce(
      new Error('acceptance replay must look up the original job'),
    );
    await expect(f.native.createForBusiness(owner, first, frozen)).resolves.toMatchObject({
      created: false,
      job: { id: job.id, state: 'rejected' },
    });
    await expect(
      f.native.createForBusiness(owner, { ...first, providerPrompt: '不同台词' }, frozen),
    ).rejects.toMatchObject({ status: 409, code: 'REQUEST_CONFLICT' });
    expect(f.actions).toEqual([]);
  }));

it('uses local material identity during admission and protects unknown submissions', () =>
  withFixture(async (f) => {
    const request = f.request();
    for (const upstream of [
      'Rejected',
      'gone',
      'offline',
      'forbidden',
      'inconsistent',
      'Unrecognized',
    ]) {
      f.setStatus(upstream);
      await expect(f.native.preflightForBusiness(owner, [request])).resolves.toMatchObject({
        expectedCapabilitiesVersion: version,
        materials: [expect.objectContaining({ materialId: f.materialId, sourceAssetId: null })],
      });
    }
    expect(f.actions).toEqual([]);
    await expect(
      f.native.preflightForBusiness(owner, [{ ...request, expectedCapabilitiesVersion: 'older' }]),
    ).rejects.toMatchObject({ status: 409, code: 'VIDEO_CAPABILITIES_STALE' });
    expect((await f.pool.query('SELECT state FROM mio_materials')).rows).toEqual([
      { state: 'active' },
    ]);
    expect((await f.pool.query('SELECT * FROM mio_material_references')).rows).toEqual([]);
    f.setStatus('Active');
    const verified = await f.native.preflightForBusiness(owner, [request]);
    await transaction(f.pool, (client) =>
      f.native.reserveForBusiness(client, owner, [request], verified),
    );
    const { job } = await f.native.createForBusiness(owner, request, verified);
    const execution = f.store.executorStore();
    const claim = (await execution.claim())!;
    expect(
      await execution.saveMaterialPrep(claim, {
        supplierId: '33',
        deadlineAt: new Date(Date.now() + 75_000).toISOString(),
        healedMaterialIds: [],
      }),
    ).toBe(true);
    expect(await execution.submitting(claim)).toBe(true);
    await execution.terminal(claim, 'unknown', 'VIDEO_SUBMISSION_UNKNOWN', null);
    await expect(
      f.materials.remove(owner, 'material', f.materialId, randomUUID(), 1, 'local'),
    ).rejects.toMatchObject({ status: 409, code: 'RESOURCE_IN_USE' });
    const deletion = new AccountDomainStore(f.pool);
    await expect(deleteMaterialAccount(deletion, owner.userId)).resolves.toEqual({
      done: true,
      remaining: 0,
    });
    expect((await f.pool.query('SELECT * FROM mio_material_references')).rows).toEqual([]);
    await expect(f.native.findByRequest(owner, request.requestId)).resolves.toMatchObject({
      id: job.id,
      state: 'unknown',
    });
  }));
