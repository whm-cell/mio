import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { getEnvironmentData, setEnvironmentData, Worker } from 'node:worker_threads';
import { expect, it } from 'vitest';

type ResolutionEntry = {
  name: string;
  scope: 'installation' | 'profile';
  version: string | undefined;
  packageDir: string;
  declarer: string;
};

const bootPackage = '@deepseek-ai/dsh-app-boot';
const persistencePackage = '@deepseek-ai/dsh-session-persistence';

it('resolves every DSH peer from the host installation and preserves persistence error identity', async () => {
  const manifest = JSON.parse(
    await readFile(new URL('../../package.json', import.meta.url), 'utf8'),
  ) as {
    name: string;
    peerDependencies: Record<string, string>;
    devDependencies: Record<string, string>;
  };
  const peerNames = Object.keys({
    ...manifest.peerDependencies,
    ...manifest.devDependencies,
  }).filter(
    (name) =>
      (name.startsWith('@deepseek-ai/') && name !== '@deepseek-ai/dsh') ||
      name === '@earendil-works/pi-ai',
  );
  const installAnchor = createRequire(import.meta.url).resolve('@deepseek-ai/dsh/package.json');
  const requireFromInstall = createRequire(installAnchor);
  const { createRuntimeResolution } = (await import(
    pathToFileURL(requireFromInstall.resolve(bootPackage)).href
  )) as {
    createRuntimeResolution(options: {
      installAnchor: string;
      home: string;
    }): Promise<{ entries: readonly ResolutionEntry[] }>;
  };
  const scratch = await mkdtemp(join(tmpdir(), 'mio-dsh-peers-'));
  try {
    const resolution = await createRuntimeResolution({ installAnchor, home: join(scratch, 'dsh') });
    const entries = new Map(resolution.entries.map((entry) => [entry.name, entry]));
    const peers = await Promise.all(
      peerNames.map(async (name) => {
        const entry = entries.get(name);
        assert(entry?.scope === 'installation', `${name} is absent from the DSH installation`);
        expect(entry.version, name).toBe(manifest.peerDependencies[name]);
        return [name, await realpath(entry.packageDir)] as const;
      }),
    );
    const hostPersistence = entries.get(persistencePackage);
    assert(hostPersistence?.scope === 'installation');
    const hostModule = pathToFileURL(
      createRequire(hostPersistence.declarer).resolve(persistencePackage),
    ).href;

    const linkedRoot = join(scratch, 'plugin');
    const linkedProbe = join(linkedRoot, 'probe.mjs');
    const hostProbe = join(scratch, 'host.mjs');
    await mkdir(linkedRoot);
    await writeFile(
      join(linkedRoot, 'package.json'),
      JSON.stringify({ name: manifest.name, peerDependencies: manifest.peerDependencies }),
    );
    await writeFile(
      linkedProbe,
      `export { SessionPersistenceNotFoundError } from '${persistencePackage}';
export const resolvePeer = (name) => import.meta.resolve(name);
`,
    );
    await writeFile(
      hostProbe,
      `import assert from 'node:assert/strict';
import { realpath } from 'node:fs/promises';
import { isAbsolute, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { workerData } from 'node:worker_threads';

const { SessionPersistenceNotFoundError: HostErr } = await import(workerData.hostModule);
const { SessionPersistenceNotFoundError: LinkedErr, resolvePeer } = await import(workerData.linkedProbe);
assert.strictEqual(HostErr, LinkedErr);
assert(new HostErr('missing-session') instanceof LinkedErr);

for (const [name, hostDirectory] of workerData.peers) {
  const linkedEntry = await realpath(fileURLToPath(resolvePeer(name)));
  const fromHost = relative(hostDirectory, linkedEntry);
  assert(!isAbsolute(fromHost) && fromHost !== '..' && !fromHost.startsWith('..' + sep), name + ' resolved outside the DSH installation');
}
`,
    );

    // The DSH Worker bootstrap installs its ResolutionRouter for real Node imports.
    const bootstrap = requireFromInstall.resolve(
      `${bootPackage}/worker/profile-resolution-bootstrap`,
    );
    const key = `${bootPackage}/profile-resolution`;
    const previous = getEnvironmentData(key);
    setEnvironmentData(key, {
      resolution: { ...resolution, linkedRoots: [{ name: manifest.name, realPath: linkedRoot }] },
    });
    let worker: Worker;
    try {
      worker = new Worker(hostProbe, {
        execArgv: ['--import', pathToFileURL(bootstrap).href],
        workerData: { hostModule, linkedProbe: pathToFileURL(linkedProbe).href, peers },
      });
    } finally {
      setEnvironmentData(key, previous);
    }
    expect(await once(worker, 'exit')).toEqual([0]);
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
});
