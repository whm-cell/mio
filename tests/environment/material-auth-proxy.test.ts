import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { expect, it, onTestFinished } from 'vitest';
import { createLocalEnvironment } from '../../scripts/service/local-environment.ts';

const callback = '/api/v1/materials/auth-sessions/11111111-1111-4111-8111-111111111111/complete';

it.each([
  { name: 'dev', materials: true, mode: 'normal' },
  { name: 'dev', materials: true, mode: 'signal' },
  { name: 'dev', materials: true, mode: 'failure' },
  { name: 'dev', materials: true, mode: 'busy' },
  { name: 'dev', materials: true, mode: 'same-port' },
  { name: 'dev', materials: true, mode: 'wrong-host' },
  { name: 'dev', materials: false, mode: 'normal' },
  { name: 'test', materials: true, mode: 'normal' },
] as const)(
  'manages material auth proxy during $name start (materials=$materials, $mode)',
  async ({ name, materials, mode }) => {
    const root = await mkdtemp(join(tmpdir(), 'mio-auth-proxy-'));
    onTestFinished(() => rm(root, { recursive: true, force: true }));
    const api = createServer((req, res) => res.end(req.url));
    api.listen(0, '127.0.0.1');
    await once(api, 'listening');
    onTestFinished(() => new Promise<void>((done) => api.close(() => done())));
    const address = api.address();
    if (!address || typeof address === 'string') throw new Error('missing API fixture port');
    await createLocalEnvironment(name, root);
    const file = join(root, name === 'dev' ? '.env' : '.env.test');
    const settings = (await readFile(file, 'utf8'))
      .replace(/^MIO_HOST=.*$/m, mode === 'wrong-host' ? 'MIO_HOST=::1' : 'MIO_HOST=127.0.0.1')
      .replace(/^MIO_PORT=.*$/m, `MIO_PORT=${mode === 'same-port' ? 8080 : address.port}`);
    await writeFile(file, settings + (materials ? 'MIO_MATERIALS_ENABLED=true\n' : ''));
    await mkdir(join(root, 'dist'));
    await writeFile(join(root, 'dist/plugin.js'), '');
    await mkdir(join(root, 'scripts/service'), { recursive: true });
    await writeFile(
      join(root, 'scripts/service/start.ts'),
      `if ('${mode}' === 'signal') {
       const timeout = setTimeout(() => process.exit(2), 5000);
       process.once('SIGTERM', () => { clearTimeout(timeout); console.log('API_STOPPED'); });
     }
     console.log('API_STARTED');
     process.exitCode = '${mode}' === 'failure' ? 1 : 0;`,
    );

    // Check the real requested bind address but use an isolated port even if dev is running.
    const hook = `import { Server } from 'node:http';
    const listen = Server.prototype.listen;
    Server.prototype.listen = function (port, host) {
      if (port !== 8080 || host !== '127.0.0.1') throw new Error('wrong proxy listener');
      return listen.call(this, ${mode === 'busy' ? address.port : 0}, host);
    };`;
    const child = spawn(
      process.execPath,
      [
        '--import',
        `data:text/javascript;base64,${Buffer.from(hook).toString('base64')}`,
        resolve('scripts/service/local.ts'),
        name,
        'start',
      ],
      { cwd: root, stdio: ['ignore', 'pipe', 'pipe'], timeout: 8000 },
    );
    const closed = once(child, 'close');
    let logs = '';
    let proxy = '';
    child.stderr.on('data', (chunk: Buffer) => (logs += chunk.toString()));
    try {
      for await (const line of createInterface({ input: child.stdout })) {
        logs += line;
        if (line.startsWith('{"event":"MATERIAL_AUTH_PROXY_READY"'))
          proxy = JSON.parse(line).origin;
        if (line === 'API_STARTED' && mode === 'signal') {
          const url = callback + '?bytedToken=synthetic-token&resultCode=10000';
          expect(await (await fetch(proxy + url)).text()).toBe(url);
          expect((await fetch(proxy + '/api/v1/admin/settings/global')).status).toBe(404);
          child.kill('SIGTERM');
        }
      }
      const [code] = await closed;
      expect(code, logs).toBe(mode === 'normal' ? 0 : 1);
    } finally {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill('SIGTERM');
        await closed;
      }
    }
    expect(logs).not.toContain('synthetic-token');
    if (mode === 'busy' || mode === 'same-port' || mode === 'wrong-host') {
      expect(logs).toContain(
        mode === 'busy' ? 'MATERIAL_AUTH_PROXY_BUSY: 127.0.0.1:8080' : 'MATERIAL_AUTH_PROXY_TARGET',
      );
      expect(logs).not.toContain('API_STARTED');
      expect(api.listening).toBe(true);
    } else {
      expect(logs).toContain('API_STARTED');
      if (mode === 'signal') expect(logs).toContain('API_STOPPED');
      expect(Boolean(proxy)).toBe(name === 'dev' && materials);
      if (proxy) await expect(fetch(proxy + callback)).rejects.toThrow();
    }
  },
);
