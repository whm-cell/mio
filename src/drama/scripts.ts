import { HTTP_STATUS } from '@mio/foundation/http-status';
import { DramaError } from './contracts.ts';
import type { ScriptInput, WorkspaceRow } from './contracts.ts';
import { workspaceColumns } from './database.ts';
import { scriptSourcesQuery } from './script-sources.ts';
import type { ScriptSource } from './script-sources.ts';
import type {
  RevisionInput,
  RestoreInput,
  StructureOperation,
  StructurePatch,
} from './script-contracts.ts';
import {
  editable,
  normalizeStoredStructure,
  normalizeStructureRow,
  structureColumns,
} from './script-workspace.ts';
import { MAX_DRAMA_EPISODES } from './script-contracts.ts';
import type { ScriptWorkspace, StoredStructure, StoredStructureRow } from './script-workspace.ts';
import { publishStructure } from './script-publish.ts';
import type { PublishInput } from './script-contracts.ts';
import { structureFitsBudget } from './structure-limits.ts';

function operationForReplay(operation: StructureOperation) {
  if (operation.op !== 'add') return operation;
  const { keyPlotPoints, characters, scenes, props, cliffhanger, ...base } = operation.item;
  // Store the historical request shape when extension fields have their default empty values.
  return {
    ...operation,
    item: {
      ...base,
      ...(keyPlotPoints.length === 0 ? {} : { keyPlotPoints }),
      ...(characters.length === 0 ? {} : { characters }),
      ...(scenes.length === 0 ? {} : { scenes }),
      ...(props.length === 0 ? {} : { props }),
      ...(cliffhanger.length === 0 ? {} : { cliffhanger }),
    },
  };
}

export class ScriptStore {
  readonly workspace: ScriptWorkspace;
  constructor(workspace: ScriptWorkspace) {
    this.workspace = workspace;
  }

  async get(ownerId: string, projectId: string) {
    const { db } = this.workspace;
    const workspace = (
      await db.pool.query<
        WorkspaceRow & {
          structure: StoredStructureRow | null;
          sources: readonly ScriptSource[];
          activeTasks: readonly { id: string; state: string }[];
        }
      >(
        `SELECT ${workspaceColumns},
          (SELECT row_to_json(structure) FROM (
            SELECT ${structureColumns} FROM mio_drama_structures WHERE project_id=w.project_id
          ) structure) AS structure,
          COALESCE((SELECT jsonb_agg(source) FROM (
            ${scriptSourcesQuery} WHERE s.project_id=w.project_id AND s.episode_id IS NULL ORDER BY s.import_order DESC LIMIT 1
          ) source),'[]') AS sources,
          COALESCE((SELECT jsonb_agg(jsonb_build_object('id',id,'state',state) ORDER BY created_at,id)
            FROM mio_drama_tasks WHERE project_id=w.project_id AND state IN ('pending','running')),'[]') AS "activeTasks"
        FROM mio_drama_script_workspaces w WHERE owner_id=$1 AND project_id=$2`,
        [ownerId, projectId],
      )
    ).rows[0];
    if (!workspace) throw new DramaError(HTTP_STATUS.NOT_FOUND, 'PROJECT_NOT_FOUND');
    return { ...workspace, structure: normalizeStructureRow(workspace.structure) };
  }

  text(ownerId: string, projectId: string, input: ScriptInput) {
    const { db } = this.workspace;
    return db.write(ownerId, (client) =>
      db.replay(
        client,
        ownerId,
        `workspace-text:${projectId}`,
        input.requestId,
        input,
        async () => {
          const workspace = await this.workspace.lock(
            client,
            ownerId,
            projectId,
            input.baseRevision,
          );
          editable(workspace);
          return this.workspace.save(client, ownerId, projectId, {
            text: input.text,
            stage: workspace.stage === 'dialogue' ? 'dialogue' : 'draft',
            source: 'manual',
            structure: null,
          });
        },
      ),
    );
  }

  async structure(ownerId: string, projectId: string) {
    const { db } = this.workspace;
    await db.project(db.pool, ownerId, projectId);
    return this.workspace.requireStructure(db.pool, projectId);
  }

  patch(ownerId: string, projectId: string, input: StructurePatch) {
    const { db } = this.workspace;
    const request = {
      requestId: input.requestId,
      baseRevision: input.baseRevision,
      operations: input.operations.map(operationForReplay),
    };
    return db.write(ownerId, async (client) => {
      const result = await db.replay<WorkspaceRow & { structure: StoredStructure }>(
        client,
        ownerId,
        `structure:${projectId}`,
        input.requestId,
        request,
        async () => {
          const workspace = await this.workspace.lock(
            client,
            ownerId,
            projectId,
            input.baseRevision,
          );
          editable(workspace);
          const current = await this.workspace.requireStructure(client, projectId);
          let items = [...current.data.items];
          for (const operation of input.operations) {
            if (operation.op === 'add') {
              if (
                items.some((item) => item.itemId === operation.item.itemId) ||
                operation.index > items.length
              )
                throw new DramaError(HTTP_STATUS.CONFLICT, 'STRUCTURE_ITEM_CONFLICT');
              items.splice(operation.index, 0, operation.item);
            } else if (operation.op === 'reorder') {
              const byId = new Map(items.map((item) => [item.itemId, item]));
              if (
                operation.itemIds.length !== items.length ||
                new Set(operation.itemIds).size !== items.length ||
                operation.itemIds.some((id) => !byId.has(id))
              )
                throw new DramaError(HTTP_STATUS.CONFLICT, 'STRUCTURE_ORDER_CONFLICT');
              items = operation.itemIds.map((id) => byId.get(id)!);
            } else {
              const index = items.findIndex((item) => item.itemId === operation.itemId);
              if (index === -1)
                throw new DramaError(HTTP_STATUS.NOT_FOUND, 'STRUCTURE_ITEM_NOT_FOUND');
              if (operation.op === 'remove') items.splice(index, 1);
              else {
                const { changes } = operation;
                const prior = items[index]!;
                items[index] = {
                  ...prior,
                  ...(changes.keyPlotPoints === undefined ||
                  prior.summary !== prior.keyPlotPoints.join('、')
                    ? {}
                    : { summary: changes.keyPlotPoints.join('、') }),
                  ...changes,
                };
              }
            }
          }
          if (items.length < 1 || items.length > MAX_DRAMA_EPISODES)
            throw new DramaError(HTTP_STATUS.CONFLICT, 'STRUCTURE_EPISODE_LIMIT');
          const structure = { ...current.data, items };
          if (!structureFitsBudget(structure))
            throw new DramaError(HTTP_STATUS.PAYLOAD_TOO_LARGE, 'STRUCTURE_TOO_LARGE');
          const saved = await this.workspace.save(client, ownerId, projectId, {
            text: workspace.text,
            stage: 'structured',
            source: 'manual',
            structure,
          });
          return { ...saved, structure };
        },
      );
      return { ...result, structure: normalizeStoredStructure(result.structure)! };
    });
  }

  publish(ownerId: string, projectId: string, input: PublishInput) {
    return publishStructure(this.workspace, ownerId, projectId, input);
  }

  reopen(ownerId: string, projectId: string, input: RevisionInput) {
    const { db } = this.workspace;
    return db.write(ownerId, (client) =>
      db.replay(client, ownerId, `reopen:${projectId}`, input.requestId, input, async () => {
        const workspace = await this.workspace.lock(client, ownerId, projectId, input.baseRevision);
        const current = await this.workspace.structure(client, projectId);
        return this.workspace.save(client, ownerId, projectId, {
          text: workspace.text,
          stage: 'dialogue',
          source: 'manual',
          structure: current?.data ?? null,
        });
      }),
    );
  }

  revisions(ownerId: string, projectId: string) {
    return this.workspace.revisions(ownerId, projectId);
  }
  async revision(ownerId: string, projectId: string, revisionId: string) {
    const { db } = this.workspace;
    await db.project(db.pool, ownerId, projectId);
    return this.workspace.revision(db.pool, ownerId, projectId, revisionId);
  }

  restore(ownerId: string, projectId: string, input: RestoreInput) {
    const { db } = this.workspace;
    return db.write(ownerId, (client) =>
      db.replay(client, ownerId, `restore:${projectId}`, input.requestId, input, async () => {
        await this.workspace.lock(client, ownerId, projectId, input.baseRevision);
        const prior = await this.workspace.revision(client, ownerId, projectId, input.revisionId);
        return this.workspace.save(client, ownerId, projectId, {
          text: prior.text,
          stage: prior.structure === null ? 'dialogue' : 'structured',
          source: prior.source,
          structure: prior.structure,
          restoredFrom: prior.id,
        });
      }),
    );
  }
}
