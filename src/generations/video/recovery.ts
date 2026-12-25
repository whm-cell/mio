// Jobs j and executions e. An outstanding submission receipt and a missing
// output in a retained checkpoint both make an otherwise terminal job live.
export const videoRecoverableSQL = `(e.phase='done' AND (
        (j.state='unknown' AND j.error_code='VIDEO_SUBMISSION_UNKNOWN' AND e.checkpoint IS NULL
          AND e.query_attempt<e.async_max_queries AND e.async_deadline>statement_timestamp())
        OR (j.state='failed' AND e.checkpoint->>'cleaned' IS DISTINCT FROM 'true'
          AND e.checkpoint @? '$.subtitlePipeline.chunks[*] ? (
            @.state == "staged_verified" ||
            (@.state == "failed" && @.errorCode == "VIDEO_MATERIALIZATION_FAILED" &&
             exists(@.childJobId) && exists(@.sliceAssetId))
          )')
        OR (j.state IN ('partial','materialization_failed') AND e.checkpoint->>'cleaned' IS DISTINCT FROM 'true'
          AND CASE WHEN jsonb_typeof(e.checkpoint->'videos')='array' THEN
            jsonb_array_length(e.checkpoint->'videos')<=16 AND EXISTS(
              SELECT 1 FROM jsonb_array_elements(e.checkpoint->'videos') WITH ORDINALITY v(value,idx)
              WHERE jsonb_typeof(v.value->'url')='string' AND NOT EXISTS(
                SELECT 1 FROM mio_video_outputs o WHERE o.job_id=j.id AND o.output_index=v.idx-1
                  AND o.phase='registered')) ELSE false END)
      )) IS TRUE`;
