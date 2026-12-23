// Uploads from the person's own computer straight to the Files API (createServer's `uploads`): the link, the
// command, whose a file is, and its deletion. Gemini is the mock server, which answers like the real Files API did
// on 2026-12-23; the store is a Map, as a host keeps one per person.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { createHttpHandler, createJobStore, sweepAbandonedUploads, sweepUploads } from '../server.js';
import { startMockGemini } from './mock-gemini.mjs';

let mock;
const handlers = [];
before(async () => void (mock = await startMockGemini()));
after(async () => {
  await Promise.all(handlers.map((h) => h.close()));
  await mock?.close();
});

const HOUR = 60 * 60 * 1000;
const NOT_FOUND =
  'Error: That file was not found: an uploaded file can be used only by whoever uploaded it, for one analysis, within 2 hours. Upload it again with gemini_upload_link and try again.';

/** One person's uploads, as a host keeps them, over a clock the test moves. */
function uploadStore({ refuse } = {}) {
  const clock = { now: 1_000_000 };
  const files = new Map();
  return {
    files,
    clock,
    lifetime: '2 hours',
    claim({ name, sizeBytes, mimeType }) {
      if (refuse) throw new Error(refuse);
      files.set(name, { sizeBytes, mimeType, expires: clock.now + 2 * HOUR, deleteAfter: clock.now + 2 * HOUR, state: 'open' });
    },
    get(name) {
      const f = files.get(name);
      return f && !f.expired && f.deleteAfter > clock.now ? { mimeType: f.mimeType, sizeBytes: f.sizeBytes } : undefined;
    },
    take(name) {
      const f = files.get(name);
      if (!f || f.expired || f.deleteAfter <= clock.now) return undefined;
      if (f.state === 'using' || f.state === 'kept') return 'busy';
      Object.assign(f, { state: 'using', deleteAfter: Math.max(f.deleteAfter, clock.now + HOUR / 2) });
      return true;
    },
    settle(name, outcome) {
      const f = files.get(name);
      if (!f) return;
      if (outcome === 'released') Object.assign(f, { state: 'open', deleteAfter: f.expires });
      else Object.assign(f, { state: outcome, used: true, deleteAfter: clock.now + { done: 0, failed: HOUR, kept: 2 * HOUR }[outcome] });
    },
    due: () => [...files].filter(([, f]) => f.deleteAfter <= clock.now).map(([name]) => name),
    deleted: (name) => void files.delete(name),
  };
}

async function connect(options = {}) {
  const handler = createHttpHandler({
    apiKey: 'shared-key-for-tests',
    baseUrl: mock.url,
    env: { GEMINI_PROGRESS_INTERVAL_MS: '200', GEMINI_RESEARCH_POLL_MS: '50' },
    jobs: createJobStore(),
    ...options,
  });
  handlers.push(handler);
  const client = new Client({ name: 'uploads-test', version: '1.0.0' }, { versionNegotiation: { mode: 'auto' } });
  await client.connect(new StreamableHTTPClientTransport(new URL('https://mcp.test/mcp'), { fetch: (url, init) => handler.fetch(new Request(url, init)) }));
  return client;
}

const textOf = (result) => result.content.map((c) => c.text).join('\n');
const lastInteraction = () => mock.requests.filter((r) => r.path.endsWith('/interactions')).at(-1).body;

/** Asks for a link and returns the file's name, the link and the whole answer. */
async function link(client, args = { sizeBytes: 2048, mimeType: 'video/mp4' }) {
  const result = await client.callTool({ name: 'gemini_upload_link', arguments: args });
  const text = textOf(result);
  return { result, text, name: text.match(/pass (files\/[0-9a-f]{32}) as the source/)?.[1], url: text.match(/'(http:\/\/127\.0\.0\.1:\d+\/upload\/v1beta\/files\?[^']+)'/)?.[1] };
}

/** What the command does: the bytes to the link, without the key. */
const upload = (url, bytes) =>
  fetch(url, { method: 'POST', headers: { 'X-Goog-Upload-Command': 'upload, finalize', 'X-Goog-Upload-Offset': '0' }, body: bytes });

test('the tool is offered only by hosted servers whose host keeps uploads, and says where it works', async () => {
  const plain = await connect();
  assert.ok(!(await plain.listTools()).tools.some((t) => t.name === 'gemini_upload_link'));
  const kept = await connect({ uploads: uploadStore() });
  const tool = (await kept.listTools()).tools.find((t) => t.name === 'gemini_upload_link');
  assert.match(tool.description, /straight to Gemini/);
  assert.match(tool.description, /It needs an agent that can run commands in a terminal on that computer, such as Claude Code: the Claude chat apps usually cannot reach the link, so do not offer it there\./);
  assert.match(tool.description, /Only whoever uploaded the file can use it, for one analysis, after which it is deleted; gemini_count_tokens can estimate its cost without using it up\. One never analyzed is deleted at the next request after 2 hours, and by Google 48 hours after the upload at the latest\./);
  assert.equal(tool.inputSchema.properties.sizeBytes.maximum, 2 * 1024 ** 3);
  assert.ok(tool.inputSchema.properties.mimeType.enum.includes('video/mp4'));
  assert.ok(!('filePath' in tool.inputSchema.properties) && !('fileName' in tool.inputSchema.properties));
});

test('a link is opened under a name of the server’s, recorded first, and comes with commands that only take a path', async () => {
  const store = uploadStore();
  const client = await connect({ uploads: store });
  const { text, name, url } = await link(client);
  assert.ok(name && url, text);
  assert.deepEqual(store.files.get(name), { sizeBytes: 2048, mimeType: 'video/mp4', expires: store.clock.now + 2 * HOUR, deleteAfter: store.clock.now + 2 * HOUR, state: 'open' });
  const start = mock.requests.filter((r) => r.path === '/upload/v1beta/files' && r.headers['x-goog-upload-command'] === 'start').at(-1);
  assert.deepEqual([start.body.file, start.headers['x-goog-upload-header-content-length'], start.headers['x-goog-api-key']], [{ name }, '2048', 'shared-key-for-tests']);
  assert.ok(!text.includes('shared-key-for-tests'));
  assert.ok(text.includes(`GEMINI_UPLOAD_FILE='/path/to/the/file'\ncurl -sS --fail-with-body -X POST --globoff -H 'X-Goog-Upload-Command: upload, finalize' -H 'X-Goog-Upload-Offset: 0' -T "$GEMINI_UPLOAD_FILE" '${url}'`));
  assert.ok(text.includes(`$env:GEMINI_UPLOAD_FILE = 'C:\\path\\to\\the\\file'\ncurl.exe -sS --fail-with-body -X POST --globoff -H 'X-Goog-Upload-Command: upload, finalize' -H 'X-Goog-Upload-Offset: 0' -T "$env:GEMINI_UPLOAD_FILE" '${url}'`));
  assert.ok(text.includes("A single quote inside the path is written '\\'' in macOS or Linux, and '' in PowerShell."));
});

test('an uploaded file is analyzed by its name, by any spelling, once, and then deleted from Google', async () => {
  const store = uploadStore();
  const client = await connect({ uploads: store });
  const spellings = [(n) => n, (n) => `https://generativelanguage.googleapis.com/v1beta/${n}`, (n) => `https://generativelanguage.googleapis.com/download/v1/${n.toUpperCase().replace('FILES/', 'files/')}:download?alt=media`];
  for (const spell of spellings) {
    const { name, url } = await link(client);
    assert.equal((await upload(url, new Uint8Array(2048))).status, 200);
    const result = await client.callTool({ name: 'gemini_analyze_video', arguments: { source: spell(name), prompt: 'What happens?' } });
    assert.equal(result.isError, undefined, textOf(result));
    const block = lastInteraction().input[0];
    assert.deepEqual([block.type, block.uri, block.mime_type], ['video', `https://generativelanguage.googleapis.com/v1beta/${name}`, 'video/mp4']);
    assert.ok(!mock.files.has(name), 'deleted from Google');
    assert.ok(!store.files.has(name), 'forgotten');
    const again = await client.callTool({ name: 'gemini_analyze_video', arguments: { source: name } });
    assert.equal(textOf(again), NOT_FOUND);
  }
});

test('a name that is not the person’s gets the same answer as one that never was, and Google is not asked', async () => {
  const mine = uploadStore();
  const theirs = uploadStore();
  const client = await connect({ uploads: mine });
  const other = await connect({ uploads: theirs });
  const { name, url } = await link(other);
  await upload(url, new Uint8Array(2048));
  const asked = () => mock.requests.filter((r) => /^\/v1beta\/files\//.test(r.path)).length;
  const before = asked();
  for (const source of [name, `https://generativelanguage.googleapis.com/v1beta/${name}`, 'files/abc', `files/${'0'.repeat(32)}`]) {
    const result = await client.callTool({ name: 'gemini_analyze_video', arguments: { source } });
    assert.equal(textOf(result), NOT_FOUND, source);
  }
  assert.equal(asked(), before);
  assert.ok(mock.files.has(name), 'theirs is untouched');
});

test('a file not uploaded yet, or of another kind, says so', async () => {
  const client = await connect({ uploads: uploadStore() });
  const { name } = await link(client);
  const early = await client.callTool({ name: 'gemini_analyze_video', arguments: { source: name } });
  assert.equal(textOf(early), 'Error: That file has not finished uploading. Run the upload command, wait until it prints the file’s details, and try again.');
  const image = await client.callTool({ name: 'gemini_analyze_image', arguments: { source: name } });
  assert.equal(textOf(image), 'Error: That file is a video, not an image. Pass it to the tool for a video.');
});

test('a failed analysis keeps the file an hour to try again; then the next call deletes it', async () => {
  const store = uploadStore();
  const client = await connect({ uploads: store });
  const { name, url } = await link(client);
  await upload(url, new Uint8Array(2048));
  const failed = await client.callTool({ name: 'gemini_analyze_video', arguments: { source: name, prompt: 'REFUSE' } });
  assert.equal(failed.isError, true);
  assert.ok(mock.files.has(name));
  const retried = await client.callTool({ name: 'gemini_analyze_video', arguments: { source: name, prompt: 'try again' } });
  assert.equal(retried.isError, undefined, textOf(retried));
  assert.ok(!mock.files.has(name));

  const second = await link(client);
  await upload(second.url, new Uint8Array(2048));
  await client.callTool({ name: 'gemini_analyze_video', arguments: { source: second.name, prompt: 'REFUSE' } });
  store.clock.now += HOUR;
  assert.equal(textOf(await client.callTool({ name: 'gemini_analyze_video', arguments: { source: second.name } })), NOT_FOUND);
  await link(client);
  assert.ok(!mock.files.has(second.name), 'deleted by the next call');
});

test('a file never analyzed is deleted after its time, by a host’s sweep with the person’s key between calls', async () => {
  const store = uploadStore();
  const client = await connect({ uploads: store });
  const unused = await link(client);
  const uploaded = await link(client);
  await upload(uploaded.url, new Uint8Array(2048));
  store.clock.now += 2 * HOUR;
  await sweepUploads({ apiKey: 'shared-key-for-tests', baseUrl: mock.url, uploads: store });
  assert.ok(!store.files.has(uploaded.name) && !mock.files.has(uploaded.name));
  assert.ok(!store.files.has(unused.name));
});

test('an uploaded image serves as a reference of gemini_generate_image, once', async () => {
  const store = uploadStore();
  const client = await connect({ uploads: store });
  const { name, url } = await link(client, { sizeBytes: 512, mimeType: 'image/png' });
  await upload(url, new Uint8Array(512));
  const made = await client.callTool({ name: 'gemini_generate_image', arguments: { prompt: 'make the sky blue', references: [name] } });
  assert.equal(made.isError, undefined, textOf(made));
  const sent = mock.requests.filter((r) => r.body?.response_format?.type === 'image').at(-1).body.input[0];
  assert.deepEqual([sent.type, sent.uri, sent.mime_type], ['image', `https://generativelanguage.googleapis.com/v1beta/${name}`, 'image/png']);
  assert.ok(!mock.files.has(name));
});

test('counting tokens does not use the file up', async () => {
  const store = uploadStore();
  const client = await connect({ uploads: store });
  const { name, url } = await link(client);
  await upload(url, new Uint8Array(2048));
  const counted = await client.callTool({ name: 'gemini_count_tokens', arguments: { sources: [name] } });
  assert.equal(counted.isError, undefined, textOf(counted));
  assert.ok(mock.files.has(name) && store.get(name));
  assert.equal((await client.callTool({ name: 'gemini_analyze_video', arguments: { source: name } })).isError, undefined);
  assert.ok(!mock.files.has(name));
});

test('the scheduled sweep deletes, among all files, only this server’s uploads past their time', async () => {
  const store = uploadStore();
  const client = await connect({ uploads: store });
  const old = await link(client);
  await upload(old.url, new Uint8Array(2048));
  const fresh = await link(client);
  await upload(fresh.url, new Uint8Array(2048));
  // A file of someone else's making, and an upload four hours old.
  mock.files.set('files/abc123def456', { name: 'files/abc123def456', createTime: new Date(Date.now() - 10 * HOUR).toISOString(), state: 'ACTIVE' });
  mock.files.get(old.name).createTime = new Date(Date.now() - 4 * HOUR - 60_000).toISOString();
  const counts = await sweepAbandonedUploads({ apiKey: 'shared-key-for-tests', baseUrl: mock.url, olderThanMs: 4 * HOUR });
  assert.deepEqual(counts, { deleted: 1, failed: 0 });
  assert.ok(!mock.files.has(old.name) && mock.files.has(fresh.name) && mock.files.has('files/abc123def456'));
  mock.files.delete('files/abc123def456');
});

test('two analyses of one file: the second is told it is in use, and the first still works', async () => {
  const store = uploadStore();
  const client = await connect({ uploads: store, env: { GEMINI_SYNC_WAIT_SECONDS: '5' } });
  const { name, url } = await link(client);
  await upload(url, new Uint8Array(2048));
  const first = client.callTool({ name: 'gemini_analyze_video', arguments: { source: name, prompt: 'SLOW' } });
  await new Promise((r) => setTimeout(r, 200));
  const second = await client.callTool({ name: 'gemini_analyze_video', arguments: { source: name, prompt: 'too' } });
  assert.equal(textOf(second), 'Error: That file is being analyzed right now, and an uploaded file serves one analysis. Wait for that one to finish, or upload the file again for another question.');
  assert.equal((await first).isError, undefined);
  assert.ok(!mock.files.has(name));
});

test('a file asked for before it is uploaded is free again with its own time', async () => {
  const store = uploadStore();
  const client = await connect({ uploads: store });
  const { name, url } = await link(client);
  await client.callTool({ name: 'gemini_analyze_video', arguments: { source: name } });
  assert.deepEqual([store.files.get(name).state, store.files.get(name).deleteAfter], ['open', store.clock.now + 2 * HOUR]);
  await upload(url, new Uint8Array(2048));
  assert.equal((await client.callTool({ name: 'gemini_analyze_video', arguments: { source: name } })).isError, undefined);
});

test('an analysis collected later with gemini_job_status deletes the file when it ends', async () => {
  const store = uploadStore();
  const client = await connect({ uploads: store, env: { GEMINI_SYNC_WAIT_SECONDS: '1' } });
  const { name, url } = await link(client);
  await upload(url, new Uint8Array(2048));
  const started = await client.callTool({ name: 'gemini_analyze_video', arguments: { source: name, prompt: 'SLOW' } });
  const jobId = textOf(started).match(/Job ID: (\S+)/)?.[1];
  assert.ok(jobId, textOf(started));
  assert.ok(mock.files.has(name), 'still there while it runs');
  // Analyses end within 15 minutes (GEMINI_TIMEOUT_MS); in use, a file is not due for half an hour.
  store.clock.now += 20 * 60_000;
  await sweepUploads({ apiKey: 'shared-key-for-tests', baseUrl: mock.url, uploads: store });
  assert.ok(mock.files.has(name), 'a sweep while it runs leaves it');
  let done;
  for (let i = 0; i < 20 && !done; i++) {
    const r = await client.callTool({ name: 'gemini_job_status', arguments: { jobId, waitSeconds: 1 } });
    if (!/^Still running/.test(textOf(r))) done = r;
  }
  assert.equal(done.isError, undefined, textOf(done));
  assert.ok(!mock.files.has(name) && !store.files.has(name));
});

test('Deep Research keeps the file for its time, since it reads it after its call', async () => {
  const store = uploadStore();
  const client = await connect({ uploads: store });
  const { name, url } = await link(client, { sizeBytes: 100, mimeType: 'application/pdf' });
  await upload(url, new Uint8Array(100));
  const r = await client.callTool({ name: 'gemini_deep_research', arguments: { query: 'q', documents: [name] } });
  assert.equal(r.isError, undefined, textOf(r));
  assert.ok(mock.files.has(name));
  assert.equal(store.files.get(name).deleteAfter, store.clock.now + 2 * HOUR);
});

test('refusals: the host’s limit, Google’s full storage and a file over 2 GB', async () => {
  const refused = await connect({ uploads: uploadStore({ refuse: 'You already have 2 GB waiting.' }) });
  assert.equal(textOf((await link(refused)).result), 'Error: You already have 2 GB waiting.');

  const store = uploadStore();
  const client = await connect({ uploads: store });
  const full = await link(client, { sizeBytes: 1234567, mimeType: 'video/mp4' });
  assert.equal(textOf(full.result), 'Error: Gemini’s file storage is full right now. Try again in a few hours, or analyze a smaller file.');
  assert.equal(store.files.size, 0, 'the claim is given back');

  const huge = await link(client, { sizeBytes: 2 * 1024 ** 3 + 1, mimeType: 'video/mp4' });
  assert.equal(huge.result.isError, true);
});
