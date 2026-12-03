import type { AccountDomainStore } from '../account-deletion/domain-store.ts';

/** Business rows disappear before the shared asset-hold release/GC steps. */
export function deleteDramaAccount(store: AccountDomainStore, ownerId: string) {
  return store.batch(ownerId, 'drama', async (client) => {
    for (const table of [
      'mio_drama_tasks',
      'mio_drama_compositions',
      'mio_drama_composition_renders',
      'mio_drama_exports',
      'mio_drama_shot_subjects',
      'mio_drama_shot_candidates',
      'mio_drama_shot_audio_clips',
      'mio_drama_script_revisions',
      'mio_drama_structures',
      'mio_drama_operations',
      'mio_drama_requests',
      'mio_drama_episode_subjects',
      'mio_drama_subject_candidates',
      'mio_drama_subject_references',
      'mio_drama_script_workspaces',
      'mio_visual_styles',
    ]) {
      await client.query(
        `DELETE FROM ${table} WHERE ctid IN (SELECT ctid FROM ${table} WHERE owner_id=$1 LIMIT 100)`,
        [ownerId],
      );
    }
    // Remove only parents without children, so cascades cannot bypass the per-table batch bound.
    await client.query(
      `DELETE FROM mio_drama_shots WHERE id IN (
      SELECT s.id FROM mio_drama_shots s WHERE s.owner_id=$1
        AND NOT EXISTS(SELECT 1 FROM mio_drama_shot_subjects r WHERE r.shot_id=s.id)
        AND NOT EXISTS(SELECT 1 FROM mio_drama_shot_candidates c WHERE c.shot_id=s.id)
        AND NOT EXISTS(SELECT 1 FROM mio_drama_shot_audio_clips a WHERE a.shot_id=s.id)
      ORDER BY s.id LIMIT 100)`,
      [ownerId],
    );
    await client.query(
      `DELETE FROM mio_drama_subjects WHERE id IN (
      SELECT s.id FROM mio_drama_subjects s WHERE s.owner_id=$1
        AND NOT EXISTS(SELECT 1 FROM mio_drama_subject_candidates c WHERE c.subject_id=s.id)
        AND NOT EXISTS(SELECT 1 FROM mio_drama_subject_references r WHERE r.subject_id=s.id)
        AND NOT EXISTS(SELECT 1 FROM mio_drama_episode_subjects e WHERE e.subject_id=s.id)
        AND NOT EXISTS(SELECT 1 FROM mio_drama_shot_subjects r WHERE r.subject_id=s.id)
      ORDER BY s.id LIMIT 100)`,
      [ownerId],
    );
    await client.query(
      `DELETE FROM mio_drama_storyboard_sets WHERE id IN (
      SELECT v.id FROM mio_drama_storyboard_sets v WHERE v.owner_id=$1
        AND NOT EXISTS(SELECT 1 FROM mio_drama_shots s WHERE s.set_id=v.id)
      ORDER BY v.id LIMIT 100)`,
      [ownerId],
    );
    await client.query(
      `DELETE FROM mio_drama_script_sources WHERE id IN (
      SELECT s.id FROM mio_drama_script_sources s WHERE s.owner_id=$1
        AND NOT EXISTS(SELECT 1 FROM mio_drama_storyboard_sets v WHERE v.source_id=s.id)
      ORDER BY s.id LIMIT 100)`,
      [ownerId],
    );
    await client.query(
      `DELETE FROM mio_drama_episodes WHERE id IN (
      SELECT e.id FROM mio_drama_episodes e WHERE e.owner_id=$1
        AND NOT EXISTS(SELECT 1 FROM mio_drama_episode_subjects s WHERE s.episode_id=e.id)
        AND NOT EXISTS(SELECT 1 FROM mio_drama_storyboard_sets v WHERE v.episode_id=e.id)
        AND NOT EXISTS(SELECT 1 FROM mio_drama_script_sources s WHERE s.episode_id=e.id)
        AND NOT EXISTS(SELECT 1 FROM mio_drama_compositions c WHERE c.owner_id=$1 AND c.episode_id=e.id)
        AND NOT EXISTS(SELECT 1 FROM mio_drama_exports x WHERE x.owner_id=$1 AND x.episode_id=e.id)
      ORDER BY e.id LIMIT 100)`,
      [ownerId],
    );
    await client.query(
      `DELETE FROM mio_drama_projects WHERE id IN (
      SELECT p.id FROM mio_drama_projects p WHERE p.owner_id=$1
        AND NOT EXISTS(SELECT 1 FROM mio_drama_operations o WHERE o.owner_id=$1 AND o.source_project_id=p.id)
        AND NOT EXISTS(SELECT 1 FROM mio_drama_tasks t WHERE t.owner_id=$1 AND t.project_id=p.id)
        AND NOT EXISTS(SELECT 1 FROM mio_drama_composition_renders r WHERE r.owner_id=$1 AND r.project_id=p.id)
        AND NOT EXISTS(SELECT 1 FROM mio_drama_exports x WHERE x.owner_id=$1 AND x.project_id=p.id)
        AND NOT EXISTS(SELECT 1 FROM mio_drama_script_revisions r WHERE r.owner_id=$1 AND r.project_id=p.id)
        AND NOT EXISTS(SELECT 1 FROM mio_drama_script_sources s WHERE s.project_id=p.id)
        AND NOT EXISTS(SELECT 1 FROM mio_drama_structures s WHERE s.owner_id=$1 AND s.project_id=p.id)
        AND NOT EXISTS(SELECT 1 FROM mio_drama_subjects s WHERE s.project_id=p.id)
        AND NOT EXISTS(SELECT 1 FROM mio_drama_episodes e WHERE e.project_id=p.id)
        AND NOT EXISTS(SELECT 1 FROM mio_drama_script_workspaces w WHERE w.owner_id=$1 AND w.project_id=p.id)
      ORDER BY p.id LIMIT 100)`,
      [ownerId],
    );
    return (
      await client.query<{ remaining: number }>(
        `SELECT (
      (SELECT count(*) FROM mio_drama_tasks WHERE owner_id=$1)+
      (SELECT count(*) FROM mio_drama_compositions WHERE owner_id=$1)+
      (SELECT count(*) FROM mio_drama_composition_renders WHERE owner_id=$1)+
      (SELECT count(*) FROM mio_drama_exports WHERE owner_id=$1)+
      (SELECT count(*) FROM mio_drama_script_revisions WHERE owner_id=$1)+
      (SELECT count(*) FROM mio_drama_script_sources WHERE owner_id=$1)+
      (SELECT count(*) FROM mio_drama_storyboard_sets WHERE owner_id=$1)+
      (SELECT count(*) FROM mio_drama_shots WHERE owner_id=$1)+
      (SELECT count(*) FROM mio_drama_shot_subjects WHERE owner_id=$1)+
      (SELECT count(*) FROM mio_drama_shot_candidates WHERE owner_id=$1)+
      (SELECT count(*) FROM mio_drama_shot_audio_clips WHERE owner_id=$1)+
      (SELECT count(*) FROM mio_drama_structures WHERE owner_id=$1)+
      (SELECT count(*) FROM mio_drama_operations WHERE owner_id=$1)+
      (SELECT count(*) FROM mio_drama_requests WHERE owner_id=$1)+
      (SELECT count(*) FROM mio_drama_subjects WHERE owner_id=$1)+
      (SELECT count(*) FROM mio_drama_episode_subjects WHERE owner_id=$1)+
      (SELECT count(*) FROM mio_drama_subject_candidates WHERE owner_id=$1)+
      (SELECT count(*) FROM mio_drama_subject_references WHERE owner_id=$1)+
      (SELECT count(*) FROM mio_drama_episodes WHERE owner_id=$1)+
      (SELECT count(*) FROM mio_drama_script_workspaces WHERE owner_id=$1)+
      (SELECT count(*) FROM mio_drama_projects WHERE owner_id=$1)+
      (SELECT count(*) FROM mio_visual_styles WHERE owner_id=$1))::integer AS remaining`,
        [ownerId],
      )
    ).rows[0]!.remaining;
  });
}
