import { isAppendSurfaceEvent } from '@deepseek-ai/dsh-session';
import { isPlainJsonRecord } from '@deepseek-ai/dsh-tools';
import type { SessionEvent } from '@deepseek-ai/dsh-session';
import { isUuidV4 } from '@mio/foundation/identifiers';
import { parseImageJobPresentationMeta } from './image-tools.ts';
import { parseVideoJobPresentationMeta } from './video-tools.ts';
import { parseAudioJobPresentationMeta } from './audio-tools.ts';
import { conversationImageAssetId } from './vision.ts';

/** Extract persisted image blocks and visible image/video/audio cards, including inherited events. */
export function historyImageReferences(events: readonly SessionEvent[], boundary = Infinity) {
  const result: { seq: number; assetIds: string[] }[] = [];
  for (const event of events) {
    if (event.seq > boundary) break;
    const content =
      event.type === 'user/message'
        ? event.data.content
        : event.type === 'assistant/message'
          ? event.data.message.content
          : event.type === 'tool/result' && !event.data.message.isError
            ? event.data.message.content
            : [];
    const assetIds = content.flatMap((block) => {
      if (block.type !== 'image') return [];
      const assetId = conversationImageAssetId(String(block.attachment.attachmentId));
      if (!assetId || !isUuidV4(assetId)) throw new Error('MIO_IMAGE_HISTORY_INVALID');
      return [assetId];
    });
    if (
      event.type === 'tool/result' &&
      !event.data.message.isError &&
      isAppendSurfaceEvent(event) &&
      isPlainJsonRecord(event.data.meta)
    ) {
      if (event.data.meta.kind === 'mio.image-job') {
        const card = parseImageJobPresentationMeta(event.data.meta);
        if (!card) throw new Error('MIO_MEDIA_HISTORY_INVALID');
        assetIds.push(...card.job.assetIds);
      } else if (event.data.meta.kind === 'mio.video-job') {
        const card = parseVideoJobPresentationMeta(event.data.meta);
        if (!card) throw new Error('MIO_MEDIA_HISTORY_INVALID');
        for (const output of card.job.outputs) {
          if (output.assetId !== null) assetIds.push(output.assetId);
        }
      } else if (event.data.meta.kind === 'mio.audio-job') {
        const card = parseAudioJobPresentationMeta(event.data.meta);
        if (!card) throw new Error('MIO_MEDIA_HISTORY_INVALID');
        assetIds.push(...card.job.assetIds);
      }
    }
    if (assetIds.length) result.push({ seq: event.seq, assetIds });
  }
  return result;
}
