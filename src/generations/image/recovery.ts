const commandExpires = "to_timestamp((j.command->>'expiresAt')::double precision/1000)";
export const queryDeadline = `LEAST(j.async_deadline,${commandExpires})`;
export const queryWindow = `j.async_deadline>statement_timestamp() AND ${commandExpires}>statement_timestamp()`;
export const imageRecoverableSQL = `(e.job_id IS NOT NULL AND (
            j.state='materialization_failed' AND j.active_recovery_seq<2147483647
            OR j.state IN ('failed','unknown') AND j.upstream_task_id IS NOT NULL
              AND j.query_attempt<j.async_max_queries AND ${queryWindow}
          )) IS TRUE`;
