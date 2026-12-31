// The quote a host asks for before a call (quote() in server.js): what the call will read, counted with Google's
// countTokens exactly as the call will be sent, and the limits it will run under. Against the mock's countTokens,
// whose counts are those measured on 2026-12-31 for a 19 s YouTube video: video 1,292, audio 609, text 24.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { quote } from '../server.js';
import { COUNT_TIMEOUT_MS, COUNT_TRY_MS } from '../lib/quote.js';
import { startMockGemini } from './mock-gemini.mjs';

let mock;
before(async () => void (mock = await startMockGemini()));
after(() => mock?.close());

const YOUTUBE = 'https://www.youtube.com/watch?v=short19';
const DEFAULT_PROMPT = 'Describe what happens in this video, with MM:SS timestamps for each key moment, and summarize what is said.';
const DURATION = 609 / 32;
const MEDIA = 1292 + 609;

const counts = () => mock.requests.filter((r) => /:countTokens$/.test(r.path));
const ask = (args, options = {}) => quote({ apiKey: 'quote-key', baseUrl: mock.url, tool: 'gemini_analyze_video', arguments: args, ...options });

/** The quote of a static video counted whole, before the fields a case changes. */
const STATIC = {
  input_tokens: 1925,
  counted_by: 'count_tokens',
  duration_seconds: DURATION,
  media_resolution: 'medium',
  fps: 1,
  output_cap: 8192,
  processing: 'static',
  agentic_cap: null,
  extras: [],
  enforced_input: true,
};

test('countTokens gets the video, the prompt and the resolution the call will send, on the call’s model', async () => {
  const before = counts().length;
  const q = await ask({ source: YOUTUBE, prompt: 'Who speaks?', resolution: 'high', model: 'gemini-4-argon', processing: 'static' });
  const [request] = counts().slice(before);
  assert.equal(request.path, '/v1beta/models/gemini-4-argon:countTokens');
  assert.equal(request.headers['x-goog-api-key'], 'quote-key');
  assert.deepEqual(request.body, {
    generateContentRequest: {
      model: 'models/gemini-4-argon',
      contents: [{ role: 'user', parts: [{ fileData: { fileUri: YOUTUBE } }, { text: 'Who speaks?' }] }],
      generationConfig: { mediaResolution: 'MEDIA_RESOLUTION_HIGH' },
    },
  });
  assert.deepEqual(q, { ...STATIC, media_resolution: 'high' });
});

test('without arguments of its own, the call’s defaults are counted: model, resolution and prompt', async () => {
  await ask({ source: YOUTUBE });
  const { body, path } = counts().at(-1);
  assert.equal(path, '/v1beta/models/gemini-3.8-flash:countTokens');
  assert.equal(body.generateContentRequest.generationConfig.mediaResolution, 'MEDIA_RESOLUTION_MEDIUM');
  assert.deepEqual(body.generateContentRequest.contents[0].parts[1], { text: DEFAULT_PROMPT });
});

test('the duration is the audio tokens over 32; the video tokens are multiplied by the frames per second', async () => {
  assert.deepEqual(await ask({ source: YOUTUBE, fps: 2 }), { ...STATIC, input_tokens: 24 + 609 + 2 * 1292, fps: 2 });
  assert.deepEqual(await ask({ source: YOUTUBE, fps: 0.5 }), { ...STATIC, input_tokens: 24 + 609 + 646, fps: 0.5 });
});

test('agentic video is counted as Google counts it, with no frame rate, and its input is not enforced', async () => {
  assert.deepEqual(await ask({ source: YOUTUBE }), {
    ...STATIC,
    fps: null,
    processing: 'agentic',
    agentic_cap: { enforced: false, tokens: null },
    enforced_input: false,
  });
});

// The mock counts a clip and frames per second as Google did on 2026-12-31: its share of the 19 s video and audio.
const FULL = 609 / 32;
const video = (seconds, fps = 1) => Math.round(1292 * fps * (seconds / FULL));
const audio = (seconds) => Math.round(609 * (seconds / FULL));
const lastMetadata = () => counts().at(-1).body.generateContentRequest.contents[0].parts[0].videoMetadata;

test('a clip and its frames per second go to countTokens as the call sends them; its length is its ends, or its audio', async () => {
  assert.deepEqual(await ask({ source: YOUTUBE, startOffset: '00:04', endOffset: 10 }), {
    ...STATIC,
    counted_by: 'clip',
    duration_seconds: 6,
    input_tokens: 24 + video(6) + audio(6),
  });
  assert.deepEqual(lastMetadata(), { startOffset: '4s', endOffset: '10s' });
  assert.deepEqual(await ask({ source: YOUTUBE, startOffset: 15, fps: 2 }), {
    ...STATIC,
    counted_by: 'clip',
    fps: 2,
    duration_seconds: audio(FULL - 15) / 32,
    input_tokens: 24 + video(FULL - 15, 2) + audio(FULL - 15),
  });
  assert.deepEqual(lastMetadata(), { startOffset: '15s', fps: 2 });
  // An end past the video: Google counts up to the video's end.
  // The length is never more than the video: Google's audio ends with it.
  assert.deepEqual(await ask({ source: YOUTUBE, endOffset: 60 }), { ...STATIC, counted_by: 'clip' });
  // Agentic sends no metadata, and none is counted.
  await ask({ source: YOUTUBE });
  assert.equal(lastMetadata(), undefined);
});

test('a video at ultra_high, which Google refuses, is not counted, and never taken for an unavailable video', async () => {
  const before = counts().length;
  const q = await ask({ source: YOUTUBE, processing: 'static', resolution: 'ultra_high' });
  assert.equal(q.counted_by, 'none');
  assert.equal(q.rejected, undefined);
  assert.equal(counts().length, before);
});

test('an uploaded file’s clip that doesn’t start at 0 is bounded by a clip as long from 0 plus 2 s, or the whole video', async () => {
  const name = 'files/0123456789abcdef0123456789abcdef';
  const uploads = { get: (n) => (n === name ? { mimeType: 'video/mp4', sizeBytes: 1000 } : undefined) };
  // From 10 to 18 s Google counts no frames (24 + 256): the bound is 0 to 10 s, with them.
  let before = counts().length;
  assert.deepEqual(await ask({ source: name, startOffset: 10, endOffset: 18 }, { uploads }), { ...STATIC, counted_by: 'clip', duration_seconds: 8, input_tokens: 24 + video(10) + audio(10) });
  assert.equal(counts().length - before, 2);
  assert.deepEqual(counts().slice(-2).map((c) => c.body.generateContentRequest.contents[0].parts[0].videoMetadata).sort((a, b) => a.startOffset.localeCompare(b.startOffset)), [
    { startOffset: '0s', endOffset: '10s' },
    { startOffset: '10s', endOffset: '18s' },
  ]);
  // With frames per second, the bound keeps them.
  await ask({ source: name, startOffset: 10, endOffset: 12, fps: 2 }, { uploads });
  assert.ok(counts().slice(-2).some((c) => JSON.stringify(c.body.generateContentRequest.contents[0].parts[0].videoMetadata) === JSON.stringify({ startOffset: '0s', endOffset: '4s', fps: 2 })));
  // Without an end, the whole video bounds it; the length is what is left of the video.
  assert.deepEqual(await ask({ source: name, startOffset: 10 }, { uploads }), { ...STATIC, counted_by: 'clip', duration_seconds: audio(FULL - 10) / 32, input_tokens: 1925 });
  // A clip from 0, and YouTube, are counted once, as before.
  before = counts().length;
  await ask({ source: name, startOffset: 0, endOffset: 8 }, { uploads });
  await ask({ source: YOUTUBE, startOffset: 10, endOffset: 18 });
  assert.equal(counts().length - before, 2);
});

test('an uploaded file’s shifted clip whose bound can’t be counted is not counted', async () => {
  const name = 'files/down0123456789abcdef0123456789ab';
  const uploads = { get: (n) => (n === name ? { mimeType: 'video/mp4', sizeBytes: 1000 } : undefined) };
  const q = await ask({ source: name, startOffset: 10, endOffset: 18 }, { uploads });
  assert.equal(q.counted_by, 'none');
  assert.equal(q.input_tokens, null);
});

test('a clip that runs backwards, or from a negative point, is refused, never counted as almost nothing', async () => {
  for (const args of [{ startOffset: 60, endOffset: 30 }, { startOffset: 30, endOffset: 30 }, { startOffset: -5, endOffset: 10 }, { endOffset: -1 }, { endOffset: 0 }]) {
    const before = counts().length;
    const q = await ask({ source: YOUTUBE, ...args });
    assert.equal(q.counted_by, 'none', JSON.stringify(args));
    assert.equal(counts().length, before, 'Google was asked to count a refused clip');
  }
});

test('a video whose audio is shorter than it: a clip after the audio ends is counted whole and has its ends for length', async () => {
  const source = 'https://www.youtube.com/watch?v=shortaudio';
  // From 10 to 18 s there is no sound: Google counts the frames, and the length is the clip's, not 0.
  assert.deepEqual(await ask({ source, startOffset: 10, endOffset: 18 }), { ...STATIC, counted_by: 'clip', duration_seconds: 8, input_tokens: 24 + video(8) });
  // A clip that ends in the sound counts its share of it.
  assert.deepEqual(await ask({ source, startOffset: 0, endOffset: 4 }), { ...STATIC, counted_by: 'clip', duration_seconds: 4, input_tokens: 24 + video(4) + 128 });
});

test('a clip with an end has its ends for length, even when its audio is shorter', async () => {
  // A video with a short soundtrack: 30 s of clip, whatever its audio says.
  assert.equal((await ask({ source: 'https://www.youtube.com/watch?v=noaudio', startOffset: 0, endOffset: 9 })).duration_seconds, 9);
  assert.equal((await ask({ source: YOUTUBE, startOffset: 2, endOffset: 11 })).duration_seconds, 9);
});

test('a video without audio has its length from the clip’s ends, or none', async () => {
  const source = 'https://www.youtube.com/watch?v=noaudio';
  assert.deepEqual(await ask({ source, processing: 'static' }), { ...STATIC, duration_seconds: null, input_tokens: 24 + 1292 });
  assert.deepEqual(await ask({ source, startOffset: 4, endOffset: 10 }), { ...STATIC, counted_by: 'clip', duration_seconds: 6, input_tokens: 24 + video(6) });
  assert.deepEqual(await ask({ source, startOffset: 4 }), { ...STATIC, counted_by: 'clip', duration_seconds: null, input_tokens: 24 + video(FULL - 4) });
});

test('a count without per-modality figures is Google’s total, frames per second included, with no known length', async () => {
  const source = 'https://www.youtube.com/watch?v=nodetails';
  assert.deepEqual(await ask({ source, fps: 2 }), { ...STATIC, duration_seconds: null, fps: 2, input_tokens: 24 + 2 * 1292 + 609 });
  assert.deepEqual(await ask({ source, fps: 0.5 }), { ...STATIC, duration_seconds: null, fps: 0.5, input_tokens: 24 + 646 + 609 });
});

test('a video Google cannot open (its 400) is rejected, with nothing counted', async () => {
  assert.deepEqual(await ask({ source: 'https://www.youtube.com/watch?v=missing', processing: 'static' }), {
    ...STATIC,
    input_tokens: null,
    counted_by: 'none',
    duration_seconds: null,
    rejected: 'video_unavailable',
  });
});

test('a 400 to the person’s own upload is not taken for an unavailable video: only YouTube’s was measured', async () => {
  const name = 'files/deadbeefdeadbeefdeadbeefdeadbeef';
  const uploads = { get: (n) => (n === name ? { mimeType: 'video/mp4', sizeBytes: 1000 } : undefined) };
  assert.deepEqual(await ask({ source: name, processing: 'static' }, { uploads }), { ...STATIC, input_tokens: null, counted_by: 'none', duration_seconds: null });
});

test('a count that takes too long is given up: nothing counted, nothing rejected', async () => {
  const started = Date.now();
  const q = await ask({ source: 'https://www.youtube.com/watch?v=slow', processing: 'static' }, { timeoutMs: 100 });
  assert.ok(Date.now() - started < 900, 'the quote waited for the count');
  assert.deepEqual(q, { ...STATIC, input_tokens: null, counted_by: 'none', duration_seconds: null });
});

test('each try of a count waits at most 1.9 s, and both fit under the 5 s the gateway waits for a quote', async () => {
  assert.equal(COUNT_TIMEOUT_MS, 3800);
  assert.equal(COUNT_TRY_MS, 1900);
  const tries = counts().length;
  const t0 = Date.now();
  const late = await ask({ source: 'https://www.youtube.com/watch?v=veryslow', processing: 'static' }, { timeoutMs: COUNT_TIMEOUT_MS });
  assert.equal(late.counted_by, 'none');
  assert.equal(counts().length - tries, 2);
  assert.ok(Date.now() - t0 < 4300, `the quote took ${Date.now() - t0} ms`);
  // A count that takes the whole wait leaves no time for a second: one count, given up at the wait.
  const before = counts().length;
  const started = Date.now();
  await ask({ source: 'https://www.youtube.com/watch?v=slowflaky', processing: 'static' }, { timeoutMs: 600 });
  assert.ok(Date.now() - started < 1100, 'the second try went past the wait');
  assert.equal(counts().length - before, 1);
  // One that fails fast is asked again within it.
  const again = counts().length;
  const q = await ask({ source: 'https://www.youtube.com/watch?v=flakyquote', processing: 'static' });
  assert.equal(counts().length - again, 2);
  assert.equal(q.input_tokens, 1925);
});

test('the call’s limits shape the quote: their output cap, and static processing whatever the agent asked', async () => {
  assert.deepEqual(await ask({ source: YOUTUBE, processing: 'agentic' }, { limits: { processing: 'static', maxOutputTokens: 2048 } }), {
    ...STATIC,
    output_cap: 2048,
  });
});

test('links and gs:// files are not counted, and Google is not asked', async () => {
  const before = counts().length;
  for (const source of ['https://cdn.example/clip.mp4', 'gs://bucket/clip.mp4']) {
    assert.deepEqual(await ask({ source, processing: 'static' }), { ...STATIC, input_tokens: null, counted_by: 'none', duration_seconds: null });
  }
  assert.equal(counts().length, before);
});

test('the person’s own upload is counted by its address; anyone else’s is not, and Google is not asked', async () => {
  const name = 'files/0123456789abcdef0123456789abcdef';
  const uploads = { get: (n) => (n === name ? { mimeType: 'video/mp4', sizeBytes: 1000 } : undefined) };
  const before = counts().length;
  assert.deepEqual(await ask({ source: 'files/ffffffffffffffffffffffffffffffff', processing: 'static' }, { uploads }), {
    ...STATIC,
    input_tokens: null,
    counted_by: 'none',
    duration_seconds: null,
  });
  assert.equal(counts().length, before);
  assert.deepEqual(await ask({ source: name, processing: 'static' }, { uploads }), STATIC);
  assert.deepEqual(counts().at(-1).body.generateContentRequest.contents[0].parts[0], {
    fileData: { fileUri: `https://generativelanguage.googleapis.com/v1beta/${name}`, mimeType: 'video/mp4' },
  });
  // Without the host's uploads, no upload is anyone's.
  assert.equal((await ask({ source: name, processing: 'static' })).counted_by, 'none');
});

test('arguments the call would refuse are not counted', async () => {
  const before = counts().length;
  assert.equal((await ask({ prompt: 'no source' })).counted_by, 'none');
  assert.equal((await ask({ source: YOUTUBE, fps: 99 })).counted_by, 'none');
  assert.equal(counts().length, before);
});

test('other tools are not counted yet: what they may add is named, unenforced', async () => {
  const none = {
    input_tokens: null,
    counted_by: 'none',
    duration_seconds: null,
    media_resolution: null,
    fps: null,
    output_cap: 8192,
    processing: null,
    agentic_cap: null,
    extras: [],
    enforced_input: false,
  };
  const of = (tool, limits) => quote({ apiKey: 'quote-key', baseUrl: mock.url, tool, arguments: { prompt: 'x' }, limits });
  assert.deepEqual(await of('gemini_chat'), none);
  assert.deepEqual(await of('gemini_chat', { maxOutputTokens: 1000 }), { ...none, output_cap: 1000 });
  assert.deepEqual(await of('gemini_search'), { ...none, extras: [{ kind: 'search_query', max: null, enforced: false }] });
  assert.deepEqual(await of('gemini_deep_research'), { ...none, extras: [{ kind: 'search_query', max: null, enforced: false }] });
  assert.deepEqual(await of('gemini_generate_image'), { ...none, extras: [{ kind: 'image_output', max: null, enforced: false }] });
  assert.deepEqual(await of('gemini_embed'), { ...none, extras: [{ kind: 'embedding_input', max: null, enforced: false }] });
});
