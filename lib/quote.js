// What a call will read and the limits it will run under, for a host that charges for it before it runs (quote() in
// server.js), and the counts a usage report falls back on when Google returned no usage (lib/run.js). Counts come
// from Google's countTokens, which is free, over REST: one request, bounded in time, so the quote answers fast.

/** The output cap a host is told when its limits name none. */
export const DEFAULT_OUTPUT_CAP = 8192;

/** How long one count may take before it is given up. */
export const COUNT_TIMEOUT_MS = 5000;

/** Seconds of audio per audio token: Google counts 32 a second (measured on 2026-12-31, exact). */
const AUDIO_TOKENS_PER_SECOND = 32;

/** What each tool may add beyond its tokens, none of it enforced yet. */
const EXTRAS = {
  gemini_search: [{ kind: 'search_query', max: null, enforced: false }],
  gemini_deep_research: [{ kind: 'search_query', max: null, enforced: false }],
  gemini_generate_image: [{ kind: 'image_output', max: null, enforced: false }],
  gemini_embed: [{ kind: 'embedding_input', max: null, enforced: false }],
};

/** @param {import('../server.js').CallLimits} [limits] */
export const outputCap = (limits) => limits?.maxOutputTokens ?? DEFAULT_OUTPUT_CAP;

/**
 * The quote of a call that is not counted: everything unknown but its output cap and what it may add.
 *
 * @param {string} tool
 * @param {import('../server.js').CallLimits} [limits]
 * @returns {import('../server.js').Quote}
 */
export function uncountedQuote(tool, limits) {
  return {
    input_tokens: null,
    counted_by: 'none',
    duration_seconds: null,
    media_resolution: null,
    fps: null,
    output_cap: outputCap(limits),
    processing: null,
    agentic_cap: null,
    extras: (EXTRAS[tool] ?? []).map((extra) => ({ ...extra })),
    enforced_input: false,
  };
}

/**
 * POST models/{model}:countTokens with the key, bounded by ctx.countTimeoutMs. Returns Google's answer, 'rejected'
 * for its 400 (a request it will not take, such as a video that does not exist), or undefined for anything else:
 * a timeout, another status, an answer without a count. Never throws, and never passes Google's text on.
 */
async function countTokens(ctx, model, body) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ctx.countTimeoutMs ?? COUNT_TIMEOUT_MS);
  try {
    const base = String(ctx.baseUrl).replace(/\/+$/, '');
    const response = await globalThis.fetch(`${base}/v1beta/models/${encodeURIComponent(model)}:countTokens`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-goog-api-key': ctx.apiKey },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    if (response.status === 400) return 'rejected';
    if (!response.ok) return undefined;
    const answer = await response.json();
    return Number.isInteger(answer?.totalTokens) ? answer : undefined;
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}

/** Tokens of a text, as output tokens of the model would be: 0 for none, null when it could not be counted. */
export async function countText(ctx, model, text) {
  if (!text) return 0;
  const answer = await countTokens(ctx, model, { contents: [{ role: 'user', parts: [{ text }] }] });
  return answer && answer !== 'rejected' ? answer.totalTokens : null;
}

/** Tokens per modality (TEXT, VIDEO, AUDIO, …), under either spelling Google's documents and types use. */
function byModality(answer) {
  const details = answer.promptTokensDetails ?? answer.promptTokenDetails;
  if (!Array.isArray(details) || details.length === 0) return undefined;
  const tokens = {};
  for (const d of details) {
    if (Number.isInteger(d?.tokenCount)) tokens[String(d.modality).toUpperCase()] = (tokens[String(d.modality).toUpperCase()] ?? 0) + d.tokenCount;
  }
  return tokens;
}

/**
 * Counts a video as the call will send it: the file, the prompt and the resolution, at 1 frame a second, which is what
 * countTokens counts whatever the request says (measured). Static processing multiplies the video tokens by the
 * frames per second sent; a clip takes its share of the media tokens (video and audio), rounded up, the prompt's
 * whole. The duration is the audio tokens over 32, unknown without audio; without it a clip counts the whole video.
 * Agentic processing is counted as Google counts it. Google's 400 means the video is unavailable only where that was
 * measured (`rejectable`: YouTube); elsewhere it is only not counted.
 *
 * @param {object} ctx apiKey, baseUrl, countTimeoutMs
 * @param {{ part: object, plan: ReturnType<typeof import('./video.js').videoPlan>, rejectable?: boolean }} video
 * @returns {Promise<{ input_tokens: number | null, counted_by: 'count_tokens' | 'clip' | 'none',
 *   duration_seconds: number | null, rejected?: 'video_unavailable' }>}
 */
export async function countVideo(ctx, { part, plan, rejectable = false }) {
  const request = {
    generateContentRequest: {
      model: `models/${plan.model}`,
      contents: [{ role: 'user', parts: [part, { text: plan.prompt }] }],
      generationConfig: { mediaResolution: `MEDIA_RESOLUTION_${plan.resolution.toUpperCase()}` },
    },
  };
  // A count that failed (a timeout, Google's 5xx) is asked once more; Google's 400 is an answer, not a failure.
  const first = await countTokens(ctx, plan.model, request);
  const answer = first === undefined ? await countTokens(ctx, plan.model, request) : first;
  if (answer === 'rejected' && rejectable) return { input_tokens: null, counted_by: 'none', duration_seconds: null, rejected: 'video_unavailable' };
  if (!answer || answer === 'rejected') return { input_tokens: null, counted_by: 'none', duration_seconds: null };

  const tokens = byModality(answer);
  const audio = tokens?.AUDIO ?? 0;
  const duration = audio > 0 ? audio / AUDIO_TOKENS_PER_SECOND : null;
  if (plan.mode === 'agentic') return counted(answer.totalTokens, 'count_tokens', duration);

  const fps = plan.fps ?? 1;
  const clipped = plan.start !== undefined || plan.end !== undefined;
  if (clipped && duration !== null) {
    const start = plan.start ?? 0;
    const length = Math.max(Math.min(plan.end ?? duration, duration) - start, 0);
    const video = tokens?.VIDEO ?? 0;
    const media = video * fps + audio;
    const rest = answer.totalTokens - video - audio;
    return counted(rest + Math.ceil((media * length) / duration), 'clip', length);
  }
  const length = clipped ? (plan.end !== undefined ? plan.end - (plan.start ?? 0) : null) : duration;
  // Without per-modality counts, the whole count times the frame rate is still an upper bound.
  const input = tokens
    ? answer.totalTokens - (tokens.VIDEO ?? 0) + Math.ceil((tokens.VIDEO ?? 0) * fps)
    : Math.ceil(answer.totalTokens * Math.max(fps, 1));
  return counted(input, 'count_tokens', length);
}

/**
 * A count as the quote gives it: input tokens a whole number above 0 and a length above 0, or neither counted, as a
 * host reads a quote strictly and never takes 0 for a size.
 */
function counted(input, by, length) {
  if (!Number.isInteger(input) || input < 1) return { input_tokens: null, counted_by: 'none', duration_seconds: null };
  return { input_tokens: input, counted_by: by, duration_seconds: typeof length === 'number' && length > 0 ? length : null };
}
