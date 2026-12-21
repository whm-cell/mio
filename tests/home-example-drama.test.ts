import { createHomeExamples } from '../src/home-examples/service.ts';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { Pool } from 'pg';
import { createDramaHandler } from '../src/drama/http.ts';
import { createDramaService } from '../src/drama/service.ts';
import type { ShotRow } from '../src/drama/storyboard-contracts.ts';
import { listenLoopback } from './support/http-server.ts';
import { expect, it, onTestFinished } from 'vitest';
import { AccountDomainStore } from '../src/account-deletion/domain-store.ts';
import { admitClaim, claimJob } from '../src/home-examples/claims.ts';
import type { AssetObjectStore } from '../src/assets/contracts.ts';
import { assetSchemaSQL } from '../src/assets/schema.ts';
import { AssetStore } from '../src/assets/store.ts';
import { createAudioJobService } from '../src/audio/jobs/service.ts';
import { deleteDramaAccount } from '../src/drama/account-deletion.ts';
import {
  compositionExportSource,
  storyboardExportSource,
} from '../src/drama/jianying-export-source.ts';
import { dramaSchemaSQL } from '../src/drama/schema.ts';
import {
  latestShotSpeechClips,
  loadShotGenerationScope,
  planShotAudio,
  projectMediaSubjects,
  shotMediaDialogues,
} from '../src/drama/shot-media-plan.ts';
import type { ShotAudioResult, ShotMediaTaskRow } from '../src/drama/shot-media-contracts.ts';
import { ShotMediaResults } from '../src/drama/shot-media-results.ts';
import { DramaStore } from '../src/drama/store.ts';
import { taskColumns } from '../src/drama/tasks.ts';
import { transaction } from '../src/generations/transaction.ts';
import { cleanupRetired } from '../src/home-examples/cleanup.ts';
import {
  HOME_EXAMPLE_OWNER_ID as system,
  type VoiceBindings,
} from '../src/home-examples/contracts.ts';

import { runNextExample } from '../src/home-examples/jobs.ts';
import { enqueuePublish, clearExample } from '../src/home-examples/slots.ts';
import { makeAudioRouteFixture } from './providers/fixtures/onelink-audio-route.ts';
import { providerSqlFixture } from './providers/fixtures/provider-sql-fixture.ts';
import { authDatabase } from './support/auth-database.ts';

async function voiceFixture() {
  const f = await providerSqlFixture(['reader-tts']);
  await f.store.importRoutes([makeAudioRouteFixture('reader-tts')]);
  const author = randomUUID(),
    reader = f.actor.userId;
  await f.store.save(author, 0, 'synthetic-key');
  const official = randomUUID(),
    original = randomUUID(),
    local = randomUUID(),
    clone = randomUUID();
  await f.pool.query(
    `INSERT INTO mio_official_voices(id,upstream_id,name,published) VALUES($1,'published','官方',true)`,
    [official],
  );
  await f.pool.query(
    `INSERT INTO mio_provider_voices(id,provider_id,source,upstream_id,name,descriptions,seen_seq,official_voice_id)
   SELECT CASE WHEN owner_id=$1 THEN $2::uuid ELSE $3::uuid END,id,'system','published','官方','[]',1,$4
   FROM mio_provider_configs WHERE owner_id IN ($1,$5)`,
    [author, original, local, official, reader],
  );
  await f.pool.query(
    `INSERT INTO mio_provider_voices(id,provider_id,source,upstream_id,name,descriptions,seen_seq)
     SELECT $1,id,'voice_cloning','private','自有','[]',1 FROM mio_provider_configs WHERE owner_id=$2`,
    [clone, author],
  );
  // The provider pool deliberately has no access to the drama schema.
  return {
    author,
    reader,
    original,
    official,
    local,
    clone,
    voices: f.service.exampleVoices,
    providers: f.service,
    providerPool: f.pool,
  };
}

async function seedProject(pool: Pool, voice: Awaited<ReturnType<typeof voiceFixture>>) {
  const { author, original, clone } = voice;
  const bytes = new Map<string, Buffer>();
  async function asset(name: string, type = 'image/png') {
    const id = randomUUID(),
      key = 'raw/' + id;
    const data = Buffer.from('file:' + name);
    bytes.set(key, data);
    await pool.query(
      `INSERT INTO mio_assets(id,owner_id,filename,content_type,size_bytes,staging_key,raw_key,state,expires_at,staging_deleted_at)
     VALUES($1,$2,$3,$4,$5,'stage/'||$1::uuid::text,$6,'ready',now(),now())`,
      [id, author, name, type, data.length, key],
    );
    return id;
  }
  const cover = await asset('cover'),
    primary = await asset('primary'),
    second = await asset('second'),
    ref = await asset('ref'),
    form = await asset('form'),
    generated = await asset('generated'),
    portrait = await asset('portrait'),
    movie = await asset('movie', 'video/mp4'),
    speech = await asset('speech', 'audio/mpeg'),
    spoken = await asset('official', 'audio/mpeg'),
    source = await asset('source.txt', 'text/plain'),
    shelf = await asset('shelf'),
    historical = await asset('history', 'audio/mpeg');
  const ids = [
    cover,
    primary,
    second,
    ref,
    form,
    generated,
    portrait,
    movie,
    speech,
    spoken,
    source,
    shelf,
    historical,
  ];
  const style = randomUUID(),
    project = randomUUID(),
    role = randomUUID(),
    episode = randomUUID(),
    set = randomUUID(),
    shot = randomUUID(),
    material = randomUUID(),
    clipOnly = randomUUID();
  await pool.query(
    `INSERT INTO mio_visual_styles(id,owner_id,name,profile) VALUES($1,$2,'纸绘','原始画风')`,
    [style, author],
  );
  await pool.query(
    `INSERT INTO mio_drama_projects(id,owner_id,name,aspect_ratio,creation_mode,visual_style,language,cover_asset_id,narrator_voice_ref)
    VALUES($1,$2,'作品','16:9','dialogue',$3,'zh-CN',$4,$5)`,
    [project, author, 'custom:' + style, cover, original],
  );
  await pool.query(
    `INSERT INTO mio_drama_script_workspaces(project_id,owner_id,text) VALUES($1,$2,$3)`,
    [project, author, cover],
  );
  await pool.query(
    `INSERT INTO mio_drama_episodes(id,project_id,owner_id,episode_number,title,status)
   VALUES($1,$2,$3,1,'第一集','editing')`,
    [episode, project, author],
  );
  await pool.query(
    `INSERT INTO mio_drama_script_sources(project_id,owner_id,asset_id,kind,summary)
   VALUES($1,$2,$3,'upload','{"textBytes":9}')`,
    [project, author, source],
  );
  await pool.query(
    `INSERT INTO mio_asset_holders(owner_id,asset_id,holder_type,holder_id)
   VALUES($1,$2,'material',$3)`,
    [author, portrait, material],
  );
  await pool.query(
    `INSERT INTO mio_drama_subjects(id,owner_id,project_id,kind,name,voice_ref,material_id,attributes)
   VALUES($1,$2,$3,'character','主角',$4,$5,$6)`,
    [role, author, project, clone, material, { assetId: cover }],
  );
  await pool.query(
    `INSERT INTO mio_drama_subject_candidates(owner_id,project_id,subject_id,asset_id,source,generation_snapshot)
   VALUES($1,$2,$3,$4,'library_selected',NULL),($1,$2,$3,$5,'generated',$6)`,
    [
      author,
      project,
      role,
      primary,
      second,
      { references: [{ assetId: generated, role: 'reference_image' }] },
    ],
  );
  await pool.query(
    `UPDATE mio_drama_subjects SET primary_candidate_id=(SELECT id FROM mio_drama_subject_candidates WHERE asset_id=$1) WHERE id=$2`,
    [primary, role],
  );
  await pool.query(
    `INSERT INTO mio_drama_subject_references(owner_id,project_id,subject_id,asset_id,position,is_primary)
    VALUES($1,$2,$3,$4,0,true)`,
    [author, project, role, ref],
  );
  await pool.query(
    `INSERT INTO mio_drama_storyboard_sets(id,owner_id,project_id,episode_id,version) VALUES($1,$2,$3,$4,1)`,
    [set, author, project, episode],
  );
  const lines = [
    { speaker: '旁白', text: cover, voiceRef: clone },
    { speaker: '旁白', text: '旁白', voiceRef: original },
    { speaker: '主角', subjectId: role, text: '继承' },
    { speaker: '旁白', text: '仅旧音色有成品', voiceRef: clone },
  ];
  await pool.query(
    `INSERT INTO mio_drama_shots(id,owner_id,project_id,set_id,sort_order,shot_number,
    description,framing,camera_motion,angle,composition,lighting,ambient_sound,dialogues,duration_seconds,creation_form)
    VALUES($1,$2,$3,$4,0,1,$5,'','','','','','',$6,4,$7)`,
    [
      shot,
      author,
      project,
      set,
      cover,
      JSON.stringify(lines),
      {
        videoFramePrompt: cover,
        firstFrameAssetId: form,
        lastFrameAssetId: second,
        references: [{ assetId: speech, mediaType: 'audio' }],
      },
    ],
  );
  await pool.query(
    `INSERT INTO mio_drama_shot_subjects(owner_id,project_id,shot_id,subject_id,position) VALUES($1,$2,$3,$4,0)`,
    [author, project, shot, role],
  );
  await pool.query(
    `INSERT INTO mio_drama_shot_candidates(owner_id,project_id,shot_id,asset_id,media_type,source,generation_snapshot)
    VALUES($1,$2,$3,$4,'video','generated',$5)`,
    [
      author,
      project,
      shot,
      movie,
      {
        mediaType: 'video',
        references: [
          { mediaType: 'image', materialId: material, role: 'character' },
          { mediaType: 'image', assetId: primary, role: 'reference_image' },
        ],
      },
    ],
  );
  await pool.query(
    'UPDATE mio_drama_shots SET final_video_candidate_id=(SELECT id FROM mio_drama_shot_candidates WHERE shot_id=$1) WHERE id=$1',
    [shot],
  );
  await pool.query(
    `INSERT INTO mio_drama_shot_audio_clips(owner_id,project_id,shot_id,asset_id,dialogue_index,voice_ref,transcript,duration_ms)
   VALUES($1,$2,$3,$4,0,$5,$6,100),($1,$2,$3,$7,1,$8,'旁白',200),($1,$2,$3,$4,2,$5,'继承',300),
   ($1,$2,$3,$9,2,$10,'已经改掉',400),($1,$2,$3,$9,3,$8,'仅旧音色有成品',500),
   ($1,$2,$3,$9,0,$5,$6,600),($1,$2,$3,$9,1,$8,'旁白',700)`,
    [author, project, shot, speech, clone, cover, spoken, original, historical, clipOnly],
  );
  // History contains older takes with identical voice and text. The original task order is authoritative.
  await pool.query(
    `WITH latest AS (INSERT INTO mio_drama_tasks(owner_id,project_id,request_id,base_revision,action,model_ref,template_version,snapshot,credential_snapshot,input,state)
     VALUES($1,$2,gen_random_uuid(),1,'shot_audio','fixture','1','{}','{}','{}','succeeded') RETURNING id)
     UPDATE mio_drama_shot_audio_clips SET task_id=(SELECT id FROM latest),output_index=dialogue_index
     WHERE shot_id=$3 AND dialogue_index IN (0,1) AND asset_id<>$4`,
    [author, project, shot, historical],
  );
  await pool.query(
    `INSERT INTO mio_drama_compositions(id,owner_id,project_id,episode_id,draft) VALUES(gen_random_uuid(),$1,$2,$3,$4)`,
    [
      author,
      project,
      episode,
      {
        name: '剪辑',
        resolution: '1080p',
        aspectRatio: '16:9',
        libraryAssetIds: [shelf],
        trackSettings: [],
        subtitleStyle: null,
        timeline: [
          { kind: 'audio', assetId: speech, track: 0, startSeconds: 0, durationSeconds: 0.1 },
          { kind: 'subtitle', text: cover, track: 0, startSeconds: 0, durationSeconds: 1 },
        ],
      },
    ],
  );
  const objects: AssetObjectStore = {
    uploadUrl() {
      throw new Error('Unexpected upload');
    },
    downloadUrl() {
      throw new Error('Unexpected download');
    },
    async head(key) {
      return { size: bytes.get(key)!.length, etag: key };
    },
    async copy(from, to, etag, acl) {
      expect(etag).toBe(from);
      expect(acl).toBe('private');
      bytes.set(to, Buffer.from(bytes.get(from)!));
      return { etag: to };
    },
    async delete(key) {
      bytes.delete(key);
    },
  };
  return { objects, bytes, project, ids, style, cover, role, clipOnly };
}

async function claimedDrama() {
  const voice = await voiceFixture();
  const { author, reader, voices, original, official, clone } = voice;
  const database = await authDatabase();
  const pool = new Pool({ connectionString: database.url });
  onTestFinished(async () => {
    await pool.end();
    await database.close();
  });
  await pool.query(assetSchemaSQL);
  await pool.query(dramaSchemaSQL);
  const f = await seedProject(pool, voice);
  await enqueuePublish(pool, 'admin', 'drama', {
    userId: author,
    projectId: f.project,
    expectedRevision: 0,
  });
  expect(await runNextExample({ objects: f.objects, pool, voices })).toBe(true);
  const frozen = (
    await pool.query<{ project: string; style: string; cover: string; bindings: VoiceBindings }>(
      `SELECT p.id AS project,p.visual_style AS style,e.cover_asset_id AS cover,e.drama_voice_bindings AS bindings
     FROM mio_home_examples e JOIN mio_drama_projects p ON e.example_project_id=p.id
     WHERE e.slot='drama' AND p.owner_id=$1`,
      [system],
    )
  ).rows[0]!;
  expect(frozen).toBeDefined();
  expect(frozen.style).not.toBe('custom:' + f.style);
  expect(frozen.cover).not.toBe(f.cover);
  expect(frozen.bindings).toEqual({
    [clone]: { kind: 'private' },
    [original]: { kind: 'official', officialVoiceId: official },
    [f.clipOnly]: { kind: 'private' },
  });
  const accounts = new AccountDomainStore(pool);
  await accounts.closeAccount(author, new Date());
  expect(await deleteDramaAccount(accounts, author)).toEqual({ done: true, remaining: 0 });
  await voice.providerPool.query('DELETE FROM mio_provider_voices WHERE id=ANY($1::uuid[])', [
    [original, clone],
  ]);
  for (const id of f.ids) f.bytes.delete('raw/' + id);
  async function claim(owner: string, retire = false) {
    const [one, two] = await Promise.all([
      admitClaim(pool, owner, 'drama'),
      admitClaim(pool, owner, 'drama'),
    ]);
    expect(one.status).toBe('pending');
    expect(two.status).toBe('pending');
    if (one.status !== 'pending' || two.status !== 'pending') throw new Error('claim not queued');
    expect(one.jobId).toBe(two.jobId);
    const bindings = one.bindings ?? two.bindings!;
    expect(bindings).toEqual(frozen.bindings);
    await expect(claimJob(pool, randomUUID(), one.jobId)).rejects.toMatchObject({ status: 404 });
    if (retire) {
      await clearExample(pool, 'drama', 1);
      expect(await cleanupRetired(pool)).toBe(false);
    }
    expect(
      await runNextExample({ pool, objects: f.objects, voices }, new Map([[one.jobId, bindings]])),
    ).toBe(true);
    const job = await claimJob(pool, owner, one.jobId);
    expect(job).toMatchObject({
      status: 'succeeded',
      errorCode: null,
      projectId: expect.any(String),
    });
    expect(
      (
        await pool.query(
          "SELECT 1 FROM mio_asset_holders WHERE owner_id=$1 AND holder_type='asset'",
          [owner],
        )
      ).rowCount,
    ).toBe(0);
    return job.projectId!;
  }
  const id = await claim(reader);
  const narrator = randomUUID();
  await voice.providerPool.query(
    `INSERT INTO mio_provider_voices(id,provider_id,source,upstream_id,name,descriptions,seen_seq)
     SELECT $1,id,'system','reader-narrator','新旁白','[]',1 FROM mio_provider_configs WHERE owner_id=$2`,
    [narrator, reader],
  );
  const audio = createAudioJobService(
    voice.providers.audioStore,
    voice.providers,
    f.objects,
    {
      async inspect() {
        throw new Error('Unexpected audio inspection');
      },
      async close() {},
    },
    new AssetStore(pool),
  );
  onTestFinished(() => audio.close());
  const modelRef = (await audio.listModels({ userId: reader }, 'tts'))[0]!.modelRef;
  const store = new DramaStore(new Pool({ connectionString: database.url }), async (owner, ref) => {
    expect(owner).toBe(reader);
    expect((await audio.resolveVoice({ userId: owner }, ref)).voiceRef).toBe(ref);
  });
  const service = createDramaService(store);
  onTestFinished(() => service.close());
  return { pool, f, frozen, claim, id, voice, narrator, audio, modelRef, store, service };
}

it('freezes independent artwork, voices and media, then claims after the original account is gone', async () => {
  const { pool, f, frozen, claim, id, voice, narrator, audio, modelRef, store, service } =
    await claimedDrama();
  const { reader, local, clone } = voice;
  const project = await store.projects.get(reader, id);
  expect(project.narratorVoiceRef).toBe(local);
  expect(project.visualStyle).not.toBe(frozen.style);
  expect((await store.styles.list(reader)).items).toEqual([
    { id: project.visualStyle.slice(7), name: '纸绘', profile: '原始画风', revision: 1 },
  ]);
  const rows = (
    await pool.query<{ id: string; filename: string; key: string }>(
      `SELECT DISTINCT a.id,a.filename,a.raw_key AS key FROM mio_assets a
     JOIN mio_asset_holders h ON h.owner_id=a.owner_id AND h.asset_id=a.id WHERE a.owner_id=$1 AND h.holder_type=$2`,
      [reader, 'drama_project:' + id],
    )
  ).rows;
  expect(rows).toHaveLength(f.ids.length);
  const media = new Map(rows.map((row) => [row.filename, row.id]));
  for (const row of rows) {
    expect(f.ids).not.toContain(row.id);
    expect(f.bytes.get(row.key)?.toString()).toBe('file:' + row.filename);
  }
  expect(project.coverAssetId).toBe(media.get('cover'));
  expect(
    (await pool.query('SELECT asset_id FROM mio_drama_script_sources WHERE project_id=$1', [id]))
      .rows,
  ).toEqual([{ asset_id: media.get('source.txt') }]);
  expect(
    (await pool.query('SELECT text FROM mio_drama_script_workspaces WHERE project_id=$1', [id]))
      .rows,
  ).toEqual([{ text: f.cover }]);
  const role = (await pool.query('SELECT * FROM mio_drama_subjects WHERE project_id=$1', [id]))
    .rows[0];
  expect(role).toMatchObject({
    material_id: null,
    voice_ref: null,
    attributes: { assetId: f.cover },
  });
  expect(role.id).not.toBe(f.role);
  const candidates = await store.subjectMedia.list(reader, role.id);
  expect(candidates.items).toHaveLength(2);
  expect(candidates.items.find((row) => row.id === role.primary_candidate_id)?.assetId).toBe(
    media.get('primary'),
  );
  expect(
    candidates.items.find((row) => row.assetId === media.get('second'))?.generation?.references,
  ).toEqual([{ assetId: media.get('generated'), role: 'reference_image' }]);
  expect(
    (
      await pool.query(
        'SELECT asset_id,is_primary FROM mio_drama_subject_references WHERE subject_id=$1',
        [role.id],
      )
    ).rows,
  ).toEqual([{ asset_id: media.get('ref'), is_primary: true }]);
  const draft = (
    await pool.query('SELECT id,episode_id,draft FROM mio_drama_compositions WHERE project_id=$1', [
      id,
    ])
  ).rows[0];
  expect(draft.draft).toMatchObject({
    libraryAssetIds: [media.get('shelf')],
    timeline: [{ assetId: media.get('speech') }, { text: f.cover }],
  });
  const shot = (await store.storyboards.get(reader, draft.episode_id)).shots[0]!;
  expect(shot).toMatchObject({
    description: f.cover,
    finalVideoAssetId: media.get('movie'),
    subjectIds: [role.id],
    creationForm: {
      firstFrameAssetId: media.get('form'),
      lastFrameAssetId: media.get('second'),
      videoFramePrompt: f.cover,
      references: [{ assetId: media.get('speech') }],
    },
    dialogues: [
      { text: f.cover, voiceRef: null },
      { voiceRef: local },
      { voiceRef: null, subjectId: role.id },
      { voiceRef: null, text: '仅旧音色有成品' },
    ],
  });
  expect(shot.audioClips).toHaveLength(7);
  expect(JSON.stringify(shot)).not.toContain('frozenAudioAssetId');
  const savedLines = (
    await pool.query<Pick<ShotRow, 'dialogues'>>(
      'SELECT dialogues FROM mio_drama_shots WHERE id=$1',
      [shot.id],
    )
  ).rows[0]!.dialogues;
  expect(savedLines.map((line) => line.frozenAudioAssetId)).toEqual([
    media.get('speech'),
    media.get('official'),
    media.get('speech'),
    undefined,
  ]);
  expect(shot.audioClips).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ assetId: media.get('speech'), voiceRef: clone }),
      expect.objectContaining({ assetId: media.get('official'), voiceRef: local }),
      expect.objectContaining({ assetId: media.get('history'), voiceRef: f.clipOnly }),
    ]),
  );
  const generation = (
    await pool.query('SELECT generation_snapshot FROM mio_drama_shot_candidates WHERE shot_id=$1', [
      shot.id,
    ])
  ).rows[0].generation_snapshot;
  expect(generation.references).toEqual([
    { mediaType: 'image', assetId: media.get('portrait'), role: 'character' },
    { mediaType: 'image', assetId: media.get('primary'), role: 'reference_image' },
  ]);
  await transaction(pool, async (client) => {
    const composition = await compositionExportSource(
      client,
      store.compositions,
      reader,
      draft.episode_id,
      draft.id,
      1,
    );
    expect(composition.snapshot.assets.map((a) => a.assetId)).toEqual([media.get('speech')]);
    const board = await storyboardExportSource(
      client,
      store.storyboards,
      reader,
      draft.episode_id,
      {},
    );
    expect(board.snapshot.shots[0]!.audioClips.map((a) => a.assetId)).toEqual([
      media.get('speech'),
      media.get('official'),
      media.get('speech'),
    ]);
    const dialogues = shotMediaDialogues(
      [shot],
      project,
      await projectMediaSubjects(client, project),
    );
    expect([
      ...(await latestShotSpeechClips(client, project, dialogues)).get(shot.id)!.keys(),
    ]).toEqual([1]);
  });
  async function exportAudio() {
    const result = await transaction(pool, (client) =>
      storyboardExportSource(client, store.storyboards, reader, draft.episode_id, {}),
    );
    return result.snapshot.shots[0]!.audioClips.map((clip) => clip.assetId);
  }
  async function planVoices(revision: number) {
    return transaction(pool, async (client) => {
      const scope = await loadShotGenerationScope(
        store.storyboards,
        client,
        reader,
        { shotId: shot.id },
        revision,
      );
      const [target] = await planShotAudio(
        client,
        scope.project,
        scope.shots,
        { requestId: randomUUID(), baseRevision: revision, modelRef },
        audio,
      );
      return target!.lines.map((line) => line.voiceRef);
    });
  }
  const missingVoice = { status: 409, code: 'SHOT_VOICE_REQUIRED' };
  await expect(planVoices(shot.revision)).rejects.toMatchObject(missingVoice);
  await store.subjects.patch(reader, role.id, { baseRevision: role.revision, voiceRef: local });
  const unbound = await store.projects.patch(reader, id, {
    baseRevision: project.revision,
    narratorVoiceRef: null,
  });
  await expect(planVoices(shot.revision)).rejects.toMatchObject(missingVoice);
  await store.projects.patch(reader, id, {
    baseRevision: unbound.revision,
    narratorVoiceRef: narrator,
  });
  const expectedVoices = [narrator, local, local, narrator];
  expect(await planVoices(shot.revision)).toEqual(expectedVoices);
  expect(await exportAudio()).toEqual([
    media.get('speech'),
    media.get('official'),
    media.get('speech'),
  ]);
  const origin = 'https://example.test';
  const server = createServer(
    createDramaHandler(service, async () => ({ userId: reader, sessionId: 'example' }), [origin]),
  );
  const { port } = await listenLoopback(server);
  onTestFinished(
    () =>
      new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      ),
  );
  const base = 'http://127.0.0.1:' + port + '/api/v1/';
  const headers = { origin, 'content-type': 'application/json' };
  const get = await fetch(base + 'drama-episodes/' + draft.episode_id + '/storyboard', { headers });
  expect(get.status).toBe(200);
  const view = ((await get.json()) as { shots: ShotRow[] }).shots[0]!;
  expect(view).toEqual(shot);
  async function patch(baseRevision: number, dialogues: ShotRow['dialogues'], expected = 200) {
    const result = await fetch(base + 'drama-shots/' + shot.id, {
      headers,
      method: 'PATCH',
      body: JSON.stringify({ requestId: randomUUID(), baseRevision, dialogues }),
    });
    expect(result.status).toBe(expected);
    const body = (await result.json()) as ShotRow;
    expect(JSON.stringify(body)).not.toContain('frozenAudioAssetId');
    return body;
  }
  await patch(1, [{ ...view.dialogues[0]!, frozenAudioAssetId: randomUUID() }], 400);
  // The fourth line has no frozen take. Its null marker is discarded on the first write.
  const normalized = await patch(1, view.dialogues);
  expect(normalized.revision).toBe(2);
  expect(normalized.dialogues).toStrictEqual([
    ...view.dialogues.slice(0, 3),
    { speaker: '旁白', text: '仅旧音色有成品' },
  ]);
  const same = await patch(normalized.revision, normalized.dialogues);
  expect(same.revision).toBe(normalized.revision);
  expect(same.dialogues).toEqual(normalized.dialogues);
  const changed = await patch(
    same.revision,
    same.dialogues.map((line, index) => (index === 1 ? { ...line, text: '改写旁白' } : line)),
  );
  expect(changed.dialogues[0]?.voiceRef).toBeNull();
  expect(changed.revision).toBe(3);
  expect(await exportAudio()).toEqual([media.get('speech'), media.get('speech')]);
  const narration = await patch(
    changed.revision,
    changed.dialogues.map((line, index) => (index === 0 ? { ...line, text: '新旁白' } : line)),
  );
  expect(narration.dialogues[0]).not.toHaveProperty('voiceRef');
  expect(await exportAudio()).toEqual([media.get('speech')]);
  const rewritten = await patch(
    narration.revision,
    narration.dialogues.map((line, index) => (index === 2 ? { ...line, text: '新对白' } : line)),
  );
  expect(rewritten.dialogues[2]).not.toHaveProperty('voiceRef');
  expect(await planVoices(rewritten.revision)).toEqual(expectedVoices);
  expect(await exportAudio()).toEqual([]);
  expect(await admitClaim(pool, reader, 'drama')).toEqual({
    status: 'ready',
    slot: 'drama',
    projectId: id,
    reused: true,
  });
  await pool.query("UPDATE mio_drama_projects SET status='archived' WHERE id=$1", [id]);
  expect(await claim(reader)).not.toBe(id);
  const noProvider = randomUUID();
  const other = await claim(noProvider, true);
  expect(await cleanupRetired(pool)).toBe(true);
  expect(
    (await pool.query('SELECT 1 FROM mio_drama_projects WHERE owner_id=$1', [system])).rows,
  ).toEqual([]);
  expect((await store.projects.get(noProvider, other)).narratorVoiceRef).toBeNull();
  expect(
    (await pool.query('SELECT dialogues FROM mio_drama_shots WHERE project_id=$1', [other])).rows[0]
      .dialogues[1].voiceRef,
  ).toBeNull();
  expect((await pool.query('SELECT * FROM mio_drama_operations')).rowCount).toBe(0);
});

it('exports and references the new takes after finishAudio, keeping the failed line frozen', async () => {
  const { pool, id, voice, narrator, audio, modelRef, store } = await claimedDrama();
  const { reader, local } = voice;
  const { rows } = await pool.query<{ id: string }>(
    'SELECT id FROM mio_drama_shots WHERE project_id=$1',
    [id],
  );
  const shot = await store.storyboards.findShot(pool, reader, rows[0]!.id);
  const role = await store.subjects.get(reader, shot.dialogues[2]!.subjectId!);
  await store.subjects.patch(reader, role.id, { baseRevision: role.revision, voiceRef: local });
  const project = await store.projects.patch(reader, id, {
    baseRevision: 1,
    narratorVoiceRef: narrator,
  });
  const job = await store.shotMedia.createAudios(
    reader,
    { shotId: shot.id },
    { requestId: randomUUID(), baseRevision: shot.revision, modelRef },
    audio,
  );
  const task = (
    await pool.query<ShotMediaTaskRow>(`SELECT ${taskColumns} FROM mio_drama_tasks WHERE id=$1`, [
      job.id,
    ])
  ).rows[0]!;
  const target = task.input.targets[0]!;
  if (target.kind !== 'audio') throw new Error('Expected audio target');
  const outputs = [null, randomUUID(), randomUUID(), randomUUID()] as const;
  const assets = new AssetStore(pool);
  for (const assetId of outputs) {
    if (assetId)
      await assets.publishAudio({
        assetId,
        ownerId: reader,
        filename: 'new.mp3',
        contentType: 'audio/mpeg',
        sizeBytes: 42,
        key: 'raw/' + assetId,
        etag: assetId,
      });
  }
  const result: ShotAudioResult = {
    kind: 'audio',
    shotId: shot.id,
    status: 'processing',
    errorCode: null,
    lines: outputs.map((assetId, dialogueIndex) => ({
      dialogueIndex,
      assetId,
      jobId: randomUUID(),
      clipId: null,
      status: assetId ? 'succeeded' : 'failed',
      durationMs: assetId ? 400 : null,
      errorCode: assetId ? null : 'AUDIO_FAILED',
    })),
  };
  const results = new ShotMediaResults(store.storyboards);
  const client = await pool.connect();
  try {
    await results.finishAudio(client, task, [result], 0, target, result);
  } finally {
    client.release();
  }
  const saved = await store.storyboards.findShot(pool, reader, shot.id);
  expect(saved.revision).toBe(shot.revision + 1);
  await transaction(pool, async (db) => {
    const board = await storyboardExportSource(db, store.storyboards, reader, shot.episodeId, {});
    expect(board.snapshot.shots[0]!.audioClips.map((clip) => clip.assetId)).toEqual([
      shot.dialogues[0]!.frozenAudioAssetId,
      ...outputs.slice(1),
    ]);
    const lines = shotMediaDialogues([saved], project, await projectMediaSubjects(db, project));
    const video = (await latestShotSpeechClips(db, project, lines)).get(shot.id)!;
    expect([...video.values()].map((clip) => clip.assetId)).toEqual(outputs.slice(1));
  });
  expect(saved.dialogues).toStrictEqual([
    shot.dialogues[0],
    { speaker: '旁白', text: '旁白', voiceRef: local },
    { speaker: '主角', subjectId: role.id, text: '继承' },
    { speaker: '旁白', text: '仅旧音色有成品' },
  ]);
});

it('pins the admitted revision through replacement and compensates an account closure during a real worker copy', async () => {
  const voice = await voiceFixture();
  const database = await authDatabase();
  const pool = new Pool({ connectionString: database.url });
  onTestFinished(async () => {
    await pool.end();
    await database.close();
  });
  await pool.query(assetSchemaSQL);
  await pool.query(dramaSchemaSQL);
  const f = await seedProject(pool, voice);
  const runtime = { objects: f.objects, pool, voices: voice.voices };
  await enqueuePublish(pool, 'admin', 'drama', {
    userId: voice.author,
    projectId: f.project,
    expectedRevision: 0,
  });
  await runNextExample(runtime);
  const before = f.bytes.size;
  const started = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const copy = f.objects.copy;
  f.objects.copy = async (...params) => {
    started.resolve();
    await resume.promise;
    return copy(...params);
  };
  const interrupted = randomUUID();
  const service = createHomeExamples(runtime);
  try {
    const queued = await service.claim(voice.reader, 'drama');
    expect(queued).toMatchObject({ status: 'pending', slot: 'drama' });
    if (queued.status !== 'pending') throw new Error('not admitted');
    await started.promise;
    const second = randomUUID();
    const another = await service.claim(second, 'drama');
    if (another.status !== 'pending') throw new Error('second not admitted');
    // Simulate a second process exiting between admission and dispatch.
    await admitClaim(pool, interrupted, 'drama');
    await clearExample(pool, 'drama', 1);
    await new AccountDomainStore(pool).closeAccount(voice.reader, new Date());
    expect(await cleanupRetired(pool)).toBe(false);
    resume.resolve();
    await expect
      .poll(async () => (await service.claimJob(voice.reader, queued.jobId)).status)
      .toBe('failed');
    await expect
      .poll(async () => (await service.claimJob(second, another.jobId)).status)
      .toBe('succeeded');
    expect(
      (await pool.query('SELECT 1 FROM mio_home_example_claims WHERE owner_id=$1', [voice.reader]))
        .rowCount,
    ).toBe(0);
    expect(
      (await pool.query('SELECT 1 FROM mio_assets WHERE owner_id=$1', [voice.reader])).rowCount,
    ).toBe(0);
    expect(f.bytes.size).toBe(before + f.ids.length);
    expect(await service.cards()).toEqual({ canvas: null, drama: null });
  } finally {
    resume.resolve();
    await service.close();
  }
  expect(await cleanupRetired(pool)).toBe(false);
  const lost = await pool.query<{ id: string }>(
    `UPDATE mio_home_example_jobs SET created_at=now()-interval '31 minutes'
     WHERE actor_id=$1 AND status='pending' RETURNING id`,
    [interrupted],
  );
  expect(await runNextExample(runtime)).toBe(true);
  expect(await claimJob(pool, interrupted, lost.rows[0]!.id)).toMatchObject({
    status: 'failed',
    errorCode: 'HOME_EXAMPLE_REVISION_CONFLICT',
    projectId: null,
  });
  expect(await cleanupRetired(pool)).toBe(true);
});
