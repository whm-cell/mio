import type { ConversationEvent, ScriptDraftProgress } from './contracts.ts';

export const scriptDraftPlanLine = /^<!-- mio-draft:([1-9]\d*) -->\s*\n/u;
const end = /(?:^|\n)<!-- mio-draft-end -->\s*$/u;
const heading = /^(?:## 第([1-9]\d*)集[：:]\s*\S.*|### 第([1-9]\d*)场[：:]\s*\S.*)$/gmu;

interface DraftScene {
  episode: number;
  scene: number;
  start: number;
  bodyStart: number;
  end: number;
}

export const scriptDraftPrompt = (
  episodeCount: number | null,
  maxOutputTokens: number | undefined,
) =>
  [
    '先确定能写完的集数和最后一集如何解决主冲突。首行输出 <!-- mio-draft:N -->，N 是承诺交付的总集数。',
    episodeCount === null ? '自动集数由故事体量决定。' : `本轮必须交付 ${episodeCount} 集。`,
    maxOutputTokens
      ? `本段上限为 ${maxOutputTokens} tokens（模型的推理也可能计入）。以紧凑的分场和台词让结尾有空间。`
      : '优先写出完整的故事，用精炼的动作和台词控制本段长度。',
    '按顺序写 ## 第1集：标题、### 第1场：场名，集内场号从1连续编号；实际演完最后一场才在独立末行输出 <!-- mio-draft-end -->。不要输出计划表、空标题或预告来替代正文。',
  ].join('\n');

export const scriptContinuationPrompt = ({ episode, scene, episodeCount }: ScriptDraftProgress) =>
  [
    `接续本轮已经写出的剧本。保留第${episode}集第${scene}场之前的所有正文，只从“### 第${scene}场：场名”重写第${episode}集的未完成场，再继续后续场与集。`,
    `当前集标题已保留；不要输出新的计划标记、重复当前集之前的正文或从第1集重来。总集数保持 ${episodeCount} 集。`,
    '写出全部剩余剧情与主冲突的结果，最后一场真正结束后另起一行输出 <!-- mio-draft-end -->。按当前输出预算精炼后文。',
  ].join('\n');

/** Keep server-owned manuscript markers out of the visible first-segment stream. */
export function scriptDraftStream(emit: (event: ConversationEvent) => void, requestId: string) {
  let pending = '';
  function write(text: string) {
    const visible = text.replace(/^<!-- mio-draft(?:[:\s-][^\r\n]*)?(?:\r?\n|$)/gmu, '');
    if (visible) emit({ type: 'text', requestId, text: visible });
  }
  return {
    emit(event: ConversationEvent) {
      if (event.type !== 'text') {
        emit(event);
        return;
      }
      pending += event.text;
      const line = pending.lastIndexOf('\n') + 1;
      if (line > 0) {
        write(pending.slice(0, line));
        pending = pending.slice(line);
      }
    },
    finish() {
      write(pending);
    },
  };
}

function scenes(text: string, episodeCount: number) {
  let episode = 0;
  let scene = 0;
  let open: DraftScene | undefined;
  const result: DraftScene[] = [];
  for (const match of text.matchAll(heading)) {
    if (open) {
      open.end = match.index;
      result.push(open);
      open = undefined;
    }
    if (match[1]) {
      if ((episode > 0 && scene === 0) || Number(match[1]) !== episode + 1) return null;
      if (++episode > episodeCount) return null;
      scene = 0;
    } else {
      if (episode === 0 || Number(match[2]) !== scene + 1) return null;
      open = {
        episode,
        scene: ++scene,
        start: match.index,
        bodyStart: match.index + match[0].length,
        end: text.length,
      };
    }
  }
  if (open) result.push(open);
  return { episode, scene, scenes: result };
}

export interface ScriptDraftBody {
  readonly episodeCount: number;
  readonly text: string;
  readonly segment: number;
  readonly complete: boolean;
  readonly progress?: ScriptDraftProgress;
  readonly prefix?: string;
}

function scriptDraftBody(
  text: string,
  episodeCount: number,
  segment: number,
  cutoff: boolean,
  ended: boolean,
): ScriptDraftBody {
  const parsed = scenes(text, episodeCount);
  const last = parsed?.scenes.at(-1);
  const hasBody = ({ bodyStart, end }: DraftScene) => {
    const body = text.slice(bodyStart, end).trim();
    return !/^(?:待续|未完待续|略|TBD)[。.!！]?$/iu.test(body) && /[\p{L}\p{N}]/u.test(body);
  };
  const complete =
    !cutoff &&
    ended &&
    parsed?.episode === episodeCount &&
    parsed.scene > 0 &&
    parsed.scenes.every(hasBody);
  if (!cutoff || !parsed || !last) {
    return { text, episodeCount, segment, complete };
  }
  // A new episode header makes the preceding scene complete even if the first
  // scene of the new episode has not arrived. Otherwise replace only the last
  // scene, which is the one that might have been cut off mid-sentence.
  const missingFirstScene = parsed.scene === 0 && parsed.episode > last.episode;
  const retained = missingFirstScene ? parsed.scenes : parsed.scenes.slice(0, -1);
  if (!retained.length || !retained.every(hasBody))
    return { text, episodeCount, segment, complete };
  return {
    text,
    segment,
    episodeCount,
    complete,
    prefix: missingFirstScene ? text.trimEnd() : text.slice(0, last.start).trimEnd(),
    progress: {
      segment,
      episodeCount,
      episode: missingFirstScene ? parsed.episode : last.episode,
      scene: missingFirstScene ? 1 : last.scene,
    },
  };
}

export function startScriptDraft(raw: string, cutoff: boolean): ScriptDraftBody | undefined {
  const source = raw.trim();
  const declared = scriptDraftPlanLine.exec(source);
  if (!declared) return;
  const episodeCount = Number(declared[1]);
  if (!Number.isSafeInteger(episodeCount)) return;
  const text = source.slice(declared[0].length);
  return scriptDraftBody(text.replace(end, '').trim(), episodeCount, 0, cutoff, end.test(text));
}

export function continueScriptDraft(
  prior: ScriptDraftBody,
  raw: string,
  progress: ScriptDraftProgress,
  cutoff: boolean,
): ScriptDraftBody {
  const segment = progress.segment + 1;
  const invalid = { text: prior.text, episodeCount: prior.episodeCount, segment, complete: false };
  if (
    !prior.prefix ||
    !prior.progress ||
    (['segment', 'episodeCount', 'episode', 'scene'] as const).some(
      (key) => prior.progress![key] !== progress[key],
    )
  )
    return invalid;
  const marked = raw.trim();
  // Models may repeat the current title as orientation. It is already in the
  // preserved prefix and can be discarded only when the episode is identical.
  const repeated = new RegExp(`^## 第${progress.episode}集[：:][^\n]+\n\\s*`, 'u');
  const tail = marked.replace(end, '').replace(repeated, '').trim();
  const first = new RegExp(`^### 第${progress.scene}场[：:]`, 'u');
  if (!first.test(tail)) return invalid;
  const separation = progress.scene === 1 ? '\n' : '\n\n';
  const text = prior.prefix + separation + tail;
  const draft = scriptDraftBody(text, prior.episodeCount, segment, cutoff, end.test(marked));
  const next = draft.progress;
  if (next && next.episode === progress.episode && next.scene === progress.scene) {
    return { text, episodeCount: draft.episodeCount, segment, complete: false };
  }
  return draft;
}
