import { describe, expect, it, vi } from 'vitest';
import {
  DownloadError,
  downloadFilename,
  parseDownloadSource,
  parseManifestSources,
} from '../../src/asset-library/download-contracts.ts';
import { assignDownloadPaths } from '../../src/asset-library/download-paths.ts';
import type { DownloadPathNode } from '../../src/asset-library/download-paths.ts';

const uuid = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const history = { kind: 'generation_history', historyId: uuid } as const;
const personal = { kind: 'personal_library', libraryItemId: uuid } as const;
const directory = { kind: 'personal_folder', folderId: uuid } as const;
const folder = (id: string, name: string, parentId: string | null = null): DownloadPathNode => ({
  kind: 'folder',
  id,
  parentId,
  name,
});
const file = (id: string, name: string, parentId: string | null = null): DownloadPathNode => ({
  kind: 'file',
  id,
  parentId,
  name,
  contentType: 'image/png',
});

function unavailable(nodes: DownloadPathNode[]) {
  expect(() => assignDownloadPaths(nodes)).toThrow(DownloadError);
  expect(() => assignDownloadPaths(nodes)).toThrow(
    expect.objectContaining({ status: 409, code: 'DOWNLOAD_SOURCE_UNAVAILABLE' }),
  );
}

describe('download contracts', () => {
  it('accepts the existing file sources and strict folder selections without deduplicating', () => {
    expect(parseDownloadSource(history)).toEqual(history);
    expect(parseDownloadSource(personal)).toEqual(personal);
    expect(parseManifestSources({ sources: [history, personal, directory, history] })).toEqual([
      history,
      personal,
      directory,
      history,
    ]);
    expect(parseManifestSources({ sources: Array(100).fill(directory) })).toHaveLength(100);
  });

  it('canonicalizes uppercase UUIDv4 IDs for every source kind', () => {
    const upper = uuid.toUpperCase();
    expect(parseDownloadSource({ kind: 'generation_history', historyId: upper })).toEqual(history);
    expect(parseDownloadSource({ kind: 'personal_library', libraryItemId: upper })).toEqual(
      personal,
    );
    expect(
      parseManifestSources({
        sources: [
          { kind: 'generation_history', historyId: upper },
          { kind: 'personal_library', libraryItemId: upper },
          { kind: 'personal_folder', folderId: upper },
        ],
      }),
    ).toEqual([history, personal, directory]);
  });

  it.each([
    null,
    [],
    {},
    { sources: [] },
    { sources: Array(101).fill(history) },
    { sources: Array(1) },
    { sources: [null] },
    { sources: 'invalid' },
    { sources: [history], owner: 'owner' },
    { sources: [{ ...history, assetId: uuid }] },
    { sources: [{ ...directory, path: '../outside' }] },
    { sources: [{ kind: 'personal_folder', folderId: null }] },
    { sources: [{ kind: 'personal_folder', folderId: 'root' }] },
    { sources: [{ kind: 'personal_folder', folderId: uuid.replace('-4ccc-', '-1ccc-') }] },
    { sources: [{ kind: 'personal_folder', folderId: uuid.replace('-8ddd-', '-7ddd-') }] },
    { sources: [{ kind: 'generation_history', libraryItemId: uuid }] },
    { sources: [{ kind: 'asset', assetId: uuid }] },
  ])('rejects malformed or additional manifest fields (%j)', (value) => {
    expect(() => parseManifestSources(value)).toThrow(
      expect.objectContaining({ status: 400, code: 'BODY_INVALID' }),
    );
  });

  it.each([
    directory,
    null,
    [],
    {},
    { ...history, url: 'https://invalid.test' },
    { kind: 'generation_history', historyId: uuid + '/' },
  ])('keeps resolve restricted to exact file source shapes (%j)', (value) => {
    expect(() => parseDownloadSource(value)).toThrow(
      expect.objectContaining({ status: 400, code: 'BODY_INVALID' }),
    );
  });

  it.each([
    ['中文副本', 'video/mp4', '中文副本.mp4'],
    ['第二名字.txt', 'video/mp4', '第二名字.mp4'],
    ['Photo.JPEG', 'image/jpeg', 'Photo.jpeg'],
    [' ../CON.exe ', 'video/mp4', '_CON.mp4'],
    ['..', 'image/png', '文件.png'],
    ['a/b\\c\u0000.png', 'image/png', 'a_b_c_.png'],
    ['a\ud800.png', 'image/png', 'a\ufffd.png'],
    ['e\u0301.png', 'image/png', 'e\u0301.png'],
  ])('preserves the existing filename behavior for %j', (label, contentType, expected) => {
    expect(downloadFilename(label, contentType)).toBe(expected);
  });

  it('rejects unsupported MIME types and oversized labels with the existing typed error', () => {
    for (const [label, mime] of [
      ['a', 'text/plain'],
      ['x'.repeat(4097), 'image/png'],
    ]) {
      expect(() => downloadFilename(label!, mime!)).toThrow(
        expect.objectContaining({ status: 409, code: 'DOWNLOAD_SOURCE_UNAVAILABLE' }),
      );
    }
  });
});

describe('manifest paths', () => {
  it('preserves empty folders and ten directory levels with relative slash-terminated paths', () => {
    const nodes: DownloadPathNode[] = [folder('empty', '空目录')];
    let parent: string | null = null;
    for (let depth = 1; depth <= 10; depth++) {
      nodes.push(folder(String(depth), `第${depth}层`, parent));
      parent = String(depth);
    }
    nodes.push(file('leaf', '原件', parent));
    const paths = assignDownloadPaths(nodes);
    expect(paths.get('empty')).toBe('空目录/');
    expect(paths.get('leaf')).toBe(
      Array.from({ length: 10 }, (_, i) => `第${i + 1}层`).join('/') + '/原件.png',
    );
    expect(paths.size).toBe(nodes.length);
    expect(assignDownloadPaths([])).toEqual(new Map());
  });

  it('normalizes NFC and case-folds Unicode conflicts across files and directories', () => {
    const paths = assignDownloadPaths([
      folder('b', 'e\u0301.png'),
      file('a', 'é.png'),
      file('c', 'STRASSE.png'),
      file('d', 'Straße.png'),
      folder('e', 'Σ'),
      folder('f', 'ς'),
      folder('g', 'σ'),
    ]);
    expect(paths.get('b')).toBe('é.png/');
    expect(paths.get('a')).toBe('é (2).png');
    expect(paths.get('c')).toBe('STRASSE.png');
    expect(paths.get('d')).toBe('Straße (2).png');
    expect(paths.get('e')).toBe('Σ/');
    expect(paths.get('f')).toBe('ς (2)/');
    expect(paths.get('g')).toBe('σ (3)/');
    for (const path of paths.values()) expect(path).toBe(path.normalize('NFC'));
  });

  it('reserves original sibling names before numbering duplicates, including other node kinds', () => {
    const paths = assignDownloadPaths([
      file('a', 'foo.png'),
      file('b', 'foo.png'),
      file('c', 'foo (2).png'),
      folder('d', 'FOO (3).png'),
      folder('e', 'bar'),
      folder('f', 'bar'),
      folder('g', 'bar (2)'),
    ]);
    expect(paths.get('a')).toBe('foo.png');
    expect(paths.get('b')).toBe('foo (4).png');
    expect(paths.get('c')).toBe('foo (2).png');
    expect(paths.get('d')).toBe('FOO (3).png/');
    expect(paths.get('e')).toBe('bar/');
    expect(paths.get('f')).toBe('bar (3)/');
    expect(paths.get('g')).toBe('bar (2)/');
  });

  it('removes traversal, absolute paths, controls, bidi, invalid Unicode and device names', () => {
    const labels = [
      '../../etc/passwd',
      '/absolute',
      'C:\\system\\file',
      '..',
      ' . ',
      'CON',
      'con.txt',
      'NUL.tar.gz',
      'COM1',
      'LPT9.png',
      'COM¹',
      'CONIN$',
      'a\u0000\u0085\u202e\u2066\u200b\n/b',
      'a\ud800',
      '<>"|?*',
      '. hidden .',
    ];
    const paths = assignDownloadPaths(
      labels.flatMap((label, i) => [folder(`folder-${i}`, label), file(`file-${i}`, label)]),
    );
    for (const path of paths.values()) {
      const leaf = path.replace(/\/$/u, '');
      expect(leaf).not.toMatch(/[\p{Cc}\p{Cf}/\\:<>"|?*\ud800-\udfff]/u);
      expect(leaf).not.toMatch(/^[.\s]|[.\s]$/u);
      expect(leaf).not.toMatch(/^(CON|PRN|AUX|NUL|COM[1-9¹²³]|LPT[1-9¹²³]|CONIN\$)(?:\.|$)/iu);
      expect(leaf.length).toBeGreaterThan(0);
      expect(Buffer.byteLength(leaf)).toBeLessThanOrEqual(255);
    }
    expect(paths.get('folder-0')).toBe('_.._etc_passwd/');
    expect(paths.get('folder-5')).toBe('_CON/');
    expect(paths.get('file-6')).toBe('_con (2).png');
    expect(paths.get('folder-15')).toBe('hidden/');
  });

  it('shares the conflict namespace after sanitizing separators and file suffixes', () => {
    const paths = assignDownloadPaths([
      folder('a', 'a/b'),
      folder('b', 'a\\b'),
      folder('c', 'movie.mp4'),
      { kind: 'file', id: 'd', parentId: null, name: 'movie.txt', contentType: 'video/mp4' },
      folder('e', 'a_b', 'a'),
    ]);
    expect(paths.get('a')).toBe('a_b/');
    expect(paths.get('b')).toBe('a_b (2)/');
    expect(paths.get('c')).toBe('movie.mp4/');
    expect(paths.get('d')).toBe('movie (2).mp4');
    expect(paths.get('e')).toBe('a_b/a_b/');
  });

  it('fits long Unicode components and numbered MIME suffixes into 255 UTF-8 bytes', () => {
    const long = '景😀'.repeat(100);
    const nodes = [folder('a', long), folder('b', long), file('c', long), file('d', long)];
    const paths = assignDownloadPaths(nodes);
    expect(paths.get('b')).toMatch(/ \(2\)\/$/u);
    expect(paths.get('c')).toMatch(/\.png$/u);
    expect(paths.get('d')).toMatch(/ \(2\)\.png$/u);
    const leaves = [...paths.values()].map((path) => path.replace(/\/$/u, ''));
    expect(new Set(leaves).size).toBe(nodes.length);
    for (const leaf of leaves) {
      expect(Buffer.byteLength(leaf)).toBeLessThanOrEqual(255);
      expect(leaf.isWellFormed()).toBe(true);
    }
  });

  it('reserves names after 255-byte clipping and MIME normalization', () => {
    const stem = 'a'.repeat(251);
    const original = 'a'.repeat(247) + ' (2).png';
    const paths = assignDownloadPaths([
      file('a', stem + 'x'),
      file('b', stem + 'y'),
      file('c', original),
    ]);
    expect(paths.get('a')).toBe(stem + '.png');
    expect(paths.get('b')).toBe('a'.repeat(247) + ' (3).png');
    expect(paths.get('c')).toBe(original);
    expect(Buffer.byteLength(paths.get('b')!)).toBe(255);
  });

  it('sorts siblings by normalized name, folder/file kind and ID, independently of input order', () => {
    const nodes = Object.freeze(
      [
        folder('z', 'é'),
        folder('a', 'e\u0301'),
        folder('root', 'A'),
        file('c', 'z', 'root'),
        folder('b', 'B', 'root'),
        file('d', 'a', 'root'),
        file('leaf', 'data', 'a'),
        folder('empty', 'empty', 'z'),
        folder('kind-folder', 'same.png'),
        file('kind-file', 'same.png'),
      ].map((node) => Object.freeze(node)),
    );
    const expected = [...assignDownloadPaths(nodes)];
    expect(assignDownloadPaths(nodes).get('a')).toBe('é/');
    expect(assignDownloadPaths(nodes).get('z')).toBe('é (2)/');
    expect(assignDownloadPaths(nodes).get('kind-folder')).toBe('same.png/');
    expect(assignDownloadPaths(nodes).get('kind-file')).toBe('same (2).png');
    expect(expected.slice(0, 5).map(([id]) => id)).toEqual([
      'root',
      'kind-folder',
      'kind-file',
      'a',
      'z',
    ]);
    expect([...assignDownloadPaths([...nodes].reverse())]).toEqual(expected);
    for (let offset = 1; offset < nodes.length; offset++) {
      expect([...assignDownloadPaths([...nodes.slice(offset), ...nodes.slice(0, offset)])]).toEqual(
        expected,
      );
    }
  });

  it.each([
    [folder('a', 'missing', 'absent')],
    [file('a', 'file'), folder('b', 'child', 'a')],
    [folder('a', 'one'), folder('a', 'duplicate')],
    [folder('', 'empty ID')],
    [folder('a', 'self', 'a')],
    [folder('a', 'cycle', 'b'), folder('b', 'cycle', 'a')],
    [folder('root', 'valid'), folder('a', 'cycle', 'b'), folder('b', 'cycle', 'a')],
  ])('rejects malformed parent graphs instead of dropping nodes (%j)', (...nodes) => {
    unavailable(nodes);
  });

  it('allocates 5000 colliding siblings without dropping files or stealing reserved names', () => {
    const nodes = Array.from({ length: 4999 }, (_, i) => file(String(i).padStart(4, '0'), 'same'));
    nodes.push(file('reserved', 'same (2).png'));
    const paths = assignDownloadPaths(nodes);
    expect(paths.size).toBe(5000);
    expect(new Set(paths.values()).size).toBe(5000);
    expect(paths.get('0000')).toBe('same.png');
    expect(paths.get('0001')).toBe('same (3).png');
    expect(paths.get('4998')).toBe('same (5000).png');
    expect(paths.get('reserved')).toBe('same (2).png');
  });

  it('recalculates shared numbering families at digit-width transitions and reserves names', () => {
    const prefix = 'a'.repeat(246);
    const nodes: DownloadPathNode[] = [folder('reserved', prefix + ' (10).png')];
    for (const group of ['A', 'B']) {
      for (let i = 0; i < 12; i++) {
        const name = prefix + group + String(i).padStart(4, '0');
        nodes.push(file(`${group}-${i}-0`, name), file(`${group}-${i}-1`, name));
      }
    }
    const paths = assignDownloadPaths(nodes);
    expect(paths.get('reserved')).toBe(prefix + ' (10).png/');
    expect(paths.get('A-0-1')).toBe(prefix + 'A (2).png');
    expect(paths.get('A-7-1')).toBe(prefix + 'A (9).png');
    expect(paths.get('A-8-1')).toBe(prefix + ' (11).png');
    expect(paths.get('A-11-1')).toBe(prefix + ' (14).png');
    expect(paths.get('B-0-1')).toBe(prefix + 'B (2).png');
    expect(paths.get('B-7-1')).toBe(prefix + 'B (9).png');
    expect(paths.get('B-8-1')).toBe(prefix + ' (15).png');
    expect(paths.get('B-11-1')).toBe(prefix + ' (18).png');
    expect([...assignDownloadPaths(nodes.slice().reverse())]).toEqual([...paths]);
  });

  it('bounds normalization work when distinct long names converge after numbering', () => {
    const nodes: DownloadPathNode[] = [folder('root', 'root')];
    for (let i = 0; i < 2499; i++) {
      const name = 'a'.repeat(247) + String(i).padStart(4, '0');
      nodes.push(file(`${i}-0`, name, 'root'), file(`${i}-1`, name, 'root'));
    }
    const normalize = String.prototype.normalize;
    let calls = 0;
    const spy = vi.spyOn(String.prototype, 'normalize').mockImplementation(function (
      this: string,
      form?: string,
    ) {
      // Abort pathological work rather than relying on a machine-dependent timeout.
      if (++calls > 100_000) throw new Error('NORMALIZATION_BUDGET_EXCEEDED: ' + calls);
      return normalize.call(this, form);
    });
    try {
      const paths = assignDownloadPaths(nodes);
      expect(paths.size).toBe(4999);
      expect(new Set(paths.values()).size).toBe(4999);
      for (const i of [0, 7, 8, 97, 98, 997, 998, 2498]) {
        const number = i + 2;
        const leaf = 'a'.repeat(248 - String(number).length) + ` (${number}).png`;
        expect(paths.get(`${i}-1`)).toBe('root/' + leaf);
        expect(Buffer.byteLength(leaf)).toBe(255);
      }
      expect(calls).toBeLessThanOrEqual(100_000);
    } finally {
      spy.mockRestore();
      console.info('Converged sibling normalization calls:', calls);
    }
  });
});
