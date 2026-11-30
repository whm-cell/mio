import type { AssetObjectStore } from '../assets/contracts.ts';
import { checkDramaSchema } from './schema.ts';
import { createDramaPool, type DramaDatabase } from './support.ts';
import { createProjectStore } from './project-store.ts';
import { createSubjectStore } from './subject-store.ts';
import { createStoryboardStore } from './storyboard-store.ts';

export async function createDramaStore(
  databaseURL: string,
  secret: string,
  options: { objects?: Pick<AssetObjectStore, 'downloadUrl'> } = {},
) {
  const pool: DramaDatabase = createDramaPool(databaseURL);
  try {
    await checkDramaSchema(pool);
  } catch {
    await pool.end();
    throw new Error('DRAMA_SCHEMA: run drama:migrate and check database access');
  }
  const projects = createProjectStore(pool, secret, options.objects);
  const subjects = createSubjectStore(pool, secret);
  const storyboards = createStoryboardStore(pool, secret);
  return {
    createProject: projects.createProject,
    listProjects: projects.listProjects,
    getProject: projects.getProject,
    patchProject: projects.patchProject,
    archiveProject: projects.archiveProject,
    overview: projects.overview,
    resolveProjectAssets: projects.resolveProjectAssets,
    listEpisodes: projects.listEpisodes,
    createEpisode: projects.createEpisode,
    patchEpisode: projects.patchEpisode,
    deleteEpisode: projects.deleteEpisode,
    listSubjects: subjects.listSubjects,
    createSubject: subjects.createSubject,
    getSubject: subjects.getSubject,
    patchSubject: subjects.patchSubject,
    deleteSubject: subjects.deleteSubject,
    setEpisodeSubjects: subjects.setEpisodeSubjects,
    listSubjectCandidates: subjects.listSubjectCandidates,
    addSubjectCandidate: subjects.addSubjectCandidate,
    deleteSubjectCandidate: subjects.deleteSubjectCandidate,
    setSubjectPrimary: subjects.setSubjectPrimary,
    cancelSubjectPrimary: subjects.cancelSubjectPrimary,
    setSubjectReferences: subjects.setSubjectReferences,
    getStoryboard: storyboards.getStoryboard,
    createShot: storyboards.createShot,
    patchShot: storyboards.patchShot,
    deleteShot: storyboards.deleteShot,
    copyShot: storyboards.copyShot,
    reorderStoryboard: storyboards.reorder,
    listShotCandidates: storyboards.listShotCandidates,
    addShotCandidate: storyboards.addShotCandidate,
    deleteShotCandidate: storyboards.deleteShotCandidate,
    setShotFinal: storyboards.setShotFinal,
    cancelShotFinal: storyboards.cancelShotFinal,
    shot: storyboards.shot,
    async close() {
      await pool.end();
    },
  };
}

export type DramaStore = Awaited<ReturnType<typeof createDramaStore>>;
