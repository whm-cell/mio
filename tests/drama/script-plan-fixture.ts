import type { ScriptBlueprint } from '../../src/drama/script-contracts.ts';
import { protocolResponse } from '../onelink/fixture.ts';

export const scriptBlueprint: ScriptBlueprint = {
  scriptDesign: {
    storySynopsis: '侦探阿青离开山城追查失踪者，沿线索发现熟人隐瞒真相，最后护送证人归家。',
    storyBackground: '故事发生在连日下雨的山城，车站刚停运，旅馆一名住客无故失踪。',
    worldSetting: '山城实行夜间宵禁，居民必须凭临时通行证出入城门与车站。',
    coreConflict: '调查者需要公开证据救人，控制出入口的商会却要销毁证据维持权势。',
  },
  subjects: [{ kind: 'character', name: '阿青', displayRole: '主角', description: '年轻侦探' }],
};

export const emptyCharacterAudit = JSON.stringify({ missingCharacters: [] });

export function episodeDraft(index: number, title = '分集', characters = ['阿青']) {
  return {
    title: `${title}${index}`,
    keyPlotPoints: ['沿途查证', `发现线索${index}`],
    characters,
    scenes: [],
    props: [],
    cliffhanger: '阿青在夜色降临之前发现了新的失踪线索。',
    text: `正文${index}`,
  };
}

export function episodeOutlines(count: number, title?: string, characters?: string[]) {
  return {
    episodes: Array.from({ length: count }, (_, index) => {
      const { text, ...outline } = episodeDraft(index + 1, title, characters);
      void text;
      return { episodeNumber: index + 1, ...outline };
    }),
  };
}

export function promptMessages(body: Record<string, unknown>) {
  return (body.messages as { content: string | readonly { text: string }[] }[]).map(
    ({ content }) =>
      typeof content === 'string' ? content : content.map(({ text }) => text).join(''),
  );
}

/** Compute each canned response from the actual per-episode request, independent of completion order. */
export function queueEpisodeBodies(
  responses: ((request: Request) => Response | Promise<Response>)[],
  count: number,
  title?: string,
  characters?: string[],
) {
  for (let index = 0; index < count; index++) {
    responses.push(async (request) => {
      const prompt = promptMessages(await request.json()).at(-1)!;
      const sequence = Number(/"episodeNumber":(\d+)/u.exec(prompt)![1]);
      return protocolResponse(request, JSON.stringify(episodeDraft(sequence, title, characters)));
    });
  }
}
