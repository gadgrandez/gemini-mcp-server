// A host's limits for one call (createServer's `limits`, the gateway's Sofrosine-Call-Limits), and what the usage
// report says when Google returned no usage. Exercised in process through createHttpHandler, as a host runs it.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { createHttpHandler, createJobStore } from '../server.js';
import { runInteraction } from '../lib/run.js';
import { startMockGemini } from './mock-gemini.mjs';

let mock;
const handlers = [];
before(async () => void (mock = await startMockGemini()));
after(async () => {
  await Promise.all(handlers.map((h) => h.close()));
  await mock?.close();
});

const YOUTUBE = 'https://www.youtube.com/watch?v=short19';
const BALANCE = 'Analyzed in static mode (the whole video at a fixed frame rate): the balance does not cover agentic mode. Add credits to use it.';
const NOT_ALLOWED = 'Analyzed in static mode (the whole video at a fixed frame rate): this call’s limits do not allow agentic mode.';
const OLD_CUT = '[Output was truncated at the maximum output length.]';

/** One tool call with these limits; returns the answer's text, Google's interaction request and the usage reports. */
async function call(name, args, limits) {
  const reports = [];
  const handler = createHttpHandler({ apiKey: 'limits-key', baseUrl: mock.url, jobs: createJobStore(), onUsage: (r) => reports.push(r), limits });
  handlers.push(handler);
  const client = new Client({ name: 'limits-test', version: '1.0.0' }, { versionNegotiation: { mode: 'auto' } });
  await client.connect(new StreamableHTTPClientTransport(new URL('https://mcp.test/mcp'), { fetch: (url, init) => handler.fetch(new Request(url, init)) }));
  const before = mock.requests.length;
  try {
    const result = await client.callTool({ name, arguments: args });
    const sent = mock.requests.slice(before);
    return {
      text: result.content.map((c) => c.text).join('\n'),
      isError: result.isError,
      request: sent.filter((r) => r.path.endsWith('/interactions')).at(-1)?.body,
      counts: sent.filter((r) => /:countTokens$/.test(r.path)),
      reports,
    };
  } finally {
    await client.close();
  }
}

const count = (text, line) => text.split(line).length - 1;

test('without limits the request is as before: no output cap, agentic by default', async () => {
  const { request, text } = await call('gemini_analyze_video', { source: YOUTUBE, prompt: 'What happens?' });
  assert.deepEqual(request, {
    store: false,
    model: 'gemini-3.8-flash',
    input: [
      { type: 'video', uri: YOUTUBE, resolution: 'medium', processing: 'agentic' },
      { type: 'text', text: 'What happens?' },
    ],
    generation_config: { thinking_level: 'low' },
    stream: true,
  });
  assert.doesNotMatch(text, /Analyzed in static mode/);
});

test('max_output_tokens goes into generation_config as it came', async () => {
  const { request } = await call('gemini_analyze_video', { source: YOUTUBE, thinkingLevel: 'high' }, { maxOutputTokens: 2048 });
  assert.deepEqual(request.generation_config, { thinking_level: 'high', max_output_tokens: 2048 });
  const audio = await call('gemini_analyze_audio', { source: 'gs://bucket/voice.mp3' }, { maxOutputTokens: 512 });
  assert.equal(audio.request?.generation_config.max_output_tokens, 512);
});

test('gemini_chat and gemini_search send the cap too, and say when an answer reached it', async () => {
  const chat = await call('gemini_chat', { prompt: 'CUTOFF' }, { maxOutputTokens: 300 });
  assert.equal(chat.request.generation_config.max_output_tokens, 300);
  assert.equal(count(chat.text, 'The answer was cut at the output limit (300 tokens). Ask a narrower question.'), 1);
  const search = await call('gemini_search', { query: 'CUTOFF' }, { maxOutputTokens: 300 });
  assert.equal(search.request.generation_config.max_output_tokens, 300);
  assert.equal(count(search.text, 'The answer was cut at the output limit (300 tokens). Ask a narrower question.'), 1);
  // Without limits, as before: chat's line of before, search's nothing.
  const before = await call('gemini_chat', { prompt: 'CUTOFF' });
  assert.deepEqual(before.request.generation_config, { thinking_level: 'low' });
  assert.equal(count(before.text, OLD_CUT), 1);
  const searchBefore = await call('gemini_search', { query: 'CUTOFF' });
  assert.deepEqual(searchBefore.request.generation_config, { thinking_level: 'low' });
  assert.equal(searchBefore.isError, undefined, searchBefore.text);
  assert.match(searchBefore.text, /^El 8 de diciembre es feriado\.\n\nSources:/);
  assert.doesNotMatch(searchBefore.text, /cut at the output limit|Output was truncated/);
});

test('processing=static wins over the agent’s agentic, and the answer says so in one line', async () => {
  const asked = await call('gemini_analyze_video', { source: YOUTUBE, processing: 'agentic' }, { processing: 'static' });
  assert.deepEqual(asked.request.input[0].processing, { type: 'static' });
  assert.equal(count(asked.text, NOT_ALLOWED), 1);
  // The agent's default is agentic too.
  const byDefault = await call('gemini_analyze_video', { source: YOUTUBE }, { processing: 'static' });
  assert.deepEqual(byDefault.request.input[0].processing, { type: 'static' });
  assert.equal(count(byDefault.text, NOT_ALLOWED), 1);
  // A clip asked with agentic is no error under the limits: static, as they say.
  const clip = await call('gemini_analyze_video', { source: YOUTUBE, processing: 'agentic', startOffset: 4, fps: 2 }, { processing: 'static' });
  assert.equal(clip.isError, undefined, clip.text);
  assert.deepEqual(clip.request.input[0].processing, { type: 'static', start_offset: '4s', fps: 2 });
});

test('processing=agentic, which the gateway sends when the balance covers agentic, runs the call as the agent asked', async () => {
  const agentic = await call('gemini_analyze_video', { source: YOUTUBE }, { maxOutputTokens: 8192, processing: 'agentic' });
  assert.equal(agentic.request.input[0].processing, 'agentic');
  assert.equal(agentic.request.generation_config.max_output_tokens, 8192);
  assert.doesNotMatch(agentic.text, /Analyzed in static mode/);
  const clip = await call('gemini_analyze_video', { source: YOUTUBE, startOffset: 4, endOffset: 9 }, { maxOutputTokens: 8192, processing: 'agentic' });
  assert.deepEqual(clip.request.input[0].processing, { type: 'static', start_offset: '4s', end_offset: '9s' });
  assert.doesNotMatch(clip.text, /Analyzed in static mode/);
  const refused = await call('gemini_analyze_video', { source: YOUTUBE, processing: 'agentic', fps: 2 }, { processing: 'agentic' });
  assert.equal(refused.isError, true);
});

// max_input_tokens: the video is counted again, as it will be sent, right before the call (the mock's 19 s video: video
// 1,292, audio 609, text 24 = 1,925 tokens at 1 frame a second).
const OVER = (tokens, max) => `This video would read about ${tokens.toLocaleString('en-US')} input tokens, more than this call’s limit of ${max.toLocaleString('en-US')}, so it wasn’t sent. Try again with a shorter clip (startOffset and endOffset), fewer frames per second (fps) or a lower resolution (resolution).`;
const UNCHECKED = 'The video’s size couldn’t be checked before sending it, so it wasn’t sent. Try again in a moment.';

test('max_input_tokens under the video’s count sends nothing to Google, and the report says nothing was billed', async () => {
  const over = await call('gemini_analyze_video', { source: YOUTUBE, processing: 'static' }, { maxInputTokens: 1924, processing: 'static' });
  assert.equal(over.isError, true);
  assert.match(over.text, new RegExp(OVER(1925, 1924).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  assert.equal(over.request, undefined);
  assert.deepEqual(over.reports, [{ tool: 'gemini_analyze_video', model: 'gemini-3.8-flash', state: 'done', billed: false }]);
  const exact = await call('gemini_analyze_video', { source: YOUTUBE, processing: 'static' }, { maxInputTokens: 1925, processing: 'static' });
  assert.equal(exact.isError, undefined, exact.text);
  assert.ok(exact.request);
  assert.equal(exact.counts.length, 1);
});

test('the count before the call is of what is sent: the clip, the frames per second and the resolution', async () => {
  // A clip of half the video reads half its media: ceil(1,901 × 9.5 / 19.03) + 24 = 973.
  const clip = await call('gemini_analyze_video', { source: YOUTUBE, startOffset: 0, endOffset: 9.5 }, { maxInputTokens: 1000, processing: 'static' });
  assert.equal(clip.isError, undefined, clip.text);
  assert.deepEqual(clip.request.input[0].processing, { type: 'static', start_offset: '0s', end_offset: '9.5s' });
  const whole = await call('gemini_analyze_video', { source: YOUTUBE }, { maxInputTokens: 1000, processing: 'static' });
  assert.equal(whole.request, undefined);
  // Two frames a second read the video twice: 2,584 + 609 + 24 = 3,217.
  const fps = await call('gemini_analyze_video', { source: YOUTUBE, fps: 2 }, { maxInputTokens: 3000, processing: 'static' });
  assert.equal(fps.request, undefined);
  assert.match(fps.text, /about 3,217 input tokens/);
  // The limits' resolution is sent and counted, whatever the agent asked.
  const high = await call('gemini_analyze_video', { source: YOUTUBE, resolution: 'low' }, { maxInputTokens: 5000, resolution: 'high', processing: 'static' });
  assert.equal(high.request.input[0].resolution, 'high');
  assert.equal(high.counts[0].body.generateContentRequest.generationConfig.mediaResolution, 'MEDIA_RESOLUTION_HIGH');
});

test('a video that can’t be counted under max_input_tokens is not sent; a failed count is asked once more', async () => {
  const down = await call('gemini_analyze_video', { source: 'https://www.youtube.com/watch?v=down19' }, { maxInputTokens: 5000, processing: 'static' });
  assert.equal(down.request, undefined);
  assert.match(down.text, new RegExp(UNCHECKED.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  assert.equal(down.counts.length, 2);
  assert.deepEqual(down.reports, [{ tool: 'gemini_analyze_video', model: 'gemini-3.8-flash', state: 'done', billed: false }]);
  const flaky = await call('gemini_analyze_video', { source: 'https://www.youtube.com/watch?v=flaky19' }, { maxInputTokens: 5000, processing: 'static' });
  assert.equal(flaky.isError, undefined, flaky.text);
  assert.equal(flaky.counts.length, 2);
  assert.ok(flaky.request);
  // A link Google reads by itself can't be counted: not sent, and nothing asked of Google.
  const link = await call('gemini_analyze_video', { source: 'https://example.com/clip.mp4' }, { maxInputTokens: 5000, processing: 'static' });
  assert.equal(link.request, undefined);
  assert.equal(link.counts.length, 0);
  assert.match(link.text, /size couldn’t be checked/);
  // A video Google won't open is said to be so.
  const missing = await call('gemini_analyze_video', { source: 'https://www.youtube.com/watch?v=missing19' }, { maxInputTokens: 5000, processing: 'static' });
  assert.equal(missing.request, undefined);
  assert.match(missing.text, /Gemini can’t open this video \(it may be private, removed or a live stream\), so it wasn’t sent\. Use a public video that isn’t a live stream\./);
});

test('ultra_high, which Google refuses for video (measured 2026-12-31), is refused before Google, asked or in the limits', async () => {
  // Asked by the agent: the tool's schema doesn't offer it.
  const asked = await call('gemini_analyze_video', { source: YOUTUBE, resolution: 'ultra_high' });
  assert.equal(asked.isError, true);
  assert.equal(asked.request, undefined);
  // Named in the host's limits: refused with its own message.
  const limited = await call('gemini_analyze_video', { source: YOUTUBE }, { resolution: 'ultra_high', processing: 'static' });
  assert.equal(limited.isError, true);
  assert.equal(limited.request, undefined);
  assert.equal(limited.counts.length, 0);
  assert.match(limited.text, /Video can’t use resolution "ultra_high", so it wasn’t sent\. Try again with resolution "high"\./);
});

test('without max_input_tokens nothing is counted before the call, as before', async () => {
  const plain = await call('gemini_analyze_video', { source: YOUTUBE, processing: 'static' }, { maxOutputTokens: 8192, processing: 'static' });
  assert.ok(plain.request);
  assert.equal(plain.counts.length, 0);
});

test('an agent that asked for static reads no line about it', async () => {
  const { request, text } = await call('gemini_analyze_video', { source: YOUTUBE, processing: 'static' }, { processing: 'static' });
  assert.deepEqual(request.input[0].processing, { type: 'static' });
  assert.doesNotMatch(text, /Analyzed in static mode/);
});

test('forced=balance adds its line, once, in place of the limits line', async () => {
  for (const args of [{ source: YOUTUBE, processing: 'agentic' }, { source: YOUTUBE, processing: 'static' }]) {
    const { text, request } = await call('gemini_analyze_video', args, { processing: 'static', forced: 'balance' });
    assert.deepEqual(request.input[0].processing, { type: 'static' });
    assert.equal(count(text, BALANCE), 1);
    assert.equal(count(text, NOT_ALLOWED), 0);
  }
});

test('forced=balance without static processing says nothing about static', async () => {
  const { text, request } = await call('gemini_analyze_video', { source: YOUTUBE }, { forced: 'balance' });
  assert.equal(request.input[0].processing, 'agentic');
  assert.doesNotMatch(text, /Analyzed in static mode/);
});

test('an answer cut at the output limit names the limit and what to ask instead', async () => {
  const cut = await call('gemini_analyze_video', { source: YOUTUBE, prompt: 'CUTOFF' }, { maxOutputTokens: 300 });
  assert.equal(count(cut.text, 'The answer was cut at the output limit (300 tokens). Ask a narrower question, or a shorter clip with startOffset/endOffset.'), 1);
  assert.doesNotMatch(cut.text, /Output was truncated/);
  const image = await call('gemini_analyze_image', { source: 'gs://bucket/photo.png', prompt: 'CUTOFF' }, { maxOutputTokens: 300 });
  assert.equal(count(image.text, 'The answer was cut at the output limit (300 tokens). Ask a narrower question.'), 1);
  // Without limits, the line of before.
  const before = await call('gemini_analyze_video', { source: YOUTUBE, prompt: 'CUTOFF' });
  assert.equal(count(before.text, OLD_CUT), 1);
  assert.doesNotMatch(before.text, /cut at the output limit/);
});

test('Google refusing the request before any processing reports it unbilled', async () => {
  const video = await call('gemini_analyze_video', { source: YOUTUBE, prompt: 'REJECT' }, { maxOutputTokens: 1024 });
  assert.equal(video.isError, true);
  assert.deepEqual(video.reports, [{ tool: 'gemini_analyze_video', model: 'gemini-3.8-flash', state: 'done', billed: false, searchQueries: 0 }]);
  assert.equal(video.counts.length, 0);
  const chat = await call('gemini_chat', { prompt: 'REJECT' });
  assert.deepEqual(chat.reports, [{ tool: 'gemini_chat', model: 'gemini-3.8-flash', state: 'done', billed: false, searchQueries: 0 }]);
});

test('work that ended without usage reports the counted input, the output counted from its text and the cap', async () => {
  const video = await call('gemini_analyze_video', { source: YOUTUBE, prompt: 'NOUSAGE', processing: 'static', fps: 2 }, { maxOutputTokens: 1024 });
  assert.equal(video.isError, true);
  assert.deepEqual(video.reports, [
    { tool: 'gemini_analyze_video', model: 'gemini-3.8-flash', state: 'done', searchQueries: 0, counted_input_tokens: 24 + 609 + 2 * 1292, output_tokens: 4321, output_cap: 1024 },
  ]);
  // The input as the quote counts it, at the resolution sent; the output is the text Google returned.
  assert.equal(video.counts.length, 2);
  const input = video.counts.find((r) => r.body.generateContentRequest);
  const output = video.counts.find((r) => r.body.contents);
  assert.equal(input.body.generateContentRequest.generationConfig.mediaResolution, 'MEDIA_RESOLUTION_MEDIUM');
  assert.deepEqual(output.body, { contents: [{ role: 'user', parts: [{ text: 'Partial answer' }] }] });
  assert.equal(output.headers['x-goog-api-key'], 'limits-key');
});

test('a tool the quote does not count reports its input as unknown, and the default cap without limits', async () => {
  const chat = await call('gemini_chat', { prompt: 'NOUSAGE' });
  assert.deepEqual(chat.reports, [
    { tool: 'gemini_chat', model: 'gemini-3.8-flash', state: 'done', searchQueries: 0, counted_input_tokens: null, output_tokens: 4321, output_cap: 8192 },
  ]);
});

test('Google failing on its side (5xx) before anything streamed is unbilled, as its billing page says', async () => {
  // https://ai.google.dev/gemini-api/docs/billing: «HTTP 4xx or 5xx error: not billed».
  const before = mock.requests.filter((r) => r.path.endsWith('/interactions')).length;
  const chat = await call('gemini_chat', { prompt: 'OVERLOADED' }, { maxOutputTokens: 1024 });
  assert.equal(chat.isError, true);
  assert.deepEqual(chat.reports, [{ tool: 'gemini_chat', model: 'gemini-3.8-flash', state: 'done', billed: false, searchQueries: 0 }]);
  // Under limits the SDK doesn't try again: one request.
  assert.equal(mock.requests.filter((r) => r.path.endsWith('/interactions')).length - before, 1);
});

test('under limits a call is one request: no automatic continuation, no retries by the SDK', async () => {
  const seen = [];
  const ai = {
    interactions: {
      create: async (request, options) => {
        seen.push({ request, options });
        return (async function* () {
          yield { event_type: 'interaction.completed', interaction: { id: 'i', status: 'completed', usage: { total_input_tokens: 5, total_output_tokens: 1 } } };
        })();
      },
    },
  };
  const ctx = (limits) => ({ ai, config: { store: false, timeoutMs: 1000 }, reportUsage: async () => {}, reportsUsage: true, apiKey: 'k', baseUrl: mock.url, ...(limits ? { limits } : {}) });
  await runInteraction(ctx({ maxOutputTokens: 1024 }), { model: 'gemini-3.8-flash', input: [] }, { tool: 'gemini_chat' });
  assert.equal(seen[0].request.automatic_continuation, false);
  assert.deepEqual(seen[0].options.retries, { strategy: 'none' });
  await runInteraction(ctx(undefined), { model: 'gemini-3.8-flash', input: [] }, { tool: 'gemini_chat' });
  assert.equal('automatic_continuation' in seen[1].request, false);
  assert.equal('retries' in seen[1].options, false);
});

test('an input count that fails leaves its field null', async () => {
  const video = await call('gemini_analyze_video', { source: 'https://www.youtube.com/watch?v=missing', prompt: 'NOUSAGE', processing: 'static' });
  assert.equal(video.reports[0].counted_input_tokens, null);
  assert.equal(video.reports[0].output_tokens, 4321);
});

test('a 4xx after Google took the request, such as a later continuation’s, is not unbilled', async () => {
  const reports = [];
  const ai = {
    interactions: {
      create: async () =>
        (async function* () {
          yield { event_type: 'interaction.created', interaction: { id: 'hop_1', status: 'in_progress' } };
          throw Object.assign(new Error('400 Request contains an invalid argument.'), { status: 400 });
        })(),
    },
  };
  const ctx = { ai, config: { store: false, timeoutMs: 1000 }, reportUsage: async (r) => void reports.push(r), reportsUsage: true, apiKey: 'limits-key', baseUrl: mock.url };
  await assert.rejects(runInteraction(ctx, { model: 'gemini-3.8-flash', input: [] }, { tool: 'gemini_chat' }));
  assert.deepEqual(reports, [{ tool: 'gemini_chat', model: 'gemini-3.8-flash', state: 'done', usage: undefined, searchQueries: 0, counted_input_tokens: null, output_tokens: 0, output_cap: 8192 }]);
});
