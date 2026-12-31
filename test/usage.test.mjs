// Usage reporting (onUsage) and hosted-mode hardening, exercised in process
// through createHttpHandler the way a hosting platform runs the server.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { createHttpHandler, createJobStore } from '../server.js';
import { localFiles } from '../lib/local-files.js';
import { startMockGemini } from './mock-gemini.mjs';

let mock;
const handlers = [];

const ENV = {
  GEMINI_PROGRESS_INTERVAL_MS: '200',
  GEMINI_RESEARCH_POLL_MS: '50',
};

/** One user: an API key, the job store their requests share, and the reports they receive. */
function user(env = {}, { onUsage, local } = {}) {
  const reports = [];
  return {
    env: { ...ENV, ...env },
    jobs: createJobStore(),
    local,
    reports,
    onUsage: onUsage ?? ((report) => reports.push(report)),
  };
}

async function connect(u) {
  const handler = createHttpHandler({
    apiKey: 'shared-key',
    baseUrl: mock.url,
    env: u.env,
    jobs: u.jobs,
    local: u.local,
    onUsage: u.onUsage,
  });
  handlers.push(handler);
  const transport = new StreamableHTTPClientTransport(new URL('https://mcp.test/mcp'), {
    fetch: (url, init) => handler.fetch(new Request(url, init)),
  });
  const client = new Client({ name: 'usage-test', version: '1.0.0' }, { versionNegotiation: { mode: 'auto' } });
  await client.connect(transport);
  return client;
}

async function call(u, name, args) {
  const client = await connect(u);
  try {
    return await client.callTool({ name, arguments: args });
  } finally {
    await client.close();
  }
}

function textOf(result) {
  return result.content.map((c) => c.text).join('\n');
}

async function waitFor(predicate, ms = 5000) {
  const deadline = Date.now() + ms;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('timed out waiting');
    await new Promise((r) => setTimeout(r, 25));
  }
}

before(async () => {
  mock = await startMockGemini();
});

after(async () => {
  await Promise.all(handlers.map((h) => h.close()));
  await mock?.close();
});

test('an interaction reports its usage once, as Google returned it', async () => {
  const u = user();
  const r = await call(u, 'gemini_chat', { prompt: 'hola' });
  assert.notEqual(r.isError, true, textOf(r));
  assert.deepEqual(u.reports, [
    {
      tool: 'gemini_chat',
      model: 'gemini-3.8-flash',
      state: 'done',
      usage: { total_input_tokens: 1200, total_output_tokens: 42, total_thought_tokens: 7 },
      searchQueries: 0,
    },
  ]);

  await call(u, 'gemini_analyze_image', { source: 'https://example.com/a.png', model: 'gemini-4-argon' });
  assert.equal(u.reports.length, 2);
  assert.equal(u.reports[1].tool, 'gemini_analyze_image');
  assert.equal(u.reports[1].model, 'gemini-4-argon');

  await call(u, 'gemini_transcribe_audio', { source: 'https://example.com/a.mp3' });
  assert.equal(u.reports[2].tool, 'gemini_transcribe_audio');
  assert.equal(u.reports[2].model, 'gemini-3.5-transcribe');
});

test('search reports every query Gemini ran while the answer shows distinct ones', async () => {
  const u = user();
  const r = await call(u, 'gemini_search', { query: 'feriados' });
  assert.match(textOf(r), /searches run: 1/);
  assert.equal(u.reports.length, 1);
  assert.equal(u.reports[0].tool, 'gemini_search');
  // Two search steps ran the same query; the repeat inside one step's delta is not a new query.
  assert.equal(u.reports[0].searchQueries, 2);

  await call(u, 'gemini_search', { query: 'cafés', maps: true });
  assert.equal(u.reports[1].searchQueries, 3, 'Maps queries count too');
});

test('a failed interaction still reports the usage Google returned', async () => {
  const u = user();
  const r = await call(u, 'gemini_chat', { prompt: 'FAIL please' });
  assert.equal(r.isError, true);
  assert.match(textOf(r), /model overloaded/);
  assert.deepEqual(u.reports, [
    {
      tool: 'gemini_chat',
      model: 'gemini-3.8-flash',
      state: 'done',
      usage: { total_input_tokens: 300, total_output_tokens: 5 },
      searchQueries: 0,
    },
  ]);
});

test('a failure before any usage arrived reports no usage field, but what could be counted', async () => {
  const u = user();
  const r = await call(u, 'gemini_chat', { prompt: 'REFUSE' });
  assert.equal(r.isError, true);
  // No text came back, and gemini_chat's input is not counted (lib/quote.js); the cap is the default, without limits.
  assert.deepEqual(u.reports, [
    { tool: 'gemini_chat', model: 'gemini-3.8-flash', state: 'done', searchQueries: 0, counted_input_tokens: null, output_tokens: 0, output_cap: 8192 },
  ]);
  assert.ok(!('usage' in u.reports[0]));
});

// Synthetic: the mock streams both hops in one response, so this checks the
// per-hop summing, not the SDK's own hop requests.
test('continuation hops of one streamed call are summed', async () => {
  const u = user();
  const r = await call(u, 'gemini_chat', { prompt: 'HOPS' });
  assert.match(textOf(r), /First half, second half\./);
  assert.match(textOf(r), /input tokens: 250 \| output tokens: 70/);
  assert.deepEqual(u.reports[0].usage, {
    total_input_tokens: 250,
    total_output_tokens: 70,
    input_tokens_by_modality: [{ modality: 'text', tokens: 250 }],
    initial_input_tokens: 100,
  });
});

// What the host charges for: this report must stay exactly as Google's usage, whatever the text the person reads.
const AGENTIC_REPORT = {
  tool: 'gemini_analyze_video',
  model: 'gemini-3.8-flash',
  state: 'done',
  usage: {
    total_input_tokens: 36,
    total_cached_tokens: 0,
    total_output_tokens: 440,
    total_thought_tokens: 3280,
    total_tool_use_tokens: 4636,
    input_tokens_by_modality: [{ modality: 'text', tokens: 36 }],
    tool_use_tokens_by_modality: [
      { modality: 'video', tokens: 4500 },
      { modality: 'audio', tokens: 136 },
    ],
  },
  searchQueries: 0,
};

test('an agentic video reports Google’s usage unchanged, and its footer counts the video among the input', async () => {
  const u = user();
  const r = await call(u, 'gemini_analyze_video', { source: 'https://www.youtube.com/watch?v=abc', prompt: 'AGENTIC' });
  assert.deepEqual(u.reports, [AGENTIC_REPORT]);
  assert.match(textOf(r), /\n---\nmodel: gemini-3\.8-flash \| input tokens: 4672 \(4636 of them loaded from the media while answering\) \| output tokens: 440 \| thinking tokens: 3280$/);
});

test('collected later with gemini_job_status, the same video has the same footer and the same report', async () => {
  const u = user({ GEMINI_SYNC_WAIT_SECONDS: '1' });
  const client = await connect(u);
  try {
    const started = await client.callTool({ name: 'gemini_analyze_video', arguments: { source: 'https://www.youtube.com/watch?v=abc', prompt: 'SLOW AGENTIC' } });
    const jobId = textOf(started).match(/Job ID: (\S+)/)?.[1];
    assert.ok(jobId, textOf(started));
    let collected;
    for (let i = 0; i < 20 && !collected; i++) {
      const r = await client.callTool({ name: 'gemini_job_status', arguments: { jobId, waitSeconds: 1 } });
      if (!/^Still running/.test(textOf(r))) collected = r;
    }
    assert.match(textOf(collected), /input tokens: 4672 \(4636 of them loaded from the media while answering\)/);
    assert.deepEqual(u.reports, [AGENTIC_REPORT]);
  } finally {
    await client.close();
  }
});

test('embeddings report their input tokens per modality', async () => {
  const u = user();
  await call(u, 'gemini_embed', { texts: ['uno', 'dos'] });
  assert.deepEqual(u.reports, [
    {
      tool: 'gemini_embed',
      model: 'gemini-embedding-2',
      state: 'done',
      embedding: [{ modality: 'text', tokens: 6 }],
      searchQueries: 0,
    },
  ]);

  await call(u, 'gemini_embed', { texts: ['uno'], sources: ['https://example.com/a.png'], mode: 'aggregate' });
  assert.deepEqual(u.reports[1].embedding, [
    { modality: 'text', tokens: 3 },
    { modality: 'image', tokens: 258 },
  ]);
});

test('deep research reports pending when started and done once when collected', async () => {
  // A one-second call window leaves no time to wait, so the research returns pending.
  const u = user({ GEMINI_SYNC_WAIT_SECONDS: '1' });
  const started = await call(u, 'gemini_deep_research', { query: 'TPU history' });
  assert.match(textOf(started), /Interaction ID: res_1/);
  assert.deepEqual(u.reports, [
    {
      tool: 'gemini_deep_research',
      model: 'deep-research-preview-04-2026',
      state: 'pending',
      searchQueries: 0,
      workRef: 'res_1',
    },
  ]);

  let report;
  for (let i = 0; i < 5 && !report; i++) {
    const r = await call(u, 'gemini_check_research', { interactionId: 'res_1', waitSeconds: 0 });
    if (/Deep research complete/.test(textOf(r))) report = r;
  }
  assert.ok(report, 'research did not complete');
  assert.equal(u.reports.length, 2);
  assert.deepEqual(u.reports[1], {
    tool: 'gemini_check_research',
    model: 'deep-research-preview-04-2026',
    state: 'done',
    usage: {
      total_input_tokens: 250000,
      total_cached_tokens: 50000,
      total_output_tokens: 8000,
      total_thought_tokens: 2000,
      total_tool_use_tokens: 120000,
    },
    searchQueries: 3,
    workRef: 'res_1',
  });

  // Collecting it again, from a fresh server of the same user, reports nothing new.
  const again = await call(u, 'gemini_check_research', { interactionId: 'res_1', waitSeconds: 0 });
  assert.match(textOf(again), /Deep research complete/);
  assert.equal(u.reports.length, 2);

  // Another user's server reports it, and the gateway dedupes by workRef.
  const other = user();
  await call(other, 'gemini_check_research', { interactionId: 'res_1', waitSeconds: 0 });
  assert.equal(other.reports.length, 1);
});

test('deep research reports pending as soon as Google gives its id, before waiting for it', async () => {
  // Polls seen when each report arrived: a restart while it waits must not lose research Google already bills.
  const u = user({ GEMINI_SYNC_WAIT_SECONDS: '10' });
  const polls = () => mock.requests.filter((r) => r.method === 'GET' && /\/interactions\/res_1$/.test(r.path)).length;
  const seen = [];
  u.onUsage = (report) => {
    seen.push({ state: report.state, polls: polls() });
    u.reports.push(report);
  };
  const before = polls();
  const r = await call(u, 'gemini_deep_research', { query: 'TPU history', depth: 'max' });
  assert.match(textOf(r), /Deep research complete/);
  assert.deepEqual(seen.map((s) => s.state), ['pending', 'done']);
  assert.equal(seen[0].polls, before, 'pending reported before the first poll');
  assert.deepEqual(u.reports.map((x) => [x.tool, x.model, x.workRef]), [
    ['gemini_deep_research', 'deep-research-max-preview-04-2026', 'res_1'],
    ['gemini_deep_research', 'deep-research-max-preview-04-2026', 'res_1'],
  ]);
});

test('failed deep research reports done with its usage', async () => {
  const u = user();
  const r = await call(u, 'gemini_check_research', { interactionId: 'res_failed', waitSeconds: 0 });
  assert.equal(r.isError, true);
  assert.match(textOf(r), /agent crashed/);
  assert.deepEqual(u.reports, [
    {
      tool: 'gemini_check_research',
      model: 'deep-research-preview-04-2026',
      state: 'done',
      usage: { total_input_tokens: 900, total_output_tokens: 0 },
      searchQueries: 2,
      workRef: 'res_failed',
    },
  ]);
});

test('a background job reports its usage when it finishes, after its call returned', async () => {
  const u = user({ GEMINI_SYNC_WAIT_SECONDS: '1' });
  const r = await call(u, 'gemini_analyze_video', { source: 'https://example.com/clip.mp4', prompt: 'SLOW' });
  assert.match(textOf(r), /Job ID: job_/);
  assert.equal(u.reports.length, 0, 'the work is still running');

  // The report arrives through the starting request's onUsage, not the collector's.
  const jobId = textOf(r).match(/Job ID: (job_\w+)/)[1];
  const collectorReports = [];
  const collector = { ...u, onUsage: (report) => collectorReports.push(report) };
  const collected = await call(collector, 'gemini_job_status', { jobId, waitSeconds: 5 });
  assert.match(textOf(collected), /A cat jumps/);
  await waitFor(() => u.reports.length === 1);
  assert.equal(u.reports[0].tool, 'gemini_analyze_video');
  assert.equal(u.reports[0].state, 'done');
  assert.equal(u.reports[0].usage.total_input_tokens, 1200);
  assert.deepEqual(collectorReports, []);
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(u.reports.length, 1);
});

test('a background job reports even when nobody collects it', async () => {
  const u = user({ GEMINI_SYNC_WAIT_SECONDS: '1' });
  const r = await call(u, 'gemini_analyze_audio', { source: 'https://example.com/a.mp3', prompt: 'SLOW' });
  assert.match(textOf(r), /Job ID: job_/);
  assert.equal(u.reports.length, 0);
  await waitFor(() => u.reports.length === 1);
  assert.equal(u.reports[0].tool, 'gemini_analyze_audio');
});

test('an onUsage that throws or rejects does not break the tool', async () => {
  const throwing = user({}, {
    onUsage: () => {
      throw new Error('storage down');
    },
  });
  const a = await call(throwing, 'gemini_chat', { prompt: 'hola' });
  assert.notEqual(a.isError, true, textOf(a));
  assert.match(textOf(a), /A cat jumps/);

  const rejecting = user({}, { onUsage: async () => Promise.reject(new Error('storage down')) });
  const b = await call(rejecting, 'gemini_embed', { texts: ['uno'] });
  assert.notEqual(b.isError, true, textOf(b));
  const c = await call(rejecting, 'gemini_deep_research', { query: 'x' });
  assert.notEqual(c.isError, true, textOf(c));
});

test('calls that never reach Google report nothing', async () => {
  const u = user();
  await call(u, 'gemini_search', { query: 'x', latitude: 1, longitude: 2 });
  await call(u, 'gemini_list_models', {});
  await call(u, 'gemini_count_tokens', { prompt: 'hola' });
  await call(u, 'gemini_embed', {});
  await call(u, 'gemini_job_status', { jobId: 'job_missing', waitSeconds: 0 });
  await call(u, 'gemini_analyze_image', { source: 'files/abc123' });
  assert.deepEqual(u.reports, []);
});

test('hosted servers offer no Files API tools and reject Files API sources', async () => {
  const u = user();
  const client = await connect(u);
  const { tools } = await client.listTools();
  const names = tools.map((t) => t.name);
  for (const name of ['gemini_list_files', 'gemini_delete_file', 'gemini_upload_file']) {
    assert.ok(!names.includes(name), `${name} must not be offered`);
  }
  const surface = JSON.stringify(tools) + (client.getInstructions() ?? '');
  assert.doesNotMatch(surface, /files\//);
  assert.doesNotMatch(surface, /Files API/);
  await client.close();

  const before = mock.requests.length;
  for (const source of [
    'files/abc123',
    'files/../abc',
    'https://generativelanguage.googleapis.com/v1beta/files/abc123',
    'https://generativelanguage.googleapis.com/files/abc123',
  ]) {
    const r = await call(u, 'gemini_analyze_document', { source });
    assert.equal(r.isError, true);
    assert.match(textOf(r), /does not accept Files API files/);
  }
  const research = await call(u, 'gemini_deep_research', { query: 'x', documents: ['files/abc123'] });
  assert.equal(research.isError, true);
  assert.match(textOf(research), /does not accept Files API files/);
  const embed = await call(u, 'gemini_embed', { sources: ['files/abc123'] });
  assert.equal(embed.isError, true);
  assert.match(textOf(embed), /does not accept Files API files/);

  assert.equal(mock.requests.length, before, 'nothing reached Google');
  assert.deepEqual(u.reports, []);
});

test('local servers keep the Files API tools and sources', async () => {
  const u = user({}, { local: localFiles });
  const client = await connect(u);
  const names = (await client.listTools()).tools.map((t) => t.name);
  for (const name of ['gemini_list_files', 'gemini_delete_file', 'gemini_upload_file']) {
    assert.ok(names.includes(name), `${name} must be offered`);
  }
  await client.close();

  mock.files.set('files/local1', {
    name: 'files/local1',
    mimeType: 'application/pdf',
    uri: `${mock.url}/v1beta/files/local1`,
    state: 'ACTIVE',
  });
  const r = await call(u, 'gemini_analyze_document', { source: 'files/local1' });
  assert.notEqual(r.isError, true, textOf(r));
  assert.match(textOf(r), /Files API: files\/local1/);
});

test('gemini_generate_image reports its usage with the image tokens, and hosted servers stop at 2K', async () => {
  const u = user();
  const client = await connect(u);
  const tool = (await client.listTools()).tools.find((t) => t.name === 'gemini_generate_image');
  await client.close();
  assert.ok(tool, 'offered on hosted servers');
  assert.deepEqual(tool.inputSchema.properties.imageSize.enum, ['1K', '2K']);
  assert.equal(tool.inputSchema.properties.outputPath, undefined, 'hosted servers write no files');

  const r = await call(u, 'gemini_generate_image', { prompt: 'a hummingbird', imageSize: '2K' });
  assert.notEqual(r.isError, true, textOf(r));
  assert.equal(u.reports.length, 1);
  const [report] = u.reports;
  assert.equal(report.tool, 'gemini_generate_image');
  assert.equal(report.model, 'gemini-nano-banana-3');
  assert.equal(report.state, 'done');
  assert.deepEqual(report.usage.output_tokens_by_modality, [{ modality: 'text', tokens: 8 }, { modality: 'image', tokens: 1120 }]);

  const big = await call(u, 'gemini_generate_image', { prompt: 'a hummingbird', imageSize: '4K' });
  assert.equal(big.isError, true);
  assert.equal(u.reports.length, 1, 'a refused size never reaches Google');
});
