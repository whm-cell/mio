import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { expect, it, onTestFinished } from 'vitest';
import { authDatabase } from '../support/auth-database.ts';
import { assetSchemaSQL } from '../../src/assets/schema.ts';
import { dramaSchemaSQL, checkDramaSchema } from '../../src/drama/schema.ts';
import { createDramaStore, DramaStore } from '../../src/drama/store.ts';
import { createDramaService } from '../../src/drama/service.ts';
import { AccountDomainStore } from '../../src/account-deletion/domain-store.ts';
import {
  accountDeletionDomainNames,
  accountClosureTables,
} from '../../src/account-deletion/domain-schema.ts';
import { deleteDramaAccount } from '../../src/drama/account-deletion.ts';

async function schemaFixture() {
  const database = await authDatabase();
  onTestFinished(() => database.close());
  const pool = new Pool({ connectionString: database.url });
  onTestFinished(() => pool.end());
  await pool.query(assetSchemaSQL);
  return { database, pool };
}

it('discovers uninstalled drama without DDL and checks migrated columns/fences in a read-only transaction', async () => {
  const f = await schemaFixture();
  expect(await createDramaStore(f.database.url, async () => {})).toBeUndefined();
  expect(
    (await f.pool.query("SELECT to_regclass('mio_drama_projects') AS table_name")).rows[0]!
      .table_name,
  ).toBeNull();
  await f.pool.query(dramaSchemaSQL);
  const id = (
    await f.pool.query<{ id: string }>(`INSERT INTO mio_visual_styles(owner_id,name,profile)
    VALUES('schema-owner','水彩','柔和') RETURNING id`)
  ).rows[0]!.id;
  await f.pool.query(dramaSchemaSQL);
  expect((await f.pool.query('SELECT id,name FROM mio_visual_styles')).rows).toEqual([
    { id, name: '水彩' },
  ]);
  const client = await f.pool.connect();
  try {
    await client.query('BEGIN READ ONLY');
    await checkDramaSchema(client);
    await client.query('ROLLBACK');
    await client.query('DROP TRIGGER mio_closed_account_write ON mio_drama_requests');
    await expect(checkDramaSchema(client)).rejects.toThrow('DRAMA_SCHEMA');
    expect(
      (
        await client.query(`SELECT 1 FROM pg_trigger WHERE tgrelid='mio_drama_requests'::regclass
      AND tgname='mio_closed_account_write'`)
      ).rowCount,
    ).toBe(0);
    await client.query(dramaSchemaSQL);
    await client.query('ALTER TABLE mio_drama_operations DROP COLUMN error_code');
    await expect(checkDramaSchema(client)).rejects.toMatchObject({ code: '42703' });
  } finally {
    client.release();
  }
});

it('fences every owned table after closure and bounds cleanup without parent cascades bypassing the batch', async () => {
  const f = await schemaFixture();
  await f.pool.query(dramaSchemaSQL);
  const owner = randomUUID(),
    other = randomUUID();
  const project = (
    await f.pool.query<{ id: string }>(
      `INSERT INTO mio_drama_projects(owner_id,name,aspect_ratio,creation_mode,visual_style,language)
    VALUES($1,'销户项目','16:9','dialogue','水彩','zh-CN'),($2,'保留项目','1:1','narration','水彩','zh-CN') RETURNING id`,
      [owner, other],
    )
  ).rows[0]!.id;
  await f.pool.query('INSERT INTO mio_drama_script_workspaces(owner_id,project_id) VALUES($1,$2)', [
    owner,
    project,
  ]);
  await f.pool.query(
    `INSERT INTO mio_drama_episodes(owner_id,project_id,episode_number,title)
    SELECT $1,$2,n,'分集' FROM generate_series(1,205) n`,
    [owner, project],
  );
  await f.pool.query(
    `INSERT INTO mio_visual_styles(owner_id,name,profile) SELECT $1,'风格','正文' FROM generate_series(1,150)`,
    [owner],
  );
  await f.pool.query(
    `INSERT INTO mio_drama_requests(owner_id,scope,request_id,input,response)
    SELECT $1,'create',gen_random_uuid(),'{}','{}' FROM generate_series(1,150)`,
    [owner],
  );
  await f.pool.query(
    `INSERT INTO mio_drama_operations(owner_id,source_project_id,project_id,snapshot)
    SELECT $1,$2,gen_random_uuid(),'{}' FROM generate_series(1,150)`,
    [owner, project],
  );
  await f.pool.query(
    `INSERT INTO mio_drama_tasks(owner_id,project_id,request_id,base_revision,action,model_ref,template_version,snapshot,credential_snapshot,input)
    SELECT $1,$2,gen_random_uuid(),1,'script_confirm','fixture','drama.script_confirm@v1','{}','{}','[]' FROM generate_series(1,150)`,
    [owner, project],
  );
  await f.pool.query(
    `INSERT INTO mio_drama_script_revisions(owner_id,project_id,revision,source,text,stage)
    SELECT $1,$2,n,'manual','private script','draft' FROM generate_series(1,150) n`,
    [owner, project],
  );
  await f.pool.query(
    `INSERT INTO mio_drama_structures(owner_id,project_id,revision,data) VALUES($1,$2,1,'{}')`,
    [owner, project],
  );
  const domain = new AccountDomainStore(f.pool);
  await domain.closeAccount(owner, new Date('2026-11-30T00:00:00Z'));
  const tables = [
    'mio_drama_projects',
    'mio_drama_episodes',
    'mio_drama_script_workspaces',
    'mio_visual_styles',
    'mio_drama_requests',
    'mio_drama_operations',
    'mio_drama_tasks',
    'mio_drama_script_revisions',
    'mio_drama_structures',
  ];
  for (const table of tables)
    await expect(
      f.pool.query(`UPDATE ${table} SET owner_id=owner_id WHERE owner_id=$1`, [owner]),
    ).rejects.toMatchObject({ message: 'ACCOUNT_DELETED' });
  expect(accountDeletionDomainNames([], new Set(tables))).toContain('drama');
  const first = await deleteDramaAccount(domain, owner);
  expect(first).toEqual({ done: false, remaining: 356 });
  expect(
    (await f.pool.query('SELECT count(*) FROM mio_drama_episodes WHERE owner_id=$1', [owner]))
      .rows[0]!.count,
  ).toBe('105');
  expect(
    (await f.pool.query('SELECT id FROM mio_drama_projects WHERE owner_id=$1', [owner])).rows,
  ).toEqual([{ id: project }]);
  expect(await deleteDramaAccount(domain, owner)).toEqual({ done: false, remaining: 6 });
  expect(await deleteDramaAccount(domain, owner)).toEqual({ done: true, remaining: 0 });
  expect(
    (
      await f.pool.query(
        "SELECT remaining,completed_at IS NOT NULL AS completed FROM mio_account_cleanup_receipts WHERE user_id=$1 AND domain='drama'",
        [owner],
      )
    ).rows,
  ).toEqual([{ remaining: 0, completed: true }]);
  expect(
    (await f.pool.query('SELECT count(*) FROM mio_drama_projects WHERE owner_id=$1', [other]))
      .rows[0]!.count,
  ).toBe('1');
});

it('fences and cleans D3 children in bounded batches without cascading through their parents', async () => {
  const f = await schemaFixture();
  await f.pool.query(dramaSchemaSQL);
  const owner = randomUUID();
  const project = (
    await f.pool.query<{ id: string }>(
      `INSERT INTO mio_drama_projects(owner_id,name,aspect_ratio,creation_mode,visual_style,language)
    VALUES($1,'D3 closure','16:9','dialogue','水彩','zh-CN') RETURNING id`,
      [owner],
    )
  ).rows[0]!.id;
  const episode = (
    await f.pool.query<{ id: string }>(
      `INSERT INTO mio_drama_episodes(owner_id,project_id,episode_number,title)
    VALUES($1,$2,1,'episode') RETURNING id`,
      [owner, project],
    )
  ).rows[0]!.id;
  await f.pool.query(
    `INSERT INTO mio_drama_subjects(owner_id,project_id,kind,name)
    SELECT $1,$2,'character','subject-'||n FROM generate_series(1,205) n`,
    [owner, project],
  );
  const asset = (
    await f.pool.query<{ id: string }>(
      `INSERT INTO mio_assets(id,owner_id,filename,content_type,size_bytes,staging_key,raw_key,state,expires_at)
    VALUES($3,$1,'image.png','image/png',1,$2||'/staging',$2,'ready',now()) RETURNING id`,
      [owner, `mio/raw/${randomUUID()}`, randomUUID()],
    )
  ).rows[0]!.id;
  await f.pool.query(
    `INSERT INTO mio_drama_subject_candidates(owner_id,project_id,subject_id,asset_id,source)
    SELECT owner_id,project_id,id,$3,'project_upload' FROM mio_drama_subjects WHERE owner_id=$1 AND project_id=$2`,
    [owner, project, asset],
  );
  await f.pool.query(
    `UPDATE mio_drama_subjects s SET primary_candidate_id=c.id FROM mio_drama_subject_candidates c WHERE c.subject_id=s.id AND s.owner_id=$1`,
    [owner],
  );
  await f.pool.query(
    `INSERT INTO mio_drama_subject_references(owner_id,project_id,subject_id,asset_id,position)
    SELECT owner_id,project_id,id,$3,0 FROM mio_drama_subjects WHERE owner_id=$1 AND project_id=$2`,
    [owner, project, asset],
  );
  await f.pool.query(
    `INSERT INTO mio_drama_episode_subjects(owner_id,project_id,episode_id,subject_id)
    SELECT owner_id,project_id,$3,id FROM mio_drama_subjects WHERE owner_id=$1 AND project_id=$2`,
    [owner, project, episode],
  );
  const tables = [
    'mio_drama_subjects',
    'mio_drama_subject_candidates',
    'mio_drama_subject_references',
    'mio_drama_episode_subjects',
  ];
  const domain = new AccountDomainStore(f.pool);
  await domain.closeAccount(owner, new Date('2026-11-30T00:00:00Z'));
  for (const table of tables) {
    expect(accountClosureTables).toContainEqual([table, 'owner_id']);
    await expect(
      f.pool.query(`UPDATE ${table} SET owner_id=owner_id WHERE owner_id=$1`, [owner]),
    ).rejects.toMatchObject({ message: 'ACCOUNT_DELETED' });
  }
  expect((await deleteDramaAccount(domain, owner)).done).toBe(false);
  for (const table of tables)
    expect(
      (await f.pool.query(`SELECT count(*) FROM ${table} WHERE owner_id=$1`, [owner])).rows[0]
        .count,
    ).toBe('105');
  expect(
    (await f.pool.query('SELECT id FROM mio_drama_episodes WHERE id=$1', [episode])).rows,
  ).toHaveLength(1);
  expect(
    (await f.pool.query('SELECT id FROM mio_drama_projects WHERE id=$1', [project])).rows,
  ).toHaveLength(1);
  expect((await deleteDramaAccount(domain, owner)).done).toBe(false);
  expect(await deleteDramaAccount(domain, owner)).toEqual({ done: true, remaining: 0 });
  for (const table of tables)
    expect(
      (await f.pool.query(`SELECT count(*) FROM ${table} WHERE owner_id=$1`, [owner])).rows[0]
        .count,
    ).toBe('0');
});

it('drains an admitted write before closing its pool and rejects admission after retirement', async () => {
  const f = await schemaFixture();
  await f.pool.query(dramaSchemaSQL);
  const writing = new Pool({ connectionString: f.database.url });
  const entered = Promise.withResolvers<void>(),
    release = Promise.withResolvers<void>();
  const service = createDramaService(
    new DramaStore(writing, async () => {
      entered.resolve();
      await release.promise;
    }),
  );
  onTestFinished(() => service.close());
  const owner = randomUUID();
  const saved = service.run((store) =>
    store.projects.create(owner, {
      requestId: randomUUID(),
      name: '排空中的写入',
      description: '',
      coverAssetId: null,
      narratorVoiceRef: randomUUID(),
      aspectRatio: '16:9',
      creationMode: 'narration',
      visualStyle: '水墨',
      language: 'zh-CN',
      notes: '',
    }),
  );
  try {
    await entered.promise;
    const closing = service.close();
    expect(service.close()).toBe(closing);
    await expect(service.run((store) => store.styles.list(owner))).rejects.toMatchObject({
      code: 'DRAMA_UNAVAILABLE',
    });
    expect(
      (await f.pool.query('SELECT count(*) FROM mio_drama_projects WHERE owner_id=$1', [owner]))
        .rows[0]!.count,
    ).toBe('0');
    release.resolve();
    expect(await saved).toMatchObject({ name: '排空中的写入', revision: 1 });
    await closing;
    expect(
      (await f.pool.query('SELECT count(*) FROM mio_drama_projects WHERE owner_id=$1', [owner]))
        .rows[0]!.count,
    ).toBe('1');
  } finally {
    release.resolve();
    await Promise.allSettled([saved, service.close()]);
  }
});
