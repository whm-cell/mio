import type { SubtitleStyle, TimelineItem, TimelineTrack } from '@mio/compute-contracts';

const collections = [
  'ai_text_effects',
  'ai_translates',
  'audio_balances',
  'audio_effects',
  'audio_fades',
  'audio_pannings',
  'audio_pitch_shifts',
  'audio_track_indexes',
  'beats',
  'canvases',
  'chromas',
  'color_curves',
  'common_mask',
  'digital_human_model_dressing',
  'digital_humans',
  'drafts',
  'effects',
  'flowers',
  'green_screens',
  'handwrites',
  'hsl',
  'hsl_curves',
  'images',
  'log_color_wheels',
  'loudnesses',
  'manual_beautys',
  'manual_deformations',
  'material_animations',
  'material_colors',
  'multi_language_refs',
  'placeholder_infos',
  'placeholders',
  'plugin_effects',
  'primary_color_wheels',
  'realtime_denoises',
  'shapes',
  'smart_crops',
  'smart_relights',
  'sound_channel_mappings',
  'stickers',
  'tail_leaders',
  'text_templates',
  'time_marks',
  'transitions',
  'video_effects',
  'video_radius',
  'video_shadows',
  'video_strokes',
  'video_trackings',
  'vocal_beautifys',
  'vocal_separations',
] as const;

const platform = {
  app_id: 0,
  app_source: '',
  app_version: '',
  device_id: '',
  hard_disk_id: '',
  mac_address: '',
  os: '',
  os_version: '',
};

export const draftDefaults = {
  color_space: -1,
  config: { maintrack_adsorb: false, video_mute: false, material_save_mode: 0 },
  cover: null,
  draft_type: 'video',
  extra_info: null,
  free_render_index_mode_on: false,
  function_assistant_info: null,
  group_container: null,
  is_drop_frame_timecode: false,
  keyframe_graph_list: [],
  keyframes: {
    adjusts: [],
    audios: [],
    effects: [],
    filters: [],
    handwrites: [],
    stickers: [],
    texts: [],
    videos: [],
  },
  last_modified_platform: platform,
  lyrics_effects: [],
  mixed_track_mode_on: false,
  mutable_config: null,
  path: '',
  platform,
  relationships: [],
  render_index_track_mode_on: true,
  retouch_cover: null,
  smart_ads_info: { draft_url: '', page_from: '', routine: '' },
  source: 'default',
  static_cover_image_path: '',
  time_marks: null,
  uneven_animation_template_info: {
    composition: '',
    content: '',
    order: '',
    sub_template_info_list: [],
  },
};

export function draftMaterials() {
  return {
    ...Object.fromEntries(collections.map((key) => [key, []])),
    videos: [] as Record<string, unknown>[],
    audios: [] as Record<string, unknown>[],
    texts: [] as ReturnType<typeof draftSubtitle>['material'][],
    speeds: [] as { id: string; type: 'speed'; mode: 0; speed: number; curve_speed: null }[],
  };
}

type Size = { width: number; height: number };

function clipSettings(x: number, y: number, scaleX = 1, scaleY = 1, rotation = 0) {
  return {
    alpha: 1,
    flip: { horizontal: false, vertical: false },
    rotation,
    scale: { x: scaleX, y: scaleY },
    transform: { x, y },
  };
}

export function draftVisualClip(transform: TimelineItem['transform'], source: Size, canvas: Size) {
  if (!transform) return clipSettings(0, 0);
  const { width, height } = source;
  const contain = Math.min(canvas.width / width, canvas.height / height);
  let scaleX = transform.scale;
  let scaleY = transform.scale;
  if (transform.fit === 'cover') {
    const scale = Math.max(canvas.width / width, canvas.height / height) / contain;
    scaleX *= scale;
    scaleY *= scale;
  } else if (transform.fit === 'manual') {
    scaleX = transform.width! / (width * contain);
    scaleY = transform.height! / (height * contain);
  }
  return clipSettings(
    (2 * transform.x) / canvas.width,
    (-2 * transform.y) / canvas.height,
    scaleX,
    scaleY,
    transform.rotation,
  );
}

function solid(hex: string) {
  const channel = (start: number) => Number.parseInt(hex.slice(start, start + 2), 16) / 255;
  return { alpha: hex.length === 9 ? channel(7) : 1, color: [channel(1), channel(3), channel(5)] };
}

const subtitleAlignments = { left: 0, center: 1, right: 2 } as const;

export function draftSubtitle(
  id: string,
  text: string,
  style: SubtitleStyle | undefined,
  canvas: Size,
) {
  const fill = style?.color ?? '#FFFFFF';
  const background = style?.background;
  const outlineColor = style?.outlineColor ?? '#000000';
  const outline = style?.outline ?? 0;
  const size = ((style?.fontSize ?? 52) * canvas.height) / 1080;
  // Draft text size uses half the display pixel size. Clip position is measured from the center.
  const position = 1 - (2 * (style?.margin ?? 36)) / 1080 - size / canvas.height;
  const alignment = style?.alignment ?? 'bottom';
  const presetY = alignment === 'middle' ? 0 : alignment === 'top' ? position : -position;
  const x = (2 * (style?.positionX ?? 50)) / 100 - 1;
  const y = style?.positionY === undefined ? presetY : 1 - (2 * style.positionY) / 100;
  const textStyle = {
    fill: { alpha: 1, content: { render_type: 'solid', solid: solid(fill) } },
    range: [0, text.length],
    size: size / 2,
    strokes: outline ? [{ content: { solid: solid(outlineColor) }, width: outline / 1080 }] : [],
  };
  return {
    material: {
      id,
      type: 'text',
      content: JSON.stringify({ text, styles: [textStyle] }),
      base_content: text,
      alignment: subtitleAlignments[style?.textAlign ?? 'center'],
      font_size: size / 2,
      text_size: size,
      font_name: style?.font === 'serif' ? 'Noto Serif CJK SC' : '',
      text_color: fill.slice(0, 7),
      text_alpha: solid(fill).alpha,
      border_color: outline ? outlineColor.slice(0, 7) : '',
      border_alpha: solid(outlineColor).alpha,
      border_width: outline / 1080,
      background_color: background?.slice(0, 7) ?? '',
      background_alpha: background ? solid(background).alpha : 0,
      background_style: background ? 1 : 0,
      check_flag: 7 | (outline ? 8 : 0) | (background ? 16 : 0),
      global_alpha: 1,
      is_rich_text: true,
      line_feed: 1,
      line_max_width: 0.82,
    },
    clip: clipSettings(x, y),
  };
}

type Timerange = { start: number; duration: number };

export function draftSegment(input: {
  id: string;
  materialId: string;
  clip: ReturnType<typeof clipSettings> | null;
  refs: string[];
  source: Timerange;
  target: Timerange;
  speed: number;
  item: Omit<TimelineItem, 'inputIndex'>;
  track: TimelineTrack;
  trackIndex: number;
}) {
  const { id, materialId, clip, refs, source, target, speed, item, track, trackIndex } = input;
  const visible = !track.hidden && !item.hidden;
  const gain = Math.min(2, (track.volume ?? 1) * (item.volume ?? 1));
  return {
    id,
    material_id: materialId,
    extra_material_refs: refs,
    source_timerange: source,
    target_timerange: target,
    render_timerange: { start: 0, duration: 0 },
    speed,
    volume: !visible || item.muted ? 0 : gain,
    last_nonzero_volume: gain || 1,
    visible,
    clip,
    uniform_scale: { on: !clip || clip.scale.x === clip.scale.y, value: 1 },
    common_keyframes: [],
    keyframe_refs: [],
    is_tone_modify: false,
    reverse: false,
    source: 'segmentsourcenormal',
    render_index: track.kind === 'subtitle' ? 10000 + track.index : track.index,
    track_render_index: trackIndex,
    track_attribute: Number(track.kind === 'audio' && (track.hidden || track.volume === 0)),
  };
}
