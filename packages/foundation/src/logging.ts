import { isUuidV4 } from './identifiers.ts';
import { utcISOString } from './time.ts';

export type LogLevel = 'info' | 'warn' | 'error';
export interface ModelValidationIssue {
  readonly path: readonly (string | number)[];
  readonly code: string;
  readonly message: string;
}

const validationMessages = new Map<string, string>([
  ['INVALID_JSON', 'Expected a complete JSON value.'],
  ['UNKNOWN_REF_CODE', 'Unknown reference code.'],
  ['REF_NAME_CONFLICT', 'Name does not match the reference.'],
  ['STRUCTURE_INVALID', 'Invalid script structure field.'],
  ['STRUCTURE_OBJECT_INVALID', 'Expected a script structure object.'],
  ['STRUCTURE_EPISODES_INVALID', 'Invalid episode list.'],
  ['STRUCTURE_FIELD_REQUIRED', 'Required script structure field is missing.'],
  ['STRUCTURE_FIELD_UNEXPECTED', 'Unexpected script structure field.'],
  ['STRUCTURE_EPISODE_NUMBER_INVALID', 'Episode number does not match its position.'],
  ['STRUCTURE_TITLE_INVALID', 'Invalid episode title.'],
  ['STRUCTURE_TEXT_INVALID', 'Invalid episode text.'],
  ['STRUCTURE_PLOT_POINTS_INVALID', 'Invalid episode plot points.'],
  ['STRUCTURE_CLIFFHANGER_INVALID', 'Invalid episode cliffhanger.'],
  ['STRUCTURE_SUBJECT_LIST_INVALID', 'Expected an array of subject names.'],
  ['STRUCTURE_SUBJECT_UNKNOWN', 'Subject name does not match the frozen blueprint kind.'],
  ['STRUCTURE_SUBJECT_DUPLICATE', 'Duplicate episode subject name.'],
  ['STRUCTURE_END_PART_INVALID', 'Invalid episode ending part.'],
  ['STORYBOARD_OUTPUT_INVALID', 'Invalid storyboard field.'],
  ['STORYBOARD_FIELD_REQUIRED', 'Required storyboard field is missing.'],
  ['STORYBOARD_FIELD_UNEXPECTED', 'Unexpected storyboard field.'],
  ['STORYBOARD_FIELD_TYPE_INVALID', 'Invalid storyboard field type.'],
  ['STORYBOARD_REQUIREMENTS_UNMET', 'Storyboard requirements were not met.'],
  ['STORYBOARD_REWORK_SUBJECT_REFERENCE_LOST', 'Required subject reference is missing.'],
  ['STORYBOARD_REWORK_FIELD_SCOPE_VIOLATION', 'Change falls outside the approved fields.'],
  ['SUBJECT_OUTPUT_INVALID', 'Invalid subject output.'],
  ['SUBJECT_ITEM_INVALID', 'Expected a subject object.'],
  ['SUBJECT_FIELD_REQUIRED', 'Required subject field is missing.'],
  ['SUBJECT_FIELD_UNEXPECTED', 'Unexpected subject field.'],
  ['SUBJECT_FIELD_INVALID', 'Invalid subject field value.'],
  ['SUBJECT_KIND_INVALID', 'Invalid subject kind.'],
  ['SUBJECT_NAME_INVALID', 'Invalid subject name.'],
  ['SUBJECT_IDENTITY_CHANGED', 'The subject identity changed.'],
  ['SUBJECT_DUPLICATE', 'Duplicate subject.'],
  ['SUBJECT_ATTRIBUTES_INVALID', 'Invalid subject attributes.'],
  ['SUBJECT_EPISODE_REF_INVALID', 'Invalid episode reference.'],
  ['SUBJECT_EPISODE_REF_DUPLICATE', 'Duplicate episode reference.'],
  ['SUBJECT_EPISODE_REFS_INVALID', 'Invalid episode references.'],
  ['SUBJECT_EVIDENCE_INVALID', 'Invalid subject quote.'],
  ['SUBJECT_EVIDENCE_NOT_CONTIGUOUS', 'Quote is not a continuous source passage.'],
  ['SUBJECT_EVIDENCE_NAME_MISSING', 'Quote is missing the complete subject name or known alias.'],
  ['SUBJECT_ALIAS_INVALID', 'Invalid subject alias.'],
  ['SUBJECT_ALIASES_INVALID', 'Invalid subject aliases.'],
  ['SUBJECT_ALIAS_EVIDENCE_MISSING', 'A quote must name the subject and the alias together.'],
  [
    'SUBJECT_PROP_PROMPT_FORBIDDEN_TERM',
    'Prop image prompt contains a forbidden shot or background term.',
  ],
  ['SUBJECT_IMAGE_PROMPT_TOO_LARGE', 'Composed subject image prompt exceeds its budget.'],
]);
const shotFields = new Set([
  'description',
  'durationSeconds',
  'lighting',
  'ambientSound',
  'imagePrompt',
  'videoPrompt',
  'shotGoal',
  'emotionalTone',
  'bgmMood',
  'framing',
  'cameraMotion',
  'angle',
  'composition',
  'dialogues',
  'soundEffects',
]);
const validationFields = new Set([
  ...shotFields,
  'subjects',
  'missingCharacters',
  'kind',
  'name',
  'attributes',
  'displayPrompt',
  'artStyle',
  'constraint',
  'episodeRefs',
  'evidence',
  'aliases',
  'items',
  'displayRole',
  'ref',
  'scriptDesign',
  'storySynopsis',
  'storyBackground',
  'worldSetting',
  'coreConflict',
  'facts',
  'episodes',
  'episodeNumber',
  'episodeNumbers',
  'title',
  'text',
  'summary',
  'keyPlotPoints',
  'cliffhanger',
  'endPart',
  'characters',
  'scenes',
  'props',
  'shots',
  'changes',
  'targets',
  'fields',
  'clarification',
  'speaker',
  'emotion',
  'speed',
  'subjectRef',
]);
const validationActions = new Set([
  'script_confirm',
  'script_resplit',
  'episode_regenerate',
  'script_blueprint_refresh',
  'episode_script_generate',
  'subject_extract',
  'subject_fields',
  'storyboard_generate',
  'storyboard_rework',
]);
const validationStage =
  /^(?:[0-9]{1,5}|(?:(?:character-audit|source|episode):[0-9]{1,5})|blueprint|character-audit|outlines|blueprint-refresh|blueprint-summary|rewrite|formal-episode|prompt-enrich)$/u;

/** Project only schema labels and fixed messages into observations and public logs. */
export function summarizeModelValidationIssues(
  issues: readonly ModelValidationIssue[],
): readonly ModelValidationIssue[] {
  return issues.slice(0, 10).map(({ path, code }) => {
    const message = validationMessages.get(code);
    return {
      path: path.slice(0, 8).map((segment, index) => {
        if (
          ((code === 'SUBJECT_FIELD_UNEXPECTED' ||
            code === 'STRUCTURE_FIELD_UNEXPECTED' ||
            code === 'STORYBOARD_FIELD_UNEXPECTED') &&
            index === path.length - 1) ||
          path[index - 1] === 'attributes'
        )
          return '*';
        if (typeof segment === 'number')
          return Number.isSafeInteger(segment) && segment >= 0 && segment <= 10000 ? segment : '*';
        const shotField =
          (index === 2 && path[0] === 'shots') ||
          (index === 3 && path[0] === 'changes' && path[2] === 'changes');
        return (shotField ? shotFields : validationFields).has(segment) ? segment : '*';
      }),
      code: message === undefined ? 'VALIDATION_ERROR' : code,
      message: (message ?? 'Model output failed validation.').slice(0, 160),
    };
  });
}
export interface LogContext {
  requestId?: string;
  jobId?: string;
  attemptId?: string;
  messageId?: string;
  taskId?: string;
  action?: string;
  stage?: string;
  artifact?: string;
  validationIssues?: Readonly<
    Partial<Record<'structured' | 'structured-repair', readonly ModelValidationIssue[]>>
  >;
  queryAttempt?: number;
  httpStatus?: number;
  driver?: string;
  errorCode?: string;
  errorName?: string | undefined;
  sceneKey?: string;
  fromModelId?: string;
  toModelId?: string;
  upstreamCode?: number;
  upstreamStatus?: string;
  upstreamErrorCode?: string;
  queryOutcome?: 'processing' | 'returned' | 'retry' | 'failed' | 'unknown';
  queryMs?: number;
  downloadMs?: number;
  downloadTtfbMs?: number;
  downloadBodyMs?: number;
  outputIndex?: number;
  cosPutMs?: number;
  putMs?: number;
  headMs?: number;
  verifyGetMs?: number;
  probeMs?: number;
  cosCopyMs?: number;
  totalBytes?: number;
  model?: string;
  requestedAspectRatio?: string;
  requestedSize?: string | null;
  actualWidth?: number;
  actualHeight?: number;
}
export type LogSink = (line: string, level: LogLevel) => void | Promise<void>;

const handledStreams = new WeakSet<NodeJS.WriteStream>();
const blockedStreams = new WeakSet<NodeJS.WriteStream>();
const standardSink: LogSink = (line, level) => {
  const stream = level === 'info' ? process.stdout : process.stderr;
  if (!handledStreams.has(stream)) {
    stream.on('error', () => {});
    handledStreams.add(stream);
  }
  if (blockedStreams.has(stream)) return;
  if (!stream.write(line, () => {})) {
    blockedStreams.add(stream);
    stream.once('drain', () => blockedStreams.delete(stream));
  }
};

const videoQueryErrors = new Set([
  'VIDEO_TASK_INVALID',
  'VIDEO_REJECTED',
  'VIDEO_QUERY_AUTH',
  'VIDEO_QUERY_RATE_LIMITED',
  'VIDEO_QUERY_TIMEOUT',
  'VIDEO_QUERY_UPSTREAM_UNAVAILABLE',
  'VIDEO_QUERY_NETWORK_ERROR',
  'VIDEO_QUERY_RESPONSE_INVALID',
  'VIDEO_QUERY_CREDENTIAL_UNAVAILABLE',
  'VIDEO_QUERY_IDENTITY_INVALID',
  'VIDEO_QUERY_STATUS_UNKNOWN',
  'VIDEO_RESPONSE_INVALID',
  'VIDEO_UPSTREAM_FAILED',
  'VIDEO_INLINE_RESULT_UNSUPPORTED',
  'VIDEO_AUTHENTICATED_RESULT_UNSUPPORTED',
]);
const videoFailureStatuses = new Set(['failed', 'cancelled', 'canceled', 'expired']);

function isLogCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function safeContext(
  extra: LogContext,
  event?: string,
  component?: string,
  inherited?: LogContext,
): LogContext {
  const mediaFailure = component === 'media' && event === 'MEDIA_UPLOAD_FAILED';
  // The upload failure allowlist also applies to fields inherited from child loggers.
  const context = mediaFailure ? { ...inherited, ...extra } : extra;
  const safe: LogContext = mediaFailure ? {} : { ...inherited };
  for (const key of ['requestId', 'jobId', 'attemptId', 'messageId'] as const) {
    if (mediaFailure && key === 'messageId') continue;
    const value = context[key];
    if (typeof value === 'string' && isUuidV4(value)) safe[key] = value;
  }
  if (
    mediaFailure ||
    (component === 'conversations' &&
      (event === 'CONVERSATION_ENGINE_FAILED' || event === 'CONVERSATION_HTTP_FAILED')) ||
    (component === 'storage-reconciliation' && event === 'STORAGE_OWNER_RECONCILIATION_UNAVAILABLE')
  ) {
    const { errorName } = context;
    if (typeof errorName === 'string' && /^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(errorName))
      safe.errorName = errorName;
  }
  if (mediaFailure) {
    const { stage, artifact, errorCode, requestId, httpStatus } = context;
    if (stage === 'put' || stage === 'head' || stage === 'verify') safe.stage = stage;
    if (
      typeof artifact === 'string' &&
      artifact.length <= 240 &&
      /^[a-zA-Z0-9][a-zA-Z0-9._/-]*$/.test(artifact) &&
      !/(?:^|\/)mio\//.test(artifact) &&
      !/\.myqcloud\.com/i.test(artifact) &&
      artifact
        .split('/')
        .every(
          (part) =>
            part && !part.startsWith('.') && !/^[a-z0-9][a-z0-9-]{0,48}-[0-9]{4,20}$/.test(part),
        )
    )
      safe.artifact = artifact;
    if (typeof errorCode === 'string' && /^[A-Za-z0-9_.-]{1,64}$/.test(errorCode))
      safe.errorCode = errorCode;
    if (
      typeof requestId === 'string' &&
      /^[A-Za-z0-9._+/=:-]{1,128}$/.test(requestId) &&
      !requestId.includes('://')
    )
      safe.requestId = requestId;
    if (isLogCount(httpStatus)) safe.httpStatus = httpStatus;
    return safe;
  }
  if (component === 'drama' && event === 'MODEL_OUTPUT_INVALID') {
    const { taskId, action, stage, validationIssues } = context;
    if (typeof taskId === 'string' && isUuidV4(taskId)) safe.taskId = taskId;
    if (typeof action === 'string' && validationActions.has(action)) safe.action = action;
    if (typeof stage === 'string' && validationStage.test(stage)) safe.stage = stage;
    if (validationIssues) {
      const { structured, 'structured-repair': repair } = validationIssues;
      safe.validationIssues = {
        ...(structured === undefined
          ? {}
          : { structured: summarizeModelValidationIssues(structured) }),
        ...(repair === undefined
          ? {}
          : { 'structured-repair': summarizeModelValidationIssues(repair) }),
      };
    }
  }
  if (component === 'video-runner' && event === 'VIDEO_STEP') {
    const { errorCode, upstreamStatus, upstreamErrorCode } = context;
    if (errorCode && videoQueryErrors.has(errorCode)) safe.errorCode = errorCode;
    if (upstreamStatus && videoFailureStatuses.has(upstreamStatus))
      safe.upstreamStatus = upstreamStatus;
    if (typeof upstreamErrorCode === 'string' && /^[A-Za-z0-9._:-]{1,64}$/.test(upstreamErrorCode))
      safe.upstreamErrorCode = upstreamErrorCode;
  }
  if (event === 'IMAGE_SYNC_SUBMIT_FAILED') {
    const { requestId, driver, errorCode } = context;
    if (typeof requestId === 'string' && /^[A-Za-z0-9._:-]{1,128}$/.test(requestId))
      safe.requestId = requestId;
    if (
      driver &&
      ['openai-images', 'volcengine-ark-images', 'vidu-images', 'kling-images'].includes(driver)
    )
      safe.driver = driver;
    if (
      errorCode &&
      [
        'IMAGE_AUTH',
        'IMAGE_LIMITED',
        'IMAGE_REJECTED',
        'IMAGE_MODEL_NOT_FOUND',
        'IMAGE_INPUT_INVALID',
        'IMAGE_CREDENTIAL_UNAVAILABLE',
        'IMAGE_SUBMISSION_UNKNOWN',
      ].includes(errorCode)
    )
      safe.errorCode = errorCode;
  }
  if (component === 'generation-executor' && event === 'IMAGE_SCENE_FALLBACK') {
    const { sceneKey, errorCode } = context;
    if (typeof sceneKey === 'string' && /^[a-z][a-z0-9._-]{1,63}$/.test(sceneKey))
      safe.sceneKey = sceneKey;
    for (const key of ['fromModelId', 'toModelId'] as const) {
      const value = context[key];
      if (typeof value === 'string')
        safe[key] =
          Buffer.byteLength(value, 'utf8') <= 256 &&
          /^[\p{L}\p{M}\p{N} ._:@/+~()（）-]+$/u.test(value) &&
          !value.includes('://')
            ? value
            : '[redacted]';
    }
    if (errorCode === 'IMAGE_LIMITED' || errorCode === 'IMAGE_MODEL_NOT_FOUND')
      safe.errorCode = errorCode;
  }
  if (component === 'generation-executor' && event === 'IMAGE_OUTPUT_ASPECT_RATIO_MISMATCH') {
    const { model, requestedAspectRatio, requestedSize } = context;
    if (
      typeof model === 'string' &&
      /^[A-Za-z0-9._:@/+~-]{1,256}$/.test(model) &&
      !model.includes('://')
    )
      safe.model = model;
    if (
      typeof requestedAspectRatio === 'string' &&
      requestedAspectRatio.length <= 32 &&
      /^\d*\.?\d+:\d*\.?\d+$/.test(requestedAspectRatio)
    )
      safe.requestedAspectRatio = requestedAspectRatio;
    if (
      requestedSize === null ||
      (typeof requestedSize === 'string' && /^[A-Za-z0-9._-]{1,64}$/.test(requestedSize))
    )
      safe.requestedSize = requestedSize;
    for (const key of ['actualWidth', 'actualHeight'] as const) {
      const value = context[key];
      if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0) safe[key] = value;
    }
  }
  for (const key of [
    'queryAttempt',
    'httpStatus',
    'upstreamCode',
    'queryMs',
    'downloadMs',
    'downloadTtfbMs',
    'downloadBodyMs',
    'outputIndex',
    'cosPutMs',
    'putMs',
    'headMs',
    'verifyGetMs',
    'probeMs',
    'cosCopyMs',
    'totalBytes',
  ] as const) {
    const value = context[key];
    if (isLogCount(value)) safe[key] = value;
  }
  const outcome = context.queryOutcome;
  if (
    outcome === 'processing' ||
    outcome === 'returned' ||
    outcome === 'retry' ||
    outcome === 'failed' ||
    outcome === 'unknown'
  )
    safe.queryOutcome = outcome;
  return safe;
}

/** service, component and event are fixed application labels, never user input. */
export function createLogger(service: string, component: string, sink: LogSink = standardSink) {
  const safeService = /^[a-z][a-z0-9-]{0,31}$/.test(service) ? service : 'invalid';
  const safeComponent = /^[a-z][a-z0-9-]{0,31}$/.test(component) ? component : 'invalid';
  const logger = (context: LogContext) => ({
    child: (extra: LogContext) => logger({ ...context, ...safeContext(extra) }),
    info: (event: string, extra: LogContext = {}) => write('info', event, context, extra),
    warn: (event: string, extra: LogContext = {}) => write('warn', event, context, extra),
    error: (event: string, extra: LogContext = {}) => write('error', event, context, extra),
  });
  const write = (level: LogLevel, event: string, context: LogContext, extra: LogContext) => {
    try {
      const safeEvent = /^[A-Z][A-Z0-9_]{0,79}$/.test(event) ? event : 'INVALID_EVENT';
      const written = sink(
        `${JSON.stringify({ timestamp: utcISOString(), level, service: safeService, component: safeComponent, event: safeEvent, ...safeContext(extra, safeEvent, safeComponent, context) })}\n`,
        level,
      );
      if (written) void written.catch(() => {});
    } catch {
      // Logging must not alter the business outcome.
    }
  };
  return logger({});
}
