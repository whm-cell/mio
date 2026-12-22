import { HTTP_STATUS } from '@mio/foundation/http-status';
import { AUDIO_MAX_SEGMENT_REQUESTS } from '@mio/compute-contracts';
import { AudioError, audioRuns } from './contracts.ts';
import type { AudioCapabilities, AudioOperation, AudioSegment } from './contracts.ts';

const RECORDING_SCRIPT_VERSION = 'recording_zh_v1';
const VOICE_PREVIEW_VERSION = 'voice_preview_zh_v1';
export const VOICE_PREVIEW_TEXT =
  '你好，很高兴在这里与你相遇。清晨的阳光洒进窗边，新的一天慢慢开始。无论是讲述一个故事，还是分享一段日常，都希望这个声音，能为你带来一点温暖。';
const RECORDING_SCRIPTS = {
  S01: '搬家那天，邻居家的小女孩送来一盆花，说是妈妈让她带来的见面礼。第二天清早，她又踮着脚来敲门，小声问我：“花还好吗？我能每天过来，和你一起给它浇水吗？”',
  S02: '忙碌的早晨，也值得一杯好咖啡。新鲜研磨，慢慢萃取，让浓郁香气唤醒每一份期待。从今天起，把片刻时间留给自己。在第一口醇香里，找到开启今天的好心情。',
  S03: '晚上好，这里是晚安电台。如果今天有些疲惫，就把心事暂时放下。窗外的城市还没睡，而此刻，这首歌只想轻轻陪着你。愿你今晚睡得安稳，明早醒来又有新的期待。',
  S04: '你有没有发现，长大以后，我们越来越擅长安排时间，却很少问自己是否快乐？今天这期节目，想和你聊聊那些被忽略的小愿望。也欢迎你想一想，最近有什么事让你笑出了声。',
  S05: '您好，已为您查询到最新物流信息。您的包裹正在配送中，预计今天下午六点前送达。如需修改收货时间，请告诉我，我来协助您处理。配送员联系您时，还请留意接听电话。',
  S06: '今天没有安排特别的行程，我打算沿着河边走一走，买一束花，再找家小店吃早餐。偶尔这样慢下来，好像也能把普通日子过得很开心。要是碰到有趣的事情，就拍下来分享给你们。',
  S07: '清晨的古镇还带着薄薄的雾，石板路上，早餐铺刚刚开门。跟着热气和香味往前走，也许下一个转角，就藏着你喜欢的风景。不妨找个临窗的位置，听听小镇苏醒的声音。',
  S08: '为什么下雨之后，空气闻起来格外清新？一部分气味来自泥土中的微生物。雨滴落地时，会把这些气味带进空气，送到我们的鼻尖。尤其久旱后的第一场雨，这种气味往往更明显。',
  S09: '这个周末，把快乐安排上！河畔生活节即将开场，现场有音乐演出、手作市集，还有你喜欢的街头美食。带上朋友，一起来逛逛吧！从午后逛到日落，总有一份惊喜等着你发现。',
  S10: '以前，我总觉得，只有走得足够快，才不会落后。后来才发现，停下来看看身边的人，认真吃一顿饭，也是在好好地向前生活。现在的我，开始愿意给自己多一点时间和耐心。',
} as const;

const presetTags = new Set(['影视配音', '电台播音', '广告营销', '沉稳独白', '智能客服']);

export interface CloneMetadata {
  scriptId: keyof typeof RECORDING_SCRIPTS;
  scriptVersion: typeof RECORDING_SCRIPT_VERSION;
  previewTextVersion: typeof VOICE_PREVIEW_VERSION;
  tags: string[];
  notes?: string;
}

export function cloneMetadata(body: Record<string, unknown>): CloneMetadata {
  const { scriptId, scriptVersion, previewTextVersion, tags, notes } = body;
  if (
    typeof scriptId !== 'string' ||
    typeof scriptVersion !== 'string' ||
    typeof previewTextVersion !== 'string'
  )
    throw new AudioError(HTTP_STATUS.BAD_REQUEST, 'AUDIO_CLONE_SCRIPT_INVALID');
  if (
    !Object.hasOwn(RECORDING_SCRIPTS, scriptId) ||
    scriptVersion !== RECORDING_SCRIPT_VERSION ||
    previewTextVersion !== VOICE_PREVIEW_VERSION
  )
    throw new AudioError(HTTP_STATUS.BAD_REQUEST, 'AUDIO_CLONE_SCRIPT_INVALID', undefined, {
      publicMessage: '录音脚本或版本无效，请刷新后重新选择录音脚本',
    });
  if (!Array.isArray(tags))
    throw new AudioError(HTTP_STATUS.BAD_REQUEST, 'AUDIO_CLONE_TAGS_INVALID');
  const labels = new Set<string>();
  let custom = 0;
  for (const tag of tags) {
    if (typeof tag !== 'string' || !tag.isWellFormed() || /[\x00-\x1f\x7f]/.test(tag))
      throw new AudioError(HTTP_STATUS.BAD_REQUEST, 'AUDIO_CLONE_TAGS_INVALID');
    const label = tag.trim();
    if (!label) throw new AudioError(HTTP_STATUS.BAD_REQUEST, 'AUDIO_CLONE_TAGS_INVALID');
    if ([...label].length > 12)
      throw new AudioError(HTTP_STATUS.BAD_REQUEST, 'AUDIO_CLONE_TAGS_INVALID', undefined, {
        publicMessage: '每个音色标签不能超过 12 字',
      });
    if (labels.has(label)) continue;
    if (!presetTags.has(label) && ++custom > 8)
      throw new AudioError(HTTP_STATUS.BAD_REQUEST, 'AUDIO_CLONE_TAGS_INVALID', undefined, {
        publicMessage: '自定义音色标签不能超过 8 个',
      });
    labels.add(label);
  }
  if (
    notes !== undefined &&
    (typeof notes !== 'string' ||
      !notes.isWellFormed() ||
      /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(notes))
  )
    throw new AudioError(HTTP_STATUS.BAD_REQUEST, 'AUDIO_CLONE_NOTES_INVALID');
  if (notes !== undefined && [...notes].length > 200)
    throw new AudioError(HTTP_STATUS.BAD_REQUEST, 'AUDIO_CLONE_NOTES_INVALID', undefined, {
      publicMessage: '音色备注不能超过 200 字',
    });
  return {
    scriptId: scriptId as CloneMetadata['scriptId'],
    scriptVersion,
    previewTextVersion,
    tags: [...labels],
    ...(notes === undefined ? {} : { notes }),
  };
}

const emotions = ['calm', 'fearful', 'happy', 'sad', 'fluent', 'angry', 'surprised', 'disgusted'];

export function rejectInlineEmotions(text: string): void {
  for (const match of text.matchAll(/\{\/?([a-z]+)\}/giu)) {
    if (emotions.includes(match[1]!.toLowerCase())) throw invalidAudioMarker();
  }
}

const verifiedInterjections = [
  'laughs',
  'chuckle',
  'coughs',
  'clear-throat',
  'groans',
  'breath',
  'pant',
  'inhale',
  'exhale',
  'gasps',
  'sniffs',
  'sighs',
  'snorts',
  'burps',
  'lip-smacking',
  'hissing',
];
const interjections = new Set([...verifiedInterjections, 'humming', 'emm', 'sneezes']);
const modificationRange = { min: -100, max: 100 };

export function workbenchAudioCapabilities(
  capabilities: AudioCapabilities,
  operation: AudioOperation,
  modelId: string,
): AudioCapabilities {
  if (operation !== 'tts') return capabilities;
  const observed = modelId === 'speech-2.8-turbo';
  return {
    ...capabilities,
    voiceModify:
      observed && capabilities.formats.includes('mp3')
        ? {
            pitch: modificationRange,
            intensity: modificationRange,
            timbre: modificationRange,
            soundEffects: ['spacious_echo', 'auditorium_echo', 'lofi_telephone', 'robotic'],
            formats: ['mp3'],
          }
        : null,
    emotions: observed ? [...emotions] : [],
    ...(observed && capabilities.formats.includes('mp3')
      ? { maxSegmentRequests: AUDIO_MAX_SEGMENT_REQUESTS }
      : {}),
    textMarkers: {
      pause: observed,
      interjections: observed ? [...verifiedInterjections] : [],
      segmentedEmotion: false,
    },
  };
}

export function invalidAudioMarker(): AudioError {
  return new AudioError(HTTP_STATUS.BAD_REQUEST, 'AUDIO_TEXT_MARKER_INVALID', undefined, {
    publicMessage: '配音文案包含当前模型不支持的标记语法（花括号、停顿或语气词标记），请检查后重试',
  });
}

export function checkAudioMarkers(text: string, capabilities: AudioCapabilities): void {
  const pause = /<#([0-9]{1,2}(?:\.[0-9]{1,2})?)#>/gu;
  let previous = 0;
  for (const match of text.matchAll(pause)) {
    const spoken = text.slice(previous, match.index);
    if (
      !capabilities.textMarkers?.pause ||
      Number(match[1]) < 0.01 ||
      !/[^\s\p{P}\p{S}]/u.test(spoken) ||
      spoken.includes('<#') ||
      spoken.includes('#>')
    )
      throw invalidAudioMarker();
    previous = match.index + match[0].length;
  }
  const remaining = text.slice(previous);
  if (
    remaining.includes('<#') ||
    remaining.includes('#>') ||
    (previous !== 0 && !/[^\s\p{P}\p{S}]/u.test(remaining))
  )
    throw invalidAudioMarker();
  for (const match of text.matchAll(/\(([a-z-]{2,20})\)/gu)) {
    const tag = match[1]!;
    if (interjections.has(tag) && !capabilities.textMarkers?.interjections.includes(tag))
      throw invalidAudioMarker();
  }
}

export function checkSegmentedAudio(
  text: string,
  segments: readonly AudioSegment[],
  capabilities: AudioCapabilities,
) {
  const runs = audioRuns(segments);
  if (
    !capabilities.maxSegmentRequests ||
    runs.length > capabilities.maxSegmentRequests ||
    runs.some(
      (part) => part.emotion !== undefined && !capabilities.emotions?.includes(part.emotion),
    )
  )
    throw new AudioError(400, 'AUDIO_PARAMETERS_INVALID');
  // Even equal-emotion selections may not split an inline token before merging.
  let index = 0,
    end = segments[0]!.text.length;
  for (const match of text.matchAll(/<#[^<>]*?#>|\(([a-z-]{2,20})\)/gu)) {
    if (match[1] && !interjections.has(match[1])) continue;
    while (end <= match.index) end += segments[++index]!.text.length;
    if (end < match.index + match[0].length) throw invalidAudioMarker();
  }
  for (const run of runs) checkAudioMarkers(run.text, capabilities);
}
