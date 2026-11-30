import { randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { watch, type FSWatcher } from 'node:fs';
import { lstat, open, readdir, readFile, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import { basename, dirname, extname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build, resolveProject } from '../build.js';
import { containedFile, isWithin, pathExists } from '../files.js';
import { narrate } from '../narrate.js';
import { hash, parseSource, requireValue, selectSlides, updateSlideInSource } from '../source.js';
import { editDeck, type DeckAction } from './deck.js';
import { storeImage } from './assets.js';
import { createHistory } from './history.js';
import { renderingChanges } from './rendering.js';
import type { BuildOptions, BuildResult } from '../types.js';
import type { SlideTextEdit } from './slide-edits.js';

const maxBody = 128 * 1024;

export interface EditorApiOptions {
  config: BuildOptions;
  result: () => BuildResult;
  rebuild: () => Promise<BuildResult>;
  version?: () => number;
  setSaving?: (saving: boolean) => void;
}

export interface SaveRequest {
  viewId: string;
  sourceFile: string;
  sourceRevision: string;
  buildRevision?: string;
  slideId: string;
  markdown?: string;
  edits?: SlideTextEdit[];
  image?: string;
  action?: DeckAction["action"];
  to?: number;
}

async function readJson(request: Request, limit = maxBody): Promise<SaveRequest> {
  const length = request.headers.get('content-length');
  requireValue(length === null || Number(length) <= limit, 'Request body is too large');
  const reader = request.body?.getReader();
  requireValue(reader, 'A JSON request body is required');
  const chunks: Uint8Array[] = [];
  let size = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > limit) { await reader.cancel(); throw new Error('Request body is too large'); }
    chunks.push(value);
  }
  const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  requireValue(body && typeof body === 'object' && !Array.isArray(body), 'The request must be a JSON object');
  return body as SaveRequest;
}

/** Fixed same-origin routes for one configured deck. This function does not authenticate remote users. */
export async function createEditorApi(options: EditorApiOptions) {
  const project = await resolveProject(options.config);
  requireValue(options.config.plugins?.some(plugin => plugin.name === 'editing'), 'Enable the editing plugin to start the editor service');
  let busy = false;
  let deckHistory: ReturnType<typeof createHistory<string>> | undefined;
  return async (request: Request): Promise<Response | null> => {
    const url = new URL(request.url);
    if (!url.pathname.startsWith('/__xarp/')) return null;
    const json = (body: object, status = 200) => Response.json({ editorApi: true, mode: 'local', ...body }, { status, headers: { 'Cache-Control': 'no-store' } });
    const failure = (message: string, status = 400, extra: object = {}) => json({ ok: false, saved: false, error: message, ...extra }, status);
    if (!['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) return failure('Use the loopback editor URL', 403);
    const origin = request.headers.get('origin');
    if (origin && origin !== url.origin) return failure('A same-origin request is required', 403);
    const deck = url.pathname === '/__xarp/deck';
    const asset = url.pathname === '/__xarp/asset';
    const saving = url.pathname === '/__xarp/save' || asset || deck && request.method === 'POST';
    if (!['/__xarp/status', '/__xarp/slide', '/__xarp/save', '/__xarp/deck', '/__xarp/asset'].includes(url.pathname)) return failure('Unknown editor endpoint', 404);
    if (request.method !== (saving ? 'POST' : 'GET')) return failure('Method not allowed', 405);
    if (saving && origin !== url.origin) return failure('A same-origin browser request is required', 403);
    if (saving && request.headers.get('content-type')?.split(';')[0]?.trim() !== 'application/json') return failure('Save requests must use application/json', 415);
    if (saving && busy) return failure('Another save is in progress', 409);
    if (saving) { busy = true; options.setSaving?.(true); }
    try {
      const sourcePath = await containedFile(project.cwd, options.config.input);
      requireValue(sourcePath === project.input, 'The configured source path changed');
      const raw = await readFile(sourcePath, 'utf8');
      const document = parseSource(raw);
      const slides = selectSlides(document, options.config.slides);
      const built = options.result();
      const identity = { viewId: project.viewId, sourceFile: project.sourceFile, sourceRevision: document.revision, buildRevision: built.metadata.buildRevision };
      const editingError = document.editingError ?? built.metadata.editingError;
      const canOrganize = !editingError && !options.config.slides;
      const canResizeDeck = canOrganize && !options.config.sections;
      const capabilities = { images: true, organize: canOrganize, resizeDeck: canResizeDeck };
      const historyState = () => ({ canUndo: deckHistory?.getState() === raw && deckHistory.canUndo(), canRedo: deckHistory?.getState() === raw && deckHistory.canRedo() });
      if (!saving) {
        if (url.searchParams.get('view') !== project.viewId) return failure('The editor is serving a different deck', 409, identity);
        if (url.pathname === '/__xarp/status') return json({ ok: true, canSave: !editingError, capabilities, deckRecovery: deckHistory?.getState() === raw && (deckHistory.canUndo() || deckHistory.canRedo()) && built.metadata.sourceRevision !== document.revision, ...identity, ...(editingError ? { error: editingError } : {}), version: options.version?.() ?? 1 });
        requireValue(!editingError, editingError ?? 'Source editing is unavailable');
        if (deck) return json({ ok: true, ...identity, capabilities, ...historyState(), slides: slides.map(slide => ({ id: slide.id, title: slide.body.match(/^#{1,6}\s+(.+)$/m)?.[1] ?? slide.id })) });
        const slideId = url.searchParams.get('slide');
        const slide = slides.find(item => item.id === slideId);
        requireValue(slide, 'The slide is not in this deck');
        return json({ ok: true, ...identity, slideId, markdown: slide.body });
      }
      const body = await readJson(request, asset ? 12 * 1024 * 1024 : maxBody);
      const savedIdentity = { ...identity, slideId: body.slideId };
      requireValue(!editingError, editingError ?? 'Source editing is unavailable');
      if (body.viewId !== project.viewId || body.sourceFile !== project.sourceFile) return failure('The deck or source does not match', 409, savedIdentity);
      if (body.sourceRevision !== document.revision) return failure('Slide source changed. Copy edits and reload before saving.', 409, savedIdentity);
      if (asset) {
        const path = await storeImage(sourcePath, body.image);
        return json({ ok: true, ...identity, path });
      }
      let updatedSource: string, slideBody: string | undefined, selected: string | undefined;
      if (deck) {
        requireValue(canOrganize, 'Organize the source deck, not a configured slide selection');
        requireValue(canResizeDeck || ['move', 'undo', 'redo'].includes(body.action ?? ''), 'This deck has fixed section counts. Update the configuration before adding or deleting slides.');
        if (body.action === 'undo' || body.action === 'redo') {
          requireValue(deckHistory?.getState() === raw, 'Source changed since the last deck operation; its history no longer applies');
          requireValue(body.action === 'undo' ? deckHistory.canUndo() : deckHistory.canRedo(), 'No deck history in that direction');
          updatedSource = body.action === 'undo' ? deckHistory.undo() : deckHistory.redo();
          // Peek without consuming history before the guarded write succeeds.
          if (body.action === 'undo') deckHistory.redo(); else deckHistory.undo();
        } else {
          ({ updatedSource, selected } = editDeck(raw, body as DeckAction));
        }
      } else {
        requireValue(typeof body.slideId === 'string' && slides.some(slide => slide.id === body.slideId), 'The slide is not in this deck');
        ({ updatedSource, slideBody } = updateSlideInSource(raw, body.slideId, body));
      }
      const temporary = join(dirname(sourcePath), `.${basename(sourcePath)}.xarp-${randomUUID()}.tmp`);
      try {
        await writeFile(temporary, updatedSource, { flag: 'wx', mode: (await stat(sourcePath)).mode & 0o777 });
        requireValue(await containedFile(project.cwd, options.config.input) === sourcePath, 'The source path changed during save');
        if (await readFile(sourcePath, 'utf8') !== raw) return failure('Source changed during save. Copy edits and reload.', 409, savedIdentity);
        await rename(temporary, sourcePath);
      } finally { await rm(temporary, { force: true }); }
      if (deck) {
        if (body.action === 'undo') deckHistory!.undo();
        else if (body.action === 'redo') deckHistory!.redo();
        else {
          if (deckHistory?.getState() !== raw) deckHistory = createHistory(raw);
          deckHistory!.setState(updatedSource);
        }
      }
      const receipt = { ...savedIdentity, sourceRevision: hash(updatedSource), saved: true, markdown: slideBody, ...(deck ? { selected, deckChanged: true } : {}) };
      try {
        const previousHtml = await readFile(options.result().htmlPath, 'utf8').catch(error => {
          if (error.code === 'ENOENT') return '';
          throw error;
        });
        const result = await options.rebuild();
        const html = await readFile(result.htmlPath, 'utf8');
        return json({ ok: true, ...receipt, rebuilt: true, buildRevision: result.metadata.buildRevision, html,
          ...renderingChanges(previousHtml, html, result.metadata.slides, body.slideId) });
      } catch (error) {
        return json({ ok: false, ...receipt, rebuilt: false, error: `Source saved, but rebuilding failed: ${(error as Error).message}` }, 500);
      }
    } catch (error) {
      return failure((error as Error).message, (error as Error).message.includes('too large') ? 413 : 400);
    } finally {
      if (saving) { busy = false; options.setSaving?.(false); }
    }
  };
}

export async function nodeRequest(request: IncomingMessage): Promise<Request> {
  const base = `http://${request.headers.host ?? 'localhost'}`;
  const headers = new Headers();
  for (const [name, value] of Object.entries(request.headers)) {
    if (value !== undefined) headers.set(name, Array.isArray(value) ? value.join(', ') : value);
  }
  // Stream the body so the API's size limit applies before buffering it.
  const init: RequestInit & { duplex?: string } = { method: request.method, headers };
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    let settled = false;
    init.body = new ReadableStream({
      start(controller) {
        if (request.destroyed && !request.complete) {
          settled = true;
          controller.error(new Error('Request aborted'));
          return;
        }
        request.on('data', chunk => {
          if (!settled) controller.enqueue(new Uint8Array(chunk));
        });
        request.once('end', () => {
          if (settled) return;
          settled = true;
          controller.close();
        });
        request.once('error', error => {
          if (settled) return;
          settled = true;
          controller.error(error);
        });
        request.once('close', () => {
          if (settled) return;
          settled = true;
          controller.error(new Error('Request aborted'));
        });
      },
      cancel() {
        settled = true;
        request.pause();
      },
    });
    init.duplex = 'half';
  }
  return new Request(new URL(request.url ?? '/', base), init);
}

export async function sendResponse(response: Response, output: ServerResponse) {
  output.writeHead(response.status, Object.fromEntries(response.headers));
  output.end(Buffer.from(await response.arrayBuffer()));
}

const contentTypes: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json', '.vtt': 'text/vtt; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png',
  '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif',
  '.woff2': 'font/woff2', '.woff': 'font/woff', '.ttf': 'font/ttf',
  '.mp4': 'video/mp4', '.m4a': 'audio/mp4', '.mp3': 'audio/mpeg', '.wav': 'audio/wav',
  '.ogg': 'audio/ogg', '.opus': 'audio/ogg; codecs=opus', '.webm': 'audio/webm',
};

function isImmutableStaticPath(relativePath: string): boolean {
  const normalized = relativePath.replace(/\\/g, '/');
  return normalized.startsWith('_xarp/narration/clips/')
    || /^_xarp\/narration\/timeline-[^/]+\.js$/.test(normalized)
    || /^_xarp\/narration\/captions-[^/]+\.vtt$/.test(normalized);
}

function matchesIfNoneMatch(header: string | null, etag: string): boolean {
  if (!header) return false;
  const trimmed = header.trim();
  if (trimmed === '*') return true;
  const normalize = (tag: string) => tag.trim().replace(/^W\//, '');
  const target = normalize(etag);
  return trimmed.split(',').some(part => normalize(part) === target);
}

export async function staticResponse(request: Request, output: string): Promise<Response> {
  if (!['GET', 'HEAD'].includes(request.method)) return new Response('Method not allowed', { status: 405 });
  let relativePath: string;
  try { relativePath = decodeURIComponent(new URL(request.url).pathname).replace(/^\/+/, '') || 'index.html'; }
  catch { return new Response('Invalid path', { status: 400 }); }
  if (relativePath.split(/[\\/]/).some(part => part === '..' || part.startsWith('.'))) return new Response('Forbidden', { status: 403 });
  try {
    const file = await realpath(resolve(output, relativePath));
    if (!isWithin(await realpath(output), file)) return new Response('Forbidden', { status: 403 });
    const info = await stat(file);
    if (!info.isFile()) return new Response('Not found', { status: 404 });
    const mime = contentTypes[extname(file).toLowerCase()] ?? 'application/octet-stream';
    const immutable = isImmutableStaticPath(relativePath);
    const cacheControl = immutable ? 'public, max-age=31536000, immutable' : 'no-cache';
    const etag = `W/"${Math.trunc(info.mtimeMs)}-${info.size}"`;
    const range = request.headers.get('range');
    if (!range && matchesIfNoneMatch(request.headers.get('if-none-match'), etag)) {
      return new Response(null, { status: 304, headers: { ETag: etag, 'Cache-Control': cacheControl } });
    }
    if (range && range.startsWith('bytes=') && info.size > 0) {
      const match = range.match(/^bytes=(\d*)-(\d*)$/);
      if (!match || (!match[1] && !match[2])) {
        return new Response(null, { status: 416, headers: { 'Content-Range': `bytes */${info.size}` } });
      }
      let start: number;
      let end: number;
      if (!match[1] && match[2]) {
        const suffix = Number(match[2]);
        if (!Number.isSafeInteger(suffix) || suffix <= 0) {
          return new Response(null, { status: 416, headers: { 'Content-Range': `bytes */${info.size}` } });
        }
        start = Math.max(0, info.size - suffix);
        end = info.size - 1;
      } else {
        start = Number(match[1]);
        end = match[2] ? Math.min(info.size - 1, Number(match[2])) : info.size - 1;
      }
      if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start > end || start >= info.size) {
        return new Response(null, { status: 416, headers: { 'Content-Range': `bytes */${info.size}` } });
      }
      const length = end - start + 1;
      let bytes: Uint8Array<ArrayBuffer> | null = null;
      if (request.method !== 'HEAD') {
        const fh = await open(file, 'r');
        try {
          const buf = new Uint8Array(new ArrayBuffer(length));
          let offset = 0;
          while (offset < length) {
            const { bytesRead } = await fh.read(buf, offset, length - offset, start + offset);
            if (bytesRead === 0) break;
            offset += bytesRead;
          }
          bytes = offset === length ? buf : buf.subarray(0, offset);
        } finally {
          await fh.close();
        }
      }
      return new Response(bytes, {
        status: 206,
        headers: {
          'Content-Type': mime,
          'Content-Range': `bytes ${start}-${end}/${info.size}`,
          'Content-Length': String(length),
          'Accept-Ranges': 'bytes',
          'Cache-Control': cacheControl,
          ETag: etag,
        },
      });
    }
    const body = request.method === 'HEAD' ? null : await readFile(file);
    return new Response(body, {
      headers: {
        'Content-Type': mime,
        'Content-Length': String(body ? body.byteLength : info.size),
        'Accept-Ranges': 'bytes',
        'Cache-Control': cacheControl,
        ETag: etag,
      },
    });
  } catch (error) {
    if (['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) return new Response('Not found', { status: 404 });
    throw error;
  }
}

export interface DevOptions extends BuildOptions { port?: number; watch?: boolean }

async function fileSignature(filePath: string): Promise<string> {
  try {
    const info = await stat(filePath, { bigint: true });
    if (!info.isFile()) return '';
    return `${info.mtimeNs}:${info.size}`;
  } catch {
    return '';
  }
}

async function treeSignatures(target: string, root: string, output: string, out: string[], visited = new Set<string>()) {
  let canonical: string;
  try { canonical = await realpath(target); } catch { return; }
  if (!isWithin(root, canonical) || isWithin(output, canonical) || visited.has(canonical)) return;
  visited.add(canonical);
  let info;
  try { info = await lstat(canonical); } catch { return; }
  if (info.isDirectory()) {
    let entries;
    try { entries = (await readdir(canonical)).sort(); } catch { return; }
    for (const name of entries) {
      if (name.startsWith('.')) continue;
      await treeSignatures(join(canonical, name), root, output, out, visited);
    }
  } else if (info.isFile()) {
    const rel = relative(root, canonical).split('\\').join('/');
    out.push(`${rel}=${await fileSignature(canonical)}`);
  }
}

/** Start a local preview. Call close() to release the listener and watchers. */
export async function dev(options: DevOptions) {
  let result = await build(options);
  const project = await resolveProject(options);
  let version = 1, saving = false, building = false, stopped = false, pendingChanges = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let activeBuild: Promise<BuildResult> | undefined;
  let watchTask: Promise<void> | undefined;

  async function resolveCustomThemePath(): Promise<string | undefined> {
    let requestedTheme = options.theme;
    if (!requestedTheme) {
      try { requestedTheme = parseSource(await readFile(project.input, 'utf8')).theme; } catch { /* ignore */ }
    }
    if (!requestedTheme || !/\.css$/i.test(requestedTheme)) return undefined;
    try { return await containedFile(project.cwd, requestedTheme); } catch { return undefined; }
  }

  async function resolveAssetRoots(): Promise<string[]> {
    const adjacent = join(dirname(project.input), 'assets');
    const entries = options.assets ?? (await pathExists(adjacent) ? [relative(project.cwd, adjacent)] : []);
    const roots: string[] = [];
    for (const entry of entries) {
      try {
        const resolved = await containedFile(project.cwd, entry);
        if (!isWithin(resolved, project.output) && !isWithin(project.output, resolved)) roots.push(resolved);
      } catch { /* ignore missing or invalid entries */ }
    }
    return roots;
  }

  async function computeAuxSignature(): Promise<string> {
    const parts: string[] = [];
    const themePath = await resolveCustomThemePath();
    if (themePath) parts.push(`theme:${relative(project.cwd, themePath)}=${await fileSignature(themePath)}`);
    const assetRoots = await resolveAssetRoots();
    const assetParts: string[] = [];
    for (const assetRoot of assetRoots) await treeSignatures(assetRoot, project.cwd, project.output, assetParts);
    assetParts.sort();
    parts.push(...assetParts);
    return hash(parts.join('\n'));
  }

  let lastAuxSignature = await computeAuxSignature();

  const rebuild = async (precomputedAux?: string) => {
    const nextAux = precomputedAux ?? await computeAuxSignature();
    activeBuild = build(options);
    try {
      result = await activeBuild;
      lastAuxSignature = nextAux;
      version++;
      return result;
    } finally {
      activeBuild = undefined;
    }
  };
  const api = options.plugins?.some(plugin => plugin.name === 'editing') ? await createEditorApi({
    config: options, result: () => result, version: () => version, rebuild,
    setSaving(value) {
      saving = value;
      if (value && timer) { clearTimeout(timer); timer = undefined; }
      if (!value && pendingChanges) schedule();
    },
  }) : undefined;
  const requests = new Set<Promise<void>>();
  const hasNarration = Boolean(options.plugins?.some(plugin => plugin.name === 'narration'));
  let narrating = false;
  const handle = async (incoming: IncomingMessage, outgoing: ServerResponse) => {
    try {
      const request = await nodeRequest(incoming);
      const url = new URL(request.url);
      const hostname = url.hostname;
      if (!['127.0.0.1', 'localhost', '[::1]'].includes(hostname)) return await sendResponse(new Response('Forbidden host', { status: 403 }), outgoing);
      const pathname = url.pathname;
      if (request.method === 'GET' && pathname === '/__xarp/version') return await sendResponse(Response.json({ version, sourceRevision: result.metadata.sourceRevision }, { headers: { 'Cache-Control': 'no-store' } }), outgoing);
      if (request.method === 'GET' && pathname === '/__xarp/preview.js') return await sendResponse(new Response(await readFile(fileURLToPath(new URL('../browser/preview.js', import.meta.url))), { headers: { 'Content-Type': 'text/javascript', 'Cache-Control': 'no-store' } }), outgoing);
      if (request.method === 'GET' && ['/', '/index.html'].includes(pathname)) {
        if (activeBuild) await activeBuild.catch(() => {});
        let rawHtml: string;
        try {
          rawHtml = await readFile(result.htmlPath, 'utf8');
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
            if (activeBuild) await activeBuild.catch(() => {});
            rawHtml = await readFile(result.htmlPath, 'utf8');
          } else {
            throw error;
          }
        }
        const tag = `<script defer src="/__xarp/preview.js" data-version="${version}"></script>`;
        const closeIdx = rawHtml.lastIndexOf('</body>');
        const html = closeIdx >= 0
          ? `${rawHtml.slice(0, closeIdx)}${tag}${rawHtml.slice(closeIdx)}`
          : `${rawHtml}${tag}`;
        return await sendResponse(new Response(html, { headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' } }), outgoing);
      }
      if (hasNarration && pathname === '/__xarp/narrate') {
        const jsonReply = (body: object, status = 200) => sendResponse(Response.json(body, { status, headers: { 'Cache-Control': 'no-store' } }), outgoing);
        if (request.method === 'GET') {
          if (url.searchParams.get('view') !== project.viewId) return await jsonReply({ ok: false, error: 'Different deck view' }, 409);
          return await jsonReply({ ok: true, viewId: project.viewId });
        }
        if (request.method !== 'POST') return await jsonReply({ ok: false, error: 'Method not allowed' }, 405);
        if (request.headers.get('origin') !== url.origin) return await jsonReply({ ok: false, error: 'Same-origin browser request required' }, 403);
        if (request.headers.get('content-type')?.split(';')[0]?.trim() !== 'application/json') return await jsonReply({ ok: false, error: 'JSON body required' }, 415);
        if (saving || building || narrating) return await jsonReply({ ok: false, error: 'Busy rebuilding or synthesizing' }, 409);
        narrating = true;
        if (timer) { clearTimeout(timer); timer = undefined; }
        try {
          const payload = await readJson(request) as unknown as { viewId?: string; only?: unknown; force?: unknown };
          if (payload.viewId !== project.viewId) return await jsonReply({ ok: false, error: 'Deck view mismatch' }, 409);
          const only = Array.isArray(payload.only) ? payload.only.filter((x): x is string => typeof x === 'string') : undefined;
          const force = payload.force === true;
          const synth = await narrate({ ...options, ...(only ? { only } : {}), force, build: false });
          building = true;
          try { await rebuild(); } finally { building = false; }
          return await jsonReply({ ok: true, synthesized: synth.synthesized, cached: synth.cached, sourceRevision: result.metadata.sourceRevision, timeline: result.narration ?? null });
        } catch (err) {
          return await jsonReply({ ok: false, error: (err as Error).message }, 400);
        } finally {
          narrating = false;
          if (pendingChanges) schedule();
        }
      }
      if ((building || narrating) && request.method === 'POST' && pathname.startsWith('/__xarp/')) return await sendResponse(Response.json({ editorApi: true, mode: 'local', ok: false, saved: false, error: 'A rebuild is in progress. Retry shortly.' }, { status: 409 }), outgoing);
      await sendResponse(await api?.(request) ?? await staticResponse(request, result.output), outgoing);
    } catch (error) {
      if (!outgoing.headersSent) outgoing.writeHead(500, { 'Content-Type': 'text/plain' });
      outgoing.end((error as Error).message);
    }
  };
  const server = createServer((incoming, outgoing) => {
    const request = handle(incoming, outgoing);
    requests.add(request);
    void request.finally(() => requests.delete(request));
  });
  requireValue(options.port === undefined || Number.isInteger(options.port) && options.port >= 0 && options.port <= 65535, 'Invalid port');
  await new Promise<void>((accept, reject) => { server.once('error', reject); server.listen(options.port ?? 4175, '127.0.0.1', () => { server.removeListener('error', reject); accept(); }); });
  const schedule = () => {
    if (stopped) return;
    pendingChanges = true;
    if (timer) clearTimeout(timer);
    timer = undefined;
    if (saving || building || narrating) return;
    timer = setTimeout(() => {
      timer = undefined;
      if (stopped) return;
      pendingChanges = false;
      building = true;
      watchTask = (async () => {
        try {
          // A save's own file event needs no second render. External writes, theme CSS, and asset edits do.
          const inputChanged = hash(await readFile(project.input)) !== result.metadata.sourceRevision;
          const nextAux = await computeAuxSignature();
          if (inputChanged || nextAux !== lastAuxSignature) await rebuild(nextAux);
        } catch (error) { console.error(`Xarp rebuild: ${(error as Error).message}`); }
        finally { building = false; watchTask = undefined; if (pendingChanges) schedule(); }
      })();
    }, 150);
  };
  const watchers: FSWatcher[] = [];
  if (options.watch !== false) {
    const addWatcher = (target: string, listener: (file: string | Buffer | null) => void, recursive = false) => {
      try {
        const w = watch(target, { recursive }, (_, file) => listener(file));
        w.on('error', () => {});
        watchers.push(w);
      } catch (error) {
        if (recursive && (error as NodeJS.ErrnoException).code === 'ERR_FEATURE_UNAVAILABLE_ON_PLATFORM') {
          try {
            const w = watch(target, (_, file) => listener(file));
            w.on('error', () => {});
            watchers.push(w);
          } catch { /* ignore */ }
        }
      }
    };
    const inputDir = await realpath(dirname(project.input)).catch(() => dirname(project.input));
    const rootFiles = new Set([basename(project.input)]);
    const customTheme = await resolveCustomThemePath();
    if (customTheme) {
      if (dirname(customTheme) === inputDir) {
        rootFiles.add(basename(customTheme));
      } else {
        addWatcher(dirname(customTheme), file => {
          if (file == null || file.toString() === basename(customTheme)) schedule();
        });
      }
    }
    addWatcher(inputDir, file => {
      if (file == null || rootFiles.has(file.toString())) schedule();
    });
    for (const assetRoot of await resolveAssetRoots()) {
      try {
        const info = await stat(assetRoot);
        if (info.isDirectory()) {
          addWatcher(assetRoot, file => {
            if (file == null) { schedule(); return; }
            const name = file.toString();
            if (!name.split(/[\\/]/).some(part => part.startsWith('.'))) schedule();
          }, true);
        } else if (info.isFile()) {
          addWatcher(dirname(assetRoot), file => {
            if (file == null || file.toString() === basename(assetRoot)) schedule();
          });
        }
      } catch { /* ignore */ }
    }
  }
  const address = server.address();
  requireValue(address && typeof address !== 'string', 'The preview listener did not start');
  return {
    url: `http://127.0.0.1:${address.port}/`,
    result: () => result,
    async close() {
      stopped = true;
      for (const w of watchers) w.close();
      if (timer) clearTimeout(timer);
      const closed = new Promise<void>((accept, reject) => server.close(error => error ? reject(error) : accept()));
      server.closeAllConnections();
      await Promise.allSettled([...requests, ...(activeBuild ? [activeBuild] : []), ...(watchTask ? [watchTask] : [])]);
      await closed;
    },
  };
}
