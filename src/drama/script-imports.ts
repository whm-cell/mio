import { HTTP_STATUS } from '@mio/foundation/http-status';
import { AssetError } from '../assets/contracts.ts';
import { loadDramaImportFile } from '../asset-library/project-files.ts';
import type { DramaImportKind } from '../asset-library/project-files.ts';
import type { AssetLibraryService } from '../asset-library/service.ts';
import { IMPORT_MAX_BYTES, parseScriptDocument, parseStoryboardWorkbook } from './imports/index.ts';
import type { RevisionInput } from './script-contracts.ts';
import type { ScriptWorkspace } from './script-workspace.ts';
import { editable } from './script-workspace.ts';
import { saveScriptSource } from './script-sources.ts';
import type { ImportSummary, ScriptSource } from './script-sources.ts';
import { publishStoryboardWorkbook } from './import-storyboard.ts';
import type { WorkspaceRow } from './contracts.ts';

export interface ScriptImportInput extends RevisionInput {
  readonly assetId: string;
}
type ReadDramaImport = AssetLibraryService['readDramaImport'];
type WorkbookResult = Awaited<ReturnType<typeof publishStoryboardWorkbook>>;
type ScriptImportResult = WorkspaceRow & {
  readonly source: ScriptSource;
  readonly episodes?: WorkbookResult['episodes'];
};

export class ScriptImportStore {
  private readonly workspace: ScriptWorkspace;

  constructor(workspace: ScriptWorkspace) {
    this.workspace = workspace;
  }

  async run(
    ownerId: string,
    projectId: string,
    input: ScriptImportInput,
    kind: DramaImportKind,
    read: ReadDramaImport,
  ): Promise<ScriptImportResult> {
    const { db } = this.workspace;
    const scope = `script-import:${kind}:${projectId}`;
    // Replay and preconditions are checked in a short transaction before any object I/O.
    const prior = await db.write(ownerId, async (client) => {
      const result = await db.replayed<ScriptImportResult>(
        client,
        ownerId,
        scope,
        input.requestId,
        input,
      );
      if (result !== undefined) return result;
      const workspace = await this.workspace.lock(client, ownerId, projectId, input.baseRevision);
      if (kind === 'upload') editable(workspace);
    });
    if (prior !== undefined) return prior;

    const file = await read(ownerId, projectId, input.assetId, kind, IMPORT_MAX_BYTES);
    const parsed =
      kind === 'upload'
        ? { kind, text: parseScriptDocument(file.filename, file.bytes) }
        : { kind, episodes: parseStoryboardWorkbook(file.bytes, 'project') };
    const summary: ImportSummary =
      parsed.kind === 'upload'
        ? { textBytes: Buffer.byteLength(parsed.text) }
        : {
            episodeCount: parsed.episodes.length,
            shotCount: parsed.episodes.reduce((count, episode) => count + episode.shots.length, 0),
          };

    return db.write(ownerId, (client) =>
      db.replay(client, ownerId, scope, input.requestId, input, async () => {
        const workspace = await this.workspace.lock(client, ownerId, projectId, input.baseRevision);
        if (kind === 'upload') editable(workspace);
        const current = await loadDramaImportFile(client, ownerId, projectId, input.assetId);
        if (
          current.rawKey !== file.rawKey ||
          current.filename !== file.filename ||
          current.contentType !== file.contentType ||
          current.size !== file.size
        )
          throw new AssetError(HTTP_STATUS.CONFLICT, 'ASSET_SOURCE_CHANGED');

        const source = await saveScriptSource(
          client,
          ownerId,
          projectId,
          input.assetId,
          kind,
          summary,
        );
        if (parsed.kind === 'upload') {
          const saved = await this.workspace.save(client, ownerId, projectId, {
            source: kind,
            stage: workspace.stage === 'dialogue' ? 'dialogue' : 'draft',
            text: parsed.text,
            structure: null,
          });
          return { ...saved, source };
        }

        const currentStructure = await this.workspace.structure(client, projectId);
        const { structure, episodes } = await publishStoryboardWorkbook(
          client,
          ownerId,
          projectId,
          source.id,
          currentStructure,
          parsed.episodes,
        );
        const saved = await this.workspace.save(client, ownerId, projectId, {
          source: kind,
          stage: 'published',
          text: workspace.text,
          structure,
          publish: true,
        });
        return { ...saved, source, episodes };
      }),
    );
  }
}
