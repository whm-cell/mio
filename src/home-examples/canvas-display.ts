import { isUuidV4 } from '@mio/foundation/identifiers';
import type { CanvasProps, CanvasRecord, NodeKind } from '../canvas/contracts.ts';
import { VIDEO_MODES } from '../generations/video/contracts.ts';
import { isValidModelRef } from '../providers/model-ref.ts';
import { HOME_EXAMPLE_OWNER_ID as system } from './contracts.ts';
import type { CanvasDisplayMeta, DisplayNames, NodeDisplay, Slot } from './contracts.ts';

export function previewTextFor(owner: string, slot: Slot) {
  return (value: string) =>
    (slot === 'canvas'
      ? value
          .replace(/<\/?[a-z!][^<>]*>/giu, '')
          .replace(/(?:custom:|onelink:model:)[^\s，。]+/giu, '…')
      : value
    )
      .replaceAll(system, '…')
      .replace(/[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}/gi, '…')
      .replaceAll(owner, '…');
}

function plain(value: unknown, redact: (value: string) => string) {
  if (typeof value !== 'string') return;
  const text = redact(value).trim();
  if (text && text !== '…') return text;
}

export function savedDisplay(props: CanvasProps, redact: (value: string) => string): NodeDisplay {
  const snapshot = props.promptSnapshot as CanvasProps | undefined;
  const prompt =
    plain(props.prompt, redact) ??
    plain(snapshot?.requestText, redact) ??
    plain(snapshot?.text, redact);
  const mode =
    props.nodeType === 'video'
      ? VIDEO_MODES.find((value) => value === props.generationMode)
      : undefined;
  return { ...(prompt && { prompt }), ...(mode && { params: { generationMode: mode } }) };
}

export interface DisplaySource {
  canvas_id: string;
  node_id: string;
  node_type: NodeKind;
  display: {
    prompt?: string;
    modelRef?: string;
    scene?: string;
    voiceRef?: string;
    voiceJob?: string;
    voiceName?: string;
    ratio?: string;
    resolution?: string;
    quality?: string;
    mode?: string;
    duration?: number;
    speed?: number;
    pitch?: number;
  };
}

export async function freezeDisplay(
  owner: string,
  canvases: readonly { id: string; document: { records: readonly CanvasRecord[] } }[],
  nodes: readonly DisplaySource[],
  names: DisplayNames,
) {
  const redact = previewTextFor(owner, 'canvas');
  const propsByCanvas = new Map(
    canvases.map(({ id, document }) => [id, new Map(document.records.map((r) => [r.id, r.props]))]),
  );
  const models = new Set<string>();
  const voices = new Set<string>();
  const jobs: string[] = [];
  const pending = nodes.map(({ canvas_id, node_id, node_type, display: d }) => {
    const props = propsByCanvas.get(canvas_id)!.get(node_id)!;
    const model = d.scene ? undefined : (d.modelRef ?? props.model);
    const modelRef = typeof model === 'string' && isValidModelRef(model) ? model : undefined;
    if (modelRef) models.add(modelRef);
    const entry = savedDisplay(props, redact);
    const prompt = plain(d.prompt, redact);
    if (prompt) entry.prompt = prompt;
    const params: NonNullable<NodeDisplay['params']> = {};
    let voiceRef;
    if (node_type === 'image' || node_type === 'video') {
      const ratio = plain(d.ratio, redact);
      const resolution = plain(d.resolution, redact);
      if (ratio) params.ratio = ratio;
      if (resolution) params.resolution = resolution;
      if (node_type === 'image') {
        if (d.quality && ['high', 'medium', 'low', 'auto'].includes(d.quality))
          params.quality = d.quality;
      } else {
        const mode = VIDEO_MODES.find((value) => value === d.mode) ?? entry.params?.generationMode;
        if (mode) params.generationMode = mode;
        if (typeof d.duration === 'number' && (d.duration === -1 || d.duration > 0))
          params.duration = d.duration;
      }
    }
    if (node_type === 'audio') {
      const voiceName = plain(d.voiceName, redact);
      if (voiceName) {
        params.voiceName = voiceName;
        if (d.voiceJob) jobs.push(d.voiceJob);
      } else if (d.voiceRef && isUuidV4(d.voiceRef)) {
        voiceRef = d.voiceRef;
        voices.add(voiceRef);
      }
      if (typeof d.speed === 'number' && d.speed > 0) params.speed = d.speed;
      if (typeof d.pitch === 'number' && Number.isInteger(d.pitch)) params.pitch = d.pitch;
    }
    return { canvas_id, node_id, entry, params, modelRef, voiceRef, voiceJob: d.voiceJob };
  });
  const [modelNames, voiceNames, hidden] = await Promise.all([
    models.size ? names.resolveModelNames?.(owner, [...models]) : undefined,
    voices.size ? names.resolveVoiceNames?.(owner, [...voices]) : undefined,
    jobs.length ? names.privateVoiceLabels?.(owner, jobs) : undefined,
  ]);
  const meta: CanvasDisplayMeta = {};
  for (const { canvas_id, node_id, entry, params, modelRef, voiceRef, voiceJob } of pending) {
    const modelName = plain(modelRef && modelNames?.get(modelRef), redact);
    const voiceName = plain(voiceRef && voiceNames?.get(voiceRef), redact);
    if (modelName) entry.modelName = modelName;
    if (voiceName) params.voiceName = voiceName;
    if (voiceJob && hidden?.has(voiceJob)) delete params.voiceName;
    if (Object.keys(params).length) entry.params = params;
    if (Object.keys(entry).length) (meta[canvas_id] ??= {})[node_id] = entry;
  }
  return meta;
}
