import { prepareOfficialPreview, officialVoiceReferences } from '../voices/official-preview.ts';
import { createOwnerWork } from '../../account-deletion/owner-work.ts';
import { sha256Utf8 } from '@mio/foundation/hash';
import { isDeepStrictEqual } from 'node:util';
import { isUuidV4 } from '@mio/foundation/identifiers';
import { createLogger } from '@mio/foundation/logging';
import { HTTP_STATUS } from '@mio/foundation/http-status';
import { AUDIO_TEXT_BYTES, AudioError, audioText, audioParameters } from '../contracts.ts';
import type {
  AudioAdmission,
  AudioCapabilities,
  AudioContext,
  AudioJobView,
  AudioOperation,
  AudioParameters,
  AudioSegment,
} from '../contracts.ts';
import { ProviderError } from '../../providers/contracts.ts';
import { VoiceError } from '../voices/contracts.ts';
import type { VoiceRow } from '../voices/contracts.ts';
import type { ProviderService } from '../../providers/service.ts';
import {
  checkAudioMarkers,
  checkSegmentedAudio,
  cloneMetadata,
  invalidAudioMarker,
  VOICE_PREVIEW_TEXT,
} from '../workbench.ts';
import { AssetError } from '../../assets/contracts.ts';
import type { AssetObjectStore } from '../../assets/contracts.ts';
import type { AudioBusinessHistory, AudioStore, AudioJobViewRow, TtsSource } from './store.ts';
import type { submitAudio, downloadAudio } from '../../integrations/onelink/audio.ts';
import { createAudioExecution } from './execution.ts';
import type { AudioAssets, AudioInspector, AudioExecutionProvider } from './execution.ts';
import {
  audioSampleFingerprint,
  freezeAudioSample,
  inspectCloneSample,
  sampleChanged,
  sampleAuthorizationRequired,
} from './sample.ts';

const log = createLogger('app', 'audio-jobs');

export interface AudioJobProvider extends AudioExecutionProvider {
  snapshotAudio(
    actor: { userId: string },
    modelRef: string,
    operation: AudioOperation,
  ): Promise<AudioAdmission>;
  resolveAudioVoice(
    owner: string,
    voiceRef: string,
    admission: AudioAdmission,
    use?: 'admitted-shot',
  ): Promise<Pick<VoiceRow, 'upstream_id' | 'name' | 'source' | 'official_voice_id'>>;
  listAudioModels: ProviderService['listAudioModels'];
  ttsModelCatalog: ProviderService['ttsModelCatalog'];
  voices: {
    list(owner: string, query: URLSearchParams): ReturnType<ProviderService['voices']['list']>;
    get(
      owner: string,
      id: string,
    ): Promise<
      Pick<
        Awaited<ReturnType<ProviderService['voices']['get']>>,
        'voiceRef' | 'name' | 'available' | 'generationAvailable'
      >
    >;
  };
}

export type FrozenAudioContext = Omit<AudioContext, 'sample'> & {
  sample?: NonNullable<AudioContext['sample']> & { fingerprint: string };
};
export interface BusinessAudioInput {
  readonly requestId: string;
  readonly modelRef: string;
  readonly voiceRef: string;
  readonly text: string;
  readonly parameters?: Partial<AudioParameters>;
}

export interface BusinessAudioJobView extends AudioJobView {
  readonly historyPublished: boolean;
}
type RequestRow = NonNullable<Awaited<ReturnType<AudioStore['request']>>>;
type CloneRequests = {
  readers: number;
  admission?: {
    hash: string;
    sampleFingerprint: string | undefined;
    pending: Promise<{ created: boolean; job: AudioJobView }>;
  };
};

function closed(value: unknown, keys: readonly string[]): Record<string, unknown> {
  if (
    !value ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    Object.keys(value).some((key) => !keys.includes(key))
  )
    throw new AudioError(400, 'BODY_INVALID');
  return value as Record<string, unknown>;
}
function uuid(value: unknown): string {
  if (typeof value !== 'string' || !isUuidV4(value)) throw new AudioError(400, 'AUDIO_ID_INVALID');
  return value;
}
// A creation turn persists these fields in JSONB before capability and range checks.
function storableString(value: unknown): value is string {
  return typeof value === 'string' && value.isWellFormed() && !value.includes('\0');
}
function parameterInput(value: unknown, source?: TtsSource): Record<string, unknown> {
  if (value === undefined) return {};
  const fields = ['speed', 'volume', 'pitch', 'format'];
  if (source === 'workbench' || source === 'canvas') fields.push('emotion');
  if (source === 'workbench') fields.push('voiceModify');
  const params = closed(value, fields);
  if (source === 'workbench') {
    for (const [key, setting] of Object.entries(params)) {
      if (key === 'format' && !storableString(setting))
        throw new AudioError(400, 'AUDIO_FORMAT_INVALID');
      const values =
        key === 'voiceModify' && setting && typeof setting === 'object' && !Array.isArray(setting)
          ? Object.values(setting)
          : [setting];
      if (values.some((item) => typeof item !== 'number' && !storableString(item)))
        throw new AudioError(400, 'AUDIO_PARAMETERS_INVALID');
    }
  }
  return params;
}
export function decodeAudioCreate(value: unknown, source: TtsSource) {
  const fields = ['requestId', 'modelRef', 'voiceRef', 'text', 'mode', 'parameters'];
  if (source === 'workbench' || source === 'canvas') fields.push('segments');
  const body = closed(value, fields);
  const requestId = uuid(body.requestId);
  const voiceRef = uuid(body.voiceRef);
  const modelRef = body.modelRef;
  if (!storableString(modelRef) || body.mode !== 'standard')
    throw new AudioError(400, 'BODY_INVALID');
  const params = parameterInput(body.parameters, source);
  let segments: AudioSegment[] | undefined;
  if (Object.hasOwn(body, 'segments')) {
    if (Object.hasOwn(body, 'text') || !Array.isArray(body.segments) || !body.segments.length)
      throw new AudioError(400, 'BODY_INVALID');
    if (Object.hasOwn(params, 'emotion')) throw new AudioError(400, 'AUDIO_PARAMETERS_INVALID');
    segments = body.segments.map((part) => {
      const { text, emotion } = closed(part, ['text', 'emotion']);
      if (emotion !== undefined && !storableString(emotion))
        throw new AudioError(400, 'AUDIO_PARAMETERS_INVALID');
      if (!storableString(text) || !text.trim()) throw new AudioError(400, 'AUDIO_TEXT_INVALID');
      return emotion === undefined ? { text } : { text, emotion };
    });
  }
  const text = audioText(segments ? segments.map((part) => part.text).join('') : body.text);
  if (source === 'workbench' && /\{[^{}]*\}/u.test(text)) throw invalidAudioMarker();
  const settings = params.voiceModify;
  const hashParams =
    segments && settings && typeof settings === 'object' && !Array.isArray(settings)
      ? { ...params, voiceModify: sorted(settings as Record<string, unknown>) }
      : params;
  return {
    requestId,
    modelRef,
    voiceRef,
    text,
    ...(segments && { segments }),
    params,
    hash: digest('tts', segments ? { ...body, segments } : body, hashParams),
  };
}

function sorted(input: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(
    Object.keys(input)
      .sort()
      .map((key) => [key, input[key]]),
  );
}
function digest(
  kind: AudioOperation,
  body: Record<string, unknown>,
  params?: Record<string, unknown>,
) {
  // Preserve the ordering used by A's digest for valid persisted requests.
  const input =
    params && body.parameters !== undefined ? { ...body, parameters: sorted(params) } : body;
  return sha256Utf8(JSON.stringify([kind, sorted(input)]));
}
function sameTts(
  row: RequestRow,
  modelRef: string,
  voiceRef: string,
  text: string,
  params: Record<string, unknown>,
): boolean {
  if (
    row.kind !== 'tts' ||
    row.input.segments !== undefined ||
    row.input.modelRef !== modelRef ||
    row.input.voiceRef !== voiceRef ||
    row.input.text !== text
  )
    return false;
  try {
    // Equivalent requests may omit parameters or spell out the original defaults.
    return isDeepStrictEqual(audioParameters(params, row.capabilities), row.input.parameters);
  } catch (error) {
    if (error instanceof AudioError) return false;
    throw error;
  }
}

function view(job: AudioJobViewRow): AudioJobView {
  const ready = job.status === 'ready' && job.record_id && job.inspection;
  return {
    jobId: job.id,
    kind: job.kind,
    status: job.status,
    errorCode: job.error_code,
    errorMessage: job.error_message,
    recordId: job.record_id,
    voiceRef: job.voice_ref ?? job.input.voiceRef ?? null,
    text: job.input.text,
    ...(job.input.segments && { segments: job.input.segments }),
    parameters: job.input.parameters ?? null,
    recoverable:
      job.status === 'materializing' && !!job.error_code && job.has_output && !job.lease_id,
    cancelRequested: job.cancel_requested,
    ...(job.kind === 'clone' ? { upstreamConfirmed: job.upstream_confirmed } : {}),
    assetIds: ready ? [job.output_asset_id] : [],
    outputs: ready
      ? [
          {
            index: 0,
            assetId: job.output_asset_id,
            durationMs: ready.durationMs,
            format: ready.format,
          },
        ]
      : [],
  };
}

/** Reading a provider receipt is also available when the audio executor is disabled. */
export async function readWorkbenchJobs(
  store: AudioStore,
  owner: string,
  requestIds: readonly string[] | 'active',
) {
  const rows = await store.workbenchJobs(owner, requestIds);
  return rows.map((row) => {
    const { modelRef, voiceRef, text, segments, mode, parameters, creationTurnId } = row.input;
    const { jobId, status, errorCode, errorMessage, recoverable } = view(row);
    return {
      requestId: row.request_id,
      turnId: creationTurnId!,
      jobId,
      status,
      errorCode,
      errorMessage,
      recoverable,
      input: { modelRef, voiceRef, text, ...(segments && { segments }), mode, parameters },
    };
  });
}

/** Tracks HTTP admissions and drains claimed jobs before closing the media client. */
export function createAudioJobService(
  store: AudioStore,
  providers: AudioJobProvider,
  objects: AssetObjectStore,
  media: AudioInspector,
  assets: AudioAssets,
  dependencies: {
    submit?: typeof submitAudio;
    download?: typeof downloadAudio;
    pollMs?: number;
  } = {},
) {
  const stop = new AbortController();
  const active = new Set<Promise<void>>();
  const admissions = new Set<Promise<unknown>>();
  const cloneRequests = new Map<string, CloneRequests>();
  let polling: Promise<void> | undefined;
  let closing: Promise<void> | undefined;
  const ownerWork = createOwnerWork((owner) => store.accountClosed(owner));
  async function freezeSample(ownerId: string, assetId: string, capabilities: AudioCapabilities) {
    try {
      return await freezeAudioSample(assets, objects, ownerId, assetId, capabilities);
    } catch (error) {
      if (error instanceof AudioError && error.code === 'AUDIO_SAMPLE_CHANGED') {
        // A claim can win during HEAD after the original metadata was read.
        await assets.owned(assetId, ownerId).catch((cause: unknown) => {
          if (cause instanceof AssetError && cause.code === 'ASSET_NOT_FOUND')
            throw new AudioError(HTTP_STATUS.NOT_FOUND, 'ASSET_NOT_FOUND');
        });
      }
      throw error;
    }
  }
  const execute = (job: Parameters<ReturnType<typeof createAudioExecution>>[0]) =>
    ownerWork.run(job.owner_id, (signal) =>
      createAudioExecution(
        store,
        providers,
        objects,
        media,
        assets,
        AbortSignal.any([stop.signal, signal]),
        dependencies.submit,
        dependencies.download,
      )(job),
    );
  const assertOpen = () => {
    if (stop.signal.aborted) throw new AudioError(503, 'AUDIO_UNAVAILABLE');
  };
  const track = <T>(action: () => Promise<T>): Promise<T> => {
    assertOpen();
    const task = action().finally(() => admissions.delete(task));
    admissions.add(task);
    return task;
  };
  const poll = () => {
    if (polling || stop.signal.aborted || active.size >= 2) return polling;
    polling = (async () => {
      try {
        while (!stop.signal.aborted && active.size < 2) {
          const job = await store.claim();
          if (!job) break;
          const task = execute(job)
            .catch(() => {
              log.warn('AUDIO_JOB_EXECUTION_PENDING', { jobId: job.id });
            })
            .finally(() => {
              active.delete(task);
              if (!stop.signal.aborted) void poll();
            });
          active.add(task);
        }
      } catch {
        log.error('AUDIO_JOB_CLAIM_FAILED');
      }
    })().finally(() => {
      polling = undefined;
    });
    return polling;
  };
  const timer = setInterval(() => void poll(), dependencies.pollMs ?? 1000);
  timer.unref();
  void poll();

  async function createTts(
    actor: { userId: string },
    input: Omit<BusinessAudioInput, 'parameters'> & {
      creationTurnId?: string;
      segments?: readonly AudioSegment[];
    },
    params: Record<string, unknown>,
    hash: string,
    history?: AudioBusinessHistory,
    source?: TtsSource,
  ) {
    const { requestId, modelRef, voiceRef, text, segments } = input;
    if (segments && source !== 'workbench' && source !== 'canvas')
      throw new AudioError(400, 'BODY_INVALID');
    const replay = (row: RequestRow) => {
      if (
        (input.creationTurnId !== undefined && input.creationTurnId !== row.input.creationTurnId) ||
        !isDeepStrictEqual(row.input.history, history) ||
        (row.input.source !== undefined && row.input.source !== source) ||
        (row.digest !== hash && (segments || !sameTts(row, modelRef, voiceRef, text, params)))
      )
        throw new AudioError(409, 'REQUEST_CONFLICT');
      return { created: false, row };
    };
    const prior = await store.request(actor.userId, requestId);
    if (prior) return replay(prior);

    let admission;
    let parameters;
    let voice;
    try {
      admission = await providers.snapshotAudio(actor, modelRef, 'tts');
      audioText(
        text,
        admission.capabilities.textMaxCodePoints,
        admission.capabilities.textMaxBytes,
      );
      parameters = audioParameters(params, admission.capabilities);
      if (segments) {
        if (parameters.format !== 'mp3') throw new AudioError(400, 'AUDIO_FORMAT_INVALID');
        checkSegmentedAudio(text, segments, admission.capabilities);
      } else if (source === 'workbench' || source === 'canvas')
        checkAudioMarkers(text, admission.capabilities);
      voice =
        source === undefined && history !== undefined
          ? await providers.resolveAudioVoice(actor.userId, voiceRef, admission, 'admitted-shot')
          : await providers.resolveAudioVoice(actor.userId, voiceRef, admission);
    } catch (error) {
      if (
        error instanceof AudioError ||
        error instanceof ProviderError ||
        error instanceof VoiceError
      ) {
        const concurrent = await store.request(actor.userId, requestId);
        if (concurrent) return replay(concurrent);
      }
      throw error;
    }
    assertOpen();
    const result = await store.create(
      actor.userId,
      requestId,
      hash,
      'tts',
      {
        modelRef: admission.modelRef,
        voiceRef,
        upstreamVoiceId: voice.upstream_id!,
        voiceName: voice.name,
        voiceSource: voice.source,
        text,
        ...(segments && { segments }),
        mode: 'standard',
        parameters,
        ...(input.creationTurnId === undefined ? {} : { creationTurnId: input.creationTurnId }),
        ...(history === undefined ? {} : { history }),
        ...(source === undefined ? {} : { source }),
      },
      admission,
    );
    if (!result.created) return replay(result.job);
    void poll();
    return { created: true, row: result.job };
  }

  async function submitTts(
    actor: { userId: string },
    input: ReturnType<typeof decodeAudioCreate> & { creationTurnId?: string },
    source: TtsSource,
    history?: AudioBusinessHistory,
  ) {
    const result = await createTts(actor, input, input.params, input.hash, history, source);
    return { created: result.created, job: view(result.row) };
  }

  async function businessView(
    ownerId: string,
    row: AudioJobViewRow,
  ): Promise<BusinessAudioJobView> {
    return {
      ...view(row),
      historyPublished:
        row.status === 'ready' && (await store.businessHistoryPublished(ownerId, row.id)),
    };
  }

  async function clone(
    actor: { userId: string },
    value: unknown,
    source: 'workbench' | 'tool',
    expectedSampleFingerprint?: string,
  ) {
    const common = ['requestId', 'modelRef', 'sampleAssetId', 'name', 'sampleAuthorization'];
    const body = closed(
      value,
      source === 'workbench'
        ? [...common, 'previewTextVersion', 'scriptId', 'scriptVersion', 'tags', 'notes']
        : [...common, 'auditionText'],
    );
    const requestId = uuid(body.requestId);
    const sampleAssetId = uuid(body.sampleAssetId);
    const modelRef = body.modelRef;
    if (body.sampleAuthorization !== true)
      throw sampleAuthorizationRequired(body.sampleAuthorization);
    if (typeof modelRef !== 'string') throw new AudioError(HTTP_STATUS.BAD_REQUEST, 'BODY_INVALID');
    const name = audioText(body.name, 100, 1000, '音色名称');
    const metadata = source === 'workbench' ? cloneMetadata(body) : undefined;
    const text =
      metadata === undefined
        ? audioText(body.auditionText, 1000, AUDIO_TEXT_BYTES, '试听文本')
        : VOICE_PREVIEW_TEXT;
    const hash = digest('clone', metadata === undefined ? body : { ...body, ...metadata });
    const reply = async (row: RequestRow, created = false) => {
      if (row.digest !== hash) throw new AudioError(HTTP_STATUS.CONFLICT, 'REQUEST_CONFLICT');
      if (row.status === 'queued')
        await store.assetOutbox
          .admit(row.id, (id, event) => assets.applyAudioAssetEvent(id, event))
          .catch((error: unknown) => {
            if (error instanceof AudioError && error.code === 'ASSET_NOT_FOUND') throw error;
            throw new AudioError(HTTP_STATUS.SERVICE_UNAVAILABLE, 'AUDIO_STORAGE_UNAVAILABLE');
          });
      void poll();
      return { created, job: view(row) };
    };
    const replay = async () => {
      const prior = await store.request(actor.userId, requestId);
      return prior ? reply(prior) : undefined;
    };
    const admit = async () => {
      let admission;
      let sample;
      try {
        if (await store.atCapacity(actor.userId))
          throw new AudioError(HTTP_STATUS.TOO_MANY_REQUESTS, 'AUDIO_CONCURRENCY_LIMIT');
        admission = await providers.snapshotAudio(actor, modelRef, 'clone');
        const capabilities = admission.capabilities;
        audioText(
          text,
          Math.min(1000, capabilities.textMaxCodePoints),
          capabilities.textMaxBytes,
          '试听文本',
        );
        sample = await freezeSample(actor.userId, sampleAssetId, capabilities);
        if (
          expectedSampleFingerprint !== undefined &&
          expectedSampleFingerprint !== audioSampleFingerprint(sample)
        )
          throw sampleChanged();
        if (metadata)
          sample.sha256 = await inspectCloneSample(
            requestId,
            sampleAssetId,
            sample,
            capabilities,
            media,
            AbortSignal.any([stop.signal, AbortSignal.timeout(30_000)]),
          );
      } catch (error) {
        if (error instanceof AudioError || error instanceof ProviderError) {
          const concurrent = await replay();
          if (concurrent) return concurrent;
        }
        throw error;
      }
      assertOpen();
      const result = await store.create(
        actor.userId,
        requestId,
        hash,
        'clone',
        {
          modelRef: admission.modelRef,
          text,
          name,
          sampleAssetId,
          sampleAuthorization: true,
          sample,
          ...(metadata === undefined ? {} : { cloneMetadata: metadata }),
        },
        admission,
      );
      return reply(result.job, result.created);
    };
    const key = `${actor.userId}:${requestId}`;
    const requests: CloneRequests = cloneRequests.get(key) ?? { readers: 0 };
    cloneRequests.set(key, requests);
    // Keep this reference through the receipt read in case an overlapping admission already settles.
    requests.readers++;
    try {
      const prior = await store.request(actor.userId, requestId);
      if (prior) return reply(prior);
      const active = requests.admission;
      if (active) {
        if (active.hash !== hash) throw new AudioError(HTTP_STATUS.CONFLICT, 'REQUEST_CONFLICT');
        // A tool caller with different sample authorization needs its own fingerprint check.
        if (active.sampleFingerprint !== expectedSampleFingerprint) return admit();
        return { ...(await active.pending), created: false };
      }
      const pending = admit().finally(() => cloneRequests.delete(key));
      requests.admission = { hash, sampleFingerprint: expectedSampleFingerprint, pending };
      return pending;
    } finally {
      requests.readers--;
      if (requests.readers === 0 && !requests.admission) cloneRequests.delete(key);
    }
  }

  return {
    drainAccount: (owner: string) => ownerWork.drain(owner),
    preparePreview: (mp3: Buffer) => track(() => prepareOfficialPreview(objects, media, mp3)),
    voiceReferenceAssets: (owner: string, refs: readonly string[], mode?: 'plan' | 'read') =>
      track(() =>
        mode
          ? store.voiceReferenceAssets(owner, refs, mode)
          : officialVoiceReferences(store, assets, objects, owner, refs, stop.signal),
      ),
    listModels(actor: { userId: string }, operation: AudioOperation) {
      return track(() => providers.listAudioModels(actor, operation));
    },
    ttsModelCatalog(actor: { userId: string }) {
      return track(() => providers.ttsModelCatalog(actor));
    },
    listVoices(actor: { userId: string }, query: URLSearchParams) {
      return track(async () => {
        const page = await providers.voices.list(actor.userId, query);
        // Clone diagnostics belong to the owner UI, outside the model tool contract.
        for (const item of page.items) delete item.errorMessage;
        return page;
      });
    },
    resolveVoice(actor: { userId: string }, voiceRef: string) {
      return track(async () => {
        const voice = await providers.voices.get(actor.userId, uuid(voiceRef));
        if (!voice.available || !voice.generationAvailable)
          throw new AudioError(409, 'VOICE_UNAVAILABLE');
        return { voiceRef: voice.voiceRef, name: voice.name };
      });
    },
    /** Check distinct business bindings without admitting jobs or exposing a provider snapshot. */
    findIncompatibleVoice(
      actor: { userId: string },
      modelRef: string,
      voiceRefs: Iterable<string>,
    ) {
      return track(async () => {
        const admission = await providers.snapshotAudio(actor, modelRef, 'tts');
        const refs = [...voiceRefs];
        for (const voiceRef of refs) {
          try {
            await providers.resolveAudioVoice(actor.userId, voiceRef, admission);
          } catch (error) {
            if (
              !(error instanceof VoiceError) ||
              error.status !== HTTP_STATUS.NOT_FOUND ||
              error.code !== 'VOICE_NOT_FOUND'
            )
              throw error;
            // The model-scoped lookup also hides foreign or deleted voices. Keep their 404.
            await providers.voices.get(actor.userId, voiceRef);
            return voiceRef;
          }
        }
        return admission.providerKind !== 'custom' && admission.modelKey
          ? store.firstUnavailableOfficial(actor.userId, refs, admission.modelKey)
          : null;
      });
    },
    create(
      actor: { userId: string },
      value: unknown,
      origin?: { source: 'workbench' } | { source: 'canvas'; history?: AudioBusinessHistory },
    ) {
      const source = origin?.source ?? 'tool';
      return track(async () =>
        submitTts(
          actor,
          decodeAudioCreate(value, source),
          source,
          origin?.source === 'canvas' ? origin.history : undefined,
        ),
      );
    },
    createJob(
      actor: { userId: string },
      input: ReturnType<typeof decodeAudioCreate> & { creationTurnId: string },
      source: 'workbench',
    ) {
      return track(() => submitTts(actor, input, source));
    },
    workbenchJobs(owner: string, requestIds: readonly string[] | 'active') {
      return track(() => readWorkbenchJobs(store, owner, requestIds));
    },
    /** Only application callers can attach context to the original audio history entry. */
    createBusinessAudio(
      actor: { userId: string },
      input: BusinessAudioInput,
      history: AudioBusinessHistory,
    ) {
      return track(async () => {
        const params = input.parameters ?? {};
        const hash = sha256Utf8(
          JSON.stringify([
            'tts',
            input.modelRef,
            input.voiceRef,
            input.text,
            sorted(params),
            history,
          ]),
        );
        const { row } = await createTts(actor, input, params, hash, history);
        return businessView(actor.userId, row);
      });
    },
    findBusinessAudio(actor: { userId: string }, requestId: string) {
      return track(async () => {
        const row = await store.request(actor.userId, requestId);
        return row?.input.history === undefined ? null : businessView(actor.userId, row);
      });
    },
    getBusinessAudio(actor: { userId: string }, id: string) {
      return track(async () => {
        const row = await store.owned(actor.userId, id);
        if (row.input.history === undefined) throw new AudioError(404, 'AUDIO_JOB_NOT_FOUND');
        return businessView(actor.userId, row);
      });
    },
    clone(actor: { userId: string }, value: unknown) {
      return track(() => clone(actor, value, 'workbench'));
    },
    cloneFromTool(actor: { userId: string }, value: unknown, expectedSampleFingerprint?: string) {
      return track(() => clone(actor, value, 'tool', expectedSampleFingerprint));
    },
    get(actor: { userId: string }, id: string) {
      return track(async () => view(await store.owned(actor.userId, uuid(id))));
    },
    recover(actor: { userId: string }, id: string) {
      return track(async () => {
        const job = await store.recover(actor.userId, uuid(id));
        void poll();
        return view(job);
      });
    },
    cancel(actor: { userId: string }, id: string) {
      return track(async () => view(await store.cancel(actor.userId, uuid(id))));
    },
    records(actor: { userId: string }, query: URLSearchParams) {
      return track(async () => {
        const before = query.get('before');
        const rawLimit = query.get('limit') ?? '20';
        const limit = Number(rawLimit);
        if (
          [...query.keys()].some((key) => !['before', 'limit'].includes(key)) ||
          new Set(query.keys()).size !== query.size ||
          (before !== null && !isUuidV4(before)) ||
          !/^\d{1,3}$/.test(rawLimit) ||
          limit < 1 ||
          limit > 100
        )
          throw new AudioError(400, 'QUERY_INVALID');
        const rows = await store.records(actor.userId, before, limit);
        return {
          items: rows.slice(0, limit),
          nextCursor: rows.length > limit ? rows[limit - 1]!.recordId : null,
        };
      });
    },
    record(actor: { userId: string }, id: string) {
      return track(() => store.record(actor.userId, uuid(id)));
    },
    freezeContext(actor: { userId: string }, value: unknown): Promise<FrozenAudioContext> {
      return track(async () => {
        const raw = closed(value ?? {}, ['modelRef', 'voiceRef', 'parameters', 'sample']);
        const result: FrozenAudioContext = {};
        if (raw.modelRef === undefined) {
          if (
            raw.voiceRef !== undefined ||
            raw.parameters !== undefined ||
            raw.sample !== undefined
          )
            throw new AudioError(400, 'AUDIO_MODEL_REQUIRED');
          return result;
        }
        if (typeof raw.modelRef !== 'string') throw new AudioError(400, 'BODY_INVALID');
        const admission = await providers.snapshotAudio(
          actor,
          raw.modelRef,
          raw.sample ? 'clone' : 'tts',
        );
        result.modelRef = admission.modelRef;
        if (raw.parameters !== undefined)
          result.parameters = audioParameters(
            parameterInput(raw.parameters),
            admission.capabilities,
          );
        if (raw.voiceRef !== undefined) {
          const voiceRef = uuid(raw.voiceRef);
          if (!raw.sample) await providers.resolveAudioVoice(actor.userId, voiceRef, admission);
          else await providers.voices.get(actor.userId, voiceRef);
          result.voiceRef = voiceRef;
        }
        if (raw.sample !== undefined) {
          const sample = closed(raw.sample, ['assetId', 'authorized', 'name', 'auditionText']);
          if (sample.authorized !== true) throw sampleAuthorizationRequired(sample.authorized);
          const assetId = uuid(sample.assetId);
          const frozen = await freezeSample(actor.userId, assetId, admission.capabilities);
          result.sample = {
            assetId,
            authorized: true,
            name: audioText(sample.name, 100, 1000, '音色名称'),
            auditionText: audioText(sample.auditionText, 1000, AUDIO_TEXT_BYTES, '试听文本'),
            fingerprint: audioSampleFingerprint(frozen),
          };
        }
        return result;
      });
    },
    close() {
      if (!closing) {
        clearInterval(timer);
        stop.abort();
        closing = (async () => {
          await Promise.allSettled([...admissions]);
          await polling;
          await Promise.allSettled([...active]);
          await media.close();
        })();
      }
      return closing;
    },
  };
}
export type AudioJobService = ReturnType<typeof createAudioJobService>;
