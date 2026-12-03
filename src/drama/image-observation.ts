const imageActions = "('subject_image','subject_edit','shot_image','shot_image_edit')";
const stoppedStates = "('unknown','failed','conflicted')";
const unsettledImage = `'$[*] ? (@.jobId.type() == "string" && (
  @.status == "unknown" || (@.status == "failed" && @.candidateIds.size() == 0
    && @.errorCode != "ASSET_NOT_FOUND") || (@.status == "conflicted" && @.subjectId.type() == "string")
  ))'::jsonpath`;

type TaskAlias = 't' | 'mio_drama_tasks';

/** Earlier subject workers committed the final candidate before committing the parent state. */
export function legacySubjectImageTask(task?: TaskAlias) {
  const prefix = task === undefined ? '' : `${task}.`;
  return `${prefix}action IN ('subject_image','subject_edit') AND ${prefix}state='unknown'
    AND jsonb_typeof(${prefix}output)='array'
    AND NOT (${prefix}output @? '$[*] ? (@.status == "pending" || @.status == "processing" || @.status == "unknown")')`;
}

export const imageObservationIndexSQL = `
-- Upgrade the previous time-only index once.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_index WHERE indrelid='mio_drama_tasks'::regclass
      AND indexrelid=to_regclass('mio_drama_tasks_image_observation')
      AND pg_get_indexdef(indexrelid,1,true)<>'action'
  ) THEN
    DROP INDEX mio_drama_tasks_image_observation;
  END IF;
END $$;
CREATE INDEX IF NOT EXISTS mio_drama_tasks_image_observation ON mio_drama_tasks(action,created_at,id)
  WHERE action IN ${imageActions} AND state IN ${stoppedStates}
    AND (output @? ${unsettledImage} OR (${legacySubjectImageTask()}));
`;

/** The native producer owns recovery. A failed target wakes only when the same job has a usable final receipt. */
export function imageObservations(task: TaskAlias) {
  return `SELECT j.id FROM jsonb_array_elements(${task}.output) item
    JOIN mio_image_jobs j ON j.id=(item->>'jobId')::uuid AND j.owner_id=${task}.owner_id
    WHERE (item->>'status'='unknown' AND j.state NOT IN ('unknown','materialization_failed'))
      OR (j.upstream_task_id IS NOT NULL AND j.state IN ('completed','partial') AND (
        (item->>'status'='failed' AND item->'candidateIds'='[]'::jsonb
          AND item->>'errorCode' IS DISTINCT FROM 'ASSET_NOT_FOUND'
          AND EXISTS (SELECT 1 FROM mio_image_outputs o WHERE o.job_id=j.id))
        OR (item->>'status'='conflicted' AND item ? 'subjectId'
          AND NOT EXISTS (SELECT 1 FROM mio_drama_subjects s
            WHERE s.owner_id=${task}.owner_id AND s.project_id=${task}.project_id
              AND s.id=(item->>'subjectId')::uuid)
          AND EXISTS (SELECT 1 FROM mio_asset_history h
            WHERE h.owner_id=${task}.owner_id AND h.project_id=${task}.project_id
              AND h.context_type='drama_subject' AND h.context_id=(item->>'subjectId')::uuid
              AND h.producer_kind='image' AND h.business_task_id=j.id::text AND NOT h.source_deleted)
        )
      ))`;
}

export function hasImageObservation(task: TaskAlias) {
  return `${task}.action IN ${imageActions} AND ${task}.state IN ${stoppedStates}
    AND ((${task}.output @? ${unsettledImage} AND EXISTS (${imageObservations(task)}))
      OR (${legacySubjectImageTask(task)}))`;
}
