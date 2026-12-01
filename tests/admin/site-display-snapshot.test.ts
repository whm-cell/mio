import { expect, it, vi } from 'vitest';
import type { SiteDisplaySettings } from '../../src/admin/contracts.ts';
import {
  createSiteDisplaySnapshot,
  validateSiteDisplayUpdate,
} from '../../src/admin/site-display.ts';

const hidden = { imageUrl: null, isEnabled: false };
const initial = {
  revision: 0,
  banner: hidden,
  communityQr: hidden,
  updatedBy: null,
  updatedAt: null,
};
const saved = {
  ...initial,
  revision: 1,
  banner: { imageUrl: 'https://cdn.example.com/live.png', isEnabled: true },
};

it('accepts public CDN URLs, normalized public literal addresses and the length boundary', () => {
  const prefix = 'https://cdn.example.com/';
  for (const imageUrl of [
    'https://cdn.example.com/site/banner%20one.png?size=640x200&mode=crop',
    'HTTPS://IMG.EXAMPLE.COM/站点.png',
    'https://cdn.example.com./fallback.png',
    'https://ai./banner.png',
    'https://8.8.8.8/image',
    'https://192.0.0.9/image',
    'https://192.0.0.10/image',
    'https://[2606:4700:4700::1111]/image',
    'https://[::ffff:8.8.8.8]/image',
    'https://[64:ff9b::808:808]/image',
    prefix + 'a'.repeat(2048 - prefix.length),
  ]) {
    const banner = { imageUrl, isEnabled: true };
    expect(validateSiteDisplayUpdate({ expectedRevision: 0, banner, communityQr: hidden })).toEqual(
      {
        expectedRevision: 0,
        banner,
        communityQr: hidden,
      },
    );
  }
});

it('rejects malformed URLs, local hostnames, normalized nonpublic addresses and raw whitespace or controls', () => {
  for (const imageUrl of [
    '',
    'https://',
    'https:///cdn.example.com/image',
    'https://cdn.example.com/\\image',
    'javascript:alert(1)',
    'data:image/png;base64,abc',
    'blob:https://cdn.example.com/image',
    'https://cdn.example.com/' + 'z'.repeat(2048),
    ' https://cdn.example.com/image',
    'https://cdn.example.com/image\n',
    'https://cdn.example.com/a b',
    'https://cdn.example.com/a\u0001b',
    'https://cdn.example.com/a\u007fb',
    'https://user:pass@cdn.example.com/image',
    'https://@cdn.example.com/image',
    'https://localhost/image',
    'https://localhost./image',
    'https://x.LOCALHOST./image',
    'https://localhost.localdomain/image',
    'https://router/image',
    'https://router.home.arpa/image',
    'https://printer.local/image',
    'https://foo.internal/image',
    'https://0x7f000001/image',
    'https://127.1/image',
    'https://2130706433/image',
    'https://10.0.0.2/image',
    'https://172.16.0.2/image',
    'https://192.168.0.2/image',
    'https://169.254.1.1/image',
    'https://100.64.1.1/image',
    'https://0.0.0.0/image',
    'https://[::1]/image',
    'https://[::ffff:127.0.0.1]/image',
    'https://[::ffff:c0a8:101]/image',
    'https://[fd00::1]/image',
    'https://[fe80::1]/image',
    'https://[64:ff9b::a00:1]/image',
  ]) {
    expect(
      () =>
        validateSiteDisplayUpdate({
          expectedRevision: 0,
          banner: { imageUrl, isEnabled: false },
          communityQr: hidden,
        }),
      JSON.stringify(imageUrl),
    ).toThrow('ADMIN_INPUT_INVALID');
  }
});

it('uses fresh immutable values, polls other instances and expires at the five-second boundary after failed refresh', async () => {
  vi.useFakeTimers();
  const readSiteDisplaySettings = vi.fn(async () => saved);
  const store = {
    initialSiteDisplay: { settings: initial, readAt: Date.now() },
    readSiteDisplaySettings,
  };
  const writer = createSiteDisplaySnapshot(store);
  const peer = createSiteDisplaySnapshot(store);
  try {
    for (let i = 0; i < 20; i++) expect(peer.get()).toEqual(initial);
    expect(readSiteDisplaySettings).not.toHaveBeenCalled();
    writer.save(saved);
    expect(writer.get()).toEqual(saved);
    expect(peer.get()).toEqual(initial);
    expect(Object.isFrozen(writer.get())).toBe(true);
    expect(Object.isFrozen(writer.get()?.banner)).toBe(true);
    await vi.advanceTimersByTimeAsync(999);
    expect(peer.get()).toEqual(initial);
    await vi.advanceTimersByTimeAsync(1);
    expect(peer.get()).toEqual(saved);
    expect(readSiteDisplaySettings).toHaveBeenCalledTimes(2);
    readSiteDisplaySettings.mockRejectedValue(new Error('fixture offline'));
    await vi.advanceTimersByTimeAsync(4999);
    expect(peer.get()).toEqual(saved);
    await vi.advanceTimersByTimeAsync(1);
    expect(peer.get()).toBeNull();
    expect(writer.get()).toBeNull();
    readSiteDisplaySettings.mockResolvedValue({ ...saved, revision: 2 });
    await vi.advanceTimersByTimeAsync(1000);
    expect(peer.get()?.revision).toBe(2);
  } finally {
    await peer.close();
    await writer.close();
    vi.useRealTimers();
  }
});

it('never replaces a committed snapshot with a delayed older version', async () => {
  vi.useFakeTimers();
  const deferred = Promise.withResolvers<SiteDisplaySettings>();
  const readSiteDisplaySettings = vi.fn(() => deferred.promise);
  const snapshot = createSiteDisplaySnapshot({
    initialSiteDisplay: { settings: initial, readAt: Date.now() },
    readSiteDisplaySettings,
  });
  try {
    const interruptedByWrite = snapshot.refresh();
    await vi.advanceTimersByTimeAsync(1000);
    snapshot.save(saved);
    await vi.advanceTimersByTimeAsync(3000);
    expect(readSiteDisplaySettings).toHaveBeenCalledTimes(1);
    deferred.resolve(initial);
    expect(await interruptedByWrite).toEqual(saved);
    await vi.advanceTimersByTimeAsync(1999);
    expect(snapshot.get()).toEqual(saved);
    await vi.advanceTimersByTimeAsync(1);
    expect(snapshot.get()).toBeNull();
  } finally {
    await snapshot.close();
    vi.useRealTimers();
  }
});

it('anchors hydration and slow refresh at read start and drains an in-flight read on close', async () => {
  vi.useFakeTimers();
  const deferred = Promise.withResolvers<SiteDisplaySettings>();
  const readSiteDisplaySettings = vi.fn(() => deferred.promise);
  const snapshot = createSiteDisplaySnapshot({
    initialSiteDisplay: { settings: initial, readAt: Date.now() - 5000 },
    readSiteDisplaySettings,
  });
  try {
    expect(snapshot.get()).toBeNull();
    const refresh = snapshot.refresh();
    await vi.advanceTimersByTimeAsync(5000);
    expect(readSiteDisplaySettings).toHaveBeenCalledOnce();
    deferred.resolve(saved);
    await refresh;
    expect(snapshot.get()).toBeNull();

    const pending = Promise.withResolvers<SiteDisplaySettings>();
    readSiteDisplaySettings.mockReturnValue(pending.promise);
    await vi.advanceTimersByTimeAsync(1000);
    const finished = vi.fn();
    const closing = snapshot.close().then(finished);
    await Promise.resolve();
    expect(snapshot.get()).toBeNull();
    expect(finished).not.toHaveBeenCalled();
    await expect(snapshot.refresh()).rejects.toMatchObject({
      status: 503,
      code: 'SITE_DISPLAY_UNAVAILABLE',
    });
    pending.resolve({ ...saved, revision: 2 });
    await closing;
    expect(snapshot.get()).toBeNull();
    const calls = readSiteDisplaySettings.mock.calls.length;
    await vi.advanceTimersByTimeAsync(5000);
    expect(readSiteDisplaySettings).toHaveBeenCalledTimes(calls);
  } finally {
    await snapshot.close();
    vi.useRealTimers();
  }
});
