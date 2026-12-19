// Hosted mode: createServer() without local file access, served over HTTP the
// way a platform runs it: createHttpHandler builds a server per request, and
// each user keeps one job store across requests.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { createHttpHandler, createJobStore } from '../server.js';
import { startMockGemini } from './mock-gemini.mjs';

let mock;
const handlers = [];

const ENV = {
  GEMINI_PROGRESS_INTERVAL_MS: '200',
  GEMINI_RESEARCH_POLL_MS: '50',
};

/** One user: an API key and the job store their requests share. */
function user(apiKey, env = {}) {
  return { apiKey, env: { ...ENV, ...env }, jobs: createJobStore() };
}

async function connect(u, { era = 'modern' } = {}) {
  const handler = createHttpHandler({ apiKey: u.apiKey, baseUrl: mock.url, env: u.env, jobs: u.jobs });
  handlers.push(handler);
  const transport = new StreamableHTTPClientTransport(new URL('https://mcp.test/mcp'), {
    fetch: (url, init) => handler.fetch(new Request(url, init)),
  });
  const client = new Client(
    { name: 'remote-test', version: '1.0.0' },
    era === 'modern' ? { versionNegotiation: { mode: 'auto' } } : undefined,
  );
  await client.connect(transport);
  return client;
}

function textOf(result) {
  return result.content.map((c) => c.text).join('\n');
}

before(async () => {
  mock = await startMockGemini();
});

after(async () => {
  await Promise.all(handlers.map((h) => h.close()));
  await mock?.close();
});

for (const era of ['modern', 'legacy']) {
  test(`${era} clients see no local file surface`, async () => {
    const client = await connect(user('key-a'), { era });
    assert.equal(client.getNegotiatedProtocolVersion(), era === 'modern' ? '2026-07-28' : '2025-11-25');
    const { tools } = await client.listTools();
    const names = tools.map((t) => t.name);
    assert.ok(!names.includes('gemini_upload_file'), 'upload tool is local only');
    assert.ok(names.includes('gemini_analyze_video'));

    const surface = JSON.stringify(tools) + (client.getInstructions() ?? '');
    assert.doesNotMatch(surface, /outputPath/);
    assert.doesNotMatch(surface, /local (file )?path/i);
    assert.doesNotMatch(surface, /gemini_upload_file/);
    await client.close();
  });
}

test('the negotiated protocol is 2026-07-28', async () => {
  const client = await connect(user('key-a'));
  assert.equal(client.getNegotiatedProtocolVersion(), '2026-07-28');
  const r = await client.callTool({ name: 'gemini_chat', arguments: { prompt: 'hola' } });
  assert.notEqual(r.isError, true, textOf(r));
  const last = mock.requests.at(-1);
  assert.equal(last.headers['x-goog-api-key'], 'key-a');
  await client.close();
});

test('hosted servers reject local paths', async () => {
  const client = await connect(user('key-a'));
  const r = await client.callTool({
    name: 'gemini_analyze_image',
    arguments: { source: '/etc/passwd.png' },
  });
  assert.equal(r.isError, true);
  assert.match(textOf(r), /cannot read files on your computer/);
  await client.close();
});

test('each user calls Gemini with their own API key', async () => {
  const a = await connect(user('key-a'));
  const b = await connect(user('key-b'));
  await a.callTool({ name: 'gemini_chat', arguments: { prompt: 'hola' } });
  await b.callTool({ name: 'gemini_chat', arguments: { prompt: 'hola' } });
  const keys = mock.requests
    .filter((r) => r.path.endsWith('/interactions'))
    .slice(-2)
    .map((r) => r.headers['x-goog-api-key']);
  assert.deepEqual(keys, ['key-a', 'key-b']);
  await a.close();
  await b.close();
});

test('jobs outlive the request that started them and stay with their user', async () => {
  const alice = user('key-a', { GEMINI_SYNC_WAIT_SECONDS: '1' });
  const bob = user('key-b', { GEMINI_SYNC_WAIT_SECONDS: '1' });
  const a = await connect(alice);
  const started = await a.callTool({
    name: 'gemini_analyze_video',
    arguments: { source: 'https://example.com/clip.mp4', prompt: 'SLOW' },
  });
  const jobId = textOf(started).match(/Job ID: (job_\w+)/)?.[1];
  assert.ok(jobId, `expected a job ID, got: ${textOf(started)}`);
  await a.close();

  const b = await connect(bob);
  const other = await b.callTool({ name: 'gemini_job_status', arguments: { jobId, waitSeconds: 0 } });
  assert.equal(other.isError, true);
  assert.match(textOf(other), /Unknown job/);
  await b.close();

  // A new connection (new server instances) of the same user finds the job.
  const again = await connect(alice);
  const own = await again.callTool({ name: 'gemini_job_status', arguments: { jobId, waitSeconds: 5 } });
  assert.notEqual(own.isError, true, textOf(own));
  assert.doesNotMatch(textOf(own), /^Still running/);
  await again.close();
});

test('a host can keep jobs in a store of its own', async () => {
  const memory = createJobStore();
  const handedOver = [];
  const u = user('key-a', { GEMINI_SYNC_WAIT_SECONDS: '1' });
  u.jobs = {
    retention: 'Results are kept in a drawer.',
    start: (label, fn) => memory.start(label, fn),
    handOver: async (job) => void handedOver.push(job.id),
    get: async (id) => memory.get(id),
  };
  const client = await connect(u);
  const collect = (jobId) => client.callTool({ name: 'gemini_job_status', arguments: { jobId, waitSeconds: 5 } });

  await client.callTool({ name: 'gemini_chat', arguments: { prompt: 'hola' } });
  assert.deepEqual(handedOver, [], 'a call that answers in time hands nothing over');

  const started = await client.callTool({
    name: 'gemini_analyze_video',
    arguments: { source: 'https://example.com/clip.mp4', prompt: 'SLOW' },
  });
  const jobId = textOf(started).match(/Job ID: (job_\w+)/)?.[1];
  assert.deepEqual(handedOver, [jobId]);
  assert.match(textOf(await collect(jobId)), /A cat jumps/);
  assert.match(textOf(await collect('job_nope')), /Unknown job job_nope\..* Results are kept in a drawer\.$/);
  await client.close();
});

test('embeddings can return the full vectors inline', async () => {
  const client = await connect(user('key-a'));
  const r = await client.callTool({
    name: 'gemini_embed',
    arguments: { texts: ['uno', 'dos'], full: true },
  });
  const payload = JSON.parse(textOf(r));
  assert.equal(payload.items.length, 2);
  assert.ok(payload.items[0].values.length > 0);
  await client.close();
});
