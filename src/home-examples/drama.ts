import type { AssetTransaction } from './contracts.ts';
import { HTTP_STATUS } from '@mio/foundation/http-status';
import { addAssetHolders, businessHolderType } from '../asset-library/references.ts';
import { DramaError } from '../drama/contracts.ts';
import type { ProjectRow, StyleFields } from '../drama/contracts.ts';
import { dramaVoiceRefs, restoreDramaCopy, snapshotDramaCopy } from '../drama/copies.ts';
import type { DramaCopySnapshot } from '../drama/copies.ts';
import { projectColumns } from '../drama/database.ts';
import { resolveMediaSpeaker } from '../drama/shot-media-plan.ts';
import type { ShotCandidate, ShotDialogue } from '../drama/storyboard-contracts.ts';
import type { CandidateRow } from '../drama/subject-contracts.ts';
import type { ProviderService } from '../providers/service.ts';
import type { DramaFilm, ProjectSnapshot, VoiceBindings } from './contracts.ts';

export type ExampleVoices = ProviderService['exampleVoices'];

async function freezeVoices(
  source: DramaCopySnapshot,
  voices: ExampleVoices | undefined,
): Promise<VoiceBindings> {
  const refs = dramaVoiceRefs(source);
  for (const clip of source.imports.storyboard.media?.clips ?? []) refs.add(clip.voiceRef);
  const bindings: VoiceBindings = {};
  for (const id of refs) bindings[id] = { kind: 'private' };
  if (voices && refs.size) {
    const rows = await voices(source.project.ownerId, 'voiceRef', [...refs]);
    for (const { voiceRef, officialVoiceId } of rows)
      bindings[voiceRef] = { kind: 'official', officialVoiceId };
  }
  return bindings;
}

async function resolveVoices(
  ownerId: string,
  bindings: VoiceBindings,
  voices: ExampleVoices | undefined,
) {
  const ids = Object.values(bindings).flatMap((item) =>
    item.kind === 'official' ? [item.officialVoiceId] : [],
  );
  const rows = voices && ids.length ? await voices(ownerId, 'officialVoiceId', ids) : [];
  const local = new Map(rows.map(({ officialVoiceId, voiceRef }) => [officialVoiceId, voiceRef]));
  return (ref: string) => {
    const binding = bindings[ref];
    return binding?.kind === 'official' ? (local.get(binding.officialVoiceId) ?? null) : null;
  };
}

/** Rewrite only persisted media fields. Free text and subject attributes may themselves contain UUIDs. */
function mappedCopy(
  source: DramaCopySnapshot,
  visualStyle: string,
  asset: (id: string) => string,
  voice: (id: string) => string | null,
): DramaCopySnapshot {
  const { project, subjects, imports } = source;
  const { storyboard } = imports;
  const { media } = storyboard;
  const speakerFor = resolveMediaSpeaker(subjects.subjects);
  function dialogue(sourceLine: ShotDialogue) {
    const line =
      sourceLine.frozenAudioAssetId === undefined
        ? sourceLine
        : { ...sourceLine, frozenAudioAssetId: asset(sourceLine.frozenAudioAssetId) };
    if (line.voiceRef != null) return { ...line, voiceRef: voice(line.voiceRef) };
    const inherited =
      line.speaker === '旁白' ? project.narratorVoiceRef : speakerFor(line)?.voiceRef;
    return inherited && voice(inherited) === null ? { ...line, voiceRef: null } : line;
  }
  const optionalAsset = (id: string | null) => (id === null ? null : asset(id));
  const withAsset = <T extends { assetId: string }>(record: T) => ({
    ...record,
    assetId: asset(record.assetId),
  });
  function candidate<T extends CandidateRow | ShotCandidate>(record: T) {
    const { generation } = record;
    return {
      ...withAsset(record),
      generation:
        generation === null
          ? null
          : {
              ...generation,
              references: generation.references.map((ref) =>
                'assetId' in ref ? withAsset(ref) : ref,
              ),
            },
    };
  }
  return {
    ...source,
    references: source.references.map(withAsset),
    project: {
      ...project,
      visualStyle,
      coverAssetId: optionalAsset(project.coverAssetId),
      narratorVoiceRef: project.narratorVoiceRef === null ? null : voice(project.narratorVoiceRef),
    },
    subjects: {
      ...subjects,
      subjects: subjects.subjects.map((subject) => ({
        ...subject,
        materialId: null,
        voiceRef: subject.voiceRef === null ? null : voice(subject.voiceRef),
      })),
      candidates: subjects.candidates.map(candidate),
      references: subjects.references.map(withAsset),
    },
    imports: {
      sources: imports.sources.map(withAsset),
      storyboard: {
        sets: storyboard.sets,
        shots: storyboard.shots.map((shot) => {
          const form = shot.creationForm!;
          return {
            ...shot,
            dialogues: shot.dialogues.map(dialogue),
            creationForm: {
              ...form,
              firstFrameAssetId: optionalAsset(form.firstFrameAssetId),
              lastFrameAssetId: optionalAsset(form.lastFrameAssetId),
              references: form.references.map(withAsset),
            },
          };
        }),
        ...(media && {
          media: {
            candidates: media.candidates.map(candidate),
            // Clips are immutable outputs. Their historical voice is required even without a local TTS binding.
            clips: media.clips.map((clip) => ({
              ...withAsset(clip),
              voiceRef: voice(clip.voiceRef) ?? clip.voiceRef,
            })),
          },
        }),
      },
    },
    compositions: source.compositions.map(({ draft, ...composition }) => ({
      ...composition,
      draft: {
        ...draft,
        libraryAssetIds: draft.libraryAssetIds.map(asset),
        timeline: draft.timeline.map((item) =>
          item.assetId === undefined ? item : { ...item, assetId: asset(item.assetId) },
        ),
      },
    })),
  };
}

export async function latestDramaFilms(
  client: AssetTransaction,
  ownerId: string,
  projectId: string,
) {
  const { rows } = await client.query<DramaFilm>(
    `SELECT DISTINCT ON (r.episode_id) r.episode_id AS "episodeId",r.asset_id AS "assetId",
       to_char(r.completed_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "completedAt"
     FROM mio_drama_composition_renders r
     JOIN mio_drama_episodes e ON e.id=r.episode_id AND e.owner_id=r.owner_id AND e.project_id=r.project_id
     JOIN mio_assets a ON a.id=r.asset_id AND a.owner_id=r.owner_id
     WHERE r.owner_id=$1 AND r.project_id=$2 AND r.state='succeeded' AND r.completed_at IS NOT NULL
       AND a.state='ready' AND a.raw_key IS NOT NULL AND lower(a.content_type) LIKE 'video/%'
       AND NOT EXISTS(SELECT 1 FROM mio_asset_gc_objects g WHERE g.object_key=a.raw_key
         AND g.state IN ('pending','deleting','deleted'))
     ORDER BY r.episode_id,r.completed_at DESC,r.id DESC`,
    [ownerId, projectId],
  );
  return rows;
}

/** The source is locked by the job. The returned restore runs only after all target assets exist. */
export async function snapshotDrama(
  client: AssetTransaction,
  ownerId: string,
  projectId: string,
  voices: ExampleVoices | undefined,
  films: readonly DramaFilm[],
  bindings?: VoiceBindings,
): Promise<ProjectSnapshot> {
  const project = (
    await client.query<ProjectRow & { coverId: string | null }>(
      `SELECT ${projectColumns},
       (SELECT a.id FROM mio_assets a WHERE a.owner_id=p.owner_id AND a.id=p.cover_asset_id
        AND a.content_type LIKE 'image/%') AS "coverId"
     FROM mio_drama_projects p WHERE p.owner_id=$1 AND p.id=$2`,
      [ownerId, projectId],
    )
  ).rows[0]!;
  let style: StyleFields | undefined;
  if (project.visualStyle.startsWith('custom:')) {
    style = (
      await client.query<StyleFields>(
        'SELECT name,profile FROM mio_visual_styles WHERE owner_id=$1 AND id=$2',
        [ownerId, project.visualStyle.slice(7)],
      )
    ).rows[0];
    if (!style) throw new DramaError(HTTP_STATUS.NOT_FOUND, 'STYLE_NOT_FOUND');
  }
  const { snapshot, holders, episodeIds } = await snapshotDramaCopy(client, project, 'all');
  const assets = new Map(snapshot.references.map(({ assetId }) => [assetId, ownerId]));
  const type = businessHolderType({ type: 'drama_project', id: snapshot.project.id });
  const frozenFilms = films.map((film) => {
    const episodeId = episodeIds.get(film.episodeId)!;
    assets.set(film.assetId, ownerId);
    holders.push({ type, id: 'film/' + episodeId, assetIds: [film.assetId] });
    return { ...film, episodeId };
  });
  const voiceBindings = bindings ?? (await freezeVoices(snapshot, voices));
  return {
    name: project.name,
    coverId: project.coverId,
    assets,
    voiceBindings,
    async restore(target, targetOwner, ids) {
      const voice =
        bindings === undefined
          ? (ref: string) => (voiceBindings[ref]?.kind === 'official' ? ref : null)
          : await resolveVoices(targetOwner, bindings, voices);
      let visualStyle = project.visualStyle;
      if (style) {
        const { rows } = await target.query<{ id: string }>(
          'INSERT INTO mio_visual_styles(owner_id,name,profile) VALUES($1,$2,$3) RETURNING id',
          [targetOwner, style.name, style.profile],
        );
        visualStyle = 'custom:' + rows[0]!.id;
      }
      const asset = (id: string) => ids.get(id)!;
      const copy = mappedCopy(snapshot, visualStyle, asset, voice);
      const id = copy.project.id;
      await restoreDramaCopy(target, targetOwner, id, copy);
      await addAssetHolders(
        target,
        targetOwner,
        holders.map((holder) => ({ ...holder, assetIds: holder.assetIds.map(asset) })),
        undefined,
        { ownerLocked: true, work: { type: 'drama_project', id } },
      );
      return {
        projectId: id,
        dramaFilms: frozenFilms.map((film) => ({ ...film, assetId: asset(film.assetId) })),
      };
    },
  };
}
