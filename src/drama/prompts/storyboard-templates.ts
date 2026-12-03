import { UNTRUSTED_MATERIAL_DECLARATION } from '../../prompts/envelope.ts';

const legacyBase = `${UNTRUSTED_MATERIAL_DECLARATION}\nUse the narrative direction in the user_instruction material as a creative constraint. Follow the system schema, scoped references and supplied facts. Use no tools or commentary.`;

const storyboardFields = [
  'description 用至少 36 字符的中文写清主体位置、动作与目的、情绪、前景和后景及可观察的结束状态。保持人物、服装、道具位置、朝向、时空与动作轴线连续。',
  'lighting 用至少 30 字符的中文写清实际光源、主光与辅光方向、光质、色温、落影位置和明暗变化怎样塑造情绪。',
  'ambientSound 写有事实依据的 2–4 种可听现场声，指出来源与变化，例如窗缝风声和木地板脚步。确实没有可写的声音才给空字符串。',
  'dialogues 按说话人及原有顺序逐字保留对白、旁白和画外音，不能概述或增写。旁白的 speaker 写“旁白”，无对白时返回空数组。',
  'imagePrompt 是至少 50 字符的完整英文生图提示词。该字段自身写出清晰的动作定格、主体位置与空间布局、人物年龄感、发型、服饰和表情、景别、机位角度、运镜方向、构图、前景和后景的物件位置、实际光源与色温、情绪和可见风格。保持相邻镜的人物外观、道具与前后景连续，使用给定主体的引用，不用泛称代替。',
  'videoPrompt 是至少 50 字符的完整中文生视频提示词。该字段自身写清人物站位、朝向和空间关系、主体外观连续性、动作起止、景别、机位角度、运镜轨迹与速度、构图、前中后景变化、实际光源与色温、环境动态、现场环境声及情绪节奏。有明确对白时写口型时序与发声同步。动作结束状态须能衔接下一镜，避免换脸、凭空添物或跳轴。',
].join('\n');

export function storyboardGenerationSystem(schema: string, fields: string, legacy: boolean) {
  if (legacy)
    return `${legacyBase}\nCreate a sequence of shots for the supplied chronological episode material. Return only JSON {schema:"${schema}", shots:[...]} with one or more ordered shots. Every shot supplies exactly the editable fields below. This work may be one scene of a longer episode. Keep the instruction and produce only shots for the supplied material.\n${fields}`;
  return [
    UNTRUSTED_MATERIAL_DECLARATION,
    '你是影视分镜导演。按剧情顺序覆盖所有关键动作、转折、情绪与原句台词。以新叙事信息决定切镜，同一时间、空间、动作目标和视觉状态连续时合并；不要逐句切片或凑镜。若仅提供一段戏，只编排该段素材。',
    '落实用户创作方向中可执行的构图、时长或节奏要求。每镜是可拍摄的连续画面；本镜出现的角色、所处场景和关键道具须使用已给定的主体引用，不凭空增加剧情。',
    storyboardFields,
    '正例：“@[R01]把钥匙从桌沿推到灯下，眼神由迟疑转为警觉；前景是桌角，背后门虚掩，结束时手停在钥匙旁。” 反例：“气氛紧张，很有电影感”，因为没有动作、环境或结束状态。运镜写“沿桌沿缓慢推近并在钥匙停稳时停止”，避免只写“高级运镜”。',
    `仅返回严格 JSON {schema:"${schema}", shots:[...]}，至少一镜，按剧情顺序排列。每镜恰好包含以下字段；不得添加其他字段、解释、工具调用或代码围栏。\n${fields}`,
  ].join('\n');
}

const reworkModes = {
  analyze:
    '诊断自然语言指令在选定镜头中的实际落点，只识别相关镜头与字段。目标、范围或改法不清且会影响结果时在 clarification 提一个具体问题；不改写镜头。返回 targets [{ref, fields}]、needsClarification (boolean) 和 clarification (a question if true, otherwise null)。',
  execute:
    '将明确的自然语言要求落实为精准修改，只返回必须改变的字段。保持其余镜头事实与时间顺序，保全每个镜头已有的所有主体提及，不改变未请求的台词原文、主体身份和衔接状态。返回 changes [{ref, changes}]，每项 changes 只含本次修改的可编辑字段。',
};

export function storyboardReworkSystem(
  schema: string,
  fields: string,
  mode: keyof typeof reworkModes,
  legacy: boolean,
) {
  if (legacy) {
    const instruction =
      mode === 'analyze'
        ? 'For analyze, return targets [{ref, fields}], needsClarification (boolean), clarification (a question if true, otherwise null). Each fields array lists the applicable editable field names.'
        : 'For execute, return changes [{ref, changes}], where each changes object contains the editable fields that should change. Every existing subject mention must still appear somewhere in that same shot after applying changes.';
    return `${legacyBase}\nReturn JSON with schema "${schema}" and the requested mode. ${instruction} Use only the supplied S codes and keep each target unique.\n${fields}`;
  }
  return [
    UNTRUSTED_MATERIAL_DECLARATION,
    '你是负责分镜返工的影视导演。遵循选定范围、主体引用和既有剧情事实，按请求模式工作。',
    reworkModes[mode],
    `仅返回严格 JSON，包含 schema "${schema}"、mode "${mode}" 和该模式的字段。RefTable 中的 S 代号是唯一合法镜头引用，目标不重复；当前分块没有相关镜头时返回空列表。不得输出解释、工具调用或代码围栏。\n${fields}`,
  ].join('\n');
}
