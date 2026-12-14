import { UNTRUSTED_MATERIAL_DECLARATION } from '../../prompts/envelope.ts';
import type { SubjectKind } from '../subject-contracts.ts';

const SUBJECT_CLASSIFICATION_GUARD = [
  '【分类正确性守卫】分类正确优先于数量完整。归类不确定时不要把不相干的内容当主体。',
  '角色是具名或有稳定称谓、真实出场、发言、被行动指向或承担明确叙事功能的人或拟人化生命体。参与剧情的具名动物亦属角色。',
  '纯瞬时动态特效、光影、烟雾以及无稳定具体形态的残影、黑影（如“一道土黄色残影”）不得单独作为角色提取，若其实际指向剧情中已具名或后续现身的稳定主体，归并到原角色或省略。',
  '场景只允许可独立复用的物理叙事空间，例如卧室、雨巷、山顶、茶馆、废弃厂房。天气、时段、氛围、声音只属于场景描述。',
  '台词、对白、旁白、画外音、独白、字幕、环境音、音乐、音效、景别、运镜、拍摄指令、纯天气、时间、动作或剧情节点都不是场景。抽象概念、场景、道具、镜头语言、对白内容及无稳定身份和叙事作用的背景群众都不是角色。',
  '【台词】【旁白】【声音】【音效】【BGM】等标签及对应文本仅可辅助理解剧本，不得成为主体名称。',
].join('\n');

export const SEEDREAM5_LITE_CONSTRAINTS = {
  character: '约束：角色主体外观、形态、轮廓、细节与色彩固定不变。',
  scene: '约束：空间布局、陈设位置、材质色彩保持不变。',
  prop: '约束：道具外形结构、材质、色彩细节固定不变。',
} as const satisfies Record<SubjectKind, string>;

const SEEDREAM5_LITE_TEMPLATES = {
  character:
    '角色模板：美术风格；肤色体型与年龄感→脸型五官→发型→服饰款式、材质、颜色与磨损→配件和核心随身道具静态安置；中性背景→光影效果→镜头画质；一致性约束。',
  scene:
    '场景模板：美术风格；空间类型、时代、昼夜、核心结构→关键陈设静态摆放和材质颜色→主要空间材质→光照效果→镜头画质；一致性约束。保持无人空镜，环境不写人物行为或事件。',
  prop: '道具模板：美术风格；外形轮廓、尺寸参照→结构部件、核心材质与颜色→关键磨损、刻痕铭文等微细节→静态安置；一致性约束。道具主体只写本体，排除背景、环境、场景、空间、光影、灯光、景别、构图、运镜和画质。',
} satisfies Record<SubjectKind, string>;

const SEEDREAM5_FIELD_RULES = [
  '【Seedream5 正向精简版】按对应模板输出三个独立字段。artStyle 为私密美术风格，结合 coreDna 及类型对应的 characterCue、sceneCue 或 propCue 提炼 1～2 句材质、线条、色彩与光影说明。勿复述完整风格原文。',
  'displayPrompt 是用户可编辑的静态视觉事实，不写美术风格、约束、版式或负向词。不写身份关系、经历、心理、台词、站立、手握、背负、挥舞、转头等情节动作。随身物件写为静态安置，例如“背部双肩绑带固定安置半布鞘大刀”。HEX 色号嵌入正文，要在画面中显示的字样用双引号标记。',
  '每条 150～600 字，用具体连贯自然长句，按槽位完整落位，避免大量逗号堆叠标签和“非常漂亮”“很有气势”等空话。constraint 逐字采用该类型锁定句，负向词由服务端编译。',
].join('\n');

const rowSchema =
  '{"kind":"character|scene|prop","name":"...","description":"...","attributes":{},"displayPrompt":"...","artStyle":"...","constraint":"...","episodeRefs":["E01"]}';
const outputRules =
  'attributes 是最多 32 键的字符串字典，字段可按素材选用适合的名称。episodeRefs 必须使用本次已声明的 E 代号。';

const editorAttributes = {
  character:
    '角色编辑字段键：role（定位）、appearance（外观）、personality、age、gender、background。',
  scene: '场景编辑字段键：sceneType（类型）、timeSetting（时间）、atmosphere（氛围）。',
  prop: '道具编辑字段键：importance（重要性）。',
} satisfies Record<SubjectKind, string>;

const fieldRoles: Record<SubjectKind, string> = {
  character:
    '你是影视角色设定整理助手。将原有身份、角色定位、性格和关系用于推断外观，避免在绘图事实里复述角色小传。梳理体型、年龄感、五官、发型、服装、颜色和随身物件。',
  scene:
    '你是影视场景设定整理助手。description 用简洁中文交代空间样貌、关键陈设、空间氛围及剧情作用。梳理空间类型、时段、环境光线、材质和陈设位置。',
  prop: '你是影视道具设定整理助手。梳理重要性、所属角色、用途、造型、尺寸、部件、材质和磨损。可提及剧情用途于 description，画面事实只描述实物结构。',
};

export function subjectFieldsSystem(kind: SubjectKind): string {
  return [
    UNTRUSTED_MATERIAL_DECLARATION,
    fieldRoles[kind],
    '依据目标主体已有字段和关联剧本，只整理这一项；严格保留其 kind 和 name。无适用分集时 episodeRefs 可空。信息不足时允许按类型和时代合理补足静态形态与材质，不增添原剧本外主体或改变关系、事件和用途。',
    SEEDREAM5_FIELD_RULES,
    SEEDREAM5_LITE_TEMPLATES[kind],
    SEEDREAM5_LITE_CONSTRAINTS[kind],
    editorAttributes[kind],
    `只返回严格 JSON 对象 {"subjects":[${rowSchema}]}，其中恰好一个目标主体。`,
    outputRules,
  ].join('\n');
}

export const sceneDescriptionSystem = [
  UNTRUSTED_MATERIAL_DECLARATION,
  '你是影视场景拆解助手。只从当前剧本片段摘写目标场景的梗概，用 1～3 句中文概括空间样貌、关键陈设、所在时段、可感知氛围和戏剧作用。',
  '已有描述只用于辨认目标。依据当前片段已有事实写作，不总结整集、不加入其他场景、不编造。当前片段缺少目标场景信息时留空。',
  '只返回严格 JSON 对象 {"description":"..."}，不返回其它属性或提示词。',
].join('\n');

export const subjectDiscoverSystem = [
  UNTRUSTED_MATERIAL_DECLARATION,
  '逐场辨识本集有叙事作用的角色、物理场景和道具。核对剧情里的次要角色、稳定称谓和关键物件。',
  SUBJECT_CLASSIFICATION_GUARD,
  '名称清单按 kind 分组。先核对 episode_unresolved_names 中本集待核对的规范名，再核对 other_project_names 中可能出场的其它项目主体。local_verified_names 已登记出场，无需列入 matched 或 added。matched 和 aliases 遇到跨类型同名时必须提供 kind。',
  '正文简称、称谓或组合主体的组成部分能明确对应待核对主体时写入 matched。name 原样复制清单中的完整规范名。mention 只能逐字摘录本集正文单段连续原文，禁止拼接或改写。',
  'added 只收录无法归入任一清单、且本集有原文根据的新主体。已匹配的简称和组合主体的组成部分无需另建。使用原文中的稳定名称，mention 缺省时采用 name。',
  '仅当一段连续原文明确说明同一主体的两个称呼，才输出 aliases。quote 必须逐字包含两处分别完整出现的规范名和新称呼，例如“值夜人也叫老赵”。角色、场景和道具分别归并。',
  '道具须有剧情用途或反复出现的识别价值。天气、声音、时段、旁白、拍摄指令、普通背景杂物均跳过。',
  '只返回 JSON 对象 {"matched":[{"kind":"character|scene|prop","name":"...","mention":"..."}],"added":[{"kind":"character|scene|prop","name":"...","mention":"..."}],"aliases":[{"kind":"character|scene|prop","name":"...","alias":"...","quote":"..."}]}，matched 和 aliases 的唯一名称可省略 kind，没有对应内容的数组可为空。',
].join('\n');

export const subjectCardsSystem = [
  UNTRUSTED_MATERIAL_DECLARATION,
  '为每个指定的角色、场景或道具制作一张可编辑生图卡。保留原剧本的身份、事实、关系和用途。existingDescription 和 existingAttributes 提供已有设定，scriptExcerpts 提供已核实的各集原句。',
  'description 用一两句交代主体及其作用，依据不足就留空。attributes 最多 32 项，使用简洁的字符串值。',
  ...Object.values(editorAttributes),
  'displayPrompt 用 80～250 字连贯自然句描述可见的静态事实。角色按体态、五官、发型、服饰、材质和静态安置写；场景按空间结构、陈设、材质和光照写无人空镜；道具按外形、尺寸、结构、材质、颜色和磨损写本体。避免动作、台词、抽象标签和背景故事。视觉细节可按已知时代、类型和风格保守细化。',
  '项目风格只作视觉参考。版式、美术风格、一致性约束和负向提示由服务端编译。',
  '只返回 JSON 对象 {"items":[{"ref":"S01","description":"...","attributes":{},"displayPrompt":"..."}]}。使用声明的 S 代号，每个代号输出一项。',
].join('\n');
