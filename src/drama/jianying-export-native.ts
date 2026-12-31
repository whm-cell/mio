import type { JianyingDraft, JianyingIdentity } from './jianying-export-draft.ts';
import { jianyingZipLayout } from './jianying-export-zip.ts';
import type { JianyingZipFile } from './jianying-export-zip.ts';

const rootFiles = [
  'draft_content.json',
  'draft_info.json',
  'draft_meta_info.json',
  'draft_settings',
] as const;
const sidecars = ['字幕.srt', '分镜清单.csv', '导入说明.txt'] as const;

function timelineFiles(id: string) {
  return [
    'Timelines/project.json',
    `Timelines/${id}/draft_content.json`,
    `Timelines/${id}/draft_info.json`,
  ] as const;
}

export function checkJianyingNativeBudget(
  name: string,
  resources: readonly Pick<JianyingZipFile, 'path' | 'sizeBytes'>[],
  maxBytes: number,
) {
  const root = `${name}_剪映工程包`;
  const minimalEntries = [...rootFiles, ...timelineFiles('0'.repeat(36)), sidecars[0]].map(
    (path) => ({
      path,
      sizeBytes: 0,
    }),
  );
  const innerSize = jianyingZipLayout([...minimalEntries, ...resources], maxBytes).total;
  jianyingZipLayout(
    [
      { path: `${root}/${name}.jypack`, sizeBytes: innerSize },
      ...sidecars.map((path) => ({ path: `${root}/${path}`, sizeBytes: 0 })),
    ],
    maxBytes,
  );
}

function timestamp(ms: number) {
  const two = (value: number) => String(value).padStart(2, '0');
  return (
    [
      two(Math.floor(ms / 3_600_000)),
      two(Math.floor(ms / 60_000) % 60),
      two(Math.floor(ms / 1000) % 60),
    ].join(':') +
    ',' +
    String(ms % 1000).padStart(3, '0')
  );
}

function subtitles(draft: JianyingDraft) {
  const visible = new Set(
    draft.tracks
      .filter(({ kind, hidden }) => kind === 'subtitle' && !hidden)
      .map(({ index }) => index),
  );
  return draft.items
    .filter(
      ({ kind, text, hidden, track }) =>
        kind === 'subtitle' && text?.trim() && !hidden && visible.has(track),
    )
    .sort((left, right) => left.startSeconds - right.startSeconds)
    .map(({ startSeconds, durationSeconds, text }, index) => {
      const start = Math.round(startSeconds * 1000);
      const end = Math.max(start + 1, Math.round((startSeconds + durationSeconds) * 1000));
      const caption = text!
        .split(/\r?\n/u)
        .filter((line) => line.trim())
        .join('\n');
      return `${index + 1}\n${timestamp(start)} --> ${timestamp(end)}\n${caption}\n\n`;
    })
    .join('');
}

function csvRow(values: readonly (string | number)[]) {
  return values
    .map((value) => {
      const raw = String(value);
      const cell = typeof value === 'string' && /^\s*[=+@-]/u.test(raw) ? "'" + raw : raw;
      return '"' + cell.replaceAll('"', '""') + '"';
    })
    .join(',');
}

function shotList(draft: JianyingDraft, names: ReadonlyMap<string, string>) {
  const items =
    draft.shotList ??
    draft.items
      .filter(({ kind }) => kind !== 'subtitle')
      .sort((left, right) => left.startSeconds - right.startSeconds)
      .map((item, index) => ({
        ...item,
        shotNumber: index + 1,
        dialogue: '',
        description: '',
      }));
  const rows = items.map(
    ({ shotNumber, startSeconds, durationSeconds, kind, assetId, dialogue, description }) =>
      csvRow([
        shotNumber,
        startSeconds.toFixed(3),
        durationSeconds.toFixed(3),
        (startSeconds + durationSeconds).toFixed(3),
        kind === 'image' ? '图片' : kind === 'video' ? '视频' : '音频',
        assetId === undefined ? '' : (names.get(assetId) ?? ''),
        dialogue,
        description,
      ]),
  );
  return (
    '\uFEFF' +
    [
      csvRow(['镜号', '起始秒', '时长秒', '结束秒', '类型', '素材文件', '台词', '画面描述']),
      ...rows,
    ].join('\r\n') +
    '\r\n'
  );
}

function blob(path: string, value: string | Buffer): JianyingZipFile {
  const bytes = typeof value === 'string' ? Buffer.from(value) : value;
  return { path, sizeBytes: bytes.length, read: () => bytes };
}

export function jianyingNativeFiles(
  name: string,
  draft: JianyingDraft,
  identity: JianyingIdentity,
  resources: readonly JianyingZipFile[],
  names: ReadonlyMap<string, string>,
  { contentJson, metaJson }: { readonly contentJson: Buffer; readonly metaJson: Buffer },
  maxBytes: number,
) {
  // Jianying rebuilds the index from draft_content.id on import. Both platform
  // filenames must already be present under that exact timeline directory.
  const timeline = identity.id;
  const micros = identity.createdAt.getTime() * 1000;
  const seconds = Math.floor(micros / 1_000_000);
  const settings = `[General]\ndraft_create_time=${seconds}\ndraft_last_edit_time=${seconds}\nreal_edit_keys=0\nreal_edit_seconds=0\n`;
  const registry = JSON.stringify({
    id: identity.id,
    version: 0,
    create_time: micros,
    update_time: micros,
    main_timeline_id: timeline,
    config: {
      color_space: -1,
      hdr_vivid: false,
      mixed_track_mode_on: false,
      render_index_track_mode_on: false,
      use_float_render: false,
    },
    timelines: [
      {
        id: timeline,
        name: '时间线01',
        create_time: micros,
        update_time: micros,
        is_marked_delete: false,
      },
    ],
  });
  const [project, timelineContent, timelineInfo] = timelineFiles(timeline);
  // The web app saves the native file directly. Keep the supplementary files
  // available there and in the existing ZIP for clients that unpack it.
  const attachments = [blob(sidecars[0], subtitles(draft))];
  // An explicit empty list denotes a canvas edit with no storyboard metadata.
  const includeShots = draft.shotList?.length !== 0;
  if (includeShots) attachments.push(blob(sidecars[1], shotList(draft, names)));
  const inner = [
    blob(rootFiles[0], contentJson),
    blob(rootFiles[1], contentJson),
    blob(rootFiles[2], metaJson),
    blob(rootFiles[3], settings),
    blob(project, registry),
    blob(timelineContent, contentJson),
    blob(timelineInfo, contentJson),
    ...resources,
    ...attachments,
  ];
  const packageName = `${name}.jypack`;
  const root = `${name}_剪映工程包`;
  const files: JianyingZipFile[] = [
    {
      path: `${root}/${packageName}`,
      sizeBytes: jianyingZipLayout(inner, maxBytes).total,
      entries: inner,
    },
    ...attachments.map((file) => ({ ...file, path: `${root}/${file.path}` })),
    blob(
      `${root}/${sidecars[2]}`,
      `解压外部 ZIP 后，双击 ${packageName}，或在剪映专业版选择“导入草稿”。\n` +
        '导入完成后，在首页「本地草稿」打开新导入的工程。无需解压 .jypack 或单独导入素材。\n' +
        '草稿包含已选素材和时间线。字幕.srt 可单独导入' +
        (includeShots ? '，分镜清单.csv 可用于核对镜号与时长。\n' : '。\n'),
    ),
  ];
  return { filename: `${root}.zip`, files };
}
