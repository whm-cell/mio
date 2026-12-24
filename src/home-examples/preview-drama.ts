import type { AssetObjectStore } from '../assets/contracts.ts';
import type { EpisodeRow } from '../drama/contracts.ts';
import type { ShotRow } from '../drama/storyboard-contracts.ts';
import { replaceSubjectMentions } from '../drama/storyboard-references.ts';
import type { SubjectRow } from '../drama/subject-contracts.ts';
import {
  HOME_EXAMPLE_OWNER_ID as system,
  type AssetTransaction,
  type DramaFilm,
} from './contracts.ts';
import { previewMedia } from './preview-media.ts';

type Episode = Pick<EpisodeRow, 'id' | 'episodeNumber' | 'title' | 'summary' | 'text'>;
type Subject = Pick<SubjectRow, 'id' | 'kind' | 'name' | 'description' | 'attributes'> & {
  episodeIds: string[];
  imageId: string | null;
};
type Shot = Pick<
  ShotRow,
  | 'episodeId'
  | 'sortOrder'
  | 'shotNumber'
  | 'description'
  | 'framing'
  | 'cameraMotion'
  | 'angle'
  | 'composition'
  | 'lighting'
  | 'ambientSound'
  | 'durationSeconds'
  | 'subjectIds'
  | 'dialogues'
> & { imageId: string | null; videoId: string | null };

// Subject attributes accept arbitrary labels, including names of private metadata fields.
function publicAttributes(
  attributes: Subject['attributes'],
  previewText: (value: string) => string,
) {
  return Object.fromEntries(
    Object.entries(attributes)
      .filter(([key, value]) => {
        if (typeof value !== 'string' || previewText(key) !== key) return false;
        const name = key.replaceAll('_', '').toLowerCase();
        return (
          !/(?:asset|material|owner|project|candidate|task|image|video|audio)ids?$/.test(name) &&
          !/(?:prompt|voiceref|credentials?|apikey|secretkey|token)$/.test(name) &&
          !/^(?:id|params|noderesults|resultassetviews|artstyle|constrainttext|extraction|creationform)$/.test(
            name,
          )
        );
      })
      .map(([key, value]) => [key, previewText(value)]),
  );
}

async function readStoryboard(client: AssetTransaction, projectId: string) {
  const args = [system, projectId];
  const { rows: workspace } = await client.query<{ text: string }>(
    'SELECT text FROM mio_drama_script_workspaces WHERE owner_id=$1 AND project_id=$2',
    args,
  );
  const { rows: episodes } = await client.query<Episode>(
    `SELECT id,episode_number AS "episodeNumber",title,summary,text FROM mio_drama_episodes
     WHERE owner_id=$1 AND project_id=$2 ORDER BY episode_number,id`,
    args,
  );
  const { rows: subjects } = await client.query<Subject>(
    `SELECT s.id,s.kind,s.name,s.description,s.attributes,c.asset_id AS "imageId",
       ARRAY(SELECT e.id FROM mio_drama_episode_subjects es
         JOIN mio_drama_episodes e ON e.id=es.episode_id
         WHERE es.owner_id=s.owner_id AND es.project_id=s.project_id AND es.subject_id=s.id
         ORDER BY e.episode_number,e.id) AS "episodeIds"
     FROM mio_drama_subjects s
     LEFT JOIN mio_drama_subject_candidates c ON c.owner_id=s.owner_id AND c.project_id=s.project_id
       AND c.subject_id=s.id AND c.id=s.primary_candidate_id
     WHERE s.owner_id=$1 AND s.project_id=$2 ORDER BY s.kind,s.name,s.id`,
    args,
  );
  const { rows: shots } = await client.query<Shot>(
    `SELECT e.id AS "episodeId",s.sort_order AS "sortOrder",s.shot_number AS "shotNumber",
       s.description,s.framing,s.camera_motion AS "cameraMotion",s.angle,s.composition,s.lighting,
       s.ambient_sound AS "ambientSound",s.duration_seconds AS "durationSeconds",s.dialogues,
       ARRAY(SELECT subject_id FROM mio_drama_shot_subjects
         WHERE owner_id=s.owner_id AND project_id=s.project_id AND shot_id=s.id ORDER BY position) AS "subjectIds",
       i.asset_id AS "imageId",v.asset_id AS "videoId"
     FROM mio_drama_storyboard_sets b
     JOIN mio_drama_episodes e ON e.id=b.episode_id AND e.owner_id=b.owner_id AND e.project_id=b.project_id
     JOIN mio_drama_shots s ON s.set_id=b.id AND s.owner_id=b.owner_id AND s.project_id=b.project_id
     LEFT JOIN mio_drama_shot_candidates i ON i.shot_id=s.id AND i.id=s.final_image_candidate_id AND i.media_type='image'
     LEFT JOIN mio_drama_shot_candidates v ON v.shot_id=s.id AND v.id=s.final_video_candidate_id AND v.media_type='video'
     WHERE b.owner_id=$1 AND b.project_id=$2 AND b.is_current
     ORDER BY e.episode_number,e.id,s.sort_order`,
    args,
  );
  return { text: workspace[0]?.text ?? '', episodes, subjects, shots };
}

export async function previewDrama(
  client: AssetTransaction,
  projectId: string,
  objects: AssetObjectStore,
  revision: number,
  previewText: (value: string) => string,
  films: readonly DramaFilm[],
) {
  const { text, episodes, subjects, shots } = await readStoryboard(client, projectId);
  const episodeIds = new Map(episodes.map(({ id }, i) => [id, 'ep-' + (i + 1)]));
  const subjectIds = new Map(subjects.map(({ id }, i) => [id, 'sub-' + (i + 1)]));
  const filmsByEpisode = new Map(films.map((film) => [film.episodeId, film]));
  const { media, reference } = await previewMedia(client, objects, 'drama', revision, [
    ...films.map((film) => film.assetId),
    ...subjects.map((s) => s.imageId),
    ...shots.flatMap((s) => [
      s.imageId,
      s.videoId,
      ...s.dialogues.map((line) => line.frozenAudioAssetId),
    ]),
  ]);
  const mentions = (value: string) =>
    previewText(
      replaceSubjectMentions(value, (id, match) => {
        const subject = subjectIds.get(id);
        return subject ? '@[' + subject + ']' : match;
      }),
    );
  const data = {
    script: { text: previewText(text) },
    episodes: episodes.map(({ id, episodeNumber, title, summary, text }) => ({
      id: episodeIds.get(id)!,
      episodeNumber,
      title: previewText(title),
      summary: previewText(summary),
      text: previewText(text),
    })),
    films: episodes.flatMap(({ id }) => {
      const film = filmsByEpisode.get(id);
      if (!film) return [];
      const mediaId = reference(film.assetId, 'video');
      return mediaId === null
        ? []
        : [{ episodeId: episodeIds.get(id)!, mediaId, completedAt: film.completedAt }];
    }),
    subjects: subjects.map((s) => ({
      id: subjectIds.get(s.id)!,
      kind: s.kind,
      name: previewText(s.name),
      description: previewText(s.description),
      attributes: publicAttributes(s.attributes, previewText),
      episodeIds: s.episodeIds.map((id) => episodeIds.get(id)!),
      imageId: reference(s.imageId, 'image'),
    })),
    shots: shots.map((s, i) => ({
      id: 'shot-' + (i + 1),
      episodeId: episodeIds.get(s.episodeId)!,
      order: s.sortOrder,
      shotNumber: s.shotNumber,
      description: mentions(s.description),
      framing: previewText(s.framing),
      cameraMotion: previewText(s.cameraMotion),
      angle: previewText(s.angle),
      composition: previewText(s.composition),
      lighting: mentions(s.lighting),
      ambientSound: mentions(s.ambientSound),
      durationSeconds: s.durationSeconds,
      subjectIds: s.subjectIds.map((id) => subjectIds.get(id)!),
      dialogues: s.dialogues.map((line) => ({
        speaker: mentions(line.speaker),
        text: mentions(line.text),
        subjectId: subjectIds.get(line.subjectId ?? '') ?? null,
        audioId: reference(line.frozenAudioAssetId, 'audio'),
      })),
      imageId: reference(s.imageId, 'image'),
      videoId: reference(s.videoId, 'video'),
    })),
  };
  return { data, media };
}
