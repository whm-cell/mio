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
    for (const table of ['mio_drama_subject_candidates', 'mio_drama_shot_candidates']) {
      await client.query('ALTER TABLE ' + table + ' DROP COLUMN generation_snapshot');
      await expect(checkDramaSchema(client)).rejects.toMatchObject({ code: '42703' });
      await client.query(dramaSchemaSQL);
      await checkDramaSchema(client);
    }
    await client.query('ALTER TABLE mio_drama_tasks DROP COLUMN error_message');
    await expect(checkDramaSchema(client)).rejects.toMatchObject({ code: '42703' });
    await client.query(dramaSchemaSQL);
    await checkDramaSchema(client);
    await client.query('ALTER TABLE mio_drama_operations DROP COLUMN error_code');
    await expect(checkDramaSchema(client)).rejects.toMatchObject({ code: '42703' });
  } finally {
    client.release();
  }
});

it('migrates only the exact legacy character constraint of active owners without changing revisions', async () => {
  const { pool } = await schemaFixture();
  await pool.query(dramaSchemaSQL);
  const legacy = '约束：人物五官、形体、服饰、武器造型色彩固定不变。';
  const custom = legacy + '保留蓝色纹样。';
  await pool.query(
    `WITH projects AS (
       INSERT INTO mio_drama_projects(owner_id,name,aspect_ratio,creation_mode,visual_style,language)
       VALUES ('active','现有项目','16:9','dialogue','xianxia-3d','zh-CN'),
              ('closed','销户项目','16:9','dialogue','xianxia-3d','zh-CN')
       RETURNING owner_id,id
     )
     INSERT INTO mio_drama_subjects(owner_id,project_id,kind,name,constraint_text,revision,display_prompt,art_style)
     SELECT p.owner_id,p.id,s.kind,s.name,s.constraint_text,7,'黄褐色岩壳','私有风格'
     FROM projects p JOIN (VALUES
       ('active','character','土黄色残影',$1),
       ('active','character','自定义角色',$2),
       ('active','scene','山谷',$1),
       ('active','prop','岩石',$1),
       ('closed','character','销户角色',$1)
     ) AS s(owner_id,kind,name,constraint_text) ON s.owner_id=p.owner_id`,
    [legacy, custom],
  );
  await pool.query("INSERT INTO mio_closed_accounts(user_id,finalized_at) VALUES ('closed',now())");
  // Include the row version to catch writes that leave all business fields unchanged.
  const subjects = () =>
    pool.query('SELECT *,xmin::text AS version FROM mio_drama_subjects ORDER BY id');
  const { rows: before } = await subjects();
  expect(before).toHaveLength(5);
  const expected = before.map((row) =>
    row.name === '土黄色残影'
      ? {
          ...row,
          constraint_text: '约束：角色主体外观、形态、轮廓、细节与色彩固定不变。',
          version: expect.any(String),
        }
      : row,
  );
  await pool.query(dramaSchemaSQL);
  const { rows: migrated } = await subjects();
  expect(migrated).toEqual(expected);
  await pool.query(dramaSchemaSQL);
  expect((await subjects()).rows).toEqual(migrated);
  await expect(
    pool.query("UPDATE mio_drama_subjects SET constraint_text='' WHERE owner_id='closed'"),
  ).rejects.toMatchObject({ code: 'P0001', message: 'ACCOUNT_DELETED' });
});

it('requires the single director_meta column to be jsonb, non-null, and default to an empty object', async () => {
  const f = await schemaFixture();
  await f.pool.query(dramaSchemaSQL);
  for (const definition of [
    '',
    "director_meta text NOT NULL DEFAULT '{}'",
    "director_meta jsonb DEFAULT '{}'",
    "director_meta jsonb NOT NULL DEFAULT '[]'",
  ]) {
    await f.pool.query('ALTER TABLE mio_drama_shots DROP COLUMN director_meta');
    if (definition) await f.pool.query('ALTER TABLE mio_drama_shots ADD COLUMN ' + definition);
    await expect(checkDramaSchema(f.pool)).rejects.toThrow('invalid mio_drama_shots.director_meta');
    if (!definition) await f.pool.query(dramaSchemaSQL);
  }
  await f.pool.query("ALTER TABLE mio_drama_shots ALTER COLUMN director_meta SET DEFAULT '{}'");
  await expect(checkDramaSchema(f.pool)).resolves.toBeUndefined();
});

it('migrates legacy model tasks and requires exactly one route target on every task', async () => {
  const f = await schemaFixture();
  await f.pool.query(dramaSchemaSQL);
  await f.pool
    .query(`ALTER TABLE mio_drama_tasks DROP CONSTRAINT mio_drama_tasks_route_target_check,
    DROP COLUMN scene_key, DROP COLUMN error_message, ALTER COLUMN model_ref SET NOT NULL`);
  const {
    rows: [project],
  } = await f.pool.query<{ id: string }>(`
    INSERT INTO mio_drama_projects(owner_id,name,aspect_ratio,creation_mode,visual_style,language)
      VALUES('fixture','路由迁移','16:9','dialogue','水彩','zh-CN') RETURNING id`);
  const legacy = randomUUID();
  await f.pool.query(
    `INSERT INTO mio_drama_tasks(id,owner_id,project_id,request_id,base_revision,action,
    model_ref,template_version,snapshot,credential_snapshot,input)
    VALUES($1,'fixture',$2,gen_random_uuid(),1,'subject_edit','onelink:model:legacy','fixture','{}','{}','[]')`,
    [legacy, project!.id],
  );
  await f.pool.query(dramaSchemaSQL);
  const scene = randomUUID();
  const insert = (model: string | null, sceneKey: string | null, id = randomUUID()) =>
    f.pool.query(
      `INSERT INTO mio_drama_tasks(id,owner_id,project_id,request_id,base_revision,action,
      model_ref,scene_key,template_version,snapshot,credential_snapshot,input)
      VALUES($1,'fixture',$2,gen_random_uuid(),1,'subject_edit',$3,$4,'fixture','{}','{}','[]')`,
      [id, project!.id, model, sceneKey],
    );
  await insert(null, 'image.inpaint', scene);
  await f.pool.query(dramaSchemaSQL);
  await expect(checkDramaSchema(f.pool)).resolves.toBeUndefined();
  expect(
    (
      await f.pool.query(
        'SELECT model_ref,scene_key,input,error_message FROM mio_drama_tasks WHERE id=ANY($1::uuid[]) ORDER BY scene_key NULLS FIRST',
        [[legacy, scene]],
      )
    ).rows,
  ).toEqual([
    { model_ref: 'onelink:model:legacy', scene_key: null, input: [], error_message: null },
    { model_ref: null, scene_key: 'image.inpaint', input: [], error_message: null },
  ]);
  for (const [model, sceneKey] of [
    [null, null],
    ['legacy-explicit', 'image.inpaint'],
  ] as const)
    await expect(insert(model, sceneKey)).rejects.toMatchObject({
      code: '23514',
      constraint: 'mio_drama_tasks_route_target_check',
    });
  await f.pool.query(
    'ALTER TABLE mio_drama_tasks DROP CONSTRAINT mio_drama_tasks_route_target_check',
  );
  await expect(checkDramaSchema(f.pool)).rejects.toThrow('invalid mio_drama_tasks route target');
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

it('migrates both old polling index definitions and retains the corrected indexes on repeat application', async () => {
  const f = await schemaFixture();
  const polling = [
    'mio_drama_tasks_image_observation',
    'mio_drama_tasks_video_recovery',
    'mio_drama_tasks_media_edit_unknown',
    'mio_drama_exports_unknown_episode',
  ];
  const readIndexes = async (names: readonly string[]) =>
    (
      await f.pool.query<{
        oid: string;
        name: string;
        table: string;
        columns: string[];
        predicate: string | null;
      }>(
        `SELECT i.indexrelid::text AS oid, idx.relname AS name, tab.relname AS "table",
      ARRAY(SELECT pg_get_indexdef(i.indexrelid,n,false) FROM generate_series(1,i.indnkeyatts) n) AS columns,
      pg_get_expr(i.indpred,i.indrelid) AS predicate
     FROM pg_index i JOIN pg_class idx ON idx.oid=i.indexrelid
       JOIN pg_class tab ON tab.oid=i.indrelid JOIN pg_namespace ns ON ns.oid=tab.relnamespace
     WHERE ns.nspname=current_schema() AND idx.relname=ANY($1::text[]) ORDER BY idx.relname`,
        [names],
      )
    ).rows;
  await f.pool.query(dramaSchemaSQL);
  const fresh = await readIndexes(polling);
  const image = fresh.find(({ name }) => name === polling[0])!;
  const video = fresh.find(({ name }) => name === polling[1])!;
  const edit = fresh.find(({ name }) => name === polling[2])!;
  const orphan = fresh.find(({ name }) => name === polling[3])!;
  expect(image.columns).toEqual(['action', 'created_at', 'id']);
  expect(video.columns).toEqual(['created_at', 'id']);
  expect(video.predicate).toMatch(/state = 'unknown'/);
  expect(video.predicate).toMatch(/state = ANY.*'failed'.*'conflicted'.*recovery/);
  expect(edit.predicate).toMatch(/shot_frame.*shot_video_trim.*'unknown'/);
  expect(orphan.columns).toEqual(['owner_id', 'project_id', 'episode_id']);
  expect(orphan.predicate).toMatch(/'unknown'/);

  await f.pool.query(dramaSchemaSQL);
  expect(await readIndexes(polling)).toEqual(fresh);

  await f.pool.query(`DROP INDEX mio_drama_tasks_image_observation;
    CREATE INDEX mio_drama_tasks_image_observation ON mio_drama_tasks(created_at,id)
      WHERE ${image.predicate};
    DROP INDEX mio_drama_tasks_video_recovery;
    CREATE INDEX mio_drama_tasks_video_recovery ON mio_drama_tasks(created_at,id)
      WHERE action='shot_video' AND state IN ('failed','conflicted') AND output @? '$[*].recovery';`);
  const legacy = await readIndexes(polling);
  expect(legacy.find(({ name }) => name === polling[0])!.columns).toEqual(['created_at', 'id']);
  expect(legacy.find(({ name }) => name === polling[1])!.predicate).not.toContain('unknown');
  await f.pool.query(dramaSchemaSQL);
  const upgraded = await readIndexes(polling);
  expect(upgraded).toEqual(fresh.map((index) => ({ ...index, oid: expect.any(String) })));
  for (const name of polling.slice(0, 2)) {
    expect(upgraded.find((row) => row.name === name)!.oid).not.toBe(
      legacy.find((row) => row.name === name)!.oid,
    );
  }
  await f.pool.query(dramaSchemaSQL);
  expect(await readIndexes(polling)).toEqual(upgraded);

  const cleanup = [
    ['mio_drama_tasks', 'mio_drama_tasks_owner_project', 'project_id'],
    ['mio_drama_script_revisions', 'mio_drama_script_revisions_owner_project', 'project_id'],
    ['mio_drama_structures', 'mio_drama_structures_owner_project', 'project_id'],
    ['mio_drama_operations', 'mio_drama_operations_owner_source', 'source_project_id'],
    ['mio_drama_episode_subjects', 'mio_drama_episode_subjects_owner_project', 'project_id'],
    ['mio_drama_subject_candidates', 'mio_drama_subject_candidates_owner_asset', 'asset_id'],
    ['mio_drama_subject_references', 'mio_drama_subject_references_owner_asset', 'asset_id'],
    ['mio_drama_script_workspaces', 'mio_drama_script_workspaces_owner_project', 'project_id'],
    ['mio_drama_composition_renders', 'mio_drama_composition_renders_owner_project', 'project_id'],
    ['mio_drama_exports', 'mio_drama_exports_owner_project', 'project_id'],
  ].map(([table, name, column]) => ({
    table,
    name,
    columns: ['owner_id', column],
    predicate: null,
  }));
  const actual = await readIndexes(cleanup.map(({ name }) => name!));
  expect(actual).toHaveLength(10);
  expect(actual).toEqual(
    expect.arrayContaining(cleanup.map((index) => expect.objectContaining(index))),
  );
});

it('keeps each closed project until its orphaned exports are removed in batches of at most 100', async () => {
  const f = await schemaFixture();
  await f.pool.query(dramaSchemaSQL);
  const owner = randomUUID(),
    other = randomUUID();
  for (const [userId, count] of [
    [owner, 205],
    [other, 2],
  ] as const) {
    const {
      rows: [project],
    } = await f.pool.query<{ id: string }>(
      `INSERT INTO mio_drama_projects
      (owner_id,name,aspect_ratio,creation_mode,visual_style,language)
      VALUES($1,'保留原导出','16:9','dialogue','水墨','zh-CN') RETURNING id`,
      [userId],
    );
    const {
      rows: [episode],
    } = await f.pool.query<{ id: string }>(
      `INSERT INTO mio_drama_episodes
      (owner_id,project_id,episode_number,title) VALUES($1,$2,1,'原分集') RETURNING id`,
      [userId, project!.id],
    );
    await f.pool.query(
      `INSERT INTO mio_drama_exports
      (id,owner_id,project_id,episode_id,source,request_id,snapshot,state)
      SELECT gen_random_uuid(),$1,$2,$3,'storyboard',gen_random_uuid(),'{}','unknown'
      FROM generate_series(1,$4::integer)`,
      [userId, project!.id, episode!.id, count],
    );
    await f.pool.query('DELETE FROM mio_drama_episodes WHERE id=$1', [episode!.id]);
  }
  const account = new AccountDomainStore(f.pool);
  await account.closeAccount(owner, new Date());
  const count = async (id: string) =>
    (
      await f.pool.query(
        `SELECT
      (SELECT count(*)::integer FROM mio_drama_exports WHERE owner_id=$1) AS exports,
      (SELECT count(*)::integer FROM mio_drama_projects WHERE owner_id=$1) AS projects`,
        [id],
      )
    ).rows[0];
  for (const remaining of [105, 5, 0]) {
    const projects = remaining === 0 ? 0 : 1;
    expect(await deleteDramaAccount(account, owner)).toEqual({
      done: remaining === 0,
      remaining: remaining + projects,
    });
    expect(await count(owner)).toEqual({ exports: remaining, projects });
    expect(await count(other)).toEqual({ exports: 2, projects: 1 });
  }
});

it('migrates the manual content timestamp without fabricating edits or replacing them on restart', async () => {
  const { pool } = await schemaFixture();
  await pool.query(dramaSchemaSQL);
  await pool.query(`ALTER TABLE mio_drama_projects DROP COLUMN content_edited_at;
    INSERT INTO mio_drama_projects(owner_id,name,aspect_ratio,creation_mode,visual_style,language)
    VALUES('fixture','旧项目','16:9','dialogue','水彩','zh-CN')`);
  await expect(checkDramaSchema(pool)).rejects.toMatchObject({ code: '42703' });
  await pool.query(dramaSchemaSQL);
  await checkDramaSchema(pool);
  const read = async () =>
    (await pool.query('SELECT content_edited_at FROM mio_drama_projects')).rows;
  expect(await read()).toEqual([{ content_edited_at: null }]);
  await pool.query('UPDATE mio_drama_projects SET content_edited_at=now()');
  const saved = await read();
  await pool.query(dramaSchemaSQL);
  expect(await read()).toEqual(saved);
});
