/** Publication and successful discovery are the two points where a new pairing can appear.
 * Keep local identities stable. Eligibility (including preferences) is evaluated on read. */
export async function linkOfficialVoices(
  client: { query(sql: string, values: unknown[]): Promise<unknown> },
  scope: { voiceId: string } | { providerId: string },
) {
  const onPublish = 'voiceId' in scope;
  // Serialize publication with discovery without locking unrelated user configurations.
  // A discovery has already acquired a shared catalog lock before locking its own owner.
  await client.query(
    `WITH approved AS MATERIALIZED (
       SELECT o.id, o.upstream_id, o.name, array_agg(c.raw_model_id) AS models
       FROM mio_official_voices o JOIN mio_official_voice_models b ON b.voice_id=o.id
       JOIN mio_provider_catalog_models c ON c.model_key=b.catalog_model_key
       WHERE o.published ${onPublish ? 'AND o.id=$1' : ''}
       GROUP BY o.id
     ), candidates AS (
       SELECT p.id AS provider_id,p.owner_id,a.*
       FROM mio_provider_configs p JOIN approved a ON EXISTS (
         SELECT 1 FROM mio_provider_models m WHERE m.provider_id=p.id AND m.raw_model_id=ANY(a.models)
           AND m.membership_state='current' AND m.unavailable_reason IS NULL)
       WHERE p.provider_type='onelink' ${onPublish ? '' : 'AND p.id=$1'}
         AND NOT EXISTS(SELECT 1 FROM mio_closed_accounts x WHERE x.user_id=p.owner_id)
         AND NOT EXISTS(SELECT 1 FROM mio_provider_voices v WHERE v.provider_id=p.id AND v.source='system'
           AND v.upstream_id=a.upstream_id AND v.official_voice_id IS NOT NULL)
     )
     INSERT INTO mio_provider_voices AS v(provider_id,source,upstream_id,name,descriptions,seen_seq,official_voice_id)
     SELECT c.provider_id,'system',c.upstream_id,c.name,'[]'::jsonb,1,c.id FROM candidates c
     ORDER BY c.provider_id,c.id
     ON CONFLICT(provider_id,source,upstream_id) DO UPDATE SET official_voice_id=EXCLUDED.official_voice_id,updated_at=now()
     WHERE v.official_voice_id IS NULL AND v.present AND v.deleted_at IS NULL AND v.clone_status='ready'
       AND EXISTS (
         SELECT 1 FROM approved a WHERE a.id=EXCLUDED.official_voice_id
           AND (CASE WHEN v.registration_model_key IS NOT NULL THEN EXISTS (
             SELECT 1 FROM mio_provider_models m WHERE m.provider_id=v.provider_id
               AND m.model_key=v.registration_model_key AND m.raw_model_id=ANY(a.models))
           -- A temporary loss of access (for example after changing key) cannot
           -- establish that an unbound legacy voice never worked for that model.
           ELSE NOT EXISTS (
             SELECT 1 FROM mio_provider_models m JOIN mio_provider_model_routes r
               ON r.provider_type='onelink' AND r.raw_model_id=m.raw_model_id
             WHERE m.provider_id=v.provider_id
               AND r.operation='audio.tts' AND r.vendor='minimax' AND NOT (m.raw_model_id=ANY(a.models)))
           END)
           AND NOT EXISTS (
             SELECT 1 FROM mio_audio_jobs j JOIN mio_provider_configs p ON p.owner_id=j.owner_id
             WHERE p.id=v.provider_id AND j.kind='tts' AND j.input->>'voiceRef'=v.id::text
               AND j.status IN ('ready','queued','submitted','unknown','materializing')
               AND (j.admission->>'modelId'=ANY(a.models)) IS NOT TRUE)
       )`,
    [onPublish ? scope.voiceId : scope.providerId],
  );
}
