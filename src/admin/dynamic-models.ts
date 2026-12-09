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
  priority: number;
  raw_model_id: string;
  display_label: string | null;
  origin_source: PlatformModelOriginSource | null;
  user_visible: boolean | null;
  in_latest_probe: boolean | null;
}

type SceneBindingReadRow = Omit<SceneBindingRow, 'updated_at'> & {
  updated_at: string;
} & (SceneModelJoinRow | { raw_model_id: null });

function buildSceneView(
  scene: DynamicSceneDefinition,
  rows: readonly SceneBindingReadRow[],
  modelRoutes: ReadonlyMap<string, PlatformRouteRecord> | undefined,
): AdminDynamicSceneView {
  const binding = rows[0];
  const models = rows.filter((row) => row.raw_model_id !== null);
  const primaryModelId = models[0]?.priority === 0 ? models[0].raw_model_id : null;
  const fallbackModelIds = models.filter((row) => row.priority > 0).map((row) => row.raw_model_id);
  const modelStates: AdminDynamicSceneModelState[] = models.map((row) => {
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
    const reason = sceneOperationDeclarationError(modelRoutes?.get(row.raw_model_id), scene);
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
    eligibleModelIds: Array.from(modelRoutes?.values() ?? [])
      .filter((route) => sceneOperationDeclarationError(route, scene) === null)
      .map((route) => route.raw_model_id),
    modelStates,
    updatedBy: binding?.updated_by ?? null,
    updatedAt: binding ? new Date(binding.updated_at).toISOString() : null,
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
  const sceneOps = [...new Set(scenes.map((scene) => scene.requiredOperation))];
  // The binding revision, model order and eligible routes describe one snapshot.
  const { rows } = await queryable.query<{
    bindings: SceneBindingReadRow[];
    routes: PlatformRouteRecord[];
  }>(
    `WITH bindings AS (
     SELECT b.scene_key, b.enabled, b.revision, b.updated_by, b.updated_at,
            m.priority, m.raw_model_id, c.display_label, c.origin_source, c.user_visible,
            p.in_latest_probe
     FROM mio_provider_scene_bindings b
     LEFT JOIN mio_provider_scene_binding_models m
       ON m.scene_key = b.scene_key AND m.provider_type = b.provider_type
     LEFT JOIN mio_provider_catalog_models c
       ON c.provider_type = m.provider_type AND c.raw_model_id = m.raw_model_id COLLATE "C"
     LEFT JOIN mio_admin_catalog_models p
       ON p.provider_type = m.provider_type AND p.raw_model_id = m.raw_model_id COLLATE "C"
     WHERE b.provider_type = 'onelink' AND b.scene_key = ANY($1::text[])
    )
    SELECT
      COALESCE((SELECT jsonb_agg(b ORDER BY b.scene_key COLLATE "C", b.priority)
        FROM bindings b), '[]') AS bindings,
      COALESCE((SELECT jsonb_agg(r ORDER BY r.raw_model_id COLLATE "C")
        FROM mio_provider_catalog_models c
        JOIN mio_provider_model_routes r USING (provider_type, raw_model_id)
        WHERE c.provider_type = 'onelink' AND r.operation = ANY($2::text[])), '[]') AS routes`,
    [sceneKeys, sceneOps],
  );
  const { bindings, routes } = rows[0]!;
  const rowsByScene = new Map<string, SceneBindingReadRow[]>();
  for (const row of bindings) {
    const list = rowsByScene.get(row.scene_key) ?? [];
    list.push(row);
    rowsByScene.set(row.scene_key, list);
  }
  const routesByOperation = new Map<ProviderOperation, Map<string, PlatformRouteRecord>>();
  for (const route of routes) {
    const byModel = routesByOperation.get(route.operation) ?? new Map();
    byModel.set(route.raw_model_id, route);
    routesByOperation.set(route.operation, byModel);
  }
  return scenes.map((scene) =>
    buildSceneView(
      scene,
      rowsByScene.get(scene.sceneKey) ?? [],
      routesByOperation.get(scene.requiredOperation),
    ),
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
        const reason = sceneOperationDeclarationError(routeMap.get(rawModelId), scene);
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
