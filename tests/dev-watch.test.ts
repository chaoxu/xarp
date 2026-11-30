import { expect, test } from 'vitest';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { dev, staticResponse } from '../lib/editor/server.js';
import { hash } from '../lib/source.js';
import { editing } from '../lib/plugins/index.js';

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
async function fixture(run: (context: any) => Promise<void>) {
  const cwd = await mkdtemp(join(tmpdir(), 'xarp-watch-'));
  const file = join(cwd, 'slides.md');
  await writeFile(file, '# First\n\n---\n\n# Second\n');
  const server = await dev({ cwd, input: 'slides.md', plugins: [editing()], port: 0 });
  let closed = false;
  const close = async () => { if (!closed) { closed = true; await server.close(); } };
  const body = (markdown = '# Saved') => ({ viewId: 'slides', sourceFile: 'slides.md', slideId: 'slide-1', sourceRevision: server.result().metadata.sourceRevision, markdown });
  const headers = { Origin: server.url.slice(0, -1), 'Content-Type': 'application/json' };
  const save = (payload: unknown = body()) => fetch(new URL('/__xarp/save', server.url), { method: 'POST', headers, body: JSON.stringify(payload) });
  const converged = async () => expect.poll(async () => server.result().metadata.sourceRevision === hash(await readFile(file)), { timeout: 8000 }).toBe(true);
  const stageExists = async () => (await readdir(cwd)).some(name => name.startsWith('.xarp-build-'));
  try { await run({ cwd, file, server, close, body, headers, save, converged, stageExists }); }
  finally { await close(); await rm(cwd, { recursive: true, force: true }); }
}

test('an external write during a rejected save still triggers a rebuild', async () => {
  await fixture(async ({ file, server, body, headers, save, converged }) => {
    const payload = JSON.stringify(body());
    let finish!: () => void;
    let finished = false;
    const stream = new ReadableStream({ start(controller) {
      controller.enqueue(new TextEncoder().encode(payload.slice(0, 1)));
      finish = () => { if (!finished) { finished = true; controller.enqueue(new TextEncoder().encode(payload.slice(1))); controller.close(); } };
    } });
    const pending = fetch(new URL('/__xarp/save', server.url), { method: 'POST', headers, body: stream, duplex: 'half' } as RequestInit);
    try {
      // The incomplete request holds the real save lock. Invalid probes cannot write.
      await expect.poll(async () => (await (await save({})).json()).error, { timeout: 4000 }).toBe('Another save is in progress');
      const external = '# First\n\n---\n\n# External\n';
      await writeFile(file, external);
      await sleep(50); // Let the filesystem notification arrive while the save is held.
      finish();
      expect((await pending).status).toBe(409);
      expect(await readFile(file, 'utf8')).toBe(external);
      await converged();
    } finally { finish(); await pending.catch(() => {}); }
  });
}, 15000);

test('an external write during a save rebuild eventually becomes the served build', async () => {
  await fixture(async ({ file, save, converged, stageExists }) => {
    const pending = save();
    await expect.poll(stageExists, { interval: 5, timeout: 4000 }).toBe(true);
    const external = (await readFile(file, 'utf8')).replace('# Second', '# External during build');
    await writeFile(file, external);
    expect((await (await pending).json()).saved).toBe(true);
    await converged();
    expect(await readFile(file, 'utf8')).toBe(external);
  });
}, 15000);

test('closing the preview waits for an active watch build before cleanup', async () => {
  await fixture(async ({ cwd, file, close, stageExists }) => {
    await writeFile(file, '# Updated externally\n');
    await expect.poll(stageExists, { interval: 5, timeout: 4000 }).toBe(true);
    await close();
    expect((await readdir(cwd)).filter(name => name.startsWith('.xarp-build-') || name.startsWith('.xarp-old-'))).toEqual([]);
  });
}, 15000);

test('aborted POST does not wedge editor saves or hang server.close()', async () => {
  await fixture(async ({ server, save }) => {
    const url = new URL('/__xarp/save', server.url);
    await new Promise<void>(resolve => {
      const req = httpRequest(url, {
        method: 'POST',
        headers: {
          Origin: url.origin,
          'Content-Type': 'application/json',
          'Content-Length': '1024',
        },
      });
      req.on('error', () => resolve());
      req.write('{"partial":');
      setTimeout(() => { req.destroy(); resolve(); }, 30);
    });
    // Subsequent valid save must succeed (not 409 "Another save is in progress")
    await expect.poll(async () => (await save()).status, { timeout: 4000 }).toBe(200);
  });
}, 15000);

test('editing custom theme CSS and assets triggers live rebuilds and preview.js injects at last </body>', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'xarp-watch-aux-'));
  await mkdir(join(cwd, 'assets/stages'), { recursive: true });
  await writeFile(join(cwd, 'deck.css'), '/* @theme deck-watch */\nsection { --watch-css: v1; }\n');
  await writeFile(join(cwd, 'assets/stages/demo.html'), '<div>stage-v1</div>');
  await writeFile(join(cwd, 'slides.md'), '# Watch Aux\n\n```html\n</body>\n```\n');
  const server = await dev({ cwd, input: 'slides.md', theme: 'deck.css', plugins: [editing()], port: 0 });
  try {
    const html1 = await (await fetch(server.url)).text();
    const previewIdx = html1.indexOf('/__xarp/preview.js');
    expect(previewIdx).toBeGreaterThan(html1.indexOf('</code>'));
    expect(html1).toContain('--watch-css');

    await sleep(100); // Allow macOS FSEvents watchers to settle under parallel test load.
    await writeFile(join(cwd, 'deck.css'), '/* @theme deck-watch */\nsection { --watch-css: v2-updated; }\n');
    await expect.poll(async () => (await readFile(server.result().htmlPath, 'utf8')).includes('v2-updated'), { timeout: 8000 }).toBe(true);

    await writeFile(join(cwd, 'assets/stages/demo.html'), '<div>stage-v2</div>');
    await expect.poll(async () => (await readFile(join(server.result().output, 'assets/stages/demo.html'), 'utf8')).includes('stage-v2'), { timeout: 8000 }).toBe(true);
  } finally {
    await server.close();
    await rm(cwd, { recursive: true, force: true });
  }
}, 15000);

test('staticResponse sets immutable caching, weak ETags with 304, Content-Length, and Range reads', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'xarp-static-'));
  try {
    await mkdir(join(dir, '_xarp/theme/vendor/ibm-plex-sans'), { recursive: true });
    await mkdir(join(dir, '_xarp/narration/clips'), { recursive: true });
    await writeFile(join(dir, 'index.html'), '<html><body>hello world</body></html>');
    await writeFile(join(dir, '_xarp/theme/vendor/ibm-plex-sans/test.woff2'), '0123456789abcdef');
    await writeFile(join(dir, '_xarp/narration/clips/abc.wav'), 'abcdefghijklmnop');
    await writeFile(join(dir, '_xarp/narration/timeline-1234.js'), 'window.__t=1;');
    await writeFile(join(dir, '_xarp/narration/captions-1234.vtt'), 'WEBVTT\n');

    const indexRes = await staticResponse(new Request('http://127.0.0.1/index.html'), dir);
    expect(indexRes.status).toBe(200);
    expect(indexRes.headers.get('cache-control')).toBe('no-cache');
    expect(indexRes.headers.get('content-length')).toBe(String('<html><body>hello world</body></html>'.length));
    const etag = indexRes.headers.get('etag');
    expect(etag).toMatch(/^W\/"\d+-\d+"$/);

    const notMod = await staticResponse(new Request('http://127.0.0.1/index.html', { headers: { 'If-None-Match': etag! } }), dir);
    expect(notMod.status).toBe(304);

    const vendorRes = await staticResponse(new Request('http://127.0.0.1/_xarp/theme/vendor/ibm-plex-sans/test.woff2'), dir);
    expect(vendorRes.headers.get('cache-control')).toBe('no-cache');
    const vendorNotMod = await staticResponse(new Request('http://127.0.0.1/_xarp/theme/vendor/ibm-plex-sans/test.woff2', { headers: { 'If-None-Match': vendorRes.headers.get('etag')! } }), dir);
    expect(vendorNotMod.status).toBe(304);

    for (const immutablePath of [
      '/_xarp/narration/clips/abc.wav',
      '/_xarp/narration/timeline-1234.js',
      '/_xarp/narration/captions-1234.vtt',
    ]) {
      const res = await staticResponse(new Request(`http://127.0.0.1${immutablePath}`), dir);
      expect(res.headers.get('cache-control')).toBe('public, max-age=31536000, immutable');
    }

    const rangeRes = await staticResponse(new Request('http://127.0.0.1/_xarp/narration/clips/abc.wav', { headers: { Range: 'bytes=4-9' } }), dir);
    expect(rangeRes.status).toBe(206);
    expect(rangeRes.headers.get('content-range')).toBe('bytes 4-9/16');
    expect(rangeRes.headers.get('content-length')).toBe('6');
    expect(await rangeRes.text()).toBe('efghij');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
