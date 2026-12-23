/** D4 extends existing XLSX versions in place and keeps media positions in U1. */
export const storyboardSchemaSQL = `
ALTER TABLE mio_drama_script_sources ADD COLUMN IF NOT EXISTS episode_id uuid;
ALTER TABLE mio_drama_script_sources DROP CONSTRAINT IF EXISTS mio_drama_source_episode;
ALTER TABLE mio_drama_script_sources ADD CONSTRAINT mio_drama_source_episode
  FOREIGN KEY(owner_id,project_id,episode_id) REFERENCES mio_drama_episodes(owner_id,project_id,id) ON DELETE CASCADE;
CREATE INDEX IF NOT EXISTS mio_drama_source_episode ON mio_drama_script_sources(episode_id) WHERE episode_id IS NOT NULL;
ALTER TABLE mio_drama_shots ADD COLUMN IF NOT EXISTS image_prompt text NOT NULL DEFAULT '';
ALTER TABLE mio_drama_shots ADD COLUMN IF NOT EXISTS video_prompt text NOT NULL DEFAULT '';
ALTER TABLE mio_drama_shots ADD COLUMN IF NOT EXISTS source_row jsonb;
ALTER TABLE mio_drama_shots ADD COLUMN IF NOT EXISTS director_meta jsonb NOT NULL DEFAULT '{}';
ALTER TABLE mio_drama_shots ADD COLUMN IF NOT EXISTS creation_form jsonb NOT NULL DEFAULT
  '{"videoFramePrompt":null,"firstFrameAssetId":null,"lastFrameAssetId":null,"references":[]}';
ALTER TABLE mio_drama_shots ALTER COLUMN creation_form SET DEFAULT
  '{"videoFramePrompt":null,"firstFrameAssetId":null,"lastFrameAssetId":null,"references":[]}';
ALTER TABLE mio_drama_shots ADD COLUMN IF NOT EXISTS final_image_candidate_id uuid;
ALTER TABLE mio_drama_shots ADD COLUMN IF NOT EXISTS final_video_candidate_id uuid;
CREATE UNIQUE INDEX IF NOT EXISTS mio_drama_shots_owner_project ON mio_drama_shots(owner_id,project_id,id);

CREATE TABLE IF NOT EXISTS mio_drama_shot_subjects (
  owner_id text NOT NULL, project_id uuid NOT NULL, shot_id uuid NOT NULL, subject_id uuid NOT NULL,
  position integer NOT NULL CHECK(position>=0),
  PRIMARY KEY(shot_id,subject_id), UNIQUE(shot_id,position),
  FOREIGN KEY(owner_id,project_id,shot_id) REFERENCES mio_drama_shots(owner_id,project_id,id) ON DELETE CASCADE,
  FOREIGN KEY(owner_id,project_id,subject_id) REFERENCES mio_drama_subjects(owner_id,project_id,id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS mio_drama_shot_subjects_subject ON mio_drama_shot_subjects(subject_id,shot_id);
CREATE INDEX IF NOT EXISTS mio_drama_shot_subjects_owner ON mio_drama_shot_subjects(owner_id,shot_id);

CREATE TABLE IF NOT EXISTS mio_drama_shot_candidates (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), owner_id text NOT NULL, project_id uuid NOT NULL,
  shot_id uuid NOT NULL, asset_id uuid NOT NULL, media_type text NOT NULL CHECK(media_type IN ('image','video')),
  source text NOT NULL CHECK(source IN ('generated','edited','project_upload','library_selected')),
  display_prompt text, task_id uuid, output_index integer CHECK(output_index>=0),
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY(owner_id,project_id,shot_id) REFERENCES mio_drama_shots(owner_id,project_id,id) ON DELETE CASCADE,
  FOREIGN KEY(owner_id,asset_id) REFERENCES mio_assets(owner_id,id) DEFERRABLE INITIALLY DEFERRED,
  UNIQUE(shot_id,id), UNIQUE(shot_id,task_id,output_index)
);
ALTER TABLE mio_drama_shot_candidates ADD COLUMN IF NOT EXISTS generation_snapshot jsonb;
CREATE INDEX IF NOT EXISTS mio_drama_shot_candidates_owner ON mio_drama_shot_candidates(owner_id,id);
CREATE INDEX IF NOT EXISTS mio_drama_shot_candidates_asset ON mio_drama_shot_candidates(owner_id,asset_id);
ALTER TABLE mio_drama_shots DROP CONSTRAINT IF EXISTS mio_drama_shot_image_final;
ALTER TABLE mio_drama_shots ADD CONSTRAINT mio_drama_shot_image_final
  FOREIGN KEY(id,final_image_candidate_id) REFERENCES mio_drama_shot_candidates(shot_id,id)
  ON DELETE SET NULL (final_image_candidate_id) DEFERRABLE INITIALLY DEFERRED;
ALTER TABLE mio_drama_shots DROP CONSTRAINT IF EXISTS mio_drama_shot_video_final;
ALTER TABLE mio_drama_shots ADD CONSTRAINT mio_drama_shot_video_final
  FOREIGN KEY(id,final_video_candidate_id) REFERENCES mio_drama_shot_candidates(shot_id,id)
  ON DELETE SET NULL (final_video_candidate_id) DEFERRABLE INITIALLY DEFERRED;

CREATE TABLE IF NOT EXISTS mio_drama_shot_audio_clips (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), owner_id text NOT NULL, project_id uuid NOT NULL,
  shot_id uuid NOT NULL, asset_id uuid NOT NULL, task_id uuid, output_index integer CHECK(output_index>=0),
  dialogue_index integer NOT NULL CHECK(dialogue_index>=0), voice_ref uuid NOT NULL,
  transcript text NOT NULL, duration_ms integer CHECK(duration_ms>=0),
  FOREIGN KEY(owner_id,project_id,shot_id) REFERENCES mio_drama_shots(owner_id,project_id,id) ON DELETE CASCADE,
  FOREIGN KEY(owner_id,asset_id) REFERENCES mio_assets(owner_id,id) DEFERRABLE INITIALLY DEFERRED,
  UNIQUE(shot_id,task_id,output_index)
);
CREATE INDEX IF NOT EXISTS mio_drama_shot_audio_owner ON mio_drama_shot_audio_clips(owner_id,id);
CREATE INDEX IF NOT EXISTS mio_drama_shot_audio_asset ON mio_drama_shot_audio_clips(owner_id,asset_id);
CREATE INDEX IF NOT EXISTS mio_drama_shot_audio_order ON mio_drama_shot_audio_clips(shot_id,dialogue_index,id);
ALTER TABLE mio_drama_shot_audio_clips ADD COLUMN IF NOT EXISTS speed double precision;
ALTER TABLE mio_drama_shot_audio_clips ADD COLUMN IF NOT EXISTS dialogue_speed double precision;

ALTER TABLE mio_drama_tasks DROP CONSTRAINT IF EXISTS mio_drama_tasks_action_check;
ALTER TABLE mio_drama_tasks ADD CONSTRAINT mio_drama_tasks_action_check CHECK(action IN (
  'script_confirm','script_resplit','episode_regenerate','script_blueprint_refresh','episode_script_generate','subject_extract','subject_fields',
  'subject_image','subject_edit','storyboard_generate','storyboard_rework','shot_image','shot_image_edit','shot_audio',
  'shot_video','shot_frame','shot_video_trim'
));
-- Only replace the earlier recovery index, which omitted unknown jobs without a recovery marker.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_index WHERE indrelid='mio_drama_tasks'::regclass
      AND indexrelid=to_regclass('mio_drama_tasks_video_recovery')
      AND strpos(pg_get_expr(indpred,indrelid),'unknown')=0
  ) THEN
    DROP INDEX mio_drama_tasks_video_recovery;
  END IF;
END $$;
CREATE INDEX IF NOT EXISTS mio_drama_tasks_video_recovery ON mio_drama_tasks(created_at,id)
  WHERE action='shot_video' AND
    (state='unknown' OR (state IN ('failed','conflicted') AND output @? '$[*].recovery'));
CREATE INDEX IF NOT EXISTS mio_drama_tasks_media_edit_unknown ON mio_drama_tasks(created_at,id)
  WHERE action IN ('shot_frame','shot_video_trim') AND state='unknown';
`;
