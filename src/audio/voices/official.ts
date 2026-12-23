/** Only active system records with the same upstream ID may be adopted in place. */
export const unlinkedOfficialVoices = `FROM mio_provider_configs p CROSS JOIN mio_official_voices o
  LEFT JOIN mio_provider_voices v ON v.provider_id=p.id AND v.source='system' AND v.upstream_id=o.upstream_id
  WHERE p.provider_type='onelink' AND o.published AND v.official_voice_id IS NULL
    AND (v.id IS NULL OR (v.present AND v.deleted_at IS NULL AND v.clone_status='ready'))
    AND NOT EXISTS(SELECT 1 FROM mio_closed_accounts x WHERE x.user_id=p.owner_id)`;

/** Reuse existing references, including favorites. Current model eligibility is computed on read. */
export async function linkOfficialVoices(
  client: { query(sql: string, values: unknown[]): Promise<unknown> },
  scope: { voiceIds: string[] } | { providerId: string },
) {
  const onPublish = 'voiceIds' in scope;
  // Take the provider FK lock before competing for voice uniqueness. Discovery
  // already holds that provider row and otherwise deadlocks with first-page repair.
  await client.query(
    `INSERT INTO mio_provider_voices AS target(provider_id,source,upstream_id,name,descriptions,seen_seq,official_voice_id)
     SELECT p.id,'system',o.upstream_id,o.name,'[]'::jsonb,1,o.id
     ${unlinkedOfficialVoices}
       AND ${onPublish ? 'o.id=ANY($1::uuid[])' : 'p.id=$1'}
       AND (v.id IS NOT NULL OR EXISTS (
         SELECT 1 FROM mio_provider_models m JOIN mio_provider_model_routes r
           ON r.provider_type=p.provider_type AND r.raw_model_id=m.raw_model_id
         WHERE m.provider_id=p.id AND m.membership_state='current' AND m.unavailable_reason IS NULL
           AND r.vendor='minimax' AND r.operation='audio.tts' AND r.enabled))
     ORDER BY p.id,o.id FOR KEY SHARE OF p
     ON CONFLICT(provider_id,source,upstream_id) DO UPDATE SET official_voice_id=EXCLUDED.official_voice_id,updated_at=now()
     WHERE target.official_voice_id IS NULL AND target.present AND target.deleted_at IS NULL AND target.clone_status='ready'`,
    [onPublish ? scope.voiceIds : scope.providerId],
  );
}
