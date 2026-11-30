/** Real retained positions; archived projects keep the same independent holds. */
export const dramaPositionTables = [
  'mio_drama_projects',
  'mio_drama_subjects',
  'mio_drama_subject_candidates',
  'mio_drama_subject_references',
  'mio_drama_episodes',
  'mio_drama_storyboard_sets',
  'mio_drama_shots',
  'mio_drama_shot_candidates',
] as const;

export const dramaPositionsSQL = [
  "SELECT p.id AS project_id,p.owner_id,p.cover_asset_id AS asset_id,'drama-project-cover'::text AS kind,p.id::text AS resource_id,'cover'::text AS position_key FROM mio_drama_projects p WHERE p.cover_asset_id IS NOT NULL",
  "SELECT s.project_id,c.owner_id,c.asset_id,'drama-subject-candidate'::text,s.id::text,c.id::text FROM mio_drama_subject_candidates c JOIN mio_drama_subjects s ON s.id=c.subject_id AND s.owner_id=c.owner_id",
  "SELECT s.project_id,c.owner_id,c.asset_id,'drama-subject-final'::text,s.id::text,'final'::text FROM mio_drama_subjects s JOIN mio_drama_subject_candidates c ON c.id=s.primary_candidate_id AND c.subject_id=s.id AND c.owner_id=s.owner_id",
  "SELECT s.project_id,r.owner_id,r.asset_id,'drama-subject-reference'::text,s.id::text,r.asset_id::text FROM mio_drama_subject_references r JOIN mio_drama_subjects s ON s.id=r.subject_id AND s.owner_id=r.owner_id",
  "SELECT b.project_id,c.owner_id,c.asset_id,'drama-shot-candidate'::text,sh.id::text,c.id::text FROM mio_drama_shot_candidates c JOIN mio_drama_shots sh ON sh.id=c.shot_id AND sh.owner_id=c.owner_id JOIN mio_drama_storyboard_sets b ON b.id=sh.set_id AND b.owner_id=sh.owner_id",
  "SELECT b.project_id,c.owner_id,c.asset_id,'drama-shot-image-final'::text,sh.id::text,'final'::text FROM mio_drama_shots sh JOIN mio_drama_shot_candidates c ON c.id=sh.primary_image_candidate_id AND c.shot_id=sh.id AND c.owner_id=sh.owner_id AND c.media_type='image' JOIN mio_drama_storyboard_sets b ON b.id=sh.set_id AND b.owner_id=sh.owner_id",
  "SELECT b.project_id,c.owner_id,c.asset_id,'drama-shot-video-final'::text,sh.id::text,'final'::text FROM mio_drama_shots sh JOIN mio_drama_shot_candidates c ON c.id=sh.primary_video_candidate_id AND c.shot_id=sh.id AND c.owner_id=sh.owner_id AND c.media_type='video' JOIN mio_drama_storyboard_sets b ON b.id=sh.set_id AND b.owner_id=sh.owner_id",
].join(' UNION ALL ');
