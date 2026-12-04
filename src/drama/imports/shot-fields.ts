export const STORYBOARD_SHOT_FIELDS = {
  framing: ['全景', '中景', '近景', '特写'],
  cameraMotion: [
    '固定机位',
    '跟拍镜头',
    '环绕镜头',
    '缓推镜头',
    '缓拉镜头',
    '左摇镜头',
    '右摇镜头',
    '左移镜头',
    '右移镜头',
    '上升镜头',
    '下降镜头',
  ],
  angle: [
    '平视拍摄',
    '仰视拍摄',
    '俯视拍摄',
    '左侧45度拍摄',
    '右侧45度拍摄',
    '正面视角拍摄',
    '背面视角拍摄',
    '侧面视角拍摄',
    '过肩镜头拍摄',
    '主观镜头拍摄',
  ],
  composition: [
    '三分法构图',
    '中心构图',
    '前景构图',
    '对角线构图',
    '对称构图',
    '框架构图',
    '三角形构图',
    '留白构图',
    '引导线构图',
  ],
  minDurationSeconds: 4,
  maxDurationSeconds: 15,
} as const;

type Fields = typeof STORYBOARD_SHOT_FIELDS;

export interface ImportedShot {
  readonly shotNumber: number;
  readonly description: string;
  readonly framing: Fields['framing'][number];
  readonly cameraMotion: Fields['cameraMotion'][number];
  readonly angle: Fields['angle'][number];
  readonly composition: Fields['composition'][number];
  readonly lighting: string;
  readonly ambientSound: string;
  readonly dialogues: readonly { readonly speaker: string; readonly text: string }[];
  readonly durationSeconds: number;
}

export interface ImportedEpisode {
  readonly episodeNumber: number;
  readonly title: string;
  readonly shots: readonly WorkbookShot[];
}

export interface WorkbookRowLocation {
  readonly sheetNumber: number;
  readonly sheetName: string;
  readonly headerRow: number;
  readonly rowNumber: number;
}

export interface WorkbookShot extends ImportedShot {
  readonly sourceRow: WorkbookRowLocation;
  readonly sourceFields: readonly {
    readonly column: number;
    readonly header: string;
    readonly value: string | number;
  }[];
  readonly subjects: Readonly<Partial<Record<'人物' | '场景' | '道具', string>>>;
}

/** Only the normalized mirror and its original location belong to the persisted shot. */
export function workbookShotFields({
  shotNumber,
  description,
  framing,
  cameraMotion,
  angle,
  composition,
  lighting,
  ambientSound,
  dialogues,
  durationSeconds,
  sourceRow,
}: WorkbookShot): ImportedShot & Pick<WorkbookShot, 'sourceRow'> {
  return {
    shotNumber,
    description,
    framing,
    cameraMotion,
    angle,
    composition,
    lighting,
    ambientSound,
    dialogues,
    durationSeconds,
    sourceRow,
  };
}
