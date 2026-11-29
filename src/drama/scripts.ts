import { HTTP_STATUS } from '@mio/foundation/http-status';
import { DramaError } from './contracts.ts';
import type { ScriptInput } from './contracts.ts';
import type { RevisionInput, RestoreInput, StructurePatch } from './script-contracts.ts';
import { editable } from './script-workspace.ts';
import type { ScriptWorkspace } from './script-workspace.ts';
import { publishStructure } from './script-publish.ts';
import type { PublishInput } from './script-contracts.ts';
import { structureFitsBudget } from './structure-limits.ts';

export class ScriptStore {
  readonly workspace: ScriptWorkspace;
  constructor(workspace: ScriptWorkspace) {
    this.workspace = workspace;
  }

  async get(ownerId: string, projectId: string) {
    const { db } = this.workspace;
    await db.project(db.pool, ownerId, projectId);
    const [workspace, structure, tasks] = await Promise.all([
      db.workspace(db.pool, projectId),
      this.workspace.structure(db.pool, projectId),
      db.pool.query<{ id: string; state: string }>(
        `SELECT id,state FROM mio_drama_tasks WHERE project_id=$1 AND state IN ('pending','running') ORDER BY created_at,id`,
        [projectId],
      ),
    ]);
    return { ...workspace, structure, sources: [], activeTasks: tasks.rows };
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
    return db.write(ownerId, (client) =>
      db.replay(client, ownerId, `structure:${projectId}`, input.requestId, input, async () => {
        const workspace = await this.workspace.lock(client, ownerId, projectId, input.baseRevision);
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
            else items[index] = { ...items[index]!, ...operation.changes };
          }
        }
        if (items.length < 1 || items.length > 10)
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
      }),
    );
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
