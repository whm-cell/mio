import { HTTP_STATUS } from '@mio/foundation/http-status';
import { isUuidV4 } from '@mio/foundation/identifiers';
import { VoiceError } from '../../audio/voices/contracts.ts';
import { parseVoiceFilters, voiceCursor } from '../../audio/voices/service.ts';
import { createCustomProviderFetch } from '../../integrations/outbound/http.ts';
import { fetchMiniMaxVoices } from '../../integrations/outbound/audio.ts';
import { CUSTOM_MODEL_PREFIX, isValidModelRef } from '../../providers/model-ref.ts';
import type { ProviderService } from '../../providers/service.ts';
import type { CustomProviderStore } from '../storage/index.ts';
import { readCustomModelGroups } from './aggregate.ts';
import { customVoiceView, readCustomAudioSelection } from './audio.ts';

function selectedQuery(input: URLSearchParams) {
  const query = new URLSearchParams(input);
  const refs = query.getAll('modelRef');
  if (refs.length > 1 || (refs[0] !== undefined && !isValidModelRef(refs[0])))
    throw new VoiceError(HTTP_STATUS.BAD_REQUEST, 'QUERY_INVALID');
  query.delete('modelRef');
  return { query, modelRef: refs[0] };
}

export function createCustomVoiceFacade(onelink: ProviderService, custom: CustomProviderStore) {
  const stop = new AbortController();
  const active = new Set<Promise<unknown>>();
  let closing: Promise<void> | undefined;
  const admit = <T>(action: () => Promise<T>) => {
    if (stop.signal.aborted)
      throw new VoiceError(HTTP_STATUS.SERVICE_UNAVAILABLE, 'VOICE_UNAVAILABLE');
    const pending = action();
    active.add(pending);
    void pending.then(
      () => active.delete(pending),
      () => active.delete(pending),
    );
    return pending;
  };
  async function groups(owner: string) {
    const policy = await custom.policy();
    return policy.enabled ? readCustomModelGroups(custom, owner, policy.allowLoopback) : [];
  }
  async function owned(owner: string, id: string) {
    if (!isUuidV4(id)) throw new VoiceError(HTTP_STATUS.NOT_FOUND, 'VOICE_NOT_FOUND');
    try {
      return await custom.voices.owned(owner, id);
    } catch (error) {
      if (error instanceof VoiceError && error.status === 404 && error.code === 'VOICE_NOT_FOUND')
        return;
      throw error;
    }
  }
  async function get(owner: string, id: string, generationEnabled: boolean) {
    const row = await owned(owner, id);
    if (!row) return onelink.voices.get(owner, id, generationEnabled);
    const ready = (await groups(owner)).some(
      (group) => group.provider.id === row.provider_id && Boolean(group.voiceRoutes?.size),
    );
    return customVoiceView(row, ready, generationEnabled);
  }
  async function refreshCard(owner: string, modelRef: string) {
    const { account, template } = await readCustomAudioSelection(custom, owner, modelRef);
    const endpoint = account.endpoint;
    const apiKey = custom.openAccountSnapshot(owner, account);
    const voices = await fetchMiniMaxVoices(
      endpoint,
      apiKey,
      template.voicesPath,
      stop.signal,
      createCustomProviderFetch({ allowLoopback: endpoint.allowLoopback }),
    );
    await custom.voices.sync(
      owner,
      { id: account.providerConfigId, ...endpoint, credentialVersion: account.credentialVersion },
      voices,
    );
    return (
      await custom.voices.list(
        owner,
        { search: '', source: null, favorite: null, limit: 1, before: null },
        [account.providerConfigId],
      )
    ).total;
  }
  return {
    list(owner: string, input: URLSearchParams, generationEnabled = true) {
      return admit(async () => {
        const { query, modelRef } = selectedQuery(input);
        if (modelRef && !modelRef.startsWith(CUSTOM_MODEL_PREFIX)) {
          await onelink.snapshotAudio({ userId: owner }, modelRef, 'tts');
          return onelink.voices.list(owner, input, generationEnabled);
        }
        const filters = parseVoiceFilters(query);
        const selected = modelRef
          ? await readCustomAudioSelection(custom, owner, modelRef)
          : undefined;
        const providerIds = selected
          ? [selected.account.providerConfigId]
          : (await groups(owner))
              .filter((group) => Boolean(group.voiceRoutes?.size))
              .map((group) => group.provider.id);
        if (!modelRef && !providerIds.length)
          return onelink.voices.list(owner, filters, generationEnabled);
        const [local, rows] = await Promise.all([
          modelRef ? undefined : onelink.voices.list(owner, filters, generationEnabled),
          custom.voices.list(owner, filters, providerIds),
        ]);
        const items = [
          ...(local?.items ?? []),
          ...rows.items.map((row) => customVoiceView(row, true, generationEnabled)),
        ].sort((a, b) =>
          a.createdAt === b.createdAt
            ? a.voiceRef > b.voiceRef
              ? -1
              : a.voiceRef < b.voiceRef
                ? 1
                : 0
            : a.createdAt > b.createdAt
              ? -1
              : 1,
        );
        const page = items.slice(0, filters.limit);
        const last = page.at(-1);
        const total = (local?.total ?? 0) + rows.total;
        const hasCatalog = local?.catalog.current === true || rows.catalogTotal > 0;
        return {
          items: page,
          ...(local?.filterOptions ? { filterOptions: local.filterOptions } : {}),
          total,
          catalog: {
            status: hasCatalog ? ('connected' as const) : ('empty' as const),
            errorCode: null,
            succeededAt: local?.catalog.succeededAt ?? null,
            current: hasCatalog,
            stale: false,
          },
          nextCursor:
            last && (items.length > filters.limit || local?.nextCursor)
              ? voiceCursor(last.createdAt, last.voiceRef)
              : null,
        };
      });
    },
    preview: onelink.voices.preview,
    get(owner: string, id: string, generationEnabled = true) {
      return admit(() => get(owner, id, generationEnabled));
    },
    favorite(owner: string, id: string, favorite: boolean, generationEnabled = true) {
      return admit(async () => {
        if (typeof favorite !== 'boolean')
          throw new VoiceError(HTTP_STATUS.BAD_REQUEST, 'BODY_INVALID');
        const row = await owned(owner, id);
        if (!row) return onelink.voices.favorite(owner, id, favorite, generationEnabled);
        await custom.voices.favorite(owner, id, favorite);
        return get(owner, id, generationEnabled);
      });
    },
    delete(owner: string, id: string) {
      return admit(async () => {
        const row = await owned(owner, id);
        if (row) return custom.voices.deleteManual(owner, id);
        return onelink.voices.delete(owner, id);
      });
    },
    refresh(owner: string, modelRef?: string) {
      return admit(async () => {
        if (modelRef !== undefined && !isValidModelRef(modelRef))
          throw new VoiceError(HTTP_STATUS.BAD_REQUEST, 'BODY_INVALID');
        if (modelRef?.startsWith(CUSTOM_MODEL_PREFIX)) {
          const count = await refreshCard(owner, modelRef);
          return {
            status: count ? ('connected' as const) : ('empty' as const),
            source: 'upstream' as const,
            count,
          };
        }
        if (modelRef) {
          await onelink.snapshotAudio({ userId: owner }, modelRef, 'tts');
          return onelink.voices.refresh(owner);
        }
        const selected = (await groups(owner)).flatMap((group) => {
          const model = group.models.find((item) => group.voiceRoutes?.has(item.modelKey));
          return model ? [model.modelRef] : [];
        });
        const local = await onelink.voices.refresh(owner);
        if (!selected.length) return local;
        const results = await Promise.allSettled(selected.map((ref) => refreshCard(owner, ref)));
        let count = local.count;
        for (const result of results) {
          if (result.status === 'rejected') throw result.reason;
          count += result.value;
        }
        return {
          status: count ? ('connected' as const) : ('empty' as const),
          source: 'upstream' as const,
          count,
        };
      });
    },
    close() {
      if (!closing) {
        stop.abort();
        closing = Promise.allSettled([...active]).then(() => {});
      }
      return closing;
    },
  };
}
