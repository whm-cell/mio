import { Pool } from 'pg';
import { createLogger } from '@mio/foundation/logging';
import { checkDramaSchema } from './schema.ts';
import { DramaDatabase } from './database.ts';
import { ProjectStore } from './projects.ts';
import { EpisodeStore } from './episodes.ts';
import { StyleStore } from './styles.ts';
import { CopyStore } from './copies.ts';
import type { VoiceCheck } from './contracts.ts';

export class DramaStore {
  readonly projects: ProjectStore;
  readonly episodes: EpisodeStore;
  readonly styles: StyleStore;
  readonly copies: CopyStore;
  private readonly pool: Pool;
  constructor(pool: Pool, checkVoice: VoiceCheck) {
    this.pool = pool;
    const db = new DramaDatabase(pool, checkVoice);
    this.projects = new ProjectStore(db);
    this.episodes = new EpisodeStore(db);
    this.styles = new StyleStore(db);
    this.copies = new CopyStore(db);
  }
  close(): Promise<void> {
    return this.pool.end();
  }
}

export async function createDramaStore(
  databaseURL: string,
  checkVoice: VoiceCheck,
): Promise<DramaStore | undefined> {
  const log = createLogger('app', 'drama');
  const pool = new Pool({
    connectionString: databaseURL,
    max: 3,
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
    return new DramaStore(pool, checkVoice);
  } catch (error) {
    await pool.end();
    throw error;
  }
}
