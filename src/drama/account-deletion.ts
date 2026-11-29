import type { AccountDomainStore } from '../account-deletion/domain-store.ts';

/** Business rows disappear before the shared asset-hold release/GC steps. */
export function deleteDramaAccount(store: AccountDomainStore, ownerId: string) {
  return store.batch(ownerId, 'drama', async (client) => {
    for (const table of [
      'mio_drama_tasks',
      'mio_drama_script_revisions',
      'mio_drama_structures',
      'mio_drama_operations',
      'mio_drama_requests',
      'mio_drama_episodes',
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
      `DELETE FROM mio_drama_projects WHERE id IN (
      SELECT p.id FROM mio_drama_projects p WHERE p.owner_id=$1
        AND NOT EXISTS(SELECT 1 FROM mio_drama_operations o WHERE o.source_project_id=p.id)
        AND NOT EXISTS(SELECT 1 FROM mio_drama_tasks t WHERE t.project_id=p.id)
        AND NOT EXISTS(SELECT 1 FROM mio_drama_script_revisions r WHERE r.project_id=p.id)
        AND NOT EXISTS(SELECT 1 FROM mio_drama_structures s WHERE s.project_id=p.id)
        AND NOT EXISTS(SELECT 1 FROM mio_drama_episodes e WHERE e.project_id=p.id)
        AND NOT EXISTS(SELECT 1 FROM mio_drama_script_workspaces w WHERE w.project_id=p.id)
      ORDER BY p.id LIMIT 100)`,
      [ownerId],
    );
    return (
      await client.query<{ remaining: number }>(
        `SELECT (
      (SELECT count(*) FROM mio_drama_tasks WHERE owner_id=$1)+
      (SELECT count(*) FROM mio_drama_script_revisions WHERE owner_id=$1)+
      (SELECT count(*) FROM mio_drama_structures WHERE owner_id=$1)+
      (SELECT count(*) FROM mio_drama_operations WHERE owner_id=$1)+
      (SELECT count(*) FROM mio_drama_requests WHERE owner_id=$1)+
      (SELECT count(*) FROM mio_drama_episodes WHERE owner_id=$1)+
      (SELECT count(*) FROM mio_drama_script_workspaces WHERE owner_id=$1)+
      (SELECT count(*) FROM mio_drama_projects WHERE owner_id=$1)+
      (SELECT count(*) FROM mio_visual_styles WHERE owner_id=$1))::integer AS remaining`,
        [ownerId],
      )
    ).rows[0]!.remaining;
  });
}
