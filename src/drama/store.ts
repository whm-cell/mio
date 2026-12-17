import { Pool } from 'pg';
import { createLogger } from '@mio/foundation/logging';
import { checkDramaSchema } from './schema.ts';
import { DramaDatabase } from './database.ts';
import { ProjectStore } from './projects.ts';
import { EpisodeStore } from './episodes.ts';
import { StyleStore } from './styles.ts';
import { CopyStore } from './copies.ts';
import type { VoiceCheck } from './contracts.ts';
import { ScriptWorkspace } from './script-workspace.ts';
import { ScriptStore } from './scripts.ts';
import { ScriptImportStore } from './script-imports.ts';
import { StoryboardStore } from './storyboard-store.ts';
import { StoryboardEditor } from './storyboard-editor.ts';
import { StoryboardTaskStore } from './storyboard-tasks.ts';
import { ShotMediaStore } from './shot-media.ts';
import { ShotMediaEdits } from './shot-media-edits.ts';
import { ShotVideoStore } from './shot-videos.ts';
import { CompositionStore } from './composition-store.ts';
import { CompositionMediaStore } from './composition-media.ts';
import { JianyingExports } from './jianying-exports.ts';
import { DramaTaskStore } from './tasks.ts';
import { DramaDialogue } from './dialogue.ts';
import { SubjectStore } from './subjects.ts';
import { SubjectMediaStore } from './subject-media.ts';
import { SubjectTaskStore } from './subject-tasks.ts';
import { SubjectImageStore } from './subject-images.ts';
import type { MaterialCheck } from './subject-contracts.ts';
import { DramaError } from './contracts.ts';
import { HTTP_STATUS } from '@mio/foundation/http-status';

const dramaPoolSize = 12;

const unavailableMaterial: MaterialCheck = async () => {
  throw new DramaError(HTTP_STATUS.SERVICE_UNAVAILABLE, 'MATERIAL_UNAVAILABLE');
};

export class DramaStore {
  readonly projects: ProjectStore;
  readonly episodes: EpisodeStore;
  readonly styles: StyleStore;
  readonly copies: CopyStore;
  readonly scripts: ScriptStore;
  readonly scriptImports: ScriptImportStore;
  readonly storyboards: StoryboardStore;
  readonly storyboardEditor: StoryboardEditor;
  readonly storyboardTasks: StoryboardTaskStore;
  readonly shotMedia: ShotMediaStore;
  readonly shotMediaEdits: ShotMediaEdits;
  readonly shotVideos: ShotVideoStore;
  readonly compositions: CompositionStore;
  readonly compositionMedia: CompositionMediaStore;
  readonly jianyingExports: JianyingExports;
  readonly tasks: DramaTaskStore;
  readonly dialogue: DramaDialogue;
  readonly subjects: SubjectStore;
  readonly subjectMedia: SubjectMediaStore;
  readonly subjectTasks: SubjectTaskStore;
  readonly subjectImages: SubjectImageStore;
  private readonly pool: Pool;
  constructor(
    pool: Pool,
    checkVoice: VoiceCheck,
    checkMaterial: MaterialCheck = unavailableMaterial,
  ) {
    this.pool = pool;
    const db = new DramaDatabase(pool, checkVoice);
    this.projects = new ProjectStore(db);
    this.episodes = new EpisodeStore(db);
    this.styles = new StyleStore(db);
    this.copies = new CopyStore(db);
    const workspace = new ScriptWorkspace(db);
    this.scripts = new ScriptStore(workspace);
    this.scriptImports = new ScriptImportStore(workspace);
    this.storyboards = new StoryboardStore(db);
    this.storyboardEditor = new StoryboardEditor(this.storyboards);
    this.storyboardTasks = new StoryboardTaskStore(this.storyboards);
    this.shotMedia = new ShotMediaStore(this.storyboards);
    this.shotMediaEdits = new ShotMediaEdits(this.storyboards);
    this.shotVideos = new ShotVideoStore(this.storyboards);
    this.compositions = new CompositionStore(db);
    this.compositionMedia = new CompositionMediaStore(this.compositions);
    this.jianyingExports = new JianyingExports(this.compositions, this.storyboards);
    this.tasks = new DramaTaskStore(workspace);
    this.dialogue = new DramaDialogue(workspace);
    this.subjects = new SubjectStore(db, checkMaterial);
    this.subjectMedia = new SubjectMediaStore(this.subjects);
    this.subjectTasks = new SubjectTaskStore(this.subjects);
    this.subjectImages = new SubjectImageStore(this.subjects);
  }
  close(): Promise<void> {
    return this.pool.end();
  }
}

export async function createDramaStore(
  databaseURL: string,
  checkVoice: VoiceCheck,
  checkMaterial: MaterialCheck = unavailableMaterial,
): Promise<DramaStore | undefined> {
  const log = createLogger('app', 'drama');
  const pool = new Pool({
    connectionString: databaseURL,
    // Four structured tasks can hold sessions alongside dispatch, export and HTTP reads.
    max: dramaPoolSize,
    connectionTimeoutMillis: 5000,
    statement_timeout: 5000,
    query_timeout: 8000,
    application_name: 'mio-drama',
  });
  pool.on('error', () => log.error('DRAMA_DATABASE_CONNECTION_ERROR'));
  try {
    const installed = await pool.query<{ installed: boolean }>(
      "SELECT to_regclass('mio_drama_projects') IS NOT NULL AS installed",
    );
    if (!installed.rows[0]!.installed) {
      await pool.end();
      return;
    }
    await checkDramaSchema(pool);
    return new DramaStore(pool, checkVoice, checkMaterial);
  } catch (error) {
    await pool.end();
    throw error;
  }
}
