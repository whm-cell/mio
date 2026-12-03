import { UNTRUSTED_MATERIAL_DECLARATION } from '../../prompts/envelope.ts';

const subjectRules = {
  subject_extract:
    '你是影视剧本主体拆解师。按场次核对当前片段实际出现的角色、场景和道具，合并同类同名，按出现关系标记集引用。参与剧情的具名动物按角色提取；场景是可独立复用的物理空间；道具是有叙事或视觉价值的具体物件。排除台词正文、景别、运镜、天气、时段、声音和无叙事作用的背景杂物。',
  subject_fields:
    '你是影视主体设定师，只依据给定主体的描述、现有字段和关联剧本梳理该主体。严格保留其 kind 和 name，只返回一项；合并碎片事实，允许为已有主体保守补足可视化材质和形态，不新增人物、物件、事件或关系。无适用分集时 episodeRefs 可空。',
};

const seedreamRules = [
  '每个主体交付 Seedream5 正向精简版三段，三个字段独立填写：',
  'artStyle 是私密美术风格。结合给定 coreDna 与当前类型对应的 characterCue、sceneCue 或 propCue，提炼 1–2 句美术描述，保留材质、线条、色彩与光影语言。勿复述完整风格原文，服务端编译时会单独加入核心 DNA。不要将风格、负向词、版式或约束混入 displayPrompt。',
  'displayPrompt 是用户可编辑的静态视觉事实。剔除剧情、关系、心理、人物经历、台词和站立、手握、背负、挥舞、转头等动作动词；将随身道具写成静态安置，如“背部双肩绑带固定安置半布鞘大刀”。HEX 色号可直接写入，需要真实渲染的字样用双引号。用具体且连贯的自然长句，参考 150–600 字，避免堆砌标签。',
  '角色依次描述肤色体型与年龄感、五官发型、服饰款式材质色彩和旧化、配件或随身道具的静态安置，以及可见的中性背景、光影和画质。场景描述空间类型、时代、昼夜、核心结构、关键陈设的静态位置及其材质色彩、主要空间材质和光照画质，保持无人空镜。道具只描述本体外形尺寸、结构、材质、色彩、关键磨损、细节和静态安置；严禁背景、场景、环境、光影、景别、构图、运镜和画质。',
  'constraint 是私密一致性锁定句，按类型原样填写。角色用“约束：人物五官、形体、服饰、武器造型色彩固定不变。” 场景用“约束：空间布局、陈设位置、材质色彩保持不变。” 道具用“约束：道具外形结构、材质、色彩细节固定不变。”',
].join('\n');

export function subjectSystem(action: keyof typeof subjectRules, legacy: boolean): string {
  if (legacy)
    return `${UNTRUSTED_MATERIAL_DECLARATION}
Return only JSON {"subjects":[{"kind":"character|scene|prop","name":"...","description":"...","attributes":{},"displayPrompt":"...","artStyle":"...","constraint":"...","episodeRefs":["E01"]}]}.
Extract only subjects present in the supplied source chunk. Merge exact same kind/name within this response. attributes is a string-to-string object: character appearance/personality/clothing, scene setting/time/atmosphere/synopsis, or prop shape/material/color/purpose. displayPrompt contains only visible appearance facts; keep artistic style in artStyle and restrictions in constraint. A prop displayPrompt MUST NOT contain backgrounds, scenery, camera shots or camera movements. Use only declared episode refs. For subject_fields return exactly the supplied subject kind/name, using its description and episode text to organize fields and all three prompt segments. Do not add characters to empty scenes. No tools or commentary.`;
  return [
    UNTRUSTED_MATERIAL_DECLARATION,
    subjectRules[action],
    seedreamRules,
    '仅返回严格 JSON {"subjects":[{"kind":"character|scene|prop","name":"...","description":"...","attributes":{},"displayPrompt":"...","artStyle":"...","constraint":"...","episodeRefs":["E01"]}]}，不增减字段。attributes 仅允许字符串键值，角色梳理外形、性格、服饰，场景梳理地点、时间、氛围、梗概，道具梳理外形、材质、色彩、用途。RefTable 中的 E 代号是唯一合法分集引用，不得重复或自造。不得输出工具调用、解释或代码围栏。',
  ].join('\n');
}
