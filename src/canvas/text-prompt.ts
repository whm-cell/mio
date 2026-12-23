import { sha256Utf8 } from '@mio/foundation/hash';
import { HTTP_STATUS } from '@mio/foundation/http-status';
import { estimateTokens, remainingPromptTokens } from '../prompts/budget.ts';
import type { PromptInput } from '../prompts/contracts.ts';
import { formatDataBlock, UNTRUSTED_MATERIAL_DECLARATION } from '../prompts/envelope.ts';
import type { PromptRuntime } from '../prompts/runner.ts';
import { snapshotMaxTokens } from '../providers/contracts.ts';
import type { ChatRuntimeSnapshot } from '../providers/contracts.ts';
import type { ProviderService } from '../providers/service.ts';
import { CanvasError, invalidBody } from './contracts.ts';
import type { ExecutionInput, FrozenSource, PreparedExecution } from './execution-contracts.ts';

export interface CanvasTextPorts {
  readonly runtime: Pick<PromptRuntime, 'executeTextPrompt'>;
  readonly provider: Pick<ProviderService, 'selectChat' | 'resolveChat'>;
}

export const CANVAS_TEXT_OUTPUT_BUDGET = 32_768;

export type PreparedText = Extract<PreparedExecution, { operation: 'text.generate' }>;

export function textActor(userId: string) {
  return { userId, sessionId: 'canvas-text' };
}

/** Explicit nonsecret binding identity. Never serialize the runtime snapshot or API key. */
export function textBindingFingerprint(snapshot: ChatRuntimeSnapshot): string {
  return sha256Utf8(
    JSON.stringify([
      snapshot.providerConfigId,
      snapshot.modelRef,
      snapshot.modelId,
      snapshot.modelKey,
      snapshot.credentialVersion,
      snapshot.adaptationVersion,
      snapshot.capabilityVersion,
      snapshot.protocol,
      snapshot.submitPath,
      snapshot.contextWindow,
      snapshot.maxOutputTokens,
      snapshot.vendor,
      snapshot.cacheRetention,
      snapshot.streamIdleTimeoutMs,
      ...(snapshot.endpoint ? [snapshot.endpoint.baseUrl, snapshot.endpoint.authMode] : []),
    ]),
  );
}

export function textPrompt(prepared: PreparedText): PromptInput {
  const system = 'Produce the text for this canvas node.\n\n' + UNTRUSTED_MATERIAL_DECLARATION;
  if (prepared.prompt === null)
    return {
      system,
      sharedContext: formatDataBlock(
        'canvas-sources',
        prepared.sources.map((source) => source.text).join('\n\n'),
      ),
      prompt: 'Use the provided material to produce the text for this canvas node.',
    };
  const sharedContext = prepared.sources
    .map(({ nodeId, text }) => formatDataBlock(nodeId, text))
    .join('\n\n');
  return { system, prompt: prepared.prompt, ...(sharedContext ? { sharedContext } : {}) };
}

export function prepareText(
  input: Extract<ExecutionInput, { operation: 'text.generate' }>,
  sources: readonly FrozenSource[],
  snapshot: ChatRuntimeSnapshot,
): PreparedText {
  const prepared: PreparedText = {
    operation: 'text.generate',
    binding: {
      providerConfigId: snapshot.providerConfigId,
      modelRef: snapshot.modelRef,
      modelId: snapshot.modelId,
      modelKey: snapshot.modelKey,
      protocol: snapshot.protocol,
    },
    bindingFingerprint: textBindingFingerprint(snapshot),
    prompt: input.parameters.prompt?.trim() ? input.parameters.prompt : null,
    sources: sources.map(({ nodeId, text }) => {
      if (text === null) return invalidBody();
      return { nodeId, text };
    }),
  };
  if (prepared.prompt === null && !prepared.sources.some((source) => source.text.trim()))
    throw new CanvasError(HTTP_STATUS.BAD_REQUEST, 'BODY_INVALID', undefined, {
      publicMessage: '请输入文本提示词或连接包含内容的上游文本节点',
    });
  const { contextWindow } = snapshot;
  if (contextWindow !== undefined) {
    const body = textPrompt(prepared);
    const remaining = remainingPromptTokens(
      { contextWindow, maxOutputTokens: snapshotMaxTokens(snapshot) },
      { system: body.system },
      CANVAS_TEXT_OUTPUT_BUDGET,
      false,
    );
    const used = estimateTokens(body.prompt) + estimateTokens(body.sharedContext ?? '');
    if (used > remaining)
      throw new CanvasError(HTTP_STATUS.BAD_REQUEST, 'CANVAS_TEXT_BUDGET_EXCEEDED', undefined, {
        publicMessage: `输入内容（含上游文本）预计约 ${used} tokens，超出当前模型剩余上下文上限（约 ${remaining} tokens），请精简后重试`,
      });
  }
  return prepared;
}
