import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readFileSync, mkdtempSync, writeFileSync, rmSync, symlinkSync } from 'node:fs';
import { createServer } from 'node:http';
import { createHash, randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { it, expect } from 'vitest';
import { openLegacyProjects } from '../../src/legacy-projects.ts';
import { authDatabase } from '../support/auth-database.ts';

it('scopes mixed legacy project pages, filters and detail to the active owner', async () => {
  const db = await authDatabase();
  const root = mkdtempSync(join(tmpdir(), 'mio-cover-'));
  const png = Buffer.from('89504e470d0a1a0a', 'hex');
  const hash = createHash('sha256').update(png).digest('hex');
  writeFileSync(join(root, hash), png);
  const pool = new Pool({ connectionString: db.url });
  const owner = randomUUID(),
    other = randomUUID();
  const [video, canvas, hidden, foreign, archived] = Array.from({ length: 5 }, () => randomUUID());
  try {
    await pool.query(readFileSync('deploy/legacy/project-metadata.sql', 'utf8'));
    await pool.query(`CREATE TABLE mio_drama_projects(id uuid,owner_id text,name text,description text,status text,created_at timestamptz,updated_at timestamptz);
 CREATE TABLE mio_canvas_projects(id uuid,owner_id text,name text,archived_at timestamptz,created_at timestamptz,updated_at timestamptz)`);
    await pool.query(
      "INSERT INTO mio_drama_projects VALUES($1,$2,'剧情','searchable','active',now(),now())",
      [video, owner],
    );
    for (const id of [canvas, hidden, foreign, archived]) {
      await pool.query(
        "INSERT INTO mio_canvas_projects VALUES($1,$2,'画布',$3,now(),now()-interval '1 day')",
        [id, id === foreign ? other : owner, id === archived ? new Date() : null],
      );
    }
    for (const id of [canvas, video, foreign, archived]) {
      await pool.query('INSERT INTO mio_legacy_project_metadata VALUES($1,$2,$3)', [
        id,
        id === foreign ? other : owner,
        {
          project_type: id === video ? 'video' : 'canvas',
          status: 'draft',
          description: 'old',
          secret: 'omitted',
          cover_sha256: hash,
          thumbnail_sha256: '../../private',
        },
      ]);
    }
    await pool.query(
      `CREATE TABLE mio_drama_episodes(id uuid,project_id uuid,owner_id text,title text,episode_number integer,status text,text text,summary text)`,
    );
    for (const n of [3, 2, 1]) {
      const episodeId = randomUUID();
      await pool.query(
        "INSERT INTO mio_drama_episodes VALUES($1,$2,$3,'分集',$4,'draft','原文','')",
        [episodeId, video, owner, n],
      );
      if (n < 3)
        await pool.query(
          "INSERT INTO mio_legacy_episode_metadata VALUES($1,$2,'2025-07-06 08:00:00','2025-07-06 12:00:00',$3,false)",
          [episodeId, video, n === 1],
        );
    }
    const service = await openLegacyProjects(
      db.url,
      async (h) =>
        h.get('cookie') === 'session=test' ? { userId: owner, sessionId: 'session' } : null,
      ['https://editor.test'],
      root,
    );
    const server = createServer(service.handler);
    try {
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      const address = server.address();
      if (!address || typeof address === 'string') throw Error();
      const base = 'http://127.0.0.1:' + address.port + '/api/projects';
      const get = (suffix: string) => fetch(base + suffix, { headers: { cookie: 'session=test' } });
      expect((await fetch(base)).status).toBe(401);
      expect(
        (await fetch(base, { headers: { cookie: 'session=test', authorization: 'Bearer stale' } }))
          .status,
      ).toBe(401);
      expect((await get('?limit=201')).status).toBe(400);
      expect(await (await get('/' + video + '/episodes')).json()).toMatchObject([
        { episode_number: 1, content: '原文', summary: null, created_at: '2025-07-06 08:00:00' },
        { episode_number: 2, summary: '' },
      ]);
      expect(await (await get('/' + canvas + '/episodes')).json()).toEqual([]);
      for (const id of [foreign, hidden, archived])
        expect((await get('/' + id + '/episodes')).status).toBe(404);
      await pool.query(`CREATE TABLE mio_drama_shots(id uuid,owner_id text,project_id uuid,set_id uuid,revision integer);
        CREATE TABLE mio_drama_storyboard_sets(id uuid,owner_id text,project_id uuid,episode_id uuid,is_current boolean,revision integer)`);
      const boardSet = randomUUID(),
        episodeRef = randomUUID(),
        boardPath = '/' + video + '/storyboards';
      const boardIds = [randomUUID(), randomUUID(), randomUUID()].sort();
      await pool.query('INSERT INTO mio_drama_storyboard_sets VALUES($1,$2,$3,$4,true,2)', [
        boardSet,
        owner,
        video,
        episodeRef,
      ]);
      for (const [idx, id] of boardIds.entries()) {
        await pool.query('INSERT INTO mio_drama_shots VALUES($1,$2,$3,$4,4)', [
          id,
          owner,
          video,
          boardSet,
        ]);
        await pool.query(
          "INSERT INTO mio_legacy_storyboards VALUES($1,$2,$3,$4,NULL,$5,4,2,0,$6,'2026-01-01','2026-01-02',$7,$8)",
          [
            id,
            video,
            owner,
            idx === 0 ? null : episodeRef,
            boardSet,
            idx === 0 ? 2 : 1,
            { content: '原文' },
            { duration: 3 },
          ],
        );
      }
      expect(await (await get(boardPath)).json()).toMatchObject([
        { id: boardIds[1], gen_params: null },
        { id: boardIds[2] },
        { id: boardIds[0], episode_id: null },
      ]);
      expect(
        await (
          await get(
            boardPath + '?episode_id=' + episodeRef + '&limit=1&offset=1&include_gen_params=true',
          )
        ).json(),
      ).toMatchObject([{ id: boardIds[2], gen_params: { duration: 3 } }]);
      expect(await (await get(boardPath + '?episode_id=episode_item_01')).json()).toEqual([]);
      expect((await get('/' + foreign + '/storyboards?episode_id=episode_item_01')).status).toBe(
        404,
      );
      expect((await get(boardPath + '?limit=201')).status).toBe(400);
      await pool.query(
        'ALTER TABLE mio_drama_episodes ADD COLUMN revision integer NOT NULL DEFAULT 1',
      );
      const start = (
        project: string,
        episode: string,
        origin = 'https://editor.test',
        body = '{}',
      ) =>
        fetch(base + '/' + project + '/episodes/' + episode + '/start-edit', {
          method: 'POST',
          headers: { origin, cookie: 'session=test', 'content-type': 'application/json' },
          body,
        });
      const declared = await (await get('/' + video + '/episodes')).json();
      const firstEpisode = declared[0].id;
      const secondEpisode = declared[1].id;
      expect((await start(video!, firstEpisode, 'https://evil.invalid')).status).toBe(403);
      expect(
        (await start(video!, firstEpisode, 'https://editor.test', '{"status":"edited"}')).status,
      ).toBe(400);
      expect((await start(foreign!, firstEpisode)).status).toBe(404);
      expect((await start(video!, randomUUID())).status).toBe(404);
      expect((await start(video!, secondEpisode)).status).toBe(409);
      await pool.query('UPDATE mio_drama_storyboard_sets SET episode_id=$1 WHERE episode_id=$2', [
        firstEpisode,
        episodeRef,
      ]);
      await pool.query('UPDATE mio_legacy_storyboards SET episode_id=$1 WHERE episode_id=$2', [
        firstEpisode,
        episodeRef,
      ]);
      const starts = await Promise.all([start(video!, firstEpisode), start(video!, firstEpisode)]);
      const details = await Promise.all(starts.map((response) => response.clone().json()));
      expect(details[0]).toEqual(details[1]);
      expect(details[0].updated_at).not.toBe(declared[0].updated_at);
      const reread = await (await get('/' + video + '/episodes')).json();
      expect(reread[0]).toEqual(details[0]);
      for (const response of starts) {
        expect(response.status).toBe(200);
        expect(await response.json()).toMatchObject({
          id: firstEpisode,
          project_id: video,
          status: 'editing',
          title: declared[0].title,
        });
      }
      expect(
        (await pool.query('SELECT revision FROM mio_drama_episodes WHERE id=$1', [firstEpisode]))
          .rows[0].revision,
      ).toBe(2);
      await pool.query("UPDATE mio_drama_episodes SET status='edited' WHERE id=$1", [
        secondEpisode,
      ]);
      expect(await (await start(video!, secondEpisode)).json()).toMatchObject({ status: 'edited' });
      await pool.query('UPDATE mio_drama_storyboard_sets SET episode_id=$1 WHERE episode_id=$2', [
        episodeRef,
        firstEpisode,
      ]);
      await pool.query('UPDATE mio_legacy_storyboards SET episode_id=$1 WHERE episode_id=$2', [
        episodeRef,
        firstEpisode,
      ]);
      await pool.query('UPDATE mio_drama_storyboard_sets SET is_current=false');
      expect((await get(boardPath)).status).toBe(409);
      const directory = base.replace('/projects', '/canvas-documents');
      const load = (path: string) =>
        fetch(directory + path, { headers: { cookie: 'session=test' } });
      const parent = randomUUID(),
        child = randomUUID();
      await pool.query(
        'CREATE TABLE mio_canvases(id uuid,owner_id text,project_id uuid,revision integer,document jsonb,archived_at timestamptz)',
      );
      for (const id of [parent, child]) {
        await pool.query(
          `INSERT INTO mio_legacy_canvas_directory VALUES($1,$2,$3,NULL,$4,$5,$6,'标题',3,0,'xyflow','12',1,now(),now(),$7)`,
          [id, owner, hidden, id === parent ? null : parent, parent, randomUUID(), id === parent],
        );
      }
      await pool.query('INSERT INTO mio_canvases VALUES($1,$2,$3,3,$4,NULL)', [
        parent,
        owner,
        hidden,
        { schemaVersion: 1, records: [] },
      ]);
      await pool.query('CREATE TABLE mio_canvas_shares(canvas_id uuid, owner_id text)');
      await pool.query(
        'CREATE TABLE mio_assets(id uuid PRIMARY KEY,owner_id text,state text,content_type text,size_bytes bigint)',
      );
      const sampleAsset = 'c0df100a-71c6-535a-b486-11ac273735ef',
        foreignAsset = randomUUID(),
        absent = randomUUID();
      for (const [assetId, who] of [
        [sampleAsset, owner],
        [foreignAsset, other],
      ]) {
        await pool.query("INSERT INTO mio_assets VALUES($1,$2,'ready','image/png',8)", [
          assetId,
          who,
        ]);
        await pool.query('INSERT INTO mio_legacy_asset_metadata VALUES($1,$2,NULL,$1,$3,$4)', [
          assetId,
          who,
          hash,
          { asset_type: 'image', name: who === owner ? '原图' : '他人文件' },
        ]);
      }
      const mediaPath = boardPath + '/' + boardIds[1] + '/media-candidates';
      await pool.query('UPDATE mio_drama_storyboard_sets SET is_current=true');
      expect((await get(mediaPath)).status).toBe(409);
      expect(
        (await get('/' + foreign + '/storyboards/' + boardIds[1] + '/media-candidates')).status,
      ).toBe(404);
      expect((await get(boardPath + '/' + randomUUID() + '/media-candidates')).status).toBe(404);
      await pool.query('UPDATE mio_legacy_storyboards SET candidate_count=0');
      expect(await (await get(mediaPath)).json()).toEqual([]);
      const selected = randomUUID(),
        newest = randomUUID();
      await pool.query(
        "INSERT INTO mio_legacy_storyboard_candidates VALUES($1,$2,$3,$4,$5,'image',true,'local-upload','2025-01-01'),($6,$2,$3,$4,$5,'image',false,'ai-generated','2025-03-01')",
        [selected, owner, video, boardIds[1], sampleAsset, newest],
      );
      await pool.query('UPDATE mio_legacy_storyboards SET candidate_count=2 WHERE id=$1', [
        boardIds[1],
      ]);
      const candidates = await get(mediaPath);
      expect(candidates.status).toBe(200);
      expect(await candidates.json()).toMatchObject([
        {
          id: selected,
          is_finalized: true,
          url: '/api/assets/' + sampleAsset + '/file',
          metadata: { asset_id: sampleAsset },
        },
        { id: newest, is_finalized: false },
      ]);
      const download = mediaPath + '/' + selected + '/download';
      expect(Buffer.from(await (await get(download)).arrayBuffer())).toEqual(png);
      expect(
        (await get(boardPath + '/' + boardIds[0] + '/media-candidates/' + selected + '/download'))
          .status,
      ).toBe(404);
      expect(
        (
          await get(
            '/' +
              foreign +
              '/storyboards/' +
              boardIds[1] +
              '/media-candidates/' +
              selected +
              '/download',
          )
        ).status,
      ).toBe(404);
      await pool.query(
        "UPDATE mio_legacy_asset_metadata SET project_id=$1,data=data||jsonb_build_object('scope','project') WHERE id=$2",
        [video, sampleAsset],
      );
      const lookup = (id: string, params = '') =>
        fetch(
          base.replace('/projects', '/assets') +
            '?scope=project&category=storyboard&asset_type=image&include_deleted=false&project_id=' +
            id +
            params,
          { headers: { cookie: 'session=test' } },
        );
      expect((await lookup(foreign!)).status).toBe(404);
      expect((await lookup(video!, '&limit=201')).status).toBe(400);
      expect(await (await lookup(video!)).json()).toMatchObject({ total: 0, list: [] });
      await pool.query(
        "UPDATE mio_legacy_asset_metadata SET data=data||jsonb_build_object('category','storyboard') WHERE id=$1",
        [sampleAsset],
      );
      const library = await lookup(video!, '&limit=1&offset=0');
      expect(library.status).toBe(200);
      expect(await library.json()).toMatchObject({
        list: [
          {
            id: sampleAsset,
            project_id: video,
            scope: 'project',
            file_url: '/api/projects' + download,
          },
        ],
        total: 1,
        has_more: false,
      });
      expect(await (await lookup(video!, '&offset=1')).json()).toMatchObject({
        total: 1,
        list: [],
        has_more: false,
      });
      const scoped = await (await get(mediaPath)).json();
      expect(scoped[0]).toMatchObject({
        url: '/api/projects' + download,
        download_url: '/api/projects' + download,
      });
      expect(JSON.stringify(scoped)).not.toContain(hash);
      expect(Buffer.from(await (await get(download)).arrayBuffer())).toEqual(png);
      const generic = base.replace('/projects', '/assets/' + sampleAsset);
      const readInfo = (suffix: string) =>
        fetch(generic + suffix, { headers: { cookie: 'session=test' } });
      expect((await fetch(generic + '/waveform')).status).toBe(401);
      expect((await readInfo('/composition-preview')).status).toBe(503);
      const dimensions = {
        coded_width: 160,
        coded_height: 96,
        display_aspect_ratio: { num: 5, den: 3 },
        has_audio: null,
        duration_seconds: null,
      };
      await pool.query("INSERT INTO mio_legacy_media_info VALUES($1,'image/png',8,$2,$3)", [
        hash,
        dimensions,
        { status: 'unsupported' },
      ]);
      const imagePreview = await readInfo('/composition-preview');
      expect(imagePreview.headers.get('cache-control')).toContain('no-store');
      expect(await imagePreview.json()).toMatchObject({
        asset_id: sampleAsset,
        asset_type: 'image',
        source: dimensions,
        original_image_url: '/api/projects' + download,
        preview: null,
      });
      expect(await (await readInfo('/waveform')).json()).toEqual({
        asset_id: sampleAsset,
        asset_type: 'image',
        status: 'unsupported',
      });
      expect(
        (
          await fetch(generic.replace(sampleAsset, foreignAsset) + '/waveform', {
            headers: { cookie: 'session=test' },
          })
        ).status,
      ).toBe(404);
      await pool.query('UPDATE mio_legacy_media_info SET size_bytes=9');
      expect((await readInfo('/waveform')).status).toBe(503);

      for (const suffix of ['', '/file'])
        expect(
          (await fetch(generic + suffix, { headers: { cookie: 'session=test' } })).status,
        ).toBe(404);
      const blocked = await fetch(directory + '/' + parent + '/resolve-assets', {
        method: 'POST',
        headers: {
          origin: 'https://editor.test',
          cookie: 'session=test',
          'content-type': 'application/json',
        },
        body: JSON.stringify({ asset_ids: [sampleAsset] }),
      });
      expect(await blocked.json()).toMatchObject({
        items: [{ availability: 'unavailable', original_url: null }],
      });
      await pool.query('UPDATE mio_legacy_asset_metadata SET project_id=$1 WHERE id=$2', [
        canvas,
        sampleAsset,
      ]);
      expect((await get(download)).status).toBe(409);
      expect((await readInfo('/composition-preview')).status).toBe(404);
      await pool.query(
        "UPDATE mio_legacy_asset_metadata SET project_id=NULL,data=data-'scope' WHERE id=$1",
        [sampleAsset],
      );
      const unavailableId = randomUUID();
      await expect(
        pool.query(
          "INSERT INTO mio_legacy_storyboard_candidates VALUES($1,$2,$3,$4,NULL,'video',false,'storyboard-existing',now(),NULL)",
          [unavailableId, owner, video, boardIds[1]],
        ),
      ).rejects.toMatchObject({ code: '23514' });
      await pool.query(
        "INSERT INTO mio_legacy_storyboard_candidates VALUES($1,$2,$3,$4,NULL,'video',false,'storyboard-existing','2025-05-01','legacy_video_image_only')",
        [unavailableId, owner, video, boardIds[1]],
      );
      expect((await get(mediaPath)).status).toBe(409);
      await pool.query('UPDATE mio_legacy_storyboards SET candidate_count=3 WHERE id=$1', [
        boardIds[1],
      ]);
      const mixed = await (await get(mediaPath)).json();
      expect(mixed).toMatchObject([
        { id: selected, is_finalized: true },
        {
          id: unavailableId,
          is_finalized: false,
          url: '',
          download_url: '',
          metadata: { availability: 'unavailable' },
        },
        { id: newest },
      ]);
      expect(mixed[1].metadata).not.toHaveProperty('asset_id');
      await pool.query(
        'UPDATE mio_legacy_storyboard_candidates SET is_finalized=false WHERE id=$1',
        [selected],
      );
      await pool.query(
        'UPDATE mio_legacy_storyboard_candidates SET is_finalized=true WHERE id=$1',
        [unavailableId],
      );
      const heldFinal = await (await get(mediaPath)).json();
      expect(heldFinal.filter((x: { is_finalized: boolean }) => x.is_finalized)).toEqual([
        expect.objectContaining({ id: unavailableId, url: '', is_finalized: true }),
      ]);
      await pool.query('UPDATE mio_legacy_storyboard_candidates SET asset_id=$1 WHERE id=$2', [
        foreignAsset,
        newest,
      ]);
      expect((await get(mediaPath)).status).toBe(409);
      await pool.query('UPDATE mio_legacy_storyboard_candidates SET asset_id=$1 WHERE id=$2', [
        sampleAsset,
        newest,
      ]);
      await pool.query('UPDATE mio_drama_storyboard_sets SET is_current=false');
      expect((await get(mediaPath)).status).toBe(409);
      const resolve = (canvasId: string, ids: string[]) =>
        fetch(directory + '/' + canvasId + '/resolve-assets', {
          method: 'POST',
          headers: {
            origin: 'https://editor.test',
            cookie: 'session=test',
            'content-type': 'application/json',
          },
          body: JSON.stringify({ asset_ids: ids }),
        });
      expect((await resolve(randomUUID(), [sampleAsset])).status).toBe(404);
      expect((await resolve(sampleAsset, [sampleAsset])).status).toBe(404);
      expect((await resolve(parent, [sampleAsset.replace('-535a-', '-135a-')])).status).toBe(400);
      expect((await resolve(parent, [sampleAsset.replace('-b486-', '-7486-')])).status).toBe(400);
      const v5Detail = await fetch(base.replace('/projects', '/assets/' + sampleAsset), {
        headers: { cookie: 'session=test' },
      });
      expect(v5Detail.status).toBe(200);
      expect(await v5Detail.json()).toMatchObject({
        id: sampleAsset,
        file_url: '/api/assets/' + sampleAsset + '/file',
      });
      expect(
        (
          await resolve(
            parent,
            Array.from({ length: 201 }, () => randomUUID()),
          )
        ).status,
      ).toBe(422);
      const response = await resolve(parent, [absent, sampleAsset, foreignAsset, sampleAsset]);
      expect(response.status).toBe(200);
      const body = await response.json();
      expect(body.items).toMatchObject([
        { asset_id: absent, availability: 'missing' },
        {
          asset_id: sampleAsset,
          title: '原图',
          availability: 'ready',
          original_url: '/api/assets/' + sampleAsset + '/file',
        },
        { asset_id: foreignAsset, title: '', original_url: null },
      ]);
      expect(JSON.stringify(body)).not.toContain('他人文件');
      const webp = Buffer.from('5249464612000000574542505650384c050000002f0000000000', 'hex');
      const webpDigest = createHash('sha256').update(webp).digest('hex');
      writeFileSync(join(root, webpDigest), webp);
      await pool.query(
        "UPDATE mio_assets SET content_type='image/webp',size_bytes=$2 WHERE id=$1",
        [sampleAsset, webp.length],
      );
      await pool.query('UPDATE mio_legacy_asset_metadata SET sha256=$2 WHERE id=$1', [
        sampleAsset,
        webpDigest,
      ]);
      const file = await fetch(base.replace('/projects', '/assets/' + sampleAsset + '/file'), {
        headers: { cookie: 'session=test' },
      });
      expect(file.status).toBe(200);
      expect(file.headers.get('content-type')).toBe('image/webp');
      expect(Buffer.from(await file.arrayBuffer())).toEqual(webp);
      expect(body.missing_ids).toEqual([absent]);
      expect(body.forbidden_ids).toEqual([foreignAsset]);
      await pool.query("UPDATE mio_assets SET state='deleted' WHERE id=$1", [sampleAsset]);
      expect(await (await resolve(parent, [sampleAsset])).json()).toMatchObject({
        items: [{ availability: 'unavailable', original_url: null, title: '' }],
      });
      expect(await (await resolve(parent, [])).json()).toEqual({
        items: [],
        missing_ids: [],
        forbidden_ids: [],
        live_material_items: [],
      });
      const share = '/' + parent + '/share';
      expect((await fetch(directory + share)).status).toBe(401);
      expect((await load('/' + foreign + '/share')).status).toBe(404);
      expect(await (await load(share)).json()).toEqual({
        canvas_id: parent,
        share_enabled: false,
        share_token: null,
        share_path: null,
        share_enabled_at: null,
      });
      await pool.query('INSERT INTO mio_legacy_shared_canvases VALUES($1,$2)', [parent, owner]);
      expect((await load(share)).status).toBe(409);
      expect((await fetch(directory + share, { method: 'PATCH' })).status).toBe(405);
      const home = (path: string) =>
        fetch(base.replace('/projects', path), { headers: { cookie: 'session=test' } });
      for (const who of [owner, other]) {
        await pool.query(
          "INSERT INTO mio_legacy_providers VALUES($1,$2,'供应商','https://provider.test','custom',true,false,true,now(),now())",
          [randomUUID(), who],
        );
        await pool.query(
          "INSERT INTO mio_legacy_notifications VALUES($1,$2,'team_collab.invite','邀请',null,null,false,now()),($3,$2,'system_notice','公告',null,null,true,now()-interval '1 hour')",
          [randomUUID(), who, randomUUID()],
        );
      }
      expect(await (await home('/providers')).json()).toMatchObject([
        { name: '供应商', is_connected: false, api_key_masked: null },
      ]);
      expect(await (await home('/notifications?page_size=1')).json()).toMatchObject({
        total: 2,
        pageSize: 1,
        hasMore: true,
        has_more: true,
        list: [{ title: '邀请' }],
      });
      expect(
        await (await home('/notifications?is_read=false&type=team_collab')).json(),
      ).toMatchObject({ total: 1, list: [{ title: '邀请' }] });
      expect(await (await home('/notifications?page=8')).json()).toMatchObject({
        total: 2,
        list: [],
        hasMore: false,
      });
      expect(await (await home('/notifications/unread-count')).json()).toEqual({ count: 1 });
      expect((await home('/notifications?page_size=101')).status).toBe(400);
      expect((await home('/notifications?is_read=other')).status).toBe(400);
      expect((await fetch(base.replace('/projects', '/providers'))).status).toBe(401);
      const usagePath = '/users/me/storage-usage';
      expect((await fetch(base.replace('/projects', usagePath))).status).toBe(401);
      expect((await home(usagePath)).status).toBe(503);
      await pool.query('INSERT INTO mio_legacy_storage_policy VALUES(1,800,500,100,now())');
      await pool.query(
        "INSERT INTO mio_legacy_storage_usage VALUES($1,0,800,0,7,'ready',1,0,500,500,1,'ready','pending',null,null)",
        [other],
      );
      expect(await (await home(usagePath)).json()).toMatchObject({
        quota_bytes: 800,
        used_bytes: 0,
        desktop_used_bytes: 0,
        status: 'safe',
      });
      await pool.query(
        "INSERT INTO mio_legacy_storage_usage VALUES($1,800,1400,80,10,'ready',3,2,500,5,1,'ready','pending',null,null)",
        [owner],
      );
      const usage = await home(usagePath);
      expect(usage.headers.get('cache-control')).toContain('no-store');
      expect(await usage.json()).toMatchObject({
        quota_bytes: 1600,
        used_bytes: 1400,
        available_bytes: 120,
        usage_percent: 92,
        status: 'safe',
        desktop_usage_percent: 1,
        write_blocked: false,
      });
      await pool.query(
        'UPDATE mio_legacy_storage_usage SET reserved_bytes=250,desktop_used_bytes=501 WHERE owner_id=$1',
        [owner],
      );
      expect(await (await home(usagePath)).json()).toMatchObject({
        available_bytes: 0,
        status: 'full',
        desktop_status: 'full',
        threshold_reminder_pending: true,
        write_blocked: true,
      });
      const latest = randomUUID();
      await pool.query(
        "INSERT INTO mio_legacy_announcements VALUES($1,'旧公告','旧',null,true,true,'2020-01-01'),($2,'最新','内容','all',true,true,'2021-01-01'),($3,'未来','预告','all',true,true,'2099-01-01')",
        [randomUUID(), latest, randomUUID()],
      );
      await pool.query(
        'INSERT INTO mio_legacy_announcement_reads(owner_id,announcement_id) VALUES($1,$2)',
        [other, latest],
      );
      const popup = '/announcements/latest-popup';
      expect(await (await home(popup)).json()).toMatchObject({ announcement: { id: latest } });
      const readUrl = base.replace('/projects', '/announcements/' + latest + '/read');
      const mark = (origin: string) =>
        fetch(readUrl, { method: 'POST', headers: { origin, cookie: 'session=test' } });
      expect((await mark('https://evil.invalid')).status).toBe(403);
      for (let i = 0; i < 2; i++)
        expect(await (await mark('https://editor.test')).json()).toEqual({ ok: true, id: latest });
      expect(await (await home(popup)).json()).toEqual({ announcement: null });
      expect(await (await home(popup + '?force=true')).json()).toMatchObject({
        announcement: { id: latest },
      });
      const models = base.replace('/projects', '/models');
      const catalog = (suffix: string) =>
        fetch(models + suffix, { headers: { cookie: 'session=test' } });
      expect((await fetch(models)).status).toBe(401);
      expect((await catalog('/version')).status).toBe(503);
      await pool.query('INSERT INTO mio_legacy_catalog_version VALUES(1,17)');
      for (const [who, category, ready] of [
        [owner, 'image', true],
        [other, 'image', true],
        [owner, 'video', false],
      ]) {
        await pool.query(
          "INSERT INTO mio_legacy_models VALUES($1,$2,$3,'provider','name','model',$4,NULL,true,false,'2026-01-01',true,$5)",
          [randomUUID(), who, randomUUID(), category, ready],
        );
      }
      expect(await (await catalog('/version')).json()).toEqual({ models_version: 17 });
      const available = await catalog('?available_only=true');
      expect(available.headers.get('X-Models-Version')).toBe('17');
      expect(await available.json()).toMatchObject([{ category: 'image' }]);
      expect(await (await catalog('?category=video')).json()).toMatchObject([
        { category: 'video', capabilities: { generation_enabled: false } },
      ]);
      expect(await (await catalog('?category=video&available_only=1')).json()).toEqual([]);
      expect((await catalog('?available_only=maybe')).status).toBe(400);
      expect((await fetch(directory)).status).toBe(401);
      expect((await load('?page_size=101')).status).toBe(400);
      expect(await (await load('?roots_only=true')).json()).toMatchObject({
        total: 1,
        items: [{ id: parent, project_id: null }],
      });
      expect(
        await (await load('?root_canvas_id=' + child + '&roots_only=true&page_size=1')).json(),
      ).toMatchObject({ total: 2, page_size: 2 });
      expect((await load('?root_canvas_id=' + foreign)).status).toBe(404);
      expect(await (await load('/' + parent)).json()).toMatchObject({
        document: { schemaVersion: 1 },
      });
      expect((await load('/' + child)).status).toBe(409);
      const picture = {
        id: 'picture',
        props: { nodeType: 'image', imageSourceIds: ['photo'], textSourceIds: ['text'] },
      };
      const prompt = { id: 'text', props: { nodeType: 'text', content: '提示' } };
      const photo = { id: 'photo', props: { nodeType: 'image' } };
      const document = { schemaVersion: 1, records: [prompt, picture, photo] };
      await pool.query('UPDATE mio_canvases SET document=$1', [document]);
      await pool.query(
        "UPDATE mio_legacy_canvas_directory SET image_inputs=$1,empty_asset_nodes=ARRAY['photo'] WHERE id=$2",
        [{ picture: ['text', 'photo'] }, parent],
      );
      const restored = await (await load('/' + parent)).json();
      expect(restored.document.records).toEqual([
        prompt,
        { id: 'picture', props: { nodeType: 'image', imageSourceIds: ['text', 'photo'] } },
        { ...photo, props: { ...photo.props, assetId: '' } },
      ]);
      expect(restored).not.toHaveProperty('image_inputs');
      expect((await pool.query('SELECT document FROM mio_canvases')).rows[0].document).toEqual(
        document,
      );
      await pool.query(
        "ALTER TABLE mio_canvases ADD COLUMN title text DEFAULT '标题', ADD COLUMN updated_at timestamptz DEFAULT now()",
      );
      const patch = (id: string, body: unknown, origin = 'https://editor.test') =>
        fetch(directory + '/' + id, {
          method: 'PATCH',
          headers: { cookie: 'session=test', origin, 'content-type': 'application/json' },
          body: JSON.stringify(body),
        });
      await pool.query('CREATE TABLE mio_canvas_inputs(owner_id text,canvas_id uuid)');
      await pool.query('CREATE TABLE mio_canvas_result_batches(owner_id text,canvas_id uuid)');
      const nameChange = { base_revision: 3, title: '更名', client_save_id: 'rename' };
      expect((await patch(parent, nameChange, 'https://evil.invalid')).status).toBe(403);
      expect((await patch(child, nameChange)).status).toBe(409);
      expect((await patch(foreign!, nameChange)).status).toBe(404);
      await pool.query('INSERT INTO mio_canvas_inputs VALUES($1,$2)', [owner, parent]);
      const stripped = {
        schemaVersion: 1,
        engine: 'xyflow',
        engineVersion: '12.11.2',
        records: [],
        businessBindings: [],
        viewport: { x: 0, y: 0, zoom: 1 },
      };
      expect((await patch(parent, { ...nameChange, document: stripped })).status).toBe(409);
      expect((await patch(parent, nameChange)).status).toBe(409);
      expect(await (await load('/' + parent)).json()).toMatchObject({
        title: '标题',
        revision: 3,
        document: restored.document,
      });
      expect(
        (await pool.query('SELECT count(*)::int AS n FROM mio_legacy_canvas_saves')).rows[0].n,
      ).toBe(0);
      await pool.query('DELETE FROM mio_canvas_inputs WHERE owner_id=$1 AND canvas_id=$2', [
        owner,
        parent,
      ]);
      await pool.query('INSERT INTO mio_canvas_result_batches VALUES($1,$2),($3,$4)', [
        owner,
        parent,
        other,
        child,
      ]);
      const withHistory = await patch(parent, { base_revision: 3, document: stripped });
      expect(withHistory.status).toBe(409);
      expect(await (await load('/' + parent)).json()).toMatchObject({
        revision: 3,
        document: restored.document,
      });
      await pool.query('DELETE FROM mio_canvas_result_batches WHERE owner_id=$1 AND canvas_id=$2', [
        owner,
        parent,
      ]);
      const writes = await Promise.all([patch(parent, nameChange), patch(parent, nameChange)]);
      expect(writes.map((r) => r.status)).toEqual([200, 200]);
      expect(await writes[0]!.json()).toEqual(await writes[1]!.json());
      expect((await patch(parent, { ...nameChange, title: '改写' })).status).toBe(409);
      expect((await patch(parent, { ...nameChange, client_save_id: 'late' })).status).toBe(409);
      expect(await (await load('/' + parent)).json()).toMatchObject({
        title: '更名',
        revision: 4,
        document: restored.document,
      });
      await pool.query('UPDATE mio_canvases SET revision=5');
      expect((await load('/' + parent)).status).toBe(409);
      await pool.query('UPDATE mio_canvases SET archived_at=now()');
      expect((await load('/' + parent)).status).toBe(404);
      const first = await (await get('?limit=1')).json();
      expect(first).toMatchObject([{ id: video, description: 'searchable' }]);
      expect(JSON.stringify(first)).not.toContain('secret');
      expect(JSON.stringify(first)).not.toContain(hash);
      expect(first).toMatchObject([
        { cover_url: '/api/projects/' + video + '/cover/original', cover_thumbnail_url: null },
      ]);
      const image = await get('/' + video + '/cover/original');
      expect(image.headers.get('content-type')).toBe('image/png');
      expect(Buffer.from(await image.arrayBuffer())).toEqual(png);
      expect((await get('/' + video + '/cover/thumbnail')).status).toBe(404);
      expect((await fetch(base + '/' + video + '/cover/original')).status).toBe(401);
      for (const id of [foreign, hidden, archived])
        expect((await get('/' + id + '/cover/original')).status).toBe(404);
      rmSync(join(root, hash));
      writeFileSync(join(root, 'unexpected'), png);
      symlinkSync(join(root, 'unexpected'), join(root, hash));
      expect((await get('/' + video + '/cover/original')).status).toBe(503);
      rmSync(join(root, hash));
      writeFileSync(join(root, hash), 'modified');
      expect((await get('/' + video + '/cover/original')).status).toBe(503);
      expect(await (await get('?offset=1')).json()).toMatchObject([{ id: canvas }]);
      expect(await (await get('?search=SEARCH')).json()).toEqual(first);
      expect(await (await get('?project_type=video')).json()).toEqual(first);
      expect(await (await get('/' + video)).json()).toMatchObject({ id: video });
      for (const id of [hidden, foreign, archived]) expect((await get('/' + id)).status).toBe(404);
    } finally {
      server.close();
      await service.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
    await pool.end();
    await db.close();
  }
}, 30000);

it('returns old editor fields only for the matching revision and streams the owned export', async () => {
  const db = await authDatabase();
  const root = mkdtempSync(join(tmpdir(), 'mio-movie-'));
  const pool = new Pool({ connectionString: db.url });
  const owner = randomUUID(),
    project = randomUUID(),
    episode = randomUUID(),
    id = randomUUID(),
    asset = randomUUID();
  const bytes = Buffer.from('000000146674797069736f6d0000020069736f6d', 'hex');
  const digest = createHash('sha256').update(bytes).digest('hex');
  writeFileSync(join(root, digest), bytes);
  try {
    await pool.query(readFileSync('deploy/legacy/project-metadata.sql', 'utf8'));
    await pool.query(`CREATE TABLE mio_drama_projects(id uuid,owner_id text,name text,description text,status text,created_at timestamptz,updated_at timestamptz);
 CREATE TABLE mio_canvas_projects(id uuid,owner_id text,name text,archived_at timestamptz,created_at timestamptz,updated_at timestamptz);
 CREATE TABLE mio_drama_episodes(id uuid,project_id uuid,owner_id text);
 CREATE TABLE mio_drama_compositions(id uuid,project_id uuid,owner_id text,episode_id uuid,draft jsonb,revision int,created_at timestamptz,updated_at timestamptz);
 CREATE TABLE mio_assets(id uuid,owner_id text,state text,content_type text,size_bytes bigint);
 CREATE TABLE mio_drama_composition_renders(composition_id uuid,project_id uuid,owner_id text,episode_id uuid,asset_id uuid,state text);`);
    await pool.query(
      "INSERT INTO mio_drama_projects VALUES($1,$2,'项目','','active',now(),now())",
      [project, owner],
    );
    await pool.query('INSERT INTO mio_legacy_project_metadata VALUES($1,$2,$3)', [
      project,
      owner,
      { project_type: 'video' },
    ]);
    await pool.query('INSERT INTO mio_drama_episodes VALUES($1,$2,$3)', [episode, project, owner]);
    await pool.query(
      'INSERT INTO mio_legacy_episode_metadata VALUES($1,$2,now(),now(),false,false)',
      [episode, project],
    );
    await pool.query('INSERT INTO mio_drama_compositions VALUES($1,$2,$3,$4,$5,1,now(),now())', [
      id,
      project,
      owner,
      episode,
      { name: '旧稿', resolution: '1080p', aspectRatio: '16:9' },
    ]);
    const timeline = [{ type: 'subtitle', text: '保留字幕', track: 'S1' }];
    await pool.query('INSERT INTO mio_legacy_composition_metadata VALUES($1,$2,$3,$4,1,$5,$6,$7)', [
      id,
      project,
      owner,
      episode,
      { timeline, status: 'completed' },
      asset,
      digest,
    ]);
    await pool.query("INSERT INTO mio_assets VALUES($1,$2,'ready','video/mp4',$3)", [
      asset,
      owner,
      bytes.length,
    ]);
    await pool.query(
      "INSERT INTO mio_drama_composition_renders VALUES($1,$2,$3,$4,$5,'succeeded')",
      [id, project, owner, episode, asset],
    );
    await pool.query('CREATE TABLE mio_storage_usage(owner_id text PRIMARY KEY)');
    await pool.query("ALTER TABLE mio_drama_episodes ADD COLUMN status text DEFAULT 'editing'");
    let userId: string = owner;
    const service = await openLegacyProjects(
      db.url,
      async (headers) => ({
        userId,
        sessionId: headers.get('cookie')?.includes('second=1') ? 'second' : 'fixture',
      }),
      ['https://editor.test'],
      root,
    );
    const server = createServer(service.handler);
    try {
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      const addr = server.address();
      if (!addr || typeof addr === 'string') throw Error();
      const list = '/api/projects/' + project + '/compositions',
        output = list + '/' + id + '/output';
      const get = (path: string, range?: string) =>
        fetch('http://127.0.0.1:' + addr.port + path, { headers: range ? { range } : {} });
      const drafts = await (await get(list + '?episode_id=' + episode)).json();
      expect(drafts).toMatchObject([
        { name: '旧稿', episode_id: episode, timeline, output_url: output },
      ]);
      expect(JSON.stringify(drafts)).not.toContain(digest);
      expect(await (await get(list + '?episode_id=draft')).json()).toEqual([]);
      expect((await get(list + '?episode_id=' + randomUUID())).status).toBe(404);
      const part = await get(output, 'bytes=4-7');
      expect(part.status).toBe(206);
      expect(part.headers.get('content-range')).toBe('bytes 4-7/20');
      expect(await part.text()).toBe('ftyp');
      expect(await (await get(output, 'bytes=-4')).text()).toBe('isom');
      expect((await get(output, 'bytes=20-')).status).toBe(416);
      userId = randomUUID();
      expect((await get(output)).status).toBe(404);
      userId = owner;
      const alias = randomUUID();
      const path = '/api/assets/' + alias;
      await pool.query('INSERT INTO mio_legacy_asset_metadata VALUES($1,$2,$3,$4,$5,$6)', [
        alias,
        owner,
        project,
        asset,
        digest,
        { name: '旧素材', asset_type: 'video', secret: 'omitted' },
      ]);
      const detail = await (await get(path)).json();
      expect(detail).toMatchObject({ id: alias, file_url: path + '/file', name: '旧素材' });
      expect(JSON.stringify(detail)).not.toContain('omitted');
      const fragment = await get(path + '/file', 'bytes=-3');
      expect(fragment.status).toBe(206);
      expect(Buffer.from(await fragment.arrayBuffer())).toEqual(bytes.subarray(-3));
      await pool.query("UPDATE mio_legacy_asset_metadata SET owner_id='other'");
      expect((await get(path)).status).toBe(404);
      await pool.query('UPDATE mio_legacy_asset_metadata SET owner_id=$1', [owner]);
      writeFileSync(join(root, digest), Buffer.concat([bytes.subarray(0, -1), Buffer.from([0])]));
      expect((await get(path + '/file')).status).toBe(503);
      writeFileSync(join(root, digest), bytes);
      await pool.query("UPDATE mio_assets SET state='deleted'");
      expect((await get(output)).status).toBe(404);
      expect((await get(path + '/file')).status).toBe(404);
      const session = async (second = false) => {
        const res = await fetch('http://127.0.0.1:' + addr.port + list, {
          headers: { cookie: second ? 'second=1' : '' },
        });
        expect(res.status).toBe(200);
        const marker = res.headers.get('set-cookie');
        expect(marker).toContain('Path=' + list + '/' + id + '; HttpOnly; SameSite=Strict');
        await res.json();
        return (second ? 'second=1; ' : '') + marker!.split(';')[0];
      };
      const save = (cookie: string, body: unknown, origin = 'https://editor.test') =>
        fetch('http://127.0.0.1:' + addr.port + list + '/' + id, {
          method: 'PATCH',
          headers: { cookie, origin, 'content-type': 'application/json' },
          body: JSON.stringify(body),
        });
      const primary = await session(),
        secondary = await session(true);
      expect((await save('', { name: '未读取' })).status).toBe(409);
      expect((await save('second=1; ' + primary, { name: '标记串用' })).status).toBe(409);
      expect((await save(primary, { name: '异站' }, 'https://other.invalid')).status).toBe(403);
      userId = randomUUID();
      expect((await save(primary, { name: '越权' })).status).toBe(404);
      userId = owner;
      await pool.query('UPDATE mio_legacy_composition_metadata SET episode_id=NULL');
      expect((await save(primary, { name: '未归属' })).status).toBe(409);
      await pool.query('UPDATE mio_legacy_composition_metadata SET episode_id=$1', [episode]);
      await pool.query("UPDATE mio_drama_episodes SET status='storyboarded'");
      expect((await save(primary, { name: '未解锁' })).status).toBe(409);
      await pool.query("UPDATE mio_drama_episodes SET status='editing'");
      await pool.query(
        'ALTER TABLE mio_legacy_composition_metadata ADD CONSTRAINT fixture_revision_guard CHECK(revision=1)',
      );
      expect((await save(primary, { name: '回滚' })).status).toBe(503);
      expect((await (await get(list)).json())[0].name).toBe('旧稿');
      await pool.query(
        'ALTER TABLE mio_legacy_composition_metadata DROP CONSTRAINT fixture_revision_guard',
      );
      const updated = await save(primary, {
        name: '新稿',
        timeline: null,
        library_asset_ids: null,
      });
      expect(updated.status).toBe(200);
      expect(await updated.json()).toMatchObject({ id, name: '新稿', timeline });
      expect((await save(secondary, { name: '过期' })).status).toBe(409);
      const newer = await session(true);
      const concurrent = await Promise.all([
        save(newer, { name: 'A' }),
        save(newer, { name: 'B' }),
      ]);
      expect(concurrent.map((x) => x.status).sort()).toEqual([200, 409]);
      const winner = await concurrent.find((x) => x.status === 200)!.json();
      expect((await (await get(list)).json())[0]).toMatchObject({
        id,
        name: winner.name,
        timeline,
      });
      const stored = await pool.query(
        'SELECT c.revision,c.draft,m.revision AS legacy_revision FROM mio_drama_compositions c JOIN mio_legacy_composition_metadata m USING(id)',
      );
      expect(stored.rows[0]).toMatchObject({
        revision: 3,
        legacy_revision: 3,
        draft: { name: winner.name },
      });
      await pool.query(`
        ALTER TABLE mio_assets ADD COLUMN raw_key text DEFAULT 'verified/original';
        CREATE TABLE mio_asset_gc_objects(object_key text,state text);
        CREATE TABLE mio_asset_holders(owner_id text,asset_id uuid,holder_type text,holder_id text,
          PRIMARY KEY(owner_id,asset_id,holder_type,holder_id));
        CREATE TABLE mio_drama_shots(id uuid,owner_id text,project_id uuid,set_id uuid,revision integer);
        CREATE TABLE mio_drama_storyboard_sets(id uuid,owner_id text,project_id uuid,episode_id uuid,is_current boolean,revision integer);
        UPDATE mio_assets SET state='ready';
      `);
      const held = async () =>
        (
          await pool.query(
            'SELECT asset_id FROM mio_asset_holders WHERE owner_id=$1 AND holder_type=$2',
            [owner, 'drama_project:' + project],
          )
        ).rows;
      const edit = {
        aspect_ratio: 'original',
        timeline: [
          {
            type: 'video',
            track: 'V1',
            start: 0,
            duration: 2,
            offset: 1,
            speed: 1,
            has_audio: false,
            locked: true,
            clip_id: alias,
            visual_transform: { mode: 'legacy_contain' },
          },
          {
            type: 'audio',
            track: 'A1',
            start: 0,
            duration: 1,
            offset: 0,
            speed: 1,
            volume: 0.5,
            clip_id: alias,
          },
          {
            type: 'subtitle',
            track: 'S1',
            start: 0,
            duration: 1,
            offset: 0,
            text: '重开字幕',
            style: {
              fontSize: 24,
              color: '#aabbcc',
              textOpacity: 50,
              x: 45,
              y: 80,
              align: 'center',
            },
          },
        ],
        track_settings: { V1: { hidden: false, volume: 1, excludeGaps: true } },
        library_asset_ids: [alias],
      };
      const editingMarker = await session();
      expect((await save(editingMarker, { library_asset_ids: [randomUUID()] })).status).toBe(409);
      expect(
        (await save(editingMarker, { timeline: [{ ...edit.timeline[0], duration: -5 }] })).status,
      ).toBe(400);
      expect(await held()).toEqual([]);
      await pool.query("INSERT INTO mio_asset_gc_objects VALUES('verified/original','pending')");
      expect((await save(editingMarker, edit)).ok).toBe(false);
      expect(await held()).toEqual([]);
      await pool.query('DELETE FROM mio_asset_gc_objects');
      const edited = await save(editingMarker, edit);
      expect(edited.status).toBe(200);
      expect(await edited.json()).toMatchObject(edit);
      expect(await held()).toEqual([{ asset_id: asset }]);
      const native = (await pool.query('SELECT draft,revision FROM mio_drama_compositions'))
        .rows[0];
      expect(native).toMatchObject({
        revision: 4,
        draft: {
          aspectRatio: 'auto',
          timeline: [
            {
              kind: 'video',
              assetId: asset,
              track: 0,
              durationSeconds: 2,
              sourceStartSeconds: 1,
              hasAudio: false,
              visualTransform: { fit: 'contain' },
            },
            { kind: 'audio', assetId: asset, track: 0, volume: 0.5 },
            {
              kind: 'subtitle',
              text: '重开字幕',
              style: { fontSize: 24, color: '#aabbcc80', positionX: 45, positionY: 80 },
            },
          ],
          libraryAssetIds: [asset],
          trackSettings: [{ kind: 'video', index: 0, excludeGaps: true }],
        },
      });
      expect((await (await get(list)).json())[0]).toMatchObject(edit);
      const clearShelf = await save(await session(), { library_asset_ids: [] });
      expect(clearShelf.status).toBe(200);
      expect(await held()).toEqual([{ asset_id: asset }]);
      const clearAll = await save(await session(), { timeline: [] });
      expect(clearAll.status).toBe(200);
      expect(await held()).toEqual([]);
      const long = Array.from({ length: 453 }, (_, start) => ({ ...edit.timeline[2], start }));
      expect((await save(await session(), { timeline: long.slice(0, 257) })).status).toBe(400);
      await pool.query(
        "UPDATE mio_drama_compositions SET draft=jsonb_set(draft,'{timeline}',$1::jsonb)",
        [
          JSON.stringify(
            long.map(({ start }) => ({ ...native.draft.timeline[2], startSeconds: start })),
          ),
        ],
      );
      await pool.query(
        "UPDATE mio_legacy_composition_metadata SET editor=jsonb_set(editor,'{timeline}',$1::jsonb)",
        [JSON.stringify(long)],
      );
      const longMarker = await session();
      expect((await save(longMarker, { timeline: [...long, long[0]] })).status).toBe(400);
      const broken = [...long.slice(0, -1), { ...long[452], duration: -1 }];
      expect((await save(longMarker, { timeline: broken })).status).toBe(400);
      expect((await save(longMarker, { timeline: long })).status).toBe(200);
      expect((await (await get(list)).json())[0].timeline).toEqual(long);
      expect((await save(await session(), { timeline: long.slice(0, 300) })).status).toBe(200);
      expect((await save(await session(), { timeline: long })).status).toBe(400);
      await pool.query('UPDATE mio_drama_compositions SET revision=revision+1');
      expect((await get(list)).status).toBe(409);
    } finally {
      server.close();
      await service.close();
    }
  } finally {
    await pool.end();
    await db.close();
    rmSync(root, { recursive: true, force: true });
  }
}, 30000);
