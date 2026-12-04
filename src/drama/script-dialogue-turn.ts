import { MAX_DRAMA_EPISODE_NUMBER, MAX_DRAMA_EPISODES } from './script-contracts.ts';
import type { ScriptDialogueSettings } from './script-contracts.ts';
import type { CreationMode } from './contracts.ts';

const serial = '[0-9零〇一二两三四五六七八九十百]+';
const episodeReference = new RegExp('第\\s*(' + serial + ')\\s*集', 'gu');
const sceneReference = new RegExp('第\\s*(' + serial + ')\\s*场', 'gu');

export type DialogueScope =
  | { readonly kind: 'discussion' | 'draft' | 'append' }
  | { readonly kind: 'rewrite'; readonly episodeCount: number | null }
  | { readonly kind: 'episode'; readonly episode: number }
  | { readonly kind: 'scene'; readonly episode: number | undefined; readonly scene: number };

interface DialogueTurn {
  readonly scope: DialogueScope;
  readonly settings: ScriptDialogueSettings;
  readonly appendCount: number | null;
  readonly acceptsTeaser: boolean;
  readonly sceneEstimates: boolean;
  readonly estimateCalibration: boolean;
  readonly sceneTiming: SceneTiming;
}

function sectionNumber(raw: string): number {
  if (/^\d+$/u.test(raw)) return Number(raw);
  const simple = raw.replaceAll('两', '二').replaceAll('〇', '零');
  const digit = (value: string) => Math.max(0, '零一二三四五六七八九'.indexOf(value));
  if (!/[十百]/u.test(simple)) return Number(Array.from(simple, digit).join(''));
  const [hundreds, remainder] = simple.split('百');
  const belowHundred = (remainder ?? hundreds ?? '').replace(/^零/u, '');
  const [tens, ones] = belowHundred.split('十');
  return (
    (remainder === undefined ? 0 : digit(hundreds!) * 100) +
    (ones === undefined ? digit(tens!) : (tens ? digit(tens) : 1) * 10 + digit(ones))
  );
}

const settingsLine = /^【((?:目标集数|集数|单集时长)：[^】\r\n]+)】\r?\n/u;
const rewriteAction = '(?:重写|改写|重构|重做|重新(?:生成|写)|重来)';
const wholeScript =
  '(?:当前|这份|这个)?\\s*(?:整稿|全文|全剧|全本|(?:整部|整体|所有|全部|完整|整个)(?:剧本|原稿|故事))';
const rewritePrefix =
  '^(?:(?:请(?:你|帮我)?|帮我|麻烦(?:你)?|我希望(?:你)?|我想(?:请你)?)\\s*)?' +
  '(?:(?:这次|现在)\\s*)?(?:直接\\s*)?(?:(?:把|将)\\s*)?';
const rewriteQuantity = '(?:一遍|一版|一份|一次|一下)?\\s*';
const episodeAmount = '(' + serial + '|单)\\s*集';
const changeEpisodeCount =
  '(?:改写|重写|重分|拆分?|合并|压缩|缩减|浓缩|调整|改|写|分|缩|压)(?:为|成|到)\\s*';
const fullRewrite = new RegExp(
  rewritePrefix +
    '(?:' +
    rewriteAction +
    rewriteQuantity +
    wholeScript +
    '|' +
    wholeScript +
    '(?:都|全部|整体|从头)?\\s*' +
    rewriteAction +
    ')' +
    '\\s*' +
    rewriteQuantity +
    '(?:(?:为|成)\\s*' +
    episodeAmount +
    ')?\\s*吧?$',
  'u',
);
const fullRepartition = new RegExp(
  rewritePrefix + wholeScript + '\\s*' + changeEpisodeCount + episodeAmount + '\\s*吧?$',
  'u',
);
const rewriteCount = new RegExp(
  '^(?:请\\s*)?(?:' + changeEpisodeCount + '|共\\s*)' + episodeAmount + '\\s*吧?$',
  'u',
);
const englishRewrite =
  /^(?:please\s+)?rewrite\s+(?:the\s+)?(?:whole|entire|full)\s+script(?:\s+from scratch)?(?:\s+(?:as|into)\s+(one|[1-9]\d*)\s+episodes?)?(?:\s+please)?$/iu;
const episodeDuration = '(?:单集时长[：: ]*|(?:每|单)集(?:约|大约|控制在)?\\s*)';
const durationAmount = '(' + serial + ')\\s*(秒|分钟)';
const rewriteDuration = new RegExp('^' + episodeDuration + durationAmount + '$', 'u');
const requestedDuration = new RegExp('(?:' + episodeDuration + '|只写\\s*)' + durationAmount, 'u');
const clockRange = /\b(\d{1,2}:\d{2}(?::\d{2})?)\s*[-–—~～至到]\s*(\d{1,2}:\d{2}(?::\d{2})?)\b/u;
const discussion =
  /[？?]|讨论|聊聊|点评|评价|分析|(?:先|只|仅).{0,10}(?:大纲|提纲)|提建议|给(?:点|些|我)?建议|意见|你觉得|怎么看|怎么(?:改|写)|如何(?:改|写)|怎么样|为什么|是否(?:需要|应该)|\b(?:discuss|feedback|suggestions|what if|how (?:could|should))\b/iu;
const negation =
  /不(?:要|必|得|能|用|想|改写?|重写|续写)|别(?:重写|改写|续写|写|改|把)|无需|禁止|仅讨论|\b(?:do not|don't|without)\b/iu;
const edit =
  /修改|改写|重写|重做|重构|润色|调整|优化|微调|更换|替换|改(?:一下|成|第|\s)|(?:把|将).{0,40}(?:改|换|调整)|\b(?:edit|rewrite|revise|change)\b/iu;
const append =
  /续写|接着写|继续写|往后写|新增分集|(?:再写|新增|追加)(?:\s*\d+|[一二两三四五六七八九十几]+)\s*集|(?:写|生成|继续).{0,8}(?:下一集|新的一集|新一集)|^(?:请)?(?:继续|接着|往下写|再写)(?:吧|。|！|!)*$|\b(?:continue|write (?:the )?next episode)\b/iu;
const writing =
  /写|创作|生成|编(?:一个|一部|写|个)|做(?:一个|一部|个)|\b(?:write|create|draft|generate)\b/iu;
const explicitPartial = /试播|开放(?:式)?(?:结局|系列)|\bpilot\b|\bopen ended\b/iu;

function rewriteScope(clauses: readonly string[]): DialogueScope | null {
  const [first, ...following] = clauses;
  if (!first) return null;
  const colon = first.search(/[：:]/u);
  const command = colon === -1 ? first : first.slice(0, colon).trim();
  const whole =
    fullRewrite.exec(command) ?? fullRepartition.exec(command) ?? englishRewrite.exec(command);
  if (!whole) return null;

  const counts = [whole[1]];
  const durations = new Set<number>();
  for (const clause of colon === -1 ? following : [first.slice(colon + 1).trim(), ...following]) {
    const count = rewriteCount.exec(clause);
    if (count) counts.push(count[1]);
    else {
      const duration = rewriteDuration.exec(clause);
      if (!duration) return { kind: 'discussion' };
      const seconds = sectionNumber(duration[1]!) * (duration[2] === '分钟' ? 60 : 1);
      if (seconds < 1 || seconds > 3600) return { kind: 'discussion' };
      durations.add(seconds);
    }
  }
  const targets = new Set(
    counts
      .filter((count) => count !== undefined)
      .map((count) => (/^(?:单|one)$/iu.test(count) ? 1 : sectionNumber(count))),
  );
  if (targets.size > 1 || durations.size > 1) return { kind: 'discussion' };
  const episodeCount = targets.values().next().value ?? null;
  if (episodeCount !== null && (episodeCount < 1 || episodeCount > MAX_DRAMA_EPISODES))
    return { kind: 'discussion' };
  return { kind: 'rewrite', episodeCount };
}

function inferScope(request: string, hasDraft: boolean): DialogueScope {
  // Quoted dialogue and example text cannot authorize a writeback scope.
  const directive = request.replace(/“[^”]*”|「[^」]*」|"[^"]*"|《[^》]*》/gu, '〈引文〉');
  const clauses = directive
    .split(/[，,。；;！!\r\n]/u)
    .map((clause) => clause.trim().replace(/\s+/gu, ' '))
    .filter(Boolean);
  const rewrite = rewriteScope(clauses);
  if (rewrite) return rewrite;
  const actionable = clauses.filter((clause) => !negation.test(clause));
  if (actionable.length === 0 || discussion.test(actionable[0]!)) return { kind: 'discussion' };
  const action = actionable.find(
    (clause) => !discussion.test(clause) && (edit.test(clause) || append.test(clause)),
  );
  const target = action ?? actionable[0]!;
  const episodes = new Set(
    Array.from(target.matchAll(episodeReference), (match) => sectionNumber(match[1]!)),
  );
  const scenes = new Set(
    Array.from(target.matchAll(sceneReference), (match) => sectionNumber(match[1]!)),
  );
  if (episodes.size > 1 || scenes.size > 1) return { kind: 'discussion' };
  const [episode] = episodes;
  const [scene] = scenes;
  if (hasDraft && edit.test(target) && scene !== undefined)
    return { kind: 'scene', episode, scene };
  if (hasDraft && edit.test(target) && episode !== undefined) return { kind: 'episode', episode };
  if (append.test(target)) return { kind: 'append' };
  if (!hasDraft && actionable.some((clause) => !discussion.test(clause) && writing.test(clause)))
    return { kind: 'draft' };
  return { kind: 'discussion' };
}

function settingValue(value: string, unit: string, maximum: number): number | null | undefined {
  if (value === '自动') return null;
  if (!value.endsWith(unit) || !/^[1-9]\d*$/u.test(value.slice(0, -unit.length))) return undefined;
  const number = Number(value.slice(0, -unit.length));
  return number <= maximum ? number : undefined;
}

type ScenePosition = number | 'last';

interface EpisodeSceneTiming {
  readonly each: number | null;
  readonly count: number | null;
  readonly byScene: ReadonlyMap<ScenePosition, number>;
}

interface SceneTiming {
  readonly episodes: ReadonlyMap<number | null, EpisodeSceneTiming>;
  readonly unresolved: boolean;
}

const smallEnglish = [
  'zero',
  'one',
  'two',
  'three',
  'four',
  'five',
  'six',
  'seven',
  'eight',
  'nine',
  'ten',
  'eleven',
  'twelve',
  'thirteen',
  'fourteen',
  'fifteen',
  'sixteen',
  'seventeen',
  'eighteen',
  'nineteen',
];
const tensEnglish = [
  '',
  '',
  'twenty',
  'thirty',
  'forty',
  'fifty',
  'sixty',
  'seventy',
  'eighty',
  'ninety',
];
const englishNumber =
  '(?:[1-9]\\d{0,3}|' +
  smallEnglish.slice(1).join('|') +
  '|(?:' +
  tensEnglish.slice(2).join('|') +
  ')(?:[- ](?:' +
  smallEnglish.slice(1, 10).join('|') +
  '))?)';
const englishDuration = '(' + englishNumber + ')\\s*(seconds?|minutes?|sec|s)\\b';
const ordinalEnglish = [
  'first',
  'second',
  'third',
  'fourth',
  'fifth',
  'sixth',
  'seventh',
  'eighth',
  'ninth',
  'tenth',
];
const uniformTiming = new RegExp(
  '(?:共|分成)?(' + serial + ')\\s*场[，, ]*(?:各|每场)(?:固定|约)?\\s*' + durationAmount,
  'gu',
);
const uniformTimingEnglish = new RegExp(
  '\\b(' + englishNumber + ')\\s*scenes?[,: ]*' + englishDuration + '\\s+each\\b',
  'giu',
);
const uniformTimingEnglishBefore = new RegExp(
  '\\b(' + englishNumber + ')\\s*scenes?[,: ]*each[,: ]*' + englishDuration,
  'giu',
);
const eachSceneTiming = new RegExp('(?:每场|各场)(?:各|均|固定|约)?\\s*' + durationAmount, 'gu');
const eachSceneTimingEnglish = new RegExp(
  '\\b' + englishDuration + '\\s+(?:per|for each)\\s+scene\\b',
  'giu',
);
const sceneTimingPosition = '(?:第\\s*(' + serial + ')\\s*场|(开场|首场|末场|尾场|最后一场))';
const englishSceneTimingPosition =
  '(?:scene\\s+([1-9]\\d*)|(' + [...ordinalEnglish, 'last', 'final'].join('|') + ')\\s+scene)';
const singleTiming = new RegExp(
  sceneTimingPosition +
    '[：: ]*(?:固定|约|大约|控制在|用时)?\\s*' +
    durationAmount +
    '(?!\\s*(?:以上|以下|以内|以外|至|到|[-–—~～]))',
  'gu',
);
const singleTimingEnglish = new RegExp(
  '\\b' +
    englishSceneTimingPosition +
    '[,: ]*(?:is|takes|lasts|exactly|about)?\\s*' +
    englishDuration,
  'giu',
);
const individuallyTimed = new RegExp(
  '(?:' +
    sceneTimingPosition +
    '|每场|各场|' +
    serial +
    '\\s*场[，, ]*(?:各|每场))' +
    '[^。！？；，、,;\\r\\n]{0,12}?' +
    durationAmount,
  'u',
);
const individuallyTimedEnglish = new RegExp(
  '\\b(?:' + englishSceneTimingPosition + '|each scene)[^.;,\\r\\n]{0,24}?' + englishDuration,
  'iu',
);
const timingEpisode = new RegExp(
  '第\\s*(' + serial + ')\\s*集|\\bepisode\\s+([1-9]\\d*)\\b',
  'giu',
);

function englishInteger(raw: string) {
  if (/^\d+$/u.test(raw)) return Number(raw);
  const [base, extra] = raw.toLowerCase().split(/[- ]/u);
  const simple = smallEnglish.indexOf(base!);
  if (simple >= 0) return simple;
  return tensEnglish.indexOf(base!) * 10 + (extra ? smallEnglish.indexOf(extra) : 0);
}

function readEpisodeSceneTiming(text: string): EpisodeSceneTiming & { unresolved: boolean } {
  let each: number | null = null;
  let count: number | null = null;
  let unresolved = false;
  const byScene = new Map<ScenePosition, number>();
  const register = (scene: ScenePosition, seconds: number) => {
    if (
      (typeof scene === 'number' && (!Number.isSafeInteger(scene) || scene < 1)) ||
      seconds < 1 ||
      seconds > 3600 ||
      (byScene.has(scene) && byScene.get(scene) !== seconds)
    )
      unresolved = true;
    else byScene.set(scene, seconds);
  };
  const group = (scenes: number | null, seconds: number) => {
    if (
      (scenes !== null && scenes < 1) ||
      seconds < 1 ||
      seconds > 3600 ||
      (each !== null && each !== seconds) ||
      (count !== null && scenes !== null && count !== scenes)
    )
      unresolved = true;
    each = seconds;
    count = scenes ?? count;
  };
  const seconds = (value: number, unit: string) =>
    unit === '分钟' || unit.toLowerCase().startsWith('min') ? value * 60 : value;
  let remaining = text;
  // Remove each recognized instruction so a separate, unresolved one is still visible.
  const read = (pattern: RegExp, apply: (...fields: string[]) => void) => {
    remaining = remaining.replace(pattern, (_match, ...fields: string[]) => {
      apply(...fields);
      return '\n';
    });
  };
  read(uniformTiming, (scenes, value, unit) =>
    group(sectionNumber(scenes), seconds(sectionNumber(value), unit)),
  );
  const englishGroup = (scenes: string, value: string, unit: string) =>
    group(englishInteger(scenes), seconds(englishInteger(value), unit));
  read(uniformTimingEnglish, englishGroup);
  read(uniformTimingEnglishBefore, englishGroup);
  read(eachSceneTiming, (value, unit) => group(null, seconds(sectionNumber(value), unit)));
  read(eachSceneTimingEnglish, (value, unit) => group(null, seconds(englishInteger(value), unit)));
  read(singleTiming, (number, position, value, unit) => {
    const scene = number ? sectionNumber(number) : /^(?:开场|首场)$/u.test(position) ? 1 : 'last';
    register(scene, seconds(sectionNumber(value), unit));
  });
  read(singleTimingEnglish, (number, position, value, unit) => {
    const scene = number
      ? Number(number)
      : ordinalEnglish.indexOf(position.toLowerCase()) + 1 || 'last';
    register(scene, seconds(englishInteger(value), unit));
  });
  unresolved ||= individuallyTimed.test(remaining) || individuallyTimedEnglish.test(remaining);
  return { each, count, byScene, unresolved };
}

function readSceneTiming(text: string): SceneTiming {
  const fragments = new Map<number | null, string[]>();
  let episode: number | null = null;
  let start = 0;
  function record(end: number) {
    const existing = fragments.get(episode);
    const fragment = text.slice(start, end);
    if (existing) existing.push(fragment);
    else fragments.set(episode, [fragment]);
  }
  // A numbered episode scopes the following scene assignments until the next episode label.
  for (const match of text.matchAll(timingEpisode)) {
    record(match.index);
    episode = match[1] ? sectionNumber(match[1]) : Number(match[2]);
    start = match.index + match[0].length;
  }
  record(text.length);
  let unresolved = false;
  const episodes = new Map<number | null, EpisodeSceneTiming>();
  for (const [episode, parts] of fragments) {
    const timing = readEpisodeSceneTiming(parts.join('\n'));
    unresolved ||= timing.unresolved;
    if (timing.each === null && timing.byScene.size === 0) continue;
    if (
      episode !== null &&
      (!Number.isSafeInteger(episode) || episode < 1 || episode > MAX_DRAMA_EPISODE_NUMBER)
    )
      unresolved = true;
    else episodes.set(episode, timing);
  }
  return { episodes, unresolved };
}

export function readDialogueTurn(
  userText: string,
  hasDraft: boolean,
  previous: ScriptDialogueSettings,
): DialogueTurn {
  const header = settingsLine.exec(userText);
  const text = userText.slice(header?.[0].length ?? 0).trim();
  const scope = inferScope(text, hasDraft);
  let { episodeCount, episodeDurationSeconds } = previous;
  let explicitDuration = false;
  for (const setting of header?.[1]?.split('；') ?? []) {
    const [label, value] = setting.split('：');
    if (!value) continue;
    if (label === '目标集数' || label === '集数') {
      const count = settingValue(value, '集', MAX_DRAMA_EPISODES);
      if (count !== undefined) episodeCount = count;
    } else if (label === '单集时长') {
      const duration = settingValue(value, '秒', 3600);
      if (duration !== undefined) {
        episodeDurationSeconds = duration;
        explicitDuration = duration !== null;
      }
    }
  }
  const count = new RegExp('(?:共|成|续写|新增|追加|再写|写)\\s*(' + serial + ')\\s*集', 'u').exec(
    text,
  );
  const specifiedCount = count ? sectionNumber(count[1]!) : null;
  const single =
    /(?:单集(?:小品|剧本|短剧|完结|故事|试播)|(?:只写|仅写|写成|重写成)\s*(?:单集(?!时长)|一集))/u.test(
      text,
    );
  if (scope.kind === 'rewrite' && scope.episodeCount !== null) episodeCount = scope.episodeCount;
  if (scope.kind === 'draft') {
    if (specifiedCount !== null && specifiedCount > 0 && specifiedCount <= MAX_DRAMA_EPISODES)
      episodeCount = specifiedCount;
    else if (single) episodeCount = 1;
  }
  const duration = requestedDuration.exec(text);
  if (duration) {
    const seconds = sectionNumber(duration[1]!) * (duration[2] === '分钟' ? 60 : 1);
    if (seconds > 0 && seconds <= 3600) {
      episodeDurationSeconds = seconds;
      explicitDuration = true;
    }
  }
  const sceneTiming = readSceneTiming(text);
  return {
    scope,
    sceneTiming,
    settings: { episodeCount, episodeDurationSeconds },
    appendCount: specifiedCount ?? (/下一集|新一集|新的一集/u.test(text) ? 1 : null),
    acceptsTeaser: explicitPartial.test(text),
    estimateCalibration:
      explicitDuration &&
      !clockRange.test(text) &&
      !sceneTiming.unresolved &&
      sceneTiming.episodes.size === 0,
    sceneEstimates:
      /(?:分场|各场|每场|场次).{0,18}(?:秒|时长|用时|时间码)|(?:标注|标明|写出|注明).{0,18}(?:各场|每场|分场|场次)|(?:scene durations|duration (?:for|of) each scene|timecode for each scene)/iu.test(
        text,
      ),
  };
}

interface Section {
  readonly number: number;
  readonly title: string;
  readonly start: number;
  readonly bodyStart: number;
  readonly end: number;
}

function sections(text: string, unit: '集' | '场'): Section[] {
  const headings = Array.from(
    text.matchAll(
      new RegExp(
        '^(?:#{1,6}[ \\t]*)?第[ \\t]*(' +
          serial +
          ')[ \\t]*' +
          unit +
          '(?:(?:[ \\t]*[：:—-][ \\t]*|[ \\t]+)([^\\r\\n]*))?[ \\t]*(?:\\r?\\n|$)',
        'gmu',
      ),
    ),
  );
  return headings.map((heading, index) => ({
    number: sectionNumber(heading[1]!),
    title: heading[2]?.trim() ?? '',
    start: heading.index,
    bodyStart: heading.index + heading[0].length,
    end: headings[index + 1]?.index ?? text.length,
  }));
}

function body(text: string, section: Section) {
  return text.slice(section.bodyStart, section.end).trim();
}

function hasBody(value: string) {
  return value.split(/\r?\n/u).some((line) => {
    const trimmed = line.trim();
    return (
      !/^(?:#|第\S+场[：:]|[（(]?(?:待续|待补充?|略|TBD)[）)]?[。.!！]?$)/iu.test(trimmed) &&
      /[\p{L}\p{N}]/u.test(trimmed)
    );
  });
}

function replaceSection(text: string, section: Section, replacement: string) {
  const current = text.slice(section.start, section.end);
  const trailing = current.slice(current.trimEnd().length);
  return text.slice(0, section.start) + replacement.trimEnd() + trailing + text.slice(section.end);
}

export function renderDialogueEpisode(number: number, title: string, text: string) {
  return '## 第' + number + '集：' + title + '\n' + text;
}

function updatedScript(previous: string, incoming: string, scope: DialogueScope) {
  if (scope.kind !== 'episode' && scope.kind !== 'scene') return null;
  const current = sections(previous, '集');
  const result = sections(incoming, '集');
  if (
    result.length > 1 ||
    (result.length === 1 && scope.episode !== undefined && result[0]!.number !== scope.episode)
  )
    return null;
  const selected =
    scope.episode === undefined ? current : current.filter((item) => item.number === scope.episode);
  if (scope.kind === 'episode') {
    if (selected.length !== 1 || result.length !== 1 || !hasBody(body(incoming, result[0]!)))
      return null;
    return replaceSection(previous, selected[0]!, incoming.slice(result[0]!.start));
  }

  const targets = (
    selected.length === 0 && scope.episode === undefined
      ? [previous]
      : selected.map((item) => previous.slice(item.bodyStart, item.end))
  ).flatMap((text, index) =>
    sections(text, '场')
      .filter((item) => item.number === scope.scene)
      .map((item) => {
        const offset = selected[index]?.bodyStart ?? 0;
        return { ...item, start: item.start + offset, end: item.end + offset };
      }),
  );
  const incomingScene = sections(result.length ? body(incoming, result[0]!) : incoming, '场');
  if (
    targets.length !== 1 ||
    incomingScene.length !== 1 ||
    incomingScene[0]!.number !== scope.scene
  )
    return null;
  const text = result.length ? body(incoming, result[0]!) : incoming;
  const scene = incomingScene[0]!;
  return hasBody(body(text, scene))
    ? replaceSection(previous, targets[0]!, text.slice(scene.start))
    : null;
}

export function applyDialogueTurn(previous: string, incoming: string, turn: DialogueTurn) {
  const { scope } = turn;
  if (scope.kind === 'discussion') return null;
  if (scope.kind === 'episode' || scope.kind === 'scene') {
    const text = updatedScript(previous, incoming, scope);
    return text === null ? null : { prefix: '', text };
  }

  const episodes = sections(incoming, '集');
  if (
    episodes.length === 0 ||
    episodes.length > MAX_DRAMA_EPISODES ||
    episodes.some((episode) => !hasBody(body(incoming, episode))) ||
    (!turn.acceptsTeaser &&
      /^(?:[#*]+\s*)?[（(]?(?:下(?:一)?集(?:[ \t]*(?:预告|标题))?|待续)(?=[：:。！!）)*\s]|$)/mu.test(
        body(incoming, episodes.at(-1)!),
      ))
  )
    return null;

  if (scope.kind !== 'append') {
    if (episodes.some((episode, index) => episode.number !== index + 1)) return null;
    if (turn.settings.episodeCount !== null && episodes.length !== turn.settings.episodeCount)
      return null;
    if (
      scope.kind === 'rewrite' &&
      turn.settings.episodeCount === null &&
      episodes.length < sections(previous, '集').length
    )
      return null;
    return { prefix: '', text: incoming };
  }

  const existing = sections(previous, '集');
  const existingBodies = new Set(
    existing.map((episode) => body(previous, episode).replaceAll('\r\n', '\n')),
  );
  let max = existing.reduce((number, episode) => Math.max(number, episode.number), 0);
  const added: string[] = [];
  for (const episode of episodes) {
    const text = body(incoming, episode);
    const comparable = text.replaceAll('\r\n', '\n');
    if (existingBodies.has(comparable)) continue;
    existingBodies.add(comparable);
    added.push(renderDialogueEpisode(++max, episode.title, text));
  }
  if (
    !added.length ||
    existing.length + added.length > MAX_DRAMA_EPISODES ||
    max > MAX_DRAMA_EPISODE_NUMBER ||
    (turn.appendCount !== null && added.length !== turn.appendCount)
  )
    return null;
  return { prefix: previous.trimEnd() ? previous + '\n\n' : '', text: added.join('\n\n') };
}

export type DialogueDraftIssue = 'NARRATION_FORMAT_INVALID' | 'SCENE_DURATION_MISMATCH';

export interface EstimateAdjustment {
  readonly targetSeconds: number;
  readonly originalEpisodeSeconds: readonly number[];
}

type DialogueDelivery =
  | { readonly draftIssue: DialogueDraftIssue }
  | { readonly text: string; readonly estimateAdjustment?: EstimateAdjustment };

const narrationLine = /^\s*(?:\*\*)?(?:旁白|Narration)(?:\*\*)?\s*[：:]\s*([^\r\n]+)/imu;
const visualLine = /^\s*(?:\*\*)?(?:画面|Visual)(?:\*\*)?\s*[：:]\s*([^\r\n]+)/imu;
const sceneEstimate =
  /(?:^|[ \t（(])(?:约|预计|≈|~)?[ \t]*(\d{1,4})[ \t]*(?:秒|s(?:ec(?:onds?)?)?)(?:[ \t]*[)）])?[ \t]*$/diu;
const MIN_CALIBRATED_SCENE_SECONDS = 2;

function hasSceneLabel(scene: string, label: RegExp): boolean {
  const text = label.exec(scene)?.[1]?.trim();
  return text !== undefined && !/^(?:无|none|n\/a)$/iu.test(text) && hasBody(text);
}

function sceneSeconds(heading: string, offset: number) {
  const match = sceneEstimate.exec(heading.trimEnd());
  const range = match?.indices?.[1];
  return range === undefined
    ? null
    : {
        seconds: Number(match![1]),
        start: offset + range[0],
        end: offset + range[1],
      };
}

function timecodeSeconds(clock: string) {
  const parts = clock.split(':').map(Number);
  if (parts.slice(1).some((part) => part >= 60)) return NaN;
  return parts.reduce((seconds, part) => seconds * 60 + part, 0);
}

function timecodeDurations(
  ranges: readonly (RegExpExecArray | null)[],
  estimates: readonly ReturnType<typeof sceneSeconds>[],
) {
  const durations: number[] = [];
  let previous: number | undefined;
  for (const [index, range] of ranges.entries()) {
    if (!range) return null;
    const from = timecodeSeconds(range[1]!);
    const to = timecodeSeconds(range[2]!);
    const estimate = estimates[index];
    if (
      !Number.isFinite(from) ||
      !Number.isFinite(to) ||
      to <= from ||
      (previous !== undefined && from !== previous) ||
      (estimate && estimate.seconds !== to - from)
    )
      return null;
    durations.push(to - from);
    previous = to;
  }
  return durations;
}

function sceneTimingMatches(
  numbers: readonly number[],
  durations: readonly number[],
  requirements: readonly EpisodeSceneTiming[],
  target: number | null,
) {
  if (target !== null && durations.reduce((sum, duration) => sum + duration, 0) !== target)
    return false;
  return requirements.every(
    ({ count, each, byScene }) =>
      (count === null || count === numbers.length) &&
      (each === null || durations.every((duration) => duration === each)) &&
      [...byScene].every(
        ([position, seconds]) =>
          (position === 'last' ? durations.at(-1) : durations[numbers.indexOf(position)]) ===
          seconds,
      ),
  );
}

function calibratedSeconds(values: readonly number[], total: number, target: number) {
  const scaled = values.map((seconds, index) => ({
    index,
    seconds: Math.floor((seconds * target) / total),
    remainder: (seconds * target) % total,
  }));
  const extra = target - scaled.reduce((sum, scene) => sum + scene.seconds, 0);
  const order = [...scaled].sort((a, b) => b.remainder - a.remainder || a.index - b.index);
  for (const scene of order.slice(0, extra)) scene.seconds++;
  const seconds = scaled.map((scene) => scene.seconds);
  return seconds.every((value) => value >= MIN_CALIBRATED_SCENE_SECONDS) ? seconds : null;
}

/** Read and, where only the total is fixed, proportionally calibrate new scene estimates. */
export function prepareDialogueDelivery(
  text: string,
  turn: DialogueTurn,
  mode: CreationMode,
): DialogueDelivery {
  if (!['draft', 'rewrite', 'append'].includes(turn.scope.kind)) return { text };
  const target = turn.settings.episodeDurationSeconds;
  const timing = turn.sceneTiming;
  const episodes = sections(text, '集');
  const deliveredEpisodes = new Set(episodes.map(({ number }) => number));
  if (
    timing.unresolved ||
    [...timing.episodes.keys()].some(
      (episode) => episode !== null && !deliveredEpisodes.has(episode),
    )
  )
    return { draftIssue: 'SCENE_DURATION_MISMATCH' };
  const originalEpisodeSeconds: number[] = [];
  const edits: { start: number; end: number; seconds: number }[] = [];
  for (const episode of episodes) {
    const requirements = [timing.episodes.get(null), timing.episodes.get(episode.number)].filter(
      (timing) => timing !== undefined,
    );
    const rawBody = text.slice(episode.bodyStart, episode.end);
    const source = rawBody.trimStart();
    const offset = episode.bodyStart + rawBody.length - source.length;
    const scenes = sections(source, '场');
    if (
      mode === 'narration' &&
      (!scenes.length ||
        scenes.some((scene) => {
          const content = body(source, scene);
          return !hasSceneLabel(content, narrationLine) || !hasSceneLabel(content, visualLine);
        }))
    )
      return { draftIssue: 'NARRATION_FORMAT_INVALID' };
    if (target === null && !requirements.length) continue;
    const estimates = scenes.map(({ start, bodyStart }) =>
      sceneSeconds(source.slice(start, bodyStart), offset + start),
    );
    const ranges = scenes.map(({ start, bodyStart, end }) => {
      const firstLine = source.slice(bodyStart, end).trimStart().split(/\r?\n/u, 1)[0]!;
      return (
        clockRange.exec(source.slice(start, bodyStart)) ??
        (/^(?:[（(]|时间码[:： ]|Timecode[: ]|\d)/iu.test(firstLine)
          ? clockRange.exec(firstLine)
          : null)
      );
    });
    if (ranges.some(Boolean)) {
      const durations = timecodeDurations(ranges, estimates);
      if (
        !durations ||
        !sceneTimingMatches(
          scenes.map(({ number }) => number),
          durations,
          requirements,
          target,
        )
      )
        return { draftIssue: 'SCENE_DURATION_MISMATCH' };
      continue;
    }
    if (
      !turn.sceneEstimates &&
      !requirements.length &&
      estimates.every((estimate) => estimate === null)
    )
      continue;
    if (!estimates.length || estimates.some((estimate) => !estimate || estimate.seconds < 1))
      return { draftIssue: 'SCENE_DURATION_MISMATCH' };
    const readings = estimates.filter((estimate) => estimate !== null);
    const values = readings.map(({ seconds }) => seconds);
    const total = values.reduce((sum, seconds) => sum + seconds, 0);
    if (
      sceneTimingMatches(
        scenes.map(({ number }) => number),
        values,
        requirements,
        target,
      )
    )
      continue;
    if (
      target === null ||
      !turn.estimateCalibration ||
      clockRange.test(source) ||
      values.some((seconds) => seconds < MIN_CALIBRATED_SCENE_SECONDS)
    )
      return { draftIssue: 'SCENE_DURATION_MISMATCH' };
    const calibrated = calibratedSeconds(values, total, target);
    if (!calibrated) return { draftIssue: 'SCENE_DURATION_MISMATCH' };
    originalEpisodeSeconds.push(total);
    edits.push(
      ...readings.map((estimate, index) => ({ ...estimate, seconds: calibrated[index]! })),
    );
  }
  if (target === null || !edits.length) return { text };
  let start = 0;
  const chunks: string[] = [];
  for (const edit of edits) {
    chunks.push(text.slice(start, edit.start), String(edit.seconds));
    start = edit.end;
  }
  chunks.push(text.slice(start));
  return {
    text: chunks.join(''),
    estimateAdjustment: { targetSeconds: target, originalEpisodeSeconds },
  };
}

export function dialogueEpisodes(text: string) {
  return sections(text, '集').map((section) => ({
    number: section.number,
    title: section.title,
    text: body(text, section),
  }));
}

export function dialogueEpisodeBody(text: string) {
  const [episode, next] = sections(text, '集');
  return episode?.start === 0 && !next ? text.slice(episode.bodyStart) : text;
}

/** Read only the requested span when the whole draft exceeds the model snapshot budget. */
export function dialogueExcerpt(text: string, scope: DialogueScope): string | null {
  const episodes = sections(text, '集');
  if (scope.kind === 'append') {
    const last = episodes.reduce<Section | undefined>(
      (latest, episode) => (!latest || episode.number > latest.number ? episode : latest),
      undefined,
    );
    return last ? text.slice(last.start, last.end) : text;
  }
  if (scope.kind !== 'episode' && scope.kind !== 'scene') return null;
  const entries =
    scope.episode === undefined
      ? episodes
      : episodes.filter((episode) => episode.number === scope.episode);
  if (scope.kind === 'episode')
    return entries.length === 1 ? text.slice(entries[0]!.start, entries[0]!.end) : null;
  const bodies = entries.map((entry) => text.slice(entry.start, entry.end));
  if (episodes.length === 0 && scope.episode === undefined) bodies.push(text);
  const matches = bodies.flatMap((episode) =>
    sections(episode, '场')
      .filter((scene) => scene.number === scope.scene)
      .map((scene) => episode.slice(scene.start, scene.end)),
  );
  return matches.length === 1 ? matches[0]! : null;
}

/** Preserve each original body after its heading, including original line separators. */
export function orderedScriptEpisodes(text: string) {
  const episodes = sections(text, '集');
  if (!episodes.length || episodes.some(({ number }, index) => number !== index + 1)) return [];
  return episodes.map((episode, index) => ({
    title: episode.title || '第' + episode.number + '集',
    text:
      (index === 0 ? text.slice(0, episode.start) : '') +
      text.slice(episode.bodyStart, episode.end),
  }));
}
