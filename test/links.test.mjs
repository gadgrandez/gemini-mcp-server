// Links whose name does not give their file type, and hosts that offer only some models. Links are opened through
// a fake fetch, so no test reaches the network; Gemini is the mock server.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { createHttpHandler } from '../server.js';
import { mayOpen, openLink, typeFromBytes } from '../lib/links.js';
import { MIME_BY_KIND } from '../lib/sources.js';
import { startMockGemini } from './mock-gemini.mjs';

let mock;
const handlers = [];

before(async () => {
  mock = await startMockGemini();
});

after(async () => {
  await Promise.all(handlers.map((h) => h.close()));
  await mock?.close();
});

const bytes = (...parts) =>
  Uint8Array.from(parts.flatMap((p) => (typeof p === 'string' ? [...p].map((c) => c.charCodeAt(0)) : p)));
const ftyp = (brand) => bytes([0, 0, 0, 0x18], 'ftyp', brand, [0, 0, 0, 0]);

const FILES = {
  png: bytes([0x89], 'PNG', [0x0d, 0x0a, 0x1a, 0x0a]),
  jpeg: bytes([0xff, 0xd8, 0xff, 0xe0, 0, 0x10], 'JFIF'),
  gif: bytes('GIF89a', [1, 0]),
  webp: bytes('RIFF', [0, 0, 0, 0], 'WEBPVP8 '),
  bmp: bytes('BM', [0x36, 0, 0, 0, 0, 0, 0, 0, 0x36, 0, 0, 0, 40, 0, 0, 0]),
  tiff: bytes([0x49, 0x49, 0x2a, 0], [8, 0, 0, 0]),
  heic: ftyp('heic'),
  heif: ftyp('mif1'),
  pdf: bytes('%PDF-1.7\n'),
  wav: bytes('RIFF', [0, 0, 0, 0], 'WAVEfmt '),
  avi: bytes('RIFF', [0, 0, 0, 0], 'AVI LIST'),
  aiff: bytes('FORM', [0, 0, 0, 0], 'AIFF'),
  flac: bytes('fLaC', [0, 0, 0, 0x22]),
  ogg: bytes('OggS', [0, 2, 0, 0]),
  mp3: bytes('ID3', [4, 0, 0, 0, 0, 0, 0]),
  mp3Frame: bytes([0xff, 0xfb, 0x90, 0x64]),
  aac: bytes([0xff, 0xf1, 0x50, 0x80]),
  flv: bytes('FLV', [1, 5, 0, 0, 0, 9]),
  wmv: bytes([0x30, 0x26, 0xb2, 0x75, 0x8e, 0x66, 0xcf, 0x11, 0xa6, 0xd9]),
  mpeg: bytes([0, 0, 1, 0xba, 0x44, 0, 4]),
  webm: bytes([0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x86, 0x81, 0x01, 0x42, 0x82, 0x84], 'webm'),
  mkv: bytes([0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x82, 0x88], 'matroska'),
  mp4: ftyp('isom'),
  m4a: ftyp('M4A '),
  mov: ftyp('qt  '),
  gpp: ftyp('3gp5'),
  html: bytes([0xef, 0xbb, 0xbf], '  <!DOCTYPE html><html><head><title>x</title>'),
  csv: bytes('name,amount\nAna,3\n'),
  avif: ftyp('avif'),
  utf16: bytes([0xff, 0xfe], 'n\0a\0m\0e\0'),
  bmText: bytes('BMW,red,2021\nAudi,blue,2020\n'),
  layerTwo: bytes([0xff, 0xfd, 0x90, 0x64]),
};

test('the first bytes give the type', () => {
  const expected = {
    png: ['png'], jpeg: ['jpg'], gif: ['gif'], webp: ['webp'], bmp: ['bmp'], tiff: ['tiff'], heic: ['heic'],
    heif: ['heif'], pdf: ['pdf'], wav: ['wav'], avi: ['avi'], aiff: ['aiff'], flac: ['flac'], ogg: ['ogg'],
    mp3: ['mp3'], mp3Frame: ['mp3'], aac: ['aac'], flv: ['flv'], wmv: ['wmv'], mpeg: ['mpeg'], webm: ['webm'],
    mp4: ['mp4', 'm4a'], m4a: ['m4a', 'mp4'], mov: ['mov'], gpp: ['3gp'],
    mkv: undefined, html: undefined, csv: undefined, avif: undefined, utf16: undefined, bmText: undefined, layerTwo: undefined,
  };
  for (const [name, type] of Object.entries(expected)) assert.deepEqual(typeFromBytes(FILES[name]), type, name);
  for (const [name, type] of Object.entries(expected)) {
    if (type) assert.ok(type.some((e) => Object.values(MIME_BY_KIND).some((k) => k[e])), `${name} has a MIME type`);
  }
});

/**
 * A fake web: each address answers what `site` says. Records every request. Addresses not in `site` answer 404.
 */
function web(site) {
  const requests = [];
  const fetch = async (url, init) => {
    requests.push({ url, method: init.method, headers: init.headers, redirect: init.redirect });
    const page = site[url];
    if (typeof page === 'function') return page(init);
    if (!page) return new Response('nope', { status: 404 });
    return new Response(page.body ?? null, { status: page.status ?? 200, headers: page.headers ?? {} });
  };
  return { fetch, requests };
}

const open = (address, site, options = {}) => {
  const w = web(site);
  return { w, result: openLink(address, { fetch: w.fetch, mimeByExtension: MIME_BY_KIND, ...options }) };
};

test('a link is opened with GET and a Range, never HEAD, and without following redirects itself', async () => {
  const { w, result } = open('https://pics.example/200', {
    'https://pics.example/200': { status: 302, headers: { location: '/id/7/200' } },
    'https://pics.example/id/7/200': { status: 206, body: FILES.jpeg },
  });
  assert.deepEqual(await result, { types: ['jpg'] });
  assert.deepEqual(w.requests.map((r) => r.method), ['GET', 'GET']);
  assert.ok(w.requests.every((r) => r.redirect === 'manual' && r.headers.range === 'bytes=0-4095'));
  assert.ok(w.requests.every((r) => !('authorization' in r.headers) && !('cookie' in r.headers)));
});

test('a server that ignores Range sends a huge body: only the first kilobytes are read', async () => {
  let pulled = 0;
  const endless = new ReadableStream({
    pull(controller) {
      pulled += 1;
      controller.enqueue(pulled === 1 ? FILES.pdf : new Uint8Array(1024));
    },
  });
  const { result } = open('https://docs.example/report', { 'https://docs.example/report': { body: endless } });
  assert.deepEqual(await result, { types: ['pdf'] });
  assert.ok(pulled < 10, `read ${pulled} chunks`);
});

test('without telling bytes, the Content-Type, then the Content-Disposition name', async () => {
  const site = {
    'https://a.example/1': { body: FILES.csv, headers: { 'content-type': 'text/csv; charset=utf-8' } },
    'https://a.example/2': {
      body: FILES.csv,
      headers: { 'content-type': 'application/octet-stream', 'content-disposition': 'attachment; filename="sales.csv"' },
    },
    'https://a.example/3': { body: FILES.csv, headers: { 'content-disposition': "attachment; filename*=UTF-8''ventas%20mayo.CSV" } },
    'https://a.example/4': { body: new Uint8Array(8), headers: { 'content-type': 'video/quicktime' } },
    'https://a.example/5': { body: FILES.csv, headers: { 'content-type': 'application/json' } },
  };
  assert.deepEqual(await open('https://a.example/1', site).result, { types: ['csv'] });
  assert.deepEqual(await open('https://a.example/2', site).result, { types: ['csv'] });
  assert.deepEqual(await open('https://a.example/3', site).result, { types: ['csv'] });
  assert.deepEqual(await open('https://a.example/4', site).result, { types: ['mov'], media: 'video' });
  assert.deepEqual(await open('https://a.example/5', site).result, { types: [] });
});

test('the bytes win over a wrong Content-Type; an audio Content-Type picks audio in a shared container', async () => {
  const site = {
    'https://a.example/png': { body: FILES.png, headers: { 'content-type': 'application/pdf' } },
    'https://a.example/clip': { body: FILES.mp4, headers: { 'content-type': 'audio/mp4' } },
  };
  assert.deepEqual(await open('https://a.example/png', site).result, { types: ['png'] });
  assert.deepEqual(await open('https://a.example/clip', site).result, { types: ['m4a', 'mp4'], media: 'audio' });
});

test('a web page is a page, by its bytes or its Content-Type', async () => {
  const site = {
    'https://drive.example/file/d/1/view': { body: FILES.html },
    'https://insta.example/p/1': { body: bytes('<div>'), headers: { 'content-type': 'text/html' } },
  };
  assert.equal(await open('https://drive.example/file/d/1/view', site).result, 'page');
  assert.equal(await open('https://insta.example/p/1', site).result, 'page');
});

test('a site that answers too slowly: before the headers and while sending the body', async () => {
  const never = (init) =>
    new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(init.signal.reason)));
  const stalled = new ReadableStream({ start() {} });
  const site = {
    'https://slow.example/a': never,
    'https://slow.example/b': { body: stalled },
  };
  for (const address of Object.keys(site)) {
    await assert.rejects(open(address, site, { timeoutMs: 50 }).result, /took too long to answer/);
  }
});

test('a failing site, a redirect loop and a redirect without address', async () => {
  const site = {
    'https://gone.example/x': { status: 404 },
    'https://loop.example/a': { status: 301, headers: { location: 'https://loop.example/b' } },
    'https://loop.example/b': { status: 301, headers: { location: 'https://loop.example/a' } },
    'https://bare.example/x': { status: 302 },
    'https://down.example/x': () => Promise.reject(new TypeError('fetch failed')),
  };
  await assert.rejects(open('https://gone.example/x', site).result, /answered with status 404/);
  const loop = open('https://loop.example/a', site);
  await assert.rejects(loop.result, /redirects too many times/);
  assert.equal(loop.w.requests.length, 6);
  await assert.rejects(open('https://bare.example/x', site).result, /status 302 and no address/);
  await assert.rejects(open('https://down.example/x', site).result, /could not be reached/);
});

const INTERNAL = [
  'http://127.0.0.1/a',
  'http://10.1.2.3/a',
  'http://172.16.0.1/a',
  'http://192.168.1.1/a',
  'http://169.254.169.254/latest/meta-data',
  'http://100.64.0.1/a',
  'http://0.0.0.0/a',
  'http://198.18.0.1/a',
  'http://224.0.0.1/a',
  'http://2130706433/a',
  'http://0x7f.1/a',
  'http://[::1]/a',
  'http://[::]/a',
  'http://[fd00::1]/a',
  'http://[fe80::1]/a',
  'http://[::ffff:127.0.0.1]/a',
  'http://[64:ff9b::7f00:1]/a',
  'http://[ff02::1]/a',
  'http://localhost/a',
  'http://localhost./a',
  'http://printer.local/a',
  'http://db.internal/a',
  'http://router.home.arpa/a',
  'http://intranet/a',
  'https://user:secret@files.example/a',
  'ftp://files.example/a',
  'file:///etc/passwd',
  'https://agents.sofrosine.com/panel',
  'https://www.agents.sofrosine.com/x',
];

test('internal addresses are never opened, directly or through a redirect', async () => {
  for (const address of INTERNAL) {
    assert.equal(mayOpen(address, ['agents.sofrosine.com']), false, address);
    const direct = open(address, {}, { refusedHosts: ['agents.sofrosine.com'] });
    await assert.rejects(direct.result, /may not open/, address);
    assert.equal(direct.w.requests.length, 0, address);

    const hop = open('https://short.example/x', { 'https://short.example/x': { status: 307, headers: { location: address } } }, { refusedHosts: ['agents.sofrosine.com'] });
    await assert.rejects(hop.result, /may not open/, address);
    assert.deepEqual(hop.w.requests.map((r) => r.url), ['https://short.example/x'], address);
  }
  for (const address of ['https://picsum.photos/200', 'http://files.example/a', 'https://8.8.8.8/a', 'https://[2606:4700::1]/a', 'https://sofrosine.com/x']) {
    assert.equal(mayOpen(address, ['agents.sofrosine.com']), true, address);
  }
});

test("a host's own rule for public addresses replaces the built-in one, and refused hosts still apply", async () => {
  // A host that keeps its rule elsewhere: here it refuses one public name and lets an IPv4-compatible address through.
  const publicAddress = (address) => !address.includes('blocked.example');
  const site = { 'https://short.example/x': { status: 307, headers: { location: 'https://blocked.example/a' } }, 'https://files.example/a': { status: 206, body: FILES.jpeg } };
  const refused = open('https://short.example/x', site, { publicAddress });
  await assert.rejects(refused.result, /may not open/);
  assert.deepEqual(refused.w.requests.map((r) => r.url), ['https://short.example/x']);
  const allowed = open('https://files.example/a', site, { publicAddress });
  assert.deepEqual(await allowed.result, { types: ['jpg'] });
  const own = open('https://agents.sofrosine.com/panel', {}, { publicAddress, refusedHosts: ['agents.sofrosine.com'] });
  await assert.rejects(own.result, /may not open/);
  assert.equal(own.w.requests.length, 0);
});

// --- Through the MCP tools -------------------------------------------------------------------------------------

async function connect(options) {
  const handler = createHttpHandler({
    apiKey: 'key',
    baseUrl: mock.url,
    env: { GEMINI_PROGRESS_INTERVAL_MS: '200', GEMINI_RESEARCH_POLL_MS: '50' },
    ...options,
  });
  handlers.push(handler);
  const client = new Client({ name: 'links-test', version: '1.0.0' }, { versionNegotiation: { mode: 'auto' } });
  await client.connect(
    new StreamableHTTPClientTransport(new URL('https://mcp.test/mcp'), {
      fetch: (url, init) => handler.fetch(new Request(url, init)),
    }),
  );
  return client;
}

const textOf = (result) => result.content.map((c) => c.text).join('\n');
const lastInteraction = () => mock.requests.filter((r) => r.path.endsWith('/interactions')).at(-1).body;

const SITE = {
  'https://picsum.example/200': { status: 302, headers: { location: 'https://fastly.picsum.example/id/1/200' } },
  'https://fastly.picsum.example/id/1/200': { body: FILES.jpeg, headers: { 'content-type': 'image/jpeg' } },
  'https://media.example/clip': { body: FILES.webm, headers: { 'content-type': 'video/webm' } },
  'https://media.example/voice': { body: FILES.webm, headers: { 'content-type': 'audio/webm' } },
  'https://media.example/movie': { body: FILES.mp4 },
  'https://media.example/scan': { body: FILES.pdf },
  'https://media.example/table': { body: FILES.csv, headers: { 'content-type': 'text/csv' } },
  'https://media.example/sticker': { body: FILES.webp },
  'https://media.example/avif': { body: FILES.avif, headers: { 'content-type': 'image/avif' } },
  'https://media.example/page': { body: FILES.html },
  'https://media.example/zip': { body: bytes('PK', [3, 4, 0, 0]), headers: { 'content-type': 'application/zip' } },
  'https://media.example/inside': { status: 302, headers: { location: 'http://169.254.169.254/latest' } },
};

test('every tool that takes files finds the type behind a link', async () => {
  const w = web(SITE);
  const client = await connect({ fetch: w.fetch, refusedHosts: ['agents.sofrosine.com'] });
  const call = async (name, args) => {
    const result = await client.callTool({ name, arguments: args });
    assert.equal(result.isError, undefined, `${name}: ${textOf(result)}`);
    return result;
  };

  await call('gemini_analyze_image', { source: 'https://picsum.example/200' });
  assert.deepEqual(
    { uri: lastInteraction().input[0].uri, mime: lastInteraction().input[0].mime_type },
    { uri: 'https://picsum.example/200', mime: 'image/jpeg' },
  );

  // The same WebM is audio to the audio tools and video to the video tool.
  await call('gemini_analyze_audio', { source: 'https://media.example/clip' });
  assert.equal(lastInteraction().input[0].mime_type, 'audio/webm');
  await call('gemini_transcribe_audio', { source: 'https://media.example/clip' });
  assert.equal(lastInteraction().input[0].mime_type, 'audio/webm');
  await call('gemini_analyze_video', { source: 'https://media.example/voice' });
  assert.equal(lastInteraction().input[0].mime_type, 'video/webm');
  await call('gemini_analyze_document', { source: 'https://media.example/table' });
  assert.equal(lastInteraction().input[0].mime_type, 'text/csv');
  await call('gemini_generate_image', { prompt: 'a cat', references: ['https://picsum.example/200'] });
  assert.equal(lastInteraction().input[0].mime_type, 'image/jpeg');

  // Tools that take any file: the Content-Type settles a shared container, else video.
  await call('gemini_chat', { prompt: 'hi', sources: ['https://media.example/voice', 'https://media.example/movie', 'https://media.example/scan'] });
  assert.deepEqual(
    lastInteraction().input.slice(0, 3).map((b) => [b.type, b.mime_type]),
    [['audio', 'audio/webm'], ['video', 'video/mp4'], ['document', 'application/pdf']],
  );
  await call('gemini_count_tokens', { sources: ['https://picsum.example/200'] });
  const counted = mock.requests.filter((r) => /:countTokens$/.test(r.path)).at(-1).body;
  assert.equal(JSON.stringify(counted).includes('image/jpeg'), true);

  await call('gemini_embed', { sources: ['https://picsum.example/200'] });
  const embedded = mock.requests.filter((r) => /:(batchE|e)mbedContents?$/.test(r.path)).at(-1).body;
  assert.equal(JSON.stringify(embedded).includes('image/jpeg'), true);

  await call('gemini_deep_research', { query: 'q', documents: ['https://media.example/scan'] });
  const research = mock.requests.filter((r) => r.path.endsWith('/interactions')).at(-1).body;
  assert.deepEqual([research.input[0].type, research.input[0].mime_type], ['document', 'application/pdf']);

  assert.ok(w.requests.every((r) => r.method === 'GET'));
});

test('gs:// and YouTube open nothing', async () => {
  const w = web(SITE);
  const client = await connect({ fetch: w.fetch });
  await client.callTool({ name: 'gemini_analyze_video', arguments: { source: 'https://www.youtube.com/watch?v=abc' } });
  assert.equal(lastInteraction().input[0].uri, 'https://www.youtube.com/watch?v=abc');
  const gs = await client.callTool({ name: 'gemini_analyze_image', arguments: { source: 'gs://bucket/photo' } });
  assert.match(textOf(gs), /Cannot infer a supported image MIME type/);
  await client.callTool({ name: 'gemini_analyze_image', arguments: { source: 'gs://bucket/photo.png' } });
  assert.equal(lastInteraction().input[0].mime_type, 'image/png');
  assert.equal(w.requests.length, 0);
});

const interactions = () => mock.requests.filter((r) => r.path.endsWith('/interactions')).length;
const PAGE_SITE = {
  ...SITE,
  'https://video.example/@ana/video/123': { body: FILES.html, headers: { 'content-type': 'text/html; charset=utf-8' } },
  'https://share.example/v/clip.mp4': { status: 301, headers: { location: 'https://share.example/watch?v=clip' } },
  'https://share.example/watch?v=clip': { body: FILES.html },
  'https://cdn.example/photo.jpg': { body: FILES.html, headers: { 'content-type': 'text/html' } },
  'https://cdn.example/real.mp4': { body: FILES.mp4, headers: { 'content-type': 'video/mp4' } },
  'https://locked.example/clip': { status: 403, body: FILES.html, headers: { 'content-type': 'text/html' } },
  'https://locked.example/clip.mp4': { status: 403 },
  'https://slow.example/clip.mp4': (init) => new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(init.signal.reason))),
  'https://cdn.example/odd.mp4': { body: FILES.csv, headers: { 'content-type': 'application/octet-stream' } },
};

test('a link with a type given or a known extension is still opened, and a web page never reaches Gemini', async () => {
  const w = web(PAGE_SITE);
  const client = await connect({ fetch: w.fetch, refusedHosts: ['agents.sofrosine.com'] });
  const refused = [
    // A page sent with mimeType: what cost 907 credits on 2026-12-22.
    ['gemini_analyze_video', { source: 'https://video.example/@ana/video/123', mimeType: 'video/mp4' }, 'Error: That link opens a web page, not a video. Use the file’s direct link and try again.'],
    // A share link ending in .mp4 that redirects to a page.
    ['gemini_analyze_video', { source: 'https://share.example/v/clip.mp4' }, 'Error: That link opens a web page, not a video. Use the file’s direct link and try again.'],
    ['gemini_analyze_audio', { source: 'https://share.example/v/clip.mp4', mimeType: 'audio/mp4' }, 'Error: That link opens a web page, not an audio file. Use the file’s direct link and try again.'],
    ['gemini_analyze_document', { source: 'https://video.example/@ana/video/123', mimeType: 'application/pdf' }, 'Error: That link opens a web page, not a PDF or CSV document. Use the file’s direct link and try again.'],
    ['gemini_analyze_image', { source: 'https://cdn.example/photo.jpg' }, 'Error: That link opens a web page, not an image. Use the file’s direct link and try again.'],
    ['gemini_transcribe_audio', { source: 'https://share.example/v/clip.mp4', mimeType: 'audio/mp4' }, 'Error: That link opens a web page, not an audio file. Use the file’s direct link and try again.'],
    ['gemini_generate_image', { prompt: 'a cat', references: ['https://cdn.example/photo.jpg'] }, 'Error: That link opens a web page, not an image. Use the file’s direct link and try again.'],
    ['gemini_chat', { prompt: 'hi', sources: ['https://share.example/v/clip.mp4'] }, 'Error: That link opens a web page, not a video. Use the file’s direct link and try again.'],
    ['gemini_count_tokens', { sources: ['https://cdn.example/photo.jpg'] }, 'Error: That link opens a web page, not an image. Use the file’s direct link and try again.'],
    ['gemini_embed', { sources: ['https://cdn.example/photo.jpg'] }, 'Error: That link opens a web page, not an image. Use the file’s direct link and try again.'],
    ['gemini_deep_research', { query: 'q', documents: ['https://cdn.example/photo.jpg'] }, 'Error: That link opens a web page, not an image. Use the file’s direct link and try again.'],
    // Internal addresses are refused whatever type is given.
    ['gemini_analyze_video', { source: 'http://169.254.169.254/latest/x.mp4', mimeType: 'video/mp4' }, 'Error: That link leads to an address Gemini may not open, such as a private network or one with a user name and password. Use a public link and try again.'],
  ];
  for (const [name, args, text] of refused) {
    const before = interactions() + mock.requests.filter((r) => /:(countTokens|batchEmbedContents|embedContent)$/.test(r.path)).length;
    const result = await client.callTool({ name, arguments: args });
    assert.equal(textOf(result), text, name);
    assert.equal(interactions() + mock.requests.filter((r) => /:(countTokens|batchEmbedContents|embedContent)$/.test(r.path)).length, before, `${name} reached Gemini`);
  }
  assert.ok(w.requests.every((r) => r.method === 'GET'));
});

test('a file with a type given or a known extension goes as before when its site cannot be opened or says nothing clear', async () => {
  const w = web(PAGE_SITE);
  const client = await connect({ fetch: w.fetch });
  const passes = [
    // A real file whose server does not let this server open it: Gemini may still fetch it.
    [{ source: 'https://locked.example/clip', mimeType: 'video/mp4' }, 'video/mp4'],
    [{ source: 'https://locked.example/clip.mp4' }, 'video/mp4'],
    [{ source: 'https://slow.example/clip.mp4' }, 'video/mp4'],
    [{ source: 'https://cdn.example/real.mp4', mimeType: 'video/webm' }, 'video/webm'],
    [{ source: 'https://cdn.example/odd.mp4' }, 'video/mp4'],
  ];
  for (const [args, mime] of passes) {
    const result = await client.callTool({ name: 'gemini_analyze_video', arguments: { ...args, processing: 'agentic' } });
    assert.equal(result.isError, undefined, `${args.source}: ${textOf(result)}`);
    assert.deepEqual([lastInteraction().input[0].uri, lastInteraction().input[0].mime_type], [args.source, mime]);
  }
});

test('a link is opened once per call, even when its kind had to be found first', async () => {
  const w = web(SITE);
  const client = await connect({ fetch: w.fetch });
  await client.callTool({ name: 'gemini_chat', arguments: { prompt: 'hi', sources: ['https://media.example/scan'] } });
  assert.deepEqual(w.requests.map((r) => r.url), ['https://media.example/scan']);
});

test('what the person reads when a link cannot be used: no link, no content', async () => {
  const client = await connect({ fetch: web(SITE).fetch, refusedHosts: ['agents.sofrosine.com'] });
  const expectations = [
    ['gemini_analyze_image', 'https://media.example/page', 'Error: That link opens a web page, not an image. Use the file’s direct link and try again.'],
    ['gemini_analyze_image', 'https://media.example/movie', 'Error: That link opens a video, not an image. Use a link to an image and try again.'],
    ['gemini_analyze_document', 'https://media.example/zip', 'Error: That link opens an unsupported file type. Use a link to a PDF or CSV document, or pass mimeType text/csv for a CSV, and try again.'],
    ['gemini_analyze_audio', 'https://media.example/nothing', 'Error: Could not open that link: the site answered with status 404. Check that the link opens the file without signing in and try again, or pass mimeType if you know the file’s type.'],
    ['gemini_analyze_video', 'https://media.example/inside', 'Error: That link leads to an address Gemini may not open, such as a private network or one with a user name and password. Use a public link and try again.'],
    ['gemini_analyze_image', 'https://agents.sofrosine.com/x', 'Error: That link leads to an address Gemini may not open, such as a private network or one with a user name and password. Use a public link and try again.'],
  ];
  for (const [name, source, text] of expectations) {
    const result = await client.callTool({ name, arguments: { source } });
    assert.equal(result.isError, true, source);
    assert.equal(textOf(result), text);
  }
  const avif = await client.callTool({ name: 'gemini_analyze_image', arguments: { source: 'https://media.example/avif' } });
  assert.equal(textOf(avif), 'Error: That link opens an unsupported file type. Use a link to a PNG, JPEG, WEBP, HEIC, HEIF, GIF, BMP or TIFF image and try again.');
  const chat = await client.callTool({ name: 'gemini_chat', arguments: { prompt: 'hi', sources: ['https://media.example/page'] } });
  assert.equal(textOf(chat), 'Error: That link opens a web page, not a file. Use the file’s direct link and try again.');
  const embed = await client.callTool({ name: 'gemini_embed', arguments: { sources: ['https://media.example/sticker'] } });
  assert.equal(textOf(embed), 'Error: That link opens an unsupported file type. Use a link to a PNG, JPEG, MP3, WAV, MP4, MOV or PDF file and try again.');
  const research = await client.callTool({ name: 'gemini_deep_research', arguments: { query: 'q', documents: ['https://media.example/movie'] } });
  assert.equal(textOf(research), 'Error: That link opens an unsupported file type. Use a link to a PDF or an image and try again.');
});

// --- Models ------------------------------------------------------------------------------------------------------

const MODELS = {
  gemini_chat: ['gemini-3.8-flash', 'gemini-4-neon'],
  gemini_analyze_image: ['gemini-3.8-flash', 'gemini-4-neon'],
  gemini_transcribe_audio: ['gemini-3.5-transcribe'],
  gemini_embed: ['gemini-embedding-2'],
  gemini_generate_image: ['gemini-nano-banana-3'],
};

test('with models, each model argument names them and the list shows only them, with their tools', async () => {
  const client = await connect({ models: MODELS });
  const { tools } = await client.listTools();
  const modelOf = (name) => tools.find((t) => t.name === name).inputSchema.properties.model;
  assert.equal(modelOf('gemini_chat').description, 'Gemini model ID: gemini-3.8-flash or gemini-4-neon (default: gemini-3.8-flash)');
  assert.equal(modelOf('gemini_chat').type, 'string');
  assert.equal(modelOf('gemini_generate_image').description, 'Gemini image model ID: gemini-nano-banana-3 (default: gemini-nano-banana-3)');
  assert.equal(modelOf('gemini_transcribe_audio').description, 'Transcription model ID: gemini-3.5-transcribe (default: gemini-3.5-transcribe)');
  // A tool the host left out takes any model.
  assert.equal(modelOf('gemini_search').description, 'Gemini model ID (default: gemini-3.8-flash)');

  const listed = textOf(await client.callTool({ name: 'gemini_list_models', arguments: {} }));
  assert.equal(
    listed,
    'Gemini models you can use (5):\n\n' +
      'gemini-3.8-flash (Gemini 3.8 Flash)\n  input tokens: 1048576 | output tokens: 65536\n  tools: gemini_chat, gemini_analyze_image\n\n' +
      'gemini-4-neon\n  tools: gemini_chat, gemini_analyze_image\n\n' +
      'gemini-3.5-transcribe\n  tools: gemini_transcribe_audio\n\n' +
      'gemini-embedding-2 (Gemini Embedding 2)\n  input tokens: 8192 | output tokens: 1\n  tools: gemini_embed\n\n' +
      'gemini-nano-banana-3\n  tools: gemini_generate_image',
  );
  const filtered = textOf(await client.callTool({ name: 'gemini_list_models', arguments: { filter: 'Flash' } }));
  assert.match(filtered, /^Gemini models you can use \(1\):\n\ngemini-3\.8-flash/);
  assert.equal(textOf(await client.callTool({ name: 'gemini_list_models', arguments: { filter: 'pro' } })), 'No models match "pro".');
});

test('with models, the list still shows them when Google cannot list its own', async () => {
  const client = await connect({ models: { gemini_chat: ['gemini-3.8-flash'] }, baseUrl: 'http://127.0.0.1:9' });
  const listed = await client.callTool({ name: 'gemini_list_models', arguments: {} });
  assert.equal(textOf(listed), 'Gemini models you can use (1):\n\ngemini-3.8-flash\n  tools: gemini_chat');
});

test('without models, or with an empty or malformed option, everything is as before', async () => {
  for (const models of [undefined, {}, { gemini_chat: [] }, { gemini_chat: 'gemini-3.8-flash' }, 'nope']) {
    const client = await connect({ models });
    const { tools } = await client.listTools();
    const chat = tools.find((t) => t.name === 'gemini_chat').inputSchema.properties.model;
    assert.equal(chat.description, 'Gemini model ID (default: gemini-3.8-flash)');
    const listed = textOf(await client.callTool({ name: 'gemini_list_models', arguments: {} }));
    assert.match(listed, /^Gemini models \(2\):/);
    assert.doesNotMatch(listed, /tools:/);
  }
});
