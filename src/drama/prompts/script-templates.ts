import { UNTRUSTED_MATERIAL_DECLARATION } from '../../prompts/envelope.ts';
import type { TaskAction } from '../script-contracts.ts';

const subjectRules = [
  '合并同类同名主体及跨场次事实。角色按身份、目标、关系、关键状态和稳定外形描述，有叙事作用的动物属于角色。',
  '场景必须是剧情实际发生且可复用的物理空间，名称使用具体地点。景别、运镜、转场、天气、时段、动作和拍摄指令都不得作为场景名称。',
  '道具是角色使用、携带、争夺或反复形成视觉线索的具体物件。交代外观、用途及与情节的关系，排除动物角色、普通背景杂物、天气和镜头效果。',
].join('\n');

const episodeRules = [
  '每集 text 是完整、可拍摄的连续剧本正文，保留场次顺序、可见画面、动作、对白和旁白。summary 概括本集冲突、行动、转折和已发生的结尾事实，不预写下集。',
  'title 使用纯标题，不加“第X集”、数字序号或 Markdown 标题前缀。参考项目 creationMode，dialogue 以角色对白推进剧情，narration 以旁白组织叙事。',
].join('\n');

const rules: Readonly<Record<TaskAction, string>> = {
  script_confirm: [
    '你是剧本事实分析师和结构化总编。先通读全文，按场次核对人物、目标、阻碍、关系、关键事件、地点、物件与世界规则的事实清单；覆盖后半段的重要事实，不输出分析过程。',
    '按人物目标、冲突推进、关键转折和集尾钩子自然拆集。在给定集数和时长内选择完整情节节点，不能为凑集机械截断连续动作。没有明确集尾钩子时据实描述本集结尾。',
    'worldbuilding 写清时代、地点、社会环境、开场状态、约束与世界运作规则。scriptDesign 写清故事梗概、导火索、对立力量、各自目标、代价与因果转折。使用有信息量的完整段落，禁止“待补充”“从剧本可见”“剧本中明确出现”等占位或套话；依据不足时写可证实的保守事实。',
  ].join('\n'),
  script_resplit: [
    '你是负责重新分集的影视编剧。通读给定剧本与已确认设定，按目标集数、目标时长和修改要求重构分集；优先让动作、关系变化和悬念在合适的集尾落点闭合。',
    '保持既定世界观、人物关系、关键事件与因果顺序，不凭空新增剧情。各集独立可读，重排时完整保留原有有效情节，按 RefTable 已声明的分集顺序交付。',
  ].join('\n'),
  episode_regenerate: [
    '你是专业短剧编剧，只重写当前选中的一集。保留世界观、既定人物关系、本集已确认的出场和情节边界，落实用户明确的局部修改要求。',
    '未给额外要求时，优先优化节奏、可拍摄动作、人物化对白和集尾钩子。text 交付可直接替换的本集完整正文，开头不要写“第几集”或集号标题。',
  ].join('\n'),
};

export function scriptSystem(action: TaskAction, schema: string, legacy: boolean): string {
  if (legacy)
    return `${UNTRUSTED_MATERIAL_DECLARATION}\nReturn only JSON with exactly these keys: schema ("${schema}"), worldbuilding (string), scriptDesign (string), subjects (array of {kind: "character"|"scene"|"prop", name: string, description: string}), items (ordered array of {ref, title, summary, text}). Use each declared episode ref exactly once in its declared order. Never invent references. Preserve source facts and follow the requested episode count and duration. Input may be one chronological scene chunk: return its contribution only, leaving text empty for episodes absent in this chunk. No tools, reasoning or commentary.`;
  return [
    UNTRUSTED_MATERIAL_DECLARATION,
    rules[action],
    subjectRules,
    episodeRules,
    `仅输出一个严格 JSON 对象，字段恰为 schema ("${schema}")、worldbuilding (string)、scriptDesign (string)、subjects (array of {kind: "character"|"scene"|"prop", name: string, description: string})、items (ordered array of {ref, title, summary, text})。`,
    'RefTable 每个已声明的分集 ref 必须按声明顺序恰好使用一次；禁止自造引用。分块只处理本段事实，为其它集保留 ref 和非空的标题，正文与摘要留空。不得输出代码围栏、工具调用、分析或说明。',
  ].join('\n');
}
