import { MEDIA_VERSION } from '@mio/compute-contracts';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MEDIA_PROFILE, mediaObjectPrefix, parseMediaManifest } from '@mio/compute-contracts';
import type { MediaCommand, MediaControl, MediaResult } from '@mio/compute-contracts';
import { Journal } from '../src/adapters/journal.ts';
import { Broker } from '../src/adapters/rabbitmq.ts';
import { runMediaRuntime } from '../src/media-runtime.ts';
import { MediaWorker, reserveMediaProcesses } from '../src/media-worker.ts';
import type { MediaStore } from '../src/media-worker.ts';
import type { MediaExecutor } from '../src/media-execution.ts';
import { ResourceSlots } from '../src/resource-slots.ts';
import { MediaFiles } from '../src/adapters/media-files.ts';
import type { MediaDigest } from '../src/adapters/media-journal.ts';
import { mediaIdentity } from '../src/adapters/media-journal.ts';
import { mediaJournalV8Schema } from './media-journal-v8-fixture.ts';
const roots: string[] = [];
const journals: Journal[] = [];
const hash = (value: Uint8Array) => createHash('sha256').update(value).digest('hex');
function wav(): Buffer {
  const data = Buffer.alloc(44 + 3200);
  data.write('RIFF');
  data.writeUInt32LE(data.length - 8, 4);
  data.write('WAVEfmt ', 8);
  data.writeUInt32LE(16, 16);
  data.writeUInt16LE(1, 20);
  data.writeUInt16LE(1, 22);
  data.writeUInt32LE(16000, 24);
  data.writeUInt32LE(32000, 28);
  data.writeUInt16LE(2, 32);
  data.writeUInt16LE(16, 34);
  data.write('data', 36);
  data.writeUInt32LE(data.length - 44, 40);
  return data;
}
class Store implements MediaStore {
  readonly objects = new Map<string, Buffer>();
  readonly puts: string[] = [];
  readonly input = wav();
  unknown = false;
  saveUnknown = true;
  async downloadMedia(_input: unknown, files: MediaFiles, name: string, signal: AbortSignal) {
    return files.receive(name, Readable.from(this.input), this.input.length, signal);
  }
  async uploadMedia(
    key: string,
    files: MediaFiles,
    name: string,
    _digest: MediaDigest,
    _contentType: string,
    signal: AbortSignal,
  ) {
    signal.throwIfAborted();
    this.puts.push(key);
    if (this.objects.has(key)) throw new Error('STORAGE_OBJECT_EXISTS');
    if (!this.unknown || this.saveUnknown) this.objects.set(key, readFileSync(files.path(name)));
    if (this.unknown) {
      this.unknown = false;
      throw new Error('UPLOAD_UNKNOWN');
    }
    return { etag: '"etag"' };
  }
  async headMedia(key: string) {
    const value = this.objects.get(key);
    return value ? { sizeBytes: value.length, sha256: hash(value), etag: '"etag"' } : null;
  }
  async verifyMedia(key: string, _etag: string, size: number, sha: string, signal?: AbortSignal) {
    signal?.throwIfAborted();
    const value = this.objects.get(key);
    return Boolean(value && value.length === size && hash(value) === sha);
  }
}
const execute: MediaExecutor = async (_command, context) => {
  const file = { name: 'audio.wav', role: 'audio' as const, contentType: 'audio/wav' };
  await context.run({
    id: 'encode',
    tool: 'ffmpeg',
    outputs: [file],
    args: ['-v', 'error', '-i', '@file:input-0', '-c:a', 'pcm_s16le', '@file:audio.wav'],
  });
  return { files: [file], data: {} };
};
const batchFiles = Array.from({ length: 6 }, (_, i) => ({
  name: `audio-${i}.wav`,
  role: 'audio' as const,
  contentType: 'audio/wav',
}));
const batchExecutor: MediaExecutor = async (_command, context) => {
  for (const file of batchFiles) await context.write(file.name, wav());
  return { files: batchFiles, data: {} };
};
function batchCommand(base: MediaCommand): MediaCommand {
  const inputs = batchFiles.map(() => {
    const assetId = randomUUID();
    return { ...base.inputs[0]!, assetId, key: `mio/raw/${assetId}/${randomUUID()}` };
  });
  return { ...base, operation: 'audio.concat', inputs, parameters: {} };
}

function fixture(executor: MediaExecutor = execute, failed: (error: unknown) => void = () => {}) {
  const directory = mkdtempSync(join(tmpdir(), 'mio-media-worker-'));
  roots.push(directory);
  const journal = new Journal(directory, 'worker-test', true);
  journals.push(journal);
  const store = new Store(),
    events: MediaResult[] = [],
    slots = new ResourceSlots(),
    stop = new AbortController();
  const publisher = {
    publishMedia: vi.fn(async (event: MediaResult) => {
      events.push(event);
    }),
  };
  const worker = new MediaWorker(
    store,
    publisher,
    journal,
    directory,
    executor,
    stop.signal,
    slots,
    failed,
  );
  const assetId = randomUUID();
  const command: MediaCommand = {
    version: MEDIA_VERSION,
    type: 'media.request',
    messageId: randomUUID(),
    jobId: randomUUID(),
    attemptId: randomUUID(),
    attempt: 1,
    profile: MEDIA_PROFILE,
    operation: 'audio.extract',
    inputs: [
      {
        assetId,
        key: `mio/raw/${assetId}/${randomUUID()}`,
        sizeBytes: store.input.length,
        etag: '"snapshot"',
      },
    ],
    parameters: { profile: 'asr', format: 'wav' },
  };
  const control = (action: 'cancel' | 'recover' = 'cancel'): MediaControl => ({
    version: MEDIA_VERSION,
    type: 'media.control',
    messageId: randomUUID(),
    jobId: command.jobId,
    attemptId: command.attemptId,
    action,
  });
  return { directory, journal, store, events, slots, stop, publisher, worker, command, control };
}
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  for (const journal of journals.splice(0)) journal.close();
  for (const directory of roots.splice(0)) rmSync(directory, { recursive: true, force: true });
});
describe('durable media execution', () => {
  it('reopens a complete v8 unknown-upload journal, replays receipts and cleans without rerunning or reuploading the artifact', async () => {
    const f = fixture();
    f.store.unknown = true;
    await f.worker.handle(f.command, () => {});
    const prior = f.journal.media.get(f.command.attemptId)!;
    const replay = f.events[0]!;
    expect(prior).toMatchObject({ phase: 'reconciling', unknownCode: 'UPLOAD_UNKNOWN' });
    expect(prior.uploads['audio.wav']?.state).toBe('intent');
    await f.worker.close();
    f.journal.close();
    journals.splice(journals.indexOf(f.journal), 1);
    const path = join(f.directory, 'journal.sqlite3');
    rmSync(path);
    writeFileSync(path, '', { mode: 0o600 });
    const old = new DatabaseSync(path);
    try {
      old.exec(mediaJournalV8Schema);
      old.exec("UPDATE metadata SET instance_id='worker-test'");
      old
        .prepare('INSERT INTO media_attempts(attempt_id,command_id,identity,body) VALUES(?,?,?,?)')
        .run(
          f.command.attemptId,
          f.command.messageId,
          mediaIdentity(f.command),
          JSON.stringify(prior),
        );
      old
        .prepare('INSERT INTO media_events(message_id,attempt_id,body) VALUES(?,?,?)')
        .run(replay.messageId, f.command.attemptId, JSON.stringify(replay));
    } finally {
      old.close();
    }
    const journal = new Journal(f.directory, 'worker-test');
    journals.push(journal);
    const executor = vi.fn(execute);
    const worker = new MediaWorker(
      f.store,
      f.publisher,
      journal,
      f.directory,
      executor,
      f.stop.signal,
      new ResourceSlots(),
    );
    f.publisher.publishMedia.mockClear();
    try {
      await worker.recover();
      expect(executor).not.toHaveBeenCalled();
      expect(f.store.puts).toHaveLength(2);
      expect(f.publisher.publishMedia.mock.calls[0]![0]).toEqual(replay);
      expect(f.publisher.publishMedia.mock.calls[1]![0].state).toBe('succeeded');
      expect(journal.media.get(f.command.attemptId)).toMatchObject({
        phase: 'succeeded',
        cleaned: true,
      });
      expect(journal.media.pending(f.command.attemptId)).toBeNull();
      expect(existsSync(join(f.directory, `media-${f.command.attemptId}`))).toBe(false);
      await worker.handle(f.command, () => {});
      expect(f.store.puts).toHaveLength(2);
      expect(executor).not.toHaveBeenCalled();
    } finally {
      await worker.close();
    }
  });
  it('uploads each artifact and the manifest last, confirms durable events before ACK, and deduplicates command replay', async () => {
    const { worker, command, store, events, journal, directory } = fixture();
    const digest = vi.spyOn(MediaFiles.prototype, 'digest');
    const head = vi.spyOn(store, 'headMedia');
    const verify = vi.spyOn(store, 'verifyMedia');
    const log = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    const ack = vi.fn(() => expect(events.at(-1)?.state).toBe('succeeded'));
    await worker.handle(command, ack);
    expect(ack).toHaveBeenCalledOnce();
    expect(store.puts.map((key) => key.split('/').at(-1))).toEqual(['audio.wav', 'manifest.json']);
    expect(journal.media.get(command.attemptId)?.inputs['input-0']).toEqual({
      size: store.input.length,
      sha256: hash(store.input),
    });
    expect(digest.mock.calls.map(([name]) => name)).toEqual(['audio.wav', 'manifest.json']);
    expect(head.mock.calls.map(([key]) => key)).toEqual(store.puts);
    expect(verify).not.toHaveBeenCalled();
    const lines = log.mock.calls
      .map(([line]) => String(line))
      .filter((line) => line.includes('MEDIA_UPLOAD_TIMING'));
    expect(lines).toHaveLength(2);
    for (const line of lines) {
      expect(JSON.parse(line)).toMatchObject({
        putMs: expect.any(Number),
        headMs: expect.any(Number),
      });
      expect(line).not.toContain('verifyGetMs');
      expect(line).not.toContain(command.jobId);
    }
    const manifest = JSON.parse(store.objects.get(store.puts.at(-1)!)!.toString());
    expect(manifest.files[0].sha256).toBe(hash(store.objects.get(store.puts[0]!)!));
    expect(journal.media.pending(command.attemptId)).toBeNull();
    expect(journal.media.get(command.attemptId)!.cleaned).toBe(true);
    expect(existsSync(join(directory, `media-${command.attemptId}`))).toBe(false);
    await worker.handle(command, ack);
    expect(store.puts).toHaveLength(2);
    expect(ack).toHaveBeenCalledTimes(2);
    // Same SQLite handle still serves v1; media creation does not replace its tables.
    expect(journal.get(randomUUID())).toBeNull();
    expect(existsSync(join(directory, 'journal.sqlite3'))).toBe(true);
  });
  it('persists control before command and cancels without downloading or launching', async () => {
    const { worker, control, command, journal, events, store } = fixture();
    const download = vi.spyOn(store, 'downloadMedia'),
      ack = vi.fn();
    await worker.control(control(), ack);
    expect(journal.media.cancelled(command.attemptId)).toBe(true);
    await worker.handle(command, ack);
    expect(events.at(-1)?.state).toBe('cancelled');
    expect(download).not.toHaveBeenCalled();
    expect(ack).toHaveBeenCalledTimes(2);
  });
  it('cancels a real running FFmpeg and emits cancelled only after reap; recovery ignores the live attempt', async () => {
    const slow: MediaExecutor = async (_command, context) => {
      await context.run({
        id: 'slow',
        tool: 'ffmpeg',
        args: ['-v', 'error', '-re', '-f', 'lavfi', '-i', 'sine=duration=30', '-f', 'null', '-'],
      });
      return { files: [], data: {} };
    };
    const { worker, command, control, journal, events } = fixture(slow);
    const ack = vi.fn(),
      running = worker.handle(command, ack);
    await vi.waitFor(() =>
      expect(journal.media.get(command.attemptId)?.steps.slow?.state).toBe('running'),
    );
    const pid = journal.media.get(command.attemptId)!.steps.slow!.pid!;
    await worker.recover();
    expect(journal.media.get(command.attemptId)!.phase).toBe('executing');
    await worker.control(control(), () => {});
    await running;
    expect(() => process.kill(pid, 0)).toThrow();
    expect(events.at(-1)?.state).toBe('cancelled');
    expect(ack).toHaveBeenCalledOnce();
  });
  it('transfers four files at a time and publishes manifest entries in plan order after all HEADs', async () => {
    const { worker, command, store, journal, events } = fixture(batchExecutor);
    const inputGate = Promise.withResolvers<void>(),
      headGate = Promise.withResolvers<void>();
    const read = store.downloadMedia.bind(store),
      head = store.headMedia.bind(store);
    const downloads = vi.spyOn(store, 'downloadMedia').mockImplementation(async (...args) => {
      await inputGate.promise;
      return read(...args);
    });
    const heads = vi.spyOn(store, 'headMedia').mockImplementation(async (key) => {
      await headGate.promise;
      return head(key);
    });
    const work = worker.handle(batchCommand(command), () => {});
    try {
      await vi.waitFor(() => expect(downloads).toHaveBeenCalledTimes(4));
      inputGate.resolve();
      await vi.waitFor(() => expect(heads).toHaveBeenCalledTimes(4));
      expect(store.puts).toHaveLength(4);
      expect(
        Object.values(journal.media.get(command.attemptId)!.uploads).map((u) => u.state),
      ).toEqual(Array(4).fill('intent'));
    } finally {
      inputGate.resolve();
      headGate.resolve();
      await work;
    }
    expect(events.at(-1)?.state).toBe('succeeded');
    expect(store.puts.at(-1)).toMatch(/\/manifest\.json$/);
    expect(
      parseMediaManifest(store.objects.get(store.puts.at(-1)!)!).files.map((file) => file.name),
    ).toEqual(batchFiles.map((file) => file.name));
  });

  it('aborts sibling input streams on the first oversized download and keeps its error', async () => {
    const { worker, command, store, events } = fixture();
    const sources: Readable[] = [];
    vi.spyOn(store, 'downloadMedia').mockImplementation(async (_input, files, name, signal) => {
      const source =
        name === 'input-0'
          ? Readable.from(Buffer.alloc(store.input.length + 1))
          : new Readable({ read() {} });
      sources.push(source);
      return files.receive(name, source, store.input.length, signal);
    });
    await worker.handle(batchCommand(command), () => {});
    expect(events.at(-1)).toMatchObject({ state: 'failed', errorCode: 'INPUT_TOO_LARGE' });
    expect(sources).toHaveLength(4);
    expect(sources.every((s) => s.destroyed)).toBe(true);
    expect(store.puts).toEqual([]);
  });

  it('aborts in-flight PUTs on the first unknown result and never publishes a partial manifest', async () => {
    const { worker, command, store, journal, events } = fixture(batchExecutor);
    let aborted = 0;
    const put = vi
      .spyOn(store, 'uploadMedia')
      .mockImplementation(async (_key, _files, _name, _digest, _type, signal) => {
        if (put.mock.calls.length === 4) throw new Error('UPLOAD_UNKNOWN');
        await new Promise<void>((resolve) =>
          signal.addEventListener('abort', () => resolve(), { once: true }),
        );
        aborted++;
        throw signal.reason;
      });
    await worker.handle(command, () => {});
    expect(events.at(-1)).toMatchObject({ state: 'reconciling', errorCode: 'UPLOAD_UNKNOWN' });
    expect(put).toHaveBeenCalledTimes(4);
    expect(aborted).toBe(3);
    expect(journal.media.get(command.attemptId)!.uploads['manifest.json']).toBeUndefined();
  });

  it('propagates a sibling journal failure even after a PUT already aborted the batch', async () => {
    const { worker, command, store, journal } = fixture(batchExecutor);
    const error = new Error('JOURNAL_MEDIA_WRITE_FAILED');
    const save = journal.media.saveUpload.bind(journal.media);
    vi.spyOn(journal.media, 'saveUpload').mockImplementation((attempt, name) => {
      if (attempt.uploads[name]!.state === 'rejected') throw error;
      save(attempt, name);
    });
    let started = 0;
    vi.spyOn(store, 'uploadMedia').mockImplementation(
      async (_key, _files, _name, _digest, _type, signal) => {
        if (++started === 4) throw new Error('UPLOAD_UNKNOWN');
        await new Promise<void>((resolve) =>
          signal.addEventListener('abort', () => resolve(), { once: true }),
        );
        throw new Error('STORAGE_WRITE_REJECTED');
      },
    );
    const ack = vi.fn();
    await expect(worker.handle(command, ack)).rejects.toBe(error);
    expect(ack).not.toHaveBeenCalled();
    await expect(worker.handle(command, ack)).rejects.toThrow('WORKER_NOT_READY');
  });

  it('reconciles unknown siblings without sending more files after a definitive rejection', async () => {
    const { worker, command, store, journal, events } = fixture(batchExecutor);
    const put = vi
      .spyOn(store, 'uploadMedia')
      .mockImplementation(async (key, _files, _name, _digest, _type, signal) => {
        if (put.mock.calls.length === 4) throw new Error('STORAGE_WRITE_REJECTED');
        store.objects.set(key, store.input);
        await new Promise<void>((resolve) =>
          signal.addEventListener('abort', () => resolve(), { once: true }),
        );
        throw signal.reason;
      });
    const verify = vi.spyOn(store, 'verifyMedia');
    await worker.handle(command, () => {});
    expect(events.at(-1)).toMatchObject({ state: 'reconciling', errorCode: 'UPLOAD_UNKNOWN' });
    expect(
      Object.values(journal.media.get(command.attemptId)!.uploads)
        .map((u) => u.state)
        .sort(),
    ).toEqual(['intent', 'intent', 'intent', 'rejected']);
    await worker.recover();
    expect(verify).toHaveBeenCalledTimes(3);
    expect(put).toHaveBeenCalledTimes(4);
    expect(events.at(-1)).toMatchObject({ state: 'failed', errorCode: 'EXECUTION_FAILED' });
  });

  it.each(['etag', 'sizeBytes', 'sha256'] as const)(
    'rejects a mismatched HEAD %s without GET or manifest',
    async (field) => {
      const { worker, command, store, events } = fixture();
      const head = store.headMedia.bind(store);
      vi.spyOn(store, 'headMedia').mockImplementation(async (key) => ({
        ...(await head(key))!,
        [field]: field === 'sizeBytes' ? 1 : 'different',
      }));
      const verify = vi.spyOn(store, 'verifyMedia');
      await worker.handle(command, () => {});
      expect(events.at(-1)).toMatchObject({ state: 'reconciling', errorCode: 'OUTPUT_MISMATCH' });
      expect(verify).not.toHaveBeenCalled();
      expect(store.puts).toHaveLength(1);
    },
  );

  it('requires a full content check after an overwrite conflict even when metadata matches', async () => {
    const { worker, command, store, events } = fixture(async (_command, ctx) => {
      await ctx.write('existing.wav', wav());
      return {
        files: [{ name: 'existing.wav', role: 'audio', contentType: 'audio/wav' }],
        data: {},
      };
    });
    const key = mediaObjectPrefix(command.jobId, command.attemptId) + 'existing.wav';
    const damaged = wav();
    damaged.writeUInt8(1, damaged.length - 1);
    store.objects.set(key, damaged);
    vi.spyOn(store, 'headMedia').mockResolvedValue({
      sizeBytes: damaged.length,
      sha256: hash(store.input),
      etag: '"etag"',
    });
    const verify = vi.spyOn(store, 'verifyMedia');
    const log = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    await worker.handle(command, () => {});
    expect(verify).toHaveBeenCalledExactlyOnceWith(
      key,
      '"etag"',
      store.input.length,
      hash(store.input),
      expect.any(AbortSignal),
    );
    expect(store.puts).toEqual([key]);
    const line = log.mock.calls.find(([value]) => String(value).includes('MEDIA_UPLOAD_TIMING'))!;
    expect(JSON.parse(String(line[0]))).toMatchObject({
      putMs: expect.any(Number),
      headMs: expect.any(Number),
      verifyGetMs: expect.any(Number),
    });
    expect(events.at(-1)).toMatchObject({ state: 'reconciling', errorCode: 'OUTPUT_MISMATCH' });
  });

  it('keeps an ambiguous PUT and files, reconciles it without overwriting and publishes manifest last', async () => {
    const { worker, command, store, journal, events, directory, control } = fixture();
    store.unknown = true;
    const verify = vi.spyOn(store, 'verifyMedia');
    await worker.handle(command, () => {});
    expect(events.at(-1)).toMatchObject({ state: 'reconciling', errorCode: 'UPLOAD_UNKNOWN' });
    expect(existsSync(join(directory, `media-${command.attemptId}`, 'audio.wav'))).toBe(true);
    expect(store.puts).toHaveLength(1);
    await worker.control(control('recover'), () => {});
    await worker.recover();
    expect(verify.mock.calls.map(([key]) => key)).toEqual([store.puts[0]]);
    expect(store.puts.map((key) => key.split('/').at(-1))).toEqual(['audio.wav', 'manifest.json']);
    expect(journal.media.get(command.attemptId)!.phase).toBe('succeeded');
  });
  it('recovers only the unknown upload and reuses two confirmed receipts before publishing the manifest', async () => {
    const files = batchFiles.slice(0, 3);
    const { worker, command, store, journal, events } = fixture(async (_command, ctx) => {
      await ctx.run({
        id: 'encode',
        tool: 'ffmpeg',
        outputs: files,
        args: [
          '-v',
          'error',
          '-i',
          '@file:input-0',
          ...files.flatMap(({ name }) => ['-map', '0:a:0', '-c:a', 'pcm_s16le', '@file:' + name]),
        ],
      });
      return { files, data: {} };
    });
    const put = store.uploadMedia.bind(store);
    const uploads = () => journal.media.get(command.attemptId)!.uploads;
    const pending = files[2]!.name;
    vi.spyOn(store, 'uploadMedia').mockImplementation(async (...args) => {
      const receipt = await put(...args);
      if (args[2] === pending) {
        await vi.waitFor(() =>
          expect(Object.values(uploads()).filter((u) => u.state === 'confirmed')).toHaveLength(2),
        );
        throw new Error('UPLOAD_UNKNOWN');
      }
      return receipt;
    });
    await worker.handle(command, () => {});
    expect(events.at(-1)).toMatchObject({ state: 'reconciling', errorCode: 'UPLOAD_UNKNOWN' });
    const before = uploads();
    expect(files.map((f) => before[f.name]!.state)).toEqual(['confirmed', 'confirmed', 'intent']);
    const head = vi.spyOn(store, 'headMedia');
    const verify = vi.spyOn(store, 'verifyMedia');
    const digest = vi.spyOn(MediaFiles.prototype, 'digest');
    await worker.recover();
    const manifestKey = mediaObjectPrefix(command.jobId, command.attemptId) + 'manifest.json';
    expect(head.mock.calls.map(([key]) => key)).toEqual([before[pending]!.key, manifestKey]);
    expect(verify.mock.calls.map(([key]) => key)).toEqual([before[pending]!.key]);
    expect(digest.mock.calls.map(([name]) => name)).toEqual([
      ...files.map((f) => f.name),
      'manifest.json',
    ]);
    expect(store.puts).toHaveLength(4);
    expect(store.puts.at(-1)).toBe(manifestKey);
    const manifest = parseMediaManifest(store.objects.get(manifestKey)!);
    expect(manifest.files).toEqual(files.map((f) => uploads()[f.name]!.object));
    expect(events.at(-1)).toMatchObject({ state: 'succeeded', manifest: { key: manifestKey } });
  });

  it('does not repeat an unknown PUT after a negative HEAD, including command redelivery', async () => {
    const { worker, command, store, events, control } = fixture();
    store.unknown = true;
    store.saveUnknown = false;
    await worker.handle(command, () => {});
    await worker.control(control('recover'), () => {});
    await worker.recover();
    await worker.handle(command, () => {});
    expect(store.puts).toHaveLength(1);
    expect(events.at(-1)).toMatchObject({ state: 'reconciling', errorCode: 'UPLOAD_UNKNOWN' });
  });
  it('keeps digest conflicts reconciling, and refuses a changed input snapshot', async () => {
    const { worker, command, store, events, control } = fixture();
    store.unknown = true;
    await worker.handle(command, () => {});
    store.objects.set(store.puts[0]!, Buffer.from('conflicting'));
    await worker.control(control('recover'), () => {});
    await worker.recover();
    expect(events.at(-1)).toMatchObject({ state: 'reconciling', errorCode: 'OUTPUT_MISMATCH' });
    await expect(
      worker.handle({ ...command, inputs: [{ ...command.inputs[0]!, etag: 'changed' }] }, () => {}),
    ).rejects.toThrow('ATTEMPT_CONFLICT');
    expect(store.puts).toHaveLength(1);
  });
  it('retains unconfirmed events, never ACKs on publisher failure, and replays without another encode or PUT', async () => {
    const { worker, command, publisher, journal, store } = fixture();
    publisher.publishMedia.mockRejectedValue(new Error('CONFIRM_FAILED'));
    const ack = vi.fn();
    await expect(worker.handle(command, ack)).rejects.toThrow('CONFIRM_FAILED');
    expect(ack).not.toHaveBeenCalled();
    expect(journal.media.pending(command.attemptId)).not.toBeNull();
    const puts = store.puts.length;
    publisher.publishMedia.mockResolvedValue();
    await worker.handle(command, ack);
    expect(ack).toHaveBeenCalledOnce();
    expect(store.puts).toHaveLength(puts);
    expect(journal.media.pending(command.attemptId)).toBeNull();
  });
  it('uses shared encode/probe slots, preserving a reserved legacy encode slot', async () => {
    const { worker, command, slots, journal } = fixture();
    const legacy = slots.acquire('encode')!;
    const ack = vi.fn(),
      work = worker.handle(command, ack);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(journal.media.get(command.attemptId)!.phase).toBe('received');
    expect(slots.available('probe')).toBe(true);
    legacy();
    await work;
    expect(ack).toHaveBeenCalledOnce();
    expect(slots.available('encode')).toBe(true);
  });
  it('cancels an admitted command waiting for a resource without waiting for another encode', async () => {
    const { worker, command, control, slots, journal, events, store } = fixture();
    const release = slots.acquire('encode')!;
    const download = vi.spyOn(store, 'downloadMedia');
    const running = worker.handle(command, () => {});
    try {
      await vi.waitFor(() => expect(journal.media.get(command.attemptId)).not.toBeNull());
      await worker.control(control(), () => {});
      await running;
      expect(events.at(-1)?.state).toBe('cancelled');
      expect(download).not.toHaveBeenCalled();
    } finally {
      release();
    }
  });
  it('reuses verified completed steps in a new attempt after a confirmed interruption', async () => {
    let interrupted = true;
    const executor: MediaExecutor = async (command, context) => {
      const result = await execute(command, context);
      if (interrupted) throw new Error('WORKER_INTERRUPTED');
      return result;
    };
    const { worker, command, journal, store, events } = fixture(executor);
    const download = vi.spyOn(store, 'downloadMedia');
    await worker.handle(command, () => {});
    expect(events.at(-1)).toMatchObject({ state: 'failed', errorCode: 'WORKER_INTERRUPTED' });
    const checkpoint = journal.media.get(command.attemptId)!.steps.encode!;
    interrupted = false;
    const retry = {
      ...command,
      attempt: 2 as const,
      attemptId: randomUUID(),
      messageId: randomUUID(),
    };
    await worker.handle(retry, () => {});
    const reused = journal.media.get(retry.attemptId)!.steps.encode!;
    expect(reused).toMatchObject({ pid: checkpoint.pid, reusedFromAttemptId: command.attemptId });
    expect(events.at(-1)?.state).toBe('succeeded');
    expect(download).toHaveBeenCalledOnce();
  });
  it('retains a modified checkpoint for reconciliation instead of reencoding or uploading', async () => {
    const executor: MediaExecutor = async (command, context) => {
      await execute(command, context);
      throw new Error('WORKER_INTERRUPTED');
    };
    const { worker, command, journal, directory, events, store } = fixture(executor);
    await worker.handle(command, () => {});
    const { writeFileSync } = await import('node:fs');
    writeFileSync(join(directory, `media-${command.attemptId}`, 'audio.wav'), 'tampered');
    const retry = {
      ...command,
      attempt: 2 as const,
      attemptId: randomUUID(),
      messageId: randomUUID(),
    };
    await worker.handle(retry, () => {});
    expect(events.at(-1)).toMatchObject({ state: 'reconciling', errorCode: 'OUTPUT_MISMATCH' });
    expect(journal.media.get(retry.attemptId)!.phase).toBe('reconciling');
    expect(store.puts).toHaveLength(0);
  });
  it.each([undefined, 'derivatives-ordinary-remux-v1'])(
    'skips incompatible ordinary checkpoints (%s) while preserving same-plan tamper detection',
    async (revision) => {
      let phase: 'pre-upgrade' | 'post-upgrade-fail' | 'post-upgrade-pass' = 'pre-upgrade';
      const previewFile = {
        name: 'preview.mp4',
        role: 'preview' as const,
        contentType: 'video/mp4',
      };
      const executor: MediaExecutor = async (_command, context) => {
        const legacyArgs = [
          '-v',
          'error',
          '-i',
          '@file:input-0',
          '-c:a',
          'pcm_s16le',
          '-f',
          'wav',
          '@file:preview.mp4',
        ];
        const upgradedArgs = [
          '-v',
          'error',
          '-i',
          '@file:input-0',
          '-ac',
          '1',
          '-c:a',
          'pcm_s16le',
          '-f',
          'wav',
          '@file:preview.mp4',
        ];
        await context.run({
          id: 'derivatives-preview',
          tool: 'ffmpeg',
          outputs: [previewFile],
          args: phase === 'pre-upgrade' ? legacyArgs : upgradedArgs,
        });
        if (phase !== 'post-upgrade-pass') throw new Error('WORKER_INTERRUPTED');
        return { files: [previewFile], data: {} };
      };
      const { worker, command: base, journal, directory, store, events } = fixture(executor);
      const attempt1: MediaCommand = {
        ...base,
        operation: 'video.derivatives',
        parameters: { profile: 'ordinary' },
      };
      const download = vi.spyOn(store, 'downloadMedia');
      await worker.handle(attempt1, () => {});
      expect(events.at(-1)).toMatchObject({ state: 'failed', errorCode: 'WORKER_INTERRUPTED' });
      // Cover both unversioned steps and the remux plan predating combined probing.
      const legacyRow = journal.media.get(attempt1.attemptId)!;
      if (revision) legacyRow.planRevision = revision;
      else delete legacyRow.planRevision;
      journal.media.save(legacyRow);

      phase = 'post-upgrade-pass';
      const attempt2: MediaCommand = {
        ...attempt1,
        attempt: 2,
        attemptId: randomUUID(),
        messageId: randomUUID(),
      };
      // Model a restart while the older Worker was copying checkpoints into attempt 2.
      const partial = journal.media.accept(attempt2);
      if (revision) partial.planRevision = revision;
      else delete partial.planRevision;
      partial.steps = structuredClone(legacyRow.steps);
      const destination = new MediaFiles(directory, attempt2.attemptId);
      await destination.write(
        previewFile.name,
        readFileSync(join(directory, `media-${attempt1.attemptId}`, previewFile.name)),
      );
      journal.media.save(partial);
      await worker.handle(attempt2, () => {});
      expect(events.at(-1)?.state).toBe('succeeded');
      expect(download).toHaveBeenCalledOnce();
      const rerun = journal.media.get(attempt2.attemptId)!;
      expect(rerun.planRevision).toBe('probe-v2');
      expect(rerun.steps['derivatives-preview']?.reusedFromAttemptId).toBeUndefined();

      // Same-plan retries still detect tampered checkpoint files as OUTPUT_MISMATCH.
      phase = 'post-upgrade-fail';
      const job2Attempt1: MediaCommand = {
        ...attempt1,
        jobId: randomUUID(),
        attempt: 1,
        attemptId: randomUUID(),
        messageId: randomUUID(),
      };
      await worker.handle(job2Attempt1, () => {});
      expect(events.at(-1)).toMatchObject({ state: 'failed', errorCode: 'WORKER_INTERRUPTED' });
      writeFileSync(join(directory, `media-${job2Attempt1.attemptId}`, 'preview.mp4'), 'tampered');
      const putsBeforeTamper = store.puts.length;
      phase = 'post-upgrade-pass';
      const job2Attempt2: MediaCommand = {
        ...job2Attempt1,
        attempt: 2,
        attemptId: randomUUID(),
        messageId: randomUUID(),
      };
      await worker.handle(job2Attempt2, () => {});
      expect(events.at(-1)).toMatchObject({ state: 'reconciling', errorCode: 'OUTPUT_MISMATCH' });
      expect(journal.media.get(job2Attempt2.attemptId)!.phase).toBe('reconciling');
      expect(store.puts).toHaveLength(putsBeforeTamper);
    },
  );
  it('holds an orphan process slot across cancel/redelivery until an explicit no-PID resolution', async () => {
    const { worker, command, journal, slots, events, control, store } = fixture();
    const attempt = journal.media.accept(command);
    const step = { id: 'orphan', tool: 'ffmpeg' as const, args: ['-version'] };
    const { mediaIdentity } = await import('../src/adapters/media-journal.ts');
    attempt.phase = 'executing';
    attempt.steps.orphan = {
      step,
      identity: mediaIdentity(step),
      state: 'intent',
      pid: null,
      processIdentity: null,
      exitCode: null,
      signal: null,
      outputs: {},
      result: null,
    };
    journal.media.save(attempt);
    reserveMediaProcesses(journal.media, slots);
    expect(slots.available('encode')).toBe(false);
    expect(slots.available('probe')).toBe(true);
    await worker.recover();
    await worker.control(control(), () => {});
    await worker.recover();
    expect(events.at(-1)).toMatchObject({ state: 'reconciling', errorCode: 'PROCESS_UNKNOWN' });
    expect(slots.available('encode')).toBe(false);
    expect(store.puts).toHaveLength(0);
    expect(() => journal.media.resolveNoPid(command.attemptId, '')).toThrow('EVIDENCE_REQUIRED');
    journal.media.resolveNoPid(
      command.attemptId,
      'Operator confirmed all processes in the owning runtime terminated',
    );
    await worker.recover();
    expect(events.at(-1)?.state).toBe('cancelled');
    expect(slots.available('encode')).toBe(true);
    expect(() => journal.media.resolveNoPid(command.attemptId, 'Repeated confirmation')).toThrow(
      'NOT_APPLICABLE',
    );
  });
  it('settles a pre-cancelled command while another attempt blocks its resource', async () => {
    const { worker, command, control, slots, journal, events, store } = fixture();
    slots.setHold('encode', 'unresolved-other-attempt', true);
    const download = vi.spyOn(store, 'downloadMedia');
    await worker.control(control(), () => {});
    const ack = vi.fn();
    await worker.handle(command, ack);
    expect(ack).toHaveBeenCalledOnce();
    expect(events.at(-1)?.state).toBe('cancelled');
    expect(journal.media.get(command.attemptId)?.phase).toBe('cancelled');
    expect(download).not.toHaveBeenCalled();
    expect(slots.available('encode')).toBe(false);
  });
  it('accepts cancellation during startup reconciliation without a second recovery of the attempt', async () => {
    const { command, control, worker, journal, store, directory, slots, stop, events } = fixture();
    store.unknown = true;
    await worker.handle(command, () => {});
    expect(journal.media.get(command.attemptId)?.phase).toBe('reconciling');
    let onControl: ((control: MediaControl, ack: () => void) => Promise<void>) | undefined;
    const verify = vi
      .spyOn(store, 'verifyMedia')
      .mockImplementation(async (_key, _etag, _size, _sha, signal) => {
        await new Promise<void>((_resolve, reject) => {
          signal!.addEventListener('abort', () => reject(signal!.reason), { once: true });
        });
        return true;
      });
    const broker = {
      publishMedia: async (event: MediaResult) => {
        events.push(event);
      },
      consumeMediaControl: vi.fn(async (handler) => {
        onControl = handler;
      }),
      consumeMedia: vi.fn(async () => {}),
      closed: () => new Promise<void>(() => {}),
      close: vi.fn(async () => {}),
    };
    vi.spyOn(Broker, 'connect').mockResolvedValue(broker as unknown as Broker);
    const runtime = runMediaRuntime(
      { url: 'amqp://unused', userId: 'b', expectedUserId: 'a', directory },
      store,
      journal,
      execute,
      stop.signal,
      slots,
    );
    try {
      await vi.waitFor(() => expect(verify).toHaveBeenCalledOnce());
      expect(onControl).toBeTypeOf('function');
      await onControl!(control('recover'), () => {});
      expect(verify).toHaveBeenCalledOnce();
      const ack = vi.fn();
      await onControl!(control(), ack);
      expect(ack).toHaveBeenCalledOnce();
      expect(journal.media.cancelled(command.attemptId)).toBe(true);
      await vi.waitFor(() => expect(broker.consumeMedia).toHaveBeenCalledTimes(2));
      // Aborting the verification does not prove the old PUT ended.
      expect(journal.media.get(command.attemptId)?.phase).toBe('reconciling');
      expect(existsSync(join(directory, `media-${command.attemptId}`, 'audio.wav'))).toBe(true);
      verify.mockRestore();
      await onControl!(control('recover'), () => {});
      await vi.waitFor(() => {
        expect(journal.media.get(command.attemptId)?.phase).toBe('cancelled');
        expect(existsSync(join(directory, `media-${command.attemptId}`))).toBe(false);
      });
    } finally {
      stop.abort();
      await runtime;
    }
  });
  it('retains failures for 24 hours from failure and sweeps only known terminal copies', async () => {
    const { worker, command, journal, directory } = fixture(async () => {
      throw new Error('WORKER_INTERRUPTED');
    });
    const now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
    await worker.handle(command, () => {});
    const failed = journal.media.get(command.attemptId)!;
    expect(failed.failedAt).toBe(now);
    failed.startedAt = now - 2 * 24 * 60 * 60 * 1000;
    journal.media.save(failed);
    const unknownCommand = {
      ...command,
      jobId: randomUUID(),
      messageId: randomUUID(),
      attemptId: randomUUID(),
    };
    const unknown = journal.media.accept(unknownCommand);
    unknown.phase = 'reconciling';
    unknown.unknownCode = 'UPLOAD_UNKNOWN';
    journal.media.save(unknown);
    const { MediaFiles } = await import('../src/adapters/media-files.ts');
    await new MediaFiles(directory, unknownCommand.attemptId).write('keep.txt', 'unknown');
    clock.mockReturnValue(now + 24 * 60 * 60 * 1000 - 1);
    await worker.cleanupExpired();
    expect(journal.media.get(command.attemptId)?.cleaned).not.toBe(true);
    clock.mockReturnValue(now + 24 * 60 * 60 * 1000);
    await worker.cleanupExpired();
    expect(journal.media.get(command.attemptId)?.cleaned).toBe(true);
    expect(existsSync(join(directory, `media-${command.attemptId}`))).toBe(false);
    expect(existsSync(join(directory, `media-${unknownCommand.attemptId}`, 'keep.txt'))).toBe(true);
    expect(journal.media.get(unknownCommand.attemptId)?.phase).toBe('reconciling');
  });
  it('starts a conservative retention window for older failed journal entries without failedAt', async () => {
    const { worker, command, journal } = fixture(async () => {
      throw new Error('INPUT_INVALID');
    });
    await worker.handle(command, () => {});
    const failed = journal.media.get(command.attemptId)!;
    delete failed.failedAt;
    failed.startedAt = Date.now() - 2 * 24 * 60 * 60 * 1000;
    journal.media.save(failed);
    const now = Date.now();
    vi.spyOn(Date, 'now').mockReturnValue(now);
    await worker.cleanupExpired();
    expect(journal.media.get(command.attemptId)).toMatchObject({ failedAt: now });
    expect(journal.media.get(command.attemptId)?.cleaned).not.toBe(true);
  });
  it('cleans an expired known failure on the online runtime timer without reconnecting', async () => {
    const { command, worker, journal, store, directory, slots, stop } = fixture(async () => {
      throw new Error('INPUT_INVALID');
    });
    await worker.handle(command, () => {});
    const now = Date.now();
    const failed = journal.media.get(command.attemptId)!;
    failed.failedAt = now - 24 * 60 * 60 * 1000 + 60_000;
    journal.media.save(failed);
    vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
    vi.setSystemTime(now);
    const ready = Promise.withResolvers<void>();
    let consumers = 0;
    const broker = {
      publishMedia: async () => {},
      consumeMediaControl: vi.fn(async () => {}),
      consumeMedia: vi.fn(async () => {
        if (++consumers === 2) ready.resolve();
      }),
      closed: () => new Promise<void>(() => {}),
      close: vi.fn(async () => {}),
    };
    const connect = vi.spyOn(Broker, 'connect').mockResolvedValue(broker as unknown as Broker);
    const runtime = runMediaRuntime(
      { url: 'amqp://unused', userId: 'b', expectedUserId: 'a', directory },
      store,
      journal,
      execute,
      stop.signal,
      slots,
    );
    try {
      await ready.promise;
      await vi.advanceTimersByTimeAsync(59_999);
      expect(journal.media.get(command.attemptId)?.cleaned).not.toBe(true);
      await vi.advanceTimersByTimeAsync(1);
      // Directory removal uses real filesystem I/O; let the online sweep finish.
      await vi.waitFor(() => expect(journal.media.get(command.attemptId)?.cleaned).toBe(true));
      expect(existsSync(join(directory, `media-${command.attemptId}`))).toBe(false);
      expect(connect).toHaveBeenCalledOnce();
    } finally {
      stop.abort();
      await runtime;
    }
  });
  it('ACKs a slow online recover so the next prefetch-one control can persist cancellation', async () => {
    const { worker, command, control, journal, store, directory, slots, publisher } = fixture();
    store.unknown = true;
    await worker.handle(command, () => {});
    const entered = Promise.withResolvers<void>();
    const verify = vi
      .spyOn(store, 'verifyMedia')
      .mockImplementation(async (_key, _etag, _size, _sha, signal) => {
        entered.resolve();
        await new Promise<void>((_resolve, reject) => {
          signal!.addEventListener('abort', () => reject(signal!.reason), { once: true });
        });
        return true;
      });
    const recoverAck = vi.fn();
    await worker.control(control('recover'), recoverAck);
    await entered.promise;
    expect(recoverAck).toHaveBeenCalledOnce();
    await worker.control(control('recover'), () => {});
    expect(verify).toHaveBeenCalledOnce();
    // Delivery of the next message is allowed only after the recover handler/ACK returned.
    const cancelAck = vi.fn();
    await worker.control(control(), cancelAck);
    expect(cancelAck).toHaveBeenCalledOnce();
    expect(journal.media.cancelled(command.attemptId)).toBe(true);
    await worker.close();
    expect(journal.media.get(command.attemptId)?.phase).toBe('reconciling');
    expect(existsSync(join(directory, `media-${command.attemptId}`, 'audio.wav'))).toBe(true);
    verify.mockRestore();
    // No control redelivery is needed: startup scans the original persisted attempt.
    const restarted = new MediaWorker(
      store,
      publisher,
      journal,
      directory,
      execute,
      new AbortController().signal,
      slots,
    );
    await restarted.recover();
    expect(journal.media.get(command.attemptId)?.phase).toBe('cancelled');
    expect(store.puts).toHaveLength(1);
    expect(existsSync(join(directory, `media-${command.attemptId}`))).toBe(false);
  });
  it('waits for an ACKed background recovery to drain before closing', async () => {
    const { worker, command, control, store, journal } = fixture();
    store.unknown = true;
    await worker.handle(command, () => {});
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<boolean>();
    vi.spyOn(store, 'verifyMedia').mockImplementation(async () => {
      entered.resolve();
      return release.promise;
    });
    await worker.control(control('recover'), () => {});
    await entered.promise;
    let closed = false;
    const closing = worker.close().then(() => {
      closed = true;
    });
    await Promise.resolve();
    expect(closed).toBe(false);
    release.resolve(true);
    await closing;
    expect(closed).toBe(true);
    expect(journal.media.get(command.attemptId)?.uploads['audio.wav']?.state).toBe('intent');
    expect(journal.media.get(command.attemptId)?.phase).toBe('reconciling');
  });
  it('propagates an ACKed recovery journal failure and stops admission', async () => {
    const failure = vi.fn();
    const { worker, command, control, store, journal } = fixture(execute, failure);
    store.unknown = true;
    await worker.handle(command, () => {});
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<boolean>();
    vi.spyOn(store, 'verifyMedia').mockImplementation(async () => {
      entered.resolve();
      return release.promise;
    });
    const ack = vi.fn();
    await worker.control(control('recover'), ack);
    await entered.promise;
    const error = new Error('JOURNAL_MEDIA_WRITE_FAILED');
    vi.spyOn(journal.media, 'saveUpload').mockImplementation(() => {
      throw error;
    });
    release.resolve(true);
    await vi.waitFor(() => expect(failure).toHaveBeenCalledWith(error));
    expect(ack).toHaveBeenCalledOnce();
    await expect(worker.handle(command, () => {})).rejects.toThrow('WORKER_NOT_READY');
    await expect(worker.close()).rejects.toBe(error);
  });
});

it('cancels a recovery waiting for a slot without stopping the unrelated running attempt', async () => {
  const secondJob = randomUUID();
  const stoppedRound = vi.fn((error: unknown) => stop.abort(error));
  const actual: MediaExecutor = async (command, context) => {
    if (command.jobId === secondJob) {
      await context.run({
        id: 'hold-real-encode',
        tool: 'ffmpeg',
        args: ['-v', 'error', '-re', '-f', 'lavfi', '-i', 'sine=duration=2.5', '-f', 'null', '-'],
      });
    }
    return execute(command, context);
  };
  const { worker, journal, store, command, control, slots, stop } = fixture(actual, stoppedRound);
  store.unknown = true;
  await worker.handle(command, () => {});
  expect(journal.media.get(command.attemptId)).toMatchObject({
    phase: 'reconciling',
    unknownCode: 'UPLOAD_UNKNOWN',
  });
  const second = { ...command, jobId: secondJob, messageId: randomUUID(), attemptId: randomUUID() };
  const ack = vi.fn();
  const running = worker.handle(second, ack);
  void running.catch(() => {});
  try {
    await vi.waitFor(() =>
      expect(journal.media.get(second.attemptId)?.steps['hold-real-encode']?.state).toBe('running'),
    );
    const waiter = vi.spyOn(slots, 'waitForOutputRecovery');
    await worker.control(control('recover'), () => {});
    expect(waiter).toHaveBeenCalledOnce();
    expect(slots.available('encode')).toBe(false);
    await worker.control(control(), () => {});
    await running;
    expect(ack).toHaveBeenCalledOnce();
    expect(stoppedRound).not.toHaveBeenCalled();
    expect(stop.signal.aborted).toBe(false);
    expect(journal.media.get(command.attemptId)).toMatchObject({
      phase: 'reconciling',
      unknownCode: 'UPLOAD_UNKNOWN',
      uploads: { 'audio.wav': { state: 'intent' } },
    });
    expect(journal.media.cancelled(command.attemptId)).toBe(true);
    expect(journal.media.get(second.attemptId)).toMatchObject({
      phase: 'succeeded',
      steps: { 'hold-real-encode': { state: 'complete', exitCode: 0 } },
    });
    expect(store.puts.filter((key) => key.includes(command.attemptId))).toHaveLength(1);
  } finally {
    await worker.close();
  }
});
