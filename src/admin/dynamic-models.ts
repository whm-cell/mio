import { HTTP_STATUS } from '@mio/foundation/http-status';
import { createId } from '@mio/foundation/identifiers';
import type {
  PlatformModelOriginSource,
  PlatformRouteRecord,
  ProviderOperation,
} from '../providers/contracts.ts';
import {
  DYNAMIC_SCENE_REGISTRY,
  MAX_SCENE_FALLBACK_MODELS,
  sceneOperationDeclarationError,
} from '../providers/scene-routing.ts';
import type { DynamicSceneDefinition } from '../providers/scene-routing.ts';
import { AdminError } from './contracts.ts';
import type {
  AdminAccountView,
  AdminDynamicSceneModelState,
  AdminDynamicSceneView,
} from './contracts.ts';

const MAX_PG_INT32 = 2_147_483_647;

export interface DynamicSceneUpdateInput {
  readonly expectedRevision: number;
  readonly enabled: boolean;
  readonly primaryModelId: string | null;
  readonly fallbackModelIds: readonly string[];
}

function isValidRawModelId(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.isWellFormed() &&
    Buffer.byteLength(value, 'utf8') <= 256 &&
    !/[\u0000-\u001f\u007f]/.test(value)
  );
}

export function validateDynamicSceneUpdate(input: {
  expectedRevision?: unknown;
  enabled?: unknown;
  primaryModelId?: unknown;
  fallbackModelIds?: unknown;
}): DynamicSceneUpdateInput {
  if (
    typeof input.expectedRevision !== 'number' ||
    !Number.isSafeInteger(input.expectedRevision) ||
    input.expectedRevision < 0 ||
    input.expectedRevision > MAX_PG_INT32
  ) {
    throw new AdminError(HTTP_STATUS.BAD_REQUEST, 'ADMIN_INPUT_INVALID');
  }
  if (typeof input.enabled !== 'boolean') {
    throw new AdminError(HTTP_STATUS.BAD_REQUEST, 'ADMIN_INPUT_INVALID');
  }
  let primaryModelId: string | null;
  if (input.primaryModelId === null) {
    primaryModelId = null;
  } else if (isValidRawModelId(input.primaryModelId)) {
    primaryModelId = input.primaryModelId;
  } else {
    throw new AdminError(HTTP_STATUS.BAD_REQUEST, 'ADMIN_INPUT_INVALID');
  }
  if (
    !Array.isArray(input.fallbackModelIds) ||
    input.fallbackModelIds.length > MAX_SCENE_FALLBACK_MODELS
  ) {
    throw new AdminError(HTTP_STATUS.BAD_REQUEST, 'ADMIN_INPUT_INVALID');
  }
  const fallbackModelIds: string[] = [];
  const seen = new Set<string>();
  if (primaryModelId !== null) seen.add(primaryModelId);
  for (const item of input.fallbackModelIds) {
    if (!isValidRawModelId(item) || seen.has(item)) {
      throw new AdminError(HTTP_STATUS.BAD_REQUEST, 'ADMIN_INPUT_INVALID');
    }
    seen.add(item);
    fallbackModelIds.push(item);
  }
  if (input.enabled && primaryModelId === null) {
    throw new AdminError(HTTP_STATUS.BAD_REQUEST, 'ADMIN_INPUT_INVALID');
  }
  if (primaryModelId === null && fallbackModelIds.length > 0) {
    throw new AdminError(HTTP_STATUS.BAD_REQUEST, 'ADMIN_INPUT_INVALID');
  }
  return {
    expectedRevision: input.expectedRevision,
    enabled: input.enabled,
    primaryModelId,
    fallbackModelIds,
  };
}

interface SceneBindingRow {
  scene_key: string;
  enabled: boolean;
  revision: number;
  updated_by: string | null;
  updated_at: Date;
}

interface SceneModelJoinRow {
  scene_key: string;
  priority: number;
  raw_model_id: string;
  display_label: string | null;
  origin_source: PlatformModelOriginSource | null;
  user_visible: boolean | null;
  in_latest_probe: boolean | null;
  route_operation: ProviderOperation | null;
  route_json: PlatformRouteRecord | null;
}

function buildSceneView(
  scene: DynamicSceneDefinition,
  binding: SceneBindingRow | undefined,
  rows: readonly SceneModelJoinRow[],
): AdminDynamicSceneView {
  const sorted = [...rows].sort((a, b) => a.priority - b.priority);
  const primaryModelId = sorted[0]?.priority === 0 ? sorted[0].raw_model_id : null;
  const fallbackModelIds = sorted.filter((row) => row.priority > 0).map((row) => row.raw_model_id);
  const modelStates: AdminDynamicSceneModelState[] = sorted.map((row) => {
    const inLatestProbe = row.in_latest_probe === true;
    if (row.origin_source === null) {
      return {
        rawModelId: row.raw_model_id,
        displayLabel: null,
        originSource: null,
        userVisible: false,
        inLatestProbe,
        status: 'unavailable',
        reason: 'MODEL_NOT_FOUND',
      };
    }
    const route =
      row.route_operation === scene.requiredOperation && row.route_json
        ? row.route_json
        : undefined;
    const reason = sceneOperationDeclarationError(route, scene.requiredOperation);
    if (reason !== null) {
      return {
        rawModelId: row.raw_model_id,
        displayLabel: row.display_label,
        originSource: row.origin_source,
        userVisible: row.user_visible === true,
        inLatestProbe,
        status: 'unavailable',
        reason,
      };
    }
    return {
      rawModelId: row.raw_model_id,
      displayLabel: row.display_label,
      originSource: row.origin_source,
      userVisible: row.user_visible === true,
      inLatestProbe,
      status: 'ready',
    };
  });
  return {
    sceneKey: scene.sceneKey,
    label: scene.label,
    domain: scene.domain,
    requiredOperation: scene.requiredOperation,
    consumerStatus: scene.consumerStatus,
    description: scene.description,
    enabled: binding?.enabled ?? false,
    revision: binding?.revision ?? 0,
    primaryModelId,
    fallbackModelIds,
    modelStates,
    updatedBy: binding?.updated_by ?? null,
    updatedAt: binding ? binding.updated_at.toISOString() : null,
  };
}

export interface DynamicSceneQueryable {
  query<Row = Record<string, unknown>>(
    text: string,
    values?: unknown[],
  ): Promise<{ readonly rows: Row[] }>;
}

export async function readDynamicScenes(
  queryable: DynamicSceneQueryable,
  targetSceneKey?: string,
): Promise<AdminDynamicSceneView[]> {
  const scenes = targetSceneKey
    ? DYNAMIC_SCENE_REGISTRY.filter((scene) => scene.sceneKey === targetSceneKey)
    : DYNAMIC_SCENE_REGISTRY;
  if (!scenes.length) return [];
  const sceneKeys = scenes.map((scene) => scene.sceneKey);
  const sceneOps = Object.fromEntries(
    scenes.map((scene) => [scene.sceneKey, scene.requiredOperation]),
  );
  const [bindingsRes, modelsRes] = await Promise.all([
    queryable.query<SceneBindingRow>(
      `SELECT scene_key, enabled, revision, updated_by, updated_at
       FROM mio_provider_scene_bindings
       WHERE provider_type = 'onelink' AND scene_key = ANY($1::text[])`,
      [sceneKeys],
    ),
    queryable.query<SceneModelJoinRow>(
      `SELECT m.scene_key,
              m.priority,
              m.raw_model_id,
              c.display_label,
              c.origin_source,
              c.user_visible,
              b.in_latest_probe,
              r.operation AS route_operation,
              CASE WHEN r.raw_model_id IS NOT NULL THEN to_jsonb(r) ELSE NULL END AS route_json
       FROM mio_provider_scene_binding_models m
       LEFT JOIN mio_provider_catalog_models c
         ON c.provider_type = m.provider_type AND c.raw_model_id = m.raw_model_id COLLATE "C"
       LEFT JOIN mio_admin_catalog_models b
         ON b.provider_type = m.provider_type AND b.raw_model_id = m.raw_model_id COLLATE "C"
       LEFT JOIN mio_provider_model_routes r
         ON r.provider_type = m.provider_type AND r.raw_model_id = m.raw_model_id COLLATE "C"
        AND r.operation = ($2::jsonb ->> m.scene_key)
       WHERE m.provider_type = 'onelink' AND m.scene_key = ANY($1::text[])
       ORDER BY m.scene_key COLLATE "C", m.priority ASC`,
      [sceneKeys, JSON.stringify(sceneOps)],
    ),
  ]);
  const bindingMap = new Map(bindingsRes.rows.map((row) => [row.scene_key, row]));
  const modelsByScene = new Map<string, SceneModelJoinRow[]>();
  for (const row of modelsRes.rows) {
    const list = modelsByScene.get(row.scene_key) ?? [];
    list.push(row);
    modelsByScene.set(row.scene_key, list);
  }
  return scenes.map((scene) =>
    buildSceneView(scene, bindingMap.get(scene.sceneKey), modelsByScene.get(scene.sceneKey) ?? []),
  );
}

/**
 * Caller owns the transaction.
 * Lock order: mio_provider_catalog_models (C order) -> mio_provider_model_routes -> mio_provider_scene_bindings.
 */
export async function saveDynamicScene(
  client: DynamicSceneQueryable,
  actor: AdminAccountView,
  scene: DynamicSceneDefinition,
  input: DynamicSceneUpdateInput,
): Promise<AdminDynamicSceneView> {
  const orderedIds =
    input.primaryModelId !== null ? [input.primaryModelId, ...input.fallbackModelIds] : [];
  if (orderedIds.length > 0) {
    const sortedIds = [...orderedIds].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    const catalogRes = await client.query<{ raw_model_id: string }>(
      `SELECT raw_model_id FROM mio_provider_catalog_models
       WHERE provider_type = 'onelink' AND raw_model_id = ANY($1::text[])
       ORDER BY raw_model_id COLLATE "C" FOR UPDATE`,
      [sortedIds],
    );
    if (catalogRes.rows.length !== sortedIds.length) {
      throw new AdminError(HTTP_STATUS.NOT_FOUND, 'MODEL_NOT_FOUND');
    }
    if (input.enabled) {
      const routeRes = await client.query<PlatformRouteRecord>(
        `SELECT * FROM mio_provider_model_routes
         WHERE provider_type = 'onelink'
           AND raw_model_id = ANY($1::text[])
           AND operation = $2
         ORDER BY raw_model_id COLLATE "C" FOR UPDATE`,
        [sortedIds, scene.requiredOperation],
      );
      const routeMap = new Map(routeRes.rows.map((row) => [row.raw_model_id, row]));
      for (const rawModelId of orderedIds) {
        const reason = sceneOperationDeclarationError(
          routeMap.get(rawModelId),
          scene.requiredOperation,
        );
        if (reason !== null) {
          throw new AdminError(HTTP_STATUS.CONFLICT, reason);
        }
      }
    }
  }

  const existingBinding = (
    await client.query<SceneBindingRow>(
      `SELECT scene_key, enabled, revision, updated_by, updated_at
       FROM mio_provider_scene_bindings
       WHERE scene_key = $1 AND provider_type = 'onelink'
       FOR UPDATE`,
      [scene.sceneKey],
    )
  ).rows[0];
  const currentRevision = existingBinding?.revision ?? 0;
  if (currentRevision !== input.expectedRevision) {
    throw new AdminError(HTTP_STATUS.CONFLICT, 'SETTINGS_CONFLICT');
  }
  const previousModels = existingBinding
    ? (
        await client.query<{ priority: number; raw_model_id: string }>(
          `SELECT priority, raw_model_id
           FROM mio_provider_scene_binding_models
           WHERE scene_key = $1 AND provider_type = 'onelink'
           ORDER BY priority ASC`,
          [scene.sceneKey],
        )
      ).rows
    : [];
  const beforeState = existingBinding
    ? {
        enabled: existingBinding.enabled,
        revision: existingBinding.revision,
        primaryModelId: previousModels[0]?.priority === 0 ? previousModels[0].raw_model_id : null,
        fallbackModelIds: previousModels
          .filter((item) => item.priority > 0)
          .map((item) => item.raw_model_id),
      }
    : null;

  const nextRevision = currentRevision + 1;
  if (existingBinding) {
    await client.query(
      `UPDATE mio_provider_scene_bindings
       SET enabled = $2, revision = $3, updated_by = $4, updated_at = now()
       WHERE scene_key = $1 AND provider_type = 'onelink'`,
      [scene.sceneKey, input.enabled, nextRevision, actor.username],
    );
  } else {
    const inserted = await client.query<{ scene_key: string }>(
      `INSERT INTO mio_provider_scene_bindings (scene_key, provider_type, enabled, revision, updated_by)
       VALUES ($1, 'onelink', $2, 1, $3)
       ON CONFLICT (scene_key) DO NOTHING
       RETURNING scene_key`,
      [scene.sceneKey, input.enabled, actor.username],
    );
    if (!inserted.rows[0]) {
      throw new AdminError(HTTP_STATUS.CONFLICT, 'SETTINGS_CONFLICT');
    }
  }

  await client.query(
    `DELETE FROM mio_provider_scene_binding_models
     WHERE scene_key = $1 AND provider_type = 'onelink'`,
    [scene.sceneKey],
  );
  if (orderedIds.length > 0) {
    const payload = orderedIds.map((rawModelId, priority) => ({ priority, rawModelId }));
    await client.query(
      `INSERT INTO mio_provider_scene_binding_models (scene_key, priority, provider_type, raw_model_id)
       SELECT $1, item.priority, 'onelink', item."rawModelId"
       FROM jsonb_to_recordset($2::jsonb) AS item(priority smallint, "rawModelId" text)`,
      [scene.sceneKey, JSON.stringify(payload)],
    );
  }

  await client.query(
    `INSERT INTO mio_admin_audit_logs (
       id, actor_id, actor_name, action, target_id, summary, before_state, after_state
     ) VALUES ($1, $2, $3, 'dynamic_model.update', $4, $5, $6::jsonb, $7::jsonb)`,
    [
      createId(),
      actor.id,
      actor.username,
      scene.sceneKey,
      `Updated dynamic scene ${scene.sceneKey} (enabled=${input.enabled}, primary=${input.primaryModelId ?? 'none'}, fallbacks=${input.fallbackModelIds.length})`,
      beforeState ? JSON.stringify(beforeState) : null,
      JSON.stringify({
        enabled: input.enabled,
        revision: nextRevision,
        primaryModelId: input.primaryModelId,
        fallbackModelIds: input.fallbackModelIds,
      }),
    ],
  );

  const [updated] = await readDynamicScenes(client, scene.sceneKey);
  return updated!;
}
