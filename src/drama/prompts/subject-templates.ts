import { UNTRUSTED_MATERIAL_DECLARATION } from '../../prompts/envelope.ts';
import type { SubjectKind } from '../subject-contracts.ts';

const SUBJECT_CLASSIFICATION_GUARD = [
  '【分类正确性守卫】分类正确优先于数量完整。归类不确定时不要把不相干的内容当主体。',
  '角色是具名或有稳定称谓、真实出场、发言、被行动指向或承担明确叙事功能的人或拟人化生命体。参与剧情的具名动物亦属角色。',
  '场景只允许可独立复用的物理叙事空间，例如卧室、雨巷、山顶、茶馆、废弃厂房。天气、时段、氛围、声音只属于场景描述。',
  '台词、对白、旁白、画外音、独白、字幕、环境音、音乐、音效、景别、运镜、拍摄指令、纯天气、时间、动作或剧情节点都不是场景。抽象概念、场景、道具、镜头语言、对白内容及无稳定身份和叙事作用的背景群众都不是角色。',
  '【台词】【旁白】【声音】【音效】【BGM】等标签及对应文本仅可辅助理解剧本，不得成为主体名称。',
].join('\n');

const SUBJECT_SKILLS_LAYER = [
  '1. 剧情分段：按场次核对场景切换、时间变化、人物进出、动作和转折，明确每段谁在场、地点在哪、哪些物件参与剧情。',
  '2. 角色识别：逐场建立角色名册，优先使用剧本原文的姓名或稳定称谓。医生、母亲、店员等有稳定身份和叙事功能的无名角色也应收录。交代角色身份、目标、状态或可见特征，不能只保留主角、反派或台词最多的人。',
  '3. 场景识别：识别具体物理空间的类型、时间、氛围、陈设和叙事作用。将同一空间不同写法归并，禁止把旁白、音效、天气、单独时段或镜头语言列作空间。',
  '4. 道具识别：收录推动剧情、塑造角色、形成视觉记忆或后续镜头仍使用的物品。说明用途、象征或归属，排除普通桌椅、门窗、路灯等无叙事意义的背景杂项。',
  '5. 细化描述：description 用 1～2 句交代主体是什么和在情节中的作用。displayPrompt 按 Seedream5 对应类型槽位，用 150～600 字写可拍的静态视觉事实。美术风格、主体事实、锁定约束分别交付。',
  '6. 视觉事实：先采用剧本中明确的信息，用可见材质、光影和痕迹代替主观判断。缺少可见细节时按时代与类型常识保守细化，保持原有关系、用途和情节，不凭空加主体。随身道具只写静态安置，不写手握、背负、挥舞等动作。',
  '7. 去重归并：跨场次合并同类同名主体并补全事实；不同叫法确指同一主体时用稳定的原文名称，不拆成多条。',
  '8. 输出约束：只输出严格 JSON，不能包含围栏、工具调用、注释或解释。没有依据的字段留空，不编造。分集只使用 RefTable 声明的 E 代号，不重复、不借用其他分集。',
].join('\n');

export const SEEDREAM5_LITE_CONSTRAINTS = {
  character: '约束：人物五官、形体、服饰、武器造型色彩固定不变。',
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
const evidencedRowSchema =
  rowSchema.slice(0, -1) + ',"evidence":["当前片段逐字原文"],"aliases":[]}';
const outputRules =
  'attributes 是最多 32 键的字符串字典，字段可按素材选用适合的名称。episodeRefs 必须使用本次已声明的 E 代号。';

const editorAttributes = {
  character:
    '角色编辑字段键：role（定位）、appearance（外观）、personality、age、gender、background。',
  scene: '场景编辑字段键：sceneType（类型）、timeSetting（时间）、atmosphere（氛围）。',
  prop: '道具编辑字段键：importance（重要性）。',
} satisfies Record<SubjectKind, string>;

export const subjectExtractionSystem = [
  UNTRUSTED_MATERIAL_DECLARATION,
  '你是专业的影视剧本主体拆解器，按场次核对当前剧本片段实际出场、发生和使用的角色、场景与道具。',
  SUBJECT_CLASSIFICATION_GUARD,
  SUBJECT_SKILLS_LAYER,
  SEEDREAM5_FIELD_RULES,
  ...Object.values(SEEDREAM5_LITE_TEMPLATES),
  ...Object.values(SEEDREAM5_LITE_CONSTRAINTS),
  '角色字段着重外形、性格、服饰和角色定位，场景字段着重地点、时间、空间和氛围，道具字段着重外形、材质、色彩、归属与用途。',
  ...Object.values(editorAttributes),
  `只返回严格 JSON 对象 {"subjects":[${rowSchema}]}，没有适用项时返回空数组。`,
  outputRules,
].join('\n');

const evidenceRules = [
  '已审名册提供规范名和已审设定，本集出场表指明应核对的对象。已知主体和已验证别名用于保持同一个对象。仅本片段原文支持的主体可输出，名册外本集真实新增的主体也要提取。',
  'evidence 为 1～4 段本片段连续原文，每段不超过 240 字，含完整名称或指向单一主体的已知别名。称呼有多种可能时，只有原文有完整名称才建立该主体出场。引用只取当前正文的逐字摘录。',
  'aliases 仅写原文明确介绍的其它称呼，例如“白守一，也就是老白”或“白守一（老白）”，并逐字引出这段关系。已有别名无需重报，未明示身份关系时留空。变装或道具状态变化写当前片段事实，不覆盖其他集设定。',
].join('\n');

export const evidencedExtractionSystem = [
  subjectExtractionSystem.replace(rowSchema, evidencedRowSchema),
  evidenceRules,
].join('\n');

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

export const characterCoverageAuditSystem = [
  UNTRUSTED_MATERIAL_DECLARATION,
  '你是影视剧本角色名册的严格审计员。对照已抽取名册，逐场核对冻结片段中原文明确出现的、应建档却遗漏的角色。只补充真正遗漏者。使用原文角色名或稳定称谓，不返回已有角色、不返回场景或道具，也不复述剧本。',
  SUBJECT_CLASSIFICATION_GUARD,
  '包括真实出场、发言、被行动指向或承担明确叙事功能的角色，不能只保留主角、反派或台词最多的人。每位遗漏角色必须能从当前片段确认，证据仅用于内部核对，无需输出。',
  SEEDREAM5_FIELD_RULES,
  SEEDREAM5_LITE_TEMPLATES.character,
  SEEDREAM5_LITE_CONSTRAINTS.character,
  `只返回严格 JSON 对象 {"missingCharacters":[${rowSchema}]}，每项 kind 都是 character，没有遗漏时保持数组为空。`,
  outputRules,
].join('\n');

export const evidencedCoverageAuditSystem = [
  characterCoverageAuditSystem
    .replace('证据仅用于内部核对，无需输出。', '须输出本片段原文证据。')
    .replace(rowSchema, evidencedRowSchema),
  evidenceRules,
].join('\n');

export const sceneDescriptionSystem = [
  UNTRUSTED_MATERIAL_DECLARATION,
  '你是影视场景拆解助手。只从当前剧本片段摘写目标场景的梗概，用 1～3 句中文概括空间样貌、关键陈设、所在时段、可感知氛围和戏剧作用。',
  '已有描述只用于辨认目标。依据当前片段已有事实写作，不总结整集、不加入其他场景、不编造。当前片段缺少目标场景信息时留空。',
  '只返回严格 JSON 对象 {"description":"..."}，不返回其它属性或提示词。',
].join('\n');

export const subjectPromptEnrichSystem = [
  UNTRUSTED_MATERIAL_DECLARATION,
  '你是影视美术设定师。一次扩写所有指定主体的 displayPrompt，优先依据各项 scriptExcerpt 中的原文及已有字段，按时代常识补足静态可视细节。不修改主体身份、现有关系、用途或其他字段。',
  ...Object.values(SEEDREAM5_LITE_TEMPLATES),
  '只写上面模板的主体事实槽位，不附加美术风格、约束句、版式、负向词或额外主体。每项用 150～600 字中文自然句，具体描述可见材质、造型、状态与应有细节，避免空泛用语。角色剧情经历只作参考，场景保留无人空镜，道具只写本体。',
  '只返回严格 JSON 对象 {"items":[{"ref":"S01","displayPrompt":"..."}]}。逐一使用声明的主体短代号，完整覆盖每个指定主体，不增删条目或字段。',
].join('\n');
