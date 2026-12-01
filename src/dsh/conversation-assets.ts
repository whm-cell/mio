import type { Context } from '@deepseek-ai/cordis';
import type { Agent } from '@deepseek-ai/dsh-agent';
import { HarnessError } from '@deepseek-ai/dsh-llm';
import type { ContentBlock } from '@deepseek-ai/dsh-llm';
import { isAppendSurfaceEvent } from '@deepseek-ai/dsh-session';
import type { SessionEvent } from '@deepseek-ai/dsh-session';
import { isPlainJsonRecord } from '@deepseek-ai/dsh-tools';
import { HttpError } from '@mio/foundation/errors';
import { isUuidV4 } from '@mio/foundation/identifiers';
import type { ConversationRun } from '../conversations/contracts.ts';
import { parseAudioJobPresentationMeta } from './audio-tools.ts';
import { parseImageJobPresentationMeta } from './image-tools.ts';
import { parseVideoJobPresentationMeta } from './video-tools.ts';
import { conversationImageAssetId } from './vision.ts';

function addImages(ids: Set<string>, content: readonly ContentBlock[]): void {
  for (const block of content) {
    if (block.type !== 'image') continue;
    const id = conversationImageAssetId(String(block.attachment.attachmentId));
    if (id) ids.add(id);
  }
}

function addToolAssets(
  ids: Set<string>,
  meta: unknown,
  name?: string,
  args?: unknown,
  persisted = true,
): void {
  const image = parseImageJobPresentationMeta(meta);
  const checked =
    image?.tool === 'get_image_job' &&
    isPlainJsonRecord(meta) &&
    Array.isArray(meta.retainedAssetIds)
      ? (meta.retainedAssetIds as string[])
      : undefined;
  const outputs =
    checked === undefined
      ? (image ?? parseAudioJobPresentationMeta(meta))?.job.assetIds
      : persisted
        ? checked
        : [];
  for (const id of outputs ?? []) ids.add(id);
  const video = parseVideoJobPresentationMeta(meta);
  for (const output of video?.job.outputs ?? []) if (output.assetId) ids.add(output.assetId);
  if (!isPlainJsonRecord(args)) return;
  const inputs =
    name === 'inspect_image_asset'
      ? [args.assetId]
      : name === 'submit_image_job'
        ? [...(Array.isArray(args.imageAssetIds) ? args.imageAssetIds : []), args.maskAssetId]
        : [];
  for (const id of inputs) if (typeof id === 'string' && isUuidV4(id)) ids.add(id);
}

/** Full persisted history or an exact native fork prefix, including offloaded images. */
export function retainedConversationAssets(events: readonly SessionEvent[]): string[] {
  const ids = new Set<string>();
  const calls = new Map<string, SessionEvent<'tool/call'>['data']>();
  for (const event of events) {
    if (event.type === 'user/message' && event.data.source.kind === 'user')
      addImages(ids, event.data.content);
    if (
      event.type === 'tool/call' &&
      (event.data.name === 'inspect_image_asset' || event.data.name === 'submit_image_job')
    )
      calls.set(event.data.callId, event.data);
    if (event.type !== 'tool/result') continue;
    const call = calls.get(event.data.message.toolCallId);
    calls.delete(event.data.message.toolCallId);
    if (event.data.message.isError) continue;
    addImages(ids, event.data.message.content);
    if (isAppendSurfaceEvent(event))
      addToolAssets(
        ids,
        event.data.meta,
        call?.name,
        call ? JSON.parse(call.arguments) : undefined,
      );
  }
  return [...ids];
}

/** The native executor awaits this policy before appending a successful tool/result. */
export function protectConversationToolAssets(
  ctx: Context,
  agent: Agent,
  run: ConversationRun,
): void {
  const protection = run.assetProtection;
  if (!protection) return;
  ctx.on(
    'tools/post-execute',
    async (exec, result, next) => {
      const decision = await next();
      if (exec.agent !== agent || result.isError || decision.kind !== 'accept') return decision;
      const ids = new Set<string>();
      addImages(ids, decision.content ?? result.content);
      addToolAssets(ids, result.meta, exec.name, exec.arguments, false);
      if (ids.size) {
        try {
          await protection.strict([...ids]);
        } catch (error) {
          const code = error instanceof HttpError ? error.code : 'CONVERSATION_STORAGE_UNAVAILABLE';
          throw new HarnessError(code, code);
        }
      }
      return decision;
    },
    { prepend: true },
  );
}
